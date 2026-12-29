// SilicTS direct fields of records whose keys the program lists. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset } from './package-sections.mjs';

/** The number of reads and stores that find a field by its name, in the whole program or one function. */
function generalAccesses(source, only) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
	return sourceMap.functions.filter(({ name }) => !only || name === only).reduce((sum, { id }) => {
		const start = instructionOffset(binary, id);
		for (let i = 0; i < binary.readUInt32LE(start - 4); i++) {
			const at = start + i * 8;
			if (binary[at] === OP.VALUE_OP && [VALUE.GET, VALUE.SET].includes(binary.readUInt16LE(at + 2))) sum++;
		}
		return sum;
	}, 0);
}

const rows = `interface R { q: i32; r: i32; name: string }
	const l: R[] = []; for (let i: i32 = 0; i < 4; i++) l.push({ q: i, r: i * 2, name: 'n' + i });
	let s: i32 = 0; for (const x of l) { s += x.q * x.r + x.name.length; x.q += 1; } console.log(s);`;

test('a use that lists the keys of records leaves their fields direct', () => {
	assert.equal(generalAccesses(rows), 0);
	for (const use of ['JSON.stringify(l)', 'JSON.stringify(l[0])', 'JSON.stringify({ all: l })', 'Object.keys(l[1]).length', `'q' in l[0]`,
		`Object.hasOwn(l[2], 'name')`]) assert.equal(generalAccesses(`${rows} console.log(${use});`), 0, use);
	assert.equal(generalAccesses(`${rows} console.error(l[0]);`), 0);
	// The nested records and the instances of a class have the same proof.
	assert.equal(generalAccesses(`const a = { rows: [{ q: 1 }, { q: 2 }], at: { x: 1.5 } }; for (const r of a.rows) { r.q += 1; a.at.x += r.q; } console.log(JSON.stringify([a]));`), 0);
	assert.equal(generalAccesses(`class P { x: i32 = 1; constructor(public y: i32) {} sum(): i32 { return this.x + this.y; } } const l = [new P(2), new P(3)];
		function run(): i32 { let s: i32 = 0; for (const p of l) { p.x += 1; s += p.x * p.sum(); } return s; } console.log(run(), JSON.stringify(l), run());`, 'run'), 0);
	// Object.assign changes the record.
	assert.ok(generalAccesses(`${rows} console.log(Object.assign(l[0], { q: 5 }).q);`) > 0);
});

test('listed records keep their keys, order and values', t => compareAll(t, [
	['rows', `interface R { q: i32; r: i32 } const l: R[] = []; for (let i: i32 = 0; i < 8; i++) l.push({ q: i, r: i * 2 });
		function sum(): i32 { let s: i32 = 0; for (const x of l) { s += x.q * x.r; x.q += 1; } return s; }
		console.log(sum()); console.log(JSON.stringify(l[0])); console.log(sum(), JSON.stringify(l[7]));`,
	'280', '{"q":1,"r":0}', '336 {"q":9,"r":14}'],
	['nested', `interface R { q: i32; r: i32 } interface B { rows: R[]; name: string } const b: B = { rows: [{ q: 1, r: 2 }, { q: 3, r: 4 }], name: 'x' };
		function sum(): i32 { let s: i32 = 0; for (const x of b.rows) { s += x.q * x.r; x.r += 1; } return s; }
		console.log(sum(), JSON.stringify(b), sum(), JSON.stringify({ rows: b.rows }));`,
	'14 {"rows":[{"q":1,"r":3},{"q":3,"r":5}],"name":"x"} 18 {"rows":[{"q":1,"r":4},{"q":3,"r":6}]}'],
	['tests', `interface R { b: i32; a: string } const l: R[] = [{ b: 1, a: 'x' }, { b: 2, a: 'yy' }]; let s: i32 = 0; for (const x of l) s += x.b + x.a.length;
		console.log(s, 'b' in l[0], 'c' in l[0], Object.hasOwn(l[1], 'a'), Object.hasOwn(l[1], 'zz'), Object.keys(l[0]).join()); let t = ''; for (const k in l[1]) t += k; console.log(t);
		for (const k of ['a', 'c']) console.log(k in l[0], Object.hasOwn(l[0], k));`,
	'6 true false true false b,a', 'ba', 'true true', 'false false'],
	['added', `interface R { a: i32; b?: i32; c?: string } const l: R[] = [{ a: 1 }, { a: 2 }]; l[0].c = 'x'; l[0].b = 5; l[1].b = 6; l[1].c = 'y';
		let s: i32 = 0; for (const r of l) s += r.a + (r.b ?? 0); console.log(s, JSON.stringify(l), Object.keys(l[1]).join(), 'b' in l[0]);`,
	'14 [{"a":1,"c":"x","b":5},{"a":2,"b":6,"c":"y"}] a,b,c true'],
	['numbers', `const o = { 2: 'a', 1: 'b', x: 'c' }, l = [o]; for (const r of l) console.log(r[2] + r[1] + r.x);
		console.log(JSON.stringify(l), Object.keys(o).join()); let t = ''; for (const k in o) t += k; console.log(t);`,
	'abc', '[{"1":"b","2":"a","x":"c"}] 1,2,x', '12x'],
	['between', `interface R { a: i32; t: string } const l: R[] = []; for (let i: i32 = 0; i < 3; i++) { l.push({ a: i, t: 'r' + i }); l[i].a *= 3; console.log(JSON.stringify(l[i])); l[i].t += '!'; }
		console.log(JSON.stringify(l));`,
	'{"a":0,"t":"r0"}', '{"a":3,"t":"r1"}', '{"a":6,"t":"r2"}', '[{"a":0,"t":"r0!"},{"a":3,"t":"r1!"},{"a":6,"t":"r2!"}]'],
	['functions', `interface R { n: i32; f: () => i32 } const l: R[] = [{ n: 1, f: () => 5 }, { n: 2, f: () => 6 }]; let s: i32 = 0; for (const r of l) s += r.n * r.f();
		console.log(s, JSON.stringify(l), Object.keys(l[0]).join());`,
	'17 [{"n":1},{"n":2}] n,f'],
	['tree', `interface N { v: i32; kids: N[] } const root: N = { v: 1, kids: [{ v: 2, kids: [] }, { v: 3, kids: [{ v: 4, kids: [] }] }] };
		const sum = (n: N): i32 => { let s = n.v; for (const k of n.kids) s += sum(k); return s; };
		console.log(sum(root), JSON.stringify(root.kids[1])); root.kids[0].v = 9; console.log(sum(root), JSON.stringify(root.kids));`,
	'10 {"v":3,"kids":[{"v":4,"kids":[]}]}', '17 [{"v":9,"kids":[]},{"v":3,"kids":[{"v":4,"kids":[]}]}]'],
	['lists', `const o = { l: [1.5, 2.5] }; let s: f64 = 0; for (const x of o.l) s += x; o.l.push(3.5); o.l[0] = 9; console.log(s, JSON.stringify(o), o.l.map(x => x * 2).join());
		const l = ['a', 'b']; console.log(Object.keys(l).join(), 0 in l, 5 in l); const n = [1, 2, 3]; console.log(Object.keys(n).join(), n.map(x => x + 1).join()); for (const i in n) console.log(i);`,
	'4 {"l":[9,2.5,3.5]} 18,5,7', '0,1 true false', '0,1,2 2,3,4', '0', '1', '2'],
]));

test('listed instances keep the keys of their class', t => compareAll(t, [
	['private', `class P { #z: i32 = 7; x: i32; constructor(x: i32) { this.x = x; } add(): void { this.#z += this.x; } get z(): i32 { return this.#z; } }
		const l = [new P(2), new P(3)]; for (const p of l) p.add();
		console.log(JSON.stringify(l), l[0].z, l[1].z, Object.keys(l[0]).join(), 'z' in l[0], '#z' in l[0], Object.hasOwn(l[0], 'x'));`,
	'[{"x":2},{"x":3}] 9 10 x true false true'],
	['unread', `class P { private z: i32 = 7; w: string = 'q'; x: i32; constructor(x: i32) { this.x = x; } } const l = [new P(2), new P(3)]; let s: i32 = 0; for (const p of l) s += p.x;
		console.log(JSON.stringify(l), s, Object.keys(l[0]).join(), 'w' in l[1]);`,
	'[{"z":7,"w":"q","x":2},{"z":7,"w":"q","x":3}] 5 z,w,x true'],
	['derived', `class A { constructor(public b: i32, private a: string, readonly c: boolean) {} t(): string { return this.a; } }
		class B extends A { d: i32 = 4; constructor(public e: i32) { super(e + 1, 'q' + e, true); } }
		const l: A[] = [new A(1, 'x', false), new B(5)]; let s: i32 = 0; for (const p of l) s += p.b;
		console.log(JSON.stringify(l), s, l.map(p => p.t()).join()); let t = ''; for (const k in l[1]) t += k; console.log(t);`,
	'[{"b":1,"a":"x","c":false},{"b":6,"a":"q5","c":true,"e":5,"d":4}] 7 x,q5', 'baced'],
	['accessor', `class P { x: i32 = 1; get y(): i32 { return this.x * 2; } } const l = [new P()]; l[0].x += 2;
		console.log(JSON.stringify(l), l[0].y, 'y' in l[0], Object.hasOwn(l[0], 'y'), Object.keys(l[0]).join());`,
	'[{"x":3}] 6 true false x'],
	['inside', `class P { x: i32 = 1; sum(): i32 { return this.x; } } const o = { p: new P(), q: [new P()] }; o.p.x = 4; o.q[0].x += 2;
		console.log(JSON.stringify(o), o.p.sum() + o.q[0].sum());`,
	'{"p":{"x":4},"q":[{"x":3}]} 7'],
]));

test('scripts list and change the records of a typed module', t => compareAll(t, [
	['typed', { main: `import { show, bump } from './lib.js'; interface R { a: f64; b: string } const l: R[] = [{ a: 1.5, b: 'x' }]; bump(l[0]); console.log(show(l), l[0].a + 1, JSON.stringify(l[0]));`,
		lib: `/** @param {{ a: number, b: string }[]} l */ export function show(l) { return JSON.stringify(l) + Object.keys(l[0]).join(); }
			/** @param {{ a: number, b: string }} r */ export function bump(r) { r.a += 1; r.b += 'y'; }` },
	'[{"a":2.5,"b":"xy"}]a,b 3.5 {"a":2.5,"b":"xy"}'],
	['script', { main: `import { make, total } from './lib.js'; const l = [make(1), make(2)]; console.log(JSON.stringify(l), total(l), l[1].n + 0.5);`,
		lib: `/** @param {number} n */ export function make(n) { return { n, half: n / 2 }; }
			/** @param {{ n: number, half: number }[]} l */ export function total(l) { let s = 0; for (const r of l) { s += r.n + r.half; r.n = r.n * 2; } return s; }` },
	'[{"n":1,"half":0.5},{"n":2,"half":1}] 4.5 4.5'],
]));
