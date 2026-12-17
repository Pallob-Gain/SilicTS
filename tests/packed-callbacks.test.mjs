// SilicTS packed callback semantics and native execution. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root, runtime, execute } from './thread-fixtures.mjs';
mkdirSync(join(root, 'out'), { recursive: true });
const directory = mkdtempSync(join(root, 'out', 'packed-callbacks-'));
let sequence = 0;
function compile(source) {
	const id = sequence++, input = join(directory, `${id}.uvm`);
	const bytes = compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop' });
	writeFileSync(input, bytes); return { id, input, bytes };
}
const source = `
function mapTest() {
 const x=new PackedArray<u32>([1,2,3,4]); const y=x.map(v=>v*u32(3));
 console.log('map',y.join(','),x.join(','),y.byteLength);
 const f=new Float32Array([1.25,2.5]); console.log('float',f.map(v=>v*2).join(','));
}
function filterTest() {
 const x=new PackedArray<u64>([u64('9007199254740993'),u64(2),u64('18446744073709551615')]);
 const y=x.filter(v=>v>u64(2));console.log('filter',y.join(','),y.byteLength,y.buffer.byteLength);
 console.log('empty',x.filter(v=>false).length);
}
function reduceTest() {
 const x=new PackedArray<i32>([1,2,3]);
 console.log('reduce',x.reduce((a,b)=>a+b),x.reduce((a,b)=>a+b,i32(10)));
 console.log('initial',new Float64Array(0).reduce((a,b)=>a+b,f64(7)));
 try {new Float64Array(0).reduce((a,b)=>a+b);} catch(e) {if(e instanceof Error)console.log('error',e.name);}
}
function mutationTest() {
 const x=new Uint8Array([1,2,3]);let calls=0;
 const y=x.map((v,i,a)=>{calls++;if(i===0)a[1]=9;return v+256;});
 console.log('mutation',y.join(','),x.join(','),calls);
 const context:{factor:int}={factor:3};const z=x.map(function(this:{factor:int},v:u8):u8{return v*this.factor;},context);
 console.log('receiver',z.join(','));
}
function adapterTest(){
 const input=new Uint16Array([257,258]);
 // Preserve the narrow argument even when a local arrow could be inlined.
 const lower=(v:u8):int=>v+1;
 const doubles=new PackedArray<f64>([1.25,2.5]);
 const fractional=new Float64Array([1.25,2.5]);
 console.log('adapted',input.map(lower).join(','));
 console.log('accumulator',doubles.reduce((a,b)=>a+b,0.25),fractional.reduce((a,b)=>a+b,0.25),input.reduce((a,b)=>a+b,10));
}
function boundaryTest(){
 const x=new Uint16Array([1,2]);
 // A u8 callback return must narrow before writing to the
 // wider destination, where accidentally storing 256 or 257 is observable.
 const inline=x.map(v=>u8.wrap(v+255));
 const outlined=x.map((v):u8=>{return v+255;});
 const bytes=new PackedArray<u8>([1,2]);
 const inline8=bytes.map((v):u8=>v+255);
 const outlined8=bytes.map(function(v):u8{return v+255;});
 if(inline8.join(',')!==inline.join(',') || outlined8.join(',')!==outlined.join(',') ||
     inline8.byteLength!==2 || outlined8.byteLength!==2 || inline.byteLength!==4 || outlined.byteLength!==4)
     throw new Error('wrong callback result or element width');
 console.log('boundaries',inline.join(','),outlined.join(','));
 console.log('all',x.filter(v=>true).join(','));
}
mapTest();filterTest();reduceTest();mutationTest();adapterTest();boundaryTest();console.log('done');`;
const logs=['map 3,6,9,12 1,2,3,4 16','float 2.5,5','filter 9007199254740993,18446744073709551615 16 16','empty 0','reduce 6 16','initial 7','error TypeError','mutation 1,9,3 1,9,3 3','receiver 3,27,9','adapted 2,3','accumulator 4 4 525','boundaries 0,1 0,1','all 1,2','done'];
test('packed callbacks preserve exact widths, live reads, receivers and reductions', async()=>{
 const app=compile(source);assert.equal(app.bytes.readUInt16LE(4),40);
 assert.deepEqual((await execute(runtime,[app.input],{reset:true})).logs,[...logs,...logs]);
});
test('packed callbacks reject removed number annotations', ()=>{
 for(const callback of ['(v):number=>v+255','(v):number=>{return v+255;}'])
  assert.throws(()=>compile(`const x=new Uint16Array([1,2]);x.map(${callback});`),/number/);
});
let clang, missing;try{clang=findClang();}catch(error){missing=error.message;}
test('packed callbacks agree in interpreter and LLVM O0/O2', { timeout: 600000, skip: missing && process.env.UVM_REQUIRE_LLVM!=='1' ? missing : false }, async()=>{
 assert.ok(clang,missing);const app=compile(source);const interpreted=await execute(runtime,[app.input]);
 for(const opt of ['0','2']) {
  const built=await buildAot({input:app.input,output:join(directory,`native-${opt}${process.platform==='win32'?'.exe':'.native'}`),clang,opt},{quiet:true,build:opt==='0' && process.env.UVM_TEST_AOT_NO_BUILD!=='1'});
  const result=await execute(built.output,[]);assert.deepEqual(result.logs,logs);
  assert.equal(result.snapshots.at(-1).metrics.instructions,interpreted.snapshots.at(-1).metrics.instructions);
 }
});
