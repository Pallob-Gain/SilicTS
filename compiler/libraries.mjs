// uVM installed native-library descriptors. Project license not yet selected.
// Only bounded JSON metadata is consumed; no application or package JS executes.
import fs from 'node:fs';
import { loadBinding, managedPins } from './library-store.mjs';
import path from 'node:path';
import { callbackResult, declarations, validCallbackBinding } from './native-signatures.mjs';
import { NATIVE_LIBRARIES } from '../sdk/catalog.mjs';
import { firmwareCores } from '../hardware/cores.mjs';

export const nativeTargets = Object.freeze(['host', ...firmwareCores.map(core => core.id)]);

const primitiveTypes=['u8','i8','u16','i16','u32','i32','u64','i64','f32','f64'];
const libraryId=/^[a-z0-9][a-z0-9-]{0,63}$/;
// SDK native libraries own this id prefix; projects cannot bind or add it.
export const SDK_LIBRARY_PREFIX='silicts-';

/**
 * Identify external libraries for platform checks outside the explicit
 * platformNeeds contract. A project library can use raw ESP-IDF symbols
 * independently of the SilicTS bridge. SDK libraries are reviewed in-tree.
 */
export function projectLibraryIds(ids) {
	return ids.filter(id => !id.startsWith(SDK_LIBRARY_PREFIX));
}

/**
 * Platform features a native library may use directly, outside its bindings:
 * lwIP's IPv6 stack, the Wi-Fi driver's SoftAP, LVGL grid layout and LVGL
 * software blending of L8, AL88 and I1 buffers, optional LVGL widgets and
 * the SilicTS I/O, audio and filesystem bridges. A library can only add
 * requirements to the verified application. A library declares what it needs with `platformNeeds` in its binding manifest (from a recipe or
 * `bind --platform-needs`). A library without that declaration may include
 * lwIP, Wi-Fi or LVGL headers, so it keeps all of them.
 */
export const LVGL_WIDGETS = Object.freeze([
	'arc', 'bar', 'button', 'buttonmatrix', 'calendar', 'calendar_header_dropdown', 'chart', 'checkbox',
	'dropdown', 'image', 'keyboard', 'slider', 'switch', 'tabview', 'textarea',
]);
export const PLATFORM_NEEDS = Object.freeze([
	'lvgl-draw-al88', 'lvgl-draw-i1', 'lvgl-draw-l8', 'lvgl-grid', 'lwip-ipv6', 'silicts-audio', 'silicts-fs', 'silicts-io', 'wifi-softap',
	...LVGL_WIDGETS.map(component => 'lvgl-widget-' + component.replaceAll('_', '-')),
].sort());
/** The arduino-esp32 core's network classes may use both. */
export const ARDUINO_NEEDS = Object.freeze(['lwip-ipv6', 'wifi-softap']);

// Prune only when every linked library explicitly rules out direct calls
// into this bridge. The Arduino core is outside the declaration.
export function canPruneBridge(bridge, libraries, records, arduino) {
	if (arduino || !Array.isArray(libraries)) return false;
	if (!libraries.length) return records === undefined || (Array.isArray(records) && !records.length);
	if (!Array.isArray(records) || records.length !== libraries.length) return false;
	const pending = new Set(libraries);
	for (const record of records) {
		if (!record || typeof record.id !== 'string' || !record.id || !pending.delete(record.id) ||
			record.declared !== true || !Array.isArray(record.needs) ||
			record.needs.some(need => need === bridge || !PLATFORM_NEEDS.includes(need))) return false;
	}
	return !pending.size;
}

/** Validate a declaration (undefined when absent); returns the sorted needs or undefined. */
export function checkPlatformNeeds(declared, owner) {
	if (declared === undefined) return undefined;
	if (!Array.isArray(declared) || declared.some(need => !PLATFORM_NEEDS.includes(need)) || new Set(declared).size !== declared.length)
		throw new Error(`${owner} platformNeeds must be a list of distinct values from: ${PLATFORM_NEEDS.join(', ')}`);
	return [...declared].sort();
}

/**
 * One linked library's record for firmware selection: undeclared libraries
 * need everything. An Arduino library also links the arduino-esp32 core, so it
 * always keeps what that core may use.
 */
export function libraryPlatformNeeds(library) {
	const declared = checkPlatformNeeds(library.platformNeeds, `Native library ${library.id}`);
	const needs = new Set(declared ?? PLATFORM_NEEDS);
	if (library.needsArduino) ARDUINO_NEEDS.forEach(need => needs.add(need));
	return { id: library.id, declared: declared !== undefined, needs: [...needs].sort() };
}

// A managed app must not inherit a native binding lock from an enclosing checkout.
export function projectDirectory(fileName = process.cwd(), boundary) {
	let directory = fs.existsSync(fileName) && fs.statSync(fileName).isDirectory() ? path.resolve(fileName) : path.dirname(path.resolve(fileName));
	const root = boundary && path.resolve(boundary);
	if (root) {
		const rel = path.relative(root, directory);
		if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep))
			throw new Error('Library lookup must start inside the application');
	}
	while (true) {
		if (directory === root || fs.existsSync(path.join(directory, 'uvm.lock.json'))) return directory;
		// Empty example locks must not shadow the source workspace's npm bindings.
		const manifest = path.join(directory, 'silicts.json');
		if (fs.existsSync(path.join(directory, 'silicts.lock.json')) && fs.existsSync(manifest)
			&& Object.keys(json(manifest).dependencies ?? {}).length) return directory;
		const parent = path.dirname(directory);
		if (parent === directory) return process.cwd();
		directory = parent;
	}
}

function json(file) {
	const metadata = fs.statSync(file);
	if (!metadata.isFile() || metadata.size > 1024 * 1024) throw new Error(`Native metadata must be a regular file at most 1 MiB: ${file}`);
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function checkExports(binding) {
	const names = new Set();
	if(![1,2].includes(binding.abiVersion??1))throw new Error('Unsupported native library ABI');
	const types=['number','boolean','string','buffer',...(binding.abiVersion===2?primitiveTypes:[])];
	for (const symbol of binding.exports) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(symbol.name) || typeof symbol.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(symbol.id)
			|| names.has(symbol.id) || !Number.isInteger(symbol.version) || symbol.version < 1 || symbol.version > 65535
			|| !Array.isArray(symbol.parameters) || symbol.parameters.length > 32 || !['void',...types].includes(symbol.result?.type)
			|| !validCallbackBinding(binding, symbol) || symbol.parameters.some(p => !types.includes(p?.type) && !callbackResult(p?.type))) throw new Error('Invalid native binding signature');
		names.add(symbol.id);
	}
}

export function installedLibraries(directory) {
	const pins = managedPins(directory);
	if (pins) {
		if (Object.keys(pins).length > 64) throw new Error('Too many native libraries');
		return Object.entries(pins).map(([id, { spec, integrity }]) => {
			const binding = loadBinding(directory, id, spec, integrity);
			if (binding.format !== 'uvm-native-binding-v1' || !Array.isArray(binding.exports) ||
				!binding.exports.length || binding.exports.length > 64) throw new Error('Invalid native binding manifest');
			checkExports(binding);
			checkPlatformNeeds(binding.platformNeeds, 'Native library ' + id);
			return binding;
		});
	}
	const lockPath = path.join(directory, 'uvm.lock.json');
	if (!fs.existsSync(lockPath)) return [];
	const lock = json(lockPath);
	if (lock.format !== 'uvm-libraries-v1' || !Array.isArray(lock.libraries) || lock.libraries.length > 64) throw new Error('Invalid uVM native library lockfile');
	// A source workspace can pin bindings for optional examples in version
	// control. A fresh checkout has no generated .uvm folders. Only register
	// installed bindings, so missing imports still fail at their use site.
	let workspace;
	return lock.libraries.flatMap(entry => {
		if (!libraryId.test(entry.id) || typeof entry.manifest !== 'string') throw new Error('Invalid library lock entry');
		if (entry.id.startsWith(SDK_LIBRARY_PREFIX)) throw new Error(`Library names starting with ${SDK_LIBRARY_PREFIX} are reserved for SDK native libraries; rebind ${entry.id} with another --name`);
		const expected = `.uvm/libraries/${entry.id}/binding.json`;
		if (entry.manifest !== expected) throw new Error('Native library manifest must use its generated project path');
		const file = path.join(directory, expected);
		if (!fs.existsSync(file)) {
			const manifest = path.join(directory, 'silicts.json');
			workspace ??= fs.existsSync(manifest) && json(manifest).kind === 'workspace';
			if (workspace && !fs.existsSync(path.dirname(file))) return [];
			throw new Error(`Native bindings for ${entry.id} are missing; repeat the SilicTS add or bind command to restore them`);
		}
		const binding = json(file);
		if (binding.format !== 'uvm-native-binding-v1' || binding.id !== entry.id || !Array.isArray(binding.exports) || binding.exports.length > 64
			|| !/^@(uvm|silicts)-libs\/[a-z0-9][a-z0-9-]{0,63}$/.test(binding.module)) throw new Error('Invalid native binding manifest');
		checkExports(binding);
		checkPlatformNeeds(binding.platformNeeds, `Native library ${binding.id}`);
		return { ...binding, manifest: file, directory: path.dirname(file), project: directory };
	});
}

// SDK manifests are committed with the repository, so every path is relative to
// the manifest directory, uses forward slashes and stays inside that directory.
function sdkPath(directory, value, what) {
	if (typeof value !== 'string' || !value || value.length > 256 || value.includes('\\') || value.includes('\0') || /^[A-Za-z]:/.test(value)
		|| path.posix.isAbsolute(value) || value.split('/').some(part => part === '..' || part === ''))
		throw new Error(`SDK native library ${what} must be a relative forward-slash path inside its manifest directory: ${String(value)}`);
	return path.resolve(directory, ...value.split('/'));
}

let sdkOverride = null;
/** Test hook: replace the catalog's SDK native libraries (absolute binding.json paths); null restores the catalog. */
export function overrideSdkLibraries(manifests) { sdkOverride = manifests === null ? null : [...manifests]; }

/** SDK std-module native libraries registered by sdk/catalog.mjs NATIVE_LIBRARIES. */
export function sdkLibraries(manifests = sdkOverride ?? NATIVE_LIBRARIES) {
	if (!Array.isArray(manifests) || manifests.length > 64) throw new Error('SDK native libraries must be an array of at most 64 manifests');
	const ids = new Set();
	return manifests.map(file => {
		if (typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file) !== 'binding.json') throw new Error(`SDK native library manifests must be absolute binding.json paths: ${String(file)}`);
		const directory = path.dirname(file), binding = json(file);
		if (binding.format !== 'uvm-native-binding-v1' || binding.provider !== 'sdk' || typeof binding.id !== 'string' || !libraryId.test(binding.id)
			|| !binding.id.startsWith(SDK_LIBRARY_PREFIX) || binding.id === SDK_LIBRARY_PREFIX || binding.module !== undefined
			|| !Array.isArray(binding.exports) || !binding.exports.length || binding.exports.length > 64
			|| !['c', 'c++'].includes(binding.language) || (binding.className !== undefined && (typeof binding.className !== 'string' || !/^(?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*$/.test(binding.className)))
			|| !Array.isArray(binding.targets) || !binding.targets.length || binding.targets.some(target => !nativeTargets.includes(target))
			|| !Array.isArray(binding.sources) || binding.sources.length > 1024 || !Array.isArray(binding.includeDirectories) || binding.includeDirectories.length > 64
			|| !Array.isArray(binding.defines) || binding.defines.some(value => typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*(?:=[^\s"'\\]*)?$/.test(value))
			|| ['needsArduino', 'arduino', 'arduinoLibraries', 'exclusiveDisplay', 'claimedPins', 'claimedControllers'].some(key => binding[key] !== undefined))
			throw new Error(`Invalid SDK native library manifest: ${file}`);
		if (ids.has(binding.id)) throw new Error(`SDK native library ${binding.id} is registered more than once`);
		ids.add(binding.id);
		checkExports(binding);
		checkPlatformNeeds(binding.platformNeeds, `SDK native library ${binding.id}`);
		for (const symbol of binding.exports) if (!symbol.id.startsWith(`native.${binding.id}.`)) throw new Error(`SDK native export ${symbol.id} must use its library's native.${binding.id}. prefix`);
		return { ...binding, module: `SDK native library ${binding.id}`, header: sdkPath(directory, binding.header, 'header'),
			sources: binding.sources.map(file => sdkPath(directory, file, 'source')),
			includeDirectories: binding.includeDirectories.map(file => file === '.' ? directory : sdkPath(directory, file, 'include directory')),
			manifest: file, directory, sdk: true };
	});
}

/** Reject SDK/project libraries that would register the same library or binding identity. */
export function checkLibraryCollisions(libraries) {
	const ids = new Map(), exports = new Map();
	const owner = library => library.sdk ? `SDK native library ${library.id}` : `project native library ${library.id}`;
	for (const library of libraries) {
		if (ids.has(library.id)) throw new Error(`Native library id ${library.id} is defined by both ${owner(ids.get(library.id))} and ${owner(library)}`);
		ids.set(library.id, library);
		for (const symbol of library.exports) {
			if (exports.has(symbol.id)) throw new Error(`Native binding ${symbol.id} is defined by both ${owner(exports.get(symbol.id))} and ${owner(library)}`);
			exports.set(symbol.id, library);
		}
	}
	return libraries;
}

/** SDK libraries followed by the project's installed libraries. */
/**
 * Project libraries first: their include directories then precede the SDK's,
 * so an SDK header cannot shadow a project header, and a project's registry
 * rows keep the positions they have without SDK libraries.
 */
export function nativeLibraries(project, { sdk = sdkLibraries() } = {}) {
	return checkLibraryCollisions([...installedLibraries(project), ...sdk]);
}

// Project only the exact declarations generated by bind. A modified declaration
// must reach the ordinary checker and the independent call-site signature check.
export function machineLibraryFiles(project, files, projections) {
	const result = new Map(files);
	for (const library of project) {
		const file = path.join(library.directory, 'index.d.ts');
		if (!fs.existsSync(file)) continue;
		const original = fs.readFileSync(file, 'utf8');
		if (result.has(file) && result.get(file) !== original)
			throw new Error('Native binding source contents were replaced: ' + file);
		if (original.replaceAll('\r\n', '\n') !== declarations(library)) continue;
		const text = declarations(library, { numerics: 'machine' });
		if (text === original) continue;
		projections?.set(file, { original, text });
		result.set(file, text);
	}
	return result;
}

export function compilerLibraries(fileName, boundary) {
	const sdk = sdkLibraries(), project = installedLibraries(projectDirectory(fileName, boundary));
	checkLibraryCollisions([...project, ...sdk]);
	const modules = {}, natives = [];
	const descriptors = (library, source) => {
		for (const symbol of library.exports) {
			const callback = callbackResult(symbol.parameters.at(-1)?.type);
			natives.push({ source, export: symbol.name, id: symbol.id, version: symbol.version,
				parameters: symbol.parameters.map(parameter => callbackResult(parameter.type) ? 'callable' : parameter.type),
				result: symbol.result.type, effect: 'native-library', ...(callback && { callback }) });
		}
	};
	// SDK std modules import their native declarations by relative path; no alias.
	for (const library of sdk) descriptors(library, path.join(library.directory, 'index.d.ts'));
	for (const library of project) {
		const source = path.join(library.directory, 'index.d.ts');
		const suffix = library.module.slice(library.module.indexOf('/'));
		modules[`@silicts-libs${suffix}`] = source;
		modules[`@uvm-libs${suffix}`] = source;
		descriptors(library, source);
	}
	return { modules, natives, project };
}
