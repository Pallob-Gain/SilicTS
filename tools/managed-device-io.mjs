// SilicTS standalone device actions. Project license not selected.
import { spawn } from 'node:child_process';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDeviceLock } from './device-lock.mjs';
import { ensureEspTools } from './setup-esp.mjs';
import { parseUpload, uploadFirmware } from './upload-firmware.mjs';

const monitor = fileURLToPath(new URL('./managed-monitor.py', import.meta.url));
const maxCapture = 1024 * 1024;

function selectedPort(port) {
	if (typeof port !== 'string' || !port) throw new Error('Select a serial port explicitly with --port.');
	return parseUpload(['--port', port]).port;
}

function integer(input, name, max) {
	if (!['string', 'number'].includes(typeof input) || !/^[1-9][0-9]*$/.test(String(input)) || Number(input) > max)
		throw new Error('Choose --' + name + ' between 1 and ' + max + '.');
	return Number(input);
}

export async function uploadDevice({ directory, target, packageSha256, port, dryRun = false, signal, json = false, tools }) {
	port = selectedPort(port);
	if (!isAbsolute(directory) || typeof target !== 'string' || !target ||
		typeof packageSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(packageSha256))
		throw new Error('Upload requires the selected board, firmware directory and current package SHA-256.');
	signal?.throwIfAborted();
	const options = parseUpload(['--port', port, '--directory', directory]);
	const { verification, segments, board, uploaded } = await uploadFirmware({
		...options, expectedTarget: target, packageSha256, tools, quiet: json, signal, dryRun,
	});
	return { directory, target, packageSha256, port, baud: options.baud, dryRun, uploaded,
		console: verification.console.transport, segments, board };
}

// The Python monitor writes only bytes read from the selected port. Keep
// stdout free for the launcher's single JSON response during timed captures.
function streamSerial({ python, env }, { port, baud, durationMs, json, signal }, check) {
	signal?.throwIfAborted();
	check();
	return new Promise((resolve, reject) => {
		const child = spawn(python, ['-I', '-B', '-u', monitor, port, String(baud), String(durationMs ?? 0)], {
			cwd: dirname(monitor), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal,
		});
		let reason, stderr = '', bytes = 0;
		const capture = json ? Buffer.alloc(maxCapture) : undefined;
		const stop = error => { reason ??= error; child.kill(); };
		const timer = durationMs && setTimeout(() => stop(new Error('Serial monitor timed out.')), durationMs + 10000);
		child.once('error', error => { reason ??= error; });
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', text => { stderr = (stderr + text).slice(-8192); });
		child.stdout.on('data', chunk => {
			if (reason) return;
			if (json) {
				if (bytes + chunk.length > maxCapture)
					return stop(new Error('Serial capture exceeded 1 MiB. Choose a shorter --duration-ms.'));
				chunk.copy(capture, bytes);
			}
			bytes += chunk.length;
		});
		if (!json) {
			console.log('Monitoring ' + port + ' at ' + baud + ' baud. Press Ctrl+C to stop.');
			child.stdout.pipe(process.stdout, { end: false });
		}
		// Retain the lock until close, even if cancellation reports an error first.
		child.once('close', (code, killedBy) => {
			clearTimeout(timer);
			if (reason) return reject(reason);
			if (code !== 0) return reject(new Error('Serial monitor on ' + port + ' failed: ' + (stderr.trim() || (code ?? killedBy))));
			resolve({ port, baud, durationMs, bytes, ...(json && { output: capture.toString('utf8', 0, bytes) }) });
		});
	});
}

export async function monitorDevice({ port, baud = 115200, durationMs, signal, json = false, tools }) {
	port = selectedPort(port);
	baud = integer(baud, 'baud', 4000000);
	if (json && durationMs === undefined) throw new Error('Serial monitor --json requires --duration-ms.');
	if (durationMs !== undefined) durationMs = integer(durationMs, 'duration-ms', 3600000);
	signal?.throwIfAborted();
	const selected = tools ?? await ensureEspTools();
	return withDeviceLock({ python: selected.python, port },
		check => streamSerial(selected, { port, baud, durationMs, signal, json }, check));
}
