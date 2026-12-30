// SilicTS direct fields of record literals that differ. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAll } from './compare-programs.mjs';
import { generalAccesses } from './general-accesses.mjs';
import { compareTyped } from './typed-executors.mjs';

test('literals that differ share direct fields', () => {
	const direct = (type, literals, body) => assert.equal(generalAccesses(`${type}
		const l: R[] = [${literals}]; let s: f64 = 0; for (const r of l) { ${body} } console.log(s);`), 0, literals);
	direct('interface R { x: i32; y: i32 | null }', '{ x: 1, y: null }, { x: 2, y: 5 }', 's += r.x; if (r.y !== null) s += r.y; r.y = r.x; r.x++;');
	direct('interface R { x: i32; y: i32 | null }', '{ x: 1, y: 1 }, { x: 2, y: 5 }', 's += r.x + (r.y ?? 3); r.y = null;');
	direct('interface R { x: f64; y: string }', `{ x: 1, y: 'a' }, { y: 'b', x: 2 }`, 's += r.x + r.y.length; r.x *= 2;');
	direct('interface R { x: i32; y?: i32 }', '{ x: 1 }, { x: 2, y: 5 }', 's += r.x * (r.y ?? 3); r.y = r.x;');
	direct('interface R { x: i32; y?: i32 }', '{ x: 1 }, { x: 2 }', 's += r.x * (r.y ?? 3); r.y = r.x;');
	// An empty literal lacks every field.
	direct('interface R { x?: i32; y?: i32 }', '{ x: 1 }, { y: 2, x: 3 }, {}', 's += (r.x ?? 5) * (r.y ?? 3); r.y = 1;');
	direct('interface R { x?: i32; y?: string }', '{}, {}', `s += (r.x ?? 5) + (r.y ?? 'ab').length; r.x = 1; r.y = 'c';`);
	assert.equal(generalAccesses(`interface R { w?: i32; h?: i32; t?: string } const area = (o: R = {}): i32 => (o.w ?? 1) * (o.h ?? 2) + (o.t ?? '').length; let s: i32 = 0;
		for (let i: i32 = 0; i < 9; i++) s += area() + area({ w: i }) + area({ h: 2, w: 3 }) + area({ t: 'abc' }); console.log(s);`), 0);
	direct(`type R = { kind: 'a'; x: i32 } | { kind: 'b'; y: f64; z: f64 }`, `{ kind: 'a', x: 5 }, { y: 0.5, kind: 'b', z: 3 }`,
		`if (r.kind === 'a') { s += r.x; r.x++; } else s += r.y * r.z;`);
	// The keys stay as they are if the program lists them. The common fields are still direct.
	direct('interface R { x: i32; y: i32 | null }', '{ x: 1, y: null }, { y: 5, x: 2 }', 's += r.x + (r.y ?? 3) + JSON.stringify(r)!.length; r.x++;');
	assert.equal(generalAccesses(`interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1 }, { y: 5, x: 2 }]; let s: i32 = 0;
		for (const r of l) { s += r.x + (r.y ?? 3); r.x++; } console.log(s, JSON.stringify(l));`), 1);
});

test('one place holds a number, null and other values', t => compareAll(t, [
	['null-number', `interface R { x: i32; last: i32 | null } const l: R[] = [{ x: 1, last: null }, { x: 2, last: 5 }]; let s: i32 = 0;
		for (const r of l) { s += r.x; if (r.last !== null) s += r.last; r.last = r.x; } for (const r of l) s += r.last ?? 100; console.log(s);`,
	'11'],
	['late-null', `interface R { x: i32; v: i32 | null } const l: R[] = [{ x: 1, v: 3 }, { x: 2, v: 5 }]; let s: i32 = 0; for (const r of l) s += r.x + (r.v ?? 0); l[0].v = null;
		for (const r of l) s += r.x + (r.v ?? 100); console.log(s);`,
	'119'],
	['bool-null', `interface R { x: i32; t: boolean | null } const l: R[] = [{ x: 1, t: true }, { x: 2, t: null }]; let s: i32 = 0;
		for (const r of l) s += r.t === null ? 10 : r.t ? r.x : 0; console.log(s);`,
	'11'],
	['f32-null', `interface R { v: f32 | null; w: f32 } const l: R[] = [{ v: 0.1, w: 2 }, { v: null, w: 0.5 }, { w: 0.3, v: 0.25 }]; let s: f32 = 0;
		for (const r of l) if (r.v !== null) s += r.v * r.w; console.log(s);`,
	'0.275'],
	['sum-types', `interface R { v: f64 | null; w: f64 } const l: R[] = [{ v: 1, w: 2 }, { v: null, w: 0.5 }, { v: 0.25, w: 3 }]; let s: f64 = 0;
		for (const r of l) if (r.v !== null) s += r.v * r.w; console.log(s);`,
	'2.75'],
	['mixed-numbers', `interface A { v: i32; k: string } interface B { v: f64; k: string } const l: (A | B)[] = [{ v: 1, k: 'a' }, { k: 'b', v: 2.5 }]; let s: f64 = 0;
		for (const r of l) s += r.v; console.log(s);`,
	'3.5'],
	['union-number-text', `type V = i32 | string; interface R { v: V; k: i32 } const l: R[] = [{ v: 1, k: 1 }, { v: 'a', k: 2 }];
		for (const r of l) { if (typeof r.v === 'string') r.v = r.v.length; else r.v = String(r.v) + '!'; } for (const r of l) console.log(r.v, r.k);`,
	'1! 1', '1 2'],
	['nested-null', `interface N { v: i32; next: N | null } let head: N | null = null; for (let i: i32 = 0; i < 5; i++) head = { v: i, next: head }; let s: i32 = 0;
		for (let n = head; n; n = n.next) s = s * 3 + n.v; console.log(s); const one: N = { next: null, v: 9 }; one.next = head; console.log(one.next!.v, one.v);`,
	'426', '4 9'],
	['undefined-literal-reader', `interface R { x: i32; y: i32 | undefined; z: string | undefined } const l: R[] = [{ x: 1, y: undefined, z: undefined }, { z: 'a', y: 2, x: 2 }]; let s: i32 = 0;
		for (const r of l) { s += r.y ?? 100; s += r.z === undefined ? 1000 : r.z.length; r.y = r.x; r.z = r.z === undefined ? 'q' : undefined; }
		for (const r of l) console.log(r.x, r.y, r.z ?? '-'); console.log(s);`,
	'1 1 q', '2 2 -', '1103'],
	['visible-null', `interface R { x: i32; y: i32 | null } const l: R[] = [{ x: 1, y: 2 }, { y: null, x: 4 }];
		for (const r of l) { r.x += 1; console.log(r.x * 10 + (r.y ?? 7), JSON.stringify(r)); r.y = r.y === null ? 5 : null; } console.log(JSON.stringify(l));`,
	'22 {"x":2,"y":2}', '57 {"y":null,"x":5}', '[{"x":2,"y":null},{"y":5,"x":5}]'],
	['visible-loop', `interface R { x: i32; o: { v: i32 } | null; list: i32[] } const l: R[] = [{ x: 1, o: { v: 5 }, list: [1, 2, 3] }, { list: [4, 5], x: 2, o: null }]; let s: i32 = 0;
		for (let k: i32 = 0; k < 3; k++) for (const r of l) { for (const v of r.list) s += v * r.x; if (r.o) { r.o.v += k; s += r.o.v; } } console.log(s, JSON.stringify(l));`,
	'91 [{"x":1,"o":{"v":8},"list":[1,2,3]},{"list":[4,5],"x":2,"o":null}]'],
]));

test('the properties run in the order of the source', t => compareAll(t, [
	['effects-order', `let n: i32 = 0; const next = (s: string): i32 => { console.log(s); return ++n; }; interface R { x: i32; y: i32; z: i32 }
		const l: R[] = [{ x: next('x'), y: next('y'), z: next('z') }, { z: next('z2'), y: next('y2'), x: next('x2') }]; for (const r of l) console.log(r.x, r.y, r.z);`,
	'x', 'y', 'z', 'z2', 'y2', 'x2', '1 2 3', '6 5 4'],
	['visible-order', `interface R { x: i32; y: i32 } const l: R[] = [{ x: 1, y: 2 }, { y: 3, x: 4 }]; for (const r of l) { r.x += 1; console.log(r.x * 10 + r.y, JSON.stringify(r)); }`,
	'22 {"x":2,"y":2}', '53 {"y":3,"x":5}'],
	['this-order', `interface C { n: i32; step: i32; tick: (this: C) => void } function tick(this: C): void { this.n += this.step; }
		const l: C[] = [{ n: 1, step: 2, tick }, { step: 5, n: 1, tick }, { tick, n: 0, step: 7 }]; for (const c of l) { c.tick(); c.tick(); }
		for (const c of l) console.log(c.n);`,
	'5', '11', '14'],
	['many-orders', `interface R { a: i32; b: f64; c: string; d: boolean }
		const l: R[] = [{ a: 1, b: 2.5, c: 'x', d: true }, { d: false, c: 'yy', b: 1, a: 2 }, { b: 0.5, d: true, a: 3, c: '' }, { c: 'zzz', a: 4, d: false, b: 8 }];
		let s: f64 = 0; for (let k: i32 = 0; k < 3; k++) for (const r of l) { if (r.d) s += r.a * r.b; else s -= r.c.length; r.d = !r.d; r.a++; r.b *= 0.5; r.c += 'q'; }
		console.log(s, l[3].c, l[2].a, l[1].b);`,
	'11 zzzqqq 6 0.125'],
	['return-orders', `interface P { x: f64; y: f64 } const mk = (i: i32): P => i % 2 === 0 ? { x: i, y: 1 } : { y: i, x: 2.5 }; let s: f64 = 0;
		for (let i: i32 = 0; i < 5; i++) { const p = mk(i); s = s * 2 + p.x - p.y; } console.log(s);`,
	'2'],
	['parameter-literal-orders', `interface P { x: f64; y: f64 } const len = (p: P): f64 => p.x * p.x + p.y * p.y; let s: f64 = 0;
		for (let i: i32 = 0; i < 5; i++) { s += len({ x: i, y: 1 }); s += len({ y: i, x: 2.5 }); } console.log(s);`,
	'96.25'],
	['nested-literals', `interface P { x: f64; y: f64 } interface S { p: P; q: P | null } const l: S[] = [{ p: { x: 1, y: 2 }, q: null }, { q: { y: 1, x: 5 }, p: { y: 9, x: 8 } }];
		let s: f64 = 0; for (const r of l) { s += r.p.x - r.p.y; if (r.q) s += r.q.x * r.q.y; r.q = r.p; r.p = { y: 0.5, x: 0.25 }; }
		for (const r of l) s += r.p.x * 10 + r.q!.y; console.log(s);`,
	'19'],
	['element-names', `interface R { 'a-b': i32; 'c d'?: string; 1: i32 } const l: R[] = [{ 'a-b': 1, 1: 5 }, { 1: 7, 'c d': 'x', 'a-b': 2 }]; let s: i32 = 0;
		for (const r of l) { s += r['a-b'] * r[1]; r['a-b']++; console.log(r['c d'] ?? '-'); } l[0]['c d'] = 'w'; console.log(s, l[0]['c d'], l[1]['a-b'], JSON.stringify(l));`,
	'-', 'x', '19 w 3 [{"1":5,"a-b":2,"c d":"w"},{"1":7,"c d":"x","a-b":3}]'],
	['getter-literal', `const l = [{ x: 1, get y(): i32 { return this.x * 2; } }, { x: 2, get y(): i32 { return 5; } }]; for (const r of l) { r.x += 1; console.log(r.x, r.y); }`,
	'2 4', '3 5'],
]));

test('a missing key stays missing', t => compareAll(t, [
	['missing', `interface R { w: i32; h?: i32 } const l: R[] = [{ w: 1 }, { w: 2, h: 3 }]; let s: i32 = 0; for (const r of l) s += r.w * (r.h ?? 1); l[0].h = 7;
		for (const r of l) s += r.w * (r.h ?? 1); console.log(s);`,
	'20'],
	['visible-missing', `interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1, y: 2 }, { x: 4 }];
		for (const r of l) { r.x += 1; console.log(r.x * 10 + (r.y ?? 7), JSON.stringify(r), Object.keys(r).length); } l[1].y = 9; console.log(JSON.stringify(l), l[1].y);`,
	'22 {"x":2,"y":2} 2', '57 {"x":5} 1', '[{"x":2,"y":2},{"x":5,"y":9}] 9'],
	['for-in', `interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1, y: 2 }, { x: 4 }]; let s: i32 = 0; for (const r of l) { s += r.x; for (const k in r) console.log(k); }
		l[1].y = 3; for (const k in l[1]) console.log(k); console.log(s);`,
	'x', 'y', 'x', 'x', 'y', '5'],
	['default-pattern', `interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1, y: 2 }, { x: 4 }]; let s: i32 = 0; for (const { x, y = 50 } of l) s += x * y; console.log(s); const { y = 3 }
		= l[1]; console.log(y);`,
	'202', '3'],
	['optional-write', `interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1 }, { x: 4 }]; for (const r of l) { if (r.x > 2) r.y = r.x; } let s: i32 = 0; for (const r of l) s += r.y ?? 1;
		console.log(s, l[0].y === undefined, l[1].y);`,
	'5 true 4'],
	['optional-text', `interface R { x: i32; name?: string } const l: R[] = [{ x: 1, name: 'ab' }, { x: 4 }]; for (const r of l) console.log(r.x, r.name ?? 'none', r.name?.length ?? -1);
		l[1].name = 'q'; l[1].name += 'w'; console.log(l[1].name);`,
	'1 ab 2', '4 none -1', 'qw'],
	['optional-function', `interface R { x: i32; f?: (n: i32) => i32 } const l: R[] = [{ x: 1, f: n => n * 2 }, { x: 4 }]; for (const r of l) console.log(r.x, r.f?.(r.x) ?? 0);
		l[1].f = n => n * 3; for (const r of l) console.log(r.f!(r.x));`,
	'1 2', '4 0', '2', '12'],
	['compound-optional', `interface R { x: i32; y?: i32 | null } const l: R[] = [{ x: 1 }, { x: 4, y: 4 }, { y: null, x: 3 }]; for (const r of l) { r.y ??= 10; r.y! += 1; }
		for (const r of l) console.log(r.x, r.y);`,
	'1 11', '4 5', '3 11'],
	['or-assign', `interface R { x: i32; y?: i32; z: i32 | null } const l: R[] = [{ x: 1, z: null }, { x: 2, y: 0, z: 0 }, { z: 5, y: 5, x: 3 }];
		for (const r of l) { r.y ||= 7; r.z &&= r.z + 1; r.z ??= 40; } for (const r of l) console.log(r.x, r.y, r.z);`,
	'1 7 40', '2 7 0', '3 5 6'],
	['bool-optional', `interface R { on?: boolean; x: i32 } const l: R[] = [{ x: 1 }, { x: 2, on: true }, { on: false, x: 3 }]; let s: i32 = 0;
		for (const r of l) { if (r.on) s += r.x; if (r.on === false) s += 100; if (r.on === undefined) s += 1000; r.on = !r.on; } for (const r of l) console.log(r.x, r.on);
		console.log(s);`,
	'1 true', '2 false', '3 true', '1102'],
	['enum-optional', `enum C { A = 1, B = 5 } interface R { c?: C; x: i32 } const l: R[] = [{ x: 1 }, { x: 2, c: C.B }, { c: C.A, x: 3 }]; let s: i32 = 0;
		for (const r of l) { switch (r.c) { case C.A: s += 1; break; case C.B: s += 10; break; default: s += 100; } } l[0].c = C.A; console.log(s, l[0].c === C.A);`,
	'111 true'],
	['many-missing', `interface R { a: i32; b?: i32; c?: i32; d?: i32; e?: i32; f?: i32; g?: string }
		const l: R[] = [{ a: 1 }, { a: 2, b: 3, c: 4, d: 5, e: 6, f: 7, g: 'g' }, { f: 9, a: 3 }]; let s: i32 = 0;
		for (const r of l) s += r.a + (r.b ?? 1) * (r.c ?? 2) + (r.d ?? 3) * (r.e ?? 4) + (r.f ?? 5) + (r.b ?? 0); console.log(s, l[1].g, l[2].g ?? 'no'); l[0].g = 'x';
		l[0].d = 8; console.log(l[0].g, l[0].d, JSON.stringify(l[0].a));`,
	'100 g no', 'x 8 1'],
	['delete', `interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1, y: 2 }, { x: 4 }]; delete l[0].y; for (const r of l) console.log(r.x, r.y ?? 'none'); l[0].y = 7;
		console.log(l[0].y);`,
	'1 none', '4 none', '7'],
	['pattern-write', `interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1 }, { x: 4, y: 4 }]; ({ a: l[0].y, b: l[0].x } = { a: 5, b: 6 }); console.log(l[0].x, l[0].y);
		for (const r of l) { r.y = (r.y ?? 0) + 1; r.x++; } console.log(l[0].x, l[0].y, l[1].x, l[1].y);`,
	'6 5', '7 6 5 5'],
	['visible-add-key', `interface R { x: i32; t: string; y?: i32 } const l: R[] = [{ x: 1, t: 'a' }, { t: 'b', x: 2, y: 3 }];
		for (const r of l) { r.x += 1; r.y = (r.y ?? 0) + r.x; r.t += '!'; r.x *= 2; console.log(r.x, r.y, r.t, JSON.stringify(r)); }`,
	'4 2 a! {"x":4,"t":"a!","y":2}', '6 6 b! {"t":"b!","x":6,"y":6}'],
	['visible-add-text', `interface R { x: i32; name?: string; tags: string[] } const l: R[] = [{ x: 1, tags: [] }, { x: 2, tags: ['q'], name: 'n' }];
		for (const r of l) { r.name ??= 'def' + String(r.x); r.tags.push(r.name); } console.log(JSON.stringify(l));
		for (const r of l) for (const k of Object.keys(r)) console.log(k); console.log(l[0].name, l[1].tags.length);`,
	'[{"x":1,"tags":["def1"],"name":"def1"},{"x":2,"tags":["q","n"],"name":"n"}]', 'x', 'tags', 'name', 'x', 'tags', 'name', 'def1 2'],
	['loop-unchanged-record', `interface R { n: i32; list: i32[]; extra?: i32[] } const a: R = { n: 0, list: [1, 2, 3] } , b: R = { extra: [9], list: [7], n: 1 };
		const run = (r: R): i32 => { let s: i32 = 0; for (let i: i32 = 0; i < 10; i++) { s += r.list[i % r.list.length]; if (r.extra) s += r.extra[0]; r.n++; } return s; };
		console.log(run(a), run(b), a.n, b.n); a.extra = [100]; console.log(run(a));`,
	'19 160 10 11', '1019'],
	['loop-changed-record', `interface R { n: i32; list: i32[]; next?: R } const a: R = { n: 0, list: [1, 2, 3] } , b: R = { next: a, list: [7], n: 1 }; a.next = b; let r = a, s: i32 = 0;
		for (let i: i32 = 0; i < 10; i++) { s = s * 2 + r.list[0]; r = r.next!; if (i === 5) r.list = [50]; } console.log(s);`,
	'3559'],
	['recursion', `interface T { v: i32; kids?: T[] } const build = (d: i32): T => d === 0 ? { v: 1 } : { kids: [build(d - 1), build(d - 1)], v: d };
		const sum = (t: T): i32 => { let s = t.v; if (t.kids) for (const k of t.kids) s += sum(k); return s; }; const t = build(4); console.log(sum(t)); t.kids![0].kids = [];
		console.log(sum(t), JSON.stringify(build(1)));`,
	'42', '26 {"kids":[{"v":1},{"v":1}],"v":1}'],
	['param-default', `interface O { w?: i32; h?: i32; t?: string } const area = (o: O): i32 => (o.w ?? 10) * (o.h ?? 20) + (o.t?.length ?? 0); let s: i32 = 0;
		for (let i: i32 = 0; i < 3; i++) s += area({ w: i }) + area({ h: i, t: 'abc' }) + area({}) + area({ t: 'x', h: 2, w: 3 }); console.log(s);`,
	'720'],
	['map-filter', `interface R { x: i32; y?: i32 } const a: R[] = [1, 2, 3].map(x => x === 2 ? { x, y: x * 2 } : { x }); const b = a.filter(r => r.y !== undefined); b[0].x = 100;
		let s: i32 = 0; for (const r of a) s += r.x * (r.y ?? 10); console.log(s, b.length, a.reduce((t, r) => t + (r.y ?? 0), 0), a.find(r => r.x === 3)?.y ?? 'none');`,
	'440 1 4 none'],
	['class-field', `interface R { x: i32; y?: i32 }
		class A { rows: R[] = []; last: R | null = null; add(r: R): void { this.last = r; this.rows.push(r); } sum(): i32 { let s: i32 = 0; for (const r of this.rows) s += r.x * (r.y ?? 3); return s; } }
		const a = new A(); a.add({ x: 1 }); a.add({ y: 5, x: 2 }); a.last!.y = 7; console.log(a.sum(), a.last!.y);`,
	'17 7'],
	['try', `interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1, y: 2 }, { x: 4 }]; let s: i32 = 0;
		for (const r of l) { try { if (r.y === undefined) throw new Error('no'); s += r.y; } catch (e) { s += 100 * r.x; r.y = 1; } finally { s += r.y ?? 1000; } }
		console.log(s);`,
	'405'],
]));

test('an empty literal lacks every field', t => compareAll(t, [
	['options', `interface O { w?: i32; h?: i32; t?: string } function area(o: O = {}): i32 { const s = (o.w ?? 1) * (o.h ?? 2) + (o.t ?? '').length; o.w = 100; return s; } let s: i32 = 0;
		for (let i: i32 = 0; i < 9; i++) s += area() + area({ w: i }) + area({ h: 2, w: 3 }) + area({ t: 'abc' }) + area({}); console.log(s);`,
	'207'],
	['late-fields', `interface P { x: i32 } interface C { p?: P; n?: i32; t?: string } const c: C = {}; function get(): P { return c.p ??= { x: 3 }; } get().x++; get().x++; c.n = (c.n ?? 0) + get().x;
		c.t = 'a'; c.t += 'b'; c.n++; console.log(c.n, c.t, c.p === get());`,
	'6 ab true'],
	['visible', `interface O { a?: i32; b?: string } const l: O[] = [{}, { a: 1 }, { b: 'x', a: 2 }]; for (const o of l) { console.log(JSON.stringify(o), Object.keys(o).length, 'a' in o, o.a ?? -1, o.b ?? '-'); o.b = 'n'; }
		console.log(JSON.stringify(l)); for (const o of l) for (const k in o) console.log(k);`,
	'{} 0 false -1 -', '{"a":1} 1 true 1 -', '{"b":"x","a":2} 2 true 2 x', '[{"b":"n"},{"a":1,"b":"n"},{"b":"n","a":2}]', 'b', 'a', 'b', 'b', 'a'],
	['union', `type U = { k: 'a'; n: i32; m: f64 } | { k: 'b'; t: string } | { k?: undefined }; const l: U[] = [{ k: 'a', n: 1, m: 0.5 }, { k: 'b', t: 'x' }, {}]; let s: f64 = 0;
		for (let i: i32 = 0; i < 3; i++) for (const u of l) { if (u.k === 'a') { s += u.n * u.m; u.n++; } else if (u.k === 'b') { s += u.t.length; u.t += 'y'; } else s += 100; } console.log(s);`,
	'309'],
	['visible-union', `type U = { k: 'a'; n: i32; m: f64 } | { k: 'b'; t: string } | { k?: undefined }; const l: U[] = [{ k: 'a', n: 1, m: 0.5 }, { k: 'b', t: 'x' }, {}]; let s: f64 = 0;
		for (const u of l) { if (u.k === 'a') { s += u.n * u.m; u.n++; } else if (u.k === 'b') s += u.t.length; else s += 100; } console.log(s, JSON.stringify(l));`,
	'101.5 [{"k":"a","n":2,"m":0.5},{"k":"b","t":"x"},{}]'],
	['many-fields', `interface O { a?: i32; b?: i32; c?: i32; d?: i32; e?: i32; f?: string }
		function f(o: O = {}): i32 { const r = (o.a ?? 1) + (o.b ?? 2) + (o.c ?? 3) + (o.d ?? 4) + (o.e ?? 5) + (o.f ?? '').length; o.e = r; o.f = 'q' + r; o.a = 2; return r + (o.e ?? 0) + (o.a ?? 0) + o.f.length; }
		console.log(f(), f({ a: 5 }), f({ f: 'abc', b: 1 }), f({}), f({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 'x' }));`,
	'35 43 39 35 37'],
	['copy', `interface O { a?: i32; b?: string } const d: O = {}; const e: O = { ...d, a: 1 }; const f: O = { ...e, ...d }; d.b = 'x'; console.log(JSON.stringify(d), JSON.stringify(e), JSON.stringify(f)); Object.assign(d, { a: 4 });
		console.log(d.a ?? 0, Object.keys(d).join());`,
	'{"b":"x"} {"a":1} {"a":1}', '4 b,a'],
	['collections', `interface O { a?: i32; t?: string } const m = new Map<string, O>([['x', {}], ['y', { a: 1 }]]), d: Record<string, O> = {}; for (const [k, o] of m) { o.a = (o.a ?? 5) + 1; o.t = k; d[k] = o; }
		d['z'] = {}; for (const k in d) console.log(d[k].a ?? 0, d[k].t ?? '-');`,
	'6 x', '2 y', '0 -'],
	['nested', `interface I { v?: i32 } interface O { i: I; j?: I } const l: O[] = [{ i: {} }, { i: { v: 1 }, j: {} }, { j: { v: 3 }, i: {} }]; let s: i32 = 0;
		for (const o of l) { s = s * 3 + (o.i.v ?? 7) + (o.j?.v ?? 5); o.i.v = s; if (o.j) o.j.v = 1; o.j = o.i; } console.log(s, l[0].j!.v ?? 0, l[2].i.v ?? 0);`,
	'136 12 136'],
	['functions', `interface O { f?: (x: i32) => i32; a?: i32 } const l: O[] = [{}, { f: x => x + 1 }]; let s: i32 = 0; for (const o of l) { s += o.f?.(4) ?? 100; if (o.f) s += o.f(1); o.f = x => x * 2; s += o.f(7); } console.log(s);`,
	'135'],
	['promises', `interface O { a?: i32; t?: string } async function f(o: O = {}): Promise<O> { await Promise.resolve(); o.a = (o.a ?? 1) * 2; return o; }
		for (const o of await Promise.all([f(), f({ a: 4 }), f({ t: 'x' })])) console.log(o.a ?? 0, o.t ?? '-');`,
	'2 -', '8 -', '2 x'],
	['script', { main: `import { draw, state } from './lib.js'; interface O { size?: f64; color?: string } const l: O[] = [{}, { size: 3 }, { color: 'r' }]; for (const o of l) console.log(draw(o), o.size ?? 0); console.log(draw(), state.n, state.last);`,
		lib: `export const state = {}; state.n = 0; state.last = 'none';
			/** @param {{ size?: number, color?: string }} [o] */
			export function draw(o = {}) { state.n += 1; state.last = o.color || 'k'; o.size = (o.size || 0) + 1; return state.last + o.size; }` },
	'k1 1', 'k4 4', 'r1 1', 'k1 4 k'],
]));

test('another value behind the type of a record keeps the ordinary access', async t => {
	await compareAll(t, [
		['static-fields', `interface N { size: i32 | null; label?: string } class A { static size: i32 | null = 3; static label?: string; } class B extends A {} const l: N[] = [{ size: null }, A, { size: 4, label: 'x' }, B];
			for (const n of l) { console.log(n.size ?? -1, n.label ?? '-'); n.size = 9; } console.log(A.size, B.size);`,
		'-1 -', '3 -', '4 x', '9 -', '9 9'],
		['static-objects', `interface P { x: i32 } interface N { p: P; make: () => i32 } class A { static p: P = { x: 3 }; static make: () => i32 = () => 4; } const l: N[] = [{ p: { x: 1 }, make: () => 5 }, A];
			for (const n of l) { n.p.x++; console.log(n.p.x, n.make()); n.p = { x: 9 }; } console.log(A.p.x);`,
		'2 5', '4 4', '9'],
		['static-name', `interface N { readonly name: string } class A { static readonly name: string = 'own'; } const l: N[] = [{ name: 'a' }, A]; for (const n of l) console.log(n.name);`,
		'a', 'own'],
		['empty-options', `interface N { size?: i32 } class A { static size?: i32; } class H { n: N; constructor(n: N = {}) { this.n = n; } grow(): i32 { this.n.size = (this.n.size ?? 0) + 1; return this.n.size; } }
			function grow(n: N = {}): i32 { n.size = (n.size ?? 0) + 1; return n.size; } console.log(grow(), grow({ size: 4 }), grow(A), new H().grow(), new H(A).grow(), A.size ?? 0);`,
		'1 5 1 1 2 2'],
		['texts', `interface E {} interface N { readonly tag?: string } const e: E = 'abc', es: E[] = ['abc', { tag: 'x' }, {}], l: N[] = [{ tag: 'x' }, {}], n: N = e, ns: readonly N[] = es; l.push(n);
			for (const x of l) console.log(x.tag ?? '-'); for (const x of ns) console.log(x.tag ?? '-');`,
		'x', '-', '-', '-', 'x', '-'],
		['joined-texts', `interface E {} interface N { readonly tag?: string } function count(e: E): i32 { const list = ['abc', e]; const ns: readonly N[] = list; let c: i32 = 0; for (const x of ns) c += x.tag ? 1 : 2; return c; }
			function either(b: boolean, e: E): E { return b ? 'abc' : e; } const m: N = either(true, {}), n: N = either(false, { tag: 'y' }); console.log(count({}), count({ tag: 'x' }), m.tag ?? '-', n.tag ?? '-');`,
		'4 3 - y'],
		['tuples-and-lists', `interface E {} interface N { readonly tag?: string } const pair: [i32, i32] = [1, 2], list: i32[] = [1]; list.push(3); const p: E = pair, q: E = list; const l: N[] = [{ tag: 'x' }, {}], a: N = p, b: N = q; l.push(a); l.push(b);
			for (const x of l) console.log(x.tag ?? '-'); console.log(pair[1] + list.length);`,
		'x', '-', '-', '-', '4'],
		['script', { main: `import { mk, Shape } from './lib.js'; interface N { readonly tag?: string } interface S { size: f64 } const l: readonly N[] = [mk(1), mk(2), {}, { tag: 'z' }]; for (const x of l) console.log(x.tag ?? '-');
				const s: S[] = [{ size: 1 }, Shape]; for (const x of s) { x.size++; console.log(x.size); }`,
			lib: `/** @param {number} i @returns {{}} */ export function mk(i) { return i === 1 ? 'abc' : { tag: 'x' }; }
				export class Shape { static size = 4; }` },
		'-', 'x', '-', 'z', '2', '5'],
	]);
	// A type that leaves out the other values keeps the direct fields.
	assert.equal(generalAccesses(`interface P { x?: i32; y: string } type U = P | (() => P); const f = (): P => ({ y: 'f', x: 5 }); const l: U[] = [{ y: 'a' }, f, { x: 1, y: 'b' }];
		for (const u of l) { const p = typeof u === 'function' ? u() : u; p.x = (p.x ?? 0) + 1; console.log(p.x, p.y); }`), 0);
	assert.equal(generalAccesses(`interface E {} interface P { x: i32; tag?: string } const e: E = 'abc', l: P[] = [{ x: 1 }, { x: 2, tag: 'a' }]; for (const p of l) { p.x++; console.log(p.x, p.tag ?? '-', e === l); }`), 0);
});

test('the members of a union share a layout', t => compareAll(t, [
	['tagged', `type E = { kind: 'key'; code: i32 } | { kind: 'move'; x: i32; y: i32 }; const l: E[] = [{ kind: 'key', code: 3 }, { kind: 'move', x: 1, y: 2 }]; let s: i32 = 0;
		for (const e of l) if (e.kind === 'key') s += e.code; else s += e.x * e.y; console.log(s);`,
	'5'],
	['tagged-write', `type E = { kind: 'a'; n: i32 } | { kind: 'b'; t: string; n: f64 }; const l: E[] = [{ kind: 'a', n: 3 }, { kind: 'b', t: 'x', n: 2.5 }];
		for (const e of l) { if (e.kind === 'a') e.n += 1; else { e.n *= 2; e.t += '!'; } } for (const e of l) console.log(e.kind, e.n, e.kind === 'b' ? e.t : '');`,
	'a 4 ', 'b 5 x!'],
	['tagged-switch', `type S = { kind: 'c'; r: f64 } | { kind: 'q'; w: f64; h: f64 } | { kind: 'n' }; const l: S[] = [{ kind: 'c', r: 1.5 }, { kind: 'q', w: 2, h: 3.5 }, { kind: 'n' }];
		const area = (s: S): f64 => { switch (s.kind) { case 'c': return s.r * s.r; case 'q': return s.w * s.h; case 'n': return 0; } }; let t: f64 = 0;
		for (const s of l) t += area(s); console.log(t);`,
	'9.25'],
	['tagged-replace', `type E = { kind: 'a'; n: i32 } | { kind: 'b'; t: string }; const l: E[] = [{ kind: 'a', n: 3 }];
		for (let i: i32 = 0; i < 4; i++) { const e = l[0]; if (e.kind === 'a') { console.log(e.n); l[0] = { kind: 'b', t: 'q' + String(e.n) }; } else { console.log(e.t); l[0] = { kind: 'a', n: i }; } }`,
	'3', 'q3', '1', 'q1'],
	['visible-tagged', `type E = { kind: 'a'; n: i32 } | { kind: 'b'; t: string; n: f64 }; const l: E[] = [{ kind: 'a', n: 3 }, { n: 2.5, kind: 'b', t: 'x' }];
		for (const e of l) { if (e.kind === 'a') e.n += 1; else { e.n *= 2; e.t += '!'; } } console.log(JSON.stringify(l));
		for (const e of l) console.log(e.kind, e.n, e.kind === 'b' ? e.t.length : -1);`,
	'[{"kind":"a","n":4},{"n":5,"kind":"b","t":"x!"}]', 'a 4 -1', 'b 5 2'],
	['generic', `interface R<T> { v: T; n?: i32 } const box = <T>(v: T, n: i32): R<T> => n > 1 ? { n, v } : { v };
		const a = [box<i32>(1, 1), box<i32>(2, 2)], b = [box('a', 3), box('b', 0)]; for (const r of a) console.log(r.v + 1, r.n ?? 0);
		for (const r of b) console.log(r.v + 'x', r.n ?? 0);`,
	'2 0', '3 2', 'ax 3', 'bx 0'],
	['conditional-literal', `let on = false; const pick = (n: i32) => n > 1 ? { a: n, b: 'x' } : { a: n, b: null }; let s: i32 = 0;
		for (let i: i32 = 0; i < 4; i++) { const r = pick(i); s += r.a + (r.b === null ? 10 : r.b.length); on = !on; } console.log(s, on);`,
	'28 false'],
]));

test('scripts hold records that differ', t => compareAll(t, [
	['missing', { main: `import { run } from './lib.js'; run();`,
		lib: `export function run() { const l = [{ x: 1, y: 2 }, { x: 4 }, { y: null, x: 2.5 }]; let s = 0; for (const r of l) { s += r.x + (r.y ?? 7); console.log(r.y === undefined, r.y === null, typeof r.y); } l[1].y = 3.5; console.log(s, l[1].y); for (const r of l) s += r.x * (r.y ?? 7); console.log(s); }` },
	'false false number', 'true false undefined', 'false true object', '23.5 3.5', '57'],
	['in', { main: `import { run } from './lib.js'; run();`,
		lib: `export function run() { const l = [{ x: 1, y: 2, z: 3 }, { z: 1, x: 4 }]; for (const r of l) { console.log('y' in r, Object.hasOwn(r, 'y'), Object.keys(r).join()); for (const k in r) console.log(k); r.y = 5; r.x += r.y; console.log('y' in r, r.x, JSON.stringify(r)); } }` },
	'true true x,y,z', 'x', 'y', 'z', 'true 6 {"x":6,"y":5,"z":3}', 'false false z,x', 'z', 'x', 'true 9 {"z":1,"x":9,"y":5}'],
	['method', { main: `import { run } from './lib.js'; run();`,
		lib: `export function run() { const l = [{ x: 1, get() { return this.x + 1; } }, { get() { return this.x * 9; }, x: 4 }]; for (const r of l) { r.x += 1; console.log(r.get(), r.x); } }` },
	'3 2', '45 5'],
	['cast', { main: `import { run } from './lib.js'; run();`,
		lib: `/** @typedef {{ x: number, y?: number }} R */
			export function run() { /** @type {R[]} */ const l = [{ x: 1, y: 3 }, { x: 4 }]; let s = 0; for (const r of l) { if (r.y) s += r.y * 2; else s -= r.x; } console.log(s); const p = l[1]; p.y = 9; console.log(l[1].y, p.y === l[1].y); }` },
	'2', '9 true'],
	['kinds', { main: `import { run } from './lib.js'; run();`,
		lib: `export function run() { const l = [{ v: 1 }, { v: 'a' }, { v: true }, { v: null }, { v: [1, 2] }]; for (const r of l) console.log(typeof r.v, String(r.v)); let s = 0; for (const r of l) if (typeof r.v === 'number') s += r.v; console.log(s); }` },
	'number 1', 'string a', 'boolean true', 'object null', 'object 1,2', '1'],
	['typed-reader', { main: `import { rows } from './lib.js'; interface R { x: f64; y?: f64 } let s: f64 = 0; const l: R[] = rows; for (const r of l) s += r.x * (r.y ?? 2); l[1].y = 3;
		for (const r of l) s += r.x * (r.y ?? 2); console.log(s);`,
		lib: `/** @type {{ x: number, y?: number }[]} */ export const rows = [{ x: 1, y: 2 }, { x: 4 }, { y: 1.5, x: 2 }];` },
	'30'],
	['writes-typed', { main: `import { fill } from './lib.js'; interface R { x: f64; y: f64 | null } const l: R[] = [{ x: 1, y: null }, { y: 2, x: 3 }]; fill(l); let s: f64 = 0;
		for (const r of l) s += r.x * (r.y ?? 2); console.log(s);`,
		lib: `/** @param {{ x: number, y: number | null }[]} l */ export function fill(l) { for (const r of l) { r.x += 0.5; r.y = r.y === null ? 4 : null; } }` },
	'13'],
	['shared-widths', { main: `import { pick } from './lib.js'; type M = 1 | 5; interface R { m: M; n: f64 | null } const l: R[] = [{ m: 1, n: null }, { n: 2.5, m: 5 }]; let s: f64 = 0;
		for (const r of l) s += r.m * (r.n ?? 3); console.log(s, pick(l)); l[0].m = 5; console.log(l[0].m === l[1].m, pick(l));`,
		lib: `/** @param {{ m: 1 | 5, n: number | null }[]} l */ export function pick(l) { let s = 0; for (const r of l) { s += r.m === 5 ? 10 : r.m; s += r.n ?? 0; } return s; }` },
	'15.5 13.5', 'true 22.5'],
	['shared-script-rows', { main: `import { rows } from './lib.js'; type M = 1 | 5; interface R { m: M; n: f64 | null } const l: R[] = [{ n: 4, m: 5 }]; for (const r of rows) l.push(r); let s: f64 = 0;
		for (const r of l) s += r.m * (r.n ?? 3); console.log(s, l[0].m === l[2].m);`,
		lib: `/** @type {{ m: 1 | 5, n: number | null }[]} */ export const rows = [{ m: 1, n: null }, { n: 2.5, m: 5 }];` },
	'35.5 true'],
]));

test('an optional chain finds undefined for a missing record and for a missing field', t => compareAll(t, [
	['number', `interface Led { id: i32; pin?: i32 } const l: Led[] = [{ id: 1, pin: 4 }, { id: 2 }]; for (const id of [1, 2, 3]) { const x = l.find(x => x.id === id); console.log(x?.pin ?? -1, x?.pin === undefined, x?.id ?? 0); }`,
		'4 false 1', '-1 true 2', '-1 true 0'],
	['boolean', `interface Led { id: i32; on?: boolean } const l: Led[] = [{ id: 1, on: true }, { id: 2 }, { id: 4, on: false }]; for (const id of [1, 2, 3, 4]) { const x = l.find(x => x.id === id); console.log(x?.on ?? 'none', x?.on ? 1 : 0); }`,
		'true 1', 'none 0', 'none 0', 'false 0'],
	['deeper', `interface P { n?: i32 } interface Led { id: i32; p?: P } const l: Led[] = [{ id: 1, p: { n: 4 } }, { id: 2 }, { id: 4, p: {} }]; for (const id of [1, 2, 3, 4]) { const x = l.find(x => x.id === id); console.log(x?.p?.n ?? -1, (x?.p?.n ?? 2) * 2); }`,
		'4 8', '-1 4', '-1 4', '-1 4'],
	['store', `interface Led { id: i32; pin?: i32 } const l: Led[] = [{ id: 1, pin: 4 }, { id: 2 }]; for (const id of [1, 2, 3]) { const x = l.find(x => x.id === id); if (x) x.pin = (x?.pin ?? 1) + 1; console.log(x?.pin ?? -1); } console.log(JSON.stringify(l));`,
		'5', '2', '-1', '[{"id":1,"pin":5},{"id":2,"pin":2}]'],
	['result', `interface Led { id: i32; pin?: i32 } const search = (id: i32): Led | undefined => { for (const led of [{ id: 1, pin: 4 }, { id: 2 }]) if (led.id === id) return led; return undefined; }; console.log(search(1)?.pin ?? -1, search(2)?.pin ?? -1, search(3)?.pin ?? -1);`,
		'4 -1 -1'],
]));

test('a read of a missing number stops the program', async t => {
	const source = 'interface R { x: i32; y?: i32 } const l: R[] = [{ x: 1, y: 2 }, { x: 3 }]; for (const r of l) console.log(r.x + r.y!);';
	await compareTyped(t, source, ['3'], () => {}, 'panic: unwrap of null or undefined');
});

test('a function near the register limit keeps its large literals', { timeout: 300_000 }, t => {
	const list = (n, text) => Array.from({ length: n }, (_, i) => text(i));
	const program = (live, wide, type, value) => `const id = (n: i32): i32 => n < 0 ? id(n + 1) : n; const all: { ${list(wide, i => `f${i}: ${i % 5 === 2 ? type : 'i32'}`).join('; ')} }[] = [];
		function f(): i32 { ${list(live, i => `const a${i} = id(${i});`).join(' ')} all.push({ ${list(wide, i => `f${i}: ${i % 5 === 2 ? value : ''}id(${i})`).join(', ')} });
			return ${list(live, i => `a${i}`).join(' + ')}; }
		console.log(f(), all[0].f3 + all[0].f${wide - 1}, all[0].f2); all[0].f1 += 5; console.log(JSON.stringify(all)!.length);`;
	return compareAll(t, [
		['numbers', program(185, 60, 'i32', ''), '17020 62 2', '523'],
		['texts', program(236, 12, 'string', `'q' + `), '27730 14 q2', '97'],
	]);
});
