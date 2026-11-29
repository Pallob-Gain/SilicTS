// SilicTS WebSocket wire behavior through LLVM and TLS. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {compileSource} from '../compiler/index.mjs';
import {buildAot,findClang} from '../tools/aot.mjs';
import {startHost} from './network-fixtures.mjs';
import {websocketSource,websocketConversation,upgradePeer} from './websocket-fixtures.mjs';
const root=resolve(import.meta.dirname,'..');let clang,missing;
try{clang=findClang();}catch(error){missing=error.message;}

test('LLVM O0/O2 WebSocket and certificate-verified WSS preserve messages and release reset connections',{
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:600000,
},async()=>{
	assert.ok(clang,missing);await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','websocket-aot-'));
	const [certificate,privateKey,ca]=await Promise.all(['server.pem','server-key.pem','ca.pem'].map(name=>readFile(join(root,'tests','fixtures','tls',name),'utf8')));
	const secure=websocketSource.replace("import {createApp}","import {listen} from '@silicts/https';\nimport {createApp}").replace("const server=await app.listen({host:'127.0.0.1',port:0});",`const server=await listen({host:'127.0.0.1',port:0,certificate:${JSON.stringify(certificate)},privateKey:${JSON.stringify(privateKey)}});server.serve((request,response)=>app.handle(request,response));`);
	let build=true;
	for(const [name,source,tls] of [['ws',websocketSource,undefined],['wss',secure,{ca}]]){
		const input=join(directory,name+'.uvm');await writeFile(input,compileSource(source,{fileName:join(directory,'main.ts'),target:'desktop'}));
		for(const opt of ['0','2']){
			const result=await buildAot({input,clang,opt,output:join(directory,`${name}-${opt}${process.platform==='win32'?'.exe':'.native'}`)},{build,quiet:true});build=false;
			const host=startHost(result.output,[],root);let connection;
			try{
				await websocketConversation(host,tls);
				connection=await upgradePeer(await host.port(),{},Buffer.alloc(0),tls);
				const offset=host.logs.length;host.child.stdin.write('reset\n');await connection.wait(()=>connection.closed);await host.port(offset);
			}finally{connection?.destroy();await host.stop();}
		}
	}
});
