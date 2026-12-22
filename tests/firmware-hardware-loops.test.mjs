// SilicTS Xtensa hardware loop checks. Project license not selected.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseFirmware } from '../tools/firmware.mjs';
import { compileHardwareLoops, hardwareLoopFunctions, linkedHardwareLoops } from '../tools/firmware-hardware-loops.mjs';
import { firmwareNativeAudit } from '../tools/firmware-native-audit.mjs';
import { checkHardwareLoops, collectTransfers } from '../tools/firmware-xtensa-transfers.mjs';

test('hardware loops are an explicit AOT option', () => {
	assert.equal(parseFirmware(['a.uvm']).hardwareLoops, undefined);
	assert.equal(parseFirmware(['a.uvm', '--hardware-loops', 'on']).hardwareLoops, 'on');
	assert.throws(() => parseFirmware(['a.uvm', '--hardware-loops', 'auto']), /must be on or off/);
	assert.throws(() => parseFirmware(['a.uvm', '--hardware-loops', 'on', '--mode', 'vm']), /requires --mode aot/);
});

const body = ['0: entry a1, 32', '3: movi.n a8, 0', '5: blti a3, 1, 19', '8: nop.n', 'a: loop a3, 19 <sum+0x19>',
	'd: l32i a9, a2, 0', '10: add a8, a9, a8', '13: addi a2, a2, 4', '16: nop', '19: mov.n a2, a8', '1b: retw.n'];
const change = edits => body.map(line => edits[line.split(':')[0]] ?? line);
const count = (lines, name = 'sum') => checkHardwareLoops(lines, name);

test('every path to a loop end keeps the registers of that loop', () => {
	assert.equal(count(body), 1);
	assert.equal(count(body.filter(line => !line.includes('loop'))), 0);
	// An early exit and a body placed after the loop are valid.
	assert.equal(count(change({ 10: '10: beqz a9, 1b' })), 1);
	assert.equal(count([...change({ 10: '10: bnez a9, 1d' }), '1d: addi.n a8, a8, 1', '1f: j 13']), 1);
	// A call may use the loop registers, also in a body placed elsewhere.
	assert.throws(() => count(change({ 10: '10: callx8 a9' })), /in sum loses its loop registers/);
	assert.throws(() => count([...change({ 10: '10: bnez a9, 1d' }), '1d: callx8 a5', '20: j 13']), /loses its loop registers/);
	assert.throws(() => count(change({ 16: '16: call8 100' })), /loses its loop registers/);
	// Neither may an inner loop, nor may a path enter without a loop start.
	assert.throws(() => count([...change({ 10: '10: bnez a9, 1e' }), '1d: nop.n', '1e: nop', '21: loop a4, 26', '24: nop.n', '26: j 13']), /loses its loop registers/);
	assert.throws(() => count(change({ 5: '5: blti a3, 1, d' })), /loses its loop registers/);
	assert.throws(() => count(change({ 10: '10: jx a9' })), /unknown control path/);
});

test('the first loop instruction lies in one four-byte fetch', () => {
	const moved = by => body.map(line => line.replace(/^[\da-f]+/, at => (parseInt(at, 16) + (parseInt(at, 16) > 8 ? by : 0)).toString(16))
		.replace(', 19', ', ' + (0x19 + by).toString(16)));
	assert.equal(count(moved(-1)), 1);
	for (const by of [1, 2]) assert.throws(() => count(moved(by)), /starts across a fetch boundary/);
	assert.equal(count(moved(1).map(line => line.replace('l32i a9', 'l32i.n a9'))), 1);
	assert.throws(() => count(moved(2).map(line => line.replace('l32i a9', 'l32i.n a9'))), /fetch boundary/);
});

test('call targets survive a hardware loop only when its back edge agrees', () => {
	const sample = step => collectTransfers(['0: entry a1, 32', '3: l32r a5, 100 (42001000 <helper>)', '6: nop', '9: loop a3, 12',
		'c: l32i.n a9, a2, 0', 'e: ' + step, '12: callx8 a5', '15: retw.n'], 0, 0x18);
	assert.deepEqual(sample('addi a2, a2, 4'), [{ at: 0x12, dest: 0x42001000 }]);
	assert.deepEqual(sample('l32r a5, 104 (42002000 <other>)'), [{ at: 0x12, dest: 0x42002000 }]);
	assert.deepEqual(sample('mov a5, a9'), [{ at: 0x12, dest: undefined }]);
	// The value written late in one pass reaches the start of the next.
	const again = collectTransfers(['0: entry a1, 32', '3: l32r a5, 100 (42001000 <helper>)', '6: loop a3, 12', '9: mov a6, a5',
		'c: l32r a5, 104 (42002000 <other>)', 'f: nop', '12: callx8 a6', '15: retw.n'], 0, 0x18);
	assert.deepEqual(again, [{ at: 0x12, dest: undefined }]);
});

test('the builder pads each misaligned loop until the assembled object is valid', async t => {
	mkdirSync(resolve('out'), { recursive: true });
	const directory = mkdtempSync(resolve('out', 'hardware-loops-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const assembly = join(directory, 'app.s'), calls = [];
	// Two loops in one function: the first pad moves the second out of place.
	const source = 'f:\n\tentry\ta1, 32\n\tnop.n\n\tnop.n\n\tloop\ta3, .L1\n\tnop\n.L1:\n\tnop.n\n\tloop\ta3, .L2\n\tnop\n.L2:\n\tretw.n\n';
	const compile = args => {
		calls.push(args);
		if (args.includes('-S')) writeFileSync(assembly, source);
	};
	const disassemble = () => {
		const lines = [], labels = {};
		let at = 0;
		for (const line of readFileSync(assembly, 'utf8').split('\n')) {
			const label = /^(\S+):/.exec(line)?.[1], [, op, operands = ''] = /^\t(\S+)(?:\t(.*))?/.exec(line) ?? [];
			if (label) labels[label] = at.toString(16);
			if (!op) continue;
			lines.push([at, op, operands]);
			at += op.endsWith('.n') ? 2 : 3;
		}
		return ['00000000 <f>:', ...lines.map(([at, op, operands]) => `  ${at.toString(16)}:\t${op}\t${operands.replace(/\.L\d/, name => labels[name])}`)].join('\n');
	};
	await compileHardwareLoops({ flags: ['-O2'], ir: 'app.ll', assembly, object: 'app.o', compile, disassemble });
	assert.deepEqual(hardwareLoopFunctions(disassemble()), ['f']);
	assert.equal(readFileSync(assembly, 'utf8').split('nop.n').length - source.split('nop.n').length, 3);
	assert.equal(calls.length, 4);
	assert.ok(calls[0].includes('--disable-xtensa-hwloops=false') && calls.slice(1).every(args => args.includes('-fintegrated-as')));
	assert.ok(calls.every(args => args[0] === '-O2'));
	// The assembly must hold exactly the loops of the object.
	await assert.rejects(compileHardwareLoops({ flags: [], ir: 'app.ll', assembly, object: 'app.o', compile, disassemble: () => '' }), /differ between assembly and object/);
});

test('the audit records linked hardware loops and rejects unrecorded ones', () => {
	const ir = 'define i32 @uvm_aot_fn_1(ptr %ctx) {\nentry:\n  ret i32 0\n}\n';
	const symbols = '42000000 0000001d T uvm_aot_fn_1\n42000100 0000001d t join_views\n';
	const at = start => body.map(line => line.replace(/^[\da-f]+/, at => (start + parseInt(at, 16)).toString(16))
		.replace(', 19', ', ' + (start + 0x19).toString(16))).join('\n');
	const dump = start => at(start);
	const { hardwareLoops } = firmwareNativeAudit(ir, symbols, dump, ['uvm_aot_fn_1', 'join_views', 'dropped']);
	assert.deepEqual(hardwareLoops, { version: 1, loops: 2, functions: { join_views: 1, uvm_aot_fn_1: 1 } });
	assert.throws(() => firmwareNativeAudit(ir, symbols, dump), /Unrecorded hardware loop in uvm_aot_fn_1/);
	assert.throws(() => firmwareNativeAudit(ir, symbols, dump, ['join_views']), /Unrecorded hardware loop in uvm_aot_fn_1/);
	const plain = start => at(start).replace(/^.*loop.*$/m, (start + 10).toString(16) + ': nop');
	assert.equal('hardwareLoops' in firmwareNativeAudit(ir, symbols, plain), false);
	assert.throws(() => linkedHardwareLoops(['join_views'], symbols, plain), /missing hardware loops in join_views/);
	assert.throws(() => linkedHardwareLoops(['join_views'], symbols, () => ''), /Missing linked application disassembly/);
});
