// SilicTS language compatibility against Node and LLVM. No license selected.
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
test('null and undefined object patterns retain fatal operand checks',async()=>{
	for(const source of [`const {...rest}=null as any;`,`const {}=undefined as any;`,`let rest={};({...rest}=null as any);`]) {
		const result=await execute(runtime,[compile(source).input],{fault:true});
		assert.match(result.snapshots.at(-1).failure.message,/property|object|undefined|null/i);
	}
});
test('do while obeys explicit instruction budgets',async()=>{
	const app=compile(`do{}while(true);`);
	const result=await execute(runtime,[app.input,'--budget','100'],{fault:true});
	assert.match(result.snapshots.at(-1).failure.message,/budget|instruction/i);
});
test('hoisted nested declarations preserve captured lexical TDZ',async()=>{
	const app=compile(`function outer(){read();let value=4;function read(){console.log(value);}}outer();`);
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
test('destructuring preserves exact primitive values and rejects implicit number erasure',async()=>{
	for(const source of [`let value=0;[value]=[u64('9007199254740993')];`,`let value=0;({value}={value:u64('9007199254740993')});`])
		assert.throws(()=>compile(source),/Number\(value\).*destructuring/);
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
