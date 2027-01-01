// SilicTS in-memory editing checks and offline reference. MIT.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { compileFileArtifact } from '../compiler/index.mjs';
import { editorReference } from '../tools/editor-reference.mjs';
import live from '../tools/vscode-extension/live.cjs';
import insights from '../tools/vscode-extension/insights.cjs';

const ref = editorReference();
const target = 'ES3C28P';
const file = String.raw`D:\nested app\src\app.tsx`;
const analyze = (source, board = target) => live.analyze(file, source, ref, { target: board });
const hardware = `import { gpio, adc, pwm, pcnt, openI2c, uart } from '@silicts/hardware';
import { target as hw } from '@silicts/target';
`;
const component = `import { Slider as Volume } from '@silicts/ui';
const el = <Volume value={50} />;`;

test('hover and import, prop, method and alias completions use SDK declarations and scoped imports', () => {
	const model = analyze(component);
	const slider = model.hover(component.lastIndexOf('Volume') + 1);
	assert.equal(slider.name, 'Slider');
	assert.match(insights.describe(slider), /0\.\.100[\s\S]*onChange\?: \(value: int\) => void[\s\S]*color[\s\S]*<Slider/);
	assert.match(model.hover(component.indexOf('value') + 1).doc, /percentage/);
	assert.deepEqual(model.completions(component.indexOf('/>')).map(e => e.name), ['enabled', 'onChange', 'style']);
	const imp = "import {  } from '@silicts/ui';";
	assert.ok(analyze(imp).completions(imp.indexOf('  ') + 1).find(e => e.name === 'Slider')?.examples.length);
	const pin = hardware + 'hw.pins.';
	const aliases = analyze(pin).completions(pin.length);
	assert.match(aliases.find(e => e.name === 'BUTTON').doc, /Reserved.*BOOT/);
	assert.match(analyze(pin + 'TOUCH_SDA').hover(pin.length + 1).signature, /GPIO16/);
	const method = hardware + 'adc.';
	assert.match(analyze(method).completions(method.length)[0].doc, /ADC1/);
	const ns = "import * as controls from '@silicts/ui'; const el=<controls.Slider value={0}/>;";
	assert.equal(analyze(ns).hover(ns.indexOf('Slider') + 1).name, 'Slider');
});

test('the packaged Slider and GPIO snippets compile against the same SDK on a board target', async t => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'SilicTS SDK examples '));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const options = { projectRoot: root, libraryRoot: root, target };
	const example = (module, name) => ref.modules[module].find(e => e.name === name)
		.examples[0].split('\n').slice(1, -1).join('\n');
	const main = path.join(root, 'main.ts');
	await fs.writeFile(path.join(root, 'app.tsx'), example('@silicts/ui', 'Slider'));
	await fs.writeFile(main, ref.examples.find(e => e.file === 'touch-counter/src/main.ts').code);
	assert.ok(compileFileArtifact(main, options).binary.length);
	await fs.writeFile(main, example('@silicts/hardware', 'output'));
	assert.ok(compileFileArtifact(main, options).binary.length);
});

test('live annotation diagnostics use exact UTF-16 ranges and ignore strings, comments, shadowed names and unrelated APIs', () => {
	const text = hardware + `// 💡 any, unknown, number, gpio.input({pin:0})
const str = "number";
function check(gpio: Device, hw: Target, a: any, b: unknown): number {
	gpio.output({pin:0}); return hw.pins.BUTTON;
}
const other = { output(options: object) {} }; other.output({pin:0});`;
	const issues = analyze(text).issues;
	assert.deepEqual(issues.map(i => [i.code, text.slice(i.start, i.end)]),
		[[98001, 'any'], [98014, 'unknown'], [98017, 'number']]);
	assert.deepEqual(analyze("import { gpio } from 'device'; gpio.input({ pin: 0 });").issues, []);
});

test('board checks distinguish aliases, exposure, reservations, capability, pin sharing, bus wiring and channel limits', () => {
	const text = hardware + `const pin = hw.pins.GPIO2;
gpio.output({pin:hw.pins.BUTTON});
gpio.output({pin:hw.pins.GPO2});
gpio.input({pin:25});
adc.open({pin:14});
gpio.output({pin});
gpio.input({pin:2});
openI2c({port:'I2C0',pins:{sda:16,scl:15}});
openI2c({port:'I2C0',pins:{sda:hw.pins.AUDIO_SDA,scl:3}});
uart.open({port:'UART9',pins:{tx:4,rx:5}});
pwm.open({pin:6,frequencyHz:2000,channel:4});
pcnt.openEncoder({ pins: { a: 7, b: 7 } });
`;
	const report = analyze(text).issues;
	assert.deepEqual(report.map(i => i.code),
		['SIL-PIN', 'SIL-ALIAS', 'SIL-PIN', 'SIL-PIN', 'SIL-CLAIM', 'SIL-CLAIM', 'SIL-CLAIM', 'SIL-PORT', 'SIL-PORT', 'SIL-CLAIM']);
	assert.match(report[0].message, /reserved.*BOOT/);
	assert.match(report[2].message, /not exposed/);
	assert.match(report[3].message, /ADC1/);
	assert.match(report[4].message, /GPIO2.*line 8/);
	assert.match(report[5].message, /I2C0/);
	assert.match(report[6].message, /GPIO16/);
	assert.match(report[8].message, /LEDC/);
	assert.deepEqual(analyze(text, 'installed-board').issues, []);
	assert.deepEqual(analyze(hardware + 'gpio.output({pin:0});', 'desktop').issues, []);
	assert.deepEqual(analyze(hardware + 'gpio.output({pin:0, ...other}); adc.open({pin:readPin()});').issues, []);
});

test('display diagnostics use installed catalog defaults and leave explicit custom manifest paths to the compiler', () => {
	const display = "import { createDisplay as screen } from '@silicts/display';";
	assert.deepEqual(analyze(display + 'screen();').issues, []);
	assert.deepEqual(analyze(display + "screen({driver:'./external/driver.json'});").issues, []);
	assert.match(analyze(display + "screen({driver:'virtual'});").issues[0].message, /desktop.*ili9341/);
	assert.match(analyze(display + "screen({driver:'st7789'});").issues[0].message, /SPI connection/);
	assert.ok(analyze(display + "screen({driver:'ili9349'});").issues[0].warning);
	assert.deepEqual(analyze(display + "screen({driver:'virtual'});", 'desktop').issues, []);
});

test('the VSIX can resolve its bundled parser with no checkout or installed SDK', async t => {
	const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'SilicTS packaged live '));
	t.after(() => fs.rm(folder, { recursive: true, force: true }));
	await fs.copyFile(new URL('../tools/vscode-extension/live.cjs', import.meta.url), path.join(folder, 'live.cjs'));
	await fs.copyFile(new URL(import.meta.resolve('typescript')), path.join(folder, 'typescript.cjs'));
	const { default: installed } = await import(pathToFileURL(path.join(folder, 'live.cjs')).href);
	assert.equal(installed.analyze(file, 'let n: number;', ref, { target }).issues[0].code, 98017);
});

// Exercise the providers and their asynchronous edit lifecycle without VS Code.
function editor(t, options = {}) {
	const hooks = {}, providers = {}, results = new Map(), commands = {};
	const uri = { scheme: 'file', fsPath: file };
	let text = 'const id: number = 0;';
	const doc = {
		uri, version: 1, isDirty: true, getText: span => span ? text.slice(span.start, span.end) : text,
		positionAt: n => n, offsetAt: p => p,
	};
	const noop = () => ({ dispose() {} });
	const listen = key => value => { hooks[key] = value; return noop(); };
	const workspace = {
		isTrusted: true, enabled: true, textDocuments: [doc], getConfiguration: () => ({ get: () => workspace.enabled }),
		onDidOpenTextDocument: listen('open'), onDidCloseTextDocument: listen('close'), onDidChangeTextDocument: listen('edit'),
		onDidChangeConfiguration: listen('config'), onDidChangeWorkspaceFolders: listen('workspace'),
		createFileSystemWatcher: () => ({ ...noop(), onDidCreate: listen('created'), onDidDelete: listen('deleted'), onDidChange: listen('board') }),
	};
	const vscode = {
		workspace, env: {}, commands: { registerCommand(name, callback) { commands[name] = callback; return noop(); } },
		languages: {
			createDiagnosticCollection: () => ({
				set: (uri, list) => results.set(uri, list), delete: uri => results.delete(uri), dispose: () => results.clear(),
			}),
			registerHoverProvider(_selector, provider) { providers.hover = provider.provideHover; return noop(); },
			registerCompletionItemProvider(_selector, provider) { providers.complete = provider.provideCompletionItems; return noop(); },
			registerCodeActionsProvider(_selector, provider) { providers.fixes = provider.provideCodeActions; return noop(); },
		},
		DiagnosticSeverity: { Warning: 1, Error: 0 }, CodeActionKind: { QuickFix: 'quickfix' }, CompletionItemKind: { Field: 5 },
		Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
		Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
		MarkdownString: class { constructor(value) { this.value = value; } }, Hover: class { constructor(doc) { this.doc = doc; } },
		CompletionItem: class { constructor(label) { this.label = label; } }, CodeAction: class { constructor(title) { this.title = title; } },
		WorkspaceEdit: class { replace(...args) { this.replacement = args; } },
	};
	const context = { subscriptions: [] };
	const published = live.register(vscode, context, {
		load: async () => ref, locate: async () => ({ app: { kind: 'app', target } }), delay: 2, describe: insights.describe, ...options,
	});
	t.after(() => context.subscriptions.forEach(s => s.dispose()));
	function edit(value) {
		text = value;
		doc.version++;
		hooks.edit({ document: doc, contentChanges: [{}] });
	}
	return { published, doc, hooks, vscode, workspace, edit, providers, results };
}

test('quick fixes return explicit edits or review commands and never mutate buffers or trigger installations', async t => {
	const { doc, results, providers, edit, published } = editor(t);
	await sleep(25);
	const diagnostics = results.get(doc.uri);
	assert.equal(diagnostics[0].source, 'SilicTS');
	const fixes = await providers.fixes(doc, undefined, { diagnostics });
	assert.deepEqual(fixes.map(i => i.edit.replacement[2]), ['int', 'f32', 'f64', 'uint']);
	assert.equal(fixes[0].edit.replacement[0], doc.uri);
	assert.equal(doc.getText(fixes[0].edit.replacement[1]), 'number');
	assert.match(doc.getText(), /number/);
	edit('const id: int = 0;');
	assert.equal(results.size, 0);
	assert.deepEqual(await providers.fixes(doc, undefined, { diagnostics }), []);
	edit(hardware + 'gpio.input({pin:0});');
	await sleep(25);
	const [review] = await providers.fixes(doc, undefined, { diagnostics: results.get(doc.uri) });
	assert.equal(review.command.command, 'silicts.showBoard');
	assert.deepEqual(review.command.arguments, [target]);
	doc.isDirty = false;
	published([doc.uri]);
	assert.equal(results.size, 0);
	const [install] = await providers.fixes(doc, undefined, { diagnostics: [{ source: 'SilicTS', code: 'SIL1501' }] });
	assert.equal(install.command.command, 'silicts.installCore');
	edit("import { send } from '@silicts-libs/sample'; send('oops');");
	const native = { code: 2345, source: 'ts', range: { start: doc.getText().indexOf('oops') } };
	const [help] = await providers.fixes(doc, undefined, { diagnostics: [native] });
	assert.equal(help.command.command, 'silicts.nativeHelp');
	edit(component);
	const hover = await providers.hover(doc, component.lastIndexOf('Volume') + 1);
	assert.match(hover.doc.value, /Slider/);
	assert.equal(hover.doc.isTrusted, false);
	edit(hardware + 'hw.pins.');
	assert.match((await providers.complete(doc, doc.getText().length)).find(i => i.label === 'BUTTON').documentation.value, /BOOT/);
});

test('superseded lookups, settings, workspace changes, trust, remote windows and document close cannot leave stale errors', async t => {
	let release;
	const pending = new Promise(resolve => { release = resolve; });
	const { doc, hooks, edit, results, workspace, vscode } = editor(t, { load: () => pending });
	await sleep(20);
	edit('let n: int;');
	release(ref);
	await sleep(25);
	assert.deepEqual(results.get(doc.uri), []);
	edit('let n: number;');
	await sleep(25);
	assert.equal(results.get(doc.uri)[0].code, 98017);
	workspace.enabled = false;
	hooks.config({ affectsConfiguration: key => key === 'silicts.liveDiagnostics' });
	assert.equal(results.size, 0);
	workspace.enabled = true;
	workspace.isTrusted = false;
	hooks.workspace();
	await sleep(15);
	assert.equal(results.size, 0);
	workspace.isTrusted = true;
	vscode.env.remoteName = 'ssh';
	hooks.open(doc);
	await sleep(15);
	assert.equal(results.size, 0);
	vscode.env.remoteName = undefined;
	hooks.board();
	hooks.close(doc);
	await sleep(15);
	assert.equal(results.size, 0);
});
