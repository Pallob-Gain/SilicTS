// SilicTS standalone ESP32-S3 core management. Project license not selected.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { ensureEspTools, isImported, run, verifyEspTools } from './setup-esp.mjs';
import { ESP_VERSIONS, toolchainId, toolchainPaths } from './toolchain-paths.mjs';
import { checkDirectory, cleanDownloads, freshCompilers, recordCompilers, removeCompilers } from './managed-maintenance.mjs';

const id = 'esp32s3';
const supported = process.platform === 'win32' && process.arch === 'x64';
const installHint = 'Run silicts core install esp32s3 with network access.';
const recoveryHint = 'Check the shared ESP tools or select a separate absolute SILICTS_HOME and retry.';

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
	for (const folder of [paths.packages, paths.envRoot, paths.downloads, paths.build, paths.pip, paths.cargoHome, paths.temp,
		join(paths.packages, 'rust', 'esp'), join(paths.llvm, 'esp-clang'), join(paths.packages, 'esp-idf')]) {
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
async function inspect(environment) {
	const paths = toolchainPaths({ environment });
	const core = { id, name: 'ESP32-S3', version: ESP_VERSIONS.idf, toolchainId, directory: paths.packages, supported, installed: false };
	if (!supported) return { ...core, problem: 'The ESP32-S3 preview core requires Windows x64.' };
	try {
		checkLocation(paths);
		checkIdentity(paths);
		const tools = await ensureEspTools({ environment, readOnly: true });
		const markers = {
			'idf_tools.py': join(tools.idf, 'tools', 'idf_tools.py'),
			'rust-src': join(paths.packages, 'rust', 'esp', 'lib', 'rustlib', 'src', 'rust', 'library', 'Cargo.toml'),
			'esp-rom-elfs': join(tools.env.ESP_ROM_ELF_DIR, 'esp32s3_rev0_rom.elf'),
		};
		const missing = Object.keys(markers).filter(key => !statSync(markers[key], { throwIfNoEntry: false })?.isFile());
		return missing.length ? { ...core, missing } : { ...core, installed: true };
	} catch (error) {
		return error.code === 'ESP_TOOLS_MISSING' ? { ...core, missing: error.missing } : { ...core, problem: error.message };
	}
}

export async function listCores({ environment = process.env } = {}) {
	return [await inspect(coreEnvironment(environment))];
}

async function requestedCore(requested, env, signal) {
	if (requested !== id) fail('SIL1500', 'Unknown chip core ' + requested, 'Run silicts core list.');
	signal?.throwIfAborted();
	const core = await inspect(env);
	if (!supported) fail('SIL1503', core.problem);
	if (core.problem) fail('SIL1502', core.problem, recoveryHint);
	return core;
}

export async function installCore(requested, { offline = false, signal, json = false, environment = process.env } = {}) {
	const env = coreEnvironment(environment);
	let core = await requestedCore(requested, env, signal);
	const reused = core.installed;
	if (!reused && offline) fail('SIL1501', 'The ESP32-S3 core is unavailable offline. Missing ' + core.missing.join(', ') + '.', installHint);
	try {
		signal?.throwIfAborted();
		const paths = toolchainPaths({ environment: env });
		const fresh = !reused && freshCompilers(paths);
		if (!reused) {
			if (!json) console.log('Installing ESP32-S3 tools in', core.directory);
			// The existing provisioner owns the OS lock, archive checks and
			// download cache. Isolate its stdout from the launcher's protocol.
			await run(process.execPath, [join(import.meta.dirname, 'setup-esp.mjs'), '--install'], env, { signal, capture: json });
			core = await inspect(env);
			if (!core.installed) throw new Error(core.problem || 'Missing ' + core.missing.join(', '));
		}
		if (!json) console.log('Checking ESP32-S3 tool versions and Python dependencies');
		const tools = await ensureEspTools({ environment: env });
		const versions = await verifyEspTools(tools, { signal });
		if (fresh) await recordCompilers(paths, env, signal);
		return { ...core, reused, versions };
	} catch (error) {
		signal?.throwIfAborted();
		fail('SIL1502', 'Could not ' + (reused ? 'verify' : 'install') + ' the ESP32-S3 core. ' + error.message,
			reused ? recoveryHint : 'Check Python, Git and tar on PATH and the available disk space. ' + installHint);
	}
}

export async function updateCore(requested, options = {}) {
	const { signal, environment, yes } = options;
	const core = yes === true ? await installCore(requested, options) :
		await requestedCore(requested, coreEnvironment(environment), signal);
	const action = core.reused ? 'Verified' : 'Installed';
	const pin = core.name + ' ' + core.version + ' in ' + core.directory;
	return { ...core, action: 'update', dryRun: yes !== true, changed: yes === true && !core.reused,
		message: yes === true ? action + ' ' + pin + '.' :
			'Would ' + (core.installed ? 'verify' : 'install') + ' the engine pin ' + pin + '. Repeat with --yes to proceed.' };
}

export async function removeCore(requested, { yes, signal, environment } = {}) {
	const env = coreEnvironment(environment);
	const core = await requestedCore(requested, env, signal);
	try {
		const report = await removeCompilers(toolchainPaths({ environment: env }), env, { yes: yes === true, signal });
		return { ...core, ...report, action: 'remove', dryRun: yes !== true, installed: !report.changed && core.installed };
	} catch (error) {
		signal?.throwIfAborted();
		fail('SIL1506', 'Cannot remove the shared ESP32-S3 core. ' + error.message, recoveryHint);
	}
}

export async function cleanCache({ yes, signal, environment } = {}) {
	signal?.throwIfAborted();
	if (!supported) fail('SIL1503', 'The ESP32-S3 preview core requires Windows x64.');
	const env = coreEnvironment(environment);
	try {
		const paths = toolchainPaths({ environment: env });
		checkLocation(paths);
		return await cleanDownloads(paths, env, { yes: yes === true, signal });
	} catch (error) {
		signal?.throwIfAborted();
		fail('SIL1507', 'Cannot clean ESP32-S3 downloads. ' + error.message, recoveryHint);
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

export async function deviceReadiness({ signal, environment } = {}) {
	signal?.throwIfAborted();
	const env = coreEnvironment(environment);
	const core = await inspect(env);
	if (core.problem) return { core, ready: false, message: core.problem, hint: supported ? recoveryHint : undefined };
	const setup = setupPrograms(env);
	if (!core.installed) {
		const missing = Object.keys(setup).filter(name => !setup[name]);
		return { core, setup, ready: false, message: 'ESP32-S3 core missing ' + core.missing.join(', ') + '.',
			hint: (missing.length ? 'First make ' + missing.join(', ') + ' available for setup. ' : '') + installHint };
	}
	try {
		const tools = await ensureEspTools({ environment: env, readOnly: true });
		const versions = await verifyEspTools(tools, { signal });
		return { core, setup, versions, ready: true,
			message: 'Verified ESP32-S3 ' + core.version + ' tools and Python dependencies in ' + core.directory + '.' };
	} catch (error) {
		signal?.throwIfAborted();
		return { core, setup, ready: false, message: 'ESP32-S3 verification failed. ' + error.message, hint: recoveryHint };
	}
}
