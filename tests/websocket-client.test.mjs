// SilicTS @silicts/websocket/client compiled integration tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:tls';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { findClang } from '../tools/aot.mjs';
import { buildHostNatives } from '../tools/native-host.mjs';
import { startHost } from './network-fixtures.mjs';
const root = resolve(import.meta.dirname, '..');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const ca = readFileSync(join(root, 'tests/fixtures/tls/ca.pem'), 'utf8');
const certificate = readFileSync(join(root, 'tests/fixtures/tls/server.pem'), 'utf8');
const privateKey = readFileSync(join(root, 'tests/fixtures/tls/server-key.pem'), 'utf8');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
let missing;
try { findClang(); } catch (error) { missing = error.message; }
const skip = missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false;

/** One unmasked server frame. */
function serverFrame(opcode, payload, final = true) {
	const size = payload.length, header = size < 126 ? 2 : size < 65536 ? 4 : 10;
	const frame = Buffer.alloc(header + size);
	frame[0] = (final ? 128 : 0) | opcode;
	if (header === 2) frame[1] = size;
	else if (header === 4) { frame[1] = 126; frame.writeUInt16BE(size, 2); }
	else { frame[1] = 127; frame.writeBigUInt64BE(BigInt(size), 2); }
	payload.copy(frame, header);
	return frame;
}

/** Reads client frames from a socket, checking that each is masked. */
class Frames {
	constructor(socket) {
		this.bytes = Buffer.alloc(0); this.waiters = []; this.keys = [];
		socket.on('data', chunk => { this.bytes = Buffer.concat([this.bytes, chunk]); for (const wake of this.waiters.splice(0)) wake(); });
	}
	async need(count) {
		while (this.bytes.length < count) await new Promise(resolve => this.waiters.push(resolve));
	}
	async frame() {
		await this.need(2);
		const masked = (this.bytes[1] & 128) !== 0;
		assert.ok(masked, 'client frames must be masked');
		let size = this.bytes[1] & 127, at = 2;
		if (size === 126) { await this.need(4); size = this.bytes.readUInt16BE(2); at = 4; }
		else if (size === 127) { await this.need(10); size = Number(this.bytes.readBigUInt64BE(2)); at = 10; }
		await this.need(at + 4 + size);
		const key = this.bytes.subarray(at, at + 4), payload = Buffer.from(this.bytes.subarray(at + 4, at + 4 + size));
		this.keys.push(key.toString('hex'));
		for (let index = 0; index < size; index++) payload[index] ^= key[index & 3];
		const frame = { final: (this.bytes[0] & 128) !== 0, opcode: this.bytes[0] & 15, payload };
		this.bytes = this.bytes.subarray(at + 4 + size);
		return frame;
	}
	async message() {
		const first = await this.frame();
		if (first.opcode >= 8) return first;
		const parts = [first.payload];
		let last = first;
		while (!last.final) { last = await this.frame(); assert.equal(last.opcode, 0); parts.push(last.payload); }
		return { opcode: first.opcode, payload: Buffer.concat(parts) };
	}
}

function startServer(events, sockets) {
	const server = createServer({ cert: certificate, key: privateKey }, socket => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		socket.on('error', () => {});
		let head = Buffer.alloc(0);
		const onData = chunk => {
			head = Buffer.concat([head, chunk]);
			const end = head.indexOf('\r\n\r\n');
			if (end < 0) return;
			socket.off('data', onData);
			const lines = head.subarray(0, end).toString('latin1').split('\r\n');
			const headers = Object.fromEntries(lines.slice(1).map(line => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]));
			const path = lines[0].split(' ')[1].split('?')[0];
			const accept = createHash('sha1').update(headers['sec-websocket-key'] + GUID).digest('base64');
			events.push({ path, target: lines[0].split(' ')[1], headers });
			if (path === '/refuse') {
				socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n\r\n{"error":{"message":"Incorrect API key"}}');
				return;
			}
			const frames = new Frames(socket);
			socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${path === '/badaccept' ? 'wrong' : accept}\r\n` +
				(path === '/echo' ? 'Sec-WebSocket-Protocol: b\r\n' : '') + '\r\n');
			if (path === '/close') {
				const payload = Buffer.alloc(5); payload.writeUInt16BE(4001, 0); payload.write('bye', 2);
				socket.write(serverFrame(8, payload));
				frames.frame().then(frame => { events.push({ closeReply: frame.opcode, code: frame.payload.readUInt16BE(0) }); socket.end(); }, () => {});
				return;
			}
			if (path !== '/echo') return;
			// A fragmented text message with a ping between its fragments.
			socket.write(serverFrame(1, Buffer.from('hel'), false));
			socket.write(serverFrame(9, Buffer.from('p1')));
			socket.write(serverFrame(0, Buffer.from('lo')));
			(async () => {
				while (true) {
					const message = await frames.message();
					if (message.opcode === 10) { events.push({ pong: message.payload.toString() }); continue; }
					if (message.opcode === 8) { socket.write(serverFrame(8, message.payload.subarray(0, 2))); socket.end(); events.push({ keys: frames.keys }); return; }
					socket.write(serverFrame(message.opcode, message.payload));
				}
			})().catch(error => events.push({ error: error.message }));
		};
		socket.on('data', onData);
	});
	server.on('tlsClientError', () => {});
	return server;
}

test('WebSocket client handshakes over TLS, masks every frame natively and handles fragments, pings and closes', { timeout: 120000, skip }, async t => {
	const events = [], sockets = new Set();
	const server = startServer(events, sockets);
	// Release the listener even if compilation or native setup fails before startup.
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise(resolve => server.close(resolve));
	});
	server.listen(0, '127.0.0.1'); await once(server, 'listening');
	const port = server.address().port;
	const ids = JSON.parse(readFileSync(join(root, 'sdk/websocket/native/binding.json'), 'utf8')).exports.map(symbol => symbol.id);
	const natives = await buildHostNatives(root, { usedImports: ids });
	mkdirSync(join(root, 'out'), { recursive: true });
	const folder = mkdtempSync(join(root, 'out', 'websocket-client-'));
	const file = join(folder, 'test.uvm');
	writeFileSync(file, compileSource(`import {connect} from '@silicts/websocket/client';
		const options={host:'127.0.0.1',port:int(${port}),ca:${JSON.stringify(ca)},serverName:'localhost'};
		const ws=await connect({...options,path:'/echo?x=1',protocols:['a','b'],headers:{Authorization:'Bearer t'},maxMessageBytes:131072});
		console.log('PROTOCOL',ws.protocol);
		const first=await ws.receive(5000);console.log('FIRST',first!==null&&first.type==='text'?first.data:'-');
		await ws.send('text message');const echo=await ws.receive(5000);console.log('ECHO',echo!==null&&echo.type==='text'?echo.data:'-');
		const big=Buffer.alloc(70000);for(let index=0;index<big.length;index++)big[index]=index&255;
		await ws.send(big);const back=await ws.receiveBytes(5000);
		let same=back!==null&&!back.text&&back.data.length===big.length;
		if(back!==null)for(let index=0;same&&index<big.length;index++)same=back.data[index]===big[index];
		console.log('BIG',same);
		await ws.sendText(Buffer.from('bytes as text'));const text=await ws.receive(5000);console.log('TEXT',text!==null&&text.type==='text'?text.data:'-');
		try{await ws.receive(50);console.log('UNEXPECTED');}catch(error){console.log('TIMEOUT',error instanceof Error?error.message:'',ws.closed);}
		await ws.send('after timeout');const again=await ws.receive(5000);console.log('AGAIN',again!==null&&again.type==='text'?again.data:'-');
		await ws.close();console.log('CLOSED',ws.closed);
		try{await connect({...options,path:'/refuse'});console.log('UNEXPECTED');}catch(error){console.log('REFUSED',error instanceof Error?error.message:'');}
		try{await connect({...options,path:'/badaccept'});console.log('UNEXPECTED');}catch(error){console.log('ACCEPT',error instanceof Error?error.message:'');}
		const leaving=await connect({...options,path:'/close'});const none=await leaving.receive(5000);
		console.log('SERVER CLOSE',none===null,leaving.closeCode,leaving.closeReason,leaving.closed);
		console.log('DONE');`, { fileName: join(folder, 'main.ts'), target: 'desktop' }));
	const app = startHost(runtime, [file, '--native-registry', natives.registry], root);
	try {
		try { await app.waitLog(log => log === 'DONE'); }
		catch (error) { error.message += '\nlogs: ' + app.logs.join(' | ') + '\nserver: ' + JSON.stringify(events); throw error; }
		assert.deepEqual(app.logs, ['PROTOCOL b', 'FIRST hello', 'ECHO text message', 'BIG true', 'TEXT bytes as text',
			'TIMEOUT WebSocket receive timed out false', 'AGAIN after timeout', 'CLOSED true',
			'REFUSED WebSocket handshake refused: HTTP 401: Incorrect API key', 'ACCEPT The server did not accept the WebSocket key',
			'SERVER CLOSE true 4001 bye true', 'DONE']);
		const echo = events.find(event => event.path === '/echo');
		assert.equal(echo.target, '/echo?x=1');
		assert.equal(echo.headers.authorization, 'Bearer t');
		assert.equal(echo.headers['sec-websocket-protocol'], 'a, b');
		assert.equal(echo.headers.host, 'localhost:' + port);
		assert.deepEqual(events.find(event => event.pong !== undefined), { pong: 'p1' });
		const keys = events.find(event => event.keys !== undefined).keys;
		assert.ok(keys.length >= 6 && new Set(keys).size >= keys.length - 1, 'each frame should carry a fresh key: ' + keys.join(' '));
		assert.deepEqual(events.find(event => event.closeReply !== undefined), { closeReply: 8, code: 4001 });
		assert.ok(!events.some(event => event.error !== undefined), JSON.stringify(events));
	} finally {
		await app.stop();
	}
});
