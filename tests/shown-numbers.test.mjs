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
	const a = new Set([...new Set<Mode | null>(nulls)]), b = new Set([...levels]), c = new Set([...texts]), d = new Set([...nulls, 2 as Mode]), copy = [...modes], put = (x: Set<Mode | null>) => { x.add(3); return x.size; };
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
		['const s: Mode[] = [1, 2], l = [...s], g = (x: i32[]) => { x[0] = 9; }, f = (x: readonly Mode[]) => x[0]!; g(l); console.log(f(l));', /i32 cannot become 1/],
	]) assert.throws(() => compileSource(head + body, { fileName: 'shown.ts' }), message, body);
});
