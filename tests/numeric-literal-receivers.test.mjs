// SilicTS new list literals used directly as receivers. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

// Division separates an integer from a real, and d is not an f32.
const kinds = [
	{ name: 'int constants', type: 'i32', items: ['5', '6', '9'], values: [5, 6, 9], whole: true },
	{ name: 'int variables', type: 'i32', items: ['n', '6', 'n + 4'], values: [5, 6, 9], whole: true },
	{ name: 'u32 constants', type: 'u32', items: ['4000000001', '6', '9'], values: [4000000001, 6, 9], whole: true },
	{ name: 'i64 variables', type: 'i64', items: ['w', '6', '9'], values: [5000000001, 6, 9], whole: true },
	{ name: 'f32 constants', type: 'f32', items: ['5.5', '6', '9'], values: [5.5, 6, 9] },
	{ name: 'f64 variables', type: 'f64', items: ['d', '6', '9'], values: [0.1, 6, 9] },
];
// Each form gives the source of a receiver with the same items.
const receivers = {
	plain: ({ items }) => `[${items}]`,
	parentheses: ({ items }) => `(([${items}]))`,
	satisfies: ({ items, type }) => `([${items}] satisfies ${type}[])`,
	conditional: ({ items }) => `(n > 1 ? [${items}] : [${items[1]}])`,
	fallback: ({ items, type }) => `((n < 1 ? [${items[1]}] : undefined) ?? [${items}] satisfies ${type}[])`,
	spread: ({ items }) => `[...[${items.slice(0, 2)}], ${items[2]}]`,
	nested: ({ items }) => `[[${items}], [${items}]].at(1)!`,
};
const sum = list => list.reduce((a, b) => a + b);
// The source of one read, an independent model of its result, and a
// receiver that has a source error there.
const reads = [
	[l => `${l}.at(-1)! / 2`, (v, half) => half(v[2])],
	[l => `(${l}.at(0) ?? 0) / 2`, (v, half) => half(v[0])],
	[l => `${l}[1] / 4`, (v, half) => half(half(v[1]))],
	[l => `(${l}.find(x => x > 5.9) ?? 0) / 2`, (v, half) => half(v.find(x => x > 5.9))],
	[l => `(${l}.find((x, i, all) => all.at(i)! / 2 === 3) ?? 0) / 2`, (v, half) => half(6)],
	[l => `${l}.concat([7])[3] / 2`, (v, half) => half(7)],
	[l => `${l}.concat(7, [8]).at(-1)! / 2`, (v, half) => half(8)],
	[l => `${l}.slice(1)[1] / 2`, (v, half) => half(v[2])],
	[l => `${l}.filter(x => x / 2 >= 3)[0] / 2`, (v, half) => half(v.filter(x => half(x) >= 3)[0])],
	[l => `${l}.map(x => x / 2).join()`, (v, half) => v.map(half).join()],
	[l => `${l}.reduce((a, x) => a + x) / 2`, (v, half) => half(sum(v))],
	[l => `${l}.pop()! / 2`, (v, half) => half(v[2])],
	[l => `${l}.shift()! / 2`, (v, half) => half(v[0])],
	[l => `${l}.reverse()[0] / 2`, (v, half) => half(v[2])],
	[l => `${l}.splice(1, 1)[0] / 4`, (v, half) => half(half(v[1]))],
	[l => `${l}.push(7)`, () => 4],
	[l => `${l}.indexOf(6)`, () => 1],
	[l => `${l}.lastIndexOf(9)`, () => 2],
	[l => `${l}.includes(6)`, () => true],
	[l => `${l}.findIndex(x => x / 2 === 3)`, () => 1],
	[l => `${l}.some(x => x / 4 === 1.5)`, (v, half) => v.some(x => half(half(x)) === 1.5)],
	[l => `${l}.every(x => x > 0)`, () => true],
	[l => `${l}.length / 2`, () => 1],
	[l => `[...${l}][2] / 2`, (v, half) => half(v[2])],
	[l => `total(${l}) / 2`, (v, half) => half(sum(v))],
	[l => `first(${l}) / 2`, (v, half) => half(v[0])],
	[l => `new Set(${l}).size`, () => 3],
];
const loops = [
	[l => `for (const x of ${l}) out += ' ' + x / 2;`, (v, half) => v.map(half)],
	[l => `for (const [i, x] of ${l}.entries()) out += ' ' + i / 2 + ' ' + x / 2;`, (v, half) => v.flatMap((x, i) => [Math.trunc(i / 2), half(x)])],
	[l => `for (const x of ${l}.values()) out += ' ' + x / 2;`, (v, half) => v.map(half)],
	[l => `for (const x of new Set(${l})) out += ' ' + x / 2;`, (v, half) => v.map(half)],
	[l => `${l}.forEach(x => { out += ' ' + x / 2; });`, (v, half) => v.map(half)],
	[l => `const [a] = ${l}; out += ' ' + a / 2;`, (v, half) => [half(v[0])], 'spread'],
	[l => `for (const [k, x] of new Map([[1, ${l}.at(0)!]])) out += ' ' + k / 2 + ' ' + x / 2;`, (v, half) => [0, half(v[0])]],
];

function generate(kind, forms) {
	const { type, values, whole } = kind, half = v => whole ? Math.trunc(v / 2) : v / 2;
	const lines = [], expected = [];
	for (const form of forms) {
		const list = receivers[form](kind);
		for (const [i, [code, model]] of reads.entries()) {
			lines.push(`function ${form}${i}(): void { console.log(${code(list)}); }`, `${form}${i}();`);
			expected.push(String(model(values, half)));
		}
		for (const [i, [code, model, rejected]] of loops.entries()) if (form !== rejected) {
			lines.push(`function ${form}Loop${i}(): void { let out = ''; ${code(list)} console.log(out); }`, `${form}Loop${i}();`);
			expected.push(' ' + model(values, half).join(' '));
		}
	}
	return { expected, source: `
		const n: i32 = 5, w: i64 = 5000000001, d: f64 = 0.1;
		function total(list: readonly ${type}[]): ${type} { let s: ${type} = 0; for (const x of list) s += x; return s; }
		function first<T>(list: readonly T[]): T { return list[0]; }
		${lines.join('\n')}` };
}

const forms = Object.keys(receivers);
for (const [i, kind] of kinds.entries()) test(`a direct literal of ${kind.name} has one element type in every form`, t => {
	// Every kind runs plain receivers. The other forms alternate, so each one meets int, real and 64-bit items.
	const { source, expected } = generate(kind, ['plain', forms[1 + i], forms[1 + (i + 3) % 6]]);
	return compareTyped(t, source, expected, () => {});
});

test('a const assertion keeps its slots and reads them as one list when they agree', t => compareTyped(t, `
	const t = [5, 6] as const;
	console.log(([5, 6] as const).at(-1)! / 4, ([5.5, 1.5] as const).find(x => x > 5)! / 2, t.map(x => x / 2).join(), t.at(1)! / 4);
	console.log(t.reduce((a, x) => a + x, 0) / 2, t.indexOf(6), t.some(x => x / 2 === 3), t.filter(x => x > 5)[0] / 4);
	const picked: 5 | 6 = t.at(0)!, other: 5 | 6 = t.find(x => x > 5)!;
	console.log(picked / 2, other / 4);
	for (const x of new Set([5, 6] as const)) console.log(x / 2);
	const [p, q] = [4000000000, 1] as const;
	console.log(p / 2, q / 2);
	const o = { a: 5, b: [6, 7] } as const;
	console.log(o.b.at(0)! / 4, o.b[1] / 2);
	const l: (1 | 2)[] = [1, 2];
	console.log(l.at(1)! / 4, l.map(x => x / 2).join());
	for (const [a, b] of [[5, 6], [7, 8]] as const) console.log(a / 2, b / 4);
`, ['1 2.75 2,3 1', '5 1 true 1', '2 1', '2', '3', '2000000000 0', '1 3', '0 0,1', '2 1', '3 2'], () => {}));

test('nested literals in collections, generic calls and loops keep the width of their values', t => compareTyped(t, `
	const n: i32 = 9;
	function first<T>(v: readonly T[]): T { return v[0]; }
	function dict<T>(o: { list: T[] }): T { return o.list.at(0)!; }
	function rows<T>(r: readonly (readonly [string, T])[]): T { return r[0][1]; }
	function pair<A, B>(a: readonly A[], b: readonly B[]): [A, B] { return [a[0], b[0]]; }
	const m = new Map([['a', [5, 6]]]), shared = m.get('a')!;
	shared.push(7);
	console.log(shared[2] / 2, m.get('a')!.length, new Map([['a', { v: 5 }]]).get('a')!.v / 2, new Map([['a', [5.5, 6]]]).get('a')![0] / 2);
	for (const v of new Set([[5, 6], [7]])) console.log(v[0] / 2);
	console.log(first(n > 1 ? [5, 6] : [7]) / 2, first(n > 1 ? [5, 6] : [7.5]) / 2, first([[5, 6]]).at(1)! / 4, first([{ v: 5 }]).v / 2);
	console.log(dict({ list: [5, 6] }) / 2, dict({ list: [5.5, 6] }) / 2, rows([['a', 5], ['b', 6]]) / 2, rows([['a', 5.5], ['b', 6]]) / 2);
	const both = pair([5, 6], [0.5]), written: f64 = first([5, 6]);
	console.log(both[0] / 2, both[1] / 2, written / 2, first<f64>([5, 6]) / 2);
	const none: { v?: i32[]; d?: f64[] } = {};
	console.log(first(none.v ?? [5, 6]) / 2, first(none.d ?? [5, 6]) / 2);
	const typed: Map<string, f64[]> = new Map([['a', [5, 6]]]);
	console.log(typed.get('a')![0] / 2);
	let x = 0, s = 0;
	for (x of [5, 6]) console.log(x / 2);
	for ({ x } of [{ x: 7 }, { x: 8 }]) console.log(x / 2);
	s += [5, 6].at(0) ?? 0; s += [5, 6].at(-1)!;
	console.log(s / 2, [5, 6].at(0)! + [0.5].at(0)!, [5, null, 6].filter(v => v !== null).at(-1)! / 4);
	if ([5, 6].at(0)! > 4.5) console.log('real bound');
	switch ([5, 6].at(0)) { case 5: console.log('five'); break; default: console.log('other'); }
`, ['3 3 2 2.75', '2', '3', '2 2.5 1 2', '2 2.75 2 2.75', '2 0.25 2.5 2.5', '2 2.5', '2.5', '2', '3', '3', '4', '5 5.5 1', 'real bound', 'five'], () => {}));

test('an accumulator without a written type takes the width of a const list', t => compareTyped(t, `
	const L = [5, 6] as const, ones: (1 | 2)[] = [1, 2], [a, b] = [5, 6] as const;
	let direct = 0, alias = 0, set = 0, union = 0, pattern = 0;
	for (const x of [5, 6, 7] as const) direct += x;
	for (const x of L) alias += x;
	for (const x of new Set([5, 6, 7] as const)) set += x;
	for (const x of ones) union += x;
	pattern += a + b;
	console.log(direct / 4, alias / 2, set / 4, union / 2, pattern / 2);
`, ['4 5 4 1 5'], () => {}));

test('a new Set and a generic call take the element type of their written destination', t => compareTyped(t, `
	const n: i32 = 5;
	function first<T>(l: readonly T[]): T { return l[0]; }
	class Holder { items: Set<f64> = new Set([5]); }
	function make(): Set<f32> { return new Set([5, n]); }
	let late: Set<f64> = new Set();
	late = new Set([n]);
	const all: Set<f64> = new Set([5]), bytes: Set<u8> = new Set([5]), rows: { v: f64 }[] = [{ v: 5 }];
	for (const list of [all, late, new Holder().items]) for (const x of list) console.log(x / 4);
	for (const x of make()) console.log(x / 4);
	for (const x of bytes) console.log(x / 4);
	console.log(first((n > 9 ? rows : undefined) ?? [{ v: n }]).v / 4, first(n > 1 ? rows : [{ v: 5 }]).v / 4);
`, ['1.25', '1.25', '1.25', '1.25', '1', '1.25 1.25'], () => {}));

test('a literal argument converts to the element type, but its own slots must agree', () => {
	const compile = source => compileSource(source, { fileName: 'fixture.ts' });
	const slots = /slots of this tuple have different numeric types/;
	for (const use of ['for (const x of new Set(t)) console.log(x);', 'for (const [i, x] of t.entries()) console.log(i, x);'])
		assert.throws(() => compile(`function f(t: readonly [5, 0.5]): void { ${use} } f([5, 0.5]);`), slots, use);
	assert.throws(() => compile('function f(t: readonly [i32, f64]): void { for (const x of t) console.log(x / 2); } f([1, 2]);'), /numeric type of an operand is not known here/);
	// Reading by position or by name keeps each width.
	assert.doesNotThrow(() => compile('function f(t: readonly [i32, f64]): void { const [a, b] = t; console.log(a, b, t[0], t[1], t.length); } f([1, 2]);'));
	// The items of a new list convert. An existing list keeps its storage.
	assert.doesNotThrow(() => compile('const d: f64 = 0.5; [5, 6].concat([d]);'));
	assert.throws(() => compile('const l: f64[] = [0.5]; [5, 6].concat(l);'), /cannot become i32/);
	assert.throws(() => compile('const l = [5, 6]; const [a] = [...l, 9]; console.log(a);'), /cannot read a position after a spread/);
});
