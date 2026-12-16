// SilicTS host resource locks. Project license not selected.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// A child owns the native handle. Closing stdin also works if Node crashes.
// No timestamp or PID grants permission to remove somebody else's lock.
export async function withHostLock({ python, path, label, waitSec = 600 }, action) {
	if (!Number.isFinite(waitSec) || waitSec < 0 || waitSec > 86400) throw new Error('Invalid lock timeout');
	const script = fileURLToPath(new URL('./host_lock.py', import.meta.url));
	const child = spawn(python, ['-B', script, path, String(waitSec), label, String(process.pid)],
		{ windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
	child.stdin.on('error', () => {}); // A failed acquisition closes the pipe first.
	const closed = new Promise(resolve => child.once('close', resolve));
	const ready = new Promise((resolve, reject) => {
		child.on('error', reject);
		child.stdout.setEncoding('utf8');
		let line = '';
		child.stdout.on('data', data => {
			line += data;
			if (line.includes('\n')) {
				if (line.trim() === 'locked') resolve();
				else reject(new Error('Invalid lock response'));
			}
		});
		closed.then(code => reject(new Error(code === 2 ? label + ' is locked' : 'Could not acquire ' + label)));
	});
	const report = setInterval(() => console.error('Waiting for ' + label), 120000);
	try {
		await ready;
		clearInterval(report);
		const check = () => {
			if (child.exitCode !== null || child.signalCode !== null) throw new Error('Lost lock for ' + label);
		};
		check();
		const result = await action(check);
		check();
		return result;
	} finally {
		clearInterval(report);
		child.stdin.end();
		await closed;
	}
}
