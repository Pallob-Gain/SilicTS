// SilicTS Xtensa hardware loop checks. Project license not selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseFirmware } from '../tools/firmware.mjs';
import { compileHardwareLoops, hardwareLoopFunctions, linkedHardwareLoops } from '../tools/firmware-hardware-loops.mjs';
import { checkLoopLayout, layoutHardwareLoops } from '../tools/firmware-loop-layout.mjs';
import { firmwareNativeAudit } from '../tools/firmware-native-audit.mjs';
import { checkHardwareLoops, collectTransfers, losesLoopCount } from '../tools/firmware-xtensa-transfers.mjs';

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
	// A taken transfer to the end leaves the loop. Here nothing falls into the end.
	assert.throws(() => count(change({ 13: '13: bnez a9, 19', 16: '16: j 1b' })), /never starts another pass/);
	assert.throws(() => count(change({ 13: '13: nop', 16: '16: ill' })), /never starts another pass/);
});

test('a loop keeps the count that LLVM computed', () => {
	const lost = lines => {
		assert.equal(losesLoopCount(lines), true);
		assert.throws(() => count(lines), /in sum may lose its count/);
	};
	assert.equal(losesLoopCount(body), false);
	assert.equal(losesLoopCount(body.filter(line => !line.includes('loop'))), false);
	// LLVM moved the loop over the definition of its count, so that starts the body.
	for (const define of ['movi.n a3, 10', 'mov.n a3, a7', 'l32r a3, 100 (a)', 'l32i a3, a1, 16']) lost(change({ d: 'd: ' + define }));
	assert.equal(count(change({ d: 'd: s32i a3, a1, 16' })), 1);
	// A moved reload replaces a value that the body still uses, or reads an old stack slot.
	const reload = (first, second) => change({ 5: '5: l32i a3, a1, 16', 8: '8: nop.n', d: 'd: ' + first, 10: '10: ' + second });
	lost(reload('mov a5, a3', 'add a8, a9, a8'));
	lost(reload('l32i a9, a2, 0', 's32i a3, a1, 20'));
	lost(reload('l32i a3, a1, 20', 's32i a9, a1, 24'));
	lost(reload('l32i a9, a2, 0', 's32i a9, a1, 16'));
	assert.equal(count(reload('l32i a9, a2, 0', 's32i a9, a1, 20')), 1);
	// Code behind the first transfer never stood in front of the loop.
	assert.equal(count(reload('beqz a9, 1b', 'add a8, a3, a8')), 1);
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
	// Two loops in one function: the pad of the first also aligns the second,
	// which then loses its own pad. The long nops of LLVM are dropped.
	const source = '\t.type\tf,@function\nf:\n\tentry\ta1, 32\n\tmovi.n\ta8, 0\n\tmovi.n\ta9, 0\n\tloop\ta3, .L1\n\tnop\n.L1:\n\tmovi.n\ta8, 1\n\tnop\n\tnop\n\tloop\ta3, .L2\n\tnop\n.L2:\n\tretw.n\n.Lfunc_end0:\n';
	const compile = args => {
		calls.push(args);
		if (args.includes('-S')) writeFileSync(assembly, source);
	};
	const disassemble = () => {
		const lines = [], labels = {};
		let at = 0;
		for (const line of readFileSync(assembly, 'utf8').split('\n')) {
			const label = /^(\S+):/.exec(line)?.[1], [, op, operands = ''] = /^\t([^\s.]\S*)(?:\t(.*))?/.exec(line) ?? [];
			if (label) labels[label] = at.toString(16);
			if (!op) continue;
			lines.push([at, op, operands]);
			at += op.endsWith('.n') ? 2 : 3;
		}
		return ['00000000 <f>:', ...lines.map(([at, op, operands]) => `  ${at.toString(16)}:\t${op}\t${operands.replace(/\.L\d/, name => labels[name])}`)].join('\n');
	};
	await compileHardwareLoops({ flags: ['-O2'], ir: 'app.ll', assembly, object: 'app.o', compile, disassemble });
	assert.deepEqual(hardwareLoopFunctions(disassemble()), ['f']);
	assert.deepEqual(readFileSync(assembly, 'utf8').match(/nop\S*(?=\n\tloop)/g), ['nop.n']);
	assert.equal(calls.length, 4);
	assert.ok(calls[0].includes('--disable-xtensa-hwloops=false') && calls.slice(1).every(args => args.includes('-fintegrated-as')));
	assert.ok(calls.every(args => args[0] === '-O2'));
	// The assembly must hold exactly the loops of the object.
	await assert.rejects(compileHardwareLoops({ flags: [], ir: 'app.ll', assembly, object: 'app.o', compile, disassemble: () => '' }), /differ between assembly and object/);
});

// Assembly text of a function body. A line without a space ending in a colon is a label.
const text = lines => lines.map(line => /^\S+:$/.test(line) ? line : '\t' + line.replace(' ', '\t')).join('\n') + '\n';
const module = lines => `\t.p2align\t2\n\t.type\tf,@function\nf:\n.Lfunc_begin3:\n${text(lines)}.Lfunc_end3:\n\t.size\tf, .Lfunc_end3-f\n`;
function arrange(lines) {
	const { text: result, joined, skipped, unfit } = layoutHardwareLoops(module(lines));
	assert.deepEqual(unfit, []);
	return { joined, skipped, body: result.split('\n').slice(4, -3).map(line => line.trim().replace('\t', ' ')) };
}
// LLVM's shape: the block at the loop end follows the loop instruction and
// the whole body lies outside. An exit goes to the label behind the end label.
const split = body => ['entry a1, 32', 'j .LH', ...body, '.LH:', 'loop a9, .LE', 'j .LA', '.LZ:', 'nop', '.LE:', '.LQ:', 'retw.n'];
const arms = split(['.LA:', '.loc 1 5 2 is_stmt 1', 'add.n a3, a3, a4', 'bgeu a4, a7, .LB', 'movi.n a10, 1', 'j .LC',
	'.LB:', '.loc 1 6 4 is_stmt 0', 'movi.n a10, 0', '.LC:', '.loc 1 7 1', 'add.n a6, a6, a10', 'j .LZ']);
const unchanged = (lines, skipped) => assert.deepEqual(arrange(lines), { joined: 0, skipped, body: lines });

test('a split loop with two arms moves into its range', () => {
	// Every instruction keeps its source line, also behind a new neighbour.
	assert.deepEqual(arrange(arms), { joined: 1, skipped: 0, body: ['entry a1, 32', '.LH:', '.loc 1 7 1 is_stmt 0', 'loop a9, .LE',
		'.LA:', '.loc 1 5 2 is_stmt 1', 'add.n a3, a3, a4', 'bgeu a4, a7, .LB', 'movi.n a10, 1', 'j .LC',
		'.LB:', '.loc 1 6 4 is_stmt 0', 'movi.n a10, 0', '.LC:', '.loc 1 7 1 is_stmt 0', 'add.n a6, a6, a10',
		'.LZ:', '.LE:', '.LQ:', 'retw.n'] });
	// Text outside the function and a second pass change nothing.
	const { text: result } = layoutHardwareLoops(module(arms));
	assert.ok(result.startsWith('\t.p2align\t2\n\t.type\tf,@function\nf:\n') && result.endsWith('.Lfunc_end3:\n\t.size\tf, .Lfunc_end3-f\n'));
	assert.deepEqual(layoutHardwareLoops(result), { text: result, joined: 0, skipped: 0, unfit: [] });
	assert.deepEqual(layoutHardwareLoops(module(arms).replaceAll('\n', '\r\n')).text, result);
	// Without debug information LLVM prints no label at the start of the body.
	const plain = source => source.replace('.Lfunc_begin3:\n', '');
	assert.deepEqual(layoutHardwareLoops(plain(module(arms))), { text: plain(result), joined: 1, skipped: 0, unfit: [] });
	const data = '\t.type\ttable,@object\ntable:\n\t.word\t7\n';
	assert.deepEqual(layoutHardwareLoops(data + plain(module(arms))).text, data + plain(result));
	for (const unknown of [plain(module(arms)).replace(',@function', ',@object'), module(arms) + '\tloop\ta9, .LE\n'])
		assert.throws(() => layoutHardwareLoops(unknown), /outside a known function body/);
	// Other loops of the function, also very short ones, do not matter.
	const short = [1, 2, 3, 4].flatMap(n => ['loop a8, .LS' + n, 'addi.n a3, a3, 1', `.LS${n}:`]);
	assert.deepEqual(arrange([...arms.slice(0, 1), ...short, ...arms.slice(1)]), { joined: 1, skipped: 0,
		body: [...arrange(arms).body.slice(0, 1), ...short, ...arrange(arms).body.slice(1)] });
});

test('an early exit leaves a joined loop without another pass', () => {
	// The last branch jumps to the block behind the end, so the nop stays the last instruction.
	const early = split(['.LA:', 'l8ui a5, a2, 0', 'beqz a5, .LX', 'addi.n a2, a2, 1', 'beqi a5, 7, .LQ', 'j .LZ', '.LX:', 'movi.n a2, 0', 'retw.n']);
	assert.deepEqual(arrange(early).body, ['entry a1, 32', 'j .LH', '.LX:', 'movi.n a2, 0', 'retw.n', '.LH:', 'loop a9, .LE',
		'.LA:', 'l8ui a5, a2, 0', 'beqz a5, .LX', 'addi.n a2, a2, 1', 'beqi a5, 7, .LQ', '.LZ:', 'nop', '.LE:', '.LQ:', 'retw.n']);
	// An explicit jump to it also stays a jump.
	const jump = split(['.LA:', 'bnez a5, .LB', 'j .LQ', '.LB:', 'addi.n a2, a2, 1', 'j .LZ']);
	assert.deepEqual(arrange(jump).body.slice(1, 9), ['.LH:', 'loop a9, .LE', '.LA:', 'bnez a5, .LB', 'j .LQ', '.LB:', 'addi.n a2, a2, 1', '.LZ:']);
});

test('a branch to the last block starts the next pass', () => {
	// The pinned LLVM turns a far exit into a branch around a jump. That branch
	// goes to the empty last block, whose filler nop stands behind the loop.
	const far = ['entry a1, 32', 'loop a9, .LE', 'mull a11, a3, a7', 'add.n a3, a11, a12', 'bgeu a4, a6, .LX', 'l32i.n a11, a5, 0',
		'bnei a11, 5, .LE', 'j .LF', '.LE:', '.loc 1 9 1 is_stmt 1', 'nop', '.LQ:', 's32i a2, a1, 72', '.LX:', 'retw.n', '.LF:', 'movi.n a2, 0', 'retw.n'];
	const at = far.indexOf('nop'), near = arrange(far).body;
	assert.deepEqual(near, [...far.slice(0, at + 1), '.LE_end:', ...far.slice(at + 1)].map(line => line.replace('loop a9, .LE', 'loop a9, .LE_end')));
	unchanged(near, 0);
	// Without such a branch the nop stays behind the loop, and an exit stays an exit.
	unchanged(far.map(line => line.replace('bnei a11, 5, .LE', 'bnei a11, 5, .LQ').replace('j .LF', 'addi.n a5, a5, 4')), 0);
	// The empty last block can also have a label of its own at the same address.
	const empty = ['entry a1, 32', 'loop a9, .LE', 'beqz a5, .LZ', 'addi.n a2, a2, 1', '.LZ:', '.LE:', '.LQ:', 'retw.n'];
	assert.deepEqual(arrange(empty).body, ['entry a1, 32', 'loop a9, .LE_end', 'beqz a5, .LZ', 'addi.n a2, a2, 1', '.LZ:', '.LE:', 'nop', '.LE_end:', '.LQ:', 'retw.n']);
	unchanged(empty.map(line => line.replace('a5, .LZ', 'a5, .LQ')), 0);
	// The end is also corrected in a body that the layout step cannot read.
	const unknown = arrange([...empty.slice(0, -1), 'beqz.n a8, .LQ', 'retw.n']);
	assert.deepEqual([unknown.skipped, unknown.body.slice(5, 7)], [1, ['.LE:', 'nop']]);
});

test('a function that cannot be assembled with hardware loops is reported', () => {
	const unfit = lines => layoutHardwareLoops(module(lines)).unfit;
	const loop = (steps, ...first) => ['entry a1, 32', 'loop a9, .LE', ...first, ...Array(steps).fill('add a10, a10, a4'), '.LZ:', '.LE:', '.LQ:', 'retw.n'];
	// The end may lie 256 bytes behind the start. A corrected end needs a nop.
	assert.deepEqual([loop(85), loop(86)].map(unfit), [[], ['f']]);
	const next = steps => loop(steps, 'beqz a5, .LZ', 'addi a2, a2, 1');
	assert.deepEqual([next(82), next(83)].map(unfit), [[], ['f']]);
	// Only the padding between a branch and its target counts.
	const branch = steps => ['entry a1, 32', ...[1, 2, 3].flatMap(n => ['loop a8, .LS' + n, 'addi.n a3, a3, 1', `.LS${n}:`]),
		'beqi a5, 7, .LQ', ...Array(steps).fill('add a10, a10, a4'), '.LQ:', 'retw.n'];
	assert.deepEqual([branch(42), branch(43)].map(unfit), [[], ['f']]);
	assert.deepEqual(unfit(['entry a1, 32', '.LA:', '!loopstart a9, .LA', 'addi.n a2, a2, 1', 'retw.n']), ['f']);
	// The later checks cannot follow a jump table, for example that of an async function.
	const table = ['entry a1, 32', 'jx a8', '.LT:', ...loop(1).slice(1)];
	assert.deepEqual([table, table.filter(line => !/^loop/.test(line))].map(unfit), [['f'], []]);
});

test('an inner branch is inverted where that removes a jump', () => {
	const inner = split(['.LC:', 'add.n a6, a6, a5', 'j .LZ', '.LA:', 'bltu a5, a7, .LB', 'j .LC', '.LB:', 'movi.n a5, 0', 'j .LC']);
	assert.deepEqual(arrange(inner).body, ['entry a1, 32', '.LH:', 'loop a9, .LE', '.LA:', 'bgeu a5, a7, .LC', '.LB:', 'movi.n a5, 0',
		'.LC:', 'add.n a6, a6, a5', '.LZ:', '.LE:', '.LQ:', 'retw.n']);
	// A branch around a jump out of the loop keeps its form, the exit can be far away.
	const exit = split(['.LA:', 'bltu a5, a7, .LB', 'j .LX', '.LB:', 'addi.n a5, a5, 1', 'j .LZ', '.LX:', 'movi.n a2, 0', 'retw.n']);
	assert.deepEqual(arrange(exit).body.slice(6, 13), ['loop a9, .LE', '.LA:', 'bltu a5, a7, .LB', 'j .LX', '.LB:', 'addi.n a5, a5, 1', '.LZ:']);
	// A complete inner loop moves with the body.
	const loop = split(['.LA:', 'movi.n a5, 4', '.LI:', 'addi.n a5, a5, -1', 'bnez a5, .LI', 'j .LZ']);
	assert.deepEqual(arrange(loop).body, ['entry a1, 32', '.LH:', 'loop a9, .LE', '.LA:', 'movi.n a5, 4', '.LI:', 'addi.n a5, a5, -1',
		'bnez a5, .LI', '.LZ:', 'nop', '.LE:', '.LQ:', 'retw.n']);
});

test('other loop shapes keep their text', () => {
	const change = (from, ...to) => arms.flatMap(line => line === from ? to : line);
	// A path inside the range, as LLVM lays out a loop with an unlikely arm.
	unchanged(['entry a1, 32', 'loop a9, .LE', 'beqz a5, .LB', '.LZ:', 'addi.n a2, a2, 1', '.LE:', 'retw.n', '.LB:', 'movi.n a5, 1', 'j .LZ'], 0);
	// A call, a second loop, a jump from outside, an unknown transfer.
	unchanged(change('movi.n a10, 0', 'callx8 a10'), 1);
	unchanged(change('movi.n a10, 0', 'loop a8, .LI', 'addi.n a3, a3, 1', '.LI:', 'nop'), 1);
	unchanged(change('entry a1, 32', 'entry a1, 32', 'beqz a2, .LB'), 1);
	unchanged(change('entry a1, 32', 'entry a1, 32', 'beqz a2, .LA'), 1);
	unchanged(change('retw.n', 'beqz.n a8, .LQ', 'retw.n'), 1);
	// Behind its target a branch is near, in the joined order it is too far away.
	const near = steps => split(['.LC:', 'add.n a6, a6, a5', 'j .LZ', '.LA:', 'bltu a5, a7, .LC', ...Array(steps).fill('add a10, a10, a4'), 'j .LC']);
	unchanged(near(43), 1);
	assert.equal(arrange(near(42)).joined, 1);
	// The body is longer than the reach of the loop instruction.
	const long = steps => change('add.n a6, a6, a10', ...Array(steps).fill('add a10, a10, a4'));
	unchanged(long(82), 1);
	assert.equal(arrange(long(75)).joined, 1);
});

test('the builder rejects a layout that changes the program', () => {
	const before = text(arms), after = text(arrange(arms).body);
	checkLoopLayout(before, after, 'f');
	const broken = (from, to, reason = /layout of f changed the program/) => {
		assert.ok(after.includes(from));
		assert.throws(() => checkLoopLayout(before, after.replace(from, to), 'f'), reason);
	};
	broken('bgeu\ta4, a7', 'bltu\ta4, a7');
	broken('bgeu\ta4, a7', 'bgeu\ta4, a8');
	broken('\tmovi.n\ta10, 0\n', '');
	broken('\tj\t.LC\n', '');
	broken('\tj\t.LC\n', '\tj\t.LB\n');
	broken('.loc\t1 6 4', '.loc\t1 5 2');
	broken('\tloop\ta9, .LE\n', '');
	// A jump to the end leaves the loop, a fall starts the next pass.
	broken('.LZ:\n', '\tj\t.LQ\n.LZ:\n');
	broken('\tj\t.LC\n', '\tj\t.LR\n', /has an unknown target/);
	const early = text(split(['.LA:', 'beqz a5, .LQ', 'addi.n a2, a2, 1', 'j .LZ']));
	assert.throws(() => checkLoopLayout(early, early.replace('a5, .LQ', 'a5, .LZ'), 'f'), /changed the program/);
});

const espClang = process.env.UVM_ESP_CLANG || resolve(toolchainPaths().llvm, 'esp-clang/bin/clang' + (process.platform === 'win32' ? '.exe' : ''));
test('the number formatters keep ordinary loops', {
	skip: !existsSync(espClang) && process.env.UVM_REQUIRE_ESP_CLANG !== '1' && 'Xtensa clang is not installed',
}, () => {
	const result = spawnSync(espClang, ['--target=xtensa-esp-elf', '-mcpu=esp32s3', '-O2', '-ffreestanding', '-Werror', '-mllvm', '--disable-xtensa-hwloops=false',
		'-DUVM_IMMORTAL=0x80000000u', '-DUVM_HASH_PENDING=1u', '-DUVM_JSON_PLAIN=2u', '-fno-verbose-asm', '-S', resolve('aot/prelude/uvm_prelude.c'), '-o', '-'],
		{ encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 24 });
	assert.equal(result.status, 0, result.stderr || String(result.error));
	const body = name => new RegExp(`^${name}:\\r?\\n([^]*?)^\\s+\\.size`, 'm').exec(result.stdout)[1];
	assert.match(body('uvm_fnv1a'), /\tloop\t/);
	for (const name of ['decimal32', 'decimal64', 'fraction_digits']) assert.doesNotMatch(body(name), /\tloop/);
});

const elfTools = resolve(toolchainPaths().envRoot, 'tools/tools/xtensa-esp-elf');
const objdump = (process.env.UVM_ESP_GCC || join(elfTools, existsSync(elfTools) ? readdirSync(elfTools)[0] : '',
	'xtensa-esp-elf/bin/xtensa-esp32s3-elf-gcc' + (process.platform === 'win32' ? '.exe' : ''))).replace(/gcc(\.exe)?$/, 'objdump$1');
const xtensa = { skip: !(existsSync(espClang) && existsSync(objdump)) && process.env.UVM_REQUIRE_ESP_CLANG !== '1' && 'The Xtensa tools are not installed' };

// Compile C text to LLVM IR like that of an application and return the options of the loop build.
function application(t, source) {
	mkdirSync(resolve('out'), { recursive: true });
	const directory = mkdtempSync(resolve('out', 'hardware-loops-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const run = (tool, args) => {
		const result = spawnSync(tool, args, { encoding: 'utf8', windowsHide: true });
		assert.equal(result.status, 0, result.stderr || String(result.error));
		return result.stdout;
	};
	const file = name => join(directory, name);
	const compile = args => run(espClang, ['--target=xtensa-esp-elf', '-mcpu=esp32s3', ...args]);
	writeFileSync(file('app.c'), source);
	compile(['-O2', '-S', '-emit-llvm', file('app.c'), '-o', file('app.ll')]);
	// Generated code has no target attributes.
	writeFileSync(file('app.ll'), readFileSync(file('app.ll'), 'utf8').replace(/ "target-(?:cpu|features)"="[^"]*"/g, ''));
	return { flags: ['-Wno-override-module', '-ffunction-sections', '-O2'], ir: file('app.ll'), assembly: file('app.s'), object: file('app.o'), compile,
		disassemble: object => run(objdump, ['-d', '--no-show-raw-insn', object]), relocations: object => run(objdump, ['-r', object]) };
}

test('a function whose loop count is overwritten keeps ordinary loops', xtensa, async t => {
	// With 13 values alive the inner loop starts with stores of old values. LLVM
	// puts the reload of its count and the loop in front of them.
	const p = Array.from({ length: 13 }, (_, i) => 'p' + i);
	const options = application(t, `unsigned mix(unsigned *a, unsigned n, unsigned m) {
		unsigned ${p.map((name, i) => `${name} = a[${i + 16}]`).join(', ')};
		for (unsigned j = 0; j < m; j++) for (unsigned i = 0; i < n; i++) {
			${p.map((name, i) => i % 3 ? `${name} ^= p${i - 1};` : `${name} += a[${i}] ^ i;`).join(' ')}
			a[i & 15] = p2;
		}
		return ${p.join(' + ')};
	}
	unsigned sum(unsigned *a, unsigned n) { unsigned s = 0; while (n--) s += *a++; return s; }
	`);
	const { flags, ir, assembly, object, compile, disassemble } = options;
	const before = readFileSync(ir, 'utf8');
	assert.deepEqual(await compileHardwareLoops(options), { joined: 0, skipped: 0, ordinary: ['mix'] });
	assert.deepEqual(hardwareLoopFunctions(disassemble(object)), ['sum']);
	assert.equal(readFileSync(ir, 'utf8'), before);
	assert.equal(existsSync(assembly + '.ll'), false);
	// The other loops are ordinary, exactly as without the option.
	const body = text => /<mix>:\r?\n([^]*?)\n\s*\n/.exec(text)[1];
	const loops = body(disassemble(object));
	compile([...flags, '-x', 'ir', '-c', ir, '-o', object]);
	assert.equal(loops, body(disassemble(object)));
	// A function outside the generated code cannot be marked.
	writeFileSync(ir, before.replaceAll('@mix(', '@"mix"('));
	await assert.rejects(compileHardwareLoops(options), /cannot compile mix with hardware loops/);
	assert.equal(existsSync(assembly + '.ll'), false);
});

test('a specialized copy keeps the loops of its function ordinary', xtensa, async t => {
	const p = Array.from({ length: 13 }, (_, i) => 'p' + i);
	const options = application(t, `static __attribute__((noinline)) unsigned mix(unsigned *a, unsigned n, unsigned m, unsigned k) {
		unsigned ${p.map((name, i) => `${name} = a[${i + 16}]`).join(', ')};
		for (unsigned j = 0; j < m; j++) for (unsigned i = 0; i < n; i++) {
			${p.map((name, i) => i % 3 ? `${name} ^= p${i - 1};` : `${name} += a[${i}] ^ (i * k);`).join(' ')}
			a[i & 15] = p2;
		}
		return ${p.join(' + ')};
	}
	unsigned first(unsigned *a, unsigned n) { return mix(a, n, 7, 3) + 1; }
	unsigned second(unsigned *a, unsigned n) { return mix(a, n, n, 5) ^ 2; }
	`);
	options.flags.push('-mllvm', '-force-specialization');
	assert.deepEqual((await compileHardwareLoops(options)).ordinary, ['mix']);
	const names = [...options.disassemble(options.object).matchAll(/^[\da-f]+ <(.+)>:$/gm)].map(match => match[1]);
	assert.ok(names.some(name => /^mix\.specialized\.\d+$/.test(name)), names.join(' '));
	assert.deepEqual(hardwareLoopFunctions(options.disassemble(options.object)), []);
});

test('a function behind a jump table keeps its literals in reach', xtensa, async t => {
	const cases = [...'efghij'];
	const options = application(t, `void ${cases.map(name => name + '(void)').join(', ')};
	unsigned table(unsigned x, unsigned *a, unsigned n) {
		switch (x) { ${cases.map((name, i) => `case ${i}: ${name}(); break;`).join(' ')} }
		unsigned s = 0; while (n--) s += *a++; return s;
	}
	unsigned next(unsigned *a, unsigned n) { unsigned s = 0x12345678; while (n--) s ^= *a++; return s; }
	`);
	assert.deepEqual(await compileHardwareLoops(options), { joined: 0, skipped: 0, ordinary: ['table'] });
	assert.deepEqual(hardwareLoopFunctions(options.disassemble(options.object)), ['next']);
	// A literal section of read-only data is linked far away from the code.
	const relocations = options.relocations(options.object);
	assert.match(relocations, /\.literal\.next/);
	assert.doesNotMatch(relocations, /\.rodata\S*literal/);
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
