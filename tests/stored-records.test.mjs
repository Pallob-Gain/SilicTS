// SilicTS direct fields of records inside of containers. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAll } from './compare-programs.mjs';
import { generalAccesses } from './general-accesses.mjs';

const P = 'interface P { x: i32; y: i32 } let s: i32 = 0;';
const direct = (body, count = 0) => assert.equal(generalAccesses(`${P} ${body} console.log(s);`), count, body);

test('a Map or a Set keeps the direct fields of its records', () => {
	direct(`const m = new Map<string, P>(); m.set('a', { x: 1, y: 2 }); for (const [k, p] of m) { s += p.x * p.y + k.length; p.x++; } for (const p of m.values()) s += p.y; m.forEach(p => { s += p.x; });`);
	direct(`const m = new Map<i32, P>(); m.set(1, { x: 1, y: 2 }); const p = m.get(1); if (p) { p.x += 5; s += p.x; } s += m.get(1)!.y;`);
	direct(`const st = new Set<P>(); st.add({ x: 1, y: 2 }); for (const p of st) { s += p.x * p.y; p.y = 7; } for (const p of st.values()) s += p.y;`);
	direct(`const m = new Map<P, P>(); m.set({ x: 1, y: 2 }, { x: 3, y: 4 }); for (const [k, p] of m) { s += k.x * p.y; k.y = p.x; } for (const k of m.keys()) s += k.y;`);
	direct(`const m = new Map<string, P[]>(); m.set('a', [{ x: 1, y: 2 }]); for (const l of m.values()) for (const p of l) { s += p.x * p.y; p.x++; }`);
	direct(`const m = new Map<string, Map<i32, P>>(), n = new Map<i32, P>(); m.set('a', n); n.set(1, { x: 1, y: 2 }); for (const i of m.values()) for (const p of i.values()) { s += p.x; p.x = p.y; }`);
	// A copy and a list as the source hold the same records.
	direct(`const l: P[] = [{ x: 1, y: 2 }], st = new Set(l), c = new Set(st); for (const p of c) { s += p.x; p.x = 4; } for (const p of l) s += p.x;`);
});

test('records in a Map or a Set behave as before', t => compareAll(t, [
	['map-get', `interface P { x: i32; y: i32 } const m = new Map<i32, P>(); for (let i: i32 = 0; i < 5; i++) m.set(i, { x: i, y: i * 2 }); let s: i32 = 0;
		for (let i: i32 = 0; i < 5; i++) { const p = m.get(i); if (p) { s += p.x * p.y; p.x += 1; } } for (let i: i32 = 0; i < 5; i++) s += m.get(i)!.x;
		console.log(s, m.get(9) === undefined, m.get(9)?.x ?? -1);`,
	'75 true -1'],
	['map-loop', `interface P { x: i32; y: i32 } const m = new Map<string, P>(); m.set('a', { x: 1, y: 2 }); m.set('b', { y: 5, x: 3 }); let s: i32 = 0;
		for (const [k, p] of m) { s += p.x * p.y + k.length; p.y++; } for (const p of m.values()) s += p.y; for (const [k, p] of m.entries()) console.log(k, p.x, p.y);
		m.forEach((p, k) => { s += p.x; console.log(k); }); console.log(s);`,
	'a 1 3', 'b 3 6', 'a', 'b', '32'],
	['set-loop', `interface P { x: i32; y: f64 } const st = new Set<P>(); const a: P = { x: 1, y: 2 }; st.add(a); st.add({ x: 3, y: 0.5 }); st.add(a); let s: f64 = 0;
		for (const p of st) { s += p.x * p.y; p.x = 10; } st.forEach(p => { s += p.x; }); console.log(s, st.size, st.has(a), a.x); st.delete(a);
		for (const p of st.values()) console.log(p.y);`,
	'23.5 2 true 10', '0.5'],
	['map-keys-records', `interface K { id: i32 } interface P { n: i32 } const m = new Map<K, P>(); const k1: K = { id: 1 }, k2: K = { id: 2 }; m.set(k1, { n: 5 }); m.set(k2, { n: 6 });
		let s: i32 = 0; for (const [k, p] of m) { s += k.id * p.n; k.id += 1; } for (const k of m.keys()) s += k.id * 100; console.log(s, m.get(k1)!.n, k2.id);`,
	'517 5 3'],
	['set-seed', `interface P { x: i32 } const l: P[] = [{ x: 1 }, { x: 2 }]; const st = new Set(l); let s: i32 = 0; for (const p of st) { s += p.x; p.x = 7; }
		console.log(s, l[0].x, l[1].x); const t = new Set([{ x: 5 }, l[0]]); for (const p of t) console.log(p.x);`,
	'3 7 7', '5', '7'],
	['map-copy', `interface P { x: i32 } const m = new Map<i32, P>(); m.set(1, { x: 1 }); const c = new Map(m); c.get(1)!.x = 5; c.set(2, { x: 8 }); let s: i32 = 0;
		for (const p of c.values()) s += p.x; console.log(s, m.get(1)!.x, m.size);`,
	'13 5 1'],
	['map-of-lists', `interface P { x: i32; y: i32 } const m = new Map<string, P[]>();
		for (let i: i32 = 0; i < 9; i++) { const k = i % 3 === 0 ? 'a' : 'b'; let l = m.get(k); if (!l) { l = []; m.set(k, l); } l.push({ x: i, y: i + 1 }); } let s: i32 = 0;
		for (const [k, l] of m) { for (const p of l) { s += p.x * p.y; p.x = 1; } console.log(k, l.length); }
		for (const l of m.values()) for (let i: i32 = 0; i < l.length; i++) s += l[i].x; console.log(s);`,
	'a 3', 'b 6', '249'],
	['map-of-number-lists', `const m = new Map<string, i32[]>(); for (let i: i32 = 0; i < 9; i++) { const k = i % 3 === 0 ? 'a' : 'b'; const l = m.get(k); if (l) l.push(i); else m.set(k, [i]); }
		let s: i32 = 0; for (const l of m.values()) { for (const v of l) s = s * 3 + v; l[0] = 7; }
		console.log(s, m.get('a')!.join(), m.get('b')!.map(v => v * 2).join(), JSON.stringify(m.get('a')!));`,
	'11522 7,3,6 14,4,8,10,14,16 [7,3,6]'],
	['map-of-functions', `interface P { x: i32 } const m = new Map<string, (p: P) => i32>(); m.set('a', p => p.x * 2); m.set('b', p => { p.x = 9; return p.x; });
		const l: P[] = [{ x: 1 }, { x: 2 }]; let s: i32 = 0; for (const p of l) for (const k of ['a', 'b', 'c']) { const f = m.get(k); if (f) s += f(p); }
		console.log(s, l[0].x);`,
	'24 9'],
	['map-of-maps', `interface P { x: i32 } const m = new Map<string, Map<i32, P>>(); const inner = new Map<i32, P>(); m.set('q', inner); inner.set(3, { x: 1 });
		m.get('q')!.set(4, { x: 2 }); let s: i32 = 0; for (const i of m.values()) for (const p of i.values()) { s += p.x; p.x *= 10; } console.log(s, inner.get(4)!.x);`,
	'3 20'],
	['map-null-value', `interface P { x: i32 } const m = new Map<i32, P | null>(); m.set(1, null); m.set(2, { x: 5 }); let s: i32 = 0; for (const p of m.values()) s += p ? p.x : 100;
		console.log(s, m.get(1), m.get(3));`,
	'105 null undefined'],
	['map-text-or-record', `interface P { x: i32 } const m = new Map<i32, P | string>(); m.set(1, { x: 2 }); m.set(2, 'abc'); let s: i32 = 0;
		for (const p of m.values()) s += typeof p === 'string' ? p.length : p.x; console.log(s);`,
	'5'],
]));

test('a Map in records, classes and scripts behaves as before', t => compareAll(t, [
	['map-in-record', `interface P { x: i32; n?: i32 } interface R { m: Map<string, P>; s: Set<P> } const r: R = { m: new Map(), s: new Set() }; r.m.set('a', { x: 1 });
		r.s.add(r.m.get('a')!); r.s.add({ n: 4, x: 5 }); for (const p of r.s) p.x++; let s: i32 = 0; for (const p of r.s) s += p.x * (p.n ?? 1);
		console.log(s, r.m.get('a')!.x);`,
	'26 2'],
	['map-class-field', `interface P { x: i32; hits: i32 }
		class Cache { #m = new Map<i32, P>(); get(k: i32): P { let p = this.#m.get(k); if (!p) { p = { x: k * k, hits: 0 }; this.#m.set(k, p); } p.hits++; return p; } total(): i32 { let s: i32 = 0; for (const p of this.#m.values()) s += p.hits; return s; } }
		const c = new Cache(); let s: i32 = 0; for (let i: i32 = 0; i < 10; i++) s += c.get(i % 3).x; console.log(s, c.total());`,
	'15 10'],
	['map-delete-during', `interface P { x: i32 } const m = new Map<i32, P>(); for (let i: i32 = 0; i < 6; i++) m.set(i, { x: i }); let s: i32 = 0;
		for (const [k, p] of m) { if (k % 2 === 0) m.delete(k + 1); if (k === 4) m.set(10, { x: 100 }); s += p.x; } console.log(s, m.size); m.clear();
		for (const p of m.values()) s += p.x; console.log(s);`,
	'106 4', '106'],
	['map', { main: `import { fill, read } from './lib.js'; interface P { x: f64; t: string } const m = new Map<string, P>(); fill(m); m.set('own', { t: 'o', x: 1 }); let s: f64 = 0;
		for (const p of m.values()) s += p.x; console.log(s, read(m));`,
		lib: `/** @param {Map<string, { x: number, t: string }>} m */
			export function fill(m) { m.set('q', { x: 2.5, t: 'z' }); }
			/** @param {Map<string, { x: number, t: string }>} m */
			export function read(m) { let s = ''; for (const [k, p] of m) { s += k + p.t; p.x *= 2; s += p.x; } return s; }` },
	'3.5 qz5owno2'],
	['map-generic', `class Store<T> { items = new Map<string, T>(); put(k: string, v: T): void { this.items.set(k, v); } get(k: string): T | undefined { return this.items.get(k); } }
		const a = new Store<{ n: i32 }>(), b = new Store<{ t: string }>(); a.put('x', { n: 4 }); b.put('x', { t: 'abc' }); a.get('x')!.n++;
		console.log(a.get('x')!.n, b.get('x')!.t.length, a.get('y') === undefined);`,
	'5 3 true'],
	['weak-order', `interface P { x: i32; y: i32 } const m = new Map<P, i32>(); const l: P[] = [];
		for (let i: i32 = 0; i < 4; i++) { const p: P = i % 2 ? { x: i, y: 1 } : { y: 2, x: i }; l.push(p); m.set(p, i); } let s: i32 = 0;
		for (const p of l) s = s * 5 + m.get(p)! * p.x + p.y; for (const [p, v] of m) s += p.x * v; console.log(s);`,
	'354'],
	['sealed-keys', `interface P { x: i32; y: i32 } const m = new Map<P, P>(); const a: P = { x: 1, y: 2 }, b: P = { x: 1, y: 2 }; m.set(a, b); m.set(b, a); m.set(a, a); let s: i32 = 0;
		for (const [k, v] of m) { k.x += 1; s = s * 10 + v.x + k.y; } console.log(s, m.size, m.has({ x: 2, y: 2 }), m.get(a) === a, m.get(b) === a, a === b); m.delete(a);
		console.log(m.has(a), m.has(b), a.x, b.x);`,
	'44 2 false true true false', 'false true 2 2'],
	['sealed-set', `interface P { x: i32 } const st = new Set<P>(), l: P[] = []; for (let i: i32 = 0; i < 40; i++) { const p = { x: i % 7 }; l.push(p); st.add(p); st.add(p); }
		let s: i32 = 0; for (const p of st) s += p.x; for (const p of l) if (p.x > 3) st.delete(p); console.log(s, st.size, st.has(l[0]), st.has(l[5]));
		const c = new Set(st); for (const p of c) p.x = 1; let t: i32 = 0; for (const p of l) t += p.x; console.log(t);`,
	'115 24 true false', '103'],
	['map-list-of-classes', `class P { x: i32; constructor(x: i32) { this.x = x; } twice(): i32 { return this.x * 2; } } const m = new Map<i32, P[]>();
		for (let i: i32 = 0; i < 6; i++) { const k = i % 2; if (!m.has(k)) m.set(k, []); m.get(k)!.push(new P(i)); } let s: i32 = 0;
		for (const l of m.values()) for (const p of l) { p.x += 1; s = s * 3 + p.twice(); } console.log(s, m.get(1)!.length);`,
	'1314 3'],
	['map-union-lists', `interface P { x: i32 } const m = new Map<string, P[] | P>(); m.set('a', [{ x: 1 }, { x: 2 }]); m.set('b', { x: 5 }); let s: i32 = 0;
		for (const v of m.values()) { if (Array.isArray(v)) for (const p of v) s += p.x; else s += v.x * 10; } console.log(s);`,
	'53'],
	['map-readonly', `interface P { x: i32 }
		function sum(m: ReadonlyMap<i32, P>, st: ReadonlySet<P>): i32 { let s: i32 = 0; for (const p of m.values()) s += p.x; for (const p of st) s += p.x * 10; return s; }
		const m = new Map<i32, P>(), st = new Set<P>(); const p = { x: 4 }; m.set(1, p); st.add(p); st.add({ x: 1 }); console.log(sum(m, st)); p.x = 6;
		console.log(sum(m, st));`,
	'54', '76'],
	['map-async', `interface P { x: i32 } const m = new Map<i32, P>(); m.set(1, { x: 1 });
		const f = async (): Promise<void> => { for (const p of m.values()) { await Promise.resolve(); p.x += 5; m.set(2, { x: p.x }); if (m.size > 1) break; } console.log(m.get(1)!.x, m.get(2)!.x); };
		void f();`,
	'6 6'],
]));
