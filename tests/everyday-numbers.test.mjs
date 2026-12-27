// SilicTS programs that mix numbers with texts, null, records and Promises. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';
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

test('a getter returns its number in the storage of its place', t => compareTyped(t, `
	type Level = 0.5 | 5; const yes = Date.now() > 0; const a: { readonly m: Level | undefined } = { get m() { return yes ? 5 : undefined; } }, r = a.m; console.log(r === undefined ? 'u' : r / 4.0);
	const b: { readonly m: Level | null } = { get m() { return yes ? 5 : null; } }, c: { readonly m: f32 } = { get m() { return 5; } }; console.log((b.m ?? 0) / 4.0, c.m / 4);
	let count = 0, level: Level = 5; const d: { readonly half: f64; readonly twice: i32; add(v: i32): void } = { get half() { return count; }, get twice() { return count * 2; }, add(v) { count += v; } }; d.add(3); console.log(d.half / 2, d.twice / 4);
	const e: { m: Level } = { get m() { return level; }, set m(v) { level = v; } }; e.m = 0.5; console.log(e.m / 2, level);
`, ['1.25', '1.25 1.25', '1.5 1', '0.25 0.5'], () => {}));

test('an i32 beside a fixed fraction, a text or null takes a storage for both', t => compareTyped(t, `
	type V = 0.5 | 2.5 | 'a'; const f = (): V => 2.5, n: i32 = 7, yes = f() === 2.5, r: { v: V } = { v: 2.5 }, q: { v: 0.5 | 2.5 } = { v: 2.5 };
	const g = (b: boolean) => b ? { v: n } : { v: f() }, h = (b: boolean) => { if (b) return [n]; return [f()]; }, k = [{ v: n }, { ...r }], m = new Map([['a', { v: n }], ['b', { v: f() }]]);
	console.log(g(false).v, h(false)[0], k[1]!.v, k[0]!.v, m.get('b')?.v, [f(), n][0], [[n], [f()]][1]![0], (yes ? { v: f() } : { v: n }).v);
	const pick = (b: boolean) => b ? n : f(), later = async (b: boolean) => b ? n : f(), o: { a?: V } = { a: 2.5 }; console.log(pick(false), await later(false), o.a ?? n, new Set([f(), n]).has(2.5));
	const w: f64 = 7, l = [{ v: w }, { v: q.v }]; l[1]!.v = 0.1; console.log(l[1]!.v, q.v, [...[2.5 as 0.5 | 2.5], 9][0]); enum M { A, B = 4 } const e: { m: M } = { m: M.B }, t = [{ m: 2.5 }, { m: e.m }]; console.log(t[1]!.m / 8, t[0]!.m);
	function* some(): Generator<1 | 5 | null> { yield null; yield 5; } const u: (f64 | null)[] = [...some()], z: (i32 | null)[] = [null, 5], y: (f64 | null)[] = [...z.values(), 0.5]; console.log(u[0], u[1]! / 2, y[0], y[1]! / 2);
`, ['2.5 2.5 2.5 7 2.5 2.5 2.5 2.5', '2.5 2.5 2.5 true', '0.1 2.5 2.5', '0.5 2.5', 'null 2.5 null 2.5'], () => {}));

test('a filtered or found constant has the storage of its list', t => compareTyped(t, `
	enum M { A = 1, B = 4 } const l: (f64 | null)[] = [0.25, 5, null], e: (M | null)[] = [M.B, null]; const five = l.filter(x => x === 5), low = l.filter(x => x === 0.25), v = l.find(x => x === 5);
	console.log(five[0] === 5, five[0]! / 2, low[0]! * 2, v === 5, v! / 2, l.find(x => x === null) === null, e.filter(x => x === M.B)[0] === M.B);
	const o = { m: l.filter(x => x === 5) }, set = new Set(five), more = [...five, 7], [a] = five; console.log(o.m[0] === 5, set.has(5), more[0]! / 2, a === 5, five.map(x => x / 4).join(), five.reduce((n, x) => n + x / 2, f64(0.5)));
	const g = async () => l.filter(x => x === 5), k: (f64 | null)[] = l.filter(x => x === 5); console.log((await g())[0] === 5, k[0]! / 2, five.at(0) === 5, five.indexOf(5)); for (const x of l.filter(x => x === 0.25)) console.log(x * 2);
`, ['true 2.5 0.5 true 2.5 true true', 'true true 2.5 true 1.25 3', 'true 2.5 true 0', '0.5'], () => {}));

test('a list of constants spreads over parameters of different types', t => compareTyped(t, `
	const k = [1.0, 4.0] as const, n = [2, 0.5] as const, p = ['a', 'b'] as const, w: readonly [i32, i32] = [1, 2]; const mix = (a: f32, b: f32, c: i32 = 3) => a / b + c, range = () => [1.0, 4.0] as const;
	console.log(mix(...k), mix(...k, 9), mix(...range(), 1)); const f = (a: i32, b: f32) => a + b, g = (s: string, t: string, a: i32, x: f64) => s + t + a + ':' + x, h = (a: i32, b: i32, c: f64) => a + b + c;
	console.log(f(...n), g(...p, 9, 0.5), g('q', ...['r', 2] as const, 0.25), h(...w, 1), h(3, ...[4] as const, 0.5)); class P { constructor(readonly a: f32, readonly b: f32) {} } console.log(new P(...k).a / 2);
`, ['3.25 9.25 1.25', '2.5 ab9:0.5 qr2:0.25 4 7.5', '0.5'], () => {}));

test('a helper stores a constant with the storage of its Map', t => compareTyped(t, `
	type V = 0.5 | 5 | null; const put = <V>(m: Map<string, V>, k: string, v: V) => { m.set(k, v); }, get = <V>(m: Map<string, V>, k: string, d: V): V => m.get(k) ?? d; const m = new Map<string, V>(), n = new Map<string, 0.5 | 5>();
	put(m, 'a', 0.5); put(m, 'b', 5); put(m, 'c', null); put(n, 'b', 5); console.log(m.get('a'), m.get('b'), m.get('c'), n.get('b'), get(m, 'a', 5), get(m, 'q', 5), get(n, 'b', 0.5));
`, ['0.5 5 null 5 0.5 5 5'], () => {}));

test('a callback gives its result one storage', t => compareTyped(t, `
	const big = Date.now() > 5; function run<T>(f: () => T): T { return f(); } console.log(run(() => big ? 2.0 : 1.0), [1, 2].map(n => n > 1 ? 1.5 : n > 0 ? null : 2.5).join());
`, ['2 ,1.5'], () => {}));

test('a fold starts with the type of its named callback', t => compareTyped(t, `
	const add = (a: f64, b: f64) => a + b, l: f64[] = [0.5, 0.25], i: i32[] = [1, 2]; const mul = (a: f64, n: i32) => a + n / 4.0; console.log(l.reduce(add, 0), i.reduce(mul, 0), i.reduce((a, n) => a + n, 0), l.reduce(add));
`, ['0.75 0.75 3 0.75'], () => {}));

test('a loop reads the numbers of a class with its own iterator', t => compareTyped(t, `
	const lv = (): 1 | 5 => 5; class L { *[Symbol.iterator](): Generator<i32> { yield 3; yield 4; } } class F { *[Symbol.iterator](): Generator<0.5 | 5> { yield 0.5; yield 5; } } class U { n = 2; *[Symbol.iterator](): Generator<i32> { yield this.n; yield 7; } }
	class R<T> { constructor(private l: T[]) {} *[Symbol.iterator](): Generator<T> { for (const v of this.l) yield v; } } class C { i = 0; next(): IteratorResult<0.5 | 5> { return this.i++ < 2 ? { done: false, value: 5 } : { done: true, value: undefined }; } [Symbol.iterator](): Iterator<0.5 | 5> { return this; } }
	const sums = [0.0, 0.0, 0.0, 0.0, 0.0]; for (const v of new L()) sums[0] += v / 2.0; for (const v of new F()) sums[1] += v / 2.0; for (const v of new U()) sums[2] += v / 2.0; for (const v of new R([lv(), lv()])) sums[3] += v / 4.0; for (const v of new C()) sums[4] += v / 4.0; const [a, b] = new F(), l = [...new F()]; console.log(sums.join(), a, b, l[1]! / 2.0, new Set(new F()).has(5));
`, ['3.5,2.75,4.5,2.5,2.5 0.5 5 2.5 true'], () => {}));

test('a list that copies fixed fractions beside other numbers keeps the fractions', t => compareTyped(t, `
	type F = 0.5 | 2.5; const half = (): F => 2.5, f: F[] = [0.5, half()], l: (1 | 5)[] = [1, 5], a: i32[] = [7], b: f64[] = [0.1], n: i32 = 7, w: f64 = 0.1, u: u8 = 200, open: (0.5 | null)[] = [0.5, null];
	console.log([...f, 9].join(), [9, ...f].join(), [...f, n].join(), [n, ...f, ...l].join(), [...l, ...f, 9].join(), [...l, ...f].join());
	console.log([...f, ...a].join(), [...a, ...f].join(), [...b, ...f].join(), [...l, ...b].join(), [w, ...f, ...l].join(), [u, ...f].join(), [...open, 9].join());
	const o = { l: [...f, 9] }, g = (b: boolean) => b ? [...open, n] : [n, null], m = new Map<string, F>([['a', 2.5]]); console.log(o.l[1], g(true)[0], g(false)[0], [...m.values(), 9][0], [...new Set(f), 9][1], [[...f, n]][0]![1]);
`, ['0.5,2.5,9 9,0.5,2.5 0.5,2.5,7 7,0.5,2.5,1,5 1,5,0.5,2.5,9 1,5,0.5,2.5', '0.5,2.5,7 7,0.5,2.5 0.1,0.5,2.5 1,5,0.1 0.1,0.5,2.5,1,5 200,0.5,2.5 0.5,,9', '2.5 0.5 7 2.5 2.5 2.5'], () => {}));

test('a filtered list has the type that its test shows', t => compareAll(t, [
	['map of the rest', `const l: (i32 | null)[] = [1, null, 3]; console.log(l.filter(x => x !== null).map(x => x * 2).join());`, '2,6'],
	['undefined', `const l: (f64 | undefined)[] = [1, undefined, 3]; console.log(l.filter(x => x !== undefined).map(x => x * 2).join());`, '2,6'],
	['loop', `const l: (i32 | null)[] = [1, null, 3]; const m = l.filter(x => x !== null); let s = 0; for (const x of m) s += x; console.log(s, m.length);`, '4 2'],
	['declared list', `const l: (i32 | null)[] = [1, null, 3]; const m: i32[] = l.filter(x => x !== null); console.log(m.join());`, '1,3'],
	['typeof', `const l: (i32 | string)[] = [1, 'a', 3]; console.log(l.filter(x => typeof x === 'string').map(x => x + '!').join(), l.filter(x => typeof x !== 'string').map(x => x * 2).join());`, 'a! 2,6'],
	['optional field', `interface R { v?: i32 } const l: R[] = [{ v: 1 }, {}, { v: 3 }]; console.log(l.map(r => r.v).filter(v => v !== undefined).map(v => v * 2).join());`, '2,6'],
	['records', `const l: ({ v: i32 } | null)[] = [{ v: 1 }, null]; console.log(l.filter(x => x !== null).map(x => x.v * 2).join());`, '2'],
	['fold and element', `const l: (i32 | null)[] = [1, null, 3]; console.log(l.filter(x => x !== null).reduce((a, b) => a + b, 0), l.filter(x => x !== null).some(x => x > 2), l.filter(x => x !== null)[1]! * 2);`, '4 true 6'],
	['texts', `const l: (string | null)[] = ['a', null]; console.log(l.filter(x => x !== null).map(x => x.length).join());`, '1'],
	['forEach and find', `const l: (i32 | null)[] = [1, null, 3]; l.filter(x => x !== null).forEach(x => console.log(x * 2)); const f = l.find(x => x !== null); console.log(f);`, '2', '6', '1'],
	['Map results', `const m = new Map<string, i32>([['a', 1]]); console.log(['a', 'b'].map(k => m.get(k)).filter(v => v !== undefined).map(v => v + 1).join());`, '2'],
	['pattern and Math.max', `const l: (f32 | null)[] = [1.5, null, 3]; const [a, b] = l.filter(x => x !== null); console.log(a! + b!, Math.max(l.filter(x => x !== null)[0]!, 2));`, '4.5 2'],
	['fixed numbers', `type Mode = 1 | 5; const l: (Mode | null)[] = [1, null, 5]; const m: Mode[] = l.filter(x => x !== null); console.log(m.join(), m.includes(5));`, '1,5 true'],
	['half and whole', `type Level = 0.5 | 5; const l: (Level | null)[] = [0.5, null, 5]; const m = l.filter(x => x === 5); const n = l.filter(x => x !== null); console.log(m.map(x => x / 2.0).join(), n.map(x => x / 2.0).join());`, '2.5 0.25,2.5'],
	['enum', `enum Mode { A = 1, B = 5 } const l: (Mode | null)[] = [Mode.A, null, Mode.B]; const m: Mode[] = l.filter(x => x !== null); console.log(m.map(x => Mode[x]).join());`, 'A,B'],
	['named test', `const l: (i32 | null)[] = [1, null, 3]; const isNumber = (x: i32 | null) => x !== null; console.log(l.filter(isNumber).map(x => x * 2).join());`, '2,6'],
	['tagged records', `interface A { k: 'a'; v: i32 } interface B { k: 'b'; w: f32 } const l: (A | B)[] = [{ k: 'a', v: 1 }, { k: 'b', w: 0.5 }]; const a: A[] = l.filter(x => x.k === 'a'); console.log(a.map(x => x.v + 1).join(), l.filter(x => x.k === 'b').map(x => x.w * 2).join());`, '2 1'],
	['nested lists', `const l: (i32 | null)[][] = [[1, null], [3]]; console.log(l.map(row => row.filter(x => x !== null).map(x => x * 2).join()).join('|'));`, '2|6'],
	['Set, Map and copy', `const l: readonly (i32 | null)[] = [1, null, 3]; const s = new Set(l.filter(x => x !== null)); const m = new Map(l.filter(x => x !== null).map(x => [x, x * 2])); console.log(s.has(3), m.get(3)! + 1, [...l.filter(x => x !== null), 9].join());`, 'true 7 1,3,9'],
]));

test('a generic helper hands on fixed numbers with their storage', t => compareAll(t, [
	['mix record choice', `const c: boolean = Date.now() > 0; const r = c ? { v: 5 as const } : { v: 0.5 as const }; const wrap = <T>(value: T) => ({ value }); const q = wrap(r.v).value; const l: f32[] = [q]; console.log(l[0]);`, '5'],
	['mix wrap literal', `const wrap = <T>(value: T) => ({ value }); const c: boolean = Date.now() > 0; const q = c ? wrap(5 as const) : wrap(0.5 as const); const l: f32[] = [q.value]; console.log(l[0]);`, '5'],
	['mix table value', `const T = { off: 0, low: 0.5, high: 3 } as const; const wrap = <T>(value: T) => ({ value }); const k: keyof typeof T = Date.now() > 0 ? 'high' : 'low'; const v = wrap(T[k]).value; const l: f32[] = [v]; console.log(l.join());`, '3'],
	['mix level wrap', `type L = 0.5 | 5; const wrap = <T>(value: T) => ({ value }); const f = (l: L) => { const v = wrap(l).value; const o: f32[] = [v]; return o[0]!; }; console.log(f(5), f(0.5));`, '5 0.5'],
	['mix level promise', `type L = 0.5 | 5; const get = async (l: L) => { const v = await Promise.resolve(l); const o: f32[] = [v]; return o[0]!; }; console.log(await get(5), await get(0.5));`, '5 0.5'],
	['mix level arithmetic', `type L = 0.5 | 5; const wrap = <T>(value: T) => ({ value }); const f = (l: L) => wrap(l).value + 1; console.log(f(5), f(0.5));`, '6 1.5'],
	['mix level compare', `type L = 0.5 | 5; const wrap = <T>(value: T) => ({ value }); const f = (l: L) => wrap(l).value === l; console.log(f(5), f(0.5));`, 'true true'],
	['mix union of kinds', `const wrap = <T>(value: T) => ({ value }); const f = (a: 5 | 0.5, b: 1 | 2, c: boolean) => { const v = wrap(c ? a : b).value; return v + 0.25; }; console.log(f(5, 1, true), f(5, 1, false));`, '5.25 1.25'],
	['whole union', `type L = 1 | 5; const wrap = <T>(value: T) => ({ value }); const f = (l: L) => { const v = wrap(l).value; const o: i32[] = [v]; return o[0]!; }; console.log(f(5), f(1));`, '5 1'],
	['generic or default', `const or = <T>(a: T | null, b: T): T => a ?? b; type L = 0.5 | 5; const f = (l: L | null) => { const v = or(l, 5); const o: f32[] = [v]; return o[0]!; }; console.log(f(0.5), f(null));`, '0.5 5'],
]));

test('values of an enumeration change places', t => compareAll(t, [
	['two variables', `enum M { A = 1, B = 5 } let a = M.A, b = M.B; [a, b] = [b, a]; console.log(a, b);`, '5 1'],
	['nullable fields', `enum M { A = 1, B = 5 } const r: { a: M | null; b: M | null } = { a: M.A, b: null }; [r.a, r.b] = [r.b, r.a]; console.log(r.a, r.b);`, 'null 1'],
	['a sorted list', `enum M { A = 1, B = 5, C = 9 } const l = [M.C, M.B, M.A]; for (let i = 0; i < l.length; i++) for (let j = 0; j + 1 < l.length - i; j++) if (l[j]! > l[j + 1]!) [l[j], l[j + 1]] = [l[j + 1]!, l[j]!]; console.log(l.map(x => M[x]).join());`, 'A,B,C'],
	['a pattern of for-of', `enum M { A = 1, B = 5 } let k = '', m: M = M.A; for ([k, m] of new Map<string, M>([['x', M.B]])) console.log(k, m);`, 'x 5'],
]));

test('a new class instance takes its type from a value or its default', t => compareAll(t, [
	['a list in the class', `class Stack<T> { items: T[] = []; constructor(first: T) { this.items.push(first); } push(v: T) { this.items.push(v); return this; } } const f = (n: i32 | null) => new Stack(n ?? 0).push(5).push(n ?? 1).items.map(x => x * 2).join(); console.log(f(3), f(null));`, '6,10,6 0,10,2'],
	['an optional field', `class Signal<T> { private s: ((v: T) => void)[] = []; constructor(private v: T) {} get value(): T { return this.v; } set value(v: T) { this.v = v; for (const f of this.s) f(v); } on(f: (v: T) => void) { this.s.push(f); } } const cfg: { rate?: f32 } = {}; const rate = new Signal(cfg.rate ?? 0.1); rate.on(v => console.log('r', v * 2)); rate.value = 0.25; rate.value += 0.5; console.log(rate.value);`, 'r 0.5', 'r 1.5', '0.75'],
	['two type parameters', `class Cache<K, V> { m = new Map<K, V>(); constructor(k: K, v: V) { this.m.set(k, v); } get(k: K, or: V): V { return this.m.get(k) ?? or; } } const f = (k: i32 | null) => { const c = new Cache(k ?? 0, k !== null ? k : 9); return c.get(0, 1) + c.get(5, 2); }; console.log(f(5), f(null));`, '6 11'],
	['a written result type', `class Cell<T> { constructor(public v: T) {} } const f = (n?: i32): Cell<i32> => new Cell(n ?? 3); const g = (n?: i32): Cell<i32 | null> => new Cell(n ?? null); console.log(f().v + 1, g().v === null, (g(4).v ?? 0) + 1);`, '4 true 5'],
]));

test('a callback of a generic helper gets the number type that the call stores', t => compareAll(t, [
	['a step', `const ap = <A,>(f: (a: A) => A, s: A): A => f(s); console.log(ap(a => a + 1, 0));`, '1'],
	['three folds', `const ap = <A, T>(l: T[], f: (a: A, v: T) => A, s: A): A => { let x = s; for (const v of l) x = f(x, v); return x; }; console.log(ap(['a', 'bc'], (a, v) => a + v.length, 0), ap([1, 2], (a, v) => a + v, ''), ap([1.5, 2], (a, v) => a + v, 0.0));`, '3 12 3.5'],
	['a pipe', `const pipe = <A, B, C>(a: A, f: (a: A) => B, g: (b: B) => C): C => g(f(a)); console.log(pipe(5, x => x + 1, x => x * 2), pipe(5, x => 'n' + x, s => s.length), pipe(2, x => x / 4.0, x => x + 1));`, '12 2 1.5'],
	['a list of the type', `const ap = <A,>(f: (a: A[]) => A, s: A[]): A => f(s); console.log(ap(a => a[0]! + 1, [5]), ap(a => a.length > 1 ? a[1]! : a[0]!, [0.5, 2]));`, '6 2'],
	['a record of the type', `const ap = <A,>(f: (a: { v: A }) => A, s: A): A => f({ v: s }); console.log(ap(a => a.v + 1, 5), ap(({ v }) => v * 2, 6));`, '6 12'],
	['a fixed number', `type M = 1 | 5; const on = <T,>(v: T, f: (v: T) => void) => { f(v); }; let cur: M = 1; const set = (m: M) => { cur = m; }; const go = (m: M) => on(m, x => set(x)); go(5); console.log(cur);`, '5'],
	['a nullable value', `const on = <T,>(v: T | null, f: (v: T | null) => void) => { f(v); }; const go = (n: i32 | null) => on(n, x => console.log(x === null ? 'none' : x + 1)); go(4); go(null); on(5, x => console.log(x));`, '5', 'none', '5'],
	['rest callbacks', `const tap = <T,>(v: T, ...f: ((v: T) => void)[]): T => { for (const g of f) g(v); return v; }; tap('a', v => console.log(v.length)); tap(0.5, v => console.log(v / 2), v => console.log(v * 2)); tap(3);`, '1', '0.25', '1'],
	['a store with actions', `class Store<S, A> { constructor(private s: S, private r: (s: S, a: A) => S) {} send(a: A): S { this.s = this.r(this.s, a); return this.s; } } type Act = { k: 'inc' } | { k: 'add'; n: i32 }; const st = new Store({ n: 0 }, (s, a: Act) => ({ n: a.k === 'inc' ? s.n + 1 : s.n + a.n })); st.send({ k: 'inc' }); console.log(st.send({ k: 'add', n: 5 }).n);`, '6'],
	['a double', `const ap = <A,>(s: A, f: (a: A) => A): A => f(s); const u: f64 = 0.1; const v = ap(u, a => a + 0.2); console.log(v, ap(0.1, a => a));`, '0.30000000000000004 0.1'],
]));

test('a class with a name and a message can be thrown', t => compareAll(t, [
	['instanceof', `class Fault { name = 'Fault'; constructor(public message: string, public code: i32) {} } try { throw new Fault('x', 7); } catch (e) { if (e instanceof Fault) console.log(e.code + 1); }`, '8'],
	['a rejected Promise', `class Fault { readonly name = 'Fault'; constructor(readonly message: string, readonly code: i32) {} } const g = async (n: i32) => { if (n) throw new Fault('late', n); return 1; }; const r = await g(4).catch(e => e instanceof Fault ? e.code : -1); console.log(r);`, '4'],
]));

test('a callback behind the first one and a callback of a constructor get exact types', t => compareAll(t, [
	['pipe', `function pipe<T>(v: T, ...fs: ((x: T) => T)[]): T { let r = v; for (const f of fs) r = f(r); return r; } console.log(pipe(5, x => x + 1, x => x * 2)); console.log(pipe(1.5, x => x + 1, x => x * 2));`, '12', '5'],
	['push of two callbacks', `const l: ((x: i32) => i32)[] = []; l.push(x => x + 1, x => x * 2); console.log(l[1]!(4));`, '8'],
	['callback of a constructor', `class Loop<T> { constructor(readonly v: T, readonly f: (v: T) => T) {} } console.log(new Loop<i32 | null>(null, v => (v ?? 0) + 1).f(1)); class Store<T> { constructor(readonly v: T, readonly f: (s: T, a: i32) => T) {} } const s = new Store(1, (s, a) => s + a); console.log(s.f(2, 3)); const t = new Store(null as i32 | null, (s, a) => (s ?? 0) + a); console.log(t.f(null, 3));`, '2', '5', '3'],
	['list in a new object', `class Stack<T> { constructor(readonly items: T[]) {} } const s: Stack<i32> = new Stack([1, 2]); console.log(s.items.length, s.items[1]!);`, '2 2'],
	['list of partial sums', `function scan<T, A>(l: T[], f: (a: A, v: T) => A, s: A): A[] { const r: A[] = []; let a = s; for (const v of l) { a = f(a, v); r.push(a); } return r; } console.log(scan([1, 2, 3], (a, v) => a + v, 0).join());`, '1,3,6'],
	['pattern of a callback', `let t = 0; [...new Map([['a', 1]])].forEach(([k, v]) => { t += v; }); console.log(t);`, '1'],
	['generic function type', `type P<A> = (a: A[]) => void; const p: P<i32> = a => { a.push(4); }; const l: i32[] = [1]; p(l); console.log(l[1]! + 1);`, '5'],
	['written type of a new object', `class Pile<T> { constructor(readonly items: T[]) {} } const s: Pile<f32> = new Pile([1, 2]); console.log(s.items[0]! / 2); const n: i32 = 4; const u: Pile<f32> = new Pile([n, 2]); console.log(u.items[0]! / 8); const d: Pile<f64> = new Pile([0.1, 2]); console.log(d.items.join()); class Two<A, B> { constructor(readonly a: A[], readonly b: B[]) {} } const t: Two<f32, i32> = new Two([1, 2], [3]); console.log(t.a[0]! / 2, t.b[0]!);`, '0.5', '0.5', '0.1,2', '0.5 3'],
]));

test('a function value and a list with a written type keep their number type', () => {
	for (const source of [
		`type P<A> = (a: A[]) => void; const p: P<i32 | null> = a => { a.push(null); }; const l: i32[] = [1]; p(l); console.log(l[1]! + 1);`,
		`interface P<A> { (a: A[]): void } const p: P<i32 | null> = a => { a.push(null); }; const l: i32[] = [1]; p(l); console.log(l[1]! + 1);`,
		`function on<A>(f: (a: Map<string, A>) => void): (a: Map<string, A>) => void { return f; } const c = new Map<string, i32>(); const g = on((a: Map<string, i32 | null>) => { a.set('a', null); }); g(c); console.log((c.get('a') ?? 5) + 1);`,
		`class S<T> { constructor(readonly l: T[]) {} } const l: i32[] = [1]; const s: S<f32> = new S(l); s.l.push(0.5); console.log(l[1]!);`,
		`class S<T> { constructor(readonly l: T[], readonly m: T[]) {} } const l: i32[] = [1]; const s: S<f32> = new S([1, 2], l); s.m.push(0.5); console.log(l[1]!);`,
	]) assert.throws(() => compileSource(source), /cannot become|invariant/, source);
});

test('a generic async function hands on the value that it awaits', t => compareAll(t, [
	['result of an await', `async function pass<T>(p: Promise<T>): Promise<T> { return await p; } console.log((await pass(Promise.resolve(5))) + 1); console.log((await pass(Promise.resolve({ v: 5 }))).v); console.log((await pass(Promise.resolve<i32 | null>(null))) ?? -1);`, '6', '5', '-1'],
	['retry', `async function retry<T>(f: () => Promise<T>): Promise<T> { for (let i = 0; i < 2; i++) { try { return await f(); } catch (e) { console.log('again'); } } return f(); } let n = 0; console.log(await retry(async () => { n++; if (n < 2) throw new Error('x'); return n; }));`, 'again', '2'],
	['other value after an error', `async function guard<T>(f: () => Promise<T>, other: T): Promise<T> { try { return await f(); } catch (e) { return other; } } console.log(await guard(async () => 'a', 'b'), await guard(async (): Promise<string> => { throw new Error('q'); }, 'b'));`, 'a b'],
	['map with an async callback', `async function mapAsync<T, U>(l: T[], f: (x: T) => Promise<U>): Promise<U[]> { const r: U[] = []; for (const x of l) r.push(await f(x)); return r; } const l: i32[] = [1, 2]; console.log((await mapAsync(l, async x => x * 2)).join());`, '2,4'],
	['names of two values', `async function both<A, B>(a: Promise<A>, b: Promise<B>): Promise<[A, B]> { const x = await a; const y = await b; return [x, y]; } const [a, b] = await both(Promise.resolve(1), Promise.resolve('b')); console.log(a + 1, b);`, '2 b'],
	['value for a callback', `async function timed<T>(f: () => Promise<T>, log: (v: T) => void): Promise<T> { const v = await f(); log(v); return v; } console.log((await timed(async () => ({ n: 4 }), v => console.log(v.n))).n + 1);`, '4', '5'],
	['value in a field', `class Cache<T> { #v: T | null = null; constructor(readonly load: () => Promise<T>) {} async get(): Promise<T> { if (this.#v !== null) return this.#v; const v = await this.load(); this.#v = v; return v; } } const c = new Cache<i32>(async () => { console.log('load'); return 7; }); console.log(await c.get()); console.log(await c.get());`, 'load', '7', '7'],
	['last of several', `async function seq<T>(l: (() => Promise<T>)[]): Promise<T | null> { let last: T | null = null; for (const f of l) last = await f(); return last; } console.log(await seq([async () => 1, async () => 2]));`, '2'],
]));

test('records with functions store a whole number beside a fraction', t => compareAll(t, [
	['arrows', `for (const r of [{ step: 1, run: () => 'a' }, { step: 0.25, run: () => 'b' }]) console.log(r.step / 2, r.run());`, '0.5 a', '0.125 b'],
	['constant list', `const run = () => 'x'; const rows = [{ n: -1, run }, { n: -2.5, run }, { n: +3, run }, { n: (4), run }]; rows[0].n -= 1; rows[2].n++; for (const r of rows) console.log(r.n / 8, r.run());`, '-0.25 x', '-0.3125 x', '0.5 x', '0.5 x'],
	['methods', `const rows = [{ n: 1, half() { return this.n / 2; } }, { n: 0.5, half() { return this.n / 4; } }]; for (const r of rows) console.log(r.half());`, '0.5', '0.125'],
	['two results of a function', `function mk(b: boolean) { return b ? { n: 1, twice() { return this.n * 2; } } : { n: 2.5, twice() { return this.n * 3; } }; } console.log(mk(true).twice(), mk(false).twice());`, '2 7.5'],
	['async result', `async function make() { return [{ step: 1, run: () => 'a' }, { step: 0.25, run: () => 'b' }]; } for (const r of await make()) console.log(r.step / 2, r.run());`, '0.5 a', '0.125 b'],
	['field of a class', `class Menu { items = [{ step: 1, run: () => 'a' }, { step: 0.25, run: () => 'b' }]; total(): f64 { let t = 0.0; for (const i of this.items) t += i.step; return t; } } console.log(new Menu().total());`, '1.25'],
	['nested records', `const run = () => 'x'; const rows = [{ p: { q: 1, w: [1, 2] }, run }, { p: { q: 2.5, w: [0.5] }, run }]; for (const r of rows) console.log(r.p.q / 2, r.p.w[0] / 2);`, '0.5 0.5', '1.25 0.25'],
	['null beside numbers', `const run = () => 'x'; const rows = [{ n: 1, run }, { n: null, run }, { n: 2.5, run }]; for (const r of rows) console.log(r.n === null ? 'none' : r.n / 2);`, '0.5', 'none', '1.25'],
	['calculated numbers', `let k = 3; const run = () => 'x'; const rows = [{ n: k + 1, run }, { n: k / 2.0, run }, { n: Math.max(k, 9), run }]; for (const r of rows) console.log(r.n / 8);`, '0.5', '0.1875', '1.125'],
	['a condition', `const on = [1].length === 1; const f = () => 'x'; const r = on ? { n: 1, f } : { n: 0.5, f }; console.log(r.n / 4);`, '0.25'],
	['a list without a name', `const i = [1].length; const rows = (): string => [{ step: 1, run: () => 'a' }, { step: 0.25, run: () => 'b' }].map(r => '' + r.step / 2)[i]; console.log(rows(), [{ step: 1, run: () => 'a' }, { step: 0.25, run: () => 'b' }][i].step / 2);`, '0.125 0.125'],
	['an existing list', `const f = (): i32 => 1; const a: { n: f32; f: () => i32 }[] = [{ n: 1.5, f }]; const b = [{ n: 2.5, f }]; for (const r of [...a, ...b, { n: 3, f }]) console.log(r.n / 2);`, '0.75', '1.25', '1.5'],
	['large integers', `const big: i64 = 5000000000; const rows = [{ n: 1, twice() { return this.n * 2; } }, { n: big, twice() { return this.n * 3; } }]; for (const r of rows) console.log(r.twice());`, '2', '15000000000'],
]));

test('an existing record with a function never changes its number type', t => {
	for (const source of [
		`const f = (): i32 => 1; const a: { n: i32; f: () => i32 }[] = [{ n: 1, f }]; const all = [...a, { n: 3.5, f }]; for (const r of all) console.log(r.n / 2);`,
		`const l = [{ n: 1, run: () => 'a' }]; const r = l.at(5) ?? { n: 0.5, run: () => 'b' }; console.log(r.n / 2);`,
	]) assert.throws(() => compileSource(source), /The alternatives store different numeric types/, source);
	assert.throws(() => compileSource(`function draw(o = { size: 1, color: () => 'red' }) { return o.size; } console.log(draw({ size: 0.5, color: () => 'blue' }));`), /A floating argument needs an explicit type on this integer default parameter/);
	return compareAll(t, [
		['a list', `const f = (): i32 => 1; const a = [{ n: 1, f }]; const all = [...a, { n: 3.5, f }]; for (const r of all) console.log(r.n);`, '1', '3.5'],
		['a record', `const f = (): i32 => 1; const base = { n: 1, f }; const rows = [base, { n: 2.5, f }]; for (const r of rows) console.log(r.n); console.log(base.n / 2);`, '1', '2.5', '0'],
		['a copy', `const f = (): i32 => 1; const base = { n: 1, f }; const rows = [{ ...base, n: 2.5 }, { ...base }]; for (const r of rows) console.log(r.n);`, '2.5', '1'],
		['the short form', `const n: i32 = 4; const run = () => 'x'; const rows = [{ n, run }, { n: 2.5, run }]; for (const r of rows) console.log(r.n, r.run());`, '4 x', '2.5 x'],
	]);
});

test('an awaited value that can be a Promise keeps its own type', () => {
	for (const source of [
		`async function g<T>(x: T): Promise<T[]> { const v = await x; return [v]; } g(Promise.resolve(5)).then(l => console.log(l.length));`,
		`async function g<T>(x: T | Promise<T>): Promise<T[]> { const v = await x; return [v]; } g<Promise<i32>>(Promise.resolve(Promise.resolve(5))).then(l => console.log(l.length));`,
		`async function g<T>(f: () => T): Promise<T[]> { const r: T[] = []; r.push(await f()); return r; } g(async () => 5).then(l => console.log(l.length));`,
		`async function f<T, U>(p: Promise<T>): Promise<U> { return await p; } f<i32, string>(Promise.resolve(5)).then(x => console.log(x));`,
	]) assert.throws(() => compileSource(source), /complete representation proof|is not assignable|T is a Promise here/, source);
});
