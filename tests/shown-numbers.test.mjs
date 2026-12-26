// SilicTS numbers whose shown type is smaller than the type that stores them. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

// After level === 5 TypeScript shows a 5 for level: 0.5 | 5, but the value stays an f32.

test('a function or class delivers the number type of a value that a test has shown', t => compareTyped(t, `
	type Level = 0.5 | 5; type Mode = 1 | 2 | 3; const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5;
	class Amp { level: Level = 5; steps() { if (this.level === 5) return [this.level]; return []; } either() { return this.level === 5 ? [this.level] : [this.level, this.level]; } }
	function steps(x: Level) { if (x !== 5) return; return [x]; }
	function call<T>(f: () => T): T { return f(); }
	class Queue<T> { #l: T[] = []; put(x: T) { this.#l.push(x); } take() { return this.#l.shift(); } }
	class Cell<T> { constructor(private v: T) {} get() { return this.v; } }
	function lastOf<T>(...l: T[]): T { return l[l.length - 1]!; }
	const amp = new Amp(), queue = new Queue<Mode>(), next = (m: Mode) => m + 1, levels: Level[] = [0.5, 5]; queue.put(2);
	console.log(amp.steps()[0]! / 2.0, amp.either()[0]! / 2.0, steps(5)![0]! / 2.0, (queue.take() ?? 1) + 1, next(new Cell<Mode>(3).get()), lastOf<Mode>(1, 2, 3) + 1);
	if (level === 5) {
		const list = () => [level], nulls = () => [level, null], o = { list, nulls }, later = async () => [level], field = { l: [level] }.l, inner = [[level]][0]!, either = yes ? [level] : [level, level];
		console.log(list()[0]! / 4.0, (nulls()[0] ?? 5) / 4.0, o.list()[0]! / 4.0, (o.nulls()[0] ?? 5) / 4.0, call(list)[0]! / 4.0, (call(nulls)[0] ?? 5) / 4.0);
		console.log((await later())[0]! / 4.0, field[0]! / 4.0, inner[0]! / 4.0, either[0]! / 4.0, call(() => level) / 4.0, new Cell(level).get() / 4.0);
	}
	const mapped = async () => levels.map(x => x === 5 ? x : 5); console.log((await mapped())[0]! / 4.0);
`, ['2.5 2.5 2.5 3 4 4', '1.25 1.25 1.25 1.25 1.25 1.25', '1.25 1.25 1.25 1.25 1.25 1.25', '1.25'], () => {}));

test('a record keeps the number type of a value that a test has shown', t => compareTyped(t, `
	type Level = 0.5 | 5; const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5; interface Box<T> { v: T }
	function map<T>(p: Box<T>): Map<string, T> { return new Map<string, T>([['a', p.v]]); } function open<T>(p: Box<T>) { return p.v; } function or<T>(p: Box<T>, q: Box<T> = p): T { return q.v; }
	function same<T>(p: Box<T>): Box<T> { return p; } async function wait<T>(p: Box<T>): Promise<T> { return p.v; } function text<T>(l: Box<T>, g: (x: T) => string): string { return g(l.v); }
	if (level === 5) {
		const n = { v: level }, y = or(n);
		console.log((map(n).get('a') ?? 5) / 4.0, open(n) + 1, String(y), y === 5, \`\${y}\`, same(n).v / 4.0, (await wait(n)) + 1, text(n, x => String(x / 4.0)));
	}
	const rows = [{ v: level }, { v: null }], written: ({ v: Level } | { v: null })[] = [{ v: 5 }, { v: null }], one = yes ? { v: level } : { v: null };
	for (const r of rows) console.log((r.v ?? 0.5) / 2.0); for (const r of written) console.log((r.v ?? 0.5) / 2.0); console.log((one.v ?? 0.5) / 2.0);
	const part: Partial<{ v: Level }> = { v: 5 }, pick: Pick<{ v: Level; w: i32 }, 'v'> = { v: 5 }, table: Record<'v' | 'w', Level | null> = { v: 5, w: null }, fixed: Readonly<{ v: Level }> = { v: 5 };
	console.log((part.v ?? 0.5) / 2.0, pick.v / 2.0, (table.v ?? 1) / 2.0, (table.w ?? 0.5) / 2.0, fixed.v / 2.0);
`, ['1.25 6 5 true 5 1.25 6 1.25', '2.5', '0.25', '2.5', '0.25', '2.5', '2.5 2.5 2.5 0.25 2.5'], () => {}));

test('a list behind satisfies stores the type that its place names', t => compareTyped(t, `
	type Level = 0.5 | 5; type N = Level | null; const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5; function same<T>(x: T): T { return x; }
	interface Handlers { onLevel(x: Level): f32 } const h = { onLevel(x) { return x / 2.0; } } satisfies Handlers; console.log(h.onLevel(5));
	const a = same([5, null] satisfies N[]), b = [1].map(() => [5, null] satisfies N[]), c = await Promise.resolve([5, null] satisfies N[]), d = new Map([['a', [5, null] satisfies N[]]]);
	console.log((a[0] ?? 5) / 4.0, (b[0]![0] ?? 5) / 4.0, (c[0] ?? 5) / 4.0, (d.get('a')![0] ?? 5) / 4.0);
	const o = { load: () => [5], some: () => ({ v: 5 }), both() { return { v: 5 }; } } satisfies { load(): Level[]; some(): { v: Level | null }; both(): { v?: Level } }; const half = (l: readonly Level[]) => l[0]! / 4.0;
	console.log(half(o.load()), (o.some().v ?? 5) / 2.0, (o.both().v ?? 5) / 2.0); o.load = () => [5]; console.log(o.load()[0]! / 4.0);
	class Field { load = (() => [5]) satisfies () => Level[]; w: Level[] = [0.5, 5]; f() { return this.w.map(x => x === 5 ? x : 5); } } console.log(new Field().load()[0]! / 4.0, new Field().f()[0]! / 4.0);
	const p: { f(): { v: Level | null } } = { f() { return { v: 5 }; } }, q: { f(): { v: N }[] } = { f() { return [{ v: 5 }, { v: null }]; } }, r: { f(): N[] } = { f() { if (yes) return [5]; return [null]; } };
	console.log((p.f().v ?? 5) / 2.0, (q.f()[0]!.v ?? 5) / 2.0, (r.f()[0] ?? 5) / 2.0); if (level === 5) { const s: { f(): Level[] } = { f() { return [level]; } }; console.log(s.f()[0]! / 2.0); }
`, ['2.5', '1.25 1.25 1.25 1.25', '1.25 2.5 2.5', '1.25', '1.25 1.25', '2.5 2.5 2.5', '2.5'], () => {}));

test('a copied list, a found element and a loop variable keep their number type beside null and text', t => compareTyped(t, `
	type Level = 0.5 | 5; type Mode = 1 | 2 | 3; const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5;
	const modes: Mode[] = [1, 2], nulls: (Mode | null)[] = [1, null], levels: (Level | null)[] = [5, null], texts: (Level | string)[] = [5, 'a'], push = (x: Mode[]) => { x.push(3); return x.length; }, grow = (x: i32[]) => { x.push(9); return x.length; };
	const a = new Set([...new Set<Mode | null>(nulls)]), b = new Set([...levels]), c = new Set([...texts]), d = new Set([...nulls, 2 as Mode]), copy: i32[] = [...modes], put = (x: Set<Mode | null>) => { x.add(3); return x.size; };
	console.log(a.size, a.has(1), b.size, b.has(5), d.size, d.has(2), put(new Set([...nulls])), push([...modes]), push([...modes, 3]), grow(copy)); for (const x of b) console.log((x ?? 0.5) / 2.0); for (const x of c) console.log(typeof x === 'string' ? x : x / 2.0);
	let v: Level | null = null, w: Level = 5; for (v of [5, null, 0.5] as (Level | null)[]) console.log((v ?? 5) / 2.0); for (w of [5, 0.5] as Level[]) console.log(w / 2.0);
	const x = texts.at(0) ?? 5, y = texts.find(x => x !== 'a') ?? 5, z = texts.at(9) ?? 'b'; console.log(typeof x === 'number' ? x / 4.0 : x, typeof y === 'number' ? y / 4.0 : y, z);
`, ['2 true 2 true 3 true 3 3 4 3', '2.5', '0.25', '2.5', 'a', '2.5', '2.5', '0.25', '2.5', '0.25', '1.25 1.25 b'], () => {}));

test('a place that only reads an i32 or f32 takes the members of a literal type', t => compareTyped(t, `
	type Level = 0.5 | 5; type Mode = 1 | 2 | 3; const yes = Date.now() > 0;
	const modes: Mode[] = [1, 2], levels: Level[] = [5, 0.5], nulls: (Mode | null)[] = [1, null], map = new Map<string, Mode[]>([['a', [1, 2]]]), record: { v: Mode } = { v: 1 };
	const first = (x: readonly i32[]) => x[0]! + 1, half = (x: readonly f32[]) => x[0]! / 2, some = (x: readonly (i32 | null)[]) => x[0] ?? 0, deep = (x: ReadonlyMap<string, readonly i32[]>) => x.get('a')![0]!, field = (x: { readonly v: i32 }) => x.v + 1, use = (f: (x: Mode) => i32) => f(2);
	console.log(first(modes), half(levels), some(nulls), deep(map), field(record), use((x: i32) => x + 1), first(modes.map(x => x === 1 ? x : 2)), half(levels.map(x => x === 5 ? x : 5)));
`, ['2 2.5 1 1 2 3 2 2.5'], () => {}));

test('a list that map, slice or concat makes keeps its number type in every variable', t => compareTyped(t, `
	const yes = Date.now() > 0, li: i32[] = [7, 3], rows = [[1, 2], [3, 4]];
	let doubled = li.map(x => x * 2), part = li.map(x => x * 2).slice(0, 1), joined = li.map(x => x * 2).concat(li), one = yes ? li.map(x => x * 2) : li.map(x => x + 1);
	class Store { doubled = li.map(x => x * 2); part = li.map(x => x * 2).slice(1); late: i32[]; constructor() { this.late = li.map(x => x * 3); } }
	function first(l = li.map(x => x * 2)) { return l[0]! / 4.0; } const cut = () => li.map(x => x * 2).slice(0, 1), store = new Store();
	console.log(doubled[0]! > 2, doubled[0]! / 4.0, part[0]! / 4.0, joined[2]! / 4.0, one[0]! / 4.0, cut()[0]! / 4.0, li.map(x => x * 2).slice(0, 1)[0]! / 4.0);
	console.log(store.doubled[0]! / 4.0, store.part[0]! / 4.0, store.late[0]! / 4.0, first(), first([9]), li.map(x => x * 2).slice(0, 1).map(x => x / 4.0).join());
	doubled = [5]; console.log(doubled[0]! / 2.0); for (const x of doubled) console.log(x / 4.0);
	let nested = rows.map(row => row.map(x => x * 2)); nested = nested.map(row => row.map(x => x + 1)); console.log(nested[1]![1]! / 2.0);
`, ['true 3.5 3.5 1.75 3.5 3.5 3.5', '3.5 1.5 5.25 3.5 2.25 3.5', '2.5', '1.25', '4.5'], () => {}));

test('the results of several promises have their number type in place', t => compareTyped(t, `
	const li: i32[] = [7, 3]; type Tree = Map<string, Tree>; function tree(): Tree { return new Map(); }
	async function load(k: i32): Promise<i32> { return k; } const list = async (k: i32) => [k, k * 2], some = async (k: i32) => k > 3 ? k * 2 : null;
	console.log((await Promise.all([load(1), load(2)])).map(x => x * 2).join(), (await Promise.all(li.map(x => load(x)))).reduce((a, x) => a + x, 0) / 4.0);
	console.log((await Promise.all(li.map(async x => x * 2))).map(x => x / 4.0).join(), (await Promise.all(li.map(x => list(x)))).map(l => l[1]! / 4.0).join(), (await Promise.all(li.map(x => some(x)))).map(x => (x ?? 5) / 2.0).join());
	console.log((await Promise.allSettled(li.map(x => load(x)))).map(x => x.status === 'fulfilled' ? x.value / 2.0 : 0.0).join()); const t = tree(); t.set('a', tree()); console.log(t.size, t.get('a')!.size);
`, ['2,4 2.5', '3.5,1.5 3.5,1.5 7,2.5', '3.5,1.5', '1 0'], () => {}));

test('a number beside a promise takes the type that the promise delivers', t => compareTyped(t, `
	type Level = 0.5 | 5; type Mode = 1 | 2 | 3; enum E { A = 1, B = 3 } const yes = Date.now() > 0;
	async function level(id: int): Promise<Level> { return id > 0 ? 5 : 0.5; } async function mode(): Promise<Mode> { return 3; } async function f32s(): Promise<f32> { return 5; } async function low(id: int): Promise<f64> { if (id < 0) throw new Error('low'); return id / 10.0; }
	console.log(await Promise.race([5, level(1)]) / 2, await Promise.race([level(1), 5]) / 2, await Promise.any([5, level(0)]) / 2, await Promise.race([5, f32s()]) / 2, await Promise.race([2, mode()]) / 2.0);
	const p = level(1), r = await Promise.race([p, 5]), l = [level(1), 5], q = await Promise.race(l); console.log(r / 4, q / 4);
	const back = await low(-7).catch(() => E.B); const lost = async () => await low(-7).catch(() => E.B); console.log(back / 2, await lost() / 2);
`, ['2.5 2.5 2.5 2.5 1', '1.25 1.25', '1.5 1.5'], () => {}));

test('a new list or record of shown numbers can go to a place that stores any number', t => compareTyped(t, `
	type Mode = 1 | 2 | 3; type Level = 0.5 | 5; const yes = Date.now() > 0, m: Mode = yes ? 2 : 1, modes: Mode[] = [1, 2];
	const grow = (l: i32[]) => { l.push(9); return l.length + l[0]!; }, field = (o: { v: i32 }) => { o.v = 9; return o.v; }, both = (l: { v: i32 }[]) => { l.push({ v: 9 }); return l.length; };
	console.log(grow([m]), grow(modes.map(x => x)), grow(modes.filter(x => x > 1)), grow([...modes].slice(1)), field({ v: m }), both([{ v: m }]), both(modes.map(v => ({ v }))), grow(yes ? [m] : [m, m]));
	const copy: i32[] = [...modes]; copy.push(9); const nested: i32[][] = [[m], modes.map(x => x)]; nested[0]!.push(9); console.log(copy.length, nested[0]!.length, modes.length);
`, ['4 4 4 4 9 2 3 4', '3 2 2'], () => {}));

test('a generic call, a Map and a Set keep the values of a literal type', t => compareTyped(t, `
	type Mode = 1 | 2 | 3; type Gain = 0.5 | 5; type Level = 0.5 | 5; const yes = Date.now() > 0;
	function each<T, U>(l: readonly T[], f: (x: T) => U): U[] { const out: U[] = []; for (const x of l) out.push(f(x)); return out; }
	const rows: { v: Level | null }[] = [{ v: 5 }, { v: null }], modes: Mode[] = [1, 2];
	console.log(each(rows, r => ({ v: r.v ?? 0.5, w: r.v })).map(r => r.v / 2.0).join(), rows.map(r => r.v).map(v => (v ?? 0.5) / 2.0).join(), each(modes, m => ({ m })).map(r => r.m + 1).join());
	const gains = new Map<i32, Gain>([[1, 5], [2, 0.5]]), names = new Map<Mode, string>([[1, 'a'], [2, 'b']]); console.log(gains.get(1)! / 2.0, gains.get(2)! / 2.0, names.get(2)!);
	const size = (x: Map<string, Mode> | Map<string, string>) => x.size, count = (x: Set<f64> | Set<string>) => x.size; console.log(size(new Map([['b', 'c']])), size(new Map([['b', 2]])), count(new Set(['q'])));
`, ['2.5,0.25 2.5,0.25 2,3', '2.5 0.25 b', '1 1 1'], () => {}));

test('a generic class, record or list keeps the fixed numbers of its argument', t => compareTyped(t, `
	type K = 1 | 2 | 3; type L = 0.5 | 5; enum E { A, B = 5 } interface Box<T> { v: T }
	class Store<T> { private s: T; constructor(s: T) { this.s = s; } get(): T { return this.s; } set(s: T): this { this.s = s; return this; } }
	function read<T>(s: Store<T>): T { return s.get(); }
	function all<T>(l: Store<T>[]): T[] { return l.map(s => s.get()); }
	function clone<T>(s: Store<T>): Store<T> { return new Store<T>(s.get()); }
	function mix<T>(x: T, a: Box<T>[]): T[] { return [...a.map(b => b.v), x]; }
	function pair<T>(a: Box<T>, x: T): T[] { return [a.v, x]; }
	function later<T>(a: Box<T>): () => T { return () => a.v; }
	function values<T>(m: Map<string, T>): T[] { return [...m.values()]; }
	const s = new Store<K>(1), h = new Store<L>(5), e = new Store<E>(E.A), n = new Store<K | null>(null), m = new Store<K | 'auto'>('auto');
	console.log(read(s) === 3, read(s.set(3)) === 3, read(s) + 1, read(h) === 0.5, read(h.set(0.5)) * 3.0);
	console.log(read(e) === E.A, read(e.set(E.B)) === E.B, read(n) === null, read(n.set(2)) === 2, read(m) === 'auto', read(m.set(3)) === 3);
	switch (read(s)) { case 3: console.log('three'); break; default: console.log('other'); }
	const l = [s, new Store<K>(1)], k: K[] = all(l), c: Store<K> = clone(s);
	console.log(all(l).join(), all(l)[0] === 3, all(l).includes(2), k.length, clone(s).get() === 3, c.get() + 1);
	const one: Box<K> = { v: 1 }, half: Box<L> = { v: 0.5 }, f: () => K = later(one), p = pair(half, 5), q = later(half);
	p.push(0.5); console.log(mix(2, [one]).join(), mix(2, [one])[1] === 2, p.join(), p[1] === 5, q() === 0.5, f() + 1);
	const g: K[] = values(new Map<string, K>([['a', 1], ['b', 2]])); console.log(g.join(), g[1] === 2);
`, ['false true 4 false 1.5', 'true true true true true true', 'three', '3,1 true false 2 true 4', '1,2 true 0.5,5,0.5 true true 2', '1,2 true'], () => {}));

test('a generic helper for lists keeps the fixed numbers of its argument', t => compareTyped(t, `
	type K = 1 | 2; type L = 0.5 | 2; enum E { A, B = 5 }
	function tail<T>(l: readonly T[]): T[] { return l.slice(1); }
	function put<T>(l: T[], v: T): T[] { l.push(v); return l; }
	function pick<T>(l: T[], f: (v: T) => boolean): T[] { const o: T[] = []; for (const v of l) if (f(v)) o.push(v); return o; }
	function chunk<T>(l: T[], n: i32): T[][] { const o: T[][] = []; for (let i = 0; i < l.length; i += n) o.push(l.slice(i, i + n)); return o; }
	function group<T, G>(l: T[], f: (v: T) => G): Map<G, T[]> { const m = new Map<G, T[]>(); for (const v of l) { const g = f(v), o = m.get(g); if (o) o.push(v); else m.set(g, [v]); } return m; }
	function store<T>(m: Map<string, T>, k: string, v: T): Map<string, T> { m.set(k, v); return m; }
	const l: K[] = [1, 2, 1], h: L[] = [0.5, 2], e: E[] = [E.A, E.B], b = Date.now() > 0;
	const k: K[] = tail(l), q: L[] = tail(h), r: E[] = tail(e), n: i32[] = tail(l); n.push(300);
	console.log(k.join(), tail(l)[0] === 2, q[0] === 2, tail(h)[0]! / 4, r[0] === E.B, n.join());
	const p: K[] = put(tail(l), 2), s: K[] = pick(l, v => v === 1), c: K[][] = chunk(l, 2), g = group(l, v => v > 1);
	console.log(p.join(), s.join(), c.length, c[1]![0] === 1, g.get(true)?.join(), g.get(false)?.length);
	const m: Map<string, L> = store(new Map<string, L>(), 'a', 2); store(m, 'b', 0.5); console.log(m.get('a') === 2, (m.get('b') ?? 2) * 3.0);
	const own = (): K[] => [1, 2], more = (some: boolean): i32[] => some ? own() : [300], x = b ? own() : [300], y: readonly i32[] = b ? l : [300];
	console.log(more(true).join(), more(false).join(), x.join(), y.join(), (b ? tail(l) : [2]).join());
`, ['2,1 true true 0.5 true 2,1,300', '2,1,2 1,1 2 true 2 2', 'true 1.5', '1,2 300 1,2 1,2,1 2,1'], () => {}));

test('a handler or callback that always throws fits every result', t => compareTyped(t, `
	type K = 1 | 2; interface Row { id: i32; k: K }
	const load = async (n: i32): Promise<Row> => { if (n < 0) throw new Error('low'); return { id: n, k: 2 }; }, level = async (n: i32): Promise<K | null> => { if (n < 0) throw new Error('low'); return n > 5 ? null : 2; };
	const wrapped = load(7).catch(e => { throw new Error('row: ' + e.message); });
	console.log((await wrapped).k === 2, (await wrapped).id);
	try { await load(-1).catch(e => { throw new Error('row: ' + e.message); }); } catch (e) { console.log(e.message); }
	const known = level(3).then(v => { if (v === null) throw new Error('none'); return v; }).catch(e => { console.log(e.message); throw e; });
	console.log(await known === 2, (await known) + 1);
	await level(9).then(v => { if (v === null) throw new Error('none'); return v; }).catch(e => { throw new Error('level: ' + e.message); }).catch(e => console.log(e.message));
	const job = { done: level(-7).then(() => { throw new Error('z'); }, () => (Date.now() > 0 ? 7 : 1)), id: 1 }; console.log(await job.done);
	const run = (f: () => K): K => f(), later = (f: () => Promise<K>): Promise<K> => f(), rows: { f: () => K; g: () => void } = { f: () => { throw new Error('f'); }, g: () => { throw new Error('g'); } };
	for (const f of [() => run(() => { throw new Error('run'); }), () => rows.f()]) try { f(); } catch (e) { console.log(e.message); }
	try { rows.g(); } catch (e) { console.log(e.message); }
	try { await later(async () => { throw new Error('later'); }); } catch (e) { console.log(e.message); }
	console.log(await later(() => { const p = async (): Promise<K> => { throw new Error('q'); }; return p(); }).catch((): K => 2) === 2);
`, ['true 7', 'row: low', 'true 3', 'level: none', '7', 'run', 'f', 'g', 'later', 'true'], () => {}));

test('a recursive function, an optional literal and an inherited method have a number type', t => compareTyped(t, `
	function down(n: i32): f64 { return n < 1 ? 0.5 : down(n - 1) + 1; } function sign(n: i32) { if (n > 3) return 2.5; if (n < 0) return sign(-n); return sign(n + 1); } console.log(down(3), sign(1), sign(-2));
	interface Item { rating?: 1 | 2 | 3 } const items: Item[] = [{ rating: 3 }, {}, { rating: 2 }]; let sum = 0; for (const t of items) sum += t.rating ?? 0; console.log(sum);
	for (let v of [1.5, 2.5]) { v += 1; console.log(v); } class Base<T> { constructor(protected v: T) {} get() { return this.v; } } class Sub extends Base<i32> {} console.log(new Sub(3).get() + 1, new Sub(3).get() / 2.0);
`, ['3.5 2.5 2.5', '5', '2.5', '3.5', '4 1.5'], () => {}));

test('a new Set or Map takes the literal type that its place names', t => compareTyped(t, `
	type Level = 0.5 | 5; type Mode = 1 | 2 | 3; const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5, m: Mode = yes ? 2 : 1;
	const a: Set<Level> = new Set([5]), b = new Set([5, null]) satisfies Set<Level | null>, c: ReadonlySet<Level> = new Set([5]), d: Map<string, Set<Level>> = new Map([['a', new Set([5])]]), e: ReadonlyMap<Level, Level> = new Map([[5, 5]]), g: Set<Level | string> = new Set([5, 'a']);
	class Field { s: Set<Level> = new Set([5]); } function make(): Set<Level> { return new Set([5]); } a.add(0.5); console.log(a.size, a.has(5), b.has(5), c.has(5), e.get(5)! / 2, make().has(5));
	for (const s of [a, new Field().s, d.get('a')!, make()]) for (const x of s) console.log(x / 2); for (const x of b) console.log((x ?? 0.5) / 2); for (const x of g) console.log(typeof x === 'number' ? x / 2 : x);
	const has = (s: ReadonlySet<i32>) => s.has(2), look = (l: ReadonlyMap<i32, f32>) => l.get(1) ?? 0, grow = (s: Set<i32>) => { s.add(9); return s.size; }, some = (s: ReadonlySet<i32 | null>) => s.has(null);
	const modes: Set<Mode> = new Set([1, 2]), table: Map<Mode, Level> = new Map([[1, 5]]); console.log(has(modes), has(new Set([m])), look(table), look(new Map([[1, 5]])), grow(new Set([m])), grow(new Set([...modes])), some(new Set([m, null])));
`, ['2 true true true 2.5 true', '2.5', '0.25', '2.5', '2.5', '2.5', '2.5', '0.25', '2.5', 'a', 'true true 5 5 2 3 true'], () => {}));

test('a list or record of shown numbers cannot receive or deliver other numbers', () => {
	const head = 'type Level = 0.5 | 5; type Mode = 1 | 2 | 3; type N = Level | null; const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5, m: Mode = yes ? 2 : 1; ';
	for (const [body, message] of [
		['if (m === 2) { const a = [m]; let b = [m]; b = a; b.push(7); const f = (l: readonly Mode[]) => l[0]!; console.log(f(a)); }', /7.*not assignable/],
		['const f = (l: (5 | null)[]) => (l[0] ?? 5) + 1; console.log(f([5, null] satisfies N[]));', /Numeric storage types differ/],
		['const l: N[] = [5, null] satisfies (5 | null)[]; console.log((l[0] ?? 5) / 4.0);', /Numeric storage types differ/],
		['const l = [5, 0.5] as const, x = l.at(0) ?? 5; console.log(x / 4.0);', /numeric type of this value is not known here/],
		['const t = [{ v: 1 }, { v: 0.5 }] as const; for (const r of t) console.log(r.v / 2);', /numeric type of an operand is not known here/],
		['interface Box<T> { v: T } function pick<T>(a: Box<T>, b: Box<T>): T { return yes ? a.v : b.v; } if (level === 5) { const n = { v: level }; console.log(pick(n, { v: 5 })); }', /0\.5 cannot become i32/],
		['const l: Mode[] = [1, 2], f = (x: i32[]) => { x.push(9); }; f(l);', /mutable element is invariant/],
		['const o: { v: Mode } = { v: 1 }, f = (x: { v: i32 }) => { x.v = 9; }; f(o);', /v is mutable and invariant/],
		['const l: Mode[][] = [[1, 2]], f = (x: readonly i32[][]) => { x[0]!.push(9); }; f(l);', /mutable element is invariant/],
		['const l: Level[] = [5], f = (x: readonly f64[]) => x[0]!; console.log(f(l));', /existing array cannot change its numeric element type/],
		['const s: Mode[] = [1, 2], l = [...s], g = (x: i32[]) => { x[0] = 9; }, f = (x: readonly Mode[]) => x[0]!; g(l); console.log(f(l));', /holds only 1 \| 2 \| 3\. Declare the list as i32\[\]/],
		['const t = [5, null] as const, s: Set<Level | null> = new Set(t); for (const x of s) console.log((x ?? 5) / 2.0);', /i32 cannot become f32/],
		['const a = { v: 5 } as const, b: { v: Level } = { ...a }; console.log(b.v / 2);', /i32 cannot become f32/],
		['const a = { v: 5 } as const, b: { readonly v: Level } = a; console.log(b.v / 2);', /i32 cannot become f32/],
		['async function small(): Promise<u8> { return 3; } async function pick(b: boolean) { return b ? small() : Promise.resolve(f32(2.5)); } const jobs = new Map<string, Promise<f32>>(); const w = await (jobs.size === 0 ? pick(true) : jobs.get("a")); console.log((w ?? 1) / 2.0);', /can have different numeric types/],
		['async function a(): Promise<Level> { return 5; } async function b(): Promise<Mode> { return 1; } console.log(await Promise.race([a(), b()]) / 2);', /deliver different numeric types/],
	]) assert.throws(() => compileSource(head + body, { fileName: 'shown.ts' }), message, body);
});

test('a new record in a rest argument takes the member of a union that it fits', t => compareTyped(t, `
	type Event = { type: 'key'; code: i32 } | { type: 'move'; x: f32; y: f32 } | { type: 'quit' }; type Level = 0.5 | 5;
	type Tagged = { tag: 1; v: f32 } | { tag: 2; v: i32 }; type Lists = { k: 'a'; l: f32[] } | { k: 'b'; l: i32[] }; type Fixed = { k: 'a'; n: Level } | { k: 'b'; n: 5 | 6 };
	const yes = Date.now() > 0, events: Event[] = [], tagged: Tagged[] = [], lists: Lists[] = [], fixed: Fixed[] = [], nested: { e: Event }[] = [], mixed: (string | { n: i32 })[] = [];
	events.push({ type: 'key', code: 3 }, { type: 'move', x: 1, y: 2 }); events.unshift({ type: 'move', x: 5, y: 0 }); events.splice(1, 0, { type: 'quit' }); events.push(yes ? { type: 'key', code: 7 } : { type: 'quit' });
	for (const e of events) console.log(e.type === 'key' ? e.code : e.type === 'move' ? e.x / 2 : 'quit');
	tagged.push({ tag: 1, v: 5 }, { tag: 2, v: 5 }); console.log(tagged.map(x => x.tag === 1 ? x.v / 2 : x.v + 1).join());
	lists.push({ k: 'a', l: [1, 2] }, { k: 'b', l: [1, 2] }); for (const x of lists) console.log(x.k === 'a' ? x.l[0]! / 2 : x.l[1]! + 1);
	fixed.push({ k: 'a', n: 5 }, { k: 'b', n: 5 }); for (const x of fixed) console.log(x.k === 'a' ? x.n / 2 : x.n + 1);
	nested.push({ e: { type: 'move', x: 1, y: 1 } }); const { e } = nested[0]!; if (e.type === 'move') console.log(e.y / 2); mixed.push({ n: 1 }); mixed.push('x'); console.log(mixed.length);
	const count = (...list: Event[]) => list.length; console.log(count({ type: 'key', code: 1 }, { type: 'quit' }));
`, ['2.5', 'quit', '3', '0.5', '7', '2.5,6', '0.5', '3', '2.5', '6', '0.5', '2', '2'], () => {}));

test('records that a callback or a function makes keep their optional fields', t => compareTyped(t, `
	interface Row { id: i32; name?: string; load?: () => i32 } type Mode = 1 | 2 | 3; const pick = (): Mode => Date.now() > 0 ? 2 : 1, m = pick();
	const names = ['a', 'b'], rows: Row[] = names.map((name, id) => ({ id, name })), bare: Row[] = names.map((_, id) => ({ id })), make = (id: i32) => ({ id }), made: Row = make(4);
	class Source { row() { return { id: 5 }; } get list() { return [m]; } modes() { return new Set([m]); } } const source = new Source(), row: Row = source.row(), list: i32[] = source.list, set: Set<i32> = source.modes();
	rows[0]!.name = 'c'; bare[0]!.name = 'd'; made.name = 'e'; row.name = 'f'; list.push(9); set.add(9);
	console.log(rows.map(r => (r.name ?? '-') + r.id).join(), bare.map(r => (r.name ?? '-') + r.id).join(), made.name, row.name, list.join(), set.size);
	const load = async () => ({ id: 6 }), later: Row = await load(); later.name = 'g'; console.log(later.name, later.id);
	const modes: { mode: i32 }[] = []; modes.push({ mode: m }); modes[0]!.mode = 9; console.log(modes[0]!.mode);
`, ['c0,b1 d0,-1 e f 2,9 2', 'g 6', '9'], () => {}));

test('a number beside promises takes their type in every combination', t => compareTyped(t, `
	type Level = 0.5 | 5; enum E { A = 1, B = 3 } const l5: 5[] = [5], five: 5 = 5, yes = Date.now() > 0; async function lev(): Promise<Level> { return 5; } async function half(): Promise<f32> { return 0.5; }
	const l = [l5[0]!, lev()]; console.log(await Promise.race([l5[0]!, lev()]) / 2, await Promise.race([lev(), l5[0]!]) / 2, await Promise.any([five!, lev()]) / 2, await Promise.race([yes ? five : l5[0]!, half()]) / 2, await Promise.race(l) / 2);
	console.log(await Promise.race([...l5, lev()]) / 2, await Promise.race([E.B, lev()]) / 2, await Promise.race([lev(), E.B]) / 2, await Promise.resolve(yes ? E.B : E.A));
	const all = await Promise.all([five, lev()]), settled = await Promise.allSettled([five, lev()]); console.log(all[0] / 2.0, all[1] / 2, all.map(x => x === 5).join()); all.forEach(x => console.log(x === 5));
	for (const x of settled) if (x.status === 'fulfilled') console.log(x.value === 5); const last = settled[1]; if (last.status === 'fulfilled') console.log(last.value / 2);
`, ['2.5 2.5 2.5 2.5 2.5', '2.5 1.5 2.5 3', '2.5 2.5 true,true', 'true', 'true', 'true', 'true', '2.5'], () => {}));

test('a union of a number type and a constant that it cannot store keeps both', t => compareTyped(t, `
	enum E { A = 1, B = 3 } type Level = 0.5 | 5; const yes = Date.now() > 0, a: i32 | 0.5 = 0.5, b: u8 | 300 = 300, c: u32 | -1 = -1, d: 4000000000 | E = 4000000000, e: Level | E = yes ? 0.5 : E.A, f: i32 | 7 = 7, g: Level | E | null = yes ? 0.5 : null;
	console.log(a, b, c, d, e, f, g); const isHalf = (x: E | 0.5) => x === 0.5, list: (Level | E)[] = [0.5, E.B]; console.log(isHalf(0.5), isHalf(E.A), list.join());
	const wide = (n: 1 | 5) => { const k: (0.5 | 1 | 5)[] = [n], r: { v: 0.5 | 1 | 5 } = { v: n }; return k[0]! / 2 + r.v / 2; }; console.log(wide(5));
`, ['0.5 300 -1 4000000000 0.5 7 0.5', 'true false 0.5,3', '5'], () => {}));

test('a generic helper accepts new records with texts, booleans and null', t => compareTyped(t, `
	interface Row { id: i32; name: string; ok?: boolean } function put<K, V>(m: Map<K, V>, k: K, v: V) { m.set(k, v); return m; } function add<T>(l: T[], x: T) { l.push(x); return l; } const same = <T>(x: T) => x, call = <T, R>(f: (x: T) => R, x: T) => f(x);
	const rows: Row[] = [], flags = new Map<string, { ok: boolean }>(), nulls: { v: string | null }[] = []; add(rows, { id: 1, name: 'a' }); add(rows, { id: 2, name: 'b', ok: true }); put(flags, 'a', { ok: true }); add(nulls, { v: null }); add(nulls, { v: 'x' }); const first = <T>(x: T, l: T[]) => { l.unshift(x); return x; }; first({ id: 0, name: 'n' }, rows).ok = false;
	rows[1]!.name = 'z'; flags.get('a')!.ok = false; nulls[0]!.v = 'y'; console.log(rows.map(r => r.name + r.id).join(), flags.get('a')!.ok, nulls.map(x => x.v).join());
	const state = [1, 5, 9].reduce((s, x) => ({ any: s.any || x > 4, text: s.text + x, n: s.n + 1 }), { any: false, text: '', n: 0 }), row: Row = same({ id: 3, name: 'c' }); row.name = 'd'; console.log(state.any, state.text, state.n / 2.0, row.name, call((l: i32[]) => l.length, [1, 2]));
	class Cell<T extends i32 | string> { constructor(private v: T) {} get() { return this.v; } } console.log(new Cell(5).get() / 2.0, new Cell('a').get(), new Cell<i32>(7).get() + 1);
`, ['n0,z1,b2 false y,x', 'true 159 1.5 d 2', '2.5 a 8'], () => {}));

test('a computed list of 1.0 and 0.0 holds f32', t => compareTyped(t, `
	const l: i32[] = [5, 20], flags = (l: readonly i32[]) => l.map(x => x > 10 ? 1.0 : 0.0), f = flags(l); f.push(f[1]!); console.log(f.join(), f.map(x => x / 2).join(), f.reduce((a, x) => a + x / 2, 0.0));
	let n = 0.0; for (const x of flags(l)) n += x / 2; for (const x of l.map(x => x > 10 ? 1.0 : 0)) n += x / 4; console.log(n);
	class Bits { l = [5, 20].map(x => x > 10 ? 1.0 : 0.0); sum() { let n = 0.0; for (const x of this.l) n += x / 2; return n; } } const later = async (l: readonly i32[]) => l.map(x => x > 10 ? 1.0 : 0.0); console.log(new Bits().sum(), new Bits().l[1]! / 2, (await later(l)).map(x => x / 2).join());
`, ['0,1,1 0,0.5,0.5 1', '0.75', '0.5 0.5 0,0.5'], () => {}));

test('a subclass inherits methods that return this or a list of its base class', t => compareTyped(t, `
	class Repo<T> { rows: T[] = []; add(x: T) { this.rows.push(x); return this; } all() { return this.rows; } where(f: (x: T) => boolean) { return this.rows.filter(f); } copy() { return [this]; } }
	class Names extends Repo<string> { hi() { return this.add('hi').rows.length; } } class Prices extends Repo<{ id: i32; price: f32 }> { total() { return this.all().reduce((a, p) => a + p.price, 0.0); } ids() { return this.where(x => x.id > 1).map(x => x.id); } }
	class Last<T> extends Repo<T> { last() { return this.rows[this.rows.length - 1]; } } const names = new Names().add('a').add('b'), prices = new Prices().add({ id: 1, price: 2.5 }).add({ id: 5, price: 1 });
	console.log(names.hi(), names.rows.join(), prices.total(), prices.ids().join(), prices.all().map(p => p.id / 2.0).join(), new Last<i32>().add(5).add(9).last(), prices.copy()[0]!.total());
	class Base { n = 0; up(x: i32) { this.n += x; return this; } } class Twice extends Base { override up(x: i32) { super.up(x); return this; } twice() { this.n *= 2; return this; } } const use = (b: Base) => b.up(1).n; console.log(new Twice().up(2).twice().up(1).n, use(new Twice()));
	class Pair<A, B> { a: A[] = []; b: B[] = []; first() { return this.a; } second() { return this.b; } } class Named<T> extends Pair<string, T> {} const pair = new Named<f32>(); pair.a.push('x'); pair.b.push(5); console.log(pair.first().map(x => x + 'y').join(), pair.second().map(x => x / 2).join());
`, ['3 a,b,hi 3.5 5 0.5,2.5 9 3.5', '5 1', 'xy 2.5'], () => {}));

test('a type that names itself and a record of a generic call keep their descriptions finite and exact', t => compareTyped(t, `
	type Tree = Map<string, Tree>; type Level = 0.5 | 5; interface Node { v: i32; kids: Node[] } function tree(): Tree { return new Map(); } const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5, t = tree(), m: Tree = new Map([['x', t]]);
	t.set('a', tree()); (yes ? t : m).set('b', m); const later = async (): Promise<Tree> => m, l = await Promise.all([later(), later()]); l[0]!.set('c', l[1]!); console.log(t.size, t.get('a')!.size, m.size, [t, m].length);
	const leaf = (v: i32): Node => ({ v, kids: [] }), root = leaf(1), sum = (n: Node): i32 => n.kids.reduce((a, k) => a + sum(k), n.v); root.kids.push(leaf(2), leaf(3)); console.log(sum(root), [root, leaf(5)].map(sum).join());
	function run<T, R>(x: T, f: (x: T) => R): R { return f(x); } console.log(run({ v: level }, x => [x.v])[0]! / 4.0, run({ v: level }, ({ v }) => v) / 4.0, run({ l: [level] }, x => x.l[0]!) / 4.0, run({ v: level }, x => x.v === 5 ? x.v : 0.5) / 4.0);
`, ['2 0 2 2', '6 6,5', '1.25 1.25 1.25 1.25'], () => {}));

test('reduce starts with a null and a list holds the members of two enums', t => compareTyped(t, `
	enum A { X = 1, Y } enum B { Q = 5 } interface Low { top?: i32; n: i32 } const l: i32[] = [7, 3], none: Low = { n: 0 }, seed: { top: i32 | null; n: i32 } = { top: null, n: 0 };
	const r = l.reduce((a, x) => ({ top: a.top === null || x > a.top ? x : a.top, n: a.n + 1 }), { top: null as i32 | null, n: 0 }), s = l.reduce((a, x) => ({ top: a.top === null || x < a.top ? x : a.top, n: a.n + 1 }), seed); console.log(r.top, r.n, s.top, seed.top);
	const t = ['b', 'a'].reduce((a, x) => ({ last: x, n: a.n + 1 }), { last: null as string | null, n: 0 }), o = l.reduce((a, x) => ({ top: x, n: a.n + 1 }), none), g = l.reduce((a, x) => [...a, x], [null] as (i32 | null)[]); console.log(t.last, t.n, o.top, o.n, g.length, g[2]);
	const both = [A.X, B.Q], of = (x: i32) => x > 2 ? [A.Y, B.Q] : [A.X, B.Q]; console.log(both.join(), of(3).join(), both.map(x => x === A.X ? 'x' : 'q').join());
	const cursor = { [Symbol.iterator]() { return { next() { return { done: false, value: 1 }; }, return() { return { done: true, value: undefined }; } }; } }; for (const n of cursor) { console.log(n); break; }
`, ['7 2 3 null', 'a 2 3 2 3 3', '1,5 2,5 x,q', '1'], () => {}));

test('a list or record that something else still holds cannot go to a place that stores other numbers', () => {
	const head = 'type Mode = 1 | 2 | 3; type Level = 0.5 | 5; const yes = Date.now() > 0, m: Mode = yes ? 2 : 1, kept: Mode[] = [1]; ';
	const holds = /holds only 1 \| 2/, fixed = /mutable and invariant/, storage = /i32 cannot become f32/;
	for (const [body, message] of [
		['const id = <T>(x: T) => x, l: i32[] = id(kept); l.push(9);', holds],
		['class Box<T> { constructor(private v: T) {} get() { return this.v; } } const l: i32[] = new Box(kept).get(); l.push(9);', holds],
		['const r: { v: Mode } & { w: i32 } = { v: m, w: 1 }, o: { v: i32 } = r; o.v = 9;', fixed],
		['class A { make(): Mode[] { return [m]; } } class B extends A { override make() { return kept; } } const a: A = new B(), l: i32[] = a.make(); l.push(9);', holds],
		['let make = (): Mode[] => [m]; if (yes) make = () => kept; const l: i32[] = make(); l.push(9);', holds],
		['const make = (): { v: Mode; first(): Mode } => ({ v: m, first() { return this.v; } }), o: { v: i32; first(): Mode } = make(); o.v = 9;', fixed],
		['const l5: 5[] = [5], make = () => [...l5], l: Level[] = make(); console.log(l[0]! / 2);', storage],
		['const o = { l: [m] }, { l } = o, w: i32[] = l; w.push(9); console.log(o.l[0]);', holds],
		['const l: i32[][] = []; l.push(kept);', holds],
		['const l = new Map<string, i32[]>(); l.set(\'a\', kept);', holds],
		['class Box<T> { l: T[] = []; add(x: T) { this.l.push(x); } } new Box<i32[]>().add(kept);', holds],
		['const t = { v: 5 } as const, l: { v: Level }[] = []; l.push(t); console.log(l[0]!.v / 2);', storage],
		['const o: Set<5> = new Set([5]), s: Set<Level> = new Set(o); console.log(s.size);', /iterable element: .*i32 cannot become f32/],
		['interface Box<T> { v: T } const a: Box<5> = { v: 5 }, b: Box<Level> = { v: 0.5 }; for (const x of [a, b]) console.log(x.v === 5);', /store different numeric types/],
		['const f = (l: (i32 | null)[]) => { l.push(null); }; f(kept);', /Declare the list as \(null \| i32\)\[\]/],
		['const s = new Set<Mode>(), f = (x: Set<i32>) => { x.add(9); }; f(s); for (const v of s) console.log(v);', /Declare the value with the type argument i32/],
	]) assert.throws(() => compileSource(head + body, { fileName: 'shown.ts' }), message, body);
});
