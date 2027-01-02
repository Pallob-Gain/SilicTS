// SilicTS managed device builds. Project license not selected.
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineRoot, fail, outputPath } from './managed-project.mjs';
import { firmwareCore } from '../hardware/cores.mjs';
import { coreEnvironment, inspectCore } from './managed-core.mjs';
import { withCoreUse } from './managed-maintenance.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const worker = fileURLToPath(import.meta.url);

export async function selectCore(target, registeredChip) {
	const { BOARD_PROFILES } = await import('../hardware/catalog.mjs');
	const chip = registeredChip ?? BOARD_PROFILES[target]?.chip;
	const core = await inspectCore(chip);
	if (!core || !core.supported)
		fail('SIL1503', core?.problem ?? 'No chip core for ' + target + '.', 'Choose a supported board with silicts target.');
	if (!core.installed)
		fail('SIL1501', core.problem ?? 'The ' + core.name + ' core is missing ' + core.missing.join(', ') + '.', 'Run silicts core install ' + core.id + '.');
	return core;
}

// Keep CMake paths short. A different build configuration, engine location
// or core must never reuse an incompatible CMake cache or flash its image.
export function firmwareFolder(project, engine, entry, core) {
	// Rebinding a native library can change its C++ implementation without
	// changing a single byte of the UVM import table.
	const locks = ['silicts.lock.json', 'uvm.lock.json'].map(name => {
		const file = join(project.root, name);
		return existsSync(file) ? hash(readFileSync(file)) : null;
	});
	const id = hash(JSON.stringify([engineRoot, engine.digest ?? 'source', core.toolchainId, locks,
		core.directory, project.root, project.target, project.build ?? {}, entry]));
	return outputPath(project.root, ['out', 'fw-' + id.slice(0, 16)]);
}

export function deviceEnvironment(mode, offline, environment = process.env) {
	const env = coreEnvironment(environment);
	if (mode === 'preview') {
		// The simulator's private LVGL contains fonts only. IDF needs the
		// complete pinned source tree provisioned by the shared toolchain.
		for (const key of Object.keys(env)) {
			if (/^(UVM_LVGL_SOURCE|CARGO_TARGET_DIR|SILICTS_D7.*)$/i.test(key)) delete env[key];
		}
		env.CARGO_TARGET_DIR = join(engineRoot, 'target');
	}
	if (offline) env.CARGO_NET_OFFLINE = 'true';
	return env;
}

export async function buildDevice({ project, engine, entry, core, packageFile, packageSha256, mode, offline, json, signal }) {
	const directory = firmwareFolder(project, engine, entry, core);
	const input = { coreId: core.id, root: project.root, directory, packageFile, packageSha256, target: project.target,
		settings: project.build ?? {}, offline, bundledEmitter: mode === 'preview' };
	// The checkout builder and IDF tools write inherited stdout. Keep that
	// stream separate from the CLI protocol even for long compiler runs.
	return new Promise((resolve, reject) => {
		signal?.throwIfAborted();
		const child = fork(worker, [], {
			cwd: engineRoot, env: deviceEnvironment(mode, offline), signal, windowsHide: true,
			execArgv: ['--no-global-search-paths', '--no-addons'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
		});
		let result, failure, tail = '';
		for (const stream of [child.stdout, child.stderr]) {
			stream.setEncoding('utf8');
			stream.on('data', chunk => {
				tail = (tail + chunk).slice(-6000);
				if (!json) process.stderr.write(chunk);
			});
		}
		child.on('message', message => { result = message; });
		child.on('error', error => { failure = error; });
		child.on('close', code => {
			if (failure) return reject(failure);
			if (code === 0 && result?.firmware) return resolve(result.firmware);
			const reason = result?.error || 'Firmware builder exited with code ' + code;
			reject(Object.assign(new Error(reason + (json && tail ? '\n' + tail.trim() : '')), { diagnosticCode: 'SIL1504' }));
		});
		child.send(input);
	});
}

async function compile(tools, { root, directory, packageFile, packageSha256, target, offline, bundledEmitter, settings }) {
	const { parseFirmware, buildFirmware } = await import('./firmware.mjs');
	const { verifyFirmware } = await import('./verify-firmware.mjs');
	const { readProject } = await import('../compiler/numeric-config.mjs');
	const current = readProject(join(root, 'silicts.json'), { explicit: true, root });
	if (JSON.stringify(current.build ?? {}) !== JSON.stringify(settings) || current.target !== target)
		throw new Error('Project settings changed. Run silicts build again.');
	const options = parseFirmware([packageFile, '--project', root, '-o', directory, ...(offline ? [] : ['--setup'])]);
	const { manifest, appBin, mergedBin, elf } = await buildFirmware(options, { bundledEmitter, tools });
	const verified = await verifyFirmware(directory, tools);
	if (verified.target !== target || verified.packageSha256 !== packageSha256)
		throw new Error('The firmware does not match the selected board and package. Rebuild the project.');
	return { directory, appBin, mergedBin, elf, target, packageSha256, verified: true,
		mode: manifest.mode, console: manifest.console, sizeReport: manifest.sizeReport,
		applicationSha256: hash(readFileSync(appBin)), mergedSha256: hash(readFileSync(mergedBin)) };
}

if (process.send && process.argv[1] && resolve(process.argv[1]) === worker) {
	process.once('message', async input => {
		try {
			const { ensureEspTools } = await import('./setup-esp.mjs');
			const tools = await ensureEspTools({ core: firmwareCore(input.coreId) });
			process.send({ firmware: await withCoreUse(tools, () => compile(tools, input)) });
		} catch (error) {
			process.exitCode = 1;
			process.send({ error: error.message });
		} finally {
			process.disconnect();
		}
	});
}

export async function uploadBuild({ project, engine, entry, core, mode, packageSha256, port, dryRun, signal, json }) {
	const directory = firmwareFolder(project, engine, entry, core);
	if (!existsSync(join(directory, 'firmware.json')))
		fail('SIL1505', 'No build found for this engine, board, entry and configuration.', 'Run silicts build first.');
	const { uploadDevice } = await import('./managed-device-io.mjs');
	const { ensureEspTools } = await import('./setup-esp.mjs');
	// The verifier resolves the same emitter that produced the image.
	const environment = deviceEnvironment(mode, true);
	if (mode === 'preview') process.env.CARGO_TARGET_DIR = environment.CARGO_TARGET_DIR;
	process.env.SILICTS_TOOLCHAIN = 'managed';
	const tools = await ensureEspTools({ core: firmwareCore(core.id), environment });
	if (!json) console.log('Checking firmware from', engineRoot);
	return withCoreUse(tools, () => uploadDevice({ directory, target: project.target, packageSha256, port, dryRun, signal, json, tools }));
}
