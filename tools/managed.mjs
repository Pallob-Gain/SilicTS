// SilicTS local engine adapter. Project license not selected.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { changeTarget, checkLock, engineRoot, fail, hostPrograms, inspectBundle, outputFolder, projectFolder, selectEngine } from './managed-project.mjs';

const request = JSON.parse(fs.readFileSync(0, 'utf8'));
const { mode, requestId, manager, args, cwd } = request;
const json = args.includes('--json');
const controller = new AbortController();
const { signal } = controller;
process.on('SIGINT', () => controller.abort());
const result = { protocolVersion: 1, requestId, status: 'ok', command: 'launcher', manager,
	mode, engineRoot, diagnostics: [] };

function options() {
	const rest = args.filter(a => a !== '--json' && a !== '--offline');
	const command = result.command = rest[0] === '--version' ? 'version' : rest[0] ?? 'help';
	if (['self', 'update', 'uninstall'].includes(command)) return {};
	if (command === 'registry') return { registry: rest.slice(1) };
	if (['bind', 'add', 'library', 'remove'].includes(command)) {
		return { libraries: rest, shared: rest.includes('--global') || rest.includes('-g') };
	}
	if (command === 'core' || command === 'cache') {
		const [, action, ...params] = rest;
		const yes = params.at(-1) === '--yes';
		if (yes) params.pop();
		if (command === 'cache') {
			if (action === 'clean' && !params.length) return { yes };
			fail('SIL1005', 'Use silicts cache clean [--yes].');
		}
		if (action === 'list' && !params.length && !yes) return { list: true };
		if (['install', 'update', 'remove'].includes(action) && params.length === 1 && !params[0].startsWith('-') && !(action === 'install' && yes))
			return { action, chip: params[0], yes };
		fail('SIL1005', 'Use silicts core list, install, update or remove.');
	}
	const allowed = {
		build: ['entry'], upload: ['entry', 'port', 'dry-run'], monitor: ['port', 'baud', 'duration-ms'],
		new: ['template', 'target', 'pin'], init: ['template', 'target', 'pin'], targets: ['all'], target: [], doctor: ['device'], version: [],
		restore: ['locked', 'yes'], check: ['target', 'entry'], sim: ['target', 'entry', 'smoke', 'headless', 'click', 'simulator'],
	};
	if (!Object.hasOwn(allowed, command)) fail('SIL1005', 'Unknown command ' + command, 'Run silicts --help.');
	const flags = {};
	for (let i = 1; i < rest.length; ++i) {
		const token = rest[i];
		if (!token.startsWith('-') && ['new', 'init'].includes(command) && !flags.folder) {
			flags.folder = token;
			continue;
		}
		if (!token.startsWith('-') && command === 'target' && !Object.hasOwn(flags, 'board')) {
			flags.board = token;
			continue;
		}
		const key = token.slice(2);
		if (!token.startsWith('--') || !allowed[command].includes(key) || Object.hasOwn(flags, key))
			fail('SIL1005', 'Unexpected argument ' + token + ' for ' + command, 'Run silicts --help.');
		if (['locked', 'yes', 'headless', 'smoke', 'dry-run', 'device', 'all'].includes(key)) flags[key] = true;
		else {
			const value = rest[++i];
			if (!value || value.startsWith('-')) fail('SIL1005', 'Missing value for ' + token);
			flags[key] = value;
		}
	}
	if (command === 'new' && !flags.folder) fail('SIL1005', 'Choose a project folder.', 'Run silicts new my-project.');
	if (command === 'target' && !flags.board) fail('SIL1005', 'Choose a board ID.', 'Run silicts targets.');
	if (['upload', 'monitor'].includes(command) && !flags.port) fail('SIL1005', 'Choose a serial port with --port.');
	if (flags.headless && flags.smoke) fail('SIL1005', 'Choose --headless or --smoke.');
	if (flags.simulator !== undefined) {
		if (flags.headless) fail('SIL1005', '--simulator requires a graphical simulation. Remove --headless.');
		const file = flags.simulator;
		// Reject drive-relative paths such as \bin\app.exe on Windows.
		if (!path.isAbsolute(file) || (process.platform === 'win32' && path.parse(file).root.length === 1))
			fail('SIL1005', 'Supply an absolute path to --simulator.');
		try {
			const exe = fs.realpathSync(file);
			if (!fs.statSync(exe).isFile() || (process.platform === 'win32' && path.extname(exe).toLowerCase() !== '.exe'))
				throw new Error();
			fs.accessSync(exe, fs.constants.X_OK);
			flags.simulator = exe;
		} catch {
			fail('SIL1005', 'Choose an existing executable file for --simulator. Check ' + file);
		}
	}
	if (flags.click !== undefined) {
		if (!flags.headless || !/^\d+$/.test(flags.click) || Number(flags.click) > 4095)
			fail('SIL1005', 'Use --headless --click with a widget ID from 0 to 4095.');
		flags.click = Number(flags.click);
	}
	return flags;
}

const relative = file => path.relative(result.projectRoot, file).replaceAll('\\', '/');
function diagnostic(d, severity) {
	const detail = { severity, code: d.code ?? 'SIL1200', message: d.message || String(d.messageText) };
	if (typeof d.file === 'string') {
		detail.file = relative(d.file);
		if (d.line && d.column) {
			const start = { line: d.line - 1, character: d.column - 1 };
			detail.range = { start, end: start };
		}
	} else if (d.file) {
		detail.file = relative(d.file.fileName);
		const at = offset => d.file.getLineAndCharacterOfPosition(offset);
		if (d.start !== undefined) detail.range = { start: at(d.start), end: at(d.start + (d.length || 0)) };
	}
	return detail;
}

let registered = Object.create(null);
async function readRegistry(root, restore = false) {
	if (!fs.lstatSync(path.join(root, 'silicts.registry.lock.json'), { throwIfNoEntry: false })) return;
	const { registryCommand, projectBoards } = await import('./managed-community.mjs');
	if (restore) await registryCommand(['restore'], { project: root, offline: args.includes('--offline'), signal });
	registered = projectBoards(root);
}

async function validateTarget(target) {
	if (Object.hasOwn(registered, target)) return target;
	const { BOARD_PROFILES, BOARD_REFERENCES } = await import('../hardware/catalog.mjs');
	if (!Object.hasOwn(BOARD_PROFILES, target) && Object.hasOwn(BOARD_REFERENCES, target))
		fail('SIL1106', 'Board ' + target + ' is reference only. ' + BOARD_REFERENCES[target].referenceReasons.join(' '),
			'Run silicts targets to choose a buildable board.');
	if (!Object.hasOwn(BOARD_PROFILES, target))
		fail('SIL1106', 'Unknown preview target ' + target, 'Choose one of ' + Object.keys(BOARD_PROFILES).join(', '));
	return target;
}

async function run() {
	const flags = options();
	const { command } = result;
	const engine = result.engine = selectEngine(request);
	const offline = args.includes('--offline');
	const maintenance = ['self', 'update', 'uninstall'].includes(command);
	if (maintenance && mode !== 'preview') fail('SIL1005', 'Run maintenance from the installed Windows CLI.');
	if (mode === 'preview' && (maintenance || (manager && process.env.SILICTS_EXACT_ENGINE !== '1'))) {
		const { manageRelease } = await import('./managed-releases.mjs');
		result.toolchain = await manageRelease(request, engine, { signal,
			onProgress: message => { if (!json) console.error(message); } });
		if (result.toolchain?.forwarded) process.exitCode = result.toolchain.code;
		if (result.toolchain) return;
	}
	if (command === 'version') {
		result.capabilities = { simulatorPath: true };
		return;
	}
	if (command === 'doctor' && mode === 'preview') result.installation = await inspectBundle();
	async function checkDevice(target) {
		if (!flags.device) return;
		const { deviceReadiness } = await import('./managed-core.mjs');
		const board = target && (registered[target]?.board ?? (await import('../hardware/catalog.mjs')).BOARD_PROFILES[target]);
		result.device = await deviceReadiness({ chip: board?.chip === 'desktop' ? undefined : board?.chip, signal });
		if (!result.device.ready) fail('SIL1503', result.device.message, result.device.hint);
	}
	if (flags.registry?.[0] === 'search') {
		const { registryCommand } = await import('./managed-community.mjs');
		result.packages = await registryCommand(flags.registry);
		return;
	}
	if (command === 'core' || command === 'cache') {
		const { listCores, installCore, updateCore, removeCore, cleanCache } = await import('./managed-core.mjs');
		const config = { offline, signal, json, yes: flags.yes };
		if (mode === 'source' && (flags.yes || command === 'cache' || flags.action === 'remove' || flags.action === 'update'))
			fail('SIL1005', 'Run maintenance from the installed Windows CLI.');
		if (command === 'cache') result.cache = await cleanCache(config);
		else if (flags.list) result.cores = await listCores();
		else if (flags.action === 'install') result.core = await installCore(flags.chip, config);
		else if (flags.action === 'update') result.core = await updateCore(flags.chip, config);
		else result.core = await removeCore(flags.chip, config);
		return;
	}
	if (command === 'targets') {
		const { listTargets, BOARD_PROFILES, CHIP_PROFILES } = await import('../hardware/catalog.mjs');
		if (request.project) await readRegistry(projectFolder(path.dirname(request.project), mode));
		result.targets = listTargets({ all: flags.all, registered });
		if (json) {
			const { starterPins } = await import('./starter.mjs');
			const { firmwareCores } = await import('../hardware/cores.mjs');
			result.chips = firmwareCores.map(({ id, name }) => ({ id, name, cpuFrequenciesMHz: CHIP_PROFILES[id]?.cpuFrequenciesMHz }));
			for (const target of result.targets) {
				if (!target.referenceOnly && !Object.hasOwn(registered, target.id))
					target.starterPins = starterPins(BOARD_PROFILES[target.id]);
			}
		}
		return;
	}
	async function libraries(root, args) {
		const { manageLibraries, librarySummary } = await import('./managed-libraries.mjs');
		const report = await manageLibraries(args, root, { offline: request.args.includes('--offline'), engine: command === 'restore' ? engine : undefined });
		if (command === 'restore' && !report.libraries.length) return;
		result.native = report;
		if (!json) console.log(librarySummary(report));
	}
	if (flags.libraries && mode === 'source')
		fail('SIL1005', 'Source comparisons never change library settings.', 'Use the standalone launcher or the checkout library commands.');
	if (flags.shared) {
		const directory = request.explicit && request.project ? path.dirname(request.project) : cwd;
		return libraries(directory, flags.libraries);
	}
	if (mode === 'source' && ['new', 'init', 'restore', 'target'].includes(command))
		fail('SIL1005', 'Source comparisons never change the project lock.', 'Use the portable preview to create, restore or retarget an app.');
	if (command === 'new' || command === 'init') {
		if (request.explicit) fail('SIL1005', 'Pass the new folder directly instead of --project.');
		const root = result.projectRoot = projectFolder(path.resolve(cwd, flags.folder || '.'), mode);
		const target = result.target = await validateTarget(flags.target || 'desktop');
		const { createStarter } = await import('./starter.mjs');
		await createStarter(root, { engineRoot, target, template: flags.template, pin: flags.pin });
		result.lock = checkLock({ root, target }, engine, true);
		return;
	}
	if (!request.project) {
		if (command === 'doctor') return checkDevice(result.target);
		fail('SIL1107', 'No silicts.json found in this folder or its parents.', 'Run silicts new my-project or pass --project <folder>.');
	}
	const root = result.projectRoot = projectFolder(path.dirname(request.project), mode);
	if (command === 'target' && path.relative(path.dirname(request.project), root))
		fail('SIL1111', 'Select the project directory directly instead of using a linked path.');
	const { readProject, listWorkspaceMembers } = await import('../compiler/numeric-config.mjs');
	const project = readProject(path.join(root, 'silicts.json'), { explicit: true, root });
	if (project.diagnostics.length) throw Object.assign(new Error('Invalid silicts.json'), { diagnostics: project.diagnostics });
	result.project = { kind: project.kind, name: project.name };
	if (project.kind === 'workspace') {
		result.members = listWorkspaceMembers(project).map(relative);
		if (command === 'doctor') return checkDevice(result.target);
		fail('SIL1108', 'Choose a workspace member.', 'Use --project with one of ' + result.members.join(', '));
	}
	if (project.kind !== 'app') fail('SIL1108', 'Expected a schema v1 application in silicts.json.');
	if (flags.registry) {
		if (mode === 'source' && !['verify', 'list'].includes(flags.registry[0])) fail('SIL1005', 'Use the installed CLI to change registry pins.');
		const { registryCommand } = await import('./managed-community.mjs');
		result.packages = await registryCommand(flags.registry, { project: root, offline, signal });
		return;
	}
	await readRegistry(root, command === 'restore');
	const native = Object.keys(project.dependencies).length > 0;
	if (Object.values(project.dependencies).some(spec => typeof spec === 'string'))
		fail('SIL1109', 'This preview supports native library specifications only.');
	result.target = await validateTarget(project.target);
	if (command === 'target') {
		const target = await validateTarget(flags.board);
		result.lock = await changeTarget(project, engine, target);
		result.previousTarget = project.target;
		result.target = target;
		return;
	}
	if (mode === 'preview') result.lock = checkLock(project, engine, command === 'restore' && !flags.locked, command === 'restore');
	else result.lock = 'source-override';
	if (command === 'doctor') return checkDevice(result.target);
	if (flags.libraries || command === 'restore') {
		if (flags.libraries) {
			await libraries(root, flags.libraries);
			if (result.native.action === 'list') return;
		} else {
			await libraries(root, flags.locked ? ['restore', '--locked'] : ['restore']);
		}
		const { prepareEditor } = await import('./starter.mjs');
		await prepareEditor(root, { engineRoot, entries: project.entries });
		return;
	}
	if (['build', 'upload', 'monitor'].includes(command)) {
		const { selectCore, deviceEnvironment } = await import('./managed-build.mjs');
		result.core = await selectCore(result.target, registered[result.target]?.board.chip);
		if (command === 'monitor') {
			const { monitorDevice } = await import('./managed-device-io.mjs');
			const { ensureCoreTools } = await import('./managed-core.mjs');
			const { firmwareCore } = await import('../hardware/cores.mjs');
			const tools = await ensureCoreTools(firmwareCore(result.core.id), { environment: deviceEnvironment(mode, true) });
			result.monitor = await monitorDevice({ port: flags.port, baud: flags.baud,
				durationMs: flags['duration-ms'], signal, json, tools });
			return;
		}
	}
	const { appBuildInputs } = await import('../compiler/project-identity.mjs');
	const { entry, publicDir } = appBuildInputs(project, flags.entry) ?? {};
	if (!entry)
		fail('SIL1110', 'Select a declared entry.', 'Use --entry with one of ' + project.entries.map(relative).join(', '));
	result.entry = relative(entry);
	if (flags.target) result.target = await validateTarget(flags.target);
	const { target } = result;
	process.chdir(root);
	const { projectDirectory } = await import('../compiler/libraries.mjs');
	if (mode === 'preview' && fs.existsSync(path.join(projectDirectory(entry, root), 'uvm.lock.json')))
		fail('SIL1109', 'This preview cannot resolve a legacy uvm.lock.json.', 'Use the checkout CLI for native libraries.');
	const { compileFileArtifact } = await import('../compiler/index.mjs');
	const { publishArtifact } = await import('./managed-artifacts.mjs');
	const { verifyPackage, runSimulation } = await import('./managed-sim.mjs');
	const artifact = compileFileArtifact(entry, { target: registered[target]?.file ?? target, assets: project.assets, publicDir, projectRoot: root,
		libraryRoot: mode === 'preview' ? root : undefined, sdkDirectory: path.join(engineRoot, 'sdk') });
	result.diagnostics.push(...artifact.warnings.map(d => diagnostic(d, 'warning')));
	const device = { project, engine, core: result.core, entry: result.entry, mode, offline, signal, json };
	if (command === 'upload' || command === 'build')
		device.packageSha256 = createHash('sha256').update(artifact.binary).digest('hex');
	if (command === 'upload') {
		const { uploadBuild } = await import('./managed-build.mjs');
		result.upload = await uploadBuild({ ...device, port: flags.port, dryRun: !!flags['dry-run'] });
		return;
	}
	// Keep the matching verifier even when a prebuilt GUI replaces the debug simulator.
	const hosts = await hostPrograms(mode, command === 'sim' && !flags.headless && !flags.simulator, signal);
	const outputDir = outputFolder(project, engine, target, result.entry);
	const packageFile = path.join(outputDir, 'app.uvm');
	await publishArtifact(packageFile, artifact);
	const host = { ...hosts, projectRoot: root, engineRoot, mode, packageFile, outputDir, signal, json };
	const libraryRoot = projectDirectory(entry, mode === 'preview' ? root : undefined);
	if (mode === 'preview' && !native) host.signatures = path.join(engineRoot, 'bin/sdk-signatures.tsv');
	else {
		const { writeNativeMetadata } = await import('./native-host.mjs');
		const metadata = writeNativeMetadata(libraryRoot, path.join(outputDir, 'metadata'));
		if (native && metadata.projectError) throw metadata.projectError;
		host.signatures = metadata.registry;
	}
	const verified = await verifyPackage(host);
	if (verified.target !== target) fail('SIL1201', 'The verified package targets a different board.');
	result.artifacts = { packageFile, bytes: artifact.binary.length, ...verified };
	if (command === 'build') {
		const { buildDevice } = await import('./managed-build.mjs');
		result.firmware = await buildDevice({ ...device, packageFile });
		return;
	}
	if (command !== 'sim') return;
	if (!verified.imports) result.simulation = await runSimulation({ ...host, ...flags });
	else if (mode === 'source' || verified.imports.some(name => !name.startsWith('native.silicts-'))) {
		const { buildHostNatives } = await import('./native-host.mjs');
		const compiled = await buildHostNatives(libraryRoot, { usedImports: verified.imports, quiet: true,
			cacheRoot: path.join(outputDir, 'native-host') });
		result.simulation = await runSimulation({ ...host, ...flags, registry: compiled.registry });
	} else {
		const { withBundledRegistry } = await import('./managed-registry.mjs');
		result.simulation = await withBundledRegistry(engineRoot, outputDir, verified.imports,
			registry => runSimulation({ ...host, ...flags, registry }));
	}
}

function print() {
	if (result.toolchain?.forwarded) return;
	if (json) return console.log(JSON.stringify(result));
	const { engine, projectRoot, command, artifacts, simulation } = result;
	if (mode === 'source') console.log('SOURCE', engineRoot, engine?.revision || '', engine?.dirty ? '(modified)' : '');
	for (const d of result.diagnostics) {
		const at = d.range?.start;
		const location = (d.file || '') + (at ? ':' + (at.line + 1) + ':' + (at.character + 1) : '');
		console.error([location, d.severity, d.code, d.message].filter(Boolean).join(' '));
		if (d.hint) console.error(d.hint);
	}
	if (result.status !== 'ok') return;
	if (result.device) console.log(result.device.message);
	const change = result.toolchain || result.cache || (result.core?.action && result.core);
	if (change) {
		if (change.installed instanceof Array) for (const row of change.installed) console.log(row.version, row.exe);
		console.log(change.message);
		if (change.dryRun && args.includes('--check')) console.log('Run silicts update --yes to apply this update.');
		else if (change.dryRun) console.log('Review the proposed change, then repeat the command with --yes to apply it.');
		return;
	}
	if (command === 'registry') {
		for (const p of result.packages) console.log(p.kind, p.id, p.version, p.hint ?? p.description);
		return;
	}
	if (command === 'core') {
		for (const c of result.cores ?? [result.core]) {
			const status = c.installed ? (c.reused ? 'verified' : 'installed') : (c.problem ?? 'available');
			console.log(c.id, c.version, status, c.directory);
		}
		return;
	}
	if (command === 'version' || command === 'doctor') {
		console.log('SilicTS', request.managerVersion, '· engine', engine.version, '· UVM' + engine.packageVersion, '· ABI', engine.aotAbiVersion);
		if (result.installation) console.log('Verified', result.installation.files, 'files in', path.dirname(engineRoot));
		if (result.members) console.log('Workspace members', ...result.members);
	}
	if (command === 'targets') {
		for (const board of result.targets) console.log(board.id, '(' + board.chip + ')', board.name +
			(board.referenceOnly ? ' [reference only] ' + board.referenceReasons.join(' ') : ''));
		return;
	}
	if (command === 'target') {
		console.log(projectRoot, result.previousTarget, '->', result.target, '· Project lock', result.lock);
		return;
	}
	if (projectRoot) console.log(projectRoot, result.target || '', result.entry || '');
	if (['new', 'init'].includes(command)) console.log('Try silicts sim --project "' + projectRoot + '"');
	if (command === 'restore') console.log('Editor files ready. Project lock', result.lock);
	if (artifacts) console.log('Verified', artifacts.packageFile, '(' + artifacts.bytes + ' bytes)');
	if (result.firmware) console.log('Verified firmware', result.firmware.appBin, 'SHA-256', result.firmware.applicationSha256);
	if (simulation && simulation.mode !== 'interactive') console.log(JSON.stringify(simulation, null, 2));
}

try {
	await run();
} catch (error) {
	result.status = signal.aborted ? 'cancelled' : 'error';
	process.exitCode = signal.aborted ? 130 : 1;
	if (error.diagnostics?.length) {
		const { default: ts } = await import('typescript');
		for (const d of error.diagnostics) result.diagnostics.push({ ...diagnostic(d, 'error'),
			message: ts.flattenDiagnosticMessageText(d.messageText, '\n') });
	} else result.diagnostics.push({ severity: 'error', code: error.diagnosticCode || (signal.aborted ? 'SIL1300' : 'SIL1200'),
		message: error.message, hint: error.hint });
}
print();
