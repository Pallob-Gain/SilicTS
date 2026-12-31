// SilicTS reviewed GitHub package catalog. MIT, see LICENSE.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const lock = 'silicts.registry.lock.json';
const layout = {
	library: ['vendor/silicts/libraries', 'index.ts'],
	board: ['hardware/boards', 'board.json'],
	core: ['hardware/chips', 'chip.json'],
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const requireValid = (ok, label) => { if (!ok) throw new Error('Invalid registry ' + label); };
const plain = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
	&& Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const safeName = name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)
	&& !name.endsWith('.') && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(name);
const clean = text => typeof text === 'string' && text.length > 0 && text.length <= 200
	&& !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text);
const key = item => item.kind + '/' + item.id;

function validate(catalog) {
	requireValid(plain(catalog, ['schemaVersion', 'packages']) && catalog.schemaVersion === 1
		&& Array.isArray(catalog.packages), 'catalog');
	const seen = new Map();
	for (const p of catalog.packages) {
		requireValid(plain(p, ['kind', 'id', 'name', 'description', 'version', 'repository', 'commit', 'license', 'files'])
			&& typeof p.kind === 'string' && Object.hasOwn(layout, p.kind) && safeName(p.id) && clean(p.name) && clean(p.description), 'package');
		requireValid(clean(p.version) && /^\d+\.\d+\.\d+$/.test(p.version)
			&& clean(p.commit) && /^[a-f0-9]{40}$/.test(p.commit)
			&& clean(p.repository) && /^[a-zA-Z0-9-]+\/[a-zA-Z0-9][\w.-]*$/.test(p.repository)
			&& clean(p.license) && /^[a-zA-Z0-9.+-]+$/.test(p.license), 'source for ' + p.id);
		const owner = p.repository.split('/')[0].toLowerCase();
		if (p.kind === 'library') requireValid(p.id.toLowerCase().startsWith(owner + '.'), 'publisher namespace');
		const identity = key(p).toLowerCase();
		const first = seen.get(identity);
		if (!first) seen.set(identity, { id: p.id, owner, versions: new Set() });
		const record = seen.get(identity);
		requireValid(record.id === p.id && record.owner === owner && !record.versions.has(p.version), 'duplicate or conflicting package ' + identity);
		record.versions.add(p.version);
		requireValid(Array.isArray(p.files) && p.files.length <= 64, 'file inventory');
		const names = new Set();
		let bytes = 0;
		for (const f of p.files) {
			requireValid(plain(f, ['path', 'source', 'bytes', 'sha256']) && safeName(f.path)
				&& (['LICENSE', 'README.md', layout[p.kind][1]].includes(f.path) || (p.kind === 'library' && /\.tsx?$/.test(f.path)))
				&& clean(f.source) && f.source.split('/').every(safeName) && !names.has(f.path.toLowerCase()), 'file path');
			requireValid(Number.isSafeInteger(f.bytes) && f.bytes > 0 && (bytes += f.bytes) <= 8 * 1024 * 1024
				&& clean(f.sha256) && /^[a-f0-9]{64}$/.test(f.sha256), 'file integrity');
			names.add(f.path.toLowerCase());
		}
		for (const name of [layout[p.kind][1], 'LICENSE']) requireValid(p.files.some(f => f.path === name), 'missing ' + name);
	}
	return catalog.packages;
}

// The extension and CLI ship their own reviewed snapshots. Never load a catalog
// supplied by the workspace, or follow a mutable GitHub tag or branch.
const bundled = path.basename(path.dirname(__dirname)) === 'tools'
	? path.join(__dirname, '../../registry/catalog.json') : path.join(__dirname, 'catalog.json');
const entries = validate(JSON.parse(fs.readFileSync(bundled, 'utf8')));
function search(query = '', kind) {
	const terms = query.toLowerCase().trim().split(/\s+/);
	return structuredClone(entries.filter(p => (!kind || p.kind === kind) &&
		terms.every(term => [p.id, p.name, p.description, p.repository, p.kind].join(' ').toLowerCase().includes(term))));
}

function pin(p) {
	const { kind, id, version, repository, commit } = p;
	return { kind, id, version, repository, commit, integrity: hash(JSON.stringify(p.files.map(f => [f.path, f.source, f.bytes, f.sha256]))) };
}

function trusted(value) {
	const entry = entries.find(p => key(value) === key(p) && value.version === p.version);
	if (!entry) throw new Error('Package unavailable in this SilicTS release. Check the registry and installed version.');
	return entry;
}

function checkedFile(p, f, bytes) {
	if (bytes.length !== f.bytes || hash(bytes) !== f.sha256)
		throw new Error('Registry integrity mismatch for ' + key(p) + '/' + f.path);
	if (p.kind !== 'library' && f.path === layout[p.kind][1]) {
		const value = JSON.parse(bytes.toString('utf8'));
		const board = p.kind === 'board';
		requireValid(value.id === p.id && value.format === (board ? 'silicts-board-v1' : 'silicts-chip-v1')
			&& (!board || (safeName(value.chip) && !Object.hasOwn(value, 'chipDefinition'))), 'hardware descriptor');
	}
	return bytes;
}

async function download(entry, { signal } = {}) {
	const p = trusted(entry);
	const result = new Map();
	for (const f of p.files) {
		const url = 'https://raw.githubusercontent.com/' + p.repository + '/' + p.commit + '/' + f.source;
		const timeout = AbortSignal.timeout(30000);
		const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
		if (!response.ok || !response.body) throw new Error('Could not download ' + url + ' (HTTP ' + response.status + ')');
		const bytes = Buffer.alloc(f.bytes);
		let offset = 0;
		for await (const chunk of response.body) {
			if (offset + chunk.length > bytes.length) throw new Error('Registry download exceeds declared size for ' + f.path);
			bytes.set(chunk, offset);
			offset += chunk.length;
		}
		result.set(f.path, checkedFile(p, f, bytes.subarray(0, offset)));
	}
	return result;
}

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
function rootOf(project) {
	requireValid(path.isAbsolute(project) && stat(project)?.isDirectory()
		&& stat(path.join(project, 'silicts.json'))?.isFile(), 'project directory');
	return fs.realpathSync(project);
}

function readPins(root) {
	const file = path.join(root, lock);
	const info = stat(file);
	if (!info) return [];
	requireValid(info.isFile() && info.size <= 1024 * 1024, 'project lock file');
	const data = JSON.parse(fs.readFileSync(file, 'utf8'));
	requireValid(plain(data, ['schemaVersion', 'packages']) && data.schemaVersion === 1 && Array.isArray(data.packages), 'project lock');
	const seen = new Set();
	return data.packages.map(ref => {
		const p = trusted(ref);
		const expected = pin(p);
		requireValid(!seen.has(key(p)) && plain(ref, Object.keys(expected)) &&
			Object.keys(expected).every(k => expected[k] === ref[k]), 'pin for ' + key(p));
		seen.add(key(p));
		return p;
	});
}

function directory(root, p, create = false) {
	let dir = root;
	for (const segment of layout[p.kind][0].split('/')) {
		dir = path.join(dir, segment);
		if (create && !stat(dir)) fs.mkdirSync(dir);
		const info = stat(dir);
		if (info && !info.isDirectory()) throw new Error('Expected a real directory at ' + dir);
	}
	return path.join(dir, p.id);
}

function present(root, p) {
	const dir = directory(root, p);
	const info = stat(dir);
	if (!info) return false;
	if (!info.isDirectory() || fs.readdirSync(dir).length !== p.files.length)
		throw new Error('Unexpected contents in ' + dir + '. Move local changes before restoring.');
	for (const f of p.files) {
		const file = path.join(dir, f.path);
		const found = stat(file);
		if (!found?.isFile() || found.size !== f.bytes) throw new Error('Missing or modified registry file ' + file);
		checkedFile(p, f, fs.readFileSync(file));
	}
	return true;
}

function describe(root, p) {
	const { kind, id, version } = p;
	const hint = {
		library: 'Import from ../vendor/silicts/libraries/' + id + '/index in src/main.ts.',
		board: 'Select with silicts target ' + id + '. Custom boards require a registry-aware CLI.',
		core: 'Chip profile installed. For firmware run silicts core install ' + id + ' with a compatible CLI.',
	};
	return { kind, id, version, directory: directory(root, p), hint: hint[kind] };
}

function verify({ project }) {
	const root = rootOf(project);
	return readPins(root).map(p => {
		if (!present(root, p)) throw new Error('Missing ' + key(p) + '. Run silicts registry restore.');
		return describe(root, p);
	});
}

// Only the per-project lock is replaced. Never overwrite existing source files.
// Publish the lock first so an interrupted install can be recovered by restore.
async function provision(entry, { project, signal, offline = false }) {
	const root = rootOf(project);
	const staging = path.join(root, '.silicts-registry-install');
	if (stat(staging)) throw new Error('Another registry install may be running. Check ' + staging + ' before retrying.');
	fs.mkdirSync(staging);
	try {
		const packages = readPins(root);
		const prior = entry && packages.find(p => key(p) === key(entry));
		if (prior && prior !== entry) throw new Error('A different version is pinned for ' + key(entry));
		const results = [];
		for (const p of entry ? [entry] : packages) {
			signal?.throwIfAborted();
			if (!present(root, p)) {
				if (offline) throw new Error('Missing ' + key(p) + ' offline. Restore online or copy the pinned package.');
				const files = await download(p, { signal });
				signal?.throwIfAborted();
				const folder = path.join(staging, 'files');
				fs.mkdirSync(folder);
				for (const [name, bytes] of files) fs.writeFileSync(path.join(folder, name), bytes, { flag: 'wx' });
				const destination = directory(root, p, true);
				if (stat(destination)) throw new Error('Registry destination changed during download.');
				if (entry && !prior) publish(root, staging, [...packages, p]);
				fs.renameSync(folder, destination);
			} else if (entry && !prior) publish(root, staging, [...packages, p]);
			results.push(describe(root, p));
		}
		return results;
	} finally {
		fs.rmSync(staging, { recursive: true, force: true });
	}
}

function publish(root, staging, packages) {
	const previous = readPins(root);
	if (previous.length + 1 !== packages.length || previous.some((p, i) => p !== packages[i]))
		throw new Error('Registry pins changed during installation. Check the project and retry.');
	const file = path.join(staging, lock);
	const pins = packages.map(pin).sort((a, b) => key(a).localeCompare(key(b), 'en'));
	fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, packages: pins }, null, '\t') + '\n', { flag: 'wx' });
	fs.renameSync(file, path.join(root, lock));
}

async function install(entry, options) { return (await provision(trusted(entry), options))[0]; }
async function restore(options) { return provision(null, options); }

module.exports = { search, verify, install, restore, validate, download };
