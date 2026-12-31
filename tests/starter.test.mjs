// SilicTS starter generation and offline editor smoke tests. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileFileArtifact } from '../compiler/index.mjs';
import { readProject } from '../compiler/numeric-config.mjs';
import { createStarter, prepareEditor } from '../tools/starter.mjs';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-starter-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

test('Touch Counter compiles from a standalone project with either set of display defaults', async t => {
	const root = fixture(t);
	for (const target of ['desktop', 'ES3C28P']) {
		const app = path.join(root, 'Touch Counter ' + target);
		const file = await createStarter(app, target === 'desktop' ? {} : { target });
		const project = readProject(path.join(app, 'src'));
		assert.deepEqual(project.diagnostics, []);
		assert.equal(project.configFile, file);
		assert.equal(project.name, path.basename(app));
		assert.equal(project.target, target);
		assert.deepEqual(project.entries, [path.join(app, 'src/main.ts')]);
		const artifact = compileFileArtifact(project.entries[0], { projectRoot: app, target: project.target });
		assert.deepEqual(artifact.warnings, []);
		assert.ok(artifact.binary.length > 0);
	}
});

test('the starter resolves SDK hover text, local schema and VS Code commands without installing dependencies', async t => {
	const root = fixture(t);
	const file = await createStarter(root);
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
