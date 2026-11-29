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
function browser({ ignoreAbort = false, websocket = false, secure = false } = {}) {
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
		constructor(url) { this.url = url; sockets.push(this); }
		open() { this.readyState = 1; this.onopen?.(); }
		send(value) { this.sent.push(value); }
		message(value) { this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) }); }
		close() { this.readyState = 3; this.onclose?.(); }
	}
	runInNewContext(script, { document, window, AbortController,
		...(websocket ? { WebSocket: FakeWebSocket, location: { protocol: secure ? 'https:' : 'http:', host: 'device.local' } } : {}),
		setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
		clearTimeout(id) { timers.delete(id); },
		fetch(url, options) { return new Promise((resolve, reject) => {
			const call = { url, options, respond(value, status = 200) { resolve({ ok: status >= 200 && status < 300, status, json: async () => value }); } };
			calls.push(call);
			if (!ignoreAbort) options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
		}); },
	});
	return { document, window, calls, timers, sockets, get: id => elements.get(id),
		runTimer(delay) { const match = [...timers].find(([, timer]) => timer.delay === delay); assert.ok(match, 'expected timer ' + delay); timers.delete(match[0]); match[1].callback(); },
	};
}
const status = { led: true, uptimeUs: 9000000, requests: 4, address: '192.168.4.1', simulated: false };

test('dashboard reuses WebSocket status while retaining idempotent HTTP commands and fallback', async () => {
	const page = browser({ websocket: true, secure: true });
	assert.equal(page.sockets[0].url, 'wss://device.local/ws');
	page.sockets[0].open();
	page.runTimer(5000);
	assert.deepEqual(page.sockets[0].sent, ['status']);
	assert.equal(page.calls.length, 0);
	page.get('refresh-status').emit('click');
	assert.equal(page.sockets[0].sent.length, 1, 'Only one status request may be outstanding');
	page.sockets[0].message(status); await settle();
	assert.equal(page.get('led-value').textContent, 'On');
	assert.match(page.get('connection-status').textContent, /WebSocket/);
	page.get('led-form').emit('submit');
	assert.equal(page.calls[0].url, '/api/led');
	assert.deepEqual(JSON.parse(page.calls[0].options.body), { led: false });
	page.calls[0].respond({ led: false }); await settle();
	page.sockets[0].close();
	page.runTimer(5000);
	assert.equal(page.calls[1].url, '/api/status', 'HTTP serves status while a replacement channel connects');
	page.calls[1].respond({ ...status, led: false }); await settle();
	page.sockets[0].message(status);
	assert.equal(page.get('led-value').textContent, 'Off', 'A stale socket cannot overwrite current state');
	page.window.emit('pagehide');
	assert.ok(page.sockets.every(socket => socket.readyState === 3));
});

test('WebSocket timeout and malformed messages release the pending operation and preserve confirmed state', async () => {
	const page = browser({ websocket: true });
	page.sockets[0].open(); page.runTimer(5000);
	page.runTimer(15000); await settle();
	assert.equal(page.sockets[0].readyState, 3);
	assert.equal(page.get('led-value').textContent, 'Off');
	page.runTimer(10000);
	page.sockets[1].open();
	page.calls[0].respond(status); await settle();
	page.runTimer(5000);
	page.sockets[1].message('{bad JSON'); await settle();
	assert.equal(page.sockets[1].readyState, 3);
	assert.equal(page.get('led-value').textContent, 'On');
	assert.equal(page.get('led-button').disabled, false);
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
	page.calls[2].respond(status); await settle();
	assert.equal(page.timers.size, 0, 'in-flight completion does not restart hidden polling');
});
