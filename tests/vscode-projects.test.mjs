// SilicTS VS Code command flows without a display or physical serial device. Project license not selected.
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

async function fixture(t) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'SilicTS editor '));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const file = path.join(root, 'silicts.json');
	await fs.writeFile(file, JSON.stringify({ kind: 'app', target: 'desktop' }));
	const exe = path.join(root, host.launcher);
	await fs.writeFile(exe, '');
	const folder = { name: 'Example', uri: { scheme: 'file', fsPath: root, toString: () => root } };
	const handlers = {}, events = [], picks = [], tasks = [], errors = [];
	const state = () => {
		const data = new Map();
		return { get: id => data.get(id), update: (id, value) => data.set(id, value) };
	};
	const context = { subscriptions: [], globalState: state(), workspaceState: state() };
	const noop = () => {};
	const workspace = { isTrusted: true, workspaceFolders: [folder], textDocuments: [],
		getConfiguration: () => ({ get: (_name, fallback) => fallback }),
		createFileSystemWatcher: () => ({ onDidCreate: noop, onDidChange: noop, onDidDelete: noop }),
		onDidChangeWorkspaceFolders: noop };
	const window = {
		createStatusBarItem: () => ({ show: noop, hide: noop }), onDidChangeActiveTextEditor: noop,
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
			if (args[0] === 'target') await fs.writeFile(file, JSON.stringify({ kind: 'app', target: args[1] }));
			return { targets: boards, mode: 'preview', engine: { version: '0.1.0' } };
		},
		serialPorts: async () => ['COM8', 'COM46'] };
	const vscode = { window, workspace, TaskScope: { Global: 1 }, StatusBarAlignment: { Left: 1 }, env: {}, Uri: { file: f => f },
		commands: {
			registerCommand: (name, fn) => { handlers[name] = fn; },
			executeCommand: (command, file) => events.push([command, file]),
		},
		ProcessExecution: class { constructor(program, args) { Object.assign(this, { program, args }); } },
		Task: class { constructor(def, scope, label, source, execution) { this.execution = execution; } },
		tasks: { executeTask: task => tasks.push(task.execution) } };
	await extension.register(vscode, context, cli);
	const command = id => handlers['silicts.' + id]();
	assert.equal(events.length, 0, 'activation never runs the CLI');
	return { exe, command, context, cli, workspace, window, events, picks, tasks, errors, file, root };
}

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
	const app = await fixture(t);
	app.context.globalState.update('manager', app.exe);
	await fs.writeFile(app.file, JSON.stringify({ kind: 'app', target: 'panel-a' }));
	return app;
}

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
		await fs.writeFile(file, JSON.stringify({ kind: 'app', target: 'basic-b' }));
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
