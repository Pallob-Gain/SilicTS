// SilicTS native IEEE rounding and payload parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const suffix = process.platform === 'win32' ? '.exe' : '';

// A Uint32Array view checks bits without a trip through JS numeric printing.
// Include negative NaNs, signalling NaNs, both zeros and both unit values.
function payloads(kind, words) {
	const width = kind === 'f32' ? 1 : 2;
	return `
	function bits${kind}(): void {
		const raw = new Uint32Array([${words.join(',')}]);
		const data = new PackedArray<${kind}>(raw.buffer, 0, ${words.length / width});
		const results = new PackedArray<${kind}>(14);
		const buffer = new ArrayBuffer(8);
		const bytes = new DataView(buffer);
		const typed = new Float${kind.slice(1)}Array(buffer);
		const view = new Uint32Array(results.buffer);
		for (let i = 0; i < data.length; i++) {
			const x = data[i];
			results[0] = x;
			results[1] = x * ${kind}(1);
			results[2] = x * ${kind}(-1);
			results[3] = x + ${kind}(-0);
			results[4] = x - ${kind}(0);
			results[5] = x / ${kind}(1);
			results[6] = x / ${kind}(-1);
			results[7] = ${kind}(-0) - x;
			results[8] = x / ${kind}(4);
			results[9] = x * (${kind}(2) - ${kind}(3));
			const record = { sample: x };
			results[10] = record.sample;
			bytes.setFloat${kind.slice(1)}(0, Number(x), true);
			results[11] = ${kind}(typed[0]);
			results[12] = ${kind}(${kind === 'f32' ? 'f64' : 'f32'}(x));
			results[13] = ${kind}(Number(x) * -1);
			console.log('${kind}', view.join(','));
		}
	}
	bits${kind}();`;
}

const source = `
function round32(a: f32, b: f32, c: f32): void {
	const output = new PackedArray<f32>(5);
	output[0] = a * b + c;
	output[1] = a * b - (-c);
	output[2] = (-c) - a * b;
	output[3] = a / f32(4) + b;
	output[4] = (a * b + c) * b + c;
	console.log('round', new Uint32Array(output.buffer).join(','));
}
const args = new PackedArray<f32>([1.00000011920928955078125, 0.99999988079071044921875, -1]);
round32(args[0], args[1], args[2]);
function scale(x: f64, n: f64): f64 {
	for (let i = 0; i < n; i++) {
		x *= 2;
		x /= 4;
	}
	return x;
}
console.log('scale', scale(2, 3));
` + payloads('f32', [0x7fc12345, 0x7f812345, 0xffc12345, 0xff812345, 0, 0x80000000, 0x3f800000, 0xbf800000])
+ payloads('f64', [0x12345678, 0x7ff92345, 0x12345678, 0x7ff12345, 0x12345678, 0xfff92345, 0x12345678, 0xfff12345,
	0, 0, 0, 0x80000000, 0, 0x3ff00000, 0, 0xbff00000]);

function run(file, args = []) {
	const result = spawnSync(file, args, { input: 'quit\n', windowsHide: true, timeout: 30000, encoding: 'latin1' });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	for (const f of frames) assert.ok(!f.faulted, f.failure?.message);
	return frames.flatMap(f => f.logs);
}

async function checkXtensa(t, dir, input, runtime) {
	const clang = process.env.UVM_ESP_CLANG || resolve('.cache/llvm/esp/esp-clang/bin/clang' + suffix);
	if (!existsSync(clang)) {
		assert.notEqual(process.env.UVM_REQUIRE_ESP_CLANG, '1', 'Xtensa clang is required');
		t.diagnostic('Xtensa assembly check unavailable');
		return;
	}
	const ir = join(dir, 'xtensa.ll');
	const options = { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024 };
	const emit = spawnSync(join(dirname(runtime), 'uvm-aot' + suffix),
		[input, '--emit-llvm', ir, '--fixed-shape', '--target-triple', 'xtensa-esp-elf'], options);
	assert.equal(emit.status, 0, emit.stderr);
	const text = await readFile(ir, 'utf8');
	for (const op of ['mul', 'div']) {
		assert.match(text, new RegExp('define internal double @uvm_aot_scale_slow_' + op + '\\([^)]*\\) noinline cold'));
		assert.match(text, new RegExp('scale_slow_\\d+:\\s+%scale_other_\\d+ = call double @uvm_aot_scale_slow_' + op));
	}
	const asm = spawnSync(clang, ['--target=xtensa-esp-elf', '-mcpu=esp32s3', '-x', 'ir', '-O2', '-S', ir, '-o', '-'], options);
	assert.equal(asm.status, 0, asm.stderr);
	assert.match(asm.stdout, /\bmul\.s\b/);
	assert.match(asm.stdout, /\badd\.s\b/);
	assert.match(asm.stdout, /\bsub\.s\b/);
	assert.doesNotMatch(asm.stdout, /\bm(?:add|sub)\.s\b/);
}

test('IEEE scalar operations preserve separate f32 rounding, NaN payloads and signed zero', { timeout: 480000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (e) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw e;
		return t.skip('LLVM is unavailable');
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'ieee-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'fp.uvm'), emitIr = join(dir, 'fp.ll');
	await writeFile(input, compileSource(source, { fileName: 'ieee.ts', packageVersion: 40 }));
	const a = 1 + 2 ** -23, b = 1 - 2 ** -23;
	const rounded = Math.fround(Math.fround(a * b) - 1);
	const answers = new Float32Array([rounded, rounded, 1 - Math.fround(a * b), a / 4 + b, Math.fround(rounded * b) - 1]);
	for (const opt of ['0', '2']) {
		const output = join(dir, 'fp' + opt + (suffix || '.native'));
		const app = await buildAot({ input, output, opt, clang, emitIr, fixedShape: true },
			{ quiet: true, build: opt === '0' && process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
		const expected = run(app.runtime, [input]);
		assert.equal(expected.length, 18);
		assert.equal(expected[0], 'round ' + new Uint32Array(answers.buffer).join(','));
		assert.equal(expected[1], 'scale 0.25');
		assert.deepEqual(run(output), expected, 'raw bit parity at O' + opt);
		const text = await readFile(emitIr, 'utf8');
		assert.doesNotMatch(text, /strictfp|llvm\.experimental\.constrained/);
		assert.doesNotMatch(text, /\b(?:fadd|fsub|fmul|fdiv|frem|fneg|fcmp) (?:fast|reassoc|contract|arcp|afn|nnan|ninf|nsz)\b/);
		for (const type of ['float', 'double']) {
			assert.match(text, new RegExp('fmul ' + type + ' %left_\\d+, %fence_right_\\d+'));
			assert.match(text, new RegExp('fdiv ' + type + ' %left_\\d+, %fence_right_\\d+'));
			assert.match(text, new RegExp('fsub ' + type + ' %fence_left_\\d+,'));
		}
		if (opt === '2') {
			await checkXtensa(t, dir, input, app.runtime);
			await assert.rejects(
				buildAot({ input, output, clang, legacyLowering: true }, { quiet: true, build: false }),
				/machine numbers require typed AOT without --legacy-lowering/,
			);
			await buildAot({ input, output, clang }, { quiet: true, build: false });
			assert.deepEqual(run(output), expected, 'unbudgeted ABI v10');
			assert.deepEqual(run(output, ['--budget', '100000']), expected, 'budgeted ABI v10');
		}
	}
});
