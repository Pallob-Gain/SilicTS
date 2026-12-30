// SilicTS constructors that run on an object with all fields. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { compareAll } from './compare-programs.mjs';
import { nodeLogs } from './list-programs.mjs';
import { packageSections } from './package-sections.mjs';

/** Counts the accesses by name and the direct ones of a program, all or in the function `name`. */
function operations(source, name, files) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', files }), counts = { named: 0, direct: 0 };
	let at = packageSections(binary).functions + 2;
	for (const fn of validateSourceMap(sourceMap, binary).functions) {
		const count = binary.readUInt32LE(at + 4);
		if (!name || fn.name === name) for (let pc = 0; pc < count; pc++) {
			const from = at + 8 + pc * 8, op = binary[from];
			if (op === OP.VALUE_OP && [VALUE.GET, VALUE.SET].includes(binary.readUInt16LE(from + 2))) counts.named++;
			counts.direct += op === OP.FIELD_GET || op === OP.FIELD_SET;
		}
		at += 8 + count * 8;
	}
	return counts;
}

/** A program with a loop over instances of `Item`, which has a field `n`. */
const looped = (members, args = '4', before = '', after = '') => `${before} class Item { ${members} step(v: i32): void { this.n += v; } }
	const items = [new Item(${args}), new Item(${args})];
	function run(count: i32): i32 { let all: i32 = 0; for (let i: i32 = 0; i < count; i++) for (const item of items) { item.step(i); all += item.n; } return all; }
	console.log(run(5)); ${after}`;

test('statements in a constructor leave the direct fields', () => {
	for (const program of [
		['n: i32; constructor(n: i32) { if (n < 0) throw new Error("negative"); this.n = n; }'],
		['n: i32; constructor(n: i32) { const double = n * 2; this.n = double + 1; }'],
		['n: i32 = 0; constructor(n: i32) { for (let i: i32 = 0; i < n; i++) this.n += i; }'],
		['n: i32; list: i32[] = []; constructor(n: i32) { this.n = n; for (let i: i32 = 0; i < n; i++) this.list.push(i); }'],
		['n: i32; kind: string; constructor(n: i32) { if (n > 3) { this.n = n; this.kind = "big"; } else { this.n = 0; this.kind = "small"; } }'],
		['n: i32 = 0; name: string = ""; constructor(n: i32) { this.n = n; this.start("x"); } private start(name: string): void { this.name = name + this.n; }'],
		['n: i32 = 0; constructor(n: i32) { this.#start(n); } #start(n: i32): void { if (n > 2) this.n = n; }'],
		['n: i32 = 0; constructor(n: i32) { this.twice = n; } set twice(n: i32) { this.n = n * 2; }'],
		['n: i32 = 1; constructor(n: i32) { switch (n) { case 4: this.n = 9; break; default: this.n = 2; } }'],
		['n: i32 = 1; constructor(n: i32) { try { if (n > 3) throw new Error("large"); this.n = n; } catch { this.n = 3; } }'],
		['n: i32 = 1; constructor(n: i32) { if (n > 3) return; this.n = n; }'],
		['n: i32; constructor({ from, by = 2 }: { from: i32, by?: i32 }, ...rest: i32[]) { let all = from * by; for (const v of rest) all += v; this.n = all; }', '{ from: 3 }, 4, 5'],
		['n: i32; add: (v: i32) => i32 = v => this.n + v; constructor(n: i32) { const start = n + 1; this.n = start; }'],
		['n: i32; f: (() => i32) | null = null; g: (() => i32) | null = null; constructor(n: i32) { this.n = n; if (n > 3) this.f = this.g = () => this.n; const f = this.f; if (f) this.n += f(); }', '4', '', 'const h = items[0].g; console.log(h ? h() : 0);'],
		['static made: i32 = 0; n: i32; constructor(n: i32) { Item.made++; this.n = n + Item.made; }'],
		['n: i32; constructor(n: i32) { made.push(n); this.n = made.length; }', '4', 'const made: i32[] = [];'],
		['n: i32; next: Item | null; constructor(n: i32) { let last: Item | null = null; if (n > 0) last = new Item(n - 1); this.next = last; this.n = n; }'],
		['n: i32; private unread: i32; constructor(n: i32) { const v = n + 1; this.unread = v; this.n = v; }'],
	]) {
		const { named, direct } = operations(looped(...program), 'run');
		assert.deepEqual([named, direct > 2], [0, true], program[0]);
	}
	const { named, direct } = operations(`class Base { n: i32; constructor(n: i32) { if (n > 9) n = 9; this.n = n; } step(v: i32): void { this.n += v; } }
		class Middle extends Base { m: i32 = 2; } class Item extends Middle { k: i32 = 0; constructor(n: i32) { const twice = n * 2; super(twice); this.k = this.n * this.m; } override step(v: i32): void { this.k += v; super.step(this.k); } }
		const items: Base[] = [new Item(2), new Middle(3)]; function run(count: i32): i32 { let all: i32 = 0; for (let i: i32 = 0; i < count; i++) for (const item of items) { item.step(i); all += item.n; } return all; } console.log(run(5));`, 'run');
	assert.deepEqual([named, direct > 4], [0, true]);
	const box = operations(`class Box<T> { reads: i32 = 0; value: T; constructor(value: T, times: i32) { for (let i: i32 = 0; i < times; i++) this.reads++; this.value = value; } get(): T { this.reads++; return this.value; } }
		const items = [new Box<f64>(2.5, 1), new Box<f64>(1, 2)]; function run(count: i32): f64 { let all: f64 = 0; for (let i: i32 = 0; i < count; i++) for (const item of items) all += item.get(); return all; } console.log(run(5), new Box("a", 1).get());`, 'run');
	assert.deepEqual([box.named, box.direct > 2], [0, true]);
	// The planned code of `new V` stands in the constructor of Item, but the parameters of V are no variables of it.
	const nested = operations(`let made: i32 = 0; class V { x: f64; y: f64; constructor(x: f64, y: f64) { this.x = x * 0.5; this.y = y * 0.5; } }
		class Item { at: V = new V(2, 4); by: V; n: i32; constructor(n: i32) { if (n > 9) n = 9; made++; this.n = n; this.by = new V(n, 1); } step(): void { this.at.x += this.by.x; this.at.y += this.by.y; } }
		const items: Item[] = []; function add(n: i32): void { items.push(new Item(n)); } for (let i: i32 = 0; i < 4; i++) add(i);
		function run(count: i32): f64 { let all: f64 = 0; for (let i: i32 = 0; i < count; i++) for (const item of items) { item.step(); all += item.at.x * item.n; } return all; } console.log(run(5), made);`, 'run');
	assert.deepEqual([nested.named, nested.direct > 4], [0, true]);
});

test('an object keeps its direct fields although the program lists its keys', () => {
	const members = 'n: i32; constructor(n: i32) { if (n > 9) n = 9; this.n = n; }';
	assert.equal(operations(looped(members), 'run').named, 0);
	for (const use of ['console.log(JSON.stringify(items[0]));', 'console.log(Object.keys(items[0]).join());', 'for (const key in items[0]) console.log(key);'])
		assert.equal(operations(looped(members, '4', '', use), 'run').named, 0, use);
	assert.ok(operations(looped(members, '...[4] as [i32]'), 'run').named > 0);
});

test('a constructor without room for its arguments runs as before', () => {
	const names = Array.from({ length: 20 }, (_, i) => `v${i}`), parameters = Array.from({ length: 14 }, (_, i) => `p${i}`);
	const program = count => `${names.map(name => `let ${name}: i32 = 1;`).join(' ')} class Item { n: i32; constructor(${parameters.slice(0, count).map(name => `${name}: i32`).join(', ')}) { ${names.map(name => `${name}++;`).join(' ')} this.n = ${[...names, ...parameters.slice(0, count)].join(' + ')}; } step(v: i32): void { this.n += v; } }
		const items = [new Item(${parameters.slice(0, count).map((_, i) => i).join(', ')})]; function run(count: i32): i32 { let all: i32 = 0; for (let i: i32 = 0; i < count; i++) for (const item of items) { item.step(i); all += item.n; } return all; } console.log(run(5));`;
	assert.equal(operations(program(3), 'run').named, 0);
	assert.ok(operations(program(14), 'run').named > 0);
});

test('a function without registers for these constructions still compiles', () => {
	const names = Array.from({ length: 236 }, (_, i) => `v${i}`), fields = Array.from({ length: 12 }, (_, i) => `f${i}`);
	operations(`class Item { ${fields.map(name => `${name}: i32;`).join(' ')} constructor(n: i32) { let v = n; if (v > 9) v = 9; ${fields.map((name, i) => `this.${name} = v + ${i};`).join(' ')} } } const items: Item[] = [];
		function run(x: i32): i32 { ${names.map((name, i) => `let ${name}: i32 = x * ${i};`).join(' ')} for (let i: i32 = 0; i < 3; i++) { ${names.map((name, i) => `${name} += i ^ ${i};`).join(' ')} items.push(new Item(i)); } return ${names.join(' + ')}; } console.log(run(3), items[1].f3);`);
});

// Each of these stores in a constructor runs a setter that reads a field of a subclass.
const stores = ['this.acc += a;', 'this.acc++;', '--this.acc;', '(this.acc) *= 3;', 'this["acc"] -= a;', 'this.#sub(a);', 'this.zero ||= a;', 'this.none ??= a;', 'this.acc &&= a;'];
const setters = `const log: string[] = []; ${stores.map((store, i) => `
	class A${i} { n: i32 = 3; constructor(a: i32) { if (a > 5) a = 5; ${store} } get acc(): i32 { return this.n; } set acc(v: i32) { this.n = v; log.push(this.name() ?? 'none'); } get zero(): i32 { return 0; } set zero(v: i32) { this.acc = v; }
		get none(): i32 | null { return null; } set none(v: i32 | null) { this.acc = v ?? 0; } #sub(a: i32): void { this.acc -= a; } name(): string | undefined { return 'A'; } }
	class D${i} extends A${i} { z?: string = 'late'; override name(): string | undefined { return this.z; } more(): i32 { this.n++; return this.n; } }
	const list${i} = [new D${i}(1), new D${i}(2)]; for (let i: i32 = 0; i < 3; i++) for (const d of list${i}) log.push(d.more() + (d.z ?? ''));`).join('')} console.log(log.join());`;

test('constructor updates cannot expose an unfinished subclass through a setter', () => {
	for (const store of ['this.acc = 1', 'this.acc += 1', '++this.acc', 'this.acc--', '(this.acc) *= 2', 'this["acc"] ||= 1', 'this.#step()', 'default']) {
		const source = `
			function observe(x: Base): void { if (x instanceof Child) console.log(x.value); }
			class Base {
				n: i32 = 0;
				${store === 'default' ? 'constructor(n: i32 = this.acc++) {}' : `constructor() { ${store}; }`}
				get acc(): i32 { return this.n; }
				set acc(v: i32) { observe((this)); this.n = v; }
				#step(): void { this.acc += 1; }
			}
			class Child extends Base { value: i32 = 5; }
			new Child();
		`;
		assert.throws(() => compileSourceArtifact(source, { fileName: 'setter.ts' }), /publish this/, store);
	}
});

const programs = {
	'a constructor keeps its order and its errors': [
		['errors between the stores', `class P { x: i32 = 0; y: i32 = 0; name: string = ''; constructor(x: i32, y: i32) { this.x = x; if (y > 3) throw new Error('y ' + this.x); this.y = y; this.name = 'p' + this.x; if (x === 2) throw new Error(this.name); } }
			const list: P[] = []; for (let i: i32 = 0; i < 6; i++) try { list.push(new P(i, i)); } catch (e) { console.log(e.message); } for (const p of list) { p.x += p.y; console.log(p.x, p.name); }`],
		['effects of arguments, defaults, fields and statements', `let log = ''; function say(n: i32): i32 { log += n; return n; }
			class A { a: i32 = say(1); b: i32; constructor(p: i32 = say(2), public q: i32 = say(p + 1)) { say(4); this.b = say(5) + this.a; } } class B extends A { c: i32 = say(6); d: i32 = 0; constructor(p: i32, public r: i32 = say(8)) { const v = say(7); super(p + v); say(9); this.d = this.c + this.q; } go(): i32 { this.d++; return this.d + this.b + this.r; } }
			const list = [new B(say(0)), new B(3, 4)]; let all: i32 = 0; for (let i: i32 = 0; i < 3; i++) for (const b of list) all += b.go(); console.log(log, all); const a = new A(); a.b++; console.log(log.length, a.b, a.q);`],
		['implicit constructors pass all arguments on', `class A { a: i32; t: string; constructor(a: i32, t: string = 'd', ...rest: i32[]) { let s = a; for (const r of rest) s += r; this.a = s; this.t = t + rest.length; } } class B extends A { b: i32 = 7; m: i32[] = [1, 2]; } class C extends B { }
			class D extends C { d: i32; constructor(d: i32) { const q = d * 2; super(q, 'x' + d, 1, 2, 3); this.d = d + this.a; } go(): i32 { this.d += this.b; this.b++; return this.d + this.m.length; } }
			const list = [new D(1), new D(2)]; for (let i: i32 = 0; i < 3; i++) for (const d of list) console.log(d.go(), d.a, d.t); const b = new B(4), c = new C(5, 'cc', 9); b.b += c.b; console.log(b.a, b.t, b.b, c.a, c.t, c.m === b.m, c instanceof A);`],
		['spreads in super()', `class A { a: i32; n: i32; constructor(a: i32 = 9, ...m: i32[]) { let s = a; for (const x of m) s += x; this.a = s; this.n = m.length; } } class B extends A { b: i32; constructor(...r: i32[]) { const q = r.length; super(q, ...r); this.b = q + this.a; } go(): i32 { this.b++; return this.b + this.n; } }
			class C extends A { c: i32; constructor(p: [i32, i32]) { super(...p); this.c = p[0]; } } const list = [new B(1, 2), new B(), new B(5)]; let t: i32 = 0; for (let i: i32 = 0; i < 3; i++) for (const b of list) t += b.go(); const c = new C([4, 5]); c.a += c.c; console.log(t, c.a, c.n);`],
		['an early return and a helper that calls itself', `class T { total: i32 = 0; depth: i32 = 0; text: string = ''; constructor(n: i32) { this.walk(n); if (n === 0) return; this.text = 't' + this.total; } private walk(n: i32): void { if (n <= 0) return; this.total += n; this.depth++; this.walk(n - 1); if (n === 2) this.walk(1); } more(): i32 { this.total += this.depth; return this.total; } }
			const list = [new T(4), new T(0)]; let s: i32 = 0; for (let i: i32 = 0; i < 3; i++) for (const t of list) s += t.more(); console.log(s, list.map(t => t.text).join());`],
		['try, catch and finally', `class A { v: i32 = 0; w: string = ''; constructor(v: i32) { try { if (v === 1) throw new Error('one'); this.v = v; } catch (e) { this.v = -1; } finally { this.w = 'f' + v; } if (v === 2) throw new Error('two'); } up(): i32 { this.v++; return this.v; } }
			const list: A[] = []; for (let i: i32 = 0; i < 4; i++) try { list.push(new A(i)); } catch (e) { console.log(e.message); } let t = ''; for (let i: i32 = 0; i < 2; i++) for (const a of list) t += a.up() + a.w + ' '; console.log(t);`],
	],
	'no code finds the first content of a field': [
		['optional fields that a helper reads first', `class A { v: i32 = 0; note?: string; count?: i32; last: i32 | null = null; constructor(v: i32) { this.log(); this.note = 'n' + v; this.count = v; this.log(); if (v > 5) this.last = v; } private log(): void { this.v += (this.note ?? 'none').length + (this.count ?? 100) + (this.last ?? 1000); } go(): i32 { this.v--; return this.v; } }
			const list = [new A(1), new A(22)]; let s: i32 = 0; for (let i: i32 = 0; i < 3; i++) for (const a of list) s += a.go(); console.log(s, list[0].last, list[1].last);`],
		['optional fields that only some objects get', `class A { v: i32; note?: string; next?: A; constructor(v: i32, note?: string) { this.v = v; if (note) this.note = note; if (v > 5) this.next = new A(v - 3); } size(): i32 { return this.v + (this.note?.length ?? 0) + (this.next ? this.next.size() : 0); } }
			const list = [new A(1), new A(2, 'abc'), new A(9)]; let s: i32 = 0; for (let i: i32 = 0; i < 3; i++) for (const a of list) { a.v++; s += a.size(); } console.log(s, list[0].note === undefined, list[2].next?.next?.v);`],
		['functions in fields that use the object', `class A { n: i32 = 1; f: () => i32 = () => this.n; constructor(k: i32) { for (let i: i32 = 0; i < k; i++) this.n += i; } use(): i32 { return this.f() + this.n; } } class B extends A { m: i32 = 5; constructor() { super(4); this.m += this.n; this.f = () => this.m; } }
			const list: A[] = [new A(3), new B()]; let s: i32 = 0; for (let i: i32 = 0; i < 3; i++) for (const a of list) { a.n++; s += a.use(); } console.log(s);`],
		['a function that several fields or a setter get at once', `type F = (() => string) | null;
			class A { f: F = null; g: F = null; first: string = ''; constructor(n: i32) { if (n > 1) this.f = this.g = () => this.text(); const f = this.f; if (f) this.first = f(); } text(): string { return 'a'; } go(): string { const g = this.g; return this.first + ' ' + (g ? g() : 'none'); } }
			class B extends A { i: i32 = 5; d: f64 = 2.5; on: boolean = true; constructor(n: i32) { super(n); this.i += n; } override text(): string { return \`\${this.i},\${this.d},\${this.on}\`; } }
			class C { #f: F = null; g: F = null; h: F = null; n: i32; first: string = ''; constructor(n: i32) { if (n > 1) this.#f = (this.g = ((this.h = () => 'c' + this.n))); else this.#f = this.g = null; const g = this.#f; if (g) this.first = g(); this.n = n; } go(): string { const h = this.h; return this.first + ' ' + (h ? h() : 'none') + this.n; } }
			class D { f: F; n: f64; first: string = ''; constructor(n: f64) { this.last = this.f = () => 'd' + this.n; this.n = n; } set last(f: F) { if (f) this.first = f(); } go(): string { const f = this.f; return this.first + ' ' + (f ? f() : 'none') + this.n; } }
			const list: (A | C | D)[] = [new A(2), new B(1), new B(3), new C(1), new C(4), new D(1.5)]; for (let i: i32 = 0; i < 2; i++) for (const o of list) console.log(o.go()); const c = new C(6); c.n++; console.log(c.go());`],
		['an accessor that a subclass overrides', `class A { v: i32 = 3; seen: i32 = 0; constructor() { this.seen = this.size; } get size(): i32 { return this.v; } } class B extends A { override get size(): i32 { return 40; } }
			const list: A[] = [new A(), new B()]; let s: i32 = 0; for (let i: i32 = 0; i < 3; i++) for (const a of list) { a.v += a.seen; s += a.size; } console.log(s, list.map(a => a.seen).join());`],
		['setters that a store with an operator calls', setters],
		['an async private method', `class A { v: i32 = 1; w: i32 = 0; done: Promise<i32> | null = null; constructor(k: i32) { this.done = this.load(k); this.w = k; } private async load(k: i32): Promise<i32> { this.v += k; await Promise.resolve(); return this.v + this.w; } }
			const list = [new A(2), new A(5)]; for (const a of list) a.v++; console.log(list[0].v, list[1].w);`],
	],
	'constructions in other places': [
		['static fields, closures and generators', `class A { static made: i32 = 0; static zero = new A(0); static list: A[] = [new A(1), new A(2)]; v: i32; constructor(v: i32) { if (v < 0) throw new Error('neg'); A.made++; this.v = v; } add(o: A): A { return new A(this.v + o.v); } }
			let a = A.zero; for (let i: i32 = 0; i < 4; i++) for (const o of A.list) { a = a.add(o); o.v++; } console.log(a.v, A.zero.v, A.made); const make = (n: i32) => { let k = n; return () => new A(k++); }, next = make(4); function* all(n: i32): Generator<A> { for (let i: i32 = 0; i < n; i++) yield new A(i * 7); }
			let s = next().v * 100 + next().v; for (const o of all(3)) s += o.v; console.log(s);`],
		['nested constructions as arguments', `class V { x: f64; y: f64; constructor(x: f64, y: f64) { if (x !== x) x = 0; this.x = x; this.y = y; } plus(o: V): V { return new V(this.x + o.x, this.y + o.y); } }
			class Body { pos: V; vel: V; name: string; constructor(pos: V, vel: V | null, name?: string) { this.pos = pos; this.vel = vel ?? new V(1, 1); this.name = name ?? 'b' + pos.x; } step(): void { this.pos = this.pos.plus(this.vel); } }
			const list = [new Body(new V(1, 2), new V(0.5, 0.25)), new Body(new V(NaN, 2), null, 'n')]; for (let i: i32 = 0; i < 4; i++) for (const b of list) b.step(); console.log(list.map(b => b.name + b.pos.x + ',' + b.pos.y).join(' '));`],
		['a tree of objects with their parents', `class Node { parent: Node | null; kids: Node[] = []; depth: i32; constructor(parent: Node | null) { this.parent = parent; let d: i32 = 0; for (let p = parent; p; p = p.parent) d++; this.depth = d; } add(): Node { const k = new Node(this); this.kids.push(k); return k; } count(): i32 { let c: i32 = 1; for (const k of this.kids) c += k.count(); return c; } }
			const root = new Node(null); let at = root; for (let i: i32 = 0; i < 5; i++) { at = at.add(); root.add(); } console.log(root.count(), at.depth);`],
		['variables of the module and a class with the same name as a parameter', `let factor: i32 = 2, made: i32 = 0; class A { v: i32; w: i32; constructor(v: i32) { made++; const f = factor; this.v = v * f; this.w = f; } tick(): i32 { this.v += this.w; return this.v; } }
			function f(A: i32): i32 { return A + 1; } class Box { a: A; n: i32 = 0; constructor(k: i32) { const list = [k, k + 1]; let s: i32 = 0; for (const A of list) s += f(A); this.a = new A(s); } go(): i32 { this.n += this.a.tick(); return this.n; } }
			const list = [new Box(1), new Box(4)]; let t: i32 = 0; for (let i: i32 = 0; i < 3; i++) { factor++; list.push(new Box(i)); for (const b of list) t += b.go(); } console.log(t, made, factor);`],
		['two classes with other layouts in one list', `class A { a: i32; b: string; constructor(a: i32) { const q = a * 2; this.a = q; this.b = 'A' + q; } } class B { b: string; a: i32; constructor(a: i32) { let q = a; q += 1; this.b = 'B' + q; this.a = q; } }
			const list: (A | B)[] = [new A(1), new B(2), new A(3)]; let t = ''; for (let i: i32 = 0; i < 2; i++) for (const x of list) { x.a += 3; t += x.a + x.b; } console.log(t);`],
	],
	'a constructor shows the keys that the object has so far': [
		['a test for a key', `class A { a: i32; constructor(n: i32) { if (n > 5) n = 5; this.a = n; const k = [this]; log.push(String('z' in k[0]!)); } } class B extends A { z: i32 = 4; } const log: string[] = [];
			const l: A[] = [new A(1), new B(9)]; for (const x of l) log.push(String('z' in x), String(x.a)); console.log(log.join());`],
		['JSON', `const log: string[] = []; class A { a: i32; constructor(n: i32) { if (n > 5) n = 5; this.a = n; const k = [this]; log.push(JSON.stringify(k) ?? ''); } }
			class B extends A { z: i32 = 4; w: f64; constructor(n: i32) { super(n); this.w = n; this.z += n; } } const l: A[] = [new A(1), new B(9)]; let s: i32 = 0; for (const x of l) { s += x.a; log.push(JSON.stringify(x) ?? ''); } console.log(s, log.join());`],
		['behind the last field', `const log: string[] = []; class A { a: i32; b: i32 = 2; constructor(n: i32) { if (n > 5) n = 5; this.a = n; const k = [this]; log.push(Object.keys(k[0]).join('+')); } }
			const l: A[] = [new A(1), new A(9)]; let s: i32 = 0; for (const x of l) s += x.a + x.b; console.log(s, log.join());`],
	],
};
for (const [title, list] of Object.entries(programs))
	test(title, { timeout: 600000 }, t => compareAll(t, list.map(([name, source]) => [name, source, ...nodeLogs(source)])));

test('modules and scripts construct such a class', { timeout: 600000 }, t => compareAll(t, [
	['a class of another module and a default export', {
		main: `import { Item as Other, total } from './dev.js'; import * as all from './dev.js';
			const list = [new Other(3), new all.Item(20)]; for (let i: i32 = 0; i < 3; i++) for (const item of list) item.step(i); console.log(list.map(item => item.n).join(), total());`,
		dev: `let made: i32 = 0; export class Item { n: i32; constructor(n: i32) { made++; if (n > 9) n = 9; this.n = n; } step(v: i32): void { this.n += v; } } export function total(): i32 { return made; }`,
	}, '6,12 2'],
	['a script that constructs and extends the class', {
		main: `import { Item } from './dev.js'; import { make, Wide } from './lib.js';
			const list: Item[] = [new Item(3), make(20), new Wide(4)]; for (let i: i32 = 0; i < 3; i++) for (const item of list) item.step(i); console.log(list.map(item => item.n).join(), list[2] instanceof Item);`,
		dev: `export class Item { n: i32; constructor(n: i32) { if (n > 9) n = 9; this.n = n; } step(v: i32): void { this.n += v; } }`,
		lib: `import { Item } from './dev.js';\n/** @param {number} n @returns {Item} */ export function make(n) { return new Item(n); } export class Wide extends Item {\n/** @param {number} n */ constructor(n) { super(n * 2); this.n += 1; } }`,
	}, '6,12,12 true'],
]));
