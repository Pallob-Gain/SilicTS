// SilicTS LLVM UDP/TLS conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { createServer, connect } from 'node:tls';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { startHost } from './network-fixtures.mjs';
const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('LLVM O0/O2 preserve UDP packets, verified TLS streams and recoverable certificate errors', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async () => {
	assert.ok(clang, missing);
	const [ca, certificate, privateKey] = await Promise.all(['ca.pem', 'server.pem', 'server-key.pem'].map(name => readFile(join(root, 'tests/fixtures/tls', name), 'utf8')));
	const peers = new Set();
	const server = createServer({ cert: certificate, key: privateKey }, socket => {
		peers.add(socket); socket.on('error', () => {}); socket.on('close', () => peers.delete(socket)); socket.on('data', bytes => socket.write(bytes));
	});
	server.on('tlsClientError', () => {}); server.listen(0, '127.0.0.1'); await once(server, 'listening');
	try {
		await mkdir(join(root, 'out'), { recursive: true }); const directory = await mkdtemp(join(root, 'out', 'transports-aot-'));
		const input = join(directory, 'transports.uvm');
		await writeFile(input, compileSource(`import {bind} from '@silicts/udp';import {listen,connect,type ConnectOptions} from '@silicts/tls';
		async function datagram():Promise<void>{const socket=await bind({host:'127.0.0.1',port:0});console.log('UDP',(await socket.info()).port);
			for(let i=0;i<2;i++){const message=await socket.receive(4096,5000);await socket.send(message.data,{address:message.address,port:message.port});}await socket.close();}
		async function incoming():Promise<void>{const server=await listen({host:'127.0.0.1',port:0,certificate:${JSON.stringify(certificate)},privateKey:${JSON.stringify(privateKey)}});
			console.log('PORT',(await server.info()).port);const socket=await server.accept();await socket.write(await socket.read());await socket.close();await server.close();}
		async function outgoing():Promise<void>{const options:ConnectOptions={host:'127.0.0.1',port:${server.address().port},ca:${JSON.stringify(ca)},serverName:'localhost'};
			const socket=await connect(options);await socket.write('LLVM TLS');console.log('ECHO',(await socket.read()).toString());await socket.close();
			try{await connect({host:options.host,port:options.port,ca:options.ca,serverName:'wrong.example'});}catch(error){console.log('VERIFIED',error instanceof Error);}}
		await datagram();await incoming();await outgoing();console.log('DONE');`, { fileName: join(directory, 'main.ts'), target: 'desktop' }));
		let build = true;
		for (const opt of ['0', '2']) {
			const result = await buildAot({ input, clang, opt, output: join(directory, `transports-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`) }, { build, quiet: true }); build = false;
			const app = startHost(result.output, [], root); const udp = createSocket('udp4'); let tls;
			try {
				const port = Number((await app.waitLog(log => log.startsWith('UDP '))).slice(4));
				for (const bytes of [Buffer.from([0, 255, 1]), Buffer.alloc(0)]) {
					const received = once(udp, 'message'); await new Promise((resolve, reject) => udp.send(bytes, port, '127.0.0.1', error => error ? reject(error) : resolve()));
					assert.deepEqual((await received)[0], bytes);
				}
				tls = connect({ host: '127.0.0.1', port: await app.port(), servername: 'localhost', ca });
				const bytes = once(tls, 'data'); await once(tls, 'secureConnect'); assert.equal(tls.authorized, true);
				tls.write(Buffer.from([0, 255, 2])); assert.deepEqual((await bytes)[0], Buffer.from([0, 255, 2]));
				await app.waitLog(log => log === 'DONE'); assert.deepEqual(app.logs.slice(-3), ['ECHO LLVM TLS', 'VERIFIED true', 'DONE']);
			} finally { udp.close(); tls?.destroy(); await app.stop(); }
		}
	} finally { for (const peer of peers) peer.destroy(); await new Promise(resolve => server.close(resolve)); }
});
