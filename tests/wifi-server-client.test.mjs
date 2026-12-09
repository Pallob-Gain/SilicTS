// SilicTS browser state/API behavior without a browser dependency. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

const script = await readFile(new URL('../examples/wifi-server/public/dashboard.js', import.meta.url), 'utf8');
const settle = async () => { await setImmediate(); };
function target() {
	const listeners = new Map();
	return {
		addEventListener(name, callback) { listeners.set(name, callback); },
		emit(name, extra = {}) {
			const event = { prevented: false, preventDefault() { this.prevented = true; }, ...extra };
			listeners.get(name)?.(event); return event;
		},
	};
}
function browser({ ignoreAbort = false, websocket = false, secure = false, http = true, rejectSocket = false } = {}) {
	const elements = new Map();
	for (const id of ['led-form', 'led-button', 'led-lamp', 'led-value', 'uptime-value', 'requests-value', 'address-value', 'connection-status', 'refresh-status']) {
		const classes = new Set();
		elements.set(id, { ...target(), textContent: '', disabled: false, dataset: {}, attributes: {},
			setAttribute(name, value) { this.attributes[name] = value; },
			classList: { toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); }, contains(name) { return classes.has(name); } },
		});
	}
	let nextTimer = 0;
	const timers = new Map(), calls = [];
	const document = { ...target(), hidden: false, body: { dataset: { led: 'false' } }, getElementById: id => elements.get(id) };
	const window = target();
	const sockets = [];
	class FakeWebSocket {
		readyState = 0;
		sent = [];
		constructor(url) { if (rejectSocket) throw new Error('WebSocket blocked'); this.url = url; sockets.push(this); }
		open() { this.readyState = 1; this.onopen?.(); }
		send(value) { this.sent.push(value); }
		message(value) { this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) }); }
		close() { this.readyState = 3; this.onclose?.(); }
	}
	const fetch = (url, options) => new Promise((resolve, reject) => {
		const call = { url, options, respond(value, status = 200) { resolve({ ok: status >= 200 && status < 300, status, json: async () => value }); } };
		calls.push(call);
		if (!ignoreAbort) options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
	});
	runInNewContext(script, { document, window,
		...(http ? { fetch, AbortController } : {}),
		...(websocket ? { WebSocket: FakeWebSocket, location: { protocol: secure ? 'https:' : 'http:', host: 'device.local' } } : {}),
		setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
		clearTimeout(id) { timers.delete(id); },
	});
	return { document, window, calls, timers, sockets, get: id => elements.get(id),
		runTimer(delay) { const match = [...timers].find(([, timer]) => timer.delay === delay); assert.ok(match, 'expected timer ' + delay); timers.delete(match[0]); match[1].callback(); },
	};
}
const status = { led: true, uptimeUs: 9000000, requests: 4, address: '192.168.4.1', simulated: false };

test('server-pushed WebSocket snapshots update the dashboard without polling or page navigation', () => {
	const page = browser({ websocket: true, secure: true });
	const socket = page.sockets[0];
	assert.equal(socket.url, 'wss://device.local/ws');
	socket.open();
	socket.message({ type: 'status', ...status });
	assert.equal(page.get('led-value').textContent, 'On');
	assert.equal(page.get('uptime-value').textContent, '9');
	assert.equal(page.get('requests-value').textContent, '4');
	assert.equal(page.get('address-value').textContent, '192.168.4.1');
	assert.match(page.get('connection-status').textContent, /WebSocket/);
	socket.message({ type: 'status', ...status, led: false, uptimeUs: 11000000, requests: 5 });
	assert.equal(page.get('led-value').textContent, 'Off');
	assert.equal(page.get('uptime-value').textContent, '11');
	assert.equal(page.get('requests-value').textContent, '5');
	assert.equal(page.calls.length, 0, 'Live status requires no HTTP request');
	assert.deepEqual(socket.sent, [], 'Server push requires no polling frames');
	assert.equal(page.timers.size, 1, 'Only the stale-channel deadline remains while live');
	assert.equal([...page.timers.values()][0].delay, 15000);
	assert.equal(page.get('refresh-status').emit('click').prevented, true);
	assert.deepEqual(socket.sent, ['status'], 'Manual synchronization uses the existing socket');
	page.get('refresh-status').emit('click');
	assert.equal(socket.sent.length, 1, 'Only one manual synchronization can be outstanding');
	socket.message({ type: 'status', ...status });
	assert.equal(page.get('led-button').disabled, false);
	page.window.emit('pagehide');
	assert.equal(page.timers.size, 0);
});

test('WebSocket LED commands require the matching acknowledgement, even during pushed status changes', () => {
	const page = browser({ websocket: true });
	const socket = page.sockets[0];
	socket.open();
	socket.message({ type: 'status', ...status, led: false });
	assert.equal(page.get('led-form').emit('submit').prevented, true);
	const command = JSON.parse(socket.sent[0]);
	assert.deepEqual(command, { type: 'led', id: 1, led: true });
	assert.equal(page.get('led-button').disabled, true);
	assert.equal(page.get('led-value').textContent, 'Off', 'No optimistic GPIO confirmation');
	page.get('led-form').emit('submit');
	page.get('refresh-status').emit('click');
	assert.equal(socket.sent.length, 1, 'A pending command blocks overlapping commands and manual synchronization');
	socket.message({ type: 'status', ...status });
	assert.equal(page.get('led-value').textContent, 'On', 'An authoritative push still updates device state');
	assert.equal(page.get('led-button').disabled, true, 'A push does not acknowledge our command');
	socket.message({ type: 'ack', id: command.id + 1, ...status, led: false });
	assert.equal(page.get('led-value').textContent, 'On', 'An unrelated acknowledgement cannot overwrite state');
	assert.equal(page.get('led-button').disabled, true);
	socket.message({ type: 'ack', id: command.id, ...status });
	assert.equal(page.get('led-button').disabled, false);
	assert.equal(page.get('led-button').textContent, 'Turn off');
	assert.equal(page.get('led-form').attributes['aria-busy'], 'false');
	assert.match(page.get('connection-status').textContent, /confirmed by device/);
	page.get('led-form').emit('submit');
	assert.deepEqual(JSON.parse(socket.sent[1]), { type: 'led', id: 2, led: false });
	assert.equal(page.calls.length, 0, 'A connected dashboard sends commands through WebSocket');
	page.window.emit('pagehide');
});

test('lost command acknowledgements are not replayed; reconnect uses HTTP until a fresh push arrives', async () => {
	const page = browser({ websocket: true, ignoreAbort: true });
	const oldSocket = page.sockets[0];
	oldSocket.open();
	oldSocket.message({ type: 'status', ...status, led: false });
	page.get('led-form').emit('submit');
	oldSocket.close();
	assert.match(page.get('connection-status').textContent, /Change not confirmed/);
	assert.equal(page.get('led-button').disabled, false);
	page.runTimer(10000);
	assert.equal(page.calls[0].url, '/api/status');
	assert.equal(page.calls[0].options.method, 'GET', 'Do not replay a possibly completed mutation');
	const socket = page.sockets[1];
	socket.open();
	socket.message({ type: 'status', ...status, requests: 12 });
	// Aborting a response in flight makes the browser reset the device's connection.
	assert.equal(page.calls[0].options.signal.aborted, false, 'A fresh push supersedes the older HTTP read without aborting it');
	page.calls[0].respond({ ...status, led: false, requests: 1 }); await settle();
	oldSocket.message({ type: 'status', ...status, led: false, requests: 2 });
	oldSocket.message({ type: 'ack', id: 1, ...status, led: false });
	assert.equal(page.get('led-value').textContent, 'On');
	assert.equal(page.get('requests-value').textContent, '12');
	assert.deepEqual(socket.sent, [], 'Reconnection never replays the lost LED command');
	page.window.emit('pagehide');
});

test('WebSocket handshake and stale-push deadlines release sockets and preserve confirmed state', async () => {
	const page = browser({ websocket: true });
	page.runTimer(10000);
	assert.equal(page.sockets[0].readyState, 3, 'An unopened channel cannot remain pending forever');
	page.runTimer(10000);
	const socket = page.sockets[1];
	socket.open();
	socket.message({ type: 'status', ...status }); await settle();
	page.runTimer(15000);
	assert.equal(socket.readyState, 3, 'A connected but silent channel must reconnect');
	assert.equal(page.get('led-value').textContent, 'On');
	page.runTimer(10000);
	assert.equal(page.calls[1].url, '/api/status');
	page.calls[1].respond({ ...status, led: false }); await settle();
	assert.equal(page.get('led-value').textContent, 'Off');
	page.window.emit('pagehide');
});

test('malformed WebSocket messages cannot change state or leave an LED command pending', () => {
	for (const message of [
		'{bad JSON', 'x'.repeat(4097),
		{ type: 'status', ...status, led: 'yes' },
		{ type: 'status', ...status, requests: -1 },
		{ type: 'status', ...status, uptimeUs: -1 },
		{ type: 'ack', ...status, id: 0 },
		{ type: 'ack', ...status, id: 1.5 },
		{ type: 'unexpected', ...status },
	]) {
		const page = browser({ websocket: true });
		const socket = page.sockets[0];
		socket.open();
		page.get('led-form').emit('submit');
		socket.message(message);
		assert.equal(socket.readyState, 3);
		assert.equal(page.get('led-value').textContent, 'Off');
		assert.equal(page.get('led-button').disabled, false);
		assert.match(page.get('connection-status').textContent, /Change not confirmed/);
		page.window.emit('pagehide');
	}
});

test('WebSocket enhancement works without fetch; unsupported browsers retain the ordinary form', () => {
	const page = browser({ websocket: true, http: false });
	const socket = page.sockets[0];
	socket.open();
	socket.message({ type: 'status', ...status });
	assert.equal(page.get('led-value').textContent, 'On');
	assert.equal(page.get('led-form').emit('submit').prevented, true);
	socket.message({ type: 'ack', id: 1, ...status, led: false });
	assert.equal(page.get('led-value').textContent, 'Off');
	assert.equal(page.get('led-button').disabled, false);
	page.window.emit('pagehide');
	const legacy = browser({ http: false });
	assert.equal(legacy.get('led-form').emit('submit').prevented, false);
	assert.equal(legacy.get('refresh-status').emit('click').prevented, false);
	assert.equal(legacy.timers.size, 0);
});

test('an HTTP mutation response cannot overwrite a newer WebSocket snapshot', async () => {
	const page = browser({ websocket: true });
	page.get('led-form').emit('submit');
	assert.equal(page.calls[0].url, '/api/led', 'HTTP handles a command while the socket connects');
	const socket = page.sockets[0];
	socket.open();
	socket.message({ type: 'status', ...status, led: false });
	assert.equal(page.get('led-button').disabled, true, 'A pushed snapshot does not finish an HTTP mutation');
	page.calls[0].respond({ led: true }); await settle();
	assert.equal(page.get('led-value').textContent, 'Off', 'The newer pushed state wins');
	assert.equal(page.get('led-button').disabled, false);
	assert.equal(page.timers.size, 1, 'A live channel does not start HTTP polling');
	page.window.emit('pagehide');
});

test('hidden or departed pages close sockets and resume with a fresh channel without stale updates', async () => {
	const page = browser({ websocket: true, ignoreAbort: true });
	const socket = page.sockets[0];
	socket.open();
	socket.message({ type: 'status', ...status });
	page.get('led-form').emit('submit');
	page.document.hidden = true; page.document.emit('visibilitychange');
	assert.equal(socket.readyState, 3);
	assert.equal(page.timers.size, 0);
	socket.message({ type: 'ack', id: 1, ...status, led: false });
	assert.equal(page.get('led-value').textContent, 'On');
	page.document.hidden = false; page.document.emit('visibilitychange');
	assert.equal(page.sockets.length, 2);
	assert.equal(page.calls[0].url, '/api/status');
	page.sockets[1].open();
	page.sockets[1].message({ type: 'status', ...status, led: false });
	page.window.emit('pagehide');
	assert.equal(page.sockets[1].readyState, 3);
	assert.equal(page.timers.size, 0);
	page.window.emit('pageshow', { persisted: true });
	assert.equal(page.sockets.length, 3);
	page.sockets[2].open();
	page.sockets[2].message({ type: 'status', ...status, requests: 15 });
	page.calls[0].respond({ ...status, led: false, requests: 1 }); await settle();
	assert.equal(page.get('led-value').textContent, 'On');
	assert.equal(page.get('requests-value').textContent, '15');
	assert.deepEqual(page.sockets[2].sent, [], 'Returning to the page never repeats an interrupted mutation');
	page.window.emit('pagehide');
});

test('blocked WebSocket construction leaves HTTP fallback usable', async () => {
	const page = browser({ websocket: true, rejectSocket: true });
	assert.equal(page.sockets.length, 0);
	page.runTimer(10000);
	assert.equal(page.calls[0].url, '/api/status');
	page.calls[0].respond(status); await settle();
	assert.equal(page.get('led-value').textContent, 'On');
	assert.match(page.get('connection-status').textContent, /HTTP fallback/);
	assert.equal(page.timers.size, 1);
	page.window.emit('pagehide');
});

test('dashboard enhances SSR with confirmed state, idempotent commands and one request at a time', async () => {
	const page = browser();
	assert.equal(page.calls.length, 0, 'initial HTML already has state');
	assert.equal(page.get('led-value').textContent, 'Off');
	assert.equal(page.get('led-form').emit('submit').prevented, true);
	page.get('led-form').emit('submit');
	assert.equal(page.calls.length, 1);
	assert.equal(page.calls[0].url, '/api/led');
	assert.deepEqual(JSON.parse(page.calls[0].options.body), { led: true });
	assert.equal(page.get('led-button').disabled, true);
	assert.equal(page.get('led-value').textContent, 'Off', 'no optimistic GPIO confirmation');
	page.calls[0].respond({ led: true }); await settle();
	assert.equal(page.get('led-lamp').classList.contains('on'), true);
	assert.equal(page.get('led-button').textContent, 'Turn off');
	assert.equal(page.get('led-button').disabled, false);
	page.runTimer(5000);
	page.get('led-form').emit('submit');
	page.get('refresh-status').emit('click');
	assert.equal(page.calls.length, 2, 'poll, refresh and mutation cannot race');
	assert.equal(page.calls[1].url, '/api/status');
	page.calls[1].respond(status); await settle();
	assert.equal(page.get('uptime-value').textContent, '9');
	assert.equal(page.get('requests-value').textContent, '4');
	assert.equal(page.get('address-value').textContent, '192.168.4.1');
	page.get('led-form').emit('submit');
	assert.deepEqual(JSON.parse(page.calls[2].options.body), { led: false });
	page.calls[2].respond({ led: false }); await settle();
	assert.equal(page.get('led-value').textContent, 'Off');
});

test('failed or timed-out commands retain confirmed state and retry status with bounded backoff', async () => {
	const page = browser();
	page.get('led-form').emit('submit');
	page.calls[0].respond(null, 503); await settle();
	assert.equal(page.get('led-value').textContent, 'Off');
	assert.match(page.get('connection-status').textContent, /Change not confirmed/);
	assert.equal(page.get('connection-status').dataset.state, 'error');
	page.runTimer(10000);
	assert.equal(page.calls[1].url, '/api/status', 'never automatically retry an uncertain mutation');
	page.runTimer(15000); await settle();
	assert.equal(page.calls[1].options.signal.aborted, true);
	page.runTimer(20000);
	page.calls[2].respond({ led: 'not-a-boolean' }); await settle();
	page.runTimer(40000);
	page.calls[3].respond(null, 500); await settle();
	page.runTimer(60000);
	page.calls[4].respond(status); await settle();
	assert.equal(page.get('led-value').textContent, 'On');
	assert.equal(page.get('connection-status').dataset.state, 'ready');
	assert.ok([...page.timers.values()].some(timer => timer.delay === 5000));
});

test('hidden pages stop polling and stale responses cannot overwrite a restored page', async () => {
	const page = browser({ ignoreAbort: true });
	page.document.hidden = true; page.document.emit('visibilitychange');
	assert.equal(page.timers.size, 0);
	page.document.hidden = false; page.document.emit('visibilitychange');
	assert.equal(page.calls.length, 1);
	page.window.emit('pagehide');
	assert.equal(page.calls[0].options.signal.aborted, true);
	page.window.emit('pageshow', { persisted: true });
	assert.equal(page.calls.length, 2);
	page.calls[1].respond(status); await settle();
	page.calls[0].respond({ ...status, led: false, requests: 1 }); await settle();
	assert.equal(page.get('led-value').textContent, 'On');
	assert.equal(page.get('requests-value').textContent, '4');
	page.runTimer(5000);
	page.document.hidden = true; page.document.emit('visibilitychange');
	assert.equal(page.calls[2].options.signal.aborted, false, 'Hiding the page lets the read finish instead of resetting the connection');
	page.calls[2].respond({ ...status, requests: 99 }); await settle();
	assert.equal(page.get('requests-value').textContent, '4', 'A read that finishes while hidden is ignored');
	assert.equal(page.timers.size, 0, 'in-flight completion does not restart hidden polling');
});
