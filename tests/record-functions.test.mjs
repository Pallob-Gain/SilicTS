// SilicTS programs with functions in records: own this, copies of functions and numbers beside them. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';

test('a function of a record reads the records and lists beside it', t => compareAll(t, [
	['nested record', `const a = { pos: { x: 0 }, go: function () { this.pos.x++; } }; a.go(); a.go(); console.log(a.pos.x);`, '2'],
	['written type', `
		interface S { pos: { x: i32 }; go: () => void }
		const a: S = { pos: { x: 0 }, go: function () { this.pos.x++; } }; a.go(); a.go(); console.log(a.pos.x);
	`, '2'],
	['list', `const a = { l: [1, 2], text: function () { return this.l.join('+'); } }; console.log(a.text());`, '1+2'],
	['write', `const a = { pos: { x: 3 }, set: function (v: i32) { this.pos.x = v; } }; a.set(5); console.log(a.pos.x);`, '5'],
	['copy', `const a = { pos: { x: 1 }, get: function () { return this.pos.x; } }; const b = { pos: { x: 2 }, get: a.get }; console.log(a.get(), b.get());`, '1 2'],
	['spread', `const a = { pos: { x: 1 }, get: function () { return this.pos.x; } }; const b = { ...a, pos: { x: 2 } }; console.log(a.get(), b.get());`, '1 2'],
	['arrow inside', `const a = { pos: { x: 1 }, get: function () { return [1, 2].map(v => v + this.pos.x).join(); } }; console.log(a.get());`, '2,3'],
	['list of records', `
		const l = [{ pos: { x: 1 }, get: function () { return this.pos.x; } }, { pos: { x: 5 }, get: function () { return this.pos.x * 2; } }]; for (const r of l) console.log(r.get());
	`, '1', '10'],
	['returned part', `const a = { pos: { x: 3 }, take: function () { return this.pos; } }; const p = a.take(); p.x++; console.log(a.pos.x);`, '4'],
	['record in a record', `const a = { in: { v: { x: 4 }, get: function () { return this.v.x; } } }; console.log(a.in.get());`, '4'],
	['declared function', `
		interface P { pos: { x: i32 }; get: (this: P) => i32 }
		function get(this: P): i32 { return this.pos.x; }
		const b: P = { pos: { x: 2 }, get }; console.log(b.get());
	`, '2'],
	['two records', `
		interface P { pos: { x: i32 }; get: (this: P) => i32 }
		const get = function (this: P): i32 { return this.pos.x; };
		const b: P = { pos: { x: 2 }, get }; const c: P = { get, pos: { x: 7 } }; console.log(b.get(), c.get());
	`, '2 7'],
	['later function', `
		interface P { pos: { x: i32 }; get: (this: P) => i32 }
		const b: P = { pos: { x: 2 }, get: function () { return 1; } }; b.get = function () { return this.pos.x; }; console.log(b.get());
	`, '2'],
	['choice of functions', `const on = [1].length > 0; const a = { pos: { x: 3 }, get: on ? function (this: { pos: { x: i32 } }) { return this.pos.x; } : () => 0 }; console.log(a.get());`, '3'],
	['other order of fields', `
		const a = { pos: { x: 1 }, n: 2, l: [1], get: function () { return this.pos.x + this.n + this.l[0]; } };
		const b = { l: [5], get: a.get, n: 20, pos: { x: 2 } }; b.pos.x += 1; b.n += 1; b.l.push(3); b.l[0]++; console.log(a.get(), b.get(), b.pos.x, b.n, b.l.join());
	`, '4 30 3 21 6,3'],
	['copy by a function', `
		interface P { pos: { x: i32 }; n: i32; get: () => i32 }
		const a: P = { pos: { x: 1 }, n: 2, get: function () { return this.pos.x + this.n; } };
		const mk = (get: () => i32, x: i32): P => ({ n: x, get, pos: { x } }); const c = mk(a.get, 9); c.pos.x++; console.log(c.get(), a.get());
	`, '19 3'],
	['copy by a pattern', `
		const a = { pos: { x: 1 }, n: 2, get: function () { return this.pos.x + this.n; } };
		const { get } = a; const c = { n: 3, pos: { x: 4 }, get }; c.n++; console.log(c.get(), a.get());
	`, '8 3'],
	['function of another record', `
		interface P { pos: { x: i32 }; n: i32; get: () => i32 }
		const a: P = { pos: { x: 1 }, n: 2, get: function () { return this.pos.x + this.n; } };
		const c: P = { n: 3, pos: { x: 4 }, get: () => 0 }; c.get = a.get; c.n++; console.log(c.get(), a.get());
	`, '8 3'],
	['optional function', `interface P { pos: { x: i32 }; get?: () => i32 } const a: P = { pos: { x: 1 }, get: function () { return this.pos.x; } }; console.log(a.get?.() ?? 0);`, '1'],
	['deep records', `const a = { p: { q: { r: { s: 1 } } }, up: function () { this.p.q.r.s++; this.p.q = { r: { s: this.p.q.r.s * 2 } }; } }; a.up(); console.log(a.p.q.r.s);`, '4'],
	['argument', `const show = (p: { pos: { x: i32 } }) => p.pos.x; const a = { pos: { x: 1 }, get: function () { return show(this); } }; console.log(a.get());`, '1'],
	['constant', `const a = { pos: { x: 1 }, get: function () { const self = this; return [1].map(v => v + self.pos.x)[0]; } }; console.log(a.get());`, '2'],
	['returned record', `const a = { pos: { x: 1 }, inc: function () { this.pos.x++; return this; } }; console.log(a.inc().inc().pos.x);`, '3'],
	['other order inside', `
		const a = { pos: { x: 1, y: 2 }, get: function () { return this.pos.x * 10 + this.pos.y; } };
		const b = { get: a.get, pos: { y: 5, x: 6 } }; b.pos.y++; a.pos.x++; console.log(a.get(), b.get(), b.pos.y, a.pos.x);
	`, '22 66 6 2'],
	['three records', `
		const a = { pos: { x: 1, y: 2 }, get: function () { return this.pos.x * 10 + this.pos.y; } };
		const b = { get: a.get, pos: { y: 5, x: 6 } }, c = { get: b.get, k: 'c', pos: { y: 7, x: 8 } }; for (const r of [c.get, b.get]) console.log(r === a.get); console.log(a.get(), b.get(), c.get());
	`, 'true', 'true', '12 65 87'],
	['function in a function', `
		const a = { pos: { x: 1 }, make: function () { const t = { pos: { x: 9 }, get: function () { return this.pos.x; } }; return t.get() + this.pos.x; } }; console.log(a.make());
	`, '10'],
	['key', `const a = { pos: { x: 1 }, get: function () { return this.pos.x; } }; console.log(a['get']());`, '1'],
	['record of records', `
		const p = { a: { pos: { x: 1 }, get: function () { return this.pos.x; } }, b: { pos: { x: 2 }, get: function () { return this.pos.x + 1; } } }; for (const k of ['a', 'b'] as const) console.log(p[k].get());
	`, '1', '3'],
	// These print after all others, in this order.
	['async function', `const a = { pos: { x: 1 }, get: async function () { await null; this.pos.x++; return this.pos.x; } }; a.get().then(v => console.log(v, a.pos.x));`, '2 2'],
]));

test('a module with a name for all its exports keeps the compact lists and records', t => {
	const lib = 'export function f(v: i32): i32 { return v + 1; }';
	const program = call => `const l = [1, 2, 3]; const r = { n: 2, m: 3 }; let t = 0; for (const v of l) t += v * r.n; r.m = t; console.log(${call}(r.m));`;
	const compile = source => compileSource(source, { fileName: 'main.ts', files: { 'lib.ts': lib } });
	assert.deepEqual(compile(`import * as lib from './lib.js'; ${program('lib.f')}`), compile(`import { f } from './lib.js'; ${program('f')}`));
	return compareAll(t, [['two modules', {
		main: `import * as dev from './dev.js'; const a = { pos: { x: 1 }, go: function () { this.pos.x++; return this.pos.x; } }; const b: dev.P = { pos: { x: 4 }, get: dev.get };
console.log(a.go(), dev.box.go(), dev.next(2), b.get(), dev.make().get());`,
		dev: `export interface P { pos: { x: i32 }; get: (this: P) => i32 } export function get(this: P): i32 { return this.pos.x; } export function make(): P { return { get, pos: { x: 7 } }; }
export const box = { pos: { x: 5 }, go: function () { this.pos.x++; return this.pos.x; } }; export function next(v: i32): i32 { return box.go() + v; }`,
	}, '2 6 9 4 7']]);
});

test('a copied function takes each record with the types that it reads', t => compareAll(t, [
	['null after a test', `
		interface P { size: i32 | null; show: () => string }
		const a: P = { size: 1, show: function () { return this.size !== null ? 's' + (this.size + 1) : 'none'; } };
		const mk = (show: () => string): P => ({ size: 5, show });
		const p = mk(a.show); console.log(p.show()); p.size = null; console.log(p.show());
	`, 's6', 'none'],
	['optional function', `
		interface P { size: i32 | null; onDone?: () => void; run: () => void }
		const a: P = { size: 1, run: function () { this.onDone?.(); } };
		const mk = (run: () => void, onDone: () => void): P => ({ size: 5, run, onDone });
		const p = mk(a.run, () => console.log('done')); p.run(); p.size = null; console.log(p.size ?? '-');
	`, 'done', '-'],
	['nested record', `
		interface Pos { x: i32; y: i32 }
		interface P { pos: Pos | null; size: i32 | null; where: () => i32 }
		const a: P = { pos: null, size: 1, where: function () { return this.pos ? this.pos.x + this.pos.y : -1; } };
		const mk = (where: () => i32): P => ({ pos: { x: 1, y: 2 }, size: 5, where });
		const p = mk(a.where); console.log(p.where()); p.pos = null; p.size = null; console.log(p.where());
	`, '3', '-1'],
	['list of spreads', `
		const proto = { y: 0, tell: function () { return 'y' + this.y; } };
		const all = ['a', 'b'].map((n, i) => ({ ...proto, y: i + 1, n }));
		for (const s of all) console.log(s.tell(), s.n);
	`, 'y1 a', 'y2 b'],
	['other functions', `
		interface Counter { value: i32; inc: () => void }
		interface Btn { value: i32 | null; onPress: () => void; onHold: () => void }
		const c: Counter = { value: 0, inc: function () { this.value++; } }; c.inc();
		const handlers = { onPress: () => console.log('p'), onHold: () => console.log('h') };
		const b: Btn = { ...handlers, value: 5 }; b.onPress(); b.value = null; console.log(b.value ?? '-', c.value);
	`, 'p', '- 1'],
	['choice', `
		interface P { size: i32 | null; print: () => string }
		const a: P = { size: 1, print: function () { return 'a' + (this.size === null ? 0 : this.size); } }, b: P = { size: 1, print: function () { return 'b' + (this.size ?? 0); } };
		const mk = (first: boolean): P => ({ size: 5, print: first ? a.print : b.print });
		const p = mk(true), q = mk(false); p.size = null; console.log(p.print(), q.print());
	`, 'a0 b5'],
	['default', `
		interface P { size: i32 | null; label: () => string }
		const a: P = { size: 1, label: function () { return 'a' + (this.size === null ? 0 : this.size); } };
		const mk = (label?: () => string): P => ({ size: 5, label: label ?? a.label });
		const p = mk(), q = mk(() => 'mine'); p.size = null; console.log(p.label(), q.label());
	`, 'a0 mine'],
	['test of a type', `
		interface P { v: string | i32; n: i32 | null; title: () => string }
		const a: P = { v: 'a', n: 1, title: function () { if (typeof this.v === 'string') return 's' + this.v; return 'i' + (this.v + 1); } };
		const mk = (title: () => string): P => ({ v: 'b', n: 1, title });
		const p = mk(a.title); console.log(p.title()); p.v = 5; p.n = null; console.log(p.title());
	`, 'sb', 'i6'],
	['second place', `
		interface Fan { level: i32; spin: () => string } interface P { level: i32; report: () => string } interface Q { level: i32 | null; report: () => string }
		const fan: Fan = { level: 2, spin: function () { return 'f' + this.level; } };
		const a: P = { level: 1, report: () => 'arrow' };
		const mk = (level: i32): P => ({ ...a, level });
		const q: Q = mk(5); q.level = null; console.log(q.report(), q.level ?? '-', fan.spin());
	`, 'arrow - f2'],
	['assignment', `
		interface P { v: i32 | null; add: () => void }
		const a: P = { v: 1, add: function () { this.v ??= 0; this.v += 1; } }; const add = a.add;
		const b: P = { v: 5, add }; b.add(); console.log(b.v); b.v = null; b.add(); console.log(b.v);
	`, '6', '1'],
	['generic function', `
		interface S { all: string[]; n: i32 | null; add: (v: string) => void }
		function mk<T,>(v: T): S { return { all: [], n: 0, add: function (s: string) { this.all.push(s); } }; }
		const a = mk(5); const add = a.add; const b: S = { all: [], n: 0, add }; b.add('q'); b.n = null; console.log(a.all.length, b.all.length, b.n ?? '-');
	`, '0 1 -'],
	['handlers', `
		interface Ev { onDown: () => void } interface W extends Ev { x: i32; text: string | null } interface Sp { x: f32; move: (d: f32) => void }
		const sp: Sp = { x: 0.5, move: function (d: f32) { this.x += d; } }; sp.move(1);
		const log: Ev = { onDown: () => console.log('down') };
		const ws: W[] = [{ ...log, x: 1, text: 'a' }, { ...log, x: 3, text: null }]; for (const w of ws) w.onDown(); console.log(sp.x, ws[1]!.x);
	`, 'down', 'down', '1.5 3'],
	['generic record', `
		interface Box<T> { v: T | null; has: () => boolean }
		function pair<T,>(v: T): Box<T>[] { const own: Box<T> = { v: null, has: function () { return this.v !== null; } }; const { has } = own; return [own, { v, has }]; }
		for (const b of pair<i32>(5)) console.log(b.has());
	`, 'false', 'true'],
	['member of a union', `
		enum K { A, B }
		type SA = { kind: K.A; r: i32 | null; tap: () => string }; type SB = { kind: K.B; w: string; tap: () => string };
		const a: SA = { kind: K.A, r: 3, tap: function () { return 'x' + (this.r ?? 0); } };
		const l: (SA | SB)[] = [{ ...a, r: 9 }];
		for (const s of l) console.log(s.tap());
	`, 'x9'],
	['member of a union by its text', `
		type SA = { kind: 'a'; r: i32 | null; press: () => string }; type SB = { kind: 'b'; w: string; press: () => string };
		const a: SA = { kind: 'a', r: 3, press: function () { return 'x' + (this.r ?? 0); } };
		const s: SA | SB = { ...a, r: 9 }; console.log(s.press());
	`, 'x9'],
	['joined types', `
		type B = { id: i32; click: () => string }; type S = (B & { kind: 'a'; size: i32 | null }) | (B & { kind: 'b'; text: string });
		const base: B = { id: 1, click: function () { return 't' + this.id; } };
		const l: S[] = [{ ...base, kind: 'a', size: 5 }];
		for (const s of l) console.log(s.kind, s.click());
	`, 'a t1'],
	['joined unions', `
		type B = { id: i32; touch: () => string }; type S = B & ({ kind: 'a'; size: i32 | null } | { kind: 'b'; text: string });
		const base: B = { id: 1, touch: function () { return 't' + this.id; } };
		const l: S[] = [{ ...base, kind: 'a', size: 5 }, { ...base, kind: 'b', text: 'q' }];
		for (const s of l) console.log(s.kind, s.touch());
	`, 'a t1', 'b t1'],
	['interfaces', `
		interface B { id: i32; hit: () => string } interface A extends B { kind: 'a'; size: i32 | null } interface C extends B { kind: 'b'; text: string }
		const base: B = { id: 1, hit: function () { return 't' + this.id; } };
		const l: (A | C)[] = [{ kind: 'a', size: 5, ...base }, { kind: 'b', text: 'q', ...base }];
		for (const s of l) console.log(s.kind, s.hit());
	`, 'a t1', 'b t1'],
	// These print after all others, in this order.
	['async function', `
		interface It { v: i32 | null; describe: () => string }
		const a: It = { v: 1, describe: function () { return 'v' + (this.v ?? 0); } };
		async function load(v: i32): Promise<It> { return { ...a, v }; }
		async function load2(): Promise<It[]> { return [{ v: 5, describe: a.describe }]; }
		load(3).then(i => { i.v = null; console.log(i.describe()); }); load2().then(l => { for (const i of l) console.log(i.describe()); });
	`, 'v0', 'v5'],
	['new promise', `
		interface It { v: i32 | null; draw: () => string }
		const a: It = { v: 1, draw: function () { return 'v' + (this.v ?? 0); } };
		const load = (v: i32) => new Promise<It>(resolve => { resolve({ ...a, v }); });
		load(3).then(i => { i.v = null; console.log(i.draw()); });
	`, 'v0'],
	['resolved promise', `
		interface It { v: i32 | null; w: string }
		const load = (v: i32) => Promise.resolve<It>({ v, w: 'a' });
		load(3).then(i => { i.v = null; console.log(i.v ?? 'none', i.w); });
	`, 'none a'],
]));

test('a number beside a function never stops a program', t => compareAll(t, [
	['buttons', `
		const rows = ['a', 'b']; const buttons = rows.map((label, i) => ({ label, x: i * 40, onPress: () => console.log(label) }));
		for (const b of buttons) { console.log(b.label, b.x); b.onPress(); }
	`, 'a 0', 'a', 'b 40', 'b'],
	['block', `
		const all = [1, 2].map(i => { return { y: i * 2, f: () => 1 }; });
		console.log(all[1]!.y);
	`, '4'],
	['fraction', `
		const rows = [{ w: 1.5 }, { w: 2.5 }]; const buttons = rows.map(r => ({ w: r.w / 2, onPress: () => console.log(r.w) }));
		for (const b of buttons) { console.log(b.w); b.onPress(); }
	`, '0.75', '1.5', '1.25', '2.5'],
	['list in a list', `const all = [1, 2].map(i => [{ y: i * 2, f: () => 1 }]); console.log(all[1]![0]!.y);`, '4'],
	['sum', `const rows = [{ a: 1, b: 2 }]; const all = rows.map(r => ({ sum: r.a + r.b, f: () => 1 })); console.log(all[0]!.sum);`, '3'],
	['copied field', `
		let rows = [{ w: 1 }, { w: 0.5 }];
		rows = rows.map(r => ({ w: r.w }));
		console.log(rows[1].w);
	`, '0.5'],
	['fallback', `
		function load(k: i32) { return k > 0 ? { w: 5, f: () => 's' } : null; }
		const a = load(0) ?? { w: 1, f: () => 'a' };
		console.log(a.w, a.f());
	`, '1 a'],
	['generic function', `const id = <T,>(x: T): T => x; const o = { r: id({ n: 1, f: () => 'a' }) }; console.log(o.r.n);`, '1'],
	['enumeration', `enum E { A = 1, B = 0.5 } const t = (e: E) => e === E.B; const l = [{ e: E.A, f: () => 'a' }, { e: E.B, f: () => 'b' }]; for (const x of l) console.log(t(x.e), x.f());`, 'false a', 'true b'],
	['spread', `const base = { n: 1, f: () => 'a' }; const l = [{ ...base }, { ...base, n: 0.5 }]; for (const x of l) console.log(x.n, x.f());`, '1 a', '0.5 a'],
	['missing element', `const a = [{ n: 0.5, f: () => 'x' }]; const y = a.at(3) ?? { n: 0.25, f: () => 'y' }; console.log(y.n);`, '0.25'],
	['nullable number', `function mk(v: f32 | null) { return [{ n: v, f: () => 'a' }, { n: 1, f: () => 'b' }]; } for (const x of mk(0.5)) console.log(x.n ?? 0, x.f());`, '0.5 a', '1 b'],
	['two named records', `
		const f = () => 'x';
		const a = { kind: 'a' as const, n: 7, f }, b = { kind: 'b' as const, n: 0.5, f };
		for (const r of [a, b]) if (r.kind === 'a') console.log(r.n % 4); else console.log(r.n * 2);
	`, '3', '1'],
	['spread list', `
		const f = () => 'x';
		const a = [1, 7].map(n => ({ n, f }));
		for (const r of [...a, { n: 3, f }]) console.log(r.n + 1);
	`, '2', '8', '4'],
	['bit operation', `
		const rows = [{ v: 7, low() { return this.v & 3; } }, { v: 0.5, low() { return 1; } }];
		for (const r of rows) console.log(r.low());
	`, '3', '1'],
	['record and copy', `const base = { n: 1, f: () => 'a' }; const l = [base, { ...base, n: 0.5 }]; for (const x of l) console.log(x.n, x.f());`, '1 a', '0.5 a'],
	['default', `const d = (o = { size: 1, f: () => 1 }) => o.size; console.log(d({ size: 2, f: () => 2 }));`, '2'],
	['default with a method', `const d = (o = { size: 1, f() { return 1; } }) => o.size; console.log(d({ size: 2, f() { return 2; } }));`, '2'],
	// These print after all others, in this order.
	['then', `Promise.resolve(3).then(i => ({ y: i * 2, f: () => 1 })).then(r => console.log(r.y, r.f()));`, '6 1'],
]));

test('a copied function never reads a field of another type', () => {
	for (const source of [
		`interface P { v: i32; show: () => string }
interface Q { v: string; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const b: Q = { v: 'q', show: a.show };
console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface R { readonly v: i32 | null; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const r: R = a;
const b: Q = { v: null, show: r.show };
console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface R { readonly v: i32 | null; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const r: R = a;
const b: Q = { ...r, v: null };
console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
let f: () => string = () => 'x';
[{ show: f }] = [a];
const b: Q = { v: null, show: f };
console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const box = { inner: a };
let f: () => string = () => 'x';
({ inner: { show: f } } = box);
const b: Q = { v: null, show: f };
console.log(b.show());`,
		`interface P { v: i32; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
interface Q<F> { v: i32 | null; show: F }
function mk<F,>(show: F): Q<F> { return { v: null, show }; }
const b = mk(a.show);
console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface Q { v?: i32; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const b: Q = { show: a.show };
console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface Q { v?: i32; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const b: Q = { v: 4, show: a.show };
console.log(b.show()); delete b.v; console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface Q { v?: i32; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const mk = (show: () => string): Q => ({ show });
console.log(mk(a.show).show());`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
async function main() { const f = await Promise.resolve(a.show); const b: Q = { v: null, show: f }; console.log(b.show()); }
main();`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const m = new Map<string, () => string>([['x', a.show]]);
const b: Q = { v: null, show: m.get('x')! };
console.log(b.show());`,
		`enum E { A, B }
interface P { v: i32; show: () => string }
interface Q { v: E | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const b: Q = { v: E.B, show: a.show };
console.log(b.show()); b.v = null; console.log(b.show());`,
		`interface P { p: { v: i32 }; show: () => string }
interface Q { p: { v: i32 | null }; show: () => string }
const a: P = { p: { v: 1 }, show: function () { return 'v=' + (this.p.v + 1); } };
const b: Q = { p: { v: null }, show: a.show };
console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const list: { id: i32; row: Q }[] = [{ id: 1, row: { v: null, show: a.show } }];
for (const { row } of list) console.log(row.show());`,
		`type C = { kind: 'c'; r: i32; area: () => i32 }; type R = { kind: 'r'; r: i32 | null; area: () => i32 };
const c: C = { kind: 'c', r: 2, area: function () { return this.r * 3; } };
const l: (C | R)[] = [c];
const s = l[0]!;
const n: R = { kind: 'r', r: null, area: s.area }; console.log(n.area());`,
		`type C = { kind: 'c'; r: i32; area: () => i32 }; type R = { kind: 'r'; r: i32 | null; area: () => i32 };
const c: C = { kind: 'c', r: 2, area: function () { return this.r * 3; } };
const l: (C | R)[] = [c];
const s = l[0]!;
const n: C | R = { kind: 'r', r: null, area: s.area }; console.log(n.area());`,
		`interface P { v: i32 | null; w: i32; clear: () => void }
interface Q { v: i32; w: i32 | null; clear: () => void }
const a: P = { v: 1, w: 1, clear: function () { [this.v] = [null]; } };
const b: Q = { v: 5, w: 5, clear: a.clear };
b.clear(); console.log(b.v + 1);`,
		`interface P { v: i32 | null; w: i32; clear: () => void }
interface Q { v: i32; w: i32 | null; clear: () => void }
const a: P = { v: 1, w: 1, clear: function () { this.v = null; } };
const b: Q = { v: 5, w: 5, clear: a.clear };
b.clear(); console.log(b.v + 1);`,
		`interface P { v: i32 | null; w: i32; clear: () => void }
interface Q { v: i32; w: i32 | null; clear: () => void }
const a: P = { v: 1, w: 1, clear: function () { for (this.v of [null]) { } } };
const b: Q = { v: 5, w: 5, clear: a.clear };
b.clear(); console.log(b.v + 1);`,
		`type A = { v: i32; get: () => i32 };
type R = { readonly v: i32 | null; get: () => i32 };
type Q = { v: i32 | null; get: () => i32 };
const a: A = { v: 1, get: function () { return this.v + 1; } };
const blank = (r: R): Q => ({ v: null, get: r.get });
console.log(blank(a).get());`,
		`type C = { kind: 'c'; r: i32; area: () => i32 }; type R = { kind: 'r'; r: i32 | null; area: () => i32 };
const c: C = { kind: 'c', r: 2, area: function () { return this.r * 3; } };
const blank = (s: C | R): C | R => ({ kind: 'r', r: null, area: s.area });
console.log(blank(c).area());`,
		`type A = { v: i32; get: () => i32 };
type Q = { v: i32 | null; get: () => i32 };
const a: A = { v: 1, get: function () { return this.v + 1; } };
const q: Q = { v: null, get: function () { return this.v ?? 0; } };
const l = [1, 2];
const n: Q = { v: null, get: (l.length > 1 ? a : q).get };
console.log(n.get());`,
		`type A = { v: i32; get: () => i32 };
type Q = { v: i32 | null; get: () => i32 };
const a: A = { v: 1, get: function () { return this.v + 1; } };
const blank = (s: A | Q): Q => ({ v: null, get: s.get });
console.log(blank(a).get());`,
		`type A = { v: i32; get: () => i32 };
type Q = { v: i32 | null; get: () => i32 };
const a: A = { v: 1, get: function () { return this.v + 1; } };
const l: (A | Q)[] = [a, { v: null, get: () => 0 }];
const k = l.map((s): Q => ({ v: null, get: s.get }));
for (const x of k) console.log(x.get());`,
		`interface P { v: 1 | 2; show: () => string }
interface Q { v: 1 | 2 | 2.5; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const q: Q = { v: 1, show: a.show }; q.v = 2.5; console.log(q.show());`,
		`interface P { l: i32[]; show: () => string }
interface Q { l: (i32 | null)[]; show: () => string }
const a: P = { l: [1], show: function () { return 'v=' + (this.l[0]! + 1); } };
const b: Q = { l: [null], show: a.show }; console.log(b.show());`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; w: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return [1].map(x => 'v=' + (this.v + x)).join(); } };
const b: Q = { v: null, w: 1, show: a.show };
console.log(b.show());`,
		`interface Box<T> { v: T; w: i32 | null; show: () => string }
const a: Box<i32> = { v: 1, w: 1, show: function () { return 'v=' + (this.v + 1); } };
const mk = <T,>(v: T, show: () => string): Box<T> => ({ v, w: 1, show });
console.log(mk<string>('q', a.show).show());`,
		`interface Box<T> { v: T | null; show: () => string }
const mk = <T,>(v: T, show: () => string): Box<T> => ({ v, show });
const a: Box<i32> = { v: 1, show: function () { return 'v=' + ((this.v ?? 0) + 1); } };
console.log(mk<string>('q', a.show).show());`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
Promise.resolve<Q>({ v: null, show: a.show }).then(q => { console.log(q.show()); });`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
new Promise<Q>(resolve => { resolve({ v: null, show: a.show }); }).then(q => { console.log(q.show()); });`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
async function get(): Promise<Q> { return { v: null, show: a.show }; }
get().then(q => { console.log(q.show()); });`,
		`type A = { v: i32; get: () => i32 }; type B = { v: string; get: () => i32 };
const a: A = { v: 1, get: function () { return this.v + 1; } };
const b: A | B = { v: 'text', get: a.get }; console.log(b.get());`,
		`type A = { v: i32; get: () => i32 }; type B = { v: string; get: () => i32 };
const a: A = { v: 1, get: function () { return this.v + 1; } };
const mk = (get: () => i32): A | B => ({ v: 'text', get }); console.log(mk(a.get).get());`,
		`type A = { k: 'a'; v: i32; get: () => i32 }; type B = { k: 'b'; v: string; get: () => i32 };
const a: A = { k: 'a', v: 1, get: function () { return this.v + 1; } };
const l: (A | B)[] = [a, { k: 'b', v: 'text', get: a.get }]; for (const x of l) console.log(x.get());`,
		`type A = { k: 'a'; v: i32; get: () => i32 }; type B = { k: 'b'; v: i32 | string; get: () => i32 };
const a: A = { k: 'a', v: 1, get: function () { return this.v + 1; } };
const rename = (x: A | B): A | B => ({ k: 'b', v: 'text', get: x.get });
console.log(rename(a).get());`,
		`type A = { k: 'a'; v: i32; get: () => i32 }; type B = { k: 'b'; v: i32 | null; get: () => i32 };
const m = new Map<string, A | B>([['a', { k: 'a', v: 1, get: function () { return this.v + 1; } }]]);
const n: B = { k: 'b', v: null, get: m.get('a')!.get }; console.log(n.get());`,
		`interface P { v: i32; get: () => i32 }
interface Q { v: i32 | null; get: () => i32 }
const a: P = { v: 1, get: function () { return this.v + 1; } };
const blank = (r: { readonly v: i32 | null; readonly get: () => i32 }): Q => ({ v: null, get: r.get });
console.log(blank(a).get());`,
		`type A = { k: 'a'; v: i32; get: () => i32 }; type B = { k: 'b'; v: i32 | null; get: () => i32 };
const a: A = { k: 'a', v: 1, get: function () { return this.v + 1; } };
const b: A | B = { k: 'b', v: null, get: a.get }; console.log(b.get());`,
		`type C = { kind: 'c'; r: i32; area: () => i32 }; type R = { kind: 'r'; r: i32 | null; area: () => i32 };
const c: C = { kind: 'c', r: 2, area: function () { return this.r * 3; } };
const blank = (s: C | R): C | R => ({ kind: 'r', r: null, area: s.area });
console.log(blank(c).area());`,
		`type N = { name: string }; type A = { v: i32; get: () => i32 }; type B = { v: i32 | null; get: () => i32 };
const a: A & N = { name: 'a', v: 1, get: function () { return this.v + 1; } };
const blank = (s: (A & N) | (B & N)): B & N => ({ name: 'n', v: null, get: s.get });
console.log(blank(a).get());`,
		`type N = { name: string }; type A = { v: i32; get: () => i32 }; type B = { v: i32 | null; get: () => i32 };
const a: A = { v: 1, get: function () { return this.v + 1; } };
const named = (s: { readonly v: i32 | null; get: () => i32 }): B & N => ({ name: 'n', v: null, get: s.get });
console.log(named(a).get());`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const mk = (show: () => string): P => ({ v: 5, show });
const q: Q = { ...a }; q.v = null; console.log(q.show());`,
	]) assert.throws(() => compileSource(source), /invariant|not assignable|cannot become|could hide a declared method/, source);
});

test('a copied function takes no record that only looks like its own', t => compareAll(t, [
	['method of the class', `
		class A { cb: (() => i32) | null = null; id() { return 1; } }
		class S extends A { override id() { return 2; } set(t: A) { t.cb = function () { return this.id(); }; } }
		const a = new A(), s = new S(); s.set(a); s.set(s);
		console.log(a.cb!(), s.cb!());
	`, '1 2'],
	['function out of a pair', `
		interface G { pos: { x: i32 }; go: () => i32 }
		const a: G = { pos: { x: 1 }, go: function () { return this.pos.x; } };
		const t: [string, () => i32] = ['a', a.go];
		const c: G = { pos: { x: 6 }, go: t[1] };
		console.log(c.go());
	`, '6'],
	['factory of records', `
		interface Q { amount: i32 | null; tell: () => i32 }
		const mk = () => ({ amount: 5, tell: function () { return this.amount; } }); const q: Q = mk();
		const o = { tell: () => 1 }, p = { ...o };
		console.log(q.tell(), p.tell());
	`, '5 1'],
	['push of a copy', `
		const a = { v: 1, show: function () { return 'v' + this.v; } };
		const l = [a]; l.push({ ...a, v: 3 });
		console.log(l[1]!.show());
	`, 'v3'],
	['bits of another record', `
		const reg = { n: 7 };
		const l = [{ n: 1, run: () => 1 }, { n: 0.5, run: () => 2 }];
		for (const x of l) console.log(x.n * 2);
		console.log(reg.n & 3);
	`, '2', '1', '3'],
	['bits beside a decimal', `
		const reg = { n: 7 };
		const l = [{ n: 1, run: () => 1 }, { n: 0.1, run: () => 2 }];
		console.log(reg.n & 3, l.map(x => x.n * 2).length);
	`, '3 2'],
	['null beside a number', `
		const l = [{ v: null, run: () => 'a' }, { v: 2, run: () => 'b' }];
		console.log(l[1]!.v ?? 7);
	`, '2'],
	['bits and a sum', `
		const l = [{ n: 6, run: () => 'a' }, { n: 0.5, run: () => 'b' }], o = { n: 5 };
		let s: f32 = 0;
		for (const x of l) s += x.n;
		console.log(o.n & 4, s);
	`, '4 6.5'],
	['record type with many links', `
		interface A { b?: B; c?: C; d?: D; e?: E; f?: F; g?: G } interface B { a?: A; c?: C; d?: D; e?: E; f?: F; g?: G } interface C { a?: A; b?: B; d?: D; e?: E; f?: F; g?: G }
		interface D { a?: A; b?: B; c?: C; e?: E; f?: F; g?: G } interface E { a?: A; b?: B; c?: C; d?: D; f?: F; g?: G } interface F { a?: A; b?: B; c?: C; d?: D; e?: E; g?: G } interface G { a?: A; b?: B; c?: C; d?: D; e?: E; f?: F }
		interface P { x: f64 }
		const p: P = { x: 0.1 }, big: A = {}, run = () => 1;
		const l = [{ big, at: { x: 1 }, run }, { big, at: { x: 0.5 }, run }, { big, at: p, run }];
		console.log(l.map(x => x.at.x * 3).join());
	`, '3,1.5,0.30000000000000004'],
	['numeric key', `
		const l = [{ 0: 1 }, { 0: 0.5 }];
		console.log(l.map(x => x[0] * 2).join());
	`, '2,1'],
	['overwritten function', `
		const a = { v: 1, next: function (): i32 { return this.v + 1; } };
		const b: { v: string; next: () => i32 } = { ...a, v: 'x', next: () => 7 };
		console.log(b.v, b.next());
	`, 'x 7'],
	['with list', `
		interface A { v: i32; show: () => string } interface B { v: string; show: () => string }
		const a: A = { v: 1, show: function () { return 'a' + (this.v + 1); } }; const l = [a.show]; console.log(l.length, a.show());
		const b: B = { v: 'q', show: function () { return 'b' + this.v; } }; const mk = (v: string, show: () => string): B => ({ v, show }); console.log(mk('z', b.show).show());
	`, '1 a2', 'bz'],
	['same with destructuring', `
		const lamp = { level: 1, show: function () { return 'lamp ' + (this.level + 1); } }, room = { level: 'low', show: function () { return 'room ' + this.level; } };
		const { show } = lamp; const lamp2 = { level: 7, show };
		const room2 = { level: 'high', show: room.show }; console.log(lamp2.show(), room2.show());
	`, 'lamp 8 room high'],
	['same through a factory', `
		interface Lamp { level: i32; show: () => string } interface Room { level: string; show: () => string }
		function lampLike(level: i32, from: Lamp): Lamp { return { level, show: from.show }; }
		function roomLike(level: string, from: Room): Room { return { level, show: from.show }; }
		const lamp: Lamp = { level: 1, show: function () { return 'lamp ' + (this.level + 1); } }, room: Room = { level: 'low', show: function () { return 'room ' + this.level; } };
		console.log(lampLike(3, lamp).show(), roomLike('x', room).show());
	`, 'lamp 4 room x'],
	['methods with the same names', `
		const lamp = { level: 1, show() { return 'lamp ' + (this.level + 1); } }, room = { level: 'low', show() { return 'room ' + this.level; } };
		const l2 = { ...lamp, level: 4 }, r2 = { ...room, level: 'z' }, l3 = { ...lamp }, r3 = { ...room }; console.log(l2.show(), r2.show(), l3.show(), r3.show());
	`, 'lamp 5 room z lamp 2 room low'],
	['mixin of methods', `
		const canCount = { count: 0, up() { this.count++; return this.count; } }; const canName = { name: 'n', hi() { return 'hi ' + this.name; } };
		const x = { ...canCount, ...canName }, y = { ...canCount, ...canName, name: 'm', count: 5 }; console.log(x.up(), x.up(), x.hi(), y.up(), y.hi(), canCount.count);
	`, '1 2 hi n 6 hi m 0'],
	['function reads a record that keeps its type', `
		const a = { pos: { x: 1, y: 2 }, len: function () { return this.pos.x + this.pos.y; } };
		const b = { pos: { x: 5, y: 6 }, len: a.len }, c = { ...a, pos: { x: 7, y: 8 } }, d = { ...a }; d.pos.x = 100; console.log(a.len(), b.len(), c.len(), d.len());
	`, '102 11 15 102'],
	['map with calculation', `const base = { v: 1, get: function () { return this.v * 2; } }; const l = [1, 2, 3].map(v => ({ v: v * 10, get: base.get })); console.log(l.map(x => x.get()).join());`, '20,40,60'],
	['map with spread and calculation', `const base = { v: 1, get: function () { return this.v * 2; } }; const l = [1, 2, 3].map(v => ({ ...base, v: v * 10 })); console.log(l.map(x => x.get()).join());`, '20,40,60'],
	['record from a sum', `const base = { a: 1, go: function () { return this.a * 10; } }; const rs = [1, 2].map(i => ({ a: i + 1, go: base.go })); console.log(rs[0].go());`, '20'],
	['map with float calculation', `const base = { v: 1.5, get: function () { return this.v * 2; } }; const l = [1, 2, 3].map(v => ({ ...base, v: v * 0.5 })); console.log(l.map(x => x.get()).join());`, '1,2,3'],
	['fraction calculation beside a copied function', `const base = { v: 1, w: 0.5, get: function () { return this.v + this.w; } }; const l = [1, 2, 3].map(v => ({ ...base, w: v * 0.25 })); console.log(l.map(x => x.get()).join());`, '1.25,1.5,1.75'],
	['constant of a callback', `
		const proto = { y: 0, show: function () { return 'y' + this.y; } };
		const all = [1, 2].map(i => { const y = i * 2; return { ...proto, y }; });
		for (const s of all) console.log(s.show());
	`, 'y2', 'y4'],
	['shorthand let', `const proto = { y: 0, show: function () { return 'y' + (this.y + 1); } }; let y = 3; y += 4; const a = { ...proto, y }; console.log(a.show());`, 'y8'],
	['factory of records with a method', `
		function lamp(name: string, level: i32) { return { name, level, show() { return this.name + this.level; }, up() { this.level++; return this; } }; }
		const a = lamp('a', 1), b = { ...a, name: 'b' }; b.up().up(); console.log(a.show(), b.show());
	`, 'a1 b3'],
	['object with methods in a class field', `const ops = { n: 2, twice() { return this.n * 2; } }; class C { o = { ...ops, n: 5 }; get() { return this.o.twice(); } } console.log(new C().get());`, '10'],
	['call with own type', `interface P { v: i32; get: () => i32 } const a: P = { v: 1, get: function () { return this.v * 2; } }; const b: P = { v: 5, get: () => 0 }; console.log(a.get.call(b), a.get.apply(b));`, '10 10'],
]));

test('call gives a function another record with the types that it knows', t => compareAll(t, [
	['call on this', `class C { n = 1; run() { const f = function (this: C, k: i32): i32 { return this.n + k; }; return f.call(this, 5); } } console.log(new C().run());`, '6'],
	['call on a subclass', `class A { n = 1; get() { return this.n; } } class B extends A { m = 2; } const f = function (this: A): i32 { return this.n + this.get(); }; console.log(f.call(new B()), f.call(new A()));`, '2 2'],
	['call through an interface', `interface N { readonly n: i32 } class A { n = 1; } const f = function (this: N): i32 { return this.n; }; console.log(f.call(new A()), f.call({ n: 4 }));`, '1 4'],
	['apply with list', `const f = function (this: { n: i32 }, a: i32, b: i32): i32 { return this.n + a * b; }; console.log(f.apply({ n: 1 }, [2, 3]));`, '7'],
	['getter in the record', `const f = function (this: { readonly n: i32 }): i32 { return this.n; }; const r = { get n(): i32 { return 9; } }; console.log(f.call(r));`, '9'],
	['optional field', `const f = function (this: { n?: i32 }): i32 { return this.n ?? 7; }; console.log(f.call({}), f.call({ n: 1 }));`, '7 1'],
	['generic receiver', `function run<T extends { n: i32 }>(o: T): i32 { const f = function (this: { n: i32 }): i32 { return this.n; }; return f.call(o); } console.log(run({ n: 3, m: 'x' }));`, '3'],
	['prototype call', `class A { n = 1; get() { return this.n; } } const a = new A(), b = new A(); b.n = 5; console.log(a.get.call(b));`, '5'],
	['union receiver', `class A { n = 1; } class B { n = 2; m = 'x'; } const f = function (this: A | B): i32 { return this.n; }; const l: (A | B)[] = [new A(), new B()]; console.log(l.map(x => f.call(x)).join());`, '1,2'],
	['decorator', `
		class Meter { #reading = 1; step = 2; @traced add(delta: i32): i32 { this.#reading += delta; return this.#reading + this.step; } }
		function traced(method: (this: Meter, delta: i32) => i32, _context: ClassMethodDecoratorContext<Meter, (this: Meter, delta: i32) => i32>) {
			return function (this: Meter, delta: i32): i32 { console.log('add', delta); return method.call(this, delta); };
		}
		console.log(new Meter().add(4));
	`, 'add 4', '7'],
]));

test('a number has the type of the list or record that it comes from', t => compareAll(t, [
	['function reads a mixed list', `const rows = [{ w: 1 }, { w: 0.5 }]; function get(i: i32) { return rows[i].w; } const r = { n: get(1) }; console.log(r.n, get(1));`, '0.5 0.5'],
	['two functions deep', `const rows = [{ w: 1 }, { w: 0.5 }]; function get(i: i32) { return rows[i].w; } function two(i: i32) { return get(i) * 3; } const r = { n: two(1) }, q = [two(1)]; console.log(r.n, q[0]);`, '1.5 1.5'],
	['list behind a list', `const a = [{ n: 1 }, { n: 0.5 }]; const b = [{ n: a[1].n }, { n: 1 }]; const c = { n: b[0].n }; const d = [c.n]; console.log(c.n, d[0]);`, '0.5 0.5'],
	['list behind a list, later mixed', `const a = [{ n: 1 }, { n: 0.5 }]; const b = [{ n: a[1].n }, { n: a[0].n }]; const c = { n: b[0].n + 1 }; const d = [c.n, 1]; console.log(c.n, d[0]);`, '1.5 1.5'],
	['function behind a function', `function f(b: boolean) { if (b) return 1; return 0.5; } function g() { return f(false) + 1; } const r = { n: g() }, l = [g()]; console.log(r.n, l[0]);`, '1.5 1.5'],
	['map of maps', `const m = new Map([['a', { v: 1 }], ['b', { v: 0.5 }]]); const c = { v: m.get('b')!.v }; console.log(c.v);`, '0.5'],
	['nested maps', `const m = new Map([['a', [1]], ['b', [0.5]]]); const c = { v: m.get('b')![0] }; const d = m.get('b')!.map(x => ({ x })); console.log(c.v, d[0].x);`, '0.5 0.5'],
	['spread list', `const a = [{ n: 1 }], b = [...a.map(x => ({ n: x.n + 0.5 })), { n: 2 }]; const c = { n: b[0].n }; console.log(c.n);`, '1.5'],
	['class', `class P { v = 0.5; l = [{ n: 1 }, { n: 0.25 }]; get() { return { n: this.l[1].n }; } } console.log(new P().get().n);`, '0.25'],
	['destructured parameter', `const l = [{ x: 1, y: 2 }, { x: 0.5, y: 3 }]; const f = l.map(({ x, y }) => ({ s: x * y, x })); console.log(f[1].s, f[1].x);`, '1.5 0.5'],
	['conditional', `const c = [1].length > 1; const a = c ? [1] : [0.5]; const r = { n: a[0] }; console.log(r.n);`, '0.5'],
	['default list', `const l = [{ n: 1 }, { n: 0.5 }]; const { n = 3 } = l[1]; const r = { n }; console.log(r.n);`, '0.5'],
	['whole numbers behind a callback', `
		const a = [5].map(n => ({ n }));
		const c = [{ n: a[0].n }, { n: 3 }]; console.log(c[0].n & 3, c[1].n << 1);
	`, '1 6'],
	['decimal behind a callback', `const a = [0.1].map(n => ({ n, f: 1 })); const c = [{ n: a[0].n, f: 1 }, { n: 3, f: 1 }]; console.log(c[0].n);`, '0.1'],
]));

test('a long chain of records or functions compiles without a round for each link', () => {
	const chain = (first, next, last) => first + Array.from({ length: 80 }, (_, i) => next(i, i + 1)).join('\n') + last;
	for (const source of [
		chain('const r0 = { n: 0 };\n', (a, b) => `const r${b} = { n: r${a}.n + 1 };`, 'console.log(r80.n);'),
		chain('const l0 = [0];\n', (a, b) => `const l${b} = [l${a}[0] + 1];`, 'console.log(l80[0]);'),
		chain('function f0() { return 1; }\n', (a, b) => `function f${b}() { return f${a}() + 1; }`, 'console.log(f80());'),
		chain('const o0 = { v: 1, go() { return this.v; } };\n', (a, b) => `const o${b} = { v: 1, go() { return o${a}.go() + this.v; } };`, 'console.log(o80.go());'),
	]) compileSource(source);
});

test('a function that knows other types than the record is refused', () => {
	for (const source of [
		`const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
const first = <T,>(l: T[]): T => l[0]!;
const b: { v: i32 | null; show: () => string } = { v: null, show: first([a.show]) };
console.log(b.show());`,
		`const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
let f = () => 'x'; [f] = [a.show];
const b: { v: string; show: () => string } = { v: 'q', show: f };
console.log(b.show());`,
		`interface Q { v: i32 | null; show: () => string }
const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
const l = [() => 'x']; l[0] = a.show;
for (const show of l) { const b: Q = { v: null, show }; console.log(b.show()); }`,
		`interface Q { v: i32 | null; show: () => string }
const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
class K { #f: () => string = a.show; make(): Q { return { v: null, show: this.#f }; } }
console.log(new K().make().show());`,
		`interface Q { v: i32 | null; show: () => string }
const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
class K { b: Q; constructor(private f: () => string) { this.b = { v: null, show: f }; } }
console.log(new K(a.show).b.show());`,
		`interface Q { v: i32 | null; show: () => string }
const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
const o: { f: (() => string) | null } = { f: null }; const load = () => { o.f = a.show; };
if (o.f === null) { load(); const b: Q = { v: null, show: o.f ?? (() => 'x') }; console.log(b.show()); }`,
		`const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
const d: Record<string, () => string> = {}; const k: string = 'x'; d[k] = a.show;
const { x } = d; const b: { v: string; show: () => string } = { v: 'q', show: x! };
console.log(b.show());`,
		`interface Q { v: i32 | null; show: () => string }
const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
class K { b: Q; constructor(f: () => string) { this.b = { v: null, show: f }; } }
class D extends K { constructor(...args: [() => string]) { super(...args); } }
console.log(new D(a.show).b.show());`,
		`const a = { v: 1, show: function () { return this.v + 1; } };
const b: { v: f64; show: () => i32 } = { v: 3, show: a.show };
console.log(b.show());`,
		`const a = { v: 1, show() { return this.v + 1; } };
const b: { v: string; show(): i32 | string } = { ...a, v: 'q' };
console.log(b.show());`,
		`const a = { v: 1, show: function () { return 'v' + (this.v + 1); } };
const mk = <F,>(l: F[]): { v: i32 | null; show: F } => ({ v: null, show: l[0]! });
console.log(mk([a.show]).show());`,
		`const a = { v: 1, next: function () { return this.v + 1; } };
console.log(a.next.call({ v: 2.5 }));`,
		`const a = { w: 2, show: function () { return 'w' + (this.w + 1); } };
const b: { show: () => string } = { show: a.show };
console.log(b.show());`,
		`const rows = [{ at: 1, run: () => 'a' }];
const c = rows.at(5) ?? { at: 5000000000, run: () => 'c' };
console.log(c.at);`,
		`function f(o = { at: 1, run: () => 'a' }) { return o.at; }
console.log(f(), f({ at: 5000000000, run: () => 'b' }));`,
		`const l = [{ p: 6, run: () => 'a' }, { p: 2.5, run: () => 'b' }];
for (const x of l) console.log(x.p | 0);`,
		`const a = { v: 1, show: function (): string { return 'n' + (this.v + 1); } };
class K { #f = a.show; make(): { v: string; show: () => string } { return { v: 'x', show: this.#f }; } }
console.log(new K().make().show());`,
		`const a = { v: 1, show: function (): string { return 'n' + (this.v + 1); } };
const text: string = 'x';
const b: { v: string; show: () => string } = { v: text, show: a.show };
console.log(b.show());`,
		`const a = { v: 1, show: function (): string { return 'n' + (this.v + 1); } };
function mk<T,>(l: T[]): { v: string; show: T } { return { v: 'x', show: l[0]! }; }
console.log(mk([a.show]).show());`,
		`function next(this: { v: i32 }): i32 { return this.v + 1; }
const b = { v: 2.5, next };
console.log(b.next());`,
		`const a = { v: 0.5, get: function () { return this.v * 2; } }; const b = { v: 3, get: a.get }; console.log(a.get(), b.get());`,
		`const a = { v: 1, get: function () { return this.v * 2; } }; console.log(a.get.call({ v: 5.5, get: a.get }));`,
	]) assert.throws(() => compileSource(source), /invariant|not assignable|cannot become|different numeric types|explicit type|require integers/, source);
});
