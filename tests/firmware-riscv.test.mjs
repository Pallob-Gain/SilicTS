// SilicTS RV32 linked code and checkpoint regressions. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { firmwareManifestOwnerTurn, validateFirmwareOwnerTurn } from '../tools/firmware-features.mjs';
import { firmwareNativeAudit } from '../tools/firmware-native-audit.mjs';
import { collectRiscvTransfers } from '../tools/firmware-riscv-transfers.mjs';

test('RV32 JAL, AUIPC/JALR and tail transfers use numeric destinations, including negative displacements', () => {
	const code = [
		'4201fa90: jal 4201fb00 <abc>',
		'4201fa94: j 4201fa90 <inside>',
		'4201fa96: auipc ra,0xfe36a',
		'4201fa9a: jalr 920(ra) # 40888888 <untrusted_annotation>',
		'4201fa9e: auipc t1,0x1',
		'4201faa2: jr -158(t1)',
		'4201faa6: jalr a5 # 4201fb00 <guessed>',
		'4201faa8: ret',
	];
	assert.deepEqual(collectRiscvTransfers(code, 0x4201fa90, 0x4201faaa), [
		{ at: 0x4201fa90, dest: 0x4201fb00 },
		{ at: 0x4201fa9a, dest: 0x40389e2e },
		{ at: 0x4201faa2, dest: 0x42020a00 },
		{ at: 0x4201faa6, dest: undefined },
	]);
	assert.deepEqual(collectRiscvTransfers(['100: beqz t1,108', '104: auipc ra,0x7', '108: jalr 4(ra)'], 0x100, 0x10c),
		[{ at: 0x108, dest: undefined }]);
	assert.throws(() => collectRiscvTransfers([], 0, 2), /Missing linked application/);
});

test('the RISC-V helper report counts actual linked calls and rejects a substituted ELF architecture', () => {
	const ir = 'target triple = "riscv32-esp-elf"\ndefine i32 @uvm_aot_fn_1(ptr %ctx) {\n' +
		'  call i32 @uvm_aot_map_get_word(ptr %ctx)\n  ret i32 0\n}';
	const symbols = '42000000 00000010 T uvm_aot_fn_1\n42001200 00000020 T uvm_aot_map_get_word';
	const dump = () => 'test.elf: file format elf32-littleriscv\n42000000: auipc ra,0x1\n' +
		'42000004: jalr 512(ra)\n42000008: jal 42001200 <helper>\n4200000c: jalr t1\n4200000e: ret';
	const report = firmwareNativeAudit(ir, symbols, dump);
	assert.deepEqual(report.bodies.uvm_aot_fn_1.calls.uvm_aot_map_get_word.linkedOffsets, [4, 8]);
	assert.equal(report.totals.unresolvedTransfers, 1);
	assert.throws(() => firmwareNativeAudit(ir.replace('riscv32', 'xtensa'), symbols, dump), /architecture/);
	assert.throws(() => firmwareNativeAudit(ir, symbols, dump, ['uvm_aot_fn_1']), /hardware loops/);
});

test('RV32 control readers require the acquire barrier and counting builds need non-stack stores', () => {
	const checkpoint = '<uvm_runtime::execution::Machine>::checkpoint';
	for (const chip of ['esp32c3', 'esp32c6', 'esp32p4']) {
		const description = { application: { chip }, ownerTurn: { version: 1, bindings: 0, events: 0, asyncImports: 0 } };
		const validate = (reader, account, counted = false) => {
			const manifest = { mode: 'aot', aotAbiVersion: 10, nativeLibraries: [], consoleInput: counted };
			manifest.ownerTurn = firmwareManifestOwnerTurn(manifest, description);
			const functions = { [checkpoint]: reader, uvm_firmware_main: '42000000: ret', uvm_aot_account: account };
			validateFirmwareOwnerTurn(manifest, description, '', name => functions[name]);
		};
		const load = '42012340: lw a0,0(a1)\r\n42012342: fence r,rw';
		const spill = 'sw ra,12(sp)';
		const count = 'sw a0,24(a2)\nsw a1,28(a2)';
		validate(load, spill);
		validate(load, count, true);
		assert.throws(() => validate(load, spill, true), /must count/);
		assert.throws(() => validate(load, count), /must not count/);
		assert.throws(() => validate('lw a0,0(a1)\nfence w,w'), /acquire load/);
		assert.throws(() => validate('lw a0,0(a1)'), /acquire load/);
		assert.throws(() => validate(load + '\njalr 828(ra) # 40389e2e <__atomic_load_4>'), /inline load/);
	}
});
