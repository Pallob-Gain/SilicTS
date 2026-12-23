// SilicTS containers that one expression or function joins. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

// TypeScript shows one of the types for a value that can be either container,
// because both hold numbers. The program would read the other with that type.
const names = `
	class Box<T> { constructor(readonly v: T) {} }
	const on: boolean = [1].length > 3, tenth: f64 = 0.1;
	const map: Map<string, f64> = new Map([['k', 0.1]]), small: Map<string, f32> = new Map([['k', 0.7]]), set: Set<f64> = new Set([0.1]), ints: Set<int> = new Set([1]);
	const real: { v: f64 } = { v: 0.1 }, whole: { v: int } = { v: 1 }, reals: { v: f64 }[] = [real], wholes: { v: int }[] = [whole], pairs: [string, f64][] = [['a', 1]];
	const later: Promise<f64> = Promise.resolve(0.1), soon: Promise<int> = Promise.resolve(1);
	const third = (x: f64): f64 => x / 3, half = (x: f32): f32 => x / 2;
	class Up { v: f64; constructor(x: f64) { this.v = x; } } class Down { v: f64; constructor(x: int) { this.v = x; } }
	class Tall { v: f64; h = 1; constructor(x: f64) { this.v = x; } } class Wide { v: f64; w = 1; constructor(x: int) { this.v = x; } }
	const one: Box<int> = new Box(1), part: Box<f32> = new Box(0.5), exact: Box<f64> = new Box(0.1), few: Map<string, int> = new Map([['k', 1]]);
	class Real { v: f64 = 0; set at(x: f64) { this.v = x; } } class Whole { v: int = 0; w = 1; set at(x: int) { this.v = x; } }
	const either: Real | Whole = on ? new Real() : new Whole(); type Values = { v?: int } | { v?: f64; w: int }; const values: { v?: int } = { v: 5 };
`;
const differs = /The alternatives store different numeric types/, unlike = /The functions that this call can reach have different numeric types/;
const slots = /The slots that this assignment can reach have different numeric types/, split = /This value can have different numeric types/;
for (const [name, message, programs] of [
	['the elements of a list', differs, [
		"const l = [map, small]; console.log(l[1].get('k')! / 3);",
		'const l = [new Box(tenth), new Box(1)]; console.log(l[1].v / 3);',
		'const l = [set, ints]; for (const s of l) for (const x of s) console.log(x / 3);',
		'const l = [later, soon]; async function f(): Promise<void> { console.log((await l[1]) / 3); } f();',
		'const l = [map.values(), small.values()]; for (const x of l[1]) console.log(x / 3);',
		'const l = [Up, Down]; console.log(new l[1](1).v / 3);',
		'const l = [{ r: map }, { r: small }]; for (const x of l) console.log(x.r.get("k")! / 3);',
		'const l = [{ ...real }, on ? real : whole]; console.log(l[1].v / 3);',
		'const l = [real, { v: 1 }, whole]; console.log(l[1].v / 3);',
		"const m = new Map([['a', map], ['b', small]]); for (const [, x] of m) console.log(x.get('k')! / 3);",
	]],
	['the spreads of a list', differs, [
		'const l = [...reals, ...wholes]; console.log(l[1].v / 3);',
		"const l = [...[map], ...[small]]; console.log(l[1].get('k')! / 3);",
		'const l = [...pairs, ...new Map<string, int>([["b", 5]])]; console.log(l[1][1] / 3);',
		'const l = [...new Set([real]), ...wholes]; console.log(l[1].v / 3);',
		'const l = [...[{ w: set }], ...[{ w: on ? new Set([5.0]) : new Set([5]) }]]; console.log([...l[1].w][0] / 3);',
		'const l = [...[[on ? one : part]], ...[[exact]]]; console.log(l[0][0].v / 3);',
	]],
	// A list or record whose values already have two types is not one of them.
	['a value that already holds two types and its neighbour', differs, [
		'const a = [one, part], b = [exact], l = [a, b]; console.log(l[0][0].v / 3);',
		'const a = [one, part], b = [exact], l = on ? b : a; console.log(l[0].v / 3);',
		"const a = [few, small], b = [map]; for (const l of [a, b]) for (const m of l) console.log(m.get('k')! / 3);",
		"const a = { q: [few, small] }, b = { q: [map] }; for (const l of [a, b]) for (const m of l.q) console.log(m.get('k')! / 3);",
		'const f = (q: boolean) => { if (q) return [exact]; return [one, part]; }; console.log(f(false)[0].v / 3);',
	]],
	['the results of a function', differs, [
		'function f(q: boolean) { if (q) return real; return whole; } console.log(f(false).v / 3);',
		'const f = (q: boolean) => { if (q) return real; return whole; }; console.log(f(false).v / 3);',
		'async function f(q: boolean) { if (q) return real; return whole; } f(false).then(x => { console.log(x.v / 3); });',
		"function f(q: boolean) { if (q) return { r: map }; return { r: small }; } console.log(f(false).r.get('k')! / 3);",
		'const l = [1, 2].map(x => { if (x > 1) return real; return whole; }); console.log(l[0].v / 3);',
		'class C { get r() { if (on) return real; return whole; } } console.log(new C().r.v / 3);',
	]],
	['a default of a pattern and its slot', differs, [
		"const o: { x?: Map<string, f32> } = { x: small }; const { x = map } = o; console.log(x.get('k')! / 3);",
		'const o: { x?: { v: int } } = { x: whole }; const { x = real } = o; console.log(x.v / 3);',
		"const l: (Map<string, f32> | undefined)[] = [small]; const [x = map] = l; console.log(x.get('k')! / 3);",
		"function f({ x = map }: { x?: Map<string, f32> }) { return x.get('k')! / 3; } console.log(f({ x: small }));",
	]],
	['the functions and classes that one call can run', unlike, [
		'const l = [third, half]; console.log(l[1](0.1));',
		'const f = on ? third : half; console.log(f(0.1) / 3);',
		'const C = on ? Tall : Wide; console.log(new C(1).v / 3);',
		'for (const C of [Tall, Wide]) console.log(new C(1).v / 3);',
		"for (const m of [few, small]) m.set('z', 0.5); console.log(few.get('z')! + 1);",
		"function f(m: Map<string, int> | Map<string, f64>): f64 { return m.get('k')! / 2; } console.log(f(few));",
		"function f(m: Map<string, int> | Map<string, f64>): f64 { const v = m.get('k'); return v === undefined ? 0 : v / 2; } console.log(f(few));",
		"function f(m: Map<string, int> | Map<string, f64>): void { for (const v of m.values()) console.log(v / 2); } f(few);",
		"function f(m: Map<string, int> | Map<string, f64>): void { m.forEach(v => { console.log(v / 2); }); } f(few);",
		"function f(m: Map<string, int[]> | Map<string, f64[]>): void { m.set('q', [0.5]); } f(new Map());",
		'function f(s: Set<int> | Set<f64>): void { s.add(0.5); } f(ints);',
		'function f(m: Map<int, int> | Map<f64, int>, k: f64): boolean { return m.has(k); } console.log(f(new Map<int, int>([[1, 1]]), 1.5));',
	]],
	['the slots that one assignment can reach', slots, [
		'const k: int = 5; either.at = k; console.log(either.v);',
		'const k: int = 5; either.v = k; console.log(either.v);',
		'either.v++;', 'either.v += 0.5;', "either['v'] = 1;", '[either.v] = [0.5];', '({ q: either.v } = { q: 0.5 });',
		'function f(l: int[] | f64[]): void { l[0] = 0.5; } const l: int[] = [1]; f(l); console.log(l[0] + 1);',
		"function f(o: Record<string, int> | Record<string, f64>): void { o['a'] = 0.5; } f({ a: 1 });",
		'function f(o: { a: { v: int } } | { a: { v: f64 }; b: int }): void { o.a = { v: 0.5 }; o.a.v = 0.5; } f({ a: whole });',
		'function f<T extends Real | Whole>(o: T): void { o.v = 0.5; } f(either);',
	]],
	['a value and its default', split, [
		'function f(o: Values): void { console.log((o.v ?? 0) / 2); } f(values);',
		'function f(o: Values): f64 { return o.v ?? 0; } console.log(f(values) / 2);',
	]],
])
	test(`${name} need one numeric type`, () => {
		for (const program of programs) assert.throws(() => compileSource(names + program, { fileName: 'fixture.ts' }), message, program);
	});

test('joined containers of one numeric type keep their numbers', t => compareTyped(t, `
	type Left = { k: 'a'; v: int }; type Right = { k: 'b'; v: f64 };
	const on: boolean = [1].length > 3, a: { v: f64 } = { v: 0.1 }, b: { v: f64 } = { v: 1 }, whole: { v: int } = { v: 5 };
	const left: Left = { k: 'a', v: 1 }, right: Right = { k: 'b', v: 0.5 }, inline: { k: 'a'; v: int } = { k: 'a', v: 3 };
	function show(x: Left | Right): void { if (x.k === 'a') console.log(x.v / 2, x.v / 2.0); else console.log(x.v / 2); }
	function lists(): void {
		const l = [a, b], made = { v: 7 }, both = [made, whole], t = [a, whole] as const, [x, y] = [a, whole];
		for (const item of l) console.log(item.v / 2);
		console.log(both[0].v / 2, both[1].v / 2, t[0].v / 2, t[1].v / 2, x.v / 2, y.v / 2);
		const pairs: [string, int][] = [['a', 1]], more: Map<string, int> = new Map([['b', 5]]), all = [...pairs, ...more];
		console.log(all.map(([k, v]) => \`\${k}\${v}\`).join());
	}
	// Each arm of a union has its own numbers.
	function unions(): void {
		for (const x of [left, right]) show(x);
		show(on ? right : left);
		for (const x of [inline, right]) { if (x.k === 'a') console.log(x.v / 2); else console.log(x.v / 2); }
	}
	// A store or a call through a union needs only the slots that it uses.
	function shared(): void {
		class A { n: int = 1; s = 'a'; } class B { n: f64 = 1; w = 2; s = 'b'; }
		const l: (A | B)[] = [new A(), new B()]; for (const x of l) { x.s += 'x'; if (x instanceof A) x.n = 3; else x.n = 0.5; }
		console.log(l.map(x => x instanceof A ? \`\${x.s}\${x.n / 2}\` : \`\${x.s}\${x.n / 2}\`).join());
		const keys = (m: Map<int, int> | Map<int, f64>): string => { let t = ''; for (const k of m.keys()) t += k; m.forEach(() => { t += '.'; }); return t; };
		const drop = (m: Map<int, int> | Map<int, f64>): int => { m.delete(2); return m.has(1) ? m.size : -1; };
		const found = (s: Set<int> | Set<f64>): boolean => s.has(1);
		console.log(keys(new Map<int, f64>([[1, 0.5], [2, 1]])), drop(new Map<int, int>([[1, 1], [2, 2]])), found(new Set<int>([1])), found(new Set<f64>([0.5, 1])));
	}
	function calls(): void {
		class A { v() { return 2; } } class B { w = 1; v() { return 4; } }
		for (const x of [new A(), new B()]) console.log(x.v() / 4);
		for (const f of [(x: int) => x + 1, (x: int): int => x]) console.log(f(4) / 2);
		const same: { v: int } = { v: 3 }, o: { x?: { v: int } } = { x: { v: 9 } }, { x: { v } = same } = o;
		console.log(v / 2);
	}
	lists(); unions(); shared(); calls();
`, ['0.05', '0.5', '3 2 0.05 2 0.05 2', 'a1,b5', '0 0.5', '0.25', '0 0.5', '1', '0.25', 'ax1,bx0.25', '12.. 1 true true', '0', '1', '2', '2', '4'], () => {}));

test('a new container takes the numeric type of the container beside it', t => compareTyped(t, `
	const on: boolean = [1].length > 3, map: Map<string, f64> = new Map([['k', 0.1]]), set: Set<f64> = new Set([0.1]), bytes: Set<u8> = new Set([1]);
	const later: Promise<f64> = Promise.resolve(0.1), rows: { m: Map<string, f64> }[] = [{ m: map }], options: { x?: Map<string, f64>; s?: Set<f64> } = {};
	function made(q: boolean) { if (q) return map; return new Map([['k', 1]]); }
	function held(q: boolean) { if (q) return { m: map }; return { m: new Map([['k', 1]]) }; }
	async function some(q: boolean) { if (q) return map; return new Map([['k', 1]]); }
	function soon(q: boolean) { if (q) return later; return Promise.resolve(1); }
	const read = (m: Map<string, f64>): f64 => m.get('k')! / 2;
	async function run(): Promise<void> {
		const list = [map, new Map([['k', 1]])], first = [new Map([['k', 1]]), map], records = [{ r: map }, { r: new Map([['k', 1]]) }], spread = [...rows, { m: new Map([['k', 1]]) }];
		console.log(read(list[1]), read(first[0]), read(records[1].r), read(spread[1].m), read(on ? map : new Map([['k', 1]])));
		console.log(read(made(false)), read(held(false).m), read(await some(false)), (await soon(false)) / 2);
		const byName = new Map([['x', bytes], ['y', new Set([2])]]);
		for (const x of [set, new Set([1])][1]) console.log(x / 2);
		for (const x of byName.get('y')!) console.log(x / 4, x / 4.0);
		const { x = new Map([['k', 1]]), s = new Set() } = options;
		s.add(3); for (const y of s) console.log(read(x), y / 2);
	}
	// A missing value that ??, || or ! removes does not count as an alternative.
	function present(): void {
		const no = !on, v: { a: int[] } = { a: [4] }, r: { a: f32[] } = { a: [4] }, l: int[][] = [[4]], n: { a: { b: f64 }[] | null } = { a: null };
		const w = on ? v : { a: (no ? [5] : undefined) ?? [6] }, x = on ? r : { a: (on ? [5] : undefined) || [7] };
		const y = on ? l : [(no ? [5] : undefined) ?? [6]], z = on ? v : { a: (no ? [9] : undefined)! };
		const o = [n, { a: [(on ? { b: 7 } : undefined) ?? { b: 5 }] }, { a: null }], u = on ? n : { a: no ? [{ b: 3 }] : null };
		console.log(w.a[0] / 2, x.a[0] / 2, y[0][0] / 2, z.a[0] / 2, (o[1].a ?? [])[0].b / 2, o[2].a === null, (u.a ?? [])[0].b / 2);
	}
	present();
	// The other value can be a part of a declared list, record or collection.
	function parts(l: Map<string, f64>[], g: Map<string, Set<f64>>, o: { m: Map<string, f64> }[]): void {
		const m = l[0], [n] = l, one = new Map([['k', 5]]), made = m.size ? m : new Map([['k', 5]]);
		console.log(read([m, new Map([['k', 5]])][1]), read([new Map([['k', 5]]), l[0]][0]), read(made), read(n.size ? n : new Map([['k', 5]])), one.get('k')! / 2);
		for (const x of l) console.log(read([x, new Map([['k', 5]])][1]), read(l.map(y => y.size ? y : new Map([['k', 5]]))[0]));
		for (const { m } of o) console.log(read([m, new Map([['k', 5]])][1]));
		for (const x of g.get('a') ?? new Set([5])) console.log(x / 2);
		const s: Set<f64> = (on ? undefined : new Set([5]))!; for (const x of s) console.log(x / 2);
	}
	parts([new Map()], new Map(), [{ m: new Map() }]);
	run().catch((error: Error) => console.log(error.message));
`, ['2 3.5 2 4 2.5 true 1.5', '2.5 2.5 2.5 2.5 2', '2.5 2.5', '2.5', '2.5', '2.5', '0.5 0.5 0.5 0.5 0.5', '0.5 0.5 0.5 0.5', '0.5', '0 0.5', '0.5 1.5'], () => {}));

test('a new container keeps its own numbers as an argument of a constructor or a generic function', t => compareTyped(t, `
	class Box<T> { constructor(readonly value: T) {} }
	class Tagged<T> { constructor(readonly tag: T, readonly items: Set<f64>) {} }
	function id<T>(x: T): T { return x; }
	function put<T>(list: T[], x: T): T[] { list.push(x); return list; }
	function tag<T>(x: T, items: Set<f64>): f64 { return sum(items); }
	const sum = (s: Set<f64>): f64 => { let all: f64 = 0; for (const x of s) all += x / 2; return all; };
	const whole = (s: Set<int>): int => { let all = 0; for (const x of s) all += x / 2; return all; };
	console.log(whole(new Box(new Set([5])).value), whole(new Box(new Box(new Set([5]))).value.value), new Box(new Map([['a', 5]])).value.get('a')! / 2);
	const int: Box<Set<int>> = new Box(new Set([5])), real: Box<Set<f64>> = new Box(new Set([5])), list: Box<Set<f64>[]> = new Box([new Set([5])]);
	const own: Set<f64> = id(new Set([5])), sets: Set<f64>[] = [];
	console.log(whole(int.value), sum(real.value), sum(list.value[0]!), sum(own), sum(put(sets, new Set([5]))[0]!), sum(new Tagged(1, new Set([5])).items), tag(1, new Set([5])));
	// Each argument of (...items: T[]) is one T. Those of console.log can all differ.
	function all<T>(...items: T[]): T[] { return items; }
	const words: string[] = ['a', 'b'], mixed: Set<f64>[] = all(new Set([5]));
	console.log(sum(mixed[0]!), sum(all(own, new Set([5]))[1]!), whole(all(new Set([5]))[0]!));
	console.log(words.length, words.reduce((a, x) => a + x, '<'), [...new Set([5])].map(x => x / 2)[0]);
	const later: Promise<Set<f64>> = Promise.resolve(new Set([5]));
	later.then(s => { console.log(sum(s)); });
`, ['2 2 2', '2 2.5 2.5 2.5 2.5 2.5 2.5', '2.5 2.5 2', '2 <ab 2', '2.5'], () => {}));

test('a nested collection finds the exact type of every number inside it', t => compareTyped(t, `
	const d: f64 = 0.1;
	class Pair<K, V> { constructor(readonly k: K, readonly v: V) {} }
	function show(m: Map<int, f64>): void { for (const [k, v] of m) console.log(k / 2, k / 2.0, v / 3); }
	show(new Map([[1, new Map([[1, d]])]]).get(1)!);
	show(new Map([[1, new Map([[1, new Map([[1, d]])]])]]).get(1)!.get(1)!);
	show([1, 2].map(x => new Map([[x, d]]))[1]);
	const pair = new Pair(1, new Pair(3, d));
	console.log(pair.v.k / 2, pair.v.v / 3);
`, ['0 0.5 0.03333333333333333', '0 0.5 0.03333333333333333', '1 1 0.03333333333333333', '1 0.03333333333333333'], () => {}));

/** Each message of a rejected program, with the text that it points at. */
function problems(source, script) {
	try { compileSource(source, { fileName: 'main.ts', files: { 'lib.js': script ?? '' } }); } catch (error) {
		return error.message.split('\n').map(line => {
			const [, row, column, text] = /:(\d+):(\d+): (.*)$/.exec(line);
			return [(script ?? source).split('\n')[row - 1].slice(column - 1), text];
		});
	}
	return [];
}
test('a new list of records with a missing field joins a declared list', t => compareTyped(t, `
	interface R { a: string; b?: string }
	const z = [1];
	function keep(l: R[]): R[] { return l; }
	const [first] = z.length > 3 ? keep([{ a: 'q', b: 'bb' }]) : [{ a: 'p' + z.length, b: undefined }, { a: 'r', b: 'bb' }];
	const list = z.length > 0 ? keep([{ a: 'q', b: 'bb' }]) : [{ a: 'p' + z.length, b: undefined }, { a: 'r', b: 'bb' }];
	console.log(first.a + (first.b ?? '-'), list[0].a + (list[0].b ?? '-'));
`, ['p1- qbb'], () => {}));
test('one conflict between joined values gives one error, at the new value', () => {
	const values = 'let n: int = 4; const d: f64 = 0.1; const whole = { v: n + 1 }, half = { v: d }, ints = [n + 1], reals = [d];\n';
	for (const [source, at] of [
		['const x = [whole, { v: 0.5 }]; console.log(x.length);', '0.5 }]'],
		['const x = [{ v: 0.5 }, whole]; console.log(x.length);', '0.5 }, whole]'],
		['const x = [whole, half]; console.log(x.length);', 'whole, half]'],
		['const x = [whole, whole, { v: 0.5 }, { v: 0.25 }]; console.log(x.length);', '0.5 }, {'],
		['const x = [{ a: whole }, { a: { v: 0.5 } }]; console.log(x.length);', '0.5 } }]'],
		['const x = n > 1 ? whole : { v: 0.5 }; console.log(x.v);', '0.5 };'],
		['const x = n > 1 ? ints : [0.5]; console.log(x[0]);', '0.5];'],
		['const x = whole ?? { v: 0.5 }; console.log(x.v);', '0.5 };'],
		['const x = [n > 1 ? whole : { v: 0.5 }, half]; console.log(x.length);', '0.5 }, half]'],
		['const x = [...[ints], [0.5]]; console.log(x.length);', '0.5]];'],
		['const x = new Map([[1, ints], [2, [0.5]]]); console.log(x.size);', '0.5]]]'],
		['const x = new Map([[1, ints]]), y = new Map([...x, [7, [0.5]]]); console.log(y.size);', '0.5]]]'],
	]) {
		const found = problems(values + source);
		assert.equal(found.length, 1, source + '\n' + found.join('\n'));
		assert.match(found[0][1], differs, source);
		assert.ok(found[0][0].startsWith(at), source + ' reports ' + found[0][0]);
	}
	// A script says which numbers its literal can have.
	const copied = problems("import { f } from './lib.js'; console.log(String(f(new Map<int, int[]>([[5, [1]]]))));",
		'/** @param {Map<int, int[]>} m */ export function f(m) { const c = new Map([...m, [7, [0.5]]]); return c.size; }');
	assert.equal(copied.length, 1, copied.join('\n'));
	assert.match(copied[0][1], /The value beside this literal stores i32, which cannot hold every number/);
	// Other conflicts in the same program are still reported at their places.
	for (const [source, ...places] of [
		['const x = { a: n > 1 ? whole : { v: 0.5 }, b: n > 1 ? ints : [0.5] }; console.log(x.a.v, x.b[0]);', '0.5 }', '0.5]'],
		['const x = [whole, { v: 0.5 }], f = () => { const y = n > 1 ? ints : [0.5]; return y; }; console.log(x.length, f().length);', '0.5 }', '0.5]'],
		['let s: int[] = [1]; const x = [whole, { v: 0.5 }]; s = reals; console.log(x.length, s[0]);', '0.5 }', 'reals'],
	]) {
		const found = problems(values + source);
		for (const place of places) assert.equal(found.some(([at]) => at.startsWith(place)), true, source + ' does not report ' + place);
	}
});
test('a chain of literals beyond the limit gives one error, at its first open link', () => {
	const links = Array.from({ length: 80 }, (_, i) => `const a${i + 1} = { list: a${i}.list, n: ${i} };`);
	const found = problems(['const n: int = 4;', 'const a0 = { list: [n], n: 1 };', ...links, 'console.log(a80.list[0] / 2);'].join('\n'));
	assert.equal(found.length, 1);
	assert.match(found[0][1], /The numeric types of this value cannot be inferred/);
});
