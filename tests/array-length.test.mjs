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

const key = "key: 0 | 'length'", sides = (name, rest = '') => `console.log(${name}(0${rest}), ${name}('length'${rest}));`;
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
	['stores into lists of other numbers', `function a(list: f64[], ${key}) { list[key] = 0; return list; } function b(list: f64[], ${key}) { list[key] = list[key] - 1; return list; } function c(list: f64[], ${key}) { [list[key]] = [0]; return list; } function d(list: f64[], ${key}) { ({ v: list[key] } = { v: 0 }); return list; }
		function e(list: (f64 | null)[], ${key}) { list[key] = 0; return list; } function f(list: (0 | 0.5)[], ${key}) { list[key] = 0; return list; } function g(list: (string | f64)[], ${key}) { list[key] = 0; return list; } function h(list: f64[], ${key}) { const v = list[key] = 0; return [v, ...list]; }
		class Row { list: f64[] = [1.5, 2]; clear(${key}) { this.list[key] = 0; return this.list; } } function i(list: f64[], ${key}) { list[key] = list[key]; return list; }
		console.log(a([1.5, 2], 0).join(), a([1.5, 2], 'length').length, b([1.5, 2], 0).join(), b([1.5, 2], 'length').join(), c([1.5, 2], 0).join(), c([1.5, 2], 'length').length, d([1.5, 2], 0).join(), d([1.5, 2], 'length').length);
		console.log(e([null, 2], 0).join(), e([null, 2], 'length').length, f([0.5, 0.5], 0).join(), f([0.5, 0.5], 'length').length, g(['a', 2], 0).join(), g(['a', 2], 'length').length, h([1.5, 2], 0).join(), h([1.5, 2], 'length').join(), new Row().clear(0).join(), new Row().clear('length').length, i([1.5, 2], 0).join(), i([1.5, 2], 'length').join());`,
	'0,2 0 0.5,2 1.5 0,2 0 0,2 0', '0,2 0 0,0.5 0 0,2 0 0,0,2 0 0,2 0 1.5,2 1.5,2'],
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

// TypeScript shows string | i32 or u8 | i32 for list[key]. Such a value has one number type: the usual one of an element and an i32.
const joined = [
	['a text or a number of another type', `const list = ['a', 'b']; const half = (v: string | f64) => typeof v === 'number' ? v / 4 : v; class Box { v: string | f64 = 0.5; }
		function result(${key}): string | f64 { return list[key]; } function variable(${key}) { let v: string | f64 = list[key]; v = list[key]; return half(v); }
		function byDefault(${key}, v: string | f64 = list[key]) { return half(v); } function field(${key}) { const box = new Box(); box.v = list[key]; const o: { v: string | f64 } = { v: list[key] }; return [box.v, o.v].map(half).join(); }
		function lists(${key}) { const all: (string | f64)[] = [list[key]]; all.push(list[key]); all[0] = list[key]; const map = new Map<string, string | f64>(); map.set('k', list[key]); return all.map(half).join() + half(map.get('k') ?? 'none'); }
		function choice(${key}, ready: boolean): string | f64 { return ready ? list[key] : 0.5; } function optional(${key}, l: string[] | undefined): string | f64 { return l?.[key] ?? 0.5; }
		console.log(half(result(0)), half(result('length'))); ${sides('variable')} ${sides('byDefault')} ${sides('field')} ${sides('lists')}
		console.log(half(choice('length', true)), half(choice('length', false)), half(optional('length', list)), half(optional(0, undefined)));`, 'a 0.5', 'a 0.5', 'a 0.5', 'a,a 0.5,0.5', 'a,aa 0.5,0.50.5', '0.5 0.125 0.5 0.125'],
	['a type that an assertion names', `const list = ['a', 'b']; function a(${key}) { return list[key] as string | f64; } function b(${key}) { return { v: (list[key]) satisfies string | i64 }; } function c(${key}) { return list[key] as string | i32; }
		const half = (v: string | f64) => typeof v === 'number' ? v / 4 : v; const w = b('length').v, x = c('length'); console.log(half(a(0)), half(a('length')), typeof w === 'number' ? w + 1 : w, typeof x === 'number' ? x + 1 : x);`, 'a 0.5 3 3'],
	['a text or another integer', `function a(list: string[], ${key}): string | u32 { return list[key]; } function b(list: (string | null)[], ${key}): string | i64 | null { return list[key]; }
		const v = a(['x', 'y'], 'length'), w = b([null, 'y'], 'length'); console.log(a(['x'], 0), typeof v === 'number' ? v + 1 : v, b([null], 0), typeof w === 'number' ? w + 1 : w);`, 'x 3 null 3'],
	['a boolean, a record or a number', `class Row { n: i32 = 4; } function a(list: boolean[], ${key}): boolean | f64 { return list[key]; } function b(list: Row[], ${key}): Row | f64 { return list[key]; }
		const v = a([true, true], 'length'), w = b([new Row()], 'length'), r = b([new Row()], 0); console.log(a([true], 0), typeof v === 'number' ? v / 4 : v, typeof w === 'number' ? w / 4 : w.n, typeof r === 'number' ? r : r.n);`, 'true 0.5 0.25 4'],
	['inferred lists of records and lists', `const rows = [{ x: 1, y: 2.5 }, { x: 3, y: 4.5 }], grid = [[1, 2], [3]]; function a(${key}) { const v = rows[key]; return typeof v === 'number' ? v + 1 : v.x + 1; }
		function b(${key}) { const v = grid[key]; return typeof v === 'number' ? v + 1 : v.length + v[0]; } ${sides('a')} ${sides('b')}`, '2 3', '3 3'],
	['narrowed elements', `const list = ['a', 'b']; function a(${key}): string { if (typeof list[key] === 'number') return 'n' + (list[key] + 1); return list[key] + '!'; }
		function b(list: (i32 | null)[], ${key}): i32 { if (list[key] !== null) return list[key] + 1; return -1; } ${sides('a')} console.log(b([4], 0), b([4], 'length'), b([null], 0));`, 'a! n3', '5 2 -1'],
	...['i8', 'u8', 'i16', 'u16'].map(name => ['elements of the type ' + name, `const list: ${name}[] = [7, 3, 7];
		function test(${key}) { const v = list[key], o = { v: list[key] }; return [list[key] === 3, v === 7, list[key] < 5, 7 > list[key], list[key] === list[1], o.v === 3].join(); }
		function pick(${key}): string { switch (list[key]) { case 7: return 'seven'; case 3: return 'three'; default: return 'other'; } }
		function sum(${key}, l: ${name}[] | undefined) { const all: i32[] = [list[key]]; all.push(list[key]); let n = list[key]; n += 300; n++; return [...all, n, l?.[key] ?? 500, Math.max(list[key], 5), list.map(x => x + list[key])[1]].join(); }
		function put(l: ${name}[], ${key}) { l[key] = 0; return l[key] === 0; } ${sides('test')} ${sides('pick')} ${sides('sum', ', list')} console.log(sum(0, undefined)); console.log(put([4, 5], 0), put([4, 5], 'length'));`,
	'false,true,false,false,false,false true,false,true,true,true,true', 'seven three', '7,7,308,7,7,10 3,3,304,3,5,6', '7,7,308,500,7,10', 'true true']),
	['small elements that can be null', `function a(list: (u8 | null)[], ${key}) { return list[key] ?? 900; } function b(list: (u8 | null)[], ${key}) { return list[key] === 2; }
		console.log(a([null], 0), a([null], 'length'), a([7], 0)); console.log(b([2], 0), b([null, 7], 'length'), b([null], 0), b([null], 'length'));`, '900 1 7', 'true true false false'],
	['a length above the largest u8', `const list: u8[] = []; for (let i = 0; i < 300; i++) list.push(44); function a(${key}) { return list[key]; } console.log(a('length'), a('length') === 300, a('length') === 44, a(0) === 44);`, '300 true false true'],
	['large and exact elements', `function a(list: u32[], ${key}) { return list[key] + 1; } function b(list: i64[], ${key}) { return list[key] + 1; } function c(list: f32[], ${key}) { return list[key] / 2; }
		console.log(a([4000000000], 0), a([1, 1], 'length')); console.log(b([9007199254740000], 0), b([1, 1], 'length')); console.log(c([0.5], 0), c([1, 1, 1], 'length'));`, '4000000001 3', '9007199254740001 3', '0.25 1.5'],
	['literal and enumeration elements', `type Mode = 1 | 5; enum Level { Low = 3, High = 9 } function a(list: Mode[], ${key}) { return list[key] + 1; } function b(list: (0.5 | 5)[], ${key}) { return list[key] + 1; }
		function c(list: Level[], ${key}) { return list[key] === Level.Low; } console.log(a([5], 0), a([5, 1], 'length'), b([0.5], 0), b([5, 0.5], 'length'), c([Level.Low], 0), c([Level.High, Level.High, Level.High], 'length'));`, '6 3 1.5 3 true true'],
	['a tuple', `function a(list: [i32, string], ${key}) { return list[key]; } function b(list: [u8, f64], key: 0 | 1 | 'length') { return list[key]; }
		console.log(a([5, 'a'], 0) + 1, a([5, 'a'], 'length') + 1, b([5, 2.5], 0) + 0.5, b([5, 2.5], 1) + 0.5, b([5, 2.5], 'length') + 0.5);`, '6 3 5.5 3 2.5'],
	['functions and texts', `function a(list: (() => i32)[], ${key}) { const v = list[key]; return typeof v === 'number' ? v + 1 : v(); } function b(text: string, ${key}) { const v = text[key]; return typeof v === 'number' ? v + 1 : v + '!'; }
		console.log(a([() => 7], 0), a([() => 7], 'length'), b('abc', 0), b('abc', 'length'));`, '7 2 a! 4'],
	['a field and another member', `const m = 'xab'.match(/a(b)/)!; function a(${key}) { const v = m[key]; return typeof v === 'number' ? v + 1 : v; } function b(key: 'index' | 'length') { return (m[key] ?? 0) + 1; }
		function c(list: i32[], key: 0 | 'length' | 'push') { const v = list[key]; return typeof v === 'number' ? v + 1 : -1; } ${sides('a')} console.log(b('index'), b('length'), c([4, 5], 0), c([4, 5], 'length'));`, 'ab 3', '2 3 5 3'],
	['patterns', `function a(list: i32[], ${key}) { const { [key]: v } = list; return v + 1; } function b(list: u8[], ${key}) { const { [key]: v } = list; return v === 2; } function c(list: string[], ${key}) { const { [key]: v } = list; return typeof v === 'number' ? v + 0.5 : v; }
		function d(list: f64[], ${key}) { const { [key]: v } = list; return v + 0.25; } function e(list: (u8 | undefined)[], ${key}) { const { [key]: v = 400 } = list; return v + 1; } function f(o: { list: u16[] }, ${key}) { const { list: { [key]: v } } = o; return v === 2; }
		console.log(a([7], 0), a([7], 'length'), b([2], 0), b([9, 9], 'length'), c(['a'], 0), c(['a'], 'length')); console.log(d([1.5], 0), d([1.5], 'length'), e([undefined], 0), e([7], 0), e([7], 'length'), f({ list: [2] }, 0), f({ list: [9, 9] }, 'length'));`,
	'8 2 true true a 1.5', '1.75 1.25 401 8 2 true true'],
	['a default of another number type', `function a(list: (i32 | undefined)[], ${key}) { const { [key]: v = 0.5 } = list; return v; } function b(list: string[], ${key}) { const { [key]: v = 0.5 } = list; return v; } function c(list: (i32 | undefined)[], ${key}, d: i64) { const { [key]: v = d } = list; return v; }
		function d(list: (i32 | undefined)[], ${key}) { const { [key]: v = 5000000000 } = list; return v + 1; } function e(${key}, { [key]: v = 0.5 }: (i32 | undefined)[]) { return v + 1; } function f(rows: (i32 | undefined)[][], ${key}) { let sum: f64 = 0; for (const { [key]: v = 0.5 } of rows) sum += v; return sum; }
		function g(list: (boolean | undefined)[], ${key}) { const { [key]: v = 2.5 } = list; return typeof v === 'number' ? v / 2 : v; } function h(list: (u8 | undefined)[], ${key}, d: f64) { const { [key]: v = d } = list; return v / 2; }
		console.log(a([undefined], 0), a([7], 0), a([16777217], 0), a([7, 8], 'length')); console.log(b([], 0), b(['a'], 0), b(['a'], 'length')); console.log(c([undefined], 0, 5000000000), c([7], 0, 1), c([7, 8], 'length', 1)); console.log(d([undefined], 0), d([7], 0), d([7, 8], 'length'));
		console.log(e(0, [undefined]), e(0, [7]), e('length', [7])); console.log(f([[undefined], [4]], 0), f([[undefined], [4]], 'length')); console.log(g([undefined], 0), g([true], 0), g([true, false], 'length')); console.log(h([undefined], 0, 0.5), h([7], 0, 0.5), h([7, 8], 'length', 0.5));`,
	'0.5 7 16777217 2', '0.5 a 1', '5000000000 7 2', '5000000001 8 3', '1.5 8 2', '4.5 2', '1.25 true 1', '0.25 3.5 1'],
	['a tuple with two number types', `function a(list: [i32, u32], key: 0 | 1 | 'length') { return list[key]; } function b(list: [i32, f64], key: 0 | 1 | 'length') { const v = list[key]; return v / 2; } function c(list: [u8, i32], key: 0 | 1 | 'length') { return list[key] + 1; }
		function d(list: [string, i32, u32], key: 0 | 1 | 2 | 'length') { const v = list[key]; return typeof v === 'number' ? v - 1 : v; } function e(list: [i32, f32], key: 0 | 1 | 'length') { return \`\${list[key]}\`; } function f(list: [i32, u32], key: 0 | 1 | 'length') { const { [key]: v } = list; return [v, v + 1].join(); }
		console.log(([0, 1, 'length'] as const).map(k => a([-3, 4000000000], k)).join(), ([0, 1, 'length'] as const).map(k => b([5, 0.5], k)).join(), ([0, 1, 'length'] as const).map(k => c([7, -2], k)).join());
		console.log(([0, 1, 2, 'length'] as const).map(k => d(['a', -3, 4000000000], k)).join(), ([0, 1, 'length'] as const).map(k => e([16777217, 0.5], k)).join(), ([0, 1, 'length'] as const).map(k => f([-3, 4000000000], k)).join('|'));`,
	'-3,4000000000,2 2.5,0.25,1 8,-1,3', 'a,-4,3999999999,2 16777217,0.5,2 -3,-2|4000000000,4000000001|2,3'],
	['a function in a place with another number type', `const list = ['a', 'b', 'c'], half = (v: string | f64) => typeof v === 'number' ? \`\${v / 2}\` : v; type F = (${key}) => string | f64; const get = (${key}) => list[key];
		const a: F = key => list[key], b: F = key => { return list[key]; }, c: { f: F } = { f: key => list[key] }, d: Record<string, F> = { f: key => list[key] }, e: F | null = key => list[key], f: F = key => get(key), g: (${key}) => (string | f64)[] = key => [list[key]];
		function all(...v: (string | f64)[]) { return v.map(half).join(); } console.log([a, b, c.f, e, f].map(f => half(f(0)) + half(f('length'))).join(), half(d.f('length')), g('length').map(half).join()); function h(${key}) { return all(...[list[key], 'x']); } ${sides('h')}`, 'a1.5,a1.5,a1.5,a1.5,a1.5 1.5 1.5', 'a,x 1.5,x'],
	['a missing element of a list that can be missing', "function a(list: string[] | undefined, key: 5 | 'length') { return list?.[key] ?? 'none'; } console.log(a(['x'], 5), a(['x'], 'length'), a(undefined, 5));", 'none 1 none'],
];

test('an element and a length have one number type in Node, the interpreter and native code', { timeout: 300000 }, t => compareAll(t, joined));

// The T of a generic function hides the storage of the elements. The read keeps the element and the length as they are.
const generic = [
	['a generic list of fractions and large numbers', `function get<T>(list: T[], ${key}) { return list[key]; } const a: f64[] = [2.5], b: i64[] = [9007199254740000], c: u32[] = [4000000000], d: (0.5 | 5)[] = [0.5, 5]; enum Rate { Slow = 0.5, Fast = 2 }
		console.log(get(a, 0), get(a, 'length'), get([2.5], 0), get(b, 0), get(b, 'length'), get(c, 0), get(c, 'length'), get(d, 0), get(d, 'length'), get([Rate.Slow, Rate.Fast], 0), get([Rate.Slow, Rate.Fast], 'length'));`, '2.5 1 2.5 9007199254740000 1 4000000000 1 0.5 2 0.5 2'],
	['generic lists of texts and records', `function get<T>(list: T[], ${key}) { return list[key]; } function kind<T>(list: T[], ${key}) { const v = list[key]; return typeof v === 'number' ? 'n' : 't'; } const mixed: (string | f64)[] = [2.5, 'a'], rows: { x: f64 }[] = [{ x: 2.5 }];
		console.log(get(['a'], 0), get(['a', 'b'], 'length'), get(mixed, 0), get(mixed, 'length'), typeof get(rows, 0), get(rows, 'length'), kind(mixed, 0), kind(['a'], 0), kind(['a'], 'length'));`, 'a 2 2.5 2 object 1 n t n'],
	['a generic class', "class Stack<T> { #list: T[] = []; push(v: T) { this.#list.push(v); } get(key: i32 | 'length'): T | i32 { return this.#list[key]; } } const s = new Stack<f64>(); s.push(2.5); s.push(3.5); console.log(s.get(0), s.get(1), s.get('length'));", '2.5 3.5 2'],
	['other generic lists', `interface Box<T> { list: T[] } function a<T>(l: readonly T[], ${key}) { return l[key]; } function b<T>(l: T[][], ${key}) { return l[0][key]; } function c<T>(box: Box<T>, ${key}) { return box.list[key]; } function d<T>(l: (T | string)[], key: 0 | 1 | 'length') { return l[key]; }
		function e<T extends f64>(l: T[], ${key}) { return l[key]; } function f<T, U>(l: [T, U], key: 0 | 1 | 'length') { return l[key]; } function g<T>(l: T[], ${key}, v: T): T | i32 { if (key !== 'length') l[key] = v; return l[key]; } const own: f64[] = [2.5], pair: [f64, string] = [2.5, 'b'], box: Box<f64> = { list: own };
		console.log(a(own, 0), a(own, 'length'), b([own], 0), b([own], 'length'), c(box, 0), c(box, 'length'), d<f64>([2.5, 'q'], 0), d<f64>([2.5, 'q'], 'length'), e(own, 0), e(own, 'length'), f(pair, 0), f(pair, 1), f(pair, 'length'), g(own, 0, 4.5), g(own, 'length', 1.5));`,
	'2.5 1 2.5 1 2.5 1 2.5 2 2.5 1 2.5 b 2 4.5 1'],
	['patterns and callbacks of a generic list', `function a<T>(l: T[], ${key}) { const { [key]: v } = l; return v; } function b<T>(l: (T | undefined)[], ${key}, d: T) { const { [key]: v = d } = l; return v; } function c<T>(l: T[]) { return ([0, 'length'] as const).map(key => l[key]); } function d<T>(l: T[], ${key}) { return \`\${l[key]}\`; }
		const own: f64[] = [2.5], some: (f64 | undefined)[] = [undefined, 3.5]; console.log(a(own, 0), a(own, 'length'), b<f64>(some, 0, 1.5), b<f64>(some, 'length', 1.5), c(own).join(), d(own, 0), d(own, 'length'));`, '2.5 1 1.5 2 2.5,1 2.5 1'],
];

test('a generic function reads an element or a length of each list', { timeout: 300000 }, t => compareAll(t, generic));

test('a number of a generic list or its length needs a test before a calculation', () => {
	const get = `function get<T>(list: T[], ${key}) { return list[key]; }`;
	refuse(`${get} const list: f64[] = [3]; const v = get(list, 0); console.log(v / 2);`, /The numeric type of an operand is not known here/);
});

// The storage of a constant tuple follows from its values.
const constants = [
	['whole numbers and fractions', `const sizes = [8, 12.5, 16] as const, low = [16777217, 0.5] as const, exact = [5, 0.1] as const; function a(key: 0 | 1 | 2 | 'length') { return sizes[key]; } function b(key: 0 | 1 | 'length') { return low[key]; } function c(key: 0 | 1 | 'length') { return exact[key]; }
		console.log(a(0), a(1), a(2), a('length'), a(0) / 16, b(0), b(1), b('length'), c(0), c(1), c('length'));`, '8 12.5 16 3 0.5 16777217 0.5 2 5 0.1 2'],
	['patterns, loops and callbacks', `const sizes = [8, 12.5, 16] as const; function a(key: 0 | 1 | 'length') { const { [key]: v } = sizes; return v / 16; } let sum: f64 = 0; for (const key of [0, 1, 'length'] as const) sum += sizes[key];
		console.log(a(0), a(1), a('length'), sum, ([1, 'length'] as const).map(key => sizes[key] + 1).join());`, '0.5 0.78125 0.1875 23.5 13.5,4'],
	['texts between the numbers', `const all = ['a', 1, 2.5, null] as const; function a(key: 0 | 1 | 2 | 3 | 'length') { const v = all[key]; return typeof v === 'number' ? v / 4 : v; } console.log(a(0), a(1), a(2), a(3), a('length'));`, 'a 0.25 0.625 null 1'],
	['values of variables', `const a: u8 = 7, b: i64 = 9, n: f32 = 1.5, x = [a, 0.5] as const, y = [n, 1] as const, z = [b, 3] as const; const all = [0, 1, 'length'] as const; console.log(all.map(key => x[key]).join(), all.map(key => y[key] / 2).join(), all.map(key => z[key] + 1).join());`, '7,0.5,2 0.75,0.5,1 10,4,3'],
	['a key that is any index', "const sizes = [8, 12.5, 16] as const, pair: [i32, f64] = [5, 2.5]; function a(key: i32 | 'length') { return sizes[key]; } function b(key: i32 | 'length') { return pair[key]; } console.log(a(0), a(1), a('length'), b(0), b(1), b('length'));", '8 12.5 3 5 2.5 2'],
];

test('a key reads each number of a constant tuple and its length', { timeout: 300000 }, t => compareAll(t, constants));

test('a read without a common number type asks for a test of the key', () => {
	const TEST = /This key can be 'length', and no known number type holds every element and the length\. Test the key first, for example with key !== 'length'/;
	const k = "k: 0 | 1 | 'length'", get = `(list: [i64, u64], ${k})`;
	for (const source of [`function f${get} { return list[k] + 1; }`, `function f${get} { return list[k] / 2; }`, `function f${get} { const v = list[k]; return v * 2; }`, `function f${get} { const { [k]: v } = list; return v + 1; }`, `function f${get} { return 2 - list[k]; }`,
		`function f${get}: f64 { return list[k]; }`]) refuse(source + ' f([1, 2], 0);', TEST);
	// The program runs after a test, and a read that needs no number type never has to be tested.
	for (const source of [`function f${get} { if (k === 'length') return 0; const v = list[k]; return k === 0 ? list[k] + 1 : 2; }`, `function f${get} { return \`\${list[k]}\`; }`, `function f${get} { return list[k]; }`]) compile(source + ' f([1, 2], 0);');
});

test('an async function delivers an element or a length', { timeout: 300000 }, t => compareAll(t, [['async functions', `async function a(list: u8[], ${key}) { const v = list[key]; await Promise.resolve(); return v === list[key] ? v + 1 : -1; }
	async function b(list: string[], ${key}): Promise<string | f64> { await Promise.resolve(); return list[key]; }
	async function main() { console.log(await a([7, 8], 0), await a([7, 8], 'length')); const v = await b(['x'], 'length'); console.log(await b(['x'], 0), typeof v === 'number' ? v / 4 : v); } main();`, '8 3', 'x 0.25']]));

// A script converts each number that it reads. It would hide a wrong read of the programs above.
const scripts = [
	['a script', { main: "import { clear, less } from './lib.js'; const list: f64[] = [5.5, 6, 7]; less(list, 0); less(list, 'length'); console.log(list.join()); clear(list, 0); console.log(list.join()); clear(list, 'length'); console.log(list.length);",
		lib: "/** @param {number[]} d @param {0 | 'length'} k */ export function clear(d, k) { d[k] = 0; }\n/** @param {number[]} d @param {0 | 'length'} k */ export function less(d, k) { d[k]--; d[k] -= 1; }" }, '3.5', '0', '0'],
	['the numbers of a script', { main: "import { size } from './lib.js'; const list: f64[] = [5.5, 6, 7]; console.log(size(list, 0), size(list, 'length'));", lib: "/** @param {number[]} d @param {0 | 'length'} k */ export function size(d, k) { return d[k] + 1; }" }, '6.5 4'],
	['the constants of a script', { main: "import { modes, low } from './lib.js'; function a(key: 0 | 'length') { return modes[key]; } function b(key: 0 | 'length'): i32 { const { [key]: v } = modes; return v; } const list: (0.1 | 5)[] = [0.1, 5]; console.log(a(0) + 1, a('length') + 1, a(0) === 5, b(0), b('length'), low(list, 'length'));",
		lib: "/** @type {(1 | 5)[]} */ export const modes = [5, 1, 1];\n/** @param {(0.1 | 5)[]} d @param {0 | 'length'} k */ export function low(d, k) { return d[k] * 3; }" }, '6 4 true 5 3 6'],
];

test('scripts read and shrink lists in the same way', { timeout: 300000 }, t => compareAll(t, scripts));

test("an assertion or an old test cannot hide that list[key] can be the length", () => {
	// The assertion would hide the length.
	refuse("function first(list: string[], key: 0 | 'length') { return list[key] as string; } first(['a'], 0);", /Unsafe type assertion/);
	const OUTDATED = /This narrowing is invalid after a call, await, yield or store/;
	refuse("function next(list: (i32 | null)[], key: 0 | 'length'): i32 { if (list[key] !== null) { list[0] = null; return list[key] + 1; } return -1; } next([4], 0);", OUTDATED);
	refuse("const list = ['a']; const add = () => { list.push('b'); }; function size(key: 0 | 'length'): i32 { if (typeof list[key] === 'number') { add(); return list[key] + 1; } return -1; } size(0);", OUTDATED);
});

const texts = [
	['a test of a text', `const log: string[] = []; let calls: i32 = 0; const note = () => { calls++; log.push('x'); }; function a(text: string, ${key}) { if (typeof text[key] === 'number') { log.push('n'); log[0] = 'm'; note(); return text[key] + 1; } note(); return text[key] + '!'; }
		function b(text: string, ${key}) { if (typeof text[key] === 'string') { log.push('s'); return text[key].toUpperCase(); } return '-'; } function c(text: 'abc' | 'de' | null, ${key}): i32 { if (text !== null && typeof text[key] === 'number') { note(); return text[key] + 1; } return 0; }
		console.log(a('abc', 0), a('abc', 'length'), b('abc', 0), b('abc', 'length'), c('de', 'length'), c('abc', 0), c(null, 0), log.length, calls);`, 'a! 4 A - 3 0 0 5 3'],
];

test('a store into a list keeps a test of text[key]', { timeout: 300000 }, t => compareAll(t, texts));

const views = [
	['a match result as a record', `const m = 'xab'.match(/a(b)/)!; function size(x: { length: i32 }) { return x.length + 1; } function both(x: { readonly length: i32; readonly index?: i32 }) { return x.length + (x.index ?? 0); } function some<T extends { length: i32 }>(x: T) { return x.length === 1; }
		function maybe(x: { length: i32 } | null) { return (x?.length ?? 5) + 1; } function named(x: { length: i32; index: i32 }, key: 'length' | 'index') { return x[key] + 1; } class Size { constructor(readonly x: { length: i32 }) {} get twice() { return this.x.length * 2; } }
		const list = [1, 2]; list.length = 0; m.length--; console.log(size(m), both(m), some(m), size({ length: 9 }), maybe(m), maybe(null), new Size(m).twice); const e = /b/.exec('abc')!; console.log(named(e, 'length'), named(e, 'index'), \`\${size(e)}\`);`, '2 2 true 10 2 6 2', '2 2 2'],
	['a store into one of two members of a match result', `const m = 'xab'.match(/a(b)/)!; function clear(x: RegExpMatchArray, key: 'index' | 'length') { x[key] = 0; } console.log(m.index, m.length); clear(m, 'index'); console.log(m.index, m.length); clear(m, 'length'); console.log(m.index, m.length);`, '1 2', '0 2', '0 0'],
	['a pattern of a match result', `const m = 'xab'.match(/a(b)/)!; function size({ length }: { length: i32 }) { return length + 1; } function some<T extends { length: i32 }>({ length: n = 5 }: T) { return n + 1; } function key(x: { length: i32 }, k: 'length') { const { [k]: n } = x; return n + 1; } const x: { length: i32; index?: i32 } = m, { length, index = 4 } = x;
		let n: i32 = 0; const o = { n: 1 }; ({ length: n } = x); ({ length: o.n = 7 } = x); const rows: { length: i32 }[] = [m, { length: 6 }], sums: i32[] = []; for (const { length } of rows) sums.push(length + 1); for (const row of rows) sums.push(row.length * 2);
		console.log(size(m), some(m), key(m, 'length'), length + 1, index + 1, n + 1, o.n + 1, sums.join(), rows.map(x => x.length + 1).join(), rows.reduce((sum, x) => sum + x.length, 0));`, '3 3 3 3 2 3 3 3,7,4,12 3,7 8'],
	['a list as a view', `interface View<T> { readonly [index: i32]: T; readonly length: i32 } function last<T>(x: View<T>) { return x[x.length - 1]; } function size({ length }: View<string>) { return length + 1; } function sum(x: View<i32>) { let sum: i32 = 0; for (let i = 0; i < x.length; i++) sum += x[i]; return sum; }
		console.log(last(['a', 'b']), last([1, 2]) + 1, size(['a']), sum([1, 2, 3]));`, 'b 3 2 6'],
	['a record with a length of its own', `class Size { length: i32 = 4; get more() { return this.length + 1; } } const s = new Size(), b = new Uint8Array(4), r: { length: f64 } = { length: 3 }; s.length++; const { length } = b; console.log(s.more, r.length / 2, length + 1, 'abc'.match(/b/)!.length + 1);`, '6 1.5 5 2'],
];

test('a match result and a list keep their length behind a record type', { timeout: 300000 }, t => compareAll(t, views));

test('a program with a store into a record reads the length of a match result through a readonly field', { timeout: 300000 }, t => compareAll(t, [['a readonly length beside a store', `const m = 'xab'.match(/a(b)/)!; function size(x: { readonly length: i32 }) { return x.length + 1; } const bag: { length: i32 } = { length: 1 }; bag.length += 6; bag.length++; async function late(x: { readonly length: i32 }) { await Promise.resolve(); return x.length + 1; } console.log(size(m), size(bag), bag.length); late(m).then(v => console.log(v));`, '3 9 8', '3']]));

// An m[3] would find no element after x.length = 5.
test('no store into a record can make a match result longer', () => {
	const grow = 'function grow(x: { length: i32 }) { x.length = 5; } ', m = "const m = 'xab'.match(/a(b)/)!; ";
	for (const source of [`${grow}${m}grow(m);`, `${grow}const m = /a(b)/.exec('xab')!; grow(m);`, `${m}const x: { length: i32 } = m; x.length++;`, `${m}const o: { m: { length: i32 } } = { m }; o.m.length = 5;`, `${m}const o: { length: i32 }[] = [m]; o[0].length = 5;`,
		`function grow<T extends { length: i32 }>(x: T) { x.length = 5; } ${m}grow(m);`, `${m}function grow(x: { length: i32 } | string) { if (typeof x !== 'string') x['length'] = 5; } grow(m);`, `function grow(x: { length: i32; index?: i32 }) { Object.assign(x, { length: 5 }); } ${m}grow(m);`,
		`function each(f: (x: RegExpMatchArray) => void) { ${m}f(m); } each((x: { length: i32 }) => { x.length = 5; });`]) refuse(source, /this program stores into the length of a record, and an array length may only shrink\. Declare the field as readonly length/);
});

test('a typed array needs a test of such a key', () => refuse("function show(bytes: Uint8Array, key: 0 | 'length') { console.log(bytes[key]); } show(new Uint8Array(2), 0);",
	/This key can be 'length', and a typed array has no common read for its elements and its length\. Test the key first/));

test('a list or record needs a test before its length is read, also in an update', () => {
	const x = 'function cut(x: i32[] | { length: i32 })';
	for (const update of ['x.length--;', 'x.length -= 1;', 'x.length = x.length - 1;'])
		refuse(`${x} { ${update} } cut([1]);`, /length is a built-in operation for some types of this value/);
});
