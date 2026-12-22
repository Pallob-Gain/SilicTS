// SilicTS desktop parity for firmware dispatch. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { encodePackage } from '../compiler/bytecode.mjs';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang, parseAot } from '../tools/aot.mjs';
import { buildFirmware } from '../tools/firmware.mjs';
import { aotLoweringArgs, aotLoweringMetadata, requireCurrentPackage } from '../tools/aot-lowering.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

test('the package encoder and compiler reject implicit legacy and mismatched program versions', () => {
	for (const packageVersion of [1, 26, 34, 37, 38, 39, 41]) {
		assert.throws(() => encodePackage({ packageVersion }), /Expected a UVM40 program/);
		assert.throws(() => compileSource('console.log(1)', { packageVersion }), /Package version must be 40/);
	}
	assert.throws(() => encodePackage({ minimumVersion: 38 }), /Expected a UVM40 program/);
	assert.throws(() => encodePackage({ packageVersion: 40, minimumVersion: 41 }), /Expected a UVM40 program/);
});

test('AOT and firmware reject stale package headers before building', async t => {
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'version-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), output = join(dir, 'device');
	const current = compileSource('console.log(1);');
	assert.equal(requireCurrentPackage(current), 40);
	for (const field of [0, 4, 6]) {
		const corrupt = Buffer.from(current);
		corrupt[field] ^= 1;
		assert.throws(() => requireCurrentPackage(corrupt), /UVM40/);
	}
	assert.throws(() => requireCurrentPackage(current.subarray(0, 7)), /UVM40/);
	const old = Buffer.from(current);
	old.write('UVMd', 0);
	old.writeUInt16LE(39, 4);
	old.writeUInt16LE(39, 6);
	await writeFile(input, old);
	await assert.rejects(buildAot({ input, clang: join(dir, 'missing') }, { build: false }), /UVM40.*Rebuild/);
	for (const mode of ['vm', 'aot'])
		await assert.rejects(buildFirmware({ input, mode, output }), /UVM40.*Rebuild/);
	await assert.rejects(access(output), { code: 'ENOENT' });
});

test('fixed-shape is an explicit host option', () => {
	assert.equal(parseAot(['app.uvm']).fixedShape, undefined);
	assert.equal(parseAot(['app.uvm', '--fixed-shape']).fixedShape, true);
	assert.throws(() => parseAot(['app.uvm', '--fixed-shape', '--fixed-shape']), /Repeated/);
	assert.throws(() => parseAot(['app.uvm', '--fixed-shape', '--fixed-firmware']), /Unknown/);
});

test('legacy lowering is an explicit host switch independent of fixed dispatch', () => {
	for (const flags of [[], ['--fixed-shape']]) {
		assert.deepEqual(aotLoweringArgs(parseAot(['app.uvm', ...flags])), []);
		const parsed = parseAot(['--legacy-lowering', 'app.uvm', ...flags]);
		assert.deepEqual(aotLoweringArgs(parsed), ['--legacy-lowering']);
		assert.equal(Boolean(parsed.fixedShape), flags.length > 0);
	}
	assert.throws(() => parseAot(['app.uvm', '--legacy-lowering', '--legacy-lowering']), /Repeated/);
	assert.throws(() => parseAot(['app.uvm', '--legacy-lowering', 'false']), /Unexpected/);
	assert.throws(() => aotLoweringArgs({ legacyLowering: 'false' }), /boolean/);
});

test('AOT manifest matches emitted ABI, verified package version and legacy selection', () => {
	assert.deepEqual(aotLoweringMetadata('; AOT ABI 10,', 40), { aotAbiVersion: 10, legacyLowering: false });
	for (const version of [37, 38, 39, 41]) {
		assert.throws(() => aotLoweringMetadata('; AOT ABI 8,', version, true), /Expected a UVM40 package/);
		assert.throws(() => aotLoweringMetadata('; AOT ABI 10,', version), /Expected a UVM40 package/);
	}
	assert.throws(() => aotLoweringMetadata('; AOT ABI 8,', 40), /Expected AOT ABI 10/);
	assert.throws(() => aotLoweringMetadata('; AOT ABI 9,', 40), /Expected AOT ABI 10/);
	assert.throws(() => aotLoweringMetadata('; AOT ABI 10,', 40, true), /machine numbers require typed AOT/);
});

test('fixed native strings preserve aliases, UTF-16 units and reset across slot reuse', { timeout: 240000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable');
		return;
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'fixed-strings-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	const emitIr = join(dir, 'app.ll');
	const output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	const source = `
		let prefix = 'abcd';
		let result = '';
		let keep = '';
		for (let i = 0; i < 6; ++i) {
			result = prefix + '😀';
			if (i === 2) keep = result;
			prefix = result;
		}
		console.log(keep, result.length, result === prefix, result === keep);
		let numberText = '';
		for (let i = 0; i < 8; ++i) numberText = 'n=' + (i / 2.0);
		console.log(numberText);
		function formatCount(n: i32, wide: u64): string {
			return 'x=' + n + ';wide=' + wide;
		}
		console.log(formatCount(-12345, u64('18446744073709551615')));
	`;
	await writeFile(input, compileSource(source, { fileName: join(dir, 'app.ts'), target: 'desktop' }));
	const app = await buildAot({ ...parseAot([input, '--fixed-shape']), output, clang, emitIr }, { quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const ir = await readFile(emitIr, 'utf8');
	assert.match(ir, /call i32 @uvm_str_add\(/);
	// Both integer labels are rendered directly into the join. The mode
	// encodes the exact kind in its upper bits and numeric suffix in bit 1.
	assert.match(ir, /call i32 @uvm_str_add\([^)]+i32 50\)/);
	assert.match(ir, /call i32 @uvm_str_add\([^)]+i32 58\)/);
	assert.match(ir, /call i32 @uvm_str_store\(/);
	for (const [file, args] of [[app.runtime, [input]], [output, []]]) {
		const run = spawnSync(file, args, { input: 'reset\nquit\n', encoding: 'latin1', timeout: 15000, windowsHide: true });
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr);
		const [startup, reset] = decodeOutput(run.stdout);
		for (const result of [startup, reset]) {
			assert.equal(result.faulted, false);
			assert.deepEqual(result.logs, ['abcd😀😀😀 16 true false', 'n=3.5', 'x=-12345;wide=18446744073709551615']);
		}
	}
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
	await writeFile(input, compileSource(source, { fileName: join(directory, 'app.tsx'), target: 'desktop' }));
	const app = await buildAot({ ...parseAot([input, '--fixed-shape']), output, clang, emitIr }, { quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	assert.equal(app.manifest.nativeDispatch, 'fast-only');
	assert.equal(app.manifest.aotAbiVersion, 10);
	assert.equal(app.manifest.legacyLowering, false);
	const ir = await readFile(emitIr, 'utf8');
	assert.doesNotMatch(ir, /uvm_aot_fast_enabled/);
	assert.match(ir, /call i32 @uvm_aot_checkpoint\(/);
	function run(file, args) {
		const result = spawnSync(file, args, { input: 'click 1\nreset\nquit\n', encoding: 'latin1', timeout: 15000, windowsHide: true });
		assert.ifError(result.error);
		return result;
	}
	// Production firmware polls the control word in place. Without a reason to
	// stop, the helper never runs; the watchdog must still end the loop there.
	const countdown = join(directory, process.platform === 'win32' ? 'countdown.exe' : 'countdown.native');
	const countdownIr = join(directory, 'countdown.ll');
	await buildAot({ ...parseAot([input, '--fixed-shape']), output: countdown, clang, emitIr: countdownIr, checkpointCountdown: true }, { quiet: true, build: false });
	const polled = await readFile(countdownIr, 'utf8');
	const calls = [...polled.matchAll(/^attend_(\S+):\n(?: {2};.*\n)? {2}%checkpoint_(\S+) = call i32 @uvm_aot_checkpoint\(ptr %ctx, i32 \d+, i32 \d+, i32 0\)/gm)];
	assert.ok(calls.length > 0 && calls.every(([, block, call]) => block === call));
	assert.equal(calls.length, [...polled.matchAll(/call i32 @uvm_aot_checkpoint\(/g)].length);
	for (const result of [run(app.runtime, [input]), run(output, []), run(countdown, [])]) {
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
