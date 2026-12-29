// SilicTS array lengths: no store may make an array longer than its elements. Project license not selected.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';

const directory = mkdtempSync(join(tmpdir(), 'silicts-length-'));
test.after(() => rmSync(directory, { recursive: true, force: true }));
const compile = (source, name = 'main.ts') => compileSource(source, { fileName: join(directory, name) });
const refuse = (source, reason) => assert.throws(() => compile(source), reason, source);
const refuseScript = (script, reason) => {
	writeFileSync(join(directory, 'lib.js'), script);
	assert.throws(() => compile("import { run } from './lib.js'; run();"), reason, script);
};
const SHRINK = /Array length may only shrink; use push, splice or append at array\.length/;
const MIXED = /This key can be 'length', and an array length may only shrink\. Test the key first, for example with key !== 'length'/;
const NARROW = /This key can be 'length', and the length of an array does not fit u8\. Test the key first/;

test('every form of list.length = n is refused if it can make the list longer', () => {
	const list = 'const list = [1, 2, 3];';
	for (const store of [
		'list.length = 9;', "list['length'] = 9;", "const key = 'length'; list[key] = 9;", "const key = 'length' as const; list[key] = 9;",
		"enum Name { Size = 'length' } list[Name.Size] = 9;", "const names = { size: 'length' } as const; list[names.size] = 9;",
		'(list).length = 9;', '(list.length) = 9;', 'list!.length = 9;', '(list as i32[]).length = 9;', '(list satisfies i32[]).length = 9;',
		'list.length += 5;', 'list.length++;', '++list.length;', "list['length']++;", 'list.length ||= 9;', 'list.length &&= 9;', 'list.length *= 2;',
		'list.length = list.length + 1;', 'const other = [1]; list.length = other.length;', 'const n: i32 = 1; list.length -= n;', 'list.length -= 0.5;',
		'[list.length] = [9];', '({ n: list.length } = { n: 9 });', '({ n: { v: list.length } } = { n: { v: 9 } });', "({ n: list['length'] } = { n: 9 });",
		'const o: { n?: i32 } = {}; ({ n: list.length = 9 } = o);', 'const o: { n?: i32 } = {}; ({ n: list.length = 0 } = o);',
		'for (list.length of [9, 8]) console.log(1);', "for (list['length'] of [9, 8]) console.log(1);",
		'Object.assign(list, { length: 9 });', 'const n: i32 = 9; Object.assign(list, { length: n });',
	]) refuse(`${list} ${store} console.log(list.length);`, SHRINK);
	for (const source of [
		"function grow(list: i32[], key: 'length') { list[key] = 9; } grow([1], 'length');",
		'function grow(list: i32[] | null) { list!.length = 9; } grow([1]);',
		'function grow(list: i32[] | string[]) { list.length = 9; } grow([1]);',
		'function grow(list: i32[] | { length: i32 }) { list.length = 9; } grow([1]);',
		"function grow(list: i32[] | Record<string, i32>) { list['length'] = 9; } grow([1]);",
		'function grow<T extends i32[]>(list: T) { list.length = 9; } grow([1]);',
		'class Box { list: i32[] = [1]; grow() { this.list.length = 9; } } new Box().grow();',
		"function grow(list: i32[], key: 0 | 'length') { if (key === 'length') list[key] = 9; } grow([1], 'length');",
		'interface Row extends Array<i32> { tag?: string } function grow(row: Row) { row.length = 9; }',
	]) refuse(source, SHRINK);
	// The result of a regular expression is a list too.
	for (const store of ['m.length = 9;', "m['length'] = 9;", 'm.length += 7;', '[m.length] = [9];', 'Object.assign(m, { length: 20000 });'])
		for (const found of ["'xab'.match(/a(b)/)!", "/a(b)/.exec('xab')!"]) refuse(`const m = ${found}; ${store} console.log(m.length);`, SHRINK);
	refuse('function grow(m: RegExpMatchArray | { length: i32 }) { m.length = 9; }', SHRINK);
	refuse('function grow<T extends RegExpMatchArray>(m: T) { m.length = 9; }', SHRINK);
});

test("a key that can be 'length' follows the same rule", () => {
	for (const [key, store] of [["0 | 'length'", 'list[key] = 20000;'], ["i32 | 'length'", 'list[key] = 20000;'], ["i32 | 'length'", 'list[key] = v;'],
		["0 | 'length'", 'list[key]++;'], ["0 | 'length'", 'list[key] += 5;'], ["0 | 'length'", 'list[key] ??= 5;'], ["0 | 'length'", 'list[key] = list[key] + 1;'],
		["0 | 'length'", '[list[key]] = [9];'], ["0 | 'length'", '({ n: list[key] } = { n: 9 });'], ["0 | 'length'", 'for (list[key] of [9, 8]) console.log(1);']])
		refuse(`function put(list: i32[], key: ${key}, v: i32) { ${store} } put([1, 2], 0, 5);`, MIXED);
	refuse("enum Key { First = 0, Size = 'length' } function put(list: i32[], key: Key) { list[key] = 9; } put([1], Key.Size);", MIXED);
	refuse("const list = [1, 2]; for (const key of [0, 'length'] as const) list[key] = 9;", MIXED);
	refuse("function put(list: string[] | i32[], key: 0 | 'length') { list[key] = 9 as never; } put([1], 'length');", MIXED);
	refuse("function put(list: u8[], key: 0 | 'length') { list[key]--; } put([1, 2], 0);", NARROW);
	refuse("function put(m: RegExpMatchArray, key: 'index' | 'length') { m[key] = 9; }", MIXED);
	// A script has no rule of its own.
	refuseScript("export function run() { const list = [1, 2]; list['length'] = 9; }", SHRINK);
	refuseScript('export function run() { const list = [1, 2]; list.length++; }', SHRINK);
	refuseScript('export function run() { const list = [1, 2]; [list.length] = [9]; }', SHRINK);
	refuseScript("/** @param {number[]} list @param {0 | 'length'} key */ function put(list, key) { list[key] = 9; } export function run() { put([1, 2], 'length'); }", MIXED);
	// The error stands at the target, not at the whole statement.
	refuse("function put(list: i32[], key: 0 | 'length') {\n\tlist[key] = 20000;\n}\nput([1], 0);", /main\.ts:2:2: This key can be 'length'/);
});

const cut = "function cut(list: i32[], key: 0 | 'length')";
const shrink = [
	['each form that cannot grow the list', `const list = [1, 2, 3, 4, 5, 6, 7, 8, 9];
		list.length = list.length; list.length = list.length - 1; list.length--; --list.length; list.length -= 1; console.log(list.join());
		list['length'] = list.length - 1; list['length'] = list['length'] - 1; [list.length] = [list.length - 1]; console.log(list.join());
		({ n: list.length } = { n: 0 }); console.log(list.length); list.push(4); Object.assign(list, { length: 0 }); console.log(list.length);`, '1,2,3,4,5', '1,2', '0', '0'],
	['two lists in one pattern', 'const a = [1], b = [2, 3]; [a.length, b.length] = [0, 0]; console.log(a.length, b.length);', '0 0'],
	['a list or a record', `interface Bag { length: i32 } function clear(x: i32[] | Bag) { x.length = 0; }
		const list = [1, 2], bag: Bag = { length: 4 }; clear(list); clear(bag); console.log(list.length, bag.length);`, '0 0'],
	['the result of a regular expression', `const m = 'xab'.match(/a(b)/)!; m.length--; console.log(m.length, m.join()); m.length = m.length; m.length -= 1; console.log(m.length);
		const n = /a(b)/.exec('ab')!; [n.length] = [n.length - 1]; console.log(n.length, n[0]); Object.assign(n, { length: 0 }); console.log(n.length);`, '1 ab', '0', '1 ab', '0'],
	['a generic list', 'function clear<T extends i32[]>(list: T) { list.length--; list.length = 0; } const list = [1, 2]; clear(list); console.log(list.length);', '0'],
	['records with a field named length', `class Rope { length: i32 = 2; cut(by: i32) { this.length += by; } }
		const rope = new Rope(); rope.cut(9); rope.length++; const pipe = { length: 1, width: 2 }; pipe.length = 12; for (pipe.length of [7, 8]) console.log(pipe.length);
		const sizes: Record<string, i32> = {}; sizes['length'] = 70000; sizes.length += 1; const key: 'length' | 'width' = pipe.width === 2 ? 'length' : 'width'; pipe[key] = 90000;
		console.log(rope.length, pipe.length, sizes['length']);`, '7', '8', '12 90000 70001'],
	['a getter and a setter named length', 'class Tank { #n: i32 = 1; get length(): i32 { return this.#n; } set length(v: i32) { this.#n = v * 2; } } const tank = new Tank(); tank.length = 40000; tank.length++; console.log(tank.length);', '160002'],
	['a tested key', `function put(list: i32[], key: i32 | 'length', v: i32) { if (key !== 'length') list[key] = v; else list.length = 0; }
		const list = [1, 2]; put(list, 1, 70000); put(list, 2, 5); console.log(list.join()); put(list, 'length', 9); console.log(list.length);`, '1,70000,5', '0'],
	['a store of zero through both keys', `${cut} { list[key] = 0; } const list = [4, 5]; cut(list, 0); console.log(list.join()); cut(list, 'length'); console.log(list.length);`, '0,5', '0'],
	['a decrement through both keys', `${cut}: i32 { return list[key]--; } const list = [4, 5]; console.log(cut(list, 0), list.join()); console.log(cut(list, 'length'), list.join());`, '4 3,5', '2 3'],
	['a subtraction through both keys', `${cut} { list[key] -= 1; list[key] = list[key] - 1; } const list = [4, 5, 6]; cut(list, 0); console.log(list.join()); cut(list, 'length'); console.log(list.join());`, '2,5,6', '2'],
	['a pattern and a loop with both keys', "const list = [4, 5]; const keys: (0 | 'length')[] = [0, 'length']; for (const key of keys) { [list[key]] = [0]; console.log(list.join() + '|'); }", '0,5|', '|'],
	['the list and the key once', `let calls = 0; const lists = [[1, 2], [3, 4]]; const next = (): i32 => { calls++; return 1; };
		const key = (n: i32): i32 | 'length' => { calls++; return n === 0 ? 'length' : 0; }; lists[next()][key(0)]--; lists[next()][key(1)] -= 1; console.log(calls, lists[1].join());`, '4 2'],
	['a store in a try block', `function put(list: i32[], key: i32 | 'length'): string { try { list[key] = 0; if (key === 1) throw new Error('one'); return list.join(); } catch (e) { return e.message; } finally { list[key]--; } }
		const list = [4, 5, 6]; console.log(put(list, 0), put(list, 1), list.join());`, '0,5,6 one -1,-1,6'],
	['lists of other numbers', `function less(list: f64[], key: 0 | 'length'): f64 { return --list[key]; } function wide(list: i64[], key: 0 | 'length'): i64 { return list[key] -= 1; }
		function clear(list: u8[], key: 0 | 'length') { list[key] = 0; } const a: f64[] = [7.5, 2], b: i64[] = [7, 2], c: u8[] = [7, 2];
		console.log(less(a, 0), less(a, 'length'), a.join()); console.log(wide(b, 0), wide(b, 'length'), b.join()); clear(c, 0); console.log(c.join()); clear(c, 'length'); console.log(c.length);`, '6.5 1 6.5', '6 1 6', '0,2', '0'],
];

test('stores that only shrink a list agree in Node, the interpreter and native code', { timeout: 300000 }, t => compareAll(t, shrink));

const get = (type, result) => `function get(list: ${type}, key: 0 | 'length'): ${result} { return list[key]; }`;
const read = [
	['numbers', `${get('i32[]', 'i32')} console.log(get([4, 5], 0) + 1, get([4, 5], 'length') + 1);`, '5 3'],
	['a sum in a loop', "const list = [4, 5, 6]; let sum = 0; for (const key of [0, 1, 'length'] as const) sum += list[key]; console.log(sum);", '12'],
	['a constant', "function twice(list: i32[], key: 0 | 'length'): i32 { const v = list[key]; return v * 2; } console.log(twice([4, 5, 6], 0), twice([4, 5, 6], 'length'));", '8 6'],
	['a length that no u8 holds', `${get('u8[]', 'i32')} const bytes: u8[] = []; for (let i = 0; i < 300; i++) bytes.push(7); console.log(get(bytes, 0) + 1, get(bytes, 'length') + 1);`, '8 301'],
	['fractions', `${get('f64[]', 'f64')} console.log(get([4.5, 5], 0) + 1, get([4.5, 5], 'length') + 1);`, '5.5 3'],
	['texts', `${get('string[]', 'string | i32')} const v = get(['a', 'b'], 'length'); console.log(get(['a'], 0), typeof v === 'number' ? v + 1 : v);`, 'a 3'],
	['a text or a list of texts', `${get('string | string[]', 'string | i32')} console.log(get('abc', 0), get('abc', 'length'), get(['x'], 0), get(['x'], 'length'));`, 'a 3 x 1'],
	['booleans', "function show(list: boolean[], key: 0 | 'length') { const v = list[key]; return typeof v === 'number' ? 'n' + (v + 1) : v ? 'yes' : 'no'; } console.log(show([true], 0), show([false], 0), show([true, false], 'length'));", 'yes no n3'],
	['elements that can be null', "function show(list: (i32 | null)[], key: 0 | 'length'): i32 { return list[key] ?? -1; } console.log(show([null], 0), show([null, 4], 'length'), show([4], 0));", '-1 2 4'],
	['a list that can be missing', "function show(list: i32[] | undefined, key: 0 | 'length'): i32 { return list?.[key] ?? -1; } console.log(show([5], 0), show([5, 6], 'length'), show(undefined, 0), show([], 'length'));", '5 2 -1 0'],
	['a generic list', "function plus<T extends i32[]>(list: T, key: 0 | 'length'): i32 { return list[key] + 1; } console.log(plus([4, 5], 0), plus([4, 5], 'length'));", '5 3'],
	['a readonly list and a tuple', "function a(list: readonly i32[], key: 0 | 'length'): i32 { return list[key] + 1; } function b(list: [i32, i32], key: 0 | 'length'): i32 { return list[key] + 1; } console.log(a([1], 0), a([1], 'length'), b([5, 6], 0), b([5, 6], 'length'));", '2 2 6 3'],
	['an enumeration', "enum Key { First = 0, Size = 'length' } function show(list: i32[], key: Key): i32 { return list[key] * 2; } console.log(show([4, 5, 6], Key.First), show([4, 5, 6], Key.Size));", '8 6'],
	['a comparison', "function is(list: i32[], key: 0 | 'length'): boolean { return list[key] === 2; } console.log(is([2], 0), is([0], 'length'), is([0, 0], 'length'));", 'true false true'],
];

test("reads through a key that can be 'length' agree in Node, the interpreter and native code", { timeout: 300000 }, t => compareAll(t, read));

// A script converts each number that it reads. It would hide a wrong read of the programs above.
const scripts = [
	['a script', { main: "import { clear, less } from './lib.js'; const list: f64[] = [5.5, 6, 7]; less(list, 0); less(list, 'length'); console.log(list.join()); clear(list, 0); console.log(list.join()); clear(list, 'length'); console.log(list.length);",
		lib: "/** @param {number[]} d @param {0 | 'length'} k */ export function clear(d, k) { d[k] = 0; }\n/** @param {number[]} d @param {0 | 'length'} k */ export function less(d, k) { d[k]--; d[k] -= 1; }" }, '3.5', '0', '0'],
	['the numbers of a script', { main: "import { size } from './lib.js'; const list: f64[] = [5.5, 6, 7]; console.log(size(list, 0), size(list, 'length'));", lib: "/** @param {number[]} d @param {0 | 'length'} k */ export function size(d, k) { return d[k] + 1; }" }, '6.5 4'],
];

test('scripts read and shrink lists in the same way', { timeout: 300000 }, t => compareAll(t, scripts));

test('a list or record needs a test before its length is read, also in an update', () => {
	const x = 'function cut(x: i32[] | { length: i32 })';
	for (const update of ['x.length--;', 'x.length -= 1;', 'x.length = x.length - 1;'])
		refuse(`${x} { ${update} } cut([1]);`, /length is a built-in operation for some types of this value/);
});
