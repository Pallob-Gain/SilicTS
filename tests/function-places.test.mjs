// SilicTS new functions in typed places: the place names the number type of the result. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';

// An i32 prints like an f64, but only an f64 has a half.
const half = "const half = (v: string | f64 | null | undefined) => typeof v === 'number' ? `${v / 2}` : `${v}`;";
const places = [
	['a variable, a field and a list', `${half} type F = (v: string | i32) => string | f64; interface R { f: F; g?: F } class C { f: F = v => v; }
		const a: F = v => v, b: F = v => { return v; }, c: F = function (v) { return v; }, r: R = { f: v => v, g: v => v }, l: F[] = [v => v], t: [i32, F] = [1, v => v], o = new C();
		console.log([a, b, c, r.f, r.g!, l[0], t[1], o.f].map(f => half(f(3)) + half(f('a'))).join());`, '1.5a,1.5a,1.5a,1.5a,1.5a,1.5a,1.5a,1.5a'],
	['a plain number', `const a: (v: i32) => f64 = v => v, b: (v: i32) => i64 = v => v, c: (v: f64) => i32 = v => v, d: () => f64 = () => 5; let e: (v: i32) => f64 = v => v + 1; e = v => v;
		console.log(a(3) / 2, b(3) + 9007199254740000, c(4) + 1, d() / 2, e(3) / 2);`, '1.5 9007199254740003 5 2.5 1.5'],
	['a dictionary', `const all: Record<string, (v: i32) => f64> = { a: v => v, b: 1 + 1 === 2 ? v => v : v => 0, ['c']: v => v }, deep: Record<string, { f: (v: i32) => f64 }> = { a: { f: v => v } },
		lists: Record<string, ((v: i32) => f64)[]> = { a: [v => v] }, twice: Record<string, Record<string, (v: i32) => f64>> = { a: { b: v => v } }, late: Record<string, (v: i32) => f64> = {};
		late.a = v => v; late['b'] = v => v; console.log(all.a(3) / 2, all.b(5) / 2, all.c(7) / 2, deep.a.f(3) / 2, lists.a[0](3) / 2, twice.a.b(3) / 2, late.a(3) / 2, late.b(3) / 2);`, '1.5 2.5 3.5 1.5 1.5 1.5 1.5 1.5'],
	['a place that can be empty', `const a: ((v: i32) => f64) | null = v => v, b: { f: ((v: i32) => f64) | null } = { f: v => v }, c: ((v: i32) => f64) | string = v => v; class T { on: ((v: i32) => f64) | null = null; run() { return this.on ? this.on(3) : 0; } }
		function run(f?: (v: i32) => f64 | null) { return (f?.(3) ?? 1) / 2; } const t = new T(); t.on = v => v; const m = new Map<string, (v: i32) => f64>([['a', v => v]]);
		console.log(a(3) / 2, b.f!(3) / 2, typeof c === 'string' ? c : c(3) / 2, t.run() / 2, run(v => v), run(v => null), run(), m.get('a')!(3) / 2);`, '1.5 1.5 1.5 1.5 1.5 0.5 0.5 1.5'],
	['a generic place', `type F<T> = (v: i32) => T; interface B<T> { f: F<T> } class Box<T> { constructor(readonly f: () => T) {} } function run<T>(b: B<T>) { return b.f(3); }
		const a: F<f64> = v => v, b: B<f64> = { f: v => v }, n: i32 = 7; console.log(a(3) / 2, b.f(3) / 2, new Box<f64>(() => n).f() / 2, run<f64>({ f: v => v }) / 2);`, '1.5 1.5 3.5 1.5'],
	['several results', `${half} const f: (v: i32) => f64 | string | null = v => { if (v > 5) return 'big'; if (v < 0) return null; if (v === 1) return 0.5; try { return v; } finally { if (v === 4) console.log('four'); } }; console.log([9, -1, 1, 4].map(v => half(f(v))).join());
		const g: (v: i32) => f64 | undefined = v => { if (v > 5) return v; return; }; console.log(half(g(9)), half(g(1)));`, 'four', 'big,null,0.25,2', '4.5 undefined'],
	['a new list, record or function', `const a: (v: i32) => (f64 | null)[] = v => [v, null], b: (v: i32) => { v: f64 } = v => ({ v }), c: (v: i32) => () => f64 = v => () => v, inner = c(3); console.log((a(3)[0] ?? 0) / 2, b(3).v / 2, inner() / 2);`, '1.5 1.5 1.5'],
	['a function that has its own type', 'const same = (v: string | i32) => v; const f: (v: string | i32) => string | i32 = same; const keep: (v: i32) => void = v => v + 1; keep(1); const v = f(3); console.log(typeof v === \'number\' ? v + 1 : v);', '4'],
	['a method of a record that can have one of two types', `interface Shape { area(): f64 } interface Named { area(): f64; name: string } function show(x: Shape | Named) { return x.area() / 2; } interface A { get(): 0.5 | 5 } interface B { get(): 0.5 | 5; n: string }
		const all: (A | B)[] = [{ get() { return 5; } }, { get() { return 0.5; }, n: 'q' }]; console.log(show({ area() { return 5; } }), show({ area() { return 7; }, name: 'q' }), all.map(x => x.get() / 2).join());`, '2.5 3.5 2.5,0.25'],
	['a function field of a record that can have one of two types', `interface Poll { read: () => i32 | null } interface Slow { read: () => i32 | null; every: i32 } const a: (Poll | Slow)[] = [{ read: () => 5 }, { read: () => { return 7; }, every: 3 }];
		interface Maybe { read?: () => f64 | string } interface More { read?: () => f64 | string; every: i32 } const b: (Maybe | More)[] = [{ read: () => 5 }, { every: 1 }, { read: () => 'q', every: 3 }];
		${half} console.log(a.map(x => (x.read() ?? 0) + 1).join(), b.map(x => half(x.read?.())).join());`, '6,8 2.5,undefined,q'],
	['a union of function types', `type F = (() => f64 | null) | (() => f64 | null | string); type S = { k: 'a'; f: () => f64 | null } | { k: 'b'; f: () => string | null }; ${half} const a: F = () => 5, b: F | string = () => 5, l: S[] = [{ k: 'a', f: () => 5 }, { k: 'b', f: () => 'q' }];
		interface Two { (a: string): 0.5 | 5; (a: i32): 0.5 | 5 } const g: Two = (a: string | i32) => 5; console.log(half(a()), typeof b === 'string' ? b : half(b()), l.map(x => half(x.f())).join(), g('a') / 2, g(1) / 2);`, '2.5 2.5 2.5,q 2.5 2.5'],
	['the values of a new list in a call', `${half} function all(...v: (string | f64 | null)[]) { return v.map(half).join(); } function some(a: string, b: string | f64, ...v: (string | f64)[]) { return a + half(b) + v.map(half).join(); }
		class C { s: string; constructor(...v: (string | f64)[]) { this.s = v.map(half).join(); } all(...v: (string | f64)[]) { return v.map(half).join(); } } function id<T>(...v: T[]): T[] { return v; }
		function f(k: string | i32) { return [all('q', ...[k, 'x'], 3, ...[1, null, k]), some(...['q', k, 'x', k] as const), new C(...[k, 'x']).s, new C().all(...[k, 'x']), id(...[k, 'x']).length].join(' '); }
		console.log(f(5)); console.log(f('a')); console.log(all(...[5, 'x']), all(...[0.1, 'x', 3]));`, 'q,2.5,x,1.5,0.5,null,2.5 q2.5x,2.5 2.5,x 2.5,x 2', 'q,a,x,1.5,0.5,null,a qax,a a,x a,x 2', '2.5,x 0.05,x,1.5'],
	['one new list and one existing list', `function all(...v: (string | f64)[]) { return v.map(x => typeof x === 'number' ? x / 2 : x).join(); } const n: i32 = 3, own: i32[] = [3, 5], mixed: (string | i32)[] = [3, 'a']; console.log(all(...[n, 5]), all(...own), all(...mixed));`, '1.5,2.5 1.5,2.5 1.5,a'],
];

test('a new function returns the number type of its place in Node, the interpreter and native code', { timeout: 600000 }, t => compareAll(t, places));

test('a new async function delivers the number type of its place', { timeout: 300000 }, t => compareAll(t, [['async functions', `${half} type F = (v: string | i32) => Promise<string | f64>; const a: F = async v => v, b: F = async v => { await Promise.resolve(); return v; }, c: F = async function (v) { return v; }, r: { f: F } = { f: async v => v }, d: Record<string, F> = { f: async v => v };
		const plain: (v: i32) => Promise<f64> = async v => v, fixed: () => Promise<f64 | null> = async () => 5, list: (v: i32) => Promise<f64[]> = async v => [v], record: (v: i32) => Promise<{ v: f64 }> = async v => ({ v });
		const load = async (): Promise<i32> => 3, passed: () => Promise<f64> = async () => await load(); const run = (f: F) => f(3);
		async function main() { for (const f of [a, b, c, (v: string | i32) => r.f(v), (v: string | i32) => d.f(v)]) console.log(half(await f(3)), half(await f('a'))); const [x, y] = await Promise.all([plain(3), plain(5)]); console.log(x / 2, y / 2, half(await fixed()), (await list(3))[0] / 2, (await record(3)).v / 2, await passed() / 2, half(await run(async v => v))); } main();`,
	'1.5 a', '1.5 a', '1.5 a', '1.5 a', '1.5 a', '1.5 2.5 2.5 1.5 1.5 1.5 1.5']]));

test('a function with a name keeps its own number type', () => {
	for (const source of ['const own = (v: i32) => v; const f: (v: i32) => f64 = own;', 'function own(v: i32) { return v; } const all: Record<string, (v: i32) => f64> = { own };',
		'const own = (v: i32) => v; const f: ((v: i32) => f64) | null = own;'])
		assert.throws(() => compileSource(source, { fileName: 'fixture.ts' }), /i32 cannot become f64|identical numeric signatures/, source);
	assert.throws(() => compileSource('async function load(): Promise<i32> { return 3; } const f: () => Promise<f64> = async () => load();', { fileName: 'fixture.ts' }), /This Promise delivers 'i32', but the function returns 'f64'/);
	// Nothing converts the numbers of an existing list or record.
	for (const source of ['const list: i32[] = [3]; const f: () => f64[] = () => list;', 'const row: { v: i32 } = { v: 3 }; const f: () => { v: f64 } = () => row;'])
		assert.throws(() => compileSource(source, { fileName: 'fixture.ts' }), /The alternatives store different numeric types|array shape does not match|disjoint/, source);
});
