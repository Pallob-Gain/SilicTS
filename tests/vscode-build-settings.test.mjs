// SilicTS VS Code build flags. Project license not selected.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import settings from '../tools/vscode-extension/build-settings.cjs';
import extension from '../tools/vscode-extension/extension.cjs';

const sample = new URL('../examples/display/', import.meta.url);
const folder = { scheme: 'file', fsPath: fileURLToPath(sample) };
const app = { kind: 'app', schemaVersion: 1, name: 'Panel', entries: ['src/main.ts'], target: 'ES3C28P' };

// Only the editor's in-memory copy can be changed.
function editor(text = JSON.stringify(app)) {
	const file = {}, picks = [], warnings = [];
	const doc = {
		version: 1, text, disk: text, saves: 0, edits: 0,
		getText: () => doc.text, positionAt: offset => offset,
		save() { doc.saves++; doc.disk = doc.text; doc.isDirty = false; return true; },
	};
	const vscode = {
		Uri: { joinPath(uri, name) { assert.equal(uri, folder); assert.equal(name, 'silicts.json'); return file; } },
		Range: class { constructor(from, to) { Object.assign(this, { from, to }); } },
		WorkspaceEdit: class {
			replace(uri, range, value) { assert.equal(uri, file); Object.assign(this, range, { value }); }
		},
		workspace: {
			openTextDocument(uri) { assert.equal(uri, file); return doc; },
			fs: { readFile: () => Buffer.from(doc.disk) },
			applyEdit({ from, to, value }) {
				doc.text = doc.text.slice(0, from) + value + doc.text.slice(to);
				doc.edits++; doc.version++; doc.isDirty = true;
				return true;
			},
		},
		window: {
			showWarningMessage: msg => warnings.push(msg),
			showQuickPick(items) {
				assert.ok(picks.length, 'unexpected prompt');
				const choice = picks.shift();
				if (typeof choice === 'function') return choice(items);
				if (choice === null) return;
				const item = items.find(i => (i.key ?? i.action ?? i.value) === choice);
				assert.ok(item, 'missing choice ' + choice);
				return item;
			},
		},
	};
	return { doc, picks, warnings, vscode, run: () => settings.configureBuild(vscode, folder) };
}

test('the actual Build Flags command edits the selected app without running a tool', async () => {
	const { vscode, doc, picks } = editor(readFileSync(new URL('silicts.json', sample), 'utf8'));
	const commands = {}, noop = () => {};
	Object.assign(vscode, {
		commands: { registerCommand: (id, fn) => { commands[id] = fn; } },
		tasks: { taskExecutions: [], onDidStartTask: noop, onDidEndTask: noop }, env: {}, StatusBarAlignment: { Left: 1 },
	});
	Object.assign(vscode.workspace, { workspaceFolders: [{ uri: folder }], isTrusted: true, onDidChangeWorkspaceFolders: noop,
		onDidChangeConfiguration: noop, getConfiguration: () => ({ inspect: noop }),
		createFileSystemWatcher: () => ({ onDidCreate: noop, onDidDelete: noop, onDidChange: noop }) });
	Object.assign(vscode.window, { createStatusBarItem: () => ({ show: noop, hide: noop }), onDidChangeActiveTextEditor: noop,
		showErrorMessage: msg => assert.fail(msg) });
	await extension.register(vscode, { subscriptions: [], globalState: new Map(), workspaceState: new Map() }, {});
	picks.push('assets', 'external', 'warningsAsErrors', true, 'opt', 0, 'cpuFrequency', 160, 'usbDfuOnBoot', false, 'save');
	const expected = JSON.parse(doc.text);
	await commands['silicts.buildFlags']();
	Object.assign(expected, { assets: 'external', warningsAsErrors: true });
	Object.assign(expected.build, { opt: 0, cpuFrequency: 160, usbDfuOnBoot: false });
	assert.deepEqual(JSON.parse(doc.disk), expected);
	assert.equal(doc.saves, 1);
	assert.equal(doc.edits, 1);
});

test('picker choices and defaults match the firmware schema, including profile-dependent cache', async () => {
	const { run, picks, doc } = editor();
	const schema = JSON.parse(readFileSync(new URL('../docs/spec/silicts.schema.json', import.meta.url)));
	const { assets, warningsAsErrors } = schema.oneOf.find(item => item.properties.kind.const === 'app').properties;
	const fields = { assets, warningsAsErrors, ...schema.$defs.build.properties };
	for (const [key, field] of Object.entries(fields)) {
		picks.push(items => {
			assert.deepEqual(items.filter(i => i.key).map(i => i.key).sort(), Object.keys(fields).sort());
			const item = items.find(i => i.key === key);
			assert.match(item.description, /default/);
			return item;
		}, ([initial, ...items]) => {
			assert.deepEqual(items.map(i => i.value), field.enum ?? [false, true]);
			assert.equal(initial.description, 'Current');
			assert.ok(initial.label.includes(items.find(i => i.value === (field.default ?? '16k')).label));
		});
	}
	picks.push('performanceProfile', 'speed', 'icache', ([initial]) => assert.match(initial.label, /32 KiB/), 'cancel');
	await run();
	assert.equal(picks.length, 0);
	assert.equal(doc.edits, 0);
});

test('the CPU picker uses the selected chip clocks and can repair an incompatible previous selection', async () => {
	for (const [target, allowed] of [['uvm-esp32h2-reference', [48, 64, 96]], ['uvm-esp32c6-reference', [80, 120, 160]], ['uvm-esp32p4-reference', [360]], ['teensy41', [600]]]) {
		const { doc, picks, vscode, warnings } = editor(JSON.stringify({ ...app, target, build: { cpuFrequency: 240 } }));
		picks.push('save', 'cpuFrequency', ([initial, ...items]) => {
			assert.equal(initial.value, undefined);
			assert.deepEqual(items.map(i => i.value), [...allowed, 'highest']);
			return items.find(i => i.value === allowed[0]);
		}, 'save');
		await settings.configureBuild(vscode, folder, allowed);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /CPU frequency/);
		assert.equal(JSON.parse(doc.disk).build.cpuFrequency, allowed[0]);
	}
});

test('append, change and reset preserve unrelated JSON, escapes, BOM and CRLF', async () => {
	const before = '\uFEFF{\r\n  "dependencies": {"build":"} {"},\r\n  ' + JSON.stringify(app).slice(1, -1) + '\r\n}\r\n';
	const { run, doc, picks } = editor(before);
	picks.push('console', 'uart', 'mode', 'vm', 'save');
	await run();
	assert.ok(doc.disk.includes('\r\n  "build": {\r\n    "console": "uart"'));
	picks.push('console', undefined, 'save');
	await run();
	assert.deepEqual(JSON.parse(doc.disk.slice(1)).build, { mode: 'vm' });
	picks.push('reset', null);
	await run();
	assert.equal(doc.edits, 2);
	picks.push('reset', 'save');
	await run();
	assert.equal(doc.disk, before);
});

test('asset packaging and warnings live at app level and preserve unrelated text on desktop', async () => {
	const before = '\uFEFF{\r\n  "entries": ["src/main.ts", "src/a,b.ts"],\r\n  "name": "Panel",\r\n' +
		'  "kind": "app", "schemaVersion": 1, "target": "desktop",\r\n' +
		'  "dependencies": {"assets":"\\u0031", "build":"{ , }"},\r\n  "build": { "console" : "usb" }\r\n}\r\n';
	const { run, doc, picks } = editor(before);
	picks.push('assets', items => {
		assert.match(items.find(item => item.value === 'embedded').detail, /\.uvm/);
		const external = items.find(item => item.value === 'external');
		assert.match(external.detail, /partition/);
		return external;
	}, 'warningsAsErrors', true, 'save');
	await run();
	assert.equal(doc.disk, before.replace('\r\n}\r\n', ',\r\n  "assets": "external",\r\n  "warningsAsErrors": true\r\n}\r\n'));
	picks.push(items => {
		const assets = items.find(i => i.key === 'assets');
		assert.equal(assets.label, 'Assets');
		assert.equal(assets.description, 'External');
		return assets;
	}, 'embedded', 'warningsAsErrors', false, 'save');
	await run();
	assert.equal(doc.disk, before.replace('\r\n}\r\n', ',\r\n  "assets": "embedded",\r\n  "warningsAsErrors": false\r\n}\r\n'));
	picks.push('assets', undefined, 'warningsAsErrors', undefined, 'save');
	await run();
	assert.equal(doc.disk, before);
});

test('reset removes only the configured flags even at the beginning and middle of a manifest', async () => {
	const { run, doc, picks } = editor('{"assets":"external","warningsAsErrors":true,"build":{"cpuFrequency":80},' + JSON.stringify(app).slice(1));
	picks.push('reset', 'save');
	await run();
	assert.deepEqual(JSON.parse(doc.disk), app);
	assert.equal(doc.edits, 1);
});

test('invalid top-level flags and misplaced firmware settings cannot be overwritten', async () => {
	for (const part of ['"assets":false', '"warningsAsErrors":"false"', '"assets":"other"',
		'"assets":"embedded","assets":"external"', '"build":{"assets":"external"}', '"build":{"warningsAsErrors":false}']) {
		const { run, doc, picks } = editor(JSON.stringify(app).slice(0, -1) + ',' + part + '}');
		picks.push('reset', 'save');
		await assert.rejects(run(), /build|duplicate|assets|warningsAsErrors/);
		assert.equal(doc.edits, 0);
	}
});

test('incompatible selections stay in the picker until corrected', async () => {
	const { run, doc, picks, warnings } = editor();
	picks.push('console', 'usb', 'usbDfuOnBoot', true, 'save', 'console', 'none',
		'panicSites', 'host', 'mode', 'vm', 'save', 'mode', 'aot', 'save');
	await run();
	assert.match(warnings[0], /USB DFU/);
	assert.match(warnings[1], /AOT/);
	assert.equal(doc.edits, 1);
	assert.deepEqual(JSON.parse(doc.disk).build, { console: 'none', usbDfuOnBoot: true, panicSites: 'host', mode: 'aot' });
});

test('never overwrite dirty, closed, changed or externally modified documents', async () => {
	for (const change of [{ isDirty: true }, { isClosed: true }, { version: 2 }, { disk: '{}' }]) {
		const { run, doc, picks } = editor();
		picks.push('opt', 's', items => { Object.assign(doc, change); return items.find(i => i.action === 'save'); });
		await assert.rejects(run(), /changed/);
		assert.equal(doc.edits, 0);
	}
	const { run, doc, picks, vscode } = editor();
	doc.isDirty = true;
	await assert.rejects(run(), /Save silicts/);
	doc.isDirty = false;
	const apply = vscode.workspace.applyEdit;
	vscode.workspace.applyEdit = edit => { apply(edit); doc.text += ' '; return true; };
	picks.push('opt', 3, 'save');
	await assert.rejects(run(), /before saving/);
	assert.equal(doc.saves, 0);
});

test('reject ambiguous or unsupported build settings without losing data', async () => {
	for (const build of ['null', '[]', '{"unknown":true}', '{"opt":"2"}', '{"opt":1,"opt":2}']) {
		const { run, doc, picks } = editor(JSON.stringify(app).slice(0, -1) + ',"build":' + build + '}');
		picks.push('reset', 'save');
		await assert.rejects(run(), /build|duplicate/);
		assert.equal(doc.edits, 0);
	}
});
