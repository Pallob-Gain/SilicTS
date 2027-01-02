// SilicTS build-time native driver packages. Project license not yet selected.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { defaultFirmwareCore, firmwareCores, nativePlatform, resolveCore, targetDefines } from './cores.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const builtin = path.join(root, 'hardware/drivers');
const kinds = ['display', 'touch', 'audio'];
const transports = { display: 'spi', touch: 'i2c', audio: 'i2s' };
const idPattern = /^[a-z][a-z0-9.-]{0,95}$/;
const symbolPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const json = file => {
	const bytes = fs.readFileSync(file);
	if (bytes.length > 65536) throw new Error(`Driver manifest too large: ${file}`);
	return JSON.parse(bytes.toString('utf8'));
};
function within(base, file) {
	const relative = path.relative(base, file);
	return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function strings(value, label, pattern) {
	if (!Array.isArray(value) || value.length > 128 || value.some(item => typeof item !== 'string' || !item || (pattern && !pattern.test(item))))
		throw new Error(`Invalid driver ${label}`);
	return value;
}
function checkedFile(base, value, boundary, directory = false) {
	if (typeof value !== 'string' || !value || path.isAbsolute(value)) throw new Error('Driver paths must be relative to their package');
	const file = path.resolve(base, value);
	if (!within(boundary, file) || !within(fs.realpathSync(boundary), fs.realpathSync(file))) throw new Error('Driver path escapes its package');
	const stat = fs.statSync(file);
	if (directory ? !stat.isDirectory() : !stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error(`Invalid driver file: ${value}`);
	return file;
}
// Only build-host code opens provider descriptions. The frozen descriptor
// contains the selected binding and is self-contained during upload.
export function nativeDriverPlatform(driver, chip = defaultFirmwareCore.id) {
	const core = resolveCore(chip);
	if (!core.build || !driver?.platforms || !Object.hasOwn(driver.platforms, core.id)) return undefined;
	if (driver.kind === 'audio' && !core.features.audio) return undefined;
	const native = driver.platforms[core.id];
	if (driver.kind && (!native?.interface || native.interface !== core.features[driver.kind + 'Interface'])) return undefined;
	return native;
}

const relativePath = (base, file) => path.relative(base, file).replaceAll('\\', '/') || '.';

// Only trusted cores and platforms can supply out-of-package implementations.
// Projects can carry their own portable code, even with a built-in device ID.
function providerBinding(device, file, core) {
	const { kind, id } = device;
	if (!core.build || !device.interface || !core.features[kind + 'Interface'] ||
		(kind === 'audio' && !core.features.audio) ||
		!device.requires.every(name => core.capabilities[name] === true)) return;
	const base = path.dirname(file), platform = nativePlatform(core);
	const recipes = platform.driverInterfaces ?? {};
	const recipe = Object.hasOwn(recipes, device.interface) && recipes[device.interface];
	const trusted = within(builtin, file) && path.relative(builtin, file) === path.join(kind, id, 'driver.json');
	if (trusted && recipe) {
		if (recipe.kind !== kind || recipe.interface !== core.features[kind + 'Interface'])
			throw new Error('Driver contract or native interface mismatch for ' + id + ' on ' + core.id);
		const chip = path.join(root, 'cores', core.vendor, core.id);
		const folder = path.join('drivers', kind, id);
		for (const parent of [chip, platform.directory]) {
			if (!fs.lstatSync(path.join(parent, folder), { throwIfNoEntry: false })) continue;
			const directory = checkedFile(parent, folder, parent, true);
			return nativeBinding(device, recipe, base, directory, platform.directory);
		}
		// A factory already supplied by the SDK needs no adapter source.
		const sdk = Object.hasOwn(recipe.provided ?? {}, id) && recipe.provided[id];
		if (sdk) return nativeBinding(device, recipe, base, null, platform.directory, sdk);
	}
	if (device.portable) return { ...deviceOptions(device), ...device.portable };
	const sources = ['.c', '.cpp'].map(ext => id + ext).filter(name => fs.existsSync(path.join(base, name)));
	if (!sources.length) return;
	if (sources.length !== 1) throw new Error('Ambiguous portable driver source for ' + id);
	return portableBinding(device, recipe, base, platform, core, sources[0]);
}

// The device includes one stable header. Resolve it before compiling, so
// the selected bus implementation can use static inline calls and native types.
const halInputs = Symbol('halInputs');
function portableBinding(device, recipe, base, platform, core, source) {
	const { id, kind } = device;
	const deviceHeader = id + '.h';
	checkedFile(base, source, base);
	checkedFile(base, deviceHeader, base);
	const files = [deviceHeader, ...['LICENSE', 'NOTICE.md'].filter(name => fs.existsSync(path.join(base, name)))];
	const binding = { sources: [source], files, includeDirectories: ['.'], ...deviceOptions(device) };
	if (!recipe?.halHeader) {
		if (device.interface !== core.features[kind + 'Interface']) return;
		const factory = kind === 'touch' ? undefined : 'uvm_' + kind + '_' + cName(id) + '_driver';
		return { ...binding, interface: device.interface, headers: [deviceHeader],
			...(factory ? { factory, symbols: [factory] } : {}) };
	}
	if (recipe.kind !== kind || recipe.interface !== core.features[kind + 'Interface'])
		throw new Error('Driver contract or native interface mismatch for ' + id + ' on ' + core.id);
	const chip = path.join(root, 'cores', core.vendor, core.id);
	const header = recipe.halHeader;
	const search = [chip, platform.directory].filter(parent =>
		fs.lstatSync(path.join(parent, 'hal'), { throwIfNoEntry: false }))
		.map(parent => checkedFile(parent, 'hal', parent, true));
	const owner = search.find(dir => fs.lstatSync(path.join(dir, header), { throwIfNoEntry: false }));
	const includes = [path.join(root, 'native/include'), ...search];
	if (!owner) throw new Error('Missing ' + header + ' for ' + id + ' on ' + core.id);
	const file = checkedFile(owner, header, owner);
	for (const dir of recipe.includeDirectories ?? []) includes.push(checkedFile(platform.directory, dir, platform.directory, true));
	const factory = recipe.factory?.replaceAll('{id}', cName(id));
	const defines = [...targetDefines(core.id), 'SILICTS_DETAIL_DRIVER_HEADER=' + JSON.stringify(header)];
	Object.defineProperty(binding, halInputs, { value: { includes, file, defines } });
	return Object.assign(binding, { contract: device.interface, interface: recipe.interface, targetDefines: defines,
		...(factory ? { factory } : {}), headers: recipe.halHeaders ?? [], requires: recipe.requires ?? [],
		symbols: recipe.symbols ?? [factory], defines: ['UVM_' + kind.toUpperCase() + '_' + cName(id).toUpperCase()] });
}

const cName = id => id.replace(/[.-]/g, '_');
const deviceKeys = ['selector', 'reverseAxes', 'requiredSignals', 'profiling'];
function deviceOptions(device) {
	return Object.fromEntries(deviceKeys.filter(key => Object.hasOwn(device, key)).map(key => [key, device[key]]));
}

// Compile only the selected folder's immediate C and C++ sources.
function nativeBinding(device, recipe, base, directory, platform, sdk) {
	const { kind, id } = device;
	const expand = name => name.replaceAll('{id}', cName(id));
	const factory = sdk?.factory ?? (recipe.factory && expand(recipe.factory));
	const headers = sdk?.headers ?? (recipe.headers ?? []).map(expand);
	const binding = {
		contract: device.interface, interface: recipe.interface, ...deviceOptions(device),
		...(factory ? { factory } : {}), headers, requires: recipe.requires ?? [],
		defines: ['UVM_' + kind.toUpperCase() + '_' + cName(id).toUpperCase()],
		symbols: recipe.symbols ?? [factory],
	};
	if (!directory) return binding;
	const entries = fs.readdirSync(directory).sort();
	const sources = entries.filter(name => /\.(?:c|cpp)$/.test(name));
	if (!sources.length) throw new Error('Missing native driver source in ' + directory);
	const files = entries.filter(name => /\.(?:h|hpp)$/.test(name) || ['LICENSE', 'NOTICE.md'].includes(name));
	for (const header of headers) if (!files.includes(header)) throw new Error('Missing native driver header ' + header);
	const local = name => {
		if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) throw new Error('Invalid native driver filename ' + name);
		return relativePath(base, checkedFile(directory, name, directory));
	};
	binding.sources = sources.map(local);
	binding.files = files.map(local);
	binding.includeDirectories = [relativePath(base, directory), '.',
		...(recipe.includeDirectories ?? []).map(name => relativePath(base, checkedFile(platform, name, platform, true)))];
	const vendor = Object.hasOwn(recipe.vendorComponents ?? {}, id) && recipe.vendorComponents[id];
	if (vendor) binding.vendor = vendor;
	return binding;
}

function effectiveManifest(file, chip = defaultFirmwareCore.id) {
	const device = json(file);
	if (device.format !== 'silicts-driver-v2') return device;
	if (Object.hasOwn(device, 'platforms') || Object.hasOwn(device, 'vendor') ||
		!kinds.includes(device.kind) || typeof device.id !== 'string' || !idPattern.test(device.id) ||
		(device.interface !== undefined && !idPattern.test(device.interface)) ||
		(device.portable !== undefined && (!device.interface || !device.portable || typeof device.portable !== 'object' || Array.isArray(device.portable))))
		throw new Error('Invalid neutral driver manifest: ' + file);
	const requires = strings(device.requires, 'capabilities', /^(gpio|spi|i2c|i2s|uart)$/);
	if (requires.length !== new Set(requires).size ||
		(!['none', 'virtual'].includes(device.transport) && !requires.includes(device.transport)))
		throw new Error('Invalid driver peripheral requirements: ' + device.id);
	const core = resolveCore(chip);
	const binding = providerBinding(device, file, core);
	if (binding && ((binding.contract ?? binding.interface) !== device.interface ||
		binding.interface !== core.features[device.kind + 'Interface']))
		throw new Error('Driver contract or native interface mismatch for ' + device.id + ' on ' + chip);
	// Freeze a single selected binding in the existing wire format.
	const { vendor, contract, ...native } = binding ?? {};
	const platforms = binding ? { [chip]: native } : {};
	const manifest = Object.fromEntries(Object.entries(device).filter(([key]) =>
		!['interface', 'requires', 'portable', ...deviceKeys].includes(key)));
	manifest.format = 'silicts-driver-v1';
	if (vendor !== undefined) manifest.vendor = vendor;
	manifest.platforms = platforms;
	if (binding?.[halInputs]) Object.defineProperty(manifest, halInputs, { value: binding[halInputs] });
	return manifest;
}

// Relative source paths keep fingerprints independent of the checkout root.
function freezeInputs(driver, files) {
	const manifest = structuredClone(driver);
	delete manifest.sha256;
	return { manifest, content: structuredClone(files) };
}
const comparePaths = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;

function loadManifest(kind, file, chip) {
	file = fs.realpathSync(file);
	const base = path.dirname(file), manifest = effectiveManifest(file, chip);
	if (Object.hasOwn(manifest, 'sha256') || manifest.format !== 'silicts-driver-v1' || manifest.kind !== kind || !idPattern.test(manifest.id)
		|| !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(manifest.version)) throw new Error(`Invalid ${kind} driver manifest: ${file}`);
	if (!['spi', 'i2c', 'virtual', 'none', 'i2s'].includes(manifest.transport)) throw new Error('Invalid driver transport');
	const geometry = manifest.geometry;
	if (geometry !== undefined && (!geometry || ![geometry.nativeWidth, geometry.nativeHeight].every(n => Number.isInteger(n) && n >= 1 && n <= 4096)
		|| typeof geometry.exact !== 'boolean' || !Array.isArray(geometry.rotations) || !geometry.rotations.length
		|| new Set(geometry.rotations).size !== geometry.rotations.length || geometry.rotations.some(n => ![0, 90, 180, 270].includes(n)))) throw new Error('Invalid driver geometry');
	if (!Number.isInteger(manifest.maxFrequencyHz) || manifest.maxFrequencyHz < (kind === 'audio' ? 1 : 0) || manifest.maxFrequencyHz > (kind === 'audio' ? 1000000 : 80000000)) throw new Error('Invalid driver maximum frequency');
	if (geometry) {
		if (Object.keys(geometry).some(key => !['nativeWidth', 'nativeHeight', 'exact', 'rotations', 'sizes'].includes(key))) throw new Error('Invalid driver geometry field');
		// The binary policy encodes rotations as a bit mask, so preserve its canonical order.
		geometry.rotations.sort((a, b) => a - b);
		geometry.sizes ??= [];
		if (!Array.isArray(geometry.sizes) || geometry.sizes.length > 16 || geometry.sizes.some(size => !Array.isArray(size) || size.length !== 2 || !size.every((n,index) => Number.isInteger(n) && n >= 1 && n <= (index === 0 ? geometry.nativeWidth : geometry.nativeHeight)))) throw new Error('Invalid driver geometry sizes');
		manifest.geometry = { nativeWidth: geometry.nativeWidth, nativeHeight: geometry.nativeHeight, exact: geometry.exact, rotations: geometry.rotations, sizes: geometry.sizes };
	}
	if (manifest.address !== undefined && (!Number.isInteger(manifest.address) || manifest.address < 8 || manifest.address > 119)) throw new Error('Invalid driver fixed address');
	manifest.defaults ??= {};
	if (!manifest.defaults || typeof manifest.defaults !== 'object' || Array.isArray(manifest.defaults)) throw new Error('Invalid driver defaults');
	if (manifest.defaults.address !== undefined && (!Number.isInteger(manifest.defaults.address) || manifest.defaults.address < 8 || manifest.defaults.address > 119)) throw new Error('Invalid driver default address');
	if (manifest.defaults.colorOrder !== undefined && !['rgb', 'bgr'].includes(manifest.defaults.colorOrder)) throw new Error('Invalid driver default color order');
	const boundary = within(builtin, file) ? root : base;
	manifest.platforms ??= {};
	const files = new Map(), includeDirectories = [], declaredHeaders = [];
	for (const [platform, native] of Object.entries(manifest.platforms)) {
		if (!idPattern.test(platform) || !native || typeof native !== 'object') throw new Error('Invalid driver platform');
		if (!native.interface || !firmwareCores.some(core => core.features[kind + 'Interface'] === native.interface))
			throw new Error(`Unsupported driver native interface: ${native.interface}`);
		if (manifest.transport !== transports[kind]) throw new Error('Driver interface and transport disagree');
		for (const key of ['sources', 'includeDirectories', 'headers', 'requires', 'defines', 'files']) native[key] ??= [];
		for (const value of strings(native.sources, 'sources')) files.set(value, checkedFile(base, value, boundary));
		for (const value of strings(native.files, 'files')) files.set(value, checkedFile(base, value, boundary));
		for (const value of strings(native.includeDirectories, 'include directories')) includeDirectories.push(checkedFile(base, value, boundary, true));
		declaredHeaders.push(...strings(native.headers, 'headers', /^[A-Za-z0-9_./-]+$/));
		strings(native.requires, 'dependencies', /^[A-Za-z0-9_-]+$/);
		strings(native.defines, 'definitions', /^[A-Za-z_][A-Za-z0-9_]*(?:=[A-Za-z0-9_]+)?$/);
		strings(native.symbols ??= [], 'symbols', symbolPattern);
		if (kind === 'display' && (!symbolPattern.test(native.factory) || !geometry)) throw new Error('Display driver requires a native factory and geometry');
		if (native.requiredSignals !== undefined && (kind !== 'audio' || !Array.isArray(native.requiredSignals) || native.requiredSignals.length > 5 || new Set(native.requiredSignals).size !== native.requiredSignals.length || native.requiredSignals.some(value => !['mclk', 'bclk', 'ws', 'dataOut', 'dataIn'].includes(value)))) throw new Error('Invalid audio driver signal requirements');
		if (kind === 'audio' && !symbolPattern.test(native.factory)) throw new Error('Audio driver requires a native factory');
		if (native.selector !== undefined && (!Number.isInteger(native.selector) || native.selector < 0 || native.selector > 65535)) throw new Error('Invalid driver selector');
		for (const key of ['reverseAxes', 'profiling']) if (native[key] !== undefined && typeof native[key] !== 'boolean') throw new Error(`Invalid driver ${key}`);
	}
	// HAL paths come from trusted platform metadata. Installed project drivers
	// pin them by logical name, independently of the installation directory.
	const hal = manifest[halInputs];
	const halDirectories = hal?.includes ?? [];
	function trackHeader(header) {
		const host = halDirectories.find(dir => within(dir, header));
		if (host) {
			const name = boundary === root ? relativePath(base, header) : '@silicts/' + relativePath(root, header);
			files.set(name, checkedFile(host, relativePath(host, header), host));
		} else {
			const name = relativePath(base, header);
			files.set(name, checkedFile(base, name, boundary));
		}
	}
	function include(name, origin) {
		for (const directory of [origin, ...halDirectories, ...includeDirectories]) {
			const candidate = path.resolve(directory, name);
			if (!fs.existsSync(candidate)) continue;
			trackHeader(candidate);
			return true;
		}
		return false;
	}
	if (hal) {
		trackHeader(path.join(root, 'native/include/SilicTS.h'));
		trackHeader(hal.file);
	}
	for (const header of declaredHeaders) {
		if (!include(header, base) && hal) throw new Error('Missing HAL declaration ' + header);
	}
	// Iterate newly discovered headers too. Vendor SDK headers belong to the
	// pinned toolchain, while local and HAL dependencies belong to the driver.
	for (const source of files.values()) {
		if (files.size > 512) throw new Error('Driver native dependency limit exceeded');
		for (const match of fs.readFileSync(source, 'utf8').matchAll(/^\s*#\s*include\s*"([^"]+)"/gm))
			include(match[1], path.dirname(source));
	}
	const content = [...files].sort(comparePaths).map(([name, source]) => [name, digest(fs.readFileSync(source))]);
	manifest.sha256 = digest(JSON.stringify(freezeInputs(manifest, content)));
	Object.defineProperties(manifest, {
		manifestPath: { value: file }, baseDirectory: { value: base }, fileHashes: { value: content },
		halDirectories: { value: halDirectories }, halDefines: { value: hal?.defines ?? [] },
	});
	return manifest;
}
/** Discover on the build host. No registry or JSON reader is linked into firmware. */
export function resolveDriver(kind, id, { project = process.cwd(), baseDir = project, chip } = {}) {
	if (!kinds.includes(kind) || typeof id !== 'string') throw new Error('Invalid driver reference');
	const direct = path.isAbsolute(id) || id.startsWith('.') || id.includes('/') || id.includes('\\');
	const candidates = direct ? [path.resolve(baseDir, id)] : [
		path.join(project, '.uvm/drivers', kind, id, 'driver.json'),
		path.join(project, 'hardware/drivers', kind, id, 'driver.json'),
		path.join(builtin, kind, id, 'driver.json'),
	];
	if (!direct && !idPattern.test(id)) throw new Error(`Invalid ${kind} driver id ${id}`);
	for (let file of candidates) {
		if (!fs.existsSync(file)) continue;
		if (fs.statSync(file).isDirectory()) file = path.join(file, 'driver.json');
		const manifest = loadManifest(kind, file, chip);
		if (!direct && manifest.id !== id) throw new Error(`Driver identity mismatch: ${id}`);
		return manifest;
	}
	throw new Error(`Unknown ${kind} driver ${id}; install its driver package or use a manifest path`);
}
export function driverPolicy(kind, id, options) {
	const driver = resolveDriver(kind, id, options);
	return { id: driver.id, version: driver.version, sha256: driver.sha256, kind, transport: driver.transport,
		geometry: driver.geometry ?? null, address: driver.address ?? null, maxFrequencyHz: driver.maxFrequencyHz };
}
export function driverManifests(kind, { project = process.cwd(), chip } = {}) {
	const ids = new Set();
	for (const directory of [path.join(builtin, kind), path.join(project, 'hardware/drivers', kind), path.join(project, '.uvm/drivers', kind)])
		if (fs.existsSync(directory)) for (const entry of fs.readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory() && idPattern.test(entry.name)) ids.add(entry.name);
	return [...ids].sort().map(id => resolveDriver(kind, id, { project, chip }));
}

/** Freeze build metadata; uploading never needs to reopen the native sources. */
export function driverSnapshot(driver) {
	const { manifest, content } = freezeInputs(driver, driver.fileHashes);
	return { kind: driver.kind, id: driver.id, version: driver.version, sha256: driver.sha256,
		manifest, files: content };
}
export function validateDriverSnapshots(snapshots, policies, chip) {
	if (!Array.isArray(snapshots) || !Array.isArray(policies) || snapshots.length !== policies.length || snapshots.length > 3)
		throw new Error('Frozen native driver selection disagrees with the compiled policy');
	const seen = new Set();
	for (const snapshot of snapshots) {
		const policy = policies.find(item => item.kind === snapshot?.kind);
		if (!snapshot || !policy || seen.has(snapshot.kind) || snapshot.id !== policy.id || snapshot.version !== policy.version || snapshot.sha256 !== policy.sha256)
			throw new Error('Frozen native driver identity disagrees with the compiled policy');
		seen.add(snapshot.kind);
		const manifest = snapshot.manifest;
		if (!manifest || manifest.format !== 'silicts-driver-v1' || manifest.kind !== snapshot.kind || manifest.id !== snapshot.id || manifest.version !== snapshot.version
			|| Object.hasOwn(manifest, 'sha256') || !Array.isArray(snapshot.files) || snapshot.files.length > 512
			|| snapshot.files.some(pair => !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || pair[0].length > 4096 || !/^[a-f0-9]{64}$/.test(pair[1])))
			throw new Error('Invalid frozen native driver descriptor');
		const fingerprint = digest(JSON.stringify({ manifest, content: snapshot.files }));
		if (fingerprint !== snapshot.sha256) throw new Error('Frozen native driver manifest or source fingerprints changed');
		if (manifest.transport !== policy.transport || JSON.stringify(manifest.geometry ?? null) !== JSON.stringify(policy.geometry)
			|| (manifest.address ?? null) !== policy.address || manifest.maxFrequencyHz !== policy.maxFrequencyHz)
			throw new Error('Frozen native driver constraints disagree with the compiled policy');
		const native = nativeDriverPlatform(manifest, chip);
		if (!native
			|| (snapshot.kind !== 'touch' && !symbolPattern.test(native.factory))) throw new Error('Invalid frozen native driver interface');
	}
	return snapshots;
}
/** Symbol verification needs factory declarations, never native source contents. */
export function driverSymbolMetadata(kind, id, { project = process.cwd(), chip } = {}) {
	if (!kinds.includes(kind) || !idPattern.test(id)) throw new Error('Invalid native driver identity');
	for (const file of [path.join(project, '.uvm/drivers', kind, id, 'driver.json'), path.join(project, 'hardware/drivers', kind, id, 'driver.json'), path.join(builtin, kind, id, 'driver.json')]) {
		if (!fs.existsSync(file)) continue;
		const driver = effectiveManifest(fs.realpathSync(file), chip), native = nativeDriverPlatform(driver, chip);
		if (driver.format !== 'silicts-driver-v1' || driver.id !== id || driver.kind !== kind || !native
			|| (kind === 'display' && !symbolPattern.test(native.factory))) throw new Error('Invalid native driver symbol descriptor');
		return { driver, native };
	}
	throw new Error('Missing native driver symbol descriptor');
}
export function driverSymbolCatalog({ project = process.cwd(), builtinsOnly = false, chip } = {}) {
	const directories = builtinsOnly ? [path.join(builtin, 'display')] : [path.join(builtin, 'display'), path.join(project, 'hardware/drivers/display'), path.join(project, '.uvm/drivers/display')];
	const result = new Map();
	for (const directory of directories) if (fs.existsSync(directory)) for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const file = path.join(directory, entry.name, 'driver.json');
		if (!entry.isDirectory() || !fs.existsSync(file)) continue;
		const driver = effectiveManifest(fs.realpathSync(file), chip), native = nativeDriverPlatform(driver, chip);
		if (driver.kind === 'display' && driver.format === 'silicts-driver-v1' && native && symbolPattern.test(native.factory)) result.set(native.factory, driver);
	}
	return [...result.values()].sort((a,b) => (nativeDriverPlatform(a, chip).selector ?? 0) - (nativeDriverPlatform(b, chip).selector ?? 0));
}

export function nativeDriver(kind, id, options) {
	const driver = resolveDriver(kind, id, options), native = nativeDriverPlatform(driver, options?.chip);
	if (!native) {
		const core = options?.chip === undefined ? defaultFirmwareCore : resolveCore(options.chip);
		const target = core.platform === 'esp-idf' ? 'ESP32' : core.name;
		throw new Error(`Unsupported ${target} ${kind} driver: ${id} (package has no ${core.id} implementation)`);
	}
	return { driver, native };
}
export function selectedDriverHeader(display, board) {
	const { driver, native } = display;
	const defaults = board.defaultDisplay;
	const spi = defaults?.driver === driver.id && defaults?.bus?.kind === 'spi' ? defaults : null;
	const macros = {
		UVM_SELECTED_PANEL_FACTORY: native.factory,
		UVM_SELECTED_DISPLAY_SELECTOR: native.selector ?? 0,
		UVM_SELECTED_DISPLAY_WIDTH: driver.geometry.nativeWidth,
		UVM_SELECTED_DISPLAY_HEIGHT: driver.geometry.nativeHeight,
		UVM_SELECTED_DISPLAY_EXACT: Number(driver.geometry.exact),
		UVM_SELECTED_DISPLAY_REVERSE_AXES: Number(native.reverseAxes ?? false),
		UVM_BOARD_DISPLAY_PORT: spi?.bus.port ?? -1,
		UVM_BOARD_DISPLAY_SCK: spi?.bus.pins.sck ?? -1,
		UVM_BOARD_DISPLAY_MOSI: spi?.bus.pins.mosi ?? -1,
		UVM_BOARD_DISPLAY_MISO: spi?.bus.pins.miso ?? -1,
		UVM_BOARD_DISPLAY_CS: spi?.connection.cs ?? -1,
		UVM_BOARD_DISPLAY_DC: spi?.connection.dc ?? -1,
		UVM_BOARD_DISPLAY_RESET: spi?.connection.reset ?? -1,
	};
	const declarations = native.headers.map(header => `#include "${header}"\n`).join('');
	return '// SilicTS selected native panel; generated at build time.\n#pragma once\n'
		+ Object.entries(macros).map(([key, value]) => `#define ${key} ${value}\n`).join('') + declarations;
}
/** Install a local package beside native libraries and pin its exact source content. */
export function installDriverPackage(source, { project = process.cwd() } = {}) {
	project = path.resolve(project);
	let file = path.resolve(project, source);
	if (fs.statSync(file).isDirectory()) file = path.join(file, 'driver.json');
	const kind = json(file).kind, driver = loadManifest(kind, file);
	if (!kinds.includes(kind)) throw new Error('Unknown driver resource kind');
	const destination = path.join(project, '.uvm/drivers', kind, driver.id);
	if (fs.existsSync(destination)) throw new Error(`Driver ${driver.id} is already installed; remove its package directory explicitly before replacing it`);
	const lockFile = path.join(project, 'uvm.lock.json');
	const lock = fs.existsSync(lockFile) ? json(lockFile) : { format: 'uvm-libraries-v1', libraries: [] };
	if (lock.format !== 'uvm-libraries-v1' || !Array.isArray(lock.libraries) || (lock.drivers !== undefined && !Array.isArray(lock.drivers))) throw new Error('Invalid uVM library lockfile');
	if (within(driver.baseDirectory, destination)) throw new Error('Driver installation cannot be inside its source package');
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	const staging = fs.mkdtempSync(destination + '.stage-');
	let bytes = 0, entries = 0;
	function copy(from, to, depth = 0) {
		if (depth > 16) throw new Error('Driver package directory depth exceeded');
		fs.mkdirSync(to, { recursive: true });
		for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
			if (++entries > 1024) throw new Error('Driver package file limit exceeded');
			if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw new Error('Driver packages cannot contain links or special files');
			const src = path.join(from, entry.name), dst = path.join(to, entry.name);
			if (entry.isDirectory()) copy(src, dst, depth + 1);
			else {
				bytes += fs.statSync(src).size;
				if (bytes > 32 * 1024 * 1024) throw new Error('Driver package exceeds 32 MiB');
				fs.copyFileSync(src, dst);
			}
		}
	}
	try {
		copy(driver.baseDirectory, staging);
		const installed = loadManifest(kind, path.join(staging, 'driver.json'));
		if (installed.sha256 !== driver.sha256) throw new Error('Installed driver differs from source');
		lock.drivers ??= [];
		lock.drivers = lock.drivers.filter(item => item.kind !== kind || item.id !== driver.id);
		lock.drivers.push({ kind, id: driver.id, version: driver.version, sha256: driver.sha256 });
		fs.renameSync(staging, destination);
		const temporaryLock = lockFile + '.' + randomUUID() + '.tmp';
		try { fs.writeFileSync(temporaryLock, JSON.stringify(lock, null, '\t') + '\n'); fs.renameSync(temporaryLock, lockFile); }
		finally { if (fs.existsSync(temporaryLock)) fs.unlinkSync(temporaryLock); }
	} finally { if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true }); }
	return { kind, id: driver.id, version: driver.version, sha256: driver.sha256, directory: destination };
}
