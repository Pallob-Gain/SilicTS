// uVM mutable buffer native conformance. Project license not yet selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const suffix = process.platform === 'win32' ? '.exe' : '.native';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function execute(executable, args = [], commands = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1',
		timeout: 20000, maxBuffer: 8 * 1024 * 1024, input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr,
		snapshots: decodeOutput(result.stdout) };
}

async function observeCompletion(executable, args = []) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const logs = [];
	let pending = '', stderr = '', completions = 0, closed = false;
	child.once('close', () => { closed = true; });
	try {
		await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => { child.kill(); reject(new Error(`Buffer async host timed out: ${stderr}`)); }, 15000);
			child.on('error', error => { clearTimeout(timeout); reject(error); });
			child.stderr.on('data', bytes => { stderr += bytes; });
			replyLines(child.stdout).on('data', bytes => {
				pending += bytes;
				let newline;
				while ((newline = pending.indexOf('\n')) !== -1) {
					const line = pending.slice(0, newline).trim(); pending = pending.slice(newline + 1);
					if (!line) continue;
					try {
						const snapshot = JSON.parse(line);
						assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
						logs.push(...(snapshot.logs ?? []));
						if (snapshot.logs?.includes('done')) {
							if (++completions === 1) child.stdin.write('reset\n');
							else child.stdin.end('quit\n');
						}
					} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
				}
			});
			child.once('close', code => {
				clearTimeout(timeout);
				try { assert.equal(code, 0, stderr); assert.equal(completions, 2); resolve(); }
				catch (error) { reject(error); }
			});
		});
		return logs;
	} finally {
		if (!closed) { child.kill(); await new Promise(resolve => child.once('close', resolve)); }
	}
}

// The same source executes in Node as an independent oracle. Log scalars and
// encoded bytes, avoiding host-specific object inspection or float formatting.
const source = `
function views(){
	const raw=new ArrayBuffer(16);const bytes=new Uint8Array(raw);bytes[0]=255;bytes[1]=258;
	const words=new Uint16Array(raw,2,3);words[0]=0x1234;
	console.log('views',raw.byteLength,bytes.length,words.length,words.byteLength,words.byteOffset,words.buffer===raw,bytes[0],bytes[1]);
}
function sharing(){
	const raw=new ArrayBuffer(16);const bytes=new Uint8Array(raw);const words=new Uint16Array(raw);bytes[2]=0x34;
	const shared=bytes.subarray(2,6);const copied=bytes.slice(2,6);shared[0]=7;
	console.log('sharing',shared.buffer===raw,copied.buffer===raw,bytes[2],copied[0]);
	const detachedCopy=raw.slice(2,6);new Uint8Array(detachedCopy)[0]=9;
	console.log('arraybuffer copy',new Uint8Array(detachedCopy)[0],bytes[2],ArrayBuffer.isView(words),ArrayBuffer.isView(raw),words instanceof Uint16Array,raw instanceof ArrayBuffer);
}
function overlap(){
	const overlap=new Uint8Array([1,2,3,4,5,6]);overlap.set(overlap.subarray(0,4),1);
	console.log('set overlap',Buffer.from(overlap).toString('hex'));
	overlap.copyWithin(0,2,5);overlap.fill(9,-2);overlap.reverse();
	console.log('mutators',Buffer.from(overlap).toString('hex'));
	let sum=0;for(let i=0;i<overlap.length;i++){overlap[i]++;sum+=overlap[i];}
	console.log('indexed increment',sum,Buffer.from(overlap).toString('hex'));
}
function mixedOverlap(){
	const mixedRaw=new ArrayBuffer(16);const mixedBytes=new Uint8Array(mixedRaw);mixedBytes.set([1,2,3,4]);
	const mixedWords=new Uint16Array(mixedRaw);mixedWords.set(mixedBytes.subarray(0,4),1);
	console.log('mixed overlap',mixedWords[1],mixedWords[2],mixedWords[3],mixedWords[4]);
}
function numeric(){
	const a=new Int8Array([-129,128,257]);const b=new Uint8Array([-1,256,257]);const c=new Uint8ClampedArray([-1,0.5,1.5,2.5,300]);
	console.log('8bit',a[0],a[1],a[2],b[0],b[1],b[2],c[0],c[1],c[2],c[3],c[4]);
}
function wideIntegers(){
	const d=new Int16Array([-32769,32768]);const e=new Uint16Array([-1,65536]);
	const f=new Int32Array([2147483648,4294967295]);const g=new Uint32Array([-1,4294967296]);
	console.log('integers',d[0],d[1],e[0],e[1],f[0],f[1],g[0],g[1]);
}
function floats(){
	const h=new Float32Array([1.5,-2.25]);const i=new Float64Array([1.5,-2.25]);
	console.log('floats',h[0],h[1],i[0],i[1]);
	const j=new Uint8Array(new Uint16Array([256,257,65535]));
	console.log('converted copy',Buffer.from(j).toString('hex'));
}
function dataViews(){
	const raw=new ArrayBuffer(32);const view=new DataView(raw,2,24);
	view.setUint16(0,0x1234);view.setUint16(2,0xabcd,true);view.setInt8(4,-5);view.setUint8(5,258);
	view.setInt16(6,-1234,true);view.setInt32(8,-12345678);view.setUint32(12,0xfedcba98,true);
	console.log('dataview',view.byteOffset,view.byteLength,view.buffer===raw,ArrayBuffer.isView(view),view.getUint16(0),view.getUint16(2,true),view.getInt8(4),view.getUint8(5),view.getInt16(6,true),view.getInt32(8),view.getUint32(12,true));
	console.log('endian bytes',Buffer.from(raw,2,16).toString('hex'));
}
function floatViews(){
	const raw=new ArrayBuffer(12);const view=new DataView(raw);
	view.setFloat64(0,-2.25);view.setFloat32(8,1.5,true);
	console.log('float views',view.getFloat64(0),view.getFloat32(8,true),Buffer.from(raw).toString('hex'));
}
function buffers(){
	const text=Buffer.from('Hello µ 🌍');console.log('text',text.toString(),text.toString('hex'),text.toString('base64'),Buffer.byteLength('Hello µ 🌍'));
	console.log('decode',Buffer.from('48656c6c6f','hex').toString(),Buffer.from('SGVsbG8=','base64').toString());
}
function bufferSharing(){
	const buffer=Buffer.alloc(8,0xaa);const alias=buffer.slice(1,4);alias[0]=7;
	const copy=Buffer.from(buffer);copy[0]=9;
	console.log('buffer identity',Buffer.isBuffer(buffer),Buffer.isBuffer(new Uint8Array(2)),buffer instanceof Uint8Array,buffer instanceof Buffer,alias.buffer===buffer.buffer,buffer[0],buffer[1],copy[0]);
}
function bufferMutation(){
	const buffer=Buffer.alloc(8,0xaa);
	console.log('write',buffer.write('ABC',3,2,'utf8'),buffer.toString('hex'));
	console.log('copy',buffer.copy(buffer,2,0,5),buffer.toString('hex'));
}
function concatenation(){
	const joined=Buffer.concat([Buffer.from([1,2]),Buffer.from([3,4])],6);
	console.log('concat',joined.toString('hex'),joined.equals(Buffer.from('010203040000','hex')));
	const raw=new ArrayBuffer(4);const shared=Buffer.from(raw,1,2);shared.fill(5);console.log('buffer raw',new Uint8Array(raw)[1],shared.byteLength,shared.byteOffset);
}
function bufferNumbers(){
	const b=Buffer.alloc(6);
	console.log('write offsets',b.writeInt8(-2,0),b.writeUInt8(254,1),b.writeInt16LE(-1234,2),b.writeUInt16BE(0xabcd,4));
	console.log('read numbers',b.readInt8(0),b.readUInt8(1),b.readInt16LE(2),b.readUInt16BE(4));
	console.log('number bytes',b.toString('hex'));
}
function bufferWideNumbers(){
	const b=Buffer.alloc(20);
	console.log('write wide offsets',b.writeInt32BE(-12345678,0),b.writeUInt32LE(0xfedcba98,4),b.writeFloatLE(1.5,8),b.writeDoubleBE(-2.25,12));
	console.log('read wide numbers',b.readInt32BE(0),b.readUInt32LE(4),b.readFloatLE(8),b.readDoubleBE(12));
	console.log('wide bytes',b.toString('hex'));
}
function allocationChurn(){
	let total=0;for(let i=0;i<128;i++){const bytes=new Uint8Array(65536);bytes[0]=i;total+=bytes[0];}
	console.log('released backing stores',total);
}
views();sharing();overlap();mixedOverlap();numeric();wideIntegers();floats();dataViews();floatViews();buffers();bufferSharing();bufferMutation();concatenation();bufferNumbers();bufferWideNumbers();allocationChurn();`;

test('LLVM buffers match Node copy/view, coercion, endian and encoding semantics at O0 and O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', windowsHide: true });
	assert.equal(oracle.status, 0, oracle.stderr);
	const expected = oracle.stdout.trim().split(/\r?\n/);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'buffer-aot-'));
	try {
		const input = join(directory, 'buffers.uvm');
		const binary = compileSource(source, { fileName: join(directory, 'main.ts') });
		assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
		await writeFile(input, binary);
		for (const opt of ['0', '2']) {
			const ir = join(directory, `buffers-${opt}.ll`);
			const app = await buildAot({ input, output: join(directory, `buffers-${opt}${suffix}`), opt, clang, emitIr: ir }, { build: opt === '0', quiet: true });
			const interpreted = execute(app.runtime, [input], ['reset', 'dispose', 'reset']);
			const native = execute(app.output, [], ['reset', 'dispose', 'reset']);
			assert.equal(interpreted.status, 0, interpreted.stderr);
			assert.equal(native.status, 0, native.stderr);
			assert.deepEqual(native.snapshots, interpreted.snapshots);
			assert.deepEqual(native.snapshots[0].logs, expected);
			assert.deepEqual(native.snapshots.at(-1).logs, expected);
			const text = await readFile(ir, 'utf8');
			assert.match(text, /call i32 @uvm_aot_buffer_op/);
			assert.doesNotMatch(text, /@.*(?:interpret|execute_bytecode)/);
			const budgetedInterpreter = execute(app.runtime, [input, '--budget', '10']);
			const budgetedNative = execute(app.output, ['--budget', '10']);
			assert.notEqual(budgetedInterpreter.status, 0);
			assert.deepEqual(budgetedNative.snapshots, budgetedInterpreter.snapshots);
		}
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});

test('LLVM UART copies immutable receive buffers and writes mutable byte views at O0 and O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'buffer-serial-aot-'));
	try {
		const input = join(directory, 'serial.uvm');
		await writeFile(input, compileSource(`import {uart} from '@uvm/hardware';
			const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
			serial.onData(received=>{
				const copy=Buffer.from(received);copy[0]++;
				const tail=new Uint8Array(copy.buffer,copy.byteOffset+1,copy.length-1);
				serial.write(copy);serial.write(tail);
				console.log('received',received.toString('hex'),'copy',copy.toString('hex'),serial.read());
			});`, { fileName: join(directory, 'main.ts') }));
		const commands = ['serial 1 00017fff', 'serial 1 ff', 'reset', 'serial 1 00'];
		for (const opt of ['0', '2']) {
			const app = await buildAot({ input, output: join(directory, `serial-${opt}${suffix}`), opt, clang }, { build: opt === '0', quiet: true });
			const interpreted = execute(app.runtime, [input], commands);
			const native = execute(app.output, [], commands);
			assert.equal(interpreted.status, 0, interpreted.stderr);
			assert.equal(native.status, 0, native.stderr);
			assert.deepEqual(native.snapshots, interpreted.snapshots);
			assert.deepEqual(native.snapshots[1].logs, ['received 00017fff copy 01017fff null']);
			assert.equal(native.snapshots[1].serialTx.map(record => record.data).join(''), '01017fff017fff');
			assert.equal(native.snapshots[2].serialTx.map(record => record.data).join(''), '00');
			assert.equal(native.snapshots.at(-1).serialTx.map(record => record.data).join(''), '01');
		}
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});

test('LLVM buffer range traps bypass application handlers and reset cleanly', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 180000,
}, async () => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'buffer-trap-aot-'));
	try {
		const input = join(directory, 'trap.uvm');
		await writeFile(input, compileSource(`const raw=new ArrayBuffer(4);const view=new DataView(raw);
			try{view.setUint32(1,123);}catch(error){console.log('caught');}finally{console.log('finally');}
			console.log('unreachable');`, { fileName: join(directory, 'main.ts') }));
		const app = await buildAot({ input, output: join(directory, `trap${suffix}`), opt: '2', clang }, { quiet: true });
		const interpreted = execute(app.runtime, [input], ['reset']);
		const native = execute(app.output, [], ['reset']);
		assert.notEqual(interpreted.status, 0);
		assert.deepEqual(native.snapshots, interpreted.snapshots);
		assert.equal(native.status, interpreted.status);
		for (const snapshot of native.snapshots) {
			assert.equal(snapshot.faulted, true);
			assert.deepEqual(snapshot.logs, []);
			assert.match(snapshot.failure.message, /bounds|range|offset/i);
		}
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});

test('LLVM async frames, closures and Promise results retain shared buffer identity', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'buffer-async-aot-'));
	try {
		const input = join(directory, 'async.uvm');
		await writeFile(input, compileSource(`const bytes=new Uint8Array([1,2,3,4]);const alias=bytes.subarray(1);
			async function change(view:Uint8Array):Promise<Uint8Array>{
				await Promise.resolve();view[0]=9;
				await new Promise<void>(resolve=>setTimeout(()=>{view[1]=8;resolve();},2));
				return view;
			}
			const pending=change(alias);bytes[3]=7;const result=await pending;
			console.log('alias after await',result===alias,result.buffer===bytes.buffer,Buffer.from(bytes).toString('hex'));
			console.log('done');`, { fileName: join(directory, 'main.ts') }));
		for (const opt of ['0', '2']) {
			const app = await buildAot({ input, output: join(directory, `async-${opt}${suffix}`), opt, clang }, { build: opt === '0', quiet: true });
			const interpreted = await observeCompletion(app.runtime, [input]);
			const native = await observeCompletion(app.output);
			assert.deepEqual(native, interpreted);
			assert.deepEqual(native, ['alias after await true true 01090807', 'done', 'alias after await true true 01090807', 'done']);
		}
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});
