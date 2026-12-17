// SilicTS global native numbers: compiler, interpreter and LLVM conformance.
// Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root, runtime, execute } from './thread-fixtures.mjs';
import { arithmetic, arithmeticLogs, boundaries, boundaryLogs, shared, sharedLogs } from './primitive-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

mkdirSync(join(root,'out'),{recursive:true});
const directory=mkdtempSync(join(root,'out','primitives-'));
let sequence=0;
function compile(source,target='desktop',options={}) {
	const name=String(sequence++);
	const input=join(directory,`${name}.uvm`);
	const bytes=compileSource(source,{fileName:join(directory,`${name}.ts`),target,...options});
	writeFileSync(input,bytes);
	return {input,bytes,name};
}

test('all twelve global numeric types preserve widths, precision and exact integer values',async()=>{
	const app=compile(arithmetic);
	assert.equal(app.bytes.subarray(0,4).toString(),'UVMe');
	assert.deepEqual((await execute(runtime,[app.input])).logs,arithmeticLogs);
});

test('typed fields, arrays, captures, parameters and async results preserve native kinds',async()=>{
	assert.deepEqual((await execute(runtime,[compile(boundaries).input])).logs,boundaryLogs);
});

test('exact native integers cross real-thread shared storage, queues and asynchronous joins',async()=>{
	assert.deepEqual((await execute(runtime,[compile(shared).input])).logs,sharedLogs);
});

test('usize and isize use the compiled target width in the interpreter',async()=>{
	const source=`let value:usize=usize(4294967295);value++;console.log('size',value);console.log('done');`;
	assert.deepEqual((await execute(runtime,[compile(source,'ES3C28P').input])).logs,['size 0','done']);
	assert.deepEqual((await execute(runtime,[compile(source,'desktop').input])).logs,['size 4294967296','done']);
});

test('inferred integers promote narrow operands and fractional literals select floating division',async()=>{
	const app=compile(`console.log('promotions',16777216+1,1/2,1/2.0,u8(255)+u16(2));console.log('done');`);
	assert.equal(app.bytes.subarray(0,4).toString(),'UVMe');
	assert.deepEqual((await execute(runtime,[app.input])).logs,['promotions 16777217 0 0.5 257','done']);
});

test('typed UI state wraps through clicks and restores its exact kind on reset',()=>{
	const input=join(directory,'state.uvm');
	const bytes=compileSource(`import {createDisplay} from '@silicts/display';import {render} from '@silicts/ui';import {App} from './app';
		const display=createDisplay({driver:'virtual',width:320,height:240});render(App,{display});`,{
		fileName:join(directory,'state-main.ts'),target:'desktop',files:{'app.tsx':`
			import {View,Text,Button,state} from '@silicts/ui';
			export function App(){const count=state<u8>(255);return <View><Text>{count.value}</Text>
			<Button onClick={()=>{count.value++;}}>Increment</Button></View>;}`},
	});
	writeFileSync(input,bytes);
	const result=spawnSync(runtime,[input],{cwd:root,windowsHide:true,encoding:'latin1',input:'click 2\nreset\nquit\n',timeout:15000});
	assert.equal(result.status,0,result.stderr);
	const snapshots=decodeOutput(result.stdout);
	assert.ok(snapshots.every(snapshot=>!snapshot.faulted),result.stdout);
	assert.deepEqual(snapshots.slice(0,3).map(snapshot=>snapshot.widgets.find(widget=>widget.kind==='Text').text),['255','0','255']);
});

test('dynamic invalid integer conversions and division by zero fail explicitly',async()=>{
	for(const source of [
		`let value:i32=300;value+=0;console.log(u8(value));`,
		`let value:f64=1.5;value+=0;console.log(u32(value));`,
		`let divisor:i32=0;console.log(i32(1)/divisor);`,
	]){
		const result=await execute(runtime,[compile(source).input],{fault:true});
		assert.match(result.snapshots.at(-1).failure.message,/primitive|integer|zero|range|integral/i);
	}
});

test('implicit narrowing is diagnosed and unsafe assertions remain errors',async()=>{
	const source = `const a:u8=256;const b:i8=-129;const c:u32=0.5;console.log(a,b,c);console.log('done');`;
	assert.deepEqual((await execute(runtime,[compile(source).input])).logs,['0 127 0','done']);
	for(const [expression, diagnostic] of [
		['u8=256', /256 does not fit 'u8' and becomes 0/],
		['i8=-129', /-129 does not fit 'i8' and becomes 127/],
		['u32=0.5', /0\.5 is truncated or limited in 'u32' and becomes 0/],
	]) assert.throws(()=>compile('const value:'+expression+';console.log(value);','desktop',{warningsAsErrors:true}), diagnostic);
	assert.throws(()=>compile('let value:i32=1;console.log(value as u32);'), /i32 cannot become u32/);
	assert.throws(()=>compile('let value:number=1;console.log(value);'), /number/);
});

let clang,missing;
try{clang=findClang();}catch(error){missing=error.message;}
test('LLVM native integer and floating operations agree with the interpreter at O0 and O2',{
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:600000,
},async t=>{
	assert.ok(clang,missing);
	let first=process.env.UVM_TEST_AOT_NO_BUILD!=='1';
	for(const opt of ['0','2']) {
		for(const [label,source,logs] of [['arithmetic',arithmetic,arithmeticLogs],['boundaries',boundaries,boundaryLogs],['threads',shared,sharedLogs]]) {
			await t.test(`${label} at O${opt}`,async()=>{
				const app=compile(source);
				const ir=join(directory,`${app.name}.ll`);
				const native=await buildAot({input:app.input,output:join(directory,`${app.name}.exe`),clang,opt,emitIr:ir},{build:first,quiet:true});
				first=false;
				assert.deepEqual((await execute(native.output,[])).logs,logs);
				if(label==='arithmetic') {
					const text=readFileSync(ir,'utf8');
					assert.match(text,/fadd float/,'f32 arithmetic must reach plain single-precision IR');
					assert.match(text,/call float @llvm\.arithmetic\.fence\.f32/,'preserve intermediate rounding');
					assert.doesNotMatch(text,/llvm\.experimental\.constrained|strictfp/);
					assert.doesNotMatch(text,/\b(?:fadd|fsub|fmul|fdiv|frem|fneg|fcmp) (?:fast|reassoc|contract|arcp|afn|nnan|ninf|nsz)\b/);
					assert.match(text,/add i64/,'exact 64-bit integer arithmetic must reach native integer IR');
				}
			});
		}
	}
});

test('literal native integer constants fold without changing their exact kind or value',async()=>{
	// HUGE exceeds 2^53 and stays exact. LOW promotes to i32 for subtraction.
	const source=`const LIMIT:u32=4294967295;const LOW:i8=-128;const HUGE:u64=18446744073709551615;const SIZE:usize=6;
function show():void{console.log(''+(LIMIT+u32(1))+' '+(LOW-i8(1))+' '+HUGE+' '+(SIZE*usize(2)));}
show();console.log('done');`;
	assert.deepEqual((await execute(runtime,[compile(source,'ES3C28P').input])).logs,['0 -129 18446744073709551615 12','done']);
});

test('string concatenation with a native integer operand stays a string',async()=>{
	const source=`const marker:string='> ';let index:usize=usize(2);console.log(marker+(index+1)+'. item');console.log('done');`;
	assert.deepEqual((await execute(runtime,[compile(source,'ES3C28P').input])).logs,['> 3. item','done']);
});

test('string concatenation through a ternary-typed constant and a native integer stays a string',async()=>{
	const source=`let index:usize=usize(0);const marker=index===usize(0)?'> ':'  ';console.log(marker+(index+1)+'. item');console.log('done');`;
	assert.deepEqual((await execute(runtime,[compile(source,'ES3C28P').input])).logs,['> 1. item','done']);
});

test('generic shared payloads retain native widths at writes and callback returns', async () => {
	const sharedValue = "import {Shared} from '@silicts/thread';const value=new Shared<u64>(u64(1));";
	const source = sharedValue + `
		let n=1; value.write(n); console.log(value.read());
		value.update(()=>u32(2)); value.update(x=>x+u64('4294967296'));
		console.log(value.read()); console.log('done');`;
	assert.deepEqual((await execute(runtime,[compile(source).input])).logs,['1','4294967298','done']);
	assert.throws(() => compile(sharedValue + 'value.update(n=>f64(n));','desktop',{warningsAsErrors:true}),
		/Implicit conversion from 'f64' to 'u64'/);
});
