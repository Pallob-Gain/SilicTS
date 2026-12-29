// SilicTS integer loop versions (NG1): Node, checked interpreter and fast-only
// native parity, plus coverage and IR contract checks. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { readLoopReport, stripLlvmDebug, validateIntegerLoopIr } from '../tools/aot-integer-loops.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { trapCases, trapFixture, valueFixture } from './integer-loop-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

const executable = process.platform === 'win32' ? '.exe' : '';

// Nests the plan expects to version (proven or guarded). A nest the emitter
// leaves as binary64 only loses speed, so the list names the cases the review
// asked for: inclusive and descending bounds, final updates near 2^31,
// reachable !==, fractional and non-finite bounds, -0 and 2^53 accumulators,
// variable and negative steps, nests, monotone scans and early exits.
const VERSIONED = [
	'fillAndSum',
	'inclusive', 'offsetInclusive', 'unevenStep', 'finalUpdate', 'nearPowerOf31', 'descendingPastMinimum', 'notEqual',
	'notEqualDescending', 'fractional', 'fractionalDescending', 'literalFractional', 'nonFinite', 'accumulate',
	'countDown', 'skipSpaces', 'countSpaces',
	'negativeZeroLiteral', 'bigAccumulator', 'scaledSum', 'intermediates', 'wideProducts', 'countDownLocal',
	'descendingByThree', 'stepped', 'steppedDown', 'passes', 'overflowingNest', 'skipSpacesLocal', 'countSpacesLocal',
	'monotone', 'steppedSum', 'findByte', 'findByteLocal', 'labelled', 'throwAt', 'throwAtStatic', 'negativeProduct', 'negated',
	// Counters written inside their own loops (soundness review): the ranges
	// cover exit-path, temporary and inner-break writes and updates before
	// the failing test, so these keep versions with wider shadows.
	'bigOnBreak', 'bigOnBreakStatic', 'sumOnBreak', 'leafOnBreak', 'feedOnBreak', 'returnWritten', 'midWrite', 'innerBreak',
	'preDecrementStatic', 'preDecStaticSmall', 'stepFirstStatic', 'stepFirstNegative', 'notEqualPre', 'preIncrement', 'preIncLe',
	'preDecrement', 'stepFirst', 'advancedOuterStatic', 'advancedOuter',
];
// Proven without a guard: literal starts, bounds and steps (negative ones
// compile to NEG of a literal), and entry values the proof covers. throwAt
// compares its counter with a parameter, whose integrality only its guard
// can establish.
const STATIC = ['exclusiveZero', 'literalFractional', 'throwAtStatic', 'descendingPastMinimum', 'bigOnBreakStatic',
	'preDecrementStatic', 'preDecStaticSmall', 'stepFirstStatic', 'stepFirstNegative', 'notEqualPre', 'advancedOuterStatic'];
// Kept registers whose static nests must use i64 because a counter takes a
// value outside i32: a break write, or the update before the failing test.
const WIDE = { bigOnBreakStatic: 1, preDecrementStatic: 1, preDecStaticSmall: 1, stepFirstStatic: 1, notEqualPre: 1, advancedOuterStatic: 1 };
// Never versioned: the bound of notEqualUnreachable cannot be reached by its
// step, and the counter of notEqualNearPowerOf53 passes 2^53, where binary64
// increments stop being exact. Module-bound buffers can now be scanned
// with an integer counter while retaining each checked load at its PC.
const REJECTED = {
	fillMap: 'boxed-fill-cost', fillSet: 'boxed-fill-cost',
	notEqualUnreachable: 'not-equal-unreachable', notEqualNearPowerOf53: 'guard-always-fails',
};

function nodeLogs(source) {
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
	const result = spawnSync(process.execPath, ['--input-type=module'], { input: outputText, encoding: 'utf8', timeout: 60000 });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trimEnd().split(/\r?\n/);
}

function frames(file, args, input, status = 0) {
	const result = spawnSync(file, args, { input, encoding: 'latin1', windowsHide: true, timeout: 120000 });
	assert.ifError(result.error);
	assert.equal(result.status, status, result.stderr);
	return decodeOutput(result.stdout);
}

// The observable result of each frame: logs, fault and disposal, the failure
// (message, function, PC, phase) and the instruction count.
const observed = list => list.map(frame => ({ logs: frame.logs, faulted: frame.faulted, disposed: frame.disposed,
	failure: frame.failure ?? null, instructions: frame.metrics?.instructions }));

async function build(t, name, source, options) {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable');
		return undefined;
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', `integer-loops-${name}-`));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	// Each nest is reported for the function that contains it, so the calls stay.
	await writeFile(input, compileSource(source, { fileName: join(dir, name + options.extension), packageVersion: 40, expandCalls: false, ...options.compile }));
	const output = join(dir, 'fast' + (executable || '.native'));
	const ir = join(dir, 'fast.ll'), loops = join(dir, 'fast.loops.json');
	const fast = await buildAot({ input, output, clang, emitIr: ir, loopReport: loops, fixedShape: true, integerLoops: true },
		{ quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const llvm = await readFile(ir, 'utf8');
	const report = readLoopReport(await readFile(loops, 'utf8'), { llvm, enabled: true });
	assert.deepEqual(fast.manifest.integerLoops, { enabled: true, ...report.summary });
	// The A/B control: the same verified package without integer versions.
	const control = join(dir, 'control.ll'), controlLoops = join(dir, 'control.loops.json');
	const emitter = join(dirname(fast.runtime), 'uvm-aot' + executable);
	const triple = /^target triple = "([^"]+)"/m.exec(llvm)[1];
	// buildAot emits a layout header, enabling direct native memory access.
	// Keep that ABI identical on both sides of the integer-loop comparison.
	const emitted = spawnSync(emitter, [input, '--emit-llvm', control, '--emit-layout', join(dir, 'control.h'),
		'--fixed-shape', '--target-triple', triple,
		'--emit-loop-report', controlLoops, '--no-integer-loops'], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
	assert.equal(emitted.status, 0, emitted.stderr);
	// readLoopReport rejects a disabled report with any versioned nest.
	const disabled = readLoopReport(await readFile(controlLoops, 'utf8'), { enabled: false });
	assert.equal(disabled.fingerprint, report.fingerprint);
	const strict = join(dir, 'strict' + (executable || '.native'));
	await buildAot({ input, output: strict, clang }, { quiet: true, build: false });
	return { input, output, strict, runtime: fast.runtime, llvm, report, control: await readFile(control, 'utf8') };
}

function nests(report, name) {
	const fn = report.functions.find(item => item.name === name);
	assert.ok(fn, `no loop report for ${name}`);
	return fn.nests;
}

// The emitted IR keeps the contract of docs/spec/aot-abi-v9.md: unchanged
// functions without versions; per version the same checkpoints, position
// stores and charges; no binary64 add, subtract or ordered compare per
// iteration; no tick, strict copy or speculative read.
function checkIr(app) {
	const result = validateIntegerLoopIr({ llvm: stripLlvmDebug(app.llvm), control: app.control, report: app.report });
	const versioned = new Set(app.report.functions.filter(fn => fn.nests.some(nest => nest.class !== 'rejected')).map(fn => fn.name));
	assert.deepEqual(new Set(result.functions.map(fn => fn.name)), versioned);
	return result;
}

test('integer loop versions keep Node values, interpreter instruction counts and the binary64 fallback', { timeout: 900000 }, async t => {
	const app = await build(t, 'values', valueFixture, { extension: '.ts' });
	if (!app) return;
	const expected = nodeLogs(valueFixture);
	assert.ok(expected.length > 150);
	const interpreter = observed(frames(app.runtime, [app.input], 'reset\nquit\n'));
	assert.equal(interpreter.length, 2);
	for (const frame of interpreter) {
		assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
		assert.deepEqual(frame.logs, expected, 'checked interpreter output equals Node bit for bit (-0, NaN, Infinity, 2^53)');
	}
	assert.equal(interpreter[0].instructions, interpreter[1].instructions);
	// Fast-only native code settles its deferred charges before the host reads them.
	assert.deepEqual(observed(frames(app.output, [], 'reset\nquit\n')), interpreter);
	// The strict path (explicit budget) never uses integer versions.
	const budgeted = observed(frames(app.strict, ['--budget', '50000000'], 'reset\nquit\n'));
	assert.deepEqual(budgeted.map(frame => frame.logs), interpreter.map(frame => frame.logs));
	assert.deepEqual(budgeted.map(frame => frame.instructions), interpreter.map(frame => frame.instructions));

	assert.equal(app.report.integerLoops, true);
	assert.equal(app.report.specialized, true);
	for (const name of VERSIONED)
		assert.ok(nests(app.report, name).some(nest => nest.class !== 'rejected'), `${name}: ${JSON.stringify(nests(app.report, name))}`);
	for (const name of STATIC) assert.equal(nests(app.report, name)[0].class, 'static', name);
	for (const [name, count] of Object.entries(WIDE)) {
		const wide = nests(app.report, name)[0].shadows.filter(shadow => shadow.endsWith(':i64'));
		assert.ok(wide.length >= count, `${name}: ${JSON.stringify(nests(app.report, name)[0].shadows)}`);
	}
	for (const [name, reason] of Object.entries(REJECTED))
		assert.deepEqual(nests(app.report, name).map(nest => nest.reason), [reason], name);
	// A receiver written in its nest (even by a MOVE from an invariant
	// register) gets no window guard: it could check the wrong buffer.
	// Its mixed u8/f64 comparison remains a native floating operation and
	// blocks a partial integer version even after the entry checks fuse.
	assert.deepEqual(nests(app.report, 'swappedWindow').map(nest => nest.reason), ['binary64-remains']);
	// The guard of a variable step requires a positive integral step: zero,
	// negative and NaN steps take the binary64 loop.
	const [stepped] = nests(app.report, 'stepped');
	assert.ok(stepped.guard.some(fact => /^1 <= integer\(r\d+\)$/.test(fact)), JSON.stringify(stepped.guard));
	// Nested trip products are bounded by the guard, not assumed.
	const [nest] = nests(app.report, 'overflowingNest');
	assert.equal(nest.loops.length, 2);
	assert.ok(nest.guard.some(fact => fact.includes('trip(0, ceil(r') && fact.includes(') * trip(0, ceil(r')), JSON.stringify(nest.guard));
	// A guard holds no condition that the leaf domains or its other
	// conditions decide: trip(0, ceil(n), 1) <= 2^31 - 1 follows from
	// ceil(n) <= 2^31 - 1, and -(2^53 - 1) <= integer(n) always holds.
	const [broken] = nests(app.report, 'bigOnBreak');
	assert.deepEqual(broken.guard.toSorted(), ['-2147483648 <= ceil(r1)', 'ceil(r1) <= 2147483647'], JSON.stringify(broken.guard));
	for (const fn of app.report.functions)
		for (const item of fn.nests)
			for (const fact of item.guard ?? [])
				assert.ok(!/^-9007199254740991 <= (?:integer|ceil|floor)\(r\d+\)$/.test(fact), `${fn.name}: ${fact}`);
	// Before, 1 + max(start, 2^31 - 1) <= 2^31 - 1 made this guard always fail.
	assert.ok(nests(app.report, 'preIncLe')[0].shadows.some(shadow => shadow.endsWith(':i64')));
	// Every deferred-charge check is an unlikely branch, in integer versions
	// and in the binary64 fallback alike.
	const checks = [...app.llvm.matchAll(/^ {2}br i1 %needs_check_\w+(?:\.i)?, .*$/gm)].map(([line]) => line);
	assert.ok(checks.length > 20 && checks.every(line => line.includes('!prof !{!"branch_weights", i32 1, i32 64}')), checks.slice(0, 3).join('\n'));
	assert.ok(checks.some(line => line.includes('.i,')) && checks.some(line => !line.includes('.i,')));
	checkIr(app);
	await checkExpanded(t, app, expected);
});

// One function then holds the nests of many. None of them may lose its version
// because the others have used up a limit of the function, or because the code
// that leaves the loop calculates in binary64.
async function checkExpanded(t, plain, expected) {
	const app = await build(t, 'expanded', valueFixture, { extension: '.ts', compile: { expandCalls: true } });
	const versions = ({ summary }) => summary.static + summary.guarded;
	assert.ok(app.report.functions.length < plain.report.functions.length);
	assert.ok(versions(app.report) >= versions(plain.report), JSON.stringify([app.report.summary, plain.report.summary]));
	const interpreter = observed(frames(app.runtime, [app.input], 'reset\nquit\n'));
	for (const frame of interpreter) assert.deepEqual(frame.logs, expected);
	assert.deepEqual(observed(frames(app.output, [], 'reset\nquit\n')), interpreter);
	checkIr(app);
}

// The copies of short loops need much text for few instructions. All of them
// fit into the function that contains the loops, however many they are.
test('short loops of many functions keep their integer versions in one caller', { timeout: 900000 }, async t => {
	for (const count of [5, 12]) {
		const each = make => Array.from({ length: count }, (_, k) => make(k)).join('\n');
		const source = `
			${each(k => `function sum${k}(n: f64): f64 { let sum: f64 = ${k}; for (let i: f64 = 0; i < n; i++) sum += i; return sum; }`)}
			function run(count: i32, limit: f64): f64 {
				let all: f64 = 0;
				for (let round = 0; round < count; round++) { ${each(k => `all += sum${k}(limit);`)} }
				return all % 1000;
			}
			console.log(run(2, 10), run(9, 1000), run(3, 2.5), run(1, NaN));`;
		const app = await build(t, 'many', source, { extension: '.ts', compile: { expandCalls: true } });
		if (!app) return;
		assert.deepEqual(nests(app.report, 'run').filter(nest => nest.class !== 'guarded').map(nest => nest.reason), ['no-counted-test']);
		assert.equal(app.report.summary.guarded, count);
		const interpreter = observed(frames(app.runtime, [app.input], 'reset\nquit\n'));
		for (const frame of interpreter) assert.deepEqual(frame.logs, nodeLogs(source.replace(/: [if]\d+/g, '')));
		assert.deepEqual(observed(frames(app.output, [], 'reset\nquit\n')), interpreter);
		checkIr(app);
	}
});

// The entry of a direct call returns a status that also holds the charge, and
// one more bit if the result is no scalar. The copy of a loop has the same
// return with other names. compareTyped also builds the form without a count.
test('every kind of result can leave an integer version', { timeout: 900000 }, async t => {
	const results = `
		function scalar(n: f64): f64 { for (let i: f64 = 0; i < n; i++) if (i === 3) return i + 0.5; return -1; }
		function text(n: f64): string { for (let i: f64 = 0; i < n; i++) if (i === 3) return 'at ' + (i + 0.5); return 'none'; }
		function list(n: f64): f64[] {
			let sum: f64 = 0;
			for (let i: f64 = 0; i < n; i++) { if (i === 3) return [i * 0.5, sum]; sum += i; }
			return [];
		}
		function record(n: f64): { at: f64, sum: f64 } {
			let sum: f64 = 0;
			for (let i: f64 = 0; i < n; i++) { if (i === 3) return { at: i * 0.5, sum }; sum += i; }
			return { at: -1, sum };
		}
		function nothing(n: f64, seen: f64[]): void {
			let sum: f64 = 0;
			for (let i: f64 = 0; i < n; i++) { if (i === 3) { seen.push(sum * 0.5); return; } sum += i; }
			seen.push(-1);
		}
		function missing(n: f64): string | undefined { for (let i: f64 = 0; i < n; i++) if (i === 3) return undefined; return 'none'; }
		function caught(n: f64): string {
			let sum: f64 = 0;
			for (let i: f64 = 0; i < n; i++) {
				try { if (i === 3) throw new Error('three'); sum += i; }
				catch (error) { return 'at ' + (sum - 1); }
			}
			return 'none';
		}
		const seen: f64[] = [];
		for (const n of [2, 9] as f64[]) {
			const found = record(n);
			nothing(n, seen);
			console.log(scalar(n), text(n), list(n).join(), found.at, found.sum, seen.join(), missing(n) === undefined, caught(n));
		}`;
	const logs = ['-1 none  -1 1 -1 false none', '3.5 at 3.5 1.5,3 1.5 3 -1,1.5 true at 2'];
	for (const expandCalls of [false, true]) {
		await compareTyped(t, { source: results, expandCalls, checkExpanded: false }, logs, ir => {
			if (expandCalls) return;
			const returns = name => ir.match(new RegExp(`^  ret i32 %${name}_\\d+\\.i$`, 'gm'))?.length;
			assert.equal(returns('slot_settled'), 4, 'text, list, record and caught');
			assert.equal(returns('settled'), 2, 'scalar and nothing');
			assert.equal(returns('return'), 1, 'missing');
		});
	}
});

test('traps, panics and watchdog cancellation inside integer nests keep their PCs, charges and handler bypass', { timeout: 900000 }, async t => {
	const app = await build(t, 'traps', trapFixture, { extension: '.tsx', compile: { target: 'desktop' } });
	if (!app) return;
	const commands = cases => cases.map((_, index) => `click ${index + 1}\nreset\n`).join('') + 'quit\n';
	function run(file, args, cases) {
		const list = observed(frames(file, args, commands(cases)));
		assert.equal(list.length, 1 + 2 * cases.length);
		assert.deepEqual(list[0].logs, ['ready']);
		cases.forEach(([name, message, logs], index) => {
			const fault = list[1 + 2 * index], reset = list[2 + 2 * index];
			assert.equal(fault.faulted, true, name);
			assert.equal(fault.disposed, true, name);
			assert.deepEqual(fault.logs, logs, `${name}: fatal traps bypass catch and later finally blocks`);
			assert.equal(fault.failure.function, name);
			assert.equal(fault.failure.message, message);
			assert.equal(reset.faulted, false);
			assert.deepEqual(reset.logs, ['ready']);
		});
		return list;
	}
	const interpreter = run(app.runtime, [app.input], trapCases);
	const native = run(app.output, [], trapCases);
	// Watchdog expiry is timing dependent: both executors observe it inside
	// the counted loop, the native one at a bounded checkpoint, in a guarded
	// (spin) and in a proven (spinStatic) nest.
	const watchdogs = new Map([['spin', 'guarded'], ['spinStatic', 'static']]);
	const timed = new Set([...watchdogs.keys()].map(name => 1 + 2 * trapCases.findIndex(([item]) => item === name)));
	for (let index = 0; index < interpreter.length; index++) {
		if (timed.has(index)) continue;
		assert.deepEqual(native[index], interpreter[index], `frame ${index}: same failure PC, logs and instruction count`);
	}
	for (const [name, kind] of watchdogs) {
		const [nest] = nests(app.report, name);
		assert.equal(nest.class, kind, name);
		const frame = 1 + 2 * trapCases.findIndex(([item]) => item === name);
		for (const list of [interpreter, native]) {
			const { pc } = list[frame].failure;
			assert.ok(pc >= nest.header && pc <= nest.end, `${name}: watchdog pc ${pc} outside ${nest.header}-${nest.end}`);
		}
	}
	// The checked u8 load proves its range at the read. The grid has
	// constant bounds and needs no guard or speculative buffer access.
	const strictCases = trapCases.filter(([name]) => !watchdogs.has(name));
	assert.deepEqual(run(app.strict, ['--budget', '100000'], strictCases), interpreter.slice(0, 1 + 2 * strictCases.length));
	assert.equal(nests(app.report, 'grid')[0].class, 'static');
	for (const name of ['sumThrough', 'steppedPast']) assert.equal(nests(app.report, name)[0].class, 'guarded', name);
	checkIr(app);
});
