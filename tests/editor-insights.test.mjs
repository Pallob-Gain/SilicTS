// SilicTS editor checks and packaged SDK reference. MIT.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { editorReference } from '../tools/editor-reference.mjs';
import insights from '../tools/vscode-extension/insights.cjs';
import host from '../tools/vscode-extension/host.cjs';

function uri(fsPath) { return { scheme: 'file', fsPath, toString: () => fsPath }; }
async function app(t) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'SilicTS editor app '));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	await fs.writeFile(path.join(root, 'silicts.json'), JSON.stringify({
		schemaVersion: 1, name: 'user-private-name', kind: 'app', target: 'ES3C28P',
		entries: ['src/main.ts'], dependencies: { 'user-private-library': {} },
	}));
	return root;
}

async function fixture(t, options = {}) {
	const root = await app(t);
	const logs = [];
	const documents = new Map();
	const listeners = {};
	const context = { subscriptions: [], extensionMode: 3 };
	const listen = key => fn => { listeners[key] = fn; return { dispose() {} }; };
	const collection = {
		delete: uri => documents.delete(uri.fsPath), dispose: () => documents.clear(),
		set: files => files.forEach(([uri, diagnostics]) => documents.set(uri.fsPath, diagnostics)),
	};
	const workspace = {
		enabled: true, isTrusted: true, textDocuments: [],
		getConfiguration: () => ({ get: () => workspace.enabled }),
		getWorkspaceFolder: () => ({ uri: uri(root) }),
		onDidSaveTextDocument: listen('save'), onDidChangeTextDocument: listen('change'),
		onDidChangeWorkspaceFolders: listen('folders'), onDidChangeConfiguration: listen('settings'),
		createFileSystemWatcher: () => ({
			onDidCreate: listen('create'), onDidDelete: listen('delete'), onDidChange: listen('manifestChange'), dispose() {},
		}),
	};
	const vscode = {
		env: {}, workspace, Uri: { file: uri }, tasks: { taskExecutions: [], onDidStartTask: listen('task') },
		languages: { createDiagnosticCollection: () => collection },
		DiagnosticSeverity: { Warning: 1, Error: 0 },
		Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
		Range: class { constructor(...coords) { this.coords = coords; } },
	};
	const cli = { run: async (...args) => { logs.push(args); return { diagnostics: [] }; } };
	const config = { selected: () => 'chosen', cli, delay: 3, ...options };
	const reset = insights.watch(vscode, context, config);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	const save = file => listeners.save({ uri: uri(path.join(root, file)) });
	return { cli, documents, root, save, listeners, logs, vscode, workspace, reset, context, config };
}

test('saved diagnostics use the selected entry and locked SDK, preserving the CLI range, code and hint', async t => {
	const f = await fixture(t, { resolveProject: async root => { assert.equal(root, nested); return { exe: 'locked' }; } });
	const nested = path.join(f.root, 'nested');
	await fs.mkdir(nested);
	await fs.writeFile(path.join(nested, 'silicts.json'), JSON.stringify({ kind: 'app', entries: ['src/a.ts', 'src/b.ts'] }));
	const calls = [];
	f.cli.run = async (exe, args, opts) => {
		calls.push([exe, args, opts.diagnostics]);
		return { diagnostics: [
			{ file: 'src/b.ts', code: 9876, message: 'Wrong type', hint: 'Choose int',
				range: { start: { line: 4, character: 8 }, end: { line: 4, character: 12 } } },
			{ file: '../outside.ts', message: 'Dependency problem', severity: 'warning' },
		] };
	};
	await f.save('nested/src/b.ts');
	await f.save('nested/src/b.ts');
	await sleep(30);
	assert.deepEqual(calls, [['locked', ['check', '--project', nested, '--offline', '--entry', 'src/b.ts'], true]]);
	const [d] = f.documents.get(path.join(nested, 'src/b.ts'));
	assert.deepEqual(d.range.coords, [4, 8, 4, 12]);
	assert.equal(d.code, 9876);
	assert.equal(d.source, 'SilicTS');
	assert.match(d.message, /Choose int/);
	assert.equal(f.documents.get(path.join(nested, 'silicts.json'))[0].severity, 1);
	assert.equal(f.documents.size, 2);
	f.listeners.change({ document: { uri: uri(path.join(nested, 'src/a.ts')) }, contentChanges: [{}] });
	assert.equal(f.documents.size, 0);
});

test('offline checks on save run with the development checkout and source launcher', async t => {
	const prefix = ['--from-source', 'SilicTS checkout'];
	const f = await fixture(t, { resolveProject: async () => ({ exe: 'source launcher', prefix }) });
	await f.save('src/main.ts');
	await sleep(30);
	assert.equal(f.logs[0][0], 'source launcher');
	assert.deepEqual(f.logs[0][1], [...prefix, 'check', '--project', f.root, '--offline']);
});

test('an edit, manager change or explicit task supersedes the background check', async t => {
	let release;
	const f = await fixture(t, { resolveProject: () => new Promise(resolve => { release = resolve; }) });
	await f.save('src/main.ts');
	await sleep(20);
	f.reset();
	release({ exe: 'old' });
	await sleep(10);
	assert.equal(f.logs.length, 0);
	let signal;
	f.cli.run = (_exe, _args, options) => {
		signal = options.signal;
		return new Promise(resolve => { release = resolve; });
	};
	await f.save('src/main.ts');
	await sleep(20);
	release({ exe: 'current' });
	await sleep(10);
	f.listeners.task({ execution: { task: { definition: { type: 'silicts', project: f.root } } } });
	assert.equal(signal.aborted, true);
	release({ diagnostics: [{ message: 'late error' }] });
	await sleep(10);
	assert.equal(f.documents.size, 0);
});

test('skip untrusted, remote, disabled, generated, unrelated, dirty and busy project saves', async t => {
	const f = await fixture(t);
	f.workspace.isTrusted = false;
	await f.save('src/main.ts');
	f.workspace.isTrusted = true;
	f.vscode.env.remoteName = 'ssh';
	await f.save('src/main.ts');
	f.vscode.env.remoteName = undefined;
	f.workspace.enabled = false;
	await f.save('src/main.ts');
	f.workspace.enabled = true;
	for (const file of ['out/a.ts', '.silicts/x.tsx', 'node_modules/pkg/main.ts', 'notes.md']) await f.save(file);
	await sleep(20);
	f.workspace.textDocuments = [{ isDirty: true, uri: uri(path.join(f.root, 'src/app.tsx')) }];
	await f.save('src/main.ts');
	await sleep(20);
	f.workspace.textDocuments = [];
	f.vscode.tasks.taskExecutions.push({ task: { definition: { type: 'silicts', project: f.root } } });
	await f.save('silicts.json');
	await sleep(20);
	assert.deepEqual(f.logs, []);
	f.vscode.tasks.taskExecutions = [];
	await f.save('silicts.lock.json');
	await sleep(20);
	assert.equal(f.logs.length, 1);
	assert.equal(f.logs[0][0], 'chosen');
});

test('CLI check errors retain structured diagnostics only when requested', async () => {
	const reply = {
		protocolVersion: 1, command: 'check', status: 'error',
		diagnostics: [{ file: 'src/main.ts', message: 'Example error', code: 'TS123' }],
	};
	const args = ['-e', 'console.log(' + JSON.stringify(JSON.stringify(reply)) + '); process.exitCode=1', '--'];
	assert.deepEqual(await host.run(process.execPath, args, { diagnostics: true }), reply);
	await assert.rejects(host.run(process.execPath, args), /Example error/);
});

test('the offline reference follows exports, ambient aliases, overloads, classes, boards and starter files', async t => {
	const ref = editorReference();
	assert.ok(Object.keys(ref.modules).every(m => m.startsWith('@silicts/')));
	const items = insights.choices(ref);
	const text = (mod, name) => items.find(i => i.label === name && i.description === mod).text();
	assert.match(text('@silicts/ui', 'Slider'), /0\.\.100[\s\S]*onChange\?: \(value: int\) => void/);
	assert.match(text('@silicts/widgets', 'Video'), /VideoRef/);
	assert.match(text('@silicts/hardware', 'openSpi'), /function openSpi\(options: SpiOptions\): SpiBus/);
	assert.match(text('@silicts/core', 'state'), /state\(value: string\)[\s\S]*state\(value: boolean\)/);
	assert.match(text('@silicts/thread', 'Thread'), /static spawn/);
	assert.doesNotMatch(JSON.stringify(ref), /[A-Z]:[\\/]|\/Users\/|\/home\//);
	assert.equal(ref.boards['hosyond-esp32s3-2.8cap'].pins.TOUCH_SDA, ref.boards.ES3C28P.pins.TOUCH_SDA);
	assert.equal(ref.boards['waveshare-esp32-s3-touch-lcd-1.28'].display.width, 240);
	assert.deepEqual(ref.chips.esp32c6.cpuFrequenciesMHz, [80, 120, 160]);
	assert.equal(ref.chips.esp32p4.name, 'ESP32-P4');
	assert.deepEqual(ref.chips.imxrt1062.cpuFrequenciesMHz, [600]);
	const root = await app(t);
	await fs.writeFile(path.join(root, 'silicts.lock.json'), JSON.stringify({ engine: { version: ref.version }, target: 'ES3C28P' }));
	const doc = await insights.projectMarkdown(root, ref);
	assert.match(doc, /ES3C28P[\s\S]*TOUCH_SDA[\s\S]*@silicts\/ui[\s\S]*touch-counter\/src\/app\.tsx/);
	assert.doesNotMatch(doc, /user-private-|missing or differs/);
	await fs.writeFile(path.join(root, 'silicts.lock.json'), '{}');
	assert.match(await insights.projectMarkdown(root, ref), /missing or differs/);
});

test('an installed extension serves both Markdown views from its package without calling a CLI or editing the app', async t => {
	const { root, vscode, context, config, workspace, logs } = await fixture(t);
	const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'SilicTS packaged reference '));
	t.after(() => fs.rm(folder, { recursive: true, force: true }));
	const source = path.join(folder, 'insights.cjs');
	await fs.copyFile(new URL('../tools/vscode-extension/insights.cjs', import.meta.url), source);
	const manifest = { version: '1.2.3', boards: {}, examples: [], numeric: 'test numbers', modules: {
		'@silicts/ui': [{ name: 'Slider', doc: 'test control', signature: 'function Slider()' }],
	} };
	await fs.writeFile(path.join(folder, 'sdk-reference.json'), JSON.stringify(manifest));
	const { default: installed } = await import(pathToFileURL(source).href);
	let provider, close;
	const views = [];
	const listen = () => ({ dispose() {} });
	workspace.registerTextDocumentContentProvider = (scheme, value) => {
		assert.equal(scheme, 'silicts-reference');
		provider = value;
		return listen();
	};
	workspace.onDidCloseTextDocument = handler => { close = handler; return listen(); };
	workspace.openTextDocument = uri => ({ uri, text: provider.provideTextDocumentContent(uri) });
	vscode.Uri.from = ({ scheme, path, query }) => ({ scheme, path, toString: () => scheme + path + query });
	vscode.ExtensionMode = { Development: 2, Test: 3 };
	vscode.window = {
		showQuickPick: items => items.find(item => item.label === 'Slider'),
		showTextDocument: doc => views.push(doc),
	};
	const commands = installed.register(vscode, context, config);
	await commands.sdkDocs();
	await commands.projectHelp(uri(root));
	assert.match(views[0].text, /SDK 1\.2\.3[\s\S]*test control/);
	assert.match(views[1].text, /project context[\s\S]*@silicts\/ui/);
	assert.equal(views[0].uri.scheme, 'silicts-reference');
	close(views[0]);
	assert.equal(provider.provideTextDocumentContent(views[0].uri), undefined);
	assert.deepEqual(await fs.readdir(root), ['silicts.json']);
	assert.deepEqual(logs, []);
});
