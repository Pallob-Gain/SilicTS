// SilicTS project identity and editor boundaries. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { readNumericConfig, readProject, listWorkspaceMembers } from '../compiler/numeric-config.mjs';
import { compileFileArtifact } from '../compiler/index.mjs';
import { numericCategories } from '../compiler/numeric-warnings.mjs';
import plugin from '../tools/typescript-plugin/index.cjs';

const app = { schemaVersion: 1, kind: 'app', name: 'demo', target: 'desktop', entries: ['src/main.ts'] };
const workspace = { schemaVersion: 1, kind: 'workspace', name: 'demo', members: ['apps/*/silicts.json'] };

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-project-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	function write(name, value) {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
		return file;
	}
	return { root, write };
}

test('checkout declares two independent app targets and keeps the workspace target-free', () => {
	const project = readProject('.', { explicit: true });
	assert.deepEqual(project.diagnostics, []);
	assert.equal(project.kind, 'workspace');
	assert.equal(project.target, undefined);
	const members = listWorkspaceMembers(project);
	for (const [name, target] of [['display', 'ES3C28P'], ['buffer', 'uvm-esp32s3-reference']]) {
		const file = path.resolve('examples', name, 'silicts.json');
		assert.ok(members.includes(file));
		const settings = readProject(file);
		assert.deepEqual(settings.diagnostics, []);
		assert.equal(settings.target, target);
		assert.deepEqual(settings.entries, [path.join(path.dirname(file), 'main.ts')]);
	}
	const schema = JSON.parse(fs.readFileSync('docs/spec/silicts.schema.json', 'utf8'));
	assert.deepEqual(new Set(schema.$defs.numericWarnings.propertyNames.enum),
		new Set(['default', 'libraries', ...Object.values(numericCategories)]));
});

test('nearest identity is scoped to its own folder and explicit projects never fall back', t => {
	const { root, write } = fixture(t);
	write('silicts.json', workspace);
	const manifest = write('apps/one/silicts.json', { ...app, warningsAsErrors: true, assets: 'external' });
	const entry = write('apps/one/src/main.ts', 'throw new Error("metadata must not evaluate code");');
	const folder = path.dirname(entry);
	assert.deepEqual(readProject(folder, { root }), readProject(manifest));
	assert.deepEqual(readProject(entry, { root }), readProject(manifest));
	assert.deepEqual(readProject(folder, { root }), readNumericConfig(entry, root));
	assert.ok(readProject(folder, { explicit: true }).diagnostics.length);
	assert.ok(readProject(folder, { root: folder }).diagnostics.length);
	const settings = readNumericConfig(entry, root, { warningsAsErrors: false });
	assert.equal(settings.warningsAsErrors, false);
	assert.equal(settings.root, path.dirname(manifest));
	assert.equal(settings.assets, 'external');
	assert.equal(readProject(folder).warningsAsErrors, true);
	write('apps/one/silicts.json', { ...app, schemaVersion: 2 });
	assert.match(readProject(folder).diagnostics[0].messageText, /schemaVersion.*https:/);
	fs.unlinkSync(manifest);
	assert.equal(readProject(folder).kind, 'workspace');
	assert.ok(readProject(manifest).diagnostics.length);
});

test('discovery never overrides a checkout build target or chooses the file to compile', t => {
	const { root, write } = fixture(t);
	write('silicts.json', { ...app, target: 'ES3C28P' });
	write('src/main.ts', 'const x: number = 1;');
	const source = write('other.ts', 'function mixed(y:f32,d:f64){const result:f32=(y+d)*2;}');
	const warnings = target => compileFileArtifact(source, { projectRoot: root, target }).warnings.map(d => d.code);
	assert.deepEqual(warnings(), warnings('desktop'));
	assert.ok(warnings('ES3C28P').includes(98115));
});

test('workspace membership is declared, non-recursive, deduplicated and confined', t => {
	const { root, write } = fixture(t);
	const manifest = write('repo/silicts.json', { ...workspace, members: [...workspace.members, 'apps/a/silicts.json'] });
	const expected = write('repo/apps/a/silicts.json', app);
	write('repo/apps/out/silicts.json', app);
	write('repo/apps/node_modules/silicts.json', app);
	write('repo/apps/nested/more/silicts.json', app);
	write('repo/other/silicts.json', app);
	write('outside/silicts.json', app);
	const link = path.join(root, 'repo/apps/link');
	fs.symlinkSync(path.join(root, 'outside'), link, process.platform === 'win32' ? 'junction' : 'dir');
	assert.deepEqual(listWorkspaceMembers(readProject(manifest)), [expected]);
	assert.ok(readProject(link, { root: path.dirname(manifest) }).diagnostics.length);
	write('repo/apps/silicts.json', { ...app, entries: ['link/main.ts'] });
	assert.ok(readProject(path.dirname(link)).diagnostics.length);
});

test('v1 validates project roles, portable paths and settings without changing legacy files', t => {
	const { root, write } = fixture(t);
	const load = value => readProject(write('silicts.json', value));
	for (const kind of ['board', 'driver', 'core', 'library']) {
		const project = load({ schemaVersion: 1, name: 'demo', kind, manifest: 'metadata/source.json' });
		assert.deepEqual(project.diagnostics, []);
		assert.equal(project.manifest, path.join(root, 'metadata/source.json'));
	}
	for (const fields of [{ kind: 'other' }, { name: '' }, { kind: 'workspace' }, { members: ['x'] },
		{ entries: [] }, { target: undefined }, { dependencies: [] }, { assets: 'auto' }, { overrideSdk: 'local' },
		{ entries: ['../other.ts'] }, { entries: ['C:/other.ts'] }, { entries: ['/abs.ts'] },
		{ entries: ['src\\..\\other.ts'] }, { entries: ['**/main.ts'] }]) {
		const { diagnostics } = load({ ...app, ...fields });
		assert.ok(diagnostics.length && diagnostics.every(d => d.code === 98027 && d.file), JSON.stringify(fields));
	}
	for (const value of ['**/silicts.json', 'out/silicts.json', '../silicts.json', 'apps/*/config.json']) {
		assert.ok(load({ ...workspace, members: [value] }).diagnostics.length);
	}
	assert.deepEqual(load({ target: 'desktop', entries: ['src/main.ts'], legacy: 1 }).diagnostics, []);
});

test('a globally probed editor recognizes a nested app and clears stale target results', t => {
	const { root, write } = fixture(t);
	const configFilePath = write('tsconfig.json', { compilerOptions: {
		target: 'ESNext', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['**/*.ts'] });
	const file = write('nested/src/main.ts', 'export const onDisk = true;');
	const source = ts.createSourceFile(file, 'export function mixed(y:f32,d:f64){const result:f32=(y+d)*2;}', ts.ScriptTarget.ESNext);
	const program = { getSourceFile: () => source, getSourceFiles: () => [source], getCompilerOptions: () => ({ configFilePath }) };
	const editor = plugin({ typescript: ts }).create({ languageService: {
		getProgram: () => program, getSemanticDiagnostics: () => [],
	} });
	const codes = () => editor.getSemanticDiagnostics(file).map(d => d.code);
	assert.deepEqual(codes(), []);
	const marker = write('nested/silicts.json', app);
	assert.ok(codes().includes(98109));
	const timestamp = fs.statSync(marker).mtime;
	write('nested/silicts.json', { ...app, target: 'ES3C28P' });
	fs.utimesSync(marker, timestamp, timestamp);
	assert.ok(codes().includes(98115));
	fs.unlinkSync(marker);
	assert.deepEqual(codes(), []);
});
