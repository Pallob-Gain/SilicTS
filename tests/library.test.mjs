// SilicTS ordinary library integration tests. Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, {before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {compileSource} from '../compiler/index.mjs';
import {libraryCases} from './library-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),output=join(root,'out');
const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
let temporary,sequence=0;
before(()=>{mkdirSync(output,{recursive:true});temporary=mkdtempSync(join(output,'library-test-'));});
after(()=>{if(temporary){assert.equal(dirname(resolve(temporary)),output);rmSync(temporary,{recursive:true,force:true});}});
for(const fixture of libraryCases)test(fixture.name,()=>{
	const binary=compileSource(fixture.source,{fileName:join(temporary,'main.ts'),files:fixture.files??{}});
	assert.equal(binary.toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);
	const file=join(temporary,`${sequence++}.uvm`);writeFileSync(file,binary);
	const result=spawnSync(runtime,[file],{cwd:root,input:'quit\n',encoding:'latin1',timeout:10000,windowsHide:true});
	assert.equal(result.error,undefined);assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
	const replies=decodeOutput(result.stdout);
	assert.ok(replies.every(reply=>!reply.faulted),result.stdout);
	assert.deepEqual(replies.flatMap(reply=>reply.logs??[]),fixture.logs);
});

test('computed destructuring keys retain narrowing checks across calls',()=>{
	const source=`function read(data:{a:number;b:number}){
			let key:'a'|'b'='a';
			function change(){key='b';}
			if(key==='a'){change();const {[key]:value}=data;console.log(value);}
		}
		read({a:1,b:2});`;
	const options={fileName:join(temporary,'computed-key.ts')};
	assert.doesNotThrow(()=>compileSource(source.replace('change();',''),options));
	assert.throws(()=>compileSource(source,options),/narrowing is invalid after a call/);
});

test('strict library sources reject accessors as records, array holes and unchecked tuple spreads',()=>{
	const getter='const source={get value(){return 4;}};';
	for (const [source,message] of [
		[getter+'const target={set value(value:number){}};Object.assign(target,source);',/Object\.assign sources need proven own data properties/],
		[getter+'const copy={...source};console.log(copy.value);',/Object spread requires a proven plain record/],
		['const sparse=[,2,,];console.log(sparse.length);',/Sparse array literals are forbidden/],
		[`const sum=(first:number,...tail:number[])=>first+tail.length;const inputs=[2,3,4];
			console.log(sum(...inputs as [number,...number[]]));`,/Unsafe type assertion: variadic tuple/],
	]) assert.throws(()=>compileSource(source,{fileName:join(temporary,'invalid.ts')}),message);
});
