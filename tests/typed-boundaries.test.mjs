// SilicTS UVM40 boundary and direct-call parity. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, crc32 } from '../compiler/bytecode.mjs';
import { VALUE } from '../compiler/library.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { REP, markBoundaries } from '../compiler/types.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';

function compile(source, packageVersion = CURRENT_PACKAGE_VERSION) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', packageVersion });
	let signature = packageSections(binary).signatures;
	const functions = sourceMap.functions.map(({ name, id }) => {
		const first = instructionOffset(binary, id), start = signature;
		signature += 4 + binary[signature] * 2;
		const code = Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const offset = first + 8 * pc;
			return { pc, offset, op: binary[offset], a: binary[offset+1], b: binary.readUInt16LE(offset+2), c: binary.readUInt32LE(offset+4) };
		});
		return { name, id, code, signature: start };
	});
	return { binary, functions, body: name => functions.find(f => f.name === name).code };
}

function rejectsLegacy(program) {
	assert.throws(() => compile(program, 37), new RegExp(`Package version must be ${CURRENT_PACKAGE_VERSION}`));
}

function binary64(i, op) {
	return i.op === OP.PRIMITIVE && (i.c & 0xffff) === (op << 8);
}

const source = `
	function label(x: string | boolean): string {
		if (typeof x === 'string') return x;
		return 'fallback';
	}
	function add(a: f64, b: f64) { return a + b; }
	function twice(a: f64) { return add(a, a); }
	function choose(flag: boolean) { return flag ? 7 : 'x'; }
	function optional(x: string | undefined) { return x ?? 'missing'; }
	function numeric(n: f64) { return typeof n === 'number'; }
	let checks = 0;
	function get(): string { checks++; return 'x'; }
	class Scaler { times(n: f64) { return n * 2; } }
	const scaler = new Scaler();
	function once(n: f64) { return scaler.times(n); }
	function sum(n: f64) {
		const target = scaler;
		let total: f64 = 0;
		for (let i = 0; i < n; i++) total += target.times(i);
		return total;
	}
	console.log(twice(21), choose(false), choose(true), optional(undefined), sum(4), once(7));
	console.log('string' === typeof get(), checks, typeof u8(4) === 'number', numeric(10), typeof false !== 'boolean');
	class Base {
		constructor(public offset: f64) {}
		run(x: f64) { return this.offset + x; }
	}
	class Child extends Base { override run(x: f64) { return x - this.offset; } }
	class Inherited extends Base {}
	class ViaSuper extends Base { override run(x: f64) { return 3 * super.run(x); } }
	const original = new Base(2);
	const sub: Base = new Child(2);
	const inherited = new Inherited(2);
	function dispatch(obj: Base) { return obj.run(5); }
	function exact() {
		const copy = sub;
		return original.run(5) + copy.run(5) + inherited.run(5);
	}
	function same(flag: boolean) { return (flag ? original : inherited).run(5); }
	function mixed(flag: boolean) { return (flag ? original : sub).run(5); }
	let order = 0;
	function mark() { return ++order; }
	function fresh() { return new Child(mark()).run(mark()); }
	function withSuper() { return new ViaSuper(2).run(5); }
	console.log(exact(), dispatch(original), dispatch(sub), same(false), mixed(true), mixed(false), fresh(), order, withSuper());
	class Pair {
		left: f64;
		right: f64;
		constructor(x: f64, y: f64) { this.left = x; this.right = y; }
	}
	function copyLoop() {
		let result: f64 = 0;
		for (let i = 0; i < 2; i++) {
			const pair = new Pair(mark(), mark());
			result += pair.left * 10 + pair.right;
		}
		return result;
	}
	function secondLoop() {
		let result: f64 = 0;
		for (let i = 0; i < 2; i++) result += new Pair(1, i).right;
		return result;
	}
	console.log(copyLoop(), order, secondLoop());
	function beforeMutation() {
		return new Pair(mark(), mark()).left;
	}
	console.log(beforeMutation(), order);
	function makeOffset() {
		let initial = 7;
		const snapshot = initial;
		initial++;
		return (n:f64) => snapshot + n;
	}
	function makeScaled() {
		const x = u16(10), y = u16(3);
		return (z:u16):u16 => x*y+z;
	}
	const offset = makeOffset(), scaled = makeScaled();
	console.log(offset(2), scaled(u16(1)), offset === makeOffset());
	function accumulate(count: f64, positive: boolean) {
		let total: f64 = 0;
		for (let i = 0; i < count; i++) total += positive ? i : -i;
		return total;
	}
	function applyLoop(run: (n: f64, sign: boolean) => f64, start: f64, count: f64, positive: boolean) {
		return start + run(count, positive);
	}
	// Two distinct targets keep this call indirect. A single known callback
	// can use CALL and omit the entry checks exercised by the mutation below.
	function signed(n: f64, positive: boolean): f64 { return positive ? n : -n; }
	console.log(applyLoop(accumulate, 2, 4, true), applyLoop(signed, 0, 3, false));
	try { console.log(label('ok'), label(true)); } catch { console.log('caught'); }
`;

test('direct signatures propagate independently and typeof only unboxes exact singleton tags', () => {
	const { binary, functions, body } = compile(source);
	for (const name of ['add', 'twice']) {
		const pos = functions.find(f => f.name === name).signature;
		for (let i = 0; i <= binary[pos]; i++) assert.equal(binary.readUInt16LE(pos + 2 + 2*i), REP.NUMBER);
	}
	assert.ok(body('choose').some(ins => ins.op === OP.BOX));
	assert.ok(body('optional').some(ins => ins.op === OP.TAG_TEST && ins.c === 48));
	assert.ok(body('numeric').some(ins => ins.op === OP.TAG_TEST && ins.c === 0x7fc2));
	assert.ok(!body('numeric').some(ins => ins.op === OP.UNBOX));
	assert.ok(body('label').some(ins => ins.op === OP.UNBOX && ins.c === REP.STRING));
	// Both the named and immediately read pairs stay in scalar slots.
	for (const loop of ['copyLoop', 'secondLoop', 'beforeMutation']) {
		const instructions = body(loop);
		assert.ok(!instructions.some(i => [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET].includes(i.op)), loop);
		assert.ok(!instructions.some(i => i.op === OP.INVOKE && (i.c >>> 16) === 2));
		assert.ok(!instructions.some(i => i.op === OP.VALUE_OP && [VALUE.ARRAY, VALUE.DEFINE].includes(i.b)));
	}
	// Both arguments still run, each with the counter's cell.
	const mark = functions.findIndex(f => f.name === 'mark');
	for (const loop of ['copyLoop', 'beforeMutation'])
		assert.equal(body(loop).filter(i => i.op === OP.CALL && i.b === mark && (i.c >>> 16) === 1).length, 2);
	assert.equal(body('applyLoop').filter(i => i.op === OP.INVOKE && (i.c >>> 16) === 2).length, 1);
	// Each check loads the argument into its typed local.
	assert.deepEqual(body('accumulate').slice(0, 2).map(i => [i.op, i.a, i.b, i.c]),
		[[OP.UNBOX, 2, 0, REP.NUMBER], [OP.UNBOX, 3, 1, REP.BOOL]]);
	// Directly proven parameters need no entry check. In sum, slot zero
	// holds the captured scaler and only slot one is the numeric argument.
	for (const name of ['add', 'twice']) assert.notEqual(body(name)[0].op, OP.UNBOX);
	const first = body('sum')[0];
	assert.deepEqual([first.op, first.a, first.b, first.c], [OP.UNBOX, 1, 1, REP.NUMBER]);
	const method = functions.find(f => f.name.startsWith('Scaler_times_'));
	assert.ok(method);
	assert.deepEqual(method.code.filter(i => i.op !== OP.MOVE).map(i => i.op),
		[OP.UNBOX, OP.CONST, OP.PRIMITIVE, OP.RETURN]);
	assert.ok(method.code.some(i => binary64(i, MACHINE_OP.MUL)));
	assert.ok(body('once').some(ins => ins.op === OP.CALL && ins.b === method.id && (ins.c >>> 16) === 1));
	assert.ok(body('sum').some(ins => binary64(ins, MACHINE_OP.MUL)));
	assert.ok(!body('sum').some(ins => ins.op === OP.CALL && ins.b === method.id));
	assert.ok(!body('sum').some(ins => ins.op === OP.INVOKE_METHOD));
	assert.ok(body('sum').some(ins => ins.op === OP.POLL));
	rejectsLegacy(source);
});

test('loop sums stay numeric after proving direct parameters and call results before boxing', () => {
	const { binary, functions, body } = compile(`
		function acc(n: f64) {
			let sum: f64 = 0;
			for (let i = 0; i < n; ++i) sum += n;
			return sum;
		}
		function nested(n: f64) {
			let sum: f64 = 0;
			for (let i = 0; i < n; ++i) sum += acc(i);
			return sum;
		}
		function mixed(flag: boolean) { return flag ? nested(2) : 'x'; }
		console.log(acc(3), nested(4), mixed(false));
	`);
	const result = name => binary.readUInt16LE(functions.find(f => f.name === name).signature + 2);
	for (const name of ['acc', 'nested']) {
		assert.equal(result(name), REP.NUMBER);
		assert.ok(!body(name).some(i => i.op === OP.BOX));
		assert.ok(body(name).some(i => i.op === OP.POLL));
	}
	// The mixed join must remain dynamic. Keep the original string BOX,
	// without adding a second one for the newly proven call result.
	assert.equal(result('mixed'), REP.DYN);
	assert.equal(body('mixed').filter(i => i.op === OP.BOX).length, 1);
});

test('closure producers prove only the immutable scalar prefix, independently of argument types', () => {
	const { binary, functions, body } = compile(source);
	for (const [name, expected] of [['makeOffset',[REP.I32]], ['makeScaled',[REP.U16,REP.U16]]]) {
		const creator = body(name);
		const op = creator.find(i => i.op === OP.CLOSURE);
		assert.ok(op && op.c >>> 16 === expected.length);
		assert.ok(!creator.some(i => i.op === OP.CELL || i.op === OP.CELL_SET));
		const target = functions[op.b];
		assert.ok(!target.code.some(i => i.op === OP.CELL_GET));
		const pos = target.signature;
		assert.deepEqual(Array.from({ length: binary[pos] }, (_, i) => binary.readUInt16LE(pos + 4 + 2*i)),
			[...expected, REP.DYN]);
	}
});

test('mutable, early, nested, hoisted and mixed captures retain their shared cells', () => {
	const { binary, functions, body } = compile(`
		function mutable() { let n = 0; const callback = () => ++n; n++; return callback; }
		function delayed(input: int) { const callback = () => n; const n = input; return callback; }
		function nested(input: int) { const n = input; return () => () => n; }
		function hoisted(input: int) { const n = input; function get() { return n; } return get; }
		function mixed(n: int | bigint) { const snapshot = n; return () => snapshot; }
		const m = mutable(), d = delayed(4), n = nested(5), r = n(), h = hoisted(7), u = mixed(8);
		console.log(m(), d(), r(), h(), u());
	`);
	for (const name of ['mutable', 'delayed', 'nested', 'hoisted', 'mixed']) {
		const code = body(name), closure = code.find(i => i.op === OP.CLOSURE);
		assert.ok(code.some(i => i.op === OP.CELL), name);
		assert.equal(closure.c >>> 16, 1, name);
		const target = functions[closure.b];
		assert.equal(binary.readUInt16LE(target.signature + 4), REP.DYN, name);
		if (name !== 'nested') assert.ok(target.code.some(i => i.op === OP.CELL_GET), name);
	}
});

test('async checks use the argument window and never become signature claims', () => {
	const program = `
		interface Reading { value: f64; }
		async function twice(value: f64, positive: boolean) {
			await Promise.resolve();
			return positive ? value * 2 : -value;
		}
		class Scale {
			factor: f64 = 3;
			async apply(input: f64) { await Promise.resolve(); return input * this.factor; }
		}
		function make(offset: f64) {
			return async (x: f64) => { await Promise.resolve(); return offset + x * 2; };
		}
		async function read(r: Reading, index: f64, items: f64[]) {
			await Promise.resolve();
			return r.value * items[index];
		}
		async function defaulted(x: f64 = 2) { return x * 3; }
		async function maybe(x?: f64) { return (x ?? 1) * 3; }
		const applyOffset = make(3);
		console.log(await twice(3, true), await new Scale().apply(4), await applyOffset(1));
		console.log(await read({ value: 4 }, 0, [2]), await defaulted(), await maybe());
	`;
	const { binary, functions, body } = compile(program);
	const first = body('twice').slice(0, 2).map(i => [i.op, i.a, i.b, i.c]);
	assert.deepEqual(first, [[OP.UNBOX, 0, 0, REP.NUMBER], [OP.UNBOX, 1, 1, REP.BOOL]]);
	const signature = functions.find(f => f.name === 'twice').signature;
	for (let i = 0; i < 2; i++) assert.equal(binary.readUInt16LE(signature + 4 + i * 2), REP.DYN);
	const method = functions.find(f => f.name.startsWith('Scale_apply_'));
	assert.equal(method.code[0].op, OP.UNBOX);
	assert.equal(method.code[0].a, 1); // the receiver occupies slot 0
	assert.ok(method.code.some((i, pc) => i.op === OP.VALUE_OP && i.b === VALUE.GET && method.code[pc + 1]?.op === OP.UNBOX));
	const callback = functions.find(f => f.name.startsWith('callback_') && f.code[0].op === OP.UNBOX &&
		f.code[0].a === 1 && f.code.some(i => i.op === OP.AWAIT));
	assert.ok(callback, 'the captured offset precedes the numeric callback parameter');
	const read = body('read');
	for (const op of [OP.VALUE_OP, OP.SEQ_GET]) {
		const pc = read.findIndex(i => i.op === op && read[i.pc + 1]?.op === OP.UNBOX);
		assert.ok(pc > 0);
		assert.equal(read[pc + 1].a, read[pc].a);
		assert.equal(read[pc + 1].c, REP.NUMBER);
	}
	for (const name of ['defaulted', 'maybe']) assert.notEqual(body(name)[0].op, OP.UNBOX);
	rejectsLegacy(program);
});

test('UVM40 literal parameter defaults check only supplied values and keep the required prefix', () => {
	const program = `
		class Scale {
			async apply(x: f64, gain = 3, invert: boolean = false) {
				await Promise.resolve();
				return invert ? -(gain * x) : gain * x;
			}
		}
		function adjust(gain: f64 = 2, invert = true) { return invert ? -gain : gain; }
		function mixed(n = 3, label = '', timeoutMs = 4) { return label ? n : timeoutMs; }
		function optional(n = 2, position?: f64) { return position ?? n; }
		function nullable(n: f64 | null = 2) { return n; }
		function computed(n = 1 + 2) { return n * 2; }
		function rest(n = 3, ...xs: f64[]) { return n + xs.length; }
		function unpack(n = 2, { value }: { value: f64 }) { return n + value; }
		function* steps(n = 3): Generator<f64, void, undefined> { yield n; }
		console.log(await new Scale().apply(3), adjust(), adjust(0, false), adjust(undefined, false), mixed(), optional());
		console.log(nullable(null), computed(), rest(), unpack(undefined, { value: 3 }), steps().next().value);
	`;
	const { body, functions } = compile(program);
	const method = functions.find(f => f.name.startsWith('Scale_apply_')).code;
	assert.deepEqual([method[0].op, method[0].a, method[0].b, method[0].c], [OP.UNBOX, 1, 1, REP.NUMBER]);
	function defaults(code) {
		return code.filter(i => i.op === OP.TAG_TEST && i.c === (1 << REP.UNDEFINED)).map(test => {
			const { pc } = test;
			const [, branch, literal, jump, supplied] = code.slice(pc, pc + 5);
			assert.deepEqual([branch.op, branch.a, branch.c], [OP.JUMP_FALSE, test.a, pc + 4]);
			assert.equal(literal.op, OP.CONST);
			assert.deepEqual([jump.op, jump.c], [OP.JUMP, pc + 5]);
			assert.deepEqual([supplied.op, supplied.a, supplied.b], [OP.UNBOX, literal.a, test.b]);
			return [test.b, supplied.c];
		});
	}
	assert.deepEqual(defaults(method), [[2, REP.I32], [3, REP.BOOL]]);
	assert.deepEqual(defaults(body('adjust')), [[0, REP.NUMBER], [1, REP.BOOL]]);
	assert.deepEqual(defaults(body('mixed')), [[0, REP.I32], [2, REP.I32]]);
	assert.deepEqual(defaults(body('optional')), [[0, REP.I32]]);
	for (const name of ['nullable', 'computed', 'rest', 'unpack', 'steps'])
		assert.deepEqual(defaults(body(name)), [], name);
	rejectsLegacy(program);
});

test('UVM40 checks setter inputs and private decorator and spread state only', () => {
	const program = `
		function registered(value: typeof Meter, context: ClassDecoratorContext<typeof Meter>) {
			context.addInitializer(function () { console.log('ready'); });
			return value;
		}
		@registered
		class Meter {
			#value: f64 = 0;
			set reading(value: f64) { this.#value = value * 2; }
			set text(value: string | f64) { console.log(value); }
		}
		const meter = new Meter();
		meter.reading = 7;
		meter.text = 'text';
		const source = { count: 3, label: 'spread' };
		const copy = { ...source };
		console.log(copy);
	`;
	const { body, functions } = compile(program);
	const setter = functions.find(f => f.name.startsWith('Meter_reading_')).code[0];
	// The hidden environment and receiver occupy the first two slots.
	assert.deepEqual([setter.op, setter.a, setter.b, setter.c], [OP.UNBOX, 2, 2, REP.NUMBER]);
	assert.notEqual(functions.find(f => f.name.startsWith('Meter_text_')).code[0].op, OP.UNBOX);

	const checks = code => code.filter(i => i.op === OP.UNBOX).map(({ pc, a, b, c }) => {
		const read = code[pc - 1];
		assert.deepEqual([read.op, read.a, a], [OP.CALL, b, b]);
		return c;
	});
	const ctor = body('Meter_constructor');
	const lengths = checks(ctor);
	assert.ok(lengths.length > 0);
	assert.deepEqual(lengths, ctor.filter(i => i.op === OP.LT).map(() => REP.NUMBER));
	assert.deepEqual(checks(functions.find(f => f.name.startsWith('__class_add_initializer_')).code), [REP.BOOL]);
	// The keys array has numeric length. The keys and field values stay dynamic.
	assert.deepEqual(checks(body('__spread_object')), [REP.NUMBER]);
	rejectsLegacy(program);
});

test('loop inlining caps expansion and evaluates each argument once, even with two uses', () => {
	const { body, functions } = compile(`
		let calls = 0;
		function next() { return ++calls; }
		function twice(x: f64) { return x + x; }
		function hot() {
			let result: f64 = 0;
			for (let i = 0; i < 3; i++) {
				result += twice(next());
				result += twice(i);
				result += twice(i);
			}
			return result;
		}
		console.log(hot(), calls);
	`);
	const twice = functions.find(f => f.name === 'twice');
	const code = body('hot');
	assert.equal(code.filter(ins => ins.op === OP.CALL && ins.b === twice.id).length, 1);
	assert.equal(code.filter(ins => binary64(ins, MACHINE_OP.ADD) && ins.b === (ins.c >>> 16)).length, 2);
	assert.equal(code.filter(ins => ins.op === OP.INVOKE || ins.op === OP.CALL && ins.b !== twice.id).length, 1);
});

test('a competing entry or an overwritten source prevents branch narrowing', () => {
	for (const [other, dest, mask] of [[2, 2, 8], [3, 2, 8], [4, 2, 8], [5, 0, 8], [5, 2, 12]]) {
		const instructions = [
			[OP.JUMP_FALSE, 0, 0, other], [OP.MOVE, 1, 0, 0], [OP.TAG_TEST, dest, 1, mask],
			[OP.JUMP_FALSE, dest, 0, 5], [OP.MOVE, 3, 0, 0], [OP.RETURN, 0, 0, 0],
		];
		markBoundaries({ registers: 4, instructions }, [], 1, []);
		assert.equal(instructions[4][0], OP.MOVE);
	}
});

test('method replacement is rejected, but a callable data field stays writable', () => {
	assert.throws(() => compile(`
		class Operation { run(n: f64) { return n + 1; } }
		const op = new Operation();
		const alias = op;
		alias.run = (x: f64) => x * 3;
	`), /method/i);
	const { body } = compile(`
		class Operation { run = (n: f64) => n + 1; }
		const op = new Operation();
		const alias = op;
		alias.run = (x: f64) => x * 3;
		function invoke() { return op.run(7); }
		console.log(invoke());
	`);
	assert.ok(body('invoke').some(ins => ins.op === OP.INVOKE_METHOD));
});

test('direct targets follow construction and keep polymorphism when an override is possible', () => {
	const { body, functions } = compile(source);
	const method = name => functions.find(f => f.name.startsWith(name + '_run_')).id;
	const base = method('Base'), child = method('Child');
	const direct = name => body(name).filter(i => i.op === OP.CALL && (i.b === base || i.b === child)).map(i => i.b);
	assert.deepEqual(direct('exact'), [base, child, base]);
	assert.deepEqual(direct('same'), [base]);
	assert.deepEqual(direct('fresh'), [child]);
	const viaSuper = method('ViaSuper');
	assert.ok(body('withSuper').some(i => i.op === OP.CALL && i.b === viaSuper));
	assert.ok(functions[viaSuper].code.some(i => i.op === OP.CALL && i.b === base));
	// A closed pair of implementations carries its boolean selector
	// alongside the receiver. Neither path needs a class header lookup.
	for (const name of ['mixed', 'dispatch']) {
		assert.deepEqual(direct(name), [base, child]);
		assert.equal(body(name).filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 0);
		assert.equal(body(name).filter(i => i.op === OP.JUMP_FALSE).length, name === 'mixed' ? 2 : 1);
		assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD));
	}
	const dispatchId = functions.find(f => f.name === 'dispatch').id;
	assert.deepEqual(body('startup').filter(i => i.op === OP.CALL && i.b === dispatchId).map(i => i.c >>> 16), [2, 2]);
});

test('signatures, polls, and fatal UNBOX are enforced by checked and native executors', { timeout: 300000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable'); return;
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'typed-contracts-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	const { binary, functions, body } = compile(source);
	const publish = async bytes => {
		bytes.writeUInt32LE(crc32(bytes.subarray(16)), 12);
		await writeFile(input, bytes);
	};
	const execute = (exe, args) => {
		const run = spawnSync(exe, args, { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
		assert.ifError(run.error);
		return run;
	};
	const frame = (exe, args) => {
		const run = execute(exe, args);
		const [reply] = decodeOutput(run.stdout);
		assert.ok(reply, run.stderr);
		return reply;
	};
	await publish(binary);
	const emitIr = join(dir, 'fixed.ll');
	const { runtime } = await buildAot({ input, output, clang, emitIr, fixedShape: true }, { quiet: true });
	const ir = await readFile(emitIr, 'utf8');
	const id = functions.find(f => f.name === 'accumulate').id;
	assert.ok(!ir.includes(`@uvm_aot_fn_${id}_strict(`));
	assert.match(ir, /entry_trap_1:/);
	const capture = body('makeOffset').find(i => i.op === OP.CLOSURE).b;
	for (const name of ['makeOffset', 'makeScaled']) {
		const target = body(name).find(i => i.op === OP.CLOSURE).b;
		assert.ok(ir.includes(`define i32 @uvm_aot_scalar_adapter_${target}(`), name);
	}
	const expected = ['42 x 7 missing 12 14', 'true 1 true true false', '17 7 3 7 7 3 1 2 21', '90 6 1', '7 8', '9 31 false', '8 -3', 'ok fallback'];
	assert.deepEqual(frame(runtime, [input]).logs, expected);
	assert.deepEqual(frame(output, []).logs, expected);
	const forgedCapture = Buffer.from(binary);
	forgedCapture.writeUInt16LE(REP.BOOL, functions[capture].signature + 4);
	await publish(forgedCapture);
	assert.match(execute(runtime, [input, '--unchecked-types']).stderr, /signature mismatch/);
	const forged = Buffer.from(binary);
	forged.writeUInt16LE(REP.STRING, functions.find(f => f.name === 'twice').signature + 4);
	await publish(forged);
	assert.match(execute(runtime, [input, '--unchecked-types']).stderr, /signature mismatch/);
	const noPoll = Buffer.from(binary), poll = body('sum').find(i => i.op === OP.POLL);
	noPoll[poll.offset] = OP.JUMP;
	noPoll.writeUInt32LE(poll.pc + 1, poll.offset + 4);
	await publish(noPoll);
	assert.match(execute(runtime, [input]).stderr, /POLL/);
	// Redirect the opaque call window to the two adjacent Number arguments.
	// The second assertion must trap at PC 1, even in the fused prologue.
	const wrongArgument = Buffer.from(binary);
	const invoke = body('applyLoop').find(i => i.op === OP.INVOKE);
	assert.equal(invoke.c >>> 16, 2);
	wrongArgument.writeUInt16LE(1, invoke.offset + 4);
	await publish(wrongArgument);
	await buildAot({ input, output, clang, fixedShape: true }, { quiet: true, build: false });
	for (const reply of [frame(runtime, [input]), frame(output, [])]) {
		assert.deepEqual(reply.logs, expected.slice(0, -2));
		assert.equal(reply.failure.function, 'accumulate');
		assert.equal(reply.failure.message, 'panic: typed violation');
		assert.equal(reply.failure.pc, 1);
	}
	// A malformed async call must fail the second parameter on fresh entry.
	// AWAIT never starts, and the fatal check must not become a rejection.
	const asyncCall = compile(`
		async function checked(x: f64, ok: boolean) {
			await Promise.resolve();
			return ok ? x * 2 : -x;
		}
		async function send(pad: f64, x: f64, ok: boolean) {
			return pad + await checked(x, ok);
		}
		console.log(await send(7, 2, true));
	`);
	const send = asyncCall.body('send').find(i => i.op === OP.ASYNC_CALL);
	assert.equal(send.c >>> 16, 2);
	asyncCall.binary.writeUInt16LE(0, send.offset + 4); // pad and x are both numbers
	await publish(asyncCall.binary);
	await buildAot({ input, output, clang, fixedShape: true }, { quiet: true, build: false });
	const reference = frame(runtime, [input]);
	const native = frame(output, []);
	for (const reply of [reference, native]) {
		assert.equal(reply.failure.function, 'checked');
		assert.equal(reply.failure.message, 'panic: typed violation');
		assert.equal(reply.failure.pc, 1);
	}
	assert.equal(native.metrics.instructions, reference.metrics.instructions);
	// Legal register reuse can make the direct input of a field store or
	// the result of a cached read live at a later, real suspension.
	for (const writing of [true, false]) {
		const program = compile(`
			interface Counter { n: i32 }
			async function roll() {
				const c: Counter = { n: 0 };
				let x: i32 = 0, i: i32 = 0;
				do { ${writing ? 'x = i + 1; c.n = x;' : 'c.n = i + 1; x = c.n;'} i++; } while (i < 5);
				await 0;
				return x + 1;
			}
			const result = roll();
			console.log('queued');
			console.log(await result);
		`);
		const loop = program.body('roll');
		if (writing) {
			const store = loop.find(op => op.op === OP.FIELD_SET);
			const copy = loop[store.pc - 1];
			assert.equal(copy.op, OP.MOVE);
			assert.equal(copy.a, store.a);
			program.binary[store.offset + 1] = copy.b;
		} else {
			const load = loop.find(op => op.op === OP.FIELD_GET);
			const read = loop[loop.find(op => op.op === OP.AWAIT).pc + 1];
			assert.equal(read.op, OP.MOVE);
			program.binary.writeUInt16LE(load.a, read.offset + 2);
		}
		await publish(program.binary);
		await buildAot({ input, output, clang, fixedShape: true, emitIr }, { quiet: true, build: false });
		if (writing) assert.match(await readFile(emitIr, 'utf8'), /call ptr @uvm_aot_scalar_field_slot/);
		for (const run of [execute(runtime, [input]), execute(output, [])]) {
			assert.equal(run.status, 0, run.stderr);
			const replies = decodeOutput(run.stdout);
			assert.ok(replies.every(reply => !reply.faulted));
			assert.deepEqual(replies.flatMap(reply => reply.logs), ['queued', '6']);
		}
	}
	// Valid bytecode with a deliberately wider predicate. A Bool now reaches
	// the string-only UNBOX. The predicate no longer proves the conversion.
	const test = body('label').find(i => i.op === OP.TAG_TEST);
	const guard = body('label').find(i => i.op === OP.UNBOX);
	binary.writeUInt32LE(test.c | (1 << REP.BOOL), test.offset + 4);
	await publish(binary);
	function trap(exe, args) {
		const reply = frame(exe, args);
		assert.deepEqual(reply.logs, expected.slice(0, -1));
		assert.equal(reply.failure.message, 'panic: typed violation');
		assert.equal(reply.failure.pc, guard.pc);
		assert.equal(reply.failure.function, 'label');
	}
	trap(runtime, [input]);
	trap(runtime, [input, '--unchecked-types']);
	for (const fixedShape of [true, false]) {
		await buildAot({ input, output, clang, fixedShape }, { quiet: true, build: false });
		trap(output, fixedShape ? [] : ['--budget', '100000']);
	}
});
