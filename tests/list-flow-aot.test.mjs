// SilicTS lists across functions and callbacks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { VALUE } from '../compiler/library.mjs';
import { instructionOffset } from './package-sections.mjs';
import { callbackProgram, listProgram, nodeLogs, recordProgram } from './list-programs.mjs';
import { compareTyped } from './typed-executors.mjs';
import { nativeFunctions } from './native-ir.mjs';

const fixture = `
interface Point { x: f32; y: f32; }
function total(v: i32[]): i32 { let t: i32 = 0; v.forEach(x => { t += x; }); return t; }
function weighted(v: i32[]): i32 { let t: i32 = 0; v.forEach((x, i) => { if (x < 0) return; if (i === 3) { t += 100; return; } t += x * i; }); return t; }
function firstBig(v: i32[], limit: i32): i32 { const at = v.findIndex(x => x > limit); return at < 0 ? -1 : v[at]; }
function names(v: string[]): string { return v.map((x, i) => x + i).filter(x => x !== 'b1').join('|'); }
function longest(v: string[]): string { return v.reduce((a, b) => { if (b.length > a.length) return b; return a; }, ''); }
function sums(p: Point[]): f32 { let s: f32 = 0; p.forEach(({ x, y }) => { s += x * y; }); return s; }
function safe(v: i32[]): string {
	let log = '';
	v.forEach(x => {
		try { if (x === 2) return; if (x === 3) throw new Error('three'); log += 'v' + x; }
		catch (e) { log += 'c' + x; return; }
		finally { log += 'f'; }
		log += 'e';
	});
	return log;
}
function shrink(v: i32[]): string { let s = ''; v.forEach((x, i, a) => { s += x; if (i === 1) a.pop(); }); return s; }
function closures(v: i32[]): i32 { const fs: (() => i32)[] = []; v.forEach((x, i) => { let y: i32 = x; fs.push(() => { y += i; return y; }); }); let t: i32 = 0; for (const f of fs) t = t * 10 + f() + f(); return t; }
function nested(v: i32[]): i32 { let n: i32 = 0; v.forEach(a => v.forEach(b => { if (a === b) return; n += a * b; })); return n; }
function order(v: i32[]): i32 { let t: i32 = 1; const r: i32 = t + v.reduce((a, x) => { t += 10; return a + x; }, 0) + t; return r; }
function product(v: i32[]): i32 { return v.reduce((a, x) => a * x); }
function has(v: i32[], n: i32): boolean { return v.some(x => { const twice = x * 2; return twice === n; }); }
function all(v: i32[]): boolean { return v.every(x => { return x > 0; }); }
function find(p: Point[], y: f32): f32 { const q = p.find(p => p.y === y); return q === undefined ? -1 : q.x; }
function twice(x: i32): i32 { return x * 2; }
function arg(v: i32[]): i32 { let n: i32 = 0; v.forEach(function (x) { x += 1; n += x; }); return n; }
class Box { readonly items: i32[] = []; sum: i32 = 0; add(n: i32): void { this.items.push(n); } run(): i32 { this.items.forEach(x => { this.sum += x; }); return this.sum; } }
const ints: i32[] = [1, 2, 3, 4, 5];
const strs = ['a', 'b', 'ccc'];
const pts: Point[] = [{ x: 1, y: 2 }, { x: 3, y: 4 }];
console.log(total(ints), weighted(ints), firstBig(ints, 3), firstBig(ints, 30));
console.log(names(strs), longest(strs), sums(pts), safe(ints));
const other: i32[] = [1, 2, 3, 4];
console.log(shrink(other), other.length, closures(ints), nested(ints), order(ints));
console.log(product(ints), has(ints, 8), has(ints, 7), all(ints), find(pts, 4), find(pts, 5), arg(ints));
const box = new Box(); box.add(4); box.add(5); console.log(box.run(), box.run());
const doubled = ints.map(twice); console.log(doubled.length, doubled[4], doubled.map(x => { const y = x + 1; return y; })[0]);
const empty: i32[] = [];
try { product(empty); } catch (e) { console.log((e as Error).message); }
let mod: i32 = 0; ints.forEach(x => { mod += x; }); console.log(mod);
console.log(ints.map((x, i) => ({ x, i })).filter(p => p.i > 2).map(p => p.x).join(','));
function plus(v: i32[]): i32 { let t: i32 = 0; for (const x of v) t += x; return t; }
function at(v: f32[], i: i32): f32 { return v[i]; }
function fill(v: i32[]): void { for (let i: i32 = 0; i < v.length; i++) v[i] = i; }
class Bag { readonly items: i32[] = []; add(x: i32): void { this.items.push(x); } total(): i32 { return plus(this.items); } }
function make(n: i32): i32[] { const v: i32[] = []; for (let i: i32 = 0; i < n; i++) v.push(i); return v; }
const base = [1, 2, 3];
fill(base);
const bag = new Bag(); bag.add(4); bag.add(5);
console.log(plus(base), at([1, 2.5], 1), bag.total(), plus(make(4)));
let shared: i32[] = [4, 4]; function set(): void { shared = make(3); } set(); console.log(plus(shared), shared.map(x => x * 2).length);
const escaped: i32[] = [1, 2]; console.log(JSON.stringify(escaped), escaped.length);
const m: f32[][] = [[1, 2], [3, 4]]; function cell(a: f32[][], i: i32, j: i32): f32 { return a[i][j] * a[j][i]; } console.log(cell(m, 0, 1));

function pass(f: (v: i32[]) => i32, v: i32[]): i32 { return f(v); }
function limit(v: i32[] = [9, 8]): i32 { return v.length; }
abstract class Shape { protected readonly sides: f32[]; constructor(sides: f32[]) { this.sides = sides; } abstract area(): f32; get first(): f32 { return this.sides[0]; } }
class Rect extends Shape { area(): f32 { return this.sides[0] * this.sides[1]; } }
function lists<T>(n: i32, make: (i: i32) => T): T[] { const all: T[] = []; for (let i: i32 = 0; i < n; i++) all.push(make(i)); return all; }
const rect: Shape = new Rect([2, 2.5]);
console.log(pass(total, [5, 6]), limit(), limit([1]), rect.area(), rect.first, plus(lists(3, i => i32(i * 4))));
function late(v: i32[]): i32 { let n: i32 = 0; v.forEach(x => { v[v.length - 1] = 50; n += x; }); return n; }
function gap(v: i32[]): string { return String(v.find((x, i) => { if (i === 0) v.pop(); return x === 3; })) + v.length; }
console.log(late([1, 2, 3]), gap([1, 3, 3]));
function flags(v: boolean[]): i32 { let n: i32 = 0; v.forEach((on, i) => { if (on) n += i; }); return n; }
const on: boolean[] = [true, false, true]; on.push(true); console.log(flags(on), on.filter(x => x).length, on.map(x => !x)[1]);
`;

function operations(source) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'lists.ts' });
	return sourceMap.functions.flatMap(({ id }) => {
		const base = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) =>
			({ op: binary[base + pc * 8], b: binary.readUInt16LE(base + pc * 8 + 2) }));
	});
}
const value = (code, ...selectors) => code.filter(i => i.op === OP.VALUE_OP && selectors.includes(i.b)).length;
const compact = source => value(operations(source), VALUE.PRIMITIVE_LIST, VALUE.NUMBER_LIST);

test('a list keeps compact storage through every place that holds it', () => {
	for (const [source, count] of [
		['function f(v: i32[]): i32 { return v[0]; } console.log(f([1]), f([2, 3]));', 2],
		['function f(): f32[] { return [1, 2]; } const v = f(); v[0] = 3; console.log(v[0]);', 1],
		['let v: i32[] = [1]; function f(): void { v = [2, 3]; } f(); console.log(v.length);', 2],
		// The instance is built in place, so the package has no constructor with a second list.
		['class A { private readonly v: i32[] = []; add(x: i32): i32 { return this.v.push(x); } } console.log(new A().add(1));', 1],
		['const r = { v: [1, 2] }; function f(): i32 { r.v[1] = 3; return r.v[1]; } console.log(f());', 1],
		['const v: i32[] = [1]; const f = (): i32 => v.push(2); console.log(f(), f());', 1],
		['function f<T>(v: T[]): i32 { return v.length; } console.log(f<i32>([1]), f<boolean>([true]));', 0],
		['const rows: f32[][] = [[1, 2], [3]]; for (const row of rows) for (const x of row) console.log(x);', 2],
		['const v: i32[] = [1, 2]; let n: i32 = 0; v.forEach(x => { n += x; }); console.log(n);', 1],
		['function twice(x: i32): i32 { return x * 2; } const v: i32[] = [1]; console.log(v.some(x => twice(x) > 1));', 1],
		// The result of the first call is the source of the second.
		['function f(v: i32[], n: i32): i32[] { return v.filter(x => x > n); } console.log(f(f([1, 2], 0), 1).length);', 2],
		['function f(v: i32[]): i32[] { return v.map(x => x * 2); } console.log(f(f([1, 2])).length);', 2],
	]) assert.equal(compact(source), count, source);
});

test('one unsupported use keeps ordinary storage for the whole set', () => {
	for (const source of [
		'function f(v: i32[]): string { return v.join(); } const v: i32[] = [1]; v.push(2); console.log(f(v));',
		'function f(v: i32[]): i32 { return v.length; } console.log(f([1]), f(JSON.parse<i32[]>("[1]")));',
		'class A { v: i32[] = [1]; } const a = new A(); a.v.reverse(); console.log(a.v[0]);',
		'let v: i32[] = [1]; v = v.slice(); console.log(v.length);',
		'function f(v?: i32[]): i32 { return v?.length ?? 0; } console.log(f([1]), f());',
		'const v: i32[] = [1, 2]; const [a, b] = v; console.log(a, b);',
		'const v: i32[] = [1, 2]; for (const i in v) console.log(i);',
	]) assert.equal(compact(source), 0, source);
});

test('records from several literals keep one checked layout', () => {
	const count = (source, op) => operations(source).filter(i => i.op === op).length;
	const type = 'interface P { x: f32; y: f32; } ';
	const sum = type + 'function sum(v: P[]): f32 { let n: f32 = 0; for (const p of v) n += p.x * p.y; return n; } ';
	assert.equal(count(sum + 'console.log(sum([{ x: 1, y: 2 }, { x: 3, y: 4 }]));', OP.FIELD_GET), 2);
	// The order of the properties makes no difference. A value from outside keeps the property reads.
	assert.equal(count(sum + 'console.log(sum([{ x: 1, y: 2 }, { y: 4, x: 3 }]));', OP.FIELD_GET), 2);
	assert.equal(count(sum + 'console.log(sum([{ x: 1, y: 2 }]), sum(JSON.parse<P[]>("[]")));', OP.FIELD_GET), 0);
});

test('an array callback runs inside its caller', () => {
	const calls = source => operations(source).filter(i => [OP.CLOSURE, OP.INVOKE, OP.INVOKE_METHOD].includes(i.op)).length;
	const v = 'const v: string[] = ["a", "b"]; let n: i32 = 0; ';
	assert.equal(calls(v + 'v.forEach(x => { n += x.length; }); console.log(n);'), 0);
	assert.equal(calls(v + 'console.log(v.map(x => { if (x === "a") return n; n++; return n; }).length);'), 0);
	// A named function is still called.
	assert.ok(calls(v + 'function add(x: string): void { n += x.length; } v.forEach(add); console.log(n);') > 0);
	// The captured variable stays in a register.
	assert.ok(!operations('function f(v: string[]): i32 { let t: i32 = 0; v.forEach(x => { t += x.length; }); return t; } console.log(f(["a"]));')
		.some(i => i.op === OP.CELL));
});

test('lists and callbacks match Node, the interpreter and LLVM', { timeout: 300_000 }, t =>
	compareTyped(t, fixture, nodeLogs(fixture), () => {}));

// The verifier follows both ends of a finally and the exit of an endless
// loop. The result of the callback must have a value on each such path.
const exits = `
function doubled(v: i32[]): i32[] { return v.map(x => { try { if (x === 2) return 50; } finally { log += 'f'; } return x; }); }
function stepped(v: i32[]): i32[] { return v.map(x => { let n = x; while (true) { n += 3; if (n > 9) return n; } }); }
function nested(v: i32[]): i32[] {
	return v.map(x => {
		try {
			try { if (x === 1) return x * 7; if (x === 2) throw new Error('two'); }
			finally { log += 'i'; if (x === 3) return 33; }
		} catch (error) { log += error.message; return 22; }
		finally { log += 'o'; }
		return x;
	});
}
function kept(v: i32[]): i32[] { return v.filter(x => { let n = x; do { n += 3; if (n > 9) return n === 10; } while (true); }); }
function found(v: i32[]): i32 { return v.find(x => { for (const y of v) { try { if (y === 2) return x === y; } finally { log += y; } } return false; }) ?? -1; }
function placed(v: string[]): i32 { return v.findIndex(x => { for (;;) { try { return x === 'c'; } finally { log += x; } } }); }
function any(v: i32[]): boolean { return v.some(x => { if (true) return x > 2; }); }
function all(v: i32[]): boolean { return v.every(x => { outer: while (true) { for (const y of v) { if (y > x) continue outer; if (y === x) return x < 3; } } }); }
function folded(v: i32[]): i32 { return v.reduce((a, x) => { try { if (x === 2) return a * 5; } finally { log += a; } return a + x; }); }
function joined(v: string[]): string { return v.reduce((a, x) => { switch (x) { case 'b': try { return a; } finally { log += '!'; } default: return a + x; } }, '<'); }
let log = '';
const v: i32[] = [1, 2, 3, 4], s = ['a', 'b', 'c'];
console.log(doubled(v).join(), stepped(v).join(), nested(v).join(), kept(v).join(), log); log = '';
console.log(found(v), placed(s), any(v), all(v), folded(v), joined(s), log);
`;
const generated = `
function* upto(n: i32): Generator<i32, void, void> { try { for (let i: i32 = 0; i < n; i++) yield i; } finally { log += 'u'; } }
let log = '';
const v: i32[] = [1, 2, 3];
console.log(v.map(x => { for (const y of upto(9)) { if (y > x) return y * 2; } return x; }).join(),
	v.filter(x => { for (const y of upto(9)) { try { if (y > x) return y > 2; } finally { log += y; } } return false; }).join(),
	v.find(x => { for (const y of upto(2)) if (y === x) return true; return false; }),
	v.some(x => { for (const y of upto(3)) { if (y === 2) return x === y; } return false; }),
	v.reduce((a, x) => { for (const y of upto(4)) if (y === x) return a + y; return a; }, 10), log);
`;
for (const [name, source] of [['a finally or an endless loop', exits], ['a generator loop', generated]]) {
	test(`a callback inside its caller returns out of ${name}`, { timeout: 300_000 }, t =>
		compareTyped(t, source, nodeLogs(source), () => {}));
}

// A map leaves a hole where its callback removed an element. Every callback
// method except find and findIndex skips it, inlined or not.
const holes = `
function short(): string[] { const v = ['a', 'b', 'c']; return v.map((x, i) => { if (i === 0) v.pop(); return x + 1; }); }
function count(v: string[]): i32 { let n: i32 = 0; v.forEach(x => { n++; }); return n; }
class Queue {
	private readonly items: i32[] = [4, 5, 6];
	private take(x: i32): i32 { this.items.pop(); return x; }
	all(): i32[] { return this.items.map(x => this.take(x)); }
}
const w = short();
function add(x: string): void { named++; }
let named: i32 = 0; w.forEach(add);
console.log(w.length, count(w), count(['x']), named);
console.log(w.filter(x => x !== 'q').length, w.some(x => { return x.length === 0; }), w.every(x => { return x.length === 2; }), w.reduce((a, x) => { return a + x; }, '<'));
console.log(count(w.map(x => x + '!')), w.map(x => x.length).reduce((a, x) => a + x), count(w.slice(1)), w.findIndex(x => { return x === undefined; }));
const items = new Queue().all(), more = items.map(x => x * 2);
let sum: i32 = 0; items.forEach(x => { sum += x; }); more.forEach(x => { sum += x; });
console.log(items.length, more.length, sum, items.reduce((a, x) => a + x));
// The first element that exists starts a reduction without a seed.
w.shift(); w.push('z'); w.shift(); console.log(w.length, w.reduce((a, x) => a + x));
w.pop(); try { w.reduce((a, x) => a + x); } catch (error) { console.log(error.message); }
// A stored undefined is an element. The loop does not tell it from a hole.
const u: (string | undefined)[] = ['a', undefined, 'c'], k = u.map((x, i) => { if (i === 0) u.pop(); return x; });
let seen: i32 = 0; k.forEach(x => { seen++; }); for (const x of k) seen += x === undefined ? 10 : 100;
console.log(k.length, seen);
const open = JSON.parse<i32[]>('[1,2,3]'), held = open.map((x, i) => { if (i === 0) open.pop(); return x; });
let total: i32 = 0; held.forEach(x => { total += x; }); console.log(held.length, total, held.reduce((a, x) => a + x));
`;
test('array callbacks skip the holes that a map leaves', { timeout: 300_000 }, t =>
	compareTyped(t, holes, nodeLogs(holes), () => {}));

// Without a compact receiver, a named predicate runs in a library function.
// Its result is an ordinary list, whatever the program does with it later.
test('a filter that a library function runs returns an ordinary list', { timeout: 300_000 }, t => compareTyped(t, {
	source: `
		import { tail } from './tail.js';
		function big(e: int): boolean { return e > 1; }
		class Limit { constructor(readonly min: int) {} keep = (e: int): boolean => e > this.min; of(d: int[]): int[] { const k = d.slice().filter(this.keep); k.push(8); return k; } }
		function kept(d: int[], keep: (e: int) => boolean): string { const k = d.filter(keep); k.push(9); for (const x of k) sum += x; return k.length + ' ' + k[1] + ' ' + k.at(-1) + ' ' + k.pop(); }
		const d: int[] = [1, 3, 2]; let sum: int = 0;
		const copied = d.slice().filter(big), joined = d.concat([]).filter(big).filter(x => x > 2), shown = d.filter(big);
		copied.push(3); joined.push(5); shown.push(7);
		console.log(JSON.stringify(d), copied.length, joined.length, joined[1], shown.length, shown[0] + shown[2]);
		console.log(kept(d, big), kept([4, 5], x => x > 4), sum, new Limit(2).of(d).length, tail([1.5, 3, 0.25], 1));
		let again = d.slice(); for (let i = 0; i < 2; i++) again = again.filter(big); again.push(4);
		console.log(again.join(), again.map(x => x * 2)[2], again.filter(x => x > 3).length);
	`,
	files: { 'tail.js': '/** @param {number[]} d @param {int} n */ export function tail(d, n) { const l = d.slice(), k = l.filter(e => e > n); k.push(0.5); return k.length + k[2]; }' },
}, ['[1,3,2] 3 2 5 3 10', '3 2 9 9 2 9 9 9 28 2 3.5', '3,2,4 8 1'], () => {}));

test('only an array that can have a hole is tested for one', () => {
	const tests = source => value(operations(source), VALUE.HAS);
	const each = 'let n: i32 = 0; w.forEach(x => { n++; }); console.log(n);';
	assert.equal(tests(`const v = ['a', 'b']; const w = v.map(x => { return x + 1; }); ${each}`), 0);
	assert.equal(tests(`const v: i32[] = [1, 2]; v.pop(); const w = v.map(x => x + v.length); ${each}`), 0);
	assert.equal(tests(`const v = ['a', 'b']; v.pop(); const w = v.filter(x => { v.pop(); return x !== 'a'; }); ${each}`), 0);
	assert.equal(tests(`const v = ['a', 'b']; const w = v.map(x => { v.pop(); return x; }); ${each}`), 1);
	assert.equal(tests(`const v = ['a', 'b']; const w = v.map(x => { v.pop(); return x; }).slice(1); ${each}`), 1);
	// The hole of one array reaches every array made from it.
	assert.equal(tests(`const v = ['a', 'b']; const m = v.map(x => { v.pop(); return x; }), w = m.map(x => x.length); ${each}`), 2);
});

// The loop reads v[i], which has no value of the element type to return.
// A program with a generator tests for an own iterator first.
for (const [name, generator] of [['', ''], [' beside a generator', 'function* one(): Generator<i32, void, void> { yield 1; } for (const x of one()) n += x - 1;']]) {
	test(`a loop over a hole${name} traps where the element type excludes undefined`, { timeout: 300_000 }, t =>
		compareTyped(t, `const v = ['a', 'b', 'c']; const w = v.map((x, i) => { if (i === 0) v.pop(); return x; });
			let n: i32 = 0; w.forEach(x => { n++; }); ${generator} console.log(w.length, n);
			const u: (string | undefined)[] = ['a', 'b'], k = u.map(x => { u.pop(); return x; });
			for (const x of k) console.log(x ?? 'none');
			try { for (const x of w) console.log(x); } catch (error) { console.log('caught'); }`,
		['3 2', 'a', 'none', 'a', 'b'], () => {}, 'panic: index 2.0 outside sequence of length 3'));
}

for (const [make, seeds] of [[listProgram, [3, 11, 29]], [recordProgram, [2, 7, 13]], [callbackProgram, [1, 10, 13]]]) for (const seed of seeds) {
	test(`${make.name} ${seed} matches Node, the interpreter and LLVM`, { timeout: 300_000 }, t => {
		const source = make(seed);
		return compareTyped(t, source, nodeLogs(source), () => {});
	});
}

// Loops whose elements cross a call. Each must leave the runtime out of an
// ordinary step, or ask it once.
const native = `
interface Point { x: f32; y: f32; n: i32; }
function sort(v: i32[]): void {
	for (let i: i32 = 1; i < v.length; i++) {
		const x = v[i]; let j: i32 = i - 1;
		while (j >= 0 && v[j] > x) { v[j + 1] = v[j]; j--; }
		v[j + 1] = x;
	}
}
function cells(a: f32[][], n: i32): f32 { let s: f32 = 0; for (let i: i32 = 0; i < n; i++) for (let j: i32 = 0; j < n; j++) s += a[i][j] * a[j][i]; return s; }
function widths(a: f32[][]): i32 { let s: i32 = 0; for (let i: i32 = 0; i < a.length; i++) s = s * 10 + a[i].length + i32(a[i][0]); return s; }
function dots(p: Point[]): f32 { let s: f32 = 0; for (const q of p) { s += q.x * q.y; q.n += 1; } return s; }
function count(v: i32[], bins: i32[]): void { for (let i: i32 = 0; i < v.length; i++) bins[v[i]] += 1; }
function fill<T>(v: T[], x: T, n: i32): void { for (let i: i32 = 0; i < n; i++) v.push(x); }
function squares(n: i32): i32[] { const v: i32[] = []; for (let i: i32 = 0; i < n; i++) v.push(i * i); return v; }
function halves(n: i32): f64[] { const v: f64[] = []; for (let i: i32 = 0; i < n; i++) v.push(f64(i) / 2); return v; }
function grown(v: i32[]): i32 { let s: i32 = 0; for (let i: i32 = 0; i < 6; i++) s = s * 3 + v.push(i); return s; }
function mixed(a: f32[][], row: f32[]): f32 {
	let s: f32 = 0;
	for (let i: i32 = 0; i < a.length; i++) { s += a[i][1]; a[i][1] = s; if (i === 1) a[i] = row; a[i].push(s); s += a[i][a[i].length - 1]; }
	return s;
}
function positive(v: i32[]): i32[] { const out: i32[] = []; for (const x of v) if (x > 0) out.push(x * 2); return out; }
function same(v: i32[]): i32 { const out = v; let s: i32 = 0; for (let i: i32 = 0; i < v.length && i < 40; i++) { if (i % 3 === 0) out.push(v[i]); s = (s * 2 + v[v.length - 1]) % 9973; } return s; }
function either(v: i32[], own: boolean): i32 {
	const made: i32[] = [], other = own ? made : v;
	made.push(1);
	let s: i32 = 0;
	for (let i: i32 = 0; i < 40 && i < v.length; i++) { made.push(other[i % other.length]); s = (s * 3 + other[other.length - 1] + v[i]) % 9973; }
	return s;
}
function grow(n: i32): i32[] { let prev: i32[] = [1, 2]; for (let k: i32 = 0; k < n; k++) { const next: i32[] = []; for (const x of prev) { next.push(x); next.push(x + k); } prev = next; } return prev; }
function above(v: i32[], n: i32): i32[] { return v.filter(x => x > n); }
function last(v: i32[], i: i32): i32 { return v[i]; }
function show(v: i32[]): string { let s = ''; for (const x of v) s += x + ' '; return s; }
function reals(v: f64[]): string { let s = ''; for (const x of v) s += x + ' '; return s; }
const list = [5, 3, 9, -1, 7, 3, 0];
sort(list); console.log(show(list));
const grid: f32[][] = [[1, 2, 3], [4, 5, 6], [7, 8, 9.5]];
console.log(cells(grid, 3), widths(grid));
const points: Point[] = [{ x: 1.5, y: 2, n: 0 }, { x: -3, y: 4, n: 7 }];
console.log(dots(points), dots(points), points[0].n, points[1].n);
const bins: i32[] = [0, 0, 0, 0]; count([1, 3, 1, 0, 3, 3], bins); console.log(show(bins));
const bytes: u8[] = [], wide: u64[] = [], real: f32[] = [];
fill<u8>(bytes, 255, 3); fill<u64>(wide, u64('18446744073709551615'), 2); fill<f32>(real, 0.5, 2);
console.log(bytes.length, bytes[2], wide[1], real[1]);
console.log(show(squares(20)), reals(halves(5)), grown(squares(2)));
console.log(mixed(grid, [10, 20, 30]), grid[1].length, grid[2].length, widths(grid));
console.log(show(positive(list)), same(squares(50)), either(list, true), either(list, false), show(grow(4)), show(above(list, 3)));
last(list, 7);
`;

test('element loops ask the runtime at most once per step', { timeout: 300_000 }, async t => {
	const { functions } = compileSourceArtifact(native, { fileName: 'fixture.ts' }).sourceMap;
	const checked = native.slice(0, native.lastIndexOf('last(list'));
	await compareTyped(t, native, nodeLogs(checked), ir => {
		const body = name => {
			const { id } = functions.find(f => f.name === name);
			return nativeFunctions(ir).get(id);
		};
		const calls = (name, helper) => body(name).split(` @uvm_aot_${helper}(`).length - 1;
		// Windows serve the length, the three reads and the two writes of the sort.
		assert.equal(body('sort').match(/^byte_load_\d+:/gm).length, 6);
		// One call fetches a row or record and opens it.
		for (const [name, reads] of [['cells', 2], ['dots', 1]]) {
			assert.equal(calls(name, 'seq_get_open'), reads, name);
			assert.equal(calls(name, 'seq_get') + calls(name, 'record_view'), 0, name);
		}
		// A push to a new list keeps the window of the list being read.
		// Two hits serve the length and the element. A filter reads its length once.
		assert.equal(body('positive').match(/^byte_load_\d+:/gm).length, 2);
		assert.equal(body('above').match(/^byte_load_\d+:/gm).length, 1);
		// A pushed value goes to the list without a stop in the frame.
		for (const name of ['squares', 'halves']) {
			assert.equal(calls(name, 'seq_push_bits'), 1, name);
			assert.equal(calls(name, 'seq_op'), 0, name);
		}
	}, 'panic: index 7.0 outside sequence of length 7');
});

// A tuple has no common element, so a list that can be one keeps general records.
test('a list can meet a tuple, and a new record can join a list', { timeout: 300_000 }, async t => {
	const source = `
interface Row { name: string; count?: i32 }
function first(list: Row[], on: boolean): string { const [row] = on ? list : [{ name: 'none' }]; return row.name + String(row.count ?? -1); }
console.log(first([{ name: 'x', count: 3 }], true), first([], false));
const list: Row[] = [{ name: 'a', count: 5 }], pair: [Row, Row] = [{ name: 'p' }, { name: 'q', count: 7 }];
const both: Row[][] = [list, list.length > 3 ? list : pair];
let text = '';
for (const rows of both) for (const row of rows) text += row.name + String(row.count ?? 0) + ' ';
const frozen: readonly Row[] = list.length > 3 ? list : [{ name: 'c' }] as const;
const written: Row[] = list.length > 3 ? list : [{ name: 's' }] satisfies [Row];
console.log(text, frozen[0].name, written[0].name);
const numbers: i32[] = [4, 5], slots: [i32, i32] = [7, 8], chosen: i32[] = numbers.length > 3 ? numbers : slots;
let sum: i32 = 0;
for (const x of chosen) sum += x;
console.log(sum, numbers[1] + chosen[1]);
const joined = list.concat([{ name: 'n' }, { name: 'm', count: 1 }], { name: 'o' });
const [, second] = list.concat([{ name: 'z', count: 9 }]);
console.log(joined.length, joined[2].count ?? 0, joined[3].name, second.name, second.count ?? 0, list.concat([{ name: 'i' }])[1].name);
`;
	await compareTyped(t, source, nodeLogs(source), () => {});
});

test('a compact list is iterable in a program with a generator', { timeout: 420000 }, t => compareTyped(t, `
function* gen(k: i32): Generator<i32> { yield k; yield k + 1; }
function sum(...all: i32[]): i32 { let r: i32 = 0; for (const x of all) r += x; return r; }
function add(k: i32): string { let l: i32[] = [k]; l = [...l, 4]; const m: u8[] = [1, 2]; return [...m, ...m].join('') + l.join(' ') + sum(...l); }
function words(k: string): string { let l: string[] = [k]; l = [...l, 'b', ...l]; const [first, ...rest] = l; return first + rest.length; }
for (const x of gen(1)) console.log(x);
console.log(add(1), words('a'), new Set([...[3, 3, 4]]).size);`, ['1', '2', '12121 45 a2 2'], () => {}));
