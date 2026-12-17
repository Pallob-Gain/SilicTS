// SilicTS RegExp interpreter/native conformance. Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, {before} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';
import {crc32} from '../compiler/bytecode.mjs';
import {compileRegExp} from '../compiler/regexp.mjs';
import {buildAot,findClang} from '../tools/aot.mjs';
import {root,runtime} from './thread-fixtures.mjs';
import {regexpCases} from './regexp-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
let directory,sequence=0;
before(()=>{mkdirSync(join(root,'out'),{recursive:true});directory=mkdtempSync(join(root,'out','regexp-'));});
function oracle(source){
	const logs=[];
	const javascript=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
	runInNewContext(javascript,{console:{log:(...args)=>logs.push(args.map(String).join(' '))}},{timeout:10000});
	return logs;
}
function compile(source){
	const id=sequence++,input=join(directory,`${id}.uvm`);
	const binary=compileSource(source,{fileName:join(directory,`${id}.ts`),target:'desktop'});writeFileSync(input,binary);
	return {id,input,binary};
}
function run(executable,args=[]){
	const result=spawnSync(executable,args,{cwd:root,windowsHide:true,input:'quit\n',encoding:'latin1',timeout:30000});
	assert.equal(result.error,undefined,result.error?.message);
	return {status:result.status,stderr:result.stderr,replies:decodeOutput(result.stdout)};
}
function logs(result){
	assert.equal(result.status,0,result.stderr||JSON.stringify(result.replies));
	assert.ok(result.replies.every(reply=>!reply.faulted),JSON.stringify(result.replies));
	return result.replies.flatMap(reply=>reply.logs??[]);
}
for(const fixture of regexpCases)test(`RegExp interpreter: ${fixture.name}`,()=>{
	const app=compile(fixture.source);assert.equal(app.binary.toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);
	assert.deepEqual(logs(run(runtime,[app.input])),oracle(fixture.source));
});
test('RegExp rejects unsupported syntax and runtime pattern creation at build time',()=>{
	for(const source of [
		`console.log(/(a)\\1/.test('aa'));`, `console.log(/(?=a)a/.test('a'));`, `console.log(/(a?)*/.test('a'));`,
		`console.log(/a/u.test('a'));`,`console.log(/a/d.test('a'));`,`function make(text:string){return new RegExp(text);}console.log(make('a').test('a'));`,
	])assert.throws(()=>compile(source),/RegExp|regular expression|static|Unsupported/);
});
test('unused RegExp helpers preserve the previous package and corrupt programs are rejected',()=>{
	const baseline=compile('console.log(1);').binary;
	assert.deepEqual(compile('console.log(1);function unused(){return /a/g;}').binary,baseline);
	const app=compile(`console.log(/ab/g.test('ab'));`);
	const offset=app.binary.indexOf(Buffer.from('RXP1'));assert.ok(offset>16);
	const bad=Buffer.from(app.binary);bad[offset+6]=255;bad.writeUInt32LE(crc32(bad.subarray(16)),12);
	const file=join(directory,'bad-regexp.uvm');writeFileSync(file,bad);
	const result=spawnSync(runtime,[file],{cwd:root,windowsHide:true,input:'quit\n',encoding:'latin1',timeout:10000});
	assert.notEqual(result.status,0);assert.match(result.stderr+result.stdout,/RegExp.*(metadata|bound|target)/i);
});
test('RegExp execution never silently substitutes replacement characters for lone-surrogate captures',()=>{
	const result=run(runtime,[compile(`console.log(/./.exec('😀'));`).input]);
	assert.notEqual(result.status,0);assert.match(JSON.stringify(result.replies)+result.stderr,/surrogate|UTF-16/i);
});
test('RegExp adversarial matching has a deterministic bounded-work failure',()=>{
	const result=run(runtime,[compile(`const input='a'.repeat(65536);console.log(/a{0,100}b/.test(input));`).input]);
	assert.notEqual(result.status,0);assert.match(JSON.stringify(result.replies)+result.stderr,/RegExp matching work limit exceeded/);
});
test('RegExp bounded randomized corpus agrees with Node captures and priorities',()=>{
	let seed=0x5eed1234;
	const random=count=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%count;};
	const atoms=['a','b','[ab]','[^a]','[a-z]','\\d','\\w','.','é'];
	function pattern(depth){
		if(depth===0)return atoms[random(atoms.length)];
		const choice=random(5);
		if(choice===0)return pattern(depth-1)+pattern(depth-1);
		if(choice===1)return '('+pattern(depth-1)+'|'+pattern(depth-1)+')';
		if(choice===2)return '(?:'+pattern(depth-1)+')'+['*','+','?','{1,3}','+?','{0,2}?'][random(6)];
		if(choice===3)return '('+pattern(depth-1)+')';
		return pattern(0);
	}
	const inputs=['','a','b','aaab','ababa','éa','AAB','123',' a b ','a\nb','\r\na'];
	for(let index=0;index<20;index++){let text='';for(let n=random(12);n>0;n--)text+='abAB12 é\n'[random(9)];inputs.push(text);}
	const expressions=[];
	for(let attempt=0;expressions.length<80&&attempt<1000;attempt++){
		const source=(random(5)===0?'^':'')+pattern(3)+(random(5)===0?'$':''),flags=['','i','m','s','im'][random(5)];
		try{compileRegExp(source,flags);expressions.push([source,flags]);}catch{}
	}
	assert.equal(expressions.length,80);
	const source=expressions.map(([expression,flags],index)=>`function corpus${index}(){const expression=/${expression}/${flags};let hash=0;for(const input of ${JSON.stringify(inputs)}){const match=expression.exec(input);const text=match===null?'null':JSON.stringify(match)+':'+match.index;for(const character of text){hash=(hash*31+character.charCodeAt(0))|0;}}console.log(hash);}corpus${index}();`).join('\n');
	assert.deepEqual(logs(run(runtime,[compile(source).input])),oracle(source));
});
let clang,missing;
try{clang=findClang();}catch(error){missing=error.message;}
test('RegExp LLVM native results agree with Node and interpreter',{skip:!clang&&!process.env.UVM_REQUIRE_LLVM},async()=>{
	assert.ok(clang,missing);
	const source=regexpCases.map((fixture,index)=>`function regexpCase${index}(){${fixture.source}}regexpCase${index}();`).join('\n');
	const app=compile(source),output=join(directory,process.platform==='win32'?'regexp-native.exe':'regexp-native'),ir=join(directory,'regexp-native.ll');
	await buildAot({input:app.input,output,clang,emitIr:ir},{quiet:true});
	assert.deepEqual(logs(run(output)),oracle(source));
	const code=readFileSync(ir,'utf8');assert.match(code,/uvm_aot_value_op/);assert.doesNotMatch(code,/@uvm_aot_interpret|@uvm_aot_dispatch/);
});
