// SilicTS Windows release installation and recovery for the CLI and VS Code. MIT.
'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const https = require('node:https');
const path = require('node:path');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const { run } = require('./host.cjs');
const feed = require('./release-feed.cjs');

// Append verified releases here, keeping earlier pins for offline rollback.
// The manager and extension ship bootstrap pins. Never learn a hash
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
}, {
	version: '0.1.1',
	sha256: '509d29ade626ea4c37f41489b25cf6e7ac025cbc844c4c2def2ddb351e0ad921',
	bytes: 807936,
	downloadBytes: 807936 + 48361053 + 193112032,
	installedBytes: 132151398 + 44793077,
	inventorySha256: 'a53f3a1362a2f3220c5f89618be71390986eb99f8d260a8f8b3487c599be413a',
	previewSha256: '6079815da77fb97940c0299727bc6d850ccd8101e7bb557bd0f50f2ab7d12560',
	packageVersion: 40,
	aotAbiVersion: 10,
	files: 1858,
}, {
	version: '0.1.2',
	sha256: 'a77e029b20827e48bf74e5b35d49556797b9d5862cc1f84c3a7432e4ea7e96e7',
	bytes: 808448,
	downloadBytes: 808448 + 48858895 + 193112032,
	installedBytes: 133352773 + 44793077,
	inventorySha256: '494a3a03475cc338272854d63330b86db39972c5dcb2b1c0b8024d84c652d61a',
	previewSha256: '6dc3abe70b9c744bc485ed1025811b64e27fb95700876b42903acd9b62b9271c',
	packageVersion: 40,
	aotAbiVersion: 10,
	files: 2277,
}, {
	version: '0.1.3',
	sha256: 'b69df5f11070f1f7cba2233cbe43e6104cbbd85131fac7072e7b2aa9ed46bd71',
	bytes: 807936,
	downloadBytes: 807936 + 48875951 + 193112032,
	installedBytes: 133386855 + 44793077,
	inventorySha256: '231b277be05a36bfab6fd11b604ca5885614db54754392693967dbea2e6cca9f',
	previewSha256: '17b0e9a345c155634628651129313e370f4790f90a8520e68fc6f525e7fe029b',
	packageVersion: 40,
	aotAbiVersion: 10,
	files: 2277,
}, {
	version: '0.1.4',
	sha256: 'dcf85eedea100fbe54195a73017b82628b500afef09dd99354d03d688edf2341',
	bytes: 808448,
	downloadBytes: 808448 + 48876169 + 193112032,
	installedBytes: 133387427 + 44793077,
	inventorySha256: '10ba7af1f02e79a723c2d46e3cb272a0b4019ba0083540d01a6182587075a4e0',
	previewSha256: 'd036d73e3efa8843c9880f383196a9ae7d0fd1d7a6c862dd09aa483482aa9d70',
	packageVersion: 40,
	aotAbiVersion: 10,
	files: 2277,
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
async function verifyFiles(dir, release, signal, inventory) {
	await regularDirectory(dir);
	const manifest = path.join(dir, 'engine', 'preview.json');
	await regularDirectory(path.dirname(manifest));
	const stat = await fs.lstat(manifest);
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)
		throw new Error('Invalid SilicTS release inventory.');
	const bytes = await fs.readFile(manifest);
	if (release.previewSha256 && hash(bytes) !== release.previewSha256)
		throw new Error('The release inventory file was modified.');
	inventory?.files.set(manifest, stat);
	const { version, files, digest } = JSON.parse(bytes);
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
				inventory?.folders.push(full);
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
			inventory?.files.set(full, info);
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
	const data = await feed.fetchAsset(new URL(release.url), get, signal, release.bytes ?? 32 * 1024 ** 2);
	if ((release.bytes !== undefined && data.length !== release.bytes) || hash(data) !== release.sha256)
		throw new Error('SilicTS installer verification failed. Nothing was run.');
	return data;
}

// Dependencies are fixed in the extension. Tests substitute isolated fixtures
// for the host and the release service without running a downloaded program.
function createToolchain(pins, { platform = process.platform, arch = process.arch, get = request,
	exec = execute, probe = run, verifyBuild } = {}) {
	const toRelease = pin => Object.freeze({
		...pin, url: 'https://github.com/Pallob-Gain/SilicTS/releases/download/v' + pin.version + '/silicts-init.exe',
	});
	const newest = (a, b) => isNewer(a.version, b.version) ? -1 : isNewer(b.version, a.version) ? 1 : 0;
	const catalogue = pins.map(toRelease).sort(newest);
	// Saved receipts support offline selection. A new installer download needs
	// a bundled pin or a fresh attestation check during this process.
	const verified = new Set(pins.map(pin => pin.version));
	function remember(pin) {
		const existing = catalogue.find(item => item.version === pin.version);
		if (existing) {
			if (existing.sha256 !== pin.sha256 || existing.inventorySha256 !== pin.inventorySha256)
				throw new Error('Conflicting SilicTS release identities.');
			return existing;
		}
		const release = toRelease(pin);
		catalogue.push(release);
		catalogue.sort(newest);
		return release;
	}

	async function refresh({ root = defaultRoot(), offline = false, version, signal } = {}) {
		if (version !== undefined) feed.version(version);
		for (const pin of await feed.savedPins(root, regularDirectory)) remember(pin);
		if (offline || (version && verified.has(version)))
			return version ? releaseFor(version) : catalogue[0];
		const fresh = await feed.discover({ requested: version, root, signal, get, regularDirectory, verifyBuild,
			known: catalogue.filter(r => verified.has(r.version)) });
		remember(fresh);
		verified.add(fresh.version);
		return version ? releaseFor(version) : catalogue[0];
	}

	function releaseFor(version) {
		if (platform !== 'win32' || arch !== 'x64') throw new Error('SilicTS releases require Windows x64.');
		const pin = catalogue.find(r => r.version === version);
		if (!pin || !stable.test(version)) throw new Error('This SilicTS release is unavailable locally. Run silicts self install with the exact version while online.');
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

	async function install({ version = catalogue[0].version, root = defaultRoot(), offline = false,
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
		if (!verified.has(version)) await refresh({ root, version, signal });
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

	// Removal checks the staged tree without running it. Only return paths
	// visited under this directory, with children before their parents.
	async function removalInventory(directory, version, signal) {
		const inventory = { files: new Map(), folders: [] };
		await verifyFiles(directory, releaseFor(version), signal, inventory);
		inventory.folders.push(directory);
		return inventory;
	}

	return { get latest() { return catalogue[0]; }, refresh, releaseFor, listInstalled, verifyInstalled, install, removalInventory };
}

module.exports = Object.assign(createToolchain(releases), { defaultRoot, isNewer, createToolchain, regularDirectory });
