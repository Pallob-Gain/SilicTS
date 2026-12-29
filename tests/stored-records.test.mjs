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

test('a tuple and a cursor keep the direct fields of their records', () => {
	// The other accesses read a slot by its number.
	direct(`const l: [string, P][] = [['a', { x: 1, y: 2 }]]; for (const [k, p] of l) { s += p.x * p.y + k.length; p.x++; }`, 2);
	direct(`const m = new Map<string, P>([['a', { x: 1, y: 2 }]]), n = new Map(m), st = new Set(n.values()); for (const p of st) { s += p.x; p.x = p.y; } for (const [, p] of [...m]) s += p.x;`, 3);
	direct(`const l: P[] = [{ x: 1, y: 2 }]; for (const [i, p] of l.entries()) { s += p.x * i; p.x = p.y; } for (const p of l.values()) s += p.x; for (const p of [...l.values()]) s += p.y;`, 2);
});

test('records in a tuple behave as before', t => compareAll(t, [
	['tuple-basic', `interface P { x: i32; y: i32 } const t: [P, i32] = [{ x: 1, y: 2 }, 5]; t[0].x += 1; let s: i32 = 0; for (let i: i32 = 0; i < 3; i++) s += t[0].x * t[0].y + t[1];
		console.log(s); t[0] = { y: 7, x: 3 }; t[1] = 9; const [p, n] = t; p.x++; console.log(t[0].x, n, p.y);`,
	'27', '4 9 7'],
	['tuple-list', `interface P { x: i32 } const l: [string, P][] = [['a', { x: 1 }], ['b', { x: 2 }]]; l.push(['c', { x: 3 }]); let s: i32 = 0;
		for (const [k, p] of l) { s += k.length + p.x; p.x *= 2; } for (const e of l) s += e[1].x; for (let i: i32 = 0; i < l.length; i++) s += l[i][1].x;
		console.log(s, l.map(e => e[0] + e[1].x).join());`,
	'33 a2,b4,c6'],
	['tuple-two-types', `interface P { x: i32 } interface Q { x: f64; t: string } const t: [P, Q] = [{ x: 1 }, { x: 2.5, t: 'a' }]; let s: f64 = 0;
		for (let i: i32 = 0; i < 2; i++) { s += t[0].x + t[1].x + t[1].t.length; t[1].x += 1; } console.log(s, t[0].x, t[1].x);`,
	'10 1 4.5'],
	['tuple-as-list', `interface P { x: i32; v: i32 | null } const t: [P, P] = [{ x: 1, v: 3 }, { v: 4, x: 2 }]; const l: readonly P[] = t; let s: i32 = 0;
		for (const p of l) { s += p.x; p.v = null; } console.log(s, t[0].v ?? -1, t[1].v ?? -1, l.length);`,
	'3 -1 -1 2'],
	['tuple-dynamic', `interface P { x: i32 } const t: [P, P] = [{ x: 1 }, { x: 2 }]; let s: i32 = 0; for (let i: i32 = 0; i < 2; i++) { s = s * 10 + t[i].x; t[i].x += 5; }
		console.log(s, t[0].x, t[1].x, t.length);`,
	'12 6 7 2'],
	['tuple-return', `interface P { x: i32 } const two = (n: i32): [P, P | null] => n > 1 ? [{ x: n }, { x: n * 2 }] : [{ x: n }, null]; let s: i32 = 0;
		for (let i: i32 = 0; i < 4; i++) { const [a, b] = two(i); s += a.x + (b ? b.x : 100); } console.log(s); const r = two(3); r[0].x = 50; console.log(r[0].x + r[1]!.x);`,
	'216', '56'],
	['tuple-swap', `interface P { x: i32; v: i32 | null } let a: P = { x: 1, v: 1 }, b: P = { x: 2, v: 2 }; [a, b] = [b, a]; a.v = null; console.log(a.x, b.x, a.v ?? 0, b.v ?? 0);`,
	'2 1 0 1'],
	['tuple-function', `interface S { n: i32 } const use = (n: i32): [S, (d: i32) => void] => { const s = { n }; return [s, d => { s.n += d; }]; }; const [st, add] = use(5); add(3); add(4);
		console.log(st.n); const pair = use(1); pair[1](9); console.log(pair[0].n);`,
	'12', '10'],
	['tuple-json', `interface P { y: i32; x: i32 } const l: [string, P][] = [['a', { y: 1, x: 2 }], ['b', { x: 3, y: 4 }]]; for (const [, p] of l) p.x++;
		console.log(JSON.stringify(l), JSON.stringify(l[1]));`,
	'[["a",{"y":1,"x":3}],["b",{"x":4,"y":4}]] ["b",{"x":4,"y":4}]'],
	['tuple-nested', `interface P { x: i32 } const g: [[P, P], P[]] = [[{ x: 1 }, { x: 2 }], [{ x: 3 }]]; g[1].push(g[0][1]); g[0][1].x = 10; let s: i32 = 0;
		for (const p of g[1]) s += p.x; const [[a], [b]] = g; console.log(s, a.x, b.x);`,
	'13 1 3'],
	['tuple-generic', `const pair = <A, B>(a: A, b: B): [A, B] => [a, b]; const first = <A, B>(t: [A, B]): A => t[0]; const t = pair({ x: 1 }, { s: 'q' }); t[0].x += 4;
		console.log(first(t).x, t[1].s, first(pair('z', 1)));`,
	'5 q z'],
	['tuple-length', `interface P { x: i32 } const t: [P, P] = [{ x: 1 }, { x: 2 }]; console.log(t.length, t[0].x); const m = t.map(p => p.x * 2); console.log(m.join());
		t.forEach(p => { p.x = 0; }); console.log(t[1].x);`,
	'2 1', '2,4', '0'],
	['tuple-union', `type U = ['p', { x: i32 }] | ['t', string]; const l: U[] = [['p', { x: 4 }], ['t', 'abc']]; let s: i32 = 0;
		for (const u of l) s += u[0] === 'p' ? u[1].x : u[1].length; console.log(s);`,
	'7'],
	['tuple', { main: `import { pairs, use } from './lib.js'; let s: f64 = 0; for (const [k, p] of pairs()) { s += p.x + k.length; p.x = 4; } console.log(s, use(['z', { x: 1 }]));`,
		lib: `/** @returns {[string, { x: number }][]} */
			export function pairs() { return [['a', { x: 1 }], ['b', { x: 2.5 }]]; }
			/** @param {[string, { x: number }]} t */
			export function use(t) { t[1].x += 0.5; return t[0] + t[1].x; }` },
	'5.5 z1.5'],
]));

test('records behind a cursor or a pattern behave as before', t => compareAll(t, [
	['map-entry-var', `interface P { x: i32 } const m = new Map<string, P>(); m.set('a', { x: 1 }); m.set('b', { x: 2 }); let s: i32 = 0;
		for (const e of m) { s += e[1].x + e[0].length; e[1].x += 10; } for (const e of m.entries()) { const [k, p] = e; s += p.x; e[1] = { x: 100 }; }
		console.log(s, m.get('a')!.x);`,
	'28 11'],
	['map-from-pairs', `interface P { x: i32; y: i32 } const m = new Map([['a', { x: 1, y: 2 }], ['b', { x: 3, y: 4 }]]); let s: i32 = 0;
		for (const p of m.values()) { s += p.x * p.y; p.x = 0; } const l: P[] = [{ x: 5, y: 6 }, { y: 8, x: 7 }]; const byX = new Map(l.map(p => [p.x, p] as [i32, P]));
		byX.get(5)!.y = 60; console.log(s, m.get('a')!.x, l[0].y, byX.get(7)!.y);`,
	'14 0 60 8'],
	['map-from-map', `interface P { x: i32 } const m = new Map<i32, P>(); m.set(1, { x: 1 }); m.set(2, { x: 2 });
		const f = new Map([...m].filter(([, p]) => p.x > 1)), g = new Map(m.entries()), h = new Set(m.values()), k = new Set(m.keys()); f.get(2)!.x = 20; let s: i32 = 0;
		for (const p of g.values()) s += p.x; for (const p of h) s += p.x * 100; for (const n of k) s += n * 10000; console.log(s, f.size);`,
	'32121 1'],
	['list-entries', `interface P { x: i32; y: i32 } const l: P[] = [{ x: 1, y: 2 }, { y: 4, x: 3 }]; let s: i32 = 0;
		for (const [i, p] of l.entries()) { s += i * 100 + p.x * p.y; p.x += i; } for (const p of l.values()) s += p.x; for (const i of l.keys()) s += i;
		for (const e of l.entries()) s += e[0] + e[1].x; console.log(s, [...l.entries()].length, [...l.values()][1].x);`,
	'126 2 4'],
	['numbers-entries', `const l: i32[] = [5, 6, 7]; let s: i32 = 0; for (const [i, v] of l.entries()) s += i * v; const m = new Map(l.entries()); for (const [k, v] of m) s += k * v;
		console.log(s, [...l.entries()].map(e => e[1]).join());`,
	'40 5,6,7'],
	['loop-assign', `interface P { x: i32; v: i32 | null } const m = new Map<i32, P>(); m.set(1, { x: 1, v: 2 }); m.set(2, { x: 3, v: 4 }); let p: P | undefined;
		for (p of m.values()) p.v = null; let s: i32 = 0; for (const q of m.values()) s += q.x + (q.v ?? 50); console.log(s);`,
	'104'],
	['loop-assign-pattern', `interface P { x: i32; v: i32 | null } const m = new Map<i32, P>(); m.set(1, { x: 1, v: 2 }); let k: i32 = 0, p: P = { x: 0, v: 0 }; for ([k, p] of m) p.v = null;
		console.log(k, p.x, m.get(1)!.v ?? 'none');`,
	'1 1 none'],
	['map-of-tuples', `interface P { x: i32; v: i32 | null } const m = new Map<string, [P, i32]>(); m.set('a', [{ x: 1, v: 1 }, 5]); m.set('b', [{ x: 2, v: 2 }, 6]);
		for (const [k, [p, n]] of m) { p.x += n + k.length; p.v = null; } const e = m.get('b')!; e[1]++; let s: i32 = 0;
		for (const t of m.values()) s += t[0].x * t[1] + (t[0].v ?? 1000); console.log(s);`,
	'2098'],
	['set-of-tuples', `interface P { x: i32 } const st = new Set<[P, P]>(); st.add([{ x: 1 }, { x: 2 }]); st.add([{ x: 3 }, { x: 4 }]); let s: i32 = 0;
		for (const [a, b] of st) { s = s * 10 + a.x * b.x; b.x = 0; } st.forEach(t => { s += t[0].x + t[1].x; }); console.log(s);`,
	'36'],
	['map-foreach-entry', `interface P { x: i32; v: i32 | null } const m = new Map<P, P>(); const a: P = { x: 1, v: 1 }, b: P = { x: 2, v: 2 }; m.set(a, b);
		m.forEach((v, k, all) => { v.v = null; k.x = all.size + 5; for (const [q] of all) q.v = 77; }); console.log(a.x, a.v, b.v === null);`,
	'6 77 true'],
	['iterator-kept', `interface P { x: i32; v: i32 | null } const m = new Map<i32, P>(); m.set(1, { x: 1, v: 1 }); const it = m.entries(); const r = it.next();
		if (!r.done) { r.value[1].v = null; r.value[1].x = 7; } console.log(m.get(1)!.x, m.get(1)!.v === null);`,
	'7 true'],
	['iterator-kept-list', `interface P { x: i32; v: i32 | null } const l: P[] = [{ x: 1, v: 1 }]; const it = l.entries(); for (const [, p] of it) p.v = null; const w = l.values();
		const r = w.next(); if (!r.done) r.value.x = 9; console.log(l[0].v === null, l[0].x);`,
	'true 9'],
	['iterable-param', `interface P { x: i32; v: i32 | null } const clear = (l: Iterable<P>): void => { for (const p of l) p.v = null; }; const m = new Map<i32, P>();
		m.set(1, { x: 1, v: 1 }); clear(m.values()); const l: P[] = [{ x: 2, v: 2 }]; clear(l); const s2 = new Set<P>(l); clear(s2);
		console.log(m.get(1)!.v === null, l[0].v === null);`,
	'true true'],
]));

test('a tuple behind other types behaves as before', t => compareAll(t, [
	['method-null', `interface P { x: i32; v: i32 | null } const t: [P, P] = [{ x: 1, v: 3 }, { x: 2, v: 4 }]; t.forEach(p => { p.v = null; }); let s: i32 = 0;
		for (let i: i32 = 0; i < 2; i++) s += t[0].x + (t[1].v ?? 50); console.log(s, t[0].v === null);`,
	'102 true'],
	['method-find', `interface P { x: i32; v: i32 | string } const t: [P, P] = [{ x: 1, v: 3 }, { x: 2, v: 4 }]; const f = t.find(p => p.x === 2); if (f) f.v = 'abc'; const v = t[1].v;
		console.log(typeof v === 'string' ? v + '!' : v + 1);`,
	'abc!'],
	['tuple-in-union', `interface P { x: i32; } type U = P | [P, P]; const l: U[] = [{ x: 1 }, [{ x: 2 }, { x: 3 }]]; let s: i32 = 0;
		for (const u of l) { if (Array.isArray(u)) s += u[0].x * 10 + u[1].x; else s += u.x; } console.log(s);`,
	'24'],
	['params-tuple', `interface P { x: i32; v: i32 | null } const f = (...a: [P, i32]): i32 => { a[0].v = null; return a[0].x + a[1]; }; const p: P = { x: 4, v: 1 };
		console.log(f(p, 3), p.v === null);`,
	'7 true'],
	['spread-into-params', `interface P { x: i32; v: i32 | null } const g = (p: P, n: i32): void => { p.v = null; p.x += n; }; const t: [P, i32] = [{ x: 4, v: 1 }, 5]; g(...t);
		console.log(t[0].x, t[0].v === null);`,
	'9 true'],
	['generator-tuple', `interface P { x: i32; v: i32 | null } const l: P[] = [{ x: 1, v: 1 }, { x: 2, v: 2 }];
		function* g(): Generator<[i32, P], void, void> { for (const p of l) yield [p.x, p]; } for (const [n, p] of g()) { p.v = null; p.x = n * 3; }
		console.log(l[0].x, l[1].x, l[0].v === null);`,
	'3 6 true'],
	['default-slot', `interface P { x: i32; v: i32 | null } const t: [P | undefined, i32] = [undefined, 2]; const [p = { x: 3, v: null }, n] = t; p.x += n; console.log(p.x, p.v === null);`,
	'5 true'],
	['nested-destructure', `interface P { x: i32; v: i32 | null } const l: { t: [P, [P, i32]] } [] = [{ t: [{ x: 1, v: 1 }, [{ x: 2, v: 2 }, 3]] }];
		for (const { t: [a, [b, n]] } of l) { a.v = null; b.x += n; } console.log(l[0].t[0].v === null, l[0].t[1][0].x);`,
	'true 5'],
	['class-in-tuple', `class C { x: i32 = 1; v: i32 | null = 2; add(n: i32): void { this.x += n; } } const l: [C, i32][] = [[new C(), 4], [new C(), 5]];
		for (const [c, n] of l) { c.add(n); c.v = null; } let s: i32 = 0; for (const e of l) s += e[0].x + (e[0].v ?? 100); console.log(s);`,
	'211'],
	['class-in-tuple-interface', `class A { x: i32 = 1; } class B { y: i32 = 0; x: i32 = 2; } interface X { x: i32 } const t: [X, X] = [new A(), new B()]; let s: i32 = 0;
		for (let i: i32 = 0; i < 3; i++) { s += t[0].x * 10 + t[1].x; t[0].x += 1; } console.log(s); const l: X[] = [t[0], t[1], { x: 5 }]; for (const e of l) s += e.x;
		console.log(s);`,
	'66', '77'],
	['tuple-of-lists', `const t: [i32[], string[]] = [[1, 2], ['a']]; t[0].push(3); t[1].push('b'); let s: i32 = 0; for (const n of t[0]) s += n;
		for (let i: i32 = 0; i < t[0].length; i++) s += t[0][i] * 10; const [n, w] = t; n.push(4); console.log(s, w.join(), t[0].join(), t[0].length);`,
	'66 a,b 1,2,3,4 4'],
	['pairs', { main: `import { index } from './lib.js'; interface P { x: f64; v: f64 | null } const l: P[] = [{ x: 1, v: 2 }, { x: 3, v: 4 }]; const m = index(l); m.get(3)!.v = null;
		console.log(l[1].v === null, m.size, l[0].x);`,
		lib: `/** @param {{ x: number, v: number | null }[]} l */
			export function index(l) { const m = new Map(l.map(p => [p.x, p])); for (const [k, p] of m) p.x = k + 1; return m; }` },
	'true 2 2'],
	['entries', { main: `import { walk } from './lib.js'; interface P { x: f64; v: f64 | null } const l: P[] = [{ x: 1, v: 2 }, { x: 3, v: 4 }];
		console.log(walk(l), l[0].v ?? 'none', l[1].x);`,
		lib: `/** @param {{ x: number, v: number | null }[]} l */
			export function walk(l) { let s = 0; for (const [i, p] of l.entries()) { s += i * p.x; p.v = null; p.x = 'ab'.length; } return s; }` },
	'3 none 2'],
	['dynamic-slot', { main: `import { put } from './lib.js'; const t: [{ x: f64 | string }, { x: f64 | string }] = [{ x: 1 }, { x: 2 }]; put(t, 1); const v = t[1].x;
		console.log(typeof v === 'string' ? v + '?' : v, t[0].x === 1);`,
		lib: `/** @param {[{ x: number | string }, { x: number | string }]} t @param {0 | 1} i */
			export function put(t, i) { t[i] = { x: 'new' }; }` },
	'new? true'],
	['const-key-slot', `interface P { x: i32 | string } const t: [P, P] = [{ x: 1 }, { x: 2 }]; const ONE = 1; t[ONE] = { x: 'new' }; const v = t[1].x;
		console.log(typeof v === 'string' ? v + '?' : v, t[0].x === 1); const { 0: a, 1: b } = t; b.x = 5; console.log(t[1].x === 5, a.x === 1);`,
	'new? true', 'true true'],
	['tuple-with-callback', `interface P { x: i32; v: i32 | null } const handlers: [string, (p: P) => void][] = [['null', p => { p.v = null; }], ['inc', p => { p.x++; }]];
		const p: P = { x: 1, v: 2 }; for (const [n, h] of handlers) { h(p); console.log(n, p.x, p.v ?? 'none'); } const m = new Map(handlers); m.get('inc')!(p);
		handlers[1][1](p); console.log(p.x);`,
	'null 1 none', 'inc 2 none', '4'],
]));

test('a tuple of numbers that is also a list behaves as before', t => compareAll(t, [
	['alias', `const pair: [i32, i32] = [1, 2]; const l: i32[] = pair; l.push(7); let k: i32[] = [1, 2, 3]; if (l.length > 2) k = l; k.push(4); console.log(k.length, k[2], k[3]);`,
	'4 7 4'],
	['element', `const p: [i32, i32] = [1, 2]; const grid: i32[][] = [p, [3, 4, 5]]; for (const row of grid) row.push(9); let t: i32 = 0; for (const row of grid) for (const x of row) t += x;
		console.log(t);`,
	'33'],
	['result', `function pair(a: i32): [i32, i32] { return [a, a + 1]; } const all: i32[][] = []; for (let i: i32 = 0; i < 3; i++) all.push(pair(i)); all.push([7, 8, 9]);
		for (const row of all) row.push(1); console.log(all.length, all[0].length, all[3].length, all[2][2]);`,
	'4 3 4 1'],
	['mapped', `function zip(a: i32[], b: i32[]): [i32, i32][] { return a.map((x, i): [i32, i32] => [x, b[i]]); } let t: i32 = 0; const rows: i32[][] = zip([1, 2], [3, 4]); rows.push([5, 6, 7]);
		for (const r of rows) { r.push(1); t += r.length; for (const x of r) t += x; } console.log(t);`,
	'41'],
	['argument', `let t: f64 = 0; function pair(): [i32, i32] { return [1, 2]; } function f(l: i32[]): void { t += l.pop() ?? 0; t += l.length; }
		for (let i = 0; i < 2; i++) { f(pair()); f([3, 1, 2]); } console.log(t);`,
	'14'],
	['fields', `class C { l: f64[]; constructor(l: f64[]) { this.l = l; } } interface R { l: f64[] } const p: [f64, f64] = [0.5, 2]; const rs: R[] = [{ l: p }, new C([7]), new C(p), { l: [] }];
		for (const r of rs) { r.l.push(3); r.l[0] *= 2; } for (const r of rs) console.log(r.l.join());`,
	'2,2,3,3', '14,3', '2,2,3,3', '6'],
	['promise', `async function v(x: i32): Promise<i32> { await Promise.resolve(); return x; } const p: [i32, i32] = await Promise.all([v(1), v(2)]); const g: i32[][] = [p, [5]];
		for (const l of g) { l.push(7); l[0] *= 2; } console.log(p.join(), g[1].join());`,
	'2,2,7 10,7'],
	['entry', `const m = new Map<i32, i32>([[1, 2], [3, 4]]); const g: i32[][] = [...m]; g.push([5, 6, 7]); for (const e of m) { const l: i32[] = e; g.push(l); }
		for (const l of g) { l.push(0); console.log(l.length, l.pop(), l.pop()); }`,
	'3 0 2', '3 0 4', '4 0 7', '3 0 2', '3 0 4'],
	['other-kinds', `const a: [f32, f32] = [0.1, 2], b: [string, string] = ['a', 'b'], c: [boolean, boolean] = [true, false]; const x: f32[][] = [a, [0.3]], y: string[][] = [b, ['c']], z: boolean[][] = [c, [false]];
		for (const l of x) l.push(0.7); for (const l of y) l.push('z'); for (const l of z) l.push(true); console.log(a.join(), x[1].join(), b.join(), y[1].join(), c.join(), z[1].join());`,
	'0.1,2,0.7 0.3,0.7 a,b,z c,z true,false,true false,true'],
	['collected', `const p: [i32, i32] = [1, 2], m = new Map<string, i32[]>([['a', p]]), d: Record<string, i32[]> = { a: p }; m.set('b', [3]); d['b'] = [4];
		for (const l of m.values()) l.push(9); for (const k in d) d[k].push(8); console.log(p.join(), m.get('b')!.join(), d.b.join());`,
	'1,2,9,8 3,9 4,8'],
	['script', { main: `import { grow } from './lib.js'; const p: [f64, f64] = [1, 2], g: f64[][] = [p, [3]]; for (const l of g) { grow(l); l.push(1); } console.log(p.join(), g[1].join());`,
		lib: `/** @param {number[]} l */ export function grow(l) { l.push(l.length); }` },
	'1,2,2,1 3,1,1'],
]));

test('a dictionary keeps the direct fields of its records', () => {
	// The other accesses find a record under its key and the keys of the loop.
	direct(`const d: Record<string, P> = {}; d['a' + s] = { x: 1, y: 2 }; for (const k in d) { const p = d[k]; s += p.x * p.y; p.x++; }`, 4);
	direct(`const d: Record<string, P> = { a: { x: 1, y: 2 } }; d['b' + s] = { x: 3, y: 4 }; const p = d.a, q = d['a']; s += p.x * q.y; p.y = q.x;`, 4);
	direct(`const d: Record<string, P[]> = {}; d['a' + s] = [{ x: 1, y: 2 }]; for (const k in d) for (const p of d[k]) { s += p.x; p.x = p.y; }`, 4);
	direct(`const d: Record<'low' | 'high', P> = { low: { x: 1, y: 2 }, high: { x: 3, y: 4 } }, l = [d]; for (const r of l) { s += r.low.x * r.high.y; r.low.x++; }`);
	direct(`const l: [P, P][] = [[{ x: 1, y: 2 }, { x: 3, y: 4 }]]; for (const t of l) for (let i: i32 = 0; i < 2; i++) { s += t[i].x; t[i].y = s; }`);
	// So does the loop over a tuple with its slots.
	direct(`const l: [P, P][] = [[{ x: 1, y: 2 }, { x: 3, y: 4 }]]; for (const t of l) for (const p of t) { s += p.x * t.length; p.y = s; }`, 4);
	// A computed key of an ordinary record hides its own fields only.
	direct(`interface R { a: P; b: P } const l: R[] = [{ a: { x: 1, y: 2 }, b: { x: 3, y: 4 } }], keys: (keyof R)[] = ['a', 'b']; for (const r of l) for (const k of keys) { const p = r[k]; s += p.x; p.x = p.y; }`, 3);
});

test('records in a dictionary behave as before', t => compareAll(t, [
	['dict-basic', `interface P { x: i32; y: i32 } const d: Record<string, P> = {}; for (let i: i32 = 0; i < 6; i++) d['k' + i % 3] = { x: i, y: i * 2 }; let s: i32 = 0;
		for (const k of Object.keys(d)) { const p = d[k]; s += p.x * p.y; p.x += 1; } for (const k in d) s += d[k].x; console.log(s, JSON.stringify(d));`,
	'115 {"k0":{"x":4,"y":6},"k1":{"x":5,"y":8},"k2":{"x":6,"y":10}}'],
	['dict-literal', `interface P { x: i32; y: i32 } const d: Record<string, P> = { a: { x: 1, y: 2 }, b: { y: 4, x: 3 } }; d['c'] = { x: 5, y: 6 }; d.e = { x: 7, y: 8 }; let s: i32 = 0;
		for (const k of ['a', 'b', 'c', 'e']) { s = s * 3 + d[k].x * d[k].y; d[k].y = 1; } console.log(s, d.a.y, d['e'].x, 'q' in d, Object.keys(d).join());`,
	'308 1 7 false a,b,c,e'],
	['dict-null', `interface P { x: i32; v: i32 | null } const d: Record<string, P> = { a: { x: 1, v: 2 } }; d['b' + d.a.x] = { x: 3, v: 4 }; for (const k in d) d[k].v = null;
		let s: i32 = 0; for (const k in d) s += d[k].x + (d[k].v ?? 100); console.log(s);`,
	'204'],
	['dict-group', `interface P { k: string; n: i32 } const l: P[] = []; for (let i: i32 = 0; i < 8; i++) l.push({ k: 'g' + i % 3, n: i }); const g: Record<string, P[]> = {};
		for (const p of l) { if (!(p.k in g)) g[p.k] = []; g[p.k].push(p); } let s: i32 = 0; for (const k in g) for (const p of g[k]) { s = s * 2 + p.n; p.n = 0; }
		console.log(s, g['g1'].length, l[3].n);`,
	'469 3 0'],
	['dict-count', `const c: Record<string, i32> = {}; for (const w of 'a b a c b a'.split(' ')) { if (w in c) c[w]++; else c[w] = 1; } console.log(c['a'], c.b, JSON.stringify(c));`,
	'3 2 {"a":3,"b":2,"c":1}'],
	['dict-union-key', `interface P { x: i32 } type K = 'lo' | 'hi'; const d: Record<K, P> = { lo: { x: 1 }, hi: { x: 9 } }; const ks: K[] = ['lo', 'hi']; let s: i32 = 0;
		for (const k of ks) { s += d[k].x; d[k].x *= 2; } console.log(s, d.lo.x, d.hi.x); d.lo = { x: 50 }; d[ks[1]] = d.lo; d.hi.x++; console.log(d.lo.x);`,
	'10 2 18', '51'],
	['dict-mapped-static', `interface P { x: i32; v: i32 | null } const d: Record<'lo' | 'hi', P> = { lo: { x: 1, v: 1 }, hi: { v: 2, x: 9 } }; let s: i32 = 0;
		for (let i: i32 = 0; i < 3; i++) { d.lo.x += i; s += d.lo.x * d.hi.x; } d.hi.v = null; console.log(s, d.hi.v ?? 5, d.lo.v);`,
	'63 5 1'],
	['record-key-of', `interface R { a: i32; b: i32; c: i32 } const r: R = { a: 1, b: 2, c: 3 }; const l: R[] = [r, { c: 7, a: 8, b: 9 }]; const ks: (keyof R)[] = ['a', 'c'];
		let s: i32 = 0; for (const x of l) for (const k of ks) { s = s * 10 + x[k]; x[k] = 0; } console.log(s, r.a, r.b, r.c);`,
	'1387 0 2 0'],
	['record-key-objects', `interface P { x: i32; v: i32 | null } interface R { a: P; b: P } const r: R = { a: { x: 1, v: 1 }, b: { x: 2, v: 2 } }; const ks: (keyof R)[] = ['a', 'b'];
		for (const k of ks) { r[k].x += 5; r[k].v = null; } console.log(r.a.x + r.b.x, r.a.v === null); const q = r.a; r[ks[0]] = { x: 9, v: 9 }; console.log(r.a.x, q.x);`,
	'13 true', '9 6'],
	['dict-spread', `interface P { x: i32; v: i32 | null } const a: Record<string, P> = { p: { x: 1, v: 1 } }; const b: Record<string, P> = { ...a, q: { x: 2, v: 2 } }; b['p'].v = null;
		b.q.x = 9; let s: i32 = 0; for (const e in b) s += b[e].x; console.log(s, a.p.v === null, Object.keys(b).join());`,
	'10 true p,q'],
	['dict-handlers', `interface S { n: i32; log: string } const h: Record<string, (s: S, v: i32) => void> = { add: (s, v) => { s.n += v; }, mul: (s, v) => { s.n *= v; s.log += 'm'; } };
		h['neg'] = s => { s.n = -s.n; }; const s: S = { n: 1, log: '' }; for (const [k, v] of [['add', 4], ['mul', 3], ['neg', 0]] as [string, i32][]) h[k](s, v);
		console.log(s.n, s.log);`,
	'-15 m'],
	['dict-method-object', `const o = { n: 3, inc(): void { this.n++; }, get twice(): i32 { return this.n * 2; } }; const d: Record<string, { n: i32; inc(): void }> = { a: o }; d['a'].inc();
		d.a.n += 10; console.log(o.n, o.twice, d['a'].n);`,
	'14 28 14'],
	['dict-classes', `class A { x: i32 = 1; inc(): void { this.x++; } } class B extends A { override inc(): void { this.x += 10; } } const d: Record<string, A> = { a: new A() };
		d['b' + d.a.x] = new B(); let s: i32 = 0; for (const k in d) { d[k].inc(); s = s * 100 + d[k].x; } console.log(s, d['b1'] instanceof B, d['a'] instanceof B);`,
	'211 true false'],
]));

test('records that hold themselves behave as before', t => compareAll(t, [
	['self-member', `interface N { a: N | null; b: N | null; v: i32 } const l: N[] = []; const n: N = { a: null, b: null, v: 1 }; n.a = n; n.b = { a: n, b: null, v: 2 }; l.push(n);
		const keys: ('a' | 'b')[] = ['a', 'b']; let s: i32 = 0;
		for (const k of keys) { const m = n[k]; if (m) { s = s * 10 + m.v; m.v++; const q = m[k]; if (q) s = s * 10 + q.v; } } n.a = null; n.b = null;
		console.log(s, l.length);`,
	'122 1'],
	['self-dict', `interface D { [k: string]: D } const d: D = { a: {}, b: { c: {} } }; d['self'] = d; let n: i32 = 0; for (const k in d) { for (const q in d[k]) { n += q.length; } }
		d['self'] = {}; console.log(n, Object.keys(d).length);`,
	'7 3'],
	['self-dict-record', `interface D { v: i32; to: { [k: string]: D } } const mk = (v: i32): D => ({ v, to: {} }); const a = mk(1), b = mk(2); a.to['b'] = b; b.to['a'] = a; b.to['b'] = b;
		let s: i32 = 0, at = a; for (const k of ['b', 'b', 'a', 'b']) { at = at.to[k]; s = s * 10 + at.v; at.v++; } console.log(s); delete a.to['b']; delete b.to['a'];
		delete b.to['b'];`,
	'2314'],
	['class-self-key', `class N { left: N | null = null; right: N | null = null; constructor(public v: i32) {} get(side: 'left' | 'right'): N | null { return this[side]; } put(side: 'left' | 'right', n: N): void { this[side] = n; } }
		const r = new N(5);
		const add = (v: i32): void => { let at = r; while (true) { const side = v < at.v ? 'left' : 'right', next = at.get(side); if (!next) { at.put(side, new N(v)); return; } at = next; } };
		for (const v of [3, 8, 1, 4, 9]) add(v); const walk = (n: N | null): string => n ? walk(n.left) + n.v + walk(n.right) : ''; console.log(walk(r));`,
	'134589'],
	['tuple-self', `type T = [i32, T | null]; const list = (n: i32): T | null => n ? [n, list(n - 1)] : null; let s = '', at = list(4); while (at) { s += at[0]; at[0] = 0; at = at[1]; }
		console.log(s);`,
	'4321'],
	['map-of-self', `interface N { v: i32; to: Map<string, N> } const a: N = { v: 1, to: new Map() }; a.to.set('x', a); a.to.set('y', { v: 5, to: new Map([['z', a]]) }); let s: i32 = 0;
		for (const [k, n] of a.to) { s = s * 10 + n.v; for (const m of n.to.values()) { s = s * 10 + m.v; m.v++; } } a.to.clear(); console.log(s, a.v);`,
	'11562 3'],
]));

test('dictionaries in classes, lists and other dictionaries behave as before', t => compareAll(t, [
	['dict-in-class', `interface P { x: i32; hits: i32 }
		class Store { #d: Record<string, P> = {}; all: Record<string, i32> = {}; get(k: string): P { if (!(k in this.#d)) this.#d[k] = { x: k.length, hits: 0 }; const p = this.#d[k]; p.hits++; this.all[k] = p.hits; return p; } }
		const st = new Store(); st.get('a'); st.get('bcd').x += 5; st.get('a'); console.log(st.get('bcd').x, st.get('a').hits, JSON.stringify(st.all));`,
	'8 3 {"a":3,"bcd":2}'],
	['dict-nested', `interface P { x: i32 } const d: Record<string, Record<string, P>> = { a: { b: { x: 1 } } }; d['c'] = { e: { x: 2 } }; d['a']['f'] = d.c.e; let s: i32 = 0;
		for (const k in d) for (const j in d[k]) { d[k][j].x += 1; s = s * 10 + d[k][j].x; } console.log(s, d.c.e.x);`,
	'234 4'],
	['dict-same-site', `interface P { x: i32; y: i32 } const d: Record<string, i32> = {}; d['x'] = 1; const p: P = { x: 1, y: 2 }; const e: Record<string, i32> = { x: 5, y: 6 };
		e['z' + p.x] = 7; let s: i32 = 0; for (const k in e) s += e[k]; for (let i: i32 = 0; i < 2; i++) { p.x++; s += p.x; } console.log(s, d.x, p.y);`,
	'23 1 2'],
	['dict-tuple-dynamic', `interface P { x: i32; v: i32 | null } const t: [P, P] = [{ x: 1, v: 1 }, { x: 2, v: 2 }]; for (let i: i32 = 0; i < 2; i++) { t[i].x += i; t[i].v = null; }
		console.log(t[0].x, t[1].x, t[0].v ?? t[1].v ?? 9); const l: [P, P][] = [t]; for (const u of l) for (let i: i32 = 0; i < 2; i++) { u[i] = { x: u[i].x * 10, v: 3 }; }
		console.log(t[1].x, t[0].v);`,
	'1 3 9', '30 3'],
	['dict-number-keys', `interface P { x: i32; v: i32 | null } const d: Record<i32, P> = {}; for (let i: i32 = 5; i > 0; i--) d[i * 7] = { x: i, v: i }; let s: i32 = 0;
		for (const k in d) { s = s * 10 + k.length; } d[14].v = null; s += d[14].x; console.log(s, d[7].x, d[14].v === null, Object.keys(d).join());`,
	'12224 1 true 7,14,21,28,35'],
	['dict-assert', `interface P { x: i32 } const d: Record<string, P> = { a: { x: 1 } }; d.b = { x: 4 }; let s: i32 = 0;
		for (let i: i32 = 0; i < 3; i++) { d.a.x += i; s += d.a!.x + d['b']!.x + (d.a).x; const { a, b } = d; a.x++; s += b.x; } console.log(s, d.a.x);`,
	'44 7'],
	['dict-optional-chain', `interface P { x: i32; n?: P } const d: Record<string, P | undefined> = { a: { x: 1, n: { x: 6 } } }; let s: i32 = 0;
		for (const k of ['a', 'b']) { s += d[k]?.x ?? 10; s += d[k]?.n?.x ?? 100; const p = d[k]; if (p) p.x = 50; } s += d.a?.x ?? 1000; s += d.q?.x ?? 2000; console.log(s);`,
	'2167'],
	['dict-index-signature', `interface P { x: i32; v: i32 | null } interface D { [key: string]: P } const d: D = { a: { x: 1, v: 2 } }; d['b'] = { v: 3, x: 5 }; const e = d;
		for (const k in e) e[k].v = null; console.log(d.a.x + d['b'].x, d.a.v === null);`,
	'6 true'],
	['dict-index-and-field', `interface D { [key: string]: i32 | string; name: string } const d: D = { name: 'q', a: 5 }; d['b'] = 'text'; const v = d['a'];
		console.log(d.name, typeof v === 'string' ? 0 : v + 1, Object.keys(d).join()); d.name += '!'; console.log(d.name, d['name']);`,
	'q 6 name,a,b', 'q! q!'],
	['mapped-optional', `interface P { x: i32; v: i32 | null } const d: { [K in 'a' | 'b']?: P } = { a: { x: 1, v: 1 } }; d.b = { x: 3, v: 3 }; if (d.a) { d.a.v = null; d.a.x += 4; }
		console.log(d.a?.x ?? 0, d.b?.v ?? 9, d.a?.v ?? 8);`,
	'5 3 8'],
	['dict-returned', `interface P { x: i32; v: i32 | null }
		const make = (n: i32): Record<string, P> => { const d: Record<string, P> = {}; for (let i: i32 = 0; i < n; i++) d['p' + i] = { x: i, v: i }; return d; };
		const all: Record<string, P>[] = [make(2), make(3)]; let s: i32 = 0; for (const d of all) for (const k in d) { d[k].v = null; s += d[k].x; }
		console.log(s, all[1]['p2'].v === null);`,
	'4 true'],
	['dict-generic', `class Table<T> { rows: Record<string, T> = {}; put(k: string, v: T): T { this.rows[k] = v; return v; } each(f: (v: T, k: string) => void): void { for (const k in this.rows) f(this.rows[k], k); } }
		interface P { x: i32; v: i32 | null } const a = new Table<P>(), b = new Table<string>(); a.put('q', { x: 1, v: 2 }).x += 4; b.put('w', 'text');
		a.each((p, k) => { p.v = null; console.log(k, p.x); }); b.each(t => { console.log(t.length); }); console.log(a.rows['q'].v === null);`,
	'q 5', '4', 'true'],
	['dict-async', `interface P { x: i32; v: i32 | null } const d: Record<string, P> = {};
		const load = async (k: string): Promise<P> => { if (k in d) return d[k]; await Promise.resolve(); d[k] = { x: k.length, v: 1 }; return d[k]; };
		const run = async (): Promise<void> => { const a = await load('ab'); a.v = null; const b = await load('ab'); b.x += 3; console.log(a.x, b.v === null, a === b); };
		void run();`,
	'5 true true'],
]));

test('a Promise keeps the direct fields of the record that it delivers', () => {
	const later = (body, count) => direct(`const load = async (n: i32): Promise<P> => ({ x: n, y: n }); const run = async (): Promise<void> => { ${body} console.log(s); }; void run();`, count);
	later('const p = await Promise.resolve<P>({ x: 1, y: 2 }); s += p.x; p.x = p.y;');
	later('const p = await new Promise<P>(resolve => { resolve({ x: 1, y: 2 }); }); s += p.x; p.x = p.y;');
	// The callback of map sets the length of its result.
	later('const l = await Promise.all([1, 2].map(n => load(n))); for (const p of l) { s += p.x; p.x = p.y; }', 1);
	later('const p = await Promise.race([load(1), load(2)]); s += p.x; p.x = p.y;');
	later('const n = await load(1).then(p => { p.x++; return p; }).catch(() => ({ x: 0, y: 0 })).finally(() => { s++; }); s += n.x * n.y;');
});

test('records that a Promise delivers behave as before', t => compareAll(t, [
	['resolve-record', `interface P { x: i32; v: i32 | null }
		const f = async (n: i32): Promise<i32> => { const p = await Promise.resolve<P>({ x: n, v: n }); p.x += 2; p.v = null; return p.x + (p.v ?? 100); };
		const run = async (): Promise<void> => { const q: P = { x: 5, v: 6 }; const r = await Promise.resolve(q); r.v = null; console.log(await f(3), q.v === null, r === q); };
		void run();`],
	['new-promise', `interface P { x: i32; v: i32 | null } const make = (n: i32): Promise<P> => new Promise<P>(resolve => { const p: P = { x: n, v: n }; resolve(p); p.x++; });
		const run = async (): Promise<void> => { const p = await make(4); p.v = null; console.log(p.x, p.v ?? 'none'); const l = [await make(1), await make(2)]; let s: i32 = 0; for (const q of l) s += q.x * (q.v ?? 0); console.log(s); };
		void run();`],
	['resolver-kept', `interface P { x: i32; v: i32 | null } const waiting: ((p: P) => void)[] = []; const next = (): Promise<P> => new Promise<P>(resolve => { waiting.push(resolve); });
		const run = async (): Promise<void> => { const p = await next(); p.v = null; p.x++; console.log(p.x, p.v === null); }; void run(); void run();
		const q: P = { x: 1, v: 1 }; for (const w of waiting) w(q); waiting.length = 0;
		const chk = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); console.log(q.x, q.v ?? 'none'); }; void chk();`],
	['resolver-or-own', `interface P { x: i32; v: i32 | null } let give: (p: P) => void = p => { p.x = 100; }; const a: P = { x: 1, v: 1 }; give(a);
		const w = new Promise<P>(resolve => { give = resolve; });
		const run = async (): Promise<void> => { const p = await w; p.v = null; console.log(p.x, a.x, a.v === null, p === a); }; void run(); give(a); a.x++;`],
	['reject-record', `interface P { x: i32; v: i32 | null }
		const f = (n: i32): Promise<P> => new Promise<P>((resolve, reject) => { if (n > 2) reject(new Error('big')); else resolve({ x: n, v: 1 }); });
		const run = async (): Promise<void> => { for (const n of [1, 5]) try { const p = await f(n); p.v = null; console.log(p.x, p.v === null); } catch (e) { console.log(e.message); } };
		void run();`],
	['all-list', `interface P { x: i32; v: i32 | null } const f = async (n: i32): Promise<P> => ({ x: n, v: n });
		const run = async (): Promise<void> => { const l = await Promise.all([1, 2, 3].map(n => f(n))); let s: i32 = 0; for (const p of l) { s += p.x; p.v = null; } for (const p of l) s += p.v ?? 10; l.push({ x: 9, v: null }); l[0].x = 50; console.log(s, l.length, l.map(p => p.x).join()); };
		void run();`],
	['all-tuple', `interface P { x: i32; v: i32 | null } interface Q { t: string } const f = async (n: i32): Promise<P> => ({ x: n, v: n }), g = async (): Promise<Q> => ({ t: 'q' });
		const run = async (): Promise<void> => { const [a, b, c] = await Promise.all([f(1), g(), Promise.resolve(5)]); a.v = null; b.t += '!'; console.log(a.x + c, a.v === null, b.t); const r = await Promise.all([f(2), f(3)]); r[0].x += r[1].x; console.log(r[0].x, r.length); };
		void run();`],
	['all-numbers', `const f = async (n: i32): Promise<i32> => n * 2;
		const run = async (): Promise<void> => { const l = await Promise.all([1, 2, 3].map(n => f(n))); let s: i32 = 0; for (const v of l) s += v; l.push(4); console.log(s, l.map(v => v + 1).join(), l.length); };
		void run();`],
	['all-lists', `interface P { x: i32 } const f = async (n: i32): Promise<P[]> => [{ x: n }, { x: n + 1 }], h = async (n: i32): Promise<i32[]> => [n, n];
		const run = async (): Promise<void> => { const l = await Promise.all([f(1), f(5)]); let s: i32 = 0; for (const r of l) for (const p of r) { s += p.x; p.x = 0; } console.log(s, l[1][1].x); const m = await Promise.all([h(3), h(4)]); m[0].push(7); console.log(m.map(r => r.join('+')).join()); };
		void run();`],
	['all-settled', `interface P { x: i32; v: i32 | null } const f = async (n: i32): Promise<P> => ({ x: n, v: 1 });
		const run = async (): Promise<void> => { const l = await Promise.allSettled([f(1), f(2)]); let s: i32 = 0; for (const r of l) if (r.status === 'fulfilled') { r.value.v = null; s += r.value.x; } console.log(s, l.length); };
		void run();`],
], ['5 none', '2 true', '3 true', '101 101 true true', '1 true', '3 none', 'big', '36 4 50,2,3,9', '6 true q!',
	'12 3,5,7,5 4', '14 0', '3 2', '105 true true', '8', '5 2', '3+3+7,4+4']));

test('records behind the handlers of a Promise behave as before', t => compareAll(t, [
	['then-chain', `interface P { x: i32; v: i32 | null } const f = async (n: i32): Promise<P> => ({ x: n, v: 1 });
		f(3).then(p => { p.v = null; p.x++; return p; }).then(p => ({ a: p, n: p.x })).then(r => { r.a.x += r.n; console.log(r.a.x, r.a.v === null); }).finally(() => { console.log('end'); });`],
	['then-returns-promise', `interface P { x: i32; v: i32 | null } const f = async (n: i32): Promise<P> => ({ x: n, v: 1 }); const r = f(1).then(p => f(p.x + 1));
		const run = async (): Promise<void> => { const p = await r; p.v = null; console.log(p.x, (await r).v === null); const q = await r.then(null); q.x = 7; console.log(p.x); };
		void run();`],
	['then-optional-handler', `interface P { x: i32; v: i32 | null } const f = async (n: i32): Promise<P> => ({ x: n, v: 1 });
		const pick = (b: boolean): ((p: P) => P) | undefined => b ? p => ({ x: p.x * 10, v: 5 }) : undefined;
		const run = async (): Promise<void> => { for (const b of [true, false]) { const p = await f(2).then(pick(b)); p.v = null; console.log(p.x, p.v === null); } };
		void run();`],
	['catch-record', `interface P { x: i32; v: i32 | null } const f = async (n: i32): Promise<P> => { if (n > 1) throw new Error('n' + n); return { x: n, v: 1 }; };
		const run = async (): Promise<void> => { for (const n of [1, 2]) { const p = await f(n).catch(e => ({ x: e.message.length, v: null } as P)); p.v = 3; console.log(p.x, p.v); const q = await f(n).then(p => p, () => ({ x: 9, v: 9 })); q.v = null; console.log(q.x, q.v === null); } };
		void run();`],
	['finally-record', `interface P { x: i32; v: i32 | null } const l: P[] = [];
		const run = async (): Promise<void> => { const p = await Promise.resolve<P>({ x: 1, v: 2 }).finally(() => { l.push({ x: 7, v: 7 }); }); l.push(p); for (const q of l) q.v = null; console.log(l.map(q => q.x).join(), p.v === null); };
		void run();`],
	['promise-in-containers', `interface P { x: i32; v: i32 | null } const m = new Map<string, Promise<P>>(); m.set('a', Promise.resolve<P>({ x: 1, v: 1 }));
		m.set('b', new Promise<P>(r => { r({ x: 2, v: 2 }); }));
		const run = async (): Promise<void> => { let s: i32 = 0; for (const [k, p] of m) { const q = await p; q.x += k.length; q.v = null; s += q.x; } const all = await Promise.all([...m.values()]); for (const q of all) s += q.x * 10 + (q.v ?? 100); console.log(s); };
		void run();`],
	['promise-class', `class A { x: i32 = 1; inc(): void { this.x++; } } class B extends A { override inc(): void { this.x += 10; } }
		const f = (b: boolean): Promise<A> => new Promise<A>(r => { r(b ? new B() : new A()); });
		const run = async (): Promise<void> => { for (const b of [true, false]) { const a = await f(b); a.inc(); console.log(a.x, a instanceof B); } const l = await Promise.all([f(true), f(false)]); for (const a of l) a.inc(); console.log(l.map(a => a.x).join()); };
		void run();`],
	['promise', { main: `import { load, both } from './lib.js'; interface P { x: f64; v: f64 | null }
		const run = async (): Promise<void> => { const p: P = await load(3); p.v = null; p.x += 0.5; const l = await both([load(1), load(2)]); for (const q of l) { q.v = null; q.x++; } console.log(p.x, p.v === null, l.map(q => q.x).join()); };
		void run();`,
		lib: `/** @param {number} n @returns {Promise<{ x: number, v: number | null }>} */
			export function load(n) { return new Promise(resolve => { resolve({ x: n, v: 1 }); }); }
			/** @param {Promise<{ x: number, v: number | null }>[]} l */
			export function both(l) { return Promise.all(l).then(r => { for (const p of r) p.x *= 2; return r; }); }` }],
	['resolve-twice', `interface P { x: i32; v: i32 | null }
		const run = async (): Promise<void> => { const p = await new Promise<P>(r => { r({ x: 1, v: 1 }); r({ x: 2, v: null }); }); console.log(p.x, p.v); const f = new Promise<void>(r => { r(); }); await f; const o = await new Promise<P | null>(r => { r(null); }); console.log(o === null, o?.x ?? 7); };
		void run();`],
	['executor-named', `interface P { x: i32; v: i32 | null } function start(resolve: (p: P) => void, reject: (e: Error) => void): void { resolve({ x: 6, v: 6 }); }
		const run = async (): Promise<void> => { const p = await new Promise<P>(start); p.v = null; console.log(p.x, p.v === null); start(q => { q.v = null; console.log(q.x); }, () => {}); };
		void run();`],
	['race-now', `interface P { x: i32; v: i32 | null }
		const f = (n: i32): Promise<P> => new Promise<P>((resolve, reject) => { if (n) resolve({ x: n, v: 1 }); else reject(new Error('none')); });
		const run = async (): Promise<void> => { const p = await Promise.race([f(1), f(2)]); p.v = null; const q = await Promise.any([f(0), f(3)]); q.x += p.x; console.log(p.x, p.v === null, q.x, q.v); };
		void run();`],
	['resolve-later', `interface P { x: i32; v: i32 | null } const later = (p: P): Promise<P> => new Promise(resolve => { void Promise.resolve().then(() => { p.x *= 2; resolve(p); }); });
		const run = async (): Promise<void> => { const a: P = { x: 3, v: 1 }; const b = await later(a); b.v = null; console.log(a.x, a.v === null); }; void run();`],
], ['11 true', '1 1', '6 true', '6', '20 true', '1 3', '2 false', '6 true', '8 true', 'true 7', 'end', '2 true', '1 true', '7,1 true', '255', '11,2',
	'3.5 true 3,5', '1 true 4 1', '2 true', '2 3', '7', '9 true']));
