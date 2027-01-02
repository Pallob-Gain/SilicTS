// SilicTS VS Code command flows without a display or physical serial device.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import extension from '../tools/vscode-extension/extension.cjs';
import host from '../tools/vscode-extension/host.cjs';

const boards = [
	{ id: 'desktop', name: 'Virtual', chip: 'desktop', display: true, touch: true },
	{ id: 'panel-a', name: 'Screen', chip: 'chip-a', display: true, touch: true },
	{ id: 'basic-b', name: 'Basic', chip: 'chip-b', display: false, touch: false },
];

const manifest = target => JSON.stringify({
	schemaVersion: 1, kind: 'app', name: 'Example', target, entries: ['src/main.ts'],
});

async function fixture(t, target = 'desktop') {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'SilicTS editor '));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const file = path.join(root, 'silicts.json');
	await fs.writeFile(file, manifest(target));
	const exe = path.join(root, host.launcher);
	await fs.writeFile(exe, '');
	const folder = { name: 'Example', uri: { scheme: 'file', fsPath: root, toString: () => root } };
	const handlers = {}, events = [], picks = [], tasks = [], errors = [];
	const state = () => {
		const data = new Map();
		return { get: id => data.get(id), update: (id, value) => data.set(id, value) };
	};
	const context = { subscriptions: [], globalState: state(), workspaceState: state() };
	const items = {}, listeners = {};
	const listen = key => callback => { listeners[key] = callback; };
	const workspace = { isTrusted: true, workspaceFolders: [folder], textDocuments: [],
		getConfiguration: () => ({ get: (_name, fallback) => fallback }),
		getWorkspaceFolder: uri => workspace.workspaceFolders.find(f => uri.fsPath.startsWith(f.uri.fsPath + path.sep)),
		createFileSystemWatcher: () => ({
			onDidCreate: listen('create'), onDidChange: listen('change'), onDidDelete: listen('delete'),
		}),
		onDidChangeConfiguration: listen('config'), onDidChangeWorkspaceFolders: listen('folders') };
	const window = {
		createStatusBarItem(id, alignment, priority) {
			return items[id] = { alignment, priority, show() { this.visible = true; }, hide() { this.visible = false; } };
		},
		onDidChangeActiveTextEditor: listen('editor'),
		showQuickPick(items) {
			const choice = picks.shift();
			if (typeof choice === 'function') return choice(items);
			return items.find(item => item.label === choice);
		},
		showOpenDialog: () => [folder.uri],
		showInputBox: () => 'Sample project',
		showInformationMessage: (msg, opts, yes) => yes, showErrorMessage: message => errors.push(message),
	};
	const cli = { launcher: host.launcher, findManagers: async () => [exe],
		cores: [{ id: 'chip-a', installed: true }, { id: 'chip-b', installed: true }],
		run: async (program, args) => {
			assert.equal(program, exe);
			events.push(args);
			if (args[0] === 'core' && args[1] === 'list') return { cores: cli.cores };
			if (args[0] === 'target') await fs.writeFile(file, manifest(args[1]));
			return { targets: boards, mode: 'preview', engine: { version: '0.1.0' } };
		},
		serialPorts: async () => ['COM8', 'COM46'] };
	const vscode = { window, workspace, TaskScope: { Global: 1 }, StatusBarAlignment: { Left: 1 }, env: {}, Uri: { file: f => f },
		commands: {
			registerCommand: (name, fn) => { handlers[name] = fn; },
			executeCommand: (command, file) => events.push([command, file]),
		},
		ProcessExecution: class { constructor(program, args, options) { Object.assign(this, { program, args, options }); } },
		Task: class { constructor(definition, scope, name, source, execution) {
			Object.assign(this, { definition, scope, name, source, execution });
			this.execution.scope = scope;
		} },
		tasks: {
			taskExecutions: [], onDidStartTask: listen('start'), onDidEndTask: listen('end'),
			executeTask: task => { tasks.push(task.execution); return { task }; },
		} };
	await extension.register(vscode, context, cli);
	const command = id => handlers['silicts.' + id]();
	assert.equal(events.length, 0, 'activation never runs the CLI');
	const bar = () => Object.values(items).filter(item => item.visible)
		.sort((a, b) => b.priority - a.priority).map(item => item.command.slice('silicts.'.length));
	return { exe, command, context, cli, workspace, window, events, picks, tasks, errors, file, root,
		items, bar, listeners, vscode, click: key => handlers[items['silicts.' + key].command]() };
}

test('first use offers setup help without running a CLI or downloading anything in offline mode', async t => {
	const { cli, command, context, errors, events, picks, vscode, workspace } = await fixture(t);
	cli.findManagers = async () => [];
	vscode.Uri.parse = url => new URL(url);
	vscode.env.openExternal = async url => { events.push(url.href); return true; };
	picks.push(options => options.find(item => item.guide));
	await command('newProject');
	assert.deepEqual(events, ['https://github.com/Pallob-Gain/SilicTS/blob/main/docs/portable-preview.md']);
	assert.equal(context.globalState.get('manager'), undefined);
	workspace.getConfiguration = () => ({ get: key => key === 'offline' });
	picks.push(options => { assert.ok(!options.some(option => option.guide || option.download)); });
	await command('setup');
	assert.equal(events.length, 1);
	assert.deepEqual(errors, []);
});

test('setup, chip-filtered board selection and opening a new project use separate process arguments', async t => {
	const { exe, command, events, picks, errors, root } = await fixture(t);
	picks.push('Use ' + exe, 'chip-a', options => {
		assert.deepEqual(options.map(x => x.label), ['panel-a']);
		return options[0];
	}, 'Touch Counter');
	await command('newProject');
	assert.deepEqual(errors, []);
	const project = path.join(root, 'Sample project');
	assert.deepEqual(events.slice(-2), [
		['new', project, '--target', 'panel-a', '--template', 'touch-counter'], ['vscode.openFolder', project],
	]);
	picks.push('chip-b', 'basic-b');
	await command('newProject');
	assert.deepEqual(events.at(-2), ['new', project, '--target', 'basic-b', '--template', 'hello']);
});

test('new project uses advertised GPIOs, honors a board LED, and cancels before writing a project', async t => {
	const { exe, command, context, cli, events, picks, errors, root } = await fixture(t);
	context.globalState.update('manager', exe);
	const board = { ...boards[2], starterPins: { outputs: [0, 4], led: 4, ledAlias: 'STATUS_LED', analog: [1, 2] } };
	const run = cli.run;
	cli.run = async (manager, args) => args[0] === 'targets' ? { targets: [board] } : run(manager, args);
	const project = path.join(root, 'Sample project');
	for (const [label, selected, expected] of [['Blink', 'Board LED', ['blink']], ['Blink', 'GPIO0', ['blink', '--pin', '0']],
		['Analog Read', 'GPIO2', ['analog-read', '--pin', '2']]]) {
		picks.push('chip-b', 'basic-b', label, selected);
		await command('newProject');
		assert.deepEqual(errors, []);
		assert.deepEqual(events.at(-2), ['new', project, '--target', 'basic-b', '--template', ...expected]);
	}
	const before = events.length;
	picks.push('chip-b', 'basic-b', 'Analog Read', options => {
		assert.deepEqual(options.map(option => option.label), ['GPIO1', 'GPIO2']);
	});
	await command('newProject');
	assert.deepEqual(errors, []);
	assert.equal(events.length, before);
});

test('port is local, refreshed before task use, and cleared on changing the board', async t => {
	const { exe, command, context, cli, file, root, events, picks, tasks, errors } = await fixture(t);
	context.globalState.update('manager', exe);
	const original = await fs.readFile(file, 'utf8');
	picks.push('Rescan ports', 'COM46');
	await command('selectPort');
	assert.equal(await command('uploadPort'), 'COM46');
	cli.serialPorts = async () => ['COM8'];
	picks.push('COM8');
	assert.equal(await command('uploadPort'), 'COM8');
	assert.equal(await fs.readFile(file, 'utf8'), original);
	picks.push('panel-a');
	await command('selectBoard');
	assert.deepEqual(events.at(-1), ['target', 'panel-a', '--project', root]);
	assert.equal(await command('uploadPort'), undefined);
	for (const action of ['check', 'sim']) {
		await command(action);
		assert.equal(tasks.at(-1).program, exe);
		assert.deepEqual(tasks.at(-1).args, [action, '--project', root]);
	}
	assert.deepEqual(errors, []);
});

test('a cancelled setup, untrusted workspace or unsaved project prevents changes', async t => {
	const { command, events, picks, workspace, context, exe, file, errors } = await fixture(t);
	await command('setup');
	workspace.isTrusted = false;
	await command('newProject');
	assert.match(errors.pop(), /trusted/);
	assert.deepEqual(events, []);
	workspace.isTrusted = true;
	context.globalState.update('manager', exe);
	workspace.textDocuments.push({ isDirty: true, uri: { fsPath: file } });
	picks.push('chip-a', 'panel-a');
	await command('selectChip');
	assert.match(errors.pop(), /Save/);
	assert.deepEqual(events, [['targets']]);
});

async function hardware(t) {
	const app = await fixture(t, 'panel-a');
	app.context.globalState.update('manager', app.exe);
	await app.listeners.change();
	return app;
}

const deviceBar = ['selectChip', 'selectBoard', 'selectPort', 'build', 'buildFlags', 'upload', 'sim', 'monitor'];

async function developmentFixture(t) {
	const app = await hardware(t);
	const { workspace, vscode, window, root, listeners } = app;
	const values = {};
	const binary = path.join(root, 'custom GUI.exe');
	await fs.writeFile(binary, '', { mode: 0o755 });
	vscode.ConfigurationTarget = { Global: 1 };
	vscode.ProgressLocation = { Notification: 15 };
	window.withProgress = (_, run) => run({}, { onCancellationRequested: () => ({ dispose() {} }) });
	window.showOpenDialog = options => [{ scheme: 'file', fsPath: options.canSelectFiles ? binary : root }];
	workspace.getConfiguration = () => ({
		get: (key, fallback) => values[key] ?? fallback,
		inspect: key => ({ globalValue: values[key], workspaceValue: 'untrusted workspace override' }),
		update(key, value, scope) {
			assert.equal(scope, vscode.ConfigurationTarget.Global);
			values[key] = value;
			return listeners.config({ affectsConfiguration: name => name === 'silicts.' + key });
		},
	});
	return { ...app, values, binary };
}

test('setup selects and clears only the GUI without changing other actions or reading project overrides', async t => {
	const { picks, command, values, tasks, errors, cli, binary, root, items, exe } = await developmentFixture(t);
	const run = cli.run;
	cli.run = async (...args) => ({ ...await run(...args), capabilities: { simulatorPath: true } });
	await command('sim');
	assert.deepEqual(tasks.pop().args, ['sim', '--project', root]);
	picks.push('Select Simulator Executable…');
	await command('setup');
	assert.equal(values.simulatorPath, binary);
	assert.ok(items['silicts.sim'].tooltip.includes(binary));
	await command('sim');
	assert.equal(tasks.at(-1).program, exe);
	assert.deepEqual(tasks.pop().args, ['sim', '--project', root, '--simulator', binary]);
	for (const action of ['build', 'check']) {
		await command(action);
		assert.deepEqual(tasks.pop().args, [action, '--project', root]);
	}
	picks.push('Use Default Simulator');
	await command('setup');
	assert.equal(values.simulatorPath, undefined);
	await command('sim');
	assert.deepEqual(tasks.pop().args, ['sim', '--project', root]);
	assert.deepEqual(errors, []);
});

test('old preview checks the app before launching a custom GUI and refuses native or misplaced output', async t => {
	const { command, tasks, values, cli, binary, errors, root } = await developmentFixture(t);
	const folder = path.join(root, 'out', 'preview', 'desktop');
	await fs.mkdir(folder, { recursive: true });
	const artifacts = { packageFile: path.join(folder, 'app.uvm') };
	await fs.writeFile(artifacts.packageFile, '');
	values.simulatorPath = binary;
	values.offline = true;
	cli.run = async (_, args) => {
		if (args[0] === '--version') return {};
		assert.deepEqual(args, ['check', '--project', root, '--offline']);
		return { artifacts };
	};
	await command('sim');
	assert.deepEqual(errors, []);
	const task = tasks.pop();
	assert.equal(task.options.cwd, folder);
	assert.equal(task.program, binary);
	assert.deepEqual(task.args, [artifacts.packageFile, '--gui']);
	artifacts.imports = ['native.local'];
	await command('sim');
	assert.match(errors.pop(), /native libraries/);
	delete artifacts.imports;
	artifacts.packageFile = path.join(root, 'app.uvm');
	await fs.writeFile(artifacts.packageFile, '');
	await command('sim');
	assert.match(errors.pop(), /verified app/);
	assert.deepEqual(tasks, []);
});

test('source selection uses the checkout launcher across check, sim and device tasks and preserves installed setup', async t => {
	const { picks, command, tasks, cli, errors, root, binary, exe, window, context, values } = await developmentFixture(t);
	const launcher = path.join(root, 'target', 'debug', host.launcher);
	for (const file of ['Cargo.toml', 'tools/managed.mjs', 'compiler/index.mjs', launcher]) {
		const name = path.resolve(root, file);
		await fs.mkdir(path.dirname(name), { recursive: true });
		await fs.writeFile(name, '');
	}
	const prefix = ['--from-source', root];
	const run = cli.run;
	cli.run = async (program, args) => {
		if (program === exe) return run(program, args);
		assert.equal(program, launcher);
		assert.deepEqual(args.slice(0, 2), prefix);
		if (args[2] === '--version') return { mode: 'source' };
		return run(exe, args.slice(2));
	};
	picks.push('Select Development Checkout…', 'Select Simulator Executable…', 'COM46');
	await command('setup');
	await command('setup');
	assert.equal(values.sourcePath, root);
	assert.equal(context.globalState.get('manager'), exe);
	window.showWarningMessage = (_msg, _options, yes) => yes;
	for (const action of ['check', 'sim', 'build', 'upload', 'monitor']) {
		await command(action);
		assert.deepEqual(errors, []);
		const extra = action === 'sim' ? ['--simulator', binary] : ['upload', 'monitor'].includes(action) ? ['--port', 'COM46'] : [];
		assert.equal(tasks.at(-1).program, launcher);
		assert.deepEqual(tasks.pop().args, [...prefix, action, '--project', root, ...extra]);
	}
	picks.push('Use Installed Toolchain');
	await command('setup');
	assert.equal(values.sourcePath, undefined);
	assert.equal(values.simulatorPath, binary);
	await command('check');
	assert.equal(tasks.at(-1).program, exe);
	assert.deepEqual(tasks.pop().args, ['check', '--project', root]);
	assert.deepEqual(errors, []);
});

test('cancelled setup and invalid development paths never run an unintended executable', async t => {
	const { command, values, picks, window, binary, events, errors, tasks, root } = await developmentFixture(t);
	window.showInformationMessage = () => undefined;
	picks.push('Select Simulator Executable…');
	await command('setup');
	assert.deepEqual(values, {});
	for (const pathName of ['relative.exe', binary + '.missing.exe', path.join(root, '${workspaceFolder}.exe')]) {
		values.simulatorPath = pathName;
		await command('sim');
		assert.match(errors.pop(), /simulator/i);
	}
	values.sourcePath = root;
	await command('check');
	assert.match(errors.pop(), /Invalid SilicTS checkout/);
	assert.deepEqual(tasks, []);
	assert.deepEqual(events, []);
});

test('a saved application shows the four status bar actions beside its selected port', async t => {
	const { items, bar, picks, tasks, window, click, root, errors } = await hardware(t);
	assert.deepEqual(bar(), deviceBar);
	picks.push('COM46');
	await click('port');
	assert.match(items['silicts.port'].text, /COM46/);
	let confirmed = false;
	window.showWarningMessage = (message, options, yes) => {
		assert.match(message, /panel-a.*COM46/);
		assert.equal(options.modal, true);
		confirmed = true;
		return yes;
	};
	for (const [key, title] of [['build', 'Build'], ['upload', 'Upload'], ['sim', 'Simulate'], ['monitor', 'Monitor']]) {
		const item = items['silicts.' + key];
		assert.ok(item.visible && item.text.endsWith(' ' + title) && item.tooltip);
		assert.equal(item.alignment, items['silicts.port'].alignment);
		await click(key);
		const port = ['upload', 'monitor'].includes(key) ? ['--port', 'COM46'] : [];
		assert.deepEqual(tasks.at(-1).args, [key, '--project', root, ...port]);
	}
	assert.ok(confirmed);
	assert.deepEqual(errors, []);
});

test('cancel targets the running project execution and respects upload confirmation', async t => {
	const { workspace, items, root, listeners, click, window, bar } = await hardware(t);
	const job = (action, project) => ({
		task: { definition: { type: 'silicts', action, project } },
		stopped: false, terminate() { this.stopped = true; },
	});
	const other = job('build', root + '-other');
	await listeners.start({ execution: other });
	assert.deepEqual(bar(), deviceBar);
	const execution = job('build', root);
	await listeners.start({ execution });
	assert.match(items['silicts.build'].text, /Cancel Build/);
	await click('build');
	assert.equal(execution.stopped, true);
	assert.equal(other.stopped, false);
	await listeners.end({ execution });
	assert.deepEqual(bar(), deviceBar);
	const upload = job('upload', workspace.workspaceFolders[0].uri.toString());
	await listeners.start({ execution: upload });
	assert.match(items['silicts.upload'].text, /Cancel Upload/);
	window.showWarningMessage = () => undefined;
	await click('upload');
	assert.equal(upload.stopped, false);
	window.showWarningMessage = (_, opts, yes) => {
		assert.equal(opts.modal, true);
		assert.match(opts.detail, /boot/);
		return yes;
	};
	await click('upload');
	assert.equal(upload.stopped, true);
	await listeners.end({ execution: upload });
	assert.deepEqual(bar(), deviceBar);
});

test('a completed upload cannot cancel a subsequent one through a stale confirmation', async t => {
	const { root, listeners, click, window } = await hardware(t);
	const job = () => ({ task: { definition: { type: 'silicts', action: 'upload', project: root } },
		terminate() { assert.fail('wrong execution terminated'); } });
	const execution = job();
	await listeners.start({ execution });
	window.showWarningMessage = async (_, opts, yes) => {
		await listeners.end({ execution });
		await listeners.start({ execution: job() });
		return yes;
	};
	await click('upload');
});

test('status bar follows manifest validity, trust and board changes without launching the CLI', async t => {
	const { file, bar, listeners, workspace, items, events, tasks } = await fixture(t, 'panel-a');
	assert.deepEqual(bar(), ['setup', ...deviceBar]);
	for (const invalid of ['{', 'null', '{"kind":"app"}', manifest(' '), manifest('desktop').replace('"app"', '"workspace"')]) {
		await fs.writeFile(file, invalid);
		await listeners.change();
		assert.deepEqual(bar(), []);
	}
	await fs.writeFile(file, '\uFEFF' + manifest('desktop'));
	await listeners.change();
	assert.deepEqual(bar(), ['setup', 'selectChip', 'selectBoard', 'buildFlags', 'sim']);
	assert.match(items['silicts.buildFlags'].text, /Build Flags/);
	await fs.unlink(file);
	await listeners.delete();
	assert.deepEqual(bar(), []);
	await fs.writeFile(file, manifest('basic-b'));
	await listeners.create();
	assert.deepEqual(bar(), ['setup', ...deviceBar]);
	assert.equal(items['silicts.buildFlags'].text, '$(chevron-down)');
	workspace.isTrusted = false;
	await listeners.editor();
	assert.deepEqual(bar(), []);
	assert.deepEqual(events, []);
	assert.deepEqual(tasks, []);
});

test('the closest application owns its buttons, task directory and port in a multi-root workspace', async t => {
	const { root, listeners, workspace, window, bar, tasks, picks, click, items, vscode } = await hardware(t);
	const nested = path.join(root, 'counter');
	const file = path.join(nested, 'silicts.json');
	await fs.mkdir(path.join(nested, 'src'), { recursive: true });
	await fs.writeFile(file, manifest('basic-b'));
	const uri = fsPath => ({ scheme: 'file', fsPath, toString: () => fsPath });
	vscode.Uri.file = uri;
	workspace.workspaceFolders.push({ name: 'Other', uri: uri(root + '-other') });
	await listeners.folders();
	assert.deepEqual(bar(), []);
	window.activeTextEditor = { document: { uri: uri(path.join(nested, 'src', 'app.tsx')) } };
	await listeners.editor();
	assert.deepEqual(bar(), deviceBar);
	assert.match(items['silicts.board'].text, /basic-b/);
	picks.push('COM46');
	await click('port');
	await click('build');
	assert.deepEqual(tasks.at(-1).args, ['build', '--project', nested]);
	assert.equal(tasks.at(-1).options.cwd, nested);
	assert.equal(tasks.at(-1).scope, workspace.workspaceFolders[0]);
	await fs.writeFile(file, '{}');
	await listeners.change();
	assert.deepEqual(bar(), [], 'an invalid nested app must not fall through to its parent');
	window.activeTextEditor.document.uri = uri(path.join(root, 'app.tsx'));
	await listeners.editor();
	assert.match(items['silicts.board'].text, /panel-a/);
	assert.doesNotMatch(items['silicts.port'].text, /COM46/);
});

test('chip and installation choices use names from the selected engine, including unfamiliar chip IDs', async t => {
	const { cli, command, picks, items, errors } = await hardware(t);
	const profile = { id: 'chip-a', name: 'Custom Chip', cpuFrequenciesMHz: [125, 250] };
	cli.cores[0].name = profile.name;
	const run = cli.run;
	cli.run = async (exe, args) => args[0] === 'targets' ? { targets: boards, chips: [profile] } : run(exe, args);
	picks.push('Custom Chip', 'panel-a');
	await command('selectChip');
	assert.equal(items['silicts.chip'].text, '$(circuit-board) Custom Chip');
	picks.push(options => {
		assert.equal(options[0].label, profile.name);
		return options[0];
	});
	await command('installCore');
	assert.deepEqual(errors, []);
});

test('installing a core is explicit, works before opening a project and never starts a build', async t => {
	const { command, cli, events, picks, tasks, workspace, window, errors, exe } = await hardware(t);
	workspace.workspaceFolders = [];
	cli.cores[0].installed = false;
	const accept = window.showInformationMessage;
	window.showInformationMessage = () => undefined;
	picks.push('chip-a');
	await command('installCore');
	assert.deepEqual(events, [['core', 'list']]);
	assert.deepEqual(tasks, []);
	window.showInformationMessage = accept;
	picks.push('chip-a');
	await command('installCore');
	assert.equal(tasks.length, 1);
	assert.equal(tasks[0].program, exe);
	assert.deepEqual(tasks[0].args, ['core', 'install', 'chip-a']);
	cli.cores[0].installed = true;
	picks.push('chip-a');
	await command('installCore');
	assert.equal(tasks.length, 1);
	assert.deepEqual(errors, []);
});

test('firmware uses the selected board chip and runs only after its core is installed', async t => {
	const { command, cli, tasks, errors, window, root, exe } = await hardware(t);
	cli.cores[0].installed = false;
	const accept = window.showInformationMessage;
	window.showInformationMessage = () => undefined;
	for (const action of ['build', 'upload', 'monitor']) await command(action);
	assert.deepEqual(tasks, []);
	window.showInformationMessage = accept;
	await command('build');
	assert.deepEqual(tasks.map(task => task.args), [['core', 'install', 'chip-a']]);
	cli.cores[0].installed = true;
	await command('build');
	assert.equal(tasks.at(-1).program, exe);
	assert.deepEqual(tasks.at(-1).args, ['build', '--project', root]);
	assert.deepEqual(errors, []);
});

test('upload asks before replacing firmware and monitor reuses the selected port', async t => {
	const { command, picks, tasks, errors, window, root, exe } = await hardware(t);
	picks.push('COM46');
	let confirmation;
	window.showWarningMessage = (message, options) => { confirmation = { message, options }; };
	await command('upload');
	assert.deepEqual(tasks, []);
	assert.equal(confirmation.options.modal, true);
	assert.match(confirmation.message, /panel-a.*COM46/);
	assert.match(confirmation.options.detail, /last verified build/);
	window.showWarningMessage = (msg, opts, yes) => yes;
	for (const action of ['upload', 'monitor']) {
		await command(action);
		assert.equal(tasks.at(-1).program, exe);
		assert.deepEqual(tasks.at(-1).args, [action, '--project', root, '--port', 'COM46']);
	}
	assert.equal(tasks.length, 2);
	assert.deepEqual(errors, []);
});

test('unplugging the device or changing the project during confirmation cancels upload', async t => {
	const { command, picks, tasks, errors, window, cli, file } = await hardware(t);
	picks.push('COM8');
	window.showWarningMessage = (msg, opts, yes) => {
		cli.serialPorts = async () => ['COM46'];
		return yes;
	};
	await command('upload');
	assert.match(errors.pop(), /port changed/);
	picks.push('COM46');
	window.showWarningMessage = async (msg, opts, yes) => {
		await fs.writeFile(file, manifest('basic-b'));
		return yes;
	};
	await command('upload');
	assert.match(errors.pop(), /target changed/);
	assert.deepEqual(tasks, []);
});

test('hardware tasks reject desktop and untrusted projects before opening a port or installing tools', async t => {
	const { command, context, exe, tasks, errors, workspace, events } = await fixture(t);
	context.globalState.update('manager', exe);
	await command('build');
	assert.match(errors.pop(), /hardware board/);
	workspace.isTrusted = false;
	for (const action of ['build', 'upload', 'monitor', 'installCore']) {
		await command(action);
		assert.match(errors.pop(), /trusted/);
	}
	assert.deepEqual(events, [['targets']]);
	assert.deepEqual(tasks, []);
});

test('the offline user setting reaches core setup and all compilation tasks', async t => {
	const { command, cli, picks, tasks, workspace, errors, root } = await hardware(t);
	workspace.getConfiguration = section => ({ get: key => section === 'silicts' && key === 'offline' });
	cli.cores[0].installed = false;
	picks.push('chip-a');
	await command('installCore');
	cli.cores[0].installed = true;
	for (const action of ['check', 'sim', 'build']) await command(action);
	assert.deepEqual(tasks.map(task => task.args), [
		['core', 'install', 'chip-a', '--offline'],
		...['check', 'sim', 'build'].map(action => [action, '--project', root, '--offline']),
	]);
	assert.deepEqual(errors, []);
});

test('an unavailable core surfaces the CLI diagnostic and never offers installation', async t => {
	const { command, cli, picks, tasks, errors, window } = await hardware(t);
	cli.cores[0] = { id: 'chip-a', supported: false, installed: false, problem: 'Unsupported host' };
	window.showInformationMessage = () => assert.fail('unexpected install prompt');
	picks.push('chip-a');
	await command('installCore');
	assert.match(errors.pop(), /Unsupported host/);
	await command('build');
	assert.match(errors.pop(), /Unsupported host/);
	cli.cores[0].supported = true;
	cli.cores[0].problem = 'Core identity mismatch';
	await command('build');
	assert.match(errors.pop(), /Core identity mismatch/);
	assert.deepEqual(tasks, []);
});

test('port filtering and project folder names', () => {
	assert.deepEqual(host.parsePorts(['com46', 'COM8', 'COM46', 'COM0', 'COM6 extra'], true), ['COM8', 'COM46']);
	assert.deepEqual(host.parsePorts(['ttyUSB1', 'ttyACM0', 'cu.modem', 'tty', 'random'], false),
		['/dev/cu.modem', '/dev/ttyACM0', '/dev/ttyUSB1']);
	for (const name of ['.', '..', '../x', 'CON', 'file.', 'a/b', 'D:\\x']) assert.ok(extension.validateName(name));
	assert.equal(extension.validateName('Sample project'), undefined);
});

test('a toolchain terminal receives the project directory and a private PATH', async t => {
	const { command, window, root, exe } = await hardware(t);
	const before = process.env.PATH;
	let options, visible;
	window.createTerminal = config => { options = config; return { show: () => { visible = true; } }; };
	await command('openTerminal');
	assert.ok(visible);
	assert.equal(options.cwd.fsPath, root);
	assert.equal(options.env.PATH, path.dirname(exe) + path.delimiter + before);
	assert.equal(process.env.PATH, before);
});

test('an older CLI cannot bypass registry lock checks on simulator or device tasks', async t => {
	const { command, tasks, root, errors, workspace } = await hardware(t);
	const file = path.join(root, 'silicts.registry.lock.json');
	await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, packages: [{ kind: 'library', id: 'absent' }] }));
	for (const key of ['check', 'sim', 'build', 'upload']) {
		await command(key);
		assert.match(errors.pop(), /registry|unavailable/);
	}
	assert.equal(tasks.length, 0);
	workspace.textDocuments = [{ uri: { fsPath: file, scheme: 'file' }, isDirty: true }];
	await command('sim');
	assert.match(errors.pop(), /Save silicts.registry.lock/);
	assert.equal(tasks.length, 0);
});
