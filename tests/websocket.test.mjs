// SilicTS compiled WebSocket server against real masked wire frames. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {compileSource} from '../compiler/index.mjs';
import {startHost} from './network-fixtures.mjs';
import {websocketSource,websocketConversation,clientFrame,request,peer,upgradePeer} from './websocket-fixtures.mjs';
const root=resolve(import.meta.dirname,'..');
const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
async function fixture(){await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','websocket-'));const input=join(directory,'app.uvm');await writeFile(input,compileSource(websocketSource,{fileName:join(directory,'main.ts'),target:'desktop'}));return startHost(runtime,[input],root);}
test('WebSocket preserves coalesced input, fragments, binary data, ping/pong and close', {timeout:60000},async()=>{const host=await fixture();try{await websocketConversation(host);}finally{await host.stop();}});
test('WebSocket refuses disallowed Origins and invalid upgrade requests before taking ownership', {timeout:60000},async()=>{
	const host=await fixture();try{const port=await host.port();for(const [options,status] of [
		[{origin:'http://other.test'},403],[{origin:''},403],[{version:'HTTP/1.0'},400],[{key:'AA=='},400],[{protocol:'unoffered'},400],
		[{extra:'Content-Length: 1\r\n'},400],
	]){const connection=await peer(port);try{const reply=await connection.handshake(request(port,options));assert.match(reply,new RegExp('^HTTP/1.1 '+status+' '));}finally{connection.destroy();}}
	}finally{await host.stop();}
});
test('WebSocket fails malformed frames with bounded protocol close codes', {timeout:90000},async()=>{
	const host=await fixture();try{const port=await host.port();for(const [bytes,code] of [
		[clientFrame(1,'unmasked',{masked:false}),1002],[clientFrame(1,'reserved',{extra:64}),1002],
		[clientFrame(3,'reserved opcode'),1002],[clientFrame(0,'no start'),1002],
		[clientFrame(9,'fragmented control',{final:false}),1002],[clientFrame(1,'x',{lengthCode:126}),1002],
		[clientFrame(1,'x',{lengthCode:127}),1002],[Buffer.from([0x82,0xff,0x80,0,0,0,0,1,0,0]),1002],
		[clientFrame(1,Buffer.from([0xc0,0xaf])),1007],[clientFrame(8,Buffer.from([3,237])),1002],
		[clientFrame(8,Buffer.from([0])),1002],[clientFrame(8,Buffer.from([3,232,0xc0,0xaf])),1007],
		[Buffer.from([0x82,0xfe,0x40,0x00]),1009],
	]){const connection=await upgradePeer(port);try{connection.socket.write(bytes);const reply=await connection.frame();assert.equal(reply.opcode,8);assert.equal(reply.bytes.readUInt16BE(),code);await connection.wait(()=>connection.closed);}finally{connection.destroy();}}
	}finally{await host.stop();}
});
test('WebSocket timeout and runtime reset close pending reads and release connections', {timeout:60000},async()=>{
	const host=await fixture();let connection;
	try{const port=await host.port();connection=await upgradePeer(port,{path:'/timeout',protocol:''});await connection.wait(()=>connection.closed);await host.waitLog(log=>log==='TIMEOUT true');connection.destroy();
		connection=await upgradePeer(port);const at=host.logs.length;host.child.stdin.write('reset\n');await connection.wait(()=>connection.closed);assert.notEqual(await host.port(at),port);
	}finally{connection?.destroy();await host.stop();}
});
test('plain HTTP programs do not link optional WebSocket or TLS native operations',()=>{
	const binary=compileSource(`import {createApp} from '@silicts/web';const app=createApp();app.get('/',async(request,response)=>{await response.text('ok');});await app.listen({port:8080});`,{fileName:join(root,'out','plain-http.ts'),target:'desktop'});
	assert.equal(binary.includes(Buffer.from('silicts.ws.')),false);assert.equal(binary.includes(Buffer.from('silicts.tls.')),false);
});
