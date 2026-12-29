// SilicTS typed package execution checks. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang, parseAot } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { skippedResets, unwrittenLocals } from './native-locals.mjs';

function check(executable, args, expected, trap) {
	const result = spawnSync(executable, args, { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
	assert.ifError(result.error);
	const frames = decodeOutput(result.stdout);
	assert.equal(result.status, trap ? 1 : 0, result.stderr || JSON.stringify(frames[0]?.failure));
	if (trap) {
		// A program that waits can stop in a later frame.
		const last = frames.findIndex(frame => frame.faulted);
		assert.ok(last >= 0 && frames[last].disposed);
		assert.deepEqual(frames.slice(0, last + 1).flatMap(frame => frame.logs), expected);
		assert.equal(frames[last].failure.message, trap);
	} else {
		assert.ok(frames.length >= 2);
		for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
		assert.deepEqual(frames.flatMap(frame => frame.logs), [...expected, ...expected]);
	}
	// Each command clears the counters. Keep startup, reset and any async continuations separate.
	return frames.map(({ metrics, failure }) => ({ instructions: metrics.instructions, failure }));
}

// A fixture can hold compiler options, such as `files`. `fixed` holds options of the fixed build, such as flashLists.
export async function compareTyped(t, fixture, expected, inspect, trap, afterBudgeted, fixed = {}) {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		return t.skip('LLVM is unavailable');
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'typed-parity-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), emitIr = join(dir, 'app.ll');
	const output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	const { source, checkExpanded = true, ...options } = typeof fixture === 'string' ? { source: fixture } : fixture;
	await writeFile(input, compileSource(source, { fileName: 'fixture.ts', ...options }));
	const app = await buildAot({ input, output, clang, emitIr, fixedShape: true, ...fixed },
		{ quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const interpreted = check(app.runtime, [input], expected, trap);
	if (options.expandCalls === false && checkExpanded) {
		// The program itself expands small functions. It prints the same.
		const expanded = join(dir, 'expanded.uvm');
		await writeFile(expanded, compileSource(source, { fileName: 'fixture.ts', ...options, expandCalls: true }));
		check(app.runtime, [expanded], expected, trap);
	}
	assert.deepEqual(check(output, [], expected, trap), interpreted, 'fixed AOT vs interpreter');
	const ir = await readFile(emitIr, 'utf8');
	assert.deepEqual(unwrittenLocals(ir), []);
	assert.deepEqual(skippedResets(ir), []);
	inspect(ir, interpreted[0].failure ?? undefined);
	await buildAot({ input, output, clang }, { quiet: true, build: false });
	assert.deepEqual(check(output, ['--budget', '1000000'], expected, trap), interpreted, 'budgeted AOT vs interpreter');
	assert.deepEqual(check(output, [], expected, trap), interpreted, 'dual AOT vs interpreter');
	const builds = { input, output, runtime: app.runtime, clang, check, interpreted, fixed };
	await compareCountdown(builds, expected, trap);
	if (afterBudgeted) await afterBudgeted(builds);
}

// Production firmware counts down and polls in place. Its instruction count
// lacks native charges. Everything else, including the failure, must agree.
export async function compareCountdown({ input, clang, interpreted, fixed }, expected, trap) {
	const emitIr = join(dirname(input), 'countdown.ll'), output = join(dirname(input), process.platform === 'win32' ? 'countdown.exe' : 'countdown');
	await buildAot({ ...parseAot([input, '--fixed-shape']), output, clang, emitIr, checkpointCountdown: true, ...fixed }, { quiet: true, build: false });
	const failures = frames => frames.map(frame => frame.failure);
	assert.deepEqual(failures(check(output, [], expected, trap)), failures(interpreted), 'countdown AOT vs interpreter');
	return readFile(emitIr, 'utf8');
}
