// uVM binary memory compiler/runtime conformance. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'buffer-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
const compile = source => compileSource(source, { fileName: join(temporary, source.includes('<View') ? 'main.tsx' : 'main.ts'), target: 'uvm-esp32s3-reference' });
function run(source, commands = []) {
	const file = join(temporary, `${sequence++}.uvm`); writeFileSync(file, compile(source));
	const result = spawnSync(runtime, [file], { cwd: root, encoding: 'latin1', timeout: 15000, input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined);
	const replies = decodeOutput(result.stdout);
	return { ...result, replies, logs: replies.flatMap(reply => reply.logs) };
}
function compare(source) {
	const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
	const expected = spawnSync(process.execPath, ['--input-type=module', '-e', js], { encoding: 'utf8', timeout: 10000 });
	assert.equal(expected.status, 0, expected.stderr);
	const result = run(source); assert.equal(result.status, 0, result.stderr + JSON.stringify(result.replies));
	assert.deepEqual(result.logs, expected.stdout.trimEnd().split('\n'));
}

test('binary memory compiles while unused Buffer imports and helpers add no runtime work', () => {
	const binary = compile(`import {Buffer} from '@uvm/buffer';console.log(Buffer.from('uVM').toString());`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC); assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.deepEqual(compile(`import {Buffer} from '@uvm/buffer';function unused(){return Buffer.alloc(8);}console.log('old');`), compile(`console.log('old');`));
});

test('ArrayBuffer views share storage while typed-array slices and constructors copy', () => compare(`
	const storage=new ArrayBuffer(8);const bytes=new Uint8Array(storage);bytes.set([1,2,3,4]);
	const view=new Uint8Array(storage,1,3);const copy=bytes.slice(1,4);const converted=new Uint16Array(view);
	view[0]=99;console.log(bytes.join(),copy.join(),converted.join());
	console.log(view.buffer===storage,view.length,view.byteLength,view.byteOffset,ArrayBuffer.isView(view));
	const independent=storage.slice(1,4);console.log(new Uint8Array(independent).join(),independent===storage);
	console.log(bytes instanceof Uint8Array,storage instanceof ArrayBuffer,new DataView(storage) instanceof DataView);
`));

test('numeric typed-array conversion matches JavaScript including clamping and float32 rounding', () => compare(`
	function integers(){const a=new Int8Array([-129,-1,127,128,257]);const b=new Uint16Array([-1,65536,1.9]);console.log(a.join(),b.join());
		const c=new Int32Array([2147483648,4294967295]);const d=new Uint32Array([-1,4294967296]);console.log(c.join(),d.join());}
	function floats(){const a=new Uint8ClampedArray([-2,0.5,1.5,2.5,3.5,300]);const b=new Float32Array([1.1,3.5]);const c=new Float64Array([1.1]);console.log(a.join(),new DataView(b.buffer).getUint32(0,true),b[1],c[0]);}
	integers();floats();
`));

test('indexed writes evaluate receiver and index once before RHS and return the stored machine value', () => {
	const result = run(`
	const bytes=new Uint8Array(3);let calls=0;let index=0;
	function get(){calls++;return bytes;}function next(){return index++;}function value(){console.log('rhs',calls,index);return 300;}
	console.log('assignment',get()[next()]=value());console.log('compound',get()[next()]+=258);
	console.log('post',get()[0]++,'pre',++get()[1]);console.log(bytes.join(),calls,index);
	`);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.logs, ['rhs 1 1', 'assignment 44', 'compound 2', 'post 44 pre 3', '45,3,0 4 2']);
});

test('overlapping set, copyWithin, reverse, subarray and large literal initialization work', () => {
	compare(`const a=Uint16Array.of(1,2,3,4,5);a.set(a.subarray(0,3),1);console.log(a.join('-'));a.copyWithin(0,2,5);a.reverse();console.log(a.join(),a.at(-1),Uint16Array.BYTES_PER_ELEMENT,a.BYTES_PER_ELEMENT);
		const b=Uint8Array.from([257,-1,3]);console.log(b.join());`);
	const values = Array.from({ length: 512 }, (_, i) => i % 256);
	const result = run(`const b=Buffer.from([${values}]);console.log(b.length,b[511]);`);
	assert.equal(result.status, 0, result.stderr); assert.deepEqual(result.logs, ['512 255']);
});

test('DataView endian and floating point operations match JavaScript', () => compare(`
	function integers(){const a=new ArrayBuffer(12);const v=new DataView(a,2,8);v.setUint16(0,0x1234);v.setInt16(2,-1234,true);v.setUint32(4,0x12345678,true);console.log(Buffer.from(a).toString('hex'));console.log(v.getUint16(0),v.getInt16(2,true),v.getUint32(4,true),v.byteOffset,v.byteLength);}
	function floats(){const a=new ArrayBuffer(16);const v=new DataView(a);v.setFloat32(0,1.25);v.setFloat64(4,-3.5,true);v.setInt8(12,-1);console.log(v.getFloat32(0),v.getFloat64(4,true),v.getInt8(12),v.getUint8(12));}
	integers();floats();
`));

test('Buffer text encoding, aliased slices, writes, copying and concatenation match Node', () => compare(`
	function text(){const b=Buffer.from('hé🙂');console.log(b.toString('hex'),b.toString('base64'),Buffer.byteLength('hé🙂'));console.log(Buffer.from(b.toString('base64'),'base64').toString());console.log(Buffer.from('ff0012','hex').toString('hex'));}
	function slices(){const b=Buffer.from([1,2,3]);const v=b.slice(1);const copy=Buffer.from(v);v[0]=9;console.log(b.toString('hex'),copy.toString('hex'),Buffer.isBuffer(v));console.log(Buffer.concat([b,copy],7).toString('hex'));}
	function writes(){const b=Buffer.alloc(8,'ab');console.log(b.toString());console.log(b.write('uvm',1,'utf8'));b.fill('ff',4,'hex');console.log(b.toString('hex'));const c=Buffer.alloc(6);console.log(b.copy(c,1,0,4),c.toString('hex'),b.equals(c),Buffer.compare(b,c));}
	text();slices();writes();
`));

test('Buffer numeric endian methods and return values match Node', () => compare(`
	function ints(){const b=Buffer.alloc(10);console.log(b.writeUInt16BE(0x1234),b.writeInt16LE(-1234,2),b.writeUInt32LE(0x12345678,4));console.log(b.toString('hex'));console.log(b.readUInt16BE(),b.readInt16LE(2),b.readUInt32LE(4));}
	function floats(){const b=Buffer.alloc(12);console.log(b.writeFloatBE(1.25),b.writeDoubleLE(-3.5,4));console.log(b.readFloatBE(),b.readDoubleLE(4));}
	ints();floats();
`));

test('serial receive buffers remain immutable and can be copied into mutable UART output', () => {
	const source = `import {uart} from '@uvm/hardware';const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
		serial.onData(received=>{const copy=Buffer.from(received);copy[0]++;console.log(received.toString('hex'),copy.toString('hex'));serial.write(copy);serial.write(new Uint8Array(copy.buffer,1,2));});`;
	const result = run(source, ['serial 1 414243']); assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.logs, ['414243 424243']);
	assert.equal(result.replies.flatMap(reply => reply.serialTx).map(record => record.data).join(''), '4242434243');
	assert.throws(() => compile(source.replace('const copy=Buffer.from(received);', 'received[0]=0;const copy=Buffer.from(received);')), /only permits reading|read.only/);
});

test('out-of-range .at returns undefined while direct reads, writes and DataView trap', () => {
	const normal = run(`const b=new Uint8Array(1);console.log(b.at(2)===undefined,b[0]);`);
	assert.equal(normal.status, 0, normal.stderr); assert.deepEqual(normal.logs, ['true 0']);
	for (const op of ['console.log(b[i])', 'b[i]=4']) {
		const bad = run(`function access(i:i32){const b=new Uint8Array(1);${op};}access(2);`);
		assert.equal(bad.status, 1, bad.stderr); assert.equal(bad.replies[0].faulted, true);
	}
	const fault = run(`try { new DataView(new ArrayBuffer(1)).getUint32(0); } catch(error) { console.log('caught'); } finally {console.log('finally');}`);
	assert.equal(fault.status, 1); assert.equal(fault.replies[0].faulted, true); assert.deepEqual(fault.logs, []);
});

test('unsupported binary-memory operations and transitive mutable bindings fail explicitly', () => {
	assert.throws(() => compile(`const a:u8[]=[1,2];Buffer.from(a);`), /Dynamic ordinary array/);
	// Element copies convert to the destination width. Reject incompatible
	// source elements and keep the conversion behavior for numeric sources.
	compare(`const a=[257,258];const b=new Uint8Array(a),c=Uint8Array.from(a);console.log(b.join(),c.join());`);
	assert.throws(() => compile(`const a=['x'];new Uint8Array(a);`), /numeric|assignable|overload/);
	assert.throws(() => compile(`const a=['x'];Uint8Array.from(a);`), /numeric|assignable|overload/);
	compare(`const a:u8[]=[1,2];const b=new Uint8Array(a),c=Uint8Array.from(a);a[0]=3;console.log(b.join(),c.join());`);
	assert.throws(() => compile(`const b=new BigInt64Array(4);`), /Cannot find name.*BigInt64Array/);
	compare(`const Buffer={alloc:()=>1};console.log(Buffer.alloc());`);
	assert.throws(() => compile(`function fill(offsetOrEncoding:i32|'utf8'){Buffer.alloc(4).fill('x',offsetOrEncoding);}fill(1);`), /statically known string or numeric/);
	assert.throws(() => compile(`interface Forged {readonly length:i32;readonly [index:i32]:u8;}function size(value:Forged){return value.length;}console.log(size(new Uint8Array(4)));`), /opaque|binary|interface|Runtime function values/i);
	const ui = `import {createDisplay} from '@uvm/display';import {render,View,Text} from '@uvm/ui';
		function read():u8{const b=new Uint8Array(1);return b[0];}
		function App(){return <View><Text>{read()}</Text></View>;}const display=createDisplay({driver:'virtual',width:10,height:10});render(App,{display});`;
	assert.throws(() => compile(ui), /Reactive|reactive|effect|pure/);
});

test('Buffer constructor identity and dynamic encoding strings remain supported', () => compare(`
	function encoding(): 'hex'|'utf8' {return 'hex';}
	const b=Buffer.alloc(4);b.fill('ff',encoding());console.log(b.toString('hex'));
	console.log(b.write('4142',encoding()),b.toString('hex'),b instanceof Buffer,b instanceof Uint8Array);
`));
