// SilicTS destructuring patterns over built-in values. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

// The properties of each value, as JavaScript defines them.
const receivers = {
	map: { type: 'Map<string, i32>', make: "new Map([['a', 1], ['b', 2]])", props: { size: 2 } },
	readonlyMap: { type: 'ReadonlyMap<string, i32>', make: "new Map([['a', 1], ['b', 2]])", props: { size: 2 } },
	set: { type: 'Set<i32>', make: 'new Set([1, 2, 3])', props: { size: 3 } },
	bytes: { type: 'Uint8Array', make: 'new Uint8Array(3)', props: { length: 3, byteLength: 3, byteOffset: 0, BYTES_PER_ELEMENT: 1 } },
	reals: { type: 'Float64Array', make: 'new Float64Array(3)', props: { byteLength: 24, length: 3, byteOffset: 0, BYTES_PER_ELEMENT: 8 } },
	view: { type: 'DataView', make: 'new DataView(new ArrayBuffer(8), 2)', props: { byteLength: 6, byteOffset: 2 } },
	arrayBuffer: { type: 'ArrayBuffer', make: 'new ArrayBuffer(8)', props: { byteLength: 8 } },
	buffer: { type: 'Buffer', make: "Buffer.from('abc')", props: { length: 3, byteLength: 3, byteOffset: 0 } },
	string: { type: 'string', make: "'hello'", props: { length: 5 } },
	list: { type: 'i32[]', make: '[4, 5, 6]', props: { length: 3 } },
	readonlyList: { type: 'readonly string[]', make: "['a', 'b']", props: { length: 2 } },
	tuple: { type: '[i32, string]', make: "[1, 'a']", props: { length: 2 }, other: 2 },
	error: { type: 'Error', make: "new Error('bad')", props: { message: 'bad', name: 'Error' } },
	regexp: { type: 'RegExp', make: '/a+/gi', props: { source: 'a+', flags: 'gi' } },
	record: { type: '{ w: i32; h: i32 }', make: '{ w: 3, h: 4 }', props: { w: 3, h: 4 } },
};

// Every form reads p, the first property of s, or all of them.
function patternForms({ type, make, props, other: fallback = 7 }) {
	const names = Object.keys(props), p = names[0], text = typeof props[p] === 'string', T = text ? 'string' : 'i32', other = text ? "'z'" : fallback;
	const show = (...items) => `console.log(${items.map(v => text ? `${v} + '!'` : `${v} * 2, ${v} / 2`).join(', ')});`;
	const want = (...items) => items.map(v => text ? v + '!' : `${v * 2} ${Math.trunc(v / 2)}`).join(' ');
	const source = `const s: ${type} = ${make};`, all = want(...Object.values(props)), one = want(props[p]);
	const forms = [
		[`${source} const { ${names.join(', ')} } = s; ${show(...names)}`, all],
		[`${source} const { ${names.map((n, i) => `${n}: v${i}`).join(', ')} } = s; ${show(...names.map((_, i) => 'v' + i))}`, all],
		[`${source} let { ${p} } = s; ${p} += ${text ? "'q'" : 1}; ${show(p)}`, want(props[p] + (text ? 'q' : 1))],
		[`${source} const { ['${p}']: a, '${p}': b } = s; ${show('a', 'b')}`, want(props[p], props[p])],
		[`${source} const k = '${p}'; const { [k]: v } = s; ${show('v')}`, one],
		[`${source} const { ${p} = ${other} }: ${type} = s; ${show(p)}`, one],
		[`let n = 0; function f(): ${type} { n++; return ${make}; } const { ${p}: a, ${p}: b } = f(); console.log(n, a === b);`, '1 true'],
		[`const o: { s: ${type} } = { s: ${make} }; const { s: { ${p} } } = o; ${show(p)}`, one],
		[`const o: (${type})[] = [${make}]; const [{ ${p} }] = o; ${show(p)}`, one],
		[`${source} let v: ${T} = ${other}; ({ ${p}: v } = s); ${show('v')}`, one],
		[`${source} let ${p}: ${T} = ${other}; ({ ${p} } = s); ${show(p)}`, one],
		[`${source} let v = ${other}; ({ ${p}: v = ${other} } = s); ${show('v')}`, one],
		[`${source} const o: { v: ${T}; l: ${T}[] } = { v: ${other}, l: [${other}] }; ({ ${p}: o.v, ${p}: o.l[0] } = s); ${show('o.v', 'o.l[0]')}`, want(props[p], props[p])],
		[`${source} let v: ${T} = ${other}; const w = ({ ${p}: v } = s); ${show('w.' + p)}`, one],
		[`const o: { s: ${type} } = { s: ${make} }; let v: ${T} = ${other}; ({ s: { ${p}: v } } = o); ${show('v')}`, one],
		[`const o: (${type})[] = [${make}]; let v: ${T} = ${other}; [{ ${p}: v }] = o; ${show('v')}`, one],
		[`function f({ ${p} }: ${type} = ${make}): ${T} { return ${p}; } const a = f(), b = f(${make}); ${show('a', 'b')}`, want(props[p], props[p])],
		[`const l: (${type})[] = [${make}]; const v = l.map(({ ${p} }) => ${p})[0]; ${show('v')}`, one],
		[`const l: (${type})[] = [${make}]; let v: ${T} = ${other}; for (const { ${p} } of l) ${show(p)} for ({ ${p}: v } of l) ${show('v')}`, one, one],
		[`${source} const { ${p} } = s; const f = (): ${T} => ${p}; const v = f(); ${show('v')}`, one],
		[`function f<X extends ${type}>(x: X): ${T} { const { ${p} } = x; return ${p}; } const v = f(${make}); ${show('v')}`, one],
		[`${source} const o: { s?: ${type} } = {}; const { s: { ${p} } = s } = o; ${show(p)}`, one],
		[`${source} const {} = s; console.log(1);`, '1'],
	];
	if (!text) forms.push([`${source} let v: f64 = 0; ({ ${p}: v } = s); console.log(v / 4);`, String(props[p] / 4)]);
	return forms;
}

const names = Object.keys(receivers), size = 4;
for (let at = 0; at < names.length; at += size) {
	const group = names.slice(at, at + size);
	test(`a pattern over a ${group.join(', ')} reads each property like an ordinary access`, t => {
		const cases = group.flatMap(name => patternForms(receivers[name])), expected = cases.flatMap(([, ...lines]) => lines);
		return compareTyped(t, "import { Buffer } from '@silicts/buffer';\n" +
			cases.map(([body], i) => `function form${i}(): void { ${body} }\nform${i}();`).join('\n'), expected, () => {});
	});
}

test('a pattern reads its source once, then each key and target in source order', t => compareTyped(t, `
	const m = new Map([[1, 2]]), o: { v: i32 } = { v: 0 };
	function key(): 'size' { console.log('key'); return 'size'; }
	function source(): Map<i32, i32> { console.log('source'); return m; }
	function target(): { v: i32 } { console.log('target'); return o; }
	const { [key()]: n } = source();
	console.log(n);
	({ [key()]: target().v } = source());
	console.log(o.v);
	class A { get size(): i32 { console.log('get'); return 5; } }
	const { size, size: again } = new A();
	console.log(size / 2, again);
`, ['source', 'key', '1', 'source', 'key', 'target', '1', 'get', 'get', '2 5'], () => {}));

test('nested patterns read every iterable and convert each number to its target', t => compareTyped(t, `
	const pairs = new Map([['k', new Set([1, 2])]]);
	let k = '', n: i32 = 0, i: f64 = 0, r: f64 = 0;
	[[k, { size: n }]] = pairs; console.log(k, n);
	for ([k, { size: r }] of pairs) console.log(k, r / 4);
	for (const [name, { size }] of pairs.entries()) console.log(name, size);
	[[k, r]] = new Map([['a', 1.5]]); console.log(k, r / 4);
	[, [k, n]] = new Map([['a', 1], ['b', 2]]); console.log(k, n);
	[[i, r]] = [1.5].entries(); console.log(i / 2, r / 4);
	[{ v: r }] = new Set([{ v: 1.5 }]); console.log(r / 4);
	[{ length: r }] = new Map([['k', 1]]); console.log(r / 4);
	[, { length: r }] = 'abc'; console.log(r / 4);
	function* sets(): Generator<Set<i32>> { yield new Set([1, 2]); }
	[{ size: r }] = sets(); console.log(r / 4);
	const [{ size: first }] = sets(); console.log(first);
	const none: Set<i32>[] = [];
	[{ size: n } = new Set([1, 2, 3])] = none; console.log(n);
	const o: { a?: { s: Set<i32> } } = {};
	({ a: { s: { size: n } } = { s: new Set([1, 2]) } } = o); console.log(n);
	const found = /b(c)/.exec('abc');
	if (found) { const { index, input, length } = found; console.log(index / 2, input, length); }
	const { buffer: { byteLength } } = new Uint8Array(4); console.log(byteLength / 3);
`, ['k 2', 'k 0.5', 'k 2', 'a 0.375', 'b 2', '0 0.375', '0.375', '0.5', '0.25', '0.5', '2', '3', '2', '0 abc 2', '1'], () => {}));

test('an assignment pattern reads a numeric key like an index', t => compareTyped(t, `
	let x: f64 = 0, y: f64 = 0, n = 0, small: u8 = 0;
	const ints: i32[] = [25], rows: i32[][] = [[25]], records: { v: i32 }[] = [{ v: 25 }], sets = [new Set([25])];
	const fresh = [25, 3], tuple = [25, 'a'] as const, item: i32 = 9;
	({ 0: x } = ints); console.log(x / 4);
	({ 0: [x] } = rows); console.log(x / 4);
	({ 0: { v: x } } = records); console.log(x / 4);
	({ 0: { size: x } } = sets); console.log(x / 4);
	({ 1: x } = fresh); console.log(x / 4);
	({ 0: x } = tuple); console.log(x / 4);
	({ 0: x, 1: y } = [item, 3]); console.log(x / 4, y / 4);
	({ 0: { 0: x }, length: y } = [[5]]); console.log(x / 4, y / 4);
	({ 0: n } = ints); console.log(n / 4);
	({ 0: small } = [300, item]); console.log(small);
	({ 3: x = item } = ints); console.log(x / 4);
	for ({ 0: x } of rows) console.log(x / 4);
`, ['6.25', '6.25', '6.25', '0.25', '0.75', '6.25', '2.25 0.75', '1.25 0.25', '6', '44', '2.25', '6.25'], () => {}));

test('an assignment pattern takes the elements of an iterable from its cursor', t => compareTyped(t, `
	class Cursor<K> {
		private i = 0;
		constructor(readonly name: K) {}
		next(): IteratorResult<Set<i32>> { return this.i++ < 2 ? { done: false, value: new Set([1, 2]) } : { done: true, value: undefined }; }
	}
	class Sets { [Symbol.iterator](): Cursor<string> { return new Cursor('sets'); } }
	class Ready { private i = 0; next() { return { done: this.i++ > 1, value: { v: 25, l: [5] } }; } }
	class Records { [Symbol.iterator](): Ready { return new Ready(); } }
	let n = 0, x: f64 = 0, y: f64 = 0;
	[{ size: n }] = new Sets(); console.log(n / 2);
	[, { size: x }] = new Sets(); console.log(x / 4);
	[{ v: x, l: [y] }] = new Records(); console.log(x / 4, y / 4);
	const read = <T extends Iterable<Set<i32>>>(sets: T): void => { [{ size: x }] = sets; };
	read(new Sets()); console.log(x / 4);
`, ['1', '0.5', '6.25 1.25', '0.5'], () => {}));

test('an inferred accumulator reads a pattern slot with the width of its source', t => compareTyped(t, { source: `
	import { size } from './size.js';
	const wide: i64 = 5000000001, byte: u8 = 5, on = byte > 4;
	class Item { n = 5; w = wide; static s = 6; get g() { return 7; } constructor(readonly p = 8) {} }
	class Child extends Item {}
	function area(): i32 { const { w, h } = { w: 3, h: 4 }; let s = 0; s += w * h; return s; }
	const [a, b] = [1, 0.5], [x, { y: [z] }] = [wide, { y: [byte] }], { w } = on ? { w: 3 } : { w: 5 }, { w: c } = { w: 3 } as const;
	const { n, w: long, g, p } = new Item(), { s } = Item, { n: inner } = new Child(), { w: width, h: height } = size, { 0: first } = [9, 4];
	let ints = 0, longs = 0, real = 0.5, member = 0, result = 0;
	ints += a + z + w + c + n + g + p + s + inner; longs += x + long; real += b;
	({ n: member } = new Item()); result += width * height + first;
	console.log(area() / 5, ints / 2, longs / 4, real, member / 2, result / 2);
	console.log(n / 2, g / 2, p / 3, s / 4, inner / 2, long / 2);
`, files: { 'size.ts': 'export const size = { w: 3, h: 4 } as const;' } }, ['2 21 2500000000 1 2 10', '2 3 2 1 2 2500000000'], () => {}));

test('a parameter pattern has the slots that its defaults declare', t => compareTyped(t, `
	const count: i64 = 7, on = count > 1;
	function area({ w, h } = { w: 3, h: 4 }) { return w * h; }
	function mix([a, b] = [3, 0.5]) { return a / 2 + b; }
	function part({ w = 1, h = 2 } = {}): i32 { return w * h; }
	function deep({ a: { w }, l: [x] } = { a: { w: 3 }, l: [count] }) { return w / 2 + x / 2; }
	function either({ w } = on ? { w: 3 } : { w: 5 }) { return w / 2; }
	class Box { constructor({ w } = { w: 3 }) { console.log(w / 2); } size([w] = [3]): i32 { return w / 2; } }
	let sum = 0;
	const add = ([a, b] = [1, 2]): void => { sum += a * b; };
	add(); add([3, 4]);
	console.log(area() / 5, area({ w: 1, h: 2 }) / 4, mix(), mix([5, 1]), part(), part({ w: 5 }));
	console.log(deep(), deep({ a: { w: 5 }, l: [9] }), either(), either({ w: 5 }), sum / 4);
	console.log(new Box().size(), new Box({ w: 5 }).size([5]));
`, ['2 0 1.5 3 2 10', '4 6 1 2 3', '1', '2', '1 2'], () => {}));

test('a catch clause can destructure the caught error', t => compareTyped(t, `
	let saved = (): string => 'x';
	try { throw new Error('bad'); } catch ({ message, name }) { console.log(message, name, message.length); saved = () => message; }
	console.log(saved());
	try { throw new Error('bad'); } catch ({ message: { length } }) { console.log(length / 2); }
	try { throw new Error('bad'); } catch ({ message: m = 'none' }) { m += '!'; console.log(m); }
	try { throw new Error('bad'); } catch ({}) { console.log('empty'); }
	function f(): string { try { throw new Error('a'); } catch ({ message }) { return message; } finally { console.log('finally'); } }
	console.log(f());
	try { try { throw new Error('a'); } catch ({ message }) { throw new Error(message + 'b'); } } catch ({ message }) { console.log(message); }
	async function g(): Promise<void> { try { await Promise.reject(new Error('later')); } catch ({ message }) { console.log(message); } }
	g();
`, ['bad Error 3', 'bad', '1', 'bad!', 'empty', 'finally', 'a', 'ab', 'later'], () => {}));

test('a catch pattern cannot see the names of its block', t => {
	const compile = body => compileSource(`try { throw new Error('a'); } catch ({ message }) { ${body} }`, { fileName: 'fixture.ts' });
	assert.throws(() => compile("const message = 'b'; console.log(message);"), /Cannot redeclare block-scoped variable 'message'/);
	assert.throws(() => compile('function message(): void {}'), /Duplicate identifier 'message'/);
	return compareTyped(t, `
		let saved: () => string = () => '';
		const q = 'outer', __silictsCaught = 'user';
		function key(read: () => string): 'message' { saved = read; return 'message'; }
		function fail(text: string): void { throw new Error(text); }
		try { fail('a'); } catch ({ [key(() => q)]: m }) { const q = 'inner'; console.log(m, q, saved()); }
		try { fail('b'); } catch ({ message: m = q }) { let q = 'inner'; q += m; console.log(q); }
		try { fail('c'); } catch ({ message }) { console.log(__silictsCaught, late()); function late(): string { return message; } }
		const reads: (() => string)[] = [];
		for (const i of [1, 2, 3]) {
			try { fail('d' + i); } catch ({ message }) { if (i === 2) continue; const text = message + '!'; reads.push(() => text + message); }
		}
		console.log(reads.map(read => read()).join());
	`, ['a inner outer', 'innerb', 'user c', 'd1!d1,d3!d3'], () => {});
});

test('a pattern reads a record that a module declares', t => compareTyped(t, `
	const r = { w: 3, h: 4 }, words = { a: 'a', b: true }, deep = { a: { w: 3 }, h: 4 };
	const { w, h } = r;
	let s = 0;
	s += w * h;
	console.log(s, r.w);
	const { a, b } = words;
	console.log(a, b);
	const { a: inner, h: height } = deep, { w: width } = deep.a;
	inner.w = 5;
	console.log(deep.a.w, width * height);
	const { w: only, ...rest } = r;
	console.log(only, rest.h);
	const fixed = { x: 0.5, y: 2 } as const, { x, y } = fixed;
	console.log(x / 2, y / 4);
	function area(): i32 { return w * h; }
	console.log(area());
`, ['12 3', 'a true', '5 12', '3 4', '0.25 0', '12'], () => {}));

test('the length of a tuple has the kind of every other length', t => compareTyped(t, `
	const t: [i32, string] = [1, 'a'], mixed = [1, 0.5] as const, three: [i32, i32, i32] = [1, 2, 3];
	let n = 0, real: f64 = 0;
	n += t.length * 2; real += t.length / 4;
	console.log(n, real, t.length * 0.25, t['length'] * 2, mixed.length / 4);
	const converted: f64 = t.length, exact: 2 = t.length, list = [t.length, 1], map = new Map([['a', t.length]]);
	console.log(converted / 4, exact / 4, list[0] / 4, map.get('a')! / 4);
	let sum = 0;
	for (let i = 0; i < three.length; i++) sum += three[i] * three.length;
	console.log(sum);
	function either(t: [i32] | [i32, i32]): i32 { return t.length === 2 ? t[0] + t[1] : t.length; }
	function generic<T extends [i32, string]>(x: T): i32 { const { length } = x; return x.length * 2 + length; }
	function optional(t?: [i32, string]): i32 { return t?.length ?? 9; }
	console.log(either([1]), either([5, 6]), generic(t), optional(), optional(t));
`, ['4 0 0.5 4 0', '0.5 0 0 0', '18', '1 11 6 9 2'], () => {}));

test('a computed key with a false JSDoc type stops before the read', t => compareTyped(t, { source: `
	import { key } from './key.js';
	const m = new Map([[1, 2]]);
	const { [key('size')]: n } = m;
	console.log(n);
	const { [key('other')]: o } = m;
	console.log(o);
`, files: { 'key.js': "/** @param {string} name @returns {'size'} */\nexport function key(name) { return /** @type {'size'} */ (name); }\n" } },
['1'], (_, failure) => assert.ok(failure), 'panic: reached unreachable code'));

test('a pattern can read the fields of a record that also configures a resource', t => {
	const use = "import { gpio } from '@silicts/hardware'; const cfg = { led: 7, gain: 3, row: { x: 5 } }; const led = gpio.output({ pin: cfg.led, initial: false });";
	for (const change of ['cfg.gain = 9;', 'cfg.gain++;', '[cfg.gain] = [9];', 'const { row } = cfg; row.x = 4;', 'const { gain, ...rest } = cfg; rest.led = 4;', 'const alias = { cfg }; alias.cfg.led = 1;'])
		assert.throws(() => compileSource(use + change, { fileName: 'fixture.ts' }), /1:122: Static configuration cannot read a mutable runtime object.*changes cfg or uses it/, change);
	return compareTyped(t, `
		import { gpio } from '@silicts/hardware';
		const cfg = { led: 7, gain: 3, row: { x: 5 } };
		const { gain } = cfg;
		const led = gpio.output({ pin: cfg.led, initial: false });
		const { led: pin, row: { x } } = cfg;
		function show(): void { const { gain: g = 1 } = cfg; console.log(g / 2, cfg.led); }
		show();
		console.log(gain, pin / 2, x / 2);
	`, ['1 7', '3 3 2'], () => {});
});

test('a record type cannot read the operation of a built-in value', t => {
	const compile = source => compileSource(source, { fileName: 'fixture.ts' });
	const lengths = '{ readonly length: i32 }', sizes = '{ readonly size: i32 }';
	for (const read of ['return x.length / 2;', 'const { length } = x; return length / 2;', 'let n = 0; ({ length: n } = x); return n / 2;'])
		for (const type of ['string', 'i32[]', '[i32, i32]']) assert.throws(() => compile(
			`function f(x: ${type} | ${lengths}): i32 { ${read} } console.log(f({ length: 5 }));`), /length is a built-in operation for some types/, type + read);
	for (const [source, message] of [
		[`function f(x: ${lengths}): i32 { return x.length; } f('abc');`, /length is a built-in operation of string/],
		[`function f({ size }: ${sizes}): i32 { return size; } f(new Map([[1, 2]]));`, /size is a built-in operation of Map/],
		[`function f<T extends ${sizes}>(x: T): i32 { return x.size; } f(new Set([1]));`, /size is a built-in operation of Set/],
		[`const x: ${sizes} = new Set([1]); console.log(x.size);`, /size is a built-in operation of Set/],
		["const x: { trim(): string } = ' a '; console.log(x.trim());", /trim is a built-in operation of string/],
		['const x: { readonly byteLength: i32 } = new ArrayBuffer(3); console.log(x.byteLength);', /byteLength is a built-in operation of ArrayBuffer/],
	]) assert.throws(() => compile(source), message, source);
	return compareTyped(t, `
		interface Sized { readonly size: i32 }
		class Box implements Sized { readonly size = 6; }
		function half(x: Sized): i32 { return x.size / 2; }
		function count(x: string | i32[] | { readonly length: i32 }): i32 {
			if (typeof x === 'string' || Array.isArray(x)) return x.length / 2;
			return x.length * 2;
		}
		const items: Iterable<i32> = new Set([1, 2]);
		console.log(half(new Box()), half({ size: new Map([[1, 2], [3, 4]]).size }), [...items].length / 2);
		console.log(count('abcd'), count([1, 2, 3]), count({ length: 5 }));
	`, ['3 1 1', '2 1 10'], () => {});
});

test('an assignment pattern reads a missing optional field', async t => {
	await compareTyped(t, `
		interface P { x?: i32 }
		interface O { w?: i32; v?: f64; u?: u8; p: P }
		class C { x: i32 | undefined = 1; }
		const c = new C(), list: O[] = [{ p: {} }, { w: 3, v: 2.5, u: 200, p: { x: 4 } }];
		let w: f64 | undefined, v: f64 | undefined, u: i32 | undefined, d: i32 = 0;
		for (const o of list) {
			({ w, v, u, w: d = 9, p: { x: c.x } } = o);
			console.log(w, v, u, d, c.x);
		}
		for ({ w } of list) console.log(w);
		type U = { kind: 'a', n?: i32 } | { kind: 'b', n: i32 };
		const all: U[] = [{ kind: 'a' }, { kind: 'b', n: 2 }];
		let n: i32 | undefined;
		for (const item of all) { ({ n } = item); console.log(n); }
	`, ['undefined undefined undefined 9 undefined', '3 2.5 200 3 4', 'undefined', '3', 'undefined', '2'], () => {});
});

test('a pattern reads a class object, a text or an empty record behind the type of a record', async t => {
	await compareTyped(t, `
		class K { static size: i32 = 4; static n: i32 = 1; }
		interface Z { size: i32 }
		const sizes: Z[] = [{ size: 1 }, K, { size: 2 }];
		let s: i32 = K.n;
		for (const { size } of sizes) s += size;
		interface L { length?: i32 }
		const lengths: L[] = [{ length: 3 }, { length: 4 }, {}];
		for (const { length } of lengths) s += length ?? 7;
		interface O { w?: i32; t?: string }
		function area({ w = 1, t }: O = {}): i32 { return w + (t ?? '').length; }
		for (let i: i32 = 0; i < 3; i++) s += area() + area({ w: i }) + area({ t: 'abc' });
		console.log(s);
	`, ['40'], () => {});
});

test('a pattern that cannot read its source has a source error', () => {
	const compile = source => compileSource(source, { fileName: 'fixture.ts' });
	for (const [source, message] of [
		['function f(x: Map<i32, i32> | Set<i32>): i32 { const { size } = x; return size; } f(new Set([1]));', /size is a built-in operation for some types/],
		['function f(x: Map<i32, i32> | { size: i32 }): i32 { const { size } = x; return size; } f({ size: 1 });', /size is a built-in operation for some types/],
		['const { 0: a } = new Uint8Array(2); console.log(a);', /cannot read an element of this value/],
		['function f(a: i32): i32 { return a; } const { length } = f; console.log(length);', /A pattern cannot read length of/],
		['const { size, ...rest } = new Map([[1, 2]]); console.log(size);', /Object rest needs a proven plain-record source/],
		['const { get } = new Map([[1, 2]]); get(1);', /this-using method cannot be destructured/],
		['const { PI } = Math; console.log(PI);', /Math is not a value/],
		["try { throw new Error('a'); } catch ([a]) { console.log(1); }", /iterator/],
	]) assert.throws(() => compile(source), message, source);
});
