// SilicTS registry tests. MIT, see LICENSE.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import catalog from '../tools/vscode-extension/catalog.cjs';
import { engineRoot } from '../tools/managed-project.mjs';
import { compileFileArtifact } from '../compiler/index.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { TYPED_AOT_ABI_VERSION } from '../tools/aot-lowering.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const lock = 'silicts.registry.lock.json';
const version = JSON.parse(fs.readFileSync(join(engineRoot, 'package.json'))).version;
const link = (from, to) => fs.symlinkSync(from, to, process.platform === 'win32' ? 'junction' : 'dir');

function fixture(t) {
	const base = fs.mkdtempSync(join(tmpdir(), 'SilicTS registry '));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const home = join(base, 'preview/engine'), project = join(base, 'app');
	fs.mkdirSync(join(home, 'tools/vscode-extension'), { recursive: true });
	fs.mkdirSync(join(home, 'registry'));
	fs.mkdirSync(join(project, 'src'), { recursive: true });
	for (const folder of ['compiler', 'hardware', 'node_modules']) link(join(engineRoot, folder), join(home, folder));
	for (const file of ['package.json', 'tools/vscode-extension/catalog.cjs', 'tools/managed-community.mjs',
		'tools/managed.mjs', 'tools/managed-project.mjs', 'tools/aot-lowering.mjs'])
		fs.copyFileSync(join(engineRoot, file), join(home, file));
	const engine = { version, packageVersion: CURRENT_PACKAGE_VERSION, aotAbiVersion: TYPED_AOT_ABI_VERSION,
		digest: digest('[]'), host: 'win32-x64', nodeVersion: process.versions.node, gtkVersion: '4.8.0' };
	fs.writeFileSync(join(home, 'preview.json'), JSON.stringify({ ...engine, files: [] }));
	const app = { schemaVersion: 1, kind: 'app', name: 'test', entries: ['src/main.ts'], target: 'desktop', dependencies: {} };
	fs.writeFileSync(join(project, 'silicts.json'), JSON.stringify(app));
	fs.writeFileSync(join(project, 'silicts.lock.json'), JSON.stringify({ schemaVersion: 1, target: app.target, engine, dependencies: {} }));
	// A separate reviewed snapshot exercises a board that the CLI has never seen.
	const entries = ['library', 'board', 'core'].map(kind => catalog.search('', kind)[0]);
	const [library, board, core] = entries;
	board.id = 'custom-s3';
	const responses = new Map();
	for (const p of entries) for (const f of p.files) {
		let bytes = fs.readFileSync(join(engineRoot, f.source));
		if (f.path === 'board.json') bytes = Buffer.from(JSON.stringify({ ...JSON.parse(bytes), id: board.id }));
		Object.assign(f, { sha256: digest(bytes), bytes: bytes.length });
		responses.set('https://raw.githubusercontent.com/' + p.repository + '/' + p.commit + '/' + f.source, bytes);
	}
	fs.writeFileSync(join(home, 'registry/catalog.json'), JSON.stringify({ schemaVersion: 1, packages: entries }));
	const cli = (...args) => {
		const child = spawnSync(process.execPath, ['tools/managed.mjs'], { cwd: home, encoding: 'utf8',
			input: JSON.stringify({ protocolVersion: 1, mode: 'preview', managerVersion: version, requestId: 'registry',
				cwd: project, project: join(project, 'silicts.json'), args: [...args, '--offline', '--json'] }) });
		assert.equal(child.status, 0, child.stdout + child.stderr);
		return JSON.parse(child.stdout);
	};
	const registry = createRequire(import.meta.url)(join(home, 'tools/vscode-extension/catalog.cjs'));
	const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
		assert.equal(options.redirect, 'error');
		assert.ok(responses.has(url), url);
		return new Response(responses.get(url));
	});
	return { project, registry, library, board, core, fetch, responses, cli };
}

test('offline search only returns reviewed pins and rejects unsafe metadata', t => {
	const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Search contacted the network'));
	assert.equal(catalog.search('esp32-s3', 'core')[0].id, 'esp32s3');
	assert.equal(catalog.search('crc-16', 'library')[0].id, 'pallob-gain.protocol');
	assert.equal(catalog.search('touchscreen', 'board')[0].id, 'ES3C28P');
	const reject = edit => {
		const p = catalog.search('', 'library')[0];
		edit(p);
		assert.throws(() => catalog.validate({ schemaVersion: 1, packages: [p] }), /Invalid registry/);
	};
	for (const value of ['../a.ts', 'a.ts:stream', 'NUL.ts', 'dir\\a.ts', '.git', 'install.cjs'])
		reject(p => { p.files[0].path = value; });
	reject(p => { p.repository = 'evil/repo'; });
	reject(p => { p.files[0].source = 'x/../../bad'; });
	reject(p => { p.files.push({ ...p.files[0], path: 'INDEX.ts' }); });
	reject(p => { p.commit = 'main'; });
	reject(p => { p.script = 'run'; });
	assert.equal(fetch.mock.callCount(), 0);
});

test('project pins survive offline restore, CLI verification, custom board selection and TS compilation', async t => {
	const { project, registry, library, board, core, fetch, cli } = fixture(t);
	assert.equal(cli('registry', 'search', 'crc-16').packages.length, 1);
	for (const p of [library, core, board]) await registry.install(p, { project });
	assert.equal(fetch.mock.callCount(), 6);
	const options = { project, offline: true };
	assert.equal((await registry.restore(options)).length, 3);
	await registry.install(library, options);
	assert.equal(fetch.mock.callCount(), 6);
	assert.equal(cli('registry', 'verify').packages.length, 3);
	assert.ok(cli('targets').targets.some(b => b.id === board.id && b.chip === 'esp32s3'));
	assert.equal(cli('target', board.id).target, board.id);
	const entry = join(project, 'src/main.ts');
	fs.writeFileSync(entry, "import { crc16 } from '../vendor/silicts/libraries/pallob-gain.protocol/index';\nconsole.log(crc16([1, 2, 3]));\n");
	const target = join(project, 'hardware/boards/custom-s3/board.json');
	assert.ok(compileFileArtifact(entry, { target, projectRoot: project }).binary.length > 0);
	const dir = join(project, 'hardware/boards/custom-s3');
	fs.renameSync(dir, join(project, 'backup'));
	await assert.rejects(registry.restore(options), /Missing .* offline/);
	assert.equal(fetch.mock.callCount(), 6);
	await registry.restore({ project });
	assert.equal(fetch.mock.callCount(), 8);
	assert.equal(registry.verify(options).length, 3);
});

test('tampered files, unreviewed version pins and hash mismatches fail closed', async t => {
	const { project, registry, library, fetch, responses } = fixture(t);
	const [url, original] = [...responses.entries()][0];
	responses.set(url, Buffer.alloc(original.length));
	await assert.rejects(registry.install(library, { project }), /integrity mismatch/);
	assert.ok(!fs.existsSync(join(project, lock)));
	assert.ok(!fs.existsSync(join(project, 'vendor')));
	responses.set(url, original);
	const { directory } = await registry.install(library, { project });
	const script = join(directory, 'index.ts');
	fs.writeFileSync(script, 'my edits');
	await assert.rejects(registry.restore({ project }), /modified/);
	await assert.rejects(registry.install(library, { project }), /modified/);
	assert.equal(fs.readFileSync(script, 'utf8'), 'my edits');
	const pins = JSON.parse(fs.readFileSync(join(project, lock)));
	pins.packages[0].version = '9.9.9';
	fs.writeFileSync(join(project, lock), JSON.stringify(pins));
	await assert.rejects(registry.restore({ project }), /unavailable/);
	assert.equal(fetch.mock.callCount(), 3);
});

test('linked directories and cancellation cannot publish a pin or escape the project', async t => {
	const { project, registry, library, fetch } = fixture(t);
	const other = join(project, '../outside');
	fs.mkdirSync(other);
	link(other, join(project, 'vendor'));
	await assert.rejects(registry.install(library, { project }), /real directory/);
	await assert.rejects(registry.install(library, { project, signal: AbortSignal.abort() }), /abort/i);
	assert.equal(fetch.mock.callCount(), 0);
	assert.ok(!fs.existsSync(join(project, lock)));
	assert.deepEqual(fs.readdirSync(other), []);
});
