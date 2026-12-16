// SilicTS N1 independent numeric oracles. Project license not yet selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
	asBits, common, convert, evaluate, format, fromBits, integerBounds, kinds, promote, usual,
} from './reference/numeric-model.mjs';
import { numericCases, sourceForms } from './reference/numeric-cases.mjs';
import { compareCxx, resultBits } from './reference/numeric-cxx.mjs';

const typed = (kind, value) => ({ kind, value });
const op = (operator, a, b) => evaluate({ op: operator, a, b });

test('usual conversions, common types and target-width spellings', () => {
	assert.equal(promote('u16'), 'i32');
	assert.equal(usual('u8', 'u8'), 'i32');
	assert.equal(common('u8', 'u8'), 'u8');
	assert.equal(usual('uint', 'int'), 'u32');
	assert.equal(usual('i64', 'f32'), 'f32');
	assert.equal(usual('isize', 'u32', 32), 'u32');
	assert.equal(usual('isize', 'u32', 64), 'isize');
	assert.equal(usual('usize', 'i64', 32), 'i64');
	assert.equal(usual('usize', 'i64', 64), 'usize');
	for (const pointer of [32, 64]) for (const a of kinds) for (const b of kinds) {
		assert.equal(usual(a, b, pointer), usual(b, a, pointer));
		assert.equal(common(a, b, pointer), common(b, a, pointer));
	}
});

test('integer arithmetic wraps at result width, then at the storage boundary', () => {
	const u8 = x => typed('u8', x);
	assert.deepEqual(op('+', u8(255n), u8(1n)), typed('i32', 256n));
	assert.deepEqual(op('+=', u8(255n), u8(1n)), u8(0n));
	assert.deepEqual(op('post++', u8(255n)), { ...u8(255n), stored: u8(0n) });
	assert.deepEqual(op('>>>', typed('isize', -1n), u8(32n)), typed('usize', 4294967295n));
	assert.deepEqual(op('>>', typed('i32', -7n), typed('i8', -31n)), typed('i32', -4n));
	assert.deepEqual(op('~', typed('f32', 0)), { error: '98022' });
	for (const kind of ['i32', 'i64']) {
		const min = typed(kind, integerBounds(kind).min);
		assert.deepEqual(op('/', min, typed(kind, -1n)), min);
		assert.deepEqual(op('%', min, typed(kind, -1n)), typed(kind, 0n));
		for (const operator of ['/', '%', '/=', '%=']) assert.deepEqual(op(operator, min, u8(0n)), { error: 'division by zero' });
	}
});

test('exact math comparisons and signed zero survive mixed kinds and NaN', () => {
	const large = typed('u64', 9007199254740993n), rounded = typed('f64', 2 ** 53);
	assert.equal(op('>', large, rounded).value, true);
	assert.equal(op('===', large, rounded).value, false);
	assert.equal(op('<', typed('i32', -1n), typed('u32', 1n)).value, true);
	const nan = typed('f32', NaN);
	for (const operator of ['<', '>', '<=', '>=', '==', '===']) assert.equal(op(operator, nan, nan).value, false);
	assert.equal(op('sameValueZero', nan, nan).value, true);
	assert.equal(op('truthy', nan).value, false);
	assert.equal(op('Math.round', typed('f32', -0.5)).value, -0);
	assert.equal(op('Math.min', typed('f32', -0), typed('u32', 0n)).value, -0);
	assert.equal(op('Math.max', typed('f32', -0), typed('u32', 0n)).value, 0);
	assert.equal(resultBits(op('/', typed('f64', -1), typed('f32', 0))), 'f64:18442240474082181120');
	assert.equal(resultBits(typed('f32', fromBits('f32', 0x7fc01234n))), 'f32:NaN');
});

test('binary rounding uses the exact integer or decimal, including subnormal ties', () => {
	const wide = 9223372586610589697n;
	assert.equal(asBits(convert(typed('u64', wide), 'f32')), 0x5f000001n);
	assert.equal(asBits(typed('f32', Math.fround(Number(wide)))), 0x5f000000n);
	const text = '1.00000005960464477539062500000001';
	assert.equal(asBits(convert(typed('string', text), 'f32', 32, 'checked')), 0x3f800001n);
	assert.equal(asBits(typed('f32', Math.fround(Number(text)))), 0x3f800000n);
	assert.equal(convert(typed('f64', -(2 ** -150)), 'f32').value, -0);
	assert.equal(convert(typed('f64', 3 * 2 ** -150), 'f32').value, 2 ** -148);
	assert.equal(op('Math.sqrt', typed('f64', Number.MIN_VALUE)).value, 2 ** -537);
	assert.equal(op('Math.sqrt', typed('f32', -0)).value, -0);
	assert.equal(op('%', typed('f32', -4), typed('f32', 2)).value, -0);
	assert.equal(format(typed('f32', Math.fround(0.1))), '0.1');
	assert.equal(format(typed('f32', Math.fround(1e-6))), '0.000001');
});

test('real math with integer inputs defaults to f32 at both pointer widths and respects explicit f64', () => {
	for (const pointer of [32, 64]) {
		const root = { op: 'Math.sqrt', a: typed('usize', 3n), pointer };
		assert.deepEqual(evaluate(root), typed('f32', Math.fround(Math.sqrt(3))));
		assert.deepEqual(evaluate({ ...root, to: 'f32' }), evaluate(root));
		assert.deepEqual(evaluate({ ...root, to: 'f64' }), typed('f64', Math.sqrt(3)));
	}
	const wide = typed('u64', 9223372586610589697n);
	for (const operator of ['**', 'Math.pow']) {
		const power = { op: operator, a: wide, b: typed('i32', 1n) };
		assert.equal(resultBits(evaluate(power)), 'f32:' + 0x5f000001);
		assert.deepEqual(evaluate({ ...power, to: 'f64' }), typed('f64', Number(wide.value)));
		for (const to of ['f32', 'f64']) {
			const { literal, packed } = sourceForms({ ...power, to });
			for (const probe of [literal, packed]) assert.ok(probe.source.startsWith('const actual: ' + to + ' = '));
		}
		for (const kind of ['f32', 'f64']) {
			const real = typed(kind, 2), integer = typed('i64', 3n);
			assert.deepEqual(op(operator, real, integer), typed(kind, 8));
			assert.deepEqual(op(operator, integer, real), typed(kind, 9));
			const to = kind === 'f32' ? 'f64' : 'f32';
			assert.deepEqual(evaluate({ op: operator, a: real, b: integer, to }), typed('f64', 8));
		}
		assert.deepEqual(op(operator, typed('f32', 2), typed('f64', 3)), typed('f64', 8));
	}
});

test('a double destination keeps real results that would round away in single precision', () => {
	const input = { op: 'Math.sqrt', a: typed('f32', 3) };
	assert.deepEqual(evaluate(input), typed('f32', Math.fround(Math.sqrt(3))));
	assert.deepEqual(evaluate({ ...input, to: 'f64' }), typed('f64', Math.sqrt(3)));
	for (const op of ['**', 'Math.pow']) {
		const power = { op, a: typed('f32', 4097), b: typed('f32', 2) };
		assert.deepEqual(evaluate(power), typed('f32', 16785408));
		assert.deepEqual(evaluate({ ...power, to: 'f64' }), typed('f64', 16785409));
	}
});

test('implicit, checked, wrapping, saturating and truncating casts remain distinct', () => {
	const cast = (x, mode) => convert(typed('f64', x), 'u8', 32, mode);
	assert.deepEqual(cast(300.2, 'implicit'), typed('u8', 255n));
	assert.deepEqual(cast(300.2, 'wrap'), typed('u8', 44n));
	assert.deepEqual(cast(300.2, 'trunc'), { error: 'conversion' });
	assert.deepEqual(cast(255.5, 'trunc'), typed('u8', 255n));
	assert.deepEqual(cast(255.5, 'checked'), { error: 'conversion' });
	assert.deepEqual(cast(-0.5, 'tryFrom'), typed('undefined', undefined));
	assert.deepEqual(cast(-0, 'tryFrom'), typed('u8', 0n));
	assert.deepEqual(cast(NaN, 'saturate'), typed('u8', 0n));
	assert.deepEqual(cast(-Infinity, 'wrap'), typed('u8', 0n));
	assert.deepEqual(convert(typed('bigint', (1n << 128n) + 5n), 'i64', 32, 'wrap'), typed('i64', 5n));
	assert.deepEqual(convert(typed('string', '-0xff'), 'i8', 32, 'checked'), { error: 'conversion' });
	assert.deepEqual(convert(typed('string', 'zz'), 'i16', 32, 'parse', 36), typed('i16', 1295n));
});

// Independently check shared range fixtures against concrete operands. The
// compiler and AOT test the transfer functions on the same JSON data.
function samples(fact) {
	if (!fact) return [undefined];
	const floating = fact.kind.startsWith('f');
	const parse = floating ? Number : BigInt;
	const lo = parse(fact.lo), hi = parse(fact.hi);
	const values = new Set([lo, hi]);
	for (const x of [-1, 0, 1]) if (x >= lo && x <= hi) values.add(parse(x));
	if (fact.mayNaN) values.add(NaN);
	return [...values].filter(x => !fact.factor || x % BigInt(fact.factor) === 0n).map(x => typed(fact.kind, x));
}

test('shared range vectors enclose endpoints, zero, NaN and overflow cases', () => {
	const rows = JSON.parse(readFileSync(new URL('./fixtures/numeric-ranges.json', import.meta.url), 'utf8'));
	for (const row of rows) {
		const { expected } = row;
		const parse = expected.kind.startsWith('f') ? Number : BigInt;
		let checked = 0;
		for (const a of samples(row.a)) for (const b of samples(row.b)) {
			const answer = evaluate({ ...row, a, b });
			if (answer.error) continue; // A trap has no normal successor.
			assert.equal(answer.kind, expected.kind);
			const x = answer.value;
			if (Number.isNaN(x)) assert.equal(expected.mayNaN, true);
			else assert.ok(x >= parse(expected.lo) && x <= parse(expected.hi), JSON.stringify(row));
			if (expected.integral) assert.ok(Number.isInteger(x));
			if (expected.single) assert.equal(Math.fround(x), x);
			if (expected.factor) assert.equal(x % BigInt(expected.factor), 0n);
			checked++;
		}
		assert.ok(checked > 0, JSON.stringify(row));
	}
});

test('typed literal and PackedArray probes isolate each expected trap', () => {
	for (const item of numericCases()) {
		const { literal, packed } = sourceForms(item);
		assert.ok(!literal.source.includes('PackedArray'));
		if (item.a.kind !== 'string') assert.ok(packed.source.includes('PackedArray'));
		if (!evaluate(item).error) continue;
		for (const { source, line, column } of [literal, packed]) {
			const expression = source.split('\n')[line - 1].slice(column - 1);
			assert.ok(expression.includes(item.op === 'checked' ? item.to + '(' : item.op), expression);
		}
	}
});

test('pinned Clang agrees on numeric results, exact bits, text and failure statuses', t => {
	const full = process.env.SILICTS_NUMERIC_FULL === '1';
	const count = compareCxx(numericCases({ full }));
	assert.ok(count >= (full ? 250_000 : 200));
	t.diagnostic(count + ' reference cases');
});
