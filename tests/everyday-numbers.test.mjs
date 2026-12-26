// SilicTS programs that mix numbers with texts, null, records and Promises. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

test('a number beside text or null keeps its type in dictionaries, tuples and shared fields', t => compareTyped(t, `
	type V = f64 | string; const text = (v: V) => typeof v === 'number' ? '#' + v / 2 : v, config: Record<string, V> = { rate: 0.3, name: 'x' };
	for (const k of Object.keys(config)) console.log(k, text(config[k]!));
	class Store { private d: Record<string, V> = {}; set(k: string, v: V) { this.d[k] = v; return this; } get(k: string, or: V): V { return k in this.d ? this.d[k]! : or; } }
	const store = new Store().set('a', 0.1); console.log(store.get('a', 0), store.get('b', 'none'));
	interface Net { ssid: string; channel: f64 } const net: Net = { ssid: 'x', channel: 6 }, read = (k: keyof Net): V => net[k], rows: [string, V][] = []; for (const k of ['ssid', 'channel'] as const) rows.push([k, net[k]]);
	console.log(text(read('ssid')), text(read('channel')), text(rows[1]![1]));
	type Level = 0 | 1 | 2 | 'auto'; type Device = { k: 'fan'; level: Level } | { k: 'lamp'; level: Level; color: i32 }; const percent = (l: Level) => l === 'auto' ? -1 : l * 50;
	const devices: Device[] = [{ k: 'fan', level: 1 }, { k: 'lamp', level: 'auto', color: 1 }], now: { [name: string]: Level } = { fan: 1 }; now.fan = 2;
	console.log(devices.map(d => percent(d.level)).join(), percent(now.fan!)); class A { v: V = 1; } class B { v: V = 'q'; } for (const x of [new A(), new B()] as (A | B)[]) console.log(text(x.v));
	type Scale = 0.5 | 1 | 'fit'; const px = (s: Scale): f32 => s === 'fit' ? 100 : s * 10, images: { name: string; scale: Scale }[] = [{ name: 'a', scale: 0.5 }, { name: 'b', scale: 'fit' }];
	for (const { name, scale } of images) console.log(name, px(scale)); const scales = new Map<string, Scale>([['a', 1], ['b', 'fit']]), pairs: [string, Scale][] = [['a', 0.5], ['b', 'fit']];
	console.log([...scales].map(([k, s]) => k + px(s)).join(), pairs.map(p => px(p[1])).join()); const { scale } = images[0]!, pick = ([, s]: [string, Scale]) => px(s); console.log(px(scale), pick(['q', 1]));
	type Json = string | f64 | boolean | null | Json[] | { [k: string]: Json };
	function encode(j: Json): string { if (j === null) return 'null'; if (typeof j === 'string') return "'" + j + "'"; if (typeof j !== 'object') return String(j); if (Array.isArray(j)) return '[' + j.map(encode).join() + ']'; const o: string[] = []; for (const k of Object.keys(j)) { const v = j[k]; if (v !== undefined) o.push(k + ':' + encode(v)); } return '{' + o.join() + '}'; }
	console.log(encode({ a: 1, b: [true, null, 'x', 2.5], c: { d: 'y' } }));
`, ['rate #0.15', 'name x', '0.1 none', 'x #3 #3', '50,-1 100', '#0.5', 'q', 'a 5', 'b 100', 'a10,b100 5,100', '5 10', "{a:1,b:[true,null,'x',2.5],c:{d:'y'}}"], () => {}));

test('a search and a fold work on lists that hold more than one type', t => compareTyped(t, `
	const slots: (i32 | null)[] = [null, 4, null], mixed: (f32 | string)[] = [1, 'auto', 2.5], gains = [0.5, 1, 2] as const, reals = [0.5, 1.0, 2] as const, modes = [1, 'auto', 5] as const, tuple: [f32, string, i32] = [0.5, 'a', 3];
	console.log(slots.indexOf(4), slots.includes(5), mixed.includes(2.5), mixed.indexOf(1), slots.lastIndexOf(null));
	console.log(gains.includes(0.5), gains.indexOf(2), gains.indexOf(1), reals.includes(1.0), modes.includes(5), modes.indexOf('auto'), tuple.includes(0.5), tuple.includes(3));
	type Level = 0.5 | 1 | 'max'; const list: i32[] = [3, 9, 5], levels: Level[] = [0.5, 1], real: f64[] = [0.1, 0.7, 0.3], none = (): f64 | null => null, half = (l: Level) => l === 'max' ? 0 : l / 2;
	const best = real.reduce((a, x) => a === null || x > a ? x : a, null as f64 | null), top = list.reduce((a, x) => a === null || x > a ? x : a, null as i32 | null), first = real.reduce((a, x) => a ?? x, none());
	console.log(best, top, first, half(levels.reduce((a, x) => a === 'max' ? x : a, 'max' as Level)), list.reduce((a, x) => typeof a === 'string' ? x / 2.0 : a + x, 'none' as f64 | string));
`, ['1 false true 0 2', 'true 2 1 true true 1 true true', '0.7 9 0.1 0.25 15.5'], () => {}));

test('a callback can return the record that it received or a new one', t => compareTyped(t, `
	interface Todo { id: i32; done: boolean; note?: string } interface Best { name: string | null; n: i32 } type Change = (t: Todo) => Todo;
	const finish = (l: readonly Todo[], id: i32): Todo[] => l.map(t => t.id === id ? { id: t.id, done: true } : t), noted = (l: Todo[]): Todo[] => l.map(t => t.id === 1 ? { id: 1, done: t.done, note: 'new' } : t);
	const todos: Todo[] = [{ id: 1, done: false }, { id: 2, done: false, note: 'x' }]; console.log(finish(todos, 2).map(t => t.done).join(), noted(todos).map(t => t.note ?? '-').join());
	const best = ['a', 'bbb', 'cc'].reduce<Best>((a, x) => x.length > a.n ? { name: x, n: x.length } : a, { name: null, n: 0 }), reset: Change = t => t.done ? { id: t.id, done: false } : t; console.log(best.name ?? 'none', best.n, reset({ id: 1, done: true }).done);
	class Store { state: Todo = { id: 0, done: false }; update(f: Change) { this.state = f(this.state); } } const store = new Store(); store.update(s => s.id > 3 ? s : { id: s.id + 1, done: true }); console.log(store.state.done, store.state.id);
	const load = async (id: i32): Promise<Todo> => ({ id, done: id > 0 }), safe = (id: i32): Promise<Todo> => load(id).then(r => r.done ? r : { id: 0, done: true }); console.log((await safe(5)).id, (await safe(-1)).done);
	const find = (id: i32) => todos.find(t => t.id === id) ?? { id, done: true }, text = (t: Todo) => t.id + (t.done ? 'x' : '.'), show = (o: { t?: Todo }) => { const { t = { id: 9, done: true } } = o; return text(t); }; console.log(text(find(2)), text(find(7)), show({}), show({ t: todos[0]! }));
	interface Link { id: i32; next: string | null } const link = (l: Link) => l.id + (l.next ?? '.'); console.log([{ id: 1, next: 'a' }, { id: 2, next: null }].map(link).join(), [{ id: 1, done: true }, { id: 2, done: true }].map(text).join());
	for (const l of [{ id: 1, next: 'a' }, { id: 2, next: null }]) console.log(link(l)); for (const t of [{ id: 1, done: true, note: 'a' }, { id: 2, done: false }]) console.log(text(t)); for (const t of [{ id: 3, done: true }] as Todo[]) console.log(text(t));
	enum K { X, Y } const table: Record<K, { on: boolean; gain?: f32 }> = { [K.X]: { on: true, gain: 0.5 }, [K.Y]: { on: false } }; console.log(table[K.X].gain ?? 0, table[K.Y].on);
	const ok = <T>(value: T) => ({ ok: true, value }), real = (x: f64) => 't' + x; class Signal<T> { constructor(private now: T) {} get value() { return this.now; } set value(v: T) { this.now = v; } } const signal = new Signal<f64>(20.5); signal.value = 5; console.log(real(ok<f64>(2.5).value), real(signal.value));
`, ['false,true new,x', 'bbb 3 false', 'true 1', '5 true', '2. 7x 9x 1.', '1a,2. 1x,2x', '1a', '2.', '1x', '2.', '3x', '0.5 false', 't2.5 t5'], () => {}));

test('a stored Promise delivers the number type that its function returns', t => compareTyped(t, `
	async function capped(raw: i32) { await Promise.resolve(); if (raw > 4095) return 4095; return raw; } async function limit(x: f32) { await Promise.resolve(); if (x < 0) return 0; return x; }
	class Repo { stock = new Map<string, i32>([['a', 5], ['b', 8]]); async count(id: string) { await Promise.resolve(); return this.stock.get(id) ?? 0; } } class Service { constructor(private repo: Repo) {} count(id: string) { return this.repo.count(id); } }
	class Reader { private pending: Promise<i32> | null = null; private async load(n: i32) { await Promise.resolve(); if (n > 9) return 9; return n; } get(n: i32) { return this.pending ??= this.load(n); } }
	const job = capped(4), jobs = [100, 5000].map(raw => capped(raw)), service = new Service(new Repo()), yes = Date.now() > 0; let sum = 0; sum += await job; for (const j of jobs) sum += await j; for await (const v of [capped(1), capped(5000)]) sum += v;
	for (const id of ['a', 'b', 'c']) sum += await service.count(id); sum += await new Reader().get(4); const all = await Promise.all([1, 2].map(raw => capped(raw))); for (let i = 0; i < all.length; i++) sum += all[i]!; console.log(sum);
	async function warm() { await Promise.resolve(); return yes ? 2.5 : undefined; } console.log(await (yes ? warm() : Promise.resolve(0)), await (yes ? limit(2.5) : Promise.resolve(0)) * 2);
	console.log(await limit(4).then(x => new Promise<typeof x>(r => r(x))));
`, ['8315', '2.5 5', '4'], () => {}));

test('Promises of two number types can stand beside each other', t => compareTyped(t, `
	const warm = async (): Promise<f32> => 21.5, count = async (): Promise<i32> => 7, tasks = [warm(), count()]; await Promise.all(tasks); await Promise.all(['t', 'c'].map(k => k === 't' ? warm() : count()));
	class Pump { on = false; async start() { await Promise.resolve(); this.on = true; return Date.now(); } async stop() { await Promise.resolve(); this.on = false; return 1; } } const pump = new Pump(); for (let i = 0; i < 2; i++) { await (pump.on ? pump.stop() : pump.start()); console.log(pump.on); }
	function read(name: string) { return name === 'temp' ? warm() : count(); } for (const name of ['temp', 'count']) console.log(\`\${name}: \${await read(name)}\`); async function start(k: i32) { if (k === 0) return warm(); return count(); } console.log(await start(0), await start(1));
	class Fault implements Error { readonly name = 'Fault'; constructor(readonly message: string, readonly code: i32) {} } const risky = async (ok: boolean): Promise<f32> => { if (!ok) throw new Fault('open', 3); return 21.5; }, small = async (n: i32): Promise<u8> => { if (n > 9) throw new Error('nack'); return n * 20; };
	for (const ok of [true, false]) { const p = risky(ok).then(v => v * 2, e => e instanceof Fault ? e.code : -1); console.log(await p); } for (const n of [5, 12]) console.log(await small(n).then(v => v, () => 0), await small(n).then(v => v, () => 0.5));
	const last = 0.5; console.log(await count().catch(() => last), await warm().catch(() => count()));
`, ['true', 'false', 'temp: 21.5', 'count: 7', '21.5 7', '43', '3', '100 100', '0 0.5', '7 21.5'], () => {}));

test('optional numbers of one type compare exactly, and with one instruction', async t => {
	await compareTyped(t, `
		const nan: f32 = 0 / 0.0, f = (x: f32 | null, y: f32 | null) => [x === y, x !== y, x == y, x != y].join(), g = (x: i64 | null, y: i64 | undefined) => [x == y, x === y].join(), h = (x: u64 | undefined, y: u64) => [x === y, y !== x, x == y].join();
		console.log(f(null, null), f(nan, nan), f(0.5, 0.5), f(-0.0, 0.0), f(null, 0.0)); console.log(g(null, undefined), g(9007199254740993, 9007199254740993), g(9007199254740993, 9007199254740992), g(null, 5)); console.log(h(18446744073709551615, 18446744073709551615), h(undefined, 0));
		const d = (x: f64 | null, y: f64 | null) => [x === y, x == y].join(), c = (x: i32 | null) => [x === 0, x !== 5, 5 === x].join(), k = (x: f32 | undefined) => [x === 0.1, x == 2, x !== 0].join(); console.log(d(null, null), d(0.1, 0.1), d(null, 0), c(0), c(5), c(null), k(undefined), k(0.1), k(2));
		const m = new Map<string, i32>([['a', 1]]), want: i32 = 1, l: (i16 | null)[] = [null, 3, -4, -4]; let n = 0, last: i16 | null = null; for (const x of l) { if (x !== last) n++; last = x; } console.log(m.get('a') === want, m.get('b') === want, n, l.findIndex(x => x === -4));
		const p = (s: string) => i32.parse(s); console.log(p('5') === p('5'), p('5') === p('6'), p('') === p('z'), p('7') === 7);
	`, ['true,false,true,false false,true,false,true true,false,true,false true,false,true,false false,true,false,true', 'true,false true,true false,false false,false', 'true,false,true false,true,false', 'true,true true,true false,false true,true,false false,false,true false,true,false false,false,true true,false,true false,true,true', 'true false 2 2', 'true false true true'], () => {});
	const size = type => compileSource(`const l: (${type})[] = [1, null, 1]; let n = 0, last: ${type} = null; for (const x of l) { if (x !== last) n++; if (x === 1) n++; last = x; } console.log(n);`, { fileName: 'size.ts' }).length;
	assert(size('i32 | null') < size('f64 | null'));
});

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

test('text shows a number of a list or record that stores more than one type', t => compareTyped(t, `
	const pair = [1, 0.5] as const, rows = [{ v: 1 }, { v: 0.5 }] as const, tuples = [[3, 5], [1, 0.5]] as const; for (let i = 0; i < 2; i++) console.log(String(pair[i]));
	for (const r of rows) console.log(String(r.v)); for (const [a, b] of tuples) console.log(a / 2.0, String(b)); interface A { t: 'a'; v: 0.5 | 5 } interface B { t: 'b'; v: 1 | 3 } const show = (x: A | B) => String(x.v); console.log(show({ t: 'a', v: 5 }), show({ t: 'b', v: 3 }));
`, ['1', '0.5', '1', '0.5', '1.5 5', '0.5 0.5', '5 3'], () => {}));

test('a test of a fixed number leaves its storage, also beside a text or null', t => compareTyped(t, `
	type Speed = 0.5 | 5 | 'auto'; type Gain = 0.5 | 2 | null; const yes = Date.now() > 0, speed: Speed = yes ? 5 : 'auto', gain: Gain = yes ? 2 : null, all: Speed[] = [5, 'auto', 0.5], kept: Speed[] = [speed]; for (const x of all) if (x !== 0.5) kept.push(x);
	const r: { speed: Speed } = { speed }, set = new Set<Gain>(), map = new Map<string, Gain>(); set.add(gain); map.set('a', gain); const same = (g: Gain) => g === 2; console.log(kept.join(), r.speed, set.has(2), map.get('a') ?? 0, same(gain));
	const v: 0.5 | 5 | undefined = yes ? 5 : undefined, [d] = [v], list = [d]; console.log(d! * 2, list[0]! * 2); function f(a: 0.5 | 5 | null, b: 0.5 | 5 | null) { if (a === 0.5) return 0; const [x, y] = [b, a]; return (x ?? 1) * 2 + (y ?? 1); } console.log(f(5, 0.5), f(null, null));
	const g = (a: Speed) => { if (a === 0.5) return 0; const [x] = [a]; return x === 'auto' ? 1 : x * 2; }; console.log(g(5), g('auto'), g(0.5));
	const S = [0.5, 1, 2] as const, at = (m: 0.5 | 1 | 2) => S.indexOf(m), has = (m: 0.5 | 2 | null) => m !== null && S.includes(m); console.log(at(2), at(0.5), has(2), has(null));
	const o: (1 | 3)[] = [], pick = (x: 1 | 3) => Promise.resolve(x); o.push(await pick(3)); const [w] = await Promise.all([Promise.resolve(pick(1))]); o.push(w); console.log(o.join());
`, ['5,5,auto 5 true 2 true', '10 10', '6 3', '10 1 0', '2 0 true false', '3,1'], () => {}));

test('a search in a tuple compares a constant with all its digits', t => compareTyped(t, `
	const t: [i32, f64] = [1, 0.1], u: [string, f64] = ['a', 0.1], w: [f32, f64] = [0.5, 0.7], n: [i32, f64] = [1, -0.1], a: f64 = 0.1, b: f64 = 0.2;
	console.log(t.indexOf(0.1), t.includes(0.1), t.lastIndexOf(1), u.indexOf(0.1), w.indexOf(0.7), w.indexOf(0.5), n.indexOf(-0.1), n.includes(0.1)); const at = (l: [i32, f64], v: f64) => l.indexOf(v) + l.indexOf(0.3); console.log(at([1, 0.3], 0.3));
	console.log([[a], [a]].map(([x]) => x!).join(), [[a, b], [b, a]].map(([x, y]) => x! - y!).join(), [[a], []].map(([x = 1.5]) => x).join());
`, ['1 true 0 1 1 0 1 false', '2', '0.1,0.1 -0.1,0.1 0.1,1.5'], () => {}));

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

test('typed code copies the fixed numbers of a script record', () => {
	const files = { 'lib.js': '/** @returns {{ mode: 1 | 2 }} */ export const make = () => ({ mode: 2 });\n/** @param {{ mode: 1 | 2 }} r */ export const half = r => r.mode / 2;' };
	for (const body of ['const r: { mode: 1 | 2 } = make(); console.log(r.mode);', 'const r: { mode: 1 | 2 } = { mode: 2 }; console.log(half(r));'])
		assert.throws(() => compileSource("import { make, half } from './lib.js'; " + body, { fileName: 'main.ts', files }), /a record of a JavaScript file stores its numbers as f64, so copy the fields/, body);
});

test('a getter returns its number in the storage of its place', t => compareTyped(t, `
	type Level = 0.5 | 5; const yes = Date.now() > 0; const a: { readonly m: Level | undefined } = { get m() { return yes ? 5 : undefined; } }, r = a.m; console.log(r === undefined ? 'u' : r / 4.0);
	const b: { readonly m: Level | null } = { get m() { return yes ? 5 : null; } }, c: { readonly m: f32 } = { get m() { return 5; } }; console.log((b.m ?? 0) / 4.0, c.m / 4);
	let count = 0, level: Level = 5; const d: { readonly half: f64; readonly twice: i32; add(v: i32): void } = { get half() { return count; }, get twice() { return count * 2; }, add(v) { count += v; } }; d.add(3); console.log(d.half / 2, d.twice / 4);
	const e: { m: Level } = { get m() { return level; }, set m(v) { level = v; } }; e.m = 0.5; console.log(e.m / 2, level);
`, ['1.25', '1.25 1.25', '1.5 1', '0.25 0.5'], () => {}));
