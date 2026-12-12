// SilicTS UDP/TLS compiled integration tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { createServer, connect as connectTls } from 'node:tls';
import { connect as connectTcp } from 'node:net';
import { request as requestHttps } from 'node:https';
import { once } from 'node:events';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';
const root = resolve(import.meta.dirname, '..');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
export const ca = readFileSync(join(root, 'tests/fixtures/tls/ca.pem'), 'utf8');
export const certificate = readFileSync(join(root, 'tests/fixtures/tls/server.pem'), 'utf8');
export const privateKey = readFileSync(join(root, 'tests/fixtures/tls/server-key.pem'), 'utf8');
function host(source) {
	mkdirSync(join(root, 'out'), { recursive: true });
	const folder = mkdtempSync(join(root, 'out', 'network-transports-'));
	const file = join(folder, 'test.uvm');
	writeFileSync(file, compileSource(source, { fileName: join(folder, 'main.ts'), target: 'desktop' }));
	return startHost(runtime, [file], root);
}
function send(socket, bytes, port) { return new Promise((resolve, reject) => socket.send(bytes, port, '127.0.0.1', error => error ? reject(error) : resolve())); }
function socketBytes(socket, count) {
	return new Promise((resolve, reject) => {
		let bytes = Buffer.alloc(0);
		const timer = setTimeout(() => reject(new Error('TLS peer timed out')), 10000);
		socket.on('data', chunk => { bytes = Buffer.concat([bytes, chunk]); if (bytes.length >= count) { clearTimeout(timer); resolve(bytes); } });
		socket.once('error', error => { clearTimeout(timer); reject(error); });
	});
}
test('UDP preserves datagram boundaries, binary bytes, empty messages, peers, truncation and cleanup', { timeout: 30000 }, async () => {
	const app = host(`import {bind} from '@silicts/udp';
		const socket=await bind({host:'127.0.0.1',port:0});console.log('PORT',(await socket.info()).port);
		for(let index=0;index<3;index++) {const packet=await socket.receive(4,5000);
			console.log('DATA',packet.data.length,packet.truncated,packet.address);await socket.send(packet.data,{address:packet.address,port:packet.port});}
		try{await socket.receive(4096,10);}catch(error){console.log('TIMEOUT',error instanceof Error);}
		const waiting=socket.receive().then(()=>false,()=>true);await socket.close();console.log('CLOSED',await waiting);console.log('DONE');`);
	const peer = createSocket('udp4');
	try {
		const port = await app.port();
		for (const bytes of [Buffer.from([0, 255, 4, 0]), Buffer.alloc(0), Buffer.from('123456789')]) {
			const response = once(peer, 'message'); await send(peer, bytes, port);
			const [received, remote] = await response;
			assert.deepEqual(received, bytes.subarray(0, 4)); assert.equal(remote.port, port);
		}
		await app.waitLog(log => log === 'DONE');
		assert.deepEqual(app.logs.slice(1), ['DATA 4 false 127.0.0.1', 'DATA 0 false 127.0.0.1', 'DATA 4 true 127.0.0.1', 'TIMEOUT true', 'CLOSED true', 'DONE']);
	} finally { peer.close(); await app.stop(); }
});
test('TLS server accepts verified peers and streams binary bytes over encrypted transport', { timeout: 30000 }, async () => {
	const app = host(`import {listen} from '@silicts/tls';const server=await listen({host:'127.0.0.1',port:0,certificate:${JSON.stringify(certificate)},privateKey:${JSON.stringify(privateKey)}});
		console.log('PORT',(await server.info()).port);const socket=await server.accept();const bytes=await socket.read();await socket.write(bytes);await socket.close();await server.close();console.log('DONE');`);
	let peer;
	try {
		const port = await app.port(); peer = connectTls({ host: '127.0.0.1', port, servername: 'localhost', ca });
		const echo = socketBytes(peer, 4); await once(peer, 'secureConnect'); assert.equal(peer.authorized, true);
		peer.write(Buffer.from([0, 1, 255, 13])); assert.deepEqual(await echo, Buffer.from([0, 1, 255, 13]));
		await app.waitLog(log => log === 'DONE');
	} finally { peer?.destroy(); await app.stop(); }
});
test('TLS client validates trust, hostname and certificate dates with recoverable errors', { timeout: 60000 }, async t => {
	const peers = new Set();
	const server = createServer({ cert: certificate, key: privateKey }, socket => { peers.add(socket); socket.on('error', () => {}); socket.on('close', () => peers.delete(socket)); socket.on('data', bytes => socket.write(bytes)); });
	server.on('tlsClientError', () => {}); server.listen(0, '127.0.0.1'); await once(server, 'listening');
	t.after(async () => {
		for (const peer of peers) peer.destroy();
		await new Promise(resolve => server.close(resolve));
	});
	const port = server.address().port;
	const app = host(`import {connect,setTime,type ConnectOptions} from '@silicts/tls';
		const options:ConnectOptions={host:'127.0.0.1',port:${port},ca:${JSON.stringify(ca)},serverName:'localhost'};
		const socket=await connect(options);await socket.write('secure');console.log('ECHO',(await socket.read()).toString());await socket.close();
		try{await connect({host:options.host,port:options.port,ca:options.ca,serverName:'wrong.example'});}catch(error){console.log('HOSTNAME',error instanceof Error);}
		try{await connect({host:options.host,port:options.port,serverName:'localhost',ca:${JSON.stringify(certificate)}});}catch(error){console.log('TRUST',error instanceof Error);}
		await setTime(4102444800000);try{await connect(options);}catch(error){console.log('EXPIRED',error instanceof Error);}
		console.log('DONE');`);
	try { await app.waitLog(log => log === 'DONE'); assert.deepEqual(app.logs, ['ECHO secure', 'HOSTNAME true', 'TRUST true', 'EXPIRED true', 'DONE']); }
	finally { await app.stop(); }
});
test('HTTPS shares routing, streaming and verified TLS without plaintext fallback', { timeout: 30000 }, async () => {
	const app = host(`import {createApp} from '@silicts/web';import {listen} from '@silicts/https';const app=createApp();app.get('/',async(request,response)=>{await response.text('encrypted HTTP');});
		const server=await listen({host:'127.0.0.1',port:0,certificate:${JSON.stringify(certificate)},privateKey:${JSON.stringify(privateKey)}});
		server.serve(async(request,response)=>{await app.handle(request,response);});console.log('PORT',(await server.info()).port);`);
	try {
		const port = await app.port();
		const response = await new Promise((resolve, reject) => {
			const request = requestHttps({ host: '127.0.0.1', port, servername: 'localhost', ca, agent: false }, result => {
				let body = ''; result.setEncoding('utf8'); result.on('data', chunk => body += chunk); result.on('end', () => resolve({ status: result.statusCode, body }));
			}); request.on('error', reject); request.setTimeout(10000, () => request.destroy(new Error('HTTPS timeout'))); request.end();
		});
		assert.deepEqual(response, { status: 200, body: 'encrypted HTTP' });
	} finally { await app.stop(); }
});
test('TLS bounds stalled handshakes even with an indefinite accept and cancels pending work', { timeout: 20000 }, async () => {
	const app = host(`import {listen} from '@silicts/tls';const server=await listen({host:'127.0.0.1',port:0,certificate:${JSON.stringify(certificate)},privateKey:${JSON.stringify(privateKey)}});
		console.log('PORT',(await server.info()).port);try{await server.accept(0);}catch(error){console.log('HANDSHAKE',error instanceof Error);}
		const pending=server.accept(0).then(()=>false,()=>true);await server.close();console.log('CANCELLED',await pending);console.log('DONE');`);
	let peer;
	try {
		const port = await app.port(); const started = Date.now(); peer = connectTcp({ host: '127.0.0.1', port }); peer.on('error', () => {});
		await app.waitLog(log => log === 'DONE');
		assert.ok(Date.now() - started < 12000, 'handshake has an independent deadline');
		assert.deepEqual(app.logs.slice(1), ['HANDSHAKE true', 'CANCELLED true', 'DONE']);
	} finally { peer?.destroy(); await app.stop(); }
});
test('HTTPS flushes encrypted malformed-request responses before closing', { timeout: 20000 }, async () => {
	const app = host(`import {listen} from '@silicts/https';const server=await listen({host:'127.0.0.1',port:0,certificate:${JSON.stringify(certificate)},privateKey:${JSON.stringify(privateKey)}});console.log('PORT',(await server.info()).port);`);
	let peer;
	try {
		peer = connectTls({ host: '127.0.0.1', port: await app.port(), servername: 'localhost', ca });
		const response = socketBytes(peer, 12); await once(peer, 'secureConnect');
		peer.write('GET / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nx');
		assert.match((await response).toString(), /^HTTP\/1\.1 400 /);
	} finally { peer?.destroy(); await app.stop(); }
});
test('closing a TLS listener cancels an accepted but incomplete handshake', { timeout: 20000 }, async () => {
	const app = host(`import {listen} from '@silicts/tls';const server=await listen({host:'127.0.0.1',port:0,certificate:${JSON.stringify(certificate)},privateKey:${JSON.stringify(privateKey)}});
		console.log('PORT',(await server.info()).port);setTimeout(async()=>{await server.close();},500);
		try{await server.accept(0);}catch(error){console.log('CANCELLED',error instanceof Error);}console.log('DONE');`);
	let peer;
	try {
		const started = Date.now(); peer = connectTcp({ host: '127.0.0.1', port: await app.port() }); peer.on('error', () => {});
		await app.waitLog(log => log === 'DONE'); assert.ok(Date.now() - started < 4000);
		assert.deepEqual(app.logs.slice(-2), ['CANCELLED true', 'DONE']);
	} finally { peer?.destroy(); await app.stop(); }
});
test('reset closes pending TLS handshakes and invalidates UDP receives before remounting', { timeout: 20000 }, async () => {
	const app = host(`import {listen} from '@silicts/tls';import {bind} from '@silicts/udp';
		const udp=await bind({host:'127.0.0.1',port:0});udp.receive(4096,0);console.log('UDP',(await udp.info()).port);
		const server=await listen({host:'127.0.0.1',port:0,certificate:${JSON.stringify(certificate)},privateKey:${JSON.stringify(privateKey)}});console.log('PORT',(await server.info()).port);await server.accept(0);`);
	let peer;
	try {
		peer = connectTcp({ host: '127.0.0.1', port: await app.port() }); peer.on('error', () => {}); await once(peer, 'connect');
		// Reset may abort an unfinished TLS handshake with a TCP RST.
		const closed = new Promise(resolve => peer.once('close', resolve)); const offset = app.logs.length; app.child.stdin.write('reset\n');
		await app.port(offset); await closed;
		assert.equal(app.logs.filter(log => log.startsWith('UDP ')).length, 2);
	} finally { peer?.destroy(); await app.stop(); }
});
