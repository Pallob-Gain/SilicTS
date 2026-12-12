// SilicTS packed native memory compiler/interpreter/LLVM tests. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root, runtime, execute } from './thread-fixtures.mjs';
import { packedStorage, packedStorageLogs, exactAccess, exactAccessLogs, packedThreads, packedThreadLogs } from './packed-memory-fixtures.mjs';

mkdirSync(join(root,'out'),{recursive:true});
const directory=mkdtempSync(join(root,'out','packed-memory-'));
let sequence=0;
function compile(source,target='desktop') {
	const name=String(sequence++),input=join(directory,`${name}.uvm`);
	const bytes=compileSource(source,{fileName:join(directory,`${name}.ts`),target});
	writeFileSync(input,bytes);return {input,bytes,name};
}
for(const [name,source,logs,version=26] of [['packed arrays',packedStorage,packedStorageLogs],['exact 64-bit byte access',exactAccess,exactAccessLogs],['packed thread transfers',packedThreads,packedThreadLogs,34]]) {
	test(`${name} preserve exact values and memory aliasing`,async()=>{
		const app=compile(source);assert.equal(app.bytes.subarray(0,4).toString(),version===34?'UVMY':'UVMQ');
		assert.equal(app.bytes.readUInt16LE(4),version);
		assert.deepEqual((await execute(runtime,[app.input])).logs,logs);
	});
}
test('all native kinds use their specified packed widths',async()=>{
	for(const [type,width,value] of [['u8',1,'255'],['i8',1,'-128'],['u16',2,'65535'],['i16',2,'-32768'],['u32',4,'4294967295'],['i32',4,'-2147483648'],['u64',8,'18446744073709551615'],['i64',8,'-9223372036854775808'],['f32',4,'1.5'],['f64',8,'1.5']]) {
		const app=compile(`const values=new PackedArray<${type}>([${value}]);console.log(values[0],values.byteLength,values.BYTES_PER_ELEMENT);console.log('done');`);
		assert.deepEqual((await execute(runtime,[app.input])).logs,[`${value} ${width} ${width}`,'done']);
	}
});
test('pointer-sized packed elements follow the package target',async()=>{
	const source=`const unsigned=new PackedArray<usize>(1),signed=new PackedArray<isize>(1);console.log(unsigned.byteLength,signed.byteLength);console.log('done');`;
	for(const [target,width] of [['desktop',8],['hosyond-esp32s3-2.8cap',4]])
		assert.deepEqual((await execute(runtime,[compile(source,target).input])).logs,[`${width} ${width}`,'done']);
});
test('packed writes evaluate the receiver and key once before the value',async()=>{
	const app=compile(`const values=new PackedArray<u8>([254]);let calls=0,keys=0;
		function array(){calls++;return values;}function key(){keys++;return 0;}
		function value():u8{console.log('rhs',calls,keys);return 1;}
		array()[key()]+=value();console.log('result',array()[key()]++,values[0],calls,keys);console.log('done');`);
	assert.deepEqual((await execute(runtime,[app.input])).logs,['rhs 1 1','result 255 0 2 2','done']);
});
test('packed constructors and stores reject invalid element types and constants',()=>{
	for(const source of [
		`const values=new PackedArray<number>(1);`,
		`const values=new PackedArray(1);`,
		`const values=new PackedArray<u8>([256]);`,
		`const values=new PackedArray<u8>({length:1,0:2});`,
		`function read(values:PackedArray<number>){return values[0];}console.log(read(new PackedArray<u8>(1)));`,
		`const values=new PackedArray<u8>(1);values[0]=1.5;`,
		`const values=new PackedArray<u64>(1);values[0]=i64(1);`,
		`const view=new DataView(new ArrayBuffer(8));view.setU64(0,-1);`,
	])assert.throws(()=>compile(source));
});
test('packed writes require explicit dynamic conversion and discard void setters',()=>{
	assert.throws(()=>compile(`const values=new PackedArray<u8>(1);let x=300;x+=0;values[0]=x;`),
		/native numeric kinds are disjoint: number cannot become u8/);
	assert.throws(()=>compile(`const view=new DataView(new ArrayBuffer(8));console.log(typeof view.setU64(0,81985529216486895,true));`),
		/A void result cannot be stored/);
});
test('invalid dynamic packed writes, alignment and byte accesses trap',async()=>{
	for(const source of [
		`const values=new PackedArray<u8>(1);let x=300;x+=0;values[0]=u8(x);`,
		`const values=new PackedArray<u16>(new ArrayBuffer(8),1);console.log(values.length);`,
		`const view=new DataView(new ArrayBuffer(8));console.log(view.getU64(1));`,
		`const bytes=Buffer.alloc(8);bytes.writeUInt64LE(1,1);`,
	])assert.equal((await execute(runtime,[compile(source).input],{fault:true})).snapshots.at(-1).faulted,true);
});
test('ordinary typed arrays retain their existing conversion and package behavior',async()=>{
	const app=compile(`const bytes=new Uint8Array([257,-1,1.9]);console.log(bytes.join(','));console.log('done');`);
	assert.equal(app.bytes.subarray(0,4).toString(),'UVMQ');
	assert.deepEqual((await execute(runtime,[app.input])).logs,['1,255,1','done']);
});

let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
test('packed memory executes identically in LLVM at O0 and O2',{
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:600000,
},async()=>{
	assert.ok(clang,missing);let first=true;
	for(const opt of ['0','2'])for(const [source,logs] of [[packedStorage,packedStorageLogs],[exactAccess,exactAccessLogs],[packedThreads,packedThreadLogs]]) {
		const app=compile(source);
		const native=await buildAot({input:app.input,output:join(directory,`${app.name}.exe`),clang,opt},{build:first,quiet:true});first=false;
		assert.deepEqual((await execute(native.output,[])).logs,logs);
	}
});
