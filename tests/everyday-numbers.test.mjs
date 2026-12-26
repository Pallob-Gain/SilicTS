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
