// SilicTS calls in classes whose base has another name. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { compareAll } from './compare-programs.mjs';
import { functionCode } from './helpers/function-code.mjs';
import { compareTyped } from './typed-executors.mjs';

const runtime = resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

const statics = `class Base { static detail(): string { return 'base'; } static show(): string { return this.detail(); } }`;
const child = base => `class Child extends ${base} { static override detail(): string { return 'child'; } }
	console.log(Child.show(), Base.show());`;
const pair = `class A { id(): string { return 'a'; } } class B { id(): string { return 'b'; } }`;

test('a constant with a class stands for the class', { timeout: 600000 }, t => compareAll(t, [
	['one name', `${statics} const Alias = Base; ${child('Alias')}`, 'child base'],
	['two names', `${statics} const Alias = Base; const Second = Alias; ${child('Second')}`, 'child base'],
	['a class expression', `${statics} const Alias = Base;
		const Child = class extends Alias { static override detail(): string { return 'child'; } }; console.log(Child.show(), Base.show());`, 'child base'],
	['a name in a function', `${statics}
		function run(): string { const Local = Base; class Child extends Local { static override detail(): string { return 'local'; } } return Child.show(); }
		console.log(run(), Base.show());`, 'local base'],
	['a default export', { main: `import Alias, { Base } from './dev.js'; ${child('Alias')}`, dev: `export ${statics} const Alias = Base; export default Alias;` }, 'child base'],
	['a counter', `let count: i32 = 0;
		class Base { static detail(): i32 { count++; return 1; } static show(): i32 { return this.detail() + count; } }
		const Alias = Base; class Child extends Alias { static override detail(): i32 { count += 10; return 2; } }
		for (let i = 0; i < 3; i++) console.log(Child.show(), Base.show(), count);`, '12 12 11', '23 23 22', '34 34 33'],
	['a getter and a setter', `class Base {
			static stored: i32 = 1; static get size(): i32 { return this.stored; } static set size(v: i32) { this.stored = v; }
			static grow(): void { this.size += 2; } static show(): i32 { return this.size; }
		}
		const Alias = Base; class Child extends Alias { static override get size(): i32 { return this.stored * 100; } static override set size(v: i32) { this.stored = v + 1; } }
		Base.grow(); Child.grow(); console.log(Base.show(), Child.show(), Base.stored, Child.stored);`, '3 30300 3 303'],
	['a field', `class Base { static word: string = 'base'; static show(): string { return this.word; } static twice(): string { return this.show() + this.show(); } }
		const Alias = Base; class Child extends Alias { static override word: string = 'child'; static override show(): string { return 'c' + this.word; } }
		console.log(Child.show(), Base.show(), Child.twice(), Base.twice());`, 'cchild base cchildcchild basebase'],
	['an arrow function', `class Base { static detail(i: i32): string { return 'base' + String(i); } static show(): string { return [1, 2].map(i => this.detail(i)).join(); } }
		const Alias = Base; class Child extends Alias { static override detail(i: i32): string { return 'child' + String(i); } } console.log(Child.show(), Base.show());`, 'child1,child2 base1,base2'],
	['super', `${statics} const Alias = Base;
		class Child extends Alias { static override detail(): string { return 'child' + super.detail(); } static override show(): string { return super.show() + '!'; } }
		console.log(Child.show(), Base.show());`, 'childbase! base'],
	['a generic class', `class Base<T> {
			value: T; constructor(v: T) { this.value = v; } static detail(): string { return 'base'; } static show(): string { return this.detail(); }
			get(): T { return this.value; } both(): T { return this.get(); }
		}
		const Alias = Base; class Child extends Alias<i32> { static override detail(): string { return 'child'; } override get(): i32 { return this.value + 1; } }
		console.log(Child.show(), Base.show(), new Child(4).both(), new Base('x').both());`, 'child base 5 x'],
	['a wider written type', `class Base { detail(): string { return 'base'; } show(): string { return this.detail(); } }
		class Child extends Base { override detail(): string { return 'child'; } override show(): string { return 'c' + super.show(); } }
		const Alias: typeof Base = Child; class Last extends Alias { override detail(): string { return 'last' + super.detail(); } }
		const list: Base[] = [new Alias(), new Last(), new Base()]; for (const x of list) console.log(x.show(), x.detail());`, 'cchild child', 'clastchild lastchild', 'base base'],
	['a chain', `class A { static n(): i32 { return 1; } static all(): i32 { return this.n() * 10; } v(): i32 { return 1; } all(): i32 { return this.v() * 10; } }
		const A1 = A; class B extends A1 { static override n(): i32 { return 2; } override v(): i32 { return super.v() + 1; } }
		const B1 = B; class C extends B1 { static override n(): i32 { return super.n() + 1; } override v(): i32 { return super.v() + 1; } override all(): i32 { return super.all() + 5; } }
		const list: A[] = [new A(), new B(), new C()]; for (const x of list) console.log(x.all(), x.v()); console.log(A.all(), B.all(), C.all());`, '10 1', '20 2', '35 3', '10 20 30'],
	['a sibling', `${statics.replace(/ }$/, " static word(): string { return 'w'; } static say(): string { return this.word(); } }")} const Alias = Base;
		class Child extends Alias { static override detail(): string { return 'child'; } } class Plain extends Alias {}
		console.log(Base.show(), Child.show(), Plain.show(), Base.say(), Child.say(), Plain.say());`, 'base child base w w w'],
]));

const unknown = [
	['a choice', `const pick = Base.detail().length > 9 ? Other : Base; ${child('pick')}`, 'child base'],
	['a choice in the class', child('(Base.detail().length > 9 ? Other : Base)'), 'child base'],
	['a default', `function find(n: i32): typeof Base | null { return n > 3 ? Base : null; } const pick = find(5) ?? Base; ${child('pick')}`, 'child base'],
	['a variable', `let Alias = Base; ${child('Alias')}`, 'child base'],
	['an element', `const all = [Base]; const pick = all[0]; ${child('pick')}`, 'child base'],
	['a pattern', `const { Alias } = { Alias: Base }; ${child('Alias')}`, 'child base'],
	['the result of a call', `function give(): typeof Base { return Base; } ${child('give()')}`, 'child base'],
	['a parameter', `function mix(b: typeof Base, word: string): typeof Base { class Local extends b { static override detail(): string { return word + super.detail(); } } return Local; }
		const One = mix(Base, 'a'), Two = mix(One, 'b'); console.log(One.show(), Two.show(), Base.show());`, 'abase babase base'],
].map(([title, program, ...lines]) => [title, `${statics} class Other { static detail(): string { return 'other'; } static show(): string { return 'o' + this.detail(); } } ${program}`, ...lines]);
test('a base can be any class', { timeout: 600000 }, t => compareAll(t, unknown));
// A base without a known class changes the calls of the whole package, so each program needs its own.
test('each base without a known class counts', { skip: !existsSync(runtime) && 'build uvm-runtime first' }, async t => {
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'class-bases-')), input = join(dir, 'app.uvm');
	t.after(() => rm(dir, { recursive: true, force: true }));
	for (const [title, program, ...lines] of unknown) {
		await writeFile(input, compileSource(program, { fileName: 'fixture.ts' }));
		const { status, stdout, stderr } = spawnSync(runtime, [input], { input: 'quit\n', encoding: 'latin1', timeout: 15000, windowsHide: true });
		assert.equal(status, 0, stderr);
		assert.deepEqual(decodeOutput(stdout).flatMap(frame => frame.logs), lines, title);
	}
});

test('a class expression can have static methods', { timeout: 600000 }, t => compareAll(t, [
	['a base', `const Base = class { static detail(): string { return 'base'; } static show(): string { return this.detail(); } }; ${child('Base')}`, 'child base'],
	['a second name', `const Base = class { static detail(): string { return 'base'; } static show(): string { return this.detail(); } }; const Alias = Base; ${child('Alias')}`, 'child base'],
	['a name of its own', `const Base = class Inner { static detail(): string { return 'base'; } static show(): string { return this.detail(); } static again(): string { return Inner.show(); } };
		${child('Base')} console.log(Child.again());`, 'child base', 'base'],
]));

// TypeScript joins two types if they have the same members. The joined type names only one of the classes.
test('a type can hide a class with the same members', { timeout: 600000 }, t => compareAll(t, [
	['records of a list', `class Shape { area(): i32 { return 0; } } class Square extends Shape { override area(): i32 { return 4; } } class Circle extends Shape { override area(): i32 { return 3; } }
		const rows = [{ shape: new Square(), name: 'square' }, { shape: new Circle(), name: 'circle' }]; for (const r of rows) console.log(r.name, r.shape.area());`, 'square 4', 'circle 3'],
	['lists of a list', `${pair} const rows = [[new A()], [new B()]]; for (const r of rows) for (const x of r) console.log(x.id());`, 'a', 'b'],
	['records of a choice', `${pair} function f(n: i32): string { const r = n > 1 ? { v: new A() } : { v: new B() }; return r.v.id(); } console.log(f(1), f(2));`, 'b a'],
	['records of a function', `${pair} function f(n: i32) { if (n > 1) return { v: new A() }; return { v: new B() }; } console.log(f(1).v.id(), f(2).v.id());`, 'b a'],
	['functions', `${pair} const makers = [() => new A(), () => new B()]; for (const m of makers) console.log(m().id());`, 'a', 'b'],
	['maps', `${pair} function f(n: i32): string { const m = n > 1 ? new Map([['k', new A()]]) : new Map([['k', new B()]]); const x = m.get('k'); return x ? x.id() : '-'; } console.log(f(1), f(2));`, 'b a'],
	['a generic class', `${pair} class Box<T> { v: T; constructor(v: T) { this.v = v; } } const rows = [new Box(new A()), new Box(new B())]; for (const r of rows) console.log(r.v.id());`, 'a', 'b'],
	['classes of a list', `${pair} for (const C of [A, B]) { const x = new C(); console.log(x.id()); }`, 'a', 'b'],
	['classes with a default', `${pair} function find(n: i32): typeof A | null { return n > 1 ? A : null; } function f(n: i32) { return new (find(n) ?? B)(); } console.log(f(1).id(), f(2).id());`, 'b a'],
	['a class with more members', `class A { id(): string { return 'a'; } } class B { id(): string { return 'b'; } more(): i32 { return 1; } }
		for (const C of [A, B]) { const x = new C(); console.log(x.id()); }`, 'a', 'b'],
	['a class and its base', `class Base { id(): string { return 'base'; } } class A extends Base { override id(): string { return 'a'; } }
		const rows = [{ v: new A() }, { v: new Base() }]; for (const r of rows) console.log(r.v.id());`, 'a', 'base'],
	['a method beside a function', `class A { go(): string { return 'a'; } } class B { go: () => string = () => 'b'; }
		for (const r of [{ o: new A() }, { o: new B() }]) { const o = r.o; console.log(o.go(), r.o.go()); }`, 'a a', 'b b'],
	['a constant and a parameter', `class A { n: i32; constructor(n: i32) { this.n = n; } id(): string { return 'a' + String(this.n); } get twice(): i32 { return this.n * 2; } }
		class B { n: i32; constructor(n: i32) { this.n = n; } id(): string { return 'b' + String(this.n); } get twice(): i32 { return this.n * 200; } }
		function show(x: A): string { return x.id() + ' ' + String(x.n) + ' ' + String(x.twice); }
		const rows = [{ v: new A(1) }, { v: new B(2) }]; for (const r of rows) { const x = r.v; console.log(x.id(), x.n, x.twice, r.v.twice); console.log(show(r.v)); }`,
	'a1 1 2 2', 'a1 1 2', 'b2 2 400 400', 'b2 2 400'],
	// TypeScript compares the parameters of methods in both directions.
	['parameters of methods', `class A { id(): string { return 'a'; } more(): string { return 'm'; } } class B { id(): string { return 'b'; } }
		class P { run(x: B): string { return x.id(); } } class Q { run(x: A): string { return x.id() + '2'; } }
		const list = [{ p: new P() }, { p: new Q() }]; for (const r of list) console.log(r.p.run(new B()));`, 'b', 'b2'],
	['parameters of setters', `class A { id(): string { return 'a'; } more(): string { return 'm'; } } class B { id(): string { return 'b'; } }
		class P { word: string = ''; set item(x: B) { this.word = x.id(); } } class Q { word: string = ''; set item(x: A) { this.word = x.id() + '2'; } }
		const list = [{ p: new P() }, { p: new Q() }]; for (const r of list) { r.p.item = new B(); console.log(r.p.word); }`, 'b', 'b2'],
]));

// A record, a list, a text or a class itself can have the members of a class as well.
test('a type can hide a value that is no instance', { timeout: 600000 }, t => compareAll(t, [
	['a record', `class A { n: i32 = 3; id(): string { return 'a'; } } const o = { n: 1 as i32, id(): string { return 'record' + String(this.n); } };
		for (const r of [{ v: new A() }, { v: o }]) { const x = r.v; console.log(x.id(), x.n, r.v.id()); }`, 'a 3 a', 'record1 1 record1'],
	['a record with a function', `class A { n: i32 = 3; id(): string { return 'a'; } } for (const r of [{ v: new A() }, { v: { n: 1 as i32, id: (): string => 'arrow' } }]) console.log(r.v.id(), r.v.n);`, 'a 3', 'arrow 1'],
	['a record with a getter', `class A { get n(): i32 { return 3; } } for (const r of [{ v: new A() }, { v: { get n(): i32 { return 9; } } }]) console.log(r.v.n);`, '3', '9'],
	['a record behind a default', `class A { n: i32 = 3; id(): string { return 'a'; } } const o = { n: 1 as i32, id(): string { return 'record' + String(this.n); } };
		function find(k: i32): A | null { return k > 1 ? new A() : null; } function f(k: i32): string { let x = find(k) ?? o; x.n++; const y = x; return y.id() + String(y.n) + String(x instanceof A); } console.log(f(1), f(2));`, 'record22false a4true'],
	['a list and a text', `class A { get length(): i32 { return 3; } } for (const r of [{ v: new A() }, { v: [1, 2, 3, 4] }]) console.log(r.v.length); for (const r of [{ v: new A() }, { v: 'abcdef' }]) console.log(r.v.length);`, '3', '4', '3', '6'],
	['a class', `class A { id(): string { return 'a'; } } class B { static id(): string { return 'static'; } } for (const r of [{ v: new A() }, { v: B }]) console.log(r.v.id());`, 'a', 'static'],
	['the rest of a record', `class A { id(): string { return 'a'; } } const { q, ...rest } = { q: 1 as i32, id: (): string => 'rest' }; for (const r of [{ v: new A() }, { v: rest }]) console.log(r.v.id(), q);`, 'a 1', 'rest 1'],
	['a joined record', `class A { id(): string { return 'a'; } more(): string { return 'm'; } } const o = Object.assign({ id: (): string => 'x' }, { more: (): string => 'y' });
		for (const r of [{ v: new A() }, { v: o }]) console.log(r.v.id(), r.v.more());`, 'a m', 'x y'],
]));

// TypeScript takes a Cat[] for an Animal[], so a store can put a Dog into it.
const animals = `abstract class Animal { abstract id(): string; } class Cat extends Animal { override id(): string { return 'cat'; } purr(): i32 { return 1; } }
	class Dog extends Animal { override id(): string { return 'dog'; } bark(): i32 { return 2; } }`;
test('a place with two types can hold any class', { timeout: 600000 }, t => compareAll(t, [
	['lists', `${animals} const cats: Cat[] = [new Cat()], all: Animal[] = []; const rows = [cats, all]; rows[0].push(new Dog()); for (const c of cats) console.log(c.id());`, 'cat', 'dog'],
	['maps', `${animals} const cats = new Map<string, Cat>([['c', new Cat()]]), all = new Map<string, Animal>(); const rows = [{ m: cats }, { m: all }]; rows[0].m.set('d', new Dog()); for (const c of cats.values()) console.log(c.id());`, 'cat', 'dog'],
	['records', `${animals} const a: { v: Cat } = { v: new Cat() }, b: { v: Animal } = { v: new Cat() }; const rows = [a, b]; rows[0].v = new Dog(); console.log(a.v.id(), b.v.id());`, 'dog cat'],
	['instances', `${animals} class One { v: Cat = new Cat(); } class Any { v: Animal = new Cat(); } const a = new One(), b = new Any(); const rows = [{ h: a }, { h: b }]; rows[0].h.v = new Dog(); console.log(a.v.id(), b.v.id());`, 'dog cat'],
	['parameters of methods', `${animals} class P { feed(pet: Cat): string { return pet.id(); } } class Q { feed(pet: Animal): string { return pet.id() + '!'; } }
		for (const r of [{ p: new Q() }, { p: new P() }]) console.log(r.p.feed(new Dog()));`, 'dog!', 'dog'],
	['a type parameter', `${animals} class Stack<T> { items: T[] = []; push(v: T): void { this.items.push(v); } last(): T { return this.items[this.items.length - 1]; } }
		const cats = new Stack<Cat>(), all = new Stack<Animal>(); for (const r of [{ s: cats }, { s: all }]) r.s.push(new Dog()); const c = cats.last(); console.log(c.id());`, 'dog'],
	['a type parameter and its limit', `${animals} function add<T extends Animal>(list: T[], all: Animal[]): void { const rows = [{ l: list }, { l: all }]; rows[0].l.push(new Dog()); }
		const cats: Cat[] = [new Cat()]; add(cats, []); for (const c of cats) console.log(c.id());`, 'cat', 'dog'],
	['a default in a pattern', `${animals} const cats: Cat[] = [new Cat()], all: Animal[] = []; function f(o: { l?: Cat[] }): void { const { l = all } = o; l.push(new Dog()); } f({ l: cats }); for (const c of cats) console.log(c.id());`, 'cat', 'dog'],
	['results', `${animals} const cats: Cat[] = [new Cat()], all: Animal[] = []; function f(k: i32) { if (k > 0) return { l: cats }; return { l: all }; } f(1).l.push(new Dog()); for (const c of cats) console.log(c.id());`, 'cat', 'dog'],
	['a union of functions', `${animals} const cats: Cat[] = [new Cat()], all: Animal[] = []; const a = (): Cat[] => cats, b = (): Animal[] => all;
		function f(g: (() => Cat[]) | (() => Animal[])): void { g().push(new Dog()); } f(a); f(b); for (const c of cats) console.log(c.id());`, 'cat', 'dog'],
	['functions in a list', `${animals} const cats: Cat[] = [new Cat()], all: Animal[] = []; const rows = [(): Cat[] => cats, (): Animal[] => all]; rows[0]().push(new Dog()); for (const c of cats) console.log(c.id());`, 'cat', 'dog'],
	['classes in a list', `${animals} class One { l: Cat[] = [new Cat()]; } class Any { l: Animal[] = []; } const rows = [One, Any]; const x = new rows[0](); x.l.push(new Dog());
		function show(one: One): void { for (const c of one.l) console.log(c.id()); } if (x instanceof One) show(x);`, 'cat', 'dog'],
	['a base class behind it', `abstract class Animal { abstract id(): string; } abstract class Pet extends Animal { name(): string { return 'pet ' + this.id(); } }
		class Cat extends Pet { override id(): string { return 'cat'; } } class Dog extends Animal { override id(): string { return 'dog'; } name(): string { return 'other'; } }
		const cats: Cat[] = [], all: Animal[] = []; const rows = [{ l: cats }, { l: all }]; rows[0].l.push(new Dog()); const pets: Pet[] = [cats[0]]; for (const p of pets) console.log(p.name(), p.id());`, 'other dog'],
]));

test('a test with instanceof names the class', { timeout: 600000 }, t => compareAll(t, [['tests and early ends', `
	class S { v(): i32 { return 0; } } class A extends S { override v(): i32 { return 1; } } class B extends S { override v(): i32 { return 2; } }
	const rows = [{ x: new A() }, { x: new B() }];
	function a(x: S): i32 { if (!(x instanceof A)) return -1; return x.v(); }
	function b(x: S): i32 { return x instanceof B ? x.v() * 100 : x.v(); }
	function c(x: S): i32 { const early = g(); if (!(x instanceof A)) return early; return g() + 50; function g(): i32 { return x.v(); } }
	function d(x: S): i32 { if (!(x instanceof A)) { if (rows.length > 9) return 0; } return x.v(); }
	function e(x: S): i32 { if (x instanceof A) { x = rows[1].x; return x.v(); } return 0; }
	function f(x: S): i32 { L: { if (!(x instanceof A)) break L; return x.v(); } return x.v() + 80; }
	for (const r of rows) console.log(a(r.x), b(r.x), c(r.x), d(r.x), e(r.x), f(r.x));`, '1 1 51 1 2 1', '-1 200 2 2 0 82'],
	['another receiver', `class A { n: i32 = 1; id(): i32 { return this.n; } both(): i32 { return this.id() * 10; } } class B { s: string = 'b'; n: i32 = 2; id(): i32 { return this.n + 5; } both(): i32 { return 0; } }
		const a = new A(); for (const r of [{ v: new A() }, { v: new B() }]) console.log(a.both.call(r.v), a.both.apply(r.v, []));`, '10 10', '70 70'],
]));

// TypeScript keeps the class of a test although a call has stored another value.
const items = `interface I { readonly n: i32; id(): string } class A implements I { n: i32 = 3; id(): string { return 'a'; } } class B implements I { get n(): i32 { v = null; return 4; } id(): string { return 'b'; } } let v: i32 | null = 1;`;
test('an outdated test can hide any value of an interface', { timeout: 600000 }, t => compareAll(t, [
	['a class', `${items} let x: I = new A(); function lose(): void { x = new B(); } function f(): string { if (x instanceof A) { lose(); return x.id() + String(x.n); } return 'no'; } console.log(f(), f());`, 'b4 no'],
	['a record', `${items} let x: I = new A(); function lose(): void { x = { n: 7, id(): string { return 'r'; } }; } function f(): string { if (x instanceof A) { lose(); return x.id() + String(x.n); } return 'no'; } console.log(f(), f());`, 'r7 no'],
	['a record beside a class', `${items} let x: A | { n: i32; id(): string } = new A(); function lose(): void { x = { n: 1, id(): string { return 'r'; } }; }
		function f(): string { if (x instanceof A) { lose(); return x.id() + String(x.n); } return 'no'; } console.log(f(), f());`, 'r1 no'],
	['a field', `${items} class H { x: I = new A(); lose(): void { this.x = new B(); } f(): string { if (this.x instanceof A) { this.lose(); return this.x.id() + String(this.x.n); } return 'no'; } } const h = new H(); console.log(h.f(), h.f());`, 'b4 no'],
	['an element', `${items} const l: I[] = [new A()]; function lose(): void { l[0] = new B(); } function f(): string { if (l[0] instanceof A) { lose(); return l[0].id() + String(l[0].n); } return 'no'; } console.log(f(), f());`, 'b4 no'],
	['a getter that stores', `${items} let x: I = new A(); function lose(): void { x = new B(); v = 1; }
		function f(): i32 { if (x instanceof A) { lose(); if (v !== null) { const k = x.n; const w: i32 | null = v; return k + (w ?? 100); } } return 0; } console.log(f(), f());`, '104 0'],
	...[['a getter of another class', 'n: i32 = 3;', 'A | B', 'class B { get n(): i32 { v = null; return 4; } }', 'new B()', 'x.n'],
		['a function of another class', 'n(): i32 { return 3; }', 'A | B', 'class B { n: () => i32 = () => { v = null; return 4; }; }', 'new B()', 'x.n()'],
		['a method of a record', 'n(): i32 { return 3; }', 'A | { n(): i32 }', '', '{ n(): i32 { v = null; return 4; } }', 'x.n()'],
		['a getter of a record', 'n: i32 = 3;', 'A | { readonly n: i32 }', '', '{ get n(): i32 { v = null; return 4; } }', 'x.n'],
	].map(([title, member, type, other, value, read]) => [title, `let v: i32 | null = 1; class A { ${member} } ${other} let x: ${type} = new A(); function lose(): void { x = ${value}; v = 1; }
		function f(): i32 { if (x instanceof A) { lose(); if (v !== null) { const k = ${read}; const w: i32 | null = v; return k + (w ?? 100); } } return 0; } console.log(f(), f());`, '104 0']),
]));

test('the result of a method behind an outdated test is not surely new', () => {
	const program = body => `const kept: i32[] = [7]; class A { make(): i32[] { return [1, 2]; } } class B { make(): i32[] { return kept; } } ${body}`;
	const use = 'const l: (i32 | null)[] = x.make(); l[0] = null; return l.length;';
	compileSource(program(`function f(x: A | B): i32 { if (x instanceof A) { ${use} } return 0; } console.log(f(new A()), f(new B()));`));
	assert.throws(() => compileSource(program(`let x: A | B = new A(); function lose(): void { x = new B(); } function f(): i32 { if (x instanceof A) { lose(); ${use} } return 0; } console.log(f());`)), /mutable element is invariant/);
});

// The check of a tested value has to know everything that a call or a read can store.
test('a hidden member can store a tested value', { timeout: 600000 }, t => compareAll(t, [
	['a getter of a class', `class A { x: i32 = 1; } class B { get x(): i32 { v = null; return 2; } set x(k: i32) {} }`, 'const k = r.o.x;', '{ o: new B() }'],
	['a function of a class', `class A { go(): void {} } class B { go: () => void = () => { v = null; }; }`, 'r.o.go();', '{ o: new B() }'],
	['a method of a record', `class A { go(): void {} }`, 'r.o.go();', '{ o: { go(): void { v = null; } } }'],
	['a function of a record', `class A { go(): void {} }`, 'r.o.go();', '{ o: { go: (): void => { v = null; } } }'],
].map(([title, classes, use, other]) => [title, `let v: i32 | null = 1; ${classes}
	for (const r of [{ o: new A() }, ${other}]) { v = 1; if (v !== null) { ${use} const w: i32 | null = v; console.log(w ?? 7); } }`, '1', '7'])));

test('an ordinary program keeps its tested values', { timeout: 600000 }, t => compareAll(t, [['a second port', `
	class Port { last: string | null = null; write(t: string): void { console.log(t); } send(): void { if (this.last !== null) { this.write(this.last); console.log(this.last.length); } } }
	const fake = { sent: '', write(t: string): void { this.sent += t; } }; const port = new Port(); port.last = 'abc'; port.send(); fake.write('q'); port.last = null; port.send(); console.log(fake.sent);`, 'abc', '3', 'q']]));

// Calls that look for their method when they run.
const generalCalls = ir => ir.match(/call [^\n]*@uvm_aot_invoke_method\(/g)?.length ?? 0;
test('the calls stay direct behind a constant and beside other classes', { timeout: 600000 }, t => compareTyped(t, {
	source: `import * as lib from './lib.js';
		let steps: i32 = 0;
		class Fast extends lib.Alias { override size(n: i32): i32 { steps++; return n * 3; } static override unit(n: i32): i32 { steps++; return n + 5; } }
		class Other { size(n: i32): i32 { steps += 2; return n; } }
		function sum(m: lib.Motor, n: i32): i32 { let s: i32 = 0; for (let i = 0; i < n; i++) s += m.turn(i); return s; }
		function own(o: Other, n: i32): i32 { let s: i32 = 0; for (let i = 0; i < n; i++) s += o.size(i); return s; }
		console.log(sum(new lib.Motor(), 5), sum(new Fast(), 5), own(new Other(), 5), Fast.all(4), lib.Motor.all(4), steps);`,
	files: { 'lib.ts': `export class Motor {
		size(n: i32): i32 { return n * 2; } turn(n: i32): i32 { return this.size(n) + 1; }
		static unit(n: i32): i32 { return n; } static scale(n: i32): i32 { return n * 10; } static all(n: i32): i32 { return this.unit(n) + this.scale(n); }
	} export const Alias = Motor;` },
	expandCalls: false,
	// Fast has a size and a unit of its own, so these two calls must look for the method.
}, ['25 35 10 49 44 16'], ir => assert.equal(generalCalls(ir), 2)));

// Nothing joins the two lists of the first program, so an element of bars is a Bar there.
// With the joined type of the second program, it can be a Square too, and the call tests both classes.
for (const [title, joins, classes] of [['keeps direct calls', '', 1], ['can hold any shape behind a joined type', 'const rows = [bars, all]; rows[0].push(new Square());', 2]])
	test(`a list of a class beside a list of its base ${title}`, { timeout: 600000 }, t => {
		const source = `let steps: i32 = 0;
			class Shape { w: i32 = 2; area(k: i32): i32 { steps++; return k; } }
			class Square extends Shape { override area(k: i32): i32 { steps += 2; return this.w * this.w + k; } }
			class Bar extends Shape { h: i32 = 5; override area(k: i32): i32 { steps += 3; return this.w * this.h + k; } }
			function last<T extends Shape>(list: T[]): T { return list[list.length - 1]; }
			function total(bars: Bar[], n: i32): i32 { let s: i32 = 0; for (let i = 0; i < n; i++) for (const b of bars) s += b.area(i); return s; }
			const all: Shape[] = [new Square(), new Bar()], bars: Bar[] = [new Bar(), new Bar()];
			console.log(total(bars, 3), last(all).w, last(bars).h, steps); ${joins} console.log(total(bars, 1), steps);`;
		const total = functionCode(source, { expandCalls: false }).find(({ name }) => name.startsWith('total'));
		assert.equal(total.code.filter(([op]) => op === OP.CALL).length, classes);
		return compareTyped(t, { source, expandCalls: false }, ['66 2 5 18', classes > 1 ? '24 26' : '20 24'], ir => assert.equal(generalCalls(ir), 0));
	});
