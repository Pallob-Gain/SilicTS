// SilicTS desktop project commands.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const host = require('./host.cjs');
const development = require('./development.cjs');
const preview = require('./preview.cjs');

const portKey = folder => 'uploadPort:' + folder.uri.toString();
const local = folder => folder?.uri.scheme === 'file';

// Recognize an app using its saved manifest only. The CLI checks the full
// configuration, dependencies and selected hardware when an action runs.
async function readApp(uri) {
	const text = await fs.readFile(path.join(uri.fsPath, 'silicts.json'), 'utf8');
	const app = JSON.parse(text.replace(/^\uFEFF/, ''));
	const present = value => typeof value === 'string' && value.trim().length > 0;
	if (app?.kind !== 'app' || app.schemaVersion !== 1 || !present(app.name) || !present(app.target)
		|| !Array.isArray(app.entries) || !app.entries.length || !app.entries.every(present))
		throw new Error('Open a SilicTS app with a valid name, target and entries in silicts.json.');
	return app;
}

function validateName(name) {
	if (!name || name !== name.trim() || /[<>:"/\\|?*\x00-\x1f]|\.$/.test(name)
		|| /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name))
		return 'Enter a project name, without a directory path.';
}

function register(vscode, context, cli = host) {
	const { commands, window, workspace } = vscode;
	const state = context.workspaceState;
	const selected = () => context.globalState.get('manager');
	const paths = () => development.paths(workspace);
	const insights = require('./insights.cjs').register(vscode, context, {
		selected: () => paths().sourcePath || selected(), cli,
		resolveProject: async root => {
			const { sourcePath } = paths();
			return sourcePath
				? { exe: await development.sourceManager(sourcePath, selected()), prefix: ['--from-source', sourcePath] }
				: { exe: await tools.forProject(root, { prompt: false }) };
		},
	});
	const offline = () => workspace.getConfiguration('silicts').get('offline', false);
	const items = {};
	const idle = {};
	const running = new Set(vscode.tasks.taskExecutions.filter(isDeviceTask));
	for (const [key, command, tooltip, icon, label] of [
		['setup', 'setup', 'Install SilicTS from GitHub Releases or select an existing installation', 'tools', 'Set Up SilicTS'],
		['chip', 'selectChip', 'Choose a chip and compatible board'],
		['board', 'selectBoard', 'Change this project’s board'],
		['port', 'selectPort', 'Choose the upload port on this computer'],
		['build', 'build', 'Build and verify firmware for the selected board', 'tools', 'Build'],
		['buildFlags', 'buildFlags', 'Configure build flags in silicts.json', 'chevron-down', 'Build Flags'],
		['upload', 'upload', 'Upload the last verified firmware to the selected port', 'arrow-up', 'Upload'],
		['sim', 'sim', 'Run the desktop simulator', 'play', 'Simulate'],
		['monitor', 'monitor', 'Open the serial monitor on the selected port', 'terminal', 'Monitor'],
	]) {
		const item = items[key] = window.createStatusBarItem('silicts.' + key, vscode.StatusBarAlignment.Left, 44 - Object.keys(items).length);
		item.name = 'SilicTS ' + (label || key);
		if (icon) item.text = '$(' + icon + ')' + (key === 'buildFlags' ? '' : ' ' + label);
		item.command = 'silicts.' + command;
		item.tooltip = tooltip;
		if (key === 'build' || key === 'upload') idle[key] = { command: item.command, text: item.text, tooltip };
		context.subscriptions.push(item);
	}

	function folder() {
		const active = window.activeTextEditor?.document.uri;
		const folders = workspace.workspaceFolders || [];
		return (active && workspace.getWorkspaceFolder(active)) || (folders.length === 1 ? folders[0] : undefined);
	}

	// Stop at the closest manifest, even when it is invalid or belongs to a
	// different project kind. Never send a nested app's actions to its parent.
	async function application(scope) {
		const active = window.activeTextEditor?.document.uri;
		const root = scope.uri.fsPath;
		let dir = active?.scheme === 'file' && workspace.getWorkspaceFolder(active)?.uri.fsPath === root
			? path.dirname(active.fsPath) : root;
		for (;;) {
			const nested = path.relative(root, dir) !== '';
			const uri = nested ? vscode.Uri.file(dir) : scope.uri;
			try {
				const app = await readApp(uri);
				return { scope, uri, name: nested ? path.basename(dir) : scope.name, target: app.target };
			} catch (error) {
				if (!nested || error.code !== 'ENOENT' || path.dirname(dir) === dir) throw error;
				dir = path.dirname(dir);
			}
		}
	}

	async function project() {
		const scope = folder() || await window.showWorkspaceFolderPick({ placeHolder: 'Choose a SilicTS application' });
		if (!scope && workspace.workspaceFolders?.length) return;
		if (!local(scope)) throw new Error('Open the local folder containing the application’s silicts.json.');
		return application(scope);
	}

	// Track the exact VS Code execution. Several apps can build at once and
	// the active editor can change while a device task is running.
	function isDeviceTask(execution) {
		const def = execution.task.definition;
		return def.type === 'silicts' && (def.action === 'build' || def.action === 'upload') && !!def.project;
	}

	function activeTask(action, current) {
		for (const execution of running) {
			const def = execution.task.definition;
			if (def.action === action && def.project === current.uri.toString()) return execution;
		}
	}

	function deviceButton(action, label, current, desktop) {
		const item = items[action];
		const busy = activeTask(action, current);
		Object.assign(item, busy ? {
			text: '$(debug-stop) Cancel ' + label, command: 'silicts.cancel' + label,
			tooltip: 'Cancel ' + action + ' for ' + current.name,
		} : idle[action]);
		if (busy || !desktop) item.show();
		else item.hide();
	}

	async function cancel(action) {
		const current = await project();
		if (!current) return;
		const execution = activeTask(action, current);
		if (!execution) return;
		if (action === 'upload') {
			const yes = await window.showWarningMessage('Cancel the upload for ' + current.name + '?', {
				modal: true, detail: 'Interrupting a flash may leave the board unable to boot. Upload the firmware again to recover.',
			}, 'Cancel Upload');
			if (yes !== 'Cancel Upload') return;
		}
		if (running.has(execution)) execution.terminate();
	}

	async function buildFlags() {
		const current = await project();
		if (!current) return;
		const profile = profiles.get(chips.get(current.target)) ?? await insights.boardChip?.(current.target);
		await require('./build-settings.cjs').configureBuild(vscode, current.uri, profile?.cpuFrequenciesMHz);
	}

	let generation = 0;
	const chips = new Map(context.globalState.get('boardChips') || []);
	const profiles = new Map(context.globalState.get('chipProfiles') || []);
	const chipLabel = id => id === 'desktop' ? 'Desktop simulator' : profiles.get(id)?.name || id;
	async function refresh() {
		const turn = ++generation;
		const scope = folder();
		let current;
		if (local(scope) && workspace.isTrusted && !vscode.env.remoteName)
			current = await application(scope).catch(() => undefined);
		if (turn !== generation) return;
		if (!current) {
			for (const item of Object.values(items)) item.hide();
			return;
		}

		const chip = chips.get(current.target);
		const desktop = chip === 'desktop' || current.target === 'desktop';
		items.chip.text = '$(circuit-board) ' + (chip ? chipLabel(chip) : 'Chip');
		items.board.text = '$(device-desktop) ' + current.target;
		items.port.text = '$(plug) ' + (state.get(portKey(current)) || 'Upload port');
		if (selected()) items.setup.hide();
		else items.setup.show();
		items.chip.show();
		items.board.show();
		const { simulatorPath, sourcePath } = paths();
		items.sim.tooltip = ['Run the desktop simulator', simulatorPath, sourcePath && 'Checkout: ' + sourcePath].filter(Boolean).join('\n');
		items.sim.show();
		deviceButton('build', 'Build', current, desktop);
		deviceButton('upload', 'Upload', current, desktop);
		if (sourcePath) {
			for (const key of ['build', 'upload'])
				if (items[key].command === idle[key].command) items[key].tooltip += '\nCheckout: ' + sourcePath;
		}
		items.buildFlags.text = desktop ? '$(settings-gear) Build Flags' : '$(chevron-down)';
		items.buildFlags.show();
		for (const item of [items.port, items.monitor]) {
			if (desktop) item.hide();
			else item.show();
		}
	}

	async function catalog(exe, current, prefix = []) {
		const locked = current && await fs.stat(path.join(current.uri.fsPath, 'silicts.registry.lock.json'))
			.then(file => file.isFile(), error => { if (error.code !== 'ENOENT') throw error; });
		const { targets, chips: metadata } = await cli.run(exe, [...prefix, 'targets', ...(locked ? ['--project', current.uri.fsPath] : [])]);
		if (!Array.isArray(targets) || !targets.length) throw new Error('The selected installation has no board definitions.');
		chips.clear();
		profiles.clear();
		for (const chip of metadata ?? []) profiles.set(chip.id, chip);
		for (const board of targets) chips.set(board.id, board.chip);
		return targets;
	}

	async function install() {
		const [source] = await window.showOpenDialog({
			title: 'Select a trusted, unpacked SilicTS preview', canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
		}) || [];
		if (!source || source.scheme !== 'file') return;
		const programs = path.join(process.env.LOCALAPPDATA, 'Programs');
		const info = await preview.inspectPreview(source.fsPath, programs);
		const confirm = await window.showWarningMessage('Install and run this unsigned local SilicTS preview?', {
			modal: true, detail: 'Only continue with a build you trust. Checksums verify file contents, not the publisher.\n\n' +
				source.fsPath + '\nVersion ' + info.version + ' · ' + Math.ceil(info.bytes / 1048576) + ' MiB\n' + info.destination,
		}, 'Install Local Preview');
		if (!confirm) return;
		return window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking and installing SilicTS' },
			() => preview.installPreview(source.fsPath, programs, info.digest));
	}

	async function setup() {
		const before = selected();
		const found = await cli.findManagers(process.env.PATH || '', before);
		const installed = await tools.installedReleases().catch(error => {
			void window.showWarningMessage('Could not list installed SilicTS releases. ' + error.message);
			return [];
		});
		const releaseFor = file => installed.find(item => !path.relative(item.exe, file));
		const options = found.filter(file => !releaseFor(file)).map(file => ({ label: 'Use ' + file, file }));
		options.push({ label: 'Locate SilicTS…', description: 'Choose an existing ' + cli.launcher });
		if (process.platform === 'win32' && process.arch === 'x64' && process.env.LOCALAPPDATA)
			options.push({ label: 'Install Local Preview…', description: 'Copy a trusted unpacked build to your user account', install: true });
		if (!offline()) {
			if (tools.supported) options.unshift({ label: 'Install SilicTS from GitHub Releases…',
				description: tools.latest.version + ' · Windows x64 · Compiler, SDK and simulator', download: true });
			const guide = { label: 'Get SilicTS', description: 'Open the Windows setup guide on GitHub', guide: true };
			if (found.length || tools.supported) options.push(guide);
			else options.unshift(guide);
		}
		options.unshift(...installed.map(({ version, exe }) => ({
			label: 'Use installed SilicTS ' + version, description: exe === before ? 'Selected' : 'Already installed',
			detail: exe, file: exe,
		})));
		if (tools.supported) options.push({ label: 'Switch Toolchain Version…',
			description: 'Verify and select another installed release offline', switchVersion: true });
		options.push(...development.choices(workspace));
		const choice = await window.showQuickPick(options, { title: 'Set Up SilicTS', placeHolder: 'Choose a local installation or view setup options' });
		if (!choice) return;
		if (choice.development) {
			await development.configure(vscode, cli, selected(), choice);
			return;
		}
		if (choice.switchVersion) return tools.switchVersion();
		if (choice.download) return tools.download();
		if (choice.guide) {
			const guide = 'https://github.com/Pallob-Gain/SilicTS/blob/main/docs/portable-preview.md';
			if (!await vscode.env.openExternal(vscode.Uri.parse(guide))) throw new Error('Open the SilicTS setup guide at ' + guide);
			return;
		}
		let exe = choice.file;
		if (choice.install) exe = await install();
		else {
			if (!exe) {
				const [uri] = await window.showOpenDialog({ title: 'Locate ' + cli.launcher, canSelectMany: false }) || [];
				if (!uri || uri.scheme !== 'file') return;
				exe = uri.fsPath;
				if (path.basename(exe).toLowerCase() !== cli.launcher) throw new Error('Select ' + cli.launcher + ' in the bin directory.');
			}
			const confirm = await window.showInformationMessage('Use this SilicTS executable?', {
				modal: true, detail: exe + '\nOnly run a compiler you trust.',
			}, 'Use SilicTS');
			if (!confirm) return;
		}
		if (exe) {
			const installedCopy = releaseFor(exe);
			if (installedCopy) return tools.useInstalled(installedCopy, before);
			const active = tools.activeRelease();
			if (active && !path.relative(active.exe, exe)) return use(exe, active);
			return use(exe);
		}
	}

	async function use(exe, release) {
		const version = await cli.run(exe, ['--version']);
		if (version.mode !== 'preview' || !version.engine?.version) throw new Error('Select a complete SilicTS preview.');
		if (release && version.engine.version !== release.version) throw new Error('Unexpected SilicTS version.');
		await catalog(exe);
		await context.globalState.update('boardChips', [...chips]);
		await context.globalState.update('chipProfiles', [...profiles]);
		await context.globalState.update('silictsRelease', release && { ...release, exe });
		await context.globalState.update('manager', exe);
		insights.reset();
		await refresh();
		void window.showInformationMessage('SilicTS ' + version.engine.version + ' is ready. ' + exe);
		return exe;
	}

	async function manager(current) {
		const exe = selected();
		if (!exe || !await fs.stat(exe).then(file => file.isFile(), () => false)) {
			if (!await (tools.activeRelease() ? tools.recover() : setup())) return;
		}
		return tools.forProject(current?.uri.fsPath);
	}

	async function pickBoard(exe, chooseChip, current) {
		let boards = await catalog(exe, current);
		if (chooseChip) {
			const options = [...new Set(boards.map(board => board.chip))].map(id => ({
				label: chipLabel(id), description: id, id,
			}));
			const chip = await window.showQuickPick(options, { title: 'Select Chip', placeHolder: 'Choose a chip or use the desktop simulator' });
			if (!chip) return;
			boards = boards.filter(board => board.chip === chip.id);
		}
		const options = boards.map(board => ({
			label: board.id, description: chipLabel(board.chip) + (current?.target === board.id ? ' · current' : ''),
			detail: board.name + (board.touch && board.display ? '' : ' · no built-in touchscreen'), board,
		}));
		const choice = await window.showQuickPick(options, {
			title: 'Select Board', matchOnDescription: true, matchOnDetail: true, placeHolder: 'Choose a board definition',
		});
		return choice?.board;
	}

	async function openTerminal() {
		const scope = folder();
		const current = local(scope) ? await application(scope).catch(() => undefined) : undefined;
		const exe = await manager(current);
		if (!exe) return;
		const terminal = window.createTerminal({
			name: 'SilicTS', cwd: current?.uri,
			env: { SILICTS_EXACT_ENGINE: '1', PATH: path.dirname(exe) + path.delimiter + (process.env.PATH || '') },
		});
		terminal.show();
	}

	async function newProject() {
		const exe = await manager();
		if (!exe) return;
		const board = await pickBoard(exe, true);
		if (!board) return;
		const starters = [{ label: 'Hello', description: 'TypeScript with console output', id: 'hello' }];
		if (board.touch && board.display)
			starters.unshift({ label: 'Touch Counter', description: 'TSX with display and touch', id: 'touch-counter' });
		const pins = board.starterPins;
		if (pins?.outputs?.length)
			starters.push({ label: 'Blink', description: 'Toggle an LED every half second', id: 'blink' });
		if (pins?.analog?.length)
			starters.push({ label: 'Analog Read', description: 'Print raw ADC samples to the console', id: 'analog-read' });
		const starter = starters.length === 1 ? starters[0] : await window.showQuickPick(starters, { title: 'Select Starter' });
		if (!starter) return;
		const template = starter.id;
		const pinArgs = [];
		if (template === 'blink' || template === 'analog-read') {
			const blink = template === 'blink';
			const options = (blink ? pins.outputs : pins.analog).map(pin => ({ label: 'GPIO' + pin, pin }));
			if (blink && Number.isInteger(pins.led)) {
				options.unshift({ label: 'Board LED', description: pins.ledAlias + ' · GPIO' + pins.led, useAlias: true });
			}
			const selected = await window.showQuickPick(options, {
				title: blink ? 'Select LED Output' : 'Select Analog Input',
				placeHolder: 'Choose a physical GPIO that matches your wiring on ' + board.id,
			});
			if (!selected) return;
			if (!selected.useAlias) pinArgs.push('--pin', String(selected.pin));
		}
		const [parent] = await window.showOpenDialog({
			title: 'Choose the parent folder for the new project', canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
		}) || [];
		if (!parent || parent.scheme !== 'file') return;
		const name = await window.showInputBox({ title: 'New SilicTS Project', prompt: board.id + ' · ' + template,
			value: 'my-project', validateInput: validateName });
		if (!name) return;
		const root = path.join(parent.fsPath, name);
		await cli.run(exe, ['new', root, '--target', board.id, '--template', template, ...pinArgs]);
		// Reuse the Development Host so the unpackaged extension remains active.
		const development = vscode.ExtensionMode && context.extensionMode === vscode.ExtensionMode.Development;
		await commands.executeCommand('vscode.openFolder', vscode.Uri.file(root),
			development ? { forceReuseWindow: true } : { forceNewWindow: true });
	}

	async function changeBoard(chooseChip) {
		const current = await project();
		if (!current) return;
		const exe = await manager(current);
		if (!exe) return;
		const board = await pickBoard(exe, chooseChip, current);
		if (board) return retarget(exe, current, board);
	}

	async function retarget(exe, current, board) {
		const before = current.target;
		if (board.id === before) return refresh();
		const yes = await window.showInformationMessage('Change ' + current.name + ' from ' + before + ' to ' + board.id + '?',
			{ modal: true, detail: 'Update silicts.json and silicts.lock.json together. Application source and wiring overrides stay unchanged.' }, 'Change Board');
		if (!yes) return;
		if (await savedTarget(current) !== before) throw new Error('The project target changed. Select the board again.');
		await cli.run(exe, ['target', board.id, '--project', current.uri.fsPath]);
		await state.update(portKey(current), undefined);
		await refresh();
	}

	async function port(select, current) {
		current ??= await project();
		if (!current) return;
		const key = portKey(current);
		const saved = state.get(key);
		for (;;) {
			const ports = await cli.serialPorts();
			if (!select && ports.includes(saved)) return saved;
			const options = ports.map(label => ({ label, description: label === saved ? 'Selected' : '', port: label }));
			options.push({ label: 'Rescan ports', refresh: true });
			if (saved) options.push({ label: 'Clear selection' });
			const choice = await window.showQuickPick(options, { title: 'Select Upload Port',
				placeHolder: ports.length ? 'Choose a serial port for ' + current.name : 'No ports found. Connect the board and rescan.' });
			if (!choice) return;
			if (choice.refresh) continue;
			await state.update(key, choice.port);
			await refresh();
			return choice.port;
		}
	}

	function runTask(exe, action, args, current, simulatorCwd) {
		if (!simulatorCwd && offline() && ['installCore', 'build', 'check', 'sim'].includes(action)) args = [...args, '--offline'];
		const execution = new vscode.ProcessExecution(exe, args, {
			cwd: simulatorCwd ?? current?.uri.fsPath ?? path.dirname(exe), env: { SILICTS_EXACT_ENGINE: '1' },
		});
		const definition = { type: 'silicts', action, project: current?.uri.toString() };
		const task = new vscode.Task(definition, current?.scope ?? vscode.TaskScope.Global, action, 'SilicTS', execution);
		return vscode.tasks.executeTask(task);
	}

	async function coreList(exe, prefix = []) {
		const { cores } = await cli.run(exe, [...prefix, 'core', 'list']);
		if (!Array.isArray(cores) || !cores.length) throw new Error('The selected installation has no chip cores.');
		return cores;
	}

	async function confirmInstall(exe, core, retry = '', prefix = []) {
		const label = core.name || chipLabel(core.id);
		if (core.problem || core.supported === false)
			throw new Error(core.problem || label + ' is unavailable on this computer.');
		if (core.installed) {
			void window.showInformationMessage(label + ' is already installed.');
			return;
		}
		const yes = await window.showInformationMessage('Install the ' + label + ' chip core?', {
			modal: true, detail: (offline()
				? 'Offline mode only uses installed components. Disable silicts.offline to download missing tools.'
				: 'SilicTS may download and run development tools. Firmware builds may also download project dependencies such as LVGL or Arduino.') + retry,
		}, 'Install Chip Core');
		if (yes === 'Install Chip Core') await runTask(exe, 'installCore', [...prefix, 'core', 'install', core.id]);
	}

	async function installCore() {
		const exe = await manager();
		if (!exe) return;
		const cores = await coreList(exe);
		const options = cores.map(core => ({
			label: core.name || chipLabel(core.id), detail: core.problem, core,
			description: core.problem || core.supported === false ? 'Unavailable' : core.installed ? 'Installed' : 'Available',
		}));
		const choice = await window.showQuickPick(options, { title: 'Install Chip Core' });
		if (choice) await confirmInstall(exe, choice.core);
	}

	async function savedTarget(current) {
		const names = ['silicts.json', 'silicts.lock.json'].map(file => path.join(current.uri.fsPath, file));
		if (workspace.textDocuments.some(doc => doc.isDirty && names.includes(doc.uri.fsPath)))
			throw new Error('Save the project and lock files first.');
		return (await readApp(current.uri)).target;
	}

	async function simulateWith(exe, current, args, sourcePath, simulatorPath) {
		const binary = await development.simulator(simulatorPath);
		if (sourcePath || (await cli.run(exe, ['--version'])).capabilities?.simulatorPath) {
			return runTask(exe, 'sim', [...args, '--simulator', binary], current);
		}
		const app = await window.withProgress({
			location: vscode.ProgressLocation.Notification, title: 'Checking SilicTS project for simulation', cancellable: true,
		}, async (_, token) => {
			const controller = new AbortController();
			const cancel = token.onCancellationRequested(() => controller.abort());
			try {
				return await development.verifiedPackage(cli, exe, current.uri.fsPath, offline(), controller.signal);
			} catch (error) {
				if (!token.isCancellationRequested) throw error;
			} finally { cancel.dispose(); }
		});
		if (app && workspace.isTrusted && paths().simulatorPath === binary && !paths().sourcePath)
			return runTask(binary, 'sim', [app, '--gui'], current, path.dirname(app));
	}

	async function task(action) {
		const current = await project();
		if (!current) return;
		const { sourcePath, simulatorPath } = paths();
		const prefix = sourcePath ? ['--from-source', sourcePath] : [];
		const exe = sourcePath ? await development.sourceManager(sourcePath, selected()) : await manager(current);
		if (!exe) return;
		// Also enforce registry pins for the original Windows CLI, which
		// predates the registry. A serial monitor never reads project code.
		if (action !== 'monitor') await tools.verifyProject(current);
		const args = [...prefix, action, '--project', current.uri.fsPath];
		if (action === 'sim' && simulatorPath)
			return simulateWith(exe, current, args, sourcePath, simulatorPath);
		if (action === 'check' || action === 'sim') {
			await runTask(exe, action, args, current);
			return;
		}

		if (activeTask(action, current)) throw new Error('This ' + action + ' is already running for ' + current.name + '.');
		const target = await savedTarget(current);
		const board = (await catalog(exe, current, prefix)).find(item => item.id === target);
		if (!board || board.chip === 'desktop') throw new Error('Select a hardware board with SilicTS: Select Board.');
		const core = (await coreList(exe, prefix)).find(item => item.id === board.chip);
		if (!core) throw new Error('No chip core is available for ' + target + ' in this installation.');
		if (!core.installed) {
			await confirmInstall(exe, core, ' Run the command again when installation finishes.', prefix);
			return;
		}
		if (action === 'upload' || action === 'monitor') {
			const selectedPort = await port(false, current);
			if (!selectedPort) return;
			if (action === 'upload') {
				const yes = await window.showWarningMessage('Upload firmware to ' + target + ' on ' + selectedPort + '?', {
					modal: true, detail: 'This replaces the firmware on the connected device with the last verified build of ' +
						current.uri.fsPath + '. Run Build Firmware first to include source changes.' +
						(sourcePath ? '\nDevelopment checkout: ' + sourcePath : ''),
				}, 'Upload Firmware');
				if (yes !== 'Upload Firmware') return;
			}
			if (state.get(portKey(current)) !== selectedPort || !(await cli.serialPorts()).includes(selectedPort))
				throw new Error('The serial port changed. Select the connected board and try again.');
			args.push('--port', selectedPort);
		}
		if (sourcePath !== paths().sourcePath) throw new Error('The development checkout changed. Run the task again.');
		if (await savedTarget(current) !== target) throw new Error('The project target changed. Check the board and try again.');
		await runTask(exe, action, args, current);
	}

	const tools = require('./management.cjs').management(vscode, context, {
		selected, offline, use, project,
		async activateBoard(current, id) {
			const exe = await manager(current);
			if (!exe) return;
			const board = (await catalog(exe, current)).find(item => item.id === id);
			if (!board) throw new Error('Board saved. Update your SilicTS toolchain to select ' + id + '.');
			return retarget(exe, current, board);
		},
		async activateCore(current, id) {
			const exe = await manager(current);
			if (!exe) return;
			const core = (await coreList(exe)).find(item => item.id === id);
			if (!core) return window.showInformationMessage('Chip profile saved. A compatible SilicTS toolchain is required for ' + id + '.');
			return confirmInstall(exe, core);
		},
	});
	for (const [id, handler] of Object.entries({
		install: () => tools.download(), update: () => tools.updates(), repair: () => tools.download({ repair: true }),
		switchVersion: tools.switchVersion, registry: tools.browse, managePackages: () => tools.managePackages(), verifyPackages: () => tools.packages(false),
		restorePackages: () => tools.packages(true), sdkDocs: () => insights.sdkDocs(),
		projectHelp: async () => { const app = await project(); if (app) return insights.projectHelp(app.uri); },
		setup, newProject, openTerminal, selectChip: () => changeBoard(true), selectBoard: () => changeBoard(false),
		selectPort: () => port(true), uploadPort: () => port(false), check: () => task('check'), sim: () => task('sim'),
		installCore, buildFlags, build: () => task('build'), upload: () => task('upload'), monitor: () => task('monitor'),
		cancelBuild: () => cancel('build'), cancelUpload: () => cancel('upload'),
	})) {
		context.subscriptions.push(commands.registerCommand('silicts.' + id, async () => {
			try {
				if (!workspace.isTrusted || vscode.env.remoteName) throw new Error('Open a trusted local window to use SilicTS.');
				return await handler();
			} catch (error) {
				void window.showErrorMessage('SilicTS: ' + error.message);
			}
		}));
	}
	context.subscriptions.push(vscode.tasks.onDidStartTask(({ execution }) => {
		if (!isDeviceTask(execution)) return;
		running.add(execution);
		return refresh();
	}), vscode.tasks.onDidEndTask(({ execution }) => {
		if (running.delete(execution)) return refresh();
	}));
	context.subscriptions.push(workspace.onDidChangeConfiguration(event => {
		const sourceChanged = event.affectsConfiguration('silicts.sourcePath');
		if (sourceChanged) insights.reset();
		if (sourceChanged || event.affectsConfiguration('silicts.simulatorPath')) return refresh();
	}));
	const watch = workspace.createFileSystemWatcher('**/silicts.json');
	context.subscriptions.push(watch, watch.onDidCreate(refresh), watch.onDidChange(refresh), watch.onDidDelete(refresh),
		window.onDidChangeActiveTextEditor(refresh), workspace.onDidChangeWorkspaceFolders(refresh));
	void tools.startup().catch(error => window.showErrorMessage('SilicTS: ' + error.message));
	return refresh();
}

module.exports = { activate: context => register(require('vscode'), context), register, validateName };
