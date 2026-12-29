// SilicTS receivers with several classes. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

/** What Node prints for a program without modules. */
async function model(source) {
	const logs = [], { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
	runInNewContext(`{ ${outputText} }`, { console: { log: (...values) => logs.push(values.join(' ')) } });
	await new Promise(done => setTimeout(done, 5));
	return logs;
}
/** The number of these operations in the whole program, or in one function. */
function count(source, op, operand, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'class-sets.ts', expandCalls: false });
	let total = 0;
	for (const fn of sourceMap.functions) {
		if (name && !fn.name.startsWith(name)) continue;
		const start = instructionOffset(binary, fn.id);
		for (let i = 0; i < binary.readUInt32LE(start - 4); i++) if (binary[start + i * 8] === op &&
			(operand === undefined || binary.readUInt16LE(start + i * 8 + 2) === operand)) total++;
	}
	return total;
}
// A program that waits comes last in its group, because it prints after the others.
const compareGroup = async (t, programs) => compareAll(t, await Promise.all(programs.map(async ([title, source]) => [title, source, ...await model(source)])));

const pair = `interface S { m(k: i32): i32 } class A implements S { a: i32 = 1; m(k: i32): i32 { return this.a + k; } } class B implements S { b: i32 = 2; m(k: i32): i32 { return this.b * k; } }`;
// Each group is one package. The names of its programs also name the tests of the bytecode.
const groups = {
	'receivers from a parameter, a list, a field, a collection and a result': [
		['a list as a parameter', `${pair}
			function run(s: S[]): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 9; i++) t += s[i & 1].m(i); for (const x of s) t += x.m(3) * x.m(4); return t; } console.log(run([new A(), new B()]));`],
		['a field of another class', `${pair}
			class H { part: S; constructor(p: S) { this.part = p; } run(k: i32): i32 { let t: i32 = 0; for (let i: i32 = 0; i < k; i++) t += this.part.m(i); return t; } } console.log(new H(new A()).run(5), new H(new B()).run(6));`],
		['a template method', `abstract class T { n: i32 = 0; abstract w(k: i32): i32; run(k: i32): i32 { let t: i32 = 0; for (let i: i32 = 0; i < k; i++) { t += this.w(i); this.n++; } return t; } twice(k: i32): i32 { return this.run(k) + this.run(k + 1); } }
			let g: i32 = 0; class A extends T { w(k: i32): i32 { g++; return k; } } class B extends T { x: i32 = 4; w(k: i32): i32 { g += this.x; return k * 2; } } class B2 extends B { override w(k: i32): i32 { return super.w(k) + 1; } }
			const l: T[] = [new A(), new B(), new B2()]; for (const t of l) console.log(t.twice(3), t.n); console.log(g);`],
		['a Map, a Set and a variable of the module', `${pair}
			const rows = new Map<string, S>(), all = new Set<S>(); rows.set('a', new A()); rows.set('b', new B()); all.add(new B()); all.add(new A()); let cur: S = new A(), t: i32 = 0;
			for (let i: i32 = 0; i < 9; i++) { if (i === 5) cur = new B(); t += (rows.get(i & 1 ? 'a' : 'b')?.m(i) ?? 0) * cur.m(i); } for (const x of all) t = t * 3 + x.m(2); for (const [k, x] of rows) t += x.m(k.length); console.log(t);`],
		['the result of a function and of a list method', `${pair}
			function make(i: i32): S { return (i & 1) === 1 ? new A() : new B(); } const l: S[] = []; for (let i: i32 = 0; i < 4; i++) l.push(make(i));
			let t: i32 = 0; for (let i: i32 = 0; i < 8; i++) t += make(i).m(i); console.log(t, l.map(x => x.m(5)).join(), l.filter(x => x.m(1) > 1).length, l.find(x => x.m(9) > 11)?.m(1) ?? -1, l.pop()?.m(7) ?? -1);`],
		['a tree that calls itself', `interface E { ev(x: i32): i32 } class Num implements E { constructor(readonly v: i32) {} ev(x: i32): i32 { return this.v; } } class Var implements E { ev(x: i32): i32 { return x; } }
			class Add implements E { constructor(readonly l: E, readonly r: E) {} ev(x: i32): i32 { return this.l.ev(x) + this.r.ev(x); } } class Mul implements E { constructor(readonly l: E, readonly r: E) {} ev(x: i32): i32 { return this.l.ev(x) * this.r.ev(x); } }
			const e: E = new Add(new Mul(new Var(), new Num(3)), new Add(new Var(), new Num(4))); let t: i32 = 0; for (let i: i32 = 0; i < 10; i++) t += e.ev(i); console.log(t);`],
		['generic classes and type parameters', `interface R { r(): string } class P<T> implements R { constructor(readonly v: T) {} r(): string { return 'p' + this.v; } } class Q implements R { r(): string { return 'q'; } }
			class Box<T extends R> { constructor(readonly v: T) {} run(): string { return this.v.r() + this.v.r(); } } const l: R[] = [new P<i32>(3), new P('s'), new Q()]; let t = ''; for (const x of l) t += x.r() + new Box(x).run(); console.log(t);`],
		['destructured names and default values', `${pair}
			class H { a: S = new A(); b: S = new B(); c?: S; } const h = new H(); const { a, b: d, c = new B() } = h; function f({ a, b }: H, [x]: S[], z: S = new B()): i32 { return a.m(1) * 100 + b.m(2) * 10 + x.m(3) + z.m(4); }
			console.log(a.m(1), d.m(2), c.m(3), f(h, [h.b]), f(h, [h.a], h.a)); h.c = new A(); const { c: e = new B() } = h; console.log(e.m(5));`],
	],
	'methods and accessors with captured variables': [
		['a method', `let hits: i32 = 0, last = ''; interface S { m(k: i32): i32 } class A implements S { a: i32 = 1; m(k: i32): i32 { hits++; return this.a + k; } } class B implements S { b: i32 = 2; m(k: i32): i32 { hits += 10; last += k; return this.b * k; } } class C implements S { m(k: i32): i32 { return k; } }
			class H { l: S[] = [new A(), new B(), new C()]; go(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 9; i++) t += this.l[i % 3].m(i); return t; } } console.log(new H().go(), hits, last);`],
		['a getter, a setter and a compound assignment', `let n: i32 = 0; class S { get v(): i32 { return 0; } set v(x: i32) { n += 5; } } class A extends S { a: i32 = 1; override get v(): i32 { n++; return this.a; } override set v(x: i32) { n += 10; this.a = x; } }
			class B extends S { b: i32 = 2; override get v(): i32 { n += 100; return this.b * 2; } override set v(x: i32) { n += 1000; this.b = x + 1; } } class H { constructor(readonly s: S) {} go(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 5; i++) { this.s.v = i; this.s.v += 2; this.s.v++; t += this.s.v; } return t; } }
			console.log(new H(new A()).go(), new H(new B()).go(), new H(new S()).go(), n);`],
		['a setter without a use', `let g = 'z'; class A { a: i32 = 1; get v(): i32 { return this.a; } set v(k: i32) { g += k; this.a = k; } } class H { a: A = new A(); } const h = new H(); function add(x: A, k: i32): i32 { return x.v + k + h.a.v; } console.log(add(h.a, 1), add(h.a, 2), g);`],
		['accessors that only one of the classes uses', `let g = 'z'; interface S { v: i32 } class A implements S { a: i32 = 1; get v(): i32 { return this.a; } set v(k: i32) { g += k; this.a = k; } } class B implements S { b: i32 = 2; get v(): i32 { return this.b * 2; } set v(k: i32) { this.b = k; } }
			class H { l: S[] = [new A(), new B()]; one: S = new B(); } const h = new H(); function step(x: S, k: i32): i32 { let t: i32 = x.v + h.one.v; for (const y of h.l) t += y.v; h.one.v += k; return t; } let t: i32 = 0; for (let i: i32 = 0; i < 4; i++) t += step(h.l[i & 1], i); console.log(t, g);`],
		['the order of the receiver and the arguments', `let log = ''; interface S { m(k: i32, j: i32): i32 } class A implements S { a: i32 = 1; m(k: i32, j: i32): i32 { log += 'A'; return this.a + k - j; } } class B implements S { b: i32 = 2; m(k: i32, j: i32): i32 { log += 'B'; return this.b * k + j; } }
			class H { p: S[] = [new A(), new B()]; pick(i: i32): S { log += 'p' + i; return this.p[i]; } } function arg(i: i32): i32 { log += 'a' + i; return i; } const h = new H(); let t: i32 = 0; for (let i: i32 = 0; i < 4; i++) t += h.pick(i & 1).m(arg(i), arg(i + 5)); console.log(t, log);`],
		['an argument that changes the variable of the receiver', `class A { n: i32 = 1; m(k: i32): i32 { return this.n * 10 + k; } } class B extends A { override m(k: i32): i32 { return this.n * 100 + k; } } class Box { a: A = new A(); b: A = new B(); } const box = new Box(); function one(x: A): i32 { return 1; }
			function go(p: A): i32 { return p.m(one(p = box.b)) + p.m(2); } function late(): i32 { let x = box.a; const flip = (): i32 => { x = box.b; return 1; }; return x.m(flip()) + x.m(2); }
			function loop(): i32 { let x = box.a, t: i32 = 0; for (let i: i32 = 0; i < 4; i++) t += x.m(one(x = (i & 1) === 1 ? box.a : box.b) + i); return t; } console.log(go(box.a), late(), loop());`],
		['an error in one of the methods', `let done: i32 = 0; interface S { m(k: i32): i32 } class A implements S { a: i32 = 1; m(k: i32): i32 { try { if (k % 3 === 0) throw new Error('a' + k); return this.a; } finally { done++; } } } class B implements S { b: i32 = 2; m(k: i32): i32 { done += this.b; return k; } }
			class H { l: S[] = [new A(), new B()]; go(): string { let t = ''; for (let i: i32 = 0; i < 9; i++) { try { t += this.l[i & 1].m(i); } catch (e) { t += e.message; } finally { done += 100; } } return t; } } console.log(new H().go(), done);`],
		['async methods', `let n: i32 = 0; interface S { m(k: i32): Promise<i32> } class A implements S { a: i32 = 1; async m(k: i32): Promise<i32> { n++; if ((k & 1) === 1) await Promise.resolve(); return this.a + k; } } class B implements S { b: i32 = 2; async m(k: i32): Promise<i32> { n += 10; if (k > 6) throw new Error('b'); return this.b * k; } }
			class H { l: S[] = [new A(), new B()]; async go(): Promise<i32> { let t: i32 = 0; for (let i: i32 = 0; i < 9; i++) { try { t += await this.l[i & 1].m(i); } catch (e) { t += 1000; } } for (const x of this.l) { t += await x.m(3); this.l[1] = this.l[0]; t += await x.m(4); } return t; } } new H().go().then(v => { console.log(v, n); });`],
	],
	'missing arguments, optional calls and instanceof': [
		['arguments that some calls leave out', `let g: i32 = 5, n: i32 = 0; const e = (x: i32): i32 => { n = (n * 3 + x) & 0xffff; return x; }; interface S { m(k: i32, d?: i32, s?: string): string } class A implements S { a: i32 = 1; m(k: i32, d: i32 = g, s: string = 'z'): string { g++; return s + (this.a + k + d); } } class B implements S { b: i32 = 2; m(k: i32): string { return 'b' + this.b * k; } }
			class C implements S { m(k: i32, d?: i32): string { return 'c' + (d === undefined ? 'u' : 'd' + d) + k; } } class H { l: S[] = [new A(), new B(), new C()]; go(): string { let t = ''; for (let i: i32 = 0; i < 6; i++) t += this.l[i % 3].m(e(i)) + this.l[i % 3].m(i, e(2)) + this.l[i % 3].m(i, e(1), 'q' + e(3)); return t; } } console.log(new H().go(), n, g);`],
		['a call through an optional chain', `let g: i32 = 0, n: i32 = 0; function arg(i: i32): i32 { n++; return i; } interface S { m(k: i32): i32; readonly v: i32; self(k: i32): S | null } class A implements S { a: i32 = 1; m(k: i32): i32 { g++; return this.a + k; } get v(): i32 { g += 3; return this.a; } self(k: i32): S | null { return k > 0 ? this : null; } }
			class B implements S { b: i32 = 2; m(k: i32): i32 { return this.b * k; } get v(): i32 { return this.b * 5; } self(k: i32): S | null { return null; } } class H { cur: S | null = null; run(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 9; i++) { if (i === 3) this.cur = new A(); if (i === 6) this.cur = new B();
			t += this.cur?.m(arg(i)) ?? 100; t += this.cur?.v ?? 7; t += this.cur?.self(i & 1)?.m(arg(1)) ?? 1000; const c = this.cur; if (c) t += c.m(1) + c.v; } return t; } } console.log(new H().run(), n, g);`],
		['an optional chain with one implementation', `class A { a: i32 = 1; m(k: i32): i32 { return this.a + k; } get v(): i32 { return this.a; } } class B extends A {} class H { cur: A | null = null; run(i: i32): i32 { return (this.cur?.m(i) ?? 100) + (this.cur?.v ?? 50); } } const h = new H(); let t: i32 = h.run(1); h.cur = new B(); t += h.run(2); h.cur = new A(); console.log(t + h.run(3));`],
		['instanceof beside a call', `abstract class S { abstract m(k: i32): i32; } class A extends S { a: i32 = 1; m(k: i32): i32 { return this.a + k; } } class A2 extends A { z: i32 = 3; override m(k: i32): i32 { return this.a - k; } } class B extends S { b: i32 = 2; m(k: i32): i32 { return this.b * k; } } class C extends S { m(k: i32): i32 { return k; } }
			class H { l: S[] = [new A(), new A2(), new B(), new C()]; go(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 20; i++) { const s = this.l[i & 3]; if (s instanceof A) t = t + s.m(i) * 3 + s.a; else if (s instanceof B) t = t - s.m(i) + s.b; else t ^= s.m(i); } return t; } } console.log(new H().go());`],
		['instanceof of a value that can be absent', `class A { m(): i32 { return 1; } } class B extends A { override m(): i32 { return 2; } } class C extends A { override m(): i32 { return 3; } } class H { l: (A | null)[] = [new A(), null, new B(), new C()]; o: A | string = 'x'; u?: A; go(i: i32): string { const x = this.l[i]; return (x instanceof B) + ' ' + (x instanceof C) + ' ' + (x instanceof A) + ' ' + (x?.m() ?? 0); } }
			const h = new H(); console.log(h.go(0), h.go(1), h.go(2), h.go(3)); for (const x of h.l) if (x instanceof A) console.log(x.m(), x instanceof B); console.log(h.o instanceof A, h.u instanceof A); h.o = new B(); h.u = new C(); console.log(h.o instanceof A, h.u instanceof A, h.u instanceof B);`],
		['a variable and a static field before their first value', `class A { m(): i32 { return 1; } } class B extends A { override m(): i32 { return 2; } } let cur: A; class G { static cur: A; } function f(): string { const z = cur, y = G.cur; return (z instanceof A) + ' ' + (z instanceof B) + ' ' + (cur instanceof A) + ' ' + (y instanceof A) + ' ' + (G.cur instanceof B); }
			const first = f(); cur = new B(); G.cur = new A(); console.log(first, f(), cur.m(), G.cur.m());`],
		['text and records as results', `interface S { name(): string; at(): { x: i32; y: i32 } } class A implements S { n = 'a'; name(): string { return this.n + '!'; } at(): { x: i32; y: i32 } { return { x: 1, y: 2 }; } } class B implements S { n = 'b'; name(): string { return this.n; } at(): { x: i32; y: i32 } { return { x: 3, y: 4 }; } }
			class H { l: S[] = [new A(), new B()]; go(): string { let t = ''; for (let i: i32 = 0; i < 4; i++) { const p = this.l[i & 1].at(); t += this.l[i & 1].name() + p.x + p.y; } return t; } } console.log(new H().go());`],
	],
	// TypeScript joins types by their members, so these types name another class or no null.
	'types that hide the class or an empty value': [
		['a list of records', `class S { v(): i32 { return 0; } get w(): i32 { return 5; } } class A extends S { override v(): i32 { return 1; } } class B extends S { override v(): i32 { return 2; } override get w(): i32 { return 6; } }
			function go(a: A): string { return a.v() + ',' + a.w + ',' + (a instanceof A) + ',' + (a instanceof B); } const rows = [{ x: new A() }, { x: new B() }]; let t = ''; for (const r of rows) t += r.x.v() + ',' + r.x.w + ',' + (r.x instanceof A) + ',' + (r.x instanceof B) + ',' + go(r.x) + ';'; console.log(t);`],
		['a list that two names show', `class Animal { v(): i32 { return 0; } } class Cat extends Animal { c: i32 = 4; override v(): i32 { return this.c; } } class Dog extends Animal { d: i32 = 5; override v(): i32 { return this.d + 10; } }
			const cats = [new Cat()], animals: Animal[] = [new Dog()], both = [cats, animals]; both[0].push(new Dog()); let t = ''; for (const x of cats) t += x.v() + ',' + (x instanceof Cat) + ';'; console.log(t);`],
		['a field that two names show', `class Animal { v(): i32 { return 0; } } class Cat extends Animal { c: i32 = 1; override v(): i32 { return 3; } } class Dog extends Animal { d: i32 = 5; override v(): i32 { return this.d + 10; } }
			const a = { p: new Cat() }, b: { p: Animal } = { p: new Dog() }, both = [a, b]; both[0].p = new Dog(); function f(x: Cat): i32 { return x.v(); } console.log(f(a.p), a.p.v(), a.p instanceof Cat);`],
		['a null and a text in a list', `class Animal { v(): i32 { return 0; } } class Cat extends Animal { override v(): i32 { return 3; } } const cats: Animal[] = [new Cat(), new Animal()], more: (Animal | null)[] = [new Cat()], texts: (Animal | string)[] = [new Cat()];
			const one = [cats, more], two = [cats, texts]; one[0].push(null); two[0].push('abc'); let t = ''; for (const x of cats) t += (x instanceof Cat) + ',' + (x instanceof Animal) + ';'; console.log(t, more[0]?.v(), more.length);`],
		['a null in a field', `class Animal { v(): i32 { return 0; } } class Cat extends Animal { override v(): i32 { return 3; } } const a: { p: Animal } = { p: new Cat() }, b: { p: Animal | null } = { p: new Animal() }; const both = [a, b];
			function f(x: Animal): boolean { return x instanceof Cat; } console.log(f(a.p), a.p.v()); both[0].p = null; console.log(f(a.p), a.p instanceof Cat, a.p instanceof Animal, b.p?.v());`],
	],
	'a receiver that an argument changes': [
		['a pattern that assigns the variable of the receiver', `class A { n: i32 = 1; m(k: i32): i32 { return this.n * 10 + k; } } class B extends A { override m(k: i32): i32 { return this.n * 100 + k; } } class Box { a: A = new A(); b: A = new B(); } const box = new Box(); function two(x: Box): i32 { return 2; } function go(b: A): i32 { return b.m(two({ b } = box)) + b.m(2); } console.log(go(box.a));`],
		['a nested pattern that assigns the receiver', `class A { n: i32 = 1; m(k: i32): i32 { return this.n * 10 + k; } } class B extends A { override m(k: i32): i32 { return this.n * 100 + k; } } interface P { q: A } interface Q { p: P }
			const deep: Q = { p: { q: new B() } }; function two(x: Q): i32 { return 2; } function go(b: A): i32 { return b.m(two({ p: { q: b } } = deep)) + b.m(2); } console.log(go(new A()));`],
		['a swap that assigns the receiver', `class A { n: i32 = 1; m(k: i32): i32 { return this.n * 10 + k; } } class B extends A { override m(k: i32): i32 { return this.n * 100 + k; } }
			function go(a: A, b: A): i32 { const f = (): i32 => { [a, b] = [b, a]; return 3; }; return a.m(f()) * 1000 + a.m(f()) + b.m(1); } console.log(go(new A(), new B()));`],
	],
	'a value that a Promise delivers': [
		['a list of Promises', `${pair} Promise.all([Promise.resolve<S>(new A()), Promise.resolve<S>(new B())]).then(l => { let t: i32 = 0; for (let i: i32 = 0; i < 6; i++) t += l[i & 1].m(i); console.log(t); });`],
	],
};
for (const [title, programs] of Object.entries(groups)) {
	for (const [name, source] of programs) test(`${name}: no general method call`, () => assert.equal(count(source, OP.INVOKE_METHOD), 0));
	test(title, { timeout: 600000 }, t => compareGroup(t, programs));
}

// Here the compiler does not know every class or every implementation.
const kept = [
	['a literal in the list', `${pair} function go(l: S[]): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 9; i++) t += l[i % 3].m(i); return t; } console.log(go([new A(), new B(), { m: (k: i32): i32 => k * 9 }]));`],
	['a function in a field with the name of the method', `interface S { m(k: i32): i32 } class A implements S { a: i32 = 1; m(k: i32): i32 { return this.a + k; } } class B implements S { m: (k: i32) => i32 = k => k * 3; } class H { constructor(readonly s: S) {} go(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 5; i++) t += this.s.m(i); return t; } } console.log(new H(new A()).go(), new H(new B()).go());`],
	['a class expression', `class A { m(): i32 { return 1; } } const B = class extends A { override m(): i32 { return 2; } }; class H { l: A[] = [new A(), new B()]; } let t: i32 = 0; for (const x of new H().l) t = t * 10 + x.m(); console.log(t);`],
	['a subclass of an alias', `class A { v: i32 = 1; run(k: i32): i32 { return this.w(k) + 1; } w(k: i32): i32 { return k; } } const Alias = A; class B extends Alias { override w(k: i32): i32 { return k * 10; } } class H { l: A[] = [new A(), new B()]; } let t = ''; for (const x of new H().l) t += x.run(3) + ',' + x.w(4) + ';'; console.log(t, new B() instanceof A);`],
	['an alias of a class behind new', `class A { v: i32 = 1; run(k: i32): i32 { return this.w(k) + 1; } w(k: i32): i32 { return k; } } class B extends A { override w(k: i32): i32 { return k * 10; } } const Alias = B; class H { l: A[] = [new A(), new Alias()]; } let t = ''; for (const x of new H().l) t += x.run(3) + ',' + x.w(4) + ';'; console.log(t);`],
	['a class that a function gets', `class A { run(k: i32): i32 { return this.w(k) + 1; } w(k: i32): i32 { return k; } } class B extends A { override w(k: i32): i32 { return k * 10; } } class H { l: A[] = []; add(C: typeof A): void { this.l.push(new C()); } } const h = new H(); h.add(A); h.add(B); let t = ''; for (const x of h.l) t += x.run(3) + ',' + x.w(4) + ';'; console.log(t);`],
	['a decorated method', `function twice(f: (this: A) => i32, c: ClassMethodDecoratorContext<A, (this: A) => i32>): (this: A) => i32 { return function (this: A): i32 { return f.call(this) * 2; }; } class A { n: i32 = 1; @twice m(): i32 { return this.n; } } class B extends A { override m(): i32 { return 5; } } class H { l: A[] = [new A(), new B()]; } let t: i32 = 0; for (const x of new H().l) t = t * 10 + x.m(); console.log(t);`],
	['classes inside of a function', `function make(k: i32): i32 { class A { m(): i32 { return k; } } class B extends A { override m(): i32 { return k * 2; } } class H { l: A[] = [new A(), new B()]; go(): i32 { let t: i32 = 0; for (const x of this.l) t = t * 10 + x.m(); return t; } } return new H().go(); } console.log(make(1), make(3));`],
	['generator methods', `interface S { m(k: i32): Generator<i32> } class A implements S { a: i32 = 1; *m(k: i32): Generator<i32> { yield this.a; yield k; } } class B implements S { b: i32 = 2; *m(k: i32): Generator<i32> { yield this.b * k; } } class H { l: S[] = [new A(), new B()]; go(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 6; i++) for (const v of this.l[i & 1].m(i)) t = t * 3 + v; return t; } } console.log(new H().go());`],
	['a value of Promise.allSettled', `${pair} Promise.allSettled([Promise.resolve<S>(new A()), Promise.resolve<S>(new B())]).then(l => { let t: i32 = 0; for (const x of l) if (x.status === 'fulfilled') t = t * 10 + x.value.m(3); console.log(t); });`],
];
for (const [name, source] of kept) test(`${name} keeps the general call`, () => assert.ok(count(source, OP.INVOKE_METHOD) > 0));
test('programs that keep a general call', { timeout: 600000 }, t => compareGroup(t, kept));

test('a function without room for these calls keeps the general ones', { timeout: 600000 }, async t => {
	const names = Array.from({ length: 244 }, (_, i) => 'v' + i), row = 'for (let i: i32 = 0; i < 3; i++) { const y = this.l[i];';
	// A direct call also passes the variable that the method captures.
	const source = `let calls: i32 = 0; ${pair} class C extends B { override m(k: i32): i32 { calls++; return this.b - k; } } class H { l: S[] = [new A(), new B(), new C()]; few(k: i32): i32 { let t: i32 = 0; ${row} t += y.m(k); } return t; }
		many(k: i32): i32 { ${names.map((v, i) => `let ${v}: i32 = k * ${i} + ${i};`).join(' ')} ${row} ${names.map((v, i) => `${v} += i ^ ${i};`).join(' ')} v0 = y.m(v1) & 0xffff; } return (${names.join(' + ')}) & 0xffff; } } const h = new H(); console.log(h.few(3), h.many(2), calls);`;
	assert.deepEqual([count(source, OP.INVOKE_METHOD, undefined, 'H_few'), count(source, OP.INVOKE_METHOD, undefined, 'H_many')], [0, 1]);
	return compareTyped(t, source, await model(source), () => {});
});

test('a program without room for these calls keeps the general ones', () => {
	// Each of these classes makes the direct calls longer, but not the general ones.
	const more = Array.from({ length: 6 }, (_, i) => 'C' + i);
	const program = size => `${pair} ${more.map((name, i) => `class ${name} extends B { override m(k: i32): i32 { return this.b * ${i} + k; } }`).join(' ')}
		class H { l: S[] = [new A(), new B(), ${more.map(name => `new ${name}()`).join(', ')}]; } let t: i32 = 0; for (const x of new H().l) { t += x.m(1); t += x.m(2) * 3; t += x.m(4) * 5; }
		const texts = [${Array.from({ length: Math.ceil(size / 50000) }, (_, i) => `'${i}${'x'.repeat(Math.min(50000, size - i * 50000))}'`).join(', ')}]; for (const s of texts) t += s.length; console.log(t);`;
	const length = size => compileSourceArtifact(program(size), { fileName: 'class-sets.ts', expandCalls: false }).binary.length;
	assert.equal(count(program(60000), OP.INVOKE_METHOD), 0);
	// The largest texts that fit leave room for the general calls only.
	let size = 2 ** 20 - (length(60000) - 60000) + 2000, calls;
	for (; calls === undefined; size -= 300) try { calls = count(program(size), OP.INVOKE_METHOD); } catch (error) { assert.match(error.message, /exceeds 1 MiB/); }
	assert.equal(calls, 3);
});

test('one read of the class serves all tests and calls of one step', () => {
	const steps = body => `${pair} function pick(k: i32): S { return k > 0 ? new A() : new B(); } function go(k: i32): i32 { let t: i32 = 0; const x = pick(k); ${body} return t; } console.log(go(0), go(1));`;
	for (const body of ['t += x.m(1);', 't += x.m(1) * x.m(2);', 'if (x instanceof A) t++; for (let i: i32 = 0; i < 3; i++) t += x.m(i);', 'const y = x; t += y.m(1) + x.m(2);'])
		assert.equal(count(steps(body), OP.VALUE_OP, VALUE.CLASS_TAG, 'go'), 1, body);
	// A receiver in a local needs no copy.
	const moves = source => count(source, OP.MOVE, undefined, 'go');
	const call = receiver => `${pair} function go(x: S, l: S[]): i32 { return ${receiver}.m(1); } console.log(go(new A(), [new B()]), go(new B(), [new A()]));`;
	assert.ok(moves(call('x')) <= moves(call('l[0]')));
});

test('an arm can use the last of 32 argument slots', { timeout: 600000 }, t => {
	const program = (n, own) => {
		const names = Array.from({ length: n }, (_, i) => 'v' + i), sig = Array.from({ length: own }, (_, i) => `p${i}: i32`).join(', '), given = Array.from({ length: own }, (_, i) => `i + ${i}`).join(', ');
		return `${names.map((v, i) => `let ${v}: i32 = ${i};`).join(' ')} interface S { m(${sig}): i32 } class A implements S { k: i32 = 1; m(${sig}): i32 { ${names.map(v => v + '++;').join(' ')} return this.k + p0 + ${names.join(' + ')}; } } class B implements S { k: i32 = 2; m(${sig}): i32 { v0 += 2; return this.k * p0 + v${n - 1}; } }
			class H { l: S[] = [new A(), new B()]; go(i: i32): i32 { return this.l[i & 1].m(${given}); } } const h = new H(); let t: i32 = 0; for (let i: i32 = 0; i < 6; i++) t = (t * 3 + h.go(i)) & 0xffff; console.log(t, v0, v${n - 1});`;
	};
	const both = n => {
		const a = Array.from({ length: n }, (_, i) => 'a' + i), b = Array.from({ length: n }, (_, i) => 'b' + i);
		return `${[...a, ...b].map((v, i) => `let ${v}: i32 = ${i};`).join(' ')} interface S { m(k: i32): i32 } class A implements S { m(k: i32): i32 { ${a.map(v => v + '++;').join(' ')} return k + a0; } } class B implements S { m(k: i32): i32 { ${b.map(v => v + '++;').join(' ')} return k * b0; } }
			class H { l: S[] = [new A(), new B()]; go(i: i32): i32 { return this.l[i & 1].m(i); } } const h = new H(); let t: i32 = 0; for (let i: i32 = 0; i < 6; i++) t = (t * 3 + h.go(i)) & 0xffff; console.log(t, a${n - 1}, b${n - 1});`;
	};
	// The function of the call passes the variables of every arm, so it can have too many of them.
	const programs = [program(28, 3), program(29, 1), program(30, 1), both(15), both(16), both(20)].map((source, i) => ['p' + i, source]);
	assert.deepEqual(programs.map(([, source]) => count(source, OP.INVOKE_METHOD)), [0, 0, 0, 0, 1, 1]);
	assert.throws(() => count(program(31, 1), OP.INVOKE_METHOD), /exceeds 32 parameters and captures/);
	return compareGroup(t, programs);
});
