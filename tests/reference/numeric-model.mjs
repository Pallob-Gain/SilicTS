// SilicTS numeric reference (spec §§4–10, 13). Project license not yet selected.
// Deliberately independent of both compiler and executors. Integers are bigint,
// floats are exact binary32/binary64 values and errors are observable results.
export const kinds = ['i8', 'u8', 'i16', 'u16', 'i32', 'u32', 'i64', 'u64', 'f32', 'f64', 'isize', 'usize'];
const alias = kind => kind === 'int' ? 'i32' : kind === 'uint' ? 'u32' : kind;
const floating = kind => kind === 'f32' || kind === 'f64';
const result = (kind, value) => ({ kind, value });
const missing = () => result('undefined', undefined);

export function fixed(kind, pointer = 32) {
	if (pointer !== 32 && pointer !== 64) throw new Error('invalid target pointer width');
	return alias(kind).replace('size', String(pointer));
}

export function integerBounds(kind, pointer = 32) {
	const type = fixed(kind, pointer);
	const bits = Number(type.slice(1));
	const signed = type.startsWith('i');
	const limit = 1n << BigInt(signed ? bits - 1 : bits);
	return { bits, min: signed ? -limit : 0n, max: limit - 1n };
}

function wrap(x, kind, pointer) {
	const type = fixed(kind, pointer);
	const width = Number(type.slice(1));
	return type.startsWith('i') ? BigInt.asIntN(width, x) : BigInt.asUintN(width, x);
}

export function promote(kind) {
	return ['i8', 'u8', 'i16', 'u16'].includes(kind) ? 'i32' : alias(kind);
}

export function usual(left, right, pointer = 32) {
	const a = promote(left), b = promote(right);
	if (a === b) return a;
	for (const kind of ['f64', 'f32']) if (a === kind || b === kind) return kind;
	const widthA = integerBounds(a, pointer).bits, widthB = integerBounds(b, pointer).bits;
	if (widthA !== widthB) return widthA > widthB ? a : b;
	if (a[0] !== b[0]) return a[0] === 'u' ? a : b;
	// Equal representations with two names: prefer usize/isize over 32-bit
	// spellings, but a 64-bit fixed spelling over usize/isize.
	return a.endsWith('size') === (pointer === 32) ? a : b;
}

export function common(left, right, pointer = 32) {
	return alias(left) === alias(right) ? alias(left) : usual(left, right, pointer);
}

const view = new DataView(new ArrayBuffer(8));

export function asBits({ kind, value }, pointer = 32) {
	if (kind === 'f32') {
		view.setFloat32(0, value);
		return BigInt(view.getUint32(0));
	}
	if (kind === 'f64') {
		view.setFloat64(0, value);
		return view.getBigUint64(0);
	}
	if (kind === 'bool') return value ? 1n : 0n;
	return BigInt.asUintN(integerBounds(kind, pointer).bits, value);
}

export function fromBits(kind, bits, pointer = 32) {
	if (kind === 'f32') {
		view.setUint32(0, Number(bits));
		return view.getFloat32(0);
	}
	if (kind === 'f64') {
		view.setBigUint64(0, bits);
		return view.getFloat64(0);
	}
	return wrap(bits, kind, pointer);
}

const scale = (n, d, power) => power >= 0 ? [n << BigInt(power), d] : [n, d << BigInt(-power)];

// Exact numerator and positive denominator of a finite input. A binary32
// value can be decomposed through binary64 without losing any bits.
function fraction(value) {
	if (typeof value === 'bigint') return [value, 1n];
	const bits = asBits(result('f64', value));
	const exp = Number(bits >> 52n & 2047n);
	const mantissa = BigInt.asUintN(52, bits) + (exp ? 1n << 52n : 0n);
	return scale(value < 0 ? -mantissa : mantissa, 1n, (exp || 1) - 1075);
}

function nearest(n, d) {
	const quotient = n / d, twice = 2n * (n % d);
	return twice > d || (twice === d && (quotient & 1n)) ? quotient + 1n : quotient;
}

function binaryOrder(n, d) {
	const guess = n.toString(2).length - d.toString(2).length;
	const [num, den] = scale(n, d, -guess);
	return num < den ? guess - 1 : guess;
}

// Round n/d directly, including ties, gradual underflow and the carry to
// infinity. Going through Number(n) would double-round some u64 -> f32.
function rounded(n, d, kind, negativeZero = false) {
	if (n === 0n) return negativeZero ? -0 : 0;
	if (n < 0n) return -rounded(-n, d, kind);
	const precision = kind === 'f32' ? 24 : 53;
	const maxExponent = kind === 'f32' ? 127 : 1023;
	const exponent = binaryOrder(n, d);
	if (exponent > maxExponent) return Infinity;
	const step = Math.max(exponent, 1 - maxExponent) - (precision - 1);
	const digits = nearest(...scale(n, d, -step));
	if (exponent === maxExponent && digits === 1n << BigInt(precision)) return Infinity;
	return Number(digits) * 2 ** step;
}

// For a positive finite input, sqrt is normal even if the input was
// subnormal. Compute the integer square root and compare to the midpoint
// by squaring it. This avoids using the C++ driver's sqrt as its own oracle.
function squareRoot(x, kind) {
	if (!(x > 0) || !Number.isFinite(x)) return x < 0 ? NaN : x;
	const [n, d] = fraction(x);
	const precision = kind === 'f32' ? 24 : 53;
	const step = Math.floor(binaryOrder(n, d) / 2) - (precision - 1);
	const [num, den] = scale(n, d, -2 * step);
	let q = 1n << BigInt(precision);
	for (;;) {
		const next = (q + num / den / q) / 2n;
		if (next >= q) break;
		q = next;
	}
	const delta = 4n * num - den * (2n * q + 1n) ** 2n;
	if (delta > 0n || delta === 0n && (q & 1n)) q++;
	return Number(q) * 2 ** step;
}

function readInteger(text, radix) {
	const sign = text.startsWith('-') ? -1n : 1n;
	text = text.replace(/^[+-]/, '').toLowerCase();
	if (radix === undefined) {
		radix = new Map([['0x', 16], ['0b', 2], ['0o', 8]]).get(text.slice(0, 2)) ?? 10;
		if (radix !== 10) text = text.slice(2);
	}
	if (!text || !Number.isInteger(radix) || radix < 2 || radix > 36) return;
	let value = 0n;
	for (const char of text) {
		const digit = '0123456789abcdefghijklmnopqrstuvwxyz'.indexOf(char);
		if (digit < 0 || digit >= radix) return;
		value = value * BigInt(radix) + BigInt(digit);
	}
	return sign * value;
}

function readFloat(text, kind) {
	if (/^[+-]?nan$/i.test(text)) return NaN;
	if (/^[+-]?inf(?:inity)?$/i.test(text)) return text.startsWith('-') ? -Infinity : Infinity;
	const m = /^([+-]?)(\d+\.?\d*|\.\d+)(?:e([+-]?\d+))?$/i.exec(text);
	if (!m) return;
	const digits = m[2].replace('.', '').replace(/^0+/, '');
	const sign = m[1] === '-' ? -1 : 1;
	if (!digits) return sign * 0;
	const exponent = Number(m[3] || 0) - (m[2].split('.')[1]?.length ?? 0);
	if (digits.length + exponent > 309) return sign * Infinity;
	if (digits.length + exponent < -324) return sign * 0;
	return sign * rounded(BigInt(digits) * 10n ** BigInt(Math.max(0, exponent)),
		10n ** BigInt(Math.max(0, -exponent)), kind);
}

export function convert(a, to, pointer = 32, mode = 'implicit', radix) {
	to = alias(to);
	const fail = () => mode === 'tryFrom' || mode === 'parse' ? missing() : { error: 'conversion' };
	let x = a.kind === 'f32' ? Math.fround(a.value) : a.value;
	if (a.kind === 'string') {
		x = floating(to) ? readFloat(x.trim(), to) : readInteger(x.trim(), radix);
		if (x === undefined) return fail();
	}
	if (floating(to)) {
		if (typeof x === 'number' && (to === 'f64' || !Number.isFinite(x) || x === 0)) return result(to, x);
		return result(to, rounded(...fraction(x), to));
	}
	const { min, max } = integerBounds(to, pointer);
	if (mode === 'implicit') mode = floating(a.kind) ? 'saturate' : 'wrap';
	if (typeof x === 'number') {
		if (!Number.isFinite(x)) {
			if (mode === 'wrap') return result(to, 0n);
			if (mode !== 'saturate') return fail();
			return result(to, Number.isNaN(x) ? 0n : x < 0 ? min : max);
		}
		const [n, d] = fraction(x);
		if ((mode === 'checked' || mode === 'tryFrom') && n % d) return fail();
		x = n / d;
	}
	if (x >= min && x <= max) return result(to, x);
	if (mode === 'wrap') return result(to, wrap(x, to, pointer));
	if (mode === 'saturate') return result(to, x < min ? min : max);
	return fail();
}

// Find the closest shortest decimal in the binary32 rounding interval.
// Both candidates matter at powers of two where the interval is asymmetric.
export function format({ kind, value }) {
	if (kind !== 'f32') return String(value);
	value = Math.fround(value);
	if (!value || !Number.isFinite(value)) return String(value);
	if (value < 0) return '-' + format(result('f32', -value));
	const [n, d] = fraction(value);
	const order = Number(value.toExponential().split('e')[1]);
	for (let length = 1; length <= 9; length++) {
		const power = order + 1 - length;
		const scaleUp = 10n ** BigInt(Math.max(0, power)), scaleDown = 10n ** BigInt(Math.max(0, -power));
		const num = n * scaleDown, den = d * scaleUp;
		const closest = nearest(num, den);
		for (const digits of [closest, closest + (closest * den < num ? 1n : -1n)]) {
			if (rounded(digits * scaleUp, scaleDown, kind) === value) {
				// At most nine digits. Number formats these with ECMAScript's
				// decimal/exponent cutoff and never discards a significant digit.
				return String(Number(String(digits) + 'e' + power));
			}
		}
	}
	throw new Error('no round-trip decimal for ' + value);
}

// Avoid rounding either side to the other's type, even for i64 vs f64.
function compare(x, y) {
	if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
	if ((typeof x === 'number' && !Number.isFinite(x)) || (typeof y === 'number' && !Number.isFinite(y))) {
		return x < y ? -1 : x > y ? 1 : 0;
	}
	const [a, b] = fraction(x), [c, d] = fraction(y);
	const delta = a * d - b * c;
	return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}

function floatOp(op, x, y, kind) {
	// Hardware binary64 suffices for exceptional results and the sign of zero.
	const native = { '+': () => x + y, '-': () => x - y, '*': () => x * y,
		'/': () => x / y, '%': () => x % y }[op]();
	if (!Number.isFinite(x) || !Number.isFinite(y) || (!y && (op === '/' || op === '%'))) return native;
	const [a, b] = fraction(x), [c, d] = fraction(y);
	switch (op) {
		case '+': return rounded(a * d + c * b, b * d, kind, Object.is(native, -0));
		case '-': return rounded(a * d - c * b, b * d, kind, Object.is(native, -0));
		case '*': return rounded(a * c, b * d, kind, Object.is(native, -0));
		case '/': return rounded(a * d * (c < 0n ? -1n : 1n), b * (c < 0n ? -c : c), kind, Object.is(native, -0));
		case '%': return rounded((a * d) % (b * c), b * d, kind, Object.is(native, -0));
	}
}

const comparisons = new Map([
	['<', c => c < 0], ['>', c => c > 0], ['<=', c => c <= 0], ['>=', c => c >= 0],
	['===', c => c === 0], ['!==', c => c !== 0], ['==', c => c === 0], ['!=', c => c !== 0],
]);
const assignments = ['+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '**='];
export const conversions = ['implicit', 'checked', 'wrap', 'trunc', 'saturate', 'tryFrom', 'parse'];

export function evaluate({ op, a, b, to, pointer = 32, radix }) {
	if (op === 'format') return result('string', format(a));
	if (to && conversions.includes(op)) return convert(a, to, pointer, op, radix);
	op = op.replace(/^Math\./, '');
	const x = a.value, y = b?.value;
	const combine = (operator, operand = b) => evaluate({ op: operator, a, b: operand, pointer });
	const store = r => r.error ? r : convert(r, a.kind, pointer);
	if (assignments.includes(op)) return store(combine(op.slice(0, -1)));
	if (op === '++' || op === '--') return store(combine(op[0], result('i32', 1n)));
	if (op === 'post++' || op === 'post--') return { ...a, stored: combine(op.slice(4)) };
	if (comparisons.has(op)) return result('bool', comparisons.get(op)(compare(x, y)));
	if (op === 'sameValueZero') return result('bool', compare(x, y) === 0 || Number.isNaN(x) && Number.isNaN(y));
	if (op === 'truthy') return result('bool', Boolean(x));
	if (op === 'min' || op === 'max') {
		if (!b) return a;
		const kind = common(a.kind, b.kind, pointer);
		let order = compare(x, y);
		if (Number.isNaN(order)) return result(kind, NaN);
		if (!order) order = Number(Object.is(y, -0)) - Number(Object.is(x, -0));
		return convert((op === 'min' ? order <= 0 : order >= 0) ? a : b, kind, pointer);
	}
	const isFloat = floating(a.kind) || floating(b?.kind);
	if (['&', '|', '^', '~', '<<', '>>', '>>>', 'clz32', 'imul'].includes(op) && isFloat) return { error: '98022' };
	if (op === 'imul') return result('i32', BigInt.asIntN(32, x * y));
	if (op === 'clz32') {
		const bits = BigInt.asUintN(32, x);
		return result('i32', bits ? BigInt(32 - bits.toString(2).length) : 32n);
	}
	if (op === 'abs') return isFloat ? result(a.kind, Math.abs(x)) : result(a.kind, wrap(x < 0 ? -x : x, a.kind, pointer));
	if (op === 'sign') return isFloat ? result(a.kind, Math.sign(x)) : result('i32', x < 0 ? -1n : x > 0 ? 1n : 0n);
	if (['floor', 'ceil', 'round', 'trunc'].includes(op)) return isFloat ? result(a.kind, Math[op](x)) : a;
	if (['sqrt', 'sin', 'cos', 'tan', 'exp', 'log', 'pow', '**'].includes(op)) {
		const power = op === 'pow' || op === '**';
		// §2.5: an f32 destination cannot narrow a 64-bit integer operand
		// before the operation. The store to that destination is separate.
		const narrow = input => integerBounds(input.kind, pointer).bits < 64;
		const single = (!isFloat && to === 'f32' && narrow(a) && (!b || narrow(b)))
			|| (a.kind === 'f32' && (!power || b.kind === 'f32'));
		const kind = single ? 'f32' : 'f64';
		const left = convert(a, kind, pointer).value;
		if (op === 'sqrt') return result(kind, squareRoot(left, kind));
		// Portable transcendental library selection is a step 9 gate. Only
		// exact special cases of those functions enter the bitwise cross-check.
		const value = power ? Math.pow(left, convert(b, kind, pointer).value) : Math[op](left);
		return result(kind, kind === 'f32' ? Math.fround(value) : value);
	}
	let kind = promote(a.kind);
	if (!b) {
		if (op === '+') return result(kind, x);
		if (op === '-') return result(kind, isFloat ? -x : wrap(-x, kind, pointer));
		if (op === '~') return result(kind, wrap(~x, kind, pointer));
		throw new Error('unsupported unary ' + op);
	}
	if (op === '<<' || op === '>>' || op === '>>>') {
		if (op === '>>>') kind = 'u' + kind.slice(1);
		const count = y & BigInt(integerBounds(kind, pointer).bits - 1);
		return result(kind, wrap(op === '<<' ? x << count : wrap(x, kind, pointer) >> count, kind, pointer));
	}
	kind = usual(a.kind, b.kind, pointer);
	const left = convert(a, kind, pointer).value, right = convert(b, kind, pointer).value;
	if (isFloat) return result(kind, floatOp(op, left, right, kind));
	if (right === 0n && (op === '/' || op === '%')) return { error: 'division by zero' };
	const value = { '+': () => left + right, '-': () => left - right, '*': () => left * right,
		'/': () => left / right, '%': () => left % right, '&': () => left & right,
		'|': () => left | right, '^': () => left ^ right }[op]();
	return result(kind, wrap(value, kind, pointer));
}
