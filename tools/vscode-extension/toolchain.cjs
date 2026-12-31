// SilicTS Windows release installation and recovery for VS Code. MIT.
'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const https = require('node:https');
const path = require('node:path');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const { run } = require('./host.cjs');

// Append verified releases here, keeping earlier pins for offline rollback.
// The Marketplace extension delivers the trust anchors. Never learn a hash
// from the same server response as the executable it is meant to verify.
const releases = [{
	version: '0.1.0',
	sha256: 'd5488b17d7d4a0fab165454cbfe6224c5267a8962ba2bd58dd283a500c98647f',
	bytes: 758272,
	downloadBytes: 758272 + 48229066 + 193112032,
	installedBytes: 131925127 + 44793077,
	inventorySha256: '61daf735cd27c6bc7919abc2776b51378c05935d25833d7074b6f6f8a74c13b6',
	packageVersion: 40,
	aotAbiVersion: 10,
	files: 1848,
}];

const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const hash = data => createHash('sha256').update(data).digest('hex');

function isNewer(version, current) {
	if (![version, current].every(v => typeof v === 'string' && stable.test(v))) return false;
	const a = version.split('.'), b = current.split('.');
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return BigInt(a[i]) > BigInt(b[i]);
	return false;
}

function defaultRoot(localAppData = process.env.LOCALAPPDATA) {
	if (!localAppData || !path.isAbsolute(localAppData)) throw new Error('Windows LocalAppData is unavailable.');
	return path.join(localAppData, 'Programs', 'SilicTS', 'releases');
}

async function regularDirectory(dir) {
	if (!path.isAbsolute(dir)) throw new Error('Expected an absolute SilicTS directory.');
	// Windows can expand short names such as RUNNER~1 in realpath(). Check
	// each ancestor directly, so junctions remain forbidden even above a
	// destination that has not been created yet.
	const full = path.resolve(dir);
	let current = path.parse(full).root;
	for (const part of full.slice(current.length).split(path.sep)) {
		current = path.join(current, part);
		const info = await fs.lstat(current);
		if (info.isSymbolicLink() || !info.isDirectory())
			throw new Error('Expected a local directory without links at ' + current);
	}
}

// Check the release before starting even the version probe. The inventory
// digest is pinned separately from the installer so a CLI installed earlier
// from the terminal can be reused without downloading or trusting its code.
async function verifyFiles(dir, release, signal) {
	await regularDirectory(dir);
	const manifest = path.join(dir, 'engine', 'preview.json');
	await regularDirectory(path.dirname(manifest));
	const stat = await fs.lstat(manifest);
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)
		throw new Error('Invalid SilicTS release inventory.');
	const { version, files, digest } = JSON.parse(await fs.readFile(manifest, 'utf8'));
	if (version !== release.version || digest !== release.inventorySha256 || !Array.isArray(files)
		|| files.length !== release.files || hash(JSON.stringify(files)) !== digest)
		throw new Error('This installation does not match the SilicTS ' + release.version + ' release.');
	const pending = new Map(files.map(item => [item.path, item]));
	const folders = new Set();
	for (const file of pending.keys()) {
		for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) folders.add(file.slice(0, i));
	}
	// Reject unlisted executable or DLL additions as well as missing files.
	async function visit(parent, prefix) {
		for (const file of await fs.readdir(parent, { withFileTypes: true })) {
			signal?.throwIfAborted();
			const name = prefix + file.name, full = path.join(parent, file.name);
			if (name === 'engine/preview.json') continue;
			if (file.isDirectory() && folders.has(name)) {
				await visit(full, name + '/');
				continue;
			}
			const item = pending.get(name);
			if (!item || !file.isFile()) throw new Error('Unexpected entry in SilicTS installation: ' + name);
			const info = await fs.lstat(full);
			if (!info.isFile() || info.nlink !== 1 || info.size !== item.bytes)
				throw new Error('Invalid SilicTS file: ' + name);
			const sha = createHash('sha256');
			if (info.size < 1024 * 1024) sha.update(await fs.readFile(full));
			else for await (const chunk of createReadStream(full, { signal })) sha.update(chunk);
			if (sha.digest('hex') !== item.sha256) throw new Error('Changed SilicTS file: ' + name);
			pending.delete(name);
		}
	}
	await visit(dir, '');
	if (pending.size) throw new Error('Missing SilicTS file: ' + pending.keys().next().value);
}

// The extension host may replace fetch with Chromium's opaque manual
// redirects. Node HTTPS exposes Location for checking every hop.
function request(url, signal) {
	return new Promise((resolve, reject) => {
		https.get(url, { signal }, resolve).on('error', reject);
	});
}

async function download(release, get, signal) {
	let url = new URL(release.url);
	const timeout = AbortSignal.timeout(90000);
	const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
	for (let redirects = 0; redirects <= 4; redirects++) {
		if (url.protocol !== 'https:' || url.port || url.username || url.password ||
			!['github.com', 'release-assets.githubusercontent.com'].includes(url.hostname))
			throw new Error('Unexpected SilicTS release host.');
		const response = await get(url, abort);
		if (response.statusCode !== 200) {
			response.destroy();
			if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
				url = new URL(response.headers.location, url);
				continue;
			}
			throw new Error('Cannot download SilicTS installer (HTTP ' + response.statusCode + ').');
		}
		const data = Buffer.alloc(release.bytes);
		let size = 0;
		for await (const chunk of response) {
			if (size + chunk.length > data.length) throw new Error('Oversized SilicTS installer.');
			data.set(chunk, size);
			size += chunk.length;
		}
		if (size !== release.bytes || hash(data) !== release.sha256)
			throw new Error('SilicTS installer verification failed. Nothing was run.');
		return data;
	}
	throw new Error('Too many SilicTS installer redirects.');
}

// Dependencies are fixed in the extension. Tests substitute isolated fixtures
// for the host and the release service without running a downloaded program.
function createToolchain(pins, { platform = process.platform, arch = process.arch, get = request,
	exec = execute, probe = run } = {}) {
	const catalogue = pins.map(pin => Object.freeze({
		...pin, url: 'https://github.com/Pallob-Gain/SilicTS/releases/download/v' + pin.version + '/silicts-init.exe',
	})).sort((a, b) => isNewer(a.version, b.version) ? -1 : isNewer(b.version, a.version) ? 1 : 0);
	const latest = catalogue[0];

	function releaseFor(version) {
		if (platform !== 'win32' || arch !== 'x64') throw new Error('SilicTS releases require Windows x64.');
		const pin = catalogue.find(r => r.version === version);
		if (!pin || !stable.test(version)) throw new Error('This SilicTS release is unavailable in this extension.');
		return pin;
	}

	async function listInstalled(root = defaultRoot()) {
		try { await regularDirectory(root); }
		catch (error) { if (error.code === 'ENOENT') return []; throw error; }
		const entries = await fs.readdir(root, { withFileTypes: true });
		const found = [];
		for (const { version } of catalogue) {
			for (const { name } of entries.filter(entry => entry.isDirectory())) {
				if (name !== version && !(name.startsWith(version + '-repair-') &&
					/^[\da-f-]{36}$/.test(name.slice(version.length + 8)))) continue;
				const exe = path.join(root, name, 'bin', 'silicts.exe');
				try {
					if ((await fs.lstat(path.dirname(exe))).isDirectory() && (await fs.lstat(exe)).isFile())
						found.push({ version, exe });
				} catch (error) { if (error.code !== 'ENOENT') throw error; }
			}
		}
		return found;
	}

	async function verifyInstalled(exe, version, signal) {
		const pin = releaseFor(version);
		const dir = path.dirname(path.dirname(exe));
		if (!path.isAbsolute(exe) || path.relative(path.join(dir, 'bin', 'silicts.exe'), exe))
			throw new Error('Select the installed SilicTS launcher.');
		await verifyFiles(dir, pin, signal);
		let reply;
		for (const action of ['--version', 'doctor']) {
			signal?.throwIfAborted();
			const info = await probe(exe, [action, '--offline']);
			const engine = info?.engine;
			if (info?.status !== 'ok' || info.mode !== 'preview' || info.protocolVersion !== 1 ||
				engine?.host !== 'win32-x64' || engine.version !== version || engine.digest !== pin.inventorySha256 ||
				engine.packageVersion !== pin.packageVersion || engine.aotAbiVersion !== pin.aotAbiVersion ||
				(action === 'doctor' && info.installation?.files !== pin.files))
				throw new Error('SilicTS ' + action + ' did not verify release ' + version + '.');
			if (action === '--version') reply = info;
		}
		signal?.throwIfAborted();
		return reply;
	}

	async function install({ version = latest.version, root = defaultRoot(), offline = false,
		signal, onProgress = () => {} } = {}) {
		const pin = releaseFor(version);
		signal?.throwIfAborted();
		for (const item of await listInstalled(root)) {
			if (item.version !== version) continue;
			onProgress('Checking installed SilicTS ' + version + '…');
			try {
				await verifyInstalled(item.exe, version, signal);
				return { ...item, reused: true };
			} catch (error) {
				signal?.throwIfAborted();
				onProgress('Leaving the unverified copy untouched. ' + error.message);
			}
		}
		if (offline) throw new Error('No verified installation of SilicTS ' + version + ' is available offline.');
		await fs.mkdir(root, { recursive: true });
		await regularDirectory(root);
		let destination = path.join(root, version);
		try {
			await fs.lstat(destination);
			destination += '-repair-' + randomUUID();
		} catch (error) { if (error.code !== 'ENOENT') throw error; }

		onProgress('Downloading and verifying the SilicTS ' + version + ' installer…');
		const data = await download(pin, get, signal);
		signal?.throwIfAborted();
		const temp = await fs.mkdtemp(path.join(root, '.setup-'));
		const setup = path.join(temp, 'silicts-init.exe');
		try {
			await fs.writeFile(setup, data, { flag: 'wx', mode: 0o700 });
			onProgress('Installing the CLI, SDK and simulator. The previous installation stays available.');
			signal?.throwIfAborted();
			// The pinned installer checks its embedded bundle hashes, stages the
			// files and atomically renames them. Never change PATH or use a shell.
			// Each system curl transfer has its own 30-minute limit. Killing just
			// the installer on a shorter timer would orphan an active download.
			const env = Object.fromEntries(Object.entries(process.env)
				.filter(([key]) => !/^(NODE_|ELECTRON_|VSCODE_INSPECTOR_OPTIONS$)/i.test(key)));
			await exec(setup, ['--yes', '--portable', destination], { cwd: temp, windowsHide: true, env });
		} finally {
			await fs.rm(setup, { force: true });
			await fs.rmdir(temp);
		}
		signal?.throwIfAborted();
		const exe = path.join(destination, 'bin', 'silicts.exe');
		onProgress('Verifying the installed files and running SilicTS doctor…');
		await verifyInstalled(exe, version, signal);
		return { exe, version, reused: false };
	}

	return { latest, releaseFor, listInstalled, verifyInstalled, install };
}

module.exports = { ...createToolchain(releases), defaultRoot, isNewer, createToolchain };
