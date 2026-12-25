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

test('a Promise whose number type is unknown beside a number is an error', () => refused(`
	async function keep<T>(p: Promise<T>): Promise<T> { return p; }
	async function dl(id: int): Promise<i64> { return id; }
	async function g(b: boolean) { return String((await (b ? keep(dl(3).catch(() => 9)) : Date.now() > 0 ? 9 : null)) ?? 7); }
	console.log(await g(false));
`, /numeric type of this value is not known here/));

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
