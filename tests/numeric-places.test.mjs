// SilicTS numbers that take their type from the place that receives them. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const refused = (source, message) => assert.throws(() => compileSource(source, { fileName: 'places.ts' }), message);
const load = `
	async function df(id: int): Promise<f64> { if (id < 0) throw new Error('low'); return id; }
	async function di(id: int): Promise<int> { if (id < 0) throw new Error('low'); return id; }
	const yes = Date.now() > 0;
	const n: int = yes ? 3 : 4;
`;
const third = String(3 * 0.1);

test('every value of a nested choice beside a Promise takes the type of the Promise', t => compareTyped(t, `${load}
	async function f(a: boolean, b: boolean) { return await (a ? (b ? 0.1 : 5) : df(3)); }
	console.log(await f(true, true), await f(true, false), await f(false, false));
	console.log(await df(-3).catch(() => yes ? 0.1 : 5), await df(-3).then(v => v, () => yes ? 0.2 : 5));
	console.log(await df(-1).catch(() => n * 0.1), await df(-1).catch(() => (yes ? n * 0.1 : 0.7)), await df(-1).catch(() => (yes && 0.1) || 0.7));
	async function g(k: int) { if (k === 0) return df(3); return (!yes && 7) || 0.1; }
	console.log(await g(0), await g(1));
	const all = await Promise.all([df(1), 0.1, yes ? 0.2 : 7]);
	console.log(all[0]! / 3, all[1]!, all[2]!);
`, ['0.1 5 3', '0.1 0.2', `${third} ${third} 0.1`, '3 0.1', `${1 / 3} 0.1 0.2`], () => {}));

test('an integer calculation with a decimal constant is exact in an f64 place', t => compareTyped(t, `${load}
	const x: f64 = n * 0.1, y: f64 = yes ? n * 0.1 : 5;
	function f(k: int): f64 { return k * 0.1; }
	function g(k: int): f64 { return yes ? k * 0.1 : -(k * 0.3); }
	const h = (k: int): f64 => (k > 2 && 0.1) || 0.7;
	console.log(x, y, f(3), g(3), h(3), h(1));
	let u: f64 = 0; u = yes ? 0.1 + n : 0.5; console.log(u);
	u += yes ? 0.1 : 0.2; console.log(u);
`, [`${third} ${third} ${third} ${third} 0.1 0.7`, String(0.1 + 3), String(0.1 + 3 + 0.1)], () => {}));

test('NaN and Infinity fit beside every floating Promise', t => compareTyped(t, `${load}
	console.log(await df(-3).catch(() => NaN), await df(-3).catch(() => yes ? NaN : 0.1), await df(-3).catch(() => yes ? 0.1 : NaN));
	console.log(await df(-3).catch(() => yes ? NaN : null), await df(-3).catch(() => yes ? null : NaN), await df(-3).catch(() => { if (yes) return -Infinity; return undefined; }));
	console.log(await df(2).then(v => v / 3, () => yes ? null : NaN));
`, ['NaN NaN 0.1', 'NaN null -Infinity', String(2 / 3)], () => {}));

test('an await of plain numbers and an await that a test has already decided keep their type', t => compareTyped(t, `${load}
	async function d3(id: int): Promise<f32> { return id; }
	async function g(b: boolean, c: boolean) { return (await (!b ? (c ? 7 : 0.5) : ((b && 7) || d3(3)))) / 2; }
	console.log(await g(true, true), await g(false, false), await g(false, true));
	async function h(b: boolean, x: f64 | null) { return String((await (b ? 7 : 0.5)) / 2) + ' ' + String(await (b ? x : null)) + ' ' + String((await (b ? 1 : undefined)) ?? 0.25); }
	console.log(await h(true, 0.1), await h(false, 3));
`, ['3.5 0.25 3.5', '3.5 0.1 1 0.25 null 0.25'], () => {}));

test('a field, a variable and a return can hold a Promise or a number', t => compareTyped(t, `${load}
	class A { p; constructor(b: boolean) { this.p = b ? di(3) : 7; } async get() { return (await this.p) / 2.0; } }
	console.log(await new A(true).get(), await new A(false).get());
	let p = yes ? di(3) : 7;
	console.log((await p) / 2.0);
	p = 5;
	console.log((await p) / 2.0);
	async function f(m: Map<string, int>, k: int): Promise<int> { return m.get('a') ?? di(k).catch(() => 9); }
	console.log(await f(new Map(), -1), await f(new Map([['a', 2]]), 3));
	async function g(b: boolean, k: int): Promise<int> { return b ? k : di(k).then(v => v > 1 ? v : 9); }
	console.log(await g(false, 1), await g(true, 3));
`, ['1.5 3.5', '1.5', '2.5', '9 2', '9 3'], () => {}));

test('a named handler beside a literal gives the Promise its number type', t => compareTyped(t, `${load}
	function next(x: int) { return x + 1; }
	function real(x: int): f64 { return x + 0.5; }
	async function g(b: boolean) { return String((await (b ? di(3).then(next, () => 2) : Date.now() > 0 ? 9 : null)) ?? 7); }
	console.log(await g(false), await g(true));
	console.log((await di(-3).then(real, () => 7)) / 2.0, (await di(3).then(real, () => 7)) / 2.0, (await di(-3).then(() => 7, () => 5)) / 2.0);
`, ['9 4', '3.5 1.75 2.5'], () => {}));

test('then() with a named function or without a first handler delivers the exact number type', async t => {
	await compareTyped(t, `
		async function dl(id: int): Promise<i64> { if (id < 0) throw new Error('low'); return id; }
		async function di(id: int): Promise<int> { return id; }
		const yes = Date.now() > 0, more = (x: i64) => x + 1;
		function next(x: int) { return x + 1; }
		function half(x: int) { return x / 2.0; }
		function small(x: int) { return x > 5 ? x : undefined; }
		function show(x: int) { console.log(x / 2.0); }
		async function g(b: boolean) { return String((await (b ? dl(-3).then(null, () => 9) : yes ? 9 : null)) ?? 7); }
		console.log(await g(false), await g(true), (await dl(3).then(undefined, () => 9)) + 5000000000);
		const list = [dl(-3).then(null, () => 9)], held = { p: di(4).then(next) };
		for await (const x of list) console.log(x + 5000000000);
		console.log((await held.p) / 2.0, (await di(3).then(next)) / 8.0, (await di(3).then(half)) / 2, (await dl(3).then(more)) + 5000000000);
		console.log(await di(3).then(small), ((await di(7).then(small)) ?? 1) / 2.0);
		await di(3).then(show);
	`, ['9 9 5000000003', '5000000009', '2.5 0.5 0.75 5000000004', 'undefined 3.5', '1.5'], () => {});
	refused('async function di(): Promise<int> { return 1; } console.log(await di().then(null, () => 0.5));', /One result of this Promise is 'i32' and another one is 'f32'/);
});

test('a long chain of choices between Promises compiles at once', t => {
	const chain = Array.from({ length: 24 }, (_, i) => `const p${i + 1} = n === ${i} ? p${i} : p${i};`).join('\n');
	return compareTyped(t, `${load} const p0 = di(3); ${chain} console.log((await p24) + 1);`, ['4'], () => {});
});

test('a search for a constant delivers the number type of the list', t => compareTyped(t, `${load}
	const l: f64[] = [1.5, 3, 0.1], whole: int[] = [1, 3, 9];
	const w = l.find(x => x === 3)!;
	console.log(w / 2, w === 3, l.filter(x => x === 3)[0]! / 2);
	const k = l.find(x => x === 3 || x === 1.5);
	console.log(k! / 2);
	function pick() { return l.find(x => x === 0.1); }
	console.log((pick() ?? 0) / 3);
	const r = { v: l.find(x => x === 0.1) ?? 5 };
	console.log(r.v / 3);
	class H { best = l.find(x => x === 0.1)!; half() { return this.best / 2; } }
	console.log(new H().half(), (yes ? l.find(x => x === 0.1)! : 7) / 2);
	console.log(whole.find(x => x === 3)! / 2.0, whole.find(x => x === 3)! / 2, whole.find(x => x === 3) ?? 0.5);
	const names = new Map<string, f64>([['a', 0.1]]);
	console.log([...names.values()].find(x => x === 0.1)! / 3);
`, ['1.5 true 1.5', '0.75', String(0.1 / 3), String(0.1 / 3), '0.05 0.05', '1.5 1 3', String(0.1 / 3)], () => {}));

// type Level = 0.5 | 5 stores 5 as a floating number everywhere.
test('a function with a written list of numbers as its result delivers one type', t => compareTyped(t, `${load}
	type Level = 0.5 | 5; type Mode = 1 | 2 | 3;
	interface Source { level(): Level; mode(): Mode; opt?(k: int): Level | undefined; load(): Promise<Level>; }
	const s: Source = { level: () => 5, mode: () => 3, opt: k => k > 1 ? 5 : undefined, load: async () => 5 };
	const o: Source = { level() { return 5; }, mode() { return 3; }, async load() { return 5; } };
	class Made implements Source { level(): Level { return 5; } mode(): Mode { return 3; } async load(): Promise<Level> { return 5; } }
	const sources: Source[] = [s, o, new Made()];
	for (const x of sources) console.log(x.level() / 2, x.mode() / 2.0, (await x.load()) / 2, (x.opt?.(2) ?? 0.5) / 2);
	interface Box<T> { get(k: int): T; }
	const box: Box<Level> = { get: k => k > 1 ? 5 : 0.5 };
	console.log(box.get(2) / 2, box.get(1) / 2);
	function twice(cb: (k: int) => Level) { const first = cb(1); return first / 2 + cb(2) / 2; }
	function five(): Level { return 5; }
	console.log(twice(k => { if (k > 1) return 5; return 0.5; }), twice(() => 5), twice(function () { return 5; }), twice(five));
	const one: () => Level = yes ? () => 5 : () => 0.5;
	console.log(one() / 2);
	const levels = new Map<string, Level>([['a', 5]]), list: Level[] = [5, 0.5];
	const found = levels.get('a');
	if (found !== undefined) console.log(found / 2, list.at(0)! / 2, list.pop()! / 2);
`, ['2.5 1.5 2.5 2.5', '2.5 1.5 2.5 0.25', '2.5 1.5 2.5 0.25', '2.5 0.25', '2.75 5 5 5', '2.5', '2.5 2.5 0.25'], () => {}));

test('a field takes the type of all values that its constructor stores', async t => {
	await compareTyped(t, `
		class A { n; constructor(b: boolean) { if (b) this.n = 1; else this.n = 2.5; } }
		console.log(new A(true).n / 4, new A(false).n / 4);
		class P { #r = 0.5; #c = 1; #n; constructor(n: int) { this.#n = n; } add(k: f32) { this.#r += k; this.#c += 1; return this.#r * this.#c / this.#n; } }
		console.log(new P(2).add(1.25));
	`, ['0.25 0.625', '1.75'], () => {});
	refused('class A { #r; constructor() { this.#r = 0; } add(k: f64) { this.#r += k; return this.#r; } } console.log(new A().add(2.5));', /integer initializer and a floating write require an explicit type/);
	refused('class A { r; constructor() { this.r = 0; } add(k: f64) { this.r += k; return this.r; } } console.log(new A().add(2.5));', /integer initializer and a floating write require an explicit type/);
});

test('one field of several classes needs one number type', async t => {
	await compareTyped(t, `
		class A { v = 1; } class B { v = 2; }
		function f(b: boolean) { const x = b ? new A() : new B(); x.v = 5; return x.v / 2; }
		class C { constructor(public v = 7) {} } class D { get v() { return 9; } }
		function g(b: boolean) { const x = b ? new C() : new D(); return x.v / 2; }
		class E { v: f64 = 0.1; } class F { v: f64 = 3; }
		function h(x: E | F) { const { v } = x; return v / 3; }
		console.log(f(true), f(false), g(true), g(false), h(new E()), h(new F()));
	`, [`2 2 3 4 ${0.1 / 3} 1`], () => {});
	for (const [a, b] of [['v = 1;', 'v = 0.5;'], ['get v() { return 1; }', 'get v() { return 0.5; }'], ['v: int = 1;', 'v: f32 = 0.5;']])
		for (const read of ['x.v', '{ const { v } = x; return v / 2; }'])
			refused(`class A { ${a} } class B { ${b} } function f(x: A | B) { ${read === 'x.v' ? 'return x.v / 2;' : read.slice(1, -1)} } console.log(f(new A()), f(new B()));`, /numeric type of an operand is not known here/);
});

// A handler delivers a value of the enum, not only a number of its width.
for (const [name, members, last] of [['whole numbers', 'First = 1, Last = 2', 'E.Last'], ['fractions', 'First = 1, Last = 2.5', 'E.Last'], ['one member', 'First = 1', 'E.First']]) {
	const source = `
		enum E { ${members} }
		const given: Promise<E> = Promise.resolve(E.First);
		const then: Promise<E> = given.then(x => x), choice: Promise<E> = given.then(x => x === E.First ? ${last} : E.First);
		const open: Promise<E | undefined> = given.then(x => x === E.First ? undefined : x), text: Promise<E | string> = given.then(x => x === E.First ? 'a' : x);
		const chain: Promise<E> = given.then(x => x).then(() => ${last}).catch(() => E.First), both: Promise<E> = given.then(x => x, () => E.First);
		const list: Promise<E>[] = [given, given.then(x => x), choice];
		console.log(String(await then), String(await choice), String(await open), String(await text), String(await chain), String(await both), (await Promise.all(list)).join());
	`, end = { 'whole numbers': 2, fractions: 2.5, 'one member': 1 }[name];
	test(`a handler delivers a value of an enum with ${name}`, t => compareTyped(t, source, [`1 ${end} undefined a ${end} 1 1,1,${end}`], () => {}));
}

test('a union of literals has one number type wherever a value can be missing', t => compareTyped(t, `
	type Level = 0.5 | 5; type Big = 1 | 4000000000; type Mode = 1 | 2 | 3;
	interface R { n: Level | null }
	const x: R = { n: null }, m = new Map<string, Level>([['a', 5]]), yes = Date.now() > 0;
	const n: Level | null = yes ? null : 5, { n: own }: R = { n: 5 };
	function f(x: Level | null) { return (x ?? 0.5) / 2; }
	console.log(x.n ?? m.get('a')!, (n ?? m.get('a')!) > 2, f(5), f(null), (own ?? 0.5) / 2);
	const big = new Map<string, Big | null>([['a', 4000000000], ['b', null]]), slot: [Level | null, int] = [5, 3];
	console.log((big.get('a') ?? 1) + 1, (big.get('b') ?? 1) + 1, (slot[0] ?? 0.5) / 2);
	function* levels(): Generator<Level, void, undefined> { yield 5; yield 0.5; }
	for (const x of levels()) console.log(x / 2);
	type Msg = { t: 'gain'; v: Level } | { t: 'off' };
	function gain(m: Msg) { return m.t === 'gain' ? m.v / 2 : 0; }
	function id<T>(x: T): T { return x; }
	const mode: Mode = id<Mode>(3);
	class Store { private m = new Map<string, Level>(); put(k: string, v: Level) { this.m.set(k, v); } get(k: string) { return this.m.get(k) ?? 0.5; } }
	const s = new Store(); s.put('a', 5);
	console.log(gain({ t: 'gain', v: 5 }), gain({ t: 'off' }), mode, s.get('a'), s.get('b'));
`, ['5 true 2.5 0.25 2.5', '4000000001 2 2.5', '2.5', '0.25', '2.5 0 3 5 0.5'], () => {}));

test('a handler delivers a member of a union of literals', t => compareTyped(t, `
	type Mode = 1 | 2 | 3;
	async function load(id: int): Promise<int> { return id; }
	async function mode(id: int): Promise<Mode> { return id > 2 ? 3 : 1; }
	function half(m: Mode) { return m / 2.0; }
	const open: Promise<Mode | undefined> = mode(1).then(x => x === 1 ? undefined : x);
	console.log(half(await load(3).then(v => v > 2 ? 3 : 1)), await open);
	const [a, b] = await Promise.all([mode(3).then(x => x), load(4)]);
	console.log(a / 2.0, b);
	for await (const m of [mode(3).then(x => x), mode(1)]) console.log(half(m));
`, ['1.5 undefined', '1.5 4', '1.5', '0.5'], () => {}));

test('a missing element of a filtered list takes the type of the list', t => compareTyped(t, `
	const list: f64[] = [1.5, 3, 0.1];
	const [c = 5] = list.filter(x => x === 7), [a, b] = list.filter(x => x === 3 || x === 0.1);
	const q = [1, 2].map(r => list.find(x => x === 7) ?? 5);
	console.log(c / 2, a! / 3, b! / 3, q[1]! / 2);
`, [`2.5 1 ${0.1 / 3} 2.5`], () => {}));

test('a field of several classes has the type that all of them store', async t => {
	await compareTyped(t, `
		class A { v; constructor(k: int) { this.v = k; } } class B { v; constructor(k: int) { this.v = k; } }
		interface C { kind: 'c'; v: 1 | 2 | 3 } interface D { kind: 'd'; v: 1 | 2 | 3 }
		class E { v = 'q'; } class F { v = 3; } class G { v = 0.5; }
		function f(x: A | B) { return x.v / 2.0; }
		function g(x: C | D) { return x.v / 2.0; }
		function h(x: E | F) { const y = x.v; return typeof y === 'string' ? y : String(y / 2.0); }
		function text(x: F | G) { return String(x.v) + JSON.stringify(x.v) + x.v; }
		console.log(f(new A(3)), f(new B(5)), g({ kind: 'c', v: 3 }), g({ kind: 'd', v: 1 }), h(new E()), h(new F()), text(new F()), text(new G()));
	`, ['1.5 2.5 1.5 0.5 q 1.5 333 0.50.50.5'], () => {});
	refused('class F { v = 3; } class G { v = 0.5; } function f(x: F | G) { return x.v * 2; } console.log(f(new F()), f(new G()));', /numeric type of an operand is not known here/);
});

test('a Promise keeps its number type through a generic function, race() and any()', t => compareTyped(t, `
	async function load(id: int): Promise<int> { if (id < 0) throw new Error('no'); return id; }
	async function keep<T>(p: Promise<T>): Promise<T> { return p; }
	const yes = Date.now() > 0;
	console.log((await keep(load(3).then(v => v + 1))) / 2.0, String(await (yes ? keep(load(-3).catch(() => 5)) : 7)));
	async function f(b: boolean) { if (b) return keep(load(3).then(v => v + 1)); return 7; }
	async function first(k: int) { return k > 1 ? Promise.race([load(k), load(1)]) : 5; }
	const race: Promise<int> = Promise.race([load(3), load(1)]), any: Promise<int> = Promise.any([load(-3), load(5)]);
	console.log((await f(true)) / 2.0, (await f(false)) / 2.0, await first(3), await first(1), (await race) / 2.0, (await any) / 2.0);
`, ['2 5', '2 3.5 3 5 1.5 2.5'], () => {}));

test('a handler with literals fits beside a small number type', async t => {
	await compareTyped(t, `
		async function level(id: int): Promise<u8> { if (id > 3) throw new Error('no'); return 3; }
		const yes = Date.now() > 0;
		const a = await level(3).catch(() => yes ? 200 : 1), b = await level(4).catch(() => yes ? 200 : 1);
		console.log(a, b, a + b, await level(5).catch(() => { if (!yes) return 7; return yes ? (a > 1 ? 9 : 8) : 1; }));
		const other = async () => { console.log(await level(5).catch(() => yes ? 300 : 1), await level(5).catch(() => yes ? 0.5 : 1), await level(3).catch(() => yes ? 300 : 1)); }; await other();
	`, ['3 200 203 9', '300 0.5 3'], () => {});
	// A calculation needs one type for both results.
	for (const [value, message] of [['300 : 1'], ['0.5 : 1'], ['n : 1', /One result of this Promise is 'u8' and another one is 'f64'/]]) refused(`async function level(): Promise<u8> { return 3; } const yes = Date.now() > 0, n = parseInt('5');
		console.log(await level().catch(() => yes ? ${value}) / 2.0);`, message ?? /The numeric type of an operand is not known here/);
});

test('the result of then() keeps its number type in every place that stores it', t => compareTyped(t, `${load}
	const next = (k: int) => di(k).then(x => x + 1);
	function twice(k: int) { const p = di(k).then(x => x * 2); return p; }
	const list = [di(3).then(x => x + 1), di(5)], held = { p: next(1), q: di(1).then(x => x + 1).finally(() => {}).then(x => x * 3) };
	for await (const x of list) console.log(x / 8.0);
	console.log((await held.p) / 8.0, (await held.q) / 8.0, (await [twice(3)][0]!) / 4.0);
	class Job { p = di(3).then(x => x + 1, () => 0); async half() { return (await this.p) / 8.0; } }
	console.log(await new Job().half(), (await Promise.all([1, 2].map(k => di(k).then(x => x + 1))))[1]! / 8.0);
	let p = next(1); p = di(5); const map = new Map([['a', di(1).then(x => x + 1)]]), either = yes ? di(4).then(x => x + 1) : di(3);
	console.log((await p) / 2.0, (await map.get('a')!) / 8.0, (await either) / 2.0);
	async function dl(id: int): Promise<i64> { return id; }
	const large: { v: Promise<i64> } = { v: dl(3).catch(() => 9) };
	console.log((await large.v) + 5000000000);
	function run<T>(f: () => Promise<T>): Promise<T> { return f(); }
	function named() { return di(3).then(x => x + 1); }
	console.log((await run(named)) / 8.0, (await run(() => di(4).then(x => x + 1))) / 2.0);
`, ['0.5', '0.625', '0.25 0.75 1.5', '0.5 0.375', '2.5 0.25 2.5', '5000000003', '0.5 2.5'], () => {}));

test('a callback that returns a literal beside another type keeps its real number type', t => compareTyped(t, `
	function big(x: f64 | bigint) { if (typeof x === 'bigint') return x; return 1; }
	function text(x: f64 | string) { return typeof x === 'string' ? x : 1; }
	class Sensor { read(x: f64 | bigint) { if (typeof x === 'bigint') return x; return 1; } }
	const first = (cb: (x: f64 | bigint) => f64 | bigint) => { const r = cb(3); return typeof r === 'bigint' ? 'b' : String(r / 2); };
	const second = (cb: (x: f64 | string) => f64 | string) => { const r = cb(3); return typeof r === 'string' ? r : String(r / 2); };
	const third = (s: { read(x: f64 | bigint): f64 | bigint }) => { const r = s.read(3); return typeof r === 'bigint' ? 'b' : String(r / 2); };
	console.log(first(big), second(text), third(new Sensor()));
`, ['0.5 0.5 0.5'], () => {}));

test('a slot of literals keeps the storage of its own declaration', t => compareTyped(t, `${load}
	type Level = 0.5 | 5; type Mode = 1 | 2 | 3;
	interface A { t: 'a'; v: Level } interface B { t: 'b'; v: int } interface C { t: 'c'; v: Mode | null } interface D { t: 'd'; v: u8 }
	const half = (x: A | B) => x.t === 'a' ? x.v / 2 : x.v / 4.0;
	console.log(half({ t: 'a', v: 0.5 }), half({ t: 'b', v: 3 }), half({ t: 'a', v: 5 }));
	const same = (x: C | D) => x.v === 3, text = (x: C | D) => String(x.v);
	console.log(same({ t: 'c', v: 3 }), same({ t: 'd', v: 9 }), text({ t: 'c', v: null }), text({ t: 'd', v: 200 }));
	interface Slot<T> { v: T; o?: T }
	function read<T>(x: Slot<T>): T { return x.o ?? x.v; }
	const level: Level = yes ? 5 : 0.5;
	class Box<U> { constructor(public v: U) {} }
	function apply<U>(f: (k: int) => U, k: int): U { return f(k); }
	const either = n > 100 ? new Box<Level>(level).v : apply<Level>(k => { if (k > 1) return 5; return 0.5; }, n);
	console.log(read<Level>({ v: 5 }) / 2, either === level);
	const p: Promise<Level> = di(3).then(x => 5), q: Promise<Level | null> = di(3).then(x => { if (x > 1) return 5; return null; });
	console.log((await p) / 2.0, ((await q) ?? 1) / 2.0);
`, ['0.25 0.75 2.5', 'true false null 200', '2.5 true', '2.5 2.5'], () => {}));

test('a value that can hold two number types has no single type to read', () => {
	const head = `type Mode = 1 | 3; const yes = Date.now() > 0; const m: Mode[] = [3], l: f64[] = [0.1], s = ['a'];
		async function pi(id: int): Promise<int> { return id; }
	`;
	for (const source of [
		'function f(a: Mode[] | f64[]) { return a[0]! / 7; } console.log(f(m), f(l));',
		'function f(a: Mode[] | f64[]) { let t: f64 = 0; for (const x of a) t += x; return t; } console.log(f(m), f(l));',
		'function f(a: Mode[] | f64[]) { const [x] = a; return x! / 7; } console.log(f(m), f(l));',
		'function f(a: Mode[] | f64[]) { let x: f64 = 0; [x] = a; return x / 7; } console.log(f(m), f(l));',
		'function f(a: Set<Mode> | Set<f64>) { for (const x of a) console.log(x / 7); } f(new Set<Mode>([3]));',
		"function f(a: Map<string, Mode> | Map<string, f64>) { return a.get('a')! / 7; } console.log(f(new Map<string, Mode>([['a', 3]])));",
		"function f(a: Record<string, Mode> | Record<string, f64>) { return a['a']! / 7; } const q: Record<string, Mode> = { a: 3 }; console.log(f(q));",
		'async function f(p: Promise<Mode> | Promise<f64>) { return (await p) / 7; } async function q(): Promise<Mode> { return 3; } console.log(await f(q()));',
		'const a = yes ? m : l; console.log(a[0]! / 7);',
		"const a = yes ? s.map(x => x === 'a' ? 1 : 3) : l; console.log(a[0]! / 7);",
		'interface A { v: Mode } interface B { v: f64 } function f(x: A | B) { let v: f64 = 0; ({ v } = x); return v / 7; } console.log(f({ v: 0.5 }));',
		"interface A { t: 'a'; v: Mode | null } interface B { t: 'b'; v: u8 } function f(x: A | B) { const v = x.v; return v === null ? 0 : v * 2; } console.log(f({ t: 'a', v: 3 }));",
		'for await (const x of [pi(1), 0.5]) console.log(x * 3);',
		'const three = [1.0, 3.0] as const; function f(a: Mode[] | f64[]) { return a[0]! / 2.0; } console.log(f(m), f(l), three.length);',
		'enum E { A = 1, B = 3 } function f(a: E[] | f64[]) { return a[0]! / 2; } console.log(f([E.B]), f(l));',
		'const a = [pi(1), 0.5]; for await (const x of a) console.log(x * 3);',
	]) refused(head + source, /different numeric types|numeric type of (?:an operand|this slot|this value) is not known here|which cannot store it/);
	// The i32 of a 5 is no value of 0.5 | 5, which holds an f32.
	for (const source of [
		'const a: { v: 5 } = { v: 5 }, b: { readonly v: Level } = a; console.log(b.v / 2);',
		'function f(): 5 { return 5; } const g: () => Level = f; console.log(g() / 2);',
		'const a: 5[] = [5], g: Iterable<Level> = a; for (const x of g) console.log(x / 2);',
		'async function f(): Promise<5> { return 5; } const p: Promise<Level> = f(); console.log((await p) / 2);',
	]) refused('type Level = 0.5 | 5; ' + source, /i32 cannot become f32|Numeric storage types differ|different numeric/);
});

test('code that reads no number accepts a value with two number types', t => compareTyped(t, `
	type Mode = 1 | 3; type Msg = ['mode', Mode] | ['gain', f64];
	const rows = [['slow', 1], ['fast', 0.5]] as const; for (const [name, rate] of rows) console.log(name, rate);
	function names(m: Map<string, Mode> | Map<string, f64>) { let s = ''; for (const [k] of m) s += k; return s; }
	function topic([name]: Msg) { return name; }
	function count(x: Mode[] | f64[]) { let n = 0; for (const _ of x) n++; return n; }
	const a: Mode[] = [1, 3], b: f64[] = [0.1];
	console.log(names(new Map<string, Mode>([['a', 3]])), names(new Map<string, f64>([['b', 0.1]])), topic(['mode', 3]), topic(['gain', 0.1]), count(a), count(b));
`, ['slow 1', 'fast 0.5', 'a b mode gain 2 1'], () => {}));

test('a narrowed value of 0.5 | 5 keeps its number type in a field, a list and a Promise', async t => {
	const head = 'type Level = 0.5 | 5; const level: Level = 5, levels: Level[] = [0.5, 5];';
	await compareTyped(t, `${load} ${head}
		const setting = { level }, copy = { ...setting }, found = { v: levels.find(x => x === 5) };
		const half = (x: { readonly level: Level }) => x.level / 2, first = (x: readonly Level[]) => x[0]! / 2;
		const held = (x: { readonly v: Level | undefined }) => x.v === undefined ? 0 : x.v / 2;
		const mixed: (Level | string)[] = [0.5, 5, 'a'];
		for (const x of mixed.filter(x => x === 5 || x === 'a')) console.log(typeof x === 'number' ? x / 2 : x);
		async function later(m: Level) { if (m !== 5) return 0; const h = { p: di(3).then(() => m) }, l = [di(3).then(() => m)]; return (await h.p) / 2 + (await l[0]!); }
		console.log(half(setting), half(copy), first(levels.filter(x => x === 5)), held(found), await later(5));
	`, ['2.5', 'a', '2.5 2.5 2.5 2.5 7.5'], () => {});
	await compareTyped(t, `${head}
		const one = [level] as const, both = [level, 'high'] as const, inner = { v: [level, 1], level } as const, more = [...one, 0.5], [a] = one;
		const half = (x: { readonly level: Level }) => x.level / 2, pair = (x: readonly [Level, string]) => x[0] / 2 + x[1];
		for (const x of one) console.log(x / 2); console.log(one[0] / 2, a / 2, more[0]! / 2, more[1]! / 2, pair(both), inner.v[0] / 2, inner.v[1] / 2.0, half(inner));
	`, ['2.5', '2.5 2.5 2.5 0.25 2.5high 2.5 0.5 2.5'], () => {});
	refused(`${head} const t = [level, 'high'] as const, f = (x: readonly [5, string]) => x[0] / 2; console.log(f(t));`, /f32 cannot become i32/);
});

test('a new tuple takes the types of the tuple that its other slots select', t => compareTyped(t, `
	type Level = 0.5 | 5; enum E { A = 1, B = 3 } type Msg = [true, E] | [false, Level]; type Item = [1, f64] | [2, string];
	const text = (x: Msg) => String(x[1]), eighth = (m: Item) => m[0] === 1 ? m[1] / 8.0 : m[1];
	console.log(text([true, E.A]), text([false, 0.5]), text([false, 5]), eighth([1, 0.5]), eighth([1, 4]), eighth([2, 'q']));
`, ['1 0.5 5 0.0625 0.5 q'], () => {}));

test('handlers of a Promise deliver numbers beside text, undefined and enums', t => compareTyped(t, `${load}
	enum Mode { Off = 1, On = 3 }
	async function small(id: int): Promise<u8> { if (id < 0) throw new Error('low'); return 200; }
	async function large(id: int): Promise<i64> { if (id < 0) throw new Error('low'); return id; }
	async function word(id: int): Promise<string> { if (id < 0) throw new Error('low'); return 's'; }
	const two = { p: di(3).then(x => x + 1, () => yes ? 7 : 1) }, some = { p: di(3).then(x => yes ? x + 1 : 'none') };
	const r = await some.p; console.log((await two.p) / 8.0, typeof r === 'number' ? r / 8.0 : r);
	let last = word(1).then(null, () => 0); console.log(await last); last = word(-1).then(null, () => 0); console.log(await last);
	const mode = async (id: int) => await small(id).catch(() => Mode.On); console.log(String(await mode(-1)), String(await mode(1)));
	const none = await small(-3).catch(() => yes ? 7 : null), name = await small(-3).catch(() => yes ? 7 : 'a');
	console.log(none === null ? 'n' : none / 2.0, typeof name === 'string' ? name : name / 2.0);
	for (const i of [3, -3]) { const v = await large(i).catch((): f32 => 0.5); console.log(f64(v) / 8.0); }
	let at: i64 = 0; await di(-1).catch(() => at = Date.now()); console.log(at > 0);
`, ['0.5 0.5', 's', '0', '3 200', '3.5 3.5', '0.375', '0.0625', 'true'], () => {}));

test('a number beside text or a bigint has one type in a mapped list and in a record', t => compareTyped(t, `
	type Text = f64 | string; type Big = f64 | bigint;
	async function given<T>(v: T): Promise<T> { return v; }
	function half(v: Text | undefined): string { return typeof v === 'number' ? String(v / 2) : 't'; }
	function halfBig(v: Big): string { return typeof v === 'number' ? String(v / 2) : 'b'; }
	function lists(x: Text, k: i32): void {
		const a = [x].map(v => typeof v === 'string' ? v : 9), b = [x].map(v => typeof v === 'string' ? v : 0.5), r = b[0]!;
		console.log(half(a[0]), half(b[0]), typeof r === 'number' ? r / 2 : 't', typeof r === 'number' ? String(r) : 't');
		for (const v of [x].map(v => { if (typeof v === 'string') return v; return k + 1; })) console.log(half(v));
		const o = { l: [x].map(v => typeof v === 'string' ? v : k) }; console.log(half(o.l[0]), half([...a][0]));
	}
	function bigs(x: Big): void { console.log(halfBig([x].map(v => typeof v === 'bigint' ? v : 9)[0]!), halfBig([x].map(v => typeof v === 'bigint' ? v : 0.5)[0]!)); }
	async function records(x: Text, k: i32): Promise<void> {
		const a = [x].map(v => ({ q: typeof v === 'string' ? v : v * 2 }))[0]!, b = [x].map(v => ({ q: typeof v === 'string' ? v : k + 1 }))[0]!;
		const c = await given({ q: typeof x === 'string' ? x : 9 }), d = await given(x).then(v => ({ q: typeof v === 'string' ? v : k + 1 }));
		const e = { q: typeof x === 'string' ? x : 9 } satisfies { q: Text };
		console.log(half(a.q), half(b.q), half(c.q), half(d.q), half(e.q));
	}
	lists(2.5, 4); lists('s', 4); bigs(3); bigs(3n); await records(2.5, 4); await records('s', 4);
`, ['4.5 0.25 0.25 0.5', '2.5', '2 4.5', 't t t t', 't', 't t', '4.5 0.25', 'b b', '2.5 2.5 4.5 2.5 4.5', 't t t t t'], () => {}));

test('a Promise of one or another number type delivers what it stores', async t => {
	const head = `async function a(): Promise<f64> { return 7; } async function b(): Promise<i64> { return 3; } type P = Promise<f64> | Promise<i64>;`;
	await compareTyped(t, `${head}
		async function given(p: P) { console.log(await p, f64(await p) / 8.0, (await p) === 3); } await given(a()); await given(b());
		function made(k: boolean): P { if (k) return a(); return b(); } const p = made(true), q = made(false); console.log(f64(await p) / 8.0, f64(await q) / 8.0);
		class C { p: P; constructor(p: P) { this.p = p; } } for (const x of [new C(a()), new C(b())]) console.log(f64(await x.p) / 8.0);
		const list: P[] = [a(), b()], record: { l: P[] } = { l: [b(), a()] }, map = new Map<string, P>(); map.set('a', a()); map.set('b', b());
		for (const x of list) console.log(f64(await x) / 8.0); for await (const x of record.l) console.log(f64(x) / 8.0);
		for (const x of map.values()) console.log(f64(await x) / 8.0); for (const x of await Promise.all(list)) console.log(f64(x) / 8.0);
	`, ['7 0.875 false', '3 0.375 true', '0.875 0.375', ...Array(5).fill(['0.875', '0.375']).flatMap((pair, i) => i === 2 ? pair.toReversed() : pair)], () => {});
	refused(`${head} async function f(p: P) { console.log((await p) / 8.0); } await f(a());`, /numeric type of an operand is not known here/);
	refused(`${head} const l = [a(), b()]; for (const x of l) console.log(await x);`, /alternatives store different numeric types/);
});

test('a Promise with two number types passes them on through later handlers', async t => {
	const head = `${load} const two = () => di(3).catch((): f32 => 9), half = () => (yes ? 1.5 : 0.5);`;
	await compareTyped(t, `${head}
		console.log(await two().catch(half).then(y => y), await two().then(null, half).then(y => String(y)), await two().catch(half).catch(half).then(y => String(y)));
		console.log(await two().then(y => y, half).then(y => String(y)), await two().catch((): f32 => 1.5).then(y => String(y)), await two().catch((): f64 => 1.5).then(y => String(y)));
		console.log(f64(await two().catch(half)) / 8.0, await two().catch(half).then(y => typeof y === 'number'), await two().then((y): f32 => f32(y), half).then(y => y / 2.0));
	`, ['3 3 3', '3 3 3', '0.375 true 1.5'], () => {});
	for (const use of ['(await two().catch(half)) / 8.0', 'await two().catch(half).then(y => y / 8.0)']) refused(`${head} console.log(${use});`, /numeric type of an operand is not known here/);
});

test('a number beside null keeps its type in a record, an iterator and a pattern', async t => {
	const head = `type Level = 0.5 | 5; type Big = 1 | 4000000000; const yes = Date.now() > 0, small: u8 = yes ? 200 : 3, real: f64 = yes ? 0.1 : 3, level: Level = yes ? 5 : 0.5, big: Big = yes ? 1 : 4000000000;
		function* levels(): Generator<Level | null, void, undefined> { yield level; } function* bigs(): Generator<Big | null, void, undefined> { yield big; }`;
	await compareTyped(t, `${head}
		const a: Record<string, u8 | null> = { a: small, c: null }, b: Record<string, f64 | null> = { a: real, c: null }, c: Record<string, Level | null> = { a: level, c: null }; a['d'] = null;
		console.log((a['a'] ?? 1) * 2, (a['d'] ?? 7) * 2, (b['a'] ?? 0.5) / 2, (b.c ?? 0.5) / 2, (c['a'] ?? 0.5) / 2.0, (c['c'] ?? 0.5) / 2.0);
		a['a'] = (a['a'] ?? 1) + 1; a['c'] ??= 9; b['c'] ??= 9; console.log(a['a'], a['c'], (b['c'] ?? 1) / 2); for (const k in a) console.log(k, (a[k] ?? 1) * 2);
		const [p = 5] = levels(), [q = 1] = bigs(), [r = 5] = new Set<Level | null>([level]), [s] = new Map<string, Level | null>([['a', level]]).values(), [u = 5] = [...levels()];
		console.log((p ?? 5) / 2.0, (q ?? 1) / 2.0, (r ?? 5) / 2.0, (s ?? 5) / 2.0, (u ?? 5) / 2.0); for (const x of levels()) console.log((x ?? 5) / 2.0);
		const first = ([x = 5]: Set<Level | null>) => (x ?? 5) / 2.0, held = ({ s: [x = 5] }: { s: (Level | null)[] }) => (x ?? 5) / 2.0, any = ([x = 5]: Iterable<Level>) => x / 2.0;
		console.log(first(new Set<Level | null>([0.5])), held({ s: [level] }), held({ s: [] }), any([5]), any([0.5, 5]), any(new Set<Level>([5])));
		let w: Level | null | undefined = null; for (w of levels()) console.log((w ?? 0.5) / 2.0); [w = 5] = levels(); console.log((w ?? 0.5) / 2.0);
		let v: Level = 0.5, z = 'a'; const pair: [Level, string] = [5, 'b']; for (v of new Set<Level>([5])) console.log(v / 2.0); [v, z] = pair; const held5: { x: Level } = { x: 0.5 }; ({ x: v } = held5); console.log(v / 2.0, z);
	`, ['400 14 0.05 0.25 2.5 0.25', '201 9 4.5', 'a 402', 'c 18', 'd 2', '2.5 0.5 2.5 2.5 2.5', '2.5', '0.25 2.5 2.5 2.5 0.25 2.5', '2.5', '2.5', '2.5', '0.25 b'], () => {});
	refused(`${head} let p: 0.5 | 7 = 7; for (p of new Set<Level>([5])) console.log(p);`, /not assignable/);
});

test('a new list for an Iterable or a Set takes its element type', t => compareTyped(t, `
	type Level = 0.5 | 5; type Large = 1 | 5000000000;
	function halves(items: Iterable<Level>) { for (const x of items) console.log(x / 2.0); } halves([5]); halves([5, 0.5]);
	function eighth(items: Iterable<f64>) { const list = [...items]; return list[0]! / 8.0; } console.log(eighth([5]), eighth([5, 0.5]));
	const field: { a: Iterable<Level | null> } = { a: [5, null] }; for (const x of field.a) console.log((x ?? 0.5) / 2.0);
	const set = new Set<Level>([5]); set.add(5); set.add(0.5); for (const x of set) console.log(x / 2.0); console.log(set.size, set.has(5));
	const mixed: (Level | string)[] = [5, 'a'], empty: (Level | null)[] = [5, null]; empty.push(5, null); console.log(mixed.map(x => typeof x === 'string' ? x : String(x / 2.0)).join(), empty.map(x => (x ?? 0.5) / 2.0).join());
	for (const x of new Set<Large | null>([1, null])) console.log((x ?? 1) / 2.0);
`, ['2.5', '2.5', '0.25', '0.625 0.625', '2.5', '0.25', '2.5', '0.25', '2 true', '2.5,a 2.5,0.25,2.5,0.25', '0.5', '0.5'], () => {}));

test('the last, first or found element of a list keeps its number type beside null', t => compareTyped(t, `
	type Level = 0.5 | 5; type Big = 1 | 4000000000; const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5, big: Big = yes ? 1 : 4000000000;
	const plain: Level[] = [level, 0.5], nulls: (Level | null)[] = [null, level], bigs: (Big | undefined)[] = [big]; const five = 5;
	console.log((plain.at(-1) ?? five) / 4.0, (nulls.at(-1) ?? 5) / 4.0, (nulls.find(x => x !== null) ?? 0.5) / 4.0, String(bigs.at(-1) ?? 1), String(bigs.at(3) ?? 4000000000));
	const box: { x: Level | null } = { x: null }; box.x = plain.find(x => x === 5) ?? null; console.log((box.x ?? 0.5) / 4.0, (plain.find(x => x === 5) ?? level) / 4.0);
	console.log((nulls.pop() ?? 0.5) / 4.0, (nulls.shift() ?? 0.5) / 4.0, (nulls.pop() ?? 0.5) / 4.0, String(bigs.shift() ?? 4000000000), String(bigs.shift() ?? 4000000000));
	const head = (list: readonly Level[]) => list[0]! / 4.0; console.log(head(plain.map(x => x === 5 ? x : 5)), head(plain.map(x => x === 5 ? 0.5 : 5)));
	class Store { #m = new Map<string, Big>(); l: (Big | undefined)[] = []; last() { return this.l.at(-1) ?? this.#m.get('a') ?? 1; } put(x: Big) { this.#m.set('a', x); } }
	const store = new Store(); console.log(String(store.last())); store.put(4000000000); console.log(String(store.last())); store.l.push(big); console.log(String(store.last()));
	if (level === 5) { const list = [level, level], last = list.pop() ?? 5; console.log(last / 4.0, (list.at(0) ?? 5) / 4.0, (list.find(x => x === 5) ?? 5) / 4.0); }
`, ['0.125 1.25 1.25 1 4000000000', '1.25 1.25', '1.25 0.125 0.125 1 4000000000', '1.25 0.125', '1', '4000000000', '1', '1.25 1.25 1.25'], () => {}));

test('a generic function returns the number type that its argument holds', async t => {
	const head = `type Level = 0.5 | 5; type Big = 1 | 4000000000; const yes = Date.now() > 0, level: Level = yes ? 5 : 0.5, big: Big = yes ? 1 : 4000000000, real: f64 = yes ? 2 : 3;
		interface Box<T> { v: T } type Alias<T> = { v: T }; function read<T>(b: Box<T>): T { return b.v; } function open<T>(b: Alias<T>): T { return b.v; } function same<T>(x: T): T { return x; }
		function first<T>(l: T[]): T | undefined { return l[0]; } function look<K, V>(m: Map<K, V>, k: K): V | undefined { return m.get(k); }`;
	await compareTyped(t, `${head}
		const a: Box<Level> = { v: level }, b: Box<Level | null> = { v: null }, c: Box<Big | null> = { v: big }, d = { v: level }, e = a; class Held { box: Box<Level> = { v: 0.5 }; get() { return read(this.box); } }
		console.log(read(a) / 4.0, (read(b) ?? 5) / 4.0, (read(c) ?? 1) / 2.0, read(e) / 4.0, read(a) / 4, new Held().get() / 4.0, read<Level>(d) / 4.0, same<Level>(5) / 4.0);
		const map = new Map<string, Level>([['a', level]]), mixed: (Level | string)[] = [level, 'a']; console.log((look(map, 'a') ?? 0.5) / 4.0, (look(map, 'b') ?? 0.5) / 4.0, (look(map, 'b') ?? real) / 4);
		const x: Level = read(d), y: f64 = open(d), z = first(mixed) ?? real; console.log(x / 4.0, y / 4, typeof z === 'number' ? z / 4.0 : z);
		if (level === 5) { const n = { v: level }, m: Level = read(n), i: i32 = read(n), list: Level[] = [open(n)]; console.log(read(n) / 4.0, m / 4.0, i + 1, list[0]! / 4.0, String(read(n))); }
	`, ['1.25 1.25 0.5 1.25 1.25 0.125 1.25 1.25', '1.25 0.125 0.5', '1.25 1.25 1.25', '1.25 1.25 6 1.25 5'], () => {});
	refused(`${head} function pick<T>(a: Box<T>, b: Box<T>): T { return yes ? a.v : b.v; } if (level === 5) { const n = { v: level }; console.log(pick(n, { v: 5 })); }`, /disjoint/);
});

test('a method of a new record returns the number type that its interface names', async t => {
	const head = `type Level = 0.5 | 5; type Big = 1 | 4000000000; const yes = Date.now() > 0; type Read<T> = { read(k: i32): T };`;
	await compareTyped(t, `${head}
		const a: Read<Level | undefined> = { read(k) { if (k > 1) return 5; return undefined; } }, b: Read<Big | null> = { read(k) { return k > 1 ? 1 : null; } }, c: Read<Level | string> = { read(k) { if (k > 1) return 5; return 'x'; } };
		const x = a.read(2), y = c.read(2); console.log((x ?? 0.5) / 4.0, a.read(1), (b.read(2) ?? 4000000000) / 2.0, b.read(1), typeof y === 'string' ? y : y / 4.0, c.read(1));
		const d: Read<f64> = { read(k) { if (k > 1) return k; return 0.1; } }, e: Read<u8> = { read() { return 200; } }, f: Read<i64> = { read(k) { return k; } }, g: Read<f64 | undefined> = { read(k) { return k > 1 ? 5 : undefined; } };
		console.log(d.read(3) / 4, d.read(1), e.read(1) + 100, f.read(7) === 7, (g.read(2) ?? 0.5) / 4, g.read(1));
		const h: Read<Promise<f64>> = { async read(k) { return k; } }, i: Read<Promise<Level | undefined>> = { async read(k) { if (k > 1) return 5; return undefined; } };
		console.log((await h.read(3)) / 4, ((await i.read(2)) ?? 0.5) / 4.0, await i.read(1));
		const list: Read<Level | undefined>[] = [{ read(k) { return k > 1 ? 5 : undefined; } }, { read: k => k > 1 ? 0.5 : undefined }]; for (const r of list) console.log((r.read(2) ?? 5) / 4.0, r.read(1));
		interface Sum { total: f64; add(k: i32): f64; } const sum: Sum = { total: 0.5, add(k) { this.total += k; return this.total; } }; console.log(sum.add(1), sum.add(2) / 4);
		function use(r: Read<f64>) { return r.read(3) / 4; } function made(): Read<Level | undefined> { return { read(k) { if (k > 1) return 5; return undefined; } }; } console.log(use({ read(k) { return k; } }), (made().read(2) ?? 0.5) / 4.0);
	`, ['1.25 undefined 0.5 null 1.25 x', '0.75 0.1 300 true 1.25 undefined', '0.75 1.25 undefined', '1.25 undefined', '0.125 undefined', '1.5 0.875', '0.75 1.25'], () => {});
	refused(`${head} const real = (k: i32): f64 | undefined => k > 1 ? 0.25 : undefined; const a: Read<Level | undefined> = { read: real }; console.log(a.read(2));`, /not assignable|identical numeric signatures|disjoint/);
	refused(`${head} const small = (k: i32): i32 | undefined => k > 1 ? 1 : undefined; const a: { read: (k: i32) => f64 | undefined } = { read: small }; console.log(a.read(2));`, /disjoint|identical numeric signatures/);
});

test('a handler that writes 0.5 | 5 as its result delivers exactly this type', t => compareTyped(t, `${load}
	type Level = 0.5 | 5; type Big = 1 | 4000000000; const level: Level = yes ? 5 : 0.5; async function bigs(k: i32): Promise<Big> { if (k < 0) throw new Error('n'); return k > 1 ? 4000000000 : 1; }
	const p = di(1).then((x): Level => 5), q: Promise<Level> = di(1).then((x): Level => x > 1 ? 0.5 : 5); console.log((await p) / 4.0, (await q) / 4.0);
	for await (const x of [di(1).then((x): Level => 5), level]) console.log(x / 4.0);
	function back(k: i32): Promise<Big> { return k !== 2 ? bigs(k) : bigs(-1).catch(() => bigs(k)); } console.log(String(await back(1)), String(await back(2)), String(await back(3)));
	const list: Level[] = [await p, await q]; list.push(await di(2).then((x): Level => 0.5)); console.log(list.map(x => x / 4.0).join());
`, ['1.25 1.25', '1.25', '1.25', '1 4000000000 4000000000', '1.25,1.25,0.125'], () => {}));

test('satisfies checks a new list and leaves its variable the type that TypeScript shows', async t => {
	const head = `type Level = 0.5 | 5; type Mode = 1 | 2 | 3; const yes = Date.now() > 0;`;
	await compareTyped(t, `${head}
		const a = [5, null] satisfies (Level | null)[], b = [1, 2, null] satisfies (1 | 1.5 | 2 | null)[], c = [5] satisfies Level[], d = [5, 'a'] satisfies (Level | string)[], x = d[0]!;
		console.log((a[0] ?? 5) / 2.0, a.map(x => (x ?? 5) / 2.0).join(), b.map(x => x === 1 ? 'one' : x === 2 ? 'two' : 'none').join(), c[0]! / 2.0, typeof x === 'number' ? x / 2.0 : x);
		let e = [5, null] satisfies (Level | null)[]; e = [5]; class Held { l = [5, null] satisfies (Level | null)[]; } const f = { l: [5, null], v: 5 } satisfies { l: (Level | null)[]; v: Level };
		console.log((e[0] ?? 5) / 2.0, (new Held().l[0] ?? 5) / 2.0, (f.l[0] ?? 5) / 2.0, f.v / 2.0);
		const g: (Level | null)[] = [5, null] satisfies (Level | null)[], h: { l: (Level | null)[] } = { l: [0.5, null] satisfies (Level | null)[] }; g.push(0.5); h.l.push(5);
		function given(l: (Level | null)[]) { l.push(0.5); return l.map(x => (x ?? 5) / 2.0).join(); } function made(): (Level | null)[] { return [5, null] satisfies (Level | null)[]; }
		console.log(given(g), given(h.l), given([5, null] satisfies (Level | null)[]), given(made()));
		const o = { list: () => [5], both() { return [5, null]; } } satisfies { list(): Level[]; both(): (Level | null)[] }, kept = o.list(), one = (() => [5]) satisfies () => Level[];
		console.log(o.list()[0]! / 2.0, kept[0]! / 2.0, o.list().map(x => x / 2.0).join(), (o.both()[0] ?? 5) / 2.0, one()[0]! / 2.0);
	`, ['2.5 2.5,2.5 one,two,none 2.5 2.5', '2.5 2.5 2.5 2.5', '2.5,2.5,0.25,0.25 0.25,2.5,2.5,0.25 2.5,2.5,0.25 2.5,2.5,0.25', '2.5 2.5 2.5 2.5 2.5'], () => {});
	refused(`async function a(): Promise<i32> { return 3; } async function b(): Promise<f64> { return 7; } const l = [a(), b()] satisfies (Promise<i32> | Promise<f64>)[]; for (const x of l) console.log(f64(await x));`, /different numeric types/);
});

test('a constant list, a loop variable without a value and a method result keep their places', t => compareTyped(t, `${load}
	type Level = 0.5 | 5; const big = 4000000000 as const, wide: i64 = big, real: f64 = big; class Kind { readonly kind = 4000000000 as const; add(x: i64) { return x + this.kind; } }
	console.log(String(big), wide === 4000000000, real / 8, String(new Kind().add(5)), (-5 as const) + 1);
	for await (const r of [di(7).then(() => 0.5)]) console.log(typeof r === 'number' ? r / 4.0 : String(r)); for (const r of [0.5, 0.25]) console.log(typeof r === 'number' ? r / 4.0 : String(r));
	const a: { f(): (Level | null)[] } = { f() { return [5, null]; } }, b: { f(): Promise<(Level | null)[]> } = { async f() { return [5, null]; } };
	console.log((a.f()[0] ?? 0.5) / 2.0, a.f()[1], ((await b.f())[0] ?? 0.5) / 2.0);
`, ['4000000000 true 500000000 4000000005 -4', '0.125', '0.125', '0.0625', '2.5 null 2.5'], () => {}));

test('a new list of a value that a test has shown is the same list as without the test', async t => {
	const head = `type Mode = 1 | 2 | 3; type Level = 0.5 | 5; const yes = Date.now() > 0, q: { l: Mode; v: Level } = { l: yes ? 2 : 1, v: yes ? 5 : 0.5 }, levels: Level[] = [0.5, 5], modes: Mode[] = [1, 2];
		function sum(l: readonly Mode[]) { let s = 0; for (const x of l) s += x; return s; } function half(l: readonly Level[]) { return l[0]! / 2.0; } function add(l: i32[]) { l.push(7); return l.length; }`;
	await compareTyped(t, `${head}
		const { l } = q; if (l === 2) { const p = [l], r = { v: l }; console.log(add([l]), add([...p]), sum([l]), sum([r.v]), p.length); }
		const five = [levels.find(x => x === 5)!], two = [modes.find(x => x === 2)!], maybe = [levels.find(x => x === 5)]; console.log(half(five), sum(two));
		function first(l: readonly (Level | undefined)[]) { return l[0] === 5; } function run(f: () => Level) { return f() / 2.0; } const get = () => levels.find(x => x === 5)!, level: () => Level = get; console.log(first(maybe), run(() => levels.find(x => x === 5)!), run(level));
	`, ['2 2 2 2 1', '2.5 2', 'true 2.5 2.5'], () => {});
	const list = body => `${head} const { l } = q; if (l === 2) { const o = [l]; ${body} }`, plain = body => `${head} const { l } = q, o = [l]; ${body}`;
	for (const body of ['add(o); console.log(sum(o));', 'console.log(sum(o)); add(o);', 'const p = o; add(p); console.log(sum(o));']) for (const program of [list(body), plain(body)]) refused(program, /this place can store any i32/);
	refused(`${head} const w = [7], { l } = q; if (l === 2) { const o = [l, w[0]!]; console.log(sum(o)); }`, /i32 cannot become 1/);
	refused(`${head} const w = [7], o = [w[0]! as 2]; console.log(sum(o));`, /Unsafe type assertion/);
});
