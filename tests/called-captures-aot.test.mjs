// SilicTS variables of functions that call each other. Project license not selected.
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

// The expected values come from Node.
test('functions that call each other keep their own variables', t => compareTyped(t, `
function a(n: i32): i32 { const half = n >> 1; return n < 1 ? half : b(n - 1) + 1; }
function b(n: i32): i32 { let more = n; more += 1; return n < 1 ? more : a(n - 1) + 1; }
async function c(n: i32): Promise<i32> { const p = n * 3; return n < 1 ? p : (await d(n - 1)) + 1; }
async function d(n: i32): Promise<i32> { let q = n; await Promise.resolve(); q += 5; return n < 1 ? q : (await c(n - 1)) + 1; }
function nested(n: i32): i32 {
	let total = 0;
	function up(m: i32): i32 { total += m; return m > 3 ? total : down(m + 1); }
	function down(m: i32): i32 { const keep = m; total += keep * 10; return m > 3 ? total : up(m + 1); }
	return up(n) + total;
}
console.log(a(10), b(7), await c(5), await d(6), nested(0), nested(2));`, ['10 7 10 11 92 72'], () => {}));

test('a function can call the function that creates it', t => compareTyped(t, `
function outer(k: i32): i32 {
	const x = k * 7;
	let depth = 1;
	function leaf(m: i32): i32 { depth += m; return x + depth; }
	function inner(n: i32): i32 { return n < 1 ? leaf(1) : outer(n - 1) + leaf(n); }
	const arrow = (n: i32): i32 => n < 1 ? leaf(2) : outer(n - 1) * 2 + inner(0);
	return inner(k) + arrow(k) + depth;
}
async function later(k: i32): Promise<i32> {
	const x = k * 7;
	const inner = async (n: i32): Promise<i32> => n < 1 ? x : (await later(n - 1)) + x;
	return await inner(k);
}
class Tree { kids: Tree[] = []; v: i32; constructor(v: i32) { this.v = v; } }
function sum(t: Tree, scale: i32): i32 {
	let total = t.v * scale;
	const add = (kid: Tree): void => { total += sum(kid, scale + 1); };
	t.kids.forEach(add);
	return total;
}
const root = new Tree(1), kid = new Tree(5);
kid.kids.push(new Tree(7), new Tree(8));
root.kids.push(kid, new Tree(2));
console.log(outer(0), outer(1), outer(3), await later(0), await later(5), sum(root, 2));`, ['10 52 641 0 105 83'], () => {}));

test('an awaited number that can be missing takes a default', t => compareTyped(t, `
async function f(i: i32): Promise<i32 | undefined> { return i % 2 === 0 ? i : undefined; }
async function g(i: i32): Promise<f64 | null> { return i % 2 === 0 ? i + 0.5 : null; }
async function h(i: i32): Promise<u8 | undefined> { return i > 2 ? 200 : undefined; }
let a = 0, c: f64 = 0, d = 0;
for (let i = 0; i < 4; i++) { a += (await f(i)) ?? 100; c += (await g(i)) ?? 100; d += (await h(i)) ?? 7; }
const p: Promise<i32 | undefined> = f(3);
a -= (await p) ?? 1;
let e = (await f(2)) ?? 9;
e *= (await f(5)) ?? 3;
console.log(a, c, d, e);`, ['201 203 221 6'], () => {}));

test('a generic call in the result of an async function has the declared type', t => compareTyped(t, `
interface R { n: i32 }
function pick<U>(f: (a: U) => U, x: U): U { return f(x); }
function same<T>(x: T): T { return x; }
async function longest(v: string[]): Promise<string> { return v.reduce((a, b) => b.length > a.length ? b : a, ''); }
async function maybe(v: string[]): Promise<string | undefined> { return v.reduce((a, b) => b.length > a.length ? b : a, ''); }
async function either(v: string[], c: boolean): Promise<string> { return c ? v.reduce((a, b) => a + b, '') : v.reduce((a, b) => b + a, 'x'); }
async function half(v: i32[]): Promise<f64> { return v.reduce((a, b) => a + b, 0.5); }
async function record(v: i32[]): Promise<R> { return v.reduce((a, b) => ({ n: a.n + b }), { n: 0 }); }
async function picked(v: i32): Promise<R> { return pick(a => ({ n: a.n + 1 }), { n: v }); }
async function later(v: i32): Promise<i32> { return same(Promise.resolve(v)); }
const arrow = async (v: string[]): Promise<string> => v.reduce((a, b) => a + b, '-');
const v = ['a', 'ccc', 'bb'], n: i32[] = [1, 2, 3];
console.log(await longest(v), await maybe(v), await either(v, true), await either(v, false), await arrow(v));
console.log(await half(n), (await record(n)).n, (await picked(4)).n, await later(5));`, ['ccc ccc acccbb bbcccax -acccbb', '6.5 6 5 5'], () => {}));

test('a constructor argument with an effect does not stop other class layouts', t => compareTyped(t, `
const l: i32[] = [1];
class Pair { a: f64; b: f64; constructor(a: f64, b: f64) { this.a = a; this.b = b; } }
class Other { n: f64; constructor(n: f64) { this.n = n + 1; } }
function first(): f64 { console.log('x'); return 1; }
const pair = new Pair(first(), 2);
const other = new Other(2);
console.log(pair.a, pair.b, other.n, l[0]);`, ['x', '1 2 3 1'], () => {}));
