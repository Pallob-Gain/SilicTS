// SilicTS compiled networking SDK with real localhost peers. No project license yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from 'node:net';
import { compileSource, compileSourceArtifact } from '../compiler/index.mjs';
import { startHost, tcpSource, webSource, pageSource, assetText, tcpConversation, webConversation } from './network-fixtures.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
async function fixture(source, assets='embedded') {
	await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','network-test-'));
	const input=join(directory,'app.uvm');
	let publicDir;
	if(source===webSource){publicDir=join(directory,'public');await mkdir(publicDir);await writeFile(join(publicDir,'asset.css'),assetText);}
	const artifact=compileSourceArtifact(source,{fileName:join(directory,'main.ts'),files:{'page.jsx':pageSource},target:'desktop',assets,publicDir});
	await writeFile(input,artifact.binary);
	if(artifact.assets.length){await mkdir(join(directory,'assets'));for(const asset of artifact.assets)await writeFile(join(directory,asset.path),asset.data);}
	return startHost(runtime,[input],root);
}
test('compiled TCP SDK supports concurrent read/write, immutable native bytes and EOF', {timeout:30000},async()=>{
	const host=await fixture(tcpSource);try{await tcpConversation(host);}finally{await host.stop();}
});
test('compiled web SDK routes, parses bounded bodies, streams escaped JSX, and handles concurrent requests', {timeout:60000},async()=>{
	const host=await fixture(webSource);try{await webConversation(host);}finally{await host.stop();}
});
test('HTTP file responses read relocated external resources in bounded chunks', {timeout:60000},async()=>{
	const host=await fixture(webSource,'external');try{await webConversation(host);}finally{await host.stop();}
});
test('reset/disposal closes old network resources and invalidates outstanding accepts', {timeout:30000},async()=>{
	const host=await fixture(`import {listen} from '@silicts/tcp';const server=await listen({host:'127.0.0.1',port:0});console.log('PORT',(await server.info()).port);await server.accept();console.log('BAD old accept');`);
	let peer;
	try {
		const oldPort=await host.port();const offset=host.logs.length;
		host.child.stdin.write('reset\n');const newPort=await host.port(offset);
		assert.notEqual(newPort,oldPort);
		await new Promise((resolve,reject)=>{peer=connect({host:'127.0.0.1',port:oldPort});peer.once('error',resolve);peer.once('connect',()=>{peer.destroy();reject(new Error('Reset left old listener alive'));});});
		assert.ok(!host.logs.includes('BAD old accept'));
	} finally {peer?.destroy();await host.stop();}
});
test('native timeouts and closing a listener settle all queued accepts without starving the scheduler', {timeout:30000},async()=>{
	const host=await fixture(`import {listen, type Socket} from '@silicts/tcp';
		const server=await listen({host:'127.0.0.1',port:0});
		try{await server.accept(10);}catch(error){console.log('TIMEOUT',error instanceof Error);}
		const pending:Promise<Socket>[]=[];
		for(let index=0;index<32;index++)pending.push(server.accept());
		const settled=Promise.allSettled(pending);
		await server.close();const results=await settled;let rejected=0;
		for(const result of results){if(result.status==='rejected')rejected++;}
		console.log('CLOSED',rejected);console.log('DONE');`);
	try{await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,['TIMEOUT true','CLOSED 32','DONE']);}finally{await host.stop();}
});
test('native network capabilities cannot be forged by TypeScript assertions',()=>{
	assert.throws(()=>compileSource(`import {Socket} from '@silicts/tcp';import type {NativeHandle} from '../sdk/net/types';new Socket(1 as unknown as NativeHandle);`,{fileName:join(root,'out','forge-network.ts')}),/a genuine sdk:networkHandle value is required/);
});

test('compiled Wi-Fi SDK supports station power saving and rejects invalid options', {timeout:30000}, async()=>{
	assert.throws(()=>compileSource("import * as wifi from '@silicts/wifi'; await wifi.connect({ssid:'SilicTS',powerSave:'maximum' as 'none'});",
		{fileName:join(root,'out','invalid-power-mode.ts')}), /Unsafe type assertion/);
	const host=await fixture(`import * as wifi from '@silicts/wifi';
		console.log('DEFAULT',(await wifi.connect({ssid:'SilicTS'})).simulated);
		await wifi.stop();
		console.log('MINIMUM',(await wifi.connect({ssid:'SilicTS',powerSave:'minimum'})).simulated);
		await wifi.stop();
		console.log('NONE',(await wifi.connect({ssid:'SilicTS',powerSave:'none'})).simulated);
		await wifi.stop();
		try{await wifi.connect({ssid:'SilicTS',timeoutMs:0});}
		catch(error){console.log('INVALID',error instanceof Error);}
		console.log('DONE');`);
	try {
		await host.waitLog(log=>log==='DONE');
		assert.deepEqual(host.logs,['DEFAULT true','MINIMUM true','NONE true','INVALID true','DONE']);
	} finally {await host.stop();}
});
