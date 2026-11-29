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
			const response = await fetch(write ? '/api/led' : '/api/status', {
				method: write ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin', signal: operation.controller.signal,
				...(write ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ led: !state.led }) } : {}),
			});
			if (!response.ok) throw new Error('HTTP ' + response.status);
			const next = await response.json();
			if (!next || typeof next.led !== 'boolean' || (!write && (!Number.isFinite(next.uptimeUs) || next.uptimeUs < 0 || !Number.isSafeInteger(next.requests) || next.requests < 0 || typeof next.address !== 'string'))) throw new Error('Invalid device response');
			if (active !== operation || stopped) return;
			state.led = next.led; state.failures = 0;
			if (!write) { uptime.textContent = String(Math.floor(next.uptimeUs / 1000000)); requests.textContent = String(next.requests); address.textContent = next.address; }
			state.message = write ? 'LED state confirmed by device.' : 'Device status is current.';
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
	document.addEventListener('visibilitychange', () => { if (document.hidden) clearPoll(); else request(false); });
	window.addEventListener('pagehide', () => { stopped = true; clearPoll(); active?.controller.abort(); active = null; state.pending = false; });
	window.addEventListener('pageshow', event => { if (event.persisted) { stopped = false; request(false); } });
	render(); schedule();
})();
