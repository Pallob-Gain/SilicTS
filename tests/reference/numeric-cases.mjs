// SilicTS N1 reference inputs (migration §5.1). Project license not yet selected.
import { asBits, fromBits, integerBounds, kinds } from './numeric-model.mjs';

const floating = kind => kind === 'f32' || kind === 'f64';
const integers = kinds.filter(kind => !floating(kind) && !kind.endsWith('size'));
const operand = (kind, x) => ({ kind, value: kind === 'string' ? x : kind === 'f32' ? Math.fround(Number(x))
	: kind === 'f64' ? Number(x) : BigInt(x) });

function* focused() {
	// Every implicit storage transition, including both pointer widths.
	// Keep the focused set independent of the compiler's conversion table.
	for (const pointer of [32, 64]) for (const left of kinds) for (const to of kinds) {
		if (pointer === 64 && !left.endsWith('size') && !to.endsWith('size')) continue;
		const x = floating(left) ? -257.25 : left.startsWith('i') ? -1 : left === 'u64' ? 9007199254740993n : 255;
		yield { op: 'implicit', a: operand(left, x), to, pointer };
	}
	// One row per exceptional branch plus a sample from every kind. Use
	// actual operands here, not values inferred from the expected results.
	const pairs = [
		['i8', -128, 'u16', 65535], ['u8', 255, 'u8', 2], ['i16', -32768, 'i8', -1],
		['i32', -2147483648, 'i32', -1], ['i32', -1, 'u32', 32], ['u32', 4294967295, 'i64', -33],
		['u64', 18446744073709551615n, 'i64', -1], ['i64', -9223372036854775808n, 'i64', -1],
		['i64', 9007199254740993n, 'f64', 2 ** 53], ['u64', 18446744073709551615n, 'f64', 2 ** 64],
		['f32', 2 ** 24, 'i32', 2 ** 24 + 1], ['f64', -0, 'f32', 0], ['f32', NaN, 'i32', 1],
		['f32', -1.5, 'f32', 0.5], ['f64', -Infinity, 'u8', 255], ['i8', -8, 'u8', 0],
	];
	for (const [left, x, right, y] of pairs) {
		const a = operand(left, x), b = operand(right, y);
		for (const op of ['+', '/', '%', '<', '===', 'Math.min', 'Math.max']) yield { op, a, b };
		if (!floating(left) && !floating(right)) {
			for (const op of ['<<', '>>', '>>>', 'Math.imul']) yield { op, a, b };
		}
	}
	for (const pointer of [32, 64]) {
		for (const [l, r] of [['isize', 'u32'], ['usize', 'i64'], ['isize', 'usize']]) {
			yield { op: '+', a: operand(l, 8), b: operand(r, 4294967295), pointer };
		}
	}
	const a = operand('u8', 244), b = operand('i32', -17);
	for (const op of ['+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=']) yield { op, a, b };
	for (const op of ['+', '-', '~', '++', '--', 'Math.clz32']) yield { op, a };
	for (const x of [-1.5, -0.5, -0, 2, 2 ** -149, Infinity, NaN]) {
		for (const op of ['abs', 'sign', 'floor', 'ceil', 'round', 'trunc', 'sqrt']) yield { op: 'Math.' + op, a: operand('f32', x) };
	}
	for (const x of [-Infinity, -257.25, -0.5, 2, 255.5, 300.2, Infinity, NaN]) {
		for (const op of ['implicit', 'checked', 'tryFrom', 'saturate', 'trunc', 'wrap']) yield { op, a: operand('f64', x), to: 'u8' };
	}
	for (const x of [9223372586610589697n, 18446744073709551615n]) {
		for (const to of ['i8', 'u32', 'f32', 'f64']) yield { op: 'implicit', a: operand('u64', x), to };
	}
	yield { op: 'checked', a: operand('i64', -(1n << 63n)), to: 'u64' };
	yield { op: 'wrap', a: operand('f64', -(2 ** 63) - 2048), to: 'u64' };
	yield { op: 'saturate', a: operand('i64', 256), to: 'u8' };
	yield { op: 'Math.abs', a: operand('i64', -(1n << 63n)) };
	yield { op: 'Math.sign', a: operand('u64', 1n << 63n) };
	yield { op: 'Math.sqrt', a: operand('u64', 1n << 63n), to: 'f32' };
	for (const to of [undefined, 'f64']) {
		yield { op: 'Math.sqrt', a: operand('i64', 3), to };
		for (const op of ['**', 'Math.pow']) {
			yield { op, a: operand('u64', 9223372586610589697n), b: operand('i32', 1), to };
		}
	}
	for (const kind of ['f32', 'f64']) {
		yield { op: 'Math.pow', a: operand(kind, 2), b: operand('u64', 3) };
		yield { op: '**', a: operand('i64', 2), b: operand(kind, 3) };
	}
	yield { op: 'Math.sqrt', a: operand('u32', 1n << 31n), to: 'f32' };
	yield { op: 'Math.pow', a: operand('i32', 2), b: operand('i32', 3), to: 'f32' };
	yield { op: 'Math.pow', a: operand('i32', 2), b: operand('i64', 3), to: 'f32' };
	yield { op: 'Math.min', a: operand('u8', 128) };
	yield { op: 'Math.max', a: operand('f32', -0) };
	yield { op: 'Math.sqrt', a: operand('f32', 3), to: 'f64' };
	for (const op of ['**', 'Math.pow']) {
		yield { op, a: operand('f32', 4097), b: operand('f32', 2), to: 'f64' };
		yield { op, a: operand('i32', 16777217), b: operand('f32', 1), to: 'f64' };
	}
	// Transcendental functions use exact landmarks until step 9 pins
	// the portable math library for the three executors.
	for (const op of ['sin', 'cos', 'tan', 'log', 'exp']) {
		for (const kind of ['f32', 'i64', 'f64']) yield { op: 'Math.' + op, a: operand(kind, op === 'log' ? 1 : 0) };
	}
	for (const op of ['**', '**=', 'Math.pow']) yield { op, a: operand('i16', 4), b: operand('i32', 3) };
	for (const value of [0.1, -0, 1e-6, 1e-7, 1e21, 2 ** -149, 3.4028234663852886e38]) yield { op: 'format', a: operand('f32', value) };
	yield { op: 'format', a: operand('u64', 18446744073709551615n) };
	for (const [to, value, radix] of [
		['i8', ' -0x80 '], ['i16', '+0B1001'], ['u8', '0o101'], ['i16', '--1'], ['u8', '-1'],
		['u64', '18446744073709551615'], ['u64', '18446744073709551616'], ['i8', '10000000', 2],
		['i32', 'z', 36], ['i32', '0x12', 16], ['i64', '-9223372036854775808'], ['f64', '-0'],
		['f32', '1.00000005960464477539062500000001'], ['f32', '0.1'], ['f32', '-1e-90'], ['f32', '1e99'], ['f64', '1e-'],
	]) yield { op: 'parse', to, a: operand('string', value), radix };
}

function edges(kind, pointer) {
	const values = new Map();
	const add = x => {
		const a = operand(kind, x);
		values.set(asBits(a, pointer), a);
	};
	if (!floating(kind)) {
		const { min, max } = integerBounds(kind, pointer);
		const include = value => { if (value >= min && value <= max) add(value); };
		for (const x of [min, max, 0n, 1n, 2n, -1n, 31n, 32n, 63n, 64n, 1n << 53n, 9223372586610589697n]) include(x);
		for (const type of integers) {
			const { min: lo, max: hi } = integerBounds(type);
			for (const bound of [lo, hi, 1n << 53n]) for (const delta of [-1n, 0n, 1n]) include(bound + delta);
		}
	} else {
		for (const x of [NaN, Infinity, -Infinity, 0, -0, 0.5, -0.5, 1.5, -1.5, 2 ** 24 - 1, 2 ** 24 + 1, 2 ** 53,
			1 + 2 ** -24, 1 + 3 * 2 ** -24, 2 ** -150, 2 ** -149, 2 ** -126, 2 ** -1074, 2 ** -1022,
			fromBits('f32', 0x7f7fffffn), Number.MAX_VALUE]) add(x);
		for (const type of integers) {
			const { min, max } = integerBounds(type);
			for (const end of [min, max]) {
				// Include adjacent representable floats, even when the integer
				// end itself would be rounded (e.g. UINT64_MAX -> 2^64).
				const bits = asBits(operand(kind, end));
				add(fromBits(kind, bits));
				add(fromBits(kind, bits + 1n));
				add(bits ? fromBits(kind, bits - 1n) : -fromBits(kind, 1n));
			}
		}
	}
	return [...values.values()];
}

function* crossProduct() {
	for (const pointer of [32, 64]) {
		const values = new Map(kinds.map(k => [k, edges(k, pointer)]));
		for (const [left, inputs] of values) {
			const first = pointer === 32 || left.endsWith('size');
			if (first) for (const a of inputs) {
				for (const op of ['+', '-', '++', '--', 'Math.abs', 'Math.sign', 'Math.floor', 'Math.ceil', 'Math.round',
					'Math.trunc', 'Math.sqrt', 'format', 'truthy']) yield { op, a, pointer };
				if (!floating(left)) for (const op of ['~', 'Math.clz32']) yield { op, a, pointer };
			}
			for (const [right, others] of values) {
				if (!first && !right.endsWith('size')) continue;
				for (const op of ['**', '**=', 'Math.pow']) {
					yield { op, a: operand(left, 2), b: operand(right, 3), pointer };
				}
				for (const a of inputs) {
					const modes = floating(right) ? ['implicit', 'checked'] : ['implicit', 'checked', 'trunc', 'saturate', 'wrap', 'tryFrom'];
					for (const op of modes) yield { op, a, to: right, pointer };
					yield { op: 'parse', a: operand('string', String(a.value)), to: right, pointer };
				}
				const arithmetic = ['+', '-', '*', '/', '%'];
				if (!floating(left) && !floating(right)) arithmetic.push('&', '|', '^', '<<', '>>', '>>>');
				const ops = [...arithmetic, ...arithmetic.map(op => op + '='), '<', '<=', '>', '>=', '===', '!==',
					'Math.min', 'Math.max', 'sameValueZero'];
				if (!floating(left) && !floating(right)) ops.push('Math.imul');
				// All type pairs; cover each value on both sides against the
				// corresponding edge, an opposite edge and a permuted partner.
				for (let i = 0; i < Math.max(inputs.length, others.length); i++) {
					const a = inputs[i % inputs.length];
					const partners = new Set([i % others.length, others.length - 1 - i % others.length, (i * 7 + 3) % others.length]);
					for (const index of partners) for (const op of ops) yield { op, a, b: others[index], pointer };
				}
			}
		}
	}
}

// The default, deterministic smoke set takes no sampling seed. The full
// product is streamed so later executor tests can process bounded groups.
export function* numericCases({ full = false } = {}) {
	yield* focused();
	if (full) yield* crossProduct();
}

// Generate matching source probes for the later interpreter/AOT gates.
// Each trap can be compiled in isolation. Keep the result on a known
// source line so its reported location is checkable in either form.
export function sourceForms({ op, a, b, to, radix }) {
	function make(packed) {
		function input({ kind, value }) {
			if (kind === 'string') {
				const text = JSON.stringify(value);
				return packed ? '[' + text + '][0]' : text;
			}
			const literal = Object.is(value, -0) ? '-0.0' : String(value);
			const typed = kind + '(' + literal + ')';
			return packed ? 'new PackedArray<' + kind + '>([' + typed + '])[0]' : typed;
		}
		const lhs = input(a);
		const rhs = b && input(b);
		let expression;
		let prelude = '';
		// Avoid a narrowing store that would hide a double operand's real result.
		const contextual = floating(to) && (to === 'f64' || a.kind !== 'f64' && b?.kind !== 'f64') &&
			['**', 'Math.pow', 'Math.sqrt', 'Math.sin', 'Math.cos', 'Math.tan', 'Math.log', 'Math.exp'].includes(op);
		let type = contextual ? ': ' + to : '';
		if (op === 'implicit') {
			type = ': ' + to;
			expression = lhs;
		} else if (op === 'checked') expression = to + '(' + lhs + ')';
		else if (to && ['wrap', 'saturate', 'trunc', 'tryFrom', 'parse'].includes(op)) {
			expression = to + '.' + op + '(' + lhs + (radix === undefined ? '' : ', ' + radix) + ')';
		} else if (op.startsWith('Math.')) {
			expression = op + '(' + lhs + (b ? ', ' + rhs : '') + ')';
		} else if (op === 'format') expression = 'String(' + lhs + ')';
		else if (op === 'truthy') expression = lhs + ' ? true : false';
		else if (op === 'sameValueZero') expression = '[' + lhs + '].includes(' + rhs + ')';
		else if (op === '++' || op === '--' || /^[+*/%&|^<>-]+=$/.test(op) && op !== '<=' && op !== '>=') {
			prelude = 'let lhs: ' + a.kind + ' = ' + lhs + ';\n';
			expression = b ? 'lhs ' + op + ' ' + rhs : op + 'lhs';
		} else expression = b ? lhs + ' ' + op + ' ' + rhs : op + lhs;
		const prefix = 'const actual' + type + ' = ';
		return {
			source: prelude + prefix + expression + ';\nconsole.log(actual);\n',
			line: prelude ? 2 : 1,
			column: prefix.length + 1,
		};
	}
	return { literal: make(false), packed: make(true) };
}
