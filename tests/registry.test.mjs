// SilicTS registry tests. MIT, see LICENSE.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import catalog from '../tools/vscode-extension/catalog.cjs';
import { packagesUi } from '../tools/vscode-extension/packages.cjs';
import { validateContents } from '../tools/registry-validation.mjs';
import { engineRoot } from '../tools/managed-project.mjs';
import { compileFileArtifact } from '../compiler/index.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { TYPED_AOT_ABI_VERSION } from '../tools/aot-lowering.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const lock = 'silicts.registry.lock.json';
const version = JSON.parse(fs.readFileSync(join(engineRoot, 'package.json'))).version;
const link = (from, to) => fs.symlinkSync(from, to, process.platform === 'win32' ? 'junction' : 'dir');

function fixture(t, versions = []) {
	const base = fs.mkdtempSync(join(tmpdir(), 'SilicTS registry '));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const home = join(base, 'preview/engine'), project = join(base, 'app');
	fs.mkdirSync(join(home, 'tools/vscode-extension'), { recursive: true });
	fs.mkdirSync(join(home, 'registry'));
	fs.mkdirSync(join(project, 'src'), { recursive: true });
	for (const folder of ['compiler', 'hardware', 'cores', 'node_modules']) link(join(engineRoot, folder), join(home, folder));
	for (const file of ['package.json', 'tools/vscode-extension/catalog.cjs', 'tools/managed-community.mjs',
		'tools/managed.mjs', 'tools/managed-project.mjs', 'tools/starter.mjs', 'tools/aot-lowering.mjs'])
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
	for (const [i, version] of versions.entries()) {
		const release = { ...structuredClone(library), version, commit: String(i + 1).repeat(40) };
		for (const file of release.files) {
			const suffix = file.path === 'index.ts' ? '\n// version ' + version : '';
			const bytes = Buffer.from(fs.readFileSync(join(engineRoot, file.source), 'utf8') + suffix);
			Object.assign(file, { sha256: digest(bytes), bytes: bytes.length });
			responses.set('https://raw.githubusercontent.com/' + release.repository + '/' + release.commit + '/' + file.source, bytes);
		}
		entries.push(release);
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
	return { home, project, registry, library, board, core, fetch, responses, cli };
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

test('reviewed updates use numeric version order, support rollback, and leave failed downloads untouched', async t => {
	const { project, registry, library, responses, cli, fetch } = fixture(t, ['0.2.0', '0.10.0']);
	const releases = registry.versions('library', library.id);
	assert.deepEqual(releases.map(item => item.version), ['0.10.0', '0.2.0', '0.1.0']);
	const { directory } = await registry.install(library, { project });
	const [state] = cli('registry', 'list').packages;
	assert.equal(state.latest, '0.10.0');
	assert.equal(state.state, 'installed');
	assert.equal(state.updateAvailable, true);
	await assert.rejects(registry.install(releases[0], { project }), /different version/);
	await assert.rejects(registry.update(releases[0], { project, offline: true }), /offline/);
	assert.equal(fetch.mock.callCount(), 2);
	const latest = releases[0];
	const url = 'https://raw.githubusercontent.com/' + latest.repository + '/' + latest.commit + '/' + latest.files[0].source;
	const original = responses.get(url);
	responses.set(url, Buffer.alloc(original.length));
	await assert.rejects(registry.update(latest, { project }), /integrity mismatch/);
	assert.equal(registry.verify({ project })[0].version, library.version);
	responses.set(url, original);
	const rename = fs.renameSync;
	const mock = t.mock.method(fs, 'renameSync', (from, to) => {
		if (to === join(project, lock)) throw new Error('simulated lock write failure');
		return rename(from, to);
	});
	await assert.rejects(registry.update(latest, { project }), /lock write failure/);
	mock.mock.restore();
	assert.equal(registry.verify({ project })[0].version, library.version);
	await registry.update(latest, { project });
	assert.equal(registry.list({ project })[0].updateAvailable, false);
	assert.deepEqual(fs.readFileSync(join(directory, 'index.ts')), original);
	await assert.rejects(registry.remove(library, { project }), /version changed/);
	await registry.update(library, { project });
	assert.equal(registry.verify({ project })[0].version, library.version);
	cli('registry', 'remove', library.kind, library.id);
	assert.deepEqual(registry.verify({ project }), []);
	assert.equal(fs.existsSync(directory), false);
});

test('repair backs up local edits and additional files, and recovers missing pins', async t => {
	const { project, registry, library, responses } = fixture(t, ['0.2.0']);
	const { directory } = await registry.install(library, { project });
	const source = join(directory, 'index.ts');
	const next = registry.versions('library', library.id)[0];
	fs.writeFileSync(source, 'my edits');
	fs.writeFileSync(join(directory, 'local.md'), 'extra file');
	assert.equal(registry.list({ project })[0].state, 'modified');
	await assert.rejects(registry.update(next, { project }), /Unexpected contents/);
	await assert.rejects(registry.remove(library, { project }), /Unexpected contents/);
	await assert.rejects(registry.repair(library, { project, offline: true }), /offline/);
	assert.equal(fs.readFileSync(source, 'utf8'), 'my edits');
	const { backup } = await registry.repair(library, { project });
	assert.equal(fs.readFileSync(join(backup, 'index.ts'), 'utf8'), 'my edits');
	assert.equal(fs.readFileSync(join(backup, 'local.md'), 'utf8'), 'extra file');
	assert.equal(registry.verify({ project })[0].version, library.version);
	fs.renameSync(directory, join(project, 'removed'));
	assert.equal(registry.list({ project })[0].state, 'missing');
	const [url] = responses.keys();
	const original = responses.get(url);
	responses.set(url, Buffer.alloc(original.length));
	await assert.rejects(registry.repair(library, { project }), /integrity mismatch/);
	assert.equal(fs.existsSync(directory), false);
	responses.set(url, original);
	await registry.repair(library, { project });
	assert.equal(registry.verify({ project })[0].version, library.version);
});

test('a board in use and a chip required by an installed board cannot be removed', async t => {
	const { project, registry, board, core, cli } = fixture(t);
	await registry.install(core, { project });
	await registry.install(board, { project });
	cli('target', board.id);
	await assert.rejects(registry.remove(core, { project }), /uses this chip profile/);
	await assert.rejects(registry.remove(board, { project }), /another target/);
	assert.equal(registry.verify({ project }).length, 2);
	cli('target', 'desktop');
	await registry.remove(board, { project });
	await registry.remove(core, { project });
	assert.deepEqual(registry.verify({ project }), []);
});

test('IDE package actions require consent, preserve unsaved edits and verify the result', async t => {
	const { project, registry, library } = fixture(t, ['1.0.0']);
	const { directory } = await registry.install(library, { project });
	let selection = 'update', accept = false, trusted = true;
	const confirmations = [], messages = [];
	const vscode = {
		workspace: { textDocuments: [] },
		window: {
			showInformationMessage(message, options, label) {
				if (!options) return messages.push(message);
				confirmations.push(options.detail);
				return accept ? label : undefined;
			},
			showQuickPick(items) { return items.find(item => item.pin || item.action === selection); },
		},
	};
	const options = { registry, project: { name: 'app', uri: { fsPath: project } }, vscode, offline: () => false,
		checkLock() {}, trusted: () => trusted, progress: (_, task) => task(new AbortController().signal) };
	const verify = t.mock.method(registry, 'verify');
	await packagesUi(options);
	assert.ok(confirmations[0].includes(registry.versions('library', library.id)[0].commit));
	assert.equal(registry.list({ project })[0].version, library.version);
	accept = true;
	vscode.workspace.textDocuments.push({ isDirty: true, uri: { scheme: 'file', fsPath: join(directory, 'index.ts') } });
	await assert.rejects(packagesUi(options), /pending changes/);
	vscode.workspace.textDocuments = [];
	trusted = false;
	await packagesUi(options);
	assert.equal(confirmations.length, 2);
	trusted = true;
	await packagesUi(options);
	assert.equal(registry.list({ project })[0].version, '1.0.0');
	fs.writeFileSync(join(directory, 'index.ts'), 'local edits');
	selection = 'repair';
	await packagesUi(options);
	assert.ok(messages.at(-1).includes('.silicts-registry-backup-'));
	selection = 'remove';
	await packagesUi(options);
	assert.deepEqual(registry.list({ project }), []);
	assert.equal(verify.mock.callCount(), 3);
});

test('author templates produce repeatable entries from Git blobs and the BME280 sample compiles', t => {
	const base = fs.mkdtempSync(join(tmpdir(), 'SilicTS registry author '));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	for (const kind of ['library', 'board', 'core']) {
		const cwd = join(base, kind);
		fs.cpSync(join(engineRoot, 'registry/templates', kind), cwd, { recursive: true });
		const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
		// Build a detached test object in a fresh temporary object database.
		git('init', '-q', '--object-format=sha1');
		git('-c', 'core.autocrlf=false', 'add', '--', '.');
		const tree = git('write-tree');
		const commit = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit-tree', tree, '-m', 'fixture');
		const generate = () => JSON.parse(execFileSync(process.execPath, [join(engineRoot, 'tools/prepare-registry.mjs'), cwd, commit],
			{ encoding: 'utf8', windowsHide: true }));
		const entry = generate();
		assert.equal(entry.commit, commit);
		assert.equal(entry.kind, kind);
		assert.equal(entry.repository.split('/')[0], 'example');
		assert.equal(entry.files.length, 3);
		for (const f of entry.files) assert.equal(f.sha256, digest(fs.readFileSync(join(cwd, f.source))));
		if (kind !== 'library') continue;
		const main = join(cwd, 'main.ts');
		fs.writeFileSync(main, "import { decodeRaw } from './index';\n" +
			'const sample = decodeRaw(new Uint8Array([0x12, 0x34, 0x50, 0xab, 0xcd, 0xe0, 0x56, 0x78]));\n' +
			'console.log(sample.pressure, sample.temperature, sample.humidity);\n');
		assert.ok(compileFileArtifact(main, { target: 'desktop', projectRoot: cwd }).binary.length > 0);
		fs.writeFileSync(join(cwd, 'index.ts'), 'UNCOMMITTED');
		assert.deepEqual(generate(), entry);
	}
});

test('contributor validation rejects missing imports, broken syntax and hardware inconsistencies without running code', () => {
	function check(kind, name, text) {
		const entry = catalog.search('', kind)[0];
		const contents = new Map();
		for (const item of entry.files) {
			const bytes = item.path === name ? Buffer.from(text) : fs.readFileSync(join(engineRoot, item.source));
			contents.set(item.path, bytes);
			Object.assign(item, { bytes: bytes.length, sha256: digest(bytes) });
		}
		validateContents(entry, contents);
	}
	check('library', 'index.ts', "import type { I2cBus } from '@silicts/hardware'; throw new Error('Never run');");
	for (const specifier of ['../other', './missing', 'node:fs', 'https://example.com/unsafe'])
		assert.throws(() => check('library', 'index.ts', 'export * from ' + JSON.stringify(specifier)), /Undeclared module/);
	assert.throws(() => check('library', 'index.ts', "import('./other')"), /static imports/);
	assert.throws(() => check('library', 'index.ts', 'let x = ;'), /index.ts/);
	const board = JSON.parse(fs.readFileSync(join(engineRoot, 'hardware/boards/ES3C28P.json')));
	board.pins.BUTTON = 99;
	assert.throws(() => check('board', 'board.json', JSON.stringify(board)), /alias/);
	board.id = 'different-id';
	assert.throws(() => check('board', 'board.json', JSON.stringify(board)), /descriptor/);
});

test('CLI update selects the newest review, and an edit during download prevents replacement', async t => {
	const { home, project, library, registry } = fixture(t, ['0.10.0', '0.2.0']);
	const { registryCommand } = await import(pathToFileURL(join(home, 'tools/managed-community.mjs')).href);
	const request = (...args) => registryCommand(args, { project });
	const { directory } = await registry.install(library, { project });
	const update = ['update', library.kind, library.id];
	assert.equal((await request(...update))[0].version, '0.10.0');
	assert.equal((await request(...update, '0.2.0'))[0].version, '0.2.0');
	await assert.rejects(request(...update, '4.0.0'), /reviewed package/);
	const source = join(directory, 'index.ts');
	const editing = registry.update(library, { project });
	fs.writeFileSync(source, 'edit while fetching');
	await assert.rejects(editing, /modified/);
	assert.equal(fs.readFileSync(source, 'utf8'), 'edit while fetching');
	assert.equal(registry.list({ project })[0].version, '0.2.0');
	const [result] = await request('repair', library.kind, library.id);
	assert.equal(fs.readFileSync(join(result.backup, 'index.ts'), 'utf8'), 'edit while fetching');
	assert.equal(registry.verify({ project })[0].version, '0.2.0');
});
