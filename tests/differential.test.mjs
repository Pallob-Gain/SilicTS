// SilicTS typed AOT execution parity. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, cargoNativeLinkPaths, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { arithmetic, arithmeticLogs } from './primitive-fixtures.mjs';

// One verified package for all executors. Zero is a present value for both
// defaults. Getter side effects expose replay or dispatch to the wrong class.
const source = arithmetic + `
	interface Reading { readonly amount: number; }
	class Scale {
		count = 0;
		get amount(): number { this.count++; return 2; }
		adjust(n: number): number { return n + 1; }
	}
	class Double extends Scale {
		override get amount(): number { this.count++; return 3; }
		override adjust(n: number): number { return n * 2; }
	}
	function total(scale: Scale, reading: Reading, bytes: Uint8Array, bias = 5) {
		let sum = bias;
		for (let i = 0; i < 3; i++) sum += scale.adjust(reading.amount) + (bytes.at(i) ?? 7);
		return sum;
	}
	async function resume(scale: Scale, n: number) {
		let sum = n + 0.25;
		try {
			sum += await Promise.resolve(scale.adjust(4));
			const more = await Promise.resolve(0.5);
			return sum + more;
		} finally { console.log('finally', sum); }
	}
	function checked(bytes: Uint8Array, i: number) { return bytes[i]; }
	const a = new Scale(), b = new Double();
	const bytes = new Uint8Array(2);
	bytes[1] = 4;
	const x = total(a, a, bytes), y = total(b, b, bytes, 0);
	console.log('dispatch', x, y, a.count, b.count);
	console.log('resume', await resume(b, y));
	console.log('read', checked(bytes, 1));
	try { console.log(checked(bytes, 2)); }
	catch (e) { console.log('must not catch'); }
	finally { console.log('must not finalize'); }
`;

const suffix = process.platform === 'win32' ? '.exe' : '';
const rustc = process.env.RUSTC ?? 'rustc';
const budget = ['--budget', '100000'];
const cutoff = ['--budget', '40'];

function observe(executable, args = [], compareCharges = false) {
	// EOF lets deterministic Promise jobs drain. Sending quit can cancel them.
	const run = spawnSync(executable, args, { input: '', windowsHide: true, timeout: 15000 });
	assert.ifError(run.error);
	const frames = decodeOutput(run.stdout);
	assert.equal(run.status, 1, run.stderr.toString());
	assert.ok(frames.at(-1)?.faulted && frames.at(-1).disposed, run.stderr.toString());
	return frames.map(({ logs, logLevels, faulted, disposed, failure, metrics }) => ({
		logs, logLevels, faulted, disposed, failure,
		...(compareCharges ? { instructions: metrics.instructions } : {}),
	}));
}

function checkDual(executable, expected) {
	assert.deepEqual(observe(executable), expected.normal);
	assert.deepEqual(observe(executable, budget, true), expected.counted);
	assert.deepEqual(observe(executable, cutoff, true), expected.interrupted);
}

// buildAot links only the native host triple. Exercise the same package with
// 32-bit Rust and LLVM when the matching standard library and linker exist.
async function checkI686(t, dir, input, clang, host, runtime, expected) {
	const triple = host.replace(/^x86_64-/, 'i686-');
	const probe = join(dir, 'probe' + suffix);
	const options = { windowsHide: true, encoding: 'utf8', timeout: 30000 };
	const unavailable = reason => {
		if (process.env.UVM_REQUIRE_I686 === '1') assert.fail(reason);
		t.skip(reason);
	};
	if (!['i686-pc-windows-msvc', 'i686-unknown-linux-gnu'].includes(triple))
		return unavailable('No i686 leg for ' + host);
	const probeBuild = spawnSync(rustc, ['--target', triple, '-', '-o', probe],
		{ ...options, input: 'fn main() { assert_eq!(usize::BITS, 32); }' });
	if (probeBuild.status !== 0) return unavailable(probeBuild.error?.message ?? probeBuild.stderr);
	const probeRun = spawnSync(probe, [], options);
	if (probeRun.status !== 0) return unavailable(probeRun.error?.message ?? 'Cannot run ' + triple);

	function command(file, args) {
		const run = spawnSync(file, args, { ...options, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr || run.stdout);
		return run.stdout;
	}
	const messages = command('cargo', ['build', '-p', 'uvm-runtime', '--target', triple, '--message-format=json']);
	const lib = join(dirname(dirname(runtime)), triple, 'debug');
	const search = cargoNativeLinkPaths(messages).flatMap(path => ['-L', path]);
	assert.deepEqual(observe(join(lib, 'uvm-runtime' + suffix), [input]), expected.normal);
	for (const fixed of [true, false]) {
		const base = join(dir, fixed ? 'fixed32' : 'dual32');
		const object = base + (suffix ? '.obj' : '.o');
		const output = base + suffix;
		command(join(dirname(runtime), 'uvm-aot' + suffix), [input, '--emit-llvm', base + '.ll',
			'--emit-host', base + '.rs', '--target-triple', triple, ...(fixed ? ['--fixed-shape'] : [])]);
		command(clang, ['--target=' + triple, '-x', 'ir', '-O2', '-c', base + '.ll', '-o', object]);
		command(rustc, ['--edition=2021', '--target', triple, base + '.rs', '--extern',
			'uvm_runtime=' + join(lib, 'libuvm_runtime.rlib'), '-L', 'dependency=' + join(lib, 'deps'),
			...search, '-C', 'link-arg=' + object, '-o', output]);
		if (fixed) assert.deepEqual(observe(output), expected.normal);
		else checkDual(output, expected);
	}
}

test('UVM38 differential execution across checked, typed and legacy lowering', { timeout: 420000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1' || process.env.UVM_REQUIRE_I686 === '1') throw error;
		return t.skip('LLVM is unavailable');
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'differential-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	await writeFile(input, compileSource(source, { fileName: 'main.ts', packageVersion: 38 }));
	const build = (name, options = {}) => buildAot({
		input, clang, output: join(dir, name + (suffix || '.native')), ...options,
	}, { build: name === 'dual', quiet: true });
	const { runtime, output, manifest } = await build('dual');
	const expected = {
		normal: observe(runtime, [input]),
		counted: observe(runtime, [input, ...budget], true),
		interrupted: observe(runtime, [input, ...cutoff], true),
	};
	assert.deepEqual(expected.normal.flatMap(frame => frame.logs), [...arithmeticLogs,
		'dispatch 25 29 3 3', 'finally 37.25', 'resume 37.75', 'read 4']);
	assert.equal(expected.normal.at(-1).failure.function, 'checked');
	assert.equal(expected.normal.at(-1).failure.message, 'panic: index 2.0 outside sequence of length 2');
	assert.match(expected.interrupted.at(-1).failure.message, /instruction budget/);
	assert.deepEqual(observe(runtime, [input, '--unchecked-types']), expected.normal);
	await t.test('ABI v10 dual dispatch and exact budget charges', () => {
		assert.equal(manifest.aotAbiVersion, 10);
		checkDual(output, expected);
	});
	await t.test('ABI v10 fixed single bodies', async () => {
		const emitIr = join(dir, 'fixed.ll');
		const fixed = await build('fixed', { fixedShape: true, emitIr });
		assert.equal(fixed.manifest.aotAbiVersion, 10);
		assert.doesNotMatch(await readFile(emitIr, 'utf8'),
			/@uvm_aot_fn_\d+_strict\(|guard_fallback:|call [^\n]*@uvm_aot_(?:enter_strict|try_get_)/);
		assert.deepEqual(observe(fixed.output), expected.normal);
	});
	await t.test('ABI v8 rollback on the identical UVM38 package', async () => {
		const legacy = await build('legacy', { legacyLowering: true });
		assert.equal(legacy.manifest.aotAbiVersion, 8);
		checkDual(legacy.output, expected);
	});
	await t.test('i686 checked, fixed and dual dispatch', t =>
		checkI686(t, dir, input, clang, manifest.target, runtime, expected));
});
