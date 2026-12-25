// SilicTS number types of fields that only a constructor writes. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

test('the constructor gives a field without a type its number type', { timeout: 420000 }, t => compareTyped(t, `
class Real { v; constructor(n: f64) { this.v = n; } set(i: int) { this.v = i; } half() { return this.v / 2; } }
class Both { v; constructor(n: f64) { this.v = 1; if (n > 2) this.v = n; } half() { return this.v / 2; } }
class Whole { v; constructor(n: int) { this.v = n; } half() { return this.v / 2; } }
class Missing { v; constructor(b: boolean) { this.v = b ? 3 : undefined; } get() { return (this.v ?? 5) / 2; } }
class Text { v; constructor(b: boolean) { if (b) this.v = 'a'; else this.v = 1; } }
class Sum { v; constructor() { this.v = 0.5; } add(x: int) { this.v += x; } }
const real = new Real(3); console.log(real.half()); real.set(5); console.log(real.half(), real.v);
console.log(new Both(1).half(), new Both(3).half(), new Whole(5).half(), new Missing(true).get(), new Missing(false).get());
const text = new Text(false).v; console.log(typeof text === 'number' ? String(text / 2.0) : text, new Text(true).v);
const sum = new Sum(); sum.add(2); sum.add(3); console.log(sum.v);`, ['1.5', '2.5 5', '0.5 1.5 2 1 2', '0.5 a', '5.5'], () => {}));

test('a value that is a bigint gives no number type', { timeout: 420000 }, t => compareTyped(t, `
function id<T>(x: T): T { return x; }
function real(x: f64 | bigint): f64 { return typeof x === 'bigint' ? f64(x) : x; }
function whole(x: f64 | bigint): string { return typeof x === 'bigint' ? i32(x) + ' ' + i32.wrap(x + 4294967296n) + ' ' + String(id(x) + 1n) : 'n'; }
function side(x: u8 | bigint): string { return (x < 0 ? 'neg' : 'pos') + (x > 300 ? ' big' : ''); }
class Kept { v; constructor(x: f64 | bigint) { this.v = typeof x === 'bigint' ? x : 0n; } }
console.log(real(41n) / 2, real(3) / 2, whole(9n), whole(1), side(5), side(-5n), side(500n), new Kept(7n).v + 1n);`,
	['20.5 1.5 9 9 10 n pos neg pos big 8'], () => {}));

test('a field without a type follows the rules of a variable without one', { timeout: 420000 }, async t => {
	// let v = 1; v = 2.5 is the same error.
	for (const use of ['a.v = 2.5;', 'a.add(2.5);']) assert.throws(() => compileSource(`
class A { v; constructor() { this.v = 1; } add(n: f64) { this.v += n; } } const a = new A(); ${use}`, { fileName: 'fixture.ts' }),
	/requires? an explicit (numeric )?type/, use);
	await compareTyped(t, `
class Total { v; constructor() { this.v = 0; } add(n: int) { this.v += n; return this.v; } }
class Later { v; constructor(n: f64) { this.v = 0; this.v = n; } half() { return this.v / 2; } }
class Private { #v; constructor(n: f64) { this.#v = n; } get half() { return this.#v / 2; } }
class Base { v; constructor(n: int) { this.v = n * 2; } }
class Child extends Base { w; constructor(n: int) { super(n); this.w = this.v / 4.0; } }
class Default { v; constructor(n?: f64) { this.v = n ?? 1; } }
class Chosen { p; constructor(b: boolean) { this.p = b ? one(3) : 1; } }
class Wide { v; constructor() { this.v = 0; } set(n: i64) { this.v = n; } }
async function one(id: int): Promise<f64> { return id; }
async function main() {
	const total = new Total(), later = new Later(5), wide = new Wide(); total.add(3); later.v = 7; wide.set(5000000000);
	console.log(total.add(4), later.half(), new Private(3).half, new Child(3).w, new Default().v / 2, new Default(3).v / 2, String(wide.v));
	let sum = 0.0; for (const item of [new Later(1.5), new Later(2)]) sum += item.v;
	console.log(sum, (await new Chosen(true).p) / 2, (await new Chosen(false).p) / 2);
}
main();
`, ['7 3.5 1.5 1.5 0.5 1.5 5000000000', '3.5 1.5 0.5'], () => {});
});

test('a value that is one of several literals keeps the type of its place', { timeout: 420000 }, t => compareTyped(t, `
type Shape = { k: 1; v: int } | { k: 0.5; v: f64 };
function area(s: Shape) { switch (s.k) { case 1: return s.v / 4.0; case 0.5: return s.v / 4; } }
function sum(s: Shape) { return s.k === 1 ? s.k + s.v : 0; }
function has(l: (0.5 | 3)[]) { const x = l.find(y => y === 3); return x === undefined ? 'none' : 'v' + (x === 3); }
const pair = [5, 0.5] as const;
console.log(pair[0] / 2.0, pair[1] / 2);
console.log(area({ k: 1, v: 5 }), area({ k: 0.5, v: 5 }), sum({ k: 1, v: 5 }), has([3]), has([0.5]));
`, ['2.5 0.25', '1.25 1.25 6 vtrue none'], () => {}));
