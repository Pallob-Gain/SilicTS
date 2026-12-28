// SilicTS private names as ordinary members. Project license not selected.
import test from 'node:test';
import { compareAll } from './compare-programs.mjs';

test('equal private names of a base and a derived class are different members', async t => {
	const both = (base, derived, use) => `class A { ${base} } class B extends A { ${derived} } const b = new B(); console.log(${use});`;
	await compareAll(t, [
		// An object of B still runs the private methods of A.
		['a method that nobody calls in the derived class', both('p: i32 = 9; #one(k: i32): i32 { return k; } #two(k: i32): i32 { return this.#one(this.p); } run(k: i32): i32 { return this.#two(k); }',
			'#two(k: i32): i32 { return 1; }', 'b.run(6)'), '9'],
		['a method that nobody calls in the base class', both('#one(k: i32): i32 { return k; } own(): i32 { return 5; }', '#one(k: i32): i32 { return k * 2; } run(): i32 { return this.#one(4); }', 'b.run(), b.own()'), '8 5'],
		['a field that the base class only writes', both('#n: i32 = 1; put(v: i32): void { this.#n = v; }', '#n: i32 = 2; read(): i32 { this.put(7); return this.#n; }', 'b.read()'), '2'],
		['static methods', `class A { static #s(): i32 { return 1; } static a(): i32 { return A.#s(); } } class B extends A { static #s(): i32 { return 2; } static b(): i32 { return B.#s(); } }
			console.log(A.a(), B.b(), B.a());`, '1 2 1'],
		['nested classes', `class O { #y: i32 = 5; #m(): i32 { return this.#y; } run(): i32 { class I { #x: i32 = 7; #m(): i32 { return 3; } get(o: O): i32 { return this.#x + this.#m() + o.run2(); } } return new I().get(this); }
			run2(): i32 { return this.#m(); } } console.log(new O().run());`, '15'],
	]);
});
