// SilicTS number types of fields that only a constructor writes. Project license not selected.
import test from 'node:test';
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
