// SilicTS programs with fixed numbers in many forms. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';

test('a script and typed code share decimals that an f32 cannot hold', t => compareAll(t, [
	['a script fills a typed list', { main: `import { run } from './lib.js'; import { show } from './dev.js'; run(); console.log(show());`, dev: `export const m: (0.1 | 0.7)[] = []; export const show = (): string => { let s = ''; for (const v of m) s += (v === 0.1 ? 'a' : 'b'); return s; };`, lib: `import { m } from './dev.js'; export const run = () => { m.push(0.1); };` }, 'a'],
	['a script passes a new list', { main: `import { run } from './lib.js'; console.log(run());`, dev: `export const total = (l: readonly (0.1 | 0.7)[]): i32 => { let n = 0; for (const v of l) if (v === 0.7) n++; return n; };`, lib: `import { total } from './dev.js'; export const run = () => total([0.1, 0.7, 0.7]);` }, '2'],
	['a script reads its keys back from a typed Map', { main: `import { all } from './lib.js'; console.log(all());`, dev: `export const names = new Map<0.1 | 0.7, string>([[0.1, 'low'], [0.7, 'high']]);`, lib: `import { names } from './dev.js'; export const all = () => { let s = ''; for (const k of names.keys()) s += names.get(k) + ';'; return s; };` }, 'low;high;'],
	['a script searches a typed list for its own elements', { main: `import { uniq, pos } from './lib.js'; console.log(uniq(), pos());`, dev: `export const rates: (0.1 | 0.7)[] = [0.1, 0.7];`, lib: `import { rates } from './dev.js'; export const uniq = () => rates.filter((v, i) => rates.indexOf(v) === i).length; export const pos = () => { const cur = rates[1]; return rates.indexOf(cur) + ' ' + rates.includes(cur); };` }, '2 1 true'],
	['a field of a typed record is the key of a typed Map', { main: `import { t } from './lib.js'; console.log(t());`, dev: `export const rows: { r: 0.1 | 0.7 }[] = [{ r: 0.7 }]; export const names = new Map<0.1 | 0.7, string>([[0.1, 'low'], [0.7, 'high']]);`, lib: `import { rows, names } from './dev.js'; export const t = () => rows.map(x => names.get(x.r) ?? '-').join();` }, 'high'],
	['a script counts typed decimals', { main: `import { t } from './lib.js'; console.log(t());`, dev: `export const rates: (0.1 | 0.7)[] = [0.1, 0.7, 0.1]; export const count = new Map<0.1 | 0.7, i32>(); export const used = new Set<0.1 | 0.7>([0.7]);`, lib: `import { rates, count, used } from './dev.js'; export const t = () => { for (const r of rates) count.set(r, (count.get(r) ?? 0) + 1); let s = ''; for (const r of used) { s += used.has(r); used.add(r); } return s + used.size + count.size; };` }, 'true12'],
	['a script replaces an entry of a typed Map', { main: `import { t } from './lib.js'; console.log(t());`, dev: `export const m = new Map<0.1 | 0.7, i32>([[0.1, 1]]);`, lib: `import { m } from './dev.js'; export const t = () => { m.set(0.1, 2); return m.size; };` }, '1'],
	['a loop variable goes into a new record', { main: `import { c } from './lib.js'; interface O { y: 0.1 | 0.7 } const out: O[] = []; for (const m of c) out.push({ y: m }); console.log(out.map(o => o.y === 0.7).join());`, lib: `
		/** @type {Set<0.1 | 0.7>} */
		export const c = new Set(); c.add(0.7);
	` }, 'true'],
	['a pattern goes into a new record', { main: `import { load } from './lib.js'; interface State { level: 1 | 5; rate: 0.1 | 0.7; on: boolean } const make = ({ level, rate }: { level: 1 | 5; rate: 0.1 | 0.7 }): State => ({ level, rate, on: true }); const s = make(load()); console.log(s.level + 1, s.rate === 0.7);`, lib: `
		/** @returns {{ level: 1 | 5, rate: 0.1 | 0.7 }} */
		export const load = () => ({ level: 5, rate: 0.7 });
	` }, '6 true'],
	['an entry of a script Map goes into a new record', { main: `import { m } from './lib.js'; const out: { k: string; y: 0.1 | 0.7 }[] = []; for (const [k, y] of m) out.push({ k, y }); console.log(out[0].y === 0.7);`, lib: `
		/** @type {Map<string, 0.1 | 0.7>} */
		export const m = new Map([['a', 0.7]]);
	` }, 'true'],
	['typed code compares get() with a constant', { main: `import { w } from './lib.js'; console.log(w.get('a') === 0.1, (w.get('a') ?? 0.7) === 0.1, w.get('a') !== 0.7);`, lib: `
		/** @type {Map<string, 0.1 | 0.7>} */
		export const w = new Map(); w.set('a', 0.1);
	` }, 'true true true'],
	['typed code compares find() and at() with a constant', { main: `import { l } from './lib.js'; console.log(l.find(v => v === 0.1) === 0.1, l.at(1) === 0.7);`, lib: `
		/** @type {(0.1 | 0.7)[]} */
		export const l = [0.1, 0.7];
	` }, 'true true'],
	['a switch over the value of a script Map', { main: `import { w } from './lib.js'; const names = new Map<0.1 | 0.7, string>([[0.7, 'hi']]); const y = w.get('x'); switch (w.get('x')) { case 0.1: console.log('a'); break; case 0.7: console.log('b'); break; default: console.log('c'); } if (y !== undefined) console.log(names.get(y));`, lib: `
		/** @type {Map<string, 0.1 | 0.7>} */
		export const w = new Map(); w.set('x', 0.7);
	` }, 'b', 'hi'],
	['typed code compares an element with a variable', { main: `import { l } from './lib.js'; const k: 0.1 | 0.7 = 0.7; console.log(l[1] === k, l[1] <= k, l[1] > k);`, lib: `
		/** @type {(0.1 | 0.7)[]} */
		export const l = [0.1, 0.7];
	` }, 'true true false'],
	['a callback compares elements with a captured variable', { main: `import { rates } from './lib.js'; let current: 0.1 | 0.7 = 0.7; const text = (): string => rates.map(r => r === current ? '*' : '-').join(''); console.log(text()); current = 0.1; console.log(text());`, lib: `
		/** @type {(0.1 | 0.7)[]} */
		export const rates = [0.1, 0.7];
	` }, '-*', '*-'],
	['typed code keeps the last value of a script', { main: `import { get } from './lib.js'; let last: 0.1 | 0.7 = 0.1, changes = 0; for (const _ of [1, 2, 3, 4]) { const now = get().rate; if (now !== last) { changes++; last = now; } } console.log(changes);`, lib: `
		/** @returns {{ rate: 0.1 | 0.7 }} */
		export const get = () => ({ rate: 0.7 });
	` }, '1'],
	['a function and a field of a script', { main: `import { g, o } from './lib.js'; const v: 0.1 | 0.7 = 0.7; console.log(g() === v, o.g === v);`, lib: `
		/** @returns {0.1 | 0.7} */
		export const g = () => 0.7; /** @type {{ g: 0.1 | 0.7 }} */
		export const o = { g: 0.7 };
	` }, 'true true'],
	['a callback compares two decimals of a script', { main: `import { o } from './lib.js'; console.log(o.l.findIndex(v => v === o.g)); console.log(o.l.map(v => v === o.g).join()); const now = o.g; console.log(o.l.map(v => v === now ? '[x]' : '[ ]').join());`, lib: `
		/** @type {{ g: 0.1 | 0.7, l: (0.1 | 0.7)[] }} */
		export const o = { g: 0.7, l: [0.1, 0.7] };
	` }, '1', 'false,true', '[ ],[x]'],
	['map() makes typed records of the decimals', { main: `import { l } from './lib.js'; interface O { x: 0.1 | 0.7 } const rows: O[] = l.map(v => ({ x: v })); console.log(rows.length, rows[1].x === 0.7);`, lib: `
		/** @type {(0.1 | 0.7)[]} */
		export const l = [0.1, 0.7];
	` }, '2 true'],
	['a generic script class returns a new list of its keys', { main: `import { Cache } from './lib.js'; type G = 0.1 | 0.7; const c = new Cache<G, string>(); c.set(0.1, 'x'); console.log(c.keys()[0] === 0.1);`, lib: `
		/** @template K, V */
		export class Cache {
			constructor() {
				/** @type {Map<K, V>} */
				this.m = new Map();
			}
			/** @param {K} k @param {V} v */
			set(k, v) { this.m.set(k, v); }
			/** @param {K} k */
			get(k) { return this.m.get(k); }
			keys() { return [...this.m.keys()]; }
		}
	` }, 'true'],
	['a script reads one of two records', { main: `import { f } from './lib.js'; console.log(f(true), f(false));`, dev: `export const r: { lo: 0.1 | 0.7; hi: 0.1 | 0.7 } = { lo: 0.1, hi: 0.7 };`, lib: `
		import { r } from './dev.js';
		/** @type {0.1 | 0.7} */
		export const z = 0.1;
		/** @param {boolean} b */
		export const f = b => (b ? r : { lo: 0.7, hi: 0.1 }).lo * 3;
	` }, '0.30000000000000004 2.0999999999999996'],
]));

test('a script and typed code pass on fixed numbers in lists, records and Maps', t => compareAll(t, [
	['a script takes a number from a typed list into a new record', { main: `import { all } from './lib.js'; console.log(all());`, dev: `export type Prio = 1 | 5; export interface Job { p: Prio; name: string } export const queue: Prio[] = [5, 1]; export const run = (j: Job): string => j.name + (j.p === 5 ? '!' : '.') + (j.p + 1);`, lib: `import { queue, run } from './dev.js'; export const all = () => { let s = ''; for (;;) { const p = queue.shift(); if (p === undefined) return s; s += run({ p, name: 'j' }); } };` }, 'j!6j.2'],
	['a pattern in a loop goes into a new record', { main: `import { l } from './lib.js'; interface O { y: 1 | 5 } const go = (r: { k: 1 | 5 }[]): i32 => { const out: O[] = []; for (const { k } of r) out.push({ y: k }); return out[0].y + 1; }; console.log(go(l));`, lib: `
		/** @type {{ k: 1 | 5 }[]} */
		export const l = [{ k: 5 }];
	` }, '6'],
	['a new typed Map holds a number of a script', { main: `import { level, half } from './lib.js'; const byName = new Map([['low', level()]]); const m = byName.get('low'); if (m !== undefined) console.log(half(m));`, lib: `
		/** @returns {1 | 5} */
		export const level = () => 5;
		/** @param {1 | 5} m */
		export const half = m => m / 2;
	` }, '2.5'],
	['a new typed Map holds a constant of a script', { main: `import { T, half } from './lib.js'; const byName = new Map([['low', T.LOW], ['high', T.HIGH]]); console.log([...byName.values()].map(v => half(v)).join(), half(byName.get('low') ?? T.HIGH));`, lib: `
		export const T = /** @type {const} */ ({ LOW: 1, HIGH: 5 });
		/** @param {1 | 5} m */
		export const half = m => m / 2;
	` }, '0.5,2.5 0.5'],
	['an enum goes to a script', { main: `import { half } from './lib.js'; enum Mode { LOW = 1, HIGH = 5 } const all = [Mode.LOW, Mode.HIGH]; console.log(all.map(x => half(x)).join()); const o = { m: Mode.HIGH }; console.log(half(o.m));`, lib: `
		/** @param {1 | 5} m */
		export const half = m => m / 2;
	` }, '0.5,2.5', '2.5'],
	['nested patterns and spreads go to a script', { main: `import { level, half } from './lib.js'; const { a: { b: [y] } } = { a: { b: [level()] } }; console.log(half(y)); const o2 = { ...{ g: level() }, s: 1 }; console.log(half(o2.g));`, lib: `
		/** @returns {1 | 5} */
		export const level = () => 5;
		/** @param {1 | 5} m */
		export const half = m => m / 2;
	` }, '2.5', '2.5'],
	['a generic script class with two types', { main: `import { Cache } from './lib.js'; type G = 1 | 5; const c = new Cache<G, G>(); c.set(1, 5); console.log(c.keys()[0] === 1, c.get(1) === 5, (c.get(1) ?? 1) + 1);`, lib: `
		/** @template K, V */
		export class Cache {
			constructor() {
				/** @type {Map<K, V>} */
				this.m = new Map();
			}
			/** @param {K} k @param {V} v */
			set(k, v) { this.m.set(k, v); }
			/** @param {K} k */
			get(k) { return this.m.get(k); }
			keys() { return [...this.m.keys()]; }
		}
	` }, 'true true 6'],
	['a script makes records of a typed list', { main: `import { run } from './lib.js'; run();`, dev: `export const modes: (1 | 5)[] = [5, 1];`, lib: `
		import { modes } from './dev.js';
		export const run = () => { const rows = modes.map(v => ({ v })); for (const r of rows) console.log(r.v * 2); };
	` }, '10', '2'],
	['a script makes records of a typed Map', { main: `import { run } from './lib.js'; run();`, dev: `export const keys = new Map<string, 1 | 5>([['a', 5]]);`, lib: `
		import { keys } from './dev.js';
		export const run = () => { const rows = [...keys].map(([name, v]) => ({ name, v })); for (const r of rows) console.log(r.name, r.v * 2); };
	` }, 'a 10'],
	['a new typed list holds a record of a script', { main: `import { noted } from './lib.js'; console.log([noted].map(o => o.a + 1).join());`, lib: `/** @type {{ a: 1 | 5 }} */ export const noted = { a: 5 };` }, '6'],
	['a script constant and its record', { main: `
		import { c } from './lib.js';
		const t: f64 = c.m + c.m; console.log(t);
	`, lib: `export const c = { m: 5 };` }, '10'],
]));

test('a callback, a spread and a written sum choose the storage of a result', t => compareAll(t, [
	['a sum of u32', `const l: u32[] = [1, 3000000000]; console.log(l.reduce((a: u32, x) => a + x, 0));`, '3000000001'],
	['a sum of i64', `const l: i32[] = [2000000000, 2000000000]; console.log(l.reduce((a: i64, x) => a + x, 0));`, '4000000000'],
	['a sum of f64', `const l: i32[] = [1, 2]; console.log(l.reduce((a: f64, x) => a + x / 4.0, 0));`, '0.75'],
	['a callback with a written result', `const l: i32[] = [1, 2]; console.log(l.reduce((a: f64, x): f64 => a + x / 4.0, 0));`, '0.75'],
	['a smaller element', `const l: u8[] = [200, 100]; console.log(l.reduce((a: i32, x) => a + x, 0));`, '300'],
	['a field of a record', `const l: { n: i32 }[] = [{ n: 2000000000 }, { n: 2000000000 }]; console.log(l.reduce((a: i64, x) => a + x.n, 0));`, '4000000000'],
	['only the result is written', `const l: i32[] = [2000000000, 2000000000]; console.log(l.reduce((a, x): i64 => a + x, 0));`, '4000000000'],
	['a named callback', `const l: i32[] = [2000000000, 2000000000]; const add = (a: i64, x: i32): i64 => a + x; console.log(l.reduce(add, 0), l.reduce((a: i64, x: i32) => add(a, x), 0));`, '4000000000 4000000000'],
	['a sum of f32', `const l: i32[] = [1, 2]; console.log(l.reduce((a: f32, x) => a + x / 4.0, 0));`, '0.75'],
	['an integer sum of fractions', `const l: f64[] = [1.5, 2]; console.log(l.reduce((a: i32, x) => a + (x > 1.6 ? 1 : 0), 0));`, '1'],
	['a sum that can be null', `const l: i32[] = [1, 2]; console.log(l.reduce((a: f64 | null, x) => a === null ? x : a + x, null));`, '3'],
	['a start value of another type', `const l: i32[] = [1, 2]; const seed: i32 = 5; console.log(l.reduce((a: i64, x) => a + x, seed));`, '8'],
	['a constant before the pattern of its record', `const size: { w: i32; h: i32 } = { w: 2, h: 3 }; const area = size.w * size.h, { w } = size; console.log(area, w);`, '6 2'],
	['a text before a pattern with a default', `const cfg = { host: 'a', port: 5 }; const url = cfg.host && 'http://' + cfg.host + cfg.port; const { port = 80 } = cfg; console.log(url, port);`, 'http://a5 5'],
	['several constants of one record', `const cfg = { a: 1, b: 2, c: 3, d: 4 }; const s = cfg.a + cfg.b + cfg.c + cfg.d + cfg.a + cfg.b; const t = s * cfg.a + cfg.b; const { a, b } = cfg; const u = t + s; console.log(s, t, u, a, b);`, '13 15 28 1 2'],
	['a list beside a copy', `type V = 0.5 | 2.5 | 'a'; const f = (): V => 2.5, vs: V[] = [0.5, 'a']; const h = (b: boolean) => b ? [f()] : [...vs, f()]; console.log(h(false).join(), h(true).join());`, '0.5,a,2.5 2.5'],
	['a tested number beside a copied list', `type L = 0.5 | 5; const ls: L[] = [0.5, 5]; const yes = Date.now() > 0, level: L = yes ? 5 : 0.5; const ms: (1 | 5)[] = [1]; if (level === 5) { const a = [...ls, level], b = [...ms, level], c = [level, ...ms]; console.log(a[2]! / 2.0, b[1]! / 2.0, c[0]! / 2.0, c[1]! / 2.0, a.join(), b.join(), c.join()); }`, '2.5 2.5 2.5 0.5 0.5,5,5 1,5 5,1'],
	['a tested number before a copied list', `type L = 0.5 | 5; const l: (L | null)[] = [5, null, 0.5]; function pick(x: L | null) { return x === 5 ? [x, ...l] : [...l]; } console.log(pick(5).join(), pick(null).length, (pick(5)[0] ?? 0) / 2.0);`, '5,5,,0.5 3 2.5'],
	['a tested number in a new Set and Map', `type L = 0.5 | 5; const yes = Date.now() > 0, level: L = yes ? 5 : 0.5; if (level === 5) { const s = new Set([level]), m = new Map([['a', level]]), q = [...new Set([level, level])]; console.log([...s][0]! / 2.0, m.get('a')! / 2.0, q[0]! / 2.0, s.has(5)); }`, '2.5 2.5 2.5 true'],
	['a union with a text in a new Set and Map', `const n = (): 1 | 5 | 'a' => 5; const s = new Set([n()]), m = new Map([['k', n()]]); const l = [...s], v = m.get('k'); console.log(l.join(), v, s.has(5), s.has('a')); const t: Set<1 | 5 | 'a'> = new Set([n(), 'a']); console.log(t.size);`, '5 5 true false', '2'],
	['a union with null in a new Set', `const n = (): 0.5 | 5 | null => 5; const s = new Set([n()]); for (const v of s) if (v !== null) console.log(v / 2.0); const k = [n(), n()].filter(v => v !== null); console.log(k.join(), k[0]! / 2.0);`, '2.5', '5,5 2.5'],
	['a fraction beside integers and a text', `type C = 0.5 | 5; const g: C[] = [0.5, 5]; const m = (): 1 | 5 | 'a' => 'a'; const l = [...g, m()]; console.log(l.join());`, '0.5,5,a'],
	['a rest of a list', `type D = 0.5 | 2.5; type T = 1 | 'auto'; const f = (l: D[], t: T = 'auto') => [t, ...l].join('/'); console.log(f([0.5]), f([2.5, 0.5], 1));`, 'auto/0.5 1/2.5/0.5'],
	['integers beside a fraction and a text', `type A = 1 | 5; const g: A[] = [1, 5]; const m = (): 0.5 | 'a' => 0.5; console.log([...g, m()].join());`, '1,5,0.5'],
	['a copy of a new Set', `const n = (): 1 | 5 | 'a' => 5; const l: (1 | 5 | 'a')[] = [...new Set([n()])]; console.log(l.join());`, '5'],
	['a class of fixed numbers', `class S<T> { constructor(private v: T) {} get(): T { return this.v; } } const f = <T,>(s: S<T>): string => 'v' + s.get(); console.log(f(new S<1 | 5>(5)));`, 'v5'],
	['a record of fixed numbers', `const g = <T,>(r: { v: T }): T[] => [r.v]; const r: { v: 1 | 5 } = { v: 5 }; console.log(g(r).join());`, '5'],
	['a tuple of fixed numbers', `const swap = <A, B>(p: [A, B]): [B, A] => [p[1], p[0]]; const p: [1 | 5, string] = [5, 's']; console.log(swap(p).join());`, 's,5'],
	['a class with a list', `class Q<T> { l: T[] = []; pop(): T | undefined { return this.l.shift(); } } const h = <T,>(q: Q<T>): i32 => q.l.length; console.log(h(new Q<1 | 5>()));`, '0'],
	['a wider second argument', `const or = <T,>(b: { v: T }, d: T): T => b.v; const c = (): 1 | 5 => 5; const w: f64 = 0.1; console.log(or({ v: c() }, w));`, '5'],
	['a callback beside a value', `class S<T> { constructor(readonly f: () => T, readonly d: T) {} } const s = new S(() => 1, 0.5); console.log(s.f(), s.d);`, '1 0.5'],
	['two callbacks', `class P<T> { constructor(readonly a: () => T, readonly b: () => T) {} } const p = new P(() => 1, () => 0.5); console.log(p.a(), p.b());`, '1 0.5'],
	['two lists of fixed numbers', `const g: (0.5 | 5)[] = [0.5, 5]; const m = (): 1 | 5 => 5; console.log([...g, m()].join());`, '0.5,5,5'],
	['an enum beside a fraction', `enum E { X = 1, Y = 5 } const e: E[] = [E.X, E.Y]; const b = (): 0.5 | 2.5 => 2.5; const l = [...e, b()]; console.log(l.map(v => v / 2.0).join());`, '0.5,2.5,1.25'],
	['a large number beside small ones', `const i: (1 | 5)[] = [1, 5]; const u = (): 3 | 4000000000 => 4000000000; console.log([...i, u()].join());`, '1,5,4000000000'],
	['a text or 0 before a list', `const f = (first: 0 | 'max', rates: (0.5 | 2.5)[]) => [first, ...rates].join(); console.log(f(0, [0.5]), f('max', [2.5]));`, '0,0.5 max,2.5'],
	['an optional number after a list', `interface G { rates: (0.5 | 2.5)[]; add?: 1 | 5 } const f = (cfg: G) => [...cfg.rates, cfg.add ?? 0].join(); console.log(f({ rates: [0.5] }), f({ rates: [2.5], add: 5 }));`, '0.5,0 2.5,5'],
	['a fold with a parameter', `const total = (l: f32[], f: (a: f32, b: f32) => f32): f32 => l.reduce(f, 0); console.log(total([0.5, 0.25], (a, b) => a + b));`, '0.75'],
	['a fold with a method of a record', `const ops = { add: (a: f32, b: f32): f32 => a + b }; const l: f32[] = [0.5, 0.25]; console.log(l.reduce(ops.add, 0));`, '0.75'],
	['a fold with a static method', `class M { static add(a: f32, b: f32): f32 { return a + b; } } const l: f32[] = [0.5, 0.25]; console.log(l.reduce(M.add, 0));`, '0.75'],
	['a fold with a variable', `const scale = (k: f32) => (a: f32, b: f32): f32 => a + b * k; const l: f32[] = [0.5, 0.25]; console.log(l.reduce(scale(2), 0)); let g = (a: f32, b: f32): f32 => a + b; console.log(l.reduce(g, 0)); const fs = [g]; console.log(l.reduce(fs[0], 0)); g = (a, b) => a * b;`, '1.5', '0.75', '0.75'],
	['a Promise of an awaited type', `const later = async <T,>(v: T): Promise<Awaited<T>> => await v; const l: i32[][] = []; const a = (): i32[] => [1]; l.push(await later(a())); console.log(l.length);`, '1'],
	['the first callback has a fraction', `class S<T> { constructor(readonly f: () => T, readonly d: () => T) {} } const s = new S(() => 0.5, () => 1); console.log(s.f(), s.d() / 4.0);`, '0.5 0.25'],
	['a constructor that calls its callback', `class S<T> { v: T; constructor(readonly f: () => T) { this.v = f(); } } const on = Date.now() > 5; const s = new S(() => on ? 1.0 : 0.0); console.log(s.v, s.f() / 4);`, '1 0.25'],
	['a callback beside a list', `class S<T> { constructor(readonly f: () => T, readonly l: T[]) {} } const s = new S(() => 1, [0.5]); console.log(s.f() / 4.0, s.l[0]); const fl: f64[] = [0.1]; const u = new S(() => 1, fl); console.log(u.f() / 4.0, u.l[0]);`, '0.25 0.5', '0.25 0.1'],
	['callbacks in a record', `class S<T> { constructor(readonly o: { f: () => T; d: T }) {} } const s = new S({ f: () => 1, d: 0.5 }); console.log(s.o.f() / 4.0, s.o.d);`, '0.25 0.5'],
	['a generic function', `const mk = <T,>(f: () => T, d: T): T => Date.now() > 5 ? f() : d; console.log(mk(() => 1, 0.5) / 4.0); const on = Date.now() > 5; console.log(mk(() => on ? 1 : 2, 0.5) / 4.0);`, '0.25', '0.25'],
	['a callback for another callback', `class S<T> { constructor(readonly f: () => T, readonly on: (v: T) => void) {} } const got: f64[] = []; const s = new S(() => 0.5, v => { got.push(v); }); s.on(s.f()); console.log(got[0]); class M<A, B> { constructor(readonly f: () => A, readonly g: (a: A) => B) {} } const m = new M(() => 1, a => a / 2.0); console.log(m.g(m.f()));`, '0.5', '0.5'],
]));

test('a callback can choose between two fractions such as 1.0 and 0.0', t => compareAll(t, [
	['a1', `class Signal<T> { constructor(private f: () => T, public last?: T) {} get() { return this.f(); } } let on = true; const s = new Signal(() => on ? 1.0 : 0.0); console.log(s.get() / 2);`, '0.5'],
	['a2', `class Sig<T> { constructor(private f: () => T, private eq: (a: T, b: T) => boolean) {} same() { return this.eq(this.f(), this.f()); } get() { return this.f(); } } let on = true; const s = new Sig(() => on ? 1.0 : 0.0, (a, b) => a === b); console.log(s.same(), s.get() / 2);`, 'true 0.5'],
	['a3', `class M<T> { constructor(private o: { load: () => T; label: string }) {} get() { return this.o.load(); } } let on = true; const m = new M({ load: () => on ? 1.0 : 0.0, label: 'x' }); console.log(m.get() / 2);`, '0.5'],
	['a5', `class W<T> { constructor(private f: () => T, private on: (v: T) => void) {} go() { this.on(this.f()); } } let up = true; new W(() => { if (up) return 1.0; return 0.0; }, v => console.log(v / 2)).go();`, '0.5'],
	['a7', `let on = true; const l = [() => on ? 1.0 : 0.0, () => on ? 0.0 : 1.0]; console.log(l[0]!() / 2, l[1]!() / 2);`, '0.5 0'],
	['a9', `type Lv = 0.5 | 1; let on = true; function g(h: () => Lv) { return h() / 2; } console.log(g(() => on ? 1.0 : 0.5));`, '0.5'],
	['a10', `let on = true; const l = [1, 2].map(() => on ? 1.0 : 0.0); console.log(l.map(v => v / 2).join());`, '0.5,0.5'],
	['a11', `let on = true; const p = Promise.resolve(3).then(() => on ? 1.0 : 0.0); console.log((await p) / 2);`, '0.5'],
	['a12', `let on = true; async function f<T>(g: () => Promise<T>) { return await g(); } console.log((await f(async () => on ? 1.0 : 0.0)) / 2);`, '0.5'],
	['a13', `let on = true; const m = new Map([['a', { run: () => on ? 1.0 : 0.0 }]]); console.log(m.get('a')!.run() / 2);`, '0.5'],
	['a15', `class Poll<T> { constructor(public v: T, private f: () => T) {} go() { return this.v = this.f(); } } let on = true; const p = new Poll(0.5, () => on ? 1.0 : 0.0); console.log(p.v, p.go() / 2);`, '0.5 0.5'],
	['a4b', `function run<T>(o: { run: () => T }) { const v = o.run(); return v; } let on = true; const r = run({ run: () => on ? 1.0 : 0.0 }); console.log(r / 2);`, '0.5'],
	['a4d', `function run<T>(o: { v: T }) { return o.v; } let on = true; const r = run({ v: on ? 1.0 : 0.0 }); console.log(r / 2);`, '0.5'],
	['a4e', `function run<T>(o: { run: () => T }) { const v = o.run(); return v; } let on = true; const r = run({ run: () => on ? 1.5 : 0.0 }); console.log(r / 2);`, '0.75'],
	['a4g', `function run<T>(l: (() => T)[]) { return l[0]!(); } let on = true; const r = run([() => on ? 1.0 : 0.0]); console.log(r / 2);`, '0.5'],
	['a4h', `function run<T>(o: { run: () => Promise<T> }) { return o.run(); } let on = true; const r = await run({ run: async () => on ? 1.0 : 0.0 }); console.log(r / 2);`, '0.5'],
	['b1', `type Bit = 0 | 1; function run<T>(o: { run: () => T }) { return o.run(); } let on = true; const r = run<Bit>({ run: () => on ? 1.0 : 0.0 }); console.log(r);`, '1'],
	['b2', `interface Job<T> { run: () => T; name: string } class Runner<T> { constructor(private job: Job<T>) {} go(): T { return this.job.run(); } } let on = true; const r = new Runner({ run: () => on ? 1.0 : 0.0, name: 'a' }); console.log(r.go() / 2);`, '0.5'],
	['b3', `interface Job<T> { run: () => T; name: string } type Bit = 0 | 1; let on = true; const j: Job<Bit> = { run: () => on ? 1.0 : 0.0, name: 'x' }; console.log(j.run());`, '1'],
	['b4', `interface Job<T> { run: () => T; name: string } function mk<T>(j: Job<T>) { return j; } let on = true; const l = [mk({ run: () => on ? 1.0 : 0.0, name: 'x' })]; for (const j of l) console.log(j.name, j.run() / 2);`, 'x 0.5'],
	['b5', `interface Job<T> { run: () => T; name: string } function mk<T>(j: Job<T>) { return j; } let on = true; const l = [mk({ run: () => on ? 1 : 0, name: 'x' })]; for (const j of l) console.log(j.name, j.run() + 2);`, 'x 3'],
	['b6', `interface Job<T> { run: () => T; then: (v: T) => void } function go<T>(j: Job<T>) { j.then(j.run()); } let on = true; go({ run: () => on ? 1.0 : 0.0, then: v => console.log(v / 2) });`, '0.5'],
	['b7', `interface Job<T> { run: () => T; then: (v: T) => void } function go<T>(j: Job<T>) { j.then(j.run()); } let on = true; go({ run: () => on ? 1.0 : 0.0, then: (v: f32) => console.log(v / 2) });`, '0.5'],
	['b8', `interface Job<T> { run: () => T; then: (v: T) => void } function go<T>(j: Job<T>) { j.then(j.run()); } let on = true; go({ run: () => on ? 1 : 0, then: (v: i32) => console.log(v + 2) });`, '3'],
]));

test('a value of fixed numbers keeps its storage in a generic helper, a tuple and a table', t => compareAll(t, [
	['d1', `type L = 0.5 | 1 | 5; function wrap<T>(v: T) { return { v }; } const level: L = 5; console.log(wrap([level]).v[0]! / 2);`, '2.5'],
	['d2', `type L = 0.5 | 1 | 5; function wrap<T>(v: T) { return { v }; } const level: L = 5; const w = wrap([level]); console.log(w.v[0]! / 2);`, '2.5'],
	['d3', `type L = 0.5 | 1 | 5; function wrap<T>(v: T) { return { v }; } function f(level: L) { if (level === 5) { const w = wrap({ level }); console.log(w.v.level / 2); } } f(5);`, '2.5'],
	['d4', `type L = 0.5 | 1 | 5; function wrap<T>(v: T) { return { v }; } function f(level: L) { if (level === 5) { const w = wrap(level); console.log(w.v / 2); } } f(5);`, '2.5'],
	['d5', `type L = 0.5 | 1 | 5; function wrap<T>(v: T): { v: T } { return { v }; } function f(level: L) { if (level === 5) { const w = wrap([level]); console.log(w.v[0]! / 2); } } f(5);`, '2.5'],
	['d6', `type L = 0.5 | 1 | 5; function same<T>(v: T): T { return v; } function f(level: L) { if (level === 5) { const w = same([level]); console.log(w[0]! / 2, w.map(x => x / 2).join()); } } f(5);`, '2.5 2.5'],
	['after an assignment', `type L = 0.5 | 1 | 5; function wrap<T>(v: T) { return { v }; } const level: L = 5; console.log(wrap([level]).v[0]! / 2);`, '2.5'],
	['after a test', `type L = 0.5 | 1 | 5; function wrap<T>(v: T) { return { v }; } function f(l: L) { if (l === 1) console.log(wrap([l]).v[0]! + 1); } f(1);`, '2'],
	['loop over the list', `type L = 0.5 | 1 | 5; function wrap<T>(v: T) { return { v }; } function f(l: L) { if (l === 1) for (const x of wrap([l]).v) console.log(x + 1); } f(1);`, '2'],
	['d10', `type L = 0.5 | 1 | 5; function wrap<T>(v: T) { return { v }; } const level: L = 5; const w = wrap([[level]]); console.log(w.v[0]![0]! / 2);`, '2.5'],
	['d11', `type L = 0.5 | 1 | 5; function two<T>(v: T) { return [v, v]; } const level: L = 5; const w = two([level]); console.log(w[0]![0]! / 2, w[1]!.length);`, '2.5 1'],
	['callback of an own function', `function run(f: (p: [f64, f64]) => f64) { return f([1, 2.5]); } console.log(run(p => p[0] + p[1]), run(([a, b]) => a * b));`, '3.5 2.5'],
	['lowest and highest value', `const v: f64[] = [4.5, 1.5, 8]; const r = v.reduce<[f64, f64]>(([a, b], x) => [a < x ? a : x, b > x ? b : x], [100, -100]); console.log(r[0], r[1]);`, '1.5 8'],
	['variable with a function type', `type Handler = (p: [f64, f64]) => f64; const len: Handler = ([x, y]) => x * x + y * y; console.log(len([1.5, 2]));`, '6.25'],
	['e1', `type P = [f64, f64]; const l: P[] = [[1.5, 2], [3, 4]]; const s = l.reduce<P>(([a, b], [x, y]) => [a + x, b + y], [0, 0]); console.log(s.join());`, '4.5,6'],
	['e2', `type P = [f64, f64]; const l: P[] = [[1.5, 2], [3, 4]]; const s = l.reduce(([a, b], [x, y]): P => [a + x, b + y], [0, 0] as P); console.log(s.join());`, '4.5,6'],
	['e3', `interface H { move: (p: [f64, f64], k: i32) => f64 } const h: H = { move: ([x, y], k) => x * k + y / 2 }; console.log(h.move([1.5, 3], 2));`, '4.5'],
	['e4', `interface H { move(p: { at: [f64, f64] }): f64 } const h: H = { move({ at: [x, y] }) { return x + y / 2; } }; console.log(h.move({ at: [1.5, 3] }));`, '3'],
	['e6', `function pipe<T>(v: T, f: (v: T) => T) { return f(v); } console.log(pipe<[f64, f64]>([1.5, 2], ([a, b]) => [b / 4, a * 2]).join()); console.log(pipe([1.5, 2], ([a, b]) => [b! / 4, a! * 2]).join());`, '0.5,3', '0.5,3'],
	['e7', `const m = new Map<string, [f64, f64]>([['a', [1.5, 2]]]); m.forEach(([x, y], k) => { console.log(k, x * y); });`, 'a 3'],
	['e8', `type F = (p: [f32, i32]) => f32; const f: F = ([a, b]) => a * b; console.log(f([1.5, 3]));`, '4.5'],
	['f1', `class Settings<T> { constructor(private values: Record<string, T>, private fallback: T) {} get(k: string) { return k in this.values ? this.values[k]! : this.fallback; } } const s = new Settings({ volume: 0.5, bass: 1 }, 0); console.log(s.get('volume'), s.get('x'));`, '0.5 0'],
	['f2', `class Settings<T> { constructor(private values: Record<string, T>, private fallback: T) {} get(k: string) { return k in this.values ? this.values[k]! : this.fallback; } } const s = new Settings({ volume: 0.5, bass: 1.0 }, 0.0); console.log(s.get('volume'), s.get('x'));`, '0.5 0'],
	['f3', `class S<T> { constructor(private values: Record<string, T>) {} get(k: string) { return this.values[k]!; } } const s = new S({ volume: 0.5, bass: 1 }); console.log(s.get('volume'), s.get('bass'));`, '0.5 1'],
	['f5', `function pick<T>(values: T[], k: i32, other: T) { return k < values.length ? values[k]! : other; } console.log(pick([0.5, 1], 0, 0), pick([1, 2], 4, 0));`, '0.5 0'],
	['f6', `class S<T> { constructor(private values: T[], private other: T) {} get(k: i32) { return k < this.values.length ? this.values[k]! : this.other; } } console.log(new S([0.5, 1], 0).get(0), new S([1, 2], 0).get(5));`, '0.5 0'],
	['f7', `class S<T> { constructor(private values: Record<string, T>) {} get(k: string) { return this.values[k]!; } } const v = 3 as i32; const s = new S({ a: v, b: v + 1 }); console.log(s.get('a') + s.get('b'));`, '7'],
	['f8', `class S<T> { constructor(private values: Record<string, { v: T }>) {} get(k: string) { return this.values[k]!.v; } } const s = new S({ a: { v: 0.5 }, b: { v: 1 } }); console.log(s.get('a') + s.get('b'));`, '1.5'],
	['s1', `const T = { low: 0.1, high: 0.7, none: 0 } as const; type Name = keyof typeof T; const names: Name[] = ['low', 'high', 'none']; for (const n of names) { const v = T[n]; if (v !== 0) console.log(v > 0.5); else console.log('none'); }`, 'false', 'true', 'none'],
	['s2', `const T = { low: 0.1, high: 0.7 } as const; const names: ('low' | 'high')[] = ['low', 'high']; for (const n of names) { const v = T[n]; console.log(v / 2.0 > 0.2); }`, 'false', 'true'],
	['s3', `const T = { low: 0.1, high: 0.7, none: 0 } as const; type Name = keyof typeof T; const names: Name[] = ['low', 'high', 'none']; const take = (v: 0.1 | 0.7) => v > 0.5; for (const n of names) { const v = T[n]; if (v !== 0) console.log(take(v)); else console.log('none'); }`, 'false', 'true', 'none'],
	['s4', `const T = { low: 0.1, high: 0.7, none: 0 } as const; type Name = keyof typeof T; const names: Name[] = ['low', 'high', 'none']; for (const n of names) { const v = T[n]; console.log(v + 1 > 1); }`, 'true', 'true', 'false'],
	['s5', `const T = { low: 0.1, high: 0.7, none: 0 } as const; type Name = keyof typeof T; const names: Name[] = ['low', 'high', 'none']; for (const n of names) { const v: f32 = T[n]; console.log(v > 0.5); }`, 'false', 'true', 'false'],
	['s6', `const T = { low: 0.5, none: 0, big: 70000, name: 'x' } as const; for (const n of ['low', 'none', 'big', 'name'] as const) { const v = T[n]; if (typeof v === 'string') console.log(v); else console.log(v / 2, v === 0, v * 2); }`, '0.25 false 1', '0 true 0', '35000 false 140000', 'x'],
	['s10', `const T = { low: 0.5, none: 0 } as const; type N = keyof typeof T; const m = new Map<string, f32>(); for (const n of ['low', 'none'] as N[]) m.set(n, T[n]); console.log(m.get('low'), m.get('none')); const q = { x: T['low' as N] }; console.log(q.x + 1);`, '0.5 0', '1.5'],
]));

test('typed constants and tables share their decimals with a script', t => compareAll(t, [
	['x1', { main: `
		import { show } from './lib.js';
		const C = Date.now() > 0 ? 0.1 : 0.7; console.log(C === 0.1, show(C));
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'true v0.1'],
	['x2', { main: `
		import { show } from './lib.js';
		const t = [0.1, 5] as const; console.log(show(t[0]));
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1'],
	['x3', { main: `
		import { show } from './lib.js';
		const pick = (b: boolean) => b ? 0.1 : 0.7; console.log(show(pick(true)));
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1'],
	['x4', { main: `
		import { show } from './lib.js';
		const pick = (b: boolean) => b ? 0.1 : 0.7; console.log([true, false].map(pick).map(show).join());
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1,v0.7'],
	['x5', { main: `
		import { show } from './lib.js';
		const later = async (b: boolean) => { if (b) return 0.1; return 0.7; }; console.log(show(await later(true)));
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1'],
	['x6', { main: `
		import { show } from './lib.js';
		let c: i32 = 5; const C = c > 4 ? 0.1 : c > 3 ? 0.7 : 1; if (C !== 1) console.log(show(C)); console.log(C + 1 > 1);
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1', 'true'],
	['constants of all kinds', { main: `
		import { show } from './lib.js';
		const A = 0.1, B = -0.7, C = Date.now() > 0 ? 0.1 : 0.7; let d = 0.1; const t = [0.1, 5] as const, n = { a: { b: 0.1 } } as const;
		class K { static readonly S = 0.1; readonly r = 0.7; w = 0.1; }
		const k = new K(); console.log(show(A), B, C === 0.1, show(C), show(t[0]), t[1], show(n.a.b), show(K.S), show(k.r), k.r === 0.7, k.w > 0.05);
		d += 1; console.log(d > 1);
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1 -0.7 true v0.1 v0.1 5 v0.1 v0.1 v0.7 true true', 'true'],
	['function results', { main: `
		import { show } from './lib.js';
		const pick = (b: boolean) => b ? 0.1 : 0.7; function low() { return 0.1; } const later = async (b: boolean) => { if (b) return 0.1; return 0.7; };
		console.log(show(pick(true)), show(pick(false)), low() > 0.05, show(await later(true)), [true, false].map(pick).map(show).join());
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1 v0.7 true v0.1 v0.1,v0.7'],
	['constant in arithmetic with f32', { main: `
		import { show } from './lib.js';
		const RATE = 0.1; let x: f32 = 3; x = x * RATE; const l: f32[] = [RATE, 2]; l.push(RATE); function half(v: f32): f32 { return v / 2; }
		console.log(x > 0.29 && x < 0.31, half(RATE) > 0.04, l.length, show(RATE), l.includes(RATE), l.indexOf(RATE));
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'true true 3 v0.1 true 0'],
	['constant with a mapped table', { main: `
		import { show } from './lib.js';
		const T = { low: 0.1, high: 0.7, none: 0 } as const; type Name = keyof typeof T; const names: Name[] = ['low', 'high', 'none'];
		for (const n of names) { const v = T[n]; if (v !== 0) console.log(show(v)); else console.log('none'); } console.log(Object.keys(T).length, T.low + T.high > 0.7);
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1', 'v0.7', 'none', '3 true'],
	['switch', { main: `
		import { show } from './lib.js';
		const LOW = 0.1, HIGH = 0.7; function name(v: 0.1 | 0.7) { switch (v) { case LOW: return 'low'; case HIGH: return 'high'; } }
		console.log(name(LOW), name(HIGH), show(HIGH)); const m = new Map([[LOW, 'a'], [HIGH, 'b']]); console.log(m.get(LOW), m.get(HIGH));
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'low high v0.7', 'a b'],
	['generic', { main: `
		import { show } from './lib.js';
		const LOW = 0.1; function id<T>(v: T) { return v; } class Box<T> { constructor(public v: T) {} } const b = new Box(LOW); console.log(id(LOW) > 0.05, b.v > 0.05, show(LOW)); b.v = 0.7; console.log(b.v > 0.6);
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'true true v0.1', 'true'],
	['typed function called by the script', { main: `
		import { low } from './lib.js';
		console.log(low());
	`, dev: `
		export enum Gain { Low = 0.1, High = 0.7 }
		export const text = (g: Gain): string => g === Gain.Low ? 'low' : 'high';
	`, lib: `
		import { Gain, text } from './dev.js';
		export const low = () => text(Gain.Low);
	` }, 'low'],
	['name of an enum value in typed code', { main: `
		import { level } from './lib.js';
		enum Gain { Low = 0.1, High = 0.7 }
		const g: Gain = Gain.High;
		console.log(level(), Gain[g]);
	`, lib: `
		/** @returns {0.1 | 0.7} */
		export const level = () => 0.1;
	` }, '0.1 High'],
	['switch in the script', { main: `
		import { Gear } from './dev.js'; import { shift } from './lib.js';
		console.log(shift(Gear.Slow) === Gear.Fast);
	`, dev: `export enum Gear { Slow = 0.1, Fast = 0.7 }`, lib: `
		import { Gear } from './dev.js';
		/** @param {Gear} g @returns {Gear} */
		export function shift(g) { switch (g) { case Gear.Slow: return Gear.Fast; case Gear.Fast: return Gear.Slow; } }
	` }, 'true'],
	['same cause without a script', { main: `
		enum Speed { Slow = 1, Fast = 2.5 }
		const byName = (n: 'Slow' | 'Fast'): Speed => Speed[n];
		console.log(byName('Slow') === Speed.Slow);
	` }, 'true'],
	['table read by name', { main: `
		import { show } from './lib.js';
		const LEVELS = { low: 0.1, high: 0.7 } as const;
		for (const n of ['low', 'high'] as const) { const v: 0.1 | 0.7 = LEVELS[n]; console.log(show(v), v === 0.1); }
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'v0.1 true', 'v0.7 false'],
	['static constant', { main: `
		import { show } from './lib.js';
		class Pwm { static readonly MIN = 0.1; duty: 0.1 | 0.7 = Pwm.MIN; }
		const p = new Pwm(); console.log(p.duty === 0.1, show(p.duty));
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'true v0.1'],
	['assertion that has no contact with the script', { main: `
		import { level } from './lib.js';
		type Vat = 0.07 | 0.19; const item = { price: 10.0, vat: 0.19 as Vat }; item.vat = 0.07; console.log(item.vat === 0.07, level(9) === 0.7);
	`, lib: `
		/** @param {number} n @returns {0.1 | 0.7} */
		export const level = n => n > 5 ? 0.7 : 0.1;
	` }, 'true true'],
	['constants of a typed module in a script', { main: `
		import { run } from './lib.js';
		console.log(run());
	`, dev: `
		export const STEP = 0.1;
		export const LEVELS = { low: 0.1, high: 0.7 } as const;
	`, lib: `
		import { STEP, LEVELS } from './dev.js';
		export const run = () => [STEP, LEVELS.low === 0.1, 1 + STEP].join();
	` }, '0.1,true,1.1'],
	['last value check', { main: `
		import { read } from './lib.js';
		class Lamp { duty: f32 = 0; writes: i32 = 0; apply(v: 0.1 | 0.7): void { if (this.duty === v) return; this.duty = v; this.writes++; } }
		const l = new Lamp(); l.apply(0.7); l.apply(0.7); console.log(l.writes, read());
	`, lib: `
		/** @returns {0.1 | 0.7} */
		export const read = () => 0.7;
	` }, '1 0.7'],
	['search in an f32 list', { main: `
		import { read } from './lib.js';
		const steps: f32[] = [0.1, 0.7], v: 0.1 | 0.7 = 0.7; console.log(steps.indexOf(v), steps.includes(v), read());
	`, lib: `
		/** @returns {0.1 | 0.7} */
		export const read = () => 0.7;
	` }, '1 true 0.7'],
	['f32 from the script', { main: `
		import { read } from './lib.js';
		const x: f32 = read(); console.log(x === read(), x === 0.7);
	`, lib: `
		/** @returns {0.1 | 0.7} */
		export const read = () => 0.7;
	` }, 'true true'],
	['sum over a script list', { main: `
		import { steps } from './lib.js';
		let sum = 0.0; for (const v of steps) sum += v; console.log(sum > 0.7);
	`, lib: `
		/** @type {(0.1 | 0.7)[]} */
		export const steps = [0.1, 0.7];
	` }, 'true'],
	['sum over a mapped typed list', { main: `
		import { show } from './lib.js';
		const rows: { level: 0.1 | 0.7 }[] = [{ level: 0.1 }, { level: 0.7 }]; const l = rows.map(r => r.level);
		let sum = 0.0; for (const v of l) sum += v; console.log(sum > 0.7, show(l[0]));
	`, lib: `
		/** @param {0.1 | 0.7} v */
		export const show = v => 'v' + v;
	` }, 'true v0.1'],
	['y2', { main: `
		import { read } from './lib.js';
		const v = read(); let x: f32 | null = v; console.log(x === v); x = null; console.log(x === v); const z: f32 = 0.7; console.log(v === z);
	`, lib: `
		/** @returns {0.1 | 0.7 | null} */
		export const read = () => 0.7;
	` }, 'true', 'false', 'true'],
	['y3', { main: `
		import { read } from './lib.js';
		const l: f32[] = [0.1, 0.7, 0.2], v = read(), m = new Map<f32, string>([[0.7, 'a']]), s = new Set<f32>([0.7]); console.log(l.indexOf(v), l.includes(v), l.lastIndexOf(v), l.indexOf(0.7), m.get(v), s.has(v), l.findIndex(x => x === v)); l.push(v); console.log(l.length);
	`, lib: `
		/** @returns {0.1 | 0.7} */
		export const read = () => 0.7;
	` }, '1 true 1 1 a true 1', '4'],
	['y4', { main: `
		import { read } from './lib.js';
		let d: f32 = 0; const v = read(); switch (d) { case v: console.log('same'); break; default: console.log('other'); } d = v; switch (d) { case v: console.log('same'); break; default: console.log('other'); } console.log(Math.max(d, v) === v, d - v === 0);
	`, lib: `
		/** @returns {0.1 | 0.7} */
		export const read = () => 0.7;
	` }, 'other', 'same', 'true true'],
	['y5', { main: `
		import { read } from './lib.js';
		let x: f32 = 2; const v = read(); const r = x * v; const l: f32[] = []; l.push(r, x * v, v * x, x + v); x *= v; x += v; console.log(r > 1.39 && r < 1.41, l.length, x > 2.09 && x < 2.11, -v < 0, v / x < 1); let o = 0.0; o += v; console.log(o > 0.6, v * 2 > 1.3, v + v > 1.39);
	`, lib: `
		/** @returns {0.1 | 0.7} */
		export const read = () => 0.7;
	` }, 'true 4 true true true', 'true true true'],
	['more stores', { main: `
		import { table, seen, box, text, make, show } from './lib.js';
		const l: (0.1 | 0.7)[] = [0.7, 0.1]; for (const x of l) { table.set('k' + (x > 0.5 ? 'a' : 'b'), x); seen.add(x); box.v = x; box.inner.w = x; }
		console.log(text()); const m = make(); for (const x of l) m.push(x); console.log(show(m));
	`, lib: `
		/** @type {Map<string, number>} */
		export const table = new Map();
		/** @type {Set<number>} */
		export const seen = new Set(); export const box = { v: 0, inner: { w: 0 } };
		export const text = () => [...table.values()].join() + [...seen].join() + box.v + box.inner.w + (box.v === 0.1);
		/** @returns {number[]} */
		export const make = () => [];
		/** @param {number[]} l */
		export const show = l => l.join();
	` }, '0.7,0.10.7,0.10.10.1true', '0.7,0.1'],
	['method and getter of a new object', { main: `
		import { show } from './lib.js';
		const level: 0.1 | 0.7 = 0.1; console.log(show({ level() { return level; }, get max() { return level; } }));
	`, lib: `
		/** @param {{ level(): number, readonly max: number }} r */
		export const show = r => 'r' + r.level() + r.max;
	` }, 'r0.10.1'],
	['whole numbers', { main: `
		import { Knob, log, half } from './lib.js';
		const k = new Knob(), level: 1 | 5 = Date.now() > 0 ? 5 : 1; k.value = level; log.push(level, 1); console.log(k.half(), half(), log[0] / 2);
	`, lib: `
		export class Knob { value = 0; half() { return this.value / 2; } }
		/** @type {number[]} */
		export const log = []; export const half = () => log.map(v => v / 2).join();
	` }, '2.5 2.5,0.5 2.5'],
]));

test('a script takes the Promises, functions and classes of a typed module', t => compareAll(t, [
	['ports by name', { main: `
		import { PORTS } from './lib.js';
		for (const n of ['http', 'https'] as const) console.log(PORTS[n] === 443);
	`, lib: `export const PORTS = /** @type {const} */ ({ http: 80, https: 443 });` }, 'false', 'true'],
	['list of decimals', { main: `
		import { LIST } from './lib.js';
		console.log(LIST[1] === 0.7);
	`, lib: `export const LIST = /** @type {const} */ ([0.1, 0.7]);` }, 'true'],
	['function with a typed result', { main: `
		import { LEVELS } from './lib.js';
		const at = (k: 'low' | 'high'): i32 => LEVELS[k]; console.log(at('low'), at('high') === 5);
	`, lib: `export const LEVELS = /** @type {const} */ ({ low: 1, high: 5 });` }, '1 true'],
	['one Promise', { main: `
		import { wait } from './lib.js';
		const load = async (): Promise<1 | 5> => 5; console.log(await wait(load()));
	`, lib: `
		/** @param {Promise<number>} p */
		export const wait = async p => (await p) / 2;
	` }, '2.5'],
	['list of Promises', { main: `
		import { wait } from './lib.js';
		const load = async (): Promise<1 | 5> => 5; console.log(await wait([load(), load()]));
	`, lib: `
		/** @param {Promise<number>[]} l */
		export const wait = async l => { let s = 0; for (const p of l) s += await p; return s / 4; };
	` }, '2.5'],
	['override', { main: `
		import { Task } from './lib.js';
		class Urgent extends Task { override priority(): 3 | 5 { return 5; } }
		console.log(new Urgent().text(), new Task().text());
	`, lib: `export class Task { priority() { return 1; } text() { return 'p' + this.priority() / 2; } }` }, 'p2.5 p0.5'],
	['implements a JSDoc type', { main: `
		import { sum, type Task } from './lib.js';
		class High implements Task { priority(): 1 | 3 { return 3; } } console.log(sum([new High(), new High()]));
	`, lib: `
		/** @typedef {{ priority(): number }} Task */
		/** @param {Task[]} l */
		export const sum = l => l.reduce((a, t) => a + t.priority(), 0) / 2;
	` }, '3'],
	['colors', { main: `
		import { put } from './lib.js';
		const l: (0xff0000ff | 0x00ff00ff | null)[] = []; put(l, 0xff0000ff); put(l, null);
		console.log(l.map(c => c ?? 'none').join());
	`, lib: `
		/** @param {(0xff0000ff | 0x00ff00ff | null)[]} l @param {0xff0000ff | 0x00ff00ff | null} c */
		export const put = (l, c) => { l.push(c); };
	` }, '4278190335,none'],
	['masks', { main: `
		import { put } from './lib.js';
		const l: (0x80000000 | 0xffffffff | null)[] = []; put(l, 0x80000000); console.log(l.map(x => x ?? 0).join());
	`, lib: `
		/** @param {(0x80000000 | 0xffffffff | null)[]} l @param {0x80000000 | 0xffffffff | null} v */
		export const put = (l, v) => { l.push(v); };
	` }, '2147483648'],
	['text beside the number', { main: `
		import { put } from './lib.js';
		const l: (4000000000 | 5 | 'auto')[] = []; put(l, 5); console.log(l.map(x => x === 'auto' ? 0 : x - 5).join());
	`, lib: `
		/** @param {(4000000000 | 5 | 'auto')[]} l @param {4000000000 | 5 | 'auto'} v */
		export const put = (l, v) => { l.push(v); };
	` }, '0'],
	['then in a script', { main: `
		import { wait, ratio, text } from './lib.js';
		const load = async (v: 1 | 5): Promise<1 | 5> => v; const p = load(5), q = load(1);
		console.log(await wait(p), await ratio(q, p), await text(p), await wait(q));
	`, lib: `
		/** @param {Promise<number>} p */
		export const wait = p => p.then(v => v / 2);
		/** @param {Promise<number>} p @param {Promise<number>} q */
		export const ratio = async (p, q) => (await p) / (await q);
		/** @param {Promise<number>} p */
		export const text = async p => { const v = await p; return \`\${v} \${v === 5} \${[v].includes(5)} \${JSON.stringify({ v })} \${Math.max(v, 0.5)}\`; };
	` }, '2.5 0.2 5 true true {"v":5} 5 0.5'],
	['all in a script', { main: `
		import { all } from './lib.js';
		const load = async (v: 1 | 5): Promise<1 | 5> => v; const l = [load(1), load(5)];
		console.log(await all(l)); console.log(await all([load(5), load(1)]));
	`, lib: `
		/** @param {Promise<number>[]} l */
		export const all = async l => { const r = await Promise.all(l); return r[0] / r[1] + ' ' + r.join() + ' ' + r.reduce((a, b) => a + b, 0.5) + ' ' + r.indexOf(5) + ' ' + r.map(v => v / 2).join(); };
	` }, '0.2 1,5 6.5 1 0.5,2.5', '5 5,1 6.5 0 2.5,0.5'],
	['record with a Promise', { main: `
		import { show } from './lib.js';
		const load = async (v: 1 | 5): Promise<1 | 5> => v; const r = { ready: load(5), name: 'a' }; console.log(await show({ ready: load(1), name: 'b' }), await show(r));
	`, lib: `
		/** @param {{ ready: Promise<number>, name: string }} r */
		export const show = async r => r.name + (await r.ready) / 2;
	` }, 'b0.5 a2.5'],
	['Promise that comes back', { main: `
		import { pass, twice } from './lib.js';
		const load = async (v: 1 | 5): Promise<1 | 5> => v; const v: f64 = await pass(load(5)); console.log(v / 2, (await twice(load(5)))[1] / 2); pass(load(1)).then((x: f64) => console.log(x / 2)); const l: f64[] = []; l.push(await pass(load(5))); console.log(l[0] / 2);
	`, lib: `
		/** @param {Promise<number>} p */
		export const pass = p => p;
		/** @param {Promise<number>} p */
		export const twice = async p => { const v = await p; return [v, v]; };
	` }, '2.5 2.5', '0.5', '2.5'],
	['null and text beside', { main: `
		import { wait } from './lib.js';
		const load = async (b: boolean): Promise<1 | 5 | null> => b ? 5 : null; console.log(await wait(load(true)), await wait(load(false)));
	`, lib: `
		/** @param {Promise<number | null>} p */
		export const wait = async p => { const v = await p; return v === null ? 'none' : 'n' + v / 2; };
	` }, 'n2.5 none'],
	['decimals', { main: `
		import { wait } from './lib.js';
		const load = async (): Promise<0.1 | 0.7> => 0.1; console.log(await wait(load()));
	`, lib: `
		/** @param {Promise<number>} p */
		export const wait = async p => { const v = await p; return v + ' ' + (v === 0.1); };
	` }, '0.1 true'],
	['more overrides', { main: `
		import { Task, sorted } from './lib.js';
		class Urgent extends Task { override priority(): 3 | 5 { return 5; } override level(): 0.5 | null { return 0.5; } }
		class Low extends Task { override priority(): 3 | 5 { return 3; } }
		const l: Task[] = [new Urgent(), new Low(), new Task()]; for (const t of l) { const v = t.priority(); console.log(v / 2, t.weight(), t.text(), t.level()); const n: f64 = t.priority(); const m: i32 = i32(t.priority()); console.log(n / 2, m); }
		console.log(sorted([new Low(), new Urgent()]), new Urgent().priority() === 5); let sum = 0.0; for (const t of l) sum += t.priority(); console.log(sum / 2);
	`, lib: `
		export class Task { priority() { return 1; } weight() { return this.priority() / 2; } text() { return \`\${this.priority()} \${this.priority() === 5} \${[this.priority()].indexOf(5)}\`; }
		/** @returns {number | null} */
		level() { return null; } }
		/** @param {Task[]} l */
		export const sorted = l => l.reduce((a, t) => a + t.priority() / l[0].priority(), 0);
	` }, '2.5 2.5 5 true 0 0.5', '2.5 5', '1.5 1.5 3 false -1 null', '1.5 3', '0.5 0.5 1 false -1 null', '0.5 1', '2.666666666666667 true', '4.5'],
	['decimals', { main: `
		import { Task } from './lib.js';
		class Low extends Task { override duty(): 0.1 | 0.7 { return 0.1; } } const t: Task = new Low(); console.log(new Low().text(), t.duty(), t.duty() === 0.1);
	`, lib: `export class Task { duty() { return 0.5; } text() { return 'p' + this.duty() + (this.duty() === 0.1); } }` }, 'p0.1true 0.1 true'],
	['function values', { main: `
		import { go, type Job } from './lib.js';
		const level: 1 | 5 = 5; const a: Job = { run: () => level }; const run = (): 1 | 5 => 5; console.log(go(a), go({ run }), go({ run: () => level, stop: run })); const j = { run }; console.log(go(j));
	`, lib: `
		/** @typedef {{ run: () => number, stop?: () => number }} Job */
		/** @param {Job} j */
		export const go = j => j.run() / 2 + (j.stop ? j.stop() / 4 : 0);
	` }, '2.5 2.5 3.75', '2.5'],
	['list of functions', { main: `
		import { all, one } from './lib.js';
		const run = (): 1 | 5 => 5; const l = [run, (): 1 | 5 => 1]; console.log(all([run, run]), all(l), one(new Map([['a', run]])));
	`, lib: `
		/** @param {(() => number)[]} l */
		export const all = l => l.reduce((a, f) => a + f(), 0) / 4;
		/** @param {Map<string, () => number>} m */
		export const one = m => { const f = m.get('a'); return f ? f() / 2 : 0; };
	` }, '2.5 1.5 2.5'],
	['k1', { main: `
		import { Task } from './lib.js';
		class Urgent extends Task { override priority(): 3 | 5 { return 5; } } console.log(new Urgent().text());
	`, lib: `export class Task { priority() { return 1; } text() { return \`\${[this.priority()].indexOf(5)}\`; } }` }, '0'],
	['k2', { main: `
		import { go } from './lib.js';
		const run = (): 1 | 5 => 5; console.log(go({ run }));
	`, lib: `
		/** @typedef {{ run: () => number }} Job */
		/** @param {Job} j */
		export const go = j => { const l = [j.run(), 2]; l.push(j.run()); const m = { v: j.run() }; const s = new Set([j.run()]); let x = j.run(); x += 0.5; return l.join() + m.v / 2 + s.has(5) + x + Math.max(j.run(), 1) + (j.run() | 1) + l.includes(5); };
	` }, '5,2,52.5true5.555true'],
	['k3', { main: `
		import { go, then } from './lib.js';
		const run = async (): Promise<1 | 5> => 5; console.log(await go(run()), await then(run()));
	`, lib: `
		/** @param {Promise<number>} p */
		export const go = async p => { const l = [await p, 2]; l.push(await p); const m = { v: await p }; const s = new Set([await p]); let x = await p; x += 0.5; return l.join() + m.v / 2 + s.has(5) + x + Math.max(await p, 1) + ((await p) | 1) + l.includes(5); };
		/** @param {Promise<number>} p */
		export const then = p => p.then(v => [v, 2]).then(l => l[0] / l[1]);
	` }, '5,2,52.5true5.555true 2.5'],
]));

test('typed code cannot store other numbers into a record of a script', () => {
	const lib = '/** @type {{ v: 1 | 5 }} */ export const r = { v: 5 }; export const s = r;';
	for (const body of ['const f = (o: { v: u16 }): void => { o.v = 9; }; f(r);', 'const l: { v: i32 }[] = [r]; l[0]!.v = 9;', 'const f = (o: { v: f64 }): void => { o.v = 9; }; f(s);'])
		assert.throws(() => compileSource("import { r, s } from './lib.js'; " + body + ' console.log(r.v, s.v);', { fileName: 'main.ts', files: { 'lib.js': lib } }), /disjoint|not assignable/, body);
});

test('calculations, lists and tests with a shared decimal use f32 in typed code', t => compareAll(t, [
	['all', { main: `
		import { twice } from './lib.js'; type L = 'auto' | 0.1 | 0.7;
		{ const f = (r: 0.1 | 0.7, n: i32) => { const a = r * n; const b: f32 = r * n; return a === b && r * n === b && n * r === a && r - 0.1 === 0; }; console.log(f(0.1, 3), f(0.7, 3), twice(0.1)); }
		{ const f = (r: 0.1 | 0.7, n: f64) => r * n; console.log(f(0.1, 3), f(0.7, 3), twice(0.1)); }
		{ const f = (r: 0.1 | 0.7 | null, x: f32) => r === x || (r ?? x) === x; console.log(f(0.1, 0.1), f(null, 0.7), f(0.7, 0.1), twice(0.1)); }
		{ const l: (0.1 | 0.7)[] = [0.1, 0.7]; const m = l.map(r => r * 10); const k = l.map(r => r); console.log(m.join(), k.includes(0.1), l.indexOf(0.7), k.map(twice).join()); }
		{ const f = (r: 0.1 | 0.7, x: f32) => { switch (r) { case x: return 'x'; case 0.1: return 'low'; case 0.7: return 'high'; default: return 'none'; } }; console.log(f(0.1, 0.1), f(0.1, 0.5), f(0.7, 0.5), twice(0.1)); }
		{ const f = (r: 0.1 | 0.7 | null, x: f32) => { switch (r) { case x: return 'x'; case null: return 'null'; case 0.7: return 'high'; default: return 'none'; } }; console.log(f(0.1, 0.1), f(null, 0.5), f(0.7, 0.5), twice(0.1)); }
		{ const f = (r: 0.1 | 0.7, n: f64, x: f32) => { const l = [r, n], m = [r, x], k = [r, n, x], o = [r, 0.5]; return [l.includes(0.1), m.includes(0.1), k.includes(n), o.includes(0.1), l.length + m.length].join(); }; console.log(f(0.1, 0.05, 0.25), twice(0.1)); }
		{ const f = (r: L, x: f32) => { if (r === x) return 'same'; if (r === 'auto') return r; switch (r) { case x: return 'x'; case 0.1: return 'low'; default: return String(r * 10); } }; console.log(f('auto', 0.1), f(0.1, 0.1), f(0.7, 0.1), f(0.1, 0.7), x2(0.1), twice(0.1)); function x2(r: L) { return typeof r === 'string' ? 0 : r * 2; } }
		{ const f = (r: 0.1 | 0.7, n: f64, x: f32, on: boolean) => { const a = on ? r : n, b = on ? r : x, c = on ? r : 0.7; return [a === 0.1, b === x, c === 0.7, a === n].join(); }; console.log(f(0.1, 0.05, 0.1, true), f(0.1, 0.05, 0.1, false), twice(0.1)); }
		{ const f = (r: 0.1 | 0.7 | false, x: f32) => r === x || (r && r * 10 === 7); console.log(f(0.1, 0.1), f(false, 0.1), f(0.7, 0.1), twice(0.1)); }
		{ const f = (r: 0.1 | 0.7 | null, n: f64, x: f32) => [(r ?? n) === 0.1, (r ?? x) === x, (r ?? 0.7) === 0.7].join(); console.log(f(0.1, 0.05, 0.1), f(null, 0.1, 0.1), twice(0.1)); }
		{ const l: (0.1 | 0.7)[] = [0.1, 0.7]; const m = [...l, 0.1]; const x: f32 = 0.1; const k = [...l, 0.5]; console.log(m.indexOf(0.1), m.lastIndexOf(0.1), k.includes(0.7), m.join(), twice(m[0]! > 1 ? 0.7 : 0.1), x === m[0]); }
		{ const l: (0.1 | 0.7)[] = [0.1, 0.7]; const n: f64[] = [0.1]; const x: f32 = 0.7; const a = [...l, ...n], b = [...l, x], c = [...l, ...l], d = { rows: [...l, 0.5] }; console.log(a.join(), a.includes(0.1), b.indexOf(0.7), c.join(), c.indexOf(0.7), d.rows.join(), d.rows[1] === x, twice(0.1)); a.push(0.1); b.push(0.1); console.log(a.lastIndexOf(0.1), b.lastIndexOf(0.1)); }
		{ const l: (0.1 | 0.7)[] = [0.1, 0.7]; const s = new Set(l), t = new Set([...l, 0.5]), m = new Map(l.map(r => [r, r * 10] as const)); const x: f32 = 0.7; console.log(s.has(0.1), t.has(0.7), t.has(0.5), m.get(0.7) === x * 10, m.has(0.1), twice(0.1), [...t].join()); }
		{ const f = (r: 0.1 | 0.7, x: f32) => [r, x]; const g = (r: 0.1 | 0.7) => ({ rows: [r, 0.5], own: r }); const h = (r: 0.1 | 0.7): f64[] => [r, 0.5]; console.log(f(0.1, 0.1).lastIndexOf(0.1), g(0.7).rows.includes(0.7), g(0.7).own, h(0.1)[0] === 0.1, h(0.1).join(), twice(0.7)); }
		{ const f = async (r: 0.1 | 0.7) => r; const l = [await f(0.1), 0.5]; const v = await Promise.all([f(0.1), f(0.7)]); console.log(l.includes(0.1), v.includes(0.7), v[0] === 0.1, twice(v[1]!)); }
		{ const f = async (r: 0.1 | 0.7) => r; const v = await Promise.all([f(0.1), f(0.7)]); console.log(v.includes(0.7), v[1] === 0.7, v.indexOf(0.7), twice(v[1]!)); }
		{ const f = async (r: 0.1 | 0.7): Promise<0.1 | 0.7> => r; const v = await Promise.all([f(0.1), f(0.7)]); console.log(v.includes(0.7), v[1] === 0.7, v.indexOf(0.7), twice(v[1]!)); }
		{ const l: (0.1 | 0.7)[] = [0.1, 0.7]; const f = async (r: 0.1 | 0.7) => r; const v = await Promise.all(l.map(f)); const w = await Promise.all(l.map(async r => r)); const u = l.filter(r => r > 0.5); const s = new Set(v); console.log(v.includes(0.7), w.includes(0.1), u.includes(0.7), s.has(0.7), twice(0.1)); }
		{ const l: readonly (0.1 | 0.7)[] = [0.1, 0.7]; const has = (x: f32, y: f64) => [l.includes(0.7), l.indexOf(0.7), l.slice(1).includes(0.7), l.concat([0.1]).lastIndexOf(0.1), l.some(r => r === x), l.some(r => r === y), l.findIndex(r => r === x)].join(); console.log(has(0.7, 0.7), twice(0.1)); }
		{ const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7; const x: f32 = pick(true); console.log(x === pick(true), Math.max(x, 0.05) === Math.max(pick(true), 0.05)); }
		{ const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7; const x: f32 = pick(true); const list = [x, pick(true)]; console.log(list.includes(0.1), list.indexOf(0.1)); }
		{ const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7; const x: f32 = pick(true); switch (pick(true)) { case x: console.log('same'); break; default: console.log('other'); } }
		{ const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7; const half: f32 = pick(true) / 2.0; console.log(half === pick(true) / 2.0); }
		{ const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7; const x: f32 = 0.1; const on = 'abc'.length > 2; console.log((on ? pick(true) : x) === x); }
		{ const pick = (b: boolean): 'auto' | 0.1 | 0.7 => b ? 0.1 : 'auto'; const x: f32 = 0.1; console.log(x === pick(true)); }
	`, lib: `
		/** @param {0.1 | 0.7} r */
		export const twice = r => r * 2;
	` }, 'true false 0.2', '0.30000000000000004 2.0999999999999996 0.2', 'true true false 0.2', '1,7 true 1 0.2,1.4', 'x low high 0.2', 'x null high 0.2', 'true,true,true,true,4 0.2', 'auto same 7 low 0.2 0.2', 'true,true,false,false false,true,true,true 0.2', 'true false true 0.2', 'true,true,false true,true,true 0.2', '0 2 true 0.1,0.7,0.1 0.2 true', '0.1,0.7,0.1 true 1 0.1,0.7,0.1,0.7 1 0.1,0.7,0.5 true 0.2', '3 3', 'true true true true true 0.2 0.1,0.7,0.5', '1 true 0.7 true 0.1,0.5 1.4', 'true true true 1.4', 'true true 1 1.4', 'true true 1 1.4', 'true true true true 0.2', 'true,1,true,2,true,true,1 0.2', 'true true', 'true 0', 'same', 'true', 'true', 'true'],
]));

test('typed code reads and stores the decimals of a script', t => compareAll(t, [
	['enum calculation', { main: `
		import { twice } from './lib.js';
		import { Rate } from './dev.js';
		const f = (r: Rate) => { const x: f32 = r * 2; return x === r * 2; }; console.log(f(Rate.Low), f(Rate.High), twice(Rate.Low), Rate.Low === 0.1);
	`, dev: `export enum Rate { Low = 0.1, High = 0.7 }`, lib: `
		import { Rate } from './dev.js';
		/** @param {Rate} r */
		export const twice = r => r * 2;
	` }, 'true true 0.2 true'],
	['enum half', { main: `
		import { twice } from './lib.js';
		import { Rate } from './dev.js';
		const f = (r: Rate) => { const x: f32 = r * 2; return x === r * 2; }; console.log(f(Rate.Low), twice(Rate.Low), Rate.Low === 0.25);
	`, dev: `export enum Rate { Low = 0.25, High = 0.5 }`, lib: `
		import { Rate } from './dev.js';
		/** @param {Rate} r */
		export const twice = r => r * 2;
	` }, 'true 0.5 true'],
	['script tuple', { main: `
		import { rates } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7; let n = 0; for (const r of rates) if (r === pick(true)) n++; console.log(n, rates[0] === pick(true));
	`, lib: `export const rates = /** @type {const} */ ([0.1, 0.7]);` }, '1 true'],
	['script table', { main: `
		import { rates } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7; const f = (k: 'low' | 'high') => rates[k] === pick(true); console.log(f('low'), f('high'), rates.low === pick(true));
	`, lib: `export const rates = /** @type {const} */ ({ low: 0.1, high: 0.7 });` }, 'true false true'],
	['store by index', { main: `
		import { log, show } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7;
		log[0] = pick(true);
		console.log(show(), log[0] === 0.1);
	`, lib: `
		/** @type {number[]} */
		export const log = [0];
		export const show = () => log.join();
	` }, '0.1 true'],
	['store by plus', { main: `
		import { knob, show } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7;
		knob.value += pick(true);
		console.log(show());
	`, lib: `
		export const knob = { value: 0 };
		export const show = () => String(knob.value);
	` }, '0.1'],
	['store through second name', { main: `
		import { knob, show } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7;
		const k = knob;
		k.value = pick(true);
		console.log(show());
	`, lib: `
		export const knob = { value: 0 };
		export const show = () => String(knob.value);
	` }, '0.1'],
	['store by pattern', { main: `
		import { knob, show } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7;
		[knob.value] = [pick(true)];
		console.log(show());
	`, lib: `
		export const knob = { value: 0 };
		export const show = () => String(knob.value);
	` }, '0.1'],
	['constant of a script', { main: `
		import { rate } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7;
		console.log(pick(true) === rate);
	`, lib: `
		const on = 'abc'.length > 2;
		export const rate = on ? 0.1 : 0.7;
	` }, 'true'],
	['getter of a script', { main: `
		import { Knob } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7;
		console.log(new Knob().rate === pick(true));
	`, lib: `export class Knob { constructor() { this.on = true; } get rate() { return this.on ? 0.1 : 0.7; } }` }, 'true'],
	['getter of a script object', { main: `
		import { knob } from './lib.js';
		const pick = (b: boolean): 0.1 | 0.7 => b ? 0.1 : 0.7;
		console.log(pick(true) === knob.rate);
	`, lib: `
		class Knob { on = true; get rate() { return this.on ? 0.1 : 0.7; } }
		export const knob = new Knob();
	` }, 'true'],
]));

test('an enum in a record of a script comment keeps its type', t => compareAll(t, [
	['script writes the field', { main: `
		import { set } from './lib.js';
		import { Mode } from './dev.js';
		const own: { mode: Mode } = { mode: Mode.Slow }; set(own); console.log(own.mode === Mode.Fast, own.mode + 1, Mode[own.mode]);
	`, dev: `export enum Mode { Slow = 1, Fast = 5 }`, lib: `
		import { Mode } from './dev.js';
		/** @param {{ mode: Mode }} r */
		export const set = r => { r.mode = Mode.Fast; };
	` }, 'true 6 Fast'],
	['script writes a number', { main: `
		import { set } from './lib.js';
		import { Mode } from './dev.js';
		const own: { mode: Mode } = { mode: Mode.Slow }; set(own); console.log(own.mode === Mode.Fast, own.mode + 1, Mode[own.mode]);
	`, dev: `export enum Mode { Slow = 1, Fast = 5 }`, lib: `
		/** @param {{ mode: import('./dev.js').Mode }} r */
		export const set = r => { r.mode = 5; };
	` }, 'true 6 Fast'],
	['script class', { main: `
		import { Motor } from './lib.js';
		import { Mode } from './dev.js';
		const m = new Motor(); console.log(m.mode === Mode.Slow, m.go().mode === Mode.Fast, Mode[m.mode], m.mode + 1);
	`, dev: `export enum Mode { Slow = 1, Fast = 5 }`, lib: `
		import { Mode } from './dev.js';
		export class Motor { constructor() { /** @type {Mode} */ this.mode = Mode.Slow; } go() { this.mode = Mode.Fast; return this; } }
	` }, 'true true Fast 6'],
	['interface', { main: `
		import { next } from './lib.js';
		import { Mode, type Row } from './dev.js';
		const a: Row = { mode: Mode.Slow }; const b: Row = next(a); console.log(Mode[b.mode], Mode[next(b).mode]);
	`, dev: `
		export enum Mode { Slow = 1, Fast = 5 }
		export interface Row { mode: Mode }
	`, lib: `
		import { Mode } from './dev.js';
		/** @param {import('./dev.js').Row} r */
		export const next = r => ({ mode: r.mode === Mode.Slow ? Mode.Fast : Mode.Slow });
	` }, 'Fast Slow'],
	['list of rows', { main: `
		import { count } from './lib.js';
		import { Mode } from './dev.js';
		const rows: { mode: Mode }[] = [{ mode: Mode.Fast }, { mode: Mode.Slow }]; console.log(count(rows));
	`, dev: `export enum Mode { Slow = 1, Fast = 5 }`, lib: `
		import { Mode } from './dev.js';
		/** @param {{ mode: Mode }[]} rows */
		export const count = rows => rows.filter(r => r.mode === Mode.Fast).length;
	` }, '1'],
	['fraction enum', { main: `
		import { twice } from './lib.js';
		import { Rate } from './dev.js';
		const r: { rate: Rate } = { rate: Rate.Low }; console.log(twice(r), r.rate === Rate.Low);
	`, dev: `export enum Rate { Low = 0.1, High = 0.7 }`, lib: `
		import { Rate } from './dev.js';
		/** @param {{ rate: Rate }} r */
		export const twice = r => r.rate * 2;
	` }, '0.2 true'],
	['optional field', { main: `
		import { show } from './lib.js';
		import { Mode } from './dev.js';
		console.log(show({ n: 1 }), show({ mode: Mode.Fast, n: 2 }));
	`, dev: `export enum Mode { Slow = 1, Fast = 5 }`, lib: `
		import { Mode } from './dev.js';
		/** @param {{ mode?: Mode, n: number }} r */
		export const show = r => r.mode === undefined ? 'none' : Mode[r.mode] + r.n;
	` }, 'none Fast2'],
	['text enum', { main: `
		import { load } from './lib.js';
		import { Mode } from './dev.js';
		const r: { mode: Mode } = load(); r.mode = Mode.Slow; console.log(r.mode);
	`, dev: `export enum Mode { Slow = 's', Fast = 'f' }`, lib: `
		import { Mode } from './dev.js';
		/** @returns {{ mode: Mode }} */
		export const load = () => ({ mode: Mode.Fast });
	` }, 's'],
]));

// A script stores the 5 of Mode.Fast as an f64. The typed module reads it as the i32 of its enum.
test('a typed module calculates with the enum that a script has stored', t => compareAll(t, [
	['a choice of members', { main: `
		import { make } from './lib.js';
		import { Mode, show, type Row } from './dev.js';
		const row: Row = make(true); console.log(row.mode + 1, show(row.mode), Mode[make(false).mode]);
		row.mode = Mode.Slow; console.log(row.mode + 1);
	`, dev: `
		export enum Mode { Slow = 1, Fast = 5 }
		export interface Row { mode: Mode }
		export const show = (m: Mode): string => Mode[m] + (m + 1);
	`, lib: `
		import { Mode } from './dev.js';
		/** @param {boolean} on */
		export const make = on => ({ mode: on ? Mode.Fast : Mode.Slow });
	` }, '6 Fast6 Slow', '2'],
	['one member', { main: `
		import { slow } from './lib.js';
		import { show, type Row } from './dev.js';
		const row: Row = slow; console.log(row.mode + 1, show(row.mode));
	`, dev: `
		export enum Mode { Slow = 1, Fast = 5 }
		export interface Row { mode: Mode }
		export const show = (m: Mode): string => Mode[m] + (m + 1);
	`, lib: `
		import { Mode } from './dev.js';
		export const slow = { mode: Mode.Slow, id: 3 };
		slow.mode = 5;
	` }, '6 Fast6'],
	['a member or null', { main: `
		import { find } from './lib.js';
		import type { Mode } from './dev.js';
		const row: { mode: Mode | null } = find(3); console.log(row.mode === null ? 0 : row.mode + 1, find(1).mode === null);
	`, dev: `
		export enum Mode { Slow = 1, Fast = 5 }
		export interface Row { mode: Mode }
		export const show = (m: Mode): string => Mode[m] + (m + 1);
	`, lib: `
		import { Mode } from './dev.js';
		/** @param {number} n */
		export const find = n => { const mode = n > 2 ? Mode.Fast : null; return { mode }; };
	` }, '6 true'],
	['a class', { main: `
		import { Motor } from './lib.js';
		import { show, type Row } from './dev.js';
		const motor = new Motor(), row: Row = motor; motor.go(); console.log(show(row.mode), row.mode + 1, motor.level());
	`, dev: `
		export enum Mode { Slow = 1, Fast = 5 }
		export interface Row { mode: Mode }
		export const show = (m: Mode): string => Mode[m] + (m + 1);
	`, lib: `
		import { Mode } from './dev.js';
		export class Motor { mode = Mode.Slow; go() { this.mode = Mode.Fast; } level() { return this.mode * 0.5; } }
	` }, 'Fast6 6 2.5'],
	['a callback', { main: `
		import { each } from './lib.js';
		each(row => { console.log(row.mode + 1); });
	`, dev: `
		export enum Mode { Slow = 1, Fast = 5 }
		export interface Row { mode: Mode }
		export const show = (m: Mode): string => Mode[m] + (m + 1);
	`, lib: `
		import { Mode } from './dev.js';
		/** @param {(row: { mode: Mode }) => void} run */
		export const each = run => { const row = { mode: Mode.Slow }; run(row); run({ mode: Mode.Fast }); };
	` }, '2', '6'],
	['an enum with fractions', { main: `
		import { set } from './lib.js';
		import { Rate } from './dev.js';
		const own: { rate: Rate } = set; console.log(own.rate + 1, Rate[own.rate], own.rate === Rate.High);
	`, dev: `export enum Rate { Low = 0.25, High = 0.75 }`, lib: `
		import { Rate } from './dev.js';
		export const set = { rate: Rate.Low };
		set.rate = Rate.High;
	` }, '1.75 High true'],
]));
