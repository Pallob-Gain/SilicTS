// SilicTS break and continue with a label. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { check } from './helpers/numeric-machine.mjs';
import { compareTyped } from './typed-executors.mjs';

const compile = source => compileSourceArtifact(source, { fileName: 'labels.ts' }).binary;

test('a label adds nothing to the code of a loop', () => {
	// The outer loop ends right after the inner one, so both jumps mean the same.
	const inner = 'for (let j: int = 0; j < n; j++) { if (j > i) NEXT; s += b[i * 16 + j]!; }';
	const outer = 'LABEL for (let i: int = 0; i < n; i++)';
	for (const body of [
		`${outer} { ${inner} }`,
		`${outer} { for (const x of b) { if (x > i) NEXT; s += x; } }`,
		`${outer} { let j: int = 0; while (true) { if (j >= i) NEXT; s += b[j]!; j++; } }`,
		`${outer} { let j: int = 0; do { if (b[j] === i) NEXT; j++; } while (j < 9); }`,
		`${outer} { try { ${inner} } catch (e) { s = -1; } }`,
		`${outer} { try { s += i; } finally { ${inner} } }`,
		`try { ${outer} { ${inner} } } finally { s++; }`,
		`l.forEach(x => { ${outer} { ${inner} s += x; } });`.replace('s += x; ', ''),
		`${outer} { const m = new Map<int, int>([[1, i], [2, 3]]); for (const [k, v] of m) { if (k > i) NEXT; s += v; } }`,
		`const o = { v: 0 }; ${outer} { for (let j: int = 0; j < n; j++) { if (j > i) NEXT; o.v += j; } } s = o.v;`,
	]) for (const form of ['', 'async ']) {
		const code = (label, next) => compile(`const b = new Uint8Array(256), l: int[] = [1, 2, 3];
${form}function f(n: int) { let s: int = 0; ${body.replaceAll('LABEL', label).replaceAll('NEXT', next)} return s; }
${form ? 'async function main() { console.log(await f(16)); } main();' : 'console.log(f(16));'}`);
		assert.ok(code('outer:', 'continue outer').equals(code('', 'break')), form + body);
	}
	// Code that the compiler replaces only when it knows the whole loop.
	for (const source of [
		`function* count(n: int): Generator<int> { let i: int = 0; LABEL while (i < n) { yield i; i++; } }
let s: int = 0; for (const x of count(9)) s += x; console.log(s);`,
		`function* odd(n: int): Generator<int> { LABEL for (let i: int = 0; i < n; i++) { if ((i & 1) === 0) continue NAME; yield i; } }
let s: int = 0; LABEL for (const x of odd(9)) { if (x === 5) continue NAME; s += x; } console.log(s);`,
		`function f(n: int) { let s: int = 0;
	const steps = { [Symbol.iterator]() { let i: int = 0; return { next() { i++; return i < n ? { done: false as const, value: i } : { done: true as const, value: undefined }; } }; } };
	LABEL for (const x of steps) { if (x === 5) continue NAME; s += x; } return s; }
console.log(f(9));`,
		`function run(mode: string, n: int): int {
	let s: int = 0;
	for (let i: int = 0; i < n; i++) {
		s += i;
		LABEL switch (mode) { case 'alpha': s += 1; break NAME; case 'beta': s += 2; break NAME; case 'gamma': s ^= 3; break NAME; default: s += 5; }
	}
	return s;
}
for (const mode of ['alpha', 'beta', 'gamma', 'other']) console.log(run(mode, 100));`,
		`function f(n: int, l: int[]): int {
	let s: int = 0;
	kind: switch (n) {
		case 0:
			try { s += l[0]!; if (s > 5) break NAME; for (const x of l) if (x === s) break kind; s += l[2]!; }
			finally { s = (s * 3 + n) & 255; }
			s += 1000;
	}
	return s;
}
console.log(f(0, [1, 2, 3]), f(0, [6, 2, 3]));`.replace('NAME', 'NAMEkind'),
	]) assert.ok(compile(source.replaceAll('LABEL', 'outer: again:').replaceAll('NAMEkind', 'kind').replaceAll('NAME', 'outer')).equals(compile(source.replaceAll('LABEL', '').replaceAll(' NAMEkind', '').replaceAll(' NAME', ''))), source);
	for (const [labelled, plain] of [
		['outer: for (const x of b) { if (x === 9) continue outer; if (x > 90) break outer; s += x; }', 'for (const x of b) { if (x === 9) continue; if (x > 90) break; s += x; }'],
		['unused: for (const x of b) s += x;', 'for (const x of b) s += x;'],
		['block: { if (n > 3) { s = 1; break block; } s = 2; }', 'if (n > 3) { s = 1; } else { s = 2; }'],
	]) {
		const code = body => compile(`const b = new Uint8Array(256); function f(n: int) { let s: int = 0; ${body} return s; } console.log(f(16));`).length;
		assert.ok(code(labelled) <= code(plain), labelled);
	}
});

test('a method can leave a block or a switch with a label and stays a direct call', { timeout: 420000 }, t => compareTyped(t, `
class Small { get(n: int): int { return n; } }
class Large { get(n: int): int { return n * 100; } }
function choose(n: int) {
	pick: {
		if (n === 0) break pick;
		kind: switch (n) { case 1: return new Small(); case 2: break pick; case 3: break kind; default: return new Large(); }
		return new Small();
	}
	return new Large();
}
let s = ''; for (let i: int = 0; i < 6; i++) s += choose(i).get(i) + ' ';
console.log(s);
`, ['0 1 200 3 400 500 '], () => {}));

test('an expanded callback or method can use the labels of its caller again', { timeout: 420000 }, t => compareTyped(t, `
const l: int[] = [1, 2, 3, 4]; let s = '';
outer: for (const x of l) {
	l.forEach(y => { outer: for (const z of l) { for (const w of l) { if (w === y) continue outer; if (z > x) break outer; s += x + '' + y + z + w + ' '; } } });
	if (x === 2) break outer;
}
console.log(s);
class Grid { extra: int = 1; find(k: int): int { let r: int = 0; outer: for (let i: int = 0; i < 9; i++) for (let j: int = 0; j < 9; j++) if (i * j === k) { r = i * 10 + j; break outer; } return r + this.extra; } }
const grid = new Grid(); let sum: int = 0;
outer: for (let i: int = 0; i < 9; i++) for (let j: int = 0; j < 3; j++) { sum += grid.find(i * j); if (sum > 300) break outer; if (j > 1) continue outer; }
console.log(sum, l.map(v => { outer: for (;;) { for (;;) { if (v > 2) break outer; return v; } } return -v; }).join());
`, ['1211 1311 1312 1411 1412 1413 2211 2221 2311 2312 2321 2322 2411 2412 2413 2421 2422 2423 ', '309 1,2,-3,-4'], () => {}));

test('a jump out of a finally block replaces the first way out in every copy of the block', { timeout: 420000 }, t => compareTyped(t, `
let s = '';
function fail(i: int): int { if (i % 3 === 1) throw new Error('e' + i); return i; }
function loop(stop: int) {
	outer: for (let i: int = 0; i < 7; i++) {
		try { s += i; if (i === 5) continue; if (i === 6) return 'returned'; fail(i); s += '.'; }
		finally { for (let j: int = 0; j < 9; j++) { if (j > i) continue outer; if (i === stop) break outer; s += j; if (j === 2) break; } s += '|'; }
		s += '+';
	}
	return 'end';
}
for (const stop of [3, 9]) {
	try { console.log(loop(stop), s); } catch (e) { console.log(e.message, s); }
	s = '';
}
function nested(n: int): int {
	let k: int = 0;
	outer: while (k < 20) {
		k++;
		try {
			block: { try { if (k % 4 === 0) break outer; if (k % 4 === n) return k; k += fail(k); } finally { if (k === 2) continue outer; if (k > 9) break block; k++; } k += 100; }
			k++;
		} catch (e) { s += e.message; if (k > 6) break outer; } finally { s += k + ' '; if (k === 7) return -k; }
	}
	return k * 1000;
}
for (const n of [0, 1, 2, 3]) { const r = nested(n); console.log(r, s); s = ''; }
async function wait(i: int) { await 0; return fail(i); }
async function waits() {
	outer: for (let i: int = 0; i < 6; i++) {
		try { s += await wait(i); } finally { for (const j of [1, 2, 3]) { if (j === i) continue outer; s += await wait(j * 3); if (i === 4) break outer; } }
		s += '+';
	}
	console.log(s);
}
waits();
`, ['end 0.01012.012|+3.', 'e4 0.01012.012|+3.012|+4012|', '108000 e12 108 ', '1 2 ', '108000 e12 108 ', '3 e12 4 ', '0369+233363'], () => {}));

// "big" does not fit its place and "small" does. Without a label both are known.
test('the ranges of a loop with a label are as exact as without one', () => {
	const cases = {
		'let k: i32 = 0; outer: for (let i: i32 = 0; i < 10; i++) for (let j: i32 = 0; j < 10; j++) if (j === n) { k = VALUE; break outer; } const r: u8 = k;': [255, 256],
		'let k: i32 = 0; outer: for (let i: i32 = 0; i < 10; i++) { const r: u8 = k; for (let j: i32 = 0; j < 10; j++) if (j === n) { k = VALUE; continue outer; } k = 0; }': [255, 256],
		'outer: for (let i: i32 = 0; i < 10; i++) for (let j: i32 = 0; j < 10; j++) { if (j > i) continue outer; const r: u8 = i * VALUE + j; }': [27, 28],
		'let k: i32 = 0; skip: { if (n > 3) break skip; k = VALUE; if (n > 2) break skip; k = 1; } const r: u8 = k;': [255, 256],
		'let k: i32 = 0; choice: switch (n) { case 1: for (;;) { k = VALUE; break choice; } default: k = 2; } const r: u8 = k;': [255, 256],
		'let k: i32 = 0; outer: for (;;) { switch (n) { case 1: k = VALUE; break outer; case 2: k = 1; continue outer; default: k = 2; } k = 0; } const r: u8 = k;': [255, 256],
		'let k: i32 = 0; a: for (let i: i32 = 0; i < 9; i++) { b: for (;;) { for (;;) { if (n > 1) continue a; if (n > 0) { k = VALUE; break b; } break a; } } } const r: u8 = k;': [255, 256],
		'let k: i32 = 0; a: b: for (let i: i32 = 0; i < 9; i++) for (;;) { if (n > 1) continue a; k = VALUE; if (n > 0) continue b; k = 0; break a; } const r: u8 = k;': [255, 256],
		'let k: i32 = 0; a: do { while (n > 0) { k = VALUE; continue a; } k = 1; } while (k < 5); const r: u8 = k;': [255, 256],
		'let k: i32 = 0; outer: for (let i: i32 = 0; i < n; i++) { try { for (;;) { k = 999; break outer; } } finally { k = VALUE; } } const r: u8 = k;': [255, 256],
		'let k: i32 = 0; outer: for (let i: i32 = 0; i < n; i++) { try { for (;;) { k = VALUE; if (n > i) break outer; k = 0; } } catch (e) { k = 0; } } const r: u8 = k;': [255, 256],
	};
	for (const [body, [small, big]] of Object.entries(cases)) for (const [value, warned] of [[small, false], [big, true]]) {
		const { codes, diagnostics } = check(`function f(n: i32): void { ${body.replace('VALUE', value)} }`, { softwareDouble: true });
		assert.deepEqual(codes, []);
		assert.equal(diagnostics.some(item => item.code === 98101), warned, body + ' ' + value);
	}
});

test('a wrong label is an error', () => {
	for (const source of [
		'outer: for (;;) { outer: for (;;) break outer; }',
		'for (;;) { break missing; }',
		'block: { for (;;) continue block; }',
		'outer: for (const x of [1]) [1].forEach(y => { break outer; });',
	]) assert.throws(() => compile(source), /[Ll]abel|target/, source);
});
