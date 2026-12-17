// SilicTS language compatibility against Node and LLVM. No license selected.
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,mkdtempSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { buildAot,findClang } from '../tools/aot.mjs';
import { root,runtime,execute } from './thread-fixtures.mjs';
import { languageCases } from './language-compatibility-fixtures.mjs';

mkdirSync(join(root,'out'),{recursive:true});
const directory=mkdtempSync(join(root,'out','language-compatibility-'));let sequence=0;
function compile(source,files={}) {
	const name=String(sequence++),input=join(directory,`${name}.uvm`);
	const binary=compileSource(source,{fileName:join(directory,`${name}.ts`),files,target:'desktop'});
	writeFileSync(input,binary);return {name,input,binary};
}
function oracle(source) {
	const javascript=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
	const result=spawnSync(process.execPath,['--input-type=module','-e',javascript],{encoding:'utf8',windowsHide:true,timeout:10000});
	assert.equal(result.status,0,result.stderr);return result.stdout.trimEnd().split(/\r?\n/);
}
for(const fixture of languageCases)test(fixture.name,async()=>{
	const source=fixture.source+`\nconsole.log('done');`,expected=oracle(source),app=compile(source,fixture.files);
	assert.deepEqual((await execute(runtime,[app.input],{reset:true})).logs,[...expected,...expected]);
});
test('built-in iterable bindings consume elisions, rest and Unicode code points without custom protocols',async()=>{
	const source=`function select([a,,c=7,...tail]:Set<int>){console.log('set',a,c,tail.join(','));}
	const items=new Set([2,3,4,5]);select(items);select(new Set([9]));
	const cursor=items.values();const [first]=cursor;const [,third,...remaining]=cursor;
	console.log('iterator',first,third,remaining.join(','));
	const pairs=new Map<string,int>();pairs.set('alpha',4);pairs.set('beta',6);
	const [[key,value],...rest]=pairs;console.log('map',key,value,rest[0].join(':'));
	const empty=new Map<string,int>();const fallback:[string,int]=['empty',7];
	const [[k,v]=fallback]=empty;console.log('default',k,v);
	const [head,face,...end]='A😀B🌟';console.log('text',head,face,end.length,end.join(''));
	const [x,,z,...extra]=[1,2,3,4];console.log('array',x,z,extra.join(','));
	console.log('done');`;
	const expected=oracle(source),app=compile(source);
	assert.equal(app.binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);
	const exhausted=compile(`const empty=new Map<string,int>();const [[key,value]]=empty;console.log(key,value);`);
	const failure=await execute(runtime,[exhausted.input],{fault:true});
	assert.match(failure.snapshots.at(-1).failure.message,/null or undefined/);
	assert.throws(()=>compile(`const maybe=new Map<string,int|undefined>();const [[key,value]]=maybe;const required:int=value;`),
		/undefined.*is not assignable to type/);
	assert.deepEqual((await execute(runtime,[app.input],{reset:true})).logs,[...expected,...expected]);
});
test('strict object patterns reject unchecked operands, unproven rest sources and rest writes',()=>{
	assert.throws(()=>compile('const {...rest}=null;'),/Rest types may only be created from object types/);
	assert.throws(()=>compile('const {}=undefined;'),/Object is possibly 'undefined'/);
	for(const source of [`const {...rest}=null as any;`,`const {}=undefined as any;`,`let rest={};({...rest}=null as any);`])
		assert.throws(()=>compile(source),/any is forbidden/);
	for(const source of [
		'const {...rest}={get a(){return 1;}};',
		'function read({a,...rest}:{a:int,b:int}){return rest.b;}',
	]) assert.throws(()=>compile(source),/Object rest needs a proven plain-record source/);
	for(const source of ['let rest={};({...rest}=null);','let rest={};({...rest}={a:1});','let rest:int[]=[];[...rest]=[1];'])
		assert.throws(()=>compile(source),/Rest assignment requires a complete own-field/);
});
test('do while obeys explicit instruction budgets',async()=>{
	const app=compile(`do{}while(true);`);
	const result=await execute(runtime,[app.input,'--budget','100'],{fault:true});
	assert.match(result.snapshots.at(-1).failure.message,/budget|instruction/i);
});
test('hoisted nested declarations preserve captured lexical TDZ',async()=>{
	assert.throws(()=>compile('function outer(){read();let value=4;function read(){console.log(value);}}outer();'),/reads value before initialization/);
	// An indirect call still needs the captured cell's runtime TDZ check.
	const app=compile(`function invoke(callback:()=>void){callback();}function outer(){invoke(read);let value=4;function read(){console.log(value);}}outer();`);
	const result=await execute(runtime,[app.input],{fault:true});
	assert.match(result.snapshots.at(-1).failure.message,/initializ|temporal|lexical/i);
});
test('enum imports reexports and const enum indexing preserve module identity',async()=>{
	const files={
		'enums.ts':`export enum Color{Red=2,Blue=4}export const enum Code{Ok=200}export function color(){return Color;}`,
		'api.ts':`export {Color as Paint,Code,color} from './enums';`,
	};
	const app=compile(`import {Paint,Code,color} from './api';import * as enums from './enums';console.log(Paint.Red,Paint[4],Code['Ok'],Paint===color(),Paint===enums.Color);console.log('done');`,files);
	assert.deepEqual((await execute(runtime,[app.input])).logs,['2 Blue 200 true true','done']);
});
test('destructuring preserves exact primitive values and diagnoses implicit narrowing',async()=>{
	for(const assignment of [`[value]=[u64('9007199254740993')];`,`({value}={value:u64('9007199254740993')});`]) {
		const narrowed=`let value:i32=0;${assignment}console.log(value);console.log('done');`;
		assert.throws(()=>compileSource(narrowed,{target:'desktop',warningsAsErrors:true}),
			/Implicit conversion from 'u64' to 'i32' keeps only the low 32 bits/);
		assert.deepEqual((await execute(runtime,[compile(narrowed).input])).logs,['1','done']);
	}
	const source=`let value:u64=u64(0);[value]=[u64('9007199254740993')];console.log(value);({value}={value:u64('18446744073709551615')});console.log(value);console.log('done');`;
	assert.deepEqual((await execute(runtime,[compile(source).input])).logs,['9007199254740993','18446744073709551615','done']);
});
let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
test('LLVM executes the compatibility fixtures at O0 and O2',{
	// This bounds the whole batch of native compile/link runs. The executable
	// execution deadline in execute() remains independent and unchanged.
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:1200000,
},async context=>{
	assert.ok(clang,missing);let first=true;
	for(const opt of ['0','2'])for(const fixture of languageCases) {
		await context.test(`${fixture.name} at O${opt}`,async()=>{
			const source=fixture.source+`\nconsole.log('done');`,expected=oracle(source),app=compile(source,fixture.files);
			const native=await buildAot({input:app.input,output:join(directory,`${app.name}.exe`),clang,opt},{build:first,quiet:true});first=false;
			assert.deepEqual((await execute(native.output,[])).logs,expected,`${fixture.name} at O${opt}`);
		});
	}
});
