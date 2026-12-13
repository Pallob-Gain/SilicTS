// uVM native async continuation conformance. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const suffix = process.platform === 'win32' ? '.exe' : '.native';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

// Keep stdin open while timers and Promise jobs run. A queued quit would
// deliberately dispose pending jobs before they have a chance to complete.
async function observe(executable, args, { fault = false, resets = 0 } = {}) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const snapshots = [], logs = [];
	let buffer = '', stderr = '', closed = false, finished = false;
	child.once('close', () => { closed = true; });
	try {
		await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => { child.kill(); reject(new Error(`Async AOT host timed out: ${stderr}\n${logs.join('\n')}`)); }, 15000);
			child.on('error', error => { clearTimeout(timeout); reject(error); });
			child.stderr.on('data', bytes => { stderr += bytes; });
			replyLines(child.stdout).on('data', bytes => {
				buffer += bytes;
				let newline;
				while ((newline = buffer.indexOf('\n')) !== -1) {
					const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
					if (!line) continue;
					try {
						const snapshot = JSON.parse(line);
						snapshots.push(snapshot);
						logs.push(...(snapshot.logs ?? []));
						if (snapshot.faulted || snapshot.logs?.includes('done')) {
							assert.equal(snapshot.faulted, fault, JSON.stringify(snapshot.failure));
							if (!fault && resets-- > 0) child.stdin.write('reset\n');
							else { finished = true; child.stdin.end('quit\n'); }
						}
					} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
				}
			});
			child.once('close', code => {
				clearTimeout(timeout);
				try { assert.ok(finished, `Host exited before async completion: ${stderr}`); assert.equal(code, fault ? 1 : 0, stderr); resolve(); }
				catch (error) { reject(error); }
			});
		});
		return { snapshots, logs };
	} finally {
		if (!closed) { child.kill(); await new Promise(resolve => child.once('close', resolve)); }
	}
}

const source = `import {timer} from '@uvm/system';
async function wait(ms:number):Promise<void>{await new Promise<void>(resolve=>setTimeout(resolve,ms));}
async function step():Promise<number>{console.log('async begin');await Promise.resolve(4);console.log('async resumed');return 7;}
const begin=timer.getMicroseconds();const wall=Date.now();
const first=step();console.log('caller');console.log('answer',await first);
let resolveA=(value:number)=>{};let resolveB=(value:number)=>{};
const pa=new Promise<number>(resolve=>{resolveA=resolve;});const pb=new Promise<number>(resolve=>{resolveB=resolve;});
async function order(promise:Promise<number>,label:string):Promise<void>{console.log(label,await promise);}
const orderedA=order(pa,'a');const orderedB=order(pb,'b');resolveB(2);resolveA(1);await orderedA;await orderedB;
async function adopted(){await new Promise<number>(resolve=>resolve(Promise.resolve(1)));console.log('adopted');}
async function direct(){await 0;console.log('direct');}
const adoptedResult=adopted();const directResult=direct();await adoptedResult;await directResult;
async function returning(){return Promise.resolve(2);}
async function wrapped(){console.log('wrapped',await returning());}
const wrappedResult=wrapped();const directAgain=direct();await wrappedResult;await directAgain;
const timeout=setTimeout(()=>console.log('cancelled timeout'),1);clearInterval(timeout);
const interval=setInterval(()=>console.log('cancelled interval'),1);clearTimeout(interval);
const rounds=await new Promise<number>(resolve=>{
	let count=0;const repeat=setInterval(()=>{count++;if(count===3){const result=count;clearInterval(repeat);resolve(result);}},2);
});console.log('rounds',rounds);
async function failing():Promise<void>{
	try{await new Promise<void>((resolve,reject)=>setTimeout(()=>reject(new Error('boom')),2));}
	catch(error){console.log('inner catch',error instanceof Error);throw error;}
	finally{await wait(2);console.log('async finally');}
}
try{await failing();}catch(error){console.log('outer catch',error instanceof Error);}
async function replacement():Promise<number>{try{return 9;}finally{await wait(2);return 10;}}
console.log('replacement',await replacement());
// The second suspension must retain the new scalar even though it is
// dead at the first wait and only the rejection edge can observe it.
async function catchOnly(seed:number):Promise<number>{
	let value=seed+100;
	await wait(1);
	value=seed+7;
	try{await new Promise<void>((resolve,reject)=>setTimeout(()=>reject(new Error('later')),2));}
	catch(error){return value+1;}
	return 0;
}
console.log('catch only',await catchOnly(34));
console.log('clock',timer.getMicroseconds()>=begin,Date.now()>=wall,wall>0);
const epoch=new Date(0);console.log('date',epoch.getTime(),epoch.toISOString(),Date.parse('1970-01-01T00:00:00.000Z'),Date.UTC(1970,0,1));
console.log('done');`;

test('LLVM resumes async functions, closures and finally at O0 and O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'async-aot-'));
	try {
		const input = join(directory, 'async.uvm');
		await writeFile(input, compileSource(source, { fileName: join(directory, 'main.ts') }));
		const expected = ['async begin', 'caller', 'async resumed', 'answer 7', 'b 2', 'a 1',
			'direct', 'adopted', 'direct', 'wrapped 2', 'rounds 3',
			'inner catch true', 'async finally', 'outer catch true', 'replacement 10', 'catch only 42',
			'clock true true true', 'date 0 1970-01-01T00:00:00.000Z 0 0', 'done'];
		for (const opt of ['0', '2']) {
			const ir = join(directory, `async-${opt}.ll`);
			const app = await buildAot({ input, output: join(directory, `async-${opt}${suffix}`), opt, clang, emitIr: ir }, { build: opt === '0', quiet: true });
			const interpreted = await observe(app.runtime, [input], { resets: 1 });
			const native = await observe(app.output, [], { resets: 1 });
			assert.deepEqual(interpreted.logs, [...expected, ...expected]);
			assert.deepEqual(native.logs, interpreted.logs);
			assert.ok(native.snapshots.every(snapshot => !snapshot.faulted));
			const text = await readFile(ir, 'utf8');
			assert.match(text, /call i32 @uvm_aot_resume_pc/);
			assert.match(text, /call i32 @uvm_aot_await/);
			assert.doesNotMatch(text, /@.*(?:interpret|execute_bytecode)/);
		}
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});

test('unhandled async rejection panics identically in native and interpreted execution', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 180000,
}, async () => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'async-panic-aot-'));
	try {
		const input = join(directory, 'panic.uvm');
		await writeFile(input, compileSource(`async function fail():Promise<void>{
			try{await new Promise<void>(resolve=>setTimeout(resolve,2));throw new Error('async panic');}
			finally{console.log('finally before rejection');}}
			fail();console.log('scheduled');`, { fileName: join(directory, 'main.ts') }));
		const app = await buildAot({ input, output: join(directory, `panic${suffix}`), opt: '2', clang }, { quiet: true });
		const interpreted = await observe(app.runtime, [input], { fault: true });
		const native = await observe(app.output, [], { fault: true });
		assert.deepEqual(native.logs, interpreted.logs);
		assert.deepEqual(native.logs, ['scheduled', 'finally before rejection']);
		assert.match(native.snapshots.at(-1).failure.message, /async panic/);
		assert.equal(native.snapshots.at(-1).failure.message, interpreted.snapshots.at(-1).failure.message);
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});
