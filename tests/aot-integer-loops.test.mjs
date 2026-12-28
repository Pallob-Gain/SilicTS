// SilicTS integer loop report and IR check helpers. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { INTEGER_LOOP_MARKERS, formatLoopReport, integerLoopArgs, integerLoopsEnabled, integerLoopSummary, readLoopReport,
	stripLlvmDebug, validateFirmwareIntegerLoops, validateIntegerLoopIr } from '../tools/aot-integer-loops.mjs';
import { firmwareManifestOwnerTurn, firmwareInstructionCountArgs, validateFirmwareInstructionCount } from '../tools/firmware-features.mjs';
import { verifyIntegerLoops } from '../tools/verify-firmware.mjs';
import { buildPrelude, layoutHeader } from '../tools/aot-layout.mjs';

// UVM40 lowers the loop directly at i32 width. Its counter never needs
// a second copy or a runtime test for binary64 integrality.
const valueFixture = `
function sum(count: i32): i32 {
    let total = 0;
    for (let index = 0; index < count; index++) total += index;
    return total;
}
console.log(sum(100));
`;

const header = `; uVM LLVM AOT output. Project license not yet selected.
; AOT ABI 10, program fingerprint 0123456789abcdef.
declare i32 @uvm_aot_checkpoint(ptr, i32, i32, i32)
declare i32 @uvm_aot_return_counted(ptr, i32, i32)
declare i32 @uvm_aot_set_number(ptr, i32, double)
declare i32 @uvm_aot_tick(ptr, i32)
`;
const other = `
define i32 @uvm_aot_fn_0(ptr %ctx) strictfp {
entry:
  ret i32 0
}
`;
// A counted loop at pcs 5..18 in the shape the fast-only emitter produces.
const preheader = `
define i32 @uvm_aot_fn_1(ptr %ctx) strictfp {
entry:
  %position_pc = getelementptr inbounds i8, ptr %ctx, i32 4
  br label %pc_0
pc_0:
  ; silicts-pc 0
  store i32 0, ptr %position_pc
`;
const binary64 = suffix => `pc_5${suffix}:
  ; silicts-internal
  %check_5${suffix} = call i32 @uvm_aot_checkpoint(ptr %ctx, i32 1, i32 5, i32 0)
  br label %body_5${suffix}
body_5${suffix}:
  ; silicts-pc 8
  %test_8${suffix} = fcmp olt double 0.0, 1.0
  br i1 %test_8${suffix}, label %pc_10${suffix}, label %pc_19
pc_10${suffix}:
  ; silicts-pc 12
  %sum_12${suffix} = fadd double 0.0, 1.0
  %new_count_12${suffix} = add i32 %old_count_12${suffix}, 3
  store i32 %new_count_12${suffix}, ptr %pending
  ; silicts-pc 14
  store i32 14, ptr %position_pc
  ; silicts-pc 16
  %next_16${suffix} = fsub double 2.0, 1.0
  br label %pc_5${suffix}
`;
const integer = (extra = '') => `pc_5_int:
  ; silicts-internal
  %check_5_int = call i32 @uvm_aot_checkpoint(ptr %ctx, i32 1, i32 5, i32 0)
  br label %body_5_int
body_5_int:
  ; silicts-pc 8
  %test_8_int = icmp slt i32 0, 1
  br i1 %test_8_int, label %pc_10_int, label %exit_int
pc_10_int:
  ; silicts-pc 12
  %sum_12_int = add nsw i64 0, 1
  %new_count_12_int = add i32 %old_count_12_int, 3
  store i32 %new_count_12_int, ptr %pending
  ; silicts-pc 14
  store i32 14, ptr %position_pc
  ; silicts-pc 16
  %next_16_int = sub nsw i32 2, 1${extra}
  br label %pc_5_int
exit_int:
  %live_out = sitofp i64 %sum_12_int to double
  br label %pc_19
`;
const tail = `pc_19:
  ; silicts-internal
  store i32 20, ptr %position_pc
  %result = call i32 @uvm_aot_return_counted(ptr %ctx, i32 15, i32 0)
  ret i32 %result
}
`;
const guard = `  %guard = icmp sle i64 0, 2147483647
  br i1 %guard, label %pc_5_int, label %pc_5
`;
const control = header + other + preheader + '  br label %pc_5\n' + binary64('') + tail;
const guarded = (body = integer()) => header + other + preheader + guard + binary64('') + body + tail;

function report({ integerLoops = true, specialized = true, nest = guardedNest } = {}) {
	const nests = integerLoops ? [nest] : [{ header: 5, end: 18, class: 'rejected', pc: 5, reason: 'disabled' }];
	const counts = { static: 0, guarded: 0, rejected: 0, duplicatedInstructions: 0 };
	for (const item of nests) { counts[item.class]++; counts.duplicatedInstructions += item.duplicated ?? 0; }
	return {
		format: 'silicts-loop-coverage-v1', fingerprint: '0123456789abcdef', integerLoops, specialized, policy: 'effects',
		summary: counts, functions: [{ id: 1, name: 'count', nests }],
	};
}
const guardedNest = {
	header: 5, end: 18, class: 'guarded',
	loops: [{ header: 5, end: 18, test: 8, induction: 5, relation: '<', offset: 0, step: '1', trip: null }],
	shadows: ['r3:i64', 'r5:i32'], leaves: ['ceil(r1)'], entryLeaves: 0, conditions: 2, integerOps: 4, conversions: 0,
	exits: 1, duplicated: 14, kernelsOnly: true, guard: ['trip(0, ceil(r1), 1) <= 2147483647', 'ceil(r1) <= 2147483647'],
};
const staticNest = { ...guardedNest, class: 'static', leaves: [], conditions: 0, duplicated: 0, guard: [] };

test('the integer loop switch defaults on and accepts only explicit values', () => {
	assert.equal(integerLoopsEnabled(undefined, {}), true);
	assert.equal(integerLoopsEnabled(undefined, { UVM_AOT_INTEGER_LOOPS: '1' }), true);
	assert.equal(integerLoopsEnabled(undefined, { UVM_AOT_INTEGER_LOOPS: '0' }), false);
	assert.equal(integerLoopsEnabled('on', { UVM_AOT_INTEGER_LOOPS: '0' }), true);
	assert.equal(integerLoopsEnabled('off', {}), false);
	assert.equal(integerLoopsEnabled(false, {}), false);
	assert.throws(() => integerLoopsEnabled('no', {}), /on or off/);
	assert.throws(() => integerLoopsEnabled(undefined, { UVM_AOT_INTEGER_LOOPS: 'false' }), /0 or 1/);
	assert.deepEqual(integerLoopArgs({ report: 'a.json', fixed: true }), ['--emit-loop-report', 'a.json']);
	assert.deepEqual(integerLoopArgs({ report: 'a.json', fixed: true, enabled: false }), ['--emit-loop-report', 'a.json', '--no-integer-loops']);
	assert.deepEqual(integerLoopArgs({ fixed: false }), []);
	// Dual desktop builds carry versions in their fast bodies: the switch
	// applies, the report (fast-only IR) does not.
	assert.deepEqual(integerLoopArgs({ fixed: false, enabled: false }), ['--no-integer-loops']);
	assert.throws(() => integerLoopArgs({ report: 'a.json' }), /fast-only/);
	assert.throws(() => integerLoopArgs({ fixed: true, enabled: 'off' }), /boolean/);
});

test('coverage reports are checked for consistency, program identity and the A/B selection', () => {
	const parsed = readLoopReport(JSON.stringify(report()), { llvm: guarded(), enabled: true });
	assert.deepEqual(integerLoopSummary(parsed), { enabled: true, static: 0, guarded: 1, rejected: 0, duplicatedInstructions: 14 });
	assert.throws(() => readLoopReport({ ...report(), format: 'other' }), /format/);
	assert.throws(() => readLoopReport(report(), { llvm: guarded().replace('0123456789abcdef', 'fedcba9876543210') }), /different program/);
	assert.throws(() => readLoopReport(report(), { enabled: false }), /switch/);
	assert.throws(() => readLoopReport({ ...report(), summary: { static: 0, guarded: 1, rejected: 0, duplicatedInstructions: 13 } }), /summary/);
	assert.throws(() => readLoopReport(report({ nest: { ...staticNest, duplicated: 3 } })), /static integer nest/);
	assert.throws(() => readLoopReport(report({ nest: { ...staticNest, guard: ['1 <= 2'] } })), /static integer nest/);
	assert.throws(() => readLoopReport(report({ nest: { ...guardedNest, guard: [], leaves: [] } })), /guarded integer nest/);
	assert.throws(() => readLoopReport(report({ nest: { ...guardedNest, shadows: ['r3:f64'] } })), /shadow/);
	const disabled = report({ integerLoops: false });
	assert.equal(readLoopReport(disabled, { enabled: false }).summary.rejected, 1);
	assert.throws(() => readLoopReport({ ...disabled, functions: [{ id: 1, name: 'count', nests: [{ header: 5, end: 18, class: 'rejected', pc: 5, reason: 'no-counted-test' }] }] }), /disabled/);
	const text = formatLoopReport(readLoopReport({
		...report(), summary: { static: 0, guarded: 1, rejected: 1, duplicatedInstructions: 14 },
		functions: [{ id: 1, name: 'count', nests: [guardedNest, { header: 30, end: 40, class: 'rejected', pc: 33, reason: 'suspension' }] }],
	}));
	assert.match(text, /^Integer loops enabled: 0 static, 1 guarded, 1 rejected nests; 14 duplicated instructions$/m);
	assert.match(text, /^ {2}count \(fn 1\): guarded 5-18 \(2 integer locals guard \[ceil\(r1\)\], 2 conditions, 14 duplicated\); rejected 30-40: suspension at pc 33$/m);
	assert.match(text, /rejection reasons: suspension 1/);
});

test('a guarded version keeps every checkpoint and position store once per version and removes binary64 work', () => {
	const checked = validateIntegerLoopIr({ llvm: guarded(), control, report: report() });
	assert.deepEqual(checked.functions, [{ id: 1, name: 'count', nests: 1, binary64Replaced: 3, binary64Remaining: 0, conversions: 0 }]);
	// An unchanged operation may keep binary64 work other than add, subtract
	// and ordered comparison, with one conversion per counted use.
	const partial = guarded(integer('\n  %wide = sitofp i32 %next_16_int to double\n  %kept = fmul double %wide, 2.0'));
	const counted = report({ nest: { ...guardedNest, conversions: 1 } });
	assert.deepEqual(validateIntegerLoopIr({ llvm: partial, control, report: counted }).functions[0],
		{ id: 1, name: 'count', nests: 1, binary64Replaced: 3, binary64Remaining: 1, conversions: 1 });
	assert.throws(() => validateIntegerLoopIr({ llvm: partial, control, report: report() }), /converts 1 values per iteration; the report allows 0/);
	// Conversions on the exits and guard work outside the cycle are not per iteration.
	const exits = guarded(integer().replace('%live_out = sitofp i64', '%live_out = sitofp i32').replace('i64 %sum_12_int to', 'i32 %next_16_int to'))
		.replace('  %guard = icmp', '  %range = fcmp olt double 1.0, 2147483648.0\n  %guard = icmp');
	assert.equal(validateIntegerLoopIr({ llvm: exits, control, report: report() }).functions[0].conversions, 0);
	// This also holds inside another loop. The way out may then calculate as well.
	const nested = ir => ir.replace('  ret i32 %result\n}\n', '  %again = icmp eq i32 %result, 0\n  br i1 %again, label %pc_0, label %done\ndone:\n  ret i32 %result\n}\n');
	const leaving = exits.replace('exit_int:\n', 'exit_int:\n  ; silicts-pc 9\n  %shown = fcmp olt double 1.0, 2.0\n');
	assert.notEqual(leaving, exits);
	assert.equal(validateIntegerLoopIr({ llvm: nested(leaving), control: nested(control), report: report() }).functions[0].conversions, 0);
	assert.throws(() => validateIntegerLoopIr({ llvm: nested(partial), control: nested(control), report: report() }), /converts 1 values per iteration/);
	for (const [llvm, message] of [
		[guarded(integer().replace(/^ {2}%check_5_int = .*\n/m, '')), /checkpoint sites at pc 5: 1 instead of 2/],
		[guarded(integer().replace('i32 1, i32 5, i32 0)', 'i32 1, i32 6, i32 0)')), /checkpoint sites at pc [56]/],
		[guarded(integer().replace('store i32 14,', 'store i32 15,')), /position sites at pc 1[45]/],
		[guarded(integer('\n  %t = call i32 @uvm_aot_tick(ptr %ctx, i32 1)')), /uses @uvm_aot_tick/],
		[guarded(integer('\n  %n = call i32 @uvm_aot_set_number(ptr %ctx, i32 3, double 1.0)')), /calls uvm_aot_set_number/],
		[guarded(integer().replace('%old_count_12_int, 3', '%old_count_12_int, 2')), /charges 5 instructions in nest 5-18 instead of 6/],
		[guarded(integer('\n  %counted_16_int = add i32 %count_16_int, 1\n  store i32 %counted_16_int, ptr %pending')), /charges 7 instructions/],
		[guarded().replace('  %guard = icmp', '  %counted_g = add i32 %count_g, 1\n  store i32 %counted_g, ptr %pending\n  %guard = icmp'), /changed the charges at pc 0 outside its nests/],
		[guarded(integer('\n  %a = fadd double 1.0, 2.0')), /keeps 1 __adddf3 per iteration/],
		[guarded(integer('\n  %a = fsub nnan double 1.0, 2.0')), /keeps 1 __subdf3 per iteration/],
		[guarded(integer('\n  %a = fcmp ugt double 1.0, 2.0')), /keeps 1 __gtdf2 per iteration/],
		[guarded(integer('\n  %a = call i1 @llvm.experimental.constrained.fcmp.f64(double 1.0, double 2.0, metadata !"olt", metadata !"fpexcept.strict")')), /keeps 1 __ltdf2/],
		[guarded(integer('\n  %a = fmul double 1.0, 2.0\n  %b = fdiv double 1.0, 2.0\n  %c = fcmp oeq double 1.0, 2.0')), /keeps 3 of 3 binary64 operations per iteration/],
		[guarded().replace('ret i32 0', 'ret i32 1'), /uvm_aot_fn_0 has no integer loop version but differs/],
		[guarded().replace('declare i32 @uvm_aot_tick', 'declare i32 @uvm_aot_interpret(ptr)\ndeclare i32 @uvm_aot_tick'), /new helper uvm_aot_interpret/],
	]) assert.throws(() => validateIntegerLoopIr({ llvm, control, report: report() }), message);
	// LLVM intrinsics carry the guard's checked arithmetic.
	const intrinsic = guarded().replace('declare i32 @uvm_aot_tick', 'declare { i64, i1 } @llvm.sadd.with.overflow.i64(i64, i64)\ndeclare i32 @uvm_aot_tick')
		.replace('  %guard = icmp', '  %sum = call { i64, i1 } @llvm.sadd.with.overflow.i64(i64 1, i64 2)\n  %guard = icmp');
	assert.equal(validateIntegerLoopIr({ llvm: intrinsic, control, report: report() }).functions.length, 1);
});

test('countdown builds compare instruction charges across integer loop versions', () => {
	const countdown = ir => ir.replaceAll('ptr %pending', 'ptr %left').replaceAll('add i32 %old_count', 'sub i32 %old_count');
	const verify = llvm => validateIntegerLoopIr({ llvm, control: countdown(control), report: report() });
	const llvm = countdown(guarded());
	assert.equal(verify(llvm).functions.length, 1);
	assert.throws(() => verify(llvm.replace('%old_count_12_int, 3', '%old_count_12_int, 2')), /charges 5 instructions/);
	assert.throws(() => verify(llvm.replace('sub i32 %old_count_12_int', 'add i32 %old_count_12_int')), /wrong direction/);
});

test('a static nest is replaced in place, and disabled or unspecialized builds equal the control', () => {
	const inPlace = header + other + preheader + '  br label %pc_5_int\n' + integer() + tail;
	assert.deepEqual(validateIntegerLoopIr({ llvm: inPlace, control, report: report({ nest: staticNest }) }).functions[0].binary64Remaining, 0);
	// A static nest must not keep the binary64 copy, so its checkpoints would double.
	assert.throws(() => validateIntegerLoopIr({ llvm: guarded(), control, report: report({ nest: staticNest }) }), /checkpoint sites at pc 5: 2 instead of 1/);
	assert.deepEqual(validateIntegerLoopIr({ llvm: control, control, report: report({ integerLoops: false }) }).functions, []);
	assert.throws(() => validateIntegerLoopIr({ llvm: guarded(), control, report: report({ integerLoops: false }) }), /differs from its control/);
	assert.throws(() => validateIntegerLoopIr({ llvm: guarded(), control, report: report({ specialized: false }) }), /differs from its control/);
});

test('an outlined integer version must be internal and called only from its registered body', () => {
	const outlined = `
define internal fastcc i32 @uvm_aot_intloop_1_5(ptr %ctx, ptr %position_pc) {
entry:
  br label %pc_5_int
${integer().replace('label %pc_19', 'label %done')}done:
  ret i32 0
}
`;
	const call = '  %guard = icmp sle i64 0, 2147483647\n  br i1 %guard, label %call_int, label %pc_5\ncall_int:\n  %status = call fastcc i32 @uvm_aot_intloop_1_5(ptr %ctx, ptr %position_pc)\n  br label %pc_19\n';
	const llvm = header + other + preheader + call + binary64('') + tail + outlined;
	assert.equal(validateIntegerLoopIr({ llvm, control, report: report() }).outlined, 1);
	assert.throws(() => validateIntegerLoopIr({ llvm: llvm.replace('define internal fastcc', 'define fastcc'), control, report: report() }), /must not be exported/);
	assert.throws(() => validateIntegerLoopIr({ llvm: llvm.replace('define i32 @uvm_aot_fn_0(ptr %ctx) strictfp {\nentry:\n', 'define i32 @uvm_aot_fn_0(ptr %ctx) strictfp {\nentry:\n  %x = call fastcc i32 @uvm_aot_intloop_1_5(ptr %ctx, ptr null)\n'), control, report: report() }), /outside its registered body/);
	assert.throws(() => validateIntegerLoopIr({ llvm: llvm.replaceAll('uvm_aot_intloop_1_5', 'uvm_aot_intloop_1_6'), control, report: report() }), /Unexpected LLVM function/);
});

test('firmware verification strips source annotations and checks the manifest summary', () => {
	const annotate = text => text.split('\n').map(line => /^\s+(?:%[^=]+ = |(?:ret|br|call|store)\b)/.test(line) ? line + ', !dbg !7' : line)
		.join('\n').replace('strictfp {', 'strictfp !dbg !3 {') + '\n!llvm.dbg.cu = !{!1}\n!7 = !DILocation(line: 3, column: 1, scope: !3)\n';
	assert.equal(stripLlvmDebug(annotate(guarded())).trimEnd(), guarded().trimEnd());
	const summary = { enabled: true, static: 0, guarded: 1, rejected: 0, duplicatedInstructions: 14 };
	const emitted = { llvm: annotate(guarded()), report: JSON.stringify(report()) };
	const result = validateFirmwareIntegerLoops(summary, { report: JSON.stringify(report()), llvm: annotate(guarded()), control: annotate(control), emitted });
	assert.throws(() => validateFirmwareIntegerLoops(summary, { report: JSON.stringify(report()), llvm: annotate(guarded()), control: annotate(control) }), /re-emission/);
	assert.equal(result.versionedFunctions, 1);
	assert.equal(result.binary64Replaced, 3);
	assert.equal(validateFirmwareIntegerLoops(undefined, {}), undefined);
	assert.throws(() => validateFirmwareIntegerLoops({ ...summary, guarded: 2 }, { report: JSON.stringify(report()), llvm: guarded(), control }), /manifest disagrees/);
	assert.throws(() => validateFirmwareIntegerLoops({ ...summary, enabled: false }, { report: JSON.stringify(report()), llvm: guarded(), control }), /switch/);
	assert.throws(() => validateFirmwareIntegerLoops({ enabled: true }, { report: '{}', llvm: guarded(), control }), /manifest/);
});

function firmwareEmitter(t) {
	const emitter = resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'release', 'uvm-aot' + (process.platform === 'win32' ? '.exe' : ''));
	if (!existsSync(emitter)) {
		assert.notEqual(process.env.UVM_REQUIRE_LLVM, '1', `missing ${emitter}`);
		t.skip('uvm-aot is not built');
		return;
	}
	return emitter;
}

test('fixed countdown emission requires typed firmware or IR inspection and re-verifies without a reader', async t => {
	const emitter = firmwareEmitter(t);
	if (!emitter) return;
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'countdown-verify-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'application.uvm'), llvm = join(dir, 'application.ll'), registration = join(dir, 'application.rs');
	const registry = join(dir, 'native/native-registry.tsv'), bindings = join(dir, 'native/native-registry.rs');
	await mkdir(join(dir, 'native'));
	await writeFile(registry, '');
	await writeFile(bindings, '');
	const run = (...args) => spawnSync(emitter, [input, '--emit-llvm', llvm, ...args], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
	const flag = '--no-instruction-count';
	assert.throws(() => compileSource('console.log(42);', { packageVersion: 38 }), /Package version must be 40/);
	await writeFile(input, compileSource(valueFixture, { fileName: join(dir, 'values.ts') }));
	for (const args of [[], ['--fixed-shape', '--emit-host', join(dir, 'host.rs')], ['--fixed-shape', flag]]) {
		const rejected = run(flag, ...args);
		assert.equal(rejected.status, 1);
		assert.match(rejected.stderr, /--no-instruction-count/);
	}
	assert.equal(existsSync(llvm), false);
	const inspected = run('--fixed-shape', flag);
	assert.equal(inspected.status, 0, inspected.stderr);
	assert.match(await readFile(llvm, 'utf8'), /^; SilicTS checkpoint cadence: countdown$/m);
	const manifest = { mode: 'aot', aotAbiVersion: 10, consoleInput: false };
	const turn = firmwareManifestOwnerTurn(manifest);
	const report = join(dir, 'application.loops.json');
	const built = run('--emit-registration', registration, '--fixed-firmware', '--emit-layout', join(dir, layoutHeader), ...firmwareInstructionCountArgs(turn),
		...integerLoopArgs({ report, fixed: true }), '--target-triple', 'xtensa-esp-elf', '--native-registry', registry, '--native-module', bindings);
	assert.equal(built.status, 0, built.stderr);
	const ir = await readFile(llvm, 'utf8');
	validateFirmwareInstructionCount(turn, ir, await readFile(registration, 'utf8'));
	assert.match(ir, /ptr %left\b/);
	assert.doesNotMatch(ir, /@uvm_aot_account\b|ptr %pending\b/);
	manifest.integerLoops = integerLoopSummary(readLoopReport(await readFile(report, 'utf8'), { llvm: ir, enabled: true }));
	manifest.nativeLayout = (await buildPrelude(dir, () => {})).nativeLayout;
	assert.equal((await verifyIntegerLoops(dir, manifest)).versionedFunctions, 0);
	assert.match(ir, /%primitive_\d+ = add i32 /);
	await assert.rejects(verifyIntegerLoops(dir, { ...manifest, consoleInput: true }), /application\.ll differs/);
});

async function fixedVerificationFixture(t, source, name = 'values.ts', target, options = []) {
	const emitter = firmwareEmitter(t);
	if (!emitter) return;
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'integer-loops-verify-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const packaged = join(dir, 'application.uvm');
	await writeFile(packaged, compileSource(source, { fileName: join(dir, name), target }));
	await mkdir(join(dir, 'native'));
	await writeFile(join(dir, 'native/native-registry.tsv'), '');
	await writeFile(join(dir, 'native/native-registry.rs'), '');
	const result = spawnSync(emitter, [packaged, '--emit-llvm', join(dir, 'application.ll'), '--emit-registration', join(dir, 'application.rs'),
		'--fixed-firmware', '--emit-layout', join(dir, layoutHeader), '--emit-fixed-image', join(dir, 'application.fixed'), ...integerLoopArgs({ report: join(dir, 'application.loops.json'), fixed: true }),
		'--target-triple', 'xtensa-esp-elf', '--native-registry', join(dir, 'native/native-registry.tsv'), '--native-module', join(dir, 'native/native-registry.rs'), ...options],
	{ encoding: 'utf8', windowsHide: true, timeout: 180000 });
	assert.equal(result.status, 0, result.stderr);
	const llvm = await readFile(join(dir, 'application.ll'), 'utf8'), text = await readFile(join(dir, 'application.loops.json'), 'utf8');
	validateFirmwareInstructionCount({ instructionCount: true }, llvm, await readFile(join(dir, 'application.rs'), 'utf8'));
	const parsed = readLoopReport(text, { llvm, enabled: true });
	const manifest = { integerLoops: integerLoopSummary(parsed), nativeLayout: (await buildPrelude(dir, () => {})).nativeLayout };
	return { dir, manifest, llvm, text };
}

test('firmware verification re-emits constant lists only if the manifest records them', async t => {
	const fixture = await fixedVerificationFixture(t, `
const table: int[] = [${Array.from({ length: 200 }, (_, i) => i * 37 % 101)}];
function read(index: int): int { return table[index]; }
console.log(read(1), read(2));
`, 'lists.ts', undefined, ['--flash-lists']);
	if (!fixture) return;
	const { dir, manifest, llvm } = fixture;
	assert.match(llvm, /call i32 @uvm_aot_list_table\(/);
	await verifyIntegerLoops(dir, { ...manifest, flashLists: true });
	await assert.rejects(verifyIntegerLoops(dir, manifest), /application\.(?:ll|rs)|registration/);
	await assert.rejects(verifyIntegerLoops(dir, { ...manifest, flashLists: false }), /Invalid firmware constant list record/);
});

// verify-firmware re-emits the verified package with the recorded options and
// requires the linked IR and report to equal it byte for byte. Modified IR
// and reports can still have a valid header and unchanged summary.
test('firmware verification re-emits the package and rejects tampered IR, reports and missing records', async t => {
	const fixture = await fixedVerificationFixture(t, valueFixture);
	if (!fixture) return;
	const { dir, manifest, llvm, text } = fixture;
	assert.equal(manifest.integerLoops.duplicatedInstructions, 0);
	const verified = await verifyIntegerLoops(dir, manifest);
	assert.equal(verified.versionedFunctions, 0);

	// EFF-1: the record is mandatory, and markers without one are rejected.
	await assert.rejects(verifyIntegerLoops(dir, {}), /requires an integerLoops record/);
	assert.ok(!INTEGER_LOOP_MARKERS.test(llvm));
	const marked = guarded().replaceAll('%sum_12_int', '%ng1_s5_1');
	assert.throws(() => validateFirmwareIntegerLoops(undefined, { llvm: marked }), /without an integerLoops record/);
	assert.equal(validateFirmwareIntegerLoops(undefined, { llvm }), undefined);

	// EFF-2/3: substituting subtraction keeps valid IR but changes semantics.
	const forced = llvm.replace(/(%primitive_\d+ = )add i32 /, '$1sub i32 ');
	assert.notEqual(forced, llvm);
	assert.doesNotThrow(() => readLoopReport(text, { llvm: forced, enabled: true }));
	await writeFile(join(dir, 'application.ll'), forced);
	await assert.rejects(verifyIntegerLoops(dir, manifest), /application\.ll differs/);
	await writeFile(join(dir, 'application.ll'), llvm);

	// EFF-4: editing a function name preserves the summary and report format.
	const edited = JSON.parse(text);
	edited.functions.find(fn => fn.name === 'sum').name = 'other';
	const tampered = JSON.stringify(edited, null, '\t') + '\n';
	assert.deepEqual(integerLoopSummary(readLoopReport(tampered, { llvm, enabled: true })), manifest.integerLoops);
	await writeFile(join(dir, 'application.loops.json'), tampered);
	await assert.rejects(verifyIntegerLoops(dir, manifest), /application\.loops\.json differs/);
});

test('an integer shadow may replace only its matching binary64 indexed read', () => {
	for (const helper of ['view_read', 'dataview_get', 'sequence_read']) {
		for (const [reg, kind] of [[5, 'i32'], [3, 'i64']]) {
			const number = '  %index_arg_16 = load double, ptr %r' + reg + '\n' +
				'  %producer_16 = call i32 @uvm_aot_' + helper + '_number(ptr %ctx, i32 7, double %index_arg_16, i32 4, ptr %produced_bits)\n';
			const read = '  %index_arg_16.iv.i = load ' + kind + ', ptr %ng1_s5_' + reg + '\n' +
				(kind === 'i32' ? '  %ng1_index_16.i = sext i32 %index_arg_16.iv.i to i64\n' : '') +
				'  %producer_16.i = call i32 @uvm_aot_' + helper + '(ptr %ctx, i32 7, i64 %' +
				(kind === 'i32' ? 'ng1_index_16.i' : 'index_arg_16.iv.i') + ', i32 4, ptr %produced_bits)\n';
			const source = control.replace('  %next_16 =', number + '  %next_16 =');
			const emitted = guarded().replace('  %next_16 =', number + '  %next_16 =')
				.replace('  %next_16_int =', read + '  %next_16_int =');
			const verify = llvm => validateIntegerLoopIr({ llvm, control: source, report: report() });
			assert.doesNotThrow(() => verify(emitted));
			for (const bad of ['', read + read, read.replace('producer_16', 'producer_17'),
				read.replace('i64 %', 'i64 %other_'), read.replace('i32 7,', 'i32 8,'),
				read.replace('i32 4,', 'i32 5,'), read.replace('ng1_s5_', 'ng1_s6_'),
				...(kind === 'i32' ? [read.replace('sext', 'zext')] : [])])
				assert.throws(() => verify(emitted.replace(read, bad)), /Unverified integer index/);
		}
	}
});

test('firmware verification rejects same-size stale bindings and swapped click handlers', async t => {
	const fixture = await fixedVerificationFixture(t, `
		import { View, Text, Button, state, render } from '@silicts/ui';
		import { createDisplay } from '@silicts/display';
		const display = createDisplay();
		function App() {
			const count = state(0);
			return <View>
				<Text>{count.value}</Text>
				<Button enabled={count.value >= 0} onClick={() => count.value++}>Up</Button>
				<Button onClick={() => count.value--}>Down</Button>
			</View>;
		}
		render(App, { display });
	`, 'main.tsx', 'uvm-esp32s3-reference');
	if (!fixture) return;
	const { dir, manifest } = fixture;
	const file = join(dir, 'application.rs');
	const original = await readFile(file, 'utf8');
	await verifyIntegerLoops(dir, manifest);
	const swaps = [
		original.replace(/&\[\(2, (\d+)\), \(3, (\d+)\)\]/, '&[(2, $2), (3, $1)]'),
		original.replace('FixedWidgetLinks::new([(1, ', 'FixedWidgetLinks::new([(2, '),
		original.replace(/(\(2, \d+, )2\)\], &\[/, (_, prefix) => prefix + '0)], &['),
		original.replace('.with_widget_links(&FIXED_WIDGET_LINKS)', ''),
	];
	for (const stale of swaps) {
		assert.notEqual(stale, original);
		await writeFile(file, stale);
		await assert.rejects(verifyIntegerLoops(dir, manifest), /Fixed widget registration differs/);
	}
});
