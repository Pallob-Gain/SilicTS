// SilicTS portable target selection tests. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { changeTarget, engineRoot } from '../tools/managed-project.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { TYPED_AOT_ABI_VERSION } from '../tools/aot-lowering.mjs';

const linkDirectory = (source, link) => fs.symlinkSync(source, link, process.platform === 'win32' ? 'junction' : 'dir');
const version = JSON.parse(fs.readFileSync(join(engineRoot, 'package.json'))).version;
const engine = {
	version, packageVersion: CURRENT_PACKAGE_VERSION, aotAbiVersion: TYPED_AOT_ABI_VERSION,
	digest: createHash('sha256').update('[]').digest('hex'), host: 'win32-x64', nodeVersion: process.versions.node, gtkVersion: '4.8.0',
};

// Exercise the manager/engine request protocol without a packaged host or compiler build.
function fixture(t) {
	const base = fs.mkdtempSync(join(tmpdir(), 'SilicTS targets '));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const home = join(base, 'preview/engine');
	fs.mkdirSync(join(home, 'tools'), { recursive: true });
	for (const folder of ['compiler', 'hardware', 'cores', 'node_modules', 'sdk', 'docs', 'templates']) linkDirectory(join(engineRoot, folder), join(home, folder));
	for (const file of ['package.json', 'LICENSE', 'tools/managed.mjs', 'tools/starter.mjs', 'tools/managed-project.mjs', 'tools/aot-lowering.mjs'])
		fs.copyFileSync(join(engineRoot, file), join(home, file));
	fs.writeFileSync(join(home, 'preview.json'), JSON.stringify({ ...engine, files: [] }));

	const root = join(base, 'my app');
	fs.mkdirSync(root);
	const manifest = join(root, 'silicts.json'), lock = join(root, 'silicts.lock.json');
	const spec = { provider: 'local', version: '1.0.0', target: 'host' };
	const app = { schemaVersion: 1, kind: 'app', name: 'desktop', entries: ['src/main.ts'], target: 'desktop',
		dependencies: { example: spec } };
	const pinned = { schemaVersion: 1, target: app.target, engine,
		dependencies: { example: { spec, integrity: 'a'.repeat(64), archives: ['keep'] } } };
	fs.writeFileSync(manifest, '\uFEFF' + JSON.stringify(app, null, '  ').replaceAll('\n', '\r\n') + '\r\n');
	fs.writeFileSync(lock, JSON.stringify(pinned));
	const contents = () => [manifest, lock].map(file => fs.readFileSync(file, 'utf8'));
	function run(args, { project = manifest, mode = 'preview', json = true } = {}) {
		const request = { protocolVersion: 1, managerVersion: version, requestId: 'test', cwd: base,
			mode, project, explicit: !!project, args: json ? [...args, '--json'] : args };
		const child = spawnSync(process.execPath, ['tools/managed.mjs'], {
			cwd: home, input: JSON.stringify(request), encoding: 'utf8', windowsHide: true,
		});
		assert.ok(child.stdout, child.stderr);
		if (!json) {
			assert.equal(child.status, 0, child.stderr);
			return child.stdout;
		}
		const report = JSON.parse(child.stdout);
		assert.equal(child.status, report.status === 'ok' ? 0 : 1, child.stderr);
		return report;
	}
	return { home, root, manifest, lock, app, pinned, run, contents };
}

test('the simulator override is a GUI-only executable argument, independent of the engine pin', t => {
	const { run, root, contents } = fixture(t);
	const executable = join(root, 'custom simulator.exe');
	fs.writeFileSync(executable, '', { mode: 0o755 });
	const before = contents();
	const report = run(['--version']);
	assert.equal(report.capabilities.simulatorPath, true);
	assert.deepEqual(report.engine, engine);
	for (const args of [
		['sim', '--simulator', 'relative.exe'],
		['sim', '--simulator', join(root, 'missing.exe')],
		['sim', '--simulator', root],
		['sim', '--simulator', executable, '--headless'],
		['sim', '--simulator', executable, '--simulator', executable],
		['check', '--simulator', executable],
	]) assert.equal(run(args).diagnostics[0].code, 'SIL1005', args.join(' '));
	// Accepted arguments proceed to normal project validation without executing the test file.
	for (const mode of ['source', 'preview']) {
		const sim = run(['sim', '--smoke', '--simulator', executable], { mode, project: null });
		assert.equal(sim.diagnostics[0].code, 'SIL1107');
	}
	assert.deepEqual(contents(), before);
});

test('targets needs no app, includes desktop and advertises available display and touch defaults', t => {
	const { run, manifest } = fixture(t);
	const result = run(['targets'], { project: null });
	assert.equal(result.status, 'ok', JSON.stringify(result.diagnostics));
	assert.equal(result.command, 'targets');
	const targets = new Map(result.targets.map(board => [board.id, board]));
	assert.equal(targets.size, result.targets.length);
	assert.equal(targets.get('desktop').chip, 'desktop');
	assert.equal(targets.get('teensy41').starterPins.led, 13);
	const chips = new Map(result.chips.map(profile => [profile.id, profile]));
	assert.equal(chips.get('esp32c6').name, 'ESP32-C6');
	assert.deepEqual(chips.get('esp32c6').cpuFrequenciesMHz, [80, 120, 160]);
	assert.deepEqual(chips.get('esp32p4').cpuFrequenciesMHz, [360]);
	assert.deepEqual(chips.get('imxrt1062').cpuFrequenciesMHz, [600]);
	assert.deepEqual(targets.get('teensy41').starterPins.analog, [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 40, 41]);
	assert.ok(targets.get('ES3C28P').starterPins.analog.includes(2));
	assert.ok(!targets.get('esp32c3').starterPins.outputs.includes(9));
	assert.equal(targets.get('ES3C28P').touch, true);
	assert.equal(targets.get('uvm-esp32s3-reference').touch, false);
	assert.equal(targets.get('uvm-esp32s3-reference').display, true);
	fs.writeFileSync(manifest, 'invalid');
	assert.match(run(['targets'], { json: false }), /ES3C28P \(esp32s3\)/);
});

test('portable new and init pass checked GPIO selections through to the generated project', t => {
	const { run, root } = fixture(t);
	for (const [command, target, template, pin] of [['new', 'esp32c3', 'blink', '4'], ['init', 'ES3C28P', 'analog-read', '2']]) {
		const folder = join(root, '..', template);
		const result = run([command, folder, '--template', template, '--target', target, '--pin', pin], { project: null });
		assert.equal(result.status, 'ok', JSON.stringify(result.diagnostics));
		assert.ok(fs.readFileSync(join(folder, 'src/main.ts'), 'utf8').includes('target.pins.GPIO' + pin));
		assert.ok(fs.existsSync(join(folder, 'silicts.lock.json')));
	}
});

test('targets --all explains reference-only profiles without enabling them for builds', t => {
	const { home, run, contents } = fixture(t);
	const before = contents();
	const selected = 'test-reference';
	const reference = { id: selected, name: 'Test Reference', chip: 'esp32s3', referenceOnly: true,
		referenceReasons: ['Missing PSRAM mode.', 'Verify the power pin.'] };
	fs.mkdirSync(join(home, 'boards'));
	fs.writeFileSync(join(home, 'boards', selected + '.json'), JSON.stringify(reference));
	assert.equal(run(['targets']).targets.some(board => board.id === selected), false);
	const rows = run(['targets', '--all']).targets;
	assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
	const row = rows.find(board => board.id === selected);
	assert.equal(row.referenceOnly, true);
	assert.deepEqual(row.referenceReasons, reference.referenceReasons);
	assert.equal(rows.find(board => board.id === 'teensy41').referenceOnly, false);
	const rejected = run(['target', selected]);
	assert.equal(rejected.diagnostics[0].code, 'SIL1106');
	for (const reason of row.referenceReasons) assert.ok(rejected.diagnostics[0].message.includes(reason));
	assert.deepEqual(contents(), before);
});

test('target changes both metadata files and preserves formatting, nested settings and pinned libraries', t => {
	const { run, contents, root } = fixture(t);
	const before = contents();
	const result = run(['target', 'ES3C28P']);
	assert.equal(result.status, 'ok', JSON.stringify(result.diagnostics));
	assert.equal(result.previousTarget, 'desktop');
	assert.equal(result.target, 'ES3C28P');
	assert.equal(result.lock, 'updated');
	assert.deepEqual(contents(), before.map(text => text.replace(/("target":\s*)"desktop"/, '$1"ES3C28P"')));
	assert.equal(run(['target', 'ES3C28P']).lock, 'matched');
	assert.match(run(['target', 'desktop'], { json: false }), /ES3C28P -> desktop/);
	assert.deepEqual(contents(), before);
	assert.deepEqual(fs.readdirSync(root).sort(), ['silicts.json', 'silicts.lock.json']);
});

test('target rejects invalid arguments, source mode, untrusted paths, workspaces and inconsistent locks', t => {
	const { run, contents, manifest, lock, pinned, root } = fixture(t);
	function refused(code, args = ['target', 'ES3C28P'], options) {
		const before = contents();
		const report = run(args, options);
		assert.equal(report.status, 'error');
		assert.equal(report.diagnostics[0].code, code);
		assert.deepEqual(contents(), before);
	}
	refused('SIL1005', ['target']);
	refused('SIL1005', ['target', 'desktop', 'ES3C28P']);
	refused('SIL1106', ['target', '../other-board.json']);
	refused('SIL1005', undefined, { mode: 'source' });
	const alias = join(root, '../alias');
	linkDirectory(root, alias);
	refused('SIL1111', undefined, { project: join(alias, 'silicts.json') });
	for (const [change, code] of [[{ target: 'ES3C28P' }, 'SIL1104'], [{ engine: {} }, 'SIL1104'], [{ dependencies: {} }, 'SIL1109']]) {
		fs.writeFileSync(lock, JSON.stringify({ ...pinned, ...change }));
		refused(code);
	}
	fs.writeFileSync(lock, JSON.stringify(pinned));
	for (const file of [manifest, lock]) {
		const link = file + '.alias';
		fs.linkSync(file, link);
		refused('SIL1111');
		fs.unlinkSync(link);
	}
	fs.writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, kind: 'workspace', members: ['*/silicts.json'], name: 'repo' }));
	refused('SIL1108');
});

test('failed manifest publication restores the old lock and removes the staging directory', async t => {
	const { contents, root, manifest, app } = fixture(t);
	const before = contents();
	const rename = fs.renameSync;
	t.mock.method(fs, 'renameSync', (from, to) => {
		if (to === manifest) throw new Error('manifest busy');
		return rename(from, to);
	});
	await assert.rejects(changeTarget({ ...app, root }, engine, 'ES3C28P'), /manifest busy/);
	assert.deepEqual(contents(), before);
	assert.deepEqual(fs.readdirSync(root).sort(), ['silicts.json', 'silicts.lock.json']);
});
