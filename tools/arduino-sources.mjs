// SilicTS Arduino registry and project-local sources. Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { userDirectories } from './toolchain-paths.mjs';

const indexUrl = 'https://downloads.arduino.cc/libraries/library_index.json.gz';
const digest = data => createHash('sha256').update(data).digest('hex');
const extractor = path.resolve(import.meta.dirname, '../native/tools/extract_zip.py');

function directory(base, ...parts) {
	let current = base;
	for (const segment of ['', ...parts]) {
		current = path.join(current, segment);
		fs.mkdirSync(current, { recursive: true });
		const info = fs.lstatSync(current);
		if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Expected an Arduino directory at ' + current);
	}
	return current;
}

function publish(file, data) {
	const temporary = file + '.' + randomUUID() + '.tmp';
	fs.writeFileSync(temporary, data, { flag: 'wx' });
	try { fs.renameSync(temporary, file); }
	finally { fs.rmSync(temporary, { force: true }); }
}

// The shared cache stores only downloads. Validate even cached archives every
// time, and pass exactly those verified bytes to the isolated extractor.
async function download(url, file, maximum, offline, checksum, refresh = false) {
	const address = new URL(url);
	if (address.origin !== 'https://downloads.arduino.cc' || address.username || address.password)
		throw new Error('Arduino downloads must use the official HTTPS registry');
	const valid = bytes => !checksum || (bytes.length === maximum && digest(bytes) === checksum);
	const info = fs.lstatSync(file, { throwIfNoEntry: false });
	if (info) {
		if (!info.isFile()) throw new Error('Expected a regular Arduino download at ' + file);
		if (!refresh && info.size <= maximum) {
			const bytes = fs.readFileSync(file);
			if (valid(bytes)) return bytes;
		}
	}
	if (offline) throw new Error('Missing or invalid Arduino download in offline mode: ' + file);
	const response = await fetch(address, { signal: AbortSignal.timeout(120000), redirect: 'error' });
	if (!response.ok) throw new Error('Arduino download failed: HTTP ' + response.status);
	let total = 0;
	const chunks = [];
	for await (const chunk of response.body) {
		total += chunk.length;
		if (total > maximum) throw new Error('Arduino download exceeds its size limit');
		chunks.push(chunk);
	}
	const bytes = Buffer.concat(chunks);
	if (!valid(bytes)) throw new Error('Arduino archive size or SHA-256 does not match the registry');
	publish(file, bytes);
	return bytes;
}

const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/;
function compareVersion(a, b) {
	const aa = versionPattern.exec(a), bb = versionPattern.exec(b);
	if (!aa || !bb) throw new Error('Unsupported Arduino version: ' + (!aa ? a : b));
	for (let i = 1; i <= 3; i++) {
		const d = Number(aa[i]) - Number(bb[i]);
		if (d) return Math.sign(d);
	}
	if (aa[4] === bb[4]) return 0;
	if (!aa[4]) return 1;
	if (!bb[4]) return -1;
	return aa[4].localeCompare(bb[4], undefined, { numeric: true });
}

export function versionMatches(version, constraint) {
	if (!constraint || constraint === '*') return true;
	const tokens = constraint.match(/>=|<=|!=|==|&&|\|\||[()=<>]|\d+\.\d+\.\d+(?:-[\w.-]+)?/g) ?? [];
	if (tokens.join('') !== constraint.replace(/\s+/g, '')) throw new Error('Unsupported Arduino dependency constraint: ' + constraint);
	let at = 0;
	function term() {
		if (tokens[at] === '(') {
			at++;
			const value = or();
			if (tokens[at++] !== ')') throw new Error('Unclosed dependency constraint');
			return value;
		}
		const op = /^(>=|<=|!=|==|=|>|<)$/.test(tokens[at]) ? tokens[at++] : '=';
		const expected = tokens[at++];
		if (!expected || !/^\d/.test(expected)) throw new Error('Missing dependency version');
		const order = compareVersion(version, expected);
		return { '=': order === 0, '==': order === 0, '!=': order !== 0, '>': order > 0,
			'<': order < 0, '>=': order >= 0, '<=': order <= 0 }[op];
	}
	function and() {
		let value = term();
		while (tokens[at] === '&&') { at++; value = term() && value; }
		return value;
	}
	function or() {
		let value = and();
		while (tokens[at] === '||') { at++; value = and() || value; }
		return value;
	}
	const result = or();
	if (at !== tokens.length) throw new Error('Unsupported Arduino dependency constraint: ' + constraint);
	return result;
}

function resolveGraph(index, name, version, locked, legacy) {
	const pins = new Map();
	if (locked !== undefined) {
		if (locked?.primary?.name !== name || !Array.isArray(locked.dependencies)) throw new Error('Invalid Arduino source lock');
		for (const record of [locked.primary, ...locked.dependencies]) {
			if (!record || typeof record.name !== 'string' || pins.has(record.name) ||
				typeof record.version !== 'string' || !versionPattern.test(record.version) ||
				typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) throw new Error('Invalid Arduino source pin');
			pins.set(record.name, record);
		}
	}
	const selected = new Map(), visiting = new Set(), identifiers = new Set();
	function visit(libraryName, constraint) {
		const existing = selected.get(libraryName);
		if (existing) {
			if (!versionMatches(existing.version, constraint)) throw new Error('Conflicting versions required for ' + libraryName);
			return existing;
		}
		if (visiting.has(libraryName) || selected.size + visiting.size >= 64)
			throw new Error('Arduino dependency cycle or dependency limit');
		const id = libraryName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
		if (!id || id.length > 64 || identifiers.has(id) || /^(con|aux|prn|nul|com\d|lpt\d)$/.test(id))
			throw new Error('Invalid or conflicting Arduino library id: ' + id);
		identifiers.add(id);
		const pin = pins.get(libraryName);
		if (locked && (!pin || !versionMatches(pin.version, constraint)))
			throw new Error('Missing or incompatible Arduino pin for ' + libraryName);
		const preferred = legacy?.dependencies?.find(item => item.name === libraryName)?.version;
		const selection = preferred && versionMatches(preferred, constraint) ? preferred : constraint;
		const candidates = index.libraries.filter(item => item.name === libraryName &&
			(pin ? item.version === pin.version : versionMatches(item.version, selection)));
		const item = candidates.sort((a, b) => compareVersion(b.version, a.version))[0];
		if (!item) throw Object.assign(new Error('Arduino library ' + libraryName + ' ' + (constraint ?? '') + ' was not found'),
			{ code: 'ARDUINO_NOT_FOUND' });
		if (typeof item.version !== 'string' || !versionPattern.test(item.version) || item.version.endsWith('.') ||
			!Number.isInteger(item.size) || item.size < 1 || item.size > 128 * 1024 * 1024 ||
			!/^SHA-256:[a-f0-9]{64}$/i.test(item.checksum)) throw new Error('Invalid Arduino archive metadata');
		const sha256 = item.checksum.slice(8).toLowerCase();
		if (pin && pin.sha256 !== sha256) throw new Error('Arduino registry SHA-256 differs from the lock for ' + libraryName);
		visiting.add(libraryName);
		const dependencies = (item.dependencies ?? []).map(dep => visit(dep.name, dep.version).name);
		visiting.delete(libraryName);
		const record = { name: libraryName, id, version: item.version, sha256, url: item.url, size: item.size, dependencies };
		selected.set(libraryName, record);
		return record;
	}
	visit(name, version);
	if (locked && pins.size !== selected.size) throw new Error('Unexpected unused Arduino source pin');
	return selected;
}

function unpack(location, bytes, checksum, legacy) {
	const extracted = path.join(location, 'source');
	const stamp = path.join(location, 'extracted.json');
	const prior = fs.lstatSync(extracted, { throwIfNoEntry: false });
	if (prior) {
		if (!legacy || !prior.isDirectory() || !fs.existsSync(stamp) || JSON.parse(fs.readFileSync(stamp, 'utf8')).sha256 !== checksum)
			throw new Error('Expected a fresh Arduino source directory at ' + extracted);
	} else {
		const stage = fs.mkdtempSync(path.join(location, '.extract-'));
		try {
			const archive = path.join(stage, 'archive.zip'), output = directory(stage, 'source');
			fs.writeFileSync(archive, bytes, { flag: 'wx' });
			const result = spawnSync(process.env.UVM_PYTHON || 'python', ['-I', extractor, archive, output],
				{ encoding: 'utf8', windowsHide: true, timeout: 180000 });
			if (result.error?.code === 'ENOENT') throw new Error('Arduino extraction requires Python 3. Install it or set UVM_PYTHON to its executable.');
			if (result.error || result.status !== 0)
				throw new Error('Cannot extract Arduino archive with Python: ' + (result.error?.message || result.stderr));
			fs.renameSync(output, extracted);
			if (legacy) publish(stamp, JSON.stringify({ sha256: checksum }));
		} finally {
			fs.rmSync(stage, { recursive: true, force: true, maxRetries: 4 });
		}
	}
	const children = fs.readdirSync(extracted, { withFileTypes: true }).filter(entry => entry.isDirectory());
	const source = fs.existsSync(path.join(extracted, 'library.properties')) ? extracted :
		children.length === 1 ? path.join(extracted, children[0].name) : null;
	if (!source || !fs.lstatSync(path.join(source, 'library.properties'), { throwIfNoEntry: false })?.isFile())
		throw new Error('Invalid Arduino library layout');
	return source;
}

async function install(root, cache, name, version, { offline, locked, legacy = false, previous }) {
	directory(cache);
	const indexFile = path.join(cache, 'library_index.json.gz');
	const cached = fs.existsSync(indexFile);
	async function resolve(refresh = false) {
		const compressed = await download(indexUrl, indexFile, 16 * 1024 * 1024, offline, undefined, refresh);
		const index = JSON.parse(gunzipSync(compressed, { maxOutputLength: 128 * 1024 * 1024 }));
		if (!Array.isArray(index.libraries)) throw new Error('Invalid Arduino library index');
		return resolveGraph(index, name, version, locked, previous);
	}
	// A cache hit must not make installing a newly published version impossible.
	const graph = await resolve().catch(error => {
		if (legacy || offline || !cached || error.code !== 'ARDUINO_NOT_FOUND') throw error;
		return resolve(true);
	});
	for (const item of graph.values()) {
		const components = ['arduino', item.id, item.version];
		const file = path.join(directory(cache, ...components), 'source.zip');
		const bytes = await download(item.url, file, item.size, offline, item.sha256);
		const source = unpack(directory(legacy ? cache : root, ...components), bytes, item.sha256, legacy);
		delete item.size;
		item.source = path.relative(root, source).replaceAll('\\', '/');
	}
	return { primary: graph.get(name), dependencies: [...graph.values()].filter(item => item.name !== name) };
}

// Managed callers supply a fresh staging root. Only the source tree survives publication.
export function prepareArduinoSources(root, name, version, recipe, { offline = false, locked } = {}) {
	const cache = path.join(userDirectories().cache, 'downloads', 'libraries');
	return install(root, cache, name, version ?? recipe?.version, { offline, locked });
}

// Older source checkouts keep their own per-project archive cache and lock format.
export function arduinoSources(project, name, version, recipe) {
	const cache = path.join(project, '.cache', 'libraries');
	const lockPath = path.join(project, 'uvm.lock.json');
	const previous = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, 'utf8')).libraries
		?.find(item => item.provider === 'arduino' && item.name === name) : undefined;
	return install(project, cache, name, version ?? recipe?.version ?? previous?.version,
		{ legacy: true, previous });
}
