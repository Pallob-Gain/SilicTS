// SilicTS LLVM outbound HTTP/HTTPS parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { startHost } from './network-fixtures.mjs';
import { peer, clientSource, verifyClient } from './network-client-fixtures.mjs';
const root=resolve(import.meta.dirname,'..');let clang,missing;
try{clang=findClang();}catch(error){missing=error.message;}
test('LLVM O0/O2 HTTP and verified HTTPS clients preserve response framing and cleanup', {skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:600000},async()=>{
	assert.ok(clang,missing);await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','http-client-aot-'));let build=true;
	for(const secure of [false,true]) {
		const server=await peer(secure);
		try {
			const input=join(directory,`client-${secure}.uvm`);await writeFile(input,compileSource(clientSource(server.port,{secure,ca:server.ca}),{fileName:join(directory,'main.ts'),target:'desktop'}));
			for(const opt of ['0','2']) {
				const result=await buildAot({input,clang,opt,output:join(directory,`client-${secure}-${opt}${process.platform==='win32'?'.exe':'.native'}`)},{build,quiet:true});build=false;
				const app=startHost(result.output,[],root);
				try{await app.waitLog(log=>log==='DONE');verifyClient(app);}finally{await app.stop();}
			}
		}finally{await server.close();}
	}
});
