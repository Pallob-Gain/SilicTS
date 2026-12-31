// SilicTS portable project resource and entry selection tests. Project license not selected.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileFileArtifact } from '../compiler/index.mjs';
import { readProject } from '../compiler/numeric-config.mjs';
import { appBuildInputs } from '../compiler/project-identity.mjs';
import { publicResources } from '../compiler/resources.mjs';
import { publishArtifact } from '../tools/managed-artifacts.mjs';
import { runSimulation } from '../tools/managed-sim.mjs';

const engineRoot = resolve(import.meta.dirname, '..');
const runtime = resolve(engineRoot, process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

async function fixture(t) {
	const base = await mkdtemp(join(tmpdir(), 'SilicTS public '));
	t.after(() => rm(base, { recursive: true, force: true }));
	const root = join(base, 'my app');
	await mkdir(join(root, 'src'), { recursive: true });
	await mkdir(join(base, 'public'));
	await writeFile(join(base, 'public', 'outside.txt'), 'unrelated project');
	async function app(entries, assets) {
		const manifest = { schemaVersion: 1, kind: 'app', name: 'fixture', target: 'desktop', entries, assets };
		await writeFile(join(root, 'silicts.json'), JSON.stringify(manifest));
		const project = readProject(join(root, 'src'));
		assert.deepEqual(project.diagnostics, []);
		return project;
	}
	return { base, root, app };
}

test('select a unique declared main or an explicit entry, never a parent public directory', async t => {
	const { root, app } = await fixture(t);
	const other = 'src/alternate.ts';
	for (const main of ['src/main.ts', 'src/main.tsx']) {
		const project = await app([other, main]);
		assert.deepEqual(appBuildInputs(project), { entry: join(root, main), publicDir: undefined });
		assert.equal(appBuildInputs(project, other).entry, join(root, other));
		assert.equal(appBuildInputs(project, 'src/missing.ts'), undefined);
	}
	assert.equal(appBuildInputs(await app([other])).entry, join(root, other));
	assert.equal(appBuildInputs(await app([other, 'main.ts'])), undefined);
	assert.equal(appBuildInputs(await app(['src/main.tsx', 'src/main.ts'])), undefined);
});

test('public/ files are available at their original routes in both storage modes', async t => {
	const { root, app } = await fixture(t);
	const css = 'body { color: red; }';
	await mkdir(join(root, 'public/site'), { recursive: true });
	await writeFile(join(root, 'public/site/main.css'), css);
	await writeFile(join(root, 'src/main.ts'), `import { info, read } from '@silicts/resources';
const sheet = info('/site/main.css');
if (sheet) console.log(read(sheet.id, 0, 4096).toString());
console.log(info('/outside.txt') === null);`);
	for (const assets of ['embedded', 'external']) {
		const project = await app(['src/main.ts'], assets);
		const { entry, publicDir } = appBuildInputs(project);
		const artifact = compileFileArtifact(entry, { target: project.target, assets: project.assets, publicDir, projectRoot: root });
		const outputDir = join(root, 'out', assets);
		const packageFile = join(outputDir, 'app.uvm');
		await publishArtifact(packageFile, artifact);
		assert.equal(artifact.assets.length, assets === 'embedded' ? 0 : 1);
		if (assets === 'external') assert.equal(await readFile(join(outputDir, artifact.assets[0].path), 'utf8'), css);
		const { snapshots } = await runSimulation({ runtime, projectRoot: root, outputDir, packageFile, headless: true });
		assert.deepEqual(snapshots[0].logs, [css, 'true']);
	}
});

test('a linked public directory or nested link cannot package files from outside the app', async t => {
	const { root, base, app } = await fixture(t);
	const project = await app(['src/main.ts']);
	const resources = () => publicResources(appBuildInputs(project).publicDir, 'external');
	const directory = join(root, 'public');
	const type = process.platform === 'win32' ? 'junction' : 'dir';
	await symlink(join(base, 'public'), directory, type);
	assert.throws(resources, /links/);
	await rm(directory);
	await mkdir(directory);
	await symlink(join(base, 'public'), join(directory, 'nested'), type);
	assert.throws(resources, /links/);
});
