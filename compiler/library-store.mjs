// SilicTS native project dependencies. Project license not selected.
// This module only reads files. Checking an app never installs or compiles native code.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { userDirectories } from '../tools/toolchain-paths.mjs';
import { nativeInputs } from '../tools/native-snapshot.mjs';

export const digest = data => createHash('sha256').update(data).digest('hex');
export const slash = value => value.replaceAll('\\', '/');
export const globalRoot = () => inside(userDirectories().data, 'libraries');
export const exists = file => !!fs.lstatSync(file, { throwIfNoEntry: false });

export function validId(id) {
	if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || /^(con|prn|aux|nul|com\d|lpt\d)$/.test(id))
		throw new Error('Invalid native library name ' + id);
	if (id.startsWith('silicts-')) throw new Error('Names starting with silicts- are reserved for SDK native libraries');
	return id;
}
export function validVersion(version) {
	if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(version) || version.length > 80)
		throw new Error('Use an exact library version such as 1.0.0');
	return version;
}

export function inside(base, relative) {
	if (typeof relative !== 'string' || !relative || relative.includes('\\') || /[:\x00-\x1f]/.test(relative))
		throw new Error('Expected a relative library path');
	let file = base;
	for (const part of relative === '.' ? [] : relative.split('/')) {
		if (!part || /[. ]$/.test(part)) throw new Error('Library path escapes its directory');
		file = path.join(file, part);
		if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error('Library paths cannot contain links: ' + file);
	}
	return file;
}

export function jsonFile(file) {
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Expected regular JSON metadata up to 1 MiB: ' + file);
	return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

export function libraryPaths(root, id, provider, version) {
	validId(id);
	if (provider === 'global') {
		const data = userDirectories().data;
		const directory = inside(data, 'libraries/' + id + '/' + validVersion(version));
		return { directory, source: inside(directory, 'source') };
	}
	if (!['local', 'arduino'].includes(provider)) throw new Error('Unsupported library provider for ' + id);
	return { directory: inside(root, '.silicts/bindings/' + id),
		source: provider === 'arduino' ? inside(root, '.silicts/libraries/' + id) : root };
}

export function treeFiles(root) {
	const files = [];
	function walk(folder) {
		for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
			const file = path.join(folder, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (entry.isFile()) files.push(slash(path.relative(root, file)));
			else throw new Error('Unexpected link or special file in native library: ' + file);
		}
	}
	walk(root);
	return files.sort();
}

export function loadBinding(root, id, spec, integrity) {
	const { directory, source } = libraryPaths(root, id, spec.provider, spec.version);
	const file = inside(directory, 'binding.json');
	if (!exists(file)) throw new Error('Missing ' + spec.provider + ' library ' + id + ' ' + spec.version +
		(spec.provider === 'global' ? '. Install this exact version with --global.' : '. Run silicts restore.'));
	const binding = jsonFile(file);
	const { packageVersion, inputHashes, generatedHashes } = binding;
	const hash = digest(fs.readFileSync(file));
	if ((integrity !== undefined && integrity !== hash) || binding.id !== id || binding.module !== '@silicts-libs/' + id ||
		packageVersion !== validVersion(spec.version) || !inputHashes || !generatedHashes)
		throw new Error('Native binding identity mismatch for ' + id + '. Restore the pinned library.');
	for (const name of ['index.d.ts', 'wrapper.cpp']) {
		if (digest(fs.readFileSync(inside(directory, name))) !== generatedHashes[name])
			throw new Error('Modified generated file for ' + id + ': ' + name);
	}
	for (const [name, expected] of Object.entries(inputHashes)) {
		const input = inside(source, name);
		if (!exists(input) || digest(fs.readFileSync(input)) !== expected)
			throw new Error('Native input changed for ' + id + ': ' + name + '. Rebind the library or restore its original source.');
	}
	// A new header earlier in the include search path can change a build even
	// if all previously selected files still match their recorded hashes.
	const files = binding.needsArduino ? treeFiles(source) : nativeInputs(source, binding);
	if (!isDeepStrictEqual(files, Object.keys(inputHashes).sort()))
		throw new Error('Native input set changed for ' + id + '. Rebind the library.');
	function checked(name) {
		if (!Object.hasOwn(inputHashes, name)) throw new Error('Missing native source identity for ' + name);
		return inside(source, name);
	}
	return { ...binding, integrity: hash, manifest: file, directory, project: root,
		header: checked(binding.header), sources: binding.sources.map(checked),
		includeDirectories: binding.includeDirectories.map(name => inside(source, name)) };
}

export function managedPins(root) {
	const project = path.join(root, 'silicts.json');
	if (!exists(project) || !exists(path.join(root, 'silicts.lock.json'))) return;
	const app = jsonFile(project);
	if (app.kind !== 'app') return;
	const specs = app.dependencies ?? {};
	const lock = path.join(root, 'silicts.lock.json');
	const pins = jsonFile(lock).dependencies ?? {};
	if (!Object.keys(specs).length && !Object.keys(pins).length) return;
	if (!pinsMatch(specs, pins)) throw new Error('Native libraries do not match silicts.lock.json. Run silicts restore.');
	const legacy = path.join(root, 'uvm.lock.json');
	if (exists(legacy) && jsonFile(legacy).libraries?.length)
		throw new Error('Conflicting native library locks. Keep a single source of project libraries.');
	return pins;
}

export function pinsMatch(specs, pins) {
	return !!pins && typeof pins === 'object' && !Array.isArray(pins) && Object.keys(pins).length === Object.keys(specs).length &&
		Object.entries(specs).every(([id, spec]) => Object.hasOwn(pins, id) && pins[id] && isDeepStrictEqual(spec, pins[id].spec) &&
			/^[0-9a-f]{64}$/.test(pins[id].integrity));
}
