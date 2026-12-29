// SilicTS classes of equal shape where TypeScript joins types. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { compareAll } from './compare-programs.mjs';
import { packageSections } from './package-sections.mjs';

// TypeScript drops a class from a joined type if another one has the same
// members. The value keeps its own methods and fields.
const A = 'class A { m(): i32 { return 1; } }', B = 'class B { m(): i32 { return 2; } }', I = 'interface I { m(): i32 }';
const NA = 'class A { n: i32 = 1; m(): i32 { return this.n; } }', NB = 'class B { n: i32 = 2; m(): i32 { return this.n * 100; } }';

test('a joined type keeps the class of each value', t => compareAll(t, [
	['the elements of a list', `
class Shape { s: i32; constructor(s: i32) { this.s = s; } area(): i32 { return 0; } }
class Square extends Shape { override area(): i32 { return this.s * this.s; } }
class Circle extends Shape { override area(): i32 { return this.s * this.s * 3; } }
for (const item of [{ name: 'sq', shape: new Square(2) }, { name: 'ci', shape: new Circle(2) }]) console.log(item.name, item.shape.area());`, 'sq 4', 'ci 12'],
	['a record and a class', `
interface Clock { now(): i32 }
class Fixed implements Clock { now(): i32 { return 5; } }
const manual: Clock = { now: () => 9 };
for (const { clock } of [{ clock: new Fixed() }, { clock: manual }]) console.log(clock.now());`, '5', '9'],
	['a condition', `${A} ${B}
const list = (k: i32) => k > 0 ? [new A()] : [new B()], record = (k: i32) => k > 0 ? { a: new A() } : { a: new B() };
const deep = (k: i32) => k > 0 ? { get: () => ({ list: [new A()] }) } : { get: () => ({ list: [new B()] }) };
console.log(list(1)[0].m(), list(0)[0].m(), record(1).a.m(), record(0).a.m(), deep(1).get().list[0].m(), deep(0).get().list[0].m());`, '1 2 1 2 1 2'],
	['the classes themselves', `${A} ${B}
const pick = (k: i32) => k > 0 ? { type: A } : { type: B };
const { type: P } = pick(1), { type: Q } = pick(0);
console.log(new P().m(), new Q().m());`, '1 2'],
	['a default', `${A} ${B} ${I}
const either = (i: I | undefined): i32 => (i || new A()).m() * 10 + (i ?? new A()).m();
function kept(i: I | null): i32 { return (i ??= new A()).m(); }
console.log(either(undefined), either(new B()), kept(null), kept(new B()));`, '11 22 1 2'],
	['a default in a pattern', `${A} ${B} ${I}
const field = (h: { a?: I }): i32 => { const { a = new A() } = h; return a.m(); };
const item = (list: I[]): i32 => { const [a = new A()] = list; return a.m(); };
console.log(field({}), field({ a: new B() }), field({ a: { m: (): i32 => 7 } }), item([]), item([new B()]));`, '1 2 7 1 2'],
	['several results', `${A} ${B}
function make(k: i32) { if (k > 0) return { u: new A() }; return { u: new B() }; }
class Store { get item() { if (this.k > 0) return [new A()]; return [new B()]; } constructor(public k: i32) { } }
const step = (k: i32) => { switch (k) { case 0: return { u: new B() }; case 1: return { u: new A() }; default: return undefined; } };
console.log(make(1).u.m(), make(0).u.m(), new Store(1).item[0].m(), new Store(0).item[0].m(), step(0)?.u.m(), step(1)?.u.m(), step(2)?.u.m());`, '1 2 1 2 2 1 undefined'],
	['generic classes and containers', `${A} ${B}
class Box<T> { v: T; constructor(v: T) { this.v = v; } take(): T { return this.v; } }
for (const box of [new Box({ u: new A() }), new Box({ u: new B() })]) console.log(box.v.u.m(), box.take().u.m());
for (const map of [new Map([['x', { u: new A() }]]), new Map([['x', { u: new B() }]])]) console.log(map.get('x')!.u.m());`, '1 1', '2 2', '1', '2'],
	['spreads, fields and tuples', `${A} ${B}
const as = [{ u: new A() }], bs = [{ u: new B() }], both = [...as, ...bs];
class Holder { static all = [{ u: new B() }, { u: new A() }]; own = [{ u: new A() }, { u: new B() }]; }
const pair = (k: i32) => k > 0 ? [new A(), 'a'] as const : [new B(), 'b'] as const;
const first: { u?: { w: A } } = { u: { w: new A() } }, second: { u?: { w: B } } = { u: { w: new B() } }, mixed = { ...first, ...second };
console.log(both.map(r => r.u.m()).join(), Holder.all.map(r => r.u.m()).join(), new Holder().own.map(r => r.u.m()).join(), pair(1)[0].m(), pair(0)[0].m(), mixed.u?.w.m());`, '1,2 2,1 1,2 1 2 2'],
	['a method of a union', `${A} ${B}
class P { get() { return { u: new A() }; } } class Q { get() { return { u: new B() }; } }
const read = (p: P | Q): i32 => p.get().u.m();
console.log(read(new P()), read(new Q()));`, '1 2'],
	['a type parameter', `${A} ${B} ${I}
const pick = <T extends I>(k: boolean, value: T) => k ? value : new A();
console.log(pick(true, new B()).m(), pick(false, new B()).m());`, '2 1'],
	['an interface that extends a class', `${A} interface J extends A { }
const j: J = { m: (): i32 => 9 };
for (const x of [new A(), j]) console.log(x.m());`, '1', '9'],
	['accessors and stores', `
class A { x: i32 = 0; get v(): i32 { return this.x; } set v(k: i32) { this.x = k; } }
class B { x: i32 = 0; get v(): i32 { return this.x * 10; } set v(k: i32) { this.x = k + 1; } }
for (const { u } of [{ u: new A() }, { u: new B() }]) { u.v = 5; u.v += 1; console.log(u.v, u.x); }`, '6 6', '620 62'],
]));

test('a joined value keeps its class in every other place', t => compareAll(t, [
	['a parameter and a list', `${A} ${B}
const take = (a: A): i32 => a.m(), as: A[] = [];
for (const r of [{ u: new A() }, { u: new B() }]) { console.log(take(r.u)); as.push(r.u); }
for (const a of as) console.log(a.m());`, '1', '2', '1', '2'],
	['a constant with fields', `${NA} ${NB}
const make = (k: i32) => k > 0 ? { u: new A() } : { u: new B() };
const own = new A(), a = make(1).u, b = make(0).u, read = (x: A): i32 => x.n + x.m();
console.log(own.m(), a.n, a.m(), b.n, b.m(), read(own), read(a), read(b));`, '1 1 1 2 200 2 2 202'],
	['a base class', `
class S { n: i32 = 1; twice(): i32 { return this.m() * 2; } m(): i32 { return 1; } }
class A extends S { override m(): i32 { return 10; } } class B extends S { override m(): i32 { return 20; } }
const make = (k: i32) => k > 0 ? { u: new A() } : { u: new B() }, both = (s: S): i32 => s.m() + s.twice();
console.log(make(1).u.m(), make(0).u.m(), make(0).u.twice(), both(make(1).u), both(make(0).u), both(new S()));`, '10 20 40 30 60 3'],
	['a function', `${A} ${B}
for (const r of [{ make: () => new A() }, { make: () => new B() }]) console.log(r.make().m());
const made = (k: i32) => k > 0 ? (() => [new A()]) : (() => [new B()]);
const f = made(0), g = made(1);
console.log(f()[0].m(), g()[0].m());`, '1', '2', '2 1'],
]));

test('a joined promise keeps the class of its value', t => compareAll(t, [
	['two promises', `${A} ${B}
const load = async (k: i32) => { if (k > 0) return { u: new A() }; return { u: new B() }; };
async function main(): Promise<void> {
	console.log((await load(1)).u.m(), (await load(0)).u.m());
	const loads = [Promise.resolve({ u: new B() }), Promise.resolve({ u: new A() })], all = await Promise.all(loads);
	console.log(all.map(r => r.u.m()).join());
	for (const p of [Promise.resolve({ u: new A() }), Promise.resolve({ u: new B() })]) console.log((await p).u.m());
}
main();`, '1 2', '2,1', '1', '2'],
]));

// TypeScript also accepts a store through the joined type.
const Animals = `abstract class Animal { abstract id(): string; }
class Cat extends Animal { override id(): string { return 'cat'; } purr(): i32 { return 1; } }
class Dog extends Animal { override id(): string { return 'dog'; } bark(): i32 { return 2; } }`;
test('a store through a joined type can give a value another class', t => compareAll(t, [
	['the parameter of a function', `${Animals}
const a: { f: (x: Cat) => string } = { f: (x: Cat): string => x.id() }, b: { f: (x: Animal) => string } = { f: (x: Animal): string => x.id() + '!' };
const rows = [a, b]; rows[1].f = (x: Cat): string => x.id() + '?';
console.log(b.f(new Dog()), a.f(new Cat()));`, 'dog? cat'],
	['the result of a function', `${Animals}
const a: { make: () => Cat } = { make: (): Cat => new Cat() }, b: { make: () => Animal } = { make: (): Animal => new Dog() };
const c: { find: (k: i32) => Cat | null } = { find: (k: i32): Cat | null => k > 0 ? new Cat() : null }, d: { find: (k: i32) => Animal | null } = { find: (k: i32): Animal | null => new Dog() };
function set(k: i32): void { const r = k > 0 ? a : b; r.make = b.make; const s = k > 0 ? c : d; s.find = d.find; }
console.log(a.make().id(), c.find(0)?.id() ?? 'none'); set(1); console.log(a.make().id(), c.find(0)?.id() ?? 'none');`, 'cat none', 'dog dog'],
	['a promise and a map', `${Animals}
async function cat(): Promise<Cat> { return new Cat(); } async function dog(): Promise<Animal> { return new Dog(); }
const a: { p: Promise<Cat>; m: ReadonlyMap<string, Cat> } = { p: cat(), m: new Map([['c', new Cat()]]) };
const b: { p: Promise<Animal>; m: ReadonlyMap<string, Animal> } = { p: dog(), m: new Map<string, Animal>([['d', new Dog()]]) };
const rows = [a, b]; rows[0].p = dog(); rows[0].m = b.m;
const c = await a.p; console.log(c.id()); for (const x of a.m.values()) console.log(x.id());`, 'dog', 'dog'],
	['two joins one after the other', `${A} ${B} class C { m(): i32 { return 3; } }
const as: A[] = []; for (const r of [{ u: new A() }, { u: new B() }]) as.push(r.u);
const run = (c: C): i32 => c.m();
for (const a of as) for (const r of [{ w: new C() }, { w: a }]) console.log(run(r.w), r.w.m());`, '3 3', '1 1', '3 3', '2 2'],
	['this and the type of a class', `${A} ${B} class S { static m(): i32 { return 8; } }
class P { m(): i32 { return 7; } both() { return [{ u: this }, { u: new B() }]; } }
for (const r of new P().both()) console.log(r.u.m());
for (const r of [{ u: new A() }, { u: S }]) console.log(r.u.m());`, '7', '2', '1', '8'],
	['native values', `class M { get length(): i32 { return 4; } }
for (const r of [{ u: new M() }, { u: [1, 2] }, { u: 'word' }]) console.log(r.u.length);`, '4', '2', '4'],
]));

test('a value keeps its class behind a test', t => compareAll(t, [
	['both ways meet again', `${A} ${B} ${I}
function f(i: I | null): i32 { if (i === null) return 0; if (i instanceof A) console.log('a'); return i.m(); }
function g(i: I | null): i32 { if (!i) return 0; for (let k = 0; k < 2; k++) { if (i instanceof A) continue; } return i.m(); }
function h(i: I | null): i32 { if (i === null) return 0; const text = i instanceof A ? 'x' : 'y'; return i.m() * text.length; }
console.log(f(new A()), f(new B()), f(null), g(new A()), g(new B()), h(new B()));`, 'a', '1 2 0 1 2 2'],
	['a field', `${A} ${B} ${I}
class Holder { readonly v: I | null; constructor(v: I | null) { this.v = v; }
	read(): i32 { if (this.v === null) return 0; if (this.v instanceof A) console.log('a'); return this.v.m(); }
	copy(): i32 { if (this.v === null) return 0; if (this.v instanceof A) console.log('a'); const { v } = this; return v.m(); } }
const a = new Holder(new A()), b = new Holder(new B());
console.log(a.read(), b.read(), a.copy(), b.copy());`, 'a', 'a', '1 2 1 2'],
	['a test of an assigned value', `${A} ${B} ${I}
const list: I[] = [new A(), new B()];
function f(k: i32): i32 { let x: I | null = null; if ((x = list[k]) instanceof A) console.log('a'); return x.m(); }
console.log(f(0), f(1));`, 'a', '1 2'],
	['a class of another shape', `${A} class B { q: i32 = 1; m(): i32 { return 2; } } interface J extends A { }
function f(x: J | B): i32 { if (x instanceof A) return x.m() * 10; else return x.m(); }
console.log(f({ m: (): i32 => 9 }), f(new B()), f(new A()));`, '9 2 10'],
	['a function that tests', `${A} ${B} ${I}
const isA = (x: I | null): x is A => x instanceof A;
function f(x: I | null): i32 { if (x === null) return 0; if (isA(x)) console.log('a'); return x.m(); }
console.log(f(new A()), f(new B()));`, 'a', '1 2'],
]));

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

// A test keeps only the types that TypeScript can assign to the tested one. So
// it drops an interface beside a subclass, although an object of the base class
// can be there.
const S = `${A} class D extends A { override m(): i32 { return 2; } more(): i32 { return 5; } } ${I}`, other = '{ m: (): i32 => 9 }';

test('a test of a base class keeps the class of each value', t => compareAll(t, [
	['a parameter', `${S}
const f = (x: D | I): i32 => x instanceof A ? x.m() : 0, g = (x: D | I): i32 => { if (!(x instanceof A)) return 0; return x.m(); };
const h = (x: D | I): i32 => { const isA = x instanceof A; return isA ? x.m() : 0; };
for (const x of [f, g, h]) console.log(x(new D()), x(new A()), x(${other}));`, '2 1 0', '2 1 0', '2 1 0'],
	['fields and variables', `${S}
class H { v: D | I; constructor(v: D | I) { this.v = v; }
	go(): i32 { return this.v instanceof A ? this.v.m() : 0; } copy(): i32 { if (this.v instanceof A) { const { v } = this; return v.m(); } return 0; } }
let v: D | I = new D(); const set = (): void => { v = new A(); }; set();
const go = (): i32 => v instanceof A ? v.m() : 0, a = new H(new A());
console.log(new H(new D()).go(), a.go(), a.copy(), new H(${other}).go(), go());`, '2 1 1 0 1'],
	['a loop', `${S}
const xs: (D | I | null)[] = [new D(), null, new A(), ${other}];
for (const x of xs) if (x instanceof A) console.log(x.m());
for (const x of xs) { if (!(x instanceof A)) continue; const y = x; console.log(y.m()); }`, '2', '1', '2', '1'],
	['a getter', `
class A { get m(): i32 { return 1; } } class D extends A { override get m(): i32 { return 2; } more(): i32 { return 5; } } interface I { readonly m: i32 }
const f = (x: D | I): i32 => x instanceof A ? x.m : 0;
console.log(f(new D()), f(new A()));`, '2 1'],
	['fields of the subclass', `${NA} class D extends A { k: i32 = 7; override m(): i32 { return this.n * 100 + this.k; } } interface I { m(): i32 }
const xs: (D | I)[] = [new D(), new A(), ${other}];
for (const x of xs) if (x instanceof A) console.log(x.m());`, '107', '1'],
	['another subclass', `
interface Drawable { draw(): string } class Widget { draw(): string { return 'widget'; } } class Panel extends Widget { override draw(): string { return 'panel'; } }
class Dialog extends Widget { override draw(): string { return 'dialog'; } close(): string { return 'closed'; } }
const items: (Dialog | Drawable)[] = [new Dialog(), new Panel(), { draw: () => 'literal' }];
for (const item of items) if (item instanceof Widget) console.log(item.draw());`, 'dialog', 'panel'],
	['a class in a variable', `${S} class E { m(): i32 { return 4; } }
const f = (x: D | I): i32 => { let sum = 0; for (const Kind of [A, E]) if (x instanceof Kind) sum = sum * 10 + x.m(); return sum; };
console.log(f(new A()), f(new D()), f(new E()), f(${other}));`, '1 2 4 0'],
	['a filter without a written result', `${S}
const xs: (D | I)[] = [${other}, new A(), new D()], isGood = (x: D | I) => x instanceof A;
function isFine(x: D | I) { return x instanceof A; }
console.log(xs.filter(x => x instanceof A).map(x => x.m()).join(), xs.find(x => x instanceof A)?.m(), xs.filter(isFine).map(x => x.m()).join());
for (const x of xs) if (isGood(x)) console.log(x.m());`, '1,2 1 1,2', '1', '2'],
]));

const Q = `interface K { k(): i32 } class D { m(): i32 { return 1; } k(): i32 { return 5; } } class Q { m(): i32 { return 2; } k(): i32 { return 6; } } ${I}`;
test('a comparison keeps the class of each value', t => compareAll(t, [
	['an equal value', `${Q}
const run = (d: D): i32 => d.m(), f = (x: D | I, y: K): i32 => x === y ? x.m() : 0, g = (x: D | I, y: K): i32 => x === y ? run(x) : 0;
const q = new Q(), d = new D(), i: I = ${other};
console.log(f(q, q), f(d, d), f(i, q), g(q, q), g(d, d));`, '2 1 0 2 1'],
	['an unequal value and a label', `${Q}
const q = new Q(), d = new D(), xs: (D | I)[] = [q, d], ks: K[] = [q, d];
function f(x: D | I, y: K): i32 { switch (x) { case y: return x.m(); default: return 0; } }
for (const x of xs) for (const y of ks) { if (x !== y) continue; console.log(x.m(), f(x, y), f(x, q)); }`, '2 2 2', '1 1 0'],
	['classes with fields', `
class D { k: i32 = 5; m(): i32 { return this.k; } } class Q { k: i32 = 6; m(): i32 { return this.k * 100; } } interface K { k: i32 } ${I}
const q = new Q(), d = new D(), xs: (D | I)[] = [q, d], ks: K[] = [q, d];
for (const x of xs) for (const y of ks) if (x === y) console.log(x.m());`, '600', '5'],
	['a field of a record', `${Q}
type T = { k: null; u: I } | { k: I; u: I } | { k: K; u: D };
const f = (r: T, y: K): i32 => r.k === y ? r.u.m() : 0, g = (r: T, y: K): i32 => { const { k, u } = r; if (k === y) return u.m(); return 0; };
const q = new Q(), r: { k: I; u: I } = { k: q, u: ${other} };
console.log(f(r, q), g(r, q));`, '9 9'],
]));

test('a call after a finished test of a class changes no narrowing', t => compareAll(t, [
	['a variable', `${A} ${I}
let v: I | null = new A();
function set(): void { v = { m: (): i32 => 3 }; }
function f(): i32 { if (v !== null) { if (v instanceof A) console.log('a'); set(); return v?.m() ?? 7; } return 0; }
console.log(f());`, 'a', '3'],
	['a field', `${A} ${B} ${I}
class K { v: A | I = new A(); n: i32 = 0; set(): void { this.n += 1; this.v = this.n > 1 ? new B() : { m: (): i32 => 3 }; }
	go(): string { let t = ''; if (this.v instanceof A || this.v instanceof B) t += 'a'; this.set(); t += this.v.m(); return t; } }
const k = new K(); console.log(k.go(), k.go(), k.go());`, 'a3 2 a2'],
	['reads one after the other', `${A} ${B} ${I}
let v: A | I = new B(), sum: i32 = 0;
function set(): void { v = ${other}; }
function f(): i32 { if (v instanceof A || v instanceof B) { sum += v.m(); sum += v.m(); } set(); return sum * 10 + v.m(); }
console.log(f());`, '49'],
]));

// The value has changed behind the test, but its type stays.
test('a value that a call replaces behind its test runs its own method', t => compareAll(t, [
	['arguments, patterns and calls', `${A} ${B} ${I}
class H { v: I = new A(); lose(k: i32): void { this.v = k > 0 ? new B() : { m: (): i32 => 9 }; }
	go(k: i32): i32 { if (this.v instanceof A) { this.lose(k); const { v } = this; return take(this.v) * 100 + this.v.m() * 10 + v.m(); } this.v = new A(); return 0; } }
const take = (a: A): i32 => a.m();
const h = new H(); console.log(h.go(1), h.go(1), h.go(0), h.go(0), h.go(1));`, '222 0 999 0 222'],
	['a result and a store', `${A} ${B} ${I}
let v: I = new A(); function lose(): void { v = new B(); } const all: A[] = [new A()];
function get(): A | null { if (v instanceof A) { lose(); all.push(v); return v; } return null; }
console.log(get()?.m() ?? 0, get()?.m() ?? 0); for (const a of all) console.log(a.m());`, '2 0', '1', '2'],
	['a new list of numbers', `class A { make(): i32[] { return [1, 2]; } } class B { make(): i32[] { return [3]; } }
class H { x: A | B = new A(); f(): i32 { if (this.x instanceof A) { const l: (i32 | null)[] = this.x.make(); l[0] = null; return l.length; } return 0; } }
console.log(new H().f());`, '2'],
	['an await', `${A} ${B} ${I}
const wait = async (): Promise<void> => { await Promise.resolve(); };
class H { v: I = new A(); lose(): void { this.v = new B(); }
	async go(): Promise<i32> { if (this.v instanceof A) { await wait(); return this.v.m(); } return 0; } }
const h = new H(); async function main(): Promise<void> { const p = h.go(); h.lose(); console.log(await p, await h.go()); } main();`, '2 0'],
]));

test('a value of another class can change what a read or call does', () => {
	const refused = (first, make, read) => assert.throws(() => compileSourceArtifact(`let state: i32 | string = 5;
		const word = (): i32 => { state = 'word'; return 2; };
		${first}
		function g(k: i32): string { const { u } = k > 0 ? { u: new A() } : ${make}; state = 7; if (typeof state !== 'string') { ${read} return 'r' + (state + 1); } return 'no'; }
		console.log(g(1), g(0));`, { fileName: 'app.ts' }), /This narrowing is invalid after a call/, read);
	const accessor = "class A { v: i32 = 1; } class B { get v(): i32 { return word(); } set v(k: i32) { state = 'x'; } }";
	refused(accessor, '{ u: new B() }', 'const n = u.v;');
	refused(accessor, '{ u: new B() }', 'const { v } = u;');
	refused(accessor, '{ u: new B() }', 'u.v = 4;');
	refused(A, "{ u: { m: (): i32 => { state = 'word'; return 2; } } }", 'const n = u.m();');
	refused(A, '{ u: { m: word } }', 'const n = u.m();');
	refused(`${A} class G { m = (): i32 => word(); }`, '{ u: new G() }', 'const n = u.m();');
	refused(`class A { *[Symbol.iterator](): Generator<i32, void, void> { yield 1; } } function* other(): Generator<i32, void, void> { word(); }`, '{ u: { [Symbol.iterator]: other } }', 'for (const n of u) console.log(n);');
	refused(`class A { forEach(f: (v: i32, k: string) => void): void { } get size(): i32 { return 0; } } const map = new Map<string, i32>([['a', 1]]);`, '{ u: map }', "u.forEach(() => { word(); });");
});

// A list may change its element type only if nobody else has it.
const Make = 'class A { make(l: i32[]): i32[] { return [1, 2, ...l]; } }', fill = (list = '[5]') => `const f = (x: A): i32 => { const l: (i32 | null)[] = x.make(${list}); l[0] = null; l.push(null); return l.length; };
for (const r of rows) console.log(f(r.v));`;
test('a method makes a new value if the methods of the other classes do so too', t => compareAll(t, [
	['methods and functions', `${Make} class B { make: (l: i32[]) => i32[] = () => [3]; } class C { make(l: i32[]): i32[] { return l; } }
const rows = [{ v: new A() }, { v: new B() }, { v: new C() }, { v: { make: (l: i32[]): i32[] => [7, 8] } }]; ${fill()}`, '4', '2', '2', '3'],
	['records', `class A { make(): { n: i32 } { return { n: 1 }; } } class B { make(): { n: i32 } { return { n: 2 }; } }
const rows = [{ v: new A() }, { v: new B() }], f = (x: A): i32 => { const r: { n: i32 | null } = x.make(), old = r.n; r.n = null; return old ?? -1; };
for (const r of rows) console.log(f(r.v), r.v.make().n);`, '1 1', '2 2'],
]));

test('a value that a method of another class keeps is not new', () => {
	const refused = (other, value, list) => assert.throws(() => compileSourceArtifact(`const kept = [9]; ${Make} ${other}
		const rows = [{ v: new A() }, { v: ${value} }]; ${fill(list)}`, { fileName: 'app.ts' }), /mutable element is invariant/, value);
	refused('class B { make(l: i32[]): i32[] { return kept; } }', 'new B()');
	refused('class B { make(l: i32[]): i32[] { return l; } }', 'new B()', 'kept');
	refused('class B { make: (l: i32[]) => i32[] = () => [3]; } const b = new B(); b.make = () => kept;', 'b');
	refused('', '{ make: (l: i32[]): i32[] => kept }');
	refused('const base = { make: (l: i32[]): i32[] => kept };', '{ ...base }');
	refused('function make(l: i32[]): i32[] { return kept; }', '{ make }');
});

test('a value that is always of its class changes nothing else', t => compareAll(t, [
	['a field and a method', `
let state: i32 | string = 5;
class A { v: i32 = 1; m(): i32 { return 3; } } class B { get v(): i32 { state = 'word'; return 2; } n(): i32 { state = 'x'; return 1; } }
function g(u: A): string { state = 7; if (typeof state !== 'string') { const n = u.v + u.m(); return 'r' + (state + n); } return 'no'; }
console.log(g(new A()), new B().v, new B().n());`, 'r11 2 1'],
	['a joined value without such a function', `
let state: i32 | string = 5; ${A}
function g(k: i32): string { const { u } = k > 0 ? { u: new A() } : { u: { m: (): i32 => 2 } }; state = 7; if (typeof state !== 'string') { const n = u.m(); return 'r' + (state + n); } return 'no'; }
console.log(g(1), g(0));`, 'r8 r9'],
	// No other object can be in v between the test and the calls.
	['a value directly behind its test', `${S}
let v: D | I = new D(); function set(): void { v = { m: (): i32 => { v = new A(); return 9; } }; }
function f(): i32 { let sum: i32 = 0; if (v instanceof D) { sum += v.m(); sum += v.m(); } return sum; }
function g(): i32 { return v instanceof D ? v.m() + v.m() * 10 : v instanceof A && v.m() > 0 && v.m() < 5 ? v.m() : 0; }
console.log(f(), g()); set(); console.log(f(), g(), v.m(), f(), g());`, '4 22', '0 0 9 0 1'],
	['another value of an interface', `${S}
let v: D | I = new D(); function set(): void { v = ${other}; }
function f(): i32 { let sum: i32 = 0; if (v instanceof D) { sum += v.m(); sum += v.more(); sum += v.m(); } set(); return sum * 100 + v.m(); }
console.log(f(), f());`, '909 9'],
]));

/** The searches for a method and the tests of a class in a named function, while the program runs. */
function searches(source, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', expandCalls: false });
	const map = validateSourceMap(sourceMap, binary), { functions } = packageSections(binary), id = map.functions.findIndex(fn => fn.name === name || fn.name.startsWith(name + '_'));
	let at = functions + 2, found = 0;
	for (let fn = 0; fn <= id; fn++) {
		const count = binary.readUInt32LE(at + 4);
		if (fn === id) for (let pc = 0; pc < count; pc++) {
			const op = binary[at + 8 + pc * 8];
			found += op === OP.INVOKE_METHOD || op === OP.INVOKE || op === OP.VALUE_OP && binary.readUInt16LE(at + 10 + pc * 8) === VALUE.CLASS_TAG;
		}
		at += 8 + count * 8;
	}
	assert(id >= 0, name);
	return found;
}

test('classes of equal shape keep their direct calls', () => {
	const classes = `${I} ${NA} ${NB} class C { n: i32 = 3; m(): i32 { return this.n + 5; } }
		function read(a: A, list: A[], { u }: { u: A }): i32 { let sum = a.m() + u.m(); for (const item of list) sum += item.m(); return sum; }
		function other(c: C): i32 { return c.m() + c.m(); }
		const as = [new A(), new A()];
		console.log(read(as[0], as, { u: as[1] }), other(new C()));`;
	const find = (text, name = 'read') => searches(classes + text, name);
	// Each place keeps the class of its value, also beside an interface, in a
	// list of both classes and where both types stay in the joined one.
	assert.equal(find(''), 0);
	assert.equal(find(`const all: I[] = [new A(), new B()], two = [new A(), new B()], pick = (k: i32) => k > 0 ? new A() : new B();
		const named: { a: A; b: B }[] = [{ a: new A(), b: new B() }], one = [{ u: new A() }, { u: new A() }];
		function test(i: I): i32 { if (i instanceof A) return i.m(); return i.m() + 1; }
		console.log(all.map(i => i.m()).join(), two.map(i => i.m()).join(), pick(0).m(), named[0].b.m(), one[1].u.m(), test(all[1]));`), 0);
	// A list that hides one of the classes does not slow down the third one.
	const joined = `for (const r of [{ u: new A() }, { u: new B() }]) console.log(r.u.m());`;
	assert(find(joined) > 0);
	assert.equal(find(joined, 'other'), 0);
});

test('a place with a written type hides no class', () => {
	const classes = `abstract class Shape { abstract area(): i32; }
		class Square extends Shape { s: i32 = 2; area(): i32 { return this.s * this.s; } } class Circle extends Shape { s: i32 = 3; area(): i32 { return this.s * this.s * 3; } }
		function read(list: Square[]): i32 { let sum = 0; for (const item of list) sum += item.area(); return sum; }
		console.log(read([new Square(), new Square()]));
		interface Item { name?: string; shape: Shape; more?: Shape[] } class Box<T> { v: T; constructor(v: T) { this.v = v; } }
		class Holder { items: Item[] = [{ shape: new Square() }, { shape: new Circle() }]; }
		const show = (items: Item[]): i32 => items.length, some: Item[] = [{ shape: new Square() }];
		const one = { shape: new Square() };`;
	const find = text => searches(classes + text, 'read');
	assert.equal(find(''), 0);
	// Every reader of these places sees a Shape.
	for (const text of [
		'const grid: Shape[][] = [[new Square()], [new Circle()]];',
		"const items: Item[] = [{ name: 'sq', shape: new Square() }, { name: 'ci', shape: new Circle() }, { shape: new Square(), more: [new Circle()] }];",
		'show([{ shape: new Square() }, { shape: new Circle() }]);',
		'const make = (k: i32): Item => k > 0 ? { shape: new Square() } : { shape: new Circle() }; make(1);',
		'function make(k: i32): Item { if (k > 0) return { shape: new Square() }; return { shape: new Circle() }; } make(1);',
		'const load = async (k: i32): Promise<Item> => k > 0 ? { shape: new Square() } : { shape: new Circle() }; load(1);',
		'new Holder();',
		'const factories: (() => Shape)[] = [() => new Square(), () => new Circle()];',
		"const map = new Map<string, Shape[]>([['a', [new Square()]], ['b', [new Circle()]]]);",
		"const entries: [string, Shape][] = [['a', new Square()], ['b', new Circle()]];",
		'const table: Record<string, Shape[]> = { a: [new Square()], b: [new Circle()] };',
		'const boxes: Box<Shape>[] = [new Box<Shape>(new Square()), new Box<Shape>(new Circle())];',
		'let items: Item[] = []; items = [{ shape: new Square() }, { shape: new Circle() }]; items.push({ shape: new Square() }, { shape: new Circle() });',
		'const all: Item[] = [...some, { shape: new Circle() }, { shape: new Square() }];',
		`class C { s: i32 = 2; area(): i32 { return 1; } } const rows: { u: Square | C }[] = [{ u: new Square() }, { u: new C() }];`,
	]) assert.equal(find(text), 0, text);
	// These lists show one class for both.
	for (const text of ['for (const { shape } of [{ shape: new Square() }, { shape: new Circle() }]) console.log(shape.area());',
		'const pick = (k: i32) => k > 0 ? [new Square()] : [new Circle()]; console.log(pick(0)[0].area());']) assert(find(text) > 0, text);
});

test('a test hides a class only where a read shows it for another value', () => {
	const classes = `${NA} ${NB} interface I { n: i32; m(): i32 }
		function read(a: A, list: A[]): i32 { let sum = a.m(); for (const item of list) sum += item.m(); return sum; }
		console.log(read(new A(), [new A()]), new B().m());`;
	const find = text => searches(classes + text, 'read');
	for (const text of [
		'function f(x: I): i32 { switch (true) { case x instanceof A: return x.m() * 3; default: return x.m(); } }',
		'function f(x: I): i32 { const isA = x instanceof A; if (isA) return x.m() * 3; return x.m(); }',
		'function f(x: I): i32 { if (x instanceof A) return x.m() * 3; return x.m(); }',
		'function f(x: I): i32 { return [x].filter(x => x instanceof A).length; }',
		// Both ways meet here, so x can be a B. No B arrives in read.
		"function f(x: I): i32 { if (x instanceof A) console.log('a'); return x.m(); }",
	]) assert.equal(find(text + ' console.log(f(new A()), f(new B()));'), 0, text);
});
