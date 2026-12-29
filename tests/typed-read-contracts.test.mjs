// SilicTS UVM40 numeric read contracts. Project license not selected.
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
import { instructionOffset, packageSections, patchInstruction } from './package-sections.mjs';
import { nativeFunctions } from './native-ir.mjs';

const source = `
	interface Reading { readonly amount: f64; }
	interface Named { readonly label: string; }
	class Gauge {
		get amount(): f64 { console.log('numeric getter'); return 7; }
		get label(): string { console.log('text getter'); return 'ok'; }
	}
	function title(g: Named) { return g.label; }
	function sumField(r: Reading) {
		let sum: f64 = 0;
		for (let i = 0; i < 2; i++) sum += r.amount;
		return sum;
	}
	function sumArray(values: f64[]) {
		let sum: f64 = 0;
		for (let i = 0; i < 2; i++) sum += values[i];
		return sum;
	}
	function sumLoop(values: f64[]) {
		let sum: f64 = 0;
		for (const value of values) sum += value;
		return sum;
	}
	function wide(values: PackedArray<u64>) { return values[0] + u64(2); }
	function scanSpaces() {
		let data = Buffer.alloc(3);
		let scanned = 0;
		for (let pass = 0; pass < 4; pass++) {
			let i = 0;
			while (i < 3 && data[i] === 32) i++;
			scanned += i;
			data = Buffer.alloc(3);
			for (let j = 0; j <= pass && j < 3; j++) data[j] = 32;
		}
		return scanned;
	}
	function sumBytes(values: Uint8Array) {
		let sum: f64 = 0;
		for (let i = 0; i < 2; i++) sum += values[i];
		return sum;
	}
	interface Options { maybe?: f64; mixed: f64 | null; caption: string; }
	function optional(r: Options, values: f64[], bytes: Uint8Array, text: string) {
		let sum: f64 = 0;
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
	function multiply(k: f64) { return k * 2; }
	function apply(fn: (k: f64) => f64) { return fn(5); }
	interface Variant { readonly amount: f64 | string; }
	class Varying {
		n = 0;
		get amount(): f64 | string { this.n++; return this.n === 1 ? 1 : 'ok'; }
	}
	function readMixed(r: Variant) {
		// A declared Boolean narrows nothing, so the second read keeps both kinds.
		const numeric: boolean = typeof r.amount === 'number';
		if (!numeric) return 'missing';
		return r.amount + '1';
	}
	function nullableField(r: { amount?: f64 | null; label?: string }) {
		let sum: f64 = 0;
		for (let i = 0; i < 2; i++) sum += r.amount ?? 3;
		return sum;
	}
	function nullableFlag(r: { enabled?: boolean }) { return r.enabled ?? true; }
	function nullableAt(values: f64[]) {
		let sum: f64 = 0;
		for (let i = 0; i < 3; i++) sum += values.at(i) ?? 4;
		return sum;
	}
	function mixedLoop(r: Variant) {
		let count = 0;
		for (let i = 0; i < 2; i++) {
			const numeric: boolean = typeof r.amount === 'number';
			if (numeric) {
				console.log(r.amount + '1');
				count++;
			}
		}
		return count;
	}
	function lastRead(r: Reading) {
		let sum: f64 = 0;
		for (let i = 0; i < 1; i++) sum += r.amount;
		return sum;
	}
	// A plain record beside the instance keeps the compiler from binding the
	// getters directly. The parity checks redirect a dynamic key, keeping its tag.
	const gauges: (Reading & Named)[] = [new Gauge(), { amount: 1, label: 'plain' }];
	const gauge = gauges[0];
	const list: f64[] = [12, 30];
	const bytes = new Uint8Array(2);
	bytes[0] = 250;
	bytes[1] = 5;
	console.log(title(gauge));
	console.log(sumField(gauge), sumArray(list), sumBytes(bytes));
	console.log(sumLoop(list), wide(new PackedArray<u64>([u64('9007199254740993')])));
	console.log(optional({ mixed: null, caption: '*' }, list, bytes, 'ab'));
	console.log(countEnabled({ enabled: true }), countEnabled({ enabled: false }), apply(multiply));
	// Object.assign ends the record proof, which would make this read a field.
	const flags = [{ enabled: false }];
	Object.assign(flags[0], {});
	if (checkedEnabled(flags[0]) !== 0) throw new Error('wrong flag');
	const variants = [new Varying(), new Varying()];
	const mixed = variants[0];
	console.log(readMixed(mixed), mixed.n);
	// Object.assign ends the record proof here as well.
	const none: { amount?: f64 | null; label?: string; enabled?: boolean } = {};
	Object.assign(none, {});
	console.log(nullableField(none), nullableField({ amount: null }), nullableField({ amount: 0 }), nullableField({ amount: 5, label: 'invalid' }));
	console.log(nullableFlag(none), nullableFlag({ enabled: false }), nullableAt(list));
	const other = variants[1];
	console.log(mixedLoop(other), other.n);
	console.log(scanSpaces());
	console.log(lastRead(gauge));
`;

// Most tests look at the call of a getter, so the calls stay.
function compile(packageVersion, expandCalls = false) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'read-contracts.ts', packageVersion, expandCalls });
	const id = name => sourceMap.functions.find(fn => fn.name === name).id;
	const body = name => {
		const start = instructionOffset(binary, id(name));
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, pc) => {
			const pos = start + pc * 8;
			return { pc, op: binary[pos], a: binary[pos + 1], b: binary.readUInt16LE(pos + 2), c: binary.readUInt32LE(pos + 4) };
		});
	};
	function registerRep(name, reg) {
		let offset = packageSections(binary).types + 6;
		for (let i = 0; i < id(name); i++) offset += 2 + binary.readUInt16LE(offset) * 2;
		assert.ok(reg < binary.readUInt16LE(offset));
		return binary.readUInt16LE(offset + 2 + reg * 2);
	}
	const varyingGetter = sourceMap.functions.find(fn => /^Varying_amount_\d+$/.test(fn.name))?.id;
	return { binary, body, id, varyingGetter, registerRep };
}

let typed;
test('UVM40 checks required reads and checks nullable scalar defaults only on the present branch', () => {
	const { body, id, varyingGetter, registerRep } = typed ??= compile(40);
	const getter = id('__get_property');
	for (const [name, op, selector, rep = REP.NUMBER] of [
		['sumField', OP.CALL, getter],
		['lastRead', OP.CALL, getter],
		// No accessor can exist under this key, so the read is direct.
		['checkedEnabled', OP.VALUE_OP, 1, REP.BOOL],
		['sumArray', OP.SEQ_GET],
	]) {
		const code = body(name);
		const reads = code.filter(i => i.op === op && (selector === undefined || i.b === selector));
		assert.equal(reads.length, 1, name);
		const [read] = reads;
		assert.deepEqual(code[read.pc + 1], { pc: read.pc + 1, op: OP.UNBOX, a: read.a, b: read.a, c: rep }, name);
	}
	// Indexed loads check the view's exact storage kind in the selector.
	for (const [name, selector, rep] of [['sumBytes', 58, REP.U8], ['wide', 64, REP.U64]]) {
		const code = body(name);
		const reads = code.filter(i => i.op === OP.BUFFER_OP);
		assert.deepEqual(reads.map(i => i.b), [selector], name);
		assert.equal(registerRep(name, reads[0].a), rep, name);
		assert.ok(!code.some(i => i.op === OP.UNBOX), name);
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
	// The only literal has `mixed` and `caption`, but no `maybe`.
	assert.equal(other.filter(i => i.op === OP.VALUE_OP && i.b === 1).length, 1);
	assert.deepEqual(other.filter(i => i.op === OP.FIELD_GET).map(i => i.c >>> 16), [13, 13]);
	assert.ok(!other.some(i => i.op === OP.CALL && i.b === getter));
	assert.ok(other.some(i => i.op === OP.SEQ_AT));
	assert.ok(other.some(i => i.op === OP.BUFFER_OP && i.b === 30));
	assert.ok(other.some(i => i.op === OP.SEQ_GET));
	// The optional byte also has a scalar contract before integer promotion.
	assert.deepEqual(other.filter(i => i.op === OP.UNBOX).map(i => i.c),
		[REP.NUMBER, REP.NUMBER, REP.NUMBER, REP.U8]);
	for (const [name, rep] of [['nullableField', REP.NUMBER], ['nullableFlag', REP.BOOL], ['nullableAt', REP.NUMBER]]) {
		const code = body(name);
		const test = code.find(i => i.op === OP.TAG_TEST);
		assert.equal(test.c, 48);
		const [branch, literal] = code.slice(test.pc + 1);
		assert.equal(branch.op, OP.JUMP_FALSE);
		assert.equal(literal.op, OP.CONST);
		const end = code[branch.c - 1], check = code[branch.c];
		assert.equal(end.op, OP.JUMP);
		assert.deepEqual(check, { pc: check.pc, op: OP.UNBOX, a: check.a, b: test.b, c: rep });
		// Either arm can use a MOVE into the common result slot.
		function result(from, to, value) {
			if (from === to) return value;
			assert.equal(to, from + 1);
			assert.equal(code[from].op, OP.MOVE);
			assert.equal(code[from].b, value);
			return code[from].a;
		}
		assert.equal(result(literal.pc + 1, end.pc, literal.a), result(check.pc + 1, end.c, check.a));
	}
	// A previous getter result cannot narrow the next read of a union.
	// The compiler can devirtualize both calls to Varying.amount. The second
	// result still needs its own conversion to text, with no replay or UNBOX.
	assert.ok(Number.isInteger(varyingGetter));
	const mixed = body('readMixed');
	const calls = mixed.filter(i => i.op === OP.CALL && i.b === varyingGetter);
	assert.equal(calls.length, 2);
	assert.ok(mixed.slice(calls[0].pc + 1, calls[1].pc).some(i => i.op === OP.TAG_TEST));
	assert.ok(mixed.slice(calls[1].pc + 1).some(i => i.op === OP.TEXT && i.b === calls[1].a));
	assert.ok(!mixed.some(i => i.op === OP.UNBOX));
	// In a loop the body of the getter stands at each read. It counts once per
	// read, and only the first result reaches the test.
	const loop = compile(40, true).body('mixedLoop'), counts = loop.filter(i => i.op === OP.FIELD_SET);
	assert.equal(counts.length, 2);
	assert.ok(!loop.some(i => i.op === OP.CALL));
	const tests = loop.filter(i => i.op === OP.TAG_TEST), texts = loop.filter(i => i.op === OP.TEXT);
	assert.deepEqual([tests.length, texts.length], [1, 1]);
	assert.ok(counts[0].pc < tests[0].pc && tests[0].pc < counts[1].pc && counts[1].pc < texts[0].pc);
	// The text reads what the second getter wrote, one value for each of its two ways.
	assert.equal(loop.filter(i => i.a === texts[0].b && [OP.CONST, OP.BOX].includes(i.op) && i.pc > counts[1].pc && i.pc < texts[0].pc).length, 2);
	assert.ok(loop.filter(i => i.op === OP.UNBOX).every(i => i.c === REP.I32), 'only the counter has a declared kind');
	assert.throws(() => compile(37), /Package version must be 40/);
});

test('checked and native loops evaluate getters once and trap at the consuming UNBOX', { timeout: 300000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable'); return;
	}
	const { binary, body, id, varyingGetter } = typed ??= compile(40);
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
	const prefix = ['text getter', 'ok', 'numeric getter', 'numeric getter', '14 42 255', '42 9007199254740995', '*a*b20', '2 0 10', 'ok1 2', '6 6 0 10', 'true false 46', 'ok1', '1 3', '6'];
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
	const { runtime } = await buildAot({ input, output, clang, fixedShape: true, emitIr },
		{ quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const ir = await readFile(emitIr, 'utf8');
	assert.ok(ir.includes(`define internal double @uvm_aot_scalar_kernel_${id('multiply')}(double %arg0)`),
		'the numeric callback retains its scalar kernel');
	for (const name of ['sumField', 'sumArray', 'sumBytes', 'sumLoop', 'countEnabled', 'lastRead', 'multiply', 'readMixed', 'nullableField', 'nullableFlag', 'nullableAt', 'mixedLoop']) {
		assert.ok(!ir.includes(`@uvm_aot_fn_${id(name)}_strict(`), name + ' should have only one fixed body');
	}
	function fixedBody(name) {
		const body = nativeFunctions(ir).get(id(name));
		assert.ok(body, 'the fixed program contains ' + name);
		return body;
	}
	assert.match(fixedBody('scanSpaces'), /%byte_inside_(\d+) = icmp ult i32 %byte_index_\1, %byte_limit_\1/);
	for (const [name, producer] of [
		['sumField', 'finish_call_scalar'], ['checkedEnabled', 'property_get_scalar'],
		['countEnabled', 'field_get_scalar'],
		['sumArray', 'sequence_read'], ['sumBytes', 'machine_view_window'],
		['multiply', 'enter_scalars'],
	]) {
		const body = fixedBody(name);
		assert.ok(body.includes(`@uvm_aot_${producer}(`), name + ' delivers the scalar at its source');
		assert.doesNotMatch(body, /call i32 @uvm_aot_try_get_/, name);
	}
	// The machine view has a raw i8 load and an exact checked miss at the
	// same instruction. Neither a helper-only read nor an unguarded load qualifies.
	const bytes = fixedBody('sumBytes');
	assert.match(bytes, /%byte_inside_(\d+) = icmp ult i32 %byte_index_\1, %byte_limit_\1\s+br i1 %byte_inside_\1, label %byte_load_\1, label %byte_checked_\1/);
	assert.match(bytes, /%packed_value_(\d+) = load i8, ptr %packed_addr_\1, align 1/);
	assert.match(bytes, /byte_checked_(\d+):[^}]*@uvm_aot_buffer_get_scalar\(ptr %ctx, i32 \d+, i32 58,/);
	for (const name of ['nullableField', 'nullableFlag', 'nullableAt']) {
		const body = fixedBody(name);
		assert.match(body, /optional_trap_/);
		assert.doesNotMatch(body, /call i32 @uvm_aot_(?:tag_test|condition|try_get_)/);
		const producer = { nullableAt: 'sequence_read', nullableFlag: 'property_get_scalar' }[name] ?? 'finish_call_scalar';
		assert.ok(body.includes(`@uvm_aot_${producer}(`), name);
	}
	for (const name of ['readMixed', 'mixedLoop']) {
		const mixed = fixedBody(name);
		assert.equal(mixed.split(`call i32 @uvm_aot_fn_${varyingGetter}_body(`).length - 1, 2, name);
		assert.match(mixed, /call i32 @uvm_aot_add\(/, name);
		// Only the counter of the expanded getter has a check, on its cold path.
		assert.doesNotMatch(mixed, /(?<!%read_error_\d+ = )call i32 @uvm_aot_unbox\(/, name);
	}
	assert.doesNotMatch(fixedBody('readMixed'), /read_trap_|read_error_/);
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

test('mixed reads preserve wide additions and evaluate boolean defaults only when absent', async t => {
	const { runtime } = await import('./thread-fixtures.mjs');
	const program = add => `
		interface Item { readonly value: u64 | string; }
		class Changing {
			reads = 0;
			get value(): u64 | string {
				this.reads++;
				return this.reads === 2 ? 'ok' : u64(9007199254740993);
			}
		}
		function add(item: Item) {
			${add}
		}
		const item = new Changing();
		console.log(add(item), item.reads);
		console.log(add(item), item.reads);
		function fallback(): boolean { console.log('fallback'); return true; }
		function flag(o: { enabled?: boolean }) { return o.enabled ?? fallback(); }
		console.log(flag({ enabled: false }), flag({}));
	`;
	const compileAdd = add => compileSourceArtifact(program(add), { fileName: 'changing-read.ts', target: 'desktop' });
	// The getter may return the other kind the second time.
	assert.throws(() => compileAdd(`if (typeof item.value !== 'number') return 'missing';
			return item.value + u64(9007199254740993);`), /changing-read\.ts:12:11: This narrowing is invalid after a call/);
	const { binary } = compileAdd(`const numeric: boolean = typeof item.value === 'number';
			if (!numeric) return 'missing';
			const value = item.value;
			return typeof value === 'number' ? value + u64(9007199254740993) : value + '9007199254740993';`);
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'mixed-read-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'read.uvm');
	await writeFile(input, binary);
	const result = spawnSync(runtime, [input], { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
	assert.ifError(result.error);
	const [frame] = decodeOutput(result.stdout);
	assert.equal(result.status, 0, result.stderr || JSON.stringify(frame?.failure));
	assert.deepEqual(frame.logs, ['ok9007199254740993 2', '18014398509481986 4', 'fallback', 'false true']);
});
