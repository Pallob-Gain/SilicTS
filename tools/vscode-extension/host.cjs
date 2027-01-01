// SilicTS preview CLI and local serial discovery.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);

const launcher = process.platform === 'win32' ? 'silicts.exe' : 'silicts';

async function findManagers(searchPath, saved) {
	const candidates = new Set();
	const names = [saved, ...searchPath.split(path.delimiter)
		.map(dir => dir.replace(/^"(.*)"$/, '$1'))
		.filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, launcher))];
	for (const file of names) {
		if (!file || !path.isAbsolute(file) || path.basename(file).toLowerCase() !== launcher) continue;
		try {
			const real = await fs.realpath(file);
			if ((await fs.stat(real)).isFile()) candidates.add(real);
		} catch { /* Skip stale selections and inaccessible PATH entries. */ }
	}
	return [...candidates];
}

// An explicit selection is required before we launch even a version probe.
async function run(exe, args, { signal, diagnostics = false } = {}) {
	if (!path.isAbsolute(exe)) throw new Error('Select an absolute SilicTS executable path.');
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^NODE_(OPTIONS|PATH)$/i.test(name)));
	env.SILICTS_EXACT_ENGINE = '1';
	let output, failed;
	try {
		({ stdout: output } = await exec(exe, [...args, '--json'], {
			cwd: path.dirname(exe), windowsHide: true, signal, env, timeout: 30000, maxBuffer: 2 * 1024 * 1024,
		}));
	} catch (error) {
		if (!error.stdout || error.killed) throw error;
		output = error.stdout;
		failed = error;
	}
	let reply;
	try { reply = JSON.parse(output); } catch {
		throw new Error('Expected JSON from SilicTS. Choose a compatible preview using Set Up SilicTS.');
	}
	if (reply?.protocolVersion !== 1) throw new Error('Unsupported SilicTS CLI protocol. Select a matching preview.');
	if (diagnostics && reply.status === 'error' && reply.command === 'check' && reply.diagnostics?.length) return reply;
	if (reply.status !== 'ok') {
		const problem = reply.diagnostics?.[0];
		throw new Error([problem?.message, problem?.hint].filter(Boolean).join(' ') || 'SilicTS command failed.');
	}
	if (failed) throw failed;
	return reply;
}

function parsePorts(names, windows) {
	const valid = windows ? /^COM[1-9]\d*$/i : /^(?:cu\..+|tty(?:USB|ACM|AMA|S)\d+|rfcomm\d+)$/;
	return [...new Set(names.map(s => s.trim()).filter(s => valid.test(s))
		.map(s => windows ? s.toUpperCase() : '/dev/' + s))]
		.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

async function serialPorts() {
	if (process.platform !== 'win32') return parsePorts(await fs.readdir('/dev'), false);
	// Query Windows' port list without opening, resetting or writing to any board.
	const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	const { stdout } = await exec(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
		'[System.IO.Ports.SerialPort]::GetPortNames()'], { windowsHide: true, timeout: 10000 });
	return parsePorts(stdout.split(/\r?\n/), true);
}

module.exports = { launcher, findManagers, run, serialPorts, parsePorts };
