// SilicTS direct fields of class instances. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';
import { classProgram, nodeLogs } from './list-programs.mjs';
import { compareTyped } from './typed-executors.mjs';

const count = (ir, name) => (ir.match(new RegExp(`call [^\\n]*@uvm_aot_${name}\\(`, 'g')) ?? []).length;

const kept = `
class Point {
	x: i32; y: i32;
	constructor(x: i32, y: i32) { this.x = x; this.y = y; }
	get sum(): i32 { return this.x + this.y; }
	set both(value: i32) { this.x = value; this.y = value; }
	plus(other: Point): Point { return new Point(this.x + other.x, this.y + other.y); }
	move(dx: i32): this { this.x += dx; return this; }
}
class Entry { value: i32; next: Entry | null = null; constructor(value: i32) { this.value = value; } }
class Log { text: string = ''; lines: i32 = 0; last: string | null = null; add(part: string): void { this.text += part; this.lines++; this.last = part; } }
class Store {
	items: Map<string, Log> = new Map(); all: Set<Log> = new Set(); points: Point[] = []; main: Point;
	constructor(main: Point) { this.main = main; }
	log(name: string): Log { let log = this.items.get(name); if (!log) { log = new Log(); this.items.set(name, log); this.all.add(log); } return log; }
}
class Shape { name: string; constructor(name: string) { this.name = name; } area(): f32 { return 0; } label(): string { return this.name + ':' + this.area(); } }
class Square extends Shape { side: f32; constructor(name: string, side: f32) { super(name); this.side = side; } override area(): f32 { return this.side * this.side; } }
class Disc extends Shape { r: f32; constructor(name: string, r: f32) { super(name); this.r = r; } override area(): f32 { return this.r * this.r * 3; } }
class Wheel { turns: i32 = 0; readonly hub: Point = new Point(1, 2); spin(by: i32): void { this.turns += by; this.hub.move(by); } }
class Car {
	readonly front: Wheel = new Wheel(); readonly rear: Wheel; size: f32;
	constructor(size: f32, public place: i32) { this.rear = new Wheel(); this.size = size * 2; }
	drive(by: i32): i32 { this.front.spin(by); this.rear.spin(-by); return this.front.turns + this.rear.hub.x; }
}
function make(i: i32): Point { return new Point(i, i + 1); }
function chain(count: i32): Entry | null { let head: Entry | null = null; for (let i: i32 = 0; i < count; i++) { const e = new Entry(i * i); e.next = head; head = e; } return head; }
let p = make(1);
for (let i: i32 = 0; i < 5; i++) p = p.plus(make(i)).move(1);
p.both = p.sum;
console.log(p.x, p.y, p.sum);
let total: i32 = 0, depth: i32 = 0;
for (let e = chain(6); e; e = e.next) { total += e.value; depth++; }
console.log(total, depth);
const store = new Store(p);
for (const word of ['a', 'b', 'a', 'c', 'a']) store.log(word).add(word + total);
for (const [name, log] of store.items) console.log(name, log.text, log.lines, log.last);
let lines: i32 = 0;
for (const log of store.items.values()) lines += log.lines;
for (const log of store.all) { log.lines = 0; log.last = null; }
store.items.forEach((log, name) => { lines += log.lines; if (log.last === null) console.log('cleared', name); });
console.log(lines, store.items.get('z')?.lines, store.items.get('a')!.text.length, store.main === p);
for (let i: i32 = 0; i < 4; i++) store.points.push(make(i));
store.points.push(store.main);
for (const q of store.points) q.move(q.sum);
console.log(store.points.map(q => q.x).join(), p.x, store.points[1].plus(p).y);
const shapes: Shape[] = [new Square('s', 2), new Disc('d', 1), new Shape('n')];
for (const shape of shapes) { shape.name += '!'; console.log(shape.label(), shape instanceof Disc); }
const callbacks = shapes.map(shape => () => shape.area());
console.log(callbacks.map(run => run()).join());
function garage(count: i32): Car[] { const cars: Car[] = []; for (let i: i32 = 0; i < count; i++) cars.push(new Car(i, i + 1)); return cars; }
const cars = garage(3);
for (let i: i32 = 0; i < 4; i++) for (const car of cars) total += car.drive(i + car.place);
console.log(total, cars[1].front === cars[2].front, cars[0].rear instanceof Wheel, cars.map(car => car.size + ':' + car.front.hub.sum).join());
`;

test('class instances keep direct fields wherever the program holds them', { timeout: 300000 }, async t => {
	await compareTyped(t, kept, nodeLogs(kept), ir => {
		assert.equal(count(ir, 'property_get_scalar'), 0);
		// The bodies of the constructors stay in the package.
		assert.ok(count(ir, 'property_set') <= 10, `${count(ir, 'property_set')} property stores`);
	});
});

// Programs at the edge of the proof, inside or outside it.
const escapes = {
	'a literal behind the same interface': `
		interface Both { n: i32; m: i32; }
		class A implements Both { n: i32; m: i32; constructor(n: i32) { this.n = n; this.m = 2; } }
		function read(a: Both): i32 { return a.n * 10 + a.m; }
		const list: Both[] = [new A(1), { m: 5, n: 3 }];
		for (const a of list) { a.m++; console.log(read(a)); }`,
	'a changed prototype': `
		class A { n: i32 = 1; hit(): i32 { return this.n; } }
		class B extends A { extra: i32 = 4; override hit(): i32 { return this.n + this.extra; } }
		const list: A[] = [new A(), new B()];
		let t: i32 = 0;
		for (const a of list) { a.n += 2; t = t * 10 + a.hit(); }
		console.log(t, Object.keys(list[1]).join());`,
	'a constructor that calls code': `
		class A { n: i32; constructor(n: i32) { this.n = n; if (n > 1) this.#bump(); } #bump(): void { this.n *= 10; } }
		const made = [1, 2, 3].map(n => new A(n));
		for (const a of made) { a.n++; console.log(a.n); }`,
	'classes that create each other': `
		let made: i32 = 0;
		class B { a: A | null = null; id: i32; constructor(id: i32) { this.id = id; made++; if (id > 0) this.a = new A(id - 1); } }
		class A { b: B; n: i32; constructor(n: i32) { this.n = n; this.b = new B(n); } depth(): i32 { const a = this.b.a; return a === null ? 1 : 1 + a.depth(); } }
		class C { a: A = new A(3); again: C | null = null; grow(): C { const next = new C(); this.again = next; return next; } }
		function run(): i32 { const c = new C(); c.a.n += 5; c.grow().a.n++; return c.a.n * 100 + c.again!.a.n * 10 + c.a.depth(); }
		console.log(run(), made);`,
	'parts that log and throw': `
		class Part { id: i32; constructor(id: i32) { console.log('part', id); if (id > 3) throw new Error('part ' + id); this.id = id; } }
		class Whole { first: Part = new Part(1); n: i32; second: Part; constructor(n: i32) { this.n = n; this.second = new Part(n); } sum(): i32 { return this.first.id + this.second.id + this.n; } }
		function next(n: i32): i32 { console.log('next', n); return n; }
		for (let i: i32 = 2; i < 5; i++) try { const w = new Whole(next(i)); w.n++; console.log(w.sum()); } catch (e) { console.log(e.message); }`,
	'parts made in closures and generators': `
		class Part { n: i32 = 2; }
		class Whole { part: Part = new Part(); m: i32 = 1; }
		const later = [1, 2].map(k => () => { const w = new Whole(); w.part.n += k; return w; });
		function* all(): Generator<Whole> { for (const f of later) yield f(); yield new Whole(); }
		let t: i32 = 0;
		for (const w of all()) { w.m += w.part.n; t = t * 10 + w.m; }
		console.log(t);`,
	'enumerated fields': `
		class A { b: i32 = 1; a: string = 'x'; }
		function show(a: A): string { const keys: string[] = []; for (const k in a) keys.push(k); return keys.join() + JSON.stringify(a); }
		const one = new A(), two = new A();
		two.a += 'y'; two.b = 7;
		console.log(show(one), show(two), Object.keys(two).length);`,
	'a method used as a value': `
		class A { n: i32 = 5; step: () => i32 = () => 1; hit(): i32 { return this.n; } }
		const a = new A(), b = new A();
		a.step = () => { a.n++; return a.n; };
		console.log(a.step(), b.step(), a.hit(), b.hit());`,
	'an async result': `
		class A { n: i32 = 1; async grow(): Promise<A> { await Promise.resolve(); this.n += 4; return this; } }
		async function run(): Promise<void> { const a = await new A().grow(); a.n++; const b = await a.grow(); console.log(a.n, b === a); }
		run();`,
	'a generator': `
		class A { n: i32; constructor(n: i32) { this.n = n; } *up(): Generator<A> { for (let i: i32 = 0; i < 3; i++) yield new A(this.n + i); } }
		let t: i32 = 0;
		for (const a of new A(4).up()) { a.n *= 2; t += a.n; }
		console.log(t);`,
	'an accessor and a field with one name in a subclass chain': `
		class A { protected raw: i32 = 1; get v(): i32 { return this.raw; } set v(n: i32) { this.raw = n * 2; } }
		class B extends A { more: i32 = 3; override get v(): i32 { return this.raw + this.more; } override set v(n: i32) { this.raw = n; } }
		const list: A[] = [new A(), new B()];
		for (const a of list) { a.v = 6; a.v += 1; console.log(a.v); }`,
	'a Map key and a list of maps': `
		class Key { id: i32; constructor(id: i32) { this.id = id; } }
		const names: Map<Key, string> = new Map(), groups: Map<string, Key>[] = [new Map(), new Map()];
		const one = new Key(1), two = new Key(2);
		names.set(one, 'one').set(two, 'two');
		groups[1].set('x', one); groups[0].set('x', two);
		for (const key of names.keys()) key.id += 10;
		for (const [key, name] of names.entries()) console.log(key.id, name);
		console.log(groups.map(g => g.get('x')!.id).join(), names.has(one), names.delete(two), names.size);
		const copy = new Map(names), listed = [...names.keys()];
		console.log(copy.get(one), listed[0].id, listed[0] === one);`,
	'a type parameter and an interface': `
		interface Named { name: string; }
		class A { name: string; n: i32 = 0; constructor(name: string) { this.name = name; } }
		class B { extra: i32 = 1; name: string = 'b'; }
		function first<T extends Named>(items: T[]): T { items[0].name += '+'; return items[0]; }
		const a = first([new A('a'), new A('c')]), b = first([new B()]);
		a.n += 3; b.extra += a.n;
		const both: Named[] = [a, b, { name: 'plain' }];
		for (const item of both) { item.name += '.'; console.log(item.name); }
		console.log(a.n, b.extra, a.name, b.name);`,
};
// Node logs these after the program has returned.
const later = { 'an async result': ['10 true'] };
for (const [name, source] of Object.entries(escapes))
	test(`class instances with ${name} behave like in Node`, { timeout: 300000 }, async t =>
		compareTyped(t, source, later[name] ?? nodeLogs(source), () => {}));

for (const seed of [3, 11, 24, 37])
	test(`classProgram ${seed} matches Node, the interpreter and LLVM`, { timeout: 300000 }, async t => {
		const source = classProgram(seed);
		await compareTyped(t, source, nodeLogs(source), () => {});
	});
