// SilicTS language dependency and AOT identity checks. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {compileSource} from '../compiler/index.mjs';
import {root} from './thread-fixtures.mjs';
import {firmwareComponents,firmwareFeatures} from '../tools/firmware-features.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
const emitter=join(root,'target','debug',process.platform==='win32'?'uvm-aot.exe':'uvm-aot');
mkdirSync(join(root,'out'),{recursive:true});
const directory=mkdtempSync(join(root,'out','language-v33-'));
let sequence=0;
function inspect(source){
	const id=sequence++,input=join(directory,`${id}.uvm`);
	const binary=compileSource(source,{fileName:join(directory,`${id}.ts`),target:'desktop'});writeFileSync(input,binary);
	const result=spawnSync(emitter,[input,'--describe'],{cwd:root,windowsHide:true,encoding:'latin1',timeout:10000});
	assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
}
test('verified constant dependencies select BigInt and RegExp without unrelated firmware features',()=>{
	for(const [source,expected] of [
		['console.log(17);',[]],['console.log(18446744073709551616n);',['bigint']],
		['console.log(/a/.test("a"));',['regexp']],['console.log(1n,/a/.test("a"));',['bigint','regexp']]]){
		const description=inspect(source);assert.deepEqual(description.languageFeatures,expected);
		const headless=firmwareFeatures({application:{display:null,touch:null}});
		assert.deepEqual(firmwareComponents(headless,{languageFeatures:description.languageFeatures,valueOperations:description.valueOperations}).cargoFeatures,expected);
	}
});


test('dynamic numeric updates honor ECMAScript whitespace without selecting BigInt',()=>{
	const source=`let value:any='\\uFEFF4\\uFEFF';const previous=value++;console.log(previous,value);`;
	const id=sequence++,input=join(directory,`${id}.uvm`);
	writeFileSync(input,compileSource(source,{fileName:join(directory,`${id}.ts`),target:'desktop'}));
	const executable=join(root,'target','debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
	const result=spawnSync(executable,[input],{cwd:root,windowsHide:true,encoding:'latin1',input:'quit\n',timeout:10000});
	assert.equal(result.status,0,result.stderr);
	const replies=decodeOutput(result.stdout);
	assert.ok(replies.every(reply=>!reply.faulted));
	assert.deepEqual(replies.flatMap(reply=>reply.logs??[]),['4 5']);
	const description=inspect(source);
	assert.deepEqual(description.languageFeatures,[]);
	assert.ok(description.valueOperations.includes(139));
	const selected=firmwareComponents(firmwareFeatures({application:{display:null,touch:null}}),{languageFeatures:description.languageFeatures,valueOperations:description.valueOperations});
	assert.ok(!selected.cargoFeatures.includes('bigint'));
});
