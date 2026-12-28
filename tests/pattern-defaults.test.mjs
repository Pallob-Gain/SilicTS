// SilicTS programs whose object and list patterns have defaults, and records that a script shares with them. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';
import { compareTyped } from './typed-executors.mjs';

// n selects the record or the default.
const programs = [
	['two-arms', `
		const f = (n: i32) => { const { o = { x: 7 } } = n > 3 ? { o: { x: 0.5 } } : n > 1 ? { o: { x: 3 } } : {}; return o.x / 2; };
		console.log(f(5), f(2), f(1));
	`, '0.25 1.5 3.5'],
	['number-arms', `
		const w: i64 = 5000000000;
		const f = (n: i32) => { const { a = 7, b = { c: 7 } } = n > 3 ? { a: 7, b: { c: w } } : n > 1 ? { a: w, b: { c: 7 } } : {}; return a * 2 + ':' + b.c; };
		console.log(f(5), f(2), f(1));
	`, '14:5000000000 10000000000:7 14:7'],
	['small-type', `
		const w: u8 = 200;
		const f = (n: i32) => { const { o = { x: 7 } } = n > 3 ? { o: { x: w } } : {}; return o.x + 100; };
		console.log(f(5), f(1));
	`, '300 107'],
	['list-default', `
		const f = (n: i32) => { const [{ c = 1 } = { c: 9 }] = n > 3 ? [{ c: 0.75 }] : []; return c; };
		console.log(f(5), f(1));
	`, '0.75 9'],
	['nested-default', `
		const w: i64 = 5000000000;
		const f = (n: i32) => { const { a: { b: { c = 7 } } = { b: { c: 9 } } } = n > 3 ? { a: { b: { c: w } } } : {}; return c * 2; };
		console.log(f(5), f(1));
	`, '10000000000 18'],
	['variable-default', `
		const w: f64 = 1.5;
		const f = (n: i32) => { const [{ a = w } = { a: 0.5 }] = n > 3 ? [{ a: 0.5 }] : n > 1 ? [{}] : []; return a; };
		console.log(f(5), f(2), f(1));
	`, '0.5 1.5 0.5'],
	['optional-field', `
		const mk = (n: i32) => n > 3 ? { a: 7 } : {};
		const f = (n: i32) => { const { a = 5 } = mk(n); return a * 2; };
		console.log(f(5), f(1));
	`, '14 10'],
	['later-list', `
		const f = (n: i32) => { const { o = { x: 7 } } = n > 3 ? { o: { x: 0.5 } } : {}; return [o, { x: 3 }].map(r => r.x / 2).join(); };
		console.log(f(5), f(1));
	`, '0.25,1.5 3.5,1.5'],
	['later-choice', `
		const f = (n: i32) => { const { o = { x: 7 } } = n > 3 ? { o: { x: 0.5 } } : {}; const q = n > 9 ? { x: 3 } : o; let r = q; r = { x: q.x + 0.25 }; return r.x; };
		console.log(f(5), f(1), f(10));
	`, '0.75 7.25 3.25'],
	['two-fields', `
		const f = (n: i32) => { const { o = { x: 7 }, p = { x: 0.5 } } = n > 3 ? { o: { x: 0.5 } } : { p: { x: 3 } }; return o.x / 2 + ':' + p.x / 2; };
		console.log(f(5), f(1));
	`, '0.25:0.25 3.5:1.5'],
	['other-defaults', `
		const f = (n: i32) => { const { o = { x: 7 }, s = 'a', l = [1, 2], b = true, t = 0.5 } = n > 3 ? { o: { x: 0.5 } } : {}; return [o.x / 2, s, l[1]! + 1, b, t].join(); };
		console.log(f(5), f(1));
	`, '0.25,a,3,true,0.5 3.5,a,3,true,0.5'],
	['generic-place', `
		const n: i32 = 5;
		const second = <T>(list: T[]): T => list[1]!;
		const r: { x: f64 } = second([{ x: n }, { x: 7 }]);
		console.log(r.x / 2);
	`, '3.5'],
	['short-parameter', `
		const f = (x: 1 | 5) => { const l = [{ x }].concat([{ x }, { x: 1 }]); return l.map(r => r.x / 2.0).join(); };
		console.log(f(5));
	`, '2.5,2.5,0.5'],
	['short-nested', `
		const f = (x: 0.5 | 1.5, y: 1 | 5 | null) => { const l = [{ k: { x }, y }].concat(x > 1 ? [{ k: { x }, y }] : []); return l.map(r => r.k.x / 2 + ':' + r.y).join(); };
		console.log(f(0.5, 5), f(1.5, null));
	`, '0.25:5 0.75:null,0.75:null'],
	['list-and-record', `
		const f = (n: i32) => { const { o = { x: 7 }, l = [1, 2] } = n > 3 ? { o: { x: 0.5 } } : {}; return o.x / 2 + ':' + l[1]!; };
		console.log(f(5), f(1));
	`, '0.25:2 3.5:2'],
	['other-record', `
		const f = (n: i32) => { const { o = { x: 7 }, k = { y: 1 } } = n > 3 ? { o: { x: 0.5 } } : {}; return o.x / 2 + ':' + k.y; };
		console.log(f(5), f(1));
	`, '0.25:1 3.5:1'],
	['record-list', `
		const f = (n: i32) => { const { o = { x: 7 }, l = [{ y: 1 }] } = n > 3 ? { o: { x: 0.5 } } : {}; return o.x / 2 + ':' + l[0]!.y; };
		console.log(f(5), f(1));
	`, '0.25:1 3.5:1'],
	['ints', `
		const f = (n: i32) => { const { o = 7, l = [1, 2] } = n > 3 ? { o: 5 } : {}; return o + ':' + l[1]!; };
		console.log(f(5), f(1));
	`, '5:2 7:2'],
	['only-list', `
		const f = (n: i32) => { const { o = 'a', l = [1, 2] } = n > 3 ? { o: 'b' } : {}; return o + ':' + l[1]!; };
		console.log(f(5), f(1));
	`, 'b:2 a:2'],
	['record-default', `
		const f = (n: i32) => { const { o = 7, k = { y: 1 } } = n > 3 ? { o: 0.5 } : {}; return o / 2 + ':' + k.y; };
		console.log(f(5), f(1));
	`, '0.25:1 3.5:1'],
	['text-beside-number', `
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; return o + ':' + k; };
		console.log(f(5), f(1));
	`, 'b:0.5 a:0.5'],
	['text-beside-record', `
		const f = (n: i32) => { const { o = 'a', k = { x: 7 } } = n > 3 ? { o: 'b' } : {}; return o + ':' + k.x; };
		console.log(f(5), f(1));
	`, 'b:7 a:7'],
	['text-beside-given-record', `
		const f = (n: i32) => { const { o = 'a', k = { x: 7 } } = n > 3 ? { o: 'b', k: { x: 0.5 } } : {}; return o + ':' + k.x; };
		console.log(f(5), f(1));
	`, 'b:0.5 a:7'],
	['later-write', `
		const f = (n: i32) => { let { o = 'a', k = 7 } = n > 3 ? { o: 'b', k: 0.5 } : {}; o = 'c'; k = 0.25; return o + ':' + k; };
		console.log(f(5), f(1));
	`, 'c:0.25 c:0.25'],
	['text-list', `
		const f = (n: i32) => { const [o = 'a', k = 7] = n > 3 ? ['b', 0.5] : []; return o + ':' + k; };
		console.log(f(5), f(1));
	`, 'b:0.5 a:7'],
	['enum-used', `
		enum M { A, B } const g = (m: M) => M[m];
		const f = (n: i32) => { const { o = M.A, k = { x: 7 } } = n > 3 ? { o: M.B } : {}; return g(o) + ':' + k.x; };
		console.log(f(5), f(1));
	`, 'B:7 A:7'],
	['boolean', `
		const f = (n: i32) => { const { o = false, k = 0.5 } = n > 3 ? { o: true } : {}; return o + ':' + k; };
		console.log(f(5), f(1));
	`, 'true:0.5 false:0.5'],
	['fixed-text-used', `
		type K = 'a' | 'b';
		const g = (k: K) => k + '!';
		const f = (n: i32, w: K) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: w } : {}; return g(o) + ':' + k; };
		console.log(f(5, 'b'), f(1, 'b'));
	`, 'b!:0.5 a!:0.5'],
	['three-arms', `
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : n > 2 ? { o: 'c', k: 7 } : {}; return o + ':' + k; };
		console.log(f(5), f(3), f(1));
	`, 'b:0.5 c:7 a:0.5'],
	['number-beside-number', `
		const f = (n: i32) => { const { a = 7, b = 0.5 } = n > 3 ? { a: 0.25 } : { b: 3 }; return a * 2 + ':' + b / 2; };
		console.log(f(5), f(1));
	`, '0.5:0.25 14:1.5'],
	['let-text', `
		const f = (n: i32) => { let { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; o = o + 'c'; k = 0.25; return o + ':' + k; };
		console.log(f(5), f(1));
	`, 'bc:0.25 ac:0.25'],
	['missing-text-used', `
		type K = 'a' | 'b';
		const g = (k: K) => k + '!';
		const f = (n: i32) => { const { o = 'a', k = { x: 7 } } = n > 3 ? { k: { x: 0.5 } } : {}; return g(o) + ':' + k.x; };
		console.log(f(5), f(1));
	`, 'a!:0.5 a!:7'],
	['list-of-texts', `
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; const l = [o]; l.push('z'); return l.join() + k; };
		console.log(f(5), f(1));
	`, 'b,z0.5 a,z0.5'],
	['null-text', `
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: null } : {}; return (o ?? 'none') + k; };
		console.log(f(5), f(1));
	`, 'none0.5 a0.5'],
	['c-two-records', `
		const w: i64 = 5000000000;
		const f = (n: i32) => { const { s = 'a', a = 7, b = { c: 7 } } = n > 3 ? { s: 'b', a: 7, b: { c: w } } : n > 1 ? { a: w, b: { c: 7 } } : {}; return s + a * 2 + ':' + b.c; };
		console.log(f(5), f(2), f(1));
	`, 'b14:5000000000 a10000000000:7 a14:7'],
	['d-list', `
		const f = (n: i32) => { const [{ s = 'a', c = 1 } = { c: 9 }] = n > 3 ? [{ s: 'b', c: 0.75 }] : []; return s + c; };
		console.log(f(5), f(1));
	`, 'b0.75 a9'],
	['e-nested', `
		const w: i64 = 5000000000;
		const f = (n: i32) => { const { a: { s = 'a', b: { c = 7 } } = { b: { c: 9 } } } = n > 3 ? { a: { s: 'b', b: { c: w } } } : {}; return s + c * 2; };
		console.log(f(5), f(1));
	`, 'b10000000000 a18'],
	['i-text-list', `
		const f = (n: i32) => { const { s = 'a', o = { x: 7 }, l = [1, 2] } = n > 3 ? { s: 'b', o: { x: 0.5 } } : {}; return s + o.x / 2 + ':' + l[1]!; };
		console.log(f(5), f(1));
	`, 'b0.25:2 a3.5:2'],
	['j-boolean-two-arms', `
		const f = (n: i32) => { const { s = false, o = { x: 7 } } = n > 3 ? { s: true, o: { x: 0.5 } } : n > 1 ? { o: { x: 3 } } : {}; return s + ':' + o.x / 2; };
		console.log(f(5), f(2), f(1));
	`, 'true:0.25 false:1.5 false:3.5'],
	['l-loop', `
		for (const n of [5, 2, 1]) { const { s = 'a', o = { x: 7 } } = n > 3 ? { s: 'b', o: { x: 0.5 } } : {}; console.log(s, o.x / 2); }
	`, 'b 0.25', 'a 3.5', 'a 3.5'],
	['table', `
		const T = { a: 1, b: 2 };
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; return T[o] + ':' + k; };
		console.log(f(5), f(1));
	`, '2:0.5 1:0.5'],
	['alias', `
		type K = 'a' | 'b';
		const g = (k: K) => k + '!';
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; const t = o; return g(t) + ':' + k; };
		console.log(f(5), f(1));
	`, 'b!:0.5 a!:0.5'],
	['later-variable', `
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; let p = o; p = 'z'; return p + o + k; };
		console.log(f(5), f(1));
	`, 'zb0.5 za0.5'],
	['shorthand', `
		type K = 'a' | 'b';
		const g = (r: { o: K }) => r.o + '!';
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; return g({ o }) + ':' + k; };
		console.log(f(5), f(1));
	`, 'b!:0.5 a!:0.5'],
	['exhaustive', `
		const f = (n: i32): string => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; switch (o) { case 'a': return 'x' + k; case 'b': return 'y' + k; } };
		console.log(f(5), f(1));
	`, 'y0.5 x0.5'],
	['enum-list', `
		enum M { A, B } const f = (n: i32) => { const { o = M.A, k = 0.5 } = n > 3 ? { o: M.B } : {}; const l = [o]; l.push(M.A); return l.join() + k; };
		console.log(f(5), f(1));
	`, '1,00.5 0,00.5'],
	['choice', `
		type K = 'a' | 'b';
		const g = (k: K) => k + '!';
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; return g(n > 9 ? 'b' : o) + ':' + k; };
		console.log(f(5), f(1));
	`, 'b!:0.5 a!:0.5'],
	['result', `
		type K = 'a' | 'b';
		const g = (k: K) => k + '!';
		const f = (n: i32): K => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; console.log(k); return o; };
		console.log(g(f(5)), g(f(1)));
	`, '0.5', '0.5', 'b! a!'],
	['in-a-loop', `
		for (const n of [5, 1]) { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; const l = [o]; l.push('z'); console.log(l.join() + k); }
	`, 'b,z0.5', 'a,z0.5'],
	['number-null', `
		const f = (n: i32) => { const { k = 0.5, o = { x: 7 } } = n > 3 ? { k: null, o: { x: 0.5 } } : {}; return k + ':' + o.x; };
		console.log(f(5), f(1));
	`, 'null:0.5 0.5:7'],
	['record-null', `
		const f = (n: i32) => { const { o = { x: 7 }, k = 0.5 } = n > 3 ? { o: null } : {}; return (o?.x ?? 1) + ':' + k; };
		console.log(f(5), f(1));
	`, '1:0.5 7:0.5'],
	['more-fields-given', `
		const f = (n: i32) => { const { o = { x: 7 }, k = 0.5 } = n > 3 ? { o: { x: 0.5, y: 2 } } : {}; return o.x + ':' + k; };
		console.log(f(5), f(1));
	`, '0.5:0.5 7:0.5'],
	['more-fields-default', `
		const f = (n: i32) => { const { o = { x: 7, y: 2 }, k = 0.5 } = n > 3 ? { o: { x: 0.5 } } : {}; return o.x + ':' + k; };
		console.log(f(5), f(1));
	`, '0.5:0.5 7:0.5'],
	['list-null', `
		const f = (n: i32) => { const { l = [1, 2], k = 0.5 } = n > 3 ? { l: null } : {}; return (l?.length ?? 0) + ':' + k; };
		console.log(f(5), f(1));
	`, '0:0.5 2:0.5'],
	['other-kind', `
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 5 } : {}; return o + ':' + k; };
		console.log(f(5), f(1));
	`, '5:0.5 a:0.5'],
	['empty-list', `
		const f = (n: i32) => { const { l = [], k = { x: 7 } } = n > 3 ? { l: [1, 2], k: { x: 0.5 } } : {}; return l.length + ':' + k.x; };
		console.log(f(5), f(1));
	`, '2:0.5 0:7'],
	['id-given-to-K', `
		type K = 'a' | 'b';
		const id = <T>(v: T): T => v;
		const g = (k: K) => k + '!';
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; return g(id(o)) + k; };
		console.log(f(5), f(1));
	`, 'b!0.5 a!0.5'],
	['text-list-default', `
		const f = (n: i32) => { const { l = ['a'], k = { x: 7 } } = n > 3 ? { l: ['b', 'c'], k: { x: 0.5 } } : {}; l.push('z'); return l.join() + ':' + k.x; };
		console.log(f(5), f(1));
	`, 'b,c,z:0.5 a,z:7'],
	['map-default', `
		const f = (n: i32) => { const { m = new Map([['a', 1]]), k = { x: 7 } } = n > 3 ? { k: { x: 0.5 } } : {}; return m.size + ':' + k.x; };
		console.log(f(5), f(1));
	`, '1:0.5 1:7'],
	// An interface, a class or a written type names the numbers of the existing record.
	['named-alias-two-arms', `
		type R = { m: f32, k: i64 };
		const w: R = { m: 0.5, k: 5000000000 };
		const f = (n: i32) => { const { m = 5, k = 7 } = n > 3 ? w : n > 1 ? { m: 3 } : { k: 2 }; return m / 2 + ':' + k * 2; };
		console.log(f(5), f(2), f(1));
	`, '0.25:10000000000 1.5:14 2.5:4'],
	['named-interface-two-arms', `
		interface R { m: f32, k: i64 } const w: R = { m: 0.5, k: 5000000000 };
		const f = (n: i32) => { const { m = 5, k = 7 } = n > 3 ? w : n > 1 ? { m: 3 } : { k: 2 }; return m / 2 + ':' + k * 2; };
		console.log(f(5), f(2), f(1));
	`, '0.25:10000000000 1.5:14 2.5:4'],
	['named-null-field', `
		interface R { m: f32 | null } const w: R = { m: null };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return m === null ? 'none' : '' + m / 2; };
		console.log(f(5), f(1));
	`, 'none 2.5'],
	['named-optional-field', `
		interface R { m?: f32, s: string } const w: R = { s: 'b' };
		const f = (n: i32) => { const { m = 5, s = 'a' } = n > 3 ? w : { m: 3 }; return m / 2 + s; };
		console.log(f(5), f(1));
	`, '2.5b 1.5a'],
	['named-text-union', `
		interface R { m: f32, s: 'a' | 'b' } const w: R = { m: 0.5, s: 'b' };
		const g = (s: 'a' | 'b') => s + '!';
		const f = (n: i32) => { const { m = 5, s = 'a' } = n > 3 ? w : {}; return m / 2 + g(s); };
		console.log(f(5), f(1));
	`, '0.25b! 2.5a!'],
	['named-text-and-other', `
		interface R { m: f32, s: 'a' | 'b' } const w: R = { m: 0.5, s: 'b' };
		const f = (n: i32) => { const { m = 5, s = 'c' } = n > 3 ? w : {}; return m / 2 + s; };
		console.log(f(5), f(1));
	`, '0.25b 2.5c'],
	['named-nested-deep', `
		interface I { m: f32, l: i64[] } interface R { r: I } const w: R = { r: { m: 0.5, l: [5000000000] } };
		const f = (n: i32) => { const { r: { m = 5, l = [7] } = { m: 3, l: [4] } } = n > 3 ? w : {}; return m / 2 + ':' + l[0]! * 2; };
		console.log(f(5), f(1));
	`, '0.25:10000000000 1.5:8'],
	['named-nested-new', `
		interface I { m: f32 } interface R { r: I, k: i32 } const w: R = { r: { m: 0.5 }, k: 1 };
		const f = (n: i32) => { const { r = { m: 5 }, k = 2 } = n > 3 ? w : n > 1 ? { r: { m: 3 } } : {}; return r.m / 2 + ':' + k; };
		console.log(f(5), f(2), f(1));
	`, '0.25:1 1.5:2 2.5:2'],
	['named-class-with-method', `
		class R { m: f32 = 0.5; twice(): f32 { return this.m * 2; } } const f = (n: i32) => { const { m = 5 } = n > 3 ? new R() : n > 1 ? { m: 3 } : {}; return m / 2; };
		console.log(f(5), f(2), f(1));
	`, '0.25 1.5 2.5'],
	['named-generic-name', `
		interface R<T> { m: T } const w: R<f32> = { m: 0.5 };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return m / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['named-partial', `
		interface R { m: f32, k: i64 } const w: Partial<R> = { m: 0.5 };
		const f = (n: i32) => { const { m = 5, k = 7 } = n > 3 ? w : {}; return m / 2 + ':' + k * 2; };
		console.log(f(5), f(1));
	`, '0.25:14 2.5:14'],
	['named-find-or', `
		interface R { id: i32, m: f32 } const l: R[] = [{ id: 1, m: 0.5 }];
		const f = (n: i32) => { const { m = 5, id = 9 } = l.find(r => r.id === n) ?? {}; return m / 2 + ':' + id; };
		console.log(f(5), f(1));
	`, '2.5:9 0.25:1'],
	['named-map-get', `
		interface R { m: f32 } const t = new Map<string, R>([['a', { m: 0.5 }]]);
		const f = (k: string) => { const { m = 5 } = t.get(k) ?? {}; return m / 2; };
		console.log(f('a'), f('b'));
	`, '0.25 2.5'],
	['named-record-as-key', `
		interface R { m: f32 } const t: Record<string, R> = { a: { m: 0.5 } };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? t['a']! : {}; return m / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['named-fixed', `
		interface R { m: 0.5 | 5 } const w: R = { m: 0.5 };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return m / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['named-fixed-handed', `
		interface R { m: 1 | 5 } const w: R = { m: 1 };
		const show = (m: 1 | 5): i32 => m * 2;
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return show(m); };
		console.log(f(5), f(1));
	`, '2 10'],
	['named-enum', `
		enum M { A = 1, B = 5 } interface R { m: M } const w: R = { m: M.A };
		const f = (n: i32) => { const { m = M.B } = n > 3 ? w : {}; return m * 2; };
		console.log(f(5), f(1));
	`, '2 10'],
	['named-both-new-and-typed-fields', `
		interface R { m: f32 } const w: R = { m: 0.5 }, x: i32 = 3;
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : n > 1 ? { m: x } : {}; return m / 2; };
		console.log(f(5), f(2), f(1));
	`, '0.25 1.5 2.5'],
	['named-later-use', `
		interface R { m: f32 } const w: R = { m: 0.5 };
		const show = (v: f32) => '' + v / 2;
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; const l = [m, 3]; return show(m) + ':' + l[1]! / 2; };
		console.log(f(5), f(1));
	`, '0.25:1.5 2.5:1.5'],
	['named-let', `
		interface R { m: f32 } const w: R = { m: 0.5 };
		const f = (n: i32) => { let { m = 5 } = n > 3 ? w : {}; m = m + 1; return m / 2; };
		console.log(f(5), f(1));
	`, '0.75 3'],
	['fixed', `
		interface R { m: 0.5 | 5 } const w: R = { m: 0.5 };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return m / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['fixed-anonymous', `
		const w: { m: 0.5 | 5 } = { m: 0.5 };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return m / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['fixed-anonymous-handed', `
		const show = (m: 0.5 | 5) => m / 2;
		const w: { m: 0.5 | 5 } = { m: 0.5 };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return show(m); };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['fixed-named-handed', `
		const show = (m: 0.5 | 5) => m / 2;
		interface R { m: 0.5 | 5 } const w: R = { m: 0.5 };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return show(m); };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['fixed-ints-handed', `
		const show = (m: 1 | 5): i32 => m * 2;
		const w: { m: 1 | 5 } = { m: 1 };
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : {}; return show(m); };
		console.log(f(5), f(1));
	`, '2 10'],
	['fixed-record', `
		interface I { m: 0.5 | 5 } interface R { r: I } const w: R = { r: { m: 0.5 } };
		const f = (n: i32) => { const { r = { m: 5 } } = n > 3 ? w : {}; return r.m / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['fixed-find', `
		interface R { id: i32, m: 0.5 | 5 } const l: R[] = [{ id: 1, m: 0.5 }];
		const f = (n: i32) => { const { m = 5 } = l.find(r => r.id === n) ?? {}; return m / 2; };
		console.log(f(1), f(5));
	`, '0.25 2.5'],
	['fixed-find-ints', `
		interface R { id: i32, m: 1 | 5 } const show = (m: 1 | 5): i32 => m * 2;
		const l: R[] = [{ id: 1, m: 1 }];
		const f = (n: i32) => { const { m = 5 } = l.find(r => r.id === n) ?? {}; return show(m); };
		console.log(f(1), f(5));
	`, '2 10'],
	['row-one-field', `
		interface R { m: f32 } function load(on: boolean): R | undefined { return on ? { m: 0.5 } : undefined; } const f = (on: boolean) => { const { m = 5 } = load(on) ?? {}; console.log(m / 2); };
		f(true);
		f(false);
	`, '0.25', '2.5'],
	['row-alias', `
		type R = { m: f32 };
		function load(on: boolean): R | undefined { return on ? { m: 0.5 } : undefined; } const f = (on: boolean) => { const { m = 5 } = load(on) ?? {}; console.log(m / 2); };
		f(true);
		f(false);
	`, '0.25', '2.5'],
	['row-choice', `
		interface R { m: f32 } const w: R = { m: 0.5 };
		const f = (on: boolean) => { const { m = 5 } = on ? w : {}; console.log(m / 2); };
		f(true);
		f(false);
	`, '0.25', '2.5'],
	['row-class', `
		class R { m: f32 = 0.5; } const f = (on: boolean) => { const { m = 5 } = on ? new R() : {}; console.log(m / 2); };
		f(true);
		f(false);
	`, '0.25', '2.5'],
	['row-nested', `
		interface I { m: f32 } interface R { r: I } const w: R = { r: { m: 0.5 } };
		const f = (on: boolean) => { const { r = { m: 5 } } = on ? w : {}; console.log(r.m / 2); };
		f(true);
		f(false);
	`, '0.25', '2.5'],
	['row-list', `
		interface R { l: f32[] } const w: R = { l: [0.5] };
		const f = (on: boolean) => { const { l = [5] } = on ? w : {}; console.log(l[0]! / 2); };
		f(true);
		f(false);
	`, '0.25', '2.5'],
	['row-wide', `
		interface R { m: i64 } const w: R = { m: 5000000000 };
		const f = (on: boolean) => { const { m = 5 } = on ? w : {}; console.log(m * 2); };
		f(true);
		f(false);
	`, '10000000000', '10'],
	['row-narrow', `
		interface R { m: u8 } const w: R = { m: 200 };
		const f = (on: boolean) => { const { m = 5 } = on ? w : {}; console.log(m + 100); };
		f(true);
		f(false);
	`, '300', '105'],
	['row-fallback-with-a-value', `
		interface R { m: f32, s?: string } const w: R = { m: 0.5 };
		const f = (on: boolean) => { const { m = 5, s = 'a' } = on ? w : { s: 'c' }; console.log(m / 2, s); };
		f(true);
		f(false);
	`, '0.25 a', '2.5 c'],
	['row-fallback-with-a-number', `
		interface R { m: f32, k?: f32 } const w: R = { m: 0.5 };
		const f = (on: boolean) => { const { m = 5, k = 7 } = on ? w : { k: 3 }; console.log(m / 2, k / 2); };
		f(true);
		f(false);
	`, '0.25 3.5', '2.5 1.5'],
	['result-type', `
		interface R { m: f32 } const w: R = { m: 0.5 }, x: i32 = 3;
		const f = (n: i32) => { const { m = 5 } = n > 3 ? w : { m: x }; return m / 2; };
		console.log(f(5), f(1));
	`, '0.25 1.5'],
	['next-parameter-default-new', `
		interface R { m: f32 } const w: R = { m: 0.5 };
		let k = 0;
		function on() { return k++ < 1; } function f({ m = 5 } = on() ? w : { m: 3 }) { return m / 2; } console.log(f(), f());
	`, '0.25 1.5'],
	['next-or', `
		interface R { m: f32 } let w: R | null = { m: 0.5 };
		const f = () => { const { m = 5 } = w || {}; return m / 2; };
		console.log(f());
		w = null;
		console.log(f());
	`, '0.25', '2.5'],
	['next-optional-chain', `
		interface R { m: f32 } interface P { r?: R } const p: P = { r: { m: 0.5 } }, q: P = {};
		const f = (v: P) => { const { m = 5 } = v.r ?? {}; return m / 2; };
		console.log(f(p), f(q));
	`, '0.25 2.5'],
	['next-computed-other-arm', `
		interface R { m: i64 } const w: R = { m: 5000000000 }, id: i32 = 7;
		const f = (n: i32) => { const { m = id * 2 } = n > 3 ? w : n > 1 ? { m: id } : {}; return m * 2; };
		console.log(f(5), f(2), f(1));
	`, '10000000000 14 28'],
	['next-getter-class', `
		class G { get m(): f32 { return 0.5; } } const f = (n: i32) => { const { m = 5 } = n > 3 ? new G() : {}; return m / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['next-method-in-new', `
		interface R { m: f32, run: () => i32 } const w: R = { m: 0.5, run: () => 1 };
		const f = (n: i32) => { const { m = 5, run = () => 3 } = n > 3 ? w : {}; return m / 2 + run(); };
		console.log(f(5), f(1));
	`, '1.25 5.5'],
	['typed list fn', `
		const f = (n: i32) => { const [{ a: v0 = { a: 0.5 }, b = (q: i32): i32 => q } = { a: { a: 9 }, b: (q: i32): i32 => q * 2 }]: ({ a?: { a: f64 }, b?: (q: i32) => i32 })[] = n > 3 ? [{ a: { a: 0.5 }, b: (q: i32): i32 => q + 1 }] : []; return v0.a + b(3); };
		console.log(f(5), f(1));
	`, '4.5 15'],
	['forEach null', `
		const rows = [{ b: null, c: 0.5 }, { b: null, c: null }];
		rows.forEach(({ b = 0.75, c = 2.25 }) => { console.log(b, c); });
	`, 'null 0.5', 'null null'],
	['list slot fn', `
		const wl: i64 = 6;
		const f = (n: i32) => { const { b: { a: v2 } = { a: [7, wl + 1] }, g = (q: i32): i32 => q } = n > 3 ? { b: { a: [7] }, g: (q: i32): i32 => q * 2 } : {}; return v2[0]! + g(1); };
		console.log(f(5), f(1));
	`, '9 8'],
	['null alone', `
		const rows = [{ b: null }, { b: null }];
		rows.forEach(({ b = 0.75 }) => { console.log(b); });
	`, 'null', 'null'],
	['null c no default', `
		const rows = [{ b: null, c: 0.5 }];
		rows.forEach(({ b = 0.75, c }) => { console.log(b, c); });
	`, 'null 0.5'],
	['typed list fn 3', `
		const f = (n: i32) => { const [{ a: v0, b } = { a: { a: 9 }, b: (q: i32): i32 => q * 2 }]: ({ a: { a: f64 }, b: (q: i32) => i32 })[] = n > 3 ? [{ a: { a: 0.5 }, b: (q: i32): i32 => q + 1 }] : []; return v0.a + b(3); };
		console.log(f(5), f(1));
	`, '4.5 15'],
	['typed rec fn 5', `
		const f = (n: i32) => { const { o: { a: v0 = { a: 0.5 }, b } = { a: { a: 9 }, b: (q: i32): i32 => q * 2 } }: { o?: { a?: { a: f64 }, b: (q: i32) => i32 } } = n > 3 ? { o: { a: { a: 0.5 }, b: (q: i32): i32 => q + 1 } } : {}; return v0.a + b(3); };
		console.log(f(5), f(1));
	`, '4.5 15'],
	['list fn i64 b', `
		const wl: i64 = 6;
		const f = (n: i32) => { const { b: { a: v2 } = { a: [7, wl + 1] }, g = (q: i32): i32 => q } = { b: { a: [7] }, g: (q: i32): i32 => q * 2 }; return v2[0]! + g(1); };
		console.log(f(5), f(1));
	`, '9 9'],
	['list fn f64 d', `
		const wd: f64 = 0.1;
		const f = (n: i32) => { const { b: { a: v2 } = { a: [0.5, wd] }, g = (q: i32): i32 => q } = n > 3 ? { b: { a: [0.5] }, g: (q: i32): i32 => q * 2 } : {}; return v2[0]! + g(1); };
		console.log(f(5), f(1));
	`, '2.5 1.5'],
	['list fn f32 e', `
		const wd: f32 = 0.5;
		const f = (n: i32) => { const { b: { a: v2 } = { a: [0.5, wd] }, g = (q: i32): i32 => q } = n > 3 ? { b: { a: [7] }, g: (q: i32): i32 => q * 2 } : {}; return v2[0]! / 2 + g(1); };
		console.log(f(5), f(1));
	`, '5.5 1.25'],
	['list fn direct f', `
		const wl: i64 = 6;
		const f = (n: i32) => { const { a: v2 = [7, wl + 1], g = (q: i32): i32 => q } = n > 3 ? { a: [7], g: (q: i32): i32 => q * 2 } : {}; return v2[0]! + g(1); };
		console.log(f(5), f(1));
	`, '9 8'],
	['default list fn f32', `
		const wl: f32 = 0.5;
		const f = (n: i32) => { const { a = [7, wl], g = (): i32 => 1 } = n > 3 ? { a: [7], g: (): i32 => 2 } : {}; return a[0]! / 2 + g(); };
		console.log(f(5), f(1));
	`, '5.5 4.5'],
	['default list fn same', `
		const f = (n: i32) => { const { a = [7, 0.5], g = (): i32 => 1 } = n > 3 ? { a: [7], g: (): i32 => 2 } : {}; return a[0]! / 2 + g(); };
		console.log(f(5), f(1));
	`, '5.5 4.5'],
	['default list fn typed list', `
		const wl: i64[] = [6];
		const f = (n: i32) => { const { a = wl, g = (): i32 => 1 } = n > 3 ? { a: [7], g: (): i32 => 2 } : {}; return a[0]! + g(); };
		console.log(f(5), f(1));
	`, '9 7'],
	['default nested list literal only', `
		const f = (n: i32) => { const { b: { a } = { a: [7, 0.5] }, g = (): i32 => 1 } = n > 3 ? { b: { a: [7] }, g: (): i32 => 2 } : {}; return a[0]! / 2 + g(); };
		console.log(f(5), f(1));
	`, '5.5 4.5'],
	['null default opt', `
		const rows: { b?: i32 | null }[] = [{ b: null }, { b: 3 }, {}];
		rows.forEach(({ b = 7 }) => { console.log(b === null ? 'n' : b / 2.0); });
	`, 'n', '1.5', '3.5'],
	['null default wide', `
		const wd: f64 = 0.1;
		const rows: { b?: f64 | null }[] = [{ b: null }, { b: wd }, {}];
		rows.forEach(({ b = 0.1 }) => { console.log(b === null ? 'n' : b * 2); });
	`, 'n', '0.2', '0.2'],
	['default null let', `
		const rows: { b?: f32 }[] = [{ b: 0.5 }, {}];
		for (let { b = null } of rows) { if (b === null) b = 4; console.log(b * 2); }
	`, '1', '8'],
	['null use', `
		const rows = [{ b: null }];
		rows.forEach(({ b = 0.75 }) => { const l = [b, 2]; console.log(l.length, l[0], l[1]); });
	`, '2 null 2'],
	['null pass', `
		function show(v: f32 | null): string { return v === null ? 'none' : 'v' + v * 2; } const rows: { b?: null | f32 }[] = [{ b: null }, {}, { b: 0.5 }];
		rows.forEach(({ b = 0.75 }) => console.log(show(b)));
	`, 'none', 'v1.5', 'v1'],
	['typed param', `
		function f([{ a, g } = { a: 3, g: (): i32 => 1 }]: { a: f32, g: () => i32 }[]) { return a / 2 + g(); } console.log(f([]), f([{ a: 0.5, g: () => 2 }]));
	`, '2.5 2.25'],
	['typed shorthand const', `
		const w = 3;
		const [{ w: q, g } = { w, g: (): i32 => 1 }]: { w: f32, g: () => i32 }[] = [];
		console.log(q / 2 + g());
	`, '2.5'],
	['typed union member', `
		type S = { k: 'a', n: f32 } | { k: 'b', s: string };
		const f = (l: S[]) => { const [v = { k: 'a', n: 3 }]: S[] = l; return v.k === 'a' ? v.n / 2 : v.s; };
		console.log(f([]), f([{ k: 'b', s: 'x' }]));
	`, '1.5 x'],
	['typed list decl f32', `
		const [{ a, l } = { a: 9, l: [1, 2] }]: { a: f32, l: f32[] }[] = [];
		console.log(a / 2, l[1]! / 4);
	`, '4.5 0.5'],
	['typed nested twice b', `
		const f = (v: { o?: { p?: { q: f32 } } }) => { const { o: { p: { q } = { q: 3 } } = { p: { q: 5 } } } = v; return q / 2; };
		console.log(f({}), f({ o: {} }), f({ o: { p: { q: 0.5 } } }));
	`, '2.5 1.5 0.25'],
	['typed map', `
		const [{ m } = { m: new Map([['a', 3]]) }]: { m: Map<string, f32> }[] = [];
		console.log(m.get('a')! / 2);
	`, '1.5'],
	['lists fn field beside', `
		const w: f32 = 0.5;
		const f = (n: i32) => { const { o = { l: [1], x: 3 }, g = (): i32 => 1 } = n > 3 ? { o: { l: [w], x: 0.5 }, g: (): i32 => 2 } : {}; return o.l[0]! / 2 + o.x / 2 + g(); };
		console.log(f(5), f(1));
	`, '2.5 3'],
	['lists fn method', `
		const f = (n: i32) => { const { l = [1], g } = n > 3 ? { l: [0.5], g() { return 2; } } : { l: [3], g() { return 1; } }; return l[0]! / 2 + g(); };
		console.log(f(5), f(1));
	`, '2.25 2.5'],
	['lists push after', `
		const w: f32 = 0.5;
		const f = (n: i32) => { const { l = [w], g = (): i32 => 1 } = n > 3 ? { l: [7], g: (): i32 => 2 } : {}; l.push(1.5); return l[0]! / 2 + l.length + g(); };
		console.log(f(5), f(1));
	`, '7.5 3.25'],
	['lists small byte', `
		const w: u8 = 200;
		const f = (n: i32) => { const { l = [w], g = (): i32 => 1 } = n > 3 ? { l: [7], g: (): i32 => 2 } : {}; return l[0]! + g(); };
		console.log(f(5), f(1));
	`, '9 201'],
	['lists fn records', `
		const w: f32 = 0.5;
		const f = (n: i32) => { const { l = [{ x: 1 }, { x: w }], g = (): i32 => 1 } = n > 3 ? { l: [{ x: 7 }], g: (): i32 => 2 } : {}; return l[0]!.x / 2 + g(); };
		console.log(f(5), f(1));
	`, '5.5 1.5'],
	['loop rows lists fn', `
		const w: i64 = 6;
		for (const { b: { a } = { a: [7, w + 1] }, g } of [{ b: { a: [7] }, g: (): i32 => 2 }, { g: (): i32 => 3 }]) console.log(a[0]! + g());
	`, '9', '10'],
	['loop steps fn', `
		for (const { label, steps = [1, 2], run } of [{ label: 'a', steps: [0.5], run: (): i32 => 1 }, { label: 'b', run: (): i32 => 2 }]) console.log(label, steps[0]! / 2, run());
	`, 'a 0.25 1', 'b 0.5 2'],
	['loop steps', `
		for (const { label, steps = [1, 2] } of [{ label: 'a', steps: [0.5] }, { label: 'b' }]) console.log(label, steps[0]! / 2);
	`, 'a 0.25', 'b 0.5'],
	['loop steps fraction default', `
		for (const { label, steps = [0.5, 2], run } of [{ label: 'a', steps: [7], run: (): i32 => 1 }, { label: 'b', run: (): i32 => 2 }]) console.log(label, steps[0]! / 2, run());
	`, 'a 3.5 1', 'b 0.25 2'],
	['loop steps all int', `
		for (const { label, steps = [1, 2], run } of [{ label: 'a', steps: [7], run: (): i32 => 1 }, { label: 'b', run: (): i32 => 2 }]) console.log(label, steps[0]! + 2, run());
	`, 'a 9 1', 'b 3 2'],
	['loop object in list', `
		for (const [{ l = [0.5], g }] of [[{ l: [7], g: (): i32 => 1 }], [{ g: (): i32 => 2 }]]) console.log(l[0]! / 2, g());
	`, '3.5 1', '0.25 2'],
	['loop record default fn', `
		for (const { o = { x: 7 }, g } of [{ o: { x: 0.5 }, g: (): i32 => 1 }, { g: (): i32 => 2 }]) console.log(o.x / 2, g());
	`, '0.25 1', '3.5 2'],
	['loop record default fn 2', `
		for (const { o = { x: 0.5 }, g } of [{ o: { x: 7 }, g: (): i32 => 1 }, { g: (): i32 => 2 }]) console.log(o.x / 2, g());
	`, '3.5 1', '0.25 2'],
	['computed loop', `
		const wd: f64 = 2.5;
		const rows = [{ a: { a: wd } }];
		for (const { ['a']: v0 = { a: 0.5 } } of rows) console.log(v0.a);
	`, '2.5'],
	['computed const key', `
		const KEY = 'a';
		const wd: f64 = 2.5;
		const rows = [{ a: { a: wd } }];
		for (const { [KEY]: v0 = { a: 0.5 } } of rows) console.log(v0.a);
	`, '2.5'],
	['computed list', `
		const f = (n: i32) => { const { ['m']: q = [5] } = n > 3 ? { m: [0.5] } : {}; return q[0]! / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['computed source', `
		const f = (n: i32) => { const { m: q = [5] } = n > 3 ? { ['m']: [0.5] } : {}; return q[0]! / 2; };
		console.log(f(5), f(1));
	`, '0.25 2.5'],
	['computed template', `
		const { [\`a\`]: v = [1] } = Date.now() > 0 ? { a: [0.5] } : {};
		console.log(v[0]! / 2);
	`, '0.25'],
	['loop let', `
		for (let { l = [1], g } of [{ l: [0.5], g: (): i32 => 1 }, { g: (): i32 => 2 }]) { l = [...l, 1.5]; console.log(l[1]! * 3, g()); }
	`, '4.5 1', '4.5 2'],
	['rows step nofn direct', `
		for (const { label, step = 1 } of [{ label: 'a', step: 0.5 }, { label: 'b' }]) console.log(label, step / 2);
	`, 'a 0.25', 'b 0.5'],
	['rows steps nofn direct no label', `
		for (const { steps = [1] } of [{ steps: [5] }, {}]) console.log(steps[0]! + 2);
	`, '7', '3'],
	['cond uniform fn', `
		const f = (n: i32) => { const { l = [1, 2], g = (): i32 => 1 } = n > 3 ? { l: [7], g: (): i32 => 2 } : {}; return l[0]! + g(); };
		console.log(f(5), f(1));
	`, '9 2'],
	['loop uniform fn f32', `
		for (const { l = [1.5, 2.5], g } of [{ l: [0.5], g: (): i32 => 1 }, { g: (): i32 => 2 }]) console.log(l[0]! + g());
	`, '1.5', '3.5'],
	['bracket Set', `
		const n: i32 = 5;
		const { ['a']: v = new Set([7]) } = n > 3 ? { a: new Set([5]) } : {};
		console.log(v.size);
	`, '1'],
	['bracket constant Map', `
		const KEY = 'a';
		const wide: { a?: Map<string, f32> } = {};
		const { [KEY]: v = new Map([['k', 7]]) } = wide;
		console.log(v.get('k')! / 2);
	`, '3.5'],
	['bracket field Map', `
		const wide = { a: new Map<string, f32>([['k', 0.5]]) };
		const f = (n: i32) => { const r = n > 3 ? wide : { ['a']: new Map([['k', 7]]) }; return r.a.get('k')! / 2; };
		console.log(f(5), f(1));
	`, '0.25 3.5'],
	['number keys', `
		const { 0: v = 0.5, 1: q = 1 } = Date.now() > 0 ? { 0: 3 } : { 1: 2 };
		console.log(v / 2, q);
	`, '1.5 1'],
	['named row in a wrapper', `
		interface R { m: f32 }
		const w: R = { m: 0.5 };
		const f = (on: boolean) => { const { r: { m = 5 } } = on ? { r: w } : { r: {} }; return m / 2; };
		console.log(f(true));
		console.log(f(false));
	`, '0.25', '2.5'],
	['intersection', `
		type R = { m: f32 } & { s: string };
		const w: R = { m: 0.5, s: 'a' };
		const f = (on: boolean) => { const { m = 5 } = on ? w : {}; return m / 2; };
		console.log(f(true));
		console.log(f(false));
	`, '0.25', '2.5'],
	['union of record kinds', `
		type U = { kind: 'a'; m: f32 } | { kind: 'b'; m: f32 };
		const l: U[] = [{ kind: 'a', m: 0.5 }];
		const f = (on: boolean) => { const { m = 5 } = on ? l[0]! : {}; return m / 2; };
		console.log(f(true), f(false));
	`, '0.25 2.5'],
	['named outer row', `
		interface R { i: { m: i32 } }
		const w: R = { i: { m: 1 } };
		const f = (on: boolean) => { const { i: { m = 5 } } = on ? w : { i: {} }; return m; };
		console.log(f(true), f(false));
	`, '1 5'],
	['parameter with a named row', `
		interface R { m: f64 }
		const w: R = { m: 0.5 };
		let on = true;
		function f({ m = 5 } = on ? w : {}) { return m / 2; }
		console.log(f());
		on = false;
		console.log(f());
	`, '0.25', '2.5'],
	['list default with a list', `
		const f = (on: boolean) => { const [r = { l: [5] }] = on ? [{ l: [7] }] : []; return r.l[0]! + 1; };
		console.log(f(true), f(false));
	`, '8 6'],
	['row without a type', `
		const row = { k: 5 };
		const on = row.k > 3;
		const { k = 1.5 } = on ? row : {};
		console.log(k + 1);
	`, '6'],
	['optional whole number', `
		const known: { s: string; p?: i32 }[] = [{ s: 'a', p: 5 }];
		const n: i32 = known.length;
		const { p = 0.5 } = n > 0 ? known[0]! : {};
		console.log(p);
	`, '5'],
	['field of a generic result', `
		const wrap = <T,>(x: T) => ({ x });
		const r = { v: 3, n: 0.5 };
		const f = (on: boolean) => { const { v = 1, n } = on ? { n: wrap(0.25).x } : r; return { v, n }; };
		console.log(f(true).v, f(true).n, f(false).v, f(false).n);
	`, '1 0.25 3 0.5'],
	['field of one of two records', `
		const d = { a: 1, b: 0.5 };
		const g = (on: boolean) => { const t = { n: d.a }; if (on) return t; return { n: d.b }; };
		const { v = 2, w = 3 } = d.a > 0 ? { v: g(true).n } : { w: 1 };
		console.log(v, w);
	`, '1 3'],
	['loop over a nested default', `
		const g = () => [0.25, 1];
		const f = (on: boolean) => { const { o: { v = 0.5 } = { v: g()[0] } } = on ? {} : { o: { v: g()[1] } }; return v; };
		let t = 0.0;
		for (const x of [1, f(true)]) t += x;
		console.log(t);
	`, '1.25'],
	['dictionary F7', `
		const t: Record<string, f32> = { m: 0.5 };
		const f = (on: boolean) => { const { m = 5 } = on ? t : { m: 3 }; return m / 2; };
		console.log(f(true), f(false));
	`, '0.25 1.5'],
	['dictionary nopattern', `
		const t: Record<string, f32> = { m: 0.5 };
		const f = (on: boolean) => { const r = on ? t : { m: 3 }; return r.m! / 2; };
		console.log(f(true), f(false));
	`, '0.25 1.5'],
	['dictionary or', `
		const t: { a?: Record<string, f32> } = {};
		const r = t.a ?? { m: 3 };
		console.log(r.m! / 2);
	`, '1.5'],
	['dictionary list', `
		const t: Record<string, f32> = { m: 0.5 };
		const l = [t, { m: 3 }];
		console.log(l[1]!.m! / 2);
	`, '1.5'],
	['dictionary result', `
		const t: Record<string, f32> = { m: 0.5 };
		const f = (on: boolean) => { if (on) return t; return { m: 3 }; };
		console.log(f(false).m! / 2);
	`, '1.5'],
	['dictionary interface index', `
		interface T { [key: string]: f32 } const t: T = { m: 0.5 };
		const f = (on: boolean) => { const r = on ? t : { m: 3 }; return r.m! / 2; };
		console.log(f(true), f(false));
	`, '0.25 1.5'],
	['dictionary nested', `
		const t: Record<string, { v: f32 }> = { m: { v: 0.5 } };
		const f = (on: boolean) => { const r = on ? t : { m: { v: 3 } }; return r.m!.v / 2; };
		console.log(f(true), f(false));
	`, '0.25 1.5'],
	['dictionary lists', `
		const t: Record<string, f32[]> = { m: [0.5] };
		const f = (on: boolean) => { const r = on ? t : { m: [3] }; return r.m![0]! / 2; };
		console.log(f(true), f(false));
	`, '0.25 1.5'],
	['dictionary map or', `
		const m = new Map<string, Record<string, f32>>();
		const r = m.get('a') ?? { m: 3 };
		console.log(r.m! / 2);
	`, '1.5'],
	['dictionary value', `
		const t: Record<string, f32> = { m: 0.5 };
		const f = (n: i32) => { const r = n > 3 ? t : { m: n }; return r.m! / 2; };
		console.log(f(5), f(3));
	`, '0.25 1.5'],
	['dictionary union value', `
		const t: Record<string, f32 | string> = { m: 0.5 };
		const f = (on: boolean) => { const r = on ? t : { m: 3 }; const v = r.m!; return typeof v === 'string' ? 0 : v / 2; };
		console.log(f(true), f(false));
	`, '0.25 1.5'],
	['dictionary function', `
		const t: Record<string, f32> = { m: 0.5 };
		const f = (on: boolean) => { const r = on ? t : { m: 3, k: 7 }; return r.k ?? 1; };
		console.log(f(false) / 2);
	`, '3.5'],
	['dictionary named keys', `
		const t: Record<'m' | 'k', f32> = { m: 0.5, k: 1 };
		const f = (on: boolean) => { const r = on ? t : { m: 3, k: 5 }; return r.m / 2; };
		console.log(f(true), f(false));
	`, '0.25 1.5'],
	['dictionary named cond', `
		interface T { m: f32 } const t: T = { m: 0.5 };
		const f = (on: boolean) => { const r = on ? t : { m: 3 }; return r.m / 2; };
		console.log(f(true), f(false));
	`, '0.25 1.5'],
	['dictionary two dictionaries', `
		const t: Record<string, f32> = { m: 0.5 };
		const f = (on: boolean) => { const r = on ? t : { m: 3, k: 4 }; return r.k ?? 9; };
		console.log(f(false) / 8);
	`, '0.5'],
	['two source records with a function', `
		const run = () => 1;
		const f = (n: i32) => { const { r = { x: 7, run } } = n > 3 ? { r: { x: n, run } } : n > 1 ? { r: { x: 0.5, run } } : {}; return r.x + 1; };
		console.log(f(5));
		console.log(f(2));
		console.log(f(1));
	`, '6', '1.5', '8'],
	['list of numbers', `
		const f = (on: boolean) => { const [r = [5]] = on ? [[7]] : []; return r[0]! + 1; };
		console.log(f(true));
		console.log(f(true));
		console.log(f(false));
	`, '8', '8', '6'],
	['shorthand beside a function', `
		const run = () => 1;
		const f = (v: u8) => { const r = v > 3 ? { v, run } : { v: 9, run }; return r.v + 1; };
		console.log(f(7));
		console.log(f(1));
	`, '8', '10'],
	['assignment beside a function', `
		let o = { x: 3 };
		const f = (on: boolean) => { ({ o = { x: 7 } } = on ? { o: { x: 1 } } : {}); return o.x; };
		console.log(f(true));
		console.log(f(true));
		console.log(f(false));
	`, '1', '1', '7'],
	['missing number', `
		const l: f32[] = [];
		const [r] = l;
		console.log(r ?? 0.75);
	`, '0.75'],
	['conditional spread', `
		const on = [1].length > 0;
		const c = { gain: 1, ...(on ? { gain: 0.25 } : {}) };
		console.log(c.gain * 2);
	`, '0.5'],
	['dictionary arm', `
		const t: Record<string, f32> = { m: 0.5 };
		const f = (on: boolean) => { const { m = 5 } = on ? t : { m: 3 }; return m / 2; };
		console.log(f(true));
		console.log(f(false));
	`, '0.25', '1.5'],
	['assignment of a record', `
		interface I { x: f32 }
		interface R { m?: I }
		const e: R = {};
		let m: I = { x: 1.5 };
		({ m = { x: 2.5 } } = e);
		console.log(m.x);
	`, '2.5'],
	['list default G2', `
		const d = { k: 3 };
		const f = (on: boolean) => { const [a = 0.5] = on ? [] : [d.k * 2]; return { a }; };
		console.log(f(true).a, f(false).a);
	`, '0.5 6'],
	['list default plain', `
		const d = { k: 3 };
		const f = (on: boolean) => { const [a = 0.5] = on ? [] : [d.k]; return a; };
		console.log(f(true), f(false));
	`, '0.5 3'],
	['list default constant', `
		const f = (on: boolean) => { const [a = 0.5] = on ? [] : [1]; return a; };
		console.log(f(true), f(false));
	`, '0.5 1'],
	['list default second', `
		const d = { k: 3 };
		const f = (on: boolean) => { const [, b = 0.5] = on ? [1, d.k + 1] : [1]; return { b }; };
		console.log(f(true).b, f(false).b);
	`, '4 0.5'],
	['list default in a result', `
		const d = { k: 3 };
		const f = (on: boolean) => { const [a = 0.5] = on ? [] : [d.k * 2]; return { a }; };
		console.log(f(true).a, f(false).a);
	`, '0.5 6'],
	['number beside a function u8 short int', `
		const run = () => 1;
		const f = (v: u8) => { const r = v > 3 ? { v, run } : { v: 9, run }; return r.v + 1; };
		console.log(f(7), f(1));
	`, '8 10'],
	['number beside a function i32 short fraction', `
		const run = () => 1;
		const f = (v: i32) => { const r = v > 3 ? { v, run } : { v: 0.5, run }; return r.v + 1; };
		console.log(f(7), f(1));
	`, '8 1.5'],
	['number beside a function fixed long', `
		const run = () => 1;
		const f = (v: 1 | 5) => { const r = v > 3 ? { v: v, run } : { v: 0.5, run }; return r.v + 1; };
		console.log(f(5), f(1));
	`, '6 1.5'],
	['number beside a function fixed short', `
		const run = () => 1;
		const f = (v: 1 | 5) => { const r = v > 3 ? { v, run } : { v: 0.5, run }; return r.v + 1; };
		console.log(f(5), f(1));
	`, '6 1.5'],
	['number beside a function list short', `
		const run = () => 1;
		const f = (v: i32) => { const l = [{ v, run }, { v: 0.5, run }]; return l[0]!.v / 2 + l[1]!.v; };
		console.log(f(7), f(1));
	`, '4 1'],
	['number beside a function results short', `
		const run = () => 1;
		const g = (v: i32) => { if (v > 3) return { v, run }; return { v: 0.5, run }; };
		console.log(g(7).v / 2, g(1).v / 2);
	`, '3.5 0.25'],
	['number beside a function u8 and i32 short', `
		const run = () => 1;
		const f = (v: u8, w: i32) => { const r = v > 3 ? { v, run } : { v: w, run }; return r.v + 1; };
		console.log(f(7, 2), f(1, 300));
	`, '8 301'],
	['record beside a function pattern u8', `
		const run = () => 1;
		const f = (n: u8) => { const { r = { x: 7, run } } = n > 3 ? { r: { x: n, run } } : {}; return r.x + 1; };
		console.log(f(5));
		console.log(f(1));
	`, '6', '8'],
	['record beside a function pattern swapped', `
		const run = () => 1;
		const f = (n: i32) => { const { r = { x: 7, run } } = n > 3 ? { r: { x: 0.5, run } } : n > 1 ? { r: { x: n, run } } : {}; return r.x + 1; };
		console.log(f(5));
		console.log(f(2));
		console.log(f(1));
	`, '1.5', '3', '8'],
	['record beside a function pattern existing', `
		const run = () => 1;
		const h = { x: 9, run };
		const f = (n: i32) => { const { r = { x: 7, run } } = n > 3 ? { r: h } : {}; return r.x + 1; };
		console.log(f(5));
		console.log(f(1));
	`, '10', '8'],
	['assignment const default', `
		interface I { x: f32 } interface R { m?: I } const e: R = {};
		let m: I = { x: 1.5 };
		const d: I = { x: 2.5 };
		({ m = d } = e);
		console.log(m.x);
	`, '2.5'],
	['assignment in function', `
		interface I { x: f32 } interface R { m?: I } const f = (e: R) => { let m: I = { x: 1.5 }; ({ m = { x: 2.5 } } = e); return m.x; };
		console.log(f({}), f({ m: { x: 7 } }));
	`, '2.5 7'],
	['assignment const mixed record', `
		interface I { x: f32; s: string } interface R { m?: I } const f = (e: R) => { let m: I = { x: 1.5, s: 'a' }; ({ m = { x: 2.5, s: 'b' } } = e); return m.x + m.s; };
		console.log(f({}), f({ m: { x: 7, s: 'c' } }));
	`, '2.5b 7c'],
	['assignment whole assigned later', `
		interface I { x: i32 } interface R { m?: I } const f = (e: R) => { let m: I = { x: 1 }; ({ m = { x: 2 } } = e); m.x += 1; const k = m; return k.x; };
		console.log(f({}), f({ m: { x: 7 } }));
	`, '3 8'],
	['assignment class target', `
		interface I { x: i32 } interface R { m?: I } const f = (e: R) => { let m: I | undefined; ({ m = { x: 2 } } = e); return m!.x; };
		console.log(f({}), f({ m: { x: 7 } }));
	`, '2 7'],
	['assignment loop', `
		interface I { x: i32 } interface R { m?: I } let t = 0;
		let m: I = { x: 1 };
		for ({ m = { x: 2 } } of [{}, { m: { x: 5 } }] as R[]) t += m.x;
		console.log(t);
	`, '7'],
	['assignment var declared only', `
		interface I { x: i32 } interface R { m?: I } const e: R = {};
		let m: I;
		({ m = { x: 2 } } = e);
		console.log(m.x);
	`, '2'],
	['missing element a', `
		const l: f32[] = [];
		const [r] = l;
		console.log(r ?? 0.75);
	`, '0.75'],
	['missing element b', `
		const l: f32[] = [2.5];
		const [r, q] = l;
		console.log(r ?? 0.75, q ?? 3);
	`, '2.5 3'],
	['missing element c', `
		const l: { v: f32 }[] = [];
		const [r] = l;
		console.log(r?.v ?? 0.75);
	`, '0.75'],
	['missing element i', `
		const f = ([a, b]: f32[]) => (a ?? 1) + (b ?? 2);
		console.log(f([]), f([5]), f([5, 6]));
	`, '3 7 11'],
	['missing element j', `
		const rows = [{ id: 'a', v: 0.5 }];
		const [r] = rows.filter(x => x.id === 'c');
		console.log(r?.v ?? 0.75);
	`, '0.75'],
	['missing element i32 or', `
		const l: i32[] = [];
		const [r] = l;
		console.log(r || 4, r ? 'yes' : 'no', !r);
	`, '4 no true'],
	['missing element object', `
		const l: { v: f32, s: string }[] = [{ v: 0.5, s: 'a' }];
		const [a, b] = l;
		console.log(a?.v ?? 9, b?.v ?? 9, b?.s ?? 'none', a.v + 1);
	`, '0.5 9 none 1.5'],
	['missing element loop', `
		const rows: i32[][] = [[1, 2], [3], []];
		for (const [x, y] of rows) console.log(x ?? 7, y ?? 8);
	`, '1 2', '3 8', '7 8'],
	['missing element chained', `
		const l: f32[] = [];
		const [r] = l;
		const x = r;
		console.log(x ?? 4);
	`, '4'],
	['missing element boolean', `
		const l: boolean[] = [];
		const [r] = l;
		console.log(r ?? true, r ? 1 : 2);
	`, 'true 2'],
	['missing element enum', `
		enum M { A, B } const l: M[] = [];
		const [r] = l;
		console.log(r ?? M.B, r === M.B);
	`, '1 false'],
	['missing element fixed', `
		type K = 1 | 2.5;
		const l: K[] = [];
		const [r] = l;
		console.log(r ?? 2.5);
	`, '2.5'],
	['missing element find', `
		const l = [3, 4];
		const [a, b, c] = l.filter(x => x > 3);
		console.log(a ?? 0, b ?? 0, c ?? 0, a + 1);
	`, '4 0 0 5'],
	['missing element cb', `
		const l: f32[][] = [[1.5], []];
		console.log(l.map(([a]) => a ?? 0.25).join(' '));
	`, '1.5 0.25'],
	['missing element switch', `
		const l: i32[] = [];
		const [r] = l;
		switch (r) { case 1: console.log('one'); break; default: console.log('other'); }
	`, 'other'],
	['missing element closure', `
		const l: i32[] = [4];
		const [r, q] = l;
		const f = () => (r ?? 1) + (q ?? 2);
		console.log(f());
	`, '6'],
	['missing element i64', `
		const l: i64[] = [];
		const [r] = l;
		console.log(r ?? 5);
	`, '5'],
	['missing element copies', `
		const l: i32[] = [];
		const [r] = l;
		const x = r, y = x;
		let z = y;
		console.log(z ?? 4, x ?? 5, y || 6);
	`, '4 5 6'],
	['missing element list copy', `
		const l: string[] = [];
		const [r] = l;
		const x = r;
		console.log(x ?? 'none', x?.length ?? 0);
	`, 'none 0'],
	['missing element cond', `
		const l: i32[] = [];
		const [r] = l;
		const f = (on: boolean) => { const x = on ? r : 3; return x ?? 4; };
		console.log(f(true), f(false));
	`, '4 3'],
	['null in the default record', `
		const w: f32 = 1.5;
		const f = (n: i32) => { const { o = { x: null } } = n > 3 ? { o: { x: w } } : {}; return o.x === null ? 'null' : '' + o.x * 2; };
		console.log(f(5), f(1));
	`, '3 null'],
	['null in the source record', `
		const w: f32 = 1.5;
		const f = (n: i32) => { const { a: { a, b } = { a: 0.5, b: 0.5 } } = n > 3 ? { a: { a: null, b: w } } : n > 1 ? { a: { a: null, b: 0.75 } } : {}; return (a === null ? 'null' : '' + a * 2) + ' ' + b * 2; };
		console.log(f(5), f(2), f(1));
	`, 'null 3 null 1.5 1 1'],
	['computed number in a list default', `
		const w: f32 = 1.5;
		const f = (n: i32) => { const [a = [w, w * 2]] = n > 3 ? [[0.5]] : []; return a[0]! / 2; };
		console.log(f(5), f(1));
	`, '0.25 0.75'],
	['computed number in a nested list', `
		const w: f32 = 1.5;
		const f = (n: i32) => { const [{ a: { a: v } = { a: [w, w * 2] } } = { a: { a: [2.25] } }] = n > 3 ? [{ a: { a: [0.5] } }] : []; return v[0]! / 2; };
		console.log(f(5), f(1));
	`, '0.25 1.125'],
	['nested defaults in a list pattern', `
		const w: f32 = 1.5;
		const f = (n: i32) => { const [{ a: { a: { a = 7, b } = { a: 3, b: w }, b: { a: v } } = { a: { a: 0.5, b: w }, b: { a: 9 } } } = { a: { a: { a: 9, b: 7 }, b: { a: w * 2 } } }] = n > 3 ? [{ a: { a: { a: w, b: 2.25 }, b: { a: w * 2 } } }] : []; return a / 2 + b + v / 2; };
		console.log(f(5), f(1));
	`, '4.5 13'],
	['default of an optional number', `
		const mk = (n?: i32) => ({ p: { x: n ?? 7 } });
		const f = (n: i32) => { const { p: { x } = { x: 3 } } = n > 3 ? mk() : n > 1 ? mk(n) : {}; const s: { p: { x: i32 } } = mk(n); return x + s.p.x; };
		console.log(f(5), f(2), f(1));
	`, '12 4 4'],
];

// A program can print 256 lines.
for (const [part, first] of [['', 0], [', part 2', 120]])
	test('a default in a pattern shares the stored types of the record that it replaces' + part, t => compareAll(t, first ? programs.slice(first) : programs.slice(0, 120)));

test('an async function stores the numbers of its pattern defaults in the same types', t => {
	const types = [], bodies = [], expected = [];
	for (const [, program, ...lines] of programs) {
		if (!/const f = \(n: i32\) => \{[^]*console\.log\(f\([^\n]*\);\s*$/.test(program) || /\b(?:enum|class) /.test(program)) continue;
		const at = program.lastIndexOf('console.log(f('), names = new Set();
		if (/\bf\(/.test(program.slice(0, at))) continue;
		let body = program.slice(0, at).replace('const f = (n: i32) => {', 'const f = async (n: i32) => { await n;') + program.slice(at).replace(/\bf\(/g, 'await f(');
		// Only a module can declare a type.
		body = body.replace(/\binterface (\w+)(?:<\w>)? \{[^}]*\}|\btype (\w+) = [^;]*;/g, (text, ...found) => (names.add(found[0] ?? found[1]), types.push([bodies.length, text]), ''));
		const rename = (text, i) => text.replace(new RegExp(`\\b(?:${[...names].join('|')})\\b(?!')`, 'g'), name => name + i);
		if (names.size) {
			body = rename(body, bodies.length);
			for (const item of types) if (item[0] === bodies.length) item[1] = rename(item[1], bodies.length);
		}
		bodies.push(body);
		expected.push(...lines);
	}
	const functions = bodies.map((body, i) => `async function run${i}(): Promise<void> {${body}}`);
	return compareTyped(t, `${types.map(([, text]) => text).join('\n')}\n${functions.join('\n')}\nasync function main() { ${bodies.map((_, i) => `await run${i}();`).join(' ')} }\nmain();`, expected, () => {});
});

test('a new record beside an existing one keeps the type of its numbers', t => compareAll(t, [
	['map row or new record', `
		interface Row { v: f32 } const rows: Row[] = [{ v: 0.5 }, { v: 4.5 }];
		console.log(rows.map(r => r.v > 3 ? r : { v: 3 }).map(r => r.v / 2).join());
	`, '1.5,2.25'],
	['typed helper resets a row', `
		interface Row { id: i32; t: f32 } function reset(rows: Row[], id: i32): Row[] { return rows.map(r => r.id === id ? { id, t: 0 } : r); } console.log(reset([{ id: 1, t: 0.5 }, { id: 2, t: 2.5 }], 1).map(r => r.t / 2).join());
	`, '0,1.25'],
	['generic value', `
		interface Row { v: f32 } const row: Row = { v: 0.5 };
		function use<T>(x: T): T { return x; } const f = (n: i32) => use(n > 3 ? row : { v: 3 }).v / 2;
		console.log(f(5), f(1));
	`, '0.25 1.5'],
	['generic list', `
		interface Row { v: f32 } const row: Row = { v: 0.5 };
		function last<T>(l: T[]): T { return l[l.length - 1]!; } console.log(last([row, { v: 3 }]).v / 2, last([{ v: 3 }, row]).v / 2);
	`, '1.5 0.25'],
	['generic callback', `
		interface Row { v: f32 } const row: Row = { v: 0.5 };
		function run<T>(f: () => T): T { return f(); } const f = (n: i32) => run(() => n > 3 ? row : { v: 3 }).v / 2;
		console.log(f(5), f(1));
	`, '0.25 1.5'],
	['generic nullable field', `
		interface Row { v: u8 | null } const row: Row = { v: 9 };
		function use<T>(x: T): T { return x; } const f = (n: i32) => (use(n > 3 ? row : { v: 250 }).v ?? 3) + 10;
		console.log(f(5), f(1));
	`, '19 260'],
	['json', `
		interface Row { v: f32 } const row: Row = { v: 0.5 };
		console.log(JSON.stringify([row, { v: 3 }]));
	`, '[{"v":0.5},{"v":3}]'],
	['map entries', `
		interface Row { v: f32 } const row: Row = { v: 0.5 };
		const m = new Map([['a', row], ['b', { v: 3 }]]);
		console.log(m.get('a')!.v / 2, m.get('b')!.v / 2);
	`, '0.25 1.5'],
	['set', `
		interface Row { v: f32 } const row: Row = { v: 0.5 };
		for (const { v } of new Set([row, { v: 3 }])) console.log(v / 2);
	`, '0.25', '1.5'],
	['loop default beside a function', `
		interface Row { w: u8; get: () => string } const row: Row = { w: 200, get: () => 'a' };
		for (const { w = 5 } of [row, { w: 3, get: () => 'c' }]) console.log(w + 100);
	`, '300', '103'],
	['loop defaults f64', `
		interface Row { v: f64; w: f64 } const row: Row = { v: 0.1, w: 0.1 };
		for (const { v = 5, w = 1 } of [row, { v: 0.2, w: 0.2 }]) console.log(v, w);
	`, '0.1 0.1', '0.2 0.2'],
	['loop defaults of nested rows', `
		interface Row { p: { v: f64; w: f64 } } const row: Row = { p: { v: 0.1, w: 0.2 } };
		for (const { p: { v = 5, w = 2 } } of [row, { p: { v: 0.2, w: 0.3 } }]) console.log(v, w);
	`, '0.1 0.2', '0.2 0.3'],
	['loop defaults of a spread list', `
		interface Row { v: f64; w: f64 } const rows: Row[] = [{ v: 0.1, w: 0.1 }];
		for (const { v = 5, w = 1 } of [...rows, { v: 0.2, w: 0.2 }]) console.log(v, w);
	`, '0.1 0.1', '0.2 0.2'],
	['map returns functions', `
		const l = [1, 2].map(i => i === 1 ? () => ({ q: 7 }) : () => ({ q: 0.5 }));
		console.log(l[0]!().q / 2, l[1]!().q / 2);
	`, '3.5 0.25'],
	['map returns records with methods', `
		const l = [1, 2].map(i => i === 1 ? { go() { return { q: 7 }; } } : { go() { return { q: 0.5 }; } });
		for (const f of l) console.log(f.go().q);
	`, '7', '0.5'],
	['map returns readers', `
		const g: f64 = 0.5;
		const l = ['temp', 'volt'].map(name => ({ name, read: name === 'temp' ? () => ({ v: 20 }) : () => ({ v: g }) }));
		for (const s of l) console.log(s.name, s.read().v * 2);
	`, 'temp 40', 'volt 1'],
	['functions in a Map', `
		const m = new Map([['a', () => ({ q: 7 })], ['b', () => ({ q: 0.5 })]]);
		for (const [k, f] of m) console.log(k, f().q * 2);
	`, 'a 14', 'b 1'],
	['set of two types', `
		const f = (b: f32 | null, e: i32) => new Set([b ?? e]);
		console.log([...f(0.5, 3)].map(v => v * 2).join(), [...f(null, 3)].map(v => v * 2).join());
	`, '1 6'],
	['generic record of two types', `
		const keep = <T,>(v: T) => ({ v });
		const f = (b: f32 | null, e: i32) => keep({ x: b ?? e }).v.x;
		console.log(f(null, 3) * 2, f(0.5, 3) * 2);
	`, '6 1'],
	['map record of two types', `
		const f = (b: f32 | null, e: i32, k: string) => new Map([['a', { x: b ?? e }]]).get(k) ?? { x: 0 };
		console.log(f(null, 3, 'a').x * 2, f(0.5, 3, 'a').x * 2, f(0.5, 3, 'z').x * 2);
	`, '6 1 0'],
	['optional record of two types', `
		function f(on: boolean, b: f32 | null, e: i32) { const o = on ? { x: b ?? e } : null; return o ?? { x: 0.5 }; } console.log(f(true, null, 3).x * 2, f(true, 0.5, 3).x * 2, f(false, 0.5, 3).x * 2);
	`, '6 1 1'],
	['variable of two types', `
		function f(on: boolean, b: f32 | null, e: i32) { const base = { x: b ?? e }; const next = on ? base : { x: 3 }; return next.x; } console.log(f(true, null, 3) * 2, f(true, 0.5, 3) * 2, f(false, 0.5, 3) * 2);
	`, '6 1 6'],
	['map field of two types', `
		const f = (b: f32 | null, e: i32) => [1, 2].map(i => ({ r: i === 1 ? { x: b ?? e } : null }));
		for (const o of [...f(null, 3), ...f(0.5, 3)]) console.log((o.r ?? { x: 7 }).x * 2);
	`, '6', '14', '1', '14'],
	['text of two stored types', `
		const base = { n: 1, run: () => 5 };
		const l = [base, { n: 0.5, run: () => 6 }];
		for (const x of l) console.log(x.n, x.n + ' mm', String(x.n), x.n ? 'on' : 'off', x.run());
	`, '1 1 mm 1 on 5', '0.5 0.5 mm 0.5 on 6'],
	['text beside a calculation with another record', `
		const base = { n: 1, run: () => 5 }, k = { n: 4, run: () => 3 };
		const l = [base, { ...base, n: 0.5 }];
		for (const { n, run } of l) console.log(n, run());
		console.log(k.n + 1);
	`, '1 5', '0.5 5', '5'],
	['error from a list pattern', `
		const f = (l: string[]) => { const [k] = l; if (!k) return 'none'; return new Error(k).message; };
		console.log(f(['a']), f([]));
	`, 'a none'],
	['buffer from a list pattern', `
		const f = ([n]: i32[]) => new Uint8Array(n).length + new Float32Array(n).length;
		console.log(f([4]));
	`, '8'],
	['date from a list pattern', `
		const [y, m, d] = '2024-01-02'.split('-').map(x => parseInt(x));
		console.log(Date.UTC(y, m - 1, d));
	`, '1704153600000'],
	['text methods from a list pattern', `
		const f = (l: i32[]) => { const [a, b] = l; return 'abcdef'.slice(a, b) + [5, 6, 7, 8].slice(a, b).join(); };
		console.log(f([1, 3]));
	`, 'bc6,7'],
	['or map interface', `
		interface Row { v: i32; get: () => i32 } const map = new Map<i32, Row>();
		map.set(5, { v: -3, get: () => 5 });
		const f = (n: i32) => [map.get(n) || { v: 6, get: () => 6 }, { v: 3, get: () => 6 }].map(({ v: a = 6 }) => a * 2).join();
		console.log(f(5), f(2));
	`, '-6,6 12,6'],
	['nullish map', `
		const map = new Map<i32, { v: i32; get: () => i32 }>();
		map.set(5, { v: -3, get: () => 5 });
		const f = (n: i32) => [map.get(n) ?? { v: 6, get: () => 6 }, { v: 3, get: () => 6 }].map(({ v: a = 6 }) => a * 2).join();
		console.log(f(5), f(2));
	`, '-6,6 12,6'],
	['or map one', `
		const map = new Map<i32, { v: i32; get: () => i32 }>();
		map.set(5, { v: -3, get: () => 5 });
		const f = (n: i32) => [map.get(n) || { v: 6, get: () => 6 }].map(({ v: a = 6 }) => a * 2).join();
		console.log(f(5), f(2));
	`, '-6 12'],
	['or map name', `
		const map = new Map<i32, { v: i32; get: () => i32 }>();
		map.set(5, { v: -3, get: () => 5 });
		const f = (n: i32) => { const l = [map.get(n) || { v: 6, get: () => 6 }, { v: 3, get: () => 6 }]; return l.map(({ v: a = 6 }) => a * 2).join(); };
		console.log(f(5), f(2));
	`, '-6,6 12,6'],
	['type row const', `
		const row: { v: i32; get: () => i32 } = { v: -3, get: () => 5 };
		const f = (on: boolean) => [on ? row : { v: 6, get: () => 6 }, { v: 3, get: () => 6 }].map(({ v: a = 6 }) => a * 2).join();
		console.log(f(true), f(false));
	`, '-6,6 12,6'],
	['f32 row', `
		const map = new Map<i32, { v: f32; get: () => i32 }>();
		map.set(5, { v: 0.5, get: () => 5 });
		const f = (n: i32) => [map.get(n) || { v: 6, get: () => 6 }].map(({ v: a = 6 }) => a / 4).join();
		console.log(f(5), f(2));
	`, '0.125 1.5'],
	['f32 row fraction default', `
		const map = new Map<i32, { v: f32; get: () => i32 }>();
		map.set(5, { v: 0.5, get: () => 5 });
		const f = (n: i32) => [map.get(n) || { v: 6, get: () => 6 }].map(({ v: a = 0.5 }) => a / 4).join();
		console.log(f(5), f(2));
	`, '0.125 1.5'],
	['loop f32', `
		const map = new Map<i32, { v: f32; get: () => i32 }>();
		map.set(5, { v: 0.5, get: () => 5 });
		for (const { v: a = 6 } of [map.get(2) || { v: 3, get: () => 6 }]) console.log(a / 2);
	`, '1.5'],
	['loop f32 default fraction', `
		const map = new Map<i32, { v: f32; get: () => i32 }>();
		map.set(5, { v: 0.5, get: () => 5 });
		for (const { v: a = 0.5 } of [map.get(2) || { v: 3, get: () => 6 }]) console.log(a / 2);
	`, '1.5'],
	['loop u8', `
		const map = new Map<i32, { v: u8; get: () => i32 }>();
		map.set(5, { v: 200, get: () => 5 });
		for (const { v: a = 6 } of [map.get(5) || { v: 3, get: () => 6 }, { v: 4, get: () => 6 }]) console.log(a + 100);
	`, '300', '104'],
	['list first', `
		const map = new Map<i32, { v: f32; get: () => i32 }>();
		map.set(5, { v: 0.5, get: () => 5 });
		const l = [map.get(2) || { v: 3, get: () => 6 }];
		for (const { v: a = 6 } of l) console.log(a / 2);
	`, '1.5'],
	['const', `
		const map = new Map<i32, { v: f32; get: () => i32 }>();
		map.set(5, { v: 0.5, get: () => 5 });
		const r = map.get(2) || { v: 3, get: () => 6 };
		const { v: a = 6 } = r;
		console.log(a / 2);
	`, '1.5'],
	['generic', `
		const id = <T>(v: T): T => v;
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; const l = [id(o)]; l.push('z'); return l.join() + k; };
		console.log(f(5), f(1));
	`, 'b,z0.5 a,z0.5'],
	['generic const', `
		const id = <T>(v: T): T => v;
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; let l = id(o); l = 'z'; return l + k; };
		console.log(f(5), f(1));
	`, 'z0.5 z0.5'],
	['generic list', `
		const listOf = <T>(v: T): T[] => [v];
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; const l = listOf(o); l.push('z'); return l.join() + k; };
		console.log(f(5), f(1));
	`, 'b,z0.5 a,z0.5'],
	['limited T', `
		const pick = <T extends 'a' | 'b'>(v: T): T => v;
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' as const } : {}; return pick(o) + k; };
		console.log(f(5), f(1));
	`, 'b0.5 a0.5'],
	['exact result', `
		const id = <T>(v: T): T => v;
		const show = (v: 'a' | 'b') => v + '!';
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; return show(id(o)) + k; };
		console.log(f(5), f(1));
	`, 'b!0.5 a!0.5'],
	['twice', `
		const id = <T>(v: T): T => v;
		const f = (n: i32) => { const { o = 'a', k = 0.5 } = n > 3 ? { o: 'b' } : {}; const l = [id(id(o))]; l.push('z'); return l.join() + k; };
		console.log(f(5), f(1));
	`, 'b,z0.5 a,z0.5'],
	['e list', `
		const map = new Map<i32, { l: i32[]; get: () => i32 }>();
		map.set(5, { l: [-12, -12], get: () => 5 });
		const f = (n: i32) => [map.get(n) || { l: [100000, 0], get: () => 6 }, { l: [0, 3], get: () => 6 }].map(({ l: [first = 0] }) => String(first * 2 + 1)).join('|');
		console.log(f(5));
		console.log(f(2));
	`, '-23|1', '200001|1'],
	['f loop', `
		const map = new Map<i32, { l: i32[]; get: () => i32 }>();
		map.set(5, { l: [-12, -12], get: () => 5 });
		for (const { l: [first = 0] } of [map.get(5) || { l: [100000, 0], get: () => 6 }, { l: [0, 3], get: () => 6 }]) console.log(first * 2 + 1);
	`, '-23', '1'],
	['g row name', `
		const row: { l: i32[]; get: () => i32 } = { l: [-12, -12], get: () => 5 };
		console.log([row, { l: [0, 3], get: () => 6 }].map(({ l: [first = 0] }) => first * 2 + 1).join());
	`, '-23,1'],
	['block returns', `
		const l = [1, 2].map(i => { if (i === 1) return () => ({ q: 7 }); return () => ({ q: 0.5 }); });
		console.log(l[0]!().q / 2, l[1]!().q / 2);
	`, '3.5 0.25'],
	['error of a chain', `
		const f = (o: { t: string[] } | null) => { const s = o?.t[0]; return s ? new Error(s).message : 'none'; };
		console.log(f({ t: ['a'] }), f(null));
	`, 'a none'],
	['own optional', `
		const g = (n?: i32) => n ?? 7;
		const f = (l: i32[]) => { const [a] = l; const s: i32 | undefined = a; return g(s) + g(a); };
		console.log(f([2]), f([]));
	`, '4 14'],
	['own optional chain', `
		const g = (n?: i32) => n ?? 7;
		const f = (o: { t: i32[] } | null) => g(o?.t[0]);
		console.log(f({ t: [2] }), f(null));
	`, '2 7'],
	['error from a tested name', `
		const f = (l: string[]) => { const [a] = l; const s: string | undefined = a; if (!s) return ''; return new Error(s).message; };
		console.log(f(['abc']), f([]));
	`, 'abc '],
]));

// Each of these programs prints after its first await.
for (const program of [
	['lists async', `
		const w: i64 = 6;
		async function f(n: i32) { const { l = [7, w + 1], g = (): i32 => 1 } = n > 3 ? { l: [7], g: (): i32 => 2 } : {}; await null; return l[0]! + g(); } async function main() { console.log(await f(5), await f(1)); } main();
	`, '9 8'],
	['loop async', `
		async function main() { for (const { l = [1], g } of [{ l: [0.5], g: (): i32 => 1 }, { g: (): i32 => 2 }]) { await null; console.log(l[0]! / 2, g()); } } main();
	`, '0.25 1', '0.5 2'],
	['awaited record of two types', `
		async function best(on: boolean, fine: f32 | null, coarse: i32) { return on ? { v: fine ?? coarse } : null; } async function main() { for (const on of [true, false]) console.log(((await best(on, null, 3)) ?? { v: 0 }).v * 2, ((await best(on, 0.5, 3)) ?? { v: 0 }).v * 2); } main();
	`, '6 1', '0 0'],
]) test(`${program[0]}: a program that waits keeps the types of its new records`, t => compareAll(t, [program]));

test('a timer takes its delay from a list pattern', () => {
	for (const code of [
		`
			const f = ([ms, n]: i32[]) => { let i = 0; const id = setInterval(() => { if (++i >= n) clearInterval(id); console.log(i); }, ms); };
			f([1, 2]);
		`,
		`
			const waits: i32[][] = [[1, 5], [2, 6]];
			async function main() { for (const [ms, k] of waits) { await new Promise<void>(done => setTimeout(done, ms)); console.log(k); } } main();
		`,
	]) compileSource(code, { fileName: 'app.ts' });
});

test('two stored number types in one place are an error', () => {
	const run = 'const run = () => 1; const h = { x: 9, run };';
	const programs = [
		run + ' const l = [h, { x: 0.5, run }]; console.log(l[1]!.x + 1);',
		run + ' const f = (on: boolean) => { const r = on ? h : { x: 0.5, run }; return r.x + 1; }; console.log(f(true));',
		run + ' const p = [h]; const f = (on: boolean) => { const l = on ? p : [{ x: 0.5, run }]; return l[0]!.x + 1; }; console.log(f(true));',
		run + ' const f = (on: boolean) => { if (on) return h; return { x: 0.5, run }; }; console.log(f(true).x + 1);',
	];
	for (const code of programs) assert.throws(() => compileSource(code, { fileName: 'app.ts' }), /The alternatives store different numeric types\. Give them the same declared type\./);
	// Nothing calculates with the x.
	for (const use of ['r.run()', 'r.x', "r.x + ' mm'", '`${r.x}`', 'r.x ?? 7', "r.x ? 'on' : 'off'"]) compileSource(run + ` const l = [h, { x: 0.5, run }]; for (const r of l) console.log(${use});`, { fileName: 'app.ts' });
	const rows = 'const a = { k: 1 }, b = { k: 0.5 }; const f = (n: i32) => { const { k = 0 } = n > 1 ? a : b; ';
	assert.throws(() => compileSource(rows + 'return k + 1; }; console.log(f(0));', { fileName: 'app.ts' }), /The numeric type of an operand is not known here/);
	compileSource(rows + 'return k; }; console.log(f(0));', { fileName: 'app.ts' });
});

test('a script calls a typed function with call() and apply()', t => compareAll(t, [
	['call-i32', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call({ n: 5 });
		`,
		dev: `
			export function show(this: { n: i32 }): string { return 'n' + this.n; }
		`,
	}, 'n5'],
	['apply-i32', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.apply({ n: 5 }, []);
		`,
		dev: `
			export function show(this: { n: i32 }): string { return 'n' + this.n; }
		`,
	}, 'n5'],
	['call-u8-plus-arg', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call({ n: 5 }, 3);
		`,
		dev: `
			export function show(this: { n: u8 }, k: i32): string { return 'n' + (this.n + k); }
		`,
	}, 'n8'],
	['call-f32', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call({ n: 0.5 });
		`,
		dev: `
			export function show(this: { n: f32 }): string { return 'n' + this.n; }
		`,
	}, 'n0.5'],
	['call-readonly-i32', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call({ n: 5 });
		`,
		dev: `
			export function show(this: { readonly n: i32 }): string { return 'n' + this.n; }
		`,
	}, 'n5'],
	['argument-of-call-is-a-record', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call(null, { n: 5 });
		`,
		dev: `
			export function show(this: null, r: { n: i32 }): string { return 'n' + r.n; }
		`,
	}, 'n5'],
	['call-scalar', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call(null, 5);
		`,
		dev: `
			export function show(this: null, n: i32): string { return 'n' + n; }
		`,
	}, 'n5'],
	['apply-record', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.apply(null, [{ n: 5 }]);
		`,
		dev: `
			export function show(this: null, r: { n: i32 }): string { return 'n' + r.n; }
		`,
	}, 'n5'],
	['call-record-no-this', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call(undefined, { n: 5 });
		`,
		dev: `
			export function show(r: { n: i32 }): string { return 'n' + r.n; }
		`,
	}, 'n5'],
	['call-record-null-this-untyped', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call(null, { n: 5 });
		`,
		dev: `
			export function show(r: { n: i32 }): string { return 'n' + r.n; }
		`,
	}, 'n5'],
	['call-record-1-5', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call(null, { n: 5 });
		`,
		dev: `
			export function show(this: null, r: { n: 1 | 5 }): string { return 'n' + (r.n === 5); }
		`,
	}, 'ntrue'],
	['call-record-optional', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { show } from './dev.js';
			export const run = () => show.call(null, { n: 5 });
		`,
		dev: `
			export function show(this: null, r: { n?: i32 }): string { return 'n' + (r.n ?? 1); }
		`,
	}, 'n5'],
	['method-call-on-ts-class', {
		main: `
			import { run } from './lib.js';
			console.log(run());
		`,
		lib: `
			import { Led } from './dev.js';
			export const run = () => { const a = new Led(); return a.set.call(a, { level: 5 }); };
		`,
		dev: `
			export class Led { level: i32 = 0; set(o: { level: i32 }): string { this.level = o.level; return 'l' + this.level; } }
		`,
	}, 'l5'],
]));

test('a new record has the decimals of the script record that it replaces', t => compareAll(t, [
	['read', {
		main: `
			import { load } from './lib.js';
			const o = load(false) ?? { m: 0.7 };
			console.log(o.m === 0.7, o.m > 0.5, o.m * 2.0);
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, 'true true 1.4'],
	['nested', {
		main: `
			import { load } from './lib.js';
			const o = load(false) ?? { a: { m: 0.7 }, k: 1 };
			console.log('' + o.a.m, o.k);
		`,
		lib: `
			/** @param {boolean} on @returns {{ a: { m: 0.1 | 0.7 }, k: 1 | 2 } | undefined} */
			export const load = on => on ? { a: { m: 0.1 }, k: 2 } : undefined;
		`,
	}, '0.7 1'],
	['mutable', {
		main: `
			import { load } from './lib.js';
			let o = load(false) ?? { m: 0.7 };
			o = { m: 0.1 };
			o.m = 0.7;
			console.log('' + o.m);
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, '0.7'],
	['other-value', {
		main: `
			import { load } from './lib.js';
			const o = load(false) ?? { m: 0.3 };
			console.log('' + o.m);
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, '0.3'],
	['default', {
		main: `
			import { load } from './lib.js';
			const f = (on: boolean) => { const { m = 0.7 } = load(on) ?? {}; console.log('' + m); };
			f(true);
			f(false);
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, '0.1', '0.7'],
	['param-default', {
		main: `
			import { load } from './lib.js';
			const f = (r = load(false) ?? { m: 0.7 }) => console.log('' + r.m);
			f();
			f({ m: 0.1 });
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, '0.7', '0.1'],
	['D1-fallback-decimal-passed-to-script', {
		main: `
			import { load, half } from './lib.js';
			const o = load(false) ?? { m: 0.7 };
			console.log(half(o.m));
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
			/** @param {number} v */
			export const half = v => v / 2;
		`,
	}, '0.35'],
	['D2-fallback-decimal-arithmetic', {
		main: `
			import { load } from './lib.js';
			const o = load(false) ?? { m: 0.7 };
			console.log(o.m * 2.0);
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, '1.4'],
	['D3-fallback-decimal-in-Map', {
		main: `
			import { load } from './lib.js';
			const t = new Map([['a', load()]]);
			const o = t.get('c') ?? { m: 0.7 };
			console.log(o.m * 2.0);
		`,
		lib: `
			/** @returns {{ m: 0.1 | 0.7 }} */
			export const load = () => ({ m: 0.1 });
		`,
	}, '1.4'],
	['D4-fallback-decimal-in-list', {
		main: `
			import { rows } from './lib.js';
			const o = rows.find(r => r.m > 3) ?? { m: 0.7 };
			console.log(o.m * 2.0);
		`,
		lib: `
			/** @type {{ m: 0.1 | 0.7 }[]} */
			export const rows = [{ m: 0.1 }];
		`,
	}, '1.4'],
	['D6-fallback-1-5', {
		main: `
			import { load } from './lib.js';
			const o = load(false) ?? { m: 5 };
			console.log(o.m * 2.0);
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 1 | 5 } | undefined} */
			export const load = on => on ? { m: 1 } : undefined;
		`,
	}, '10'],
	['D7-fallback-to-string', {
		main: `
			import { load } from './lib.js';
			const o = load(false) ?? { m: 0.7 };
			console.log('' + o.m);
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, '0.7'],
	['D8-fallback-used-by-typed-fn', {
		main: `
			import { load } from './lib.js';
			const show = (r: { m: 0.1 | 0.7 }): boolean => r.m === 0.7;
			console.log(show(load(false) ?? { m: 0.7 }), show(load(true) ?? { m: 0.7 }));
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, 'true false'],
	['result', {
		main: `
			import { load } from './lib.js';
			const f = () => load(false) ?? { m: 0.7 };
			const g = async () => load(false) ?? { m: 0.7 };
			console.log('' + f().m);
			g().then(r => console.log('' + r.m));
		`,
		lib: `
			/** @param {boolean} on @returns {{ m: 0.1 | 0.7 } | undefined} */
			export const load = on => on ? { m: 0.1 } : undefined;
		`,
	}, '0.7', '0.7'],
]));

// const [a, ...rest] = [1, 2, 3] makes a list like [2, 3], although TypeScript shows a pair of numbers.
test('the rest of a list pattern is a list with one number type', t => compareAll(t, [
	['c1', `
		const l0: f32[] = [0.5, 1.5];
		const [a, ...more] = l0.length > 3 ? l0 : [1, 2, 3];
		console.log(more.map(x => x / 2).join());
	`, '1,1.5'],
	['c2', `
		const l0: f32[] = [0.5, 1.5];
		const [a, ...more] = l0.length > 3 ? l0 : [1, 2, 3];
		let s: f32 = 0;
		for (const x of more) s += x / 2;
		console.log(s);
	`, '2.5'],
	['c3', `
		const l0: f32[] = [0.5, 1.5];
		const [a, b] = l0.length > 3 ? l0 : [1, 2, 3];
		console.log(a! / 2, b! / 2);
	`, '0.5 1'],
	['c4', `
		const l0: f32[] = [0.5, 1.5];
		const l = l0.length > 3 ? l0 : [1, 2, 3];
		const [a, ...more] = l;
		console.log(more.map(x => x / 2).join());
	`, '1,1.5'],
	['c5', `
		const l0: f32[] = [0.5, 1.5];
		const [a, ...more] = l0.length > 1 ? l0 : [1, 2, 3];
		console.log(more.map(x => x / 2).join());
	`, '0.75'],
	['rest push var', `
		const n = 4;
		const [a, ...rest] = [1, 2, 3];
		rest.push(n);
		console.log(rest.join());
	`, '2,3,4'],
	['rest indexOf', `
		const [a, ...rest] = [1, 2, 3];
		console.log(rest.indexOf(3), rest.includes(2), rest.concat([7]).join());
	`, '1 true 2,3,7'],
	['rest reduce', `
		const [a, ...rest] = [1, 2, 3];
		console.log(rest.reduce((p, q) => p + q, 0), rest.reduce((p, q) => p + q));
	`, '5 5'],
	['rest typed fn', `
		function f(l: i32[]): i32 { return l.length; } const [a, ...rest] = [1, 2, 3];
		console.log(f(rest));
	`, '2'],
	['rest text push', `
		const [a, ...rest] = ['x', 1, 2];
		rest.push(5);
		console.log(rest.join());
	`, '1,2,5'],
	['rest rows push', `
		const [a, ...rest] = [{ v: 1 }, { v: 2 }, { v: 3 }];
		rest.push({ v: 4 });
		console.log(a.v, rest.map(r => r.v).join());
	`, '1 2,3,4'],
	['rest lists', `
		const [a, ...rest] = [[1], [2, 3], [4]];
		rest.push([5]);
		console.log(a!.length, rest.map(r => r.length).join());
	`, '1 2,1,1'],
	['loop rest', `
		for (const [a, ...rest] of [[1, 2, 3], [4, 5, 6]]) { rest.push(7); console.log(a, rest.join(), rest.map(x => x * 2).join()); }
	`, '1 2,3,7 4,6,14', '4 5,6,7 10,12,14'],
	['nested rest', `
		const { l: [a, ...rest] } = { l: [1, 2, 3] };
		rest.push(4);
		console.log(a, rest.join());
	`, '1 2,3,4'],
	['rest with var', `
		const n: f32 = 0.5;
		const [a, ...rest] = [1, n, 3];
		rest.push(4);
		console.log(a, rest.join(), rest.map(x => x / 2).join());
	`, '1 0.5,3,4 0.25,1.5,2'],
	['rest with int var', `
		const n: i32 = 7;
		const [a, ...rest] = [1, n, 2.5];
		rest.push(4);
		console.log(a, rest.join());
	`, '1 7,2.5,4'],
	['rest with calc', `
		const n: i32 = 7;
		const [a, ...rest] = [1, n * 2, 3];
		rest.push(n);
		console.log(a, rest.join(), rest.map(x => x + 1).join());
	`, '1 14,3,7 15,4,8'],
	['rest cond', `
		const on = [1].length > 0;
		const [a, ...rest] = [1, on ? 2 : 3, 4];
		rest.push(5);
		console.log(a, rest.join());
	`, '1 2,4,5'],
	['rest null', `
		const [a, ...rest] = [1, null, 3];
		rest.push(4);
		rest.push(null);
		console.log(a, rest.join('-'));
	`, '1 -3-4-'],
	['rest f64', `
		const n: f64 = 0.1;
		const [a, ...rest] = [1, n, 3];
		rest.push(4);
		console.log(a, rest.join(), rest.map(x => x / 2).join());
	`, '1 0.1,3,4 0.05,1.5,2'],
	['rest ints read', `
		const [a, ...rest] = [1, 2, 3];
		const x = rest[1]!;
		console.log(x * 2, rest.length, rest.slice(1).join(), rest.at(-1));
	`, '6 2 3 3'],
	['rest types mix', `
		const n: i32 = 4;
		const m: f32 = 0.5;
		const [a, ...rest] = [1, n, m];
		console.log(a, rest.join(), rest[0]! / 8);
	`, '1 4,0.5 0.5'],
	['rest types mix push', `
		const n: i32 = 4;
		const m: f32 = 0.5;
		const [a, ...rest] = [1, n, m];
		rest.push(1);
		console.log(a, rest.join());
	`, '1 4,0.5,1'],
	['rest enum number', `
		enum E { A = 1, B = 2 } const [a, ...rest] = [E.A, E.B, 3];
		rest.push(E.B);
		console.log(a, rest.join());
	`, '1 2,3,2'],
	['rest functions', `
		const [a, ...rest] = [() => 1, () => 2, () => 3];
		console.log(a(), rest.map(f => f()).join());
	`, '1 2,3'],
	['rest mixed num text', `
		const [a, ...rest] = [1, 'x', 2.5, 3];
		for (const r of rest) console.log(typeof r === 'string' ? r : r / 2);
	`, 'x', '1.25', '1.5'],
	['rest records with fn', `
		const [a, ...rest] = [{ v: 1, go: () => 1 }, { v: 2, go: () => 2 }];
		console.log(a.go(), rest.map(r => r.go() + r.v).join());
	`, '1 4'],
]));
