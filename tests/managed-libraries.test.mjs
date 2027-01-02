// Native project library lifecycle. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createStarter } from '../tools/starter.mjs';
import { findClang } from '../tools/clang.mjs';
import { installedLibraries, compilerLibraries } from '../compiler/libraries.mjs';
import { prepareNativeBuild } from '../tools/libraries.mjs';
import { readProject } from '../compiler/numeric-config.mjs';

const checkout = path.resolve(import.meta.dirname, '..');
const cli = path.join(checkout, 'tools/silicts.mjs');
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
function temp(t) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'SilicTS native '));
	const old = process.env.SILICTS_HOME;
	process.env.SILICTS_HOME = path.join(base, 'home');
	t.after(() => {
		if (old === undefined) delete process.env.SILICTS_HOME;
		else process.env.SILICTS_HOME = old;
		fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
	});
	return base;
}
const run = (cwd, ...args) => execFileSync(process.execPath, [cli, ...args], {
	cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
});
function inputs(root) {
	fs.writeFileSync(path.join(root, 'extra.h'), '#define STEP 3\n');
	fs.writeFileSync(path.join(root, 'sensor.h'), '#include <stdint.h>\nint32_t nextSample(int32_t x);\n');
	fs.writeFileSync(path.join(root, 'sensor.cpp'), '#include "sensor.h"\n#include "extra.h"\nint32_t nextSample(int32_t x) { return x + STEP; }\n');
}
const bind = ['bind', 'sensor.h', '--source', 'sensor.cpp', '--target', 'host', '--target', 'esp32s3'];
let clang;
try { clang = findClang(); } catch (error) { if (process.env.UVM_REQUIRE_LLVM === '1') throw error; }
const native = { skip: !clang && 'requires Clang 20' };

test('an unqualified app binding uses the selected board chip and pins it on restore', native, async t => {
	const base = temp(t);
	for (const [target, chip] of [['ES3C28P', 'esp32s3'], ['desktop', 'host']]) {
		const root = path.join(base, target);
		await createStarter(root, { target });
		inputs(root);
		fs.writeFileSync(path.join(root, 'sensor.h'), '#include "SilicTS.h"\n#if !defined(SILICTS_CHIP_' +
			chip.toUpperCase() + ')\n#error wrong_chip\n#endif\nint nextSample(int x);\n');
		run(path.join(root, 'src'), 'bind', 'sensor.h', '--source', 'sensor.cpp');
		assert.deepEqual(json(path.join(root, 'silicts.json')).dependencies.sensor.targets, [chip]);
		run(root, 'restore', '--locked');
		assert.deepEqual(installedLibraries(root)[0].targets, [chip]);
	}
});

test('local FFI is the default and restores outside the checkout without absolute paths', native, async t => {
	const base = temp(t);
	const root = path.join(base, 'project');
	await createStarter(root);
	inputs(root);
	run(path.join(root, 'src'), ...bind);
	const file = path.join(root, 'silicts.lock.json');
	const lock = read(file);
	assert.equal(lock.includes('sensor.cpp'), true);
	assert.ok(!lock.includes('SilicTS native '));
	assert.equal(readProject(root).diagnostics.length, 0);
	assert.equal(json(file).dependencies.sensor.spec.provider, 'local');
	assert.ok(!fs.existsSync(path.join(root, 'node_modules')));
	assert.ok(!fs.existsSync(path.join(root, 'uvm.lock.json')));
	const module = compilerLibraries(path.join(root, 'src/main.ts')).modules['@silicts-libs/sensor'];
	assert.ok(module.endsWith(path.join('.silicts', 'bindings', 'sensor', 'index.d.ts')));
	assert.equal(json(path.join(root, '.silicts/tsconfig.json')).compilerOptions.paths['@silicts-libs/sensor'][0], module.replaceAll('\\', '/'));
	assert.match(run(root, 'library', 'list'), /sensor 1.0.0/);
	assert.match(run(root, 'library', 'list', '-g'), /No global/);
	const restored = path.join(base, 'relocated');
	fs.cpSync(root, restored, { recursive: true, filter: name => path.basename(name) !== '.silicts' });
	run(restored, 'restore', '--locked', '--offline');
	assert.equal(read(path.join(restored, 'silicts.lock.json')), lock);
	assert.equal(installedLibraries(root)[0].integrity, installedLibraries(restored)[0].integrity);
	fs.appendFileSync(path.join(restored, 'extra.h'), '// changed\n');
	assert.throws(() => installedLibraries(restored), /input changed/);
	assert.throws(() => run(restored, 'restore', '--locked'), /input changed/);
	run(restored, ...bind);
	assert.notEqual(installedLibraries(root)[0].integrity, installedLibraries(restored)[0].integrity);
	run(restored, 'remove', 'sensor');
	assert.deepEqual(installedLibraries(restored), []);
	assert.ok(fs.existsSync(path.join(restored, 'sensor.cpp')));
	assert.ok(!fs.existsSync(path.join(restored, '.silicts/bindings/sensor')));
});

test('global FFI is opt-in, immutable per version and independent of original sources', native, async t => {
	const base = temp(t);
	const source = path.join(base, 'source');
	fs.mkdirSync(source);
	inputs(source);
	fs.writeFileSync(path.join(source, 'private.txt'), 'never copy');
	const app = path.join(base, 'app');
	await createStarter(app);
	run(source, ...bind, '--global');
	run(source, ...bind, '-g');
	assert.deepEqual(installedLibraries(app), []);
	assert.equal(fs.existsSync(path.join(source, '.silicts')), false);
	const store = path.join(base, 'home/data/libraries/sensor/1.0.0');
	assert.equal(fs.existsSync(path.join(store, 'source/private.txt')), false);
	run(app, 'library', 'use', 'sensor');
	const selected = installedLibraries(app)[0];
	assert.equal(selected.directory, store);
	assert.equal(selected.sources[0], path.join(store, 'source/sensor.cpp'));
	fs.appendFileSync(path.join(source, 'extra.h'), '// new version\n');
	assert.throws(() => run(source, ...bind, '-g'), /Different content/);
	run(source, ...bind, '--global', '--version', '2.0.0');
	fs.rmSync(source, { recursive: true });
	assert.equal(installedLibraries(app)[0].integrity, selected.integrity);
	assert.throws(() => run(app, 'remove', 'sensor', '-g'), /Choose --version/);
	const image = await prepareNativeBuild(app, { target: 'esp32s3', usedImports: [selected.exports[0].id], directory: path.join(base, 'image') });
	assert.ok(image.sources.includes(selected.sources[0]));
	const empty = await prepareNativeBuild(app, { target: 'esp32s3', directory: path.join(base, 'empty') });
	assert.deepEqual(empty.libraries, []);
	run(app, 'library', 'use', 'sensor', '--version', '2.0.0');
	assert.notEqual(installedLibraries(app)[0].integrity, selected.integrity);
	run(app, 'remove', 'sensor', '--global', '--version', '2.0.0');
	assert.throws(() => installedLibraries(app), /Missing global library/);
	run(app, 'remove', 'sensor');
	inputs(app);
	run(app, ...bind);
	assert.throws(() => run(app, 'library', 'use', 'sensor'), /already provides/);
	run(app, 'remove', 'sensor');
	assert.ok(fs.existsSync(store));
	run(app, 'remove', 'sensor', '-g');
	assert.ok(!fs.existsSync(store));
});

test('unsafe selections and non-project bindings cannot write into a managed app', async t => {
	const root = path.join(temp(t), 'project');
	await createStarter(root);
	const before = read(path.join(root, 'silicts.json'));
	assert.throws(() => run(root, 'library', 'use', 'sensor', '--version', '../other'), /version/);
	assert.throws(() => run(root, 'bind', '../outside.h'), /escapes/);
	assert.throws(() => run(root, 'bind', 'a.h', '--global', '--sdk'), /SDK/);
	assert.equal(read(path.join(root, 'silicts.json')), before);
	assert.equal(fs.existsSync(path.join(root, 'silicts.lock.json')), false);
});

test('new shadowing headers and unrelated files in shared installs cannot pass unnoticed', native, async t => {
	const base = temp(t);
	const app = path.join(base, 'app');
	await createStarter(app);
	inputs(app);
	fs.mkdirSync(path.join(app, 'include'));
	fs.renameSync(path.join(app, 'extra.h'), path.join(app, 'include/extra.h'));
	run(app, ...bind, '--include', 'include');
	fs.writeFileSync(path.join(app, 'extra.h'), '#define STEP 5\n');
	assert.throws(() => installedLibraries(app), /input set changed/);
	run(app, ...bind, '-g');
	const snapshot = path.join(base, 'home/data/libraries/sensor/1.0.0/source');
	fs.writeFileSync(path.join(snapshot, 'user.txt'), 'keep');
	assert.throws(() => run(app, 'remove', 'sensor', '-g'), /Unexpected files/);
	assert.equal(read(path.join(snapshot, 'user.txt')), 'keep');
	assert.throws(() => run(app, 'remove', '../sensor', '-g'), /library ID/);
});

test('failed replacement leaves the earlier lock and generated native files intact', native, async t => {
	const root = path.join(temp(t), 'app');
	await createStarter(root);
	inputs(root);
	run(root, ...bind);
	const lock = read(path.join(root, 'silicts.lock.json'));
	const binding = installedLibraries(root)[0];
	assert.throws(() => run(root, ...bind, '--source', 'missing.cpp'), /Missing native/);
	assert.equal(read(path.join(root, 'silicts.lock.json')), lock);
	assert.equal(installedLibraries(root)[0].integrity, binding.integrity);
	fs.appendFileSync(path.join(binding.directory, 'wrapper.cpp'), '// altered\n');
	assert.throws(() => installedLibraries(root), /Modified generated file/);
});
