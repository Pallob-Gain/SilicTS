// SilicTS complete SSR dashboard over real HTTP. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, writeFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { startHost, fetchHttp } from './network-fixtures.mjs';
import { clientFrame, peer, request, upgradePeer } from './websocket-fixtures.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const example = join(root, 'examples', 'wifi-server');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

async function fixture(mode) {
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out', 'wifi-example-'));
	// Ephemeral loopback port avoids changing the example's normal 8080 address.
	const source = (await readFile(join(example, 'src/main.ts'), 'utf8')).replace('network.simulated ? 8080 : 80', 'network.simulated ? 0 : 80');
	// Test packages must not read or embed the developer's private router settings.
	assert.ok(source.includes("from '../config'"));
	const files = { '../config.ts': await readFile(join(example, 'config.example.ts'), 'utf8') };
	const artifact = compileSourceArtifact(source, { fileName: join(example, 'src/main.ts'), files, target: 'desktop', assets: mode, publicDir: join(example, 'public') });
	const input = join(directory, 'dashboard.uvm');
	await writeFile(input, artifact.binary);
	for (const asset of artifact.assets) {
		await mkdir(dirname(join(directory, asset.path)), { recursive: true });
		await writeFile(join(directory, asset.path), asset.data);
	}
	return { directory, input };
}

async function dashboardStatus(connection) {
	const message = await connection.message();
	assert.equal(message.opcode, 1, 'Dashboard updates must be text messages');
	const status = JSON.parse(message.bytes.toString());
	assert.ok(status.type === 'status' || status.type === 'ack');
	assert.equal(typeof status.led, 'boolean');
	assert.equal(typeof status.address, 'string');
	assert.equal(status.simulated, true);
	assert.ok(Number.isFinite(status.uptimeUs) && status.uptimeUs >= 0);
	assert.ok(Number.isSafeInteger(status.requests) && status.requests >= 0);
	if (status.type === 'ack') assert.ok(Number.isSafeInteger(status.id) && status.id > 0);
	return status;
}

async function dashboardClose(connection, code = 1000, initiated = true) {
	const close = Buffer.alloc(2); close.writeUInt16BE(code);
	if (initiated) connection.socket.write(clientFrame(8, close));
	for (let count = 0; count < 8; count++) {
		const message = await connection.message();
		if (message.opcode === 8) {
			assert.equal(message.bytes.readUInt16BE(), code);
			if (!initiated) connection.socket.write(clientFrame(8, message.bytes));
			await connection.wait(() => connection.closed);
			return;
		}
		assert.equal(message.opcode, 1, 'Only an already queued snapshot may precede close');
	}
	assert.fail('Dashboard did not finish its close handshake');
}

async function dashboardWebSocket(port) {
	const options = { path: '/ws', protocol: '', origin: 'http://127.0.0.1:' + port };
	const rejected = await peer(port);
	try {
		assert.ok((await rejected.handshake(request(port, { ...options, origin: 'http://other.test' }))).startsWith('HTTP/1.1 403 '));
	} finally { rejected.destroy(); }
	let connection = await upgradePeer(port, options);
	try {
		const initial = await dashboardStatus(connection);
		assert.equal(initial.type, 'status', 'A newly opened browser gets a snapshot without sending a request');
		assert.equal(initial.led, false);
		const periodic = await dashboardStatus(connection);
		assert.equal(periodic.type, 'status', 'A quiet socket gets a heartbeat before the browser stale deadline');
		assert.ok(periodic.uptimeUs > initial.uptimeUs);
		// One coalesced burst exposes lost commands, mismatched acknowledgements,
		// interleaved frames, and accidentally toggling repeated absolute writes.
		const commands = Array.from({ length: 12 }, (_, index) => ({ type: 'led', id: index + 1, led: index % 3 === 0 }));
		connection.socket.write(Buffer.concat(commands.map(command => clientFrame(1, JSON.stringify(command)))));
		for (const command of commands) {
			let ack;
			for (let count = 0; count < 8; count++) {
				ack = await dashboardStatus(connection);
				if (ack.type === 'ack') break;
			}
			assert.equal(ack.type, 'ack');
			assert.equal(ack.id, command.id, 'Each button command must receive its own ordered acknowledgement');
			assert.equal(ack.led, command.led);
		}
		connection.socket.write(clientFrame(1, 'status'));
		assert.equal((await dashboardStatus(connection)).type, 'status');
		assert.equal(JSON.parse((await fetchHttp(port, '/api/status')).body).led, false);
		await dashboardClose(connection);
	} finally { connection.destroy(); }

	// These all request an invalid mutation. Every fresh channel must remain
	// usable after the previous handler has released its read and heartbeat.
	for (const invalid of ['{', 'null', '[]',
		'{"type":"led","id":0,"led":true}', '{"type":"led","id":1.5,"led":true}',
		'{"type":"led","id":9007199254740992,"led":true}',
		'{"type":"led","id":1,"led":"true"}', '{"type":"led","id":1,"led":true,"extra":1}',
		'{"type":"other","id":1,"led":true}',
	]) {
		connection = await upgradePeer(port, options);
		try {
			assert.equal((await dashboardStatus(connection)).type, 'status');
			connection.socket.write(clientFrame(1, invalid));
			await dashboardClose(connection, 1008, false);
			assert.equal(JSON.parse((await fetchHttp(port, '/api/status')).body).led, false, invalid);
		} finally { connection.destroy(); }
	}
	// Repeated abrupt tab departures must not exhaust server slots or leave
	// recurring push tasks writing into the next connection's socket.
	for (let cycle = 0; cycle < 6; cycle++) {
		connection = await upgradePeer(port, options);
		try {
			assert.equal((await dashboardStatus(connection)).type, 'status');
			connection.destroy();
			await connection.wait(() => connection.closed);
			assert.equal((await fetchHttp(port, '/api/status')).status, 200);
		} finally { connection.destroy(); }
	}
	connection = await upgradePeer(port, options);
	try {
		assert.equal((await dashboardStatus(connection)).type, 'status');
		connection.socket.write(clientFrame(1, JSON.stringify({ type: 'led', id: 100, led: true })));
		let ack;
		for (let count = 0; count < 8; count++) {
			ack = await dashboardStatus(connection);
			if (ack.type === 'ack') break;
		}
		assert.equal(ack.type, 'ack');
		assert.equal(ack.id, 100); assert.equal(ack.led, true);
		await dashboardClose(connection);
	} finally { connection.destroy(); }
}

async function dashboard(host) {
	const address = await host.waitLog(line => line.startsWith('SilicTS SSR dashboard: http://'));
	const port = Number(new URL(address.slice('SilicTS SSR dashboard: '.length)).port);
	const home = await fetchHttp(port, '/');
	assert.equal(home.status, 200);
	assert.ok(home.body.startsWith('<!doctype html><html lang="en">'));
	assert.match(home.body, /action="\/led" method="post"/);
	assert.match(home.body, /SIMULATED DEVICE/);
	assert.match(home.body, /<script src="\/dashboard\.js" defer><\/script>/);
	assert.doesNotMatch(home.body, /onclick=|onsubmit=/i);
	assert.match(home.body, /id="led-form" action="\/led" method="post"/);
	let status = JSON.parse((await fetchHttp(port, '/api/status')).body);
	assert.equal(status.led, false);
	assert.equal(status.simulated, true);
	const toggled = await fetchHttp(port, '/led', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=toggle' });
	assert.equal(toggled.status, 303);
	assert.equal(toggled.headers.location, '/');
	assert.match((await fetchHttp(port, '/')).body, /LED is on/);
	status = JSON.parse((await fetchHttp(port, '/api/status')).body);
	assert.equal(status.led, true);
	assert.ok(status.requests >= 5);
	assert.ok(status.uptimeUs >= 0);
	for (const [path, mime] of [['styles.css', 'text/css'], ['mark.svg', 'image/svg+xml'], ['dashboard.js', 'text/javascript']]) {
		const asset = await fetchHttp(port, '/' + path);
		assert.equal(asset.status, 200);
		assert.ok(asset.headers['content-type'].startsWith(mime));
		assert.equal(asset.body, await readFile(join(example, 'public', path), 'utf8'));
		assert.equal((await fetchHttp(port, '/' + path, { method: 'HEAD' })).body, '');
	}
	assert.equal((await fetchHttp(port, '/missing')).status, 404);
	assert.equal((await fetchHttp(port, '/led')).status, 405);
	assert.equal((await fetchHttp(port, '/styles.css', { method: 'POST' })).status, 405);
	assert.equal((await fetchHttp(port, '/led', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=wrong' })).status, 400);
	const ledCommand = body => fetchHttp(port, '/api/led', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
	for (let repeat = 0; repeat < 2; repeat++) {
		const saved = await ledCommand('{"led":false}');
		assert.equal(saved.status, 200);
		assert.deepEqual(JSON.parse(saved.body), { led: false });
	}
	for (const body of ['{"led":"true"}', '{"led":true,"extra":1}', '{"led":false,"led":true}', '{"other":true}', 'null', '[]', '{']) {
		assert.equal((await ledCommand(body)).status, 400, body);
	}
	assert.equal((await ledCommand(' '.repeat(129))).status, 413);
	assert.equal((await fetchHttp(port, '/api/led', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"led":true}' })).status, 415);
	assert.equal(JSON.parse((await fetchHttp(port, '/api/status')).body).led, false, 'invalid commands must not change GPIO');
	await dashboardWebSocket(port);
}

test('Wi-Fi dashboard renders, streams assets, and keeps WebSocket status and repeated GPIO commands synchronized', { timeout: 120000 }, async () => {
	for (const mode of ['embedded', 'external']) {
		const { input } = await fixture(mode);
		const host = startHost(runtime, [input], root);
		try { await dashboard(host); } finally { await host.stop(); }
	}
});

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('LLVM AOT runs the complete Wi-Fi dashboard and copies raw resources beside the executable', {
	timeout: 600000, skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
}, async () => {
	assert.ok(clang, missing);
	const { input, directory } = await fixture('external');
	const ir = join(directory, 'dashboard.ll');
	const result = await buildAot({ input, clang, opt: '2', emitIr: ir,
		output: join(directory, 'native', process.platform === 'win32' ? 'dashboard.exe' : 'dashboard') }, { quiet: true });
	// This mixed SDK workload previously expanded past 128 MiB when every managed
	// operation repeated flush code for all scalar slots. Keep a tighter workload
	// bound so raising the global emitter limit cannot hide that regression.
	const irBytes = (await stat(ir)).size;
	assert.ok(irBytes <= 32 * 1024 * 1024, `Dashboard LLVM IR grew to ${irBytes} bytes (limit 32 MiB)`);
	const host = startHost(result.output, [], root);
	try { await dashboard(host); } finally { await host.stop(); }
});
