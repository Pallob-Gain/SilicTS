// SilicTS UVM40 boundary and direct-call lowering. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { OP } from '../compiler/bytecode.mjs';
import { VALUE } from '../compiler/library.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { REP, markBoundaries } from '../compiler/types.mjs';
import { compile, source } from './typed-boundary-programs.mjs';

// Every call stays a call, so its target and its arguments can be read.
const compileCalls = program => compile(program, undefined, { expandCalls: false });

function rejectsLegacy(program) {
	assert.throws(() => compile(program, 37), new RegExp(`Package version must be ${CURRENT_PACKAGE_VERSION}`));
}

function binary64(i, op) {
	return i.op === OP.PRIMITIVE && (i.c & 0xffff) === (op << 8);
}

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
	const calls = compileCalls(source), mark = calls.functions.findIndex(f => f.name === 'mark');
	for (const loop of ['copyLoop', 'beforeMutation']) {
		assert.equal(calls.body(loop).filter(i => i.op === OP.CALL && i.b === mark && (i.c >>> 16) === 1).length, 2);
		assert.ok(!body(loop).some(i => i.op === OP.CALL));
		assert.equal(body(loop).filter(i => i.op === OP.CELL_SET).length, 2);
	}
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
	// The mixed join must remain dynamic. The text and the result of the call
	// go straight into it, so neither needs a BOX.
	assert.equal(result('mixed'), REP.DYN);
	assert.equal(body('mixed').filter(i => i.op === OP.BOX).length, 0);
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

test('mutable, early and hoisted captures retain their shared cells', () => {
	const { binary, functions, body } = compile(`
		function mutable() { let n = 0; const callback = () => ++n; n++; return callback; }
		function delayed(input: int) { const callback = () => n; const n = input; return callback; }
		function nested(input: int) { const n = input; return () => () => n; }
		function hoisted(input: int) { const n = input; function get() { return n; } return get; }
		function mixed(n: int | bigint) { const snapshot = n; return () => snapshot; }
		const m = mutable(), d = delayed(4), n = nested(5), r = n(), h = hoisted(7), u = mixed(8);
		console.log(m(), d(), r(), h(), u());
	`);
	for (const name of ['mutable', 'delayed', 'hoisted']) {
		const code = body(name), closure = code.find(i => i.op === OP.CLOSURE);
		assert.ok(code.some(i => i.op === OP.CELL), name);
		assert.equal(closure.c >>> 16, 1, name);
		const target = functions[closure.b];
		assert.equal(binary.readUInt16LE(target.signature + 4), REP.DYN, name);
		assert.ok(target.code.some(i => i.op === OP.CELL_GET), name);
	}
	// A constant that is assigned before its closure exists is passed as a value.
	for (const name of ['nested', 'mixed']) assert.ok(!body(name).some(i => i.op === OP.CELL), name);
});

test('async functions claim the types of their direct calls and check the input of other calls', () => {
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
	// Every caller of twice is known, exactly as for an ordinary function.
	assert.ok(!body('twice').some(i => i.op === OP.UNBOX));
	const signature = functions.find(f => f.name === 'twice').signature;
	assert.deepEqual([0, 1].map(i => binary.readUInt16LE(signature + 4 + i * 2)), [REP.NUMBER, REP.BOOL]);
	const method = functions.find(f => f.name.startsWith('Scale_apply_'));
	assert.equal(method.code[0].op, OP.UNBOX);
	assert.equal(method.code[0].b, 1); // the receiver occupies slot 0
	assert.equal(binary.readUInt16LE(method.signature + 6), REP.DYN);
	// The field of the instance is read in place with its stored type.
	assert.deepEqual(method.code.filter(i => i.op === OP.FIELD_GET).map(i => i.c >>> 16), [10]);
	assert.ok(!method.code.some(i => i.op === OP.VALUE_OP && i.b === VALUE.GET));
	const callback = functions.find(f => f.name.startsWith('callback_') && f.code[0].op === OP.UNBOX &&
		f.code[0].b === 1 && f.code.some(i => i.op === OP.AWAIT));
	assert.ok(callback, 'the captured offset precedes the numeric callback parameter');
	const read = body('read');
	const pc = read.findIndex(i => i.op === OP.SEQ_GET && read[i.pc + 1]?.op === OP.UNBOX);
	assert.ok(pc > 0);
	assert.equal(read[pc + 1].a, read[pc].a);
	assert.equal(read[pc + 1].c, REP.NUMBER);
	// Its only literal proves the field, also after the await.
	assert.deepEqual(read.filter(i => i.op === OP.FIELD_GET).map(i => i.c >>> 16), [10]);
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
		// A sum of constants would be a literal.
		let one = 0;
		one++;
		function computed(n = one + 2) { return n * 2; }
		function rest(n = 3, ...xs: f64[]) { return n + xs.length; }
		function unpack(n = 2, { value }: { value: f64 }) { return n + value; }
		function* steps(n = 3): Generator<f64, void, undefined> { yield n; }
		console.log(await new Scale().apply(3), adjust(), adjust(0, false), adjust(undefined, false), mixed(), optional());
		console.log(nullable(null), computed(), rest(), unpack(undefined, { value: 3 }), steps().next().value);
	`;
	const { body, functions } = compile(program);
	const method = functions.find(f => f.name.startsWith('Scale_apply_')).code;
	assert.deepEqual([method[0].op, method[0].b, method[0].c], [OP.UNBOX, 1, REP.NUMBER]);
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
	const program = `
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
	`;
	for (const [{ body, functions }, others] of [[compile(program), 0], [compileCalls(program), 1]]) {
		const twice = functions.find(f => f.name === 'twice');
		const code = body('hot');
		assert.equal(code.filter(ins => ins.op === OP.CALL && ins.b === twice.id).length, 1);
		assert.equal(code.filter(ins => binary64(ins, MACHINE_OP.ADD) && ins.b === (ins.c >>> 16)).length, 2);
		// The program itself contains the body of next.
		assert.equal(code.filter(ins => ins.op === OP.INVOKE || ins.op === OP.CALL && ins.b !== twice.id).length, others);
		assert.equal(code.filter(ins => ins.op === OP.CELL_SET).length, 1 - others);
	}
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
	const { body, functions } = compileCalls(source);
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
