// SilicTS N1 numeric rule checks. Project license not selected.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	commonType, constantOperation, constantType, convert, convertConstant, defaultType, floatingDefault,
	integerLayout, integerTransfer, isFloat, literal, machineType, mixedBitWarning, numericTypes,
	promote, refineInteger, resultType, ringLeaf, ringOperation, ringSilent, storageType, transfer,
	typedOperation, typeFact, underlyingType, usual,
} from '../compiler/numeric-rules.mjs';
import { findClang } from '../tools/aot.mjs';
import { numericCases } from './reference/numeric-cases.mjs';
import * as reference from './reference/numeric-model.mjs';

test('source spellings, target widths and promotion preserve storage identity', () => {
	assert.throws(() => storageType('number'), { code: 98017 });
	assert.equal(storageType('int'), 'i32');
	assert.equal(storageType('uint'), 'u32');
	assert.equal(storageType('usize'), 'usize');
	for (const pointer of [32, 64]) {
		for (const a of numericTypes) {
			assert.equal(promote(a), reference.promote(a));
			assert.equal(machineType(a, pointer), reference.fixed(a, pointer));
			for (const b of numericTypes) {
				assert.equal(usual(a, b, pointer), reference.usual(a, b, pointer));
				assert.equal(commonType([a, b], { pointer }), reference.common(a, b, pointer));
			}
		}
		assert.equal(usual('isize', 'int', pointer), 'isize');
		assert.equal(usual('usize', 'u64', pointer), 'u64');
		assert.equal(resultType('>>>', 'isize', 'i8', pointer), 'usize');
	}
	assert.equal(commonType(['u8', 'u8', 'u8']), 'u8');
	assert.equal(commonType(['u8', 'u8', 'uint']), 'u32');
	assert.equal(commonType(['int', 'i32']), 'i32');
	assert.equal(usual('u8', 'u8'), 'i32');
	assert.equal(usual('isize', 'u32', 32), 'u32');
	assert.equal(usual('isize', 'u32', 64), 'isize');
	assert.equal(resultType('**', 'u32', 'i32', 32, 'f32'), 'f32');
	assert.equal(resultType('**', 'f32', 'i8'), 'f32');
	assert.equal(resultType('**', 'f32', 'f32'), 'f32');
	assert.equal(resultType('**', 'i64', 'i32', 32, 'f32'), 'f32');
	assert.equal(resultType('pow', 'f32', 'i32'), 'f32');
	assert.equal(resultType('pow', 'i64', 'i32'), 'f32');
	assert.equal(resultType('pow', 'i64', 'i32', 32, 'f64'), 'f64');
	assert.equal(resultType('pow', 'f32', 'f64'), 'f64');
	assert.equal(resultType('sqrt', 'i64'), 'f32');
	for (const op of ['sin', 'cos', 'tan', 'sqrt', 'exp', 'log', 'pow', '**']) {
		const right = op === 'pow' || op === '**' ? 'i32' : undefined;
		assert.equal(resultType(op, 'f32', right), 'f32');
		assert.equal(resultType(op, 'f32', right, 32, 'f64'), 'f64');
		assert.equal(resultType(op, 'f64', right, 32, 'f32'), 'f64');
	}
	assert.equal(resultType('sqrt', 'i64', undefined, 32, 'f64'), 'f64');
	assert.equal(resultType('clz32', 'u64'), 'i32');
	assert.equal(resultType('imul', 'u32', 'u32'), 'i32');
	assert.throws(() => resultType('clz32', 'f32'), { code: 98022 });
	assert.throws(() => resultType('imul', 'i32', 'f64'), { code: 98022 });
	assert.throws(() => resultType('>>', 'u32', 'f32'), { code: 98022 });
});

const cpp = {
	i8: 'signed char', u8: 'unsigned char', i16: 'short', u16: 'unsigned short', i32: 'int',
	u32: 'unsigned', i64: 'long long', u64: 'unsigned long long', f32: 'float', f64: 'double',
};

// Compile only types. No host headers, object files, emulator or linker required.
test('C++20 independently checks 1,320 expressions per target width', t => {
	let clang;
	try {
		clang = findClang();
	} catch (err) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw err;
		return t.skip(err.message);
	}
	for (const pointer of [32, 64]) {
		const type = k => cpp[machineType(k, pointer)];
		const lines = [];
		for (const a of numericTypes) for (const b of numericTypes) {
			const ints = !isFloat(a) && !isFloat(b);
			const ops = ['+', '-', '*', '/'];
			if (ints) ops.push('%', '&', '|', '^', '<<', '>>');
			for (const op of [...ops, ':']) {
				const value = (op === ':' ? 'true ? ' : '') + '(' + type(a) + ')1 ' + op + ' (' + type(b) + ')1';
				const expected = op === ':' ? commonType([a, b], { pointer }) : resultType(op, a, b, pointer);
				lines.push('static_assert(__is_same(decltype(' + value + '), ' + type(expected) + '));');
			}
		}
		assert.equal(lines.length, 1320);
		lines.unshift('static_assert(sizeof(void*) == ' + pointer / 8 + ' && sizeof(int) == 4 && sizeof(long long) == 8);');
		execFileSync(clang, ['-target', pointer === 32 ? 'i386-none-elf' : 'x86_64-none-elf',
			'-x', 'c++', '-std=c++20', '-fsyntax-only', '-'], { input: lines.join('\n'), windowsHide: true });
	}
});

const fold = (op, a, b) => constantOperation(op, literal(a), b && literal(b));

test('literal families, exact untyped operations and default kinds', () => {
	for (const [token, kind] of [
		['-2_147_483_648', 'i32'], ['2147483648', 'i64'], ['0xdead_beef', 'u32'], ['-0x80000000', 'i32'],
		['0o400', 'i32'], ['0b1010', 'i32'], ['9223372036854775808', undefined], ['0xffffffffffffffff', 'u64'],
		['0x10000000000000000', undefined], ['1e3', 'f32'], ['2.0', 'f32'], ['Infinity', 'f32'], ['NaN', 'f32'],
	]) assert.equal(defaultType(literal(token)), kind, token);
	assert.equal(literal('Math.PI').value, Math.PI);
	assert.equal(underlyingType([literal('-1'), literal('4294967295')]), 'i64');
	assert.equal(underlyingType([literal('0'), literal('4294967295')]), 'u32');
	assert.equal(underlyingType([literal('9007199254740993'), literal('9223372036854775808')]), 'u64');
	assert.equal(underlyingType([literal('0.5'), literal('1')]), 'f32');
	assert.equal(underlyingType([fold('/', '7', '2')]), 'i32');
	assert.throws(() => underlyingType([literal('-1'), literal('9223372036854775808')]), { code: 98018 });
	assert.equal(fold('+', '0xFFFFFFFF', '1').value, 4294967296n);
	assert.equal(fold('-', '0', '0x80000000').family, 'bits');
	assert.equal(fold('/', '-10', '4').value, -2n);
	assert.equal(fold('%', '-10', '4').value, -2n);
	assert.equal(fold('/', '1', '3').warning, 98114);
	assert.equal(fold('/', '1.0', '0').value, Infinity);
	assert.equal(fold('**', '2', '256').value, 1n << 256n);
	assert.equal(fold('**', '2', '-1'), undefined);
	assert.equal(fold('**', '2.0', '1'), undefined);
	for (const kind of ['f32', 'f64']) {
		const a = { kind, value: 1.125 }, b = { kind, value: 2.25 };
		for (const op of ['**', 'pow', 'sin', 'cos', 'tan', 'log', 'exp']) {
			assert.equal(typedOperation(op, a, b), undefined);
		}
	}
	assert.equal(fold('~', '0x80000000').value, 0x7fffffffn);
	assert.equal(fold('<<', '1', '31').value, -2147483648n);
	assert.equal(fold('>>', '-9', '33').value, -5n);
	assert.equal(fold('>>>', '-2', '1').value, 2147483647n);
	assert.equal(fold('<<', '1', '-1').warning, 98116);
	assert.throws(() => fold('<<', '1.0', '3'), { code: 98022 });
	assert.throws(() => fold('**', '3', '256'), { code: 98018 });
	assert.throws(() => fold('**', '2', '9007199254740993'), { code: 98018 });
	for (const op of ['/', '%']) assert.throws(() => fold(op, '1', '0'), { code: 98025 });
});

test('contextual constants and warnings keep one rounding at the destination', () => {
	const huge = literal('18446744073709551615');
	assert.equal(constantType(huge, 'u64'), 'u64');
	assert.throws(() => constantType(huge, 'i64'), { code: 98018 });
	assert.equal(constantType(literal('3000000000'), 'i32'), 'i64');
	const f = literal('0.1');
	assert.equal(constantType(f, 'f32'), 'f32');
	assert.equal(constantType(literal('2'), 'f32', { op: '**' }), 'f32');
	assert.equal(constantType(literal('2'), 'f32', { op: '<' }), 'i32');
	assert.equal(constantType(f, 'int'), 'f32');
	assert.equal(constantType(f, 'int', { destination: 'f64' }), 'f64');
	assert.equal(constantType(f, 'f64'), 'f64');
	assert.equal(constantType(f, 'int', { destination: 'f32' }), 'f32');
	assert.equal(constantType(f, 'int', { destination: 'f32', operands: ['i64'] }), 'f32');
	assert.equal(floatingDefault('f32', ['usize'], 64), 'f32');
	assert.equal(commonType([f, 'f32', literal('1')]), 'f32');
	assert.equal(commonType(['f64', 'f32']), 'f64');
	for (const op of ['?:', '??', '||', '&&']) {
		assert.equal(commonType([f, literal('1')], { op, destination: 'f32' }), 'f32');
	}
	for (const op of ['min', 'max']) {
		assert.equal(commonType([literal('256'), literal('1')], { op, destination: 'u8' }), 'i32');
	}
	assert.deepEqual(convertConstant(literal('300'), 'u8'), { kind: 'u8', value: 44n, warning: 98102 });
	assert.deepEqual(convertConstant(literal('300.2'), 'u8'), { kind: 'u8', value: 255n, warning: 98106 });
	assert.deepEqual(convertConstant(literal('2.0'), 'int'), { kind: 'i32', value: 2n });
	assert.deepEqual(convertConstant(fold('<<', '1', '31'), 'u32'), { kind: 'u32', value: 1n << 31n });
	assert.deepEqual(convertConstant(fold('~', '0'), 'u32'), { kind: 'u32', value: 0xffffffffn });
	assert.equal(convertConstant(fold('~', '0'), 'u64').warning, 98102);
	assert.equal(convertConstant(huge, 'f64').warning, 98108);
	assert.equal(convertConstant(literal('1e50'), 'f32').warning, 98110);
	assert.equal(convertConstant(literal('1e-99'), 'f32').warning, 98110);
	assert.equal(convertConstant(literal('-0.0'), 'f32').value, -0);
	const middle = '1.000000059604644775390625';
	const justAbove = literal(middle + '0'.repeat(180) + '1');
	assert.equal(convertConstant(literal(middle), 'f32').value, 1);
	assert.equal(convertConstant(justAbove, 'f32').value, 1 + 2 ** -23);
	assert.equal(convertConstant(constantOperation('+', justAbove, literal('0')), 'f32').value, 1);
	assert.equal(convertConstant(literal('9223372586610589697'), 'f32').value, 2 ** 63 + 2 ** 40);
	assert.equal(convertConstant(literal('7.006492321624086e-46'), 'f32').value, 2 ** -149);
	assert.equal(convertConstant(literal('-7.006492321624085e-46'), 'f32').value, -0);
});

test('numeric values agree with the independent model at both pointer widths', () => {
	const ops = new Set(['+', '-', '*', '/', '%', 'Math.imul', 'Math.clz32', '<<', '>>', '>>>', '&', '|', '^', '~', '<', '<=', '>', '>=',
		'===', '!==', 'Math.min', 'Math.max', 'Math.sign', 'Math.abs', 'Math.round', 'Math.floor', 'Math.ceil', 'Math.trunc']);
	for (const row of numericCases({ full: true })) {
		const { a, b, op, pointer, to } = row;
		if (!ops.has(op) && (!to || !reference.conversions.includes(op) || op === 'parse')) continue;
		const expected = reference.evaluate(row);
		const run = () => to ? convert(a, to, pointer, op) : typedOperation(op.replace(/^Math\./, ''), a, b, pointer);
		if (expected.error) assert.throws(run, expected.error === 'division by zero' ? { code: 98025 } : RangeError);
		else assert.deepEqual(run(), expected.kind === 'undefined' ? undefined : expected);
	}
});

function parseFact(fact) {
	if (!fact) return;
	const parse = isFloat(fact.kind) ? Number : BigInt;
	const result = { ...fact, lo: parse(fact.lo), hi: parse(fact.hi) };
	if (fact.factor) result.factor = BigInt(fact.factor);
	return result;
}

test('range transfer matches the shared AOT fixture', () => {
	const rows = JSON.parse(readFileSync(new URL('./fixtures/numeric-ranges.json', import.meta.url), 'utf8'));
	for (const row of rows) {
		const got = transfer({ ...row, a: parseFact(row.a), b: parseFact(row.b) });
		for (const [key, value] of Object.entries(parseFact(row.expected))) assert.equal(got[key], value, row.op + '.' + key);
	}
});

// Exhaust all intervals of a four-bit machine. Its power-of-two width uses
// the same count mask as a real target, with counts reaching seven widths.
const I = integerLayout(4, true), U = integerLayout(4, false);
const wrap = (v, type) => Number((type.signed ? BigInt.asIntN : BigInt.asUintN)(type.width, BigInt(v)));
function intervals(lo, hi) {
	const result = [];
	for (let i = Number(lo); i <= hi; i++) for (let j = i; j <= hi; j++) result.push({ lo: BigInt(i), hi: BigInt(j) });
	return result;
}
const all = k => intervals(k.lo, k.hi);
const covers = (fact, value) => fact && fact.lo <= value && value <= fact.hi;
const check = (fact, value) => assert.ok(covers(fact, value), 'bound omitted ' + value);

test('integer intervals cover every small-width arithmetic result, including divisors spanning zero', () => {
	const ops = {
		'+': (x, y) => x + y, '-': (x, y) => x - y, '*': (x, y) => x * y, '/': (x, y) => Math.trunc(x / y),
		'%': (x, y) => x % y, '&': (x, y) => x & y, '|': (x, y) => x | y, '^': (x, y) => x ^ y,
		min: Math.min, max: Math.max,
	};
	for (const k of [I, U]) {
		const ranges = all(k);
		for (const [op, f] of Object.entries(ops)) for (const a of ranges) for (const b of ranges) {
			const r = integerTransfer(op, a, b, k);
			const lo = Number(r.lo), hi = Number(r.hi);
			for (let x = Number(a.lo); x <= Number(a.hi); x++) for (let y = Number(b.lo); y <= Number(b.hi); y++) {
				if (!y && (op === '/' || op === '%')) continue;
				const actual = ((f(x, y) - Number(k.lo)) & 15) + Number(k.lo);
				if (actual < lo || actual > hi) assert.fail(op + ' omitted ' + actual);
			}
		}
	}
	const quotient = integerTransfer('/', { lo: -24n, hi: 24n, factor: 12n }, { lo: -3n, hi: -3n }, integerLayout(32, true));
	assert.deepEqual(quotient, { lo: -8n, hi: 8n, factor: 4n });
	assert.deepEqual(integerTransfer('<<', { lo: 1n, hi: 2n }, { lo: 3n, hi: 5n }, integerLayout(32, true)),
		{ lo: 8n, hi: 64n, factor: 8n });
});

test('all shift intervals including negative and out-of-width counts', () => {
	const counts = intervals(-1, 31);
	for (const k of [I, U]) for (const op of ['<<', '>>', '>>>']) {
		for (const a of all(k)) for (const b of counts) {
			const r = integerTransfer(op, a, b, op === '>>>' ? U : k);
			const lo = Number(r.lo), hi = Number(r.hi);
			for (let x = Number(a.lo); x <= Number(a.hi); x++) for (let c = Number(b.lo); c <= Number(b.hi); c++) {
				const s = c & 3;
				const actual = op === '>>>' ? (x & 15) >> s : op === '>>' ? x >> s
					: ((x << s) - Number(k.lo) & 15) + Number(k.lo);
				if (actual < lo || actual > hi) assert.fail(op + ' omitted ' + actual);
			}
		}
	}
});

test('branch inversion preserves every satisfying small-width input, including wrapped sums and abs(MIN)', () => {
	const forms = {
		'+': (x, c) => x + c, '-': (x, c) => x - c, neg: x => -x, abs: Math.abs, x: x => x,
	};
	const predicates = {
		'<': (x, y) => x < y, '<=': (x, y) => x <= y, '>': (x, y) => x > y,
		'>=': (x, y) => x >= y, '===': (x, y) => x === y, '!==': (x, y) => x !== y,
	};
	for (const k of [I, U]) for (const [form, f] of Object.entries(forms)) {
		for (const c of form === '+' || form === '-' ? [-3, 1, 5] : [0]) {
			for (const a of all(k)) for (const [op, test] of Object.entries(predicates)) {
				for (let t = -9; t <= 16; t++) {
					const fact = refineInteger(a, k, form, BigInt(c), op, BigInt(t));
					for (let x = Number(a.lo); x <= Number(a.hi); x++) {
						const actual = ((f(x, c) - Number(k.lo)) & 15) + Number(k.lo);
						if (test(actual, t) && !covers(fact, x)) assert.fail(form + ' omitted ' + x);
					}
				}
			}
		}
	}
	const signed = typeFact('i32');
	assert.deepEqual(refineInteger(signed, integerLayout(32, false), '+', 0n, '>', 0n), signed);
	assert.equal(refineInteger(typeFact('u8'), integerLayout(32, true), '+', 1n, '<=', 255n).hi, 254n);
	assert.equal(refineInteger(signed, integerLayout(32, true), '+', 1n, '<=', 255n).hi, 2147483647n);
	const a = { kind: 'i32', lo: -1n, hi: -1n }, b = { kind: 'u32', lo: 3n, hi: 3n };
	check(transfer({ op: 'min', a, b }), 4294967295n);
	check(transfer({ op: 'max', a, b }), 3n);
});

test('mixed signs warn exactly when high unsigned bits can change', () => {
	const ops = { '&': (x, y) => x & y, '|': (x, y) => x | y, '^': (x, y) => x ^ y };
	for (const width of [4, 8]) for (const [op, f] of Object.entries(ops)) {
		const k = integerLayout(width, false);
		let changed = false;
		for (let x = 0; x <= k.hi; x++) for (let y = -8; y < 0; y++) {
			const actual = wrap(f(x, wrap(y, k)), k);
			assert.equal(actual & 15, f(x, y) & 15);
			changed ||= actual >> 4 !== x >> 4;
		}
		assert.equal(mixedBitWarning(op, width, 4, -8n), changed);
		assert.equal(mixedBitWarning(op, width, 4, 0n), false);
	}
});

test('ring proof respects every intermediate width and the unsigned complement rule', () => {
	const ops = {
		'+': (x, y) => x + y, '-': (x, y) => x - y, '*': (x, y) => x * y,
		'&': (x, y) => x & y, '|': (x, y) => x | y, '^': (x, y) => x ^ y,
	};
	// Try both signed and unsigned intermediate values. Compare an outer
	// subtraction against the unwrapped mathematical result when proven.
	for (const [op, f] of Object.entries(ops)) for (const k of [I, U]) for (const d of [I, U, integerLayout(2, false)]) {
		for (let x = -8; x <= 15; x++) for (let y = -8; y <= 15; y++) {
			const first = ringOperation(op, ringLeaf(BigInt(x)), ringLeaf(BigInt(y)), 4);
			for (let z = -8; z <= 15; z++) {
				const proof = ringOperation('-', first, ringLeaf(BigInt(z)), 4);
				const exact = Number(BigInt(f(x, y)) - BigInt(z));
				if (ringSilent(proof, d)) {
					assert.equal(wrap(wrap(f(wrap(x, k), wrap(y, k)), k) - z, d), exact);
				}
			}
		}
	}
	for (const k of [I, U]) for (const width of [2, 4, 8]) {
		const d = integerLayout(width, false);
		const proof = ringOperation('~', ringLeaf(0n, 3n), undefined, 4);
		assert.equal(ringSilent(proof, d), width <= 4);
		if (ringSilent(proof, d)) for (let x = 0; x <= 3; x++) assert.equal(wrap(wrap(~x, k), d), wrap(~x, d));
	}
	let word = ringLeaf(0n, 255n);
	for (const count of [8n, 16n, 24n]) {
		const part = ringOperation('<<', ringLeaf(0n, 255n), ringLeaf(count), 32);
		word = ringOperation('|', word, part, 32);
	}
	assert.equal(ringSilent(word, integerLayout(32, false)), true);
	assert.equal(ringSilent(word, integerLayout(64, false)), false);
	assert.equal(ringOperation('<<', ringLeaf(1n), ringLeaf(0n, 3n), 4), undefined);
});

const floatValues = [NaN, -Infinity, -1e308, -7, -2.5, -1, -0.5, -0, 0, 0.5, 1, 2.5, 7, 1e308, Infinity];
const float = (lo, hi = lo, mayNaN = false) => ({ kind: 'f64', lo, hi, mayNaN });
const has = (fact, value) => Number.isNaN(value) ? fact.mayNaN : covers(fact, value);

test('floating facts include both zeros, infinities, input NaNs and NaNs introduced by the operation', () => {
	const facts = [];
	for (let i = 1; i < floatValues.length; i++) for (let j = i; j < floatValues.length; j++) {
		for (const mayNaN of [false, true]) {
			const fact = float(floatValues[i], floatValues[j], mayNaN);
			facts.push({ fact, inputs: floatValues.filter(v => has(fact, v)) });
		}
	}
	const binary = {
		'+': (x, y) => x + y, '-': (x, y) => x - y, '*': (x, y) => x * y, '/': (x, y) => x / y,
		'%': (x, y) => x % y, min: Math.min, max: Math.max, '**': Math.pow,
	};
	for (const [op, f] of Object.entries(binary)) for (const { fact: a, inputs: left } of facts) {
		for (const { fact: b, inputs: right } of facts) {
			const fact = transfer({ op, a, b });
			for (const x of left) for (const y of right) {
				if (!has(fact, f(x, y))) assert.fail(op + ' omitted result of ' + x + ' and ' + y);
			}
		}
	}
	for (const op of ['sin', 'cos', 'tan', 'log', 'sqrt', 'exp', 'abs', 'sign', 'floor', 'round', 'trunc', 'ceil']) {
		for (const { fact: a, inputs } of facts) {
			const fact = transfer({ op, a });
			for (const x of inputs) if (!has(fact, Math[op](x))) assert.fail(op + ' omitted result of ' + x);
		}
	}
});

test('floating intervals round outwards even below the smallest subnormal', () => {
	for (const [kind, quantum, epsilon] of [['f32', 2 ** -149, 2 ** -23], ['f64', Number.MIN_VALUE, Number.EPSILON]]) {
		const point = x => ({ kind, lo: x, hi: x });
		for (const [op, x, y, lo, hi] of [
			['+', 1, epsilon / 2, 1, 1 + epsilon], ['-', -1, epsilon / 2, -1 - epsilon, -1],
			['*', -quantum, 0.5, -quantum, -0], ['/', quantum, 2, 0, quantum], ['/', 1, -2, -0.5, -0.5],
		]) {
			const result = transfer({ op, a: point(x), b: point(y) });
			assert.equal(result.lo, lo);
			assert.equal(result.hi, hi);
		}
	}
});

// Negative controls: remove one condition at a time from the same inputs.
// Each witness must falsify the relaxed proof and satisfy the guarded rule.
test('concrete counterexamples reject weakening each proof', () => {
	const one = { lo: 1n, hi: 1n }, four = { lo: 4n, hi: 4n };
	check(integerTransfer('>>', one, four, I), 1n);
	const unmasked = integerTransfer('>>', one, four, { ...I, width: 8 });
	assert.throws(() => check(unmasked, 1n), assert.AssertionError);

	const x = { lo: 0n, hi: 7n };
	check(refineInteger(x, I, '+', 1n, '<=', 2n), 7n);
	const unchecked = refineInteger(x, integerLayout(8, true), '+', 1n, '<=', 2n);
	assert.throws(() => check(unchecked, 7n), assert.AssertionError);

	const high = wrap(0 | -1, integerLayout(8, false)) >> 4;
	const warning = mixedBitWarning('|', 8, 4, -1n);
	assert.equal(warning, high !== 0);
	assert.throws(() => assert.equal(mixedBitWarning('|', 4, 4, -1n), high !== 0), assert.AssertionError);

	const complement = ringOperation('~', ringLeaf(0n), undefined, 4);
	const wide = integerLayout(8, false);
	const consistent = wrap(wrap(~0, U), wide) === wrap(~0, wide);
	assert.equal(ringSilent(complement, wide), consistent);
	assert.throws(() => assert.equal(ringSilent({ ...complement, width: Infinity }, wide), consistent), assert.AssertionError);

	for (const [op, x, y] of [['+', Infinity, -Infinity], ['-', Infinity, Infinity], ['*', 0, Infinity],
		['/', 0, 0], ['/', Infinity, Infinity], ['%', Infinity, 2], ['%', 1, 0]]) {
		const fact = transfer({ op, a: float(x), b: float(y) });
		assert.ok(has(fact, NaN));
		assert.throws(() => assert.ok(has({ ...fact, mayNaN: false }, NaN)), assert.AssertionError);
	}
});
