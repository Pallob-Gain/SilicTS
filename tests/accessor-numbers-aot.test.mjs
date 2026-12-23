// SilicTS numbers written through accessors. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

// Every write converts to the parameter type of the setter, also without a getter.
test('a write through a setter stores the type of its parameter', { timeout: 300000 }, t => compareTyped(t, `
	class Gauge {
		v: f64 = 0; small: u8 = 0; static total: f64 = 0;
		set at(x: f64) { this.v = x; }
		set both(x: f64) { this.v = x; }
		get both(): f64 { return this.v; }
		get level(): u8 { return this.small; }
		set level(x: u8) { this.small = x; }
		static set all(x: f64) { Gauge.total = x; }
	}
	class Derived extends Gauge { set(): void { this.at = 0.1; super.at = this.v * 2; } }
	class Box<T> { constructor(public v: T) {} set at(x: T) { this.v = x; } }
	const g = new Gauge(), d = new Derived(), wide = new Box<f64>(1), whole = new Box<i32>(1);
	g.at = 0.1; console.log(g.v * 3);
	g['at'] = 0.7; console.log(g.v * 3);
	g.both = 0.1; g.both *= 3; const old = g.both++; console.log(old, g.both);
	g.both = 0; g.both ||= 0.1; console.log(g.v * 3);
	g.level = 300; g.level += 1.5; console.log(g.small, g.level / 2);
	Gauge.all = 0.1; console.log(Gauge.total * 3);
	d.set(); console.log(d.v * 3);
	wide.at = 0.1; whole.at = 7; console.log(wide.v * 3, whole.v / 2);
	({ a: g.at } = { a: 0.1 }); console.log(g.v * 3);
	[g.at] = [0.7]; console.log(g.v * 3);
	let stored: f64 = 0; const plain = { set at(x: f64) { stored = x; } };
	plain.at = 0.1; console.log(stored * 3);
`, ['0.30000000000000004', '2.0999999999999996', '0.30000000000000004 1.3', '0.30000000000000004', '45 22', '0.30000000000000004',
	'0.6000000000000001', '0.30000000000000004 3', '0.30000000000000004', '2.0999999999999996', '0.30000000000000004'], () => {}));

test('a getter and a setter have one numeric type, whichever way the program uses them', () => {
	const accessors = 'class C { v: u8 = 0; get at(): f64 { return this.v; } set at(x: u8) { this.v = x; } } const c = new C();';
	for (const use of ['', 'c.at = 1.5;', 'c.at += 1.5;', 'c.at++;', '--c.at;'])
		assert.throws(() => compileSource(`${accessors} ${use} console.log(c.v);`), /The getter returns f64 and the setter takes u8/, use);
});
