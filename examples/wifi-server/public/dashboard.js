// SilicTS live browser dashboard. Runs in the browser, not on the ESP32.
// Project license not selected. The ordinary HTML form remains the no-JavaScript fallback.
(() => {
	'use strict';
	const canFetch = typeof fetch === 'function' && typeof AbortController === 'function';
	const canConnect = typeof WebSocket === 'function';
	if (!canFetch && !canConnect) return;
	const element = id => document.getElementById(id);
	const form = element('led-form'), button = element('led-button');
	const lamp = element('led-lamp'), value = element('led-value');
	const uptime = element('uptime-value'), requests = element('requests-value');
	const address = element('address-value'), status = element('connection-status');
	const refresh = element('refresh-status');
	if (![form, button, lamp, value, uptime, requests, address, status, refresh].every(Boolean)) return;
	const state = {
		led: document.body.dataset.led === 'true', failures: 0, pending: false, error: false,
		message: canConnect ? 'Connecting for live updates…' : 'Automatic status updates enabled (HTTP fallback).',
	};
	let active = null, pollTimer = null, stopped = false, nextId = 1, revision = 0;
	let channel = null, live = false, connectTimer = null, staleTimer = null;
	const delay = () => Math.min(60000, 5000 * 2 ** state.failures);
	const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

	function render() {
		lamp.classList.toggle('on', state.led);
		lamp.setAttribute('aria-label', state.led ? 'LED is on' : 'LED is off');
		setText(value, state.led ? 'On' : 'Off');
		setText(button, active?.write ? 'Saving…' : state.led ? 'Turn off' : 'Turn on');
		button.disabled = state.pending;
		button.setAttribute('aria-pressed', String(state.led));
		form.setAttribute('aria-busy', String(state.pending));
		refresh.setAttribute('aria-disabled', String(state.pending));
		setText(status, state.message);
		status.dataset.state = state.pending ? 'pending' : state.error ? 'error' : 'ready';
	}

	function validStatus(next) {
		return next !== null && typeof next === 'object' && !Array.isArray(next)
			&& typeof next.led === 'boolean'
			&& Number.isFinite(next.uptimeUs) && next.uptimeUs >= 0
			&& Number.isSafeInteger(next.requests) && next.requests >= 0
			&& typeof next.address === 'string' && next.address.length > 0 && next.address.length <= 255
			&& typeof next.simulated === 'boolean';
	}
	function applyStatus(next) {
		revision++;
		state.led = next.led;
		setText(uptime, String(Math.floor(next.uptimeUs / 1000000)));
		setText(requests, String(next.requests));
		setText(address, next.address);
	}
	function clearPoll() { clearTimeout(pollTimer); pollTimer = null; }
	function schedule() {
		clearPoll();
		if (!stopped && !document.hidden && !active && !live) {
			pollTimer = setTimeout(() => { pollTimer = null; request(false, true); }, delay());
		}
	}
	function failed(write) {
		state.failures = Math.min(4, state.failures + 1);
		state.error = true;
		state.message = (write ? 'Change not confirmed. ' : 'Live updates interrupted. ')
			+ 'Checking device again in ' + delay() / 1000 + ' seconds.';
	}
	function finish(operation, error) {
		if (active !== operation) return;
		clearTimeout(operation.timeout);
		active = null;
		state.pending = false;
		if (error) failed(operation.write);
		else {
			state.failures = 0;
			state.error = false;
			state.message = operation.write ? 'LED state confirmed by device.'
				: live ? 'Live updates connected (WebSocket).' : 'Device status is current (HTTP fallback).';
		}
		render();
		schedule();
	}
	// Stop tracking the active request. Aborting a response that is still
	// arriving makes the browser reset its connection, so only a departing
	// page aborts; otherwise the late reply is read and ignored, and the
	// connection stays open for the next request.
	function cancelOperation(abort) {
		const operation = active;
		active = null;
		state.pending = false;
		if (operation) {
			clearTimeout(operation.timeout);
			if (abort) operation.controller?.abort();
		}
	}
	function closeChannel() {
		const socket = channel;
		channel = null;
		live = false;
		clearTimeout(connectTimer); connectTimer = null;
		clearTimeout(staleTimer); staleTimer = null;
		if (socket) {
			try { socket.close(); } catch {}
		}
	}
	function failChannel(socket) {
		if (channel !== socket) return;
		closeChannel();
		if (active?.socket === socket) finish(active, true);
		else { failed(false); render(); schedule(); }
	}
	function watchChannel(socket) {
		clearTimeout(staleTimer);
		staleTimer = setTimeout(() => failChannel(socket), 15000);
	}
	function connectChannel() {
		if (!canConnect || stopped || document.hidden || channel) return;
		let socket;
		try {
			socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
		} catch {
			failed(false); render(); return;
		}
		channel = socket;
		connectTimer = setTimeout(() => failChannel(socket), 10000);
		socket.onopen = () => {
			if (channel !== socket || stopped || document.hidden) return;
			clearTimeout(connectTimer); connectTimer = null;
			watchChannel(socket);
		};
		socket.onclose = socket.onerror = () => failChannel(socket);
		socket.onmessage = event => {
			if (channel !== socket || stopped || document.hidden) return;
			let next;
			try {
				if (typeof event.data !== 'string' || event.data.length > 4096) throw new Error('Invalid status');
				next = JSON.parse(event.data);
				if (!validStatus(next) || (next.type !== 'status' && next.type !== 'ack')) throw new Error('Invalid status');
				if (next.type === 'ack' && (!Number.isSafeInteger(next.id) || next.id <= 0)) throw new Error('Invalid acknowledgement');
			} catch { failChannel(socket); return; }
			const operation = active;
			if (next.type === 'ack' && (!operation?.write || operation.socket !== socket || operation.id !== next.id)) return;
			// A pushed snapshot supersedes an older HTTP read; HTTP mutations still need their own response.
			if (operation && !operation.write && operation.controller) cancelOperation(false);
			live = true;
			clearPoll();
			watchChannel(socket);
			applyStatus(next);
			state.failures = 0;
			state.error = false;
			if (next.type === 'ack' || (operation?.socket === socket && !operation.write)) finish(operation, false);
			else {
				if (!active) state.message = 'Live updates connected (WebSocket).';
				render();
			}
		};
	}

	async function request(write, fallback = false) {
		if (stopped || document.hidden || active) return;
		connectChannel();
		const socket = !fallback && channel?.readyState === 1 ? channel : null;
		if (!socket && !canFetch) { schedule(); return; }
		clearPoll();
		const operation = {
			write, socket, id: write && socket ? nextId++ : 0, revision,
			controller: socket ? null : new AbortController(), timeout: null,
		};
		if (nextId > Number.MAX_SAFE_INTEGER) nextId = 1;
		active = operation;
		state.pending = true;
		state.error = false;
		state.message = write ? 'Saving LED state…' : 'Synchronizing device status…';
		render();
		operation.timeout = setTimeout(() => {
			if (active !== operation) return;
			if (socket) failChannel(socket);
			else { operation.controller.abort(); finish(operation, true); }
		}, 15000);
		if (socket) {
			try { socket.send(write ? JSON.stringify({ type: 'led', id: operation.id, led: !state.led }) : 'status'); }
			catch { failChannel(socket); }
			return;
		}
		try {
			const response = await fetch(write ? '/api/led' : '/api/status', {
				method: write ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin',
				signal: operation.controller.signal,
				...(write ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ led: !state.led }) } : {}),
			});
			if (!response.ok) throw new Error('Device request failed');
			const next = await response.json();
			if (write ? next === null || typeof next !== 'object' || Array.isArray(next) || typeof next.led !== 'boolean' : !validStatus(next)) {
				throw new Error('Invalid status');
			}
			if (active !== operation || stopped || document.hidden) return;
			// A newer WebSocket snapshot always wins over an older HTTP response.
			if (operation.revision === revision) {
				if (write) { state.led = next.led; revision++; }
				else applyStatus(next);
			}
			finish(operation, false);
		} catch { finish(operation, true); }
	}

	function suspend(leaving) { clearPoll(); cancelOperation(leaving); closeChannel(); render(); }
	function resume() {
		if (stopped || document.hidden) return;
		connectChannel();
		if (canFetch) request(false, true);
		else schedule();
	}
	form.addEventListener('submit', event => { event.preventDefault(); request(true); });
	refresh.addEventListener('click', event => { event.preventDefault(); request(false); });
	document.addEventListener('visibilitychange', () => { if (document.hidden) suspend(false); else resume(); });
	window.addEventListener('pagehide', () => { stopped = true; suspend(true); });
	window.addEventListener('pageshow', event => { if (event.persisted) { stopped = false; resume(); } });
	render();
	connectChannel();
	schedule();
})();
