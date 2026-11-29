// SilicTS native LLVM sockets/HTTP parity with the interpreter. No project license yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,writeFile } from 'node:fs/promises';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot,findClang } from '../tools/aot.mjs';
import {startHost,tcpSource,webSource,pageSource,assetText,tcpConversation,webConversation} from './network-fixtures.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');let clang,missing;
try{clang=findClang();}catch(error){missing=error.message;}
test('LLVM AOT resumes real TCP and HTTP operations with the same SDK behavior',{
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:600000,
},async()=>{
	assert.ok(clang,missing);await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','network-aot-'));
	let build=true;
	for(const [name,source,conversation] of [['tcp',tcpSource,tcpConversation],['web',webSource,webConversation]]){
		const input=join(directory,`${name}.uvm`);
		let publicDir;if(name==='web'){publicDir=join(directory,'public');await mkdir(publicDir);await writeFile(join(publicDir,'asset.css'),assetText);}
		await writeFile(input,compileSource(source,{fileName:join(directory,'main.ts'),files:{'page.jsx':pageSource},target:'desktop',publicDir}));
		for(const opt of ['0','2']){
			const result=await buildAot({input,clang,opt,output:join(directory,`${name}-${opt}${process.platform==='win32'?'.exe':'.native'}`)},{build,quiet:true});build=false;
			const host=startHost(result.output,[],root);try{await conversation(host);}finally{await host.stop();}
		}
	}
});
