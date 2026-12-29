// SilicTS reads that need no general operation. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { compareAll } from './compare-programs.mjs';
import { packageSections } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

/** Counts the general reads by name, the direct reads and the checks for a missing value in one function. */
function reads(source, name, files) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', files, expandCalls: false });
	const counts = { named: 0, direct: 0, checks: 0 };
	let at = packageSections(binary).functions + 2, found = false;
	for (const fn of validateSourceMap(sourceMap, binary).functions) {
		const count = binary.readUInt32LE(at + 4), own = fn.name === name || fn.name.startsWith(`${name}_`);
		found ||= own;
		if (own) for (let pc = 0; pc < count; pc++) {
			const from = at + 8 + pc * 8, op = binary[from];
			counts.named += op === OP.VALUE_OP && binary.readUInt16LE(from + 2) === VALUE.GET;
			counts.direct += op === OP.FIELD_GET;
			counts.checks += op === OP.UNWRAP;
		}
		at += 8 + count * 8;
	}
	assert(found, name);
	return counts;
}

test('an assertion checks nothing that the read has checked', () => {
	const checks = (type, use, list) => reads(`interface N { v: i32; next?: N }
		export function f(list: ${type}): i32 { let sum: i32 = 0; for (let i = 0; i < list.length; i++) ${use} return sum; }
		console.log(f(${list}), f(${list}));`, 'f').checks;
	assert.equal(checks('i32[]', 'sum += list[i]!;', '[1, 2]'), 0);
	assert.equal(checks('u8[]', 'sum += list[i]!;', '[1, 2]'), 0);
	assert.equal(checks('boolean[]', 'if (list[i]!) sum++;', '[true]'), 0);
	assert.equal(checks('i32[]', 'list[i]!++;', '[1, 2]'), 0);
	assert.equal(checks('i32[][]', 'sum += list[i]![0]!;', '[[1], [2]]'), 0);
	assert.equal(checks('N[]', 'sum += list[i]!.v;', '[{ v: 1 }]'), 0);
	assert.equal(checks('N[]', 'list[i]!.v++;', '[{ v: 1 }]'), 0);
	assert.equal(checks('((v: i32) => i32)[]', 'sum = list[i]!(sum);', '[v => v + 1]'), 0);
	// These values can be missing.
	assert.equal(checks('(i32 | undefined)[]', 'sum += list[i]!;', '[1, undefined]'), 1);
	assert.equal(checks('(N | null)[]', 'sum += list[i]!.v;', '[{ v: 1 }, null]'), 1);
	assert.equal(checks('N[]', 'sum += list[i]!.next!.v;', '[{ v: 1, next: { v: 2 } }]'), 1);
	assert.equal(checks('Map<i32, i32>[]', 'sum += list[i]!.get(1)!;', '[new Map<i32, i32>()]'), 1);
	assert.equal(checks('i32[]', 'sum += (list.length > 1 ? list[i] : list[0])!;', '[1, 2]'), 1);
});

test('an element without a value stops at its assertion', () => {
	// The program shows N for each element. The variable gets its value later.
	const early = `interface N { v: i32 }
		let early: N; const list: N[] = [];
		function add() { list.push(early); } add(); early = { v: 1 };`;
	assert.equal(reads(`${early} export function first() { return list[0]!; } console.log(first() === early);`, 'first').checks, 1);
});

test('asserted reads keep their results in native code', t => compareAll(t, [
	['numbers of each kind', `
		function a(l: u8[]) { let s: u32 = 0; for (let i = 0; i < l.length; i++) s += l[i]!; return s; }
		function b(l: f64[]) { let s: f64 = 0; for (let i = 0; i < l.length; i++) s += l[i]!; return s; }
		function c(l: f32[]) { let s: f32 = 0; for (let i = 0; i < l.length; i++) s += l[i]!; return s; }
		function d(l: i64[]) { let s: i64 = 0; for (let i = 0; i < l.length; i++) s += l[i]!; return s; }
		function e(l: boolean[]) { let s = 0; for (let i = 0; i < l.length; i++) if (l[i]!) s++; return s; }
		console.log(a([1, 255, 3]), b([0.5, 2.25]), c([1.5, 2.5]), String(d([5, 6])), e([true, false, true]));`, '259 2.75 4 11 2'],
	['records', `
		interface N { v: i32; w: i32 }
		const nodes: N[] = [{ v: 1, w: 2 }, { v: 3, w: 4 }];
		function sum(list: N[]) { let s = 0; for (let i = 0; i < list.length; i++) s += list[i]!.v * list[i]!.w; return s; }
		console.log(sum(nodes)); nodes.push({ v: 5, w: 6 }); console.log(sum(nodes));
		nodes[0]!.v = 9; nodes[1]!.w++; nodes[2]!.v += 3; console.log(sum(nodes));`, '14', '44', '81'],
	['updates', `const l = [1, 2, 3]; l[0]!++; l[1]! += 5; --l[2]!; l[0]! *= 7; console.log(l.join());`, '14,7,2'],
	['nested lists and functions', `
		const g = [[1, 2], [3, 4]], f = [(x: i32) => x + 1, (x: i32) => x * 2];
		let n = 0; for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) n += g[y]![x]!;
		for (let i = 0; i < f.length; i++) n = f[i]!(n);
		console.log(n);`, '22'],
	['a choice', `function f(a: i32[], b: i32 | undefined, c: boolean) { return (c ? a[0] : b)! + 1; } console.log(f([1], 5, true), f([1], 5, false));`, '2 6'],
]));

for (const [name, source, output, trap] of [
	['past the end', 'function at(l: i32[], i: i32) { return l[i]!; } console.log(at([1, 2], 1)); console.log(at([1, 2], 2));', ['2'], 'panic: index 2.0 outside sequence of length 2'],
	['stored undefined', 'const l: (i32 | undefined)[] = [1, undefined]; function at(i: i32) { return l[i]!; } console.log(at(0)); console.log(at(1));', ['1'], 'panic: unwrap of null or undefined'],
	['early value', 'interface N { v: i32 } let n: N; const l: N[] = []; function add() { l.push(n); } add(); n = { v: 1 }; console.log(l.length); console.log(l[0]!.v);', ['1'], 'panic: unwrap of null or undefined'],
	['key of a map', 'const m = new Map<string, i32>([["a", 5]]); console.log(m.get("a")!); console.log(m.get("b")!);', ['5'], 'panic: unwrap of null or undefined'],
]) test(`an asserted read stops the program: ${name}`, t => compareTyped(t, source, output, () => {}, trap));

test('each step of an optional chain reads a direct field', () => {
	const step = (use, name = 'Step_go') => reads(`interface R { v: i32; w: string; list: i32[]; get: (by: i32) => i32; next: R | null }
		class Step { count: i32 = 1; row: R | null; next: Step | null; constructor(row: R | null, next: Step | null) { this.row = row; this.next = next; }
			go(l: Step[], r: R): i32 { return ${use}; } }
		const row = (v: i32, next: R | null): R => ({ v, w: 'a', list: [v], get: by => by + 1, next });
		const all: Step[] = []; for (let i: i32 = 0; i < 4; i++) all.push(new Step(i % 2 ? null : row(i, row(5, null)), i > 1 ? all[0] : null));
		for (const step of all) console.log(step.go(all, row(7, null)));`, name);
	assert.deepEqual(step('r.next?.v ?? 0'), { named: 0, direct: 2, checks: 0 });
	assert.deepEqual(step('this.row?.v ?? 0'), { named: 0, direct: 2, checks: 0 });
	assert.deepEqual(step('this.next?.row?.next?.v ?? 0'), { named: 0, direct: 4, checks: 0 });
	assert.deepEqual(step('l[0].next?.count ?? 0'), { named: 0, direct: 2, checks: 0 });
	assert.deepEqual(step('this.row?.get(3) ?? 0'), { named: 0, direct: 2, checks: 0 });
	assert.deepEqual(step('this.row?.list[0] ?? 0'), { named: 0, direct: 2, checks: 0 });
	assert.deepEqual(step('this.row?.next!.v ?? 0'), { named: 0, direct: 3, checks: 1 });
	// An assertion checks the value after the direct read.
	assert.deepEqual(step('this.count > 8 ? r.next!.v : 0'), { named: 0, direct: 3, checks: 1 });
	assert.deepEqual(step('this.count > 8 ? this.next!.row!.next!.v : 0'), { named: 0, direct: 5, checks: 3 });
	assert.deepEqual(step('this.count!'), { named: 0, direct: 1, checks: 0 });
	// Behind the test of a chain.
	assert.deepEqual(step('r.next?.v ? r.next.v++ : 0'), { named: 0, direct: 4, checks: 0 });
	// The record has another layout in one place, so the key decides.
	assert.equal(reads(`interface R { v: i32; w?: i32; next: R | null } const a: R = { v: 1, next: null }, b: R = { v: 2, w: 3, next: a };
		export function f(r: R): i32 { return r.next?.v ?? 0; } console.log(f(a), f(b));`, 'f').named, 2);
	// A getter can stand behind the name.
	assert.equal(reads(`class A { next: A | null = null; get v(): i32 { return 1; } } class B extends A { override get v(): i32 { return 2; } }
		export function f(a: A): i32 { return a.next?.v ?? 0; } const a = new A(), b = new B(); a.next = b; console.log(f(a), f(b));`, 'f').direct, 1);
});

test('optional chains keep their results in native code', t => compareAll(t, [
	['a linked list', `
		interface N { v: i32; next: N | null }
		const l: N[] = []; for (let i = 0; i < 4; i++) l.push({ v: i, next: i % 2 ? l[i - 1] : null });
		let s = 0; for (const n of l) s += (n.next?.v ?? 100) + (n.next?.next?.v ?? 1000);
		for (let i = 0; i < l.length; i++) { const n = l[i]; if (n.next?.v) n.next.v += 10; }
		console.log(s, l.map(n => n.v).join());`, '4202 0,1,12,3'],
	['a record that is missing in a whole loop', `
		interface N { v: i32; w: { q: i32 }; next: N | null }
		function f(a: N | null, n: i32) { let s = 0; for (let i = 0; i < n; i++) s += (a?.v ?? 1) + (a?.w.q ?? 2); return s; }
		function g(a: N, n: i32) { let s = 0; for (let i = 0; i < n; i++) { s += a.next?.v ?? 1; if (i === 2) a.next = null; } return s; }
		const x: N = { v: 5, w: { q: 7 }, next: null }, y: N = { v: 2, w: { q: 1 }, next: x };
		console.log(f(null, 3), f(x, 3), f(null, 0), g(x, 5), g(y, 5));`, '9 36 0 5 17'],
	['functions behind a chain', `
		interface A { v: i32; f: (x: i32) => i32; g: (() => i32) | null }
		const l: (A | null)[] = [{ v: 1, f: x => x + 1, g: null }, null, { v: 2, f: x => x * 2, g: () => 9 }];
		for (const a of l) console.log(a?.f(5) ?? -1, a?.g?.() ?? -2, a?.v ?? -3);`, '6 -2 1', '-1 -2 -3', '10 9 2'],
	['instances', `
		class B { cb: ((v: i32) => i32) | null; n: B | null = null; c = 0; constructor(cb: ((v: i32) => i32) | null) { this.cb = cb; }
			press(v: i32) { this.c++; return this.n?.cb?.(v) ?? this.cb?.(v) ?? -1; } }
		const a = new B(x => x + 1), b = new B(null); b.n = a;
		console.log(a.press(1), b.press(2), b.n?.c, a.n?.c ?? 'none', b.n?.press(4), a.n?.press(4) ?? 'none');`, '2 3 1 none 5 none'],
	['stores between the reads', `
		interface R { v: i32; s: string; n: R | null }
		const a: R = { v: 1, s: 'a', n: null }, b: R = { v: 2, s: 'b', n: a };
		async function f(r: R) { const old = r.n?.v ?? 0; await null; return old + (r.n?.v ?? 0); }
		const p = f(b); a.v = 5; for (const r of [a, b]) if (r.n?.s !== undefined) r.n.s += 'x';
		console.log(a.s, b.s, b.n?.s.length, a.n?.s.length ?? 'none'); console.log(await p, await f(a));`, 'ax b 2 none', '6 0'],
]));

test('an object pattern reads direct fields', () => {
	const pattern = (use, name = 'f') => reads(`interface R { v: i32; w: string; n: { k: i32 }; o: i32 | undefined }
		const row = (v: i32): R => ({ v, w: 'a', n: { k: v }, o: v > 1 ? v : undefined }), list = [row(1), row(2)];
		class S { x: i32; y = 2; constructor(x: i32) { this.x = x; } sum(): i32 { const { x, y } = this; return x + y; } }
		const all = [new S(1), new S(2)]; for (const s of all) console.log(s.sum());
		export function f(list: R[], all: S[]): i32 { let sum: i32 = 0; ${use} return sum; }
		console.log(f(list, all), f(list, all));`, name);
	const direct = count => ({ named: 0, direct: count, checks: 0 });
	assert.deepEqual(pattern('for (const { v, w: text } of list) sum += v + text.length;'), direct(2));
	assert.deepEqual(pattern('for (let i = 0; i < list.length; i++) { const { v, n: { k } } = list[i]; sum += v * k; }'), direct(3));
	assert.deepEqual(pattern('list.forEach(({ v, o = 5 }) => { sum += v + o; });'), direct(2));
	assert.deepEqual(pattern('sum = list.map(({ v }) => v).length;'), direct(1));
	assert.deepEqual(pattern('for (const { x, y } of all) sum += x * y;'), direct(2));
	assert.deepEqual(pattern('for (const s of all) sum += s.sum();', 'S_sum'), direct(2));
	// Assignment patterns keep the layout of their record.
	assert.deepEqual(pattern('let v: i32 = 0, w = ""; for (const row of list) { ({ v, w } = row); sum += v + w.length; }'), direct(2));
	assert.deepEqual(pattern('let v: i32 = 0, k: i32 = 0; for ({ v, n: { k } } of list) sum += v + k;'), direct(3));
	assert.deepEqual(pattern('[list[0], list[1]] = [list[1], list[0]]; sum = list[0].v;'), direct(1));
	// A T names no number type.
	assert.deepEqual(reads(`interface V<T> { v: T; w: string } function get<T>({ v }: V<T>): T { return v; }
		const l: V<i32>[] = [{ v: 1, w: 'a' }, { v: 5, w: 'b' }]; console.log(get(l[0]) + 1, get(l[1]));`, 'get'), direct(1));
	// A key that is computed late, and a list pattern that is too short.
	assert.equal(pattern('let key: "v" | "o" = "v"; if (list.length > 9) key = "o"; const { [key]: x } = list[0]; sum = x ?? 0;').direct, 0);
	assert.equal(reads(`const l = [{ v: 1 }]; function g([a, b]: { v: i32 }[]): i32 { const { v } = b; return v + a.v; }
		console.log(g([l[0], l[0]])); console.log(g(l));`, 'g').named > 2, true);
});

test('object patterns keep their results in native code', t => compareAll(t, [
	['names, defaults and nested patterns', `
		interface R { v: i32 | undefined; w: string; n: { k: i32 } | undefined; l: i32[]; m: { k: i32 } }
		const l: R[] = [{ v: 1, w: 'a', n: { k: 5 }, l: [1, 2], m: { k: 7 } }, { v: undefined, w: 'b', n: undefined, l: [3, 4], m: { k: 8 } }];
		for (const { v = 7, w: text, n: { k } = { k: 9 }, l: [x, y], m } of l) { m.k++; console.log(v, text, k, x + y, m.k); }
		let c = 0; const next = () => { c++; return { k: c }; };
		for (const { n = next() } of l) n.k += 10; console.log(l.map(({ n }) => n?.k ?? 0).join(), c, l[1].m.k);`, '1 a 5 3 8', '7 b 9 7 9', '15,0 1 9'],
	['parameters', `
		interface P { x: i32; y: i32 }
		const l: P[] = []; for (let i = 0; i < 5; i++) l.push({ x: i, y: i * 2 });
		function add({ x, y }: P, { x: z, y: w }: P): P { return { x: x + z, y: y + w }; }
		let r = l[0]; for (const p of l) r = add(r, p); const f = ({ x }: P = { x: 5, y: 6 }) => x;
		l.forEach(({ x }, i) => { l[i].y += x; });
		console.log(r.x, r.y, l.map(({ y }) => y).join(), l.filter(({ x }) => x > 2).length, l.reduce((s, { y }) => s + y, 0), f(), f(l[1]));`, '10 20 0,3,6,9,12 2 30 5 1'],
	['instances', `
		class V { x: i32; y = 2; private z = 3; name = 'v'; next: V | null = null; constructor(x: i32) { this.x = x; }
			sum() { const { x, y, name } = this; return name + (x + y + this.z); } set({ x, y }: V) { this.x = x; this.y = y; return this; } }
		const l = [new V(1), new V(2)]; l[0].next = l[1];
		for (const { x, y, next } of l) console.log(x, y, next === null); for (const v of l) console.log(v.sum()); console.log(l[0].set(l[1]).sum());`,
	'1 2 false', '2 2 true', 'v6', 'v7', 'v7'],
	['assignment patterns', `
		interface M { k: i32 } interface R { a: i32; b: string; n: M }
		const x: R = { a: 1, b: 'x', n: { k: 5 } }, y: R = { a: 2, b: 'y', n: { k: 6 } }; let a = 0, b = '', n = x.n, k = 0;
		({ a, b, n } = y); n.k++; console.log(a, b, y.n.k); ({ n: { k } } = x); ({ a: a, n } = x); n.k = 40; console.log(k, a, x.n.k, y.n.k);
		for ({ n: { k }, a } of [x, y]) console.log(k, a); const q = ({ a } = y); q.a = 9; console.log(a, y.a);
		const l = [x, y]; [l[0], l[1]] = [l[1], l[0]]; let u = l[0], v = l[1]; [u, v] = [v, u]; console.log(l[0].a, u.a, v.a);`,
	'2 y 7', '5 1 40 7', '40 1', '7 2', '2 9', '9 1 9'],
	['a record that changes between the slots', `
		const o: { a: i32 | undefined; b: i32 }[] = [{ a: undefined, b: 1 }, { a: 2, b: 3 }]; const set = () => { o[0].b = 9; return 4; };
		for (const { a = set(), b } of o) console.log(a, b);
		class A { n: A | null = null; k = 1; f(c: i32) { let s = 0; for (let i = 0; i < c; i++) { const { n, k } = this; s += k; if (n) { const { k: z } = n; s += z; } if (i === 1) this.n = null; } return s; } }
		const a = new A(); a.n = new A(); a.n.k = 10; console.log(a.f(4), a.f(0), a.n === null);`, '4 9', '2 3', '24 0 true'],
]));

test('a pattern in a script reads a direct field of a typed module and converts its fixed number', () => {
	// The only general read is the probe for a missing record.
	const pattern = (body, source = 'type R = { m: 1 | 5; s: f64 }; const all: R[] = [{ m: 1, s: 5.5 }, { m: 5, s: 7.5 }];') =>
		assert.deepEqual(reads(`import { f } from './lib.js'; ${source} console.log(f(all[0]), f(all[1]));`, 'f',
			{ 'lib.js': `/** @param {{ m: 1 | 5, s: number }} row */\nexport ${body}` }), { named: 1, direct: 2, checks: 0 }, body);
	const instances = 'class A { m: 1 | 5; s: f64 = 1.5; constructor(m: 1 | 5) { this.m = m; } } const all = [new A(1), new A(5)];';
	for (const source of [undefined, instances]) {
		pattern('function f({ m, s }) { return m / 2 + s; }', source);
		pattern('function f({ m: k = 5, s: t }) { return k / 2 + t; }', source);
		pattern('function f(row) { const { m, s } = row; return [m, s]; }', source);
		pattern('function f(row) { let m = 0, s = 0; ({ m, s } = row); return m / 2 + s; }', source);
	}
});

test('a pattern in a script gives each place the number that a script stores', t => compareAll(t, [
	['arithmetic', {
		main: `import { f, g } from './lib.js'; type R = { m: 1 | 5; g: 0.5 | 2 }; const l: R[] = [{ m: 1, g: 0.5 }, { m: 5, g: 2 }];
			class A { m: 1 | 5; g: 0.5 | 2 = 2; k: i32 = 3; constructor(m: 1 | 5) { this.m = m; } }
			for (const r of l) console.log(f(r)); console.log(f(new A(1)), f(new A(5)), g(l));`,
		lib: `/** @param {{ m: 1 | 5, g: 0.5 | 2 }} r */
			export const f = ({ m, g }) => [m / 2, -m / 4, m + g, Math.max(m, 2) / 4, (m | 2) + g, m > 1 ? 'x' + m : 'y'].join(' ');
			/** @param {{ m: 1 | 5, g: 0.5 | 2 }[]} l */
			export const g = l => { let t = 0; for (const { m, g: h } of l) t += m / 2 + h / 4; l.forEach(({ m: k }, i) => { t += k / 8 + i; });
				return l.map(({ m }) => m / 2).join() + l.reduce((s, { m }) => s + m / 4, t); };`,
	}, '0.5 -0.25 1.5 0.5 3.5 y', '2.5 -1.25 7 1.25 9 x5', '0.5 -0.25 3 0.5 5 y 2.5 -1.25 7 1.25 9 x5 0.5,2.56.875'],
	['records, lists, results and classes', {
		main: `import { f, g, own } from './lib.js'; type R = { m: 1 | 5; s: string }; const l: R[] = [{ m: 1, s: 'a' }, { m: 5, s: 'b' }];
			for (const r of l) { const o = f(r); console.log(o.m / 2, o.h, g(r)); } const a = own(l[0]), b: 1 | 5 = own(l[1]); console.log(a + 2, b + 2, own({ m: 5, s: 'c' }));`,
		lib: `/** @param {{ m: 1 | 5, s: string }} r */
			export const f = ({ m, s }) => { const o = { m, h: m / 2, s }; const { m: a, h } = o; return { m: a / 4, h: h + a }; };
			class A {
				/** @param {number} v */
				constructor(v) { this.v = v; this.k = 2; }
				get half() { return this.v / this.k; }
			}
			/** @param {{ m: 1 | 5, s: string }} r */
			export const g = ({ m, s }) => { const l = [m, m / 2, 3], a = new A(m); let t = 0; for (const x of l) t += x / 4; return s + (t + l[0] / 8 + a.half); };
			/** @param {{ m: 1 | 5, s: string }} r @returns {1 | 5} */
			export const own = ({ m }) => m;`,
	}, '0.125 1.5 a1.75', '0.625 7.5 b5.75', '3 7 5'],
	['assignments', {
		main: `import { f, g } from './lib.js'; type R = { m: 1 | 5; s: string }; const l: R[] = [{ m: 1, s: 'a' }, { m: 5, s: 'b' }];
			console.log(f(l), g(l[1], l[0]), l[0].m + 1);`,
		lib: `/** @param {{ m: 1 | 5, s: string }[]} l */
			export const f = l => { let m = 0, t = 0; for ({ m } of l) { const o = { m, s: 'x' }; t += o.m / 4; } ({ m = 3 } = l[0]); const o = { m, h: 0.5 }; ({ m: o.h } = l[1]); return t + o.m / 8 + o.h / 2; };
			/** @param {{ m: 1 | 5, s: string }} r @param {{ m: 1 | 5, s: string }} q */
			export const g = (r, q) => { ({ m: q.m } = r); const { m } = q, o = { m }; return o.m / 2; };`,
	}, '4.125 2.5 6'],
	['missing values and other types', {
		main: `import { f } from './lib.js'; type R = { m?: 1 | 5; n: 2 | 4 | null; t: 3 | 7 | 'auto' };
			const l: R[] = [{ m: 1, n: 2, t: 3 }, { m: 5, n: null, t: 'auto' }, { n: 4, t: 7 }]; console.log(l.map(r => f(r)).join());`,
		lib: `/** @param {{ m?: 1 | 5, n: 2 | 4 | null, t: 3 | 7 | 'auto' }} r */
			export const f = ({ m, m: k = 5, n, t }) => { const o = { m, k, n, t };
				return (o.m ?? 9) / 2 + k / 4 + (o.n === null ? 100 : o.n / 8) + ':' + (typeof t === 'number' ? t / 2 : t); };`,
	}, '1:1.5,103.75:auto,6.25:3.5'],
	['machine types and enums of a typed module', {
		main: `import { f } from './lib.js'; import { Mode, type M } from './dev.js';
			const l: M[] = [{ k: 3, g: 0.5, i: 7, x: 7, m: Mode.Slow }, { k: 200, g: 1.5, i: 9, x: 9, m: Mode.Fast }]; for (const r of l) console.log(f(r));`,
		dev: `export enum Mode { Slow = 1, Fast = 5 } export interface M { k: u8; g: f32; i: i32; x: f64; m: Mode }`,
		lib: `/** @param {import('./dev.js').M} r */
			export const f = ({ k, g, i, x, m }) => { const o = { k, g, i, x, m }; return [k / 2, o.g / 2, i / 4 + o.i, x / 2, m / 2, o.m / 4].join(' '); };`,
	}, '1.5 0.25 8.75 3.5 0.5 0.25', '100 0.75 11.25 4.5 2.5 1.25'],
	['typed code reads the records of a script', {
		main: `import { made, half } from './lib.js'; type R = { m: 1 | 5; n: { k: 2 | 4 } }; const l: R[] = [{ m: 5, n: { k: 4 } }, ...made()];
			let t = 0.5; for (const { m, n: { k } } of l) { const o = { m, k }; t += o.m + o.k; } const { m: x } = made()[0];
			const own = ({ m }: R): 1 | 5 => m; console.log(t, x + 1, l.map(own).join(), l.map(half).join());`,
		lib: `/** @returns {{ m: 1 | 5, n: { k: 2 | 4 } }[]} */
			export const made = () => [{ m: 5, n: { k: 2 } }, { m: 1, n: { k: 4 } }];
			/** @param {{ m: 1 | 5, n: { k: 2 | 4 } }} r */
			export const half = ({ m, n: { k } }) => { const o = { m, k }; return o.m / 2 + k / 8; };`,
	}, '21.5 6 5,5,1 3,2.75,1'],
]));

for (const [name, source, output] of [
	['a list that is too short', 'interface R { v: i32 } const l: R[] = [{ v: 1 }]; const [{ v }] = l; console.log(v); const [, { v: w }] = l; console.log(w);', ['1']],
	['a value that comes later', `interface R { v: i32 } let r: R; const f = () => { const { v } = r; return v; };
		console.log('a'); if (Date.now() > 0) console.log(f()); r = { v: 1 };`, ['a']],
]) test(`a pattern without its record stops the program: ${name}`, t => compareTyped(t, source, output, () => {}, 'cannot read property of null or undefined'));
