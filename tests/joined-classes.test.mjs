// SilicTS classes of equal shape where TypeScript joins types. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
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

/** The calls of a named function that look for their method while the program runs. */
function searches(source, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', expandCalls: false });
	const map = validateSourceMap(sourceMap, binary), { functions } = packageSections(binary), id = map.functions.findIndex(fn => fn.name === name || fn.name.startsWith(name + '_'));
	let at = functions + 2, found = 0;
	for (let fn = 0; fn <= id; fn++) {
		const count = binary.readUInt32LE(at + 4);
		if (fn === id) for (let pc = 0; pc < count; pc++) found += [OP.INVOKE_METHOD, OP.INVOKE].includes(binary[at + 8 + pc * 8]);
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
