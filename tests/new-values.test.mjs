// SilicTS lists and records that no other name can hold yet. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const refuses = (source, message) => assert.throws(() => compileSource(source), message, source);
const incompatible = /is not assignable|cannot become|invariant|optional|does not match|cannot accept/;

test('a loop, search or copy of a new list fits a type with an optional field', t => compareTyped(t, `
	interface Led { id: i32; pin?: i32 } const show = (led: Led) => console.log(led.id, led.pin ?? -1), isOn = (led: { id: i32 }) => led.id > 1;
	for (const led of [{ id: 1, pin: 4 }, { id: 2 }]) { show(led); console.log(led.id); }
	const some: Led[] = [{ id: 1, pin: 4 }, { id: 2 }].filter(led => led.id > 1), passed: Led[] = [{ id: 1 }, { id: 2 }].filter(led => isOn(led)), tail: Led[] = [{ id: 1, pin: 4 }, { id: 3 }].slice(1);
	const hit: Led | undefined = [{ id: 1, pin: 4 }, { id: 2 }].find(led => led.id === 1), last: Led | undefined = [{ id: 1, pin: 4 }, { id: 2 }].at(-1), n = 1, one: Led = [{ id: 1 }, { id: 2, pin: 7 }][n]!;
	show(some[0]!); show(passed[0]!); show(tail[0]!); show(hit!); show(last!); show(one); const [a, b] = [{ id: 8, pin: 4 }, { id: 9 }]; show(a!); show(b!);
	console.log([{ id: 1, pin: 4 }, { id: 2 }].reduce((s, led: Led) => s + (led.pin ?? 1), 0)); [{ id: 1 }, { id: 2 }].forEach(show); [{ id: 3 }].forEach(led => { show(led); console.log(led.id); });
	const search = (id: i32): Led | undefined => { for (const led of [{ id: 1, pin: 4 }, { id: 2 }]) if (led.id === id) return led; return undefined; }; console.log(search(1)?.pin ?? -1, search(2)?.pin ?? -1);
	const leds: Led[] = []; for (const led of [3, 4].map(id => ({ id }))) leds.push(led); console.log(leds.length); for (const [k, led] of new Map([['a', { id: 1 }]])) { show(led); console.log(k); }
	for (const row of [[{ id: 1 }], [{ id: 3 }]]) for (const led of row) show(led); const { led } = { led: { id: 5 } }; show(led);
`, ['1 4', '1', '2 -1', '2', '2 -1', '2 -1', '3 -1', '1 4', '2 -1', '2 7', '8 4', '9 -1', '5', '1 -1', '2 -1', '3 -1', '3', '4 -1', '2', '1 -1', 'a', '1 -1', '3 -1', '5 -1'], () => {}));

test('a function can pass a new value on to a wider place', t => compareTyped(t, `
	type Result<T> = { ok: true; value: T } | { ok: false; why: string }; function ok<T>(value: T) { return { ok: true as const, value }; } function read(): Result<(i32 | null)[]> { return ok([1, 2]); }
	const r = read(); if (r.ok) { r.value.push(null); console.log(r.value.length); } function keep<T>(l: T) { return l; } const list: (i32 | null)[] = keep([1, 2]); list.push(null); console.log(list.length);
	async function wrap<T>(l: T) { return { l }; } const w: { l: (i32 | null)[] } = await wrap([1]); w.l.push(null); console.log(w.l.length); function run<T>(f: () => T) { return f(); } const s: { on: boolean } = run(() => ({ on: true })); s.on = false; console.log(s.on);
	interface Led { id: i32; tag?: string; on: boolean } function base() { return { id: 1 }; } function make() { return { ...base(), on: true }; } const l: Led = make(); console.log(l.id, l.tag ?? '-'); const fixed = (v: 1 | 3): i32[] => { const out = [v]; return out; }, f = fixed(3); f.push(9); console.log(f.join());
	const start = [1, 2, 3].reduce((all, v) => { all.push({ id: v }); return all; }, [] as { id: i32 }[]), lists = new Map<string, i32[]>(), or = <T>(m: Map<string, T>, k: string, f: () => T): T => { const v = m.get(k); if (v !== undefined) return v; const n = f(); m.set(k, n); return n; };
	or(lists, 'a', () => [] as i32[]).push(3); console.log(start[2]!.id, or(lists, 'a', () => [] as i32[]).join());
	type State = { mode: 'idle' | 'run'; n: i32; note: string | null }; function store<S>(first: S) { let s = first; return { get: () => s, set: (f: (s: S) => S) => { s = f(s); } }; }
	const st = store<State>({ mode: 'idle', n: 1, note: null }), plain = store({ on: false, n: 1 }); st.set(s => ({ mode: 'run', n: s.n + 1, note: 'x' })); plain.set(s => ({ on: true, n: s.n + 1 })); console.log(st.get().mode, st.get().note ?? '-', plain.get().on, plain.get().n);
`, ['3', '3', '2', 'false', '1 -', '3,9', '3 3', 'run x true 2'], () => {}));

test('a function that only makes new values fits a type with an optional field', t => compareTyped(t, `
	type Row = { v: i32; w?: i32 }; const f = (v: i32) => ({ v }), g: (v: i32) => Row = f, l: ((v: i32) => Row)[] = [f, v => ({ v, w: 2 })]; console.log(g(1).w ?? 0, l.map(x => x(1).w ?? 0).join());
	const run = (o: { make: (v: i32) => Row; n: i32 }) => o.make(o.n).w ?? 7, make = (v: i32) => ({ v }); console.log(run({ make: v => ({ v }), n: 3 }), run({ make, n: 1 }));
	const load = async (v: i32) => ({ v }), o: { load: (v: i32) => Promise<Row> } = { load }; console.log((await o.load(1)).w ?? 0);
	const numbers = () => [1, 2], n: { get: () => (i32 | null)[] } = { get: numbers }, k = n.get(); k.push(null); console.log(k.length);
	const m: { list(): (0.5 | 5 | null)[]; row(): { v: 0.5 | 5 | null } } = { list() { return [5, null]; }, row() { return { v: 5 }; } }; console.log((m.list()[0] ?? 1) / 2.0, (m.row().v ?? 1) / 2.0);
`, ['0 0,2', '7 7', '0', '3', '2.5 2.5'], () => {}));

test('a value that another name can still hold keeps its type', () => {
	for (const source of [
		"const shared = new Map([['a', 1]]); function table() { return shared; } const wide: Map<string, i32 | null> = table(); console.log(wide.size);",
		"const shared = { on: true }, get = () => shared; const wide: { on: boolean | string } = get(); console.log(wide.on);",
		"const make = () => { const v = ['a']; return () => v; }, get = make(); const wide: (string | null)[] = get(); console.log(wide.length);",
		"const shared = new Map([['a', 1]]); async function load() { return shared; } const wide: Map<string, i32 | null> = await load(); console.log(wide.size);",
		"function f() { const zero = { v: 'a' }; return [1, 2].map(() => zero); } const wide: { v: string | null }[] = f(); console.log(wide.length);",
		"const lists = [new Set([1])]; function first() { for (const l of lists) return l; return new Set([3]); } const wide: Set<i32 | string> = first(); console.log(wide.size);",
		"const shared = { on: true }; function run<T>(f: () => T) { return f(); } const wide: { on: boolean | string } = run(() => shared); console.log(wide.on);",
		"function keeper<T>(v: T) { return { v, get: () => v }; } const wide: { v: (i32 | null)[]; get: () => i32[] } = keeper([1, 2]); console.log(wide.v.length);",
		// A decorator or a computed name can give another method to the class.
		`let kept: Set<i32> | undefined; function once(fn: (this: S) => Set<i32>, _c: ClassMethodDecoratorContext<S, (this: S) => Set<i32>>) { return function (this: S) { return kept ??= fn.call(this); }; }
		class S { @once ids() { return new Set([1]); } } const wide: Set<i32 | string> = new S().ids(); console.log(wide.size);`,
		"const keep = new Set([1]); class A { ids() { return new Set([1]); } } class B extends A { override ['ids']() { return keep; } } const list: A[] = [new B()], wide: Set<i32 | string> = list[0]!.ids(); console.log(wide.size);",
		// Another function can replace the one that makes new records.
		...[
			"let f = (v: i32) => ({ v }); f = wide; const g: (v: i32) => Row = f; console.log(g(1).w ?? 0);",
			"const o = { f: (v: i32) => ({ v }) }; o.f = wide; const g: { f: (v: i32) => Row } = o; console.log(g.f(1).w ?? 0);",
			"const o = { f: (v: i32) => ({ v }) }; o.f = wide; const g: (v: i32) => Row = o.f; console.log(g(1).w ?? 0);",
			"class A { make(v: i32) { return { v }; } } class B extends A { override make(v: i32) { return { v, w: 'x' }; } } const a: A = new B(), i: { make(v: i32): Row } = a; console.log(i.make(1).w ?? 0);",
			"const l = [(v: i32) => ({ v })]; l.push(wide); const m: readonly ((v: i32) => Row)[] = l; console.log(m[1]!(1).w ?? 0);",
			"const l = new Map([['a', (v: i32) => ({ v })]]); l.set('b', wide); const m: ReadonlyMap<string, (v: i32) => Row> = l; console.log(m.get('b')!(1).w ?? 0);",
		].map(body => `type Row = { v: i32; w?: i32 }; const wide = (v: i32) => ({ v, w: 'x' }); ${body}`),
		// Two names with different optional fields, a hidden field, and a callback that adds one.
		"const r = { id: 'a' }; const a: { id: string; name?: string } = r, b: { id: string; name?: i32 } = r; console.log(a.id, b.id);",
		"const full = { id: 1, name: 5 }, some: { id: i32 } = full; function copy() { return { ...some }; } const r: { id: i32; name?: string } = copy(); console.log(r.id);",
		"const hit: { id: i32; name?: string }[] = [{ id: 1 }].filter((r: { id: i32; name?: i32 }) => { r.name = 5; return true; }); console.log(hit.length);",
		"interface P { id: i32; name: string | null } function clear(p: P) { p.name = null; } for (const p of [{ id: 1, name: 'a' }]) { clear(p); console.log(p.name.length); }",
	]) refuses(source, incompatible);
});

test('deep nesting of new lists does not multiply the time of the check', () => {
	const nest = depth => { let value = '{ id: 1, on: true }'; for (let i = 0; i < depth; i++) value = `({ k: l.map(a${i} => (${value})) })`; return `const l: i32[] = [1]; const r = ${value}; console.log(r.k.length);`; };
	const time = depth => { const start = performance.now(); compileSource(nest(depth)); return performance.now() - start; };
	time(2);
	assert.ok(time(14) < 10_000);
});
