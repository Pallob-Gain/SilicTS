// SilicTS NG10 host-only linked helper audit. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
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
	assert.deepEqual(calls.uvm_aot_map_get_word, { pcs: [7], linkedOffsets: [3] });
	assert.deepEqual(calls.uvm_aot_try_get_primitive.pcs, [11]);
	assert.deepEqual(calls.uvm_aot_value_op.pcs, [null]);
	assert.equal(report.helpers.uvm_aot_map_get_word.stage, 'NG7');
	assert.equal(report.helpers.uvm_aot_try_get_primitive.kind, 'guarded');
	assert.equal(report.helpers.uvm_aot_try_get_primitive.linkedBytes, null);
	assert.equal(report.helpers.uvm_aot_await, undefined);
	assert.equal(report.helpers.uvm_aot_unused, undefined);
	assert.equal(report.bodies.uvm_aot_scalar_kernel_3.linkedBytes, null);
	assert.deepEqual(report.totals, { generatedBytes: 32, helperBytes: 56, rustRuntimeBytes: 10,
		irGapSites: 3, linkedGapSites: 1, unresolvedTransfers: 1 });
	const summary = nativeAuditSummary(report);
	const saved = JSON.stringify(report) + '\n';
	assert.deepEqual(validateNativeAudit(summary, report, saved), summary);
	assert.throws(() => validateNativeAudit({ ...summary, irGapSites: 0 }, report, saved), /differs/);
	assert.throws(() => validateNativeAudit(summary, report, saved.replace('NG7', 'NG6')), /differs/);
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
