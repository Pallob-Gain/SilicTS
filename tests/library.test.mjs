// SilicTS ordinary library integration tests. Project license not selected.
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
	assert.equal(binary.toString('ascii',0,4),fixture.packageHeader??'UVMQ');
	const file=join(temporary,`${sequence++}.uvm`);writeFileSync(file,binary);
	const result=spawnSync(runtime,[file],{cwd:root,input:'quit\n',encoding:'latin1',timeout:10000,windowsHide:true});
	assert.equal(result.error,undefined);assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
	const replies=decodeOutput(result.stdout);
	assert.ok(replies.every(reply=>!reply.faulted),result.stdout);
	assert.deepEqual(replies.flatMap(reply=>reply.logs??[]),fixture.logs);
});
