// SilicTS programs that hand a value to a union, a generic function or a callback. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';

const refuses = (source, message) => assert.throws(() => compileSource(source), message, source);
const incompatible = /is not assignable|cannot become|invariant|optional|index signatures/;

test('a new record beside other names of its parts', t => compareAll(t, [
	['own this', `const s = { x: 1, g() { const o = { x: 4, a() { return this.x * 2; } }; return o.a(); } }; const p: { x: i32 | null; g(): i32 } = s; p.x = null; console.log(p.g());`, '8'],
	['new', `const w = { s: { v: 1 } }; w.s = { v: 5 }; const p: { s: { v: i32; t?: i32 } } = w; p.s.t = 4; console.log((p.s.t ?? 0) + 1);`, '5'],
	['inside', `function mk() { const w = { s: { v: 1 } }; const o = { v: 3 }; w.s = o; return w; } const p: { s: { v: i32 | null } } = mk(); p.s.v = null; console.log(p.s.v === null);`, 'true'],
	['for of elements', `const wide: { s: { v: i32 | null } }[] = []; for (const o of [{ v: 1 }, { v: 2 }]) { const w = { s: { v: 1 } }; w.s = o; wide.push(w); } wide[0]!.s.v = null; console.log(wide[1]!.s.v);`, '2'],
	['callback', `function add(f: () => i32): void { const s = { x: 1, f }; const p: { x: i32 | null; f: () => i32 }[] = []; p.push(s); p[0]!.x = null; console.log(p[0]!.f()); } add(() => 5);`, '5'],
	['tuple', `const q: [i32, string | null][] = []; function add(p: i32, name: string) { const e: [i32, string] = [p, name]; q.push(e); } add(1, 'a'); console.log(q.shift()![1]);`, 'a'],
	['short', `const l: [string, i32 | null][] = []; const e: [string, i32] = ['a', 1]; l.push(e); console.log(l[0]![1]);`, '1'],
	['set map', `const s = new Set<[string, i32 | null]>(); const e: [string, i32] = ['a', 1]; s.add(e); const m = new Map<string, [string, i32 | null]>(); const g: [string, i32] = ['b', 2]; m.set('k', g); console.log(s.size, m.get('k')![1]);`, '1 2'],
	['class field', `class C { pace: i32 | null = 1; stop() { this.pace = null; } } const r = { pace: 5 }; const p: { pace: i32 | null } = r; new C().stop(); console.log(r.pace + 1, p.pace);`, '6 5'],
	['conn', `class Conn { name: string | null = 'c'; close(): void { this.name = null; } } const users: { name: string | null }[] = []; const u = { name: 'ann' }; users.push(u); new Conn().close(); console.log(u.name.length);`, '3'],
	['spread with callbacks', `const base = { x: 1, f: () => 5 }; const s: { x: i32 | null; f: () => i32 } = { ...base }; s.x = null; console.log(s.f());`, '5'],
]));

test('a part, key or function with another name keeps its type', () => {
	for (const source of [
		`const s = { x: 1, pos() { return { x: this.x * 2 }; } }; const p: { x: i32 | null; pos(): { x: i32 } } = s; p.x = null; console.log(p.pos().x);`,
		`function f(o: { a: i32 }): i32 { return o.a; } const s = { x: 1, g() { return f({ a: this.x }); } }; const p: { x: i32 | null; g(): i32 } = s; p.x = null; console.log(p.g());`,
		`const s = { x: 1, g() { const o = { a: () => this.x * 2 }; return o.a(); } }; const p: { x: i32 | null; g(): i32 } = s; p.x = null; console.log(p.g());`,
		`const w = { s: { v: 1 } }; const big = { v: 2, t: 'x' }; w.s = big; const p: { s: { v: i32; t?: i32 } } = w; console.log((p.s.t ?? 0) + 1);`,
		`const w = { s: { v: 1 } }; const big = { v: 2, t: 'x' }; w.s = { ...big }; const p: { s: { v: i32; t?: i32 } } = w; console.log((p.s.t ?? 0) + 1);`,
		`const w = { s: [{ v: 1 }] }; const b = [{ v: 2, t: 'x' }]; w.s = b; const p: { s: { v: i32; t?: i32 }[] } = w; console.log((p.s[0]!.t ?? 0) + 1);`,
		`function mk() { return { v: 2, t: 'x' }; } const w = { s: { v: 1 } }; w.s = mk(); const p: { s: { v: i32; t?: i32 } } = w; console.log((p.s.t ?? 0) + 1);`,
		`const w = { s: { q: { v: 1 } } }; const big = { q: { v: 2, t: 'x' } }; w.s = big; const p: { s: { q: { v: i32; t?: i32 } } } = w; console.log((p.s.q.t ?? 0) + 1);`,
		`const o = { v: 3 }; function mk() { const w = { s: { v: 1 } }; w.s = o; return w; } const x = mk(); const p: { s: { v: i32 | null } } = mk(); p.s.v = null; console.log(x.s.v + 1);`,
		`const o = { v: 3 }; for (let i = 0; i < 2; i++) { const w = { s: { v: 1 } }; w.s = o; console.log(w.s.v + 1); const p: { s: { v: i32 | null } } = w; p.s.v = null; }`,
		`const o = { v: 3 }; const l = [1, 2].map(i => { const w = { s: { v: i } }; w.s = o; return w; }); const p: { s: { v: i32 | null } }[] = []; p.push(l[0]!); p[0]!.s.v = null; console.log(l[1]!.s.v + 1);`,
		`const o = { v: 3 }; function fill(w: { s: { v: i32 } }) { w.s = o; return w; } const x = fill({ s: { v: 1 } }); const p: { s: { v: i32 | null } } = fill({ s: { v: 2 } }); p.s.v = null; console.log(x.s.v + 1);`,
		`const o = [3]; function mk() { const w = { l: [1] }; w.l = o; return w; } const x = mk(); const p: { l: (i32 | null)[] } = mk(); p.l.push(null); console.log(x.l[1]! + 1);`,
		`const o = { v: 3 }; const all: { s: { v: i32 } }[] = []; let w = { s: { v: 1 } }; const wide: { s: { v: i32 | null } }[] = []; for (let i = 0; i < 2; i++) { w = { s: { v: 1 } }; w.s = o; if (i) wide.push(w); else all.push(w); } wide[0]!.s.v = null; console.log(all[0]!.s.v + 1);`,
		`const w = { m: { a: { v: 1 } } }; const p: { m: Record<string, { v: i32 | null }> } = w; p.m['a'] = { v: null }; console.log(w.m.a.v + 1);`,
		`const w = { m: { a: { v: 1 } } }; const p: { m: Record<string, { v: i32 | null }> } = w; p.m.a = { v: null }; console.log(w.m.a.v + 1);`,
		`const w = { m: { a: { v: 1 } } }; const p: { m: Record<string, { v: i32 }> } = w; delete p.m['a']; console.log(w.m.a.v + 1);`,
		`const w = { m: { a: { v: 1 } } }; function set(o: { m: Record<string, { v: i32 | null }> }, k: string) { o.m[k] = { v: null }; } set(w, 'a'); console.log(w.m.a.v + 1);`,
		`const w = { n: { m: { a: { v: 1 } } } }; const p: { n: { m: Record<string, { v: i32 | null }> } } = w; p.n.m['a'] = { v: null }; console.log(w.n.m.a.v + 1);`,
		`const b = { x: 2, f: function () { return this.x * 2; } }; const s = { ...b }; const p: { x: i32 | null; f: () => i32 } = s; p.x = null; console.log(p.f());`,
		`const b = { x: 2, f: function () { return this.x * 2; } }; const s = { x: 3, f: b.f }; const p: { x: i32 | null; f: () => i32 } = s; p.x = null; console.log(p.f());`,
		`const b = { x: 2, f: function () { return this.x * 2; } }; const p: { x: i32 | null; f: () => i32 } = { ...b }; p.x = null; console.log(p.f());`,
		`const l: [string, i32 | null][] = []; const e: [string, i32] = ['a', 1]; l.push(e); l[0]![1] = null; console.log(e[1] + 1);`,
	]) refuses(source, incompatible);
});

test('a store into a union takes a value that fits each of its types', t => compareAll(t, [
	['narrowed', `type S = { k: 'a'; v: i32 } | { k: 'b'; v: string }; function set(x: S) { if (x.k === 'a') x.v = 5; else x.v = 'q'; } const s: S = { k: 'a', v: 1 }; set(s); console.log(s.v + 1);`, '6'],
	['same type', `type S = { k: 'a'; n: i32; v: i32 } | { k: 'b'; n: i32; v: string }; function set(x: S) { x.n = 5; x.n += 2; x.n++; } const s: S = { k: 'a', n: 1, v: 1 }; set(s); console.log(s.n + 1);`, '9'],
	['kind same fields', `type S = { k: 'on'; v: i32 } | { k: 'off'; v: i32 }; function set(x: S) { x.k = x.k === 'on' ? 'off' : 'on'; } const s: S = { k: 'on', v: 1 }; const all: S[] = [s]; set(all[0]!); console.log(all[0]!.k, all[0]!.v);`, 'off 1'],
	['nullable owner', `type N = { next: N | null; v: i32 }; let n: N | null = { next: null, v: 1 }; n = { next: n, v: 2 }; n.v = 5; n.next!.v = 6; console.log(n.v, n.next!.v);`, '5 6'],
	['numbers', `type S = { k: 'a'; v: i32 } | { k: 'b'; v: i32; w: i32 }; function set(x: S, v: i32) { x.v = v; x.v += 1; x.v++; } const s: S = { k: 'b', v: 1, w: 2 }; set(s, 4); console.log(s.v);`, '6'],
	['list of unions', `type S = { k: 'a'; v: i32 } | { k: 'b'; v: string }; const l: S[] = [{ k: 'a', v: 1 }]; l[0] = { k: 'b', v: 'x' }; const e = l[0]!; if (e.k === 'b') e.v = 'y'; console.log(l[0]!.v);`, 'y'],
	['done', `type S = { k: 'a'; done: boolean; v: i32 } | { k: 'b'; done: boolean; v: string }; const l: S[] = [{ k: 'a', done: false, v: 1 }, { k: 'b', done: false, v: 'x' }]; for (const e of l) e.done = true; console.log(l.every(e => e.done));`, 'true'],
	['optional', `type S = { k: 'a'; note?: string } | { k: 'b'; note?: string | null }; const l: S[] = [{ k: 'a' }, { k: 'b' }]; for (const e of l) e.note = 'x'; console.log(l[0]!.note);`, 'x'],
	['script file like dictionary', `const d: Record<string, i32> | Map<string, i32> = new Map<string, i32>(); d.set('a', 1); console.log(d.size);`, '1'],
	['tuple union', `type P = [i32, string] | [i32, string, i32]; const l: P[] = [[1, 'a'], [2, 'b', 3]]; for (const p of l) p[1] = 'z'; console.log(l[1]![1]);`, 'z'],
]));

test('a store into a union cannot change the type of another name', () => {
	for (const source of [
		`type S = { k: 'a'; v: i32 } | { k: 'b'; v: string }; function set(x: S) { x.v = 'q'; } const s: S = { k: 'a', v: 1 }; set(s); console.log(s.v + 1);`,
		`function put(l: i32[] | string[]) { l[0] = 'q'; } const l = [1]; put(l); console.log(l[0]! + 1);`,
		`type R = { ok: true; v: i32 } | { ok: false; v: null }; function set(x: R) { x.v = null; } const s: R = { ok: true, v: 1 }; set(s); console.log(s.v + 1);`,
		`type S = { k: 'a'; v: i32 } | { k: 'b'; v: string }; function set(x: S) { x.v += '!'; } const s: S = { k: 'a', v: 1 }; set(s); console.log(s.v + 1);`,
		`type S = { k: 'a'; v: i32 } | { k: 'b'; v: string }; function set(x: S) { Object.assign(x, { v: 'q' }); } const s: S = { k: 'a', v: 1 }; set(s); console.log(s.v + 1);`,
		`type S = { k: 'a'; v: i32 } | { k: 'b'; v: string }; function set(x: S) { [x.v] = ['q']; } const s: S = { k: 'a', v: 1 }; set(s); console.log(s.v + 1);`,
		`class A { v: i32 = 1; } class B { v: string = 'b'; } function set(x: A | B) { x.v = 'q'; } const a = new A(); set(a); console.log(a.v + 1);`,
		`type T = { s: { v: i32 } } | { s: { v: string } }; function set(x: T) { x.s.v = 'q'; } const t: T = { s: { v: 1 } }; set(t); console.log(t.s.v + 1);`,
		`type S = { k: 'a'; v: i32 } | { k: 'b'; v: string }; function set(x: S) { x.k = 'b'; if (x.k === 'b') console.log(x.k.length); } const s: S = { k: 'a', v: 1 }; const all: S[] = [s]; set(all[0]!); const f = all[0]!; if (f.k === 'b') console.log(f.v.length);`,
		`type S = { k: 'a'; note?: string } | { k: 'b'; note?: string | null }; const l: S[] = [{ k: 'a' }, { k: 'b' }]; for (const e of l) e.note = null; const f = l[0]!; if (f.k === 'a' && f.note !== undefined) console.log(f.note.length);`,
		`type R = { ok: true; v: i32 } | { ok: false; v: null }; const l: R[] = [{ ok: true, v: 1 }]; function set(x: R) { x.ok = false; } set(l[0]!); const f = l[0]!; if (!f.ok) console.log(f.v === null);`,
	]) refuses(source, /Store into a union|Object\.assign/);
});

test('generic code awaits a Promise of any other type', t => compareAll(t, [
	['values', `async function id<T>(v: T): Promise<T> { return v; } async function list<T>(v: T): Promise<T[]> { const w = await id(v); return [w]; } console.log((await list(5))[0]! + 1, (await list('a'))[0]!.length);`, '6 1'],
	['awaited promise', `async function id<T>(v: T): Promise<T> { return v; } console.log(await id(Promise.resolve(5)) + 1);`, '6'],
	['list of promises', `function map<T, R>(l: T[], f: (v: T) => R): R[] { const o: R[] = []; for (const v of l) o.push(f(v)); return o; } async function all<T>(l: Promise<T>[]): Promise<T[]> { const o: T[] = []; for (const p of l) o.push(await p); return o; } console.log((await all(map([1, 2], async v => v * 2))).join());`, '2,4'],
	['retry', `async function retry<T>(f: () => Promise<T>, n: i32): Promise<T> { let i = 0; while (true) { try { return await f(); } catch (e) { i++; if (i >= n) throw e; } } } let c = 0; const v = await retry(async () => { c++; if (c < 2) throw new Error('x'); return { id: c }; }, 3); console.log(v.id + 1);`, '3'],
	['timed', `async function timed<T>(f: () => T): Promise<T> { const r = f(); return r; } console.log(await timed(async () => 5) + 1, await timed(() => 'a'));`, '6 a'],
	['pool of promises in a record', `async function first<T>(l: { p: Promise<T> }[]): Promise<T> { return await l[0]!.p; } console.log(await first([{ p: Promise.resolve('a') }]));`, 'a'],
	['cache', `class Cache<T> { private m = new Map<string, Promise<T>>(); constructor(private load: (k: string) => Promise<T>) {} async get(k: string): Promise<T> { let p = this.m.get(k); if (p === undefined) { p = this.load(k); this.m.set(k, p); } return await p; } } const c = new Cache(async k => k.length); console.log(await c.get('abc') + 1, await c.get('abc'));`, '4 3'],
	['promise in a map', `async function id<T>(v: T): Promise<T> { return v; } const m = new Map<string, Promise<i32>>(); m.set('a', id(5)); const p = m.get('a'); if (p !== undefined) console.log(await p + 1); const all: Promise<i32>[] = [id(1), id(2)]; console.log((await Promise.all(all)).join());`, '6', '1,2'],
	['then', `async function id<T>(v: T): Promise<T> { return v; } await id(5).then(v => id(v + 1)).then(v => { console.log(v); });`, '6'],
	['lists of promises', `function make<T>(v: T): T[] { return [v]; } const l = make(Promise.resolve(5)); for (const p of l) console.log(await p + 1); class Box<T> { constructor(public v: T) {} } const b = new Box(Promise.resolve('a')); console.log((await b.v).length);`, '6', '1'],
	['awaited later', `async function id<T>(v: T): Promise<T> { return v; } const p = id(Promise.resolve(5)); const v = await p; console.log(v + 1);`, '6'],
]));

test('generic code never awaits a Promise of a Promise', () => {
	for (const source of [
		`async function id<T>(v: T): Promise<T> { return v; } async function list<T>(v: T): Promise<T[]> { const w = await id(v); return [w]; } const l = await list(Promise.resolve(5)); l[0]!.then(x => console.log(x));`,
		`async function id<T>(v: T): Promise<T> { return v; } async function list<T>(v: T): Promise<T[]> { return [await id(v)]; } const l = await list(Promise.resolve(5)); l[0]!.then(x => console.log(x));`,
		`async function list<T>(v: T): Promise<T[]> { const w = await new Promise<T>(r => { r(v); }); return [w]; } const l = await list(Promise.resolve(5)); l[0]!.then(x => console.log(x));`,
		`class C<T> { constructor(private v: T) {} async one(): Promise<T> { return this.v; } async all(): Promise<T[]> { const w = await this.one(); return [w]; } } const l = await new C(Promise.resolve(5)).all(); l[0]!.then(x => console.log(x));`,
		`async function id<T>(v: T): Promise<T> { return v; } id(Promise.resolve(5)).then(p => { p.then(x => console.log(x)); });`,
		`async function id<T>(v: T): Promise<T> { return v; } async function list<T>(v: T): Promise<T[]> { const w = await id(v); return [w]; } async function two<U>(v: U): Promise<U[]> { return list(v); } const l = await two(Promise.resolve(5)); l[0]!.then(x => console.log(x));`,
		`class C<T> { constructor(protected v: T) {} async one(): Promise<T> { return this.v; } async all(): Promise<T[]> { return [await this.one()]; } } class D extends C<Promise<i32>> { constructor() { super(Promise.resolve(5)); } } const l = await new D().all(); l[0]!.then(x => console.log(x));`,
		`class C<T> { constructor(protected v: T) {} async one(): Promise<T> { return this.v; } async all(): Promise<T[]> { return [await this.one()]; } } class D<U> extends C<U> { constructor(v: U) { super(v); } } const l = await new D(Promise.resolve(5)).all(); l[0]!.then(x => console.log(x));`,
		`async function id<T>(v: T): Promise<T> { return v; } function wrap<T>(p: Promise<T>): Promise<T[]> { return p.then(v => [v]); } const l = await wrap(id(Promise.resolve(5))); l[0]!.then(x => console.log(x));`,
		`async function id<T>(v: T): Promise<T> { return v; } async function list<T>(v: T): Promise<T[]> { return [await id(v)]; } const p: Promise<i32> | null = Promise.resolve(5); const l = await list(p); console.log(l[0] === null);`,
	]) refuses(source, /no Promise delivers another Promise/i);
});

test('a function that a generic function returns keeps the types of that call', t => compareAll(t, [
	['a store', `function store<S>(s: S) { let state = s; return { get: () => state, set: (f: (s: S) => S) => { state = f(state); } }; } const a = store({ on: false }); a.set(s => ({ on: true })); console.log(a.get().on); const n = store(5); n.set(v => v * 2); console.log(n.get() + 1); const t = store('a'); t.set(v => v + 'b'); console.log(t.get().length);`, 'true', '11', '2'],
	['a memory of results', `function memo<K, V>(f: (k: K) => V): (k: K) => V { const m = new Map<K, V>(); return k => { const v = m.get(k); if (v !== undefined) return v; const n = f(k); m.set(k, n); return n; }; } const sq = memo((n: i32) => ({ n, q: n * n })); console.log(sq(4).q + 1); const half = memo((n: f64) => n / 2); console.log(half(3.0)); const name = memo((n: i32) => 'a' + n), s: string = name(1); console.log(s.length);`, '17', '1.5', '2'],
	['a list of actions', `function createStore<S, A>(s: S, r: (s: S, a: A) => S) { let state = s; return { dispatch: (a: A) => { state = r(state, a); }, state: () => state }; } type Act = { k: 'add'; n: i32 } | { k: 'reset' }; const st = createStore({ n: 0 }, (s, a: Act) => a.k === 'add' ? { n: s.n + a.n } : { n: 0 }); st.dispatch({ k: 'add', n: 5 }); console.log(st.state().n + 1); st.dispatch({ k: 'reset' }); console.log(st.state().n);`, '6', '0'],
	['keep', `function keep<A>(v: A) { return () => v; } const f = keep('a'); const s: string = f(); console.log(s);`, 'a'],
	['counter list', `function collector<T>() { const l: T[] = []; return { add: (v: T) => { l.push(v); }, all: () => l }; } const c = collector<{ id: i32; note: string | null }>(); c.add({ id: 1, note: null }); c.add({ id: 2, note: 'x' }); console.log(c.all().length, c.all()[1]!.note);`, '2 x'],
	['debounce', `function once<A>(f: (a: A) => void): (a: A) => void { let done = false; return a => { if (!done) { done = true; f(a); } }; } const p = once((m: { id: i32 }) => { console.log(m.id); }); p({ id: 4 }); p({ id: 5 }); const q = once((l: string[]) => { console.log(l.length); }); const l = ['a', 'b']; q(l);`, '4', '2'],
	['compose', `function compose<A, B, C>(f: (a: A) => B, g: (b: B) => C): (a: A) => C { return a => g(f(a)); } const h = compose((n: i32) => 'v' + n, s => s.length); console.log(h(12) + 1); const k = compose((s: string) => s.length, n => n * 0.5); console.log(k('abc'));`, '4', '1.5'],
	['class event bus', `class Bus<T> { private l: ((v: T) => void)[] = []; on = (f: (v: T) => void) => { this.l.push(f); }; emit = (v: T) => { for (const f of this.l) f(v); }; } const b = new Bus<{ id: i32; t: string | null }>(); b.on(v => { console.log(v.id + 1, v.t); }); b.emit({ id: 1, t: null }); b.emit({ id: 2, t: 'x' }); const n = new Bus<f32>(); n.on(v => { console.log(v / 2); }); n.emit(3);`, '2 null', '3 x', '1.5'],
]));

test('a list never changes the type of a returned function', () => {
	for (const source of [
		`function adder<A>(d: A) { return (l: A[]) => { l.push(d); }; } const l = [1], add = adder<i32 | null>(null); add(l); console.log(l[1]! + 1);`,
		`class C<T> { items: T[] = []; use = (l: T[]) => { this.items = l; }; } const c = new C<i32 | null>(); const l = [1]; c.use(l); c.items.push(null); console.log(l[1]! + 1);`,
		`function box<A>(d: A) { return { add(l: A[]) { l.push(d); } }; } const l = [1]; box<i32 | null>(null).add(l); console.log(l[1]! + 1);`,
		`function mk<A>(d: A) { function add(l: A[]) { l.push(d); } return add; } const l = [1]; mk<i32 | null>(null)(l); console.log(l[1]! + 1);`,
		`type P<A> = <B>(l: A[], b: B) => void; const p: P<i32 | null> = (l, b) => { l.push(null); }; const l = [1]; p(l, 'x'); console.log(l[1]! + 1);`,
		`function adder<A>(d: A) { return (...l: A[][]) => { for (const v of l) v.push(d); }; } const l = [1]; adder<i32 | null>(null)(l); console.log(l[1]! + 1);`,
	]) refuses(source, incompatible);
});

test('a callback without a written result takes the type of its place', t => compareAll(t, [
	['each number type beside null', `const f: () => i32 | null = () => 5; const g: () => f64 | null = () => 5; const h: () => f32 | null = () => 5; const k: () => u8 | undefined = () => 5; console.log(f()! + 1, g()! / 2, h()! / 2, k()! + 255);`, '6 2.5 2.5 260'],
	['a function body', `const f: (s: string) => f64 | null = s => { if (s === '') return null; return 5; }; console.log(f('') === null, f('a')! / 2); const g: (s: string) => i32 | null = function (s) { return s === '' ? null : s.length; }; console.log(g('abc')! + 1);`, 'true 2.5', '4'],
	['fixed numbers', `const f: () => 1 | 5 | null = () => 5; const g: () => 0.5 | 5 | null = () => 5; console.log(f()! + 1, g()! / 2);`, '6 2.5'],
	['lists', `const f: () => i32[] = () => [5]; console.log(f()[0]! + 1); const g: () => f64[] = () => [5]; console.log(g()[0]! / 2); const h: () => f64[] | null = () => [5, 6]; console.log(h()![1]! / 4);`, '6', '2.5', '1.5'],
	['lists and records beside null', `const f: () => i32[] | null = () => [5]; console.log(f()![0]! + 1); const g: () => { v: f64 | null } = () => ({ v: 5 }); console.log(g().v! / 2); const h: () => { v: f64 } | null = () => ({ v: 5 }); console.log(h()!.v / 2);`, '6', '2.5', '2.5'],
	['fields of a record', `const o: { get: () => i32 | null; half: () => f64 | string } = { get: () => 7, half: () => 5 }; console.log(o.get()! + 1); const x = o.half(); console.log(typeof x === 'string' ? x : x / 2);`, '8', '2.5'],
	['record field', `let n: i32 = 1; const o: { get: () => i32 | null } = { get: () => n + 1 }; console.log(o.get()); class K { f: (v: i32) => i32 | undefined = v => v > 1 ? v : undefined; } console.log(new K().f(4));`, '2', '4'],
	['map', `const m = new Map<string, () => i32 | string>([['a', () => 5]]); console.log(m.get('a')!());`, '5'],
	['a list and a Map', `const m = new Map<string, () => i32 | string>([['a', () => 5], ['b', () => 'x']]); console.log(m.get('a')!(), m.get('b')!()); const l: (() => f64 | null)[] = [() => 5, () => null]; for (const f of l) { const v = f(); console.log(v === null ? 'none' : v / 2); }`, '5 x', '2.5', 'none'],
]));

test('a callback without a written result cannot widen an existing value', () => {
	for (const source of [
		`const l = [1]; const f: () => (i32 | null)[] = () => l; f().push(null); console.log(l[1]! + 1);`,
		`const f: () => i32 | null = () => 'a'; console.log(f());`,
		`const l = [1]; const f: () => f64[] = () => l; f().push(0.5); console.log(l[1]! + 1);`,
		`const r = { v: 1 }; const f: () => { v: i32 | null } = () => r; f().v = null; console.log(r.v + 1);`,
		`const l = [1]; const f: () => { l: (i32 | null)[] } = () => ({ l }); f().l.push(null); console.log(l[1]! + 1);`,
	]) refuses(source, /incompatible|not assignable|different numeric types/);
});

test('an empty list takes the written type of its place', t => compareAll(t, [
	['new instances', `class Stack<T> { constructor(public items: T[]) {} push(v: T): void { this.items.push(v); } } const s: Stack<i32> = new Stack([]); s.push(5); console.log(s.items[0]! + 1); const f: Stack<f64> = new Stack([]); f.push(5); console.log(f.items[0]! / 2); const n: Stack<string | null> = new Stack([]); n.push(null); console.log(n.items.length);`, '6', '2.5', '1'],
	['two type parameters', `class Two<A, B> { constructor(public a: A[], public b: B[]) {} } const l = ['x']; const t: Two<i32, string> = new Two([], l); t.a.push(5); console.log(t.a[0]! + 1, t.b.length); const u: Two<string, f64> = new Two(['a'], []); u.b.push(5); console.log(u.b[0]! / 2);`, '6 1', '2.5'],
	['empty function', `function wrap<T>(l: T[]): { l: T[] } { return { l }; } const w: { l: f32[] } = wrap([]); w.l.push(5); console.log(w.l[0]! / 2); const v = wrap<i32>([]); v.l.push(5); console.log(v.l.length);`, '2.5', '1'],
	['empty fold', `function fold<T, S>(l: T[], s: S, f: (s: S, v: T) => S): S { let r = s; for (const v of l) r = f(r, v); return r; } const e: i32[] = []; console.log(fold(e, 'a', (s, v) => s + v)); console.log(fold([1, 2], [] as string[], (s, v) => { s.push('x' + v); return s; }).length);`, 'a', '2'],
	['empty maps', `class Reg<V> { constructor(public m: Map<string, V>) {} } const r: Reg<i32> = new Reg(new Map()); r.m.set('a', 5); console.log(r.m.get('a')! + 1); class Q<T> { constructor(private a: T[] = []) {} add(v: T): i32 { this.a.push(v); return this.a.length; } } const q: Q<{ id: i32 }> = new Q([]); console.log(q.add({ id: 1 }));`, '6', '1'],
	['places', `class Stack<T> { constructor(public items: T[]) {} } class H { s: Stack<i32> = new Stack([]); } const h = new H(); h.s.items.push(5); console.log(h.s.items[0]! / 5); function make(): Stack<string> { return new Stack([]); } const m = make(); m.items.push('a'); console.log(m.items[0]!); const o: { s: Stack<f64> | null } = { s: new Stack([]) }; if (o.s !== null) { o.s.items.push(5); console.log(o.s.items[0]! / 2); }`, '1', 'a', '2.5'],
]));

test('an empty list never hides another list', () => {
	for (const source of [
		`class Stack<T> { constructor(public items: T[]) {} } const l: string[] = []; const s: Stack<string | null> = new Stack(l); s.items.push(null); console.log(l[0]!.length);`,
		`class Two<A, B> { constructor(public a: A[], public b: B[]) {} } const l = ['x']; const t: Two<i32, string | null> = new Two([], l); t.b.push(null); console.log(l[1]!.length);`,
	]) refuses(source, incompatible);
});

test('a store takes every value that fits the types of a union', t => compareAll(t, [
	['cond record', `const on = [1, 2].length > 1; const row = on ? { v: 1 } : { v: null }; row.v = 2; console.log(row.v);`, '2'],
	['cond record text', `const on = [1, 2].length > 1; const s = on ? { user: 'a' } : { user: null }; s.user = null; console.log(s.user === null);`, 'true'],
	['list of records', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; for (const r of rows) { r.v = 5; } console.log(rows.map(r => r.v).join());`, '5,5'],
	['find', `const rows = [{ id: 1, name: 'a' }, { id: 2, name: null }]; const r = rows.find(x => x.id === 2); if (r) r.name = 'b'; console.log(rows[1]!.name);`, 'b'],
	['index', `const rows = [{ id: 1, name: 'a' }, { id: 2, name: null }]; rows[1]!.name = 'b'; console.log(rows[1]!.name);`, 'b'],
	['state with null', `let state = { user: null as string | null }; state.user = 'a'; console.log(state.user);`, 'a'],
	['forEach', `const rows = [{ id: 1, done: true }, { id: 2, done: false }]; rows.forEach(r => { r.done = !r.done; }); console.log(rows.map(r => r.done).join());`, 'false,true'],
	['optional', `const rows = [{ id: 1 }, { id: 2, note: 'x' }]; rows[0]!.note = 'y'; console.log(rows[0]!.note);`, 'y'],
	['mixed number', `const rows = [{ id: 1, v: 0.5 }, { id: 2, v: 2 }]; rows[1]!.v = 0.25; console.log(rows[1]!.v);`, '0.25'],
	['ternary call', `function make(on: boolean) { return on ? { v: 1 } : { v: null }; } const r = make(true); r.v = null; console.log(r.v === null);`, 'true'],
	['function parts', `function make(on: boolean) { if (on) return { kind: 'a', n: 1 }; return { kind: 'b', n: null }; } const r = make(true); r.n = null; r.kind = 'c'; console.log(r.kind);`, 'c'],
	['literal kinds', `const rows = [{ kind: 'a' as const, n: 1 }, { kind: 'b' as const, n: 2 }]; for (const r of rows) r.n++; console.log(rows.map(r => r.n).join());`, '2,3'],
	['filter length', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; console.log(rows.filter(r => r.v !== null).length); rows[0]!.v = null; console.log(rows.filter(r => r.v !== null).length);`, '1', '0'],
	['map entries', `const m = new Map([['a', { n: 1, note: 'x' }], ['b', { n: 2, note: null }]]); const a = m.get('a'); if (a) a.note = null; const b = m.get('b'); if (b) b.note = 'y'; console.log([...m.values()].map(r => r.note ?? '-').join());`, '-,y'],
	['nested list', `const board = { rows: [{ id: 1, v: 2 }, { id: 2, v: null }] }; board.rows[1]!.v = 5; board.rows[0]!.v = null; console.log(JSON.stringify(board));`, '{"rows":[{"id":1,"v":null},{"id":2,"v":5}]}'],
	['generic pass', `function last<T>(l: T[]): T { return l[l.length - 1]!; } const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; last(rows).v = 9; rows[0]!.v = null; console.log(JSON.stringify(rows));`, '[{"id":1,"v":null},{"id":2,"v":9}]'],
	['set in callback', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; const set = (id: i32, v: i32) => { for (const r of rows) if (r.id === id) r.v = v; }; set(2, 7); console.log(rows[1]!.v);`, '7'],
	['array text', `const rows = [{ t: 'a', tag: 'x' }, { t: 'b' }]; rows[1]!.tag = 'y'; for (const r of rows) console.log(r.tag?.length ?? 0);`, '1', '1'],
	['reducer', `let state = [{ id: 1, sel: true, err: null }, { id: 2, sel: false, err: 'bad' }]; for (const s of state) { s.sel = !s.sel; s.err = s.err === null ? 'late' : null; } console.log(state.map(s => (s.err ?? 'ok') + s.sel).join());`, 'latefalse,oktrue'],
	['two lists', `const a = [{ v: 1 }, { v: null }]; const b = [{ v: 1 }, { v: null }]; for (const r of [...a, ...b]) r.v = 4; a[0]!.v = null; console.log(JSON.stringify([a, b]));`, '[[{"v":null},{"v":4}],[{"v":4},{"v":4}]]'],
	['promise', `async function get(on: boolean) { return on ? { ok: true, text: 'a' } : { ok: false, text: null }; } const r = await get(false); r.text = 'late'; console.log(r.text);`, 'late'],
	['ternary args', `function show(r: { v: i32 } | { v: null }) { return r.v ?? 0; } const r = [1].length > 0 ? { v: 1 } : { v: null }; console.log(show(r));`, '1'],
	['sort swap', `const rows = [{ id: 2, v: 'b' }, { id: 1, v: null }]; const t = rows[0]!; rows[0] = rows[1]!; rows[1] = t; rows[0]!.v = 'n'; console.log(rows.map(r => r.v).join());`, 'n,b'],
	['nullable owner', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; const at = rows.at(1); if (at) { at.v = 3; at.v++; at.v += 2; } console.log(at?.v);`, '6'],
	['entries', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; for (const [i, r] of rows.entries()) { r.v = i; } console.log(JSON.stringify(rows));`, '[{"id":1,"v":0},{"id":2,"v":1}]'],
	['map get', `const m = new Map([['a', { n: 1, note: 'x' }], ['b', { n: 2, note: null }]]); for (const r of m.values()) { r.note = r.note === null ? 'y' : null; } console.log([...m.values()].map(r => r.note ?? '-').join());`, '-,y'],
	['set', `const s = new Set([{ v: 1 }, { v: null }]); for (const r of s) r.v = r.v === null ? 3 : null; console.log([...s].map(r => r.v ?? 0).join());`, '0,3'],
	['async map', `const load = async (id: i32) => id > 1 ? { id, text: 'a' } : { id, text: null }; const all = await Promise.all([load(1), load(2)]); for (const r of all) r.text = 'n' + r.id; console.log(all.map(r => r.text).join());`, 'n1,n2'],
	['settled', `const [a, b] = [{ v: 1 }, { v: null }]; a.v = 4; console.log(a.v, b.v === null);`, '4 true'],
	['push new', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; rows.push({ id: 3, v: 4 }); rows.push({ id: 4, v: null }); for (const r of rows) r.v = r.v === null ? r.id : null; console.log(rows.map(r => r.v ?? 0).join());`, '0,2,0,4'],
	['returned list', `const make = () => [{ id: 1, v: 2 }, { id: 2, v: null }]; const l = make(); l[0]!.v = null; const k = make(); k[1]!.v = 7; console.log(JSON.stringify([l, k]));`, '[[{"id":1,"v":null},{"id":2,"v":null}],[{"id":1,"v":2},{"id":2,"v":7}]]'],
	['module constant', `const PARTS = [{ name: 'a', at: 1 }, { name: 'b', at: null }] ; export function place(name: string, at: i32) { const p = PARTS.find(x => x.name === name); if (!p) return false; p.at = at; return true; } console.log(place('b', 5), PARTS.map(p => p.at ?? 0).join());`, 'true 1,5'],
	['kinds', `const list = [{ kind: 'a' as const, n: 1 }, { kind: 'b' as const, n: null }]; for (const r of list) { if (r.kind === 'a') r.n = 5; } console.log(JSON.stringify(list));`, '[{"kind":"a","n":5},{"kind":"b","n":null}]'],
	['numbers null fraction', `const list = [{ t: 20.5 }, { t: null }]; list[1]!.t = 3.25; list[0]!.t = null; console.log(list.map(r => r.t ?? 0).join());`, '0,3.25'],
]));

test('a store never changes a union that another name shows as one type', () => {
	for (const source of [
		`const a = { v: 1 }; const rows = [a, { v: null }]; rows[0]!.v = null; console.log(a.v + 1);`,
		`const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; const row = { id: 3, v: 7 }; rows.push(row); rows[2]!.v = null; console.log(row.v + 1);`,
		`const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; const r = rows[0]!; if (r.v !== null) { const q = r; rows[0]!.v = null; console.log(q.v + 1); }`,
		`const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; function clear() { for (const x of rows) x.v = null; } const r = rows[0]!; if (r.v !== null) { clear(); console.log(r.v + 1); }`,
		`const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; const jobs: (() => i32)[] = []; for (const r of rows) if (r.v !== null) jobs.push(() => r.v + 1); rows[0]!.v = null; console.log(jobs[0]!());`,
		`const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; const some = rows.filter(r => r.v !== null); rows[0]!.v = null; console.log(some[0]!.v + 1);`,
		`const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; const kept: { v: i32 }[] = []; function keep(r: { v: i32 }) { kept.push(r); } const r = rows[0]!; if (r.v !== null) keep(r); rows[0]!.v = null; console.log(kept[0]!.v + 1);`,
		`type S = { v: i32 } | { v: null }; const rows = [{ v: 1 }, { v: null }]; const all: S[] = []; all.push(rows[0]!); const s = all[0]!; const kept: { v: i32 }[] = []; if (s.v !== null) kept.push(s); rows[0]!.v = null; console.log(kept[0]!.v + 1);`,
		`function one() { return { v: 1 }; } const x = one(); const rows = [x, { v: null }]; rows[0]!.v = null; console.log(x.v + 1);`,
		`const rows = [{ kind: 'a' as const, n: 1 }, { kind: 'b' as const, n: null }]; const r = rows[0]!; if (r.kind === 'a') { rows[0]!.n = null; console.log(r.n + 1); }`,
		`const m = new Map([['a', { v: 1 }]]); const a = m.get('a')!; const rows = [a, { v: null }]; rows[0]!.v = null; console.log(m.get('a')!.v + 1);`,
		`const rows = [{ v: 1, next() { return this.v + 1; } }, { v: null, next() { return 0; } }]; rows[0]!.v = null; console.log(rows[0]!.next());`,
		`const a = { id: 1, v: 2 }; const rows = [a, { id: 2, v: null }]; Object.assign(rows[0]!, { v: null }); console.log(a.v + 1);`,
		`function same<T>(v: T): T { return v; } const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; const r = rows[0]!; if (r.v !== null) { const s = same(r); rows[0]!.v = null; console.log(s.v + 1); }`,
		`const x = { v: 1 }; const a = [x]; const b = [...a, { v: null }]; b[0]!.v = null; console.log(x.v + 1);`,
		`type A = { v: i32 }; type B = { v: null }; const kept: A[] = []; const r: A | B = [1].length > 0 ? { v: 1 } : { v: null }; if (r.v !== null) kept.push(r); const all: (A | B)[] = [...kept]; all[0]!.v = null; console.log(kept[0]!.v + 1);`,
		`const m = new Map([['a', { n: 1, note: 'x' }], ['b', { n: 2, note: null }]]); const a = m.get('a')!; if (a.note !== null) { const k = a; for (const r of m.values()) r.note = null; console.log(k.note.length + 1); }`,
		`type S = { k: 0; v: i32 } | { k: 1; v: string };
const go = (s: S): void => { s.k = 0; };
const l: S[] = [{ k: 1, v: 'abc' }]; go(l[0]);
const s = l[0]; if (s.k === 0) console.log(s.v + 1);`,
		`type S = { k: 0; v: i32 } | { k: 1; v: string };
const go = (s: S): void => { s.k++; };
const l: S[] = [{ k: 0, v: 5 }]; go(l[0]);
const s = l[0]; if (s.k === 1) console.log(s.v + 1);`,
		`type S = { ok: true; v: i32 } | { ok: false; v: string };
const go = (s: S, ok: boolean): void => { s.ok = ok; };
const l: S[] = [{ ok: false, v: 'abc' }]; go(l[0], true);
const s = l[0]; if (s.ok) console.log(s.v + 1);`,
		`const go = (s: Record<string, i32> | Record<string, string>): void => { s.x = 'q'; };
const a: Record<string, i32> = { x: 5 }; go(a); console.log(a.x + 1);`,
		`const go = (s: { a: i32; b: i32 } | { a: string; b: string }, k: 'a' | 'b'): void => { s[k] = 'q'; };
const a = { a: 5, b: 6 }; go(a, 'a'); console.log(a.a + 1);`,
		`const go = (s: { v: i32 } | { v: string }): void => { for (s.v in { q: 1 }) console.log('t'); };
const a = { v: 5 }; go(a); console.log(a.v + 1);`,
		`type F = { v: string } | { v: i32 }; let cur: F; const put = (f: F, g: () => void) => { if (typeof f.v === 'string') { g(); f = cur; f.v = 'q'; } }; const a = { v: 'x' }, n = { v: 5 }; cur = a; put(a, () => { cur = n; }); console.log(n.v + 1);`,
		`type F = { v: string } | { v: i32 }; const put = (f: F) => { if (typeof f.v !== 'string') f.v = 'q'; }; const n = { v: 5 }; put(n); console.log(n.v + 1);`,
		`type C = { s: 'idle' } | { s: 'open'; fd: i32 } | { s: 'lost'; fd: i32; why: string }; const l: C[] = [{ s: 'open', fd: 7 }]; for (const c of l) c.s = 'lost'; const k = l[0]!; if (k.s === 'lost') console.log(k.why.length);`,
		`type S = { k: 'a'; v: i32 } | { k: 'b' | 'c'; v: string }; const go = (s: S, t: 'a' | 'c') => { s.k = t; }; const l: S[] = [{ k: 'a', v: 1 }]; go(l[0]!, 'c'); const s = l[0]!; if (s.k !== 'a') console.log(s.v.length);`,
	]) refuses(source, /Store into a union|Object\.assign|cannot become|is not assignable/);
});

test('a type that names itself keeps a finite description', t => compareAll(t, [
	['tree', `type Tree = Map<string, Tree>; function tree(): Tree { return new Map(); } const t = tree(); t.set('a', tree()); console.log(t.size, t.get('a')!.size);`, '1 0'],
	['list tree', `type Nest = Nest[]; const make = (): Nest => []; const n = make(); n.push(make(), []); console.log(n.length, n[0]!.length);`, '2 0'],
	['promise tree', `type Tree = Map<string, Tree>; function tree(): Tree { return new Map(); } const later = async (): Promise<Tree> => tree(); const l = await Promise.all([later(), later()]); l[0]!.set('c', l[1]!); console.log(l[0]!.size);`, '1'],
	['generic node', `interface Node<T> { v: T; next: Node<T> | null } function node<T>(v: T, next: Node<T> | null): Node<T> { return { v, next }; } const l = node(1, node(2, null)); console.log(l.next!.v + 1);`, '3'],
	['function that returns itself', `type Step = () => Step | null; const stop: Step = () => null; const go: Step = () => stop; console.log(go() === stop, stop() === null);`, 'true true'],
	['generic tree', `type Tree<T> = Map<T, Tree<T>>; function tree<T>(): Tree<T> { return new Map(); } const t: Tree<i32> = tree(); t.set(5, tree()); console.log(t.get(5)!.size);`, '0'],
]));

test('generic code takes the result of several promises', t => compareAll(t, [
	['race generic value', `async function first<T>(l: Promise<T>[]): Promise<T> { const v = await Promise.race(l); return v; } console.log(await first([Promise.resolve(5)]) + 1);`, '6'],
	['all generic values', `async function all<T>(l: Promise<T>[]): Promise<T[]> { const v = await Promise.all(l); return v; } console.log((await all([Promise.resolve(5), Promise.resolve(6)])).join());`, '5,6'],
	['all plain list', `async function all<T>(l: T[]): Promise<i32> { const v = await Promise.all(l); return v.length; } console.log(await all([1, 2]), await all([Promise.resolve(1)]));`, '2 1'],
	['all then map', `function names<T>(l: Promise<T>[], show: (v: T) => string): Promise<string> { return Promise.all(l).then(v => v.map(show).join('-')); } console.log(await names([Promise.resolve(5), Promise.resolve(6)], v => 'n' + v));`, 'n5-n6'],
	['settled', `async function count<T>(l: Promise<T>[]): Promise<i32> { const r = await Promise.allSettled(l); return r.filter(x => x.status === 'fulfilled').length; } console.log(await count([Promise.resolve(5), Promise.reject(new Error('x'))]));`, '1'],
	['pool class', `class Pool<T> { private l: Promise<T>[] = []; add(p: Promise<T>) { this.l.push(p); } async all(): Promise<T[]> { return await Promise.all(this.l); } size() { return Promise.all(this.l).then(v => v.length); } } const p = new Pool<i32>(); p.add(Promise.resolve(3)); p.add(Promise.resolve(4)); console.log((await p.all()).join(), await p.size());`, '3,4 2'],
	['either', `async function settle<T>(v: T | Promise<T>): Promise<T[]> { const x = await v; return [x]; } console.log((await settle(5)).join(), (await settle(Promise.resolve('a'))).join());`, '5 a'],
	['retry', `async function retry<T>(f: () => Promise<T>, n: i32): Promise<T> { for (let i = 0; i < n; i++) { try { const v = await f(); console.log(v); return v; } catch { console.log('again'); } } return await f(); } let k = 0; console.log(await retry(async () => { if (++k < 3) throw new Error('no'); return k * 1.5; }, 3));`, 'again', 'again', '4.5', '4.5'],
	['memo', `function memo<T>(f: (k: string) => Promise<T>) { const m = new Map<string, Promise<T>>(); return async (k: string): Promise<T> => { let p = m.get(k); if (!p) { p = f(k); m.set(k, p); } const v = await p; console.log(k, v); return v; }; } const g = memo(async k => k.length * 2); console.log(await g('abc') + await g('abc'));`, 'abc 6', 'abc 6', '12'],
	['race then', `function limit<T>(p: Promise<T>, ms: i32): Promise<string> { return Promise.race([p, p]).then(v => 'got ' + v); } console.log(await limit(Promise.resolve(3), 5));`, 'got 3'],
	['optional', `async function maybe<T>(p?: Promise<T>): Promise<T | null> { if (!p) return null; const v = await p; return v; } console.log(await maybe(Promise.resolve(4)), await maybe<i32>());`, '4 null'],
	['awaited record', `async function pair<A, B>(a: Promise<A>, b: Promise<B>): Promise<{ a: A; b: B }> { const [x, y] = await Promise.all([a, b]); return { a: x, b: y }; } const r = await pair(Promise.resolve(2), Promise.resolve('t')); console.log(r.a + 1, r.b);`, '3 t'],
	['plus awaited', `async function f<T>(p: Promise<T>): Promise<string> { return 'got ' + await p; } console.log(await f(Promise.resolve(3)));`, 'got 3'],
	['any', `async function any<T>(l: Promise<T>[]): Promise<T> { return await Promise.any(l); } console.log(await any([Promise.reject(new Error('x')), Promise.resolve(2.5)]) * 2);`, '5'],
	['direct return', `function race<T>(l: Promise<T>[]): Promise<T> { return Promise.race(l); } console.log(await race([Promise.resolve(2)]) + 1);`, '3'],
	['sequence', `async function each<T, R>(l: T[], f: (v: T) => Promise<R>): Promise<R[]> { const out: R[] = []; for (const v of l) { const r = await f(v); out.push(r); } return out; } console.log((await each([1, 2], async v => v * 1.5)).join());`, '1.5,3'],
	['awaited arg', `async function g<T>(v: T): Promise<T> { return v; } async function f<T>(p: Promise<T>): Promise<T> { return g(await p); } console.log(await f(Promise.resolve('q')));`, 'q'],
]));

test('generic code never gives a Promise to a callback for its result', () => {
	for (const source of [
		`async function hold<T>(p: Promise<T>, f: (v: T) => void) { const v = await p; f(v); } await hold(Promise.resolve(Promise.resolve(5)), v => { v.then(x => { console.log(x); }); });`,
		`async function run<T>(v: T, f: (v: T) => void) { const x = await v; f(x); } await run(Promise.resolve(5), v => { v.then(x => { console.log(x); }); });`,
		`class Task<T> { constructor(private run: () => Promise<T>) {} async go(f: (v: T) => void) { const v = await this.run(); f(v); } } const t = new Task<Promise<i32>>(async () => Promise.resolve(5)); await t.go(v => { v.then(x => { console.log(x); }); });`,
	]) refuses(source, /Promise|then|representation/);
});

test('a record takes functions of another record', t => compareAll(t, [
	['arrow-spread-with-this-elsewhere', `
		const counter = { n: 0, inc: function (): void { this.n++; } };
		const base = { size: 5, onDone: (): void => console.log('done') };
		const opt: { size: i32 | null; onDone: () => void } = { ...base, size: null };
		counter.inc(); opt.onDone(); console.log(opt.size === null, counter.n);
	`, 'done', 'true 1'],
	['cb-shorthand', `
		type Opt = { size: i32 | null; cb: () => void };
		const mk = (cb: () => void): Opt => { const size = 5; return { size, cb }; };
		const counter = { n: 0, inc: function (): void { this.n++; } }; counter.inc();
		const o = mk(() => console.log('x')); o.size = null; o.cb(); console.log(o.size === null, counter.n);
	`, 'x', 'true 1'],
	['cb-prop', `
		type Opt = { size: i32 | null; cb: () => void };
		const add = (l: Opt[], cb: () => void): void => { l.push({ size: 5, cb: cb }); };
		const counter = { n: 0, inc: function (): void { this.n++; } }; counter.inc();
		const l: Opt[] = []; add(l, () => console.log('x')); l[0].size = null; l[0].cb(); console.log(l[0].size === null, counter.n);
	`, 'x', 'true 1'],
	['param-this-fn', `
		type H = { v: i32 }; function get(this: H): i32 { return this.v; }
		type T = { left: i32 | null; run: () => void };
		const mk = (run: () => void): T => ({ left: 3, run });
		const h = { v: 5, get }; mk(() => console.log('r')).run(); console.log(h.get());
	`, 'r', '5'],
	['copy-defaults', `
		type Opt = { retries: i32 | null; log: (s: string) => void };
		const defaults: Opt = { retries: 3, log: (s: string): void => console.log(s) };
		const obj = { n: 0, inc: function (): void { this.n++; } }; obj.inc();
		const o: Opt = { ...defaults, retries: 5 }; o.log('r' + o.retries + obj.n);
	`, 'r51'],
	['copy-prop', `
		type Opt = { retries: i32 | null; log: (s: string) => void };
		const defaults: Opt = { retries: 3, log: (s: string): void => console.log(s) };
		const obj = { n: 0, inc: function (): void { this.n++; } }; obj.inc();
		const o: Opt = { retries: 5, log: defaults.log }; o.log('r' + o.retries + obj.n);
	`, 'r51'],
	['returned function', `
		const wrap = <A, B>(f: (a: A) => B) => (r: { v: A }): B => f(r.v);
		const w = wrap((s: string) => s.length);
		console.log(w({ v: 'abc' }));
	`, '3'],
	['list without a written type', `
		const l = [{ t: null }, { t: 'x' }];
		l[0].t = 'y'; console.log(l[0].t);
	`, 'y'],
	['this of another record', `
		function box() { return { n: 0, inc(): void { this.n++; } }; }
		const tick = (): void => console.log('t');
		const t: { left: i32 | null; run: () => void } = { left: 3, run: tick };
		t.run(); console.log(t.left, box().n);
	`, 't', '3 0'],
	['length', `
		const clear = (l: i32[] | string[]): void => { l.length = 0; };
		const x = [1, 2]; clear(x); console.log(x.length);
	`, '0'],
	['fewer fields', `
		type C = { s: 'idle' } | { s: 'open'; fd: i32 };
		const close = (c: C): void => { c.s = 'idle'; };
		const l: C[] = [{ s: 'open', fd: 7 }]; close(l[0]); console.log(l[0].s);
	`, 'idle'],
	['tested field', `
		const norm = (f: { v: string } | { v: i32 }): void => { if (typeof f.v === 'string') f.v = f.v.trim(); };
		const f = { v: ' a ' }; norm(f); console.log(f.v);
	`, 'a'],
	['shown', `
		async function f<T>(p: Promise<T>): Promise<void> { console.log(await p); }
		await f(Promise.resolve(1));
	`, '1'],
	['race then', `
		function f<T>(l: Promise<T>[]): Promise<string> { return Promise.race(l).then(v => 'done'); }
		await f([Promise.resolve(1)]).then(s => { console.log(s); });
	`, 'done'],
	['all then', `
		function f<T>(l: Promise<T>[]): Promise<i32> { return Promise.all(l).then(v => v.length); }
		await f([Promise.resolve(1)]).then(n => { console.log(n); });
	`, '1'],
	['settled then', `
		function f<T>(l: Promise<T>[]): Promise<i32> { return Promise.allSettled(l).then(r => r.length); }
		await f([Promise.resolve(1)]).then(n => { console.log(n); });
	`, '1'],
	['new list', `
		async function g<T>(l: T[]): Promise<i32> { return l.length; }
		async function f<T>(p: Promise<T>): Promise<i32> { const x = await p; return g([x]); }
		await f(Promise.resolve(1)).then(n => { console.log(n); });
	`, '1'],
	['typeof stores', `type F = { v: string } | { v: i32 } | { v: string[] }; const norm = (f: F) => { if (typeof f.v === 'string') f.v = f.v.trim(); else if (Array.isArray(f.v)) f.v = f.v.concat('z'); else f.v = 7; }; const a = { v: ' x ' }, b = { v: ['k'] }, c = { v: 2 }; norm(a); norm(b); norm(c); console.log(a.v, b.v.join(), c.v);`, 'x k,z 7'],
	['plus', `type F = { v: string } | { v: i32 }; const put = (f: F) => { if (typeof f.v === 'string') f.v += '!'; else f.v += 2; }; const n = { v: 5 }, s = { v: 'a' }; put(n); put(s); console.log(n.v + 1, s.v);`, '8 a!'],
	['lost to open', `type C = { s: 'open'; fd: i32 } | { s: 'lost'; fd: i32; why: string }; const l: C[] = [{ s: 'lost', fd: 7, why: 'q' }]; for (const c of l) c.s = 'open'; const k = l[0]!; if (k.s === 'open') console.log(k.fd + 1);`, '8'],
	['flag', `type T = { done: true; at: i32 } | { done: false; at: i32 }; const l: T[] = [{ done: false, at: 1 }]; for (const t of l) t.done = !t.done; console.log(l[0]!.done, l[0]!.at);`, 'true 1'],
	['step', `type T = { n: 1; at: i32 } | { n: 2; at: i32 }; const l: T[] = [{ n: 1, at: 1 }]; for (const t of l) t.n++; console.log(l[0]!.n, l[0]!.at);`, '2 1'],
	['both keys', `const put = (s: { a: i32; b: i32 } | { a: i32; b: i32; c: string }, k: 'a' | 'b') => { s[k] = 5; }; const a = { a: 1, b: 2 }; put(a, 'b'); console.log(a.b);`, '5'],
	['kind text', `type S = { k: 'a'; v: i32 } | { k: string; v: i32 }; const go = (s: S, t: string) => { s.k = t; }; const l: S[] = [{ k: 'a', v: 1 }]; go(l[0]!, 'zz'); console.log(l[0]!.k);`, 'zz'],
	['narrowed read', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; for (const r of rows) { if (r.v !== null) console.log(r.v + 1); r.v = null; } console.log(rows.length);`, '3', '2'],
	['function result', `function one(on: boolean) { if (on) return { v: 1 }; return { v: null }; } const x = one(true); x.v = null; console.log(x.v === null);`, 'true'],
	['other field', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; for (const r of rows) { if (r.v !== null) { r.id++; r.v = 9; } r.v = null; } console.log(rows.map(r => r.id).join());`, '2,2'],
	['object assign', `const rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; Object.assign(rows[1]!, { v: 5 }); console.log(rows[1]!.v);`, '5'],
	['class state', `class Store { rows = [{ id: 1, v: 2 }, { id: 2, v: null }]; set(id: i32, v: i32 | null) { const r = this.rows.find(x => x.id === id); if (r) r.v = v; } sum() { let s = 0; for (const r of this.rows) if (r.v !== null) s += r.v; return s; } } const s = new Store(); s.set(2, 8); s.set(1, null); console.log(s.sum());`, '8'],
	['async', `const load = async () => [{ id: 1, name: 'a' }, { id: 2, name: null }]; const l = await load(); l[1]!.name = 'c'; l[0]!.name = null; console.log(l.map(x => x.name ?? '-').join());`, '-,c'],
]));

test('a function that reads this keeps the fields of its record', () => {
	for (const source of [
		`const a = { v: 5, get: function (): i32 { return this.v + 1; } }; type T = { v: i32 | null; get: () => i32 }; const b: T = { v: 1, get: a.get }; b.v = null; console.log(b.get());`,
		`const read = (o: { v: i32 }) => o.v + 1; const a = { v: 5, get: function (): i32 { return read(this); } }; type T = { v: i32 | null; get: () => i32 }; const b: T = { v: 1, get: a.get }; b.v = null; console.log(b.get());`,
		`const a = { v: 5, w: 1, get: function (): i32 { return this.v + 1; } }; type T = { v: i32 | null; w: i32; get: () => i32 }; const b: T = { ...a, w: 1 }; b.v = null; console.log(b.get());`,
		`const a = { v: 5, get: function (): i32 { return this['v'] + 1; } }; type T = { v: i32 | null; get: () => i32 }; const b: T = { v: 1, get: a.get }; b.v = null; console.log(b.get());`,
		`const a = { v: 5, get: function (): i32 { const { v } = this; return v + 1; } }; type T = { v: i32 | null; get: () => i32 }; const b: T = { v: 1, get: a.get }; b.v = null; console.log(b.get());`,
		`class Box<T> { constructor(public l: T[]) {} }
const e: never[] = [];
const a: Box<i32> = new Box(e), b: Box<f64> = new Box(e);
a.l.push(5);
console.log(b.l[0] / 2);`,
	]) refuses(source, incompatible);
});

test('a function that reads this passes through a second place with the same types', t => compareAll(t, [
	['same types', `
		interface P { v: i32; show: () => string }
		interface Q { v: i32 | null; show: () => string }
		const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
		const mk = (show: () => string): P => ({ v: 5, show });
		const p: P = mk(a.show); p.v = 7; console.log(p.show());
	`, 'v=8'],
	['another optional field', `
		interface P { size: i32 | null; show: () => string }
		interface Q { size: i32 | null; x?: string; show: () => string }
		const a: P = { size: 1, show: function () { return 'size=' + (this.size ?? 0); } };
		const mk = (show: () => string): P => ({ size: 5, show });
		const q: Q = mk(a.show); q.x = 'x'; q.size = null; console.log(q.show(), q.x);
	`, 'size=0 x'],
	['a place that joins two types', `
		type Named = { title: string }; type Counter = { count: i32 | null; get: () => i32 };
		const a: Counter & Named = { title: 'a', count: 1, get: function () { return this.count ?? 0; } };
		const b: Counter & Named = { title: 'b', count: 5, get: a.get }; console.log(b.get()); b.count = null; console.log(b.get());
	`, '5', '0'],
	['a place in a union', `
		type C = { kind: 'c'; r: i32; area: () => i32 }; type R = { kind: 'r'; r: i32; h: i32 | null; area: () => i32 };
		const c: C = { kind: 'c', r: 2, area: function () { return this.r * 3; } };
		const l: (C | R)[] = [{ kind: 'c', r: 5, area: c.area }, { kind: 'r', r: 1, h: 2, area: function () { return this.r + (this.h ?? 0); } }];
		for (const s of l) console.log(s.area());
	`, '15', '3'],
]));

test('a function that reads this refuses a second place with other types', () => {
	for (const source of [
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const mk = (show: () => string): P => ({ v: 5, show });
const q: Q = mk(a.show);
q.v = null;
console.log(q.show());`,
		`interface P { v: i32; show: () => string }
interface Q { v: i32 | null; show: () => string }
const a: P = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const mk = (show: () => string): P => ({ v: 5, show });
const m = new Map<string, Q>([['a', mk(a.show)]]);
const q = m.get('a')!; q.v = null; console.log(q.show());`,
		`interface P { v: i32; self: () => P }
interface Q { v: i32 | null; self: () => P }
const a: P = { v: 1, self: function () { return this; } };
const mk = (self: () => P): P => ({ v: 5, self });
const q: Q = mk(a.self); const back = q.self(); q.v = null; console.log(back.v + 1);`,
		`interface P { v: f64; w: i32 | null; show: () => string }
const a = { v: 1, show: function () { return 'v=' + (this.v + 1); } };
const p: P = { v: 2.5, w: 5, show: a.show };
console.log(p.show());`,
		`interface Box<T> { v: T | null; show: () => string }
function mk<T>(v: T, f: (v: T | null) => string, show: (() => string) | null): Box<T> {
	const own: Box<T> = { v, show: function () { return f(this.v); } };
	return { v, show: show ?? own.show };
}
const a = mk<f64>(1.5, v => 'f' + (v ?? 0), null);
console.log(mk<i32>(5, v => 'i' + (v ?? 0), a.show).show());`,
		`type N = { name: string }; type A = { v: i32 | null; get: () => i32 }; type B = { v: i32; get: () => i32 };
const a: B & N = { name: 'a', v: 1, get: function () { return this.v + 1; } };
const b: A & N = { name: 'b', v: null, get: a.get }; console.log(b.get());`,
		`type C = { kind: 'c'; r: i32; area: () => i32 }; type R = { kind: 'r'; r: i32 | null; area: () => i32 };
const c: C = { kind: 'c', r: 2, area: function () { return this.r * 3; } };
const l: (C | R)[] = [{ kind: 'r', r: null, area: c.area }]; for (const s of l) console.log(s.area());`,
	]) refuses(source, /invariant|not assignable/);
	refuses(`interface A { name: string; level: i32; show: () => string }
interface B { name: string; level: i32 | null; show: () => string }
const a: A = { name: 'a', level: 8, show: function () { return this.name + (this.level + 1); } };
const b: B = { name: 'b', level: null, show: a.show }; console.log(b.show());`, /level is mutable and invariant: a function of another record reads this\.level with another type/);
});

test('a value keeps the types that every name of it knows', t => compareAll(t, [
	['inferred both null', `const s = [{ id: 1, value: 5, time: 10 }, { id: 2, value: null, time: null }]; s[1]!.value = 7; s[1]!.time = 3; for (const r of s) if (r.value !== null) console.log(r.value + 1); console.log(s[1]!.time);`, '6', '8', '3'],
	['extra field', `const rows = [{ v: 1, w: 2 }, { v: null }]; rows[1]!.v = 5; console.log(rows.length, rows[1]!.v);`, '2 5'],
	['map store', `const l = [1, 2].map(i => i === 1 ? { v: i } : { v: null }); l[1]!.v = 7; l[0]!.v = null; console.log(l[0]!.v, l[1]!.v);`, 'null 7'],
	['slice store', `const l = [{ v: 1 }, { v: null }].slice(); l[1]!.v = 7; console.log(l[0]!.v, l[1]!.v);`, '1 7'],
	['people', `const people = [{ name: 'a', home: { city: 'x', zip: 5 } }, { name: 'b', home: { city: 'y', zip: null } }]; people[1]!.home.zip = 7; for (const p of people) console.log(p.name, p.home.zip);`, 'a 5', 'b 7'],
	['list text', `const pick = (q: boolean): i32[] | string[] => q ? [1] : ['x']; const r = pick(false); if (typeof r[0] === 'string') r[0] = 'y'; else r[0] = 5; console.log(r[0]);`, 'y'],
	['records of keys', `const pick = (q: boolean): Record<string, i32> | Record<string, string> => q ? { a: 1 } : { a: 'x' }; const r = pick(true); if (typeof r['a'] === 'number') r['a'] = 7; console.log(r['a']);`, '7'],
	['tuple same', `const pick = (q: boolean): ['s', i32] | ['n', i32] => q ? ['s', 4] : ['n', 5]; const r = pick(true); r[0] = 'n'; console.log(r[0], r[1]);`, 'n 4'],
	['class list', `class Log { rows = [{ at: 1, note: 'a' }, { at: null, note: 'b' }]; set(): void { this.rows[1]!.at = 5; } sum(): i32 { let t = 0; for (const r of this.rows) if (r.at !== null) t += r.at; return t; } } const l = new Log(); l.set(); console.log(l.sum());`, '6'],
	['undefined optional', `const s = [{ id: 1, value: 5 }, { id: 2 }]; s[1]!.value = 7; for (const r of s) if (r.value !== undefined) console.log(r.value + 1);`, '6', '8'],
	['boolean kinds', `const s = [{ ok: true, v: 1 }, { ok: false, v: null }]; s[1]!.v = 4; for (const r of s) console.log(r.ok, r.v);`, 'true 1', 'false 4'],
	['go param', `const box = { name: 'box', show: function (): string { return this.name; } }; type Item = { name: string; run: () => void }; const mk = (run: () => void): Item => ({ name: 'x', run }); mk(() => { console.log('go'); }).run(); console.log(box.show());`, 'go', 'box'],
	['go list', `const box = { name: 'box', show: function (): string { return this.name; } }; type Item = { name: string; run: () => void }; const fs = [() => { console.log('a'); }, () => { console.log('b'); }]; const items: Item[] = []; for (const f of fs) items.push({ name: 'n', run: f }); for (const i of items) i.run(); console.log(box.show());`, 'a', 'b', 'box'],
	['go this alias', `const box = { name: 'box', show: function (): string { const t = this; return t.name; } }; type Item = { name: string; run: () => void }; const go = (): void => { console.log('go'); }; const it: Item = { name: 'x', run: go }; it.run(); console.log(box.show());`, 'go', 'box'],
	['spread nullable', `type B = { v: i32 | null; get: () => i32 }; const a: B = { v: 4, get: function () { return (this.v ?? 0) + 1; } }; const b: B = { ...a, v: null }; const c: B = { ...a, v: 3 }; console.log(a.get(), b.get(), c.get());`, '5 1 4'],
	['base label', `type Shape = { name: string; label: () => string }; const base: Shape = { name: 'base', label: function () { return '<' + this.name + '>'; } }; const sq: Shape = { name: 'sq', label: base.label }; console.log(base.label(), sq.label());`, '<base> <sq>'],
	['interface chain', `interface Base<T> { add(l: T[]): void } interface Other { o: i32 } interface J extends Other, Base<i32 | null> { n: i32 } const j: J = { n: 1, o: 2, add: (l: (i32 | null)[]) => { l.push(null); } }; const l: (i32 | null)[] = [1]; j.add(l); console.log(l.length);`, '2'],
	['optional t with undefined', `const mk = <T>(v: T) => (x?: T): T[] => [v]; const h = mk<i32 | undefined>(undefined); const l = h(); l.push(undefined); l.push(3); console.log(l.length);`, '3'],
	['history', `const history = <T>(first: T) => { const all: T[] = [first]; return { add: (x?: T): T[] => { if (x !== undefined) all.push(x); return all; } }; }; const h = history<i32 | null>(null); h.add(5); const l = h.add(); l.push(null); console.log(l.length);`, '3'],
	['last', `const mk = <T>(v: T) => (): { last: T | undefined; n: i32 } => ({ last: v, n: 1 }); const h = mk<i32 | null>(null); const r = h(); r.last = null; console.log(r.last, r.n);`, 'null 1'],
	['new stack nested', `
		class Stack<T> { l: T[]; constructor(l: T[]) { this.l = l; } }
		class Box<T> { s: Stack<T>; constructor(s: Stack<T>) { this.s = s; } }
		const b: Box<i32> = new Box(new Stack([])); b.s.l.push(4); console.log(b.s.l.length);
	`, '1'],
	['stack fn', `
		class Lazy<T> { l: T[] = []; make: () => T[]; constructor(make: () => T[]) { this.make = make; } fill(): void { this.l = this.make(); } }
		const a: Lazy<i32> = new Lazy(() => []); a.fill(); a.l.push(3); console.log(a.l[0] + 1);
	`, '4'],
	['alias that names itself', `type D<T> = { v: T; next?: D<T[]> }; const d: D<i32> = { v: 1 }; console.log(d.v);`, '1'],
	['links of two kinds', `
		type S = { k: 'a'; v: i32; next?: S } | { k: 'b'; v: string; next?: S };
		const run = (s: S | undefined): void => { let c = s; while (c) { if (c.k === 'a') { c.v++; } else { c.v = 'x' + c.v; } c = c.next; } };
		const s: S = { k: 'a', v: 1, next: { k: 'b', v: 'q' } }; run(s); console.log(s.v, s.next?.v);
	`, '2 xq'],
	['search in links of two kinds', `
		type U = { k: 'a'; v: i32; n?: U } | { k: 'b'; v: string; n?: U };
		const w: U[] = [{ k: 'a', v: 1 }, { k: 'b', v: 'z' }];
		const f = w.find(x => x.k === 'b'), g = w.filter(x => x.n === undefined).map(x => x.k); console.log(f?.v, g.join());
	`, 'z a,b'],
	['links in a circle of types', `
		type P = { k: 'p'; q: Q | null; i: i32 } | { k: 'pp'; r: Z | null; i: i32 };
		type Q = { k: 'q'; p: P | null; j: string } | { k: 'qq'; r: Z | null; j: string };
		type Z = { k: 'z'; p: P | null; q: Q | null };
		const walk = (s: P | null): string => { let p = s, out = ''; while (p) { out += p.k; const q = p.k === 'p' ? p.q : p.r ? p.r.q : null; const next = q && q.k === 'q' ? q.p : null; p = next; } return out; };
		console.log(walk({ k: 'p', i: 1, q: { k: 'q', j: 'x', p: { k: 'pp', i: 2, r: { k: 'z', p: null, q: { k: 'q', j: 'y', p: null } } } } }));
	`, 'ppp'],
	['function alias that names itself', `type F<T> = () => F<T[]> | T; const f: F<i32> = () => 3; const l = [{ v: 1 }, { v: null }]; l[1]!.v = 7; const x = f(); console.log(typeof x, l[1]!.v);`, 'number 7'],
	['literal beside a promise', `const w = <T>(d: T, v: Promise<T>): T => d; console.log(w(4, Promise.resolve(3)));`, '4'],
	['shared label', `const base = { name: 'b', label: function (): string { return '<' + this.name + '>'; } }; type Shape = { name: string; label: () => string }; const sq: Shape = { name: 'sq', label: base.label }; type Item = { name: string; run: () => void }; const mk = (run: () => void): Item => ({ name: 'x', run }); mk(() => { console.log(sq.label()); }).run();`, '<sq>'],
	['whole this', `
		const box = { name: 'box', show: function (): string { const t = this; return t.name; } };
		type Shape = { name: string; show: () => string };
		const s: Shape = { name: 's', show: box.show };
		type Job = { size: i32 | null; run: () => void };
		const mk = (run: () => void): Job => ({ size: 3, run });
		const j = mk(() => { console.log(s.show()); }); j.size = null; j.run(); console.log(j.size);
	`, 's', 'null'],
	['prototype', `
		type P = { x: i32; y: i32; sum: () => i32; move: (d: i32) => void };
		const proto = { x: 0, y: 0, sum: function (): i32 { return this.x + this.y; }, move: function (d: i32): void { this.x += d; } };
		const make = (x: i32, y: i32): P => ({ x, y, sum: proto.sum, move: proto.move });
		const p = make(1, 2), q = make(3, 4); p.move(5); console.log(p.sum(), q.sum());
	`, '8 7'],
	// These print after all others, in this order.
	['await two steps', `const pick = (q: boolean): { v: i32 } | { v: string } => q ? { v: 1 } : { v: 'x' }; const load = async () => 'q'; const go = async (): Promise<void> => { const r = pick(false); if (typeof r.v === 'string') { const s = await load(); r.v = s; } console.log(r.v); }; go();`, 'q'],
	['implements', `
		interface Api { w<T>(p: T | Promise<T>): Promise<T[]> }
		class Impl implements Api { async w<T>(p: T | Promise<T>): Promise<T[]> { const v = await p; return [v]; } }
		const go = async (): Promise<void> => { const a: Api = new Impl(); const r = await a.w(Promise.resolve(3)); console.log(r[0]); };
		go();
	`, '3'],
	['interface job', `
		interface Job<T> { run(p: Promise<T>): Promise<T> }
		class Impl<T> implements Job<T> { async run(p: Promise<T>): Promise<T> { const v = await p; return v; } }
		const mk = <T>(): Job<T> => new Impl<T>();
		const go = async (): Promise<void> => { console.log(await mk<i32>().run(Promise.resolve(3))); };
		go();
	`, '3'],
	['then without a value', `
		const timed = async <T>(f: () => T): Promise<T> => f();
		const go = async (): Promise<void> => { await timed(async () => 3).then(() => { console.log('done'); }); };
		go();
	`, 'done'],
]));

test('a store never changes what a test of another field shows', () => {
	for (const source of [
		`const s = [{ id: 1, value: 5, time: 10 }, { id: 2, value: null, time: null }]; s[1]!.value = 7; for (const r of s) if (r.value !== null) console.log(r.value + r.time);`,
		`const add = (n: i32): void => { console.log(n + 1); }; const jobs = [{ done: null, size: 'big' }, { done: 5, size: 3 }]; jobs[0]!.done = 9; for (const j of jobs) if (j.done !== null) add(j.size);`,
		`const rows = [{ v: 1, w: 'text' }, { v: null, w: 5 }]; rows[0]!.v = null; const r = rows[0]!; if (r.v === null) console.log(r.w + 1);`,
		`const l = [{ v: 1 }, { v: null }].reverse(); const r = l[1]!; if (r.v !== null) { l[1]!.v = null; console.log(r.v + 1); }`,
		`const l = [1, 2].map(i => i === 1 ? { v: i } : { v: null }); const r = l[0]!; if (r.v !== null) { l[0]!.v = null; console.log(r.v + 1); }`,
		`const l = [{ v: 1 }, { v: null }] satisfies { v: i32 | null }[]; const r = l[0]!; if (r.v !== null) { l[0]!.v = null; console.log(r.v + 1); }`,
		`const id = <T,>(v: T): T => v; const l = id([{ v: 1 }, { v: null }]); const r = l[0]!; if (r.v !== null) { l[0]!.v = null; console.log(r.v + 1); }`,
		`const run = <T,>(f: () => T): T => f(); const l = run(() => [{ v: 1 }, { v: null }]); const r = l[0]!; if (r.v !== null) { l[0]!.v = null; console.log(r.v + 1); }`,
		`const { l } = { l: [{ v: 1 }, { v: null }] }; const r = l[0]!; if (r.v !== null) { l[0]!.v = null; console.log(r.v + 1); }`,
		`const [l] = [[{ v: 1 }, { v: null }]]; const r = l[0]!; if (r.v !== null) { l[0]!.v = null; console.log(r.v + 1); }`,
		`const l = [1, 2].map(i => i === 1 ? { v: i } : { v: null }); const off = (): void => { l[0]!.v = null; }; const r = l[0]!; if (r.v !== null) { off(); console.log(r.v + 1); }`,
		`const people = [{ name: 'a', home: { city: 'x', zip: 5 } }, { name: 'b', home: { city: 'y', zip: null } }]; const h = people[0]!.home; if (h.zip !== null) { people[0]!.home.zip = null; console.log(h.zip + 1); }`,
		`const rows = [{ k: 'a' as const, p: { v: 1 } }, { k: 'b' as const, p: { v: null } }]; rows[0]!.p.v = null; for (const r of rows) if (r.k === 'a') console.log(r.p.v + 1);`,
		`const pick = (q: boolean): { v: i32 } | { v: string } => q ? { v: 1 } : { v: 'x' }; const load = async () => 'q'; let r = pick(false); const other = (): void => { r = pick(true); }; const go = async (): Promise<void> => { if (typeof r.v === 'string') { other(); r.v = await load(); } console.log(r.v); }; go();`,
		`const pick = (q: boolean): i32[] | string[] => q ? [1] : ['x']; const r = pick(true); if (typeof r[0] === 'number') r[0] = 'q'; console.log(r[0]);`,
		`const pick = (q: boolean): (i32 | string)[] | i32[] => q ? [1, 'x'] : [2]; const r = pick(false); if (typeof r[0] === 'number') r[0] = 'q'; console.log(r[0]);`,
		`const s = [{ id: 1, value: 5, time: 10 }, { id: 2, value: null, time: null }]; s[1]!.time = 3; for (const r of s) if (r.time !== null) console.log(r.value + r.time);`,
		`const s = [{ ok: true as const, v: 1 }, { ok: false as const, v: null }]; s[0]!.v = null; for (const r of s) if (r.ok) console.log(r.v + 1);`,
		`const pick = (q: boolean): ['s', string] | ['n', i32] => q ? ['s', 'x'] : ['n', 5]; const r = pick(true); r[0] = 'n'; if (r[0] === 'n') console.log(r[1] + 1);`,
		`interface A { k: 1n; v: string } interface B { k: 2n; v: i32 } const pick = (q: boolean): A | B => q ? { k: 1n, v: 'x' } : { k: 2n, v: 5 }; const r = pick(true); r.k = 2n; if (r.k === 2n) console.log(r.v + 1);`,
	]) refuses(source, /Store into a union/);
});

test('an existing list, record or function keeps the types of its first name', () => {
	for (const source of [
		`type A = { v: i32; get: () => i32 }; type B = { v: i32 | null; get: () => i32 }; const a: A = { v: 1, get: function () { return this.v + 1; } }; const l: B[] = [1, 2].map(v => ({ v, get: a.get })); l[0]!.v = null; console.log(l[0]!.get());`,
		`type A = { v: i32; get: () => i32 }; type B = { v: i32 | null; get: () => i32 }; const a: A = { v: 1, get: function () { return this.v + 1; } }; const mk = (get: () => i32): B => ({ v: null, get }); console.log(mk(a.get).get());`,
		`type A = { v: i32; get: () => i32 }; type B = { v: i32 | null; get: () => i32 }; const a: A = { v: 1, get: function () { return this.v + 1; } }; const { get } = a; const b: B = { v: null, get }; console.log(b.get());`,
		`type A = { v: i32; get: () => i32 }; type B = { v: i32 | null; get: () => i32 }; const a: A = { v: 4, get: function () { return this.v + 1; } }; const b: B = { ...a, v: null }; console.log(b.get());`,
		`interface Base<T> { add(l: T[]): void } interface Mid<U> extends Base<U | null> { k: i32 } interface J extends Mid<i32> { n: i32 } const j: J = { n: 1, k: 2, add: (l: (i32 | null)[]) => { l.push(null); } }; const l: i32[] = [1]; j.add(l); for (const x of l) console.log(x + 1);`,
		`class Box<T> { l: T[]; constructor(f: () => T[]) { this.l = f(); } }
const e: never[] = [];
const a: Box<i32> = new Box(() => e);
const b: Box<string> = new Box(() => e);
b.l.push('q');
for (const n of a.l) console.log(n + 1);`,
		`class Reg<T> { m: Record<string, T>; constructor(m: Record<string, T>) { this.m = m; } }
const e: Record<string, never> = {};
const a: Reg<i32> = new Reg(e);
const b: Reg<string> = new Reg(e);
b.m['x'] = 'q';
console.log(a.m['x'] + 1);`,
		`const mk = <T,>(v: T) => (x?: T): T[] => [v];
const copy = <U,>(l: U[], r: U[]): void => { r.push(l[0]); };
const h = mk<i32 | null>(null);
const r: i32[] = [1];
copy(h(), r);
for (const x of r) console.log(x + 1);`,
		`type A = { v?: i32; get: () => i32 };
type B = { v?: i32 | null; get: () => i32 };
const a: A = { get: function () { return this.v === undefined ? 0 : this.v + 1; } };
const b: B = { get: a.get };
b.v = null;
console.log(b.get());`,
		`const base = { name: 'b', label: function (): i32 { return this.name.length; } };
type Shape = { name: string; label: () => i32 };
const sq: Shape = { name: 'sq', label: base.label };
type Item = { name: string | null; run: () => i32 };
const mk = (run: () => i32): Item => ({ name: 'x', run });
const it = mk(base.label);
it.name = null;
console.log(sq.label() + it.run());`,
		`const len = (o: { name: string }): i32 => o.name.length;
const box = { name: 'box', show: function (): i32 { return len(this); } };
type Item = { name: string | null; run: () => i32 };
const mk = (run: () => i32): Item => ({ name: 'x', run });
const it = mk(box.show);
it.name = null;
console.log(it.run());`,
		`const show = (o: { v: i32 }): i32 => o.v + 1;
type A = { v: i32; get: () => i32 };
type B = { v: i32 | null; get: () => i32 };
const a: A = { v: 1, get: function () { return show(this); } };
const b: B = { v: 5, get: a.get };
b.v = null;
console.log(b.get());`,
	]) refuses(source, /invariant|could hide a declared method/);
});

test('an interface or a base class hands on that a method awaits its T', () => {
	for (const source of [
		`const w = async <T,>(p: T | Promise<T>): Promise<T[]> => { const v = await p; return [v]; };
const o = <U,>(u: U): Promise<U[]> => w(u);
const go = async (): Promise<void> => { const r = await o(Promise.resolve(3)); r[0].then(v => { console.log(v); }); };
go();`,
		`const w = async <T,>(s: { v: T }): Promise<T[]> => { const p: T | Promise<T> = s.v; const v = await p; return [v]; };
const go = async (): Promise<void> => { const r = await w({ v: Promise.resolve(3) }); r[0].then(v => { console.log(v); }); };
go();`,
		`interface Api { w<T>(p: T | Promise<T>): Promise<T[]> }
class Impl implements Api { async w<T>(p: T | Promise<T>): Promise<T[]> { const v = await p; return [v]; } }
const go = async (): Promise<void> => { const a: Api = new Impl(); const r = await a.w<Promise<i32>>(Promise.resolve(3)); r[0].then(v => { console.log(v); }); };
go();`,
		`abstract class Api { abstract w<T>(p: T | Promise<T>): Promise<T[]>; }
class Impl extends Api { async w<T>(p: T | Promise<T>): Promise<T[]> { const v = await p; return [v]; } }
const go = async (): Promise<void> => { const a: Api = new Impl(); const r = await a.w<Promise<i32>>(Promise.resolve(3)); r[0].then(v => { console.log(v); }); };
go();`,
	]) refuses(source, /is a Promise here/);
});
