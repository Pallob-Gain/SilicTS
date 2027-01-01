// SilicTS release discovery for the Windows launcher and editor. MIT.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const repo = 'Pallob-Gain/SilicTS';
const origin = 'https://github.com/' + repo + '/releases/';
const stable = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;
const sha256 = /^[a-f0-9]{64}$/;
const positive = n => Number.isSafeInteger(n) && n > 0;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function version(value) {
	if (typeof value !== 'string' || !stable.test(value)) throw new Error('Expected a stable SilicTS version (X.Y.Z).');
	return value;
}

function checkPin(pin) {
	version(pin.version);
	if (![pin.inventorySha256, pin.sha256].every(s => typeof s === 'string' && sha256.test(s)) ||
		![pin.packageVersion, pin.aotAbiVersion, pin.files, pin.installedBytes, pin.downloadBytes].every(positive) ||
		(pin.previewSha256 !== undefined && (typeof pin.previewSha256 !== 'string' || !sha256.test(pin.previewSha256))) ||
		(pin.bytes !== undefined && (!positive(pin.bytes) || pin.bytes > 32 * 1024 ** 2)))
		throw new Error('Invalid SilicTS release information.');
	return pin;
}

// One attestation must bind the metadata, ZIP and installer to the same
// main-branch workflow run. No link or command from the manifest is executed.
function pinFromAttestation(bytes, verified, requested) {
	const m = JSON.parse(bytes);
	const v = version(m.version);
	if ((requested && v !== requested) || m.host !== 'win32-x64' || m.schemaVersion !== 1 ||
		m.protocolVersion !== 1 || m.archive !== 'SilicTS-' + v + '-win32-x64.zip' ||
		!sha256.test(m.sha256) || ![m.entries, m.bytes, m.unpackedBytes].every(positive) ||
		(m.gtk && (!positive(m.gtk.bytes) || !Array.isArray(m.gtk.files) || !m.gtk.files.every(f => positive(f.bytes)))))
		throw new Error('Unexpected Windows release metadata.');
	const files = m.gtk?.files ?? [];
	for (const entry of verified) {
		const subjects = entry.verificationResult?.statement?.subject;
		if (!Array.isArray(subjects)) continue;
		const digests = new Map(subjects.map(s => [s.name, s.digest?.sha256]));
		if (digests.size !== subjects.length || digests.get('release.json') !== hash(bytes) ||
			digests.get(m.archive) !== m.sha256 || !digests.has('silicts-init.exe')) continue;
		return checkPin({
			version: v, sha256: digests.get('silicts-init.exe'), inventorySha256: m.inventorySha256,
			...(m.previewSha256 === undefined ? {} : { previewSha256: m.previewSha256 }),
			packageVersion: m.packageVersion, aotAbiVersion: m.aotAbiVersion,
			files: m.entries + files.length - 1, // engine/preview.json is outside its own inventory.
			installedBytes: m.unpackedBytes + files.reduce((n, f) => n + f.bytes, 0),
			downloadBytes: m.bytes + (m.gtk?.bytes ?? 0)
		});
	}
	throw new Error('No single verified build covers the installer, metadata and archive.');
}

async function verify(directory, signal) {
	// Use the system GitHub CLI, never resolve an executable from the opened project.
	const programs = process.env.ProgramW6432 || process.env.ProgramFiles;
	if (!programs || !path.isAbsolute(programs)) throw new Error('Windows Program Files is unavailable.');
	const gh = path.join(programs, 'GitHub CLI', 'gh.exe');
	const args = ['attestation', 'verify', 'release.json', '--bundle', 'provenance.sigstore.json',
		'--repo', repo, '--signer-workflow', repo + '/.github/workflows/windows-release.yml',
		'--source-ref', 'refs/heads/main', '--deny-self-hosted-runners', '--format', 'json'];
	try {
		const { stdout } = await execute(gh, args, { cwd: directory, windowsHide: true, signal,
			timeout: 90000, maxBuffer: 4 * 1024 ** 2 });
		return JSON.parse(stdout);
	} catch (error) {
		signal?.throwIfAborted();
		if (error.code === 'ENOENT') throw new Error('Install GitHub CLI for Windows to verify newly published versions, or use a newer SilicTS installer or extension.');
		throw new Error('GitHub could not verify the SilicTS main workflow attestation. No installer was run.');
	}
}

// Check every redirect and bound metadata independently of the installer.
async function fetchAsset(url, get, signal, limit) {
	const timeout = AbortSignal.timeout(90000);
	const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
	for (let redirects = 0; redirects <= 5; redirects++) {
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
			throw new Error('Cannot download SilicTS release (HTTP ' + response.statusCode + ').');
		}
		const chunks = [];
		let bytes = 0;
		for await (const chunk of response) {
			bytes += chunk.length;
			if (bytes > limit) throw new Error('Oversized SilicTS installer or release metadata.');
			chunks.push(chunk);
		}
		return Buffer.concat(chunks, bytes);
	}
	throw new Error('Too many SilicTS installer redirects.');
}

// Receipts are user-level state alongside installations. They are written
// only after verification. Project files select exact identities, never pins.
const receiptFile = (root, v) => path.join(root, '.verified', version(v) + '.json');

async function remember(root, pin, regularDirectory) {
	const file = receiptFile(root, pin.version), dir = path.dirname(file);
	await fs.mkdir(dir, { recursive: true });
	await regularDirectory(dir);
	const tmp = path.join(dir, '.' + randomUUID());
	try {
		await fs.writeFile(tmp, JSON.stringify(checkPin(pin)) + '\n', { flag: 'wx', mode: 0o600 });
		// A receipt is immutable for a given version.
		try { await fs.link(tmp, file); }
		catch (error) {
			if (error.code !== 'EEXIST') throw error;
			const old = await receipt(root, pin.version, regularDirectory);
			if (old.sha256 !== pin.sha256 || old.inventorySha256 !== pin.inventorySha256)
				throw new Error('A different release is already recorded for SilicTS ' + pin.version);
		}
	} finally { await fs.rm(tmp, { force: true }); }
}

async function receipt(root, v, regularDirectory) {
	const file = receiptFile(root, v);
	await regularDirectory(path.dirname(file));
	const info = await fs.lstat(file);
	if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error('Invalid toolchain receipt.');
	const p = checkPin(JSON.parse(await fs.readFile(file, 'utf8')));
	if (p.version !== v) throw new Error('Toolchain receipt version mismatch.');
	return p;
}

async function savedPins(root, regularDirectory) {
	const dir = path.join(root, '.verified');
	try { await regularDirectory(dir); }
	catch (error) { if (error.code === 'ENOENT') return []; throw error; }
	const pins = [];
	for (const name of await fs.readdir(dir)) {
		const v = name.slice(0, -5);
		if (name.endsWith('.json') && stable.test(v)) pins.push(await receipt(root, v, regularDirectory));
	}
	return pins;
}

async function discover({ requested, root, signal, get, regularDirectory, verifyBuild = verify, known }) {
	const tag = requested ? 'download/v' + version(requested) : 'latest/download';
	const manifest = await fetchAsset(new URL(origin + tag + '/release.json'), get, signal, 4 * 1024 ** 2);
	const v = version(JSON.parse(manifest).version);
	if (requested && requested !== v) throw new Error('Release version mismatch.');
	const existing = known.find(item => item.version === v);
	if (existing) return existing;
	const bundle = await fetchAsset(new URL(origin + 'download/v' + v + '/provenance.sigstore.json'), get, signal, 1024 ** 2);
	await fs.mkdir(root, { recursive: true });
	await regularDirectory(root);
	const temp = await fs.mkdtemp(path.join(root, '.verify-'));
	const metadata = path.join(temp, 'release.json'), proof = path.join(temp, 'provenance.sigstore.json');
	try {
		await fs.writeFile(metadata, manifest, { flag: 'wx' });
		await fs.writeFile(proof, bundle, { flag: 'wx' });
		const verified = await verifyBuild(temp, signal);
		const pin = pinFromAttestation(manifest, verified, v);
		await remember(root, pin, regularDirectory);
		return pin;
	} finally {
		for (const f of [metadata, proof]) await fs.rm(f, { force: true });
		await fs.rmdir(temp);
	}
}

module.exports = { version, fetchAsset, pinFromAttestation, savedPins, discover };
