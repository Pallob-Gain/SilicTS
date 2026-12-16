// SilicTS source-only range facts for numeric diagnostics. Project license not selected.
// These facts must never authorize unchecked memory access or code generation.
import { integerLayout, isFloat, machineType, numericTypes, storageType, transfer, typeFact } from './numeric-rules.mjs';

export const width = (kind, pointer) => Number(machineType(kind, pointer).slice(1));
export const layout = (kind, pointer) => integerLayout(width(kind, pointer), storageType(kind).startsWith('i'));
export const contains = (a, b) => a.lo <= b.lo && b.hi <= a.hi;
export const min = (a, b) => a < b ? a : b;
export const max = (a, b) => a > b ? a : b;
export const abs = value => value < 0 ? -value : value;

export function singleton({ kind, value }) {
	if (!isFloat(kind)) return { kind, lo: value, hi: value, factor: abs(value) || 1n };
	if (Number.isNaN(value)) return typeFact(kind);
	return { kind, lo: value, hi: value, integral: Number.isInteger(value), single: Math.fround(value) === value, mayNaN: false };
}

export function cast(a, to, pointer, op = 'implicit') {
	if (!a || !to || a.kind === to) return a;
	return transfer({ op, a, to, pointer });
}

function gcd(a, b) {
	while (b) [a, b] = [b, a % b];
	return a;
}

export function hull(a, b) {
	if (!a || !b || a.kind !== b.kind) return;
	const kind = a.kind, lo = min(a.lo, b.lo), hi = max(a.hi, b.hi);
	if (isFloat(kind)) return { kind, lo, hi, integral: a.integral && b.integral,
		single: a.single && b.single, mayNaN: a.mayNaN || b.mayNaN };
	return { kind, lo, hi, factor: gcd(a.factor, b.factor) };
}

// Missing entries carry only their declared type. No properties are retained
// from a predecessor that might not have evaluated or might have killed them.
export function join(...incoming) {
	const states = incoming.filter(Boolean);
	if (!states.length) return;
	const result = new Map(states[0]);
	for (const state of states.slice(1)) {
		for (const [place, a] of result) {
			const fact = hull(a, state.get(place));
			if (fact) {
				if (a.origin && a.origin === state.get(place).origin) fact.origin = a.origin;
				result.set(place, fact);
			} else result.delete(place);
		}
	}
	return result;
}

export function equal(a, b) {
	if (a.size !== b.size) return false;
	for (const [place, x] of a) {
		const y = b.get(place);
		if (!y || x.kind !== y.kind || x.lo !== y.lo || x.hi !== y.hi || x.factor !== y.factor || x.origin !== y.origin ||
			x.integral !== y.integral || x.mayNaN !== y.mayNaN || x.single !== y.single) return false;
	}
	return true;
}

export function thresholds(constants, pointer) {
	const limits = new Set([-1n, 0n, 1n, 1n << 20n, 1n << 24n, 1n << 53n]);
	for (const kind of numericTypes) if (!isFloat(kind)) {
		const { lo, hi } = typeFact(kind, pointer);
		limits.add(lo);
		limits.add(hi);
	}
	for (const c of constants) if (typeof c === 'bigint') {
		limits.add(c - 1n);
		limits.add(c);
		limits.add(c + 1n);
	}
	return [...limits].sort((x, y) => x < y ? -1 : x > y ? 1 : 0);
}

export function widen(previous, next, limits) {
	for (const [place, fact] of next) {
		const before = previous.get(place);
		if (!before) continue;
		const floating = isFloat(fact.kind);
		if (fact.lo < before.lo) fact.lo = floating ? -Infinity : limits.findLast(n => n <= fact.lo);
		if (fact.hi > before.hi) fact.hi = floating ? Infinity : limits.find(n => n >= fact.hi);
	}
	return next;
}

// Comparisons do not convert signed operands to unsigned, or round integers
// before comparing them to floating values. BigInt comparisons remain exact.
export function comparison(op, a, b) {
	if (!a || !b) return;
	if (op === '>' || op === '>=') return comparison(op === '>' ? '<' : '<=', b, a);
	const mayNaN = a.mayNaN || b.mayNaN;
	if (op === '<') return a.lo >= b.hi ? false : !mayNaN && a.hi < b.lo ? true : undefined;
	if (op === '<=') return a.lo > b.hi ? false : !mayNaN && a.hi <= b.lo ? true : undefined;
	const negative = op === '!=' || op === '!==';
	if (a.hi < b.lo || a.lo > b.hi) return negative;
	// The two intervals can overlap without sharing an integer, e.g.
	// Uint8Array.includes(0.5). Comparisons never truncate the search key.
	if ((!isFloat(a.kind) || a.integral || !isFloat(b.kind) || b.integral) &&
		((isFloat(a.kind) && Math.ceil(a.lo) > Math.floor(a.hi)) ||
		 (isFloat(b.kind) && Math.ceil(b.lo) > Math.floor(b.hi)))) return negative;
	if (!mayNaN && a.lo === a.hi && b.lo === b.hi) return !negative;
}

// Refine the true or false edge separately. A false ordered comparison
// cannot establish the complementary bound if the other operand may be NaN.
export function refine(a, op, b, truth) {
	const equality = ['==', '===', '!=', '!=='].includes(op);
	if (op === '!=' || op === '!==') truth = !truth;
	const floating = isFloat(a.kind);
	const fact = { ...a };
	if (!truth && b.mayNaN) return fact;
	if (truth && floating) fact.mayNaN = false;
	if (!truth && equality) {
		if (!floating && b.lo === b.hi) {
			if (a.lo >= b.lo && a.lo <= b.lo) fact.lo++;
			if (a.hi >= b.hi && a.hi <= b.hi) fact.hi--;
		}
	} else {
		const edge = truth ? op : ({ '<': '>=', '<=': '>', '>': '<=', '>=': '<' })[op];
		if (equality || edge === '>' || edge === '>=') {
			if (floating) fact.lo = Math.max(a.lo, Number(b.lo));
			else if (b.lo >= a.lo && b.lo <= a.hi) {
				const bound = typeof b.lo === 'number' ? BigInt(Math.ceil(b.lo)) : b.lo;
				fact.lo = edge === '>' && bound <= b.lo ? bound + 1n : bound;
			}
		}
		if (equality || edge === '<' || edge === '<=') {
			if (floating) fact.hi = Math.min(a.hi, Number(b.hi));
			else if (b.hi >= a.lo && b.hi <= a.hi) {
				const bound = typeof b.hi === 'number' ? BigInt(Math.floor(b.hi)) : b.hi;
				fact.hi = edge === '<' && bound >= b.hi ? bound - 1n : bound;
			}
		}
		if (equality && floating) {
			fact.integral ||= !isFloat(b.kind) || b.integral;
			fact.single ||= b.single === true;
		}
	}
	if (fact.lo <= fact.hi) return fact;
	return fact.mayNaN ? a : undefined;
}
