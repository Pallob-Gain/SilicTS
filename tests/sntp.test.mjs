// SilicTS @silicts/sntp compiled integration tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';
const root = resolve(import.meta.dirname, '..');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const UNIX_EPOCH = 2208988800;
function compile(source) {
	mkdirSync(join(root, 'out'), { recursive: true });
	const folder = mkdtempSync(join(root, 'out', 'sntp-'));
	const file = join(folder, 'test.uvm');
	writeFileSync(file, compileSource(source, { fileName: join(folder, 'main.ts'), target: 'desktop' }));
	return file;
}
/** A server reply to `request` carrying Unix `milliseconds`, with optional field overrides. */
function reply(request, milliseconds, { mode = 4, stratum = 2, originate = request.subarray(40, 48) } = {}) {
	const packet = Buffer.alloc(48);
	packet[0] = 0x20 | mode; packet[1] = stratum;
	originate.copy(packet, 24);
	const seconds = Math.floor(milliseconds / 1000), fraction = Math.round((milliseconds % 1000) * 4294967.296);
	packet.writeUInt32BE((seconds + UNIX_EPOCH) % 4294967296, 40);
	packet.writeUInt32BE(fraction, 44);
	return packet;
}
function send(socket, bytes, peer) {
	return new Promise((resolve, reject) => socket.send(bytes, peer.port, peer.address, error => error ? reject(error) : resolve()));
}
async function mockServer(t) {
	const server = createSocket('udp4');
	server.bind(0, '127.0.0.1'); await once(server, 'listening');
	// The port is needed during compilation, which can throw before host startup.
	t.after(() => new Promise(resolve => server.close(resolve)));
	return server;
}
test('SNTP skips unrelated replies, returns the server time and sets the TLS clock', { timeout: 30000 }, async t => {
	const server = await mockServer(t);
	const port = server.address().port;
	const time = 1767225600250; // 2026-01-01T00:00:00.250Z
	server.on('message', async (request, peer) => {
		assert.equal(request.length, 48); assert.equal(request[0], 0x23);
		// Wrong originate, refusal, client mode and a too-early time are all ignored.
		await send(server, reply(request, time, { originate: Buffer.alloc(8, 7) }), peer);
		await send(server, reply(request, time, { stratum: 0 }), peer);
		await send(server, reply(request, time, { mode: 3 }), peer);
		await send(server, reply(request, 1000), peer);
		await send(server, reply(request, time), peer);
	});
	const app = startHost(runtime, [compile(`import {query,sync,clockIsSet} from '@silicts/sntp';
		console.log('SET',typeof clockIsSet());
		console.log('QUERY',await query('127.0.0.1',{port:${port}}));
		console.log('SYNC',await sync('127.0.0.1',{port:${port},attempts:1,timeoutMs:u16(5000)}));
		console.log('DONE');`)], root);
	try {
		await app.waitLog(log => log === 'DONE');
		assert.deepEqual(app.logs, ['SET boolean', `QUERY ${time}`, `SYNC ${time}`, 'DONE']);
	} finally { await app.stop(); }
});
test('SNTP retries each attempt, then fails recoverably without a reply', { timeout: 30000 }, async t => {
	const server = await mockServer(t);
	const port = server.address().port;
	let requests = 0;
	server.on('message', () => { requests++; });
	const badTimeouts = ['0', '1.5', 'f64(1.0000000001)', 'u64(4294967297)', '60001', 'NaN', 'Infinity'];
	const invalid = ['{port:0}', `{port:${port},attempts:9}`, ...badTimeouts.map(value => `{port:${port},timeoutMs:${value}}`)];
	const app = startHost(runtime, [compile(`import {query,sync} from '@silicts/sntp';
		try{await query('127.0.0.1',{port:${port},attempts:2,timeoutMs:100});console.log('UNEXPECTED');}
		catch(error){console.log('FAILED',error instanceof Error ? error.message : '');}
		${invalid.map(options => `try{await query('127.0.0.1',${options});console.log('UNEXPECTED');}
			catch(error){console.log('INVALID',error instanceof Error ? error.message : '');}`).join('\n')}
		try{await sync('127.0.0.1',{port:${port},timeoutMs:f64(1.0000000001)});console.log('UNEXPECTED');}
		catch(error){console.log('INVALID SYNC',error instanceof Error ? error.message : '');}
		console.log('DONE');`)], root);
	try {
		await app.waitLog(log => log === 'DONE');
		assert.deepEqual(app.logs, ['FAILED No SNTP time from 127.0.0.1', 'INVALID Invalid SNTP port', 'INVALID SNTP attempts must be 1..8',
			...badTimeouts.map(() => 'INVALID SNTP timeout must be 1..60000 milliseconds'),
			'INVALID SYNC SNTP timeout must be 1..60000 milliseconds', 'DONE']);
		assert.equal(requests, 2);
	} finally { await app.stop(); }
});
