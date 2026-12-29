// SilicTS NG10 host-only linked helper audit. Project license not selected.
import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { gapReason, gapReasons } from '../tools/firmware-gap-reasons.mjs';
import { firmwareNativeAudit, inspectNativeAudit, nativeAuditSummary, validateNativeAudit } from '../tools/firmware-native-audit.mjs';

const ir = [
	'declare i32 @uvm_aot_await(ptr)',
	'@data = constant [10 x i8] c"@uvm_aot_no"',
	'define i32 @uvm_aot_fn_1(ptr %ctx) !dbg !8 {',
	'entry:',
	'  %status = call i32 @uvm_aot_checkpoint(ptr %ctx)',
	'pc_7:',
	'  %a = tail call i32 @uvm_aot_map_get_word(ptr %ctx)',
	'  ; silicts-pc 11',
	'  %b = call i32 @uvm_aot_try_get_primitive(ptr %ctx)',
	'  ; silicts-internal',
	'  call i32 @uvm_aot_value_op(ptr %ctx) ; @uvm_aot_unused()',
	'  ret i32 0',
	'}',
	'define internal float @uvm_aot_scalar_kernel_3(float %a) alwaysinline {',
	'  %v = call float @uvm_machine_sin_f32(float %a)',
	'  ret float %v',
	'}',
	'define i32 @uvm_aot_scalar_adapter_3(ptr %argv, ptr %res) {',
	'  %v = call float @uvm_aot_scalar_kernel_3(float 0.0)',
	'  ret i32 0',
	'}',
].join('\r\n');
const symbols = [
	'42000000 00000018 T uvm_aot_fn_1',
	'42000018 00000008 T uvm_aot_scalar_adapter_3',
	'42001010 00000030 T uvm_aot_map_get_word',
	'42001050 00000008 T uvm_machine_sin_f32',
	'42001058 0000000a t uvm_runtime::Table::probe',
	'42001058 0000000a t uvm_runtime::Table::other_alias',
	'42001060 00000020 D uvm_aot_data',
].join('\r\n');
const disassembly = [
	'42000000 <uvm_aot_fn_1>:',
	'42000000:  entry a1, 32',
	'42000003:  call8 42001010 <uvm_aot_map_get_word>',
	'42000006:  callx8 a8',
	'42000009:  j 42000000',
	'42000018 <uvm_aot_scalar_adapter_3>:',
	'42000018:  call0 42001050 <uvm_machine_sin_f32>',
].join('\r\n');

test('a guarded private insertion belongs to collection checks in the linked report', () => {
	const run = input => input.replaceAll('uvm_aot_map_get_word', 'uvm_aot_private_i32_run');
	const report = firmwareNativeAudit(run(ir), run(symbols), () => run(disassembly));
	const helper = report.helpers.uvm_aot_private_i32_run;
	assert.equal(helper.stage, 'NG7');
	assert.equal(helper.kind, 'guarded');
	assert.deepEqual(report.bodies.uvm_aot_fn_1.calls.uvm_aot_private_i32_run.linkedOffsets, [3]);
});

test('empty Xtensa property ranges retry on a temporary copy and still require a complete audit', () => {
	let copy;
	function check(retry) {
		const original = 'voice.elf';
		return inspectNativeAudit(ir, original, (command, args) => {
			if (command === 'nm') {
				assert.equal(args.at(-1), original);
				return symbols;
			}
			if (command === 'objcopy') {
				assert.deepEqual(args.slice(0, 2), ['--remove-section=.xt.prop', original]);
				copy = args[2];
				assert.notEqual(copy, original);
				writeFileSync(copy, 'test', { flag: 'wx' });
				return '';
			}
			assert.equal(command, 'objdump');
			if (args.at(-1) === original) return '42000000:\t\r\n42000004:\t';
			assert.equal(args.at(-1), copy);
			return retry;
		});
	}
	assert.deepEqual(check(disassembly), firmwareNativeAudit(ir, symbols, () => disassembly));
	assert.ok(!existsSync(copy));
	assert.throws(() => check(''), /Missing linked application disassembly/);
	assert.ok(!existsSync(copy));
	assert.throws(() => check(disassembly.replace('call0 42001050', 'call0 42001010')),
		/scalar_adapter_3 references uvm_aot_map_get_word/);
	assert.ok(!existsSync(copy));
});

test('site report separates emitted PCs, eliminated symbols, direct and unresolved transfers', () => {
	const report = inspectNativeAudit(ir, 'firmware.elf', (command, args) => {
		assert.equal(args.at(-1), 'firmware.elf');
		if (command === 'nm') return symbols;
		assert.equal(command, 'objdump');
		assert.ok(args.includes('--start-address=0x42000000') && args.includes('--stop-address=0x42000020'));
		return disassembly;
	});
	const { calls } = report.bodies.uvm_aot_fn_1;
	assert.deepEqual(calls.uvm_aot_checkpoint.pcs, [null]);
	assert.deepEqual(calls.uvm_aot_map_get_word, { pcs: [7], linkedOffsets: [3], reasons: { 'runtime-structure': 1 } });
	assert.deepEqual(calls.uvm_aot_try_get_primitive.pcs, [11]);
	assert.deepEqual(calls.uvm_aot_value_op.pcs, [null]);
	assert.deepEqual(calls.uvm_aot_value_op.selectors, [null]);
	assert.equal(report.helpers.uvm_aot_map_get_word.stage, 'NG7');
	assert.equal(report.helpers.uvm_aot_try_get_primitive.kind, 'guarded');
	assert.equal(report.helpers.uvm_aot_try_get_primitive.linkedBytes, null);
	assert.equal(report.helpers.uvm_aot_await, undefined);
	assert.equal(report.helpers.uvm_aot_unused, undefined);
	assert.equal(report.bodies.uvm_aot_scalar_kernel_3.linkedBytes, null);
	assert.deepEqual(report.totals, { generatedBytes: 32, helperBytes: 56, rustRuntimeBytes: 10,
		irGapSites: 3, unexplainedIrSites: 2, linkedGapSites: 1, unexplainedGapSites: 0, unresolvedTransfers: 1 });
	const summary = nativeAuditSummary(report);
	const saved = JSON.stringify(report) + '\n';
	assert.deepEqual(validateNativeAudit(summary, report, saved), summary);
	assert.throws(() => validateNativeAudit({ ...summary, irGapSites: 0 }, report, saved), /differs/);
	assert.throws(() => validateNativeAudit(summary, report, saved.replace('NG7', 'NG6')), /differs/);
});

test('specialized copies belong to the body that they come from', () => {
	// A private body takes the place of the scalar adapter and calls a map helper.
	const rename = text => text.replaceAll('uvm_aot_scalar_adapter_3', 'uvm_aot_fn_3_body').replace('call0 42001050 <uvm_machine_sin_f32>', 'call0 42001010 <uvm_aot_map_get_word>');
	const module = rename(ir), code = rename(disassembly);
	const original = firmwareNativeAudit(module, rename(symbols), () => code);
	const copied = firmwareNativeAudit(module, rename(symbols).replace('T uvm_aot_fn_3_body', 't uvm_aot_fn_3_body.specialized.1'), () => code);
	assert.deepEqual(copied, original);
	assert.equal(copied.helpers['uvm_aot_fn_3_body.specialized.1'], undefined);

	// Two copies are two ranges of the same body.
	const pair = firmwareNativeAudit(module, rename(symbols).replace('00000008 T uvm_aot_fn_3_body', '00000003 t uvm_aot_fn_3_body.specialized.1')
		+ '\r\n42000020 00000004 t uvm_aot_fn_3_body.specialized.2', () => code + '\r\n42000020:  call0 42001010 <uvm_aot_map_get_word>');
	const body = pair.bodies.uvm_aot_fn_3_body;
	assert.equal(body.linkedBytes, 7);
	assert.equal(body.calls.uvm_aot_map_get_word.linkedOffsets.length, 2);
	assert.equal(pair.totals.generatedBytes, 24 + 7);
	assert.equal(pair.totals.helperBytes, original.totals.helperBytes);
	assert.equal(pair.totals.linkedGapSites, original.totals.linkedGapSites + 1);
	assert.throws(() => firmwareNativeAudit(module, rename(symbols) + '\r\n42000030 00000004 t uvm_aot_fn_8_body.specialized.1', () => code),
		/invalid generated body uvm_aot_fn_8_body.specialized.1/);
});

test('a remaining helper call is explained by proven register facts, never by its name alone', () => {
	// r0 i32, r1 string, r2 record, r3 without a proof, r4 boolean.
	const facts = 'b' + '3' + 'r' + '.' + '2';
	const why = (name, ...args) => gapReason('uvm_aot_' + name, args, facts);
	assert.equal(why('move', 3, 1, 0), 'ownership');
	assert.equal(why('move', 3, 2, 3), 'ownership');
	assert.equal(why('move', 0, 3, 0), 'unproven-kind r3');
	assert.equal(why('move', 3, 0, 0), 'unproven-kind r3');
	// Both sides are proven scalars, so nothing excuses the call.
	assert.equal(why('move', 0, 0, 0), undefined);
	assert.equal(why('add', 3, 1, 3), 'unproven-kind r3');
	assert.equal(why('add', 1, 1, 0), 'allocates');
	assert.equal(why('add', 0, 0, 0), undefined);
	assert.equal(why('eq', 4, 3, 3), 'unproven-kind r3');
	assert.equal(why('condition', 3), 'unproven-kind r3');
	assert.equal(why('condition', 4), undefined);
	assert.equal(why('set_primitive', 0, 11, null), 'frame');
	assert.equal(why('set_primitive', 3, 11, null), 'unproven-kind r3');
	assert.equal(why('const', 1, 7, 0), 'ownership');
	assert.equal(why('return_counted', 3, null), 'unproven-kind r3');
	// The managed entry of a native body has no register facts.
	assert.equal(gapReason('uvm_aot_return_counted', [3, null]), 'frame');
	assert.equal(why('cell_get', 0, 2, 0), 'shared-state');
	assert.equal(why('cell_get', 3, 2, 0), 'unproven-kind r3');
	// A proven record explains nothing by itself. The value that the access
	// reads or stores does, and a scalar field stays open.
	assert.equal(why('field_get', 0, 3, 4), 'unproven-layout r3');
	assert.equal(why('field_get', 0, 2, 4), undefined);
	assert.equal(why('field_get', 1, 2, 4), 'ownership');
	assert.equal(why('field_get', 3, 2, 4), 'unproven-kind r3');
	assert.equal(why('field_set', 1, 2, 4), 'ownership');
	// Buffer.byteLength counts the bytes of a text or a view.
	assert.equal(why('buffer_op', 0, 19, 2 << 16 | 1), 'text');
	assert.equal(why('buffer_op', 0, 19, 2 << 16 | 3), 'unproven-layout r3');
	assert.equal(why('buffer_op', 0, 20, 1 << 16 | 1), undefined);
	assert.equal(why('field_set', 2, 3, 4), 'unproven-layout r3');
	assert.equal(why('property_get', 3, 1 << 16 | 2, 0), 'unproven-kind r3');
	assert.equal(why('property_get', 1, 1 << 16 | 3, 0), 'unproven-layout r3');
	assert.equal(why('record_view', 2, 7), 'resolves');
	assert.equal(why('scalar_field_slot', 2, 7), 'resolves');
	assert.equal(why('record_view', 3, 7), 'unproven-layout r3');
	// Nor does a receiver without a fact, or one that is no record.
	assert.equal(why('field_get', 1, 9, 4), undefined);
	assert.equal(why('field_get', 1, 1, 4), undefined);
	assert.equal(why('seq_get', 0, 3, 0), 'unproven-layout r3');
	assert.equal(why('seq_get', 0, null, 0), undefined);
	// These name the receiver in a packed operand, or name more than one.
	assert.equal(why('try_property_call', 3, 0, 2 << 16 | 2), undefined);
	assert.equal(why('try_property_call', 0, 1, 2 << 16 | 3), 'unproven-layout r3');
	assert.equal(why('cursor_row', 3 << 16 | 1, 0), 'unproven-layout r3');
	assert.equal(why('packed_windows', 2, 3, 0, null), 'unproven-layout r3');
	assert.equal(why('packed_mix', 3, 2, 3, 0, null), 'unproven-layout r3');
	// Collections have no fact, so only their key can lack a proof.
	assert.equal(why('map_get', 0, 3, 1), 'runtime-structure');
	assert.equal(why('map_get', 0, 2, 3), 'unproven-kind r3');
	assert.equal(why('map_set', 0, 2, 0), 'unproven-kind r3');
	assert.equal(why('set_timer', 0, 1, 2 << 16 | 0), 'suspends');
	assert.equal(why('math_sqrt', 0, 3, 0), 'unproven-kind r3');
	assert.equal(why('math_imul', 0, 0, 3), 'unproven-kind r3');
	assert.equal(why('math_imul', 0, 0, 0), 'shared-native');
	// Release masks select registers from the first one: r1 and r2, then r1 to r3.
	assert.equal(why('release', 1, 0b11), 'ownership');
	assert.equal(why('release', 1, 0b111), 'unproven-kind r3');
	// Opcode 60 packs the kind, the operation and the right register.
	assert.equal(why('primitive_op', 0, 0, 3 << 16 | 1 << 8 | 6), 'unproven-kind r3');
	assert.equal(why('primitive_op', 0, 0, 0 << 16 | 1 << 8 | 6), undefined);
	assert.equal(why('primitive_op', 0, 0, 3 << 16 | 6 << 8 | 6), undefined);
	assert.equal(why('value_op', 3, 5, 1 << 16 | 3), 'allocates');
	assert.equal(why('value_op', 3, 66, 1 << 16 | 3), 'unproven-kind r3');
	// A text method creates text or reads it. An operator on text has no such excuse.
	assert.equal(why('value_op', 1, 67, 1 << 16 | 1), 'allocates');
	assert.equal(why('value_op', 1, 67, 3 << 16 | 1), 'unproven-kind r3');
	assert.equal(why('value_scalar', 0, 66, 1 << 16 | 1), 'text');
	assert.equal(why('value_op', 0, 1, 1 << 16 | 1), undefined);
	assert.equal(why('seq_get', 1, 1, 0), 'text');
	assert.equal(why('seq_set', 1, 0, 1), undefined);
	assert.equal(why('field_get_open', 2, 2, 4), 'ownership');
	assert.equal(why('field_get_open', 2, 3, 4), 'unproven-layout r3');
	assert.equal(why('invoke', 3, 2, 0), 'open-target');
	assert.equal(why('unheard_of', 3), undefined);
	// A checked access needs its inline access in front of it.
	const at = (label, locals, name, ...args) => gapReason('uvm_aot_' + name, args, facts, locals, label);
	assert.equal(at('view_checked_4', '', 'field_get_scalar', 0, 2, 4), 'checked-access');
	assert.equal(at('view_checked_4', '', 'field_get_scalar', 0, 3, 4), 'unproven-layout r3');
	assert.equal(at('first_field_4', '', 'field_get_scalar', 0, 2, 4), 'checked-access');
	for (const label of ['view_checked_4.i', 'first_field_4.i'])
		assert.equal(at(label, '', 'field_get_scalar', 0, 2, 4), 'checked-access');
	assert.equal(at('pc_4', '', 'field_get_scalar', 0, 2, 4), undefined);
	// A scalar that only the frame holds has no native operand. A text never has one.
	assert.equal(at('pc_4', '....n', 'primitive_scalar', 4, 0, 0 << 16 | 12 << 8 | 6), 'frame');
	assert.equal(at('pc_4', 'n...n', 'primitive_scalar', 4, 0, 0 << 16 | 12 << 8 | 6), undefined);
	assert.equal(at('pc_4', '.....', 'eq', 4, 1, 1), undefined);
	// The body only passes the argument on. Any other scalar has a native copy.
	assert.equal(at('pc_4', 'a....', 'move', 4, 0, 0), 'frame');
	assert.equal(at('pc_4', 'a....', 'move', 3, 0, 0), 'unproven-kind r3');
	assert.equal(at('pc_4', 'n....', 'move', 4, 0, 0), undefined);
	// Only a conversion and a division check their inputs.
	assert.equal(at('pc_4', 'n...n', 'primitive_scalar', 0, 0, 6), 'checked-number');
	assert.equal(at('pc_4', 'n...n', 'primitive_scalar', 0, 0, 0 << 16 | 4 << 8 | 6), 'checked-number');
	assert.equal(at('pc_4', 'n...n', 'primitive_scalar', 0, 0, 17 << 8 | 6), 'checked-number');
	assert.equal(at('pc_4', 'n...n', 'primitive_scalar', 0, 0, 0 << 16 | 1 << 8 | 6), undefined);
	// Missing facts or computed operands never justify a call.
	assert.equal(gapReason('uvm_aot_move', [3, 1, 0], undefined), undefined);
	assert.equal(why('move', null, 1, 0), 'ownership');
	assert.equal(why('move', 0, null, 0), undefined);
	for (const code of ['ownership', 'unproven-kind', 'unproven-layout', 'allocates', 'open-target', 'native-import', 'traps'])
		assert.ok(gapReasons[code], code);
});

test('the report groups linked calls by reason and lists unexplained ones by function and helper', () => {
	const facts = (registers, args = 'i32 1, i32 2, i32 0') => firmwareNativeAudit(ir
		.replace('define i32 @uvm_aot_fn_1(', `; silicts-registers ${registers}\ndefine i32 @uvm_aot_fn_1(`)
		.replace('@uvm_aot_map_get_word(ptr %ctx)', `@uvm_aot_move(ptr %ctx, ${args})`),
	symbols.replace('uvm_aot_map_get_word', 'uvm_aot_move'), () => disassembly.replaceAll('uvm_aot_map_get_word', 'uvm_aot_move'));
	const owned = facts('.33');
	assert.deepEqual(owned.bodies.uvm_aot_fn_1.calls.uvm_aot_move,
		{ pcs: [7], linkedOffsets: [3], reasons: { ownership: 1 } });
	assert.equal(owned.irReasons.ownership, 1);
	assert.deepEqual(owned.unexplained, {});
	assert.deepEqual(facts('.3.').bodies.uvm_aot_fn_1.calls.uvm_aot_move.reasons, { 'unproven-kind r2': 1 });
	for (const open of [facts('.bb'), facts('.33', 'i32 1, i32 %r, i32 0'), facts('.3')]) {
		assert.deepEqual(open.unexplained, { uvm_aot_fn_1: { uvm_aot_move: 1 } });
		assert.equal(open.totals.unexplainedGapSites, 1);
		assert.equal(open.bodies.uvm_aot_fn_1.calls.uvm_aot_move.unexplained, 1);
	}
	// Facts belong to the next body only. The adapter has none of its own.
	assert.equal(facts('.33').bodies.uvm_aot_scalar_adapter_3.calls.uvm_aot_move, undefined);
	// Shared code inlined by the linker brings calls without operands.
	const inlined = name => firmwareNativeAudit(ir, symbols.replace('uvm_aot_map_get_word', name),
		() => disassembly.replaceAll('uvm_aot_map_get_word', name));
	assert.deepEqual(inlined('uvm_aot_strings_grow').bodies.uvm_aot_fn_1.calls.uvm_aot_strings_grow,
		{ pcs: [], linkedOffsets: [3], reasons: { allocates: 1 } });
	// It has a reason and is linked, but it is no IR site.
	const { totals, irReasons } = inlined('uvm_aot_strings_grow');
	assert.equal(totals.linkedGapSites, 1);
	assert.equal(irReasons.allocates, undefined);
	assert.equal(Object.values(irReasons).reduce((sum, count) => sum + count, totals.unexplainedIrSites), totals.irGapSites);
	assert.deepEqual(inlined('uvm_aot_eq').unexplained, { uvm_aot_fn_1: { uvm_aot_eq: 1 } });
});

test('generic dispatch reports the selector at each PC, including unknowns', () => {
	const instrumented = ir.replace('  ; silicts-internal', [
		'  call i32 @uvm_aot_value_op(ptr %ctx, i32 31, i32 0, i32 4)',
		'  ; silicts-pc 17',
		'  call i32 @uvm_aot_value_scalar(ptr %ctx, i32 4, i32 218, i32 5, i32 11, ptr %bits)',
		'  call i32 @uvm_aot_value_op(ptr %ctx, i32 3, i32 219, i32 6)',
		'  ; silicts-internal',
	].join('\n'));
	const { calls } = firmwareNativeAudit(instrumented, symbols, () => disassembly).bodies.uvm_aot_fn_1;
	assert.deepEqual(calls.uvm_aot_value_op.pcs, [11, 17, null]);
	assert.deepEqual(calls.uvm_aot_value_op.selectors, [0, 219, null]);
	assert.deepEqual(calls.uvm_aot_value_scalar.selectors, [218]);
});

test('Xtensa loop backedges can invalidate a first-pass call target', () => {
	const loop = step => firmwareNativeAudit(ir, symbols, () => [
		'42000000: entry a1, 48',
		'42000003: l32r a3, 42000100 (42001010 <uvm_aot_map_get_word>)',
		'42000006: callx8 a3',
		'42000009: ' + step,
		'4200000c: bnez a2, 42000006',
		'4200000f: retw.n',
		'42000018: retw.n',
	].join('\n')).bodies.uvm_aot_fn_1;
	assert.deepEqual(loop('mov.n a10, a2').calls.uvm_aot_map_get_word.linkedOffsets, [6]);
	const uncertain = loop('l32r a3, 42000104 (42001050 <uvm_machine_sin_f32>)');
	assert.deepEqual(uncertain.unresolvedOffsets, [6]);
	assert.deepEqual(uncertain.calls.uvm_aot_map_get_word.linkedOffsets, []);
	assert.deepEqual(loop('jx a9').unresolvedOffsets, [6, 9]);
});

test('Xtensa callx attribution follows code addresses through their own spill slots only', () => {
	const map = '(42001010 <uvm_aot_map_get_word>)';
	const room = symbols.replace('42000000 00000018', '42000000 00000040').replace('42000018 ', '42000040 ');
	const sample = (between, { slot = 12, literal = map } = {}) => firmwareNativeAudit(ir, room, () => [
		'42000000: entry a1, 64',
		'42000003: l32r a3, 42000100 ' + literal,
		'42000006: s32i.n a3, a1, 12',
		...[between].flat().map((step, i) => `420000${(9 + 3 * i).toString(16).padStart(2, '0')}: ${step}`),
		'42000020: l32i.n a8, a1, ' + slot,
		'42000022: callx8 a8',
		'42000024: retw.n',
		'42000040: retw.n',
	].join('\n')).bodies.uvm_aot_fn_1;
	const found = body => body.unresolvedTransfers === 0 && body.calls.uvm_aot_map_get_word.linkedOffsets.includes(34);
	// Registers may change, and calls leave the caller's own frame alone.
	assert.ok(found(sample(['movi.n a3, 1', 's32i a2, a1, 8', 's32i.n a2, a1, 16', 's8i a2, a5, 12'])));
	// Overlapping or different words, a moved frame, and data values are unknown.
	for (const lost of ['s32i.n a2, a1, 12', 's16i a2, a1, 14', 's8i a2, a1, 15', 'ssi f0, a1, 12', 'movsp a1, a9'])
		assert.deepEqual(sample(lost).unresolvedOffsets, [34], lost);
	assert.deepEqual(sample('nop', { slot: 16 }).unresolvedOffsets, [34]);
	assert.deepEqual(sample('nop', { literal: '(3fc91010 <data>)' }).unresolvedOffsets, [34]);
	// One path that overwrites the slot is enough to lose it at the join.
	assert.deepEqual(sample(['bnez a2, 42000020', 's32i.n a2, a1, 12']).unresolvedOffsets, [34]);
	assert.ok(found(sample(['bnez a2, 42000020', 's32i.n a3, a1, 12'])));
	assert.throws(() => firmwareNativeAudit(ir.replace(/(define[^\n]*@uvm_aot_fn_1\([^\n]*\n)/,
		'$1  store ptr @uvm_aot_move, ptr %slot\n'), symbols, () => disassembly), /uvm_aot_fn_1 stores the function address uvm_aot_move/);
});

test('scalar bodies cannot hide managed operations in IR or linked direct calls', () => {
	const emit = (llvm, dump) => firmwareNativeAudit(llvm, symbols, () => dump);
	assert.throws(() => emit(ir.replace('uvm_machine_sin_f32', 'uvm_aot_value_op'), disassembly),
		/scalar_kernel_3 references uvm_aot_value_op/);
	assert.throws(() => emit(ir, disassembly.replace('call0 42001050', 'call0 42001010')),
		/scalar_adapter_3 references uvm_aot_map_get_word/);
	assert.throws(() => emit(ir, ''), /Missing linked application disassembly/);
	const folded = firmwareNativeAudit(ir, symbols + '\n42001010 00000030 W uvm_aot_move', () => disassembly);
	assert.equal(folded.totals.helperBytes, 56);
	assert.equal(folded.totals.linkedGapSites, 0);
	assert.equal(folded.totals.unresolvedTransfers, 2);
});

test('Xtensa callx attribution follows loaded literals, moves and unanimous predecessors only', () => {
	const sample = (body, branch = '42001010') =>
		firmwareNativeAudit(ir, symbols, () => [
			'42000000: entry a1, 48',
			'42000003: l32r a3, 42000100 <nearby+0xb> (42001010 <uvm_aot_map_get_word>)',
			'42000006: bnez a2, 4200000c',
			'42000009: l32r a3, 42000104 <nearby> (' + branch + ' <ignored>)',
			'4200000c: mov.n a8, a3',
			'4200000e: callx8 a8',
			'42000011: ' + body,
			'42000014: callx8 a3',
			'42000018: retw.n',
		].join('\n')).bodies.uvm_aot_fn_1;
	const stable = sample('mov.n a10, a2');
	assert.deepEqual(stable.calls.uvm_aot_map_get_word.linkedOffsets, [14, 20]);
	assert.equal(stable.unresolvedTransfers, 0);
	assert.deepEqual(sample('movi.n a3, 1').unresolvedOffsets, [20]);
	assert.deepEqual(sample('mov.n a3, a8').unresolvedOffsets, [20]);
	assert.deepEqual(sample('mov.n a10, a2', '42001050').unresolvedOffsets, [14, 20]);
	assert.deepEqual(sample('jx a10').unresolvedOffsets, [14, 17, 20]);
	assert.throws(() => firmwareNativeAudit(ir, symbols, () => disassembly.replace('call0 42001050',
		'l32r a8, 420000c0 (42001010 <uvm_aot_map_get_word>)\n4200001b: callx8 a8 ')),
		/scalar_adapter_3 references uvm_aot_map_get_word/);
});
