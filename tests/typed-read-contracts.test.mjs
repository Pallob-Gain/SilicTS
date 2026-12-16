// SilicTS UVM38 numeric read contracts. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { REP } from '../compiler/types.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset, patchInstruction } from './package-sections.mjs';

const source = `
	interface Reading { readonly amount: number; }
	class Gauge {
		get amount(): number { console.log('numeric getter'); return 7; }
		get label(): string { console.log('text getter'); return 'ok'; }
	}
	function title(g: Gauge) { return g.label; }
	function sumField(r: Reading) {
		let sum = 0;
		for (let i = 0; i < 2; i++) sum += r.amount;
		return sum;
	}
	function sumArray(values: number[]) {
		let sum = 0;
		for (let i = 0; i < 2; i++) sum += values[i];
		return sum;
	}
	function sumLoop(values: number[]) {
		let sum = 0;
		for (const value of values) sum += value;
		return sum;
	}
	function wide(values: PackedArray<u64>) { return values[0] + u64(2); }
	function sumBytes(values: Uint8Array) {
		let sum = 0;
		for (let i = 0; i < 2; i++) sum += values[i];
		return sum;
	}
	interface Options { maybe?: number; mixed: number | null; caption: string; }
	function optional(r: Options, values: number[], bytes: Uint8Array, text: string) {
		let sum = 0;
		let result = '';
		for (let i = 0; i < 2; i++) {
			sum += r.maybe ?? 1;
			sum += r.mixed ?? 2;
			sum += values.at(i + 2) ?? 3;
			sum += bytes.at(i + 2) ?? 4;
			result += r.caption + text[i];
		}
		return result + String(sum);
	}
	function countEnabled(r: { enabled: boolean }) {
		let count = 0;
		for (let i = 0; i < 2; i++) if (r.enabled) count++;
		return count;
	}
	function checkedEnabled(r: { enabled: boolean }) { return r.enabled ? 1 : 0; }
	function multiply(k: number) { return k * 2; }
	function apply(fn: (k: number) => number) { return fn(5); }
	interface Variant { readonly amount: number | string; }
	class Varying {
		n = 0;
		get amount(): number | string { this.n++; return this.n === 1 ? 1 : 'ok'; }
	}
	function readMixed(r: Variant) {
		if (typeof r.amount !== 'number') return 'missing';
		return r.amount + 1;
	}
	function nullableField(r: { amount?: number | null; label?: string }) {
		let sum = 0;
		for (let i = 0; i < 2; i++) sum += r.amount ?? 3;
		return sum;
	}
	function nullableFlag(r: { enabled?: boolean }) { return r.enabled ?? true; }
	function nullableAt(values: number[]) {
		let sum = 0;
		for (let i = 0; i < 3; i++) sum += values.at(i) ?? 4;
		return sum;
	}
	function mixedLoop(r: Variant) {
		let count = 0;
		for (let i = 0; i < 2; i++) {
			if (typeof r.amount === 'number') {
				console.log(r.amount + 1);
				count++;
			}
		}
		return count;
	}
	function lastRead(r: Gauge) {
		let sum = 0;
		for (let i = 0; i < 1; i++) sum += r.amount;
		return sum;
	}
	// Read through a collection so the compiler cannot bind the getters
	// directly. The parity checks redirect a dynamic key, keeping its tag.
	const gauge = [new Gauge()][0];
	const list = [12, 30];
	const bytes = new Uint8Array(2);
	bytes[0] = 250;
	bytes[1] = 5;
	console.log(title(gauge));
	console.log(sumField(gauge), sumArray(list), sumBytes(bytes));
	console.log(sumLoop(list), wide(new PackedArray<u64>([u64('9007199254740993')])));
	console.log(optional({ mixed: null, caption: '*' }, list, bytes, 'ab'));
	console.log(countEnabled({ enabled: true }), countEnabled({ enabled: false }), apply(multiply));
	if (checkedEnabled([{ enabled: false }][0]) !== 0) throw new Error('wrong flag');
	const variants = [new Varying(), new Varying()];
	const mixed = variants[0];
	console.log(readMixed(mixed), mixed.n);
	console.log(nullableField({}), nullableField({ amount: null }), nullableField({ amount: 0 }), nullableField({ amount: 5, label: 'invalid' }));
	console.log(nullableFlag({}), nullableFlag({ enabled: false }), nullableAt(list));
	const other = variants[1];
	console.log(mixedLoop(other), other.n);
	console.log(lastRead(gauge));
`;

function compile(packageVersion) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'read-contracts.ts', packageVersion });
	const id = name => sourceMap.functions.find(fn => fn.name === name).id;
	const body = name => {
		const start = instructionOffset(binary, id(name));
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, pc) => {
			const pos = start + pc * 8;
			return { pc, op: binary[pos], a: binary[pos + 1], b: binary.readUInt16LE(pos + 2), c: binary.readUInt32LE(pos + 4) };
		});
	};
	const varyingGetter = sourceMap.functions.find(fn => /^Varying_amount_\d+$/.test(fn.name))?.id;
	return { binary, body, id, varyingGetter };
}

let typed;
test('UVM38 checks required reads and checks nullable scalar defaults only on the present branch', () => {
	const { body, id, varyingGetter } = typed ??= compile(38);
	const getter = id('__get_property');
	for (const [name, op, selector, rep = REP.NUMBER] of [
		['sumField', OP.CALL, getter],
		['lastRead', OP.CALL, getter],
		['checkedEnabled', OP.CALL, getter, REP.BOOL],
		['sumArray', OP.SEQ_GET],
		['sumBytes', OP.BUFFER_OP, 36],
		['wide', OP.BUFFER_OP, 36, REP.U64],
	]) {
		const code = body(name);
		const reads = code.filter(i => i.op === op && (selector === undefined || i.b === selector));
		assert.equal(reads.length, 1, name);
		const [read] = reads;
		assert.deepEqual(code[read.pc + 1], { pc: read.pc + 1, op: OP.UNBOX, a: read.a, b: read.a, c: rep }, name);
	}
	// An exact Boolean owner supplies one typed read before the loop.
	const enabled = body('countEnabled');
	const flag = enabled.filter(i => i.op === OP.FIELD_GET);
	assert.equal(flag.length, 1);
	assert.equal(flag[0].c >>> 16, 12);
	assert.ok(flag[0].pc < enabled.findIndex(i => i.op === OP.POLL));
	assert.ok(!enabled.some(i => [OP.UNBOX, OP.CALL].includes(i.op)));
	assert.ok(!body('sumLoop').some(i => i.op === OP.CALL && i.b === getter));
	const other = body('optional');
	assert.equal(other.filter(i => i.op === OP.CALL && i.b === getter).length, 3);
	assert.ok(other.some(i => i.op === OP.SEQ_AT));
	assert.ok(other.some(i => i.op === OP.BUFFER_OP && i.b === 30));
	assert.ok(other.some(i => i.op === OP.SEQ_GET));
	// Only the first three coalescing expressions use a declared scalar
	// contract. The optional buffer expansion and text reads stay unchanged.
	assert.equal(other.filter(i => i.op === OP.UNBOX).length, 3);
	for (const [name, rep] of [['nullableField', REP.NUMBER], ['nullableFlag', REP.BOOL], ['nullableAt', REP.NUMBER]]) {
		const code = body(name);
		const test = code.find(i => i.op === OP.TAG_TEST);
		assert.equal(test.c, 48);
		const [branch, literal, end, check] = code.slice(test.pc + 1);
		assert.equal(branch.op, OP.JUMP_FALSE);
		assert.equal(branch.c, check.pc);
		assert.equal(literal.op, OP.CONST);
		assert.equal(end.op, OP.JUMP);
		assert.equal(end.c, check.pc + 1);
		assert.deepEqual(check, { pc: check.pc, op: OP.UNBOX, a: literal.a, b: test.b, c: rep });
	}
	// A previous getter result cannot narrow the next read of a union.
	// The compiler can devirtualize both calls to Varying.amount. The second
	// result still needs its own dynamic addition, with no replay or UNBOX.
	assert.ok(Number.isInteger(varyingGetter));
	for (const name of ['readMixed', 'mixedLoop']) {
		const mixed = body(name);
		const calls = mixed.filter(i => i.op === OP.CALL && i.b === varyingGetter);
		assert.equal(calls.length, 2, name);
		assert.ok(mixed.slice(calls[0].pc + 1, calls[1].pc).some(i => i.op === OP.TAG_TEST), name);
		assert.ok(mixed.slice(calls[1].pc + 1).some(i => i.op === OP.ADD && i.b === calls[1].a), name);
		assert.ok(!mixed.some(i => i.op === OP.UNBOX), name);
	}
	const legacy = compile(37);
	for (const name of ['sumField', 'sumArray', 'sumBytes', 'countEnabled', 'lastRead', 'nullableField', 'nullableFlag', 'nullableAt'])
		assert.ok(!legacy.body(name).some(i => i.op === OP.UNBOX), name);
});

test('checked and native loops evaluate getters once and trap at the consuming UNBOX', { timeout: 300000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable'); return;
	}
	const { binary, body, id, varyingGetter } = typed ??= compile(38);
	// Redirect only the final key from amount to label. Both keys are strings,
	// so the verifier sees unchanged register proofs. Each native build runs
	// all the successful reads before reaching this deliberately bad result.
	function key(name) {
		const code = body(name);
		const call = code.find(i => i.op === OP.CALL && i.b === id('__get_property'));
		return code.slice(0, call.pc).findLast(i => i.op === OP.CONST);
	}
	const from = key('lastRead'), to = key('title');
	assert.notEqual(from.b, to.b);
	const guard = body('lastRead').find(i => i.op === OP.UNBOX);
	assert.ok(guard);
	const patched = patchInstruction(binary, id('lastRead'), from.pc, [OP.CONST, from.a, to.b]);
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'typed-reads-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'wrong.uvm'), original = join(dir, 'original.uvm');
	const output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	await writeFile(original, binary);
	await writeFile(input, patched);
	const prefix = ['text getter', 'ok', 'numeric getter', 'numeric getter', '14 42 255', '42 9007199254740995', '*a*b20', '2 0 10', 'ok1 2', '6 6 0 10', 'true false 46', 'ok1', '1 3'];
	function frame(exe, args) {
		const run = spawnSync(exe, args, { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
		assert.ifError(run.error);
		const [reply] = decodeOutput(run.stdout);
		assert.ok(reply, run.stderr);
		return reply;
	}
	function trap(reply) {
		assert.deepEqual(reply.logs, [...prefix, 'text getter']);
		assert.equal(reply.failure.function, 'lastRead');
		assert.equal(reply.failure.pc, guard.pc);
		assert.equal(reply.failure.message, 'panic: typed violation');
	}
	const emitIr = join(dir, 'fixed.ll');
	const { runtime } = await buildAot({ input, output, clang, fixedShape: true, emitIr }, { quiet: true });
	const ir = await readFile(emitIr, 'utf8');
	assert.ok(ir.includes(`define internal double @uvm_aot_scalar_kernel_${id('multiply')}(double %arg0)`),
		'the numeric callback retains its scalar kernel');
	for (const name of ['sumField', 'sumArray', 'sumBytes', 'sumLoop', 'countEnabled', 'lastRead', 'multiply', 'readMixed', 'nullableField', 'nullableFlag', 'nullableAt', 'mixedLoop']) {
		assert.ok(!ir.includes(`@uvm_aot_fn_${id(name)}_strict(`), name + ' should have only one fixed body');
	}
	function fixedBody(name) {
		const body = ir.split(`define i32 @uvm_aot_fn_${id(name)}(ptr %ctx)`)[1]?.split('\n}')[0];
		assert.ok(body, 'the fixed program contains ' + name);
		return body;
	}
	for (const [name, producer] of [
		['sumField', 'finish_call_scalar'], ['checkedEnabled', 'finish_call_scalar'],
		['countEnabled', 'field_get_scalar'],
		['sumArray', 'sequence_read'], ['sumBytes', 'view_read'],
		['multiply', 'enter_scalars'],
	]) {
		const body = fixedBody(name);
		assert.ok(body.includes(`@uvm_aot_${producer}(`), name + ' delivers the scalar at its source');
		assert.doesNotMatch(body, /call i32 @uvm_aot_try_get_/, name);
	}
	for (const name of ['nullableField', 'nullableFlag', 'nullableAt']) {
		const body = fixedBody(name);
		assert.match(body, /optional_trap_/);
		assert.doesNotMatch(body, /call i32 @uvm_aot_(?:tag_test|condition|try_get_)/);
		assert.ok(body.includes(name === 'nullableAt' ? '@uvm_aot_sequence_read(' : '@uvm_aot_finish_call_scalar('));
	}
	for (const name of ['readMixed', 'mixedLoop']) {
		const mixed = fixedBody(name);
		assert.equal(mixed.split(`call i32 @uvm_aot_fn_${varyingGetter}(ptr %ctx)`).length - 1, 2, name);
		assert.match(mixed, /call i32 @uvm_aot_add\(/, name);
		assert.doesNotMatch(mixed, /read_trap_|call i32 @uvm_aot_unbox\(/, name);
	}
	const normal = frame(runtime, [original]);
	assert.equal(normal.faulted, false);
	assert.deepEqual(normal.logs, [...prefix, 'numeric getter', '7']);
	const checked = frame(runtime, [input]);
	trap(checked);
	const fixed = frame(output, []);
	trap(fixed);
	assert.equal(fixed.metrics.instructions, checked.metrics.instructions);
	await buildAot({ input, output, clang }, { quiet: true, build: false });
	trap(frame(output, []));
	trap(frame(output, ['--budget', '100000']));

	// A present value of the wrong type must never select the default.
	// The first three calls see an absent label. Only the fourth has a string.
	const nullable = key('nullableField');
	const variant = patchInstruction(binary, id('nullableField'), nullable.pc, [OP.CONST, nullable.a, to.b]);
	await writeFile(input, variant);
	const expected = frame(runtime, [input]);
	assert.equal(expected.failure.function, 'nullableField');
	assert.equal(expected.failure.pc, body('nullableField').find(i => i.op === OP.UNBOX).pc);
	assert.equal(expected.failure.message, 'panic: typed violation');
	await buildAot({ input, output, clang, fixedShape: true }, { quiet: true, build: false });
	const actual = frame(output, []);
	assert.deepEqual(actual.failure, expected.failure);
	assert.deepEqual(actual.logs, expected.logs);
	assert.equal(actual.metrics.instructions, expected.metrics.instructions);
});
