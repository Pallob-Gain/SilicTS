// SilicTS programs whose scripts and typed modules share numbers. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

test('a function reference reads a list of constants with their stored type', t => compareTyped(t, {
	source: `import { text, DEFAULT, current, set, activate } from './a.js'; const l = [DEFAULT, current]; console.log(l.map(text).join(), [DEFAULT].map(text).join()); set(2); console.log(text(current)); type Gain = 0.5 | 2; const twice = (g: Gain, i: i32) => g * 2 + i, gains: Gain[] = [0.5, 2]; console.log(gains.map(twice).join());
		console.log(activate([{ label: 'a', active: false }, { label: 'b', active: false }], 'b').map(x => x.active).join());`,
	files: { 'a.ts': `export type Mode = 1 | 2 | 3; export const text = (m: Mode) => 'm' + m; export const DEFAULT: Mode = 3; export let current: Mode = 1; export const set = (m: Mode) => { current = m; };
		export interface Item { label: string; active: boolean } export const activate = (l: readonly Item[], label: string) => l.map(x => x.label === label ? { label, active: true } : x);` },
}, ['m3,m1 m3', 'm2', '1,5', 'false,true'], () => {}));

test('constants that a JavaScript function returns keep their type outside of lists and Promises', t => compareTyped(t, {
	source: `import { level, mode, speed, label, Pin, text, dir, mask, rows, bits, Base, Sub, half, all, shown } from './lib.js'; import { type Mode } from './modes.js';
		const names = { 0: 'off', 1: 'on' }, m: Mode = mode(7), s: 'auto' | 5 = speed(true), t = speed(false); console.log(names[level(true)], names[level(false)], m, s, t === 'auto' ? 0 : t / 2.0); const p = new Pin(); console.log(p.set(true).level, p.toggle().level, label(5), label(25));
		function turn(v: f64): string { const d = dir(v); switch (d) { case 1: return 'cw'; case -1: return 'ccw'; } } console.log(turn(2), turn(-2), text(1), text(30)); console.log(mask([[1, 2], [3, 0]]).map(r => r.join('')).join('/'), rows(['101', '01']).map(r => r.name + ':' + r.bits.join('')).join(), bits([true, false]).join());
		const l: Base[] = [new Base(), new Sub()]; console.log(l.map(b => b.half()).join(), half(), shown(), await all());`,
	files: {
		'modes.ts': `export type Mode = 0 | 1 | 2; export enum Level { Low, Mid, High } export const show = (l: Level) => 'level ' + Level[l], next = (m: Mode) => m + 1;`,
		'lib.js': `import { Level, show, next } from './modes.js'; const NAMES = { 0: 'low', 1: 'mid', 2: 'high' };
			/** @param {boolean} on */ export const level = on => on ? 1 : 0;
			/** @param {number} v */ export function mode(v) { if (v > 10) return 2; if (v > 5) return 1; return 0; }
			/** @param {boolean} a */ export const speed = a => a ? 'auto' : 5;
			/** @param {number} v */ const zone = v => v < 10 ? 0 : v < 20 ? 1 : 2;
			/** @param {number} v */ export const label = v => NAMES[zone(v)];
			/** @typedef {0 | 1} Bit */
			/** @param {boolean} b */ const toBit = b => b ? 1 : 0;
			export class Pin { constructor() {
			/** @type {Bit} */ this.level = 0; }
			/** @param {boolean} b */ set(b) { this.level = toBit(b); return this; } toggle() { this.level = this.level === 0 ? 1 : 0; return this; } }
			/** @param {number} v */ const classify = v => v > 10 ? Level.High : v > 5 ? Level.Mid : Level.Low;
			/** @param {number} v */ export const text = v => show(classify(v));
			/** @param {number} v */ export const dir = v => v > 0 ? 1 : -1;
			/** @param {number[][]} g @returns {number[][]} */ export function mask(g) { return g.map(r => r.map(c => c > 1 ? 1 : 0)); }
			/** @typedef {{ name: string, bits: number[] }} Row */
			/** @param {string[]} l @returns {Row[]} */ export const rows = l => l.map(s => ({ name: s, bits: s.split('').map(c => c === '1' ? 1 : 0) }));
			/** @param {boolean[]} l @returns {(0 | 1)[]} */ export const bits = l => l.map(x => x ? 1 : 0); export class Base {
			/** @returns {0.5 | 5} */ gain() { return 0.5; } half() { return this.gain() / 2; } } export class Sub extends Base {
			/** @override @returns {0.5 | 5} */ gain() { return 5; } }
			export const half = () => [true, false].map(b => level(b)).map(x => x / 2).join(); export const shown = () => next(level(true)) + next(mode(20));
			/** @param {boolean} b */ const later = async b => b ? 1 : 2;
			export const all = async () => (await Promise.all([true, false].map(b => later(b)))).map(x => x / 2).join() + ' ' + (await Promise.all([true, false].map(async b => level(b)))).map(x => x / 2).join();`,
	},
}, ['on off 1 auto 2.5', '1 0 low high', 'cw ccw level Low level High', '01/10 101:101,01:01 1,0', '0.25,2.5 0.5,0 5 0.5,1 0.5,0'], () => {}));

test('a JavaScript generator stores the numbers of its declared type', t => compareTyped(t, {
	source: `import { some, both, bit, items, total } from './lib.js'; for (const x of some()) console.log((x ?? 1) / 4.0); for (const x of both()) console.log(x / 2, x === 5); for (const x of bit(true)) console.log(x / 2.0, x + 1); let n = 0.0; for (const x of items([0.5, 5])) n += x / 4.0; console.log(n, total(), [...both()].join());`,
	files: { 'lib.js': `/** @returns {Generator<1 | 5 | null, void, undefined>} */
		export function* some() { yield 5; yield null; }
		/** @returns {Generator<0.5 | 5, void, undefined>} */
		export function* both() { yield 5; yield 0.5; }
		/** @param {boolean} b @returns {Generator<0 | 1, void, undefined>} */
		export function* bit(b) { const v = b ? 1 : 0; yield v; yield b ? 0 : 1; }
		/** @param {(0.5 | 5)[]} l @returns {Generator<0.5 | 5, void, undefined>} */
		export function* items(l) { yield* l; for (const x of l) yield x; yield l[0]; const y = l[1]; yield y; }
		export function total() { let s = 0; for (const x of some()) s += (x ?? 1) / 4; const [a] = both(); return s + (a ?? 1) / 8; }` },
}, ['1.25', '0.25', '2.5 true', '0.25 false', '0.5 2', '0 1', '4.125 2.125 5,0.5'], () => {}));

test('a JavaScript container of fixed numbers has the storage that other modules expect', t => compareTyped(t, {
	source: `import { copies, nested, mixed, one, same, rec, opt, sets, bits } from './lib.js'; console.log(copies(3), nested(3), mixed(3, 5, true), mixed(3, 5, false)); console.log(one(3)[0]! * 2, same(3) * 2, rec(3).v * 2, (opt(3) ?? 0) * 2); for (const x of sets(3)) console.log(x * 2);
		const l: (1 | 3)[] = one(3); l.push(1); console.log(l.join(), bits([1, 0, 2]));`,
	files: { 'lib.js': `/** @param {1 | 3} v */ export const copies = v => { const a = [v], b = a.slice(); a.reverse(); return b[0] / 2 + [v].concat([v])[0] / 2 + [v, v].splice(0, 1)[0] / 2 + [v].filter(x => x > 0)[0] / 2 + [...[v]][0] / 2 + a.slice().reverse()[0]; };
		/** @param {1 | 3} v */ export const nested = v => { const a = [[v]], r = { l: [v] }; let s = 0; for (const x of [v, v]) s += x / 2; return a[0][0] / 2 + r.l[0] / 2 + s; };
		/** @param {1 | 3} v @param {number} n @param {boolean} b */ export const mixed = (v, n, b) => { const a = b ? [v] : [n], c = b ? [v] : [0.5]; return a[0] / 2 + c[0] / 2; };
		/** @param {1 | 3} v */ export function one(v) { return [v]; }
		/** @param {1 | 3} v */ export const same = v => v;
		/** @param {1 | 3} v */ export const rec = v => ({ v });
		/** @param {1 | 3} v */ export const opt = v => v > 1 ? v : null;
		/** @param {1 | 3} v */ export function sets(v) { return new Set([v]); }
		/** @param {number} x @returns {0 | 1} */ function bit(x) { return x > 0 ? 1 : 0; }
		/** @param {number[]} l */ export function bits(l) { const m = l.map(bit); return m.reduce((a, b) => a + b, 0) / 4 + m[0] / 2; }` },
}, ['10.5 6 3 2.75', '6 6 6 6', '6', '3,1 1'], () => {}));

test('a script reads generic members and entries with the storage of their owner', t => compareTyped(t, {
	source: `import { box, record, first, entries, entry, item, or, half } from './lib.js'; import { Box } from './api.js'; console.log(box(3), record(3), first(3), half()); console.log(entries({ g: 5, h: 0.5 }, 'g'), entry({ g: 3 }) * 2);
		const l: (0.5 | 5)[] = [5, 0.5], e: (0.5 | 5)[] = []; console.log(item(l) * 2, item([7]) * 2, or(l, 5) * 2, or(e, 5) * 2, new Box<0.5 | 5>(5).v * 2);`,
	files: { 'api.ts': `export class Box<T> { constructor(public v: T) {} get() { return this.v; } take(): T { return this.v; } get now() { return this.v; } }
		export interface Rec<T> { v: T; w?: T } export function rec<T>(v: T): Rec<T> { return { v, w: v }; } export function head<T>(l: readonly T[]): T { return l[0]!; } export const twice = (x: f32) => x * 2; export function mean(a: f32, b: f32) { return (a + b) / 2; }
		export function sum(l: readonly (0.5 | 5)[]) { let s: f32 = 0; for (const x of l) s += x / 2; return s; }`,
	'lib.js': `import { Box, rec, head, twice, mean, sum } from './api.js';
		/** @param {1 | 3} v */ export function box(v) { const b = new Box(v); return b.v / 2 + b.get() / 2 + b.take() / 2 + b.now / 2; }
		/** @param {1 | 3} v */ export function record(v) { const r = rec(v); return r.v / 2 + (r.w ?? 0) / 2; }
		/** @param {1 | 3} v */ export const first = v => head([v]) / 2;
		/** @param {Record<string, 0.5 | 5>} o @param {string} k */ export function entries(o, k) { let s = 0; for (const n in o) s += o[n] / 2; return s + o[k] / 2 + o.g / 2; }
		/** @param {Record<string, 1 | 3>} o @returns {1 | 3} */ export function entry(o) { return o['g']; }
		/** @template T @param {T[]} l */ export function item(l) { return l[0]; }
		/** @template T @param {T[]} l @param {T} v */ export function or(l, v) { return l.length > 0 ? l[0] : v; }
		export const half = () => { let v = 1; v += mean(3, 4); const b = v > 2; return twice(5) + v / 3 + sum(b ? [5] : []) + sum(b ? [5] : [0.5]); };` },
}, ['6 3 1.5 16.5', '7.75 6', '10 14 10 10 10'], () => {}));

test('a list of what script functions return holds the storage that its readers expect', t => compareTyped(t, {
	source: `import { named, plain, joined, together, tried, settled, made, typed, chain, mode, slow } from './lib.js'; import { sum } from './api.js';
		console.log(named(), plain()); console.log(await joined()); console.log(await together(), await tried()); console.log(await settled(), await made()); console.log(await typed(), await chain());
		const l = await Promise.all([mode(true), slow(false)]); console.log(l.map(x => x / 4.0).join(), sum(l), l[0]! + 1); const m = await mode(false), n = await slow(true), kept: (1 | 2)[] = [m, n]; kept.push(await mode(true)); console.log(kept.join());`,
	files: { 'api.ts': `export async function level(b: boolean): Promise<1 | 2> { return b ? 1 : 2; } export const half = (m: 1 | 2) => m / 4.0; export async function show(p: Promise<1 | 2>): Promise<string> { return 'v' + (await p) / 4.0; }
		export const sum = (l: readonly (1 | 2)[]) => { let s: i32 = 0; for (const x of l) { const y: i32 = x; s += y; } return s; };`,
	'lib.js': `import { level, half, show, sum } from './api.js'; const names = { 1: 'low', 2: 'high' };
		/** @param {boolean} b @returns {1 | 2} */ const pick = b => b ? 1 : 2;
		/** @param {boolean} b @returns {Promise<1 | 2>} */ export async function mode(b) { return b ? 1 : 2; }
		/** @param {boolean} b */ async function free(b) { return b ? 1 : 2; }
		/** @param {boolean} b @returns {Promise<1 | 2>} */ export const slow = b => new Promise(resolve => resolve(b ? 1 : 2));
		/** @param {1 | 2} v */ const keep = v => Promise.resolve(v);
		export function named() { const l = [true, false].map(pick); let s = 0; for (const m of l) s += m / 4; return l.map(m => m / 4).join() + l.filter(m => m > 1).length + s + sum(l); }
		export const plain = () => ['a', 'bb'].map(x => x.length > 1 ? 1 : 2).map(m => names[m]).join();
		export const joined = async () => (await Promise.all([true, false].map(b => mode(b)))).map(m => m / 4).join() + (await Promise.all([free(true), free(false)])).map(m => names[m]).join();
		export const together = async () => { const l = await Promise.all([mode(true), slow(false), keep(1)]); return l.reduce((a, b) => a + b, 0) / 4 + l[1] / 4 + sum(l); };
		export const tried = async () => (await Promise.all([true, false].map(async b => { try { return await free(b); } catch { return 2; } }))).map(m => m / 4).join();
		export const settled = async () => (await Promise.allSettled([mode(true), level(false)])).map(r => r.status === 'fulfilled' ? r.value / 4 : 'none').join();
		export const made = async () => (await slow(true)) / 4 + (await slow(false).then(m => m / 4)) + (await Promise.race([keep(2)])) / 4;
		export const typed = async () => { const m = await level(true); return names[m] + m / 4 + half(await mode(true)) + (await show(slow(false))) + (await Promise.all([level(true)])).map(x => x / 4).join(); };
		export const chain = () => level(false).then(m => names[m] + m / 4);` },
}, ['0.25,0.510.753 high,low', '0.25,0.5low,high', '5.5 0.25,0.5', '0.25,0.5 1.25', 'low0.250.25v0.50.25 high0.5', '0.25,0.5 3 2', '2,1,1'], () => {}));

test('a script makes and changes the Set or Map that its comment names with the storage of a typed module', t => compareTyped(t, {
	source: `import { cast, result, table, own, change, keys, copy, free } from './lib.js'; const read = (l: Iterable<1 | 5 | null>) => { let s = ''; for (const x of l) { const y: i32 = x ?? 0; s += y + (x === 5 ? '!' : '') + ' '; } return s; };
		console.log(read(cast()), read(result()), read(table().values()), own()); const s = new Set<1 | 5>([1]), m = new Map<string, 1 | 5 | null>([['a', 1]]); change(s, m); console.log(read(s), read(m.values()), s.has(5));
		const k = new Map<1 | 5, string>([[1, 'a']]); console.log(keys(k, 5), read(k.keys())); console.log(copy(), free());`,
	files: { 'lib.js': `export const cast = () => { const s = /** @type {Set<1 | 5 | null>} */ (new Set([1, null])); s.add(5); return s; };
		/** @returns {Set<1 | 5 | null>} */ export const result = () => new Set([1, 5, null]);
		export const table = () => /** @type {Map<string, 1 | 5 | null>} */ (new Map([['a', 1], ['b', null]]));
		/** @param {Set<1 | 5 | null>} s */ const total = s => { let t = 0; for (const x of s) t += (x ?? 5) / 4; return t; }; export const own = () => total(new Set([1, 5, null])) + (table().get('a') ?? 0) / 4;
		/** @param {Set<1 | 5>} s @param {Map<string, 1 | 5 | null>} m */ export const change = (s, m) => { s.add(5); m.set('b', 5); m.set('c', null); };
		/** @param {Map<1 | 5, string>} m @param {1 | 5} k */ export const keys = (m, k) => { m.set(k, 'b'); m.set(5, 'c'); return m.has(5) && m.get(k) === 'c' && m.size === 2; };
		export const copy = () => { const s = /** @type {Set<1 | 5>} */ (new Set([1])); s.add(5); const l = [...s]; return l.map(x => x / 4).join(); };
		export const free = () => { const s = new Set([1, 5]); s.add(0.5); const m = new Map([['a', 1]]); m.set('b', 0.25); return s.has(0.5) && s.size + (m.get('b') ?? 0); };` },
}, ['1 0 5!  1 5! 0  1 0  3', '1 5!  1 5! 0  true', 'true 1 5! ', '0.25,1.25 3.25'], () => {}));

test('a fixed number converts on its way into a Promise, a generator or a script', t => compareTyped(t, {
	source: `import { all, half, level, name, make, quarter } from './lib.js'; const load = async (n: i32): Promise<f64> => n / 8.0, pick = (b: boolean) => b ? load(3) : 5; console.log(await pick(true), (await pick(false)) / 2, (await load(1).then(x => x > 1 ? load(2) : 7)) / 2);
		function* mode(): Generator<1 | 2, void, undefined> { yield 2; } function* wide(): Generator<0.5 | 1 | 2, void, undefined> { yield* mode(); yield 0.5; } let sum = 0.0; for (const x of wide()) sum += x / 4; console.log(sum);
		console.log(all(), half(), level(9) / 4.0, name(1)); const m = make(), r: { mode: 1 | 2 } = { mode: m.mode }, x: i32 = r.mode; console.log(x, quarter({ mode: r.mode }), quarter(m));`,
	files: { 'lib.js': `const names = { 1: 'low', 2: 'high' };
		/** @param {number} n */ export const level = n => n > 5 ? 2 : 1;
		/** @param {number} n */ export const name = n => names[level(n)]; export const all = () => [1, 9].map(n => names[level(n)]).join();
		const fold = () => ['a', 'b', 'a'].reduce((a, x) => ({ n: a.n + 1, last: x === 'a' ? 1 : 2 }), { n: 0, last: 1 }); export const half = () => { const f = fold(); return f.n / 2 + f.last / 4; };
		/** @returns {{ mode: 1 | 2 }} */ export const make = () => ({ mode: 2 });
		/** @param {{ mode: 1 | 2 }} r */ export const quarter = r => r.mode / 4;` },
}, ['0.375 2.5 3.5', '0.625', 'low,high 1.75 0.5 low', '2 0.5 0.5'], () => {}));

test('typed code and a script share records with fixed numbers', t => compareTyped(t, {
	source: `
		import { cfg, text, rows, sum, load, put, get, made, half, wrapped, fixed, noted } from './lib.js';
		import { type Row } from './dev.js';
		interface Cfg { on: 0 | 1; limits: { lo: 1 | 5; hi: 0.5 | 2.5 }; tags: (1 | 2)[] }
		interface R { a: 1 | 5 }
		const f = (c: Cfg): f64 => { c.tags.push(2); return c.on + c.limits.lo + c.limits.hi + c.tags[1]; };
		console.log(f(cfg), text(cfg));
		const own: Cfg = { on: 0, limits: { lo: 1, hi: 0.5 }, tags: [2] };
		console.log(text(own), f(own));
		own.limits = cfg.limits;
		own.limits.lo = 1;
		console.log(text(cfg), text(own));
		const copy: Cfg = { ...cfg, on: 0 };
		console.log(text(copy), copy.limits.hi === cfg.limits.hi);
		const { limits: { hi }, tags: [first] } = cfg;
		console.log(hi + 1.0, first + 1);
		const add = (l: R[]): void => { l.push({ a: 5 }); };
		add(rows);
		const mine: R[] = [...rows, { a: 1 }];
		console.log(sum(rows), sum(mine), mine.map(r => r.a).join(), rows[2].a + 1);
		mine[0] = rows[1];
		console.log(mine[0].a + mine[3].a);
		console.log(put());
		const l: Row[] = get(), [a, b] = l;
		console.log(l.map(r => r.name + (r.id + 1)).join(), a.id + b.id, a.id === 5, l.find(r => r.id === 1)?.name, l.findIndex(r => r.id === 5));
		const names = new Map<1 | 5, string>([[5, 'five'], [1, 'one']]), r: R = made, table = { 1: 'one', 5: 'five' }, items = [2.5, 3.5, 4.5, 5.5, 6.5, 7.5];
		console.log(names.get(r.a), table[r.a], items[r.a], r.a << 3);
		switch (r.a) { case 5: console.log('is 5'); break; case 1: console.log('is 1'); }
		const turn = (o: R): void => { o.a = o.a === 5 ? 1 : 5; };
		turn(made);
		console.log(half(made), half({ a: 5 }), made.a + 1);
		turn(r);
		console.log(half(r), wrapped(), [noted].map(o => o.a + 1).join());
		const g = (o: { readonly a: 1 | 5 }): i32 => o.a + 1;
		console.log(g(fixed), fixed.l[1] + 1);
		const go = async (): Promise<void> => {
			const o: { g: 1 | 5 } = await load();
			o.g = 1;
			console.log(o.g + 1);
			const all: { g: 1 | 5 }[] = await Promise.all([load(), load()]);
			console.log(all.map(x => x.g + 1).join());
		};
		void go();
	`,
	files: {
		'dev.ts': `
			export interface Row { id: 1 | 5; name: string }
			export const make = (id: 1 | 5): Row => ({ id, name: 'r' + id });
			export const wrap = <X,>(v: X): { v: X } => ({ v });
		`,
		'lib.js': `
			import { make, wrap } from './dev.js';
			/** @typedef {{ on: 0 | 1, limits: { lo: 1 | 5, hi: 0.5 | 2.5 }, tags: (1 | 2)[] }} Cfg */
			/** @type {Cfg} */
			export const cfg = { on: 1, limits: { lo: 5, hi: 2.5 }, tags: [1, 2] };
			/** @param {Cfg} c */
			export const text = c => c.on + ' ' + c.limits.lo / 2 + ' ' + c.limits.hi * 2 + ' ' + c.tags.map(t => t / 2).join();
			/** @type {{ a: 1 | 5 }[]} */
			export const rows = [{ a: 5 }, { a: 1 }];
			/** @param {{ a: 1 | 5 }[]} l */
			export const sum = l => { let t = 0; for (const r of l) t += r.a; return t; };
			/** @returns {Promise<{ g: 1 | 5 }>} */
			export const load = async () => ({ g: 5 });
			/** @type {Map<string, { id: 1 | 5, name: string }>} */
			const held = new Map();
			export const put = () => { held.set('a', make(5)); held.set('b', { id: 1, name: 'own' }); let t = 0; for (const r of held.values()) t += r.id / 2; return t; };
			export const get = () => [...held.values()];
			/** @returns {1 | 5} */
			const five = () => 5;
			export const made = { a: five() };
			/** @param {{ a: 1 | 5 }} v */
			export const half = v => v.a / 2;
			/** @param {{ v: 1 | 5 }} o */
			const show = o => o.v / 2;
			export const wrapped = () => [show(wrap(five())), [wrap(2.5), wrap(five())].map(o => o.v / 2).join()].join(' ');
			export const fixed = /** @type {const} */ ({ a: 5, l: [1, 5] });
			export const noted = {
				/** @type {1 | 5} */
				a: 5 };
		`,
	},
}, ['10.5 1 2.5 5 0.5,1,1', '0 0.5 1 1 3.5', '1 0.5 5 0.5,1,1 0 0.5 5 1,1', '0 0.5 5 0.5,1,1 true', '3.5 2', '11 12 5,1,5,1 6', '2', '3', 'r56,own2 6 true own 0', 'five five 7.5 40', 'is 5', '0.5 2.5 2', '2.5 2.5 1.25,2.5 6', '6 6', '2', '6,6'], () => {}));

test('a script and typed code exchange functions that take more numbers', t => compareTyped(t, {
	source: `
		import { half, run, calc, rec, merged, exact, deep } from './lib.js';
		run((m: f64) => { console.log(m / 2.0); });
		run((m: i32) => { console.log(m * 2); });
		run(half);
		const g: (m: 1 | 5) => void = half, o: { on: (m: 1 | 5) => void } = { on: half }, l: ((m: 1 | 5) => void)[] = [half];
		g(5);
		o.on(1);
		l[0](5);
		const f = (m: f64): void => { console.log(m / 4.0); };
		run(f);
		f(2.5);
		console.log(calc((m: f64) => m / 2.0), calc((m: f32): f64 => m / 4.0), l.includes(half), g === half);
		rec({ on: (m: f64 | null) => { console.log(m === null ? 'none' : m / 2.0); } });
		console.log(merged());
		const x: 0.1 | 0.25 = Date.now() > 5 ? 0.1 : 0.25;
		console.log(exact({ x }), exact({ x: 0.1 }), deep({ a: [{ x }] }));
	`,
	files: {
		'dev.ts': `
			export const merge = <X,>(a: X[], b: X[]): X[] => [...a, ...b];
		`,
		'lib.js': `
			import { merge } from './dev.js';
			/** @param {(m: 1 | 5) => void} f */
			export const run = f => { f(5); f(1); };
			/** @param {number} n */
			export const half = n => { console.log(n / 2); };
			/** @param {(m: 0.5 | 5) => number} f */
			export const calc = f => f(0.5) + f(5);
			/** @param {{ on: (m: 1 | 5 | null) => void }} o */
			export const rec = o => { o.on(5); o.on(null); };
			/** @returns {1 | 5} */
			const five = () => 5;
			export const merged = () => [merge([five()], [1, 5]), merge([1, 5], [five()]), merge([five()], [2.5])].map(l => l.map(v => v / 2).join()).join(' ');
			/** @param {{ x: 0.1 | 0.25 }} o */
			export const exact = o => o.x === 0.1 ? o.x * 3 : -1;
			/** @param {{ a: { x: 0.1 | 0.25 }[] }} o */
			export const deep = ({ a: [{ x }] }) => x * 3;
		`,
	},
}, ['2.5', '0.5', '10', '2', '2.5', '0.5', '2.5', '0.5', '2.5', '1.25', '0.25', '0.625', '2.75 1.375 true true', '2.5', 'none', '2.5,0.5,2.5 0.5,2.5,2.5 2.5,1.25', '0.30000000000000004 0.30000000000000004 0.30000000000000004'], () => {}));

test('a script reads the exact decimals of a typed module', t => compareTyped(t, {
	source: `
		import { patterns, loops, searches } from './lib.js';
		console.log(patterns());
		console.log(loops() + 'end');
		console.log(searches());
	`,
	files: {
		'dev.ts': `
			export interface Rate { x: 0.1 | 0.25 }
			export const make = (): Rate => ({ x: 0.1 });
			export const list = (): (0.1 | 0.25)[] => [0.1, 0.25];
			export const maybe = (): { x: 0.1 | 0.25 | null } => ({ x: 0.1 });
		`,
		'lib.js': `
			import { make, list, maybe } from './dev.js';
			/** @param {{ x: 0.1 | 0.25 }} o */
			const field = ({ x }) => x * 3;
			/** @param {{ rows: { x: 0.1 | 0.25 }[] }} o */
			const nested = ({ rows: [{ x }] }) => x * 3;
			/** @param {(0.1 | 0.25)[]} l */
			const element = ([x]) => x * 3;
			export const patterns = () => { const { x } = make(), [a, b] = list(), { x: other } = maybe(); return [field(make()), nested({ rows: [make()] }), element(list()), x * 3, a * 3, b * 3, other === null ? 'none' : other * 3].join(); };
			export const loops = () => {
				let text = '';
				for (const x of list()) text += x * 3 + ' ';
				for (const { x } of [make(), make()]) text += x * 3 + ' ';
				for (const [i, x] of list().entries()) text += i + ':' + x * 3 + ' ';
				return text;
			};
			export const searches = () => { const v = list().find(x => x > 0), l = list(); return [v === undefined ? 0 : v * 3, l.filter(x => x === 0.1).length, (l.at(0) ?? 0) * 3, (l.pop() ?? 0) * 3, l.reduce((s, x) => s + x, 0), list().map(x => x * 3).join()].join(); };
		`,
	},
}, ['0.30000000000000004,0.30000000000000004,0.30000000000000004,0.30000000000000004,0.30000000000000004,0.75,0.30000000000000004', '0.30000000000000004 0.75 0.30000000000000004 0.30000000000000004 0:0.30000000000000004 1:0.75 end', '0.30000000000000004,1,0.30000000000000004,0.75,0.1,0.30000000000000004,0.75'], () => {}));

test('typed code reads the fixed numbers of a script wherever they stand', t => compareTyped(t, {
	source: `
		import { C, o, five, f, g, gen, next } from './lib.js'; const box = <T>(v: T): { v: T } => ({ v }), list = <T>(v: T): T[] => [v], c = new C();
		console.log(box(c.a).v === 5, box(c.b).v === 5, box(C.c).v === 5, box(o.m).v === 5, box(o.d.k).v === 5, box(five).v === 5, box(f()).v === 5, list(g(true))[0] === 5, g(false));
		console.log(c.a + 1, c.b / 2, C.c / 4, o.m / 4, five / 2, f() / 4, \`\${c.a} \${five} \${f()}\`);
		const { a, b } = c, { m, d: { k } } = o, pair = [a, m, f(), 7] as const, l: (1 | 5)[] = [a, b, m, five, f()]; console.log(pair[0] === 5, pair[1] === 5, pair[2] === 5, l.join(), a + 1, k === 5);
		const [x, y = f()] = [f()], [p = f()] = l, { v = f() }: { v?: 1 | 5 } = {}; console.log(x === y, p === 5, v === 5); for (const e of gen()) console.log(e / 4.0); console.log(next() === 1, [...gen()][1] === 5);
	`,
	files: { 'lib.js': `
		export class C { constructor() {
		/** @type {1 | 5} */ this.a = 5; }
		/** @returns {1 | 5} */ get b() { return this.a; }
		/** @returns {0.5 | 5} */ static get c() { return 5; } }
		/** @type {{ m: 1 | 5, d: { k: 1 | 5 | null } }} */ export const o = { m: 5, d: { k: 5 } };
		/** @type {1 | 5} */ export const five = 5;
		/** @returns {1 | 5} */ export const f = () => 5;
		/** @param {boolean} b @returns {1 | 5 | 'off'} */ export const g = b => b ? 5 : 'off';
		/** @returns {Generator<1 | 5>} */ export function* gen() { yield 1; yield 5; } export function next() { const v = gen().next().value; return v; }
	` },
}, ['true true true true true true true true off', '6 2.5 1.25 1.25 2.5 1.25 5 5 5', 'true true true 5,5,5,5,5 6 true', 'true true true', '0.25', '1.25', 'true true'], () => {}));

test('a named script function works as a callback of typed lists, Promises, Sets and Maps', t => compareTyped(t, {
	source: `
		import { f, size, half, flip, make, none, add, total } from './lib.js'; const names = ['a', 'bb'], levels: (1 | 5)[] = [1, 5], open: (1 | 5 | null)[] = [1, 5, null];
		const m = names.map(size), typed: (1 | 5)[] = names.map(size), wide = names.map(s => size(s)); console.log(m[1] === 5, typed[1] === 5, wide[1] === 5, m[1] / 2.0, levels.map(half).join(), open.map(flip).join());
		levels.forEach(add); new Set(levels).forEach(add); new Map<string, 1 | 5>([['a', 5]]).forEach(add); console.log(total());
		const v = await make(), t = await Promise.resolve('a').then(f), h = await make().then(half), c = await Promise.reject<1 | 5>(new Error('x')).catch(f); console.log(v === 5, t === 5, h, c === 5, (await none()) === null, (await make().then(flip)) === null);
		function run<A, B>(l: A[], g: (v: A) => B): B[] { return l.map(x => g(x)); } console.log(run(names, size)[1] === 5, run(levels, half).join(), run(open, flip).join()); const all = await Promise.all([make(), make().then(x => x)]); console.log(all[0] === 5, all[1] === 5);
	`,
	files: { 'lib.js': `
		/** @returns {1 | 5} */ export const f = () => 5;
		/** @param {string} s @returns {1 | 5} */ export function size(s) { return s.length > 1 ? 5 : 1; }
		/** @param {1 | 5} n */ export const half = n => n / 2;
		/** @param {1 | 5 | null} n @returns {1 | 5 | null} */ export const flip = n => n === null ? 1 : n === 1 ? 5 : null;
		export const make = () => /** @type {Promise<1 | 5>} */ (Promise.resolve(5));
		/** @returns {Promise<1 | 5 | null>} */ export const none = () => Promise.resolve(null);
		let sum = 0;
		/** @param {1 | 5} n */ export const add = n => { sum += n / 4; }; export const total = () => sum;
	` },
}, ['true true true 2.5 0.5,2.5 5,,1', '4.25', 'true true 2.5 true true true', 'true 0.5,2.5 5,,1', 'true true'], () => {}));

test('Promises and fallbacks of a script deliver the storage of their comment', t => compareTyped(t, {
	source: `
		import { size, show, word, level, either, down, safe, text } from './lib.js'; const print = (v: 1 | 5) => 'p' + v; const p: Promise<1 | 5> = level(), all = await Promise.all([level(), down(2)]);
		console.log(await p === 5, all[0] === 5, all[1] === 5, await level().then(print), await either('x'), await either('y'), await down(3)); console.log(await safe(), await text(), await word().then(size).then(show), await word().then(size).then(print));
		const fails = async (): Promise<1 | 5> => { throw new Error('x'); }; console.log(await word().then(size).catch(() => null), await fails().catch(() => null)); either('y').then(v => console.log(v / 2.0));
	`,
	files: { 'lib.js': `
		/** @param {string} v @returns {1 | 5} */
		export const size = v => v === 'a' ? 1 : 5;
		/** @param {1 | 5} v */
		export const show = v => 'v' + v;
		export const word = async () => 'abc';
		/** @returns {Promise<1 | 5>} */
		export const level = async () => word().then(size);
		/** @param {string} w @returns {Promise<1 | 5>} */
		export const either = async w => w === 'x' ? 1 : word().then(size);
		/** @param {number} n @returns {Promise<1 | 5>} */
		export const down = async n => n > 0 ? down(n - 1) : 5;
		/** @param {boolean} b @returns {Promise<1 | 5>} */
		const load = async b => { if (b) throw new Error('x'); return 5; };
		export const safe = () => load(true).catch(() => 1);
		export const text = () => word().then(size).then(show);
	` },
}, ['true true true p5 1 5 5', '1 v5 v5 p5', '5 null', '2.5'], () => {}));

test('a fold and a chain of named script functions keep fractions and null', t => compareTyped(t, {
	source: `
		import { sum, add, find, flip } from './lib.js'; const l: (1 | 2)[] = [1, 2], i: i32[] = [1, 2], names = ['a', 'b', 'c']; const s: f64 = l.reduce(sum, 0);
		console.log(l.reduce(sum, 0), s, l.reduce(sum, 0.5), i.reduce(add, 0), names.map(find).map(flip).join(), names.map(find).filter(v => v !== null).length, names.map(find)[1] === 5);
	`,
	files: { 'lib.js': `
		/** @param {number} a @param {1 | 2} v */
		export const sum = (a, v) => a + v / 4;
		/** @param {number} a @param {number} v */
		export const add = (a, v) => a + v / 4;
		/** @param {string} s @returns {1 | 5 | null} */
		export const find = s => s === 'a' ? 1 : s === 'b' ? 5 : null;
		/** @param {1 | 5 | null} v */
		export const flip = v => v === null ? 'none' : 'n' + v;
	` },
}, ['0.75 0.75 1.25 0.75 n1,n5,none 2 true'], () => {}));

test('typed code reads copied records, classes and iterators of a script', t => compareTyped(t, {
	source: `
		import { row, level, Led } from './lib.js'; const last = <T>(l: T[]): T => l[l.length - 1]!, show = (r: { v: 1 | 5 }) => r.v; const copy = { ...row }, more = { ...row, n: 'x' }; const led = new Led().flip().flip().flip();
		console.log(copy.v === 5, more.v / 2.0, more.n, last([level(), 1]) === 1, last([led.on, led.state]), show({ v: level() })); console.log(led.on + 1, Led.level === 5, [...led].join(), led.state === 1); let t = 0.0; for (const h of led) t += h / 2.0; console.log(t);
	`,
	files: { 'lib.js': `
		/** @type {{ v: 1 | 5, n: string }} */
		export const row = { v: 5, n: 'r' };
		/** @returns {1 | 5} */
		export const level = () => 5;
		export class Led {
			constructor() {
				/** @type {0 | 1} */
				this.on = 0;
				/** @type {(0 | 1)[]} */
				this.hist = [];
			}
			/** @type {1 | 5} */
			static level = 5;
			/** @returns {0 | 1} */
			get state() { return this.on; }
			flip() { this.on = this.on === 1 ? 0 : 1; this.hist.push(this.on); return this; }
			/** @returns {Generator<0 | 1>} */
			*[Symbol.iterator]() { for (const h of this.hist) yield h; }
		}
	` },
}, ['true 2.5 x true 1 5', '2 true 1,0,1 true', '1'], () => {}));

test('a script hands its fixed numbers to its own functions and copies', t => compareTyped(t, {
	source: `
		import { total, half, lengths, sets, joined, waited } from './lib.js';
		console.log(total(), await half(), lengths(), sets(), joined()); await waited();
	`,
	files: { 'lib.js': `
		/** @type {{ id: 1 | 5 }[]} */
		const rows = [{ id: 5 }, { id: 1 }];
		/** @type {(1 | 5 | null)[]} */
		const list = [1, null, 5];
		/** @type {Map<string, 1 | 5>} */
		const levels = new Map([['a', 1]]);
		/** @param {1 | 5} n */
		const share = n => n / 2;
		/** @param {string} s @returns {1 | 5} */
		const size = s => s.length > 1 ? 5 : 1;
		/** @returns {Promise<1 | 5>} */
		const load = async () => 5;
		export const total = () => { let sum = 0; rows.map(r => r.id).forEach(v => { sum += share(v); }); return sum + rows.map(r => r.id).map(share)[0]; };
		export const half = async () => (await Promise.resolve('ab').then(w => size(w)).then(share)) + 1;
		export const lengths = () => ['a', 'bb'].map(w => size(w)).map(share).join();
		export const sets = () => { const all = new Set(list), more = new Set([...rows.map(r => r.id), size('a')]); all.add(5); return all.size + ' ' + all.has(null) + ' ' + [...more].map(v => v / 2).join(); };
		export const joined = () => [...new Map([...levels, ['b', size('ab')]]).values()].map(v => v / 2).join();
		export const waited = async () => { const all = await Promise.all([Promise.resolve('ab').then(size), load(), Promise.resolve('a').then(w => size(w))]); all.forEach(v => console.log(v / 2)); console.log(all.map(share).join(), all.reduce((t, v) => t + v / 2, 0)); };
	` },
}, ['5.5 3.5 0.5,2.5 3 true 2.5,0.5 0.5,2.5', '2.5', '2.5', '0.5', '2.5,2.5,0.5 5.5'], () => {}));

test('an inline callback gives a generic helper the number of a script in its shown type', t => compareTyped(t, {
	source: `
		import { level, other, show, make } from './lib.js'; const lazy = <T>(get: () => T) => () => get(), hold = <T>(get: () => T) => ({ v: get() });
		const memo = <K, V>(get: (key: K) => V) => { const known = new Map<K, V>(); return (key: K): V => { const old = known.get(key); if (old !== undefined) return old; const v = get(key); known.set(key, v); return v; }; };
		const later = lazy(() => level()), next = memo((v: 1 | 2) => other(v)), list: (1 | 2)[] = [1, 2]; console.log(later() + 1, hold(() => level()).v === 5, next(1) === 2, next(1) + next(2)); list.forEach(show); console.log(list.map(make).map(r => r.half + r.id).join());
	`,
	files: { 'lib.js': `
		/** @returns {1 | 5} */
		export const level = () => 5;
		/** @param {1 | 2} v @returns {1 | 2} */
		export const other = v => v === 1 ? 2 : 1;
		/** @param {1 | 2} [v] */
		export const show = v => { console.log(v ?? 'none'); };
		/** @param {1 | 2} v */
		export const make = v => ({ id: v, half: v / 4 });
	` },
}, ['6 true true 3', '1', '2', '1.25,2.5'], () => {}));

test('a script calls a TypeScript callback with the numbers of its comment', t => compareTyped(t, {
	source: `
		import { Led, each, sum, start, wait } from './lib.js'; type M = 1 | 5;
		const led = new Led(), seen: (0 | 1)[] = []; let last: 0 | 1 = 0; const off = led.watch(v => { seen.push(v); last = v; }); led.toggle().toggle().toggle(); off(); led.toggle(); console.log(seen.join(), last + 1);
		const show = (m: M) => { console.log(m === 5, m + 1); }, half = (m: M): 0.5 | 2 => m === 5 ? 2 : 0.5, name = (m: M, n: string) => { console.log(m + 1, n); }; class Total { n: i32 = 0; run() { each(m => { this.n += m; }); return this.n; } }
		each(show); each((m: M) => { switch (m) { case 1: console.log('one'); break; case 5: console.log('five'); } }); console.log(sum(half), sum(m => m === 5 ? 2 : 0.5), new Total().run());
		start({ onLevel: (v, n) => { console.log(v === 5, n); }, onEnd: v => { console.log(v === null ? 'end' : v + 1); } }); start({ onLevel: name }, [{ onLevel: v => { console.log('more', v + 1); } }]); console.log(led.forget(show), await wait(async () => 5));
	`,
	files: { 'lib.js': `
		const kept = { v: 0 };
		export class Led {
			constructor() {
				/** @type {0 | 1} */
				this.on = 0;
				/** @type {((v: 0 | 1) => void)[]} */
				this.subs = [];
			}
			/** @param {(v: 0 | 1) => void} f */
			watch(f) { this.subs.push(f); return () => { this.subs = this.subs.filter(g => g !== f); }; }
			/** @param {(v: 1 | 5) => void} f */
			forget(f) { const list = [f]; return list.includes(f); }
			toggle() { this.on = this.on === 1 ? 0 : 1; for (const f of this.subs) f(this.on); return this; }
		}
		/** @param {(mode: 1 | 5) => void} use */
		export const each = use => { use(1); use(5); };
		/** @param {(mode: 1 | 5) => 0.5 | 2} use */
		export const sum = use => { kept.v = use(1); return kept.v + use(5) / 2; };
		/** @typedef {{ onLevel: (v: 1 | 5, name: string) => void, onEnd?: (v: 0 | 1 | null) => void }} Handlers */
		/** @param {Handlers} o @param {Handlers[]} [more] */
		export const start = (o, more = []) => { o.onLevel(5, 'a'); o.onEnd?.(null); o.onEnd?.(1); for (const m of more) m.onLevel(1, 'm'); };
		/** @param {() => Promise<1 | 5>} load */
		export const wait = async load => { kept.v = await load(); return kept.v / 2; };
	` },
}, ['1,0,1 2', 'false 2', 'true 6', 'one', 'five', '1.5 1.5 6', 'true a', 'end', '2', '6 a', 'more 2', 'true 2.5'], () => {}));

test('a script hands a callback to lists, Sets, Maps, Promises and other functions', t => compareTyped(t, {
	source: `
		import { Bus, all, each, eachOf, fold, half, later, over, pass, pick, use } from './lib.js'; type Z = 0 | 2;
		const turn = (n: Z): Z => { console.log(n + 1, n === 2); return n === 2 ? 0 : 2; }, set = new Set<Z>([0, 2]), map = new Map<string, Z>([['a', 2]]);
		const run = async (f: (n: Z) => Z) => { console.log(all([0, 2], f), over([0, 2], f).join(), use(f), pass(f)); each(set, f); console.log(await later(f), await half(f)); };
		await run(turn); await run(n => n); console.log(all([0, 2], turn), use(turn), pass(n => n), await later(turn));
		eachOf(map, (n, k) => { console.log(k, n + 1); }); console.log(pick([0, 2, 2], n => n === 2), fold([0, 2], (a, b) => a > b ? a : b));
		const bus = new Bus(), show = (n: Z) => { console.log('show', n + 1); }; bus.on(show); bus.on(n => { console.log('bus', n + 2); }); bus.fire(2); console.log(bus.off(show)); bus.fire(0); bus.onEnd = n => { console.log('end', n + 1); }; bus.fire(2);
	`,
	files: { 'lib.js': `
		/** @typedef {(n: 0 | 2) => 0 | 2} Turn */
		/** @param {(0 | 2)[]} l @param {Turn} f */
		export const all = (l, f) => l.map(f).map(v => v / 4).join();
		/** @param {(0 | 2)[]} l @param {Turn} f @returns {(0 | 2)[]} */
		export const over = (l, f) => l.map(f);
		/** @param {Set<0 | 2>} s @param {Turn} f */
		export const each = (s, f) => { s.forEach(f); };
		/** @param {Map<string, 0 | 2>} m @param {(n: 0 | 2, k: string) => void} f */
		export const eachOf = (m, f) => { m.forEach(f); };
		/** @param {Turn} [f] */
		export const use = f => f ? f(2) / 4 + f(0) / 4 : 0;
		/** @param {Turn} f */
		export const pass = f => { const g = () => use(f); return g(); };
		/** @returns {Promise<0 | 2>} */
		const load = async () => 2;
		/** @param {Turn} f */
		export const later = f => load().then(f).then(v => v / 4);
		/** @param {Turn} f */
		export const half = async f => { const v = await load().then(f); return v / 4; };
		/** @param {(0 | 2)[]} l @param {(n: 0 | 2) => boolean} f */
		export const pick = (l, f) => [l.filter(f).length, l.findIndex(f), l.some(f) ? 1 : 0, l.every(f) ? 1 : 0].join();
		/** @param {(0 | 2)[]} l @param {(a: 0 | 2, b: 0 | 2) => 0 | 2} f */
		export const fold = (l, f) => l.reduce(f) / 4;
		export class Bus {
			constructor() {
				/** @type {((n: 0 | 2) => void)[]} */
				this.subs = [];
				/** @type {((n: 0 | 2) => void) | null} */
				this.onEnd = null;
			}
			/** @param {(n: 0 | 2) => void} f */
			on(f) { this.subs.push(f); }
			/** @param {(n: 0 | 2) => void} f */
			off(f) { this.subs = this.subs.filter(g => g !== f); return this.subs.length; }
			/** @param {0 | 2} n */
			fire(n) { this.subs.forEach(f => f(n)); if (this.onEnd) this.onEnd(n); }
		}
	` },
}, ['1 false', '3 true', '1 false', '3 true', '3 true', '1 false', '3 true', '1 false', '0.5,0 2,0 0.5 0.5', '1 false', '3 true', '3 true', '3 true', '0 0', '0,0.5 0,2 0.5 0.5', '0.5 0.5', '1 false', '3 true', '3 true', '1 false', '3 true', '0.5,0 0.5 0.5 0', 'a 3', '2,1,1,0 0.5', 'show 3', 'bus 4', '1', 'bus 2', 'bus 4', 'end 3'], () => {}));

test('a stored callback of the other language works and stays the same function', t => compareTyped(t, {
	source: `
		import { fire, fold, make, off, on, other, start, tap } from './lib.js'; import type { F } from './util.ts';
		const show: F = n => { console.log('show', n / 4.0); }, add = (f: F): boolean => on(f); console.log(add(show), on(n => { console.log('own', n + 1); }), on(make())); fire(2); console.log(off(show)); fire(0);
		class Lamp { on: 0 | 2 = 0; constructor(readonly f: F | null) {} set(n: 0 | 2): void { this.on = n; if (this.f) this.f(n); } }
		const lamp = new Lamp(make()); lamp.set(2); on(n => { lamp.set(n); }); fire(2); console.log(lamp.on === 2);
		const o = { on: (n: 0 | 2): void => { console.log('record', n === 2); }, end: (n: 0 | 2): 0 | 2 => n === 2 ? 0 : 2 }; console.log(start(o), start({ on: show }), start({ on: show, end: null }));
		const max = (a: 0 | 2, b: 0 | 2): 0 | 2 => a > b ? a : b, x: 0 | 2 = tap<0 | 2>(2, v => { console.log('tap', v + 1); }); console.log(fold(max), x + 1, tap(0.5, v => { console.log(v * 3.0); }));
		const list: F[] = [make(), show]; for (const f of list) f(2); other();
	`,
	files: {
		'util.ts': `
			export type F = (n: 0 | 2) => void;
			export class Button { private f: F | null = null; press(f: F): void { this.f = f; } fire(n: 0 | 2): void { if (this.f) this.f(n); } get last(): F | null { return this.f; } }
			export const twice = (f: (n: 0 | 2) => 0 | 2): ((n: 0 | 2) => 0 | 2) => n => f(f(n));
			export function wrap<T>(get: () => T): { v: T } { return { v: get() }; }
		`,
		'lib.js': `
			import { Button, twice, wrap } from './util.js';
			/** @type {((n: 0 | 2) => void)[]} */
			let subs = [];
			/** @param {(n: 0 | 2) => void} f */
			export const on = f => { subs.push(f); return subs.includes(f); };
			/** @param {(n: 0 | 2) => void} f */
			export const off = f => { subs = subs.filter(g => g !== f); return subs.length; };
			/** @param {0 | 2} n */
			export const fire = n => { for (const f of subs) f(n); };
			/** @param {{ on: (n: 0 | 2) => void, end?: ((n: 0 | 2) => 0 | 2) | null }} o */
			export const start = o => { o.on(2); return (o.end?.(2) ?? 5) / 4; };
			/** @returns {(n: 0 | 2) => void} */
			export const make = () => n => { console.log('made', n / 4); };
			/** @param {(a: 0 | 2, b: 0 | 2) => 0 | 2} f */
			export const fold = f => {
				/** @type {(0 | 2)[]} */
				const l = [0, 2, 2];
				return l.reduce(f) / 4;
			};
			/** @template T @param {T} v @param {(v: T) => void} f @returns {T} */
			export const tap = (v, f) => { f(v); return v; };
			/** @returns {0 | 2} */
			const level = () => 2;
			export const other = () => {
				const b = new Button();
				/** @param {0 | 2} n */
				const show = n => { console.log('press', n / 4); };
				const turned = twice(n => n === 2 ? 0 : 2); b.press(show); b.fire(2); console.log(b.last === show, turned(2) / 4, wrap(level).v / 4, wrap(() => 0.5).v);
			};
		`,
	},
}, ['true true true', 'show 0.5', 'own 3', 'made 0.5', '2', 'own 1', 'made 0', 'made 0.5', 'own 3', 'made 0.5', 'made 0.5', 'true', 'record true', 'show 0.5', 'show 0.5', '0 1.25 1.25', 'tap 3', '1.5', '0.5 3 0.5', 'made 0.5', 'show 0.5', 'press 0.5', 'true 0.5 0.5 0.5'], () => {}));

test('a script keeps the result of a callback, a fallback and a decimal', t => compareTyped(t, {
	source: `
		import { run } from './lib.js'; console.log(await run());
	`,
	files: {
		'util.ts': `
			export class Cache<K, V> { private m = new Map<K, V>(); get(k: K, make: () => V): V { const h = this.m.get(k); if (h !== undefined) return h; const v = make(); this.m.set(k, v); return v; } }
			export function join<T>(a: T[], b: T[]): T[] { return [...a, ...b]; }
			export function memo<K, V>(get: (k: K) => V): (k: K) => V { const m = new Map<K, V>(); return k => { const h = m.get(k); if (h !== undefined) return h; const v = get(k); m.set(k, v); return v; }; }
		`,
		'lib.js': `
			import { Cache, join, memo } from './util.js';
			/** @type {Cache<string, 1 | 5>} */
			const cache = new Cache();
			/** @type {(1 | 5)[]} */
			const list = [1, 5];
			/** @param {boolean} ok @returns {Promise<1 | 5>} */
			const load = async ok => { if (!ok) throw new Error('x'); return 5; };
			const low = () => 0.5;
			/** @returns {Promise<0.1 | 0.25>} */
			const rate = async () => 0.1;
			/** @type {Set<0.1 | 0.25>} */
			const rates = new Set([0.1]);
			/** @returns {Promise<number>} */
			const plain = () => load(true);
			/** @param {1 | 5} n @returns {1 | 5} */
			const flip = n => n === 5 ? 1 : 5;
			const slow = memo(flip);
			export const run = async () => {
				console.log(cache.get('a', () => 5) / 2, cache.get('a', () => 1) / 2, join(list, list).map(v => v / 2).join(), slow(5) / 2);
				console.log(await load(false).catch(low), await load(false).catch(() => 0.5), await load(true).catch(low) / 2, await plain() / 2);
				console.log(await rate() === 0.1, await rate().then(v => v * 10), rates.has(0.1), [...rates].join());
				switch (await rate()) { case 0.1: return 'slow'; case 0.25: return 'fast'; }
			};
		`,
	},
}, ['2.5 2.5 0.5,2.5,0.5,2.5 0.5', '0.5 0.5 2.5 2.5', 'true 1 true 0.1', 'slow'], () => {}));

test('a script reads the list, Set or Map that a generic helper makes for it', t => compareTyped(t, {
	source: `import { run } from './use.js'; run();`,
	files: {
		'lib.ts': `export const listOf = <T>(v: T): T[] => [v]; export const setOf = <T>(v: T): Set<T> => new Set([v]); export const mapOf = <T>(v: T): Map<string, T> => new Map([['k', v]]); export const pack = <T>(v: T): { v: T } => ({ v }); export const same = <T>(v: T): T => v;`,
		'use.js': `
			import { listOf, setOf, mapOf, pack, same } from './lib.js';
			/** @returns {0.5 | 5 | null} */
			const share = () => 0.5;
			/** @returns {1 | 5} */
			const level = () => 5;
			export const run = () => {
				const levels = mapOf(level()); levels.set('x', 1); console.log(listOf(share())[0], [...setOf(share())].join(), pack(level()).v / 2, same(level()) / 2, listOf(level()).map(v => v / 2).join(), setOf(level()).has(5));
				setOf(level()).forEach(v => console.log(v / 2)); listOf(level() / 2).forEach(v => console.log(v)); console.log([...levels.values()].map(v => v / 2).join(), levels.get('k') === 5);
			};
		`,
	},
}, ['0.5 0.5 2.5 2.5 2.5 true', '2.5', '2.5', '2.5,0.5 true'], () => {}));

test('a script joins Promises of fixed numbers and of other numbers', t => compareTyped(t, {
	source: `
		import { load, run } from './lib.js'; console.log(await run());
		const levels = await Promise.all([load(true), load(true)]); let total = 0.0; for (const v of levels) total += v / 4.0; console.log(total, levels.map(v => v / 4.0).join(), levels[0] === 5);
	`,
	files: {
		'lib.js': `
			/** @param {boolean} ok @returns {Promise<1 | 5>} */
			export const load = async ok => { if (!ok) throw new Error('x'); return 5; };
			/** @returns {Promise<number>} */
			const temp = async () => 21.5;
			/** @returns {Promise<0.1 | 0.25>} */
			const rate = async () => 0.1;
			/** @returns {Promise<number>} */
			const get = () => load(true);
			/** @param {boolean} on */
			const pick = on => on ? load(true) : temp();
			export const run = async () => {
				console.log((await Promise.all([get(), get()])).map(v => v / 2).join(), (await Promise.all([load(true), temp()])).map(v => v / 2).join());
				console.log((await Promise.all(['a', 'b'].map(() => get()))).reduce((a, b) => a + b / 2, 0), await pick(true) / 2, await pick(false) / 2);
				/** @type {Promise<number>[]} */
				const waiting = [load(true), temp()];
				let sum = 0; for (const item of waiting) sum += await item / 2;
				/** @type {Map<string, Promise<number>>} */
				const named = new Map([['a', load(true)]]);
				console.log(sum, (await named.get('a') ?? 0) / 2, (await Promise.all([load(true), 1])).map(v => v / 4).join());
				console.log((await Promise.all([load(true), load(false).catch(() => 1)])).map(v => v / 2).join());
				const [a, b] = await Promise.all([load(true), load(false).catch(() => 1)]); console.log(a / 2, b / 2);
				for (const step of await Promise.allSettled([rate(), get()])) if (step.status === 'fulfilled') console.log(step.value * 3);
				const rates = await Promise.all([rate(), rate()]);
				console.log(rates[0] * 3, rates[0] === 0.1, rates.map(v => v * 3).join(), rates.reduce((x, y) => x + y, 0), rates.includes(0.1));
				console.log(await Promise.all([rate(), rate()]).then(l => l[0] * 3), await Promise.all([rate(), rate()]).then(([x, y]) => x * 3 + y));
				return rates.length;
			};
		`,
	},
}, ['2.5,2.5 2.5,10.75', '5 2.5 10.75', '13.25 2.5 1.25,0.25', '2.5,0.5', '2.5 0.5', '0.30000000000000004', '15', '0.30000000000000004 true 0.30000000000000004,0.30000000000000004 0.2 true', '0.30000000000000004 0.4', '2', '2.5 1.25,1.25 true'], () => {}));

test('a script passes new lists of fixed numbers to its own functions', t => compareTyped(t, {
	source: `
		import { ids, run } from './lib.js'; await run();
		const list = ids(); let sum = 0.0; for (const v of list) sum += v / 4.0; const [a, ...others] = list; console.log(sum, a, others.join(), list.find(v => v === 5), list.at(0), list.indexOf(5), list.reduce((x, y) => x + y, 0.0));
	`,
	files: {
		'lib.js': `
			/** @type {{ id: 1 | 5, name: string }[]} */
			const rows = [{ id: 1, name: 'a' }, { id: 5, name: 'b' }];
			/** @returns {1 | 5} */
			const level = () => 5;
			/** @param {(1 | 5)[]} l */
			const each = l => { let text = ''; for (const v of l) text += v / 2 + (v === 5 ? '! ' : ' '); console.log(text, l.includes(5), l.indexOf(5)); };
			/** @param {readonly (1 | 5)[]} l */
			const read = l => { console.log(l.map(v => v / 2).join(), l.length); };
			/** @param {Iterable<1 | 5>} l */
			const iterate = l => { for (const v of l) console.log(v / 2, v === 5); };
			/** @param {...(1 | 5)} l */
			const rest = (...l) => { console.log(l.map(v => v / 2).join(), l[0] === 1); };
			export const ids = () => rows.map(r => r.id);
			export const run = async () => {
				const own = rows.map(r => r.id); each(own); read(own); iterate(own); rest(...own); rest(rows[0].id, level());
				each(['a'].map(() => level())); each(['a', 'b'].map(n => n === 'a' ? 1 : 5)); each([rows[0].id]);
				/** @type {Map<string, (1 | 5)[]>} */
				const lists = new Map(); lists.set('a', rows.map(r => r.id)); each(lists.get('a') ?? []);
				const o = { ids: rows.map(r => r.id) }; each(o.ids); each(await Promise.all(rows.map(async r => r.id)));
				own.push(1); own[0] = 5; each(own); each([...own, level()]); each(own.filter(v => v === 5)); each(ids().concat(own));
				const { length, 0: first } = own, [head = 1, ...tail] = own; console.log(length, first / 2, head / 2, tail.map(v => v / 2).join(), (own.at(-1) ?? 5) / 2, (own.pop() ?? 5) / 2);
			};
		`,
	},
}, ['0.5 2.5!  true 1', '0.5,2.5 2', '0.5 false', '2.5 true', '0.5,2.5 true', '0.5,2.5 true', '2.5!  true 0', '0.5 2.5!  true 1', '0.5  false -1', '0.5 2.5!  true 1', '0.5 2.5!  true 1', '0.5 2.5!  true 1', '2.5! 2.5! 0.5  true 0', '2.5! 2.5! 0.5 2.5!  true 0', '2.5! 2.5!  true 0', '0.5 2.5! 2.5! 2.5! 0.5  true 1', '3 2.5 2.5 2.5,0.5 0.5 0.5', '1.5 1 5 5 1 1 6'], () => {}));

test('a script keeps the decimals of both languages exact', t => compareTyped(t, {
	source: `
		import { rates, run, show, tenth } from './lib.js'; import type { Rate } from './dev.ts'; run();
		const r: Rate = tenth(), list: Rate[] = [0.1, 0.25]; console.log(show(0.1), show(r), r === 0.1, list.map(show).join()); for (const v of list) console.log(show(v)); for (const v of rates()) console.log(v === 0.1, show(v));
	`,
	files: {
		'dev.ts': `
			export type Rate = 0.1 | 0.25;
			export interface Card { rate: Rate; list: Rate[]; last: Rate | null; }
			export const card = (): Card => ({ rate: 0.1, list: [0.1, 0.25], last: 0.1 });
			export const give = (): Rate => 0.1;
			export const take = (r: Rate): boolean => r === 0.1;
			export const call = (f: (r: Rate) => string): string => f(0.1) + f(0.25);
			export class Store { rate: Rate = 0.1; get now(): Rate { return this.rate; } read(): Rate { return this.rate; } }
		`,
		'lib.js': `
			import { Store, call, card, give, take } from './dev.js';
			/** @param {0.1 | 0.25} r */
			export const show = r => r === 0.1 ? 'a' : r === 0.25 ? 'b' : 'wrong';
			/** @returns {0.1 | 0.25} */
			export const tenth = () => 0.1;
			/** @returns {Generator<0.1 | 0.25, void, undefined>} */
			export function* rates() { yield 0.1; yield 0.25; }
			/** @type {Set<0.1 | 0.25>} */
			const seen = new Set([tenth()]);
			export const run = () => {
				const o = card(), s = new Store();
				console.log(o.rate === 0.1, show(o.rate), o.list[0] === 0.1, show(o.list[0]), o.last === 0.1, o.rate * 3);
				console.log(s.rate === 0.1, s.now === 0.1, s.read() === 0.1, give() === 0.1, take(tenth()), call(show));
				s.rate = tenth(); console.log(s.rate === 0.1, o.list.map(show).join());
				const list = [tenth(), tenth()], map = new Map([['a', tenth()]]), pair = [tenth(), 'a'];
				console.log(list[0] === 0.1, list.map(v => v * 3).join(), list.includes(0.1), map.get('a') === 0.1, pair[0] === 0.1, ['a'].map(tenth)[0] * 3);
				console.log(seen.has(0.1), [...seen][0] * 3, new Set([...seen, 0.1]).size); seen.forEach(v => { console.log(v * 3); });
				const steps = rates(), first = steps.next(); if (!first.done) console.log(first.value * 3, first.value === 0.1); for (const v of rates()) console.log(v * 3);
			};
		`,
	},
}, ['true a true a true 0.30000000000000004', 'true true true true true ab', 'true a,b', 'true 0.30000000000000004,0.30000000000000004 true true true 0.30000000000000004', 'true 0.30000000000000004 1', '0.30000000000000004', '0.30000000000000004 true', '0.30000000000000004', '0.75', 'a a true a,b', 'a', 'b', 'true a', 'false b'], () => {}));

test('typed code adds the numbers in a list of a script', t => compareTyped(t, {
	source: `
		import { fixed, ids, later, temps } from './lib.js';
		let a = 0.0, b = 0.0, c = 0.0, d = 0.0, best = 0.0; for (const v of ids()) a += v / 4.0; const list = temps(); for (let i = 0; i < list.length; i++) b += list[i];
		ids().forEach(v => { c += v; }); for (const v of await later()) d += v; for (const v of fixed) d += v; for (const v of temps()) if (v > best) best = v; console.log(a, b, c, d, best);
	`,
	files: {
		'lib.js': `
			/** @type {{ id: 1 | 5 }[]} */
			const rows = [{ id: 1 }, { id: 5 }];
			export const ids = () => rows.map(r => r.id);
			/** @returns {number[]} */
			export const temps = () => [20.5, 21];
			/** @returns {Promise<number[]>} */
			export const later = async () => [1, 5.5];
			export const fixed = [2, 4];
		`,
	},
}, ['1.5 41.5 6 12.5 21'], () => {}));

test('typed code joins the Promises and handlers of a script', t => compareTyped(t, {
	source: `
		import { load, temperature, half, low, double } from './lib.js';
		const list = [temperature(), half(), load(true)];
		for (const item of list) console.log((await item) / 2.0);
		const all = await Promise.all([temperature(), half(), load(true)]);
		console.log(all[0] + all[1] + all[2], (await Promise.race([half(), load(true)])) * 3.0);
		console.log((await load(false).catch(() => 0.5)) * 3.0, (await load(false).catch(low)) * 3.0, (await load(true).catch(low)) * 3.0);
		console.log(await load(true).then(double), await temperature().then(double), await half().then(double));
		const on = list.length > 2;
		console.log((await (on ? load(true) : temperature())) / 4.0, (await (on ? half() : load(true))) / 4.0);
		const own = async (): Promise<i32> => 4;
		console.log((await Promise.race([own(), half()])) / 8.0, (await load(true).then(v => v / 2.0, () => 7)));
	`,
	files: {
		'lib.js': `
			/** @param {boolean} ok @returns {Promise<1 | 5>} */
			export const load = async ok => { if (!ok) throw new Error('x'); return 5; };
			/** @returns {Promise<number>} */
			export const temperature = async () => 21.5;
			/** @returns {Promise<0.5 | 2.5>} */
			export const half = async () => 2.5;
			export const low = () => 0.5;
			/** @param {number} v */
			export const double = v => v * 2 + 0.25;
		`,
	},
}, ['10.75', '1.25', '2.5', '29 7.5', '1.5 1.5 15', '10.25 43.25 5.25', '1.25 0.625', '0.5 2.5'], () => {}));

test('a script gives Promises and new records to the helpers of a typed module', t => compareTyped(t, {
	source: `
		import { run } from './lib.js';
		await run();
	`,
	files: {
		'device.ts': `
			export const id = <T,>(v: T): T => v;
			export const apply = <T, R>(v: T, use: (v: T) => R): R => use(v);
			export const listOf = <T,>(v: T): T[] => [v, v];
			export type Event = { kind: 'set'; level: 1 | 5 } | { kind: 'clear' };
			export const send = (event: Event): string => event.kind === 'set' ? 'set ' + (event.level + 1) : 'clear';
			export const count = (events: Event[]): i32 => { let n: i32 = 0; for (const event of events) if (event.kind === 'set') n += event.level; return n; };
			export const first = (levels: Record<string, 1 | 5>): i32 => levels.a + 1;
		`,
		'lib.js': `
			import { id, apply, listOf, send, count, first } from './device.js';
			/** @returns {Promise<1 | 5>} */
			const load = async () => 5;
			export const run = async () => {
				console.log((await id(load())) / 2, (await apply(load(), p => p)) / 2, (await listOf(load())[1]) / 2);
				for (const item of new Set([load(), load()])) console.log((await item) / 2);
				console.log(send({ kind: 'set', level: 5 }), send({ kind: 'clear' }), first({ a: 5 }));
				console.log(count([{ kind: 'set', level: 5 }, { kind: 'clear' }, { kind: 'set', level: 1 }]));
			};
		`,
	},
}, ['2.5 2.5 2.5', '2.5', '2.5', 'set 6 clear 6', '6'], () => {}));

test('a nested list of a script has the storage of its comment', t => compareTyped(t, {
	source: `
		import { mask, shifted, later, kept, bits } from './lib.js';
		const rows: f64[][] = [[1, 2], [3, 0]];
		console.log(mask(rows)[0][1] / 2.0, shifted(rows)[0].join(), (await later([1, 2]))[1] / 2.0, kept(rows)[1][0] / 2.0, bits(rows)[0][1] + 1);
		let sum: f64 = 0;
		for (const row of mask(rows)) for (const v of row) sum += v / 4.0;
		console.log(sum);
	`,
	files: {
		'lib.js': `
			/** @param {number[][]} rows @returns {number[][]} */
			export const mask = rows => rows.map(row => row.map(v => v > 1 ? 1 : 0));
			/** @param {number[][]} rows @returns {number[][]} */
			export const shifted = rows => { const made = rows.map(row => row.map(v => v > 1 ? 1 : 0)); made[0][0] += 0.5; return made; };
			/** @param {number[]} row @returns {Promise<number[]>} */
			export const later = row => Promise.resolve(row).then(r => r.map(v => v > 1 ? 1 : 0));
			/** @param {number[][]} rows @returns {number[][]} */
			export const kept = rows => rows.map(row => row.map(v => v > 1 ? 1 : 0).filter(v => v > 0));
			/** @param {number[][]} rows @returns {(0 | 1)[][]} */
			export const bits = rows => rows.map(row => row.map(v => v > 1 ? 1 : 0));
		`,
	},
}, ['0.5 0.5,1 0.5 0.5 2', '0.5'], () => {}));

test('a number of a script record goes into new lists, records and swaps', t => compareTyped(t, {
	source: `
		import { wrapped, own, mixed } from './lib.js';
		const a = wrapped(), b = own();
		const list = [a.v, 1], record = { a: a.v, b: b.v };
		console.log(list[0] + 1, record.a + record.b, [a.v, b.v].map(v => v + 1).join(), [1, 2].map(() => a.v).join());
		const read = () => a.v, held = new Map([['a', a.v], ['b', b.v]]);
		console.log([read(), 1].join(), held.get('a')! + held.get('b')!);
		[a.v, b.v] = [b.v, a.v];
		console.log(a.v + 1, b.v + 1, mixed(a, b).join(), mixed(b, a).join());
	`,
	files: {
		'device.ts': `
			export const wrap = <T,>(v: T): { v: T } => ({ v });
		`,
		'lib.js': `
			import { wrap } from './device.js';
			/** @returns {1 | 5} */
			const level = () => 5;
			/** @returns {{ v: 1 | 5 }} */
			export const wrapped = () => wrap(level());
			/** @returns {{ v: 1 | 5 }} */
			export const own = () => ({ v: 1 });
			/** @param {{ v: 1 | 5 }} a @param {{ v: 1 | 5 }} b */
			export const mixed = (a, b) => {
				const list = [a.v, 1, b.v], record = { a: a.v, b: b.v, c: [a.v] };
				[a.v, b.v] = [b.v, a.v];
				return [list[0], list[2], record.a, record.b, record.c[0], a.v, b.v].map(v => v / 2);
			};
		`,
	},
}, ['6 6 6,2 5,5', '5,1 6', '2 6 0.5,2.5,0.5,2.5,0.5,2.5,0.5 0.5,2.5,0.5,2.5,0.5,2.5,0.5'], () => {}));

test('a script keeps its fixed numbers behind map() and await', t => compareTyped(t, {
	source: `
		import { run } from './lib.js';
		await run();
	`,
	files: {
		'lib.js': `
			/** @returns {Promise<1 | 5>} */
			const load = async () => 5;
			/** @type {{ id: 1 | 5, name: string }[]} */
			const rows = [{ id: 1, name: 'a' }, { id: 5, name: 'b' }];
			/** @param {1 | 5} v */
			const isHigh = v => v === 5;
			/** @param {{ m: 1 | 5, n: string }} item */
			const draw = ({ m, n }) => m / 2 + n;
			export class Source {
				/** @returns {(1 | 5)[]} */
				all() { return [5]; }
			}
			export class Table extends Source {
				/** @override */
				all() { return rows.map(row => row.id); }
			}
			export const run = async () => {
				const ids = rows.map(row => row.id), m = await load().then(v => v);
				console.log(ids.filter(isHigh).length, ids.find(isHigh) === 5, draw({ m, n: 'x' }));
				console.log(new Table().all().map(v => v / 2).join(), new Source().all()[0] / 2);
			};
		`,
	},
}, ['1 true 2.5x', '0.5,2.5 2.5'], () => {}));

test('a script still reports an argument that its comment forbids', () => {
	const lib = body => ({ fileName: 'main.ts', files: { 'lib.js': `/** @param {1 | 5} n */\nconst show = n => n / 2;\n/** @type {{ id: 1 | 5 }[]} */\nconst rows = [{ id: 5 }];\nexport const f = () => ${body};` } });
	for (const body of ['show(7)', 'rows.map(r => r.id + 1).map(show)', "['a'].map(show)", 'rows.map(r => r.id).map(show).map(show)'])
		assert.throws(() => compileSource("import { f } from './lib.js'; console.log(f());", lib(body)), /is not assignable to parameter of type/, body);
	compileSource("import { f } from './lib.js'; console.log(f());", lib('rows.map(r => r.id).map(show)[0]'));
});
