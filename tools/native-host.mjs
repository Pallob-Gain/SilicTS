// SilicTS desktop host native-library builds. Project license not selected.
// The headless runtime and GTK simulator load one shared library compiled from
// the same generated wrappers and library sources that firmware and host AOT
// executables link statically, described by an uvm-host-natives-v1 registry.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkLibraryCollisions, installedLibraries, sdkLibraries } from '../compiler/libraries.mjs';
import { disposeSymbol } from './bindgen.mjs';
import { callbackResult, validCallbackBinding } from '../compiler/native-signatures.mjs';
import { primitiveNames } from './native-numerics.mjs';
import { hostCompileArguments, nativeBuildInputs, selectNativeLibraries } from './libraries.mjs';
import { findClang } from './clang.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOST_REGISTRY_FORMAT = 'uvm-host-natives-v1';
export const NATIVE_HOST_CACHE = path.join(root, '.cache', 'native-host');
const types = new Set(['number', 'boolean', 'string', 'buffer', ...primitiveNames]);
const digest = data => createHash('sha256').update(data).digest('hex');
const fileDigest = file => digest(fs.readFileSync(file));

/** Shared library file name loaded by desktop hosts on one platform. */
export function hostLibraryName(platform = process.platform) {
	return platform === 'win32' ? 'silicts-native.dll' : platform === 'darwin' ? 'libsilicts-native.dylib' : 'libsilicts-native.so';
}

/** Tab-separated binding lines: id, version, library, parameters, result, ABI, invoke symbol, dispose symbol or -. */
export function hostRegistryRows(libraries) {
	const rows = [], ids = new Set();
	for (const library of libraries) {
		const abi = library.abiVersion ?? 1;
		if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(library.id) || ![1, 2].includes(abi)) throw new Error(`Native library ${library.id} cannot be loaded by desktop hosts`);
		const prefix = `uvm_library_${library.id.replaceAll('-', '_')}`, dispose = library.className ? disposeSymbol(library) : '-';
		for (const symbol of library.exports) {
			const signature = [...symbol.parameters.map(parameter => parameter.type), symbol.result.type];
			if (!/^[A-Za-z0-9._/-]{1,128}$/.test(symbol.id) || ids.has(symbol.id) || !Number.isInteger(symbol.version) || symbol.version < 1 || symbol.version > 65535
				|| !/^[A-Za-z_][A-Za-z0-9_]*$/.test(symbol.name) || symbol.parameters.length > 32
				|| !validCallbackBinding(library,symbol) || symbol.parameters.some(parameter => !types.has(parameter.type) && !callbackResult(parameter.type))
				|| !(symbol.result.type === 'void' || types.has(symbol.result.type))
				|| (abi === 1 && signature.some(type => primitiveNames.includes(type))))
				throw new Error(`Native binding ${symbol.id} of ${library.id} cannot be loaded by desktop hosts`);
			ids.add(symbol.id);
			rows.push([symbol.id, symbol.version, library.id, symbol.parameters.map(parameter => parameter.type).join(','), symbol.result.type, abi, `${prefix}_${symbol.name}`, dispose].join('\t'));
		}
	}
	if (rows.length > 256) throw new Error('Native registry exceeds 256 bindings');
	return rows;
}

/** Registry text; without a library path the file is metadata only (inspection, no calls). */
export function hostRegistryText(libraries, library = null) {
	if (library !== null && (!path.isAbsolute(library) || /[\t\r\n]/.test(library))) throw new Error('Host native library path must be absolute and contain no tabs or line breaks');
	return [HOST_REGISTRY_FORMAT, ...(library === null ? [] : [`library\t${library}`]), ...hostRegistryRows(libraries)].join('\n') + '\n';
}

function replaceFile(file, text) {
	const temporary = `${file}.${randomUUID()}.tmp`;
	fs.writeFileSync(temporary, text, { flag: 'wx' });
	try { fs.renameSync(temporary, file); } finally { fs.rmSync(temporary, { force: true }); }
}

// Content-addressed files are never rewritten; an equal file is already published.
function publishOnce(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const current = () => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
	if (current() === text) return;
	// A concurrent command may publish the same file, which a host may hold open.
	try { replaceFile(file, text); } catch (error) { if (current() !== text) throw error; }
}

// SDK manifests are part of the repository and must load. A project's own
// libraries may be missing (for example on a fresh clone before `bind`); then
// only SDK libraries are available and the error is kept for a later report.
function availableLibraries(project) {
	const sdk = sdkLibraries();
	try {
		const libraries = checkLibraryCollisions([...sdk, ...installedLibraries(project)]);
		hostRegistryRows(libraries);
		return { libraries, projectError: null };
	} catch (projectError) {
		hostRegistryRows(checkLibraryCollisions(sdk));
		return { libraries: sdk, projectError };
	}
}

/**
 * Write a metadata-only host registry of every SDK and project native library.
 * Desktop hosts accept it for --inspect; its invokers fail if a call is made.
 */
export function writeNativeMetadata(project, directory = path.join(NATIVE_HOST_CACHE, 'metadata')) {
	const { libraries, projectError } = availableLibraries(path.resolve(project));
	const text = hostRegistryText(libraries);
	const registry = path.join(path.resolve(directory), `${digest(text)}.tsv`);
	publishOnce(registry, text);
	return { registry, libraries: libraries.map(library => library.id), bindings: libraries.flatMap(library => library.exports.map(symbol => symbol.id)), projectError };
}

function run(command, args) {
	const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 300000, maxBuffer: 16 * 1024 * 1024 });
	if (result.error || result.status !== 0) throw new Error(`${path.basename(command)} failed: ${result.error?.message ?? (result.stderr || result.stdout)}`);
	return result.stdout;
}

/** Linker arguments for one shared library exporting every invoke and dispose symbol. */
export function hostLinkArguments(objects, output, symbols, platform = process.platform) {
	if (platform === 'win32') return ['-shared', '-fuse-ld=lld', '-fms-runtime-lib=dll', '-o', output, ...objects,
		// Generated wrappers have no dllexport; only the dynamic MSVC CRT is linked.
		...symbols.map(symbol => `-Wl,/EXPORT:${symbol}`), '-Wl,/NODEFAULTLIB:libcmt'];
	if (platform === 'darwin') return ['-dynamiclib', '-o', output, ...objects, '-lc++'];
	return ['-shared', '-o', output, ...objects, '-lstdc++'];
}

// Clang writes NMake-format (-MV) dependency files: the target, a colon, then
// one prerequisite per line, quoted when it contains spaces.
export function dependencyPaths(text) {
	const separator = /:(?=\s)/.exec(text);
	if (!separator) throw new Error('Invalid Clang dependency file');
	const paths = [];
	for (const match of text.slice(separator.index + 1).matchAll(/"([^"]*)"|([^\s"]+)/g)) {
		const value = match[1] ?? match[2];
		if (value !== '\\') paths.push(path.resolve(value));
	}
	return paths;
}

function headerKey(primary, headers) {
	try { return digest(JSON.stringify({ primary, headers: headers.map(file => [file, fileDigest(file)]) })); }
	catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function readIndex(file) {
	try {
		const index = JSON.parse(fs.readFileSync(file, 'utf8'));
		return index.format === 1 && Array.isArray(index.headers) && index.headers.every(item => typeof item === 'string' && path.isAbsolute(item)) ? index.headers : null;
	} catch { return null; }
}

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function renameDirectory(from, to) {
	// Windows scanners can briefly hold a freshly linked DLL open.
	for (let attempt = 0; ; attempt++) {
		try { fs.renameSync(from, to); return true; }
		catch (error) {
			if (fs.existsSync(to)) return false;
			if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
			await pause(100);
		}
	}
}

function completeEntry(directory, selected) {
	const library = path.join(directory, hostLibraryName()), registry = path.join(directory, 'native-registry.tsv');
	if (!fs.existsSync(library)) return null;
	const text = hostRegistryText(selected, library);
	let current = null;
	try { current = fs.readFileSync(registry, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
	if (current !== text) replaceFile(registry, text);
	return { registry, library };
}

/**
 * Compile and link the native libraries a package imports into one host
 * shared library, cached under .cache/native-host/<key>/. Returns null when
 * the package imports no native library.
 */
export async function buildHostNatives(project, { usedImports = [], clang, cacheRoot = NATIVE_HOST_CACHE, quiet = false } = {}) {
	project = path.resolve(project); cacheRoot = path.resolve(cacheRoot);
	const { libraries, projectError } = availableLibraries(project);
	const known = new Set(libraries.flatMap(library => library.exports.map(symbol => symbol.id)));
	if (projectError && usedImports.some(name => name.startsWith('native.') && !known.has(name))) throw projectError;
	const selected = selectNativeLibraries(libraries, { target: 'host', usedImports });
	if (!selected.length) return null;
	const inputs = nativeBuildInputs(project, selected), rows = hostRegistryRows(selected);
	const symbols = [...new Set(rows.flatMap(row => row.split('\t').slice(6)).filter(symbol => symbol !== '-'))];
	let compiler;
	try { compiler = findClang(clang); }
	catch (error) { throw new Error(`Running native libraries (${selected.map(library => library.id).join(', ')}) on this computer compiles them with LLVM Clang 20. ${error.message}`); }
	const objectSuffix = process.platform === 'win32' ? '.obj' : '.o';
	const libraryName = hostLibraryName();
	const headers = [...new Set(selected.map(library => path.resolve(project, library.header)))];
	// Everything except headers reached through #include; those are keyed below
	// from the dependency files of the previous build with the same inputs.
	const primary = digest(JSON.stringify({ format: 'silicts-native-host-v1', platform: process.platform, arch: process.arch,
		clang: run(compiler, ['--version']), compile: hostCompileArguments('SOURCE', 'OBJECT', inputs),
		link: hostLinkArguments(['OBJECTS'], libraryName, symbols), sources: inputs.sources.map(file => [file, fileDigest(file)]),
		headers: headers.map(file => [file, fileDigest(file)]), includeDirectories: inputs.includeDirectories, defines: inputs.defines, rows }));
	const indexFile = path.join(cacheRoot, 'index', `${primary}.json`);
	const indexed = readIndex(indexFile), libraryIds = selected.map(library => library.id);
	const previousKey = indexed && headerKey(primary, indexed);
	if (previousKey) {
		const directory = path.join(cacheRoot, previousKey), entry = completeEntry(directory, selected);
		if (entry) return { ...entry, libraries: libraryIds, cached: true };
	}
	fs.mkdirSync(cacheRoot, { recursive: true });
	// Remove build directories an interrupted build left behind a day ago or earlier.
	for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith('.build-')) continue;
		const stale = path.join(cacheRoot, entry.name);
		try { if (Date.now() - fs.statSync(stale).mtimeMs > 24 * 60 * 60 * 1000) fs.rmSync(stale, { recursive: true, force: true }); } catch { /* Another build may own it. */ }
	}
	const temporary = fs.mkdtempSync(path.join(cacheRoot, '.build-'));
	try {
		if (!quiet) console.error(`Building host native libraries: ${libraryIds.join(', ')}`);
		const objects = [], dependencies = new Set();
		for (const [index, source] of inputs.sources.entries()) {
			const object = path.join(temporary, `native-${index}${objectSuffix}`), depfile = path.join(temporary, `native-${index}.d`);
			run(compiler, hostCompileArguments(source, object, inputs, ['-MMD', '-MV', '-MF', depfile]));
			objects.push(object);
			for (const file of dependencyPaths(fs.readFileSync(depfile, 'utf8'))) dependencies.add(file);
		}
		const output = path.join(temporary, libraryName);
		run(compiler, hostLinkArguments(objects, output, symbols));
		const sources = new Set(inputs.sources.map(file => path.resolve(file)));
		const included = [...dependencies].filter(file => !sources.has(file)).sort();
		const key = headerKey(primary, included);
		if (!key) throw new Error('A native header disappeared during the host build');
		const directory = path.join(cacheRoot, key);
		for (const entry of fs.readdirSync(temporary)) if (entry !== libraryName) fs.rmSync(path.join(temporary, entry), { force: true });
		fs.writeFileSync(path.join(temporary, 'native-registry.tsv'), hostRegistryText(selected, path.join(directory, libraryName)));
		fs.writeFileSync(path.join(temporary, 'build.json'), JSON.stringify({ format: 'silicts-native-host-build-v1', platform: process.platform,
			arch: process.arch, libraries: libraryIds, sources: inputs.sources, headers: included }, null, '\t') + '\n');
		if (fs.existsSync(directory) && !completeEntry(directory, selected)) {
			// An entry without its library cannot be loaded by any host; replace it.
			try { fs.rmSync(directory, { recursive: true }); }
			catch (error) { throw new Error(`Incomplete host native cache entry ${directory} could not be removed: ${error.message}`); }
		}
		// A loaded library is locked on Windows: never overwrite an entry another build published.
		if (!fs.existsSync(directory)) await renameDirectory(temporary, directory);
		try { fs.mkdirSync(path.dirname(indexFile), { recursive: true }); replaceFile(indexFile, JSON.stringify({ format: 1, headers: included }) + '\n'); }
		catch { /* The index only avoids rebuilding; the published entry is complete. */ }
		const entry = completeEntry(directory, selected);
		if (!entry) throw new Error(`Host native cache entry is incomplete: ${directory}`);
		return { ...entry, libraries: libraryIds, cached: false };
	} finally {
		if (path.dirname(temporary) !== cacheRoot || !path.basename(temporary).startsWith('.build-')) throw new Error('Invalid host native temporary directory');
		fs.rmSync(temporary, { recursive: true, force: true });
	}
}
