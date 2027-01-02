// SilicTS standalone core management. MIT licensed.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { defaultFirmwareCore, firmwareCores, nativePlatform } from '../hardware/cores.mjs';
import { resolveDriver } from '../hardware/drivers.mjs';
import { ensureEspTools, isImported, run, supportsEspTools, verifyEspTools } from './setup-esp.mjs';
import {
	ensureTeensyTools, supportsTeensyTools, teensyPaths, teensySupported,
	teensyToolchainId, TEENSY_VERSIONS, verifyTeensyTools,
} from './setup-teensy.mjs';
import { ESP_VERSIONS, toolchainId, toolchainPaths } from './toolchain-paths.mjs';
import { checkDirectory, cleanDownloads, coreDisabled, disableCore, enableCore, freshCompilers, recordCompilers, removeCompilers } from './managed-maintenance.mjs';

// Inventory is limited to registered cores backed by this engine's pinned
// provisioner. Adding a board cannot enable a toolchain or change its cache.
const managedCores = firmwareCores.filter(core => supportsEspTools(core) || supportsTeensyTools(core));

// Only trusted firmware descriptors reach this boundary.
export function ensureCoreTools(core, options = {}) {
	if (supportsTeensyTools(core)) return ensureTeensyTools(options);
	return ensureEspTools({ ...options, core });
}

// HAL contracts are shared by SDK operations and by optional drivers.
// They must also be installed for programs without a display, touch or audio.
function platformHeaders(root, base, files) {
	const hal = join(root, base, 'hal');
	const stat = lstatSync(hal, { throwIfNoEntry: false });
	if (!stat) return;
	if (!stat.isDirectory()) throw new Error('Expected a platform HAL directory at ' + hal);
	for (const entry of readdirSync(hal, { recursive: true, withFileTypes: true })) {
		if (entry.isDirectory()) continue;
		if (!entry.isFile()) throw new Error('Unexpected link or special file in ' + hal);
		if (/\.(?:h|hpp|inc)$/.test(entry.name))
			files.set(relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'), null);
	}
}

// Resolve built-ins from this engine only. Every registered target can select
// its own implementation, including files outside the device's directory.
// A chip without the required capabilities contributes no native files.
export function platformBundleFiles() {
	const root = join(import.meta.dirname, '..');
	const files = new Map();
	for (const core of firmwareCores) {
		const platform = nativePlatform(core);
		const base = 'platforms/' + platform.id;
		if (!files.has(base + '/platform.json')) platformHeaders(root, base, files);
		files.set(base + '/platform.json', null);
		const storage = core.storageOverride ?? platform.storage;
		if (storage) files.set(base + '/storage/' + storage + '.json', null);
	}

	const folders = directory => readdirSync(directory, { withFileTypes: true })
		.filter(item => item.isDirectory()).map(item => item.name);
	const builtins = join(root, 'hardware/drivers');
	for (const kind of folders(builtins)) {
		for (const id of folders(join(builtins, kind))) {
			const manifest = 'hardware/drivers/' + kind + '/' + id + '/driver.json';
			const absolute = join(root, manifest);
			const stat = lstatSync(absolute, { throwIfNoEntry: false });
			if (!stat) continue;
			if (!stat.isFile()) throw new Error('Expected a built-in driver manifest at ' + manifest);
			files.set(manifest, null);
			for (const core of firmwareCores) {
				const driver = resolveDriver(kind, absolute, { chip: core.id });
				if (driver.id !== id) throw new Error('Built-in driver identity mismatch: ' + manifest);
				for (const [file, hash] of driver.fileHashes) {
					const path = relative(root, join(driver.baseDirectory, file));
					if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep))
						throw new Error('Driver file outside the engine: ' + file);
					const name = path.split(sep).join('/');
					if (files.get(name) && files.get(name) !== hash) throw new Error('Driver changed during staging: ' + name);
					files.set(name, hash);
				}
			}
		}
	}
	return files;
}

// The staging tool and the installed engine's doctor check the same files.
// This list belongs to the engine, so older releases keep their own inventory.
export function coreBundleFiles(platformFiles = platformBundleFiles()) {
	const files = new Set(['hardware/cores.mjs', 'hardware/host.mjs', 'hardware/decoders.mjs', 'hardware/drivers.mjs',
		'hardware/storage.mjs', 'native/include/SilicTS.h', 'native/include/uvm_native.h', ...platformFiles.keys()]);
	for (const { vendor, id, platformSources, build, resolveExternalRam } of firmwareCores) {
		const base = 'cores/' + vendor + '/' + id;
		files.add(base + '/core.json');
		files.add(base + '/peripherals.mjs');
		if (resolveExternalRam) files.add(base + '/memory.mjs');
		if (build.backend === 'esp-idf-basic') files.add('cores/espressif/basic-peripherals.mjs');
		if (build.backend === 'teensy') {
			files.add('tools/setup-teensy.mjs');
			files.add(platformSources + '/lowering.mjs');
		} else files.add(platformSources + '/Cargo.lock');
	}
	return [...files];
}

const supported = process.platform === 'win32' && process.arch === 'x64';
const installHint = id => 'Run silicts core install ' + id + ' with network access.';
const recoveryHint = 'Check the shared tools or select a separate absolute SILICTS_HOME and retry.';

function fail(diagnosticCode, message, hint) {
	throw Object.assign(new Error(message), { diagnosticCode, hint });
}

// The portable engine uses the same pinned tools as a managed checkout. A
// developer's alternate C compiler or checkout selection must not leak in.
export function coreEnvironment(environment = process.env) {
	const env = Object.fromEntries(Object.entries(environment).filter(([key]) =>
		!/^UVM_ESP_|^SILICTS_TOOLCHAIN$/i.test(key)));
	env.SILICTS_TOOLCHAIN = 'managed';
	return env;
}

function checkLocation(paths) {
	// Never populate a package cache within a read-only engine.
	const engine = join(import.meta.dirname, '..');
	const folders = [paths.packages, paths.envRoot, paths.downloads, paths.build];
	if (paths.llvm) folders.push(paths.pip, paths.cargoHome, paths.temp,
		join(paths.packages, 'rust', 'esp'), join(paths.llvm, 'esp-clang'), join(paths.packages, 'esp-idf'));
	for (const folder of folders) {
		checkDirectory(folder);
		const rel = relative(engine, folder);
		if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
			throw new Error('Choose a SILICTS_HOME outside the SilicTS engine.');
	}
}

function checkIdentity(paths) {
	// Imported IDF sources have a full pinned receipt instead of a Git repo.
	// Direct installs clone the pinned release tag at a detached HEAD.
	if (isImported(paths, 'idf')) return;
	const dir = join(paths.packages, 'esp-idf');
	if (!existsSync(dir)) return;
	const head = join(dir, '.git', 'HEAD');
	if (!existsSync(head) || readFileSync(head, 'utf8').trim() !== ESP_VERSIONS.idfCommit)
		throw new Error('Expected the pinned ESP-IDF ' + ESP_VERSIONS.idf + ' at ' + dir + '. Existing sources were left unchanged.');
}

// Inventory only. Opening the IDE must not create a cache, run downloaded
// programs or contact a registry. Installation also probes executable versions.
async function inspect(definition, environment) {
	const { id, name } = definition;
	const teensy = supportsTeensyTools(definition);
	const paths = teensy ? teensyPaths(environment) : toolchainPaths({ environment });
	const core = { id, name, directory: paths.packages, installed: false,
		...(teensy ? { version: TEENSY_VERSIONS.sdk, toolchainId: teensyToolchainId, supported: teensySupported } :
			{ version: ESP_VERSIONS.idf, toolchainId, supported }) };
	if (!core.supported) return { ...core, problem: 'The ' + name + ' preview core requires Windows x64.' };
	try {
		checkLocation(paths);
		if (!teensy) checkIdentity(paths);
		if (coreDisabled(paths, id)) core.disabled = true;
		const tools = await ensureCoreTools(definition, { environment, readOnly: true });
		const markers = teensy ? {} : {
			'idf_tools.py': join(tools.idf, 'tools', 'idf_tools.py'),
			'rust-src': join(paths.packages, 'rust', 'esp', 'lib', 'rustlib', 'src', 'rust', 'library', 'Cargo.toml'),
			'esp-rom-elfs': join(tools.env.ESP_ROM_ELF_DIR, definition.romFile),
		};
		const missing = Object.keys(markers).filter(key => !statSync(markers[key], { throwIfNoEntry: false })?.isFile());
		if (missing.length) return { ...core, missing };
		return core.disabled ? { ...core, missing: ['activation'], cached: true } : { ...core, installed: true };
	} catch (error) {
		if (error.code === 'TEENSY_TOOLS_MISSING') return { ...core, missing: ['PJRC SDK and ARM GCC'] };
		return error.code === 'ESP_TOOLS_MISSING' ? { ...core, missing: error.missing } : { ...core, problem: error.message };
	}
}

export async function listCores({ environment = process.env } = {}) {
	const env = coreEnvironment(environment);
	return Promise.all(managedCores.map(core => inspect(core, env)));
}

export async function inspectCore(chip, { environment = process.env } = {}) {
	const definition = managedCores.find(core => core.id === chip);
	if (definition) return inspect(definition, coreEnvironment(environment));
}

async function requestedCore(requested, env, signal) {
	const definition = managedCores.find(core => core.id === requested);
	if (!definition) fail('SIL1500', 'Unknown chip core ' + requested, 'Run silicts core list.');
	signal?.throwIfAborted();
	const core = await inspect(definition, env);
	if (!core.supported) fail('SIL1503', core.problem);
	if (core.problem) fail('SIL1502', core.problem, recoveryHint);
	return { definition, core };
}

export async function installCore(requested, { offline = false, signal, json = false, environment = process.env } = {}) {
	const env = coreEnvironment(environment);
	let { definition, core } = await requestedCore(requested, env, signal);
	const reused = core.installed || core.cached === true;
	if (!reused && offline) fail('SIL1501', 'The ' + core.name + ' core is unavailable offline. Missing ' + core.missing.join(', ') + '.', installHint(core.id));
	try {
		signal?.throwIfAborted();
		if (supportsTeensyTools(definition)) {
			const tools = await ensureTeensyTools({ setup: !reused, environment: env, signal });
			const versions = await verifyTeensyTools(tools, { signal });
			if (core.disabled) await enableCore(tools.paths, env, core.id, signal);
			const active = await inspect(definition, env);
			if (!active.installed) throw new Error(active.problem ?? 'Teensy core activation failed.');
			return { ...active, reused, versions, ...(core.disabled && { activated: true }) };
		}
		const paths = toolchainPaths({ environment: env });
		const fresh = !reused && freshCompilers(paths);
		if (!reused) {
			if (!json) console.log('Installing ' + core.name + ' tools in', core.directory);
			// The existing provisioner owns the OS lock, archive checks and
			// download cache. Isolate its stdout from the launcher's protocol.
			const args = [join(import.meta.dirname, 'setup-esp.mjs'), '--install'];
			if (definition !== defaultFirmwareCore) args.push('--chip=' + definition.id);
			await run(process.execPath, args, env, { signal, capture: json });
			core = await inspect(definition, env);
			if (!core.installed && !core.cached) throw new Error(core.problem || 'Missing ' + core.missing.join(', '));
		}
		if (!json) console.log('Checking ' + core.name + ' tool versions and Python dependencies');
		const tools = await ensureEspTools({ core: definition, environment: env });
		const versions = await verifyEspTools(tools, { signal });
		if (fresh) await recordCompilers(paths, env, signal);
		if (core.disabled) {
			await enableCore(paths, env, core.id, signal);
			core = await inspect(definition, env);
			if (!core.installed) throw new Error('Shared toolchain changed during activation. Try again.');
			return { ...core, reused, versions, activated: true };
		}
		return { ...core, reused, versions };
	} catch (error) {
		signal?.throwIfAborted();
		fail('SIL1502', 'Could not ' + (reused ? 'verify' : 'install') + ' the ' + core.name + ' core. ' + error.message,
			supportsTeensyTools(definition) ? 'Check your PJRC toolchain and available space. ' + installHint(core.id) :
			reused ? recoveryHint : 'Check Python, Git and tar on PATH and the available disk space. ' + installHint(core.id));
	}
}

export async function updateCore(requested, options = {}) {
	const { signal, environment, yes } = options;
	const core = yes === true ? await installCore(requested, options) :
		(await requestedCore(requested, coreEnvironment(environment), signal)).core;
	const action = core.activated ? 'Enabled' : core.reused ? 'Verified' : 'Installed';
	const pin = core.name + ' ' + core.version + ' in ' + core.directory;
	return { ...core, action: 'update', dryRun: yes !== true, changed: yes === true && (!core.reused || core.activated === true),
		message: yes === true ? action + ' ' + pin + '.' :
			'Would ' + (core.installed ? 'verify' : 'install') + ' the engine pin ' + pin + '. Repeat with --yes to proceed.' };
}

export async function removeCore(requested, { yes, signal, environment } = {}) {
	const env = coreEnvironment(environment);
	const { definition, core } = await requestedCore(requested, env, signal);
	try {
		if (!core.installed) return { ...core, action: 'remove', dryRun: yes !== true, changed: false,
			bytes: 0, directories: [], message: core.name + ' is not installed.' };
		if (supportsTeensyTools(definition)) {
			if (yes === true) await disableCore(teensyPaths(env), env, core.id, signal);
			return { ...core, action: 'remove', dryRun: yes !== true, changed: yes === true, installed: yes !== true,
				bytes: 0, directories: [], message: (yes === true ? 'Disabled ' : 'Would disable ') + core.name +
					'. Cached PJRC tools are retained for offline use.' + (yes === true ? '' : ' Repeat with --yes to proceed.') };
		}
		// Re-probe siblings under the same lock that protects physical removal.
		const siblings = async () => {
			const others = managedCores.filter(item => item.id !== core.id && item.toolchain === definition.toolchain);
			const states = await Promise.all(others.map(item => inspect(item, env)));
			const problem = states.find(item => item.problem);
			if (problem) throw new Error(problem.problem);
			return states.filter(item => item.installed).map(item => item.id);
		};
		const report = await removeCompilers(toolchainPaths({ environment: env }), env,
			{ yes: yes === true, signal, id: core.id, siblings });
		return { ...core, ...report, action: 'remove', dryRun: yes !== true, installed: !report.changed && core.installed };
	} catch (error) {
		signal?.throwIfAborted();
		fail('SIL1506', 'Cannot remove the shared ' + core.name + ' core. ' + error.message, recoveryHint);
	}
}

export async function cleanCache({ yes, signal, environment } = {}) {
	signal?.throwIfAborted();
	if (!supported) fail('SIL1503', 'The preview toolchain requires Windows x64.');
	const env = coreEnvironment(environment);
	try {
		const paths = toolchainPaths({ environment: env });
		checkLocation(paths);
		return await cleanDownloads(paths, env, { yes: yes === true, signal });
	} catch (error) {
		signal?.throwIfAborted();
		fail('SIL1507', 'Cannot clean ESP toolchain downloads. ' + error.message, recoveryHint);
	}
}

// Check only absolute search paths, as the launcher does. These are setup
// prerequisites, separate from the installed tools used for a device build.
function setupPrograms(environment) {
	const search = Object.entries(environment).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
	const folders = search.split(delimiter).filter(isAbsolute);
	const present = file => statSync(file, { throwIfNoEntry: false })?.isFile();
	const find = name => folders.map(dir => join(dir, name + '.exe')).find(present);
	const python = environment.UVM_PYTHON ?? find('python');
	return { python: python && isAbsolute(python) && present(python) ? python : null,
		git: find('git') ?? null, tar: find('tar') ?? null };
}

export async function deviceReadiness({ chip = defaultFirmwareCore.id, signal, environment } = {}) {
	signal?.throwIfAborted();
	const env = coreEnvironment(environment);
	const definition = managedCores.find(item => item.id === chip);
	if (!definition) fail('SIL1503', 'No chip core for ' + chip + '.', 'Run silicts core list.');
	const core = await inspect(definition, env);
	if (core.problem) return { core, ready: false, message: core.problem, hint: supported ? recoveryHint : undefined };
	const setup = setupPrograms(env);
	if (supportsTeensyTools(definition)) {
		delete setup.git;
		if (!core.installed) return { core, setup, ready: false, message: core.name + ' core missing ' + core.missing.join(', ') + '.',
			hint: installHint(core.id) };
		try {
			const tools = await ensureTeensyTools({ environment: env, readOnly: true, signal });
			const versions = await verifyTeensyTools(tools, { signal });
			return { core, setup, versions, ready: true, message: 'Verified ' + core.name + ' SDK and ARM GCC in ' + core.directory + '.' };
		} catch (error) {
			signal?.throwIfAborted();
			return { core, setup, ready: false, message: core.name + ' verification failed. ' + error.message, hint: installHint(core.id) };
		}
	}
	if (!core.installed) {
		const missing = Object.keys(setup).filter(name => !setup[name]);
		return { core, setup, ready: false, message: core.name + ' core missing ' + core.missing.join(', ') + '.',
			hint: (missing.length ? 'First make ' + missing.join(', ') + ' available for setup. ' : '') + installHint(core.id) };
	}
	try {
		const tools = await ensureEspTools({ core: definition, environment: env, readOnly: true });
		const versions = await verifyEspTools(tools, { signal });
		return { core, setup, versions, ready: true,
			message: 'Verified ' + core.name + ' ' + core.version + ' tools and Python dependencies in ' + core.directory + '.' };
	} catch (error) {
		signal?.throwIfAborted();
		return { core, setup, ready: false, message: core.name + ' verification failed. ' + error.message, hint: recoveryHint };
	}
}
