// SilicTS constructors that a construction replaces. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { compareAll } from './compare-programs.mjs';
import { nodeLogs } from './list-programs.mjs';
import { packageSections } from './package-sections.mjs';

/** Counts the accesses by name, the direct ones and the constructor calls of a program, all or in the function `name`. */
function operations(source, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts' }), counts = { named: 0, direct: 0, constructors: 0 };
	let at = packageSections(binary).functions + 2;
	for (const fn of validateSourceMap(sourceMap, binary).functions) {
		const count = binary.readUInt32LE(at + 4);
		counts.constructors += fn.name.endsWith('_constructor');
		if (!name || fn.name === name) for (let pc = 0; pc < count; pc++) {
			const from = at + 8 + pc * 8, op = binary[from];
			if (op === OP.VALUE_OP && [VALUE.GET, VALUE.SET].includes(binary.readUInt16LE(from + 2))) counts.named++;
			counts.direct += op === OP.FIELD_GET || op === OP.FIELD_SET;
		}
		at += 8 + count * 8;
	}
	return counts;
}

test('a field keeps its slot whatever the constructor stores there', () => {
	const run = (fields, step, before = '', args = '', constructor = '') => operations(`${before}
		class Item { n: i32 = 0; ${fields} ${constructor} step(v: i32): void { ${step} } }
		const items = [new Item(${args})];
		function run(count: i32): i32 { for (let i: i32 = 0; i < count; i++) items[0].step(i); return items[0].n; }
		console.log(run(5));`, 'run');
	for (const program of [
		['mode: Mode = Mode.Run;', 'if (this.mode === Mode.Run) this.n++; else this.mode = Mode.Run;', 'enum Mode { Idle, Run }'],
		['rate: i32 = RATE;', 'this.n += this.rate;', 'const RATE: i32 = 50;'],
		['rate: i32 = LIMITS.high;', 'this.n += this.rate;', 'const LIMITS = { low: 2, high: 9 } as const;'],
		['last: i32 | null = null;', 'if (this.last !== null) this.n += this.last; this.last = v;'],
		['last: i32 | null = 4;', 'if (this.last !== null) { this.last += v; this.last++; this.n += this.last; }'],
		['last: i32 | undefined = undefined;', 'this.last ??= v; this.n += this.last;'],
		['on: boolean | undefined = undefined;', 'this.on = this.on === undefined ? true : !this.on; if (this.on) this.n += v;'],
		['size?: i32;', 'if (this.size !== undefined) this.n += this.size; this.size = v;'],
		['size?: i32 = 3;', 'if (this.size !== undefined) this.n += this.size; this.size = v;'],
		['size: i32;', 'this.n += this.size;', '', '2', 'constructor(a: i32, b: i32 = 3) { this.size = a * b; }'],
		['name: string;', 'this.name = "x"; this.n += v;', '', '2', 'constructor(a: i32, b?: string) { this.name = (b ?? "none") + a; }'],
		['name: string;', 'this.name = "x"; this.n += v;', '', '2', 'constructor(a: i32) { this.name = a > 1 ? `item ${a}` : "none"; }'],
		['names: Map<string, i32> = new Map([["a", 1], ["b", 2]]); some: Set<i32> = new Set([1, 2]);', 'this.n += this.some.size + this.names.size;'],
		['at: { x: i32, y: i32 }; way = { x: 1, y: 2 };', 'this.at.x += this.way.x; this.n += this.at.x;', '', '3', 'constructor(x: i32) { this.at = { x, y: 0 }; }'],
		['size: i32; half: f64;', 'this.n += this.size; this.half += 1;', '', '[1, 2, 3], { size: 4 }', 'constructor(list: i32[], from: { size: i32 }) { this.size = list.length + from.size; this.half = Math.sqrt(2) / 2; }'],
		['id: i32 = next++;', 'this.n += this.id;', 'let next: i32 = 1;'],
		['id: i32;', 'this.n += this.id;', 'function make(v: i32): i32 { return v * 3; }', '5', 'constructor(v: i32) { this.id = make(v); }'],
		['best: f64 = Infinity; worst: f64 = -Infinity;', 'if (v < this.best) { this.best = v; this.n++; } if (v > this.worst) this.worst = v;'],
	]) {
		const { named, direct, constructors } = run(...program);
		assert.deepEqual([named, constructors, direct > 1], [0, 0, true], program.join(' / '));
	}
});

test('a generic class keeps direct fields for each type', () => {
	const { named, direct } = operations(`class Box<T> { count: i32 = 0; constructor(public value: T) {} get(): T { this.count++; return this.value; } }
		const numbers = [new Box<i32>(2), new Box<i32>(3)], texts = [new Box('a')];
		function run(count: i32): i32 { let sum: i32 = 0; for (let i: i32 = 0; i < count; i++) { for (const box of numbers) { sum += box.get(); box.value += 1; } texts[0].value += 'b'; } return sum; }
		console.log(run(3), texts[0].get(), numbers[0].count);`, 'run');
	assert.deepEqual([named, direct > 4], [0, true]);
});

test('a function that computes the fields of an object keeps its direct calls', () => {
	const body = 'let q: f64 = 0; for (let i: i32 = 0; i < a; i++) q += i; made++; return new V(q, 1);';
	for (const [target, call] of [
		[`class W { n: i32 = 1; make(a: i32): V { ${body} } } const w = new W();`, 'w.make(i)'],
		[`class W { static make(a: i32): V { ${body} } }`, 'W.make(i)'],
		[`const lib = { make(a: i32): V { ${body} } };`, 'lib.make(i)'],
		[`class W { make(a: i32): V { ${body} } } class X extends W { override make(a: i32): V { made++; return new V(a, 2); } } const all: W[] = [new W(), new X()];`, 'all[i % 2].make(i)'],
	]) {
		const { named } = operations(`let made: i32 = 0; class V { x: f64; y: f64; constructor(x: f64, y: f64 = x) { this.x = x * 0.5; this.y = y + 1; } } ${target}
			function run(count: i32): f64 { let sum: f64 = 0; for (let i: i32 = 0; i < count; i++) { const v = ${call}; sum += v.x + v.y; } return sum; } console.log(run(5), made);`, 'run');
		assert.equal(named, 0, call);
	}
});

test('many constructions do not copy a large constructor', () => {
	const fields = Array.from({ length: 12 }, (_, i) => i), program = count => `class Row { ${fields.map(i => `t${i}: string;`).join(' ')} constructor(name: string, n: i32) { ${fields.map(i => `this.t${i} = name + ':' + (n + ${i});`).join(' ')} } }
		const rows: Row[] = [${Array.from({ length: count }, (_, i) => `new Row('r', ${i})`).join(', ')}]; console.log(rows.length, rows[0].t3);`;
	const [one, two, twelve] = [1, 2, 12].map(count => compileSourceArtifact(program(count), { fileName: 'app.ts' }).binary.length);
	assert.ok(twelve - two < 10 * (two - one), `${one} ${two} ${twelve}`);
	assert.ok(twelve < 3 * one, `${one} ${twelve}`);
});

const seen = `const seen: string[] = []; function note(name: string, v: i32): i32 { seen.push(name); return v; } function text(name: string): string { seen.push(name); return name; }`;
const programs = {
	// Such a member keeps its brand, because a static block or field reads it too early.
	'private static members in the values': `
		class C { static a: i32 = C.#m(3); static #k: i32 = 2; static #m(v: i32): i32 { return v; } static b: i32 = C.#m(4) + C.#k; n: i32 = C.#m(C.#k); }
		class D extends C { #own: i32 = 5; static #next(v: D): i32 { return v.#own; } q: i32; constructor(from: D | null) { super(); this.q = from ? D.#next(from) : 1; } }
		const first = new D(null);
		for (const o of [first, new D(first)]) { o.n += o.q; console.log(C.a, C.b, o.n, o.q); }`,
	'effects run in the order of the constructor': `${seen}
		class A { a: i32 = note('a', 1); b: i32; constructor(public p: i32, q: i32 = note('q', 7)) { this.b = note('b', p + q); } }
		const list: A[] = [];
		for (let i: i32 = 0; i < 3; i++) list.push(new A(note('arg ' + i, i)));
		list.push(new A(note('one', 4), note('two', 5)));
		let sum: i32 = 0;
		for (const a of list) { a.b += a.a; sum += a.b + a.p; }
		console.log(sum, seen.join());`,
	'three classes with defaults': `${seen}
		class B { x: string = text('bx'); constructor(public p: string = text('bp'), q: string = text('bq')) { this.q = q + p; } q: string; }
		class C extends B { y: string = text('cy'); constructor(r?: string) { super(text('cs')); this.r = r ?? text('cr'); } r: string; }
		class D extends C { z: string = text('dz'); }
		const list = [new D(), new D(text('arg'))];
		for (const d of list) { d.x += '1'; console.log(d.x, d.p, d.q, d.y, d.r, d.z); }
		console.log(seen.join());`,
	'an inherited constructor with missing arguments': `
		class B { q: i32; constructor(public p: i32, q: i32 = 4) { this.q = q; } }
		class C extends B { r: i32 = 1; }
		for (const c of [new C(1), new C(1, 2), new C(5)]) { c.r += c.q; console.log(c.r, c.p); }`,
	'a default reads other parameters and constructs': `
		class P { constructor(public x: i32 = 1, public y: i32 = x + 1) {} }
		class Q { p: P; constructor(p: P = new P(), public n: i32 = p.x + p.y) { this.p = p; } }
		for (const q of [new Q(), new Q(new P(5)), new Q(new P(5, 5), 1)]) { q.n++; console.log(q.n, q.p.y); }`,
	'undefined selects a default': `
		class D { constructor(public a: i32 | undefined, public b: string = 'none', public c: i32 = 9) {} }
		function name(i: i32): string | undefined { return i % 2 === 0 ? 'given' + i : undefined; }
		function size(i: i32): i32 | undefined { return i % 3 === 0 ? i : undefined; }
		for (let i: i32 = 0; i < 6; i++) { const d = new D(size(i), name(i), size(i)); d.c += 1; console.log(d.a, d.b, d.c); }`,
	'a field that is stored again': `${seen}
		class A { v: i32 = note('f1', 1); w: i32; unread: i32; constructor(k: i32) { this.w = note('f2', 2); this.v = note('f3', 3) + k; this.unread = note('f5', 5); this.w = note('f4', 4); this.w = 7; } }
		for (const a of [new A(1), new A(2)]) { a.v++; console.log(a.v, a.w); }
		console.log(seen.join());`,
	'a field that a subclass overrides': `
		class Base { readonly kind: string = 'base'; size: i32 = 1; constructor(public id: string) {} }
		class Third extends Base { override readonly kind: string = 'third'; override size: i32 = 9; extra: i32 = 5; constructor(id: string) { super(id + '!'); } }
		const list: Base[] = [new Base('a'), new Third('b')];
		for (const b of list) { b.size++; console.log(b.id, b.kind, b.size); }`,
	'an error in the middle': `
		let log = '', made: i32 = 0;
		function count(): i32 { made++; return made; }
		function need(items: i32[]): i32 { if (items.length === 0) throw new Error('empty'); return items[0]; }
		class A { n: i32 = count(); a: i32[]; b: i32; constructor(items: i32[]) { this.a = items; this.b = need(items); } }
		function build(n: i32): A | null { try { return new A(n > 0 ? [n] : []); } catch (e) { log += e.message; return null; } finally { log += n; } }
		for (let i: i32 = 0; i < 4; i++) { const a = build(i); if (a) { a.b += 5; console.log(a.b + a.a[0] + a.n); } }
		console.log(log, made);`,
	'a getter as a value': `
		class Source { reads: i32 = 0; get value(): i32 { this.reads++; return this.reads * 10; } }
		class A { a: i32; b: i32; constructor(s: Source) { this.a = s.value; this.b = s.value; } }
		const s = new Source(), list: A[] = [];
		for (let i: i32 = 0; i < 4; i++) list.push(new A(s));
		console.log(list.map(x => x.a - x.b).join(), s.reads, list[2].a);`,
	'a type parameter': `
		class Box<T> { n: i32 = 0; constructor(public v: T) {} get(): T { this.n++; return this.v; } set(v: T): void { this.v = v; } }
		const numbers: Box<i32>[] = [], halves: Box<f64>[] = [], texts: Box<string>[] = [];
		for (let i: i32 = 0; i < 4; i++) { numbers.push(new Box<i32>(i)); halves.push(new Box<f64>(i * 0.5)); texts.push(new Box('t' + i)); }
		let a: i32 = 0, b: f64 = 0, c = '';
		for (const x of numbers) { a += x.get(); x.set(5); a += x.v; x.v += 2; a += x.v; }
		for (const x of halves) { b += x.get(); x.v = x.v * 2; b += x.v; }
		for (const x of texts) { c += x.get(); x.v += '!'; c += x.v; }
		console.log(a, b, c, numbers[0].n, halves[3].v, texts[1].v);`,
	'updates of a field that can be null': `
		class E { n: i32 | null = null; f: f64 | undefined = undefined; b: u8 | null = null; s: f32 | null = 1.5; on: boolean | undefined = undefined; name: string | undefined = undefined;
			step(k: i32): string { if (this.n === null) this.n = 0; const old: i32 = this.n++; this.n *= 2; this.f ??= 0.5; this.f *= 3; --this.f; if (this.b === null) this.b = 7; this.b += 3; if (this.s !== null) this.s /= 2; this.on ??= k > 1; this.on &&= k < 4; this.name ||= 'n' + k; return [old, this.n, this.f, this.b, this.s, this.on, this.name].join(); } }
		const list = [new E(), new E()];
		for (let i: i32 = 0; i < 6; i++) console.log(list[i % 2].step(i));`,
	'constructions in closures': `
		let total: i32 = 0;
		const LIMIT: i32 = 7;
		function tick(): i32 { total++; return total; }
		class Leaf { id: i32 = tick(); cap: i32 = LIMIT; constructor(public tag: string) {} }
		class Tree { leaves: Leaf[] = []; grow(tag: string): Leaf { const leaf = new Leaf(tag + this.leaves.length); this.leaves.push(leaf); return leaf; } static of(n: i32): Tree { const t = new Tree(); for (let i: i32 = 0; i < n; i++) t.grow('s'); return t; } }
		const trees = [2, 3].map(n => Tree.of(n)), makers = ['p', 'q'].map(t => (): Leaf => new Leaf(t));
		for (const t of trees) for (const l of t.leaves) { l.cap -= l.id; console.log(l.tag, l.cap); }
		for (const m of makers) { const l = m(); l.cap++; console.log(l.tag, l.id, l.cap); }`,
	'the names of the module': `
		const base: i32 = 100;
		function count(): i32 { return 5; }
		class A { v: i32 = base + count(); constructor(public n: i32) {} }
		function make(base: i32): A[] { const count = (): i32 => 1, r: A[] = []; for (let n: i32 = 0; n < 3; n++) r.push(new A(n + base + count())); return r; }
		for (const a of make(7)) { a.v++; console.log(a.v, a.n); }
		class Late { v: i32; constructor() { this.v = LATE; } }
		function late(): Late { return new Late(); }
		const LATE: i32 = 5;
		for (const a of [late(), late()]) { a.v++; console.log(a.v); }`,
	'containers with elements of the parameters': `
		class Reg { m: Map<string, i32>; s: Set<string>; all: i32[]; n: i32 = 0; constructor(name: string, v: i32) { this.m = new Map<string, i32>([[name, v], ['two', 2]]); this.s = new Set<string>([name, 'z']); this.all = [...[v, 1], 9]; } }
		for (const r of [new Reg('a', 1), new Reg('two', 7)]) { r.n++; r.m.set('q', r.n); r.all.push(3); console.log([...r.m.keys()].join(), r.m.get('two'), r.s.size, r.n, r.all.join()); }`,
};
// The lines of this program come after all others.
const waits = `
		class R { n: i32 = 0; constructor(public v: i32, public name: string = 'r' + v) {} }
		async function get(i: i32): Promise<i32> { await Promise.resolve(); return i * 2; }
		async function main(): Promise<void> { const l: R[] = []; for (let i: i32 = 0; i < 3; i++) l.push(new R(await get(i))); for (const r of l) { r.n += r.v; console.log(r.name, r.n); } }
		void main();`;
test('a construction does what its constructor does', { timeout: 600000 }, t =>
	compareAll(t, [...Object.entries(programs).map(([name, program]) => [name, program, ...nodeLogs(program)]), ['an argument that waits', waits, 'r0 0', 'r2 2', 'r4 4']]));
