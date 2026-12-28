// SilicTS classes of equal shape where TypeScript joins types. Project license not selected.
import test from 'node:test';
import { compareAll } from './compare-programs.mjs';

const A = 'class A { m(): i32 { return 1; } }';

test('a test of a class accepts every other type', t => compareAll(t, [
	['a record and a class', `${A} type R = { n: i32 };
let v: A | R = new A();
const xs: (A | R)[] = [new A(), { n: 4 }], a = new A();
function set(k: i32): void { if (k > 0) v = new A(); else { const r: R = { n: 4 }; v = r; } }
function f(k: i32): i32 { if (v instanceof A) { set(k); return v instanceof A ? 1 : 2; } return 3; }
function g(k: i32): i32 { const x = xs[k]; if (x === a) return 1; return x instanceof A ? 2 : x.n; }
console.log(f(1), f(0), f(1), g(0), g(1));`, '1 2 3 2 4'],
	['a record that fits the class', `
class Fail { message: string = 'bad'; }
type Ok = { message: string; value: i32 };
class Job { result: Fail | Ok; constructor(result: Fail | Ok) { this.result = result; }
	show(): string { return this.result instanceof Fail ? 'F ' + this.result.message : 'O ' + this.result.value; } }
const table: Record<'message', string> = { message: 'x' };
class Loose { v: Fail | Record<'message', string>; constructor(v: Fail | Record<'message', string>) { this.v = v; }
	kind(): i32 { if (this.v instanceof Fail) { const v = this.v; return v instanceof Fail ? 1 : 0; } return 2; } }
console.log(new Job(new Fail()).show(), new Job({ message: 'm', value: 3 }).show(), new Loose(new Fail()).kind(), new Loose(table).kind());`, 'F bad O 3 1 2'],
	['a scalar, function or enum and an empty class', `class A { } enum E { X, Y } type T = A | boolean | string | E | (() => string);
class H { a: T; constructor(a: T) { this.a = a; }
	go(): i32 { if (this.a instanceof A) { const q = this.a; return q instanceof A ? 1 : 0; } return 5; } }
const values: T[] = [new A(), false, 'x', E.Y, () => 'y'];
console.log(values.map(v => new H(v).go()).join());`, '1,5,5,5,5'],
]));
