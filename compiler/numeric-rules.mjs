// SilicTS source numeric semantics. Project license not selected.
// No checker or AST dependencies. Integer values and bounds are always BigInt. The
// pointer width belongs to the compiled target, independent of the build machine.
export const numericTypes = Object.freeze([
	'i8', 'u8', 'i16', 'u16', 'i32', 'u32', 'i64', 'u64', 'isize', 'usize', 'f32', 'f64',
]);

function fail(code, message) {
	throw Object.assign(new RangeError(message), { code });
}

export function storageType(type) {
	if (type === 'int') return 'i32';
	if (type === 'uint') return 'u32';
	if (type === 'number') fail(98017, 'Use int, a fixed width, f32 or f64 instead of number');
	if (!numericTypes.includes(type)) throw new TypeError('Unknown numeric type ' + type);
	return type;
}

export function machineType(type, pointer = 32) {
	if (pointer !== 32 && pointer !== 64) throw new RangeError('Expected a 32- or 64-bit target');
	return storageType(type).replace('size', String(pointer));
}

export const isFloat = type => type === 'f32' || type === 'f64';
const bits = (type, pointer) => Number(machineType(type, pointer).slice(1));
const min = (a, b) => a <= b ? a : b;
const max = (a, b) => a >= b ? a : b;
const abs = x => x < 0n ? -x : x;
const fits = ({ lo, hi }, x) => lo <= x && x <= hi;
const contains = (outer, inner) => outer.lo <= inner.lo && inner.hi <= outer.hi;

export function integerLayout(width, signed) {
	const limit = 1n << BigInt(width - (signed ? 1 : 0));
	return { width, signed, lo: signed ? -limit : 0n, hi: limit - 1n };
}

function layout(type, pointer) {
	if (isFloat(type)) throw new TypeError('Expected an integer type');
	return integerLayout(bits(type, pointer), storageType(type)[0] === 'i');
}

/** Whether an integer type stores every value of another integer type, or a constant. */
export function holds(type, value, pointer) {
	const outer = layout(type, pointer);
	if (typeof value === 'string') return !isFloat(value) && contains(outer, layout(value, pointer));
	return Number.isInteger(Number(value.value)) && fits(outer, BigInt(value.value));
}

export function promote(type) {
	const t = storageType(type);
	return ['i8', 'u8', 'i16', 'u16'].includes(t) ? 'i32' : t;
}

// §4. The wider integer wins, then unsigned, then the spelling which gives
// the same storage type on both targets (isize vs i32, i64 vs isize).
export function usual(left, right, pointer = 32) {
	const a = promote(left), b = promote(right);
	if (a === b) return a;
	if (a === 'f64' || b === 'f64') return 'f64';
	if (isFloat(a) || isFloat(b)) return 'f32';
	const wa = bits(a, pointer), wb = bits(b, pointer);
	if (wa !== wb) return wa > wb ? a : b;
	if (a[0] !== b[0]) return a[0] === 'u' ? a : b;
	return a.endsWith('size') === (wa === 32) ? a : b;
}

/**
 * The type that stores the numbers of all these slots without a change, at
 * least an i32. A slot is a type, or a constant with the type that stores it,
 * such as { kind: 'i32', value: 8 }. An f32 of 0.1 shows other digits as an
 * f64, so it shares a type with small integers only. The result is undefined
 * if no type fits.
 */
export function sharedType(slots, pointer) {
	const kinds = slots.map(slot => promote(slot.kind ?? slot)), [first] = kinds;
	if (kinds.every(kind => kind === first)) return first;
	const stores = (type, kind, value) => {
		if (type === kind) return true;
		if (value === undefined) return isFloat(type) ? !isFloat(kind) && bits(kind, pointer) <= (type === 'f64' ? 32 : 16) : holds(type, kind, pointer);
		return isFloat(type) ? type === 'f64' && !isFloat(kind) || Math.fround(value) === value : !isFloat(kind) && holds(type, { value }, pointer);
	};
	return ['i32', 'u32', 'i64', 'u64', 'f32', 'f64'].find(type => slots.every(({ value }, i) => stores(type, kinds[i], value)));
}

const shifts = ['<<', '>>', '>>>'];
const bitwise = ['&', '|', '^', '~'];
const comparisons = ['===', '!==', '==', '!=', '<', '>', '<=', '>='];
const realFunctions = ['sin', 'cos', 'tan', 'sqrt', 'exp', 'log'];

export function resultType(op, left, right, pointer = 32, floatDefault = 'f32') {
	if (comparisons.includes(op)) return 'bool';
	if (op === 'min' || op === 'max') return right === undefined ? storageType(left) : commonType([left, right], { pointer });
	if (['abs', 'floor', 'ceil', 'round', 'trunc'].includes(op)) return storageType(left);
	if (op === 'sign') return isFloat(left) ? left : 'i32';
	if (realFunctions.includes(op)) return floatingDefault(floatDefault, [left]);
	const intFunction = op === 'clz32' || op === 'imul';
	if ((intFunction || shifts.includes(op) || bitwise.includes(op)) && (isFloat(left) || isFloat(right))) {
		fail(98022, 'Bit operations require integers');
	}
	if (intFunction) return 'i32';
	if (op === '>>>') return 'u' + promote(left).slice(1);
	if (shifts.includes(op) || right === undefined) return promote(left);
	if (op === '**' || op === 'pow') return floatingDefault(floatDefault, [left, right]);
	return usual(left, right, pointer);
}

// Round a nonnegative rational n/d directly to 24 significant bits. Subnormals
// share the 2^-149 quantum. Going through binary64 first loses the deciding bit
// for decimal literals and large integers just above or below an f32 midpoint.
function single(n, d = 1n) {
	if (n === 0n) return 0;
	let exp = n.toString(2).length - d.toString(2).length;
	if (exp >= 0 ? n < d << BigInt(exp) : n << BigInt(-exp) < d) exp--;
	if (exp > 127) return Infinity;
	const scale = Math.max(exp - 23, -149);
	if (scale > 0) d <<= BigInt(scale);
	else n <<= BigInt(-scale);
	const q = n / d, twice = (n % d) * 2n;
	const rounded = twice > d || (twice === d && q % 2n === 1n) ? q + 1n : q;
	return Math.fround(Number(rounded) * 2 ** scale);
}

// Validated decimal text or an integer literal with separators removed.
// An explicit binary64 intermediate instead goes through roundTo below.
export function singleLiteral(text) {
	const sign = text.startsWith('-') ? -1 : 1;
	const unsigned = text.replace(/^[+-]/, '');
	if (/^0[xbo]/i.test(unsigned)) {
		const significant = unsigned.slice(2).replace(/^0+/, '');
		if (!significant) return sign * 0;
		if (significant.length > 128) return sign * Infinity;
		return sign * single(BigInt(unsigned.slice(0, 2) + significant));
	}
	const [digits, power = '0'] = unsigned.toLowerCase().split('e');
	const [whole, fraction = ''] = digits.split('.');
	const significant = (whole + fraction).replace(/^0+/, '');
	if (!significant) return sign * 0;
	const order = Number(power) - fraction.length + significant.length - 1;
	if (order > 38) return sign * Infinity;
	if (order < -46) return sign * 0;
	// A binary32 midpoint is an integer multiple of 2^-150, hence has
	// fewer than 160 significant decimal digits. Retain one sticky digit.
	const prefix = significant.slice(0, 160) + (/[1-9]/.test(significant.slice(160)) ? '1' : '');
	const n = BigInt(prefix), e = order - prefix.length + 1;
	return sign * (e < 0 ? single(n, 10n ** BigInt(-e)) : single(n * 10n ** BigInt(e)));
}

function roundTo(x, type) {
	if (type === 'f64') return Number(x);
	if (typeof x === 'number') return Math.fround(x);
	return x < 0n ? -single(-x) : single(x);
}

const wrap = (x, k) => k.signed ? BigInt.asIntN(k.width, x) : BigInt.asUintN(k.width, x);
function saturate(x, k) {
	if (Number.isNaN(x)) return 0n;
	if (x <= k.lo) return k.lo;
	if (x >= k.hi) return k.hi;
	return typeof x === 'bigint' ? x : BigInt(Math.trunc(x));
}

// §5.1. Do not convert integer limits to Number, even for comparisons with
// floats. The upper bounds of i64 and u64 would round out of range.
export function convert({ kind, value }, to, pointer = 32, mode = 'implicit') {
	const target = storageType(to);
	if (kind === target) return { kind, value };
	if (isFloat(target)) return { kind: target, value: roundTo(value, target) };
	const k = layout(target, pointer);
	const integer = typeof value === 'bigint';
	if (mode === 'saturate' || (mode === 'implicit' && !integer)) {
		return { kind: target, value: saturate(value, k) };
	}
	const finite = integer || Number.isFinite(value);
	const v = integer ? value : finite ? BigInt(Math.trunc(value)) : 0n;
	if (mode === 'implicit' || mode === 'wrap') return { kind: target, value: wrap(v, k) };
	if (!finite || !fits(k, v) || (mode !== 'trunc' && !integer && !Number.isInteger(value))) {
		if (mode === 'tryFrom') return undefined;
		throw new RangeError(target + '(' + value + '): value does not fit');
	}
	return { kind: target, value: v };
}

const constants = new Map([
	['Infinity', Infinity], ['NaN', NaN],
	...['E', 'LN2', 'LN10', 'LOG2E', 'LOG10E', 'PI', 'SQRT1_2', 'SQRT2'].map(k => ['Math.' + k, Math[k]]),
]);

const magnitudeLimit = 1n << 256n;
function integerConstant(family, value, ring) {
	if (abs(value) > magnitudeLimit) fail(98018, 'Integer constant exceeds 2^256');
	return { family, value, ring: ring ?? ringLeaf(value, value) };
}

// §2. Input is a source token (including a directly attached unary sign).
export function literal(token) {
	const minus = token.startsWith('-'), unsigned = token.replace(/^[+-]/, '');
	if (constants.has(unsigned)) {
		return { family: 'floating', value: minus ? -constants.get(unsigned) : constants.get(unsigned) };
	}
	const text = token.replaceAll('_', ''), digits = unsigned.replaceAll('_', '');
	const radix = /^0[xob]/i.test(digits);
	if (!radix && /[.eE]/.test(digits)) {
		const value = Number(text);
		if (Number.isNaN(value)) throw new SyntaxError('Invalid floating literal');
		return { family: 'floating', value, text };
	}
	if (!digits) throw new SyntaxError('Missing digits');
	// Reject excessive magnitudes before constructing a potentially huge BigInt.
	const significant = digits.slice(radix ? 2 : 0).replace(/^0+/, '');
	if (significant.length > 257) fail(98018, 'Integer constant exceeds 2^256');
	const value = BigInt(digits);
	return integerConstant(radix ? 'bits' : 'decimal', minus ? -value : value);
}

export function defaultType({ family, value }) {
	if (family === 'floating') return 'f32';
	const candidates = family === 'bits' ? ['i32', 'u32', 'i64', 'u64'] : ['i32', 'i64'];
	return candidates.find(t => fits(layout(t), value));
}

// Numeric enums and literal unions consider their entire set of source
// constants, independently of the default type of any single literal.
export function underlyingType(members) {
	if (members.some(({ value }) => typeof value === 'number' && !Number.isInteger(value))) return 'f32';
	for (const type of ['i32', 'u32', 'i64', 'u64']) {
		const range = layout(type);
		if (members.every(({ value }) => fits(range, value))) return type;
	}
	fail(98018, 'No integer type holds every member');
}

function requireDefault(c) {
	return defaultType(c) ?? fail(98018, 'Annotate with u64 or f64, or write a BigInt literal');
}

export function convertConstant(c, to, pointer = 32) {
	const target = storageType(to);
	const result = c.text && target === 'f32'
		? { kind: target, value: singleLiteral(c.text) } : convert(c, target, pointer);
	const { value } = result;
	if (c.family !== 'floating') {
		if (isFloat(target)) {
			if (!Number.isFinite(value) || BigInt(value) !== c.value) result.warning = 98108;
		} else if (value !== c.value && !ringSilent(c.ring, layout(target, pointer))) result.warning = 98102;
	} else if (!isFloat(target)) {
		if (!Number.isInteger(c.value) || BigInt(c.value) !== value) result.warning = 98106;
	} else if (target === 'f32') {
		const nonzero = c.text ? /[1-9]/.test(c.text.split(/[eE]/)[0]) : c.value !== 0;
		if ((value === 0 && nonzero) || (abs(value) === Infinity && (c.text || Number.isFinite(c.value)))) result.warning = 98110;
	}
	return result;
}

// Only an explicit double operand or destination requests binary64.
// A wide integer may need a precision warning, but never selects it.
export function floatingDefault(destination, operands = []) {
	return destination === 'f64' || operands.includes('f64') ? 'f64' : 'f32';
}

export function constantType(c, other, { pointer = 32, destination, operands = [], op } = {}) {
	if (!other) return c.family === 'floating' ? floatingDefault(destination, operands) : requireDefault(c);
	if (other === 'f32' && (op === '**' || op === 'pow')) return floatingDefault(destination);
	if (c.family === 'floating') {
		return isFloat(other) ? other : floatingDefault(destination, operands);
	}
	const type = defaultType(c) ?? promote(other);
	if (isFloat(type) ? Number.isFinite(roundTo(c.value, type)) : fits(layout(type, pointer), c.value)) return type;
	return requireDefault(c);
}

// §4.4. Accept storage type names and untyped constants. Contextual conversion
// of an all-constant arm list must use convertConstant on each original arm.
export function commonType(arms, options = {}) {
	if (!arms.length) throw new TypeError('Missing arms');
	const types = arms.filter(a => typeof a === 'string').map(storageType);
	const constants = arms.filter(a => typeof a !== 'string');
	// Only conditional and short-circuit arms may use the destination here.
	// In particular Math.min(256, 1) must select 1 before conversion to u8.
	const branching = ['?:', '??', '||', '&&'].includes(options.op);
	if (!types.length && branching && options.destination) return storageType(options.destination);
	let result = types.length ? types.reduce((a, b) => a === b ? a : usual(a, b, options.pointer)) : undefined;
	for (const c of constants) {
		const next = constantType(c, types.length ? result : undefined, options);
		result = !result || result === next ? next : usual(result, next, options.pointer);
	}
	return result;
}

function calculate(op, a, b) {
	switch (op) {
		case '+': return b === undefined ? a : a + b;
		case '-': return b === undefined ? -a : a - b;
		case '*': return a * b;
		case '/': return a / b;
		case '%': return a % b;
		case 'imul': return a * b;
		case 'clz32': return BigInt(Math.clz32(Number(BigInt.asUintN(32, a))));
		case '~': return ~a;
		case '&': return a & b;
		case '|': return a | b;
		case '^': return a ^ b;
		case '<<': return a << b;
		case '>>': case '>>>': return a >> b;
		case 'min': return min(a, b);
		case 'max': return max(a, b);
		case 'abs': return typeof a === 'bigint' ? abs(a) : Math.abs(a);
		case 'floor': case 'ceil': case 'round': case 'trunc': return typeof a === 'bigint' ? a : Math[op](a);
		default: throw new TypeError('Unsupported numeric operation ' + op);
	}
}

// Exact comparisons use the language's mixed BigInt/Number relational
// operation. No conversion through the arithmetic common type.
export function compare(op, a, b) {
	switch (op) {
		case '===': case '==': return a <= b && a >= b;
		case '!==': case '!=': return !(a <= b && a >= b);
		case '<': return a < b;
		case '<=': return a <= b;
		case '>': return a > b;
		case '>=': return a >= b;
		default: throw new TypeError('Unsupported comparison ' + op);
	}
}

function divideCheck(op, b) {
	if ((op === '/' || op === '%') && b === 0n) fail(98025, 'Integer division by zero');
}

// Return undefined for operations that must be left to the target's portable
// math implementation. Host pow/sin/etc. are not valid constant folders (§10).
export function typedOperation(op, a, b, pointer = 32, floatDefault = 'f32') {
	if (op === '**' || op === 'pow' || realFunctions.includes(op)) return undefined;
	const kind = resultType(op, a.kind, b?.kind, pointer, floatDefault);
	if (kind === 'bool') return { kind, value: compare(op, a.value, b.value) };
	if (op === 'sign') return { kind, value: isFloat(kind) ? Math.sign(a.value) : sign(a.value) };
	if (op === 'min' || op === 'max') {
		if (!b) return convert(a, kind, pointer);
		if (Number.isNaN(a.value) || Number.isNaN(b.value)) return { kind, value: NaN };
		const first = a.value < b.value || (a.value <= b.value && Object.is(a.value, -0));
		return convert(first === (op === 'min') ? a : b, kind, pointer);
	}
	const x = convert(a, kind, pointer).value;
	const y = shifts.includes(op) ? b.value & BigInt(bits(kind, pointer) - 1)
		: b && convert(b, kind, pointer).value;
	divideCheck(op, y);
	const value = calculate(op, x, y);
	return { kind, value: isFloat(kind) ? roundTo(value, kind) : wrap(value, layout(kind, pointer)) };
}

// §2.3. Only bit operations use the default kinds. In particular a decimal
// sum may exceed i64 and still be used directly in a u64 destination.
export function constantOperation(op, a, b) {
	if (!['+', '-', '*', '/', '%', '**', ...shifts, ...bitwise].includes(op)) return undefined;
	const x = a.value, y = b?.value;
	if (a.family === 'floating' || b?.family === 'floating' || (op === '**' && y < 0n)) {
		if (bitwise.includes(op) || shifts.includes(op)) fail(98022, 'Bit operations require integers');
		if (op === '**') return undefined; // typed power, not a constant
		return { family: 'floating', value: calculate(op, Number(x), b && Number(y)) };
	}
	const family = a.family === 'bits' || b?.family === 'bits' ? 'bits' : 'decimal';
	divideCheck(op, y);
	if (op === '**' && abs(x) > 1n && y > 256n) fail(98018, 'Integer constant exceeds 2^256');
	if (bitwise.includes(op) || shifts.includes(op)) {
		const left = { kind: requireDefault(a), value: x };
		const right = b && { kind: requireDefault(b), value: y };
		const { kind, value } = typedOperation(op, left, right);
		const width = bits(kind);
		const count = shifts.includes(op) && (y < 0n || y >= width);
		const ring = ringOperation(op, a.ring, shifts.includes(op) ? ringLeaf(y & BigInt(width - 1)) : b?.ring, width);
		const result = integerConstant(family, value, ring);
		if (count) result.warning = 98116;
		return result;
	}
	// At this point both operands of ** are exact BigInts.
	const value = op === '**' ? x ** y : calculate(op, x, y);
	const result = integerConstant(family, value, ringOperation(op, a.ring, b?.ring, Infinity));
	if (op === '/' && x % y !== 0n) result.warning = 98114;
	return result;
}

// §12. Integer facts describe converted operands. Keep a separate unbounded
// operation for the ring and guard proofs: seeing a widened fact after overflow
// would give no way to distinguish a wrap from an exact result.
const interval = (lo, hi, factor = 1n) => ({ lo, hi, factor });
function gcd(a, b) {
	while (b) [a, b] = [b, a % b];
	return a;
}

function corners(op, a, b) {
	const v = [a.lo, a.hi].flatMap(x => [b.lo, b.hi].map(y => calculate(op, x, y)));
	return [v.reduce(min), v.reduce(max)];
}

function bitMask(n) {
	return n === 0n ? 0n : (1n << BigInt(n.toString(2).length)) - 1n;
}

function exactRange(op, a, b) {
	const f = a.factor ?? 1n, g = b?.factor ?? 1n;
	const x = a.lo, y = a.hi;
	if (x === y && b && b.lo === b.hi && bitwise.includes(op)) {
		const value = calculate(op, x, b.lo);
		return interval(value, value);
	}
	switch (op) {
		case '+': return b ? interval(x + b.lo, y + b.hi, gcd(f, g)) : a;
		case '-': return b ? interval(x - b.hi, y - b.lo, gcd(f, g)) : interval(-y, -x, f);
		case '*': return interval(...corners(op, a, b), f * g);
		case '/': {
			// Splitting at zero adds the otherwise missing +/-1 divisors.
			const divisors = [b.lo, b.hi, -1n, 1n].filter(d => d !== 0n && fits(b, d));
			if (!divisors.length) return;
			const q = divisors.flatMap(d => [x / d, y / d]);
			const exact = b.lo === b.hi && f % b.lo === 0n;
			return interval(q.reduce(min), q.reduce(max), exact ? f / abs(b.lo) : 1n);
		}
		case '%': {
			const limit = max(abs(b.lo), abs(b.hi));
			if (!limit) return;
			const smallest = fits(b, 0n) ? 1n : min(abs(b.lo), abs(b.hi));
			if (max(abs(x), abs(y)) < smallest) return a;
			return interval(x >= 0n ? 0n : max(x, 1n - limit), y <= 0n ? 0n : min(y, limit - 1n));
		}
		case '<<': return interval(...corners(op, a, b), f << b.lo);
		case '>>': case '>>>': return interval(...corners(op, a, b));
		case '~': return interval(~y, ~x);
		case '&':
			if (x >= 0n || b.lo >= 0n) return interval(0n, x < 0n ? b.hi : b.lo < 0n ? y : min(y, b.hi));
			break;
		case '|': case '^':
			if (x >= 0n && b.lo >= 0n) return interval(0n, bitMask(max(y, b.hi)));
			break;
		case 'max': case 'min': return interval(calculate(op, x, b.lo), calculate(op, y, b.hi), gcd(f, g));
		case 'sign': return interval(sign(x), sign(y));
		case 'abs': return interval(fits(a, 0n) ? 0n : min(abs(x), abs(y)), max(abs(x), abs(y)), f);
		case 'floor': case 'ceil': case 'round': case 'trunc': return a;
	}
}

const sign = x => x < 0n ? -1n : x > 0n ? 1n : 0n;

export function integerTransfer(op, a, b, k) {
	const full = interval(k.lo, k.hi);
	if (shifts.includes(op) && (b.lo < 0n || b.hi >= k.width)) return full;
	if (op === '>>>' && a.lo < 0n) return interval(0n, k.hi >> b.lo);
	if (op === '~' && !k.signed) return interval(k.hi - a.hi, k.hi - a.lo);
	const result = exactRange(op, a, b);
	return result && contains(k, result) ? result : full;
}

// Invert a branch predicate on a transformed integer. The constant is the
// actual converted value. A missing interval denotes an unreachable edge.
export function refineInteger(a, k, form, constant, op, bound) {
	if (!contains(k, a)) return a;
	const c = constant ?? 0n;
	const arg = form === '+' || form === '-' ? interval(c, c) : undefined;
	const image = form === 'x' ? a : exactRange(form === 'neg' ? '-' : form, a, arg);
	if (!image || !contains(k, image)) return a;
	let { lo, hi } = image;
	switch (op) {
		case '<': hi = min(hi, bound - 1n); break;
		case '<=': hi = min(hi, bound); break;
		case '>': lo = max(lo, bound + 1n); break;
		case '>=': lo = max(lo, bound); break;
		case '==': case '===': lo = max(lo, bound); hi = min(hi, bound); break;
		case '!=': case '!==':
			if (lo === bound) lo++;
			if (hi === bound) hi--;
			break;
		default: throw new TypeError('Unsupported comparison ' + op);
	}
	if (lo > hi) return;
	if (form === 'neg' || (form === 'abs' && a.hi <= 0n)) [lo, hi] = [-hi, -lo];
	else if (form === 'abs' && a.lo < 0n) lo = -hi;
	else if (form === '+') { lo -= c; hi -= c; }
	else if (form === '-') { lo += c; hi += c; }
	return { ...a, lo: max(a.lo, lo), hi: min(a.hi, hi) };
}

// §12.5. Track a proof separately from the result's ordinary fact. Unsupported
// operations can start a fresh leaf, never extend an existing proof.
export function ringLeaf(lo, hi = lo) {
	return { exact: interval(lo, hi), leaves: { lo, hi }, width: Infinity, bitOnly: true };
}

export function ringOperation(op, a, b, width) {
	if (!a || (b === undefined && !['-', '+', '~'].includes(op))) return;
	if (!['+', '-', '*', '&', '|', '^', '~', '<<'].includes(op)) return;
	if (op === '<<' && (!b.exact || b.exact.lo !== b.exact.hi || b.exact.lo < 0n || b.exact.hi >= width)) return;
	return {
		exact: a.exact && (!b || b.exact) ? exactRange(op, a.exact, b?.exact) : undefined,
		leaves: b ? { lo: min(a.leaves.lo, b.leaves.lo), hi: max(a.leaves.hi, b.leaves.hi) } : a.leaves,
		width: Math.min(width, a.width, b?.width ?? Infinity),
		bitOnly: bitwise.includes(op) && a.bitOnly && (!b || b.bitOnly),
	};
}

export function ringSilent(proof, destination) {
	return !!proof && destination.width <= proof.width && (
		!!proof.exact && contains(destination, proof.exact)
		|| proof.bitOnly && !destination.signed && contains(destination, proof.leaves));
}

export function mixedBitWarning(op, unsignedWidth, signedWidth, signedLo) {
	return (op === '|' || op === '^') && unsignedWidth > signedWidth && signedLo < 0n;
}

export function typeFact(type, pointer = 32) {
	const kind = storageType(type);
	if (isFloat(kind)) return { kind, lo: -Infinity, hi: Infinity, mayNaN: true, integral: false, single: kind === 'f32' };
	const { lo, hi } = layout(kind, pointer);
	return { kind, ...interval(lo, hi) };
}

function castFact(a, kind, pointer, mode = 'implicit') {
	const full = typeFact(kind, pointer);
	if (isFloat(kind)) {
		return {
			kind, lo: roundTo(a.lo, kind), hi: roundTo(a.hi, kind),
			mayNaN: a.mayNaN ?? false, integral: !isFloat(a.kind) || !!a.integral,
			single: kind === 'f32' || a.kind === 'f32' || !!a.single,
		};
	}
	if (mode === 'saturate' || (mode === 'implicit' && isFloat(a.kind))) {
		const lo = saturate(a.lo, full), hi = saturate(a.hi, full);
		return { kind, ...interval(a.mayNaN ? min(0n, lo) : lo, a.mayNaN ? max(0n, hi) : hi) };
	}
	if (mode === 'checked' || mode === 'trunc') {
		const x = !isFloat(a.kind) ? a.lo : mode === 'checked' ? Math.ceil(a.lo) : Math.trunc(a.lo);
		const y = !isFloat(a.kind) ? a.hi : mode === 'checked' ? Math.floor(a.hi) : Math.trunc(a.hi);
		if (x > full.hi || y < full.lo || x > y) return undefined;
		return { kind, ...interval(saturate(x, full), saturate(y, full), a.factor) };
	}
	if (isFloat(a.kind) || !contains(full, a)) return full;
	return { kind, ...interval(a.lo, a.hi, a.factor) };
}

const infinite = a => a.lo === -Infinity || a.hi === Infinity;
const zero = a => fits(a, 0);
function canBeNaN(op, a, b) {
	if (a.mayNaN || b?.mayNaN) return true;
	switch (op) {
		case '+': return !!b && (a.lo === -Infinity && b.hi === Infinity || a.hi === Infinity && b.lo === -Infinity);
		case '-': return !!b && (a.hi === Infinity && b.hi === Infinity || a.lo === -Infinity && b.lo === -Infinity);
		case '*': return zero(a) && infinite(b) || zero(b) && infinite(a);
		case '/': return zero(a) && zero(b) || infinite(a) && infinite(b);
		case '%': return infinite(a) || zero(b);
		case 'sqrt': case 'log': return a.lo < 0;
		case 'sin': case 'cos': case 'tan': return infinite(a);
		case 'pow': case '**': return b.lo !== b.hi || !Number.isInteger(b.lo);
		default: return false;
	}
}

// Round the interval endpoints outwards. For finite binary64 inputs, a
// significand times 2^exponent gives the exact residual with no underflow.
function decompose(value) {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, Math.abs(value));
	const bits = view.getBigUint64(0), e = Number(bits >> 52n);
	const significand = (bits & ((1n << 52n) - 1n)) | (e ? 1n << 52n : 0n);
	return [value < 0 ? -significand : significand, Math.max(e, 1) - 1075];
}

function residual(op, x, y, z) {
	let [a, i] = decompose(x), [b, j] = decompose(y);
	const [c, k] = decompose(z);
	if (op === '/') {
		const scale = Math.min(i, j + k);
		const diff = (a << BigInt(i - scale)) - (b * c << BigInt(j + k - scale));
		return b < 0n ? -diff : diff;
	}
	if (op === '*') {
		a *= b;
		i += j;
		b = 0n;
	}
	const scale = Math.min(i, j, k);
	return (a << BigInt(i - scale)) + ((op === '-' ? -b : b) << BigInt(j - scale)) - (c << BigInt(k - scale));
}

function adjacent(x, kind, up) {
	const f32 = kind === 'f32';
	if (x === 0) return (up ? 1 : -1) * (f32 ? 2 ** -149 : Number.MIN_VALUE);
	const view = new DataView(new ArrayBuffer(8));
	const change = up === (x > 0) ? 1 : -1;
	if (f32) {
		view.setFloat32(0, x);
		view.setUint32(0, view.getUint32(0) + change);
		return view.getFloat32(0);
	}
	view.setFloat64(0, x);
	view.setBigUint64(0, view.getBigUint64(0) + BigInt(change));
	return view.getFloat64(0);
}

function floatBounds(op, a, b, kind) {
	let lo = Infinity, hi = -Infinity;
	for (const x of [a.lo, a.hi]) for (const y of [b.lo, b.hi]) {
		const z = roundTo(calculate(op, x, y), kind);
		if (Number.isNaN(z)) return [-Infinity, Infinity];
		const delta = !Number.isFinite(x) || !Number.isFinite(y) ? 0n
			: !Number.isFinite(z) ? (z < 0 ? 1n : -1n) : residual(op, x, y, z);
		lo = Math.min(lo, delta < 0n ? adjacent(z, kind, false) : z);
		hi = Math.max(hi, delta > 0n ? adjacent(z, kind, true) : z);
	}
	return [lo, hi];
}

function floatTransfer(op, a, b, kind) {
	const mayNaN = canBeNaN(op, a, b);
	let lo = -Infinity, hi = Infinity, integral = false;
	switch (op) {
		case '+': case '-': case '*': case '/':
			integral = op !== '/' && a.integral && (!b || b.integral);
			if (!b) [lo, hi] = op === '-' ? [-a.hi, -a.lo] : [a.lo, a.hi];
			else if (!((op === '*' || op === '/') && mayNaN || op === '/' && zero(b))) {
				[lo, hi] = floatBounds(op, a, b, kind);
			}
			break;
		case '%': {
			const bound = Math.max(Math.abs(b.lo), Math.abs(b.hi));
			lo = a.lo >= 0 ? 0 : Math.max(-bound, a.lo);
			hi = a.hi <= 0 ? 0 : Math.min(bound, a.hi);
			break;
		}
		case 'min': case 'max':
			lo = Math[op](a.lo, b.lo);
			hi = Math[op](a.hi, b.hi);
			integral = a.integral && b.integral;
			break;
		case 'abs':
			lo = zero(a) ? 0 : Math.min(Math.abs(a.lo), Math.abs(a.hi));
			hi = Math.max(Math.abs(a.lo), Math.abs(a.hi));
			integral = a.integral;
			break;
		case 'floor': case 'ceil': case 'round': case 'trunc': case 'sign':
			lo = Math[op](a.lo);
			hi = Math[op](a.hi);
			integral = true;
			break;
	}
	return { kind, lo, hi, mayNaN, integral, single: kind === 'f32' };
}

// Select the mathematical extremum before the one final conversion.
// A binary fold that converts an intermediate minimum from -1 to u64
// can incorrectly conclude that min(-1, u64Value, 5) fits in a byte.
export function extremumFact(op, args, kind, pointer) {
	if (!isFloat(kind)) {
		const bounds = args.reduce((a, b) => exactRange(op, a, b));
		const full = typeFact(kind, pointer);
		return contains(full, bounds) ? { kind, ...bounds } : full;
	}
	// Float conversion is monotone. Preserve the NaN arm of every input.
	return args.map(a => castFact(a, kind, pointer)).reduce((a, b) => floatTransfer(op, a, b, kind));
}

// §12.4. Keep the shift count in its own kind. For >>> an input with negative
// values is handled as a separate case before conversion to unsigned.
export function transfer({ op, a, b, to, pointer = 32, floatDefault = 'f32' }) {
	if (to) return castFact(a, storageType(to), pointer, op);
	const kind = resultType(op, a.kind, b?.kind, pointer, floatDefault);
	if (op === 'clz32') return { kind, ...interval(0n, 32n) };
	if (op === 'imul') op = '*';
	if ((op === 'min' || op === 'max') && !b) return castFact(a, kind, pointer);
	if ((op === 'min' || op === 'max') && !isFloat(kind)) {
		// Select before converting. A negative minimum can wrap on storage.
		return { kind, ...integerTransfer(op, a, b, layout(kind, pointer)) };
	}
	const x = op === '>>>' || op === 'sign' && !isFloat(kind) ? a : castFact(a, kind, pointer);
	const y = b && !shifts.includes(op) ? castFact(b, kind, pointer) : b;
	if (isFloat(kind)) return floatTransfer(op, x, y, kind);
	const { lo, hi, factor } = integerTransfer(op, x, y, layout(kind, pointer));
	return { kind, ...interval(lo, hi, factor) };
}
