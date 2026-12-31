// SilicTS project examples. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readProject, listWorkspaceMembers } from '../compiler/numeric-config.mjs';
import { appBuildInputs } from '../compiler/project-identity.mjs';
import { projectDirectory } from '../compiler/libraries.mjs';
import { projectTsconfig } from '../tools/starter.mjs';

const root = path.resolve(import.meta.dirname, '..');
const folder = path.join(root, 'examples');
const workspace = readProject(root, { explicit: true });
const members = listWorkspaceMembers(workspace);
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('every runnable example is an independent application with the starter editor settings', () => {
	const examples = fs.readdirSync(folder, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'));
	assert.deepEqual(new Set(members), new Set(examples.map(d => path.join(folder, d.name, 'silicts.json'))));
	for (const file of members) {
		const app = readProject(file);
		assert.deepEqual(app.diagnostics, [], file);
		assert.equal(app.kind, 'app');
		assert.equal(app.name, path.basename(app.root));
		assert.equal(json(file).$schema, './.silicts/silicts.schema.json');
		assert.deepEqual(json(path.join(app.root, 'tsconfig.json')), projectTsconfig(), app.name);
		const { entry } = appBuildInputs(app);
		assert.match(path.relative(app.root, entry).replaceAll('\\', '/'), /^src\/main\.tsx?$/, app.name);
		for (const input of app.entries) assert.ok(fs.statSync(input).isFile(), input);
		const ignore = fs.readFileSync(path.join(app.root, '.gitignore'), 'utf8');
		assert.ok(ignore.includes('/.silicts/') && ignore.includes('/out/'), app.name);
		if (fs.existsSync(path.join(app.root, 'config.example.ts'))) assert.ok(ignore.includes('/config.ts'), app.name);
		// Inspect sources only. Never open an ignored config.ts or its output.
		const src = path.join(app.root, 'src');
		for (const name of fs.readdirSync(src, { recursive: true })) {
			if (!/\.[jt]sx?$/.test(name)) continue;
			const source = fs.readFileSync(path.join(src, name), 'utf8');
			for (const [, specifier] of source.matchAll(/\b(?:from|import)\s*['"](\.[^'"]+)['"]/g)) {
				const resolved = path.resolve(src, path.dirname(name), specifier);
				const rel = path.relative(app.root, resolved);
				assert.ok(!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep), file + ' imports ' + specifier);
			}
		}
	}
});

test('checkout build scripts and default project targets, entries and assets agree', () => {
	const seen = new Set();
	for (const script of Object.values(json(path.join(root, 'package.json')).scripts)) {
		const m = /silicts:build -- (examples\/([^/]+)\/src\/main\.tsx?) (.*?)-o /.exec(script);
		if (!m || seen.has(m[2])) continue;
		seen.add(m[2]);
		const project = readProject(path.join(folder, m[2]));
		const { entry, publicDir } = appBuildInputs(project);
		assert.equal(entry, path.join(root, m[1]));
		assert.equal(project.target, /--target (\S+)/.exec(m[3])?.[1] ?? 'desktop', m[2]);
		assert.equal(project.assets, m[3].includes('--assets external') ? 'external' : 'embedded', m[2]);
		assert.equal(!!publicDir, m[3].includes('--public-dir'), m[2]);
	}
	assert.ok(seen.size >= 39, 'Expected to inspect checkout build commands');
});

test('portable project resolution stops before unrelated parent bindings', t => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-parent-'));
	t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
	const app = path.join(temp, 'my-project');
	const entry = path.join(app, 'src/main.ts');
	fs.mkdirSync(path.dirname(entry), { recursive: true });
	fs.writeFileSync(path.join(temp, 'uvm.lock.json'), '{}');
	assert.equal(projectDirectory(entry), temp);
	assert.equal(projectDirectory(entry, app), app);
	assert.throws(() => projectDirectory(path.join(temp, 'outside.ts'), app), /inside the application/);
});
