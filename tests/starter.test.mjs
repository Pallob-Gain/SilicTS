// SilicTS starter generation and offline editor smoke tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileFileArtifact } from '../compiler/index.mjs';
import { readProject } from '../compiler/numeric-config.mjs';
import { createStarter, prepareEditor, projectTsconfig } from '../tools/starter.mjs';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-starter-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

test('starter attribution follows the template and leaves the app license to its author', async t => {
	const root = fixture(t);
	const license = fs.readFileSync(new URL('../LICENSE', import.meta.url), 'utf8');
	for (const template of ['hello', 'touch-counter']) {
		const app = path.join(root, template);
		await createStarter(app, { template });
		assert.equal(fs.readFileSync(path.join(app, 'LICENSE-SilicTS.txt'), 'utf8'), license);
		assert.equal(fs.existsSync(path.join(app, 'LICENSE')), false);
		assert.match(fs.readFileSync(path.join(app, 'src/main.ts'), 'utf8'), /LICENSE-SilicTS\.txt/);
	}
});

test('Touch Counter compiles from a standalone project with desktop, rectangular and round display defaults', async t => {
	const root = fixture(t);
	for (const target of ['desktop', 'ES3C28P', 'waveshare-esp32-s3-touch-lcd-1.28']) {
		const app = path.join(root, 'Touch Counter ' + target);
		const file = await createStarter(app, target === 'desktop' ? {} : { target });
		const project = readProject(path.join(app, 'src'));
		assert.deepEqual(project.diagnostics, []);
		assert.equal(project.configFile, file);
		assert.equal(project.name, path.basename(app));
		assert.equal(project.target, target);
		const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
		assert.equal(manifest.assets, 'embedded');
		assert.equal(manifest.warningsAsErrors, false);
		assert.deepEqual(manifest.build, {
			console: 'uart', coreDebugLevel: 'info', cpuFrequency: 'highest', usbDfuOnBoot: false,
			performanceProfile: 'baseline', opt: 2, mode: 'aot', panicSites: 'device', h264Decoder: 'esp-h264',
		});
		assert.deepEqual(project.build, manifest.build);
		assert.deepEqual(project.entries, [path.join(app, 'src/main.ts')]);
		const artifact = compileFileArtifact(project.entries[0], { projectRoot: app, libraryRoot: app, target: project.target });
		assert.deepEqual(artifact.warnings, []);
		assert.ok(artifact.binary.length > 0);
	}
});

test('the starter resolves SDK hover text, local schema and VS Code commands without installing dependencies', async t => {
	const root = fixture(t);
	const file = await createStarter(root);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf8')), projectTsconfig());
	const schema = JSON.parse(fs.readFileSync(file, 'utf8')).$schema;
	assert.equal(fs.readFileSync(path.join(root, schema), 'utf8'), fs.readFileSync('docs/spec/silicts.schema.json', 'utf8'));
	const tasks = JSON.parse(fs.readFileSync(path.join(root, '.vscode/tasks.json'), 'utf8')).tasks;
	assert.deepEqual(tasks.map(task => [task.command, ...task.args]), [['silicts', 'check'], ['silicts', 'sim']]);
	assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /^\/\.silicts\/$/m);

	const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.json'), {}, ts.sys);
	assert.deepEqual(config.errors, []);
	const service = ts.createLanguageService({
		...ts.sys,
		getCurrentDirectory: () => root,
		useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
		getCompilationSettings: () => config.options,
		getScriptFileNames: () => config.fileNames,
		getScriptVersion: () => '1',
		getScriptSnapshot(file) {
			const text = ts.sys.readFile(file);
			if (text !== undefined) return ts.ScriptSnapshot.fromString(text);
		},
		getDefaultLibFileName: ts.getDefaultLibFilePath,
	});
	t.after(() => service.dispose());
	assert.deepEqual(ts.getPreEmitDiagnostics(service.getProgram()).map(d => d.messageText), []);
	const main = path.join(root, 'src/main.ts');
	const hover = service.getQuickInfoAtPosition(main, fs.readFileSync(main, 'utf8').indexOf('createDisplay('));
	assert.match(ts.displayPartsToString(hover.displayParts), /createDisplay\(options\?: DisplayOptions\): Display/);
	assert.match(ts.displayPartsToString(hover.documentation), /display defaults/);
});

test('examples share the starter settings and only load the selected SDK after copying', async t => {
	const root = fixture(t);
	const source = path.join(root, 'checkout/examples/counter');
	const copy = path.join(root, 'separate app');
	const config = JSON.stringify(projectTsconfig(), null, '\t') + '\n';
	fs.mkdirSync(path.join(source, 'src'), { recursive: true });
	fs.writeFileSync(path.join(source, 'tsconfig.json'), config);
	fs.writeFileSync(path.join(source, 'src/main.ts'), "import { createDisplay } from '@silicts/display'; createDisplay();");
	fs.writeFileSync(path.join(source, 'config.example.ts'), "export const title = 'Counter';");
	await prepareEditor(source, { tasks: false, checkout: true });
	assert.equal(fs.existsSync(path.join(source, '.vscode')), false);

	// Copy the tracked files, as a user would. A neighboring Node project
	// must not supply any of the globals that the selected SDK provides.
	fs.cpSync(source, copy, { recursive: true, filter: file => path.basename(file) !== '.silicts' });
	const foreign = path.join(root, 'node_modules/@types/foreign');
	fs.mkdirSync(foreign, { recursive: true });
	fs.writeFileSync(path.join(foreign, 'index.d.ts'), 'declare const console: string;');
	const engineRoot = path.join(root, 'portable engine');
	for (const name of ['sdk', 'docs/spec/silicts.schema.json'])
		fs.cpSync(path.resolve(name), path.join(engineRoot, name), {
			recursive: true, filter: file => fs.statSync(file).isDirectory() || /\.(ts|json)$/.test(file),
		});
	await prepareEditor(copy, { engineRoot });
	for (const app of [source, copy]) {
		const file = path.join(app, 'tsconfig.json');
		assert.equal(fs.readFileSync(file, 'utf8'), config);
		const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, ts.sys);
		assert.deepEqual(parsed.errors, []);
		assert.deepEqual(parsed.options.plugins ?? [], app === source ? [{ name: '@silicts/typescript-plugin' }] : []);
		const program = ts.createProgram(parsed.fileNames, parsed.options);
		assert.ok(program.getSourceFile(path.join(app, 'config.example.ts')));
		assert.ok(program.getSourceFile(path.resolve(app === source ? '.' : engineRoot, 'sdk/display/index.ts')));
		assert.ok(!program.getSourceFile(path.join(foreign, 'index.d.ts')));
		assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => d.messageText), []);
	}
});

test('restore includes declared flat entries alongside src without storing absolute app paths', async t => {
	const root = fixture(t);
	const entry = path.join(root, 'main.tsx');
	fs.writeFileSync(entry, 'export const flat = true;');
	await prepareEditor(root, { entries: [entry], tasks: false });
	const file = path.join(root, 'tsconfig.json');
	assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).include.includes('main.tsx'));
	const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, ts.sys);
	assert.ok(parsed.fileNames.some(file => path.resolve(file) === entry));
});

test('init refuses nonempty folders and regenerating local editor metadata preserves user files', async t => {
	const root = fixture(t);
	const app = path.join(root, 'app');
	await createStarter(app);
	const custom = ['src/main.ts', 'tsconfig.json', '.vscode/tasks.json'];
	for (const file of custom) fs.writeFileSync(path.join(app, file), 'user content');
	await assert.rejects(createStarter(app), /empty directory/);
	fs.rmSync(path.join(app, '.silicts'), { recursive: true });
	await prepareEditor(app);
	assert.ok(fs.existsSync(path.join(app, '.silicts/tsconfig.json')));
	for (const file of custom) assert.equal(fs.readFileSync(path.join(app, file), 'utf8'), 'user content');
});

test('editor setup refuses linked output directories', async t => {
	const root = fixture(t);
	const other = path.join(root, 'other');
	fs.mkdirSync(other);
	for (const folder of ['.silicts', '.vscode']) {
		const app = path.join(root, 'app-' + folder);
		fs.mkdirSync(app);
		fs.symlinkSync(other, path.join(app, folder), process.platform === 'win32' ? 'junction' : 'dir');
		await assert.rejects(prepareEditor(app), /directory/);
		assert.deepEqual(fs.readdirSync(other), []);
	}
});

test('Blink and Analog Read compile with checked physical GPIOs and no GUI source', async t => {
	const root = fixture(t);
	for (const [target, template, pin, selected] of [
		['teensy41', 'blink', undefined, 'STATUS_LED'],
		['teensy41', 'analog-read', '14', 'GPIO14'],
		['uvm-esp32c2-reference', 'analog-read', '0', 'GPIO0'],
		['uvm-esp32c5-reference', 'analog-read', '4', 'GPIO4'],
		['uvm-esp32h2-reference', 'analog-read', '1', 'GPIO1'],
		['uvm-esp32p4-reference', 'blink', undefined, 'STATUS_LED'],
		['esp32', 'blink', '4', 'GPIO4'],
		['esp32c3', 'blink', '0', 'GPIO0'],
		['esp32s3', 'blink', '2', 'GPIO2'],
		['esp32', 'analog-read', '36', 'GPIO36'],
		['esp32s2', 'analog-read', '1', 'GPIO1'],
		['esp32c3', 'analog-read', '0', 'GPIO0'],
		['esp32c6', 'analog-read', '6', 'GPIO6'],
		['esp32p4', 'analog-read', '16', 'GPIO16'],
		['ES3C28P', 'analog-read', '2', 'GPIO2'],
		['desktop', 'analog-read', '1', 'GPIO1'],
	]) {
		const app = path.join(root, template + '-' + target);
		const manifest = JSON.parse(fs.readFileSync(await createStarter(app, { target, template, pin }), 'utf8'));
		if (target === 'teensy41') assert.equal(manifest.build.console, 'usb');
		const file = path.join(app, 'src/main.ts');
		const code = fs.readFileSync(file, 'utf8');
		assert.ok(code.includes('target.pins.' + selected), target);
		assert.match(code, /LICENSE-SilicTS\.txt/);
		assert.ok(!fs.existsSync(path.join(app, 'src/app.tsx')));
		const artifact = compileFileArtifact(file, { projectRoot: app, libraryRoot: app, target });
		assert.deepEqual(artifact.warnings, [], target);
		assert.ok(artifact.binary.length > 0);
	}
});

test('starter pin validation rejects unavailable resources before creating files', async t => {
	const app = path.join(fixture(t), 'invalid');
	for (const [target, template, pin] of [
		['nologo_esp32s3_pico', 'blink'], ['esp32s3', 'blink', '48'],
		['esp32', 'blink'], ['esp32', 'blink', '1'], ['esp32', 'blink', '34'], ['esp32c3', 'blink', '9'],
		['ES3C28P', 'blink', '1'], ['desktop', 'hello', '2'], ['teensy41', 'analog-read', '1'],
		['esp32s3', 'analog-read'], ['esp32s3', 'analog-read', '3'], ['ES3C28P', 'analog-read', '21'],
		['desktop', 'blink', '1 + 2'],
	]) {
		await assert.rejects(createStarter(app, { target, template, pin }), /--pin|ADC input/);
		assert.ok(!fs.existsSync(app));
	}
});

test('the default project works without onboard touch or display and rejects unknown templates', async t => {
	const app = fixture(t);
	const target = 'uvm-esp32s3-reference';
	await assert.rejects(createStarter(app, { template: '../hello' }), /Unknown template/);
	await createStarter(app, { target });
	assert.equal(fs.existsSync(path.join(app, 'src/app.tsx')), false);
	const artifact = compileFileArtifact(path.join(app, 'src/main.ts'), { projectRoot: app, libraryRoot: app, target });
	assert.deepEqual(artifact.warnings, []);
	assert.ok(artifact.binary.length > 0);
});

test('uninstalled checkout examples do not block a first build or mask a missing import', t => {
	const root = fixture(t);
	const config = path.join(root, 'silicts.json');
	const registry = { format: 'uvm-libraries-v1', libraries: [
		{ id: 'optional', manifest: '.uvm/libraries/optional/binding.json' },
	] };
	fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1, name: 'samples', kind: 'workspace', members: ['examples/*/silicts.json'] }));
	fs.writeFileSync(path.join(root, 'uvm.lock.json'), JSON.stringify(registry));
	const entry = path.join(root, 'examples/plain/src/main.ts');
	fs.mkdirSync(path.dirname(entry), { recursive: true });
	fs.writeFileSync(entry, "console.log('Hello');");
	assert.ok(compileFileArtifact(entry).binary.length);
	fs.writeFileSync(entry, "import { f } from '@silicts-libs/optional'; f();");
	assert.throws(() => compileFileArtifact(entry), /@silicts-libs\/optional/);
	// A partial installation and missing pins in an ordinary app are errors.
	const partial = path.join(root, '.uvm/libraries/optional');
	fs.mkdirSync(partial, { recursive: true });
	assert.throws(() => compileFileArtifact(entry), /Native bindings for optional are missing/);
	fs.rmdirSync(partial);
	fs.unlinkSync(config);
	assert.throws(() => compileFileArtifact(entry), /Native bindings for optional are missing/);
});
