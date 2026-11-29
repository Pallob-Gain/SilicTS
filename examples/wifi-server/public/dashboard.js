// SilicTS browser enhancement. Runs in the browser, not on the ESP32.
// Project license not selected. The ordinary HTML form remains the fallback.
(() => {
	'use strict';
	if (typeof fetch !== 'function' || typeof AbortController !== 'function') return;
	const element = id => document.getElementById(id);
	const form = element('led-form'), button = element('led-button');
	const lamp = element('led-lamp'), value = element('led-value');
	const uptime = element('uptime-value'), requests = element('requests-value');
	const address = element('address-value'), status = element('connection-status');
	const refresh = element('refresh-status');
	if (![form, button, lamp, value, uptime, requests, address, status, refresh].every(Boolean)) return;
	const state = { led: document.body.dataset.led === 'true', failures: 0, pending: false, message: 'Live updates enabled. Status refreshes every 5 seconds.', error: false };
	let active = null, pollTimer = null, stopped = false;
	let channel = null, channelPending = null;
	function closeChannel() {
		const socket = channel; channel = null;
		if (channelPending) channelPending.finish(new Error('WebSocket closed'));
		if (socket) socket.close();
	}
	function connectChannel() {
		if (typeof WebSocket !== 'function' || stopped || document.hidden || channel) return;
		const socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
		channel = socket;
		const deadline = setTimeout(() => { if (channel === socket) closeChannel(); }, 10000);
		socket.onopen = () => clearTimeout(deadline);
		socket.onclose = () => {
			clearTimeout(deadline);
			if (channel === socket) channel = null;
			if (channelPending?.socket === socket) channelPending.finish(new Error('WebSocket disconnected'));
		};
		socket.onerror = () => socket.close();
		socket.onmessage = event => {
			if (channel !== socket || channelPending?.socket !== socket) return;
			try {
				if (typeof event.data !== 'string' || event.data.length > 4096) throw new Error('Invalid status message');
				channelPending.finish(null, JSON.parse(event.data));
			} catch (error) { channelPending?.finish(error); closeChannel(); }
		};
	}
	function readStatus(signal) {
		connectChannel();
		if (channel?.readyState !== 1) return fetch('/api/status', { cache: 'no-store', credentials: 'same-origin', signal });
		const socket = channel;
		return new Promise((resolve, reject) => {
			const pending = { socket, finish(error, value) {
				if (channelPending !== pending) return;
				channelPending = null; signal.removeEventListener('abort', abort);
				if (error) reject(error); else resolve({ ok: true, websocket: true, json: async () => value });
			} };
			const abort = () => { pending.finish(new Error('Status request aborted')); closeChannel(); };
			channelPending = pending;
			signal.addEventListener('abort', abort, { once: true });
			if (signal.aborted) { abort(); return; }
			try { socket.send('status'); } catch (error) { pending.finish(error); closeChannel(); }
		});
	}

	function render() {
		lamp.classList.toggle('on', state.led);
		lamp.setAttribute('aria-label', state.led ? 'LED is on' : 'LED is off');
		value.textContent = state.led ? 'On' : 'Off';
		button.textContent = active?.write ? 'Saving…' : state.led ? 'Turn off' : 'Turn on';
		button.disabled = state.pending;
		button.setAttribute('aria-pressed', String(state.led));
		form.setAttribute('aria-busy', String(state.pending));
		refresh.setAttribute('aria-disabled', String(state.pending));
		status.textContent = state.message;
		status.dataset.state = state.pending ? 'pending' : state.error ? 'error' : 'ready';
	}
	function clearPoll() { clearTimeout(pollTimer); pollTimer = null; }
	function schedule() {
		clearPoll();
		if (!stopped && !document.hidden && !active) pollTimer = setTimeout(() => request(false), Math.min(60000, 5000 * 2 ** state.failures));
	}
	async function request(write) {
		if (stopped || active || (document.hidden && !write)) return;
		clearPoll();
		const operation = { controller: new AbortController(), write };
		active = operation;
		state.pending = true; state.error = false;
		state.message = write ? 'Saving LED state…' : 'Refreshing device status…'; render();
		const timeout = setTimeout(() => operation.controller.abort(), 15000);
		try {
			const response = write ? await fetch('/api/led', {
				method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: operation.controller.signal,
				headers: { 'content-type': 'application/json' }, body: JSON.stringify({ led: !state.led }),
			}) : await readStatus(operation.controller.signal);
			if (!response.ok) throw new Error('HTTP ' + response.status);
			const next = await response.json();
			if (!next || typeof next.led !== 'boolean' || (!write && (!Number.isFinite(next.uptimeUs) || next.uptimeUs < 0 || !Number.isSafeInteger(next.requests) || next.requests < 0 || typeof next.address !== 'string'))) throw new Error('Invalid device response');
			if (active !== operation || stopped) return;
			state.led = next.led; state.failures = 0;
			if (!write) { uptime.textContent = String(Math.floor(next.uptimeUs / 1000000)); requests.textContent = String(next.requests); address.textContent = next.address; }
			state.message = write ? 'LED state confirmed by device.' : response.websocket ? 'Device status is current (WebSocket).' : 'Device status is current.';
		} catch (_) {
			if (active !== operation || stopped) return;
			state.failures = Math.min(state.failures + 1, 4); state.error = true;
			const seconds = Math.min(60, 5 * 2 ** state.failures);
			state.message = (write ? 'Change not confirmed. ' : 'Unable to refresh. ') + 'Checking device again in ' + seconds + ' seconds.';
		} finally {
			clearTimeout(timeout);
			if (active === operation) { active = null; state.pending = false; render(); schedule(); }
		}
	}
	form.addEventListener('submit', event => { event.preventDefault(); request(true); });
	refresh.addEventListener('click', event => { event.preventDefault(); request(false); });
	document.addEventListener('visibilitychange', () => { if (document.hidden) { clearPoll(); closeChannel(); } else request(false); });
	window.addEventListener('pagehide', () => { stopped = true; clearPoll(); active?.controller.abort(); closeChannel(); active = null; state.pending = false; });
	window.addEventListener('pageshow', event => { if (event.persisted) { stopped = false; request(false); } });
	render(); connectChannel(); schedule();
})();
