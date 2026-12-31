// SilicTS desktop project commands. Project license not selected.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const host = require('./host.cjs');
const preview = require('./preview.cjs');

const chipLabel = id => ({ desktop: 'Desktop simulator', esp32s3: 'ESP32-S3' })[id] ?? id;
const manifest = folder => path.join(folder.uri.fsPath, 'silicts.json');
const portKey = folder => 'uploadPort:' + folder.uri.toString();
const local = folder => folder?.uri.scheme === 'file';

function validateName(name) {
	if (!name || name !== name.trim() || /[<>:"/\\|?*\x00-\x1f]|\.$/.test(name)
		|| /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name))
		return 'Enter a project name, without a directory path.';
}

function register(vscode, context, cli = host) {
	const { commands, window, workspace } = vscode;
	const state = context.workspaceState;
	const selected = () => context.globalState.get('manager');
	const items = {};
	for (const [key, command, tooltip] of [
		['setup', 'setup', 'Set up a local SilicTS installation'],
		['chip', 'selectChip', 'Choose a chip and compatible board'],
		['board', 'selectBoard', 'Change this project’s board'],
		['port', 'selectPort', 'Choose the upload port on this computer'],
	]) {
		const item = items[key] = window.createStatusBarItem('silicts.' + key, vscode.StatusBarAlignment.Left, 44 - Object.keys(items).length);
		item.name = 'SilicTS ' + key;
		item.command = 'silicts.' + command;
		item.tooltip = tooltip;
		context.subscriptions.push(item);
	}

	function folder() {
		const active = window.activeTextEditor?.document.uri;
		const folders = workspace.workspaceFolders || [];
		return (active && workspace.getWorkspaceFolder(active)) || (folders.length === 1 ? folders[0] : undefined);
	}

	async function project() {
		const current = folder() || await window.showWorkspaceFolderPick({ placeHolder: 'Choose a SilicTS application' });
		if (!current && workspace.workspaceFolders?.length) return;
		if (!local(current)) throw new Error('Open the local folder containing the application’s silicts.json.');
		const file = manifest(current);
		const text = await fs.readFile(file, 'utf8');
		const app = JSON.parse(text);
		if (app.kind !== 'app') throw new Error('Open an application folder, such as examples/display.');
		return current;
	}

	let generation = 0;
	const chips = new Map(context.globalState.get('boardChips') || []);
	async function refresh() {
		const turn = ++generation;
		const current = folder();
		for (const item of Object.values(items)) item.hide();
		if (!local(current) || !workspace.isTrusted || vscode.env.remoteName) return;
		let app;
		try { app = JSON.parse(await fs.readFile(manifest(current), 'utf8')); } catch { return; }
		if (turn !== generation || app.kind !== 'app') return;
		if (!selected()) {
			items.setup.text = '$(tools) Set Up SilicTS';
			items.setup.show();
		}
		const chip = chips.get(app.target);
		items.chip.text = '$(circuit-board) ' + (chip ? chipLabel(chip) : 'Chip');
		items.board.text = '$(device-desktop) ' + (app.target || 'Board');
		items.port.text = '$(plug) ' + (state.get(portKey(current)) || 'Upload port');
		items.chip.show();
		items.board.show();
		items.port.show();
	}

	async function catalog(exe) {
		const { targets } = await cli.run(exe, ['targets']);
		if (!Array.isArray(targets) || !targets.length) throw new Error('The selected installation has no board definitions.');
		chips.clear();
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
		const found = await cli.findManagers(process.env.PATH || '', selected());
		const options = found.map(file => ({ label: 'Use ' + file, file }));
		options.push({ label: 'Locate SilicTS…', description: 'Choose an existing ' + cli.launcher });
		if (process.platform === 'win32' && process.arch === 'x64' && process.env.LOCALAPPDATA)
			options.push({ label: 'Install Local Preview…', description: 'Copy a trusted unpacked build to your user account', install: true });
		const choice = await window.showQuickPick(options, { title: 'Set Up SilicTS', placeHolder: 'Select a local installation' });
		if (!choice) return;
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
		if (!exe) return;
		const version = await cli.run(exe, ['--version']);
		if (version.mode !== 'preview' || !version.engine?.version) throw new Error('Select a complete SilicTS preview.');
		await catalog(exe);
		await context.globalState.update('manager', exe);
		await context.globalState.update('boardChips', [...chips]);
		await refresh();
		void window.showInformationMessage('SilicTS ' + version.engine.version + ' is ready. ' + exe);
		return exe;
	}

	async function manager() {
		const exe = selected();
		if (exe && await fs.stat(exe).then(file => file.isFile(), () => false)) return exe;
		return setup();
	}

	async function pickBoard(exe, chooseChip, current) {
		let boards = await catalog(exe);
		if (chooseChip) {
			const options = [...new Set(boards.map(board => board.chip))].map(id => ({
				label: chipLabel(id), description: id, id,
			}));
			const chip = await window.showQuickPick(options, { title: 'Select Chip', placeHolder: 'Choose a chip or use the desktop simulator' });
			if (!chip) return;
			boards = boards.filter(board => board.chip === chip.id);
		}
		const options = boards.map(board => ({
			label: board.id, description: chipLabel(board.chip) + (current === board.id ? ' · current' : ''),
			detail: board.name + (board.touch && board.display ? '' : ' · no built-in touchscreen'), board,
		}));
		const choice = await window.showQuickPick(options, {
			title: 'Select Board', matchOnDescription: true, matchOnDetail: true, placeHolder: 'Choose a board definition',
		});
		return choice?.board;
	}

	async function newProject() {
		const exe = await manager();
		if (!exe) return;
		const board = await pickBoard(exe, true);
		if (!board) return;
		let template = 'hello';
		if (board.touch && board.display) {
			const choice = await window.showQuickPick([
				{ label: 'Touch Counter', description: 'TSX with display and touch', id: 'touch-counter' },
				{ label: 'Hello', description: 'TypeScript with console output', id: 'hello' },
			], { title: 'Select Starter' });
			if (!choice) return;
			template = choice.id;
		}
		const [parent] = await window.showOpenDialog({
			title: 'Choose the parent folder for the new project', canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
		}) || [];
		if (!parent || parent.scheme !== 'file') return;
		const name = await window.showInputBox({ title: 'New SilicTS Project', prompt: board.id + ' · ' + template,
			value: 'my-project', validateInput: validateName });
		if (!name) return;
		const root = path.join(parent.fsPath, name);
		await cli.run(exe, ['new', root, '--target', board.id, '--template', template]);
		// Reuse the Development Host so the unpackaged extension remains active.
		const development = vscode.ExtensionMode && context.extensionMode === vscode.ExtensionMode.Development;
		await commands.executeCommand('vscode.openFolder', vscode.Uri.file(root),
			development ? { forceReuseWindow: true } : { forceNewWindow: true });
	}

	async function changeBoard(chooseChip) {
		const current = await project();
		if (!current) return;
		const exe = await manager();
		if (!exe) return;
		const before = JSON.parse(await fs.readFile(manifest(current), 'utf8')).target;
		const board = await pickBoard(exe, chooseChip, before);
		if (!board || board.id === before) return refresh();
		const yes = await window.showInformationMessage('Change ' + current.name + ' from ' + before + ' to ' + board.id + '?',
			{ modal: true, detail: 'Update silicts.json and silicts.lock.json together. Application source and wiring overrides stay unchanged.' }, 'Change Board');
		if (!yes) return;
		const names = ['silicts.json', 'silicts.lock.json'].map(file => path.join(current.uri.fsPath, file));
		if (workspace.textDocuments.some(doc => doc.isDirty && names.includes(doc.uri.fsPath)) ||
			JSON.parse(await fs.readFile(names[0], 'utf8')).target !== before)
			throw new Error('Save the project and lock files and select the board again.');
		await cli.run(exe, ['target', board.id, '--project', current.uri.fsPath]);
		await state.update(portKey(current), undefined);
		await refresh();
	}

	async function port(select) {
		const current = await project();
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

	async function task(action) {
		const current = await project();
		if (!current) return;
		const exe = await manager();
		if (!exe) return;
		const execution = new vscode.ProcessExecution(exe, [action, '--project', current.uri.fsPath], { cwd: current.uri.fsPath });
		await vscode.tasks.executeTask(new vscode.Task({ type: 'silicts', action }, current, action, 'SilicTS', execution));
	}

	for (const [id, handler] of Object.entries({
		setup, newProject, selectChip: () => changeBoard(true), selectBoard: () => changeBoard(false),
		selectPort: () => port(true), uploadPort: () => port(false), check: () => task('check'), sim: () => task('sim'),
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
	const watch = workspace.createFileSystemWatcher('**/silicts.json');
	context.subscriptions.push(watch, watch.onDidCreate(refresh), watch.onDidChange(refresh), watch.onDidDelete(refresh),
		window.onDidChangeActiveTextEditor(refresh), workspace.onDidChangeWorkspaceFolders(refresh));
	return refresh();
}

module.exports = { activate: context => register(require('vscode'), context), register, validateName };
