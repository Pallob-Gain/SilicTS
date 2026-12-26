// SilicTS lists and records that no other name can hold yet. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';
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

test('a new record can be read before it goes to a wider place and after a new test', t => compareTyped(t, `
	interface Row { id: i32; v: string | null }
	const wide = (r: Row): void => { r.v = r.v === null ? 'z' : null; }, text = (r: Row): string => r.id + (r.v ?? '-');
	for (const r of [{ id: 1, v: 'ab' }, { id: 2, v: null }]) {
		if (r.v !== null) console.log(r.v.length);
		wide(r);
		if (r.v !== null) console.log(r.v.length, r.id);
		else console.log('none', r.id);
		console.log(r.v === null ? 0 : r.v.length, r.v?.length ?? -1, typeof r.v === 'string' ? r.v.toUpperCase() : 'n');
		switch (r.v) { case null: console.log('null'); break; default: console.log(r.v.length); }
		if (r.id > 0 && r.v !== null && r.v.length > 0) console.log(r.v);
		if (r.v === null) continue;
		console.log(r.v + r.id);
	}
	for (const r of [{ id: 1, v: 'ab' }, { id: 2, v: null }]) if (r.v !== null) { const n = r.v; wide(r); console.log(n.length, r.id); }
	[{ id: 1, v: 'ab' }, { id: 2, v: null }].forEach(r => { wide(r); if (r.v !== null) console.log(r.v.length, r.id); else console.log('n'); });
	console.log([{ id: 1, v: 'a' }, { id: 2, v: null }].map(r => r.v !== null ? text(r) + r.id : text(r)).join());
	const keep: Row[] = [];
	for (const r of [{ id: 1, v: 'abc' }, { id: 2, v: null }]) { keep.push(r); if (r.v !== null) console.log(r.v.length); }
	const go = (n: i32): void => { const r = { id: n, v: 'a' }; console.log(r.v.length + n); if (n > 0) go(n - 1); wide(r); console.log(r.id); };
	go(2);
	for (let i = 0; i < 2; i++) { const r = { id: i, v: 'ab' }; console.log(r.v.length); wide(r); }
	interface Out { id: i32; o: { n: i32 | null; s: string | null } }
	const inner = (o: Out): void => { o.o.n = null; o.o.s = null; };
	const o = { id: 1, o: { n: 3, s: 'abc' } };
	console.log(o.o.n + 1, o.o.s.toUpperCase());
	inner(o);
	console.log(o.id, keep.length);
	function* steps(): Generator<i32, void, undefined> { const r = { id: 7, v: 'abc' }; yield r.v.length; wide(r); yield r.id; }
	for (const x of steps()) console.log(x);
`, ['2', 'none 1', '0 -1 n', 'null', '1 2', '1 1 Z', '1', 'z', 'z2', '2 1', 'n', '1 2', '1a1,2-', '3', '3', '2', '1', '0', '1', '2', '2', '2', '4 ABC', '1 2', '3', '7'], () => {}));

test('a new record keeps its type for a read that a wider place can change', () => {
	const head = "interface Row { id: i32; v: string | null } interface Out { id: i32; o: { n: i32 | null } } const wide = (r: Row): void => { r.v = r.v === null ? 'z' : null; }, inner = (o: Out): void => { o.o.n = null; }; ";
	for (const body of [
		"const r = { id: 1, v: 'a' }; wide(r); console.log(r.v.length);",
		"const r = { id: 1, v: 'a' }; let i = 0; while (i < 2) { console.log(r.v.length); wide(r); i++; }",
		"const r = { id: 1, v: 'a' }; while (r.v.length > 0 && r.id < 3) { r.id++; wide(r); }",
		"const r = { id: 1, v: 'a' }, f = (): i32 => r.v.length; wide(r); console.log(f());",
		"const r = { id: 1, v: 'a' }; setTimeout(() => { console.log(r.v.length); }, 1); wide(r);",
		"const r = { id: 1, v: 'a' }; wide(r); const { v } = r; console.log(v.length);",
		"const r = { id: 1, v: 'a' }; const k: Row = r; k.v = null; console.log(r.v.length);",
		"const r = { id: 1, o: { n: 3 } }; inner(r); console.log(r.o.n + 1);",
		"const r = { id: 1, o: { n: 3 } }, q = r.o; inner(r); console.log(q.n + 1);",
		"for (const r of [{ id: 1, v: 'a' }, { id: 2, v: null }]) if (r.v !== null) { wide(r); console.log(r.v.length); }",
		"const keep: Row[] = []; for (const r of [{ id: 1, v: 'a' }, { id: 2, v: null }]) { keep.push(r); if (r.v !== null) { keep[0].v = null; console.log(r.v.length); } }",
		"const nap = async (): Promise<void> => {}, keep: Row[] = []; for (const r of [{ id: 1, v: 'a' }, { id: 2, v: null }]) { keep.push(r); if (r.v !== null) { await nap(); console.log(r.v.length); } }",
	]) refuses(head + body, incompatible);
});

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
		"const r = { id: 'a' }; const a: { id: string; name?: string } = r, b: { id: string; name?: i32 } = r; a.name = 'x'; console.log((b.name ?? 0) + 1);",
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

test('an empty list beside a filled one takes its type', t => compareTyped(t, `
	type E = i32 | string | null | undefined | E[]; const rows: f32[][] = [[], [1.5, 2], []], text: E[][] = [[], [0], [null], [undefined], [1, 2], [[[3]]], ['x']], open = [[1.5, 2], [], [3]], deep: f32[][][] = [[[1.5], []], []];
	console.log(rows[1]![1]! / 4, rows.length, text[4]!.join(), text.length, open[2]![0]! / 4, deep[0]![0]![0]! / 4); const f = (r: u8[][]) => r.map(x => x.length).join(), yes = rows.length > 0; console.log(f([[], [200]]), f([[], []]), f([]) === '');
	const r = [{ id: 1, l: [1.5, 2] }, { id: 2, l: [] }], m = new Map([['a', [1.5]], ['b', []]]), c = { l: yes ? [1.5] : [] }, p: [string, f32[]][] = [['a', [1]], ['b', []]]; console.log(r[0]!.l[0]! / 4, r[1]!.l.length, m.get('a')![0]! / 4, c.l[0]! / 4, p[0]![1][0]! / 4);
	const w = [1.5, 2].reduce((a, x) => ({ l: [...a.l, x], n: a.n + 1 }), { l: [] as f32[], n: 0 }), id = <T>(x: T): T => x, i = id([[1.5], []]), g = async () => [[1.5], []]; console.log(w.l.join(), w.n, i[0]![0]! / 4, (await g())[0]![0]! / 4);
`, ['0.5 3 1,2 7 0.75 0.375', '0,1 0,0 true', '0.375 0 0.375 0.375 0.25', '1.5,2 2 0.375 0.375'], () => {}));

test('a second name in another expression keeps the type of a value', () => {
	for (const source of [
		"const x = { l: [1] }; const w: { k: (i32 | null)[] } = { k: x.l }; w.k[0] = null; console.log(x.l[0] + 1);",
		"const x = { l: [1] }; const w: { k: (i32 | null)[] } = { k: [x.l].pop()! }; w.k[0] = null; console.log(x.l[0] + 1);",
		"const x = { l: [1] }; const w: Set<(i32 | null)[]> = new Set([x.l]); for (const l of w) l[0] = null; console.log(x.l[0] + 1);",
		"const x = { v: 1 }; const y = x satisfies {}; const w: { v: i32 | null } = x; w.v = null; console.log(y.v + 1);",
		"const x = { v: 1 }; let z: {} = {}; const y = (z = x); const w: { v: i32 | null } = x; w.v = null; console.log(y.v + 1);",
		"const x = { v: 1 }; const y = x as {} as { v: i32 }; const w: { v: i32 | null } = x; w.v = null; console.log(y.v + 1);",
		"const load = async () => ({ v: 1 }); const p = load(); const w: { v: i32 | null } = await p; w.v = null; await p.then(r => console.log(r.v + 1));",
		"const load = async () => ({ v: 1 }); const p = load(); const w: { v: i32 | null } = await p; w.v = null; const [r] = await Promise.all([p]); console.log(r.v + 1);",
		"let kept = { v: 0 }; async function load() { const r = { v: 1 }; console.log(r.v); later = () => r.v + 1; return r; } let later = () => 0; const w: Promise<{ v: i32 | null }> = load(); (await w).v = null; console.log(later());",
		"const x = { v: 1 }; [x].reduce((n, w: { v: i32 | null }) => { w.v = null; return n; }, 0); console.log(x.v + 1);",
		"const x = { v: 1 }; [x, { v: 2 }].every((w: { v: i32 | null }) => { w.v = null; return true; }); console.log(x.v + 1);",
		"const s = [1]; function first(this: void, a: i32[], b: i32[]) { return a; } const w: (i32 | null)[] = first(s, [2]); w[0] = null; console.log(s[0] + 1);",
		"let kept = { v: 0 }; const w: { v: i32 | null }[] = [{ v: 1 }].filter(function (this: void, r) { kept = r; return true; }); w[0].v = null; console.log(kept.v + 1);",
		"type N = { v: i32, next: N | null }; type W = { v: i32 | null, next: W | null }; const tail: N = { v: 1, next: null }; function mk(): N { const r = { v: 2, next: tail }; return r; } const w: W = mk(); w.next!.v = null; console.log(tail.v + 1);",
		"const x = { v: 1 }, y = { v: 'q' }; const w: { v: i32 | string } = Date.now() > 5 ? x : y; w.v = 't'; console.log(x.v + 1);",
		"const x = Date.now() > 5 ? { k: 'a' as 'a', v: 1 } : { k: 'b' as 'b', v: 'q' }; const w: { v: i32 | string } = x; w.v = 't'; if (x.k === 'a') console.log(x.v + 1);",
		"const x = Date.now() > 5 ? { k: 'a' as 'a', v: 1 } : { k: 'b' as 'b', v: 'q' }; const w: { k: 'a' | 'b' } = x; w.k = 'b'; if (x.k === 'b') console.log(x.v.length);",
		"const x = { a: { b: 1 } }; const p: { a: { b: i32, c?: i32 } } = x; const q: { a: { b: i32, c?: string } } = x; p.a.c = 5; console.log(q.a.c?.length);",
		"function mk(): { a: i32 } { const r = { a: 1, w: 7 }; return r; } const l: { a: i32, w?: string }[] = [mk(), { a: 2, w: 'y' }]; console.log(l[0].w?.length);",
		"function mk(): { a: i32 } { const r = { a: 1, w: 7 }; return r; } const l: { a: i32, w?: string } = Date.now() > 5 ? mk() : { a: 2, w: 'y' }; console.log(l.w?.length);",
		"interface N { next: string | null; n: i32 | null } const clear = (x: N) => { x.n = null; }; for (const x of [{ next: 'a', n: 1 }, { next: null, n: null }]) { clear(x); if (x.next !== null) console.log(x.n + 1); }",
		"interface N { next: string | null } const clear = (x: N) => { x.next = null; }; for (const x of [{ next: 'a' }, { next: null }]) { if (x.next !== null) { clear(x); console.log(x.next.length); } }",
		"const { a, a: b } = { a: [1] }; const w: (i32 | null)[] = a; w[0] = null; console.log(b[0] + 1);",
		"[{ a: [1] }].forEach(({ a, a: b }) => { const w: (i32 | null)[] = a; w[0] = null; console.log(b[0] + 1); });",
	]) refuses(source, incompatible);
});

test('a copied record with a fixed number does not change its storage', () => {
	for (const source of [
		"const n: f64 = 7; const r: { v: 1 | 3 } = { v: 3 }; const f = (b: boolean) => b ? { ...r } : { v: n }; console.log(f(true).v / 2);",
		"const n: f64 = 7; const r: { v: 1 | 3 } = { v: 3 }; const f = (b: boolean) => { if (b) return { ...r }; return { v: n }; }; console.log(f(true).v / 2);",
		"const n: f64 = 7; const r: { v: 1 | 3 } = { v: 3 }; const l = [{ ...r }, { v: n }]; console.log(l[0].v / 2);",
		"const r: { v: 1 | 3 } = { v: 3 }; const g = (o: { readonly v: f64 }) => o.v / 2; console.log(g({ ...r }));",
		"const r: { v: 1 | 3 } = { v: 3 }; const o: { v: f64 } = { ...r }; console.log(o.v / 2);",
		"const r: { v: 1 | 3 } = { v: 3 }; const o: { v: f64 } = { ...r, v: 1 }; console.log(o.v / 2); const p: { v: f64, k: string } = { k: 'a', ...r }; console.log(p.v / 2);",
	]) refuses(source, /write the field, for example v: row\.v/);
});

test('records that differ in one field can go to a function that changes it', t => compareTyped(t, `
	interface Row { name: string; unit: string | null; value: f32 } const show = (r: Row) => r.name + (r.unit ?? '') + r.value, clear = (r: Row) => { r.unit = null; };
	for (const r of [{ name: 'a', unit: 'C', value: 1.5 }, { name: 'b', unit: null, value: 2 }]) { r.value += 0.5; console.log(show(r), r.unit === null); clear(r); console.log(r.unit === null); }
	interface Item { id: i32; v: i32 | string } const set = (x: Item) => { x.v = 'q'; }; for (const x of [{ id: 1, v: 5 }, { id: 2, v: 'a' }]) { set(x); console.log(x.v, x.id); }
`, ['aC2 false', 'true', 'b2.5 true', 'true', 'q 1', 'q 2'], () => {}));

test('records of a union keep the field that names them', t => compareTyped(t, `
	type A = { type: 'a', n: i32 }; type B = { type: 'b', s: string }; const mk = (b: boolean): A | B => b ? { type: 'a', n: 1 } : { type: 'b', s: 'x' }; const all = [mk(true), mk(false)]; console.log(all.map(x => x.type).join(), all.filter(x => x.type === 'a').length, all.map(x => x.type === 'a' ? x.n : x.s.length).join());
`, ['a,b 1 1,1'], () => {}));

test('a new record can have a second name that finds what its type promises', t => compareTyped(t, `
	interface Task { id: i32; note?: string }
	interface Row { v: i32 | null }
	const show = (r: Task): void => { console.log(r.id, r.note ?? '-'); }, clear = (r: Row): void => { r.v = null; };
	const pinned = { id: 1, pin: { nr: 5 } }; show(pinned); console.log(pinned.pin.nr);
	const all: { id: i32; at: i32 | null }[] = [], units: { unit: string | null }[] = [];
	for (const r of [{ id: 1, at: 5 }, { id: 2, at: 6 }, { id: 3, at: null }]) { all.push(r); if (r.at !== null) console.log(r.at + 1); }
	for (const r of [{ unit: 'F' }, { unit: null }]) { units.push(r); if (r.unit === null) units[1]!.unit = 'C'; console.log(r.unit ?? 'none'); }
	const place = (d: { unit: string | null; pos: { x: i32; z?: i32 } }): void => { console.log(d.pos.z ?? 0); };
	for (const d of [{ unit: 'C', pos: { x: 1 } }, { unit: null, pos: { x: 2 } }]) { console.log(d.pos.x + 1); place(d); }
	const both = (r: { v: string | null; w: i32 | null }): void => { console.log(r.v, r.w); };
	for (const r of [{ v: 'a', w: 5 }, { v: null, w: null }]) { both(r); console.log(r.v ?? 'no', r.w ?? 0); }
	const nested = (r: { pos: { v: i32 | null } }): void => { r.pos.v = null; };
	for (const r of [{ pos: { v: 5 } }, { pos: { v: null } }]) { nested(r); if (r.pos.v !== null) console.log(r.pos.v + 1); else console.log('no'); }
	for (const r of [{ v: 5 }, { v: 6 }]) { console.log(r.v + 1); for (const k of [0, 1]) clear(r); }
	const first = { id: 1, name: 'a' }, copy = { ...first }; show(first); console.log(copy.name);
	const tasks = new Map<i32, Task>(), list: Task[] = [], other: Task[] = []; let last: Task = { id: 0 };
	const add = (id: i32): Task => { const t = { id }; tasks.set(id, t); list.push({ id: 9 }, t); other.push(t); last = t; return t; };
	add(4).note = 'x'; console.log(tasks.get(4)!.note ?? '-', list[1]!.note ?? '-', other[0]!.note ?? '-', last.note ?? '-');
	for (const r of [{ id: 1 }, { id: 2 }]) { list.push(r); show(r); }
	const rows: Row[] = [];
	const empty = (): Row => { for (const p of [{ v: 5 }, { v: null }]) { rows.push(p); if (p.v === null) return p; } return { v: 1 }; };
	console.log(empty().v, rows.length);
	const later = async (v: i32): Promise<Row> => { const t = { v }; rows.push(t); return t; }, made = await later(1); rows[2]!.v = null; console.log(made.v ?? 'none');

`, ['1 -', '5', '6', '7', 'F', 'C', '2', '0', '3', '0', 'a 5', 'a 5', 'null null', 'no 0', 'no', 'no', '6', '7', '1 -', 'a', 'x x x x', '1 -', '2 -', 'null 2', 'none'], () => {}));

test('a second name of a new record that a wider place can surprise is refused', () => {
	const head = "interface Row { v: i32 | null } const rows: Row[] = [], clear = (r: Row): void => { r.v = null; }, nap = async (): Promise<void> => {}; ";
	for (const body of [
		// Another round of the loop or another call reads the same record again.
		"const wide = (r: { v: string | i32 }): void => { r.v = 5; }, l = [{ v: 'a' }]; for (const k of [0, 1]) for (const r of l) { const s = r.v; console.log(s + 1); wide(r); }",
		"const box = { r: { v: 5 } }, go = (): void => { const r = box.r; console.log(r.v + 1); clear(r); }; go(); go();",
		"const l = [{ v: 5 }], go = (): void => { const r = l[0]!; console.log(r.v + 1); clear(r); }; go(); go();",
		"for (const r of [{ v: 5 }, { v: 6 }]) for (const k of [0, 1]) { console.log(r.v + k); clear(r); }",
		// The place can store a type that the test does not know.
		"const kept: { v: string | i32 }[] = []; for (const r of [{ v: 'abc' }, { v: 5 }, { v: null }]) { if (r.v !== null) kept.push(r); if (typeof r.v !== 'number') { for (const k of kept) k.v = 7; const t = r.v; console.log(t === null ? 'none' : t + 1); } }",
		"const wide = (r: { v: i32 | string | null }): void => { r.v = 'q'; }; for (const r of [{ v: 5 }, { v: null }]) { wide(r); if (r.v !== null) console.log(r.v + 1); }",
		// A test of another field, an earlier test or a function that runs later proves nothing.
		"const wide = (r: { k: 'a' | 'b'; v: i32 | string }): void => { r.k = 'b'; }; for (const r of [{ k: 'a' as const, v: 5 }, { k: 'b' as const, v: 'x' }]) { wide(r); if (r.k === 'b') console.log(r.v.length); }",
		"const wide = (r: { k: 'a' | 'b'; v: i32 | string }): void => { r.k = 'b'; }; for (const r of [{ k: 'a' as const, v: 5 }, { k: 'b' as const, v: 'x' }]) { wide(r); const { k, v } = r; if (k === 'b') console.log(v.length); }",
		"const wide = (r: { v: i32 | null; w: i32 | null }): void => { r.v = null; }; for (const r of [{ v: 5, w: 6 }, { v: null, w: null }]) { wide(r); if (r.w !== null) console.log(r.v === null ? 'gone' : r.v + 1); }",
		"for (const r of [{ v: 5 }, { v: null }]) { const has = r.v !== null; clear(r); if (has) console.log(r.v + 1); }",
		"const nested = (r: { pos: Row }): void => { r.pos.v = null; }; for (const r of [{ pos: { v: 5 } }, { pos: { v: null } }]) if (r.pos.v !== null) { nested(r); const t = r.pos.v; console.log(t + 1); }",
		"const later: (() => i32)[] = []; for (const r of [{ v: 5 }, { v: null }]) { rows.push(r); if (r.v !== null) later.push(() => r.v + 1); } rows[0]!.v = null; console.log(later[0]!());",
		"for (const r of [{ v: 5 }, { v: null }]) { rows.push(r); if (r.v === null) continue; await nap(); for (const k of rows) k.v = null; const t = r.v; console.log(t + 1); }",
		// The place knows less of the record.
		"const put = (r: { pos: { id: i32 } }): void => { r.pos = { id: 5 }; }, r = { pos: { id: 1, x: 2 } }; put(r); console.log(r.pos.x);",
		// The second name keeps the type of the literal.
		"let last: Row = { v: 1 }; const t = { v: 5 }, u = (last = t); last.v = null; console.log(u.v + 1);",
		"let last: Row = { v: 1 }; const u = last = { v: 5 }; last.v = null; console.log(u.v + 1);",
		"const t = { v: 5 }, plain: { v: i32 }[] = []; rows.push(t); plain.push(t); rows[0]!.v = null; console.log(plain[0]!.v + 1);",
		"const add = (v: i32) => { const t = { v }; rows.push(t); return t; }, t = add(1); rows[0]!.v = null; console.log(t.v + 1);",
		"const t = { v: 5 }; rows.push(t); rows[0]!.v = null; const b = { ...t }; console.log(b.v + 1);",
	]) refuses(head + body, incompatible);
	// A written type can hide a field of the literal.
	const shown = "const l: { a: i32; w?: string }[] = [", rest = ", { a: 2, w: 'y' }]; console.log(l[0]!.w?.length ?? -1);";
	refuses("const run = (f: () => { a: i32 }) => f(); " + shown + "run(() => ({ a: 1, w: 7 }))" + rest, incompatible);
	refuses("function run<T>(f: () => T): T { return f(); } " + shown + "run<{ a: i32 }>(() => ({ a: 1, w: 7 }))" + rest, incompatible);
	refuses(shown + "...[1].map<{ a: i32 }>(n => ({ a: n, w: 7 }))" + rest, incompatible);
});

test('a new record with a function or a second name fits a wider type', t => compareAll(t, [
	// The compiler looks for stores by the name of the field, so each program has its own names.
	['conditional', `interface Row { id: i32; v1: string | null } const rows: Row[] = []; let cur: Row = { id: 0, v1: null }; for (const r of [{ id: 1, v1: 'a' }, { id: 2, v1: 'b' }]) { rows.push(r); cur = r.id > cur.id ? r : cur; } console.log(cur.id, rows.length);`, '2 2'],
	['Map of records without a store', `interface Row { id: i32; v2: string | null } const fns: (() => i32)[] = []; for (const r of [{ id: 1, v2: 'ab' }]) { const m: Map<string, Row> = new Map([['a', r]]); fns.push(() => r.v2.length); console.log(m.size); } console.log(fns[0]!());`, '1', '2'],
	['falsy choice', `interface Row { id: i32; v3: string | null } const rows: Row[] = []; let sel: Row | null = null as Row | null; for (const r of [{ id: 1, v3: 'a' }, { id: 2, v3: 'b' }]) { rows.push(r); sel = sel ?? r; } console.log(sel?.id ?? 0, rows.length);`, '1 2'],
	['stored in a field of a class', `interface Row { id: i32; v4: string | null } class Store { items: Row[] = []; selected: Row | null = null; load(l: string[]) { for (const v4 of l) { const item = { id: this.items.length, v4 }; this.items.push(item); this.selected ??= item; console.log(item.v4.length); } } } const s = new Store(); s.load(['a', 'bc']); console.log(s.selected?.id ?? -1);`, '1', '2', '0'],
	['linked', `interface Node { v5: i32; next5: Node | null } let head: Node | null = null as Node | null; for (const v5 of [1, 2, 3]) { const n5 = { v5, next5: head }; head = n5; console.log(n5.v5); } let c = 0; for (let n5 = head; n5; n5 = n5.next5) c += n5.v5; console.log(c);`, '1', '2', '3', '6'],
	['linked tail', `interface Node { v6: i32; next6: Node | null } let head: Node | null = null as Node | null, tail: Node | null = null as Node | null; for (const v6 of [1, 2, 3]) { const n6: Node = { v6, next6: null }; if (tail) tail.next6 = n6; else head = n6; tail = n6; } let c = 0; for (let n6 = head; n6; n6 = n6.next6) c += n6.v6; console.log(c);`, '6'],
	['linked tail with an open type', `interface Node { v7: i32; next7: Node | null } let head: Node | null = null as Node | null, tail: Node | null = null as Node | null; for (const v7 of [1, 2, 3]) { const n7 = { v7, next7: null }; if (tail) tail.next7 = n7; else head = n7; tail = n7; } let c = 0; for (let n7 = head; n7; n7 = n7.next7) c += n7.v7; console.log(c);`, '6'],
	['chat', `interface Msg { text: string; reply8: Msg | null } const box: Msg[] = []; let last: Msg | null = null as Msg | null; for (const text of ['a', 'b']) { const m = { text, reply8: null as Msg | null }; if (last) last.reply8 = m; box.push(m); last = m; } console.log(box.length, box[0]!.reply8?.text ?? '-');`, '2 b'],
	['async find', `interface Row { id: i32; v9: string | null } const seen: Row[] = []; async function find(id: i32): Promise<Row | null> { for (const r of [{ id: 1, v9: 'a' }, { id: 2, v9: null }]) { seen.push(r); if (r.id === id) return r; } return null; } console.log((await find(2))?.id ?? 0, seen.length);`, '2 2'],
	['history', `interface St { n10: i32; note10?: string } const hist: St[] = []; let cur: St | null = null as St | null; for (const n10 of [1, 2]) { const s = { n10 }; hist.push(s); cur = s; } console.log(cur?.n10 ?? 0, hist.length);`, '2 2'],
	['callback param', `interface Row { id: i32; v11: string | null } const rows: Row[] = []; [{ id: 1, v11: 'a' }, { id: 2, v11: 'bb' }].forEach(r => { rows.push(r); console.log(r.v11.length); }); console.log(rows.length);`, '1', '2', '2'],
	['in a condition', `interface Row { id: i32; v12: string | null } const rows: Row[] = []; for (const r of [{ id: 1, v12: 'a' }]) { rows.push(r); if (r) console.log(r.id); const ok = !!r && rows.length > 0; console.log(ok); }`, '1', 'true'],
	['list name with length', `interface Row { id: i32; v13: string | null } const rows: Row[] = []; const list = [{ id: 1, v13: 'a' }, { id: 2, v13: 'b' }]; for (const r of list) rows.push(r); console.log(list.length, rows.length);`, '2 2'],
	['const record outside of a loop', `interface Row { id: i32; v14: string | null } const rows: Row[] = []; const r = { id: 1, v14: 'a' }; rows.push(r); console.log(r.id, rows.length);`, '1 1'],
	['const record with a method', `interface S { n15: i32; tap(): void; hint?: string } const l: S[] = []; const s = { n15: 0, tap() { this.n15++; } }; l.push(s); s.tap(); console.log(s.n15);`, '1'],
	['function result', `interface Dev { id: i32; status16?: string } const devs = new Map<i32, Dev>(); function add(id: i32) { const d = { id }; devs.set(id, d); return d; } const d = add(3); devs.get(3)!.status16 = 'x'; console.log(d.id);`, '3'],
	['inner record not replaced', `interface Box { s: { w: i32; h17: i32 | null } } const boxes: Box[] = [], fns: (() => i32)[] = []; for (const b of [{ s: { w: 1, h17: 2 } }]) { boxes.push(b); fns.push(() => b.s.h17 + 1); } console.log(fns[0]!(), boxes.length);`, '3 1'],
	['list method before', `const table: (string | null)[][] = []; for (const row of [['ab', 'c']]) { console.log(row.map(x => x.length).join()); row.push('d'); table.push(row); table[0]![1] = null; } console.log(table[0]!.length);`, '2,1', '3'],
	['number and text without a store', `interface A { id: i32; n19: i32 | string } const a: A[] = []; for (const r of [{ id: 1, n19: 5 }]) { a.push(r); console.log(r.n19 + 1); }`, '6'],
	['conditional', `interface Row { id: i32; v20: string | null } const rows: Row[] = []; let cur: Row = { id: 0, v20: null }; for (const r of [{ id: 1, v20: 'a' }, { id: 2, v20: 'b' }]) { rows.push(r); cur = r.id > cur.id ? r : cur; } console.log(cur.id, rows.length);`, '2 2'],
	['json', `interface Row { id: i32; v: string | null } const rows: Row[] = []; for (const r of [{ id: 1, v: 'a' }]) { rows.push(r); console.log(JSON.stringify(r)); rows[0]!.v = null; console.log(JSON.stringify(r)); }`, '{"id":1,"v":"a"}', '{"id":1,"v":null}'],
	['Map of records without a store', `interface Row { id: i32; v22: string | null } const fns: (() => i32)[] = []; for (const r of [{ id: 1, v22: 'ab' }]) { const m: Map<string, Row> = new Map([['a', r]]); fns.push(() => r.v22.length); console.log(m.size); } console.log(fns[0]!());`, '1', '2'],
	['existing list with a new record', `interface Row { id: i32; v23: string | null } let rows: Row[] = [{ id: 0, v23: null }]; const old = rows; for (const r of [{ id: 1, v23: 'ab' }]) { rows = [...rows, r]; rows[1]!.v23 = null; console.log(r.id, old.length); }`, '1 1'],
	['tagged records', `type Msg = { kind: 'a'; v24: i32 } | { kind: 'b'; v24: string }; interface Box { kind: 'a' | 'b'; v24: i32 | string } const boxes: Box[] = []; for (const m of [{ kind: 'a', v24: 1 } as Msg, { kind: 'b', v24: 'x' } as Msg]) { console.log(m.kind); }`, 'a', 'b'],
]));

test('a name of a record keeps its type when the program stores another one through a second name', () => {
	for (const program of [
		// List name read after a change.
		`interface Row { id: i32; v: string | null } const rows: Row[] = []; const list = [{ id: 1, v: 'a' }, { id: 2, v: 'b' }]; for (const r of list) rows.push(r); rows[0]!.v = null; for (const r of list) console.log(r.v.length);`,
		// Method that reads a widened field.
		`interface S { v: i32 | null; read(): i32 } const l: S[] = []; const s = { v: 3, read() { return this.v + 1; } }; l.push(s); l[0]!.v = null; console.log(s.read());`,
		// Record used in two records.
		`interface A { item: { id: i32; n?: i32 } } interface B { item: { id: i32; n?: string } } const a: A[] = [], b: B[] = []; const r = { id: 1 }; const e = { item: r }, f = { item: r }; a.push(e); b.push(f); a[0]!.item.n = 5; console.log(b[0]!.item.n?.length ?? 0);`,
		// Function result in another place.
		`interface Dev { id: i32; n?: string } interface Ob { id: i32; n?: i32 } const devs: Dev[] = [], obs: Ob[] = []; function add(id: i32) { const d = { id }; devs.push(d); return d; } obs.push(add(3)); devs[0]!.n = 'x'; console.log((obs[0]!.n ?? 0) + 1);`,
		// Store null through the place, read in a loop.
		`interface Row { id: i32; v: string | null } const rows: Row[] = [], fns: (() => i32)[] = []; for (const r of [{ id: 1, v: 'ab' }]) { rows.push(r); fns.push(() => r.v.length); } for (const x of rows) x.v = null; console.log(fns[0]!());`,
		// Store by pattern.
		`interface Row { id: i32; v: string | null } const rows: Row[] = [], fns: (() => i32)[] = []; for (const r of [{ id: 1, v: 'ab' }]) { rows.push(r); fns.push(() => r.v.length); } const o: { w: string | null } = { w: null }; ({ w: rows[0]!.v } = o); console.log(fns[0]!());`,
		// Store by key.
		`interface Row { id: i32; v: string | null } const rows: Row[] = [], fns: (() => i32)[] = []; for (const r of [{ id: 1, v: 'ab' }]) { rows.push(r); fns.push(() => r.v.length); } rows[0]!['v'] = null; console.log(fns[0]!());`,
		// Store by a key in a variable.
		`interface Row { u: string | null; v: string | null } const rows: Row[] = [], fns: (() => i32)[] = []; for (const r of [{ u: 'a', v: 'ab' }]) { rows.push(r); fns.push(() => r.v.length); } const k = (rows.length > 0 ? 'v' : 'u') as 'u' | 'v'; rows[0]![k] = null; console.log(fns[0]!());`,
		// Store by assign.
		`interface Row { id: i32; v: string | null } const rows: Row[] = [], fns: (() => i32)[] = []; for (const r of [{ id: 1, v: 'ab' }]) { rows.push(r); fns.push(() => r.v.length); } Object.assign(rows[0]!, { v: null }); console.log(fns[0]!());`,
		// Store in a method.
		`interface Row { v: string | null; clear(): void } const rows: Row[] = [], fns: (() => i32)[] = []; for (const r of [{ v: 'ab' as string, clear() { console.log('c'); } }]) { rows.push(r); fns.push(() => r.v.length); } class C { constructor(private row: Row) {} go() { this.row.v = null; } } new C(rows[0]!).go(); console.log(fns[0]!());`,
		// Delete.
		`interface Row { id: i32; v?: string } const rows: Row[] = [], fns: (() => i32)[] = []; for (const r of [{ id: 1, v: 'ab' }]) { rows.push(r); fns.push(() => r.v.length); } delete rows[0]!.v; console.log(fns[0]!());`,
		// Inner record replaced.
		`interface Box { s: { w: i32; h: i32 | null } } const boxes: Box[] = [], fns: (() => i32)[] = []; for (const b of [{ s: { w: 1, h: 2 } }]) { boxes.push(b); fns.push(() => b.s.h + 1); } boxes[0]!.s = { w: 5, h: null }; console.log(fns[0]!());`,
		// Inner list.
		`interface Box { l: (string | null)[] } const boxes: Box[] = [], fns: (() => i32)[] = []; for (const b of [{ l: ['ab'] }]) { boxes.push(b); fns.push(() => b.l[0]!.length); } boxes[0]!.l[0] = null; console.log(fns[0]!());`,
		// List alias.
		`const table: (string | null)[][] = [], fns: (() => i32)[] = []; for (const row of [['ab']]) { table.push(row); fns.push(() => row[0]!.length); } table[0]![0] = null; console.log(fns[0]!());`,
		// List alias by for-of.
		`const table: (string | null)[][] = []; let n = 0; for (const row of [['ab', 'c']]) { for (const x of row) { if (!table.length) { table.push(row); table[0]![1] = null; } n += x.length; } } console.log(n);`,
		// List method after.
		`const table: (string | null)[][] = []; for (const row of [['ab', 'c']]) { table.push(row); table[0]![1] = null; console.log(row.map(x => x.length).join()); }`,
		// List kept by a callback.
		`const table: (string | null)[][] = []; let kept: string[] = []; for (const row of [['ab', 'c']]) { row.forEach((x, i, l) => { kept = l; }); table.push(row); table[0]![1] = null; } console.log(kept[1]!.length);`,
		// Yield.
		`interface Row { id: i32; v: string | null } const rows: Row[] = []; function* g(): Generator<{ id: i32; v: string }> { for (const r of [{ id: 1, v: 'ab' }]) { rows.push(r); yield r; } } for (const r of g()) { rows[0]!.v = null; console.log(r.v.length); }`,
		// Two optional types by new.
		`interface A { id: i32; n?: i32 } interface B { id: i32; n?: string } class K { constructor(readonly b: B) {} } const a: A[] = []; for (const r of [{ id: 1 }]) { a.push(r); const k = new K(r); a[0]!.n = 5; console.log(k.b.n?.length ?? 0); }`,
		// The same with a store of the other.
		`interface A { id: i32; n?: i32 } interface B { id: i32; n?: string } class K { constructor(readonly b: B) {} set() { this.b.n = 'ab'; } } const a: A[] = []; for (const r of [{ id: 1 }]) { a.push(r); const k = new K(r); k.set(); console.log((a[0]!.n ?? 0) + 1); }`,
		// Number and text.
		`interface A { id: i32; n: i32 | string } const a: A[] = []; for (const r of [{ id: 1, n: 5 }]) { a.push(r); a[0]!.n = 'x'; console.log(r.n + 1); }`,
		// The same record in an object of a list.
		`interface Row { id: i32; v: string | null } const rows: { row: Row; at: i32 }[] = []; const fns: (() => i32)[] = []; for (const r of [{ id: 1, v: 'ab' }]) { rows.push({ row: r, at: 1 }); fns.push(() => r.v.length); } rows[0]!.row.v = null; console.log(fns[0]!());`,
		// Map of records.
		`interface Row { id: i32; v: string | null } const fns: (() => i32)[] = []; const l = [{ id: 1, v: 'ab' }]; for (const r of l) { const m: Map<string, Row> = new Map([['a', r]]); fns.push(() => r.v.length); m.get('a')!.v = null; } console.log(fns[0]!());`,
		// The same read of the field.
		`interface Row { id: i32; v: string | null } let rows: Row[] = [{ id: 0, v: null }]; for (const r of [{ id: 1, v: 'ab' }]) { rows = [...rows, r]; rows[1]!.v = null; console.log(r.v.length); }`,
		// Slice of records, null through the copy.
		`interface R { v: i32 | null } const own = [{ v: 1 }, { v: 2 }]; const c: R[] = own.slice(); c[0]!.v = null; console.log(own[0]!.v + 1);`,
		// Spread of records, null through the copy.
		`interface R { v: i32 | null } const own = [{ v: 1 }, { v: 2 }]; const c: R[] = [...own]; c[0]!.v = null; console.log(own[0]!.v + 1);`,
		// Filter of records, pattern after.
		`interface R { v: i32 | null } const own = [{ v: 1 }, { v: 2 }]; const c: R[] = own.filter(r => r.v > 0); c[0]!.v = null; const [a] = own; console.log(a!.v + 1);`,
		// Concat of records.
		`interface R { v: i32 | null } const own = [{ v: 1 }, { v: 2 }]; const c: R[] = own.concat([{ v: 3 }]); c[0]!.v = null; console.log(own[0]!.v + 1);`,
		// Lists of lists.
		`const own = [[1], [2]]; const c: (i32 | null)[][] = own.slice(); c[0]![0] = null; console.log(own[0]![0]! + 1);`,
		// One arm existing.
		`interface R { v: i32 | null } const own = [{ v: 1 }]; const o = { v: 5 }; const c: R[] = [{ v: 1 }, o]; c[1]!.v = null; console.log(o.v + 1, own.length);`,
		// Record with the same list.
		`interface B { l: (i32 | null)[] } const own = [1, 2]; const b: B = { l: own }; b.l[0] = null; console.log(own[0]! + 1);`,
		// Set of a slice of records.
		`interface R { v: i32 | null } const own = [{ v: 1 }]; const s: Set<R> = new Set(own.slice()); for (const r of s) r.v = null; console.log(own[0]!.v + 1);`,
		// Reverse is the same list.
		`const own = [1, 2]; const c: (i32 | null)[] = own.reverse(); c[0] = null; console.log(own[0]! + 1);`,
	]) refuses(program, incompatible);
});

test('a copy of a list has its own places for numbers and texts', t => compareAll(t, [
	['copy of numbers, null into the copy', `const own = [1, 2]; const c: (i32 | null)[] = own.slice(); c[0] = null; const d: (i32 | null)[] = [...own, null]; d[1] = null; const e: (i32 | null)[] = own.filter(v => v > 0).concat(own); e[0] = null; console.log(own[0]! + 1, own[1]! + 1, c.length, d.length, e.length);`, '2 3 2 3 4'],
	['lists of lists copied inside', `const own = [[1], [2]]; const c: (i32 | null)[][] = own.map(r => r.slice()); c[0]![0] = null; console.log(own[0]![0]! + 1, c[1]![0]);`, '2 2'],
	['lists of lists copied by spread', `const own = [[1], [2]]; const c: (i32 | null)[][] = own.map(r => [...r]); c[0]![0] = null; const [first] = own; console.log(first![0]! + 1, c[1]![0]);`, '2 2'],
	['record with a copied list', `interface B { l: (i32 | null)[] } const own = [1, 2]; const b: B = { l: own.slice() }; b.l[0] = null; console.log(own[0]! + 1); const k: B = { l: [...own] }; k.l[1] = null; console.log(own[1]! + 1);`, '2', '3'],
	['filter with the list argument', `const seen: i32[][] = []; const own = [1, 2]; const c: (i32 | null)[] = own.filter((v, i, l) => { if (!i) seen.push(l); return v > 0; }); c[0] = null; console.log(seen[0]![0]! + 1);`, '2'],
	['mapped names', `const own = ['a', 'b']; const c: (string | null)[] = own.map(s => s); c[0] = null; const t: Set<string | null> = new Set([...own]); t.add(null); console.log(own[0]!.length, t.size);`, '1 3'],
	['storage', `const own: (0.5 | 5)[] = [0.5, 5]; const f = (l: f64[]) => { l[0] = 0.1; return l; }; console.log(f([...own]).join());`, '0.1,5'],
	['storage of a slice', `const own: (1 | 5)[] = [1, 5]; const f = (l: i32[]) => { l[0] = 9; return l; }; console.log(f(own.slice()).join(), f([...own]).join(), f(own.filter(v => v > 1)).join(), own.join());`, '9,5 9,5 9 1,5'],
	['a no main uses', { main: `import { ids, run } from './lib.js'; run(); console.log(ids().length);`, lib: `
		/** @type {{ id: 1 | 5, name: string }[]} */
		const rows = [{ id: 1, name: 'a' }, { id: 5, name: 'b' }];
		/** @param {(1 | 5)[]} l */
		const each = l => { console.log(l.includes(5), l.indexOf(5)); };
		export const ids = () => rows.map(r => r.id);
		export const run = () => { const own = rows.map(r => r.id); each(own.filter(v => v === 5)); };
	` }, 'true 0', '2'],
	['b pattern', { main: `import { run } from './lib.js'; run();`, lib: `
		/** @type {{ id: 1 | 5, name: string }[]} */
		const rows = [{ id: 1, name: 'a' }, { id: 5, name: 'b' }];
		/** @param {(1 | 5)[]} l */
		const each = l => { console.log(l.includes(5), l.indexOf(5)); };
		export const run = () => { const own = rows.map(r => r.id); each(own.filter(v => v === 5)); const { length, 0: first } = own; console.log(length, first / 2); };
	` }, 'true 0', '2 0.5'],
	['c list pattern', { main: `import { run } from './lib.js'; run();`, lib: `
		/** @type {{ id: 1 | 5, name: string }[]} */
		const rows = [{ id: 1, name: 'a' }, { id: 5, name: 'b' }];
		/** @param {(1 | 5)[]} l */
		const each = l => { console.log(l.includes(5), l.indexOf(5)); };
		export const run = () => { const own = rows.map(r => r.id); each(own.filter(v => v === 5)); const [head = 1, ...tail] = own; console.log(head / 2, tail.map(v => v / 2).join()); };
	` }, 'true 0', '0.5 2.5'],
	['d at and pop', { main: `import { run } from './lib.js'; run();`, lib: `
		/** @type {{ id: 1 | 5, name: string }[]} */
		const rows = [{ id: 1, name: 'a' }, { id: 5, name: 'b' }];
		/** @param {(1 | 5)[]} l */
		const each = l => { console.log(l.includes(5), l.indexOf(5)); };
		export const run = () => { const own = rows.map(r => r.id); each(own.filter(v => v === 5)); console.log((own.at(-1) ?? 5) / 2, (own.pop() ?? 5) / 2); };
	` }, 'true 0', '2.5 2.5'],
	['e main reads', { main: `import { ids, run } from './lib.js'; run(); const list = ids(); let sum = 0.0; for (const v of list) sum += v / 4.0; const [a, ...others] = list; console.log(sum, a, others.join(), list.find(v => v === 5), list.at(0), list.indexOf(5), list.reduce((x, y) => x + y, 0.0));`, lib: `
		/** @type {{ id: 1 | 5, name: string }[]} */
		const rows = [{ id: 1, name: 'a' }, { id: 5, name: 'b' }];
		/** @param {(1 | 5)[]} l */
		const each = l => { console.log(l.includes(5), l.indexOf(5)); };
		export const ids = () => rows.map(r => r.id);
		export const run = () => { const own = rows.map(r => r.id); each(own.filter(v => v === 5)); };
	` }, 'true 0', '1.5 1 5 5 1 1 6'],
]));
