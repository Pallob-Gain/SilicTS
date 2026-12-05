// SilicTS compact records and guarded native property-call conformance. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root } from './thread-fixtures.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
function run(executable, args = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'utf8', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) };
}
async function observe(executable, args) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	let buffer = '', stderr = '', closed = false, completed = false, instructions = 0;
	const logs = [];
	try {
		await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => { child.kill(); reject(new Error(`Record async fixture timed out: ${stderr}`)); }, 15000);
			child.once('error', error => { clearTimeout(timeout); reject(error); });
			child.stderr.on('data', bytes => { stderr += bytes; });
			child.stdout.on('data', bytes => {
				buffer += bytes;
				let newline;
				while ((newline = buffer.indexOf('\n')) >= 0) {
					const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
					if (!line) continue;
					try {
						const snapshot = JSON.parse(line);
						assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
						logs.push(...snapshot.logs); instructions = snapshot.metrics.instructions;
						if (snapshot.logs.includes('done') && !completed) { completed = true; child.stdin.end('quit\n'); }
					} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
				}
			});
			child.once('close', code => {
				closed = true; clearTimeout(timeout);
				try { assert.equal(code, 0, stderr); assert.ok(completed, stderr); resolve(); } catch (error) { reject(error); }
			});
		});
		return { logs, instructions, stderr };
	} finally { if (!closed) { child.kill(); await new Promise(resolve => child.once('close', resolve)); } }
}

test('native records preserve object behavior while specializing own scalar slots', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'native-records-'));
	let sequence = 0, build = true;
	async function compile(source, opt = '2') {
		const id = sequence++, input = join(directory, `${id}.uvm`), ir = join(directory, `${id}.ll`);
		writeFileSync(input, compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop' }));
		const result = await buildAot({ input, output: join(directory, `${id}${process.platform === 'win32' ? '.exe' : '.native'}`), emitIr: ir, clang, opt }, { build, quiet: true });
		build = false;
		return { ...result, input, ir };
	}
	function equal(app, args = []) {
		const interpreted = run(app.runtime, [app.input, ...args]), native = run(app.output, args);
		assert.deepEqual(native, interpreted);
		return native.replies[0];
	}
	const records = `
		interface RecordValue { count:number; flag:boolean; wide:u64; rounded:f32; }
		function typed(){
		const record:RecordValue={count:1,flag:false,wide:u64('9007199254740993'),rounded:f32(16777216)};
		const alias=record;
		for(let i=0;i<8;i++){record.count=record.count+1;alias.flag=!alias.flag;}
		alias.wide=record.wide+u64(2);record.rounded=(record.rounded+f32(1))-record.rounded;
		console.log('record',record===alias,alias.count,record.flag,record.wide,record.rounded);
		}
		function numeric(){const exact={zero:-0,nan:0/0,fraction:1.25};console.log('number',1/exact.zero,exact.nan!==exact.nan,exact.fraction);}
		function json(){
		const parsed:any=JSON.parse('{"2":2,"first":1,"0":0,"first":3,"last":4}');
		parsed.first++;console.log('json',parsed.first,Object.keys(parsed).join(','));
		}
		function mutation(){
		const dynamic:any={x:1,y:2};const same=dynamic;let key='x';
		for(let i=0;i<4;i++){key=i%2===0?'x':'y';dynamic[key]=dynamic[key]+1;}
		console.log('keys',dynamic.x,dynamic.y);
		delete dynamic.x;dynamic.z=8;dynamic.x=9;
		console.log('mutation',same===dynamic,Object.keys(dynamic).join(','),same.x);
		}
		function kinds(){const dynamic:any={x:1};const same=dynamic;
		dynamic.x='text';console.log('kind',same.x);dynamic.x={inside:7};console.log('nested',same.x.inside);
		}
		function accessors(){
		let backing=4;const accessor={get value(){return backing;},set value(v:number){backing=v+1;}};
		accessor.value=8;console.log('accessor',accessor.value,backing);
		const inherited:any=Object.create(accessor);inherited.value=10;console.log('prototype',inherited.value,backing);
		}
		function descriptors(){class Described {y=12;z=8;x=9;get hidden(){return 1;}method(){return this.y;}}
		const dynamic=new Described();
		dynamic.y++;console.log('descriptor',dynamic.y,Object.keys(dynamic).join(','));
		}
		function exceptions(){
		try{const throwing={get value():number {throw 'getter';}};console.log(throwing.value);}
		catch(error){console.log('caught',error);}finally{console.log('finally');}}
		typed();numeric();json();mutation();kinds();accessors();descriptors();exceptions();`;
	for (const opt of ['0', '2']) await t.test(`real compiler helpers and record semantics at LLVM O${opt}`, async () => {
		const app = await compile(records, opt), snapshot = equal(app);
		assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
		assert.deepEqual(snapshot.logs, ['record true 9 false 9007199254740995 0', 'number -Infinity true 1.25', 'json 4 0,2,first,last', 'keys 3 4', 'mutation true y,z,x 9', 'kind text', 'nested 7', 'accessor 9 9', 'prototype 11 11', 'descriptor 13 y,z,x', 'caught getter', 'finally']);
		const ir = readFileSync(app.ir, 'utf8');
		assert.match(ir, /; Verified own-data property kernels: 2/);
		assert.match(ir, /call i32 @uvm_aot_try_property_call/);
		assert.match(ir, /i32 4, label %property_generic_/);
		assert.match(ir, /call i32 @uvm_aot_prepare_call/);
	});
	await t.test('interface assertions cannot bypass descriptors and read-only failures', async () => {
		const app = await compile(`const value:any={get x(){return 7;}};console.log('before',value.x);(value as {x:number}).x=9;console.log('unreachable');`);
		const snapshot = equal(app);assert.equal(snapshot.faulted, true);assert.deepEqual(snapshot.logs, ['before 7']);assert.match(snapshot.failure.message,/setter|read-only/);
	});
	await t.test('closures and async continuations preserve shared record identity', async () => {
		const app = await compile(`const record={count:1,flag:false};const alias=record;const read=()=>alias.count;async function update(){record.count=3;await Promise.resolve();alias.count=5;record.flag=true;console.log('resumed',read(),record===alias,record.flag);}console.log('initial',read());await update();console.log('final',record.count);console.log('done');`);
		const interpreted = await observe(app.runtime, [app.input]), native = await observe(app.output, []);
		assert.deepEqual(native, interpreted);assert.deepEqual(native.logs,['initial 1','resumed 5 true true','final 5','done']);
	});
	await t.test('every explicit budget boundary retains property instruction charges and failure PCs', async () => {
		const app = await compile(`const value={x:1};value.x=2;console.log(value.x);`), snapshot = equal(app);
		for (let budget = 1; budget <= snapshot.metrics.instructions + 1; budget++) equal(app,['--budget',String(budget)]);
	});
	await t.test('property helper specialization preserves the original call-depth limit', async () => {
		const app = await compile(`const value={x:4};function descend(depth:number):number{if(depth===0)return value.x;return descend(depth-1);}console.log(descend(29));console.log(descend(30));`), snapshot = equal(app);
		assert.equal(snapshot.faulted,true);assert.match(snapshot.failure.message,/32 frames/);
	});
});
