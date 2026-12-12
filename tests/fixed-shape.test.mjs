// SilicTS desktop parity for firmware dispatch. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang, parseAot } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

test('fixed-shape is an explicit host option', () => {
	assert.equal(parseAot(['app.uvm']).fixedShape, undefined);
	assert.equal(parseAot(['app.uvm', '--fixed-shape']).fixedShape, true);
	assert.throws(() => parseAot(['app.uvm', '--fixed-shape', '--fixed-shape']), /Repeated/);
	assert.throws(() => parseAot(['app.uvm', '--fixed-shape', '--fixed-firmware']), /Unknown/);
});

test('fixed-shape host runs checkpoints, traps, resets and rejects budgets', { timeout: 240000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable');
		return;
	}
	const root = resolve('out');
	await mkdir(root, { recursive: true });
	const directory = await mkdtemp(join(root, 'fixed-shape-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const input = join(directory, 'app.uvm');
	const emitIr = join(directory, 'app.ll');
	const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app.native');
	const source = `
		import { View, Button, render } from '@silicts/ui';
		import { createDisplay } from '@silicts/display';
		import { watchdog } from '@silicts/system';
		const display = createDisplay();
		function App() {
			return <View><Button onClick={() => {
				watchdog.start({ timeoutMs: 20 });
				try { while (true) {} } finally { console.log('unexpected finalizer'); }
			}}>Start</Button></View>;
		}
		render(App, { display });
		console.log('ready');
	`;
	await writeFile(input, compileSource(source, { fileName: join(directory, 'app.tsx'), target: 'desktop', packageVersion: 38 }));
	const app = await buildAot({ ...parseAot([input, '--fixed-shape']), output, clang, emitIr }, { quiet: true });
	assert.equal(app.manifest.nativeDispatch, 'fast-only');
	const ir = await readFile(emitIr, 'utf8');
	assert.doesNotMatch(ir, /uvm_aot_fast_enabled/);
	assert.match(ir, /call i32 @uvm_aot_checkpoint\(/);
	function run(file, args) {
		const result = spawnSync(file, args, { input: 'click 1\nreset\nquit\n', encoding: 'latin1', timeout: 15000, windowsHide: true });
		assert.ifError(result.error);
		return result;
	}
	for (const result of [run(app.runtime, [input]), run(output, [])]) {
		assert.equal(result.status, 0, result.stderr);
		const [startup, failure, reset] = decodeOutput(result.stdout);
		assert.deepEqual(startup.logs, ['ready']);
		assert.equal(failure.faulted, true);
		assert.equal(failure.disposed, true);
		assert.equal(failure.failure.message, 'application watchdog timeout');
		assert.ok(!failure.logs.includes('unexpected finalizer'));
		assert.equal(reset.faulted, false);
		assert.deepEqual(reset.logs, ['ready']);
	}
	const limited = run(output, ['--budget', '1000']);
	assert.equal(limited.status, 1);
	assert.match(limited.stderr, /unlimited instruction budget/);
	assert.equal(limited.stdout.length, 0);
});
