// SilicTS NG4 async ordering and instruction parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { ready, joined, joinedRejection, timers, storage, rejection, events } from './async-ready-fixtures.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const suffix = process.platform === 'win32' ? '.exe' : '.native';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function run(command, args, input, cwd, status = 0) {
	const result = spawnSync(command, args, { input, cwd, encoding: 'latin1', windowsHide: true, timeout: 30000 });
	assert.ifError(result.error);
	assert.equal(result.status, status, result.stderr || command);
	return result.stdout;
}

function nodeLogs(source, directory) {
	const js = ts.transpileModule(source, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
	}).outputText;
	return run(process.execPath, ['--input-type=module'], js, directory).trimEnd().split(/\r?\n/);
}

function eventOracle(directory) {
	// Node has no mount/reset hook. Run two isolated mounts, retaining the
	// old event's prefix up to the same host turn boundary as the reset.
	const script = events.replace("import { uart } from '@silicts/hardware';", `
		let receive;
		const uart = { open: () => ({ onData(fn) { receive = fn; }, write() {} }) };
	`);
	const first = nodeLogs(script + '\nawait receive(Buffer.from([1]));', directory);
	const last = first.indexOf('E5 step 1 1024');
	assert.ok(last > 0);
	return [...first.slice(0, last + 1), ...nodeLogs(script + '\nawait receive(Buffer.from([2]));', directory)];
}

function eventFrames(frames) {
	// Flattening logs alone would miss an in-place await that skipped a
	// startup flush, the serial commit, or the scheduler's 1024-job limit.
	assert.deepEqual(frames.map(frame => frame.logs), [
		['E6 mount'], ['E6 resumed'], ['E4 event 1'], ['E5 step 1 1', 'E5 step 1 1024'],
		['E6 mount'], ['E6 resumed'], ['E4 event 2'], ['E5 step 2 1', 'E5 step 2 1024'],
		['E5 step 2 1025', 'T7 finished 2'],
	]);
	assert.deepEqual(frames.map(frame => frame.serialTx.map(tx => tx.data)), [
		[], [], ['01'], [], [], [], ['02'], [], [],
	]);
}

async function sample(directory) {
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, 'sample'), 'fixture');
}

async function expectedLogs(source, directory) {
	if (source === events) return eventOracle(directory);
	if (source === storage) {
		await sample(directory);
		// Use a real asynchronous read on both hosts. The Node shim only
		// adapts the virtual volume path and mount lifecycle.
		source = source.replace("import * as fs from '@silicts/fs/promises';", `
			import { readFile } from 'node:fs/promises';
			const fs = {
				async mount() {}, async unmount() {},
				readFile: (path, encoding) => readFile(path.slice('/flash/'.length), encoding)
			};
		`);
	}
	if (source === rejection || source === joinedRejection) {
		source = "process.on('unhandledRejection', error => console.log(error.message));\n" + source;
	}
	return nodeLogs(source, directory);
}

async function observe(source, directory, executable, args, expected) {
	if (source === storage) await sample(join((args[0]?.endsWith('.uvm') ? args[0] : executable) + '.storage', 'flash'));
	const commands = source === events ? 'serial 1 01\nreset\nserial 1 02\n' : '';
	const rejected = source === rejection || source === joinedRejection;
	const stdout = run(executable, args, commands, directory, rejected ? 1 : 0);
	const frames = decodeOutput(stdout);
	const logs = frames.flatMap(frame => frame.logs);
	for (const frame of frames) {
		assert.equal(frame.faulted, rejected && frame === frames.at(-1), JSON.stringify(frame.failure));
	}
	if (rejected) {
		const failure = frames.at(-1).failure;
		assert.equal(failure.kind, 'exception');
		assert.equal(failure.phase, 'async');
		logs.push(failure.message);
	}
	assert.deepEqual(logs, expected);
	if (source === events) eventFrames(frames);
	// Ordinary host timers can fire in one or several polls. Each snapshot
	// carries a per-command count, so compare totals across those polls.
	const instructions = frames.reduce((total, frame) => total + frame.metrics.instructions, 0);
	assert.ok(instructions > 0);
	return {
		instructions,
		failure: frames.at(-1).failure,
		turns: source === events ? frames.map(frame => frame.metrics.instructions) : undefined,
	};
}

test('the isolated handoff control finishes sixteen timer-driven calls', async t => {
	const output = join(root, 'out');
	await mkdir(output, { recursive: true });
	const dir = await mkdtemp(join(output, 'async-handoff-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fileName = join(root, 'examples', 'benchmark', 'src', 'async-handoff.ts');
	const source = await readFile(fileName, 'utf8');
	const input = join(dir, 'handoff.uvm');
	const runtime = join(resolve(root, process.env.CARGO_TARGET_DIR ?? 'target'), 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	// Run one complete round on the host. The board repeats for sampling.
	const once = source.replace('setTimeout(run, 60);', '');
	assert.notEqual(once, source);
	await writeFile(input, compileSource(once, { fileName, packageVersion: 40, target: 'desktop' }));
	const frames = decodeOutput(run(runtime, [input], '', dir));
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	const logs = frames.flatMap(frame => frame.logs);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /^BENCH 1 async-handoff-us \d+(\.\d+)?$/);
});

let build = process.env.UVM_TEST_AOT_NO_BUILD !== '1';
async function compare(source, dir, levels, joins, signal) {
	const expected = await expectedLogs(source, dir);
	const input = join(dir, 'app.uvm');
	await writeFile(input, compileSource(source, { fileName: join(dir, 'main.ts'), packageVersion: 40, target: 'desktop' }));
	let reference;
	for (const opt of levels) {
		signal.throwIfAborted();
		const app = await buildAot({ input, output: join(dir, 'app-' + opt + suffix), clang, opt }, { build, quiet: true });
		build = false;
		reference ??= await observe(source, dir, app.runtime, [input], expected);
		const native = await observe(source, dir, app.output, [], expected);
		assert.deepEqual(native, reference, 'LLVM O' + opt);
		if (opt === '2') {
			const strict = await observe(source, dir, app.output, ['--budget', '10000000'], expected);
			assert.deepEqual(strict, reference, 'budgeted LLVM');
		}
	}
	// The firmware shape joins private children and repeats scalar awaits.
	signal.throwIfAborted();
	const emitIr = join(dir, 'app-fixed.ll');
	const fixed = await buildAot({ input, output: join(dir, 'app-fixed' + suffix), clang, opt: '2', fixedShape: true, emitIr }, { build, quiet: true });
	assert.deepEqual(await observe(source, dir, fixed.output, [], expected), reference, 'fast-only LLVM');
	if (joins) {
		const llvm = await readFile(emitIr, 'utf8');
		const calls = [...llvm.matchAll(/@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (\d+),/g)];
		assert.ok(calls.some(call => Number(call[1]) >= 2 ** 31), 'no joined call');
	}
}

// Each case is a test of its own, so a slow machine fails the slow case.
// Every native build links the whole runtime. Scale the limit with their
// number, after an allowance for the Cargo build of the first case.
for (const [name, source] of [
	['T1, T4-T6, T8-T12 ready jobs, adoption, delegation, accessors and ordinary calls', ready],
	['joined children from startup, resumed and timer turns', joined],
	['joined child with an unhandled rejection', joinedRejection],
	['T2, T6, T7 timer roots and sibling cancellation', timers],
	['T3 native read and ready continuations', storage],
	['T6 unhandled rejection', rejection],
	['T7, T12 event, reset, turn limit and startup', events],
]) {
	const joins = source === joined || source === joinedRejection;
	const levels = joins ? ['2'] : ['0', '2'];
	test('Node, the interpreter and LLVM agree: ' + name, {
		skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
		timeout: 180000 + 240000 * (levels.length + 1),
	}, async t => {
		assert.ok(clang, missing);
		const output = join(root, 'out');
		await mkdir(output, { recursive: true });
		const dir = await mkdtemp(join(output, 'async-ready-'));
		const work = compare(source, dir, levels, joins, t.signal);
		// Past the time limit the running build still writes to its folder.
		t.after(async () => {
			await work.catch(() => {});
			await rm(dir, { recursive: true, force: true, maxRetries: 5 });
		});
		await work;
	});
}
