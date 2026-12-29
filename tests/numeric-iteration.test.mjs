// SilicTS widths of the entries of maps, sets, lists of tuples and generators. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped as compare } from './typed-executors.mjs';

// The types of a chain settle in several rounds. No round may lose the types
// of the rest of the program, so every program here also holds a chain.
const chain = '\nconst links = [{ y: 7.5 }], chain = links.map(x => ({ x, y: 5 })).map(x => ({ x, z: 1 }));';
const compareTyped = (t, source, ...rest) => compare(t, source + chain, ...rest);

// Every value is exact in its type, so that Node prints the same text.
const values = { int: ['5', '-3'], u8: ['250', '7'], i64: ['5', '-9'], u64: ['5', '9'], f32: ['2.5', '0.75'], f64: ['2.5', '0.1'], string: ["'a'", "'b'"] };
const divide = { f32: 2, f64: 2 };
const use = (K, V) => (k, v) => `{ ${V === 'string' ? `text += ${v};` : divide[V] ? `sum += ${v} / 2; text += ${v} / 2;` : `sum += ${v}; text += ${v} * 3;`}
		text += ${v} === ${values[V][0]} ? 'y' : 'n'; text += \`<\${${k}}:\${${v}}>\` + show(${v}); ${K === 'string' ? '' : `text += ${k}${divide[K] ? ' / 2' : ' * 2'};`} }`;
const forms = {
	of: (m, u) => `for (const [k, v] of ${m}) ${u('k', 'v')}`,
	let: (m, u) => `for (let [k, v] of ${m}) ${u('k', 'v')}`,
	spread: (m, u) => `for (const [k, v] of [...${m}]) ${u('k', 'v')}`,
	list: (m, u) => `const list = [...${m}]; for (const [k, v] of list) ${u('k', 'v')} ${u('list[0]![0]', 'list[0]![1]')}`,
	row: (m, u) => `for (const e of ${m}) ${u('e[0]', 'e[1]')}`,
	rowPattern: (m, u) => `for (const e of ${m}) { const [k, v] = e; ${u('k', 'v')} }`,
	callback: (m, u) => `[...${m}].forEach(([k, v]) => ${u('k', 'v')});`,
	assign: (m, u, K, V) => `let k: ${K} = ${values[K][1]}, v: ${V} = ${values[V][1]}; for (const e of ${m}) { [k, v] = e; ${u('k', 'v')} }`,
	assignOf: (m, u, K, V) => `let k: ${K} = ${values[K][1]}, v: ${V} = ${values[V][1]}; for ([k, v] of ${m}) ${u('k', 'v')}`,
	alias: (m, u) => `const other = ${m}; for (const [k, v] of other) { const copy = v; ${u('k', 'copy')} }`,
	closure: (m, u) => `const list: (() => void)[] = []; for (const [k, v] of ${m}) list.push(() => ${u('k', 'v')}); for (const f of list) f();`,
	defaulted: (m, u, K, V) => `for (const [k, v = ${values[V][1]}] of ${m}) ${u('k', 'v')}`,
};
const maps = {
	entries: (m, u) => `for (const [k, v] of ${m}.entries()) ${u('k', 'v')}`,
	spreadEntries: (m, u) => `for (const [k, v] of [...${m}.entries()]) ${u('k', 'v')}`,
	forEach: (m, u) => `${m}.forEach((v, k) => ${u('k', 'v')});`,
	next: (m, u) => `const cursor = ${m}.entries(), r = cursor.next(); if (!r.done) { ${u('r.value[0]', 'r.value[1]')} const [k, v] = r.value; ${u('k', 'v')} }`,
};
const rows = (K, V) => `[[${values[K][0]}, ${values[V][0]}], [${values[K][1]}, ${values[V][1]}]]`;
const sources = {
	map: ['m', (K, V) => `const m = new Map<${K}, ${V}>(${rows(K, V)});`],
	readonly: ['m', (K, V) => `const m: ReadonlyMap<${K}, ${V}> = new Map(${rows(K, V)});`],
	field: ['box.m', (K, V) => `class Box { m = new Map<${K}, ${V}>(${rows(K, V)}); } const box = new Box();`],
	generic: ['own.m', (K, V) => `class Own<T> { m = new Map<${K}, T>(); } const own = new Own<${V}>(); own.m.set(${values[K][0]}, ${values[V][0]});`],
	property: ['box.m', (K, V) => `const box: { m: Map<${K}, ${V}> } = { m: new Map(${rows(K, V)}) };`],
	returned: ['make()', (K, V) => `function make(): Map<${K}, ${V}> { return new Map(${rows(K, V)}); }`],
	tuples: ['m', (K, V) => `const m: [${K}, ${V}][] = ${rows(K, V)};`],
	set: ['m', (K, V) => `const m = new Set<[${K}, ${V}]>(${rows(K, V)});`],
	generator: ['gen()', (K, V) => `function* gen(): Generator<[${K}, ${V}], void, undefined> { yield [${values[K][0]}, ${values[V][0]}]; yield* ${rows(K, V)}; }`],
};
const isMap = source => !['tuples', 'set', 'generator'].includes(source);
const pairs = [['int', 'f64'], ['string', 'f32'], ['u8', 'u64'], ['f64', 'i64'], ['int', 'u8'], ['i64', 'string']];

function program(K, V, include) {
	const bodies = [];
	for (const [source, [name, make]] of Object.entries(sources)) for (const [form, write] of Object.entries({ ...forms, ...isMap(source) ? maps : {} })) {
		if (source === 'generator' && form === 'callback' || !include(bodies.length, source, form)) continue;
		bodies.push(`function ${source}_${form}(): string {
	let text = '', sum: ${V === 'string' || V === 'u8' ? 'int' : V} = 0;
	const show = (x: ${V}): string => \`(\${x})\`;
	${make(K, V)}
	${write(name, use(K, V), K, V)}
	return text + ' ' + sum;
}`, `console.log('${source} ${form} ' + ${source}_${form}());`);
	}
	return bodies.join('\n');
}
function inNode(source) {
	const logs = [];
	new Function('console', ts.transpile(source, { target: ts.ScriptTarget.ESNext }))({ log: text => logs.push(text) });
	return logs;
}

let turn = 0;
for (const [K, V] of pairs) test(`the entries of a ${K} and ${V} collection have their declared widths in every form`, t => {
	// Each program covers a different part of all the combinations.
	const part = turn++, source = program(K, V, (count, source, form) => ([...source + form].reduce((sum, c) => sum * 31 + c.charCodeAt() >>> 0, 0) + part) % 5 === 0);
	return compareTyped(t, source, inNode(source), () => {});
});

test('inferred collections and literals keep the widths of their initial values', t => compareTyped(t, `
	const n: int = 5, u: u64 = 18446744073709551615, half: f32 = 0.1;
	const table = new Map([[n, 2.5], [2, 0.5]]), wide = new Map([['a', u], ['b', 1]]), rows = [{ k: n, v: u, w: 0.5 }, { k: 2, v: 3, w: 2 }];
	let sum = 0.0;
	for (const [k, v] of table) sum += v / 2 + k;
	for (const [k, v] of wide) console.log(k + v / 2);
	for (const { k, v, w } of rows) console.log(\`\${k / 2} \${v / 2} \${w / 4}\`);
	table.set(9, half);
	console.log(\`\${sum} \${table.get(9)} \${table.get(9) === half}\`);
	const joined = n > 3 ? [1, 2] : [n, 4], either = table.get(1) ?? 1.5;
	for (const x of joined) console.log(\`\${x / 2} \${either / 2}\`);
`, ['a9223372036854775807', 'b0', '2 9223372036854775807 0.125', '1 1 0.5', '8.5 0.1 true', '0 0.75', '1 0.75'], () => {}));

test('a generic result stores the widths of its arguments or of its written destination', t => compareTyped(t, `
	class Box<T> { constructor(public value: T) {} }
	function box<T>(value: T): { value: T } { return { value }; }
	function pair<A, B>(a: A, b: B): [A, B] { return [a, b]; }
	function list<T>(...items: T[]): T[] { return items; }
	const u: u64 = 18446744073709551615, i: int = 7;
	const own = box(u), both = pair(i, u), some = list(i, 9), made = new Box(u);
	console.log(\`\${own.value / 2} \${both[0] / 2} \${both[1] / 2} \${some[1]! / 2} \${made.value / 2}\`);
	const real: { value: f64 } = box(0.1), two: [int, f64] = pair(5, 0.1), whole: [int, f64] = pair(5, i), deep: { value: [u8, f64] } = box([5, 0.1]);
	console.log(\`\${real.value} \${two[0] / 2} \${two[1]} \${whole[1] / 2} \${deep.value[0] / 2} \${deep.value[1]}\`);
	const lines = [1, 2].map(x => ({ x, half: x / 2.0 }));
	for (const { x, half } of lines) console.log(\`\${x / 2} \${half}\`);
`, ['9223372036854775807 3 9223372036854775807 4 9223372036854775807', '0.1 2 0.1 3.5 2 0.1', '0 0.5', '1 1'], () => {}));

test('promises settle with the exact width of their values', t => compareTyped(t, `
	const u: u64 = 18446744073709551615, i: int = 7, bytes: u8[] = [250, 7];
	async function split(x: u8) { return { x, part: x / 4.0 }; }
	async function run(): Promise<void> {
		for await (const x of [Promise.resolve(2.5), Promise.resolve(0.5)]) console.log('' + x / 2);
		const rows: Promise<[int, f64]>[] = [Promise.resolve([5, 0.1])];
		rows.push(Promise.resolve([7, 2.5]));
		for await (const [k, v] of rows) console.log(\`\${k / 2} \${v / 2}\`);
		const table = new Map<int, f64>([[5, 0.1]]);
		for await (const [k, v] of table) console.log(\`\${k / 2} \${v / 2}\`);
		const [a, b, c] = await Promise.all([Promise.resolve<f64>(0.1), Promise.resolve(u), i]);
		console.log(\`\${a / 2} \${b / 2} \${c / 2}\`);
		const all = await Promise.all(bytes.map(async x => x)), parts = await Promise.all(bytes.map(split));
		for (const x of all) console.log('' + x / 2);
		for (const { x, part } of parts) console.log(\`\${x / 2} \${part}\`);
		let x: f64 = 0, k: int = 0;
		for await (x of [Promise.resolve<f64>(0.1)]) console.log('' + x / 2);
		for ([k, x] of table) console.log(\`\${k / 2} \${x / 2}\`);
		[, x] = await Promise.resolve<[int, f64]>([1, 2.5]);
		console.log('' + x / 2);
	}
	run().catch((error: Error) => console.log(error.message));
`, ['1.25', '0.25', '2 0.05', '3 1.25', '2 0.05', '0.05 9223372036854775807 3', '125', '3', '125 62.5', '3 1.75', '0.05', '2 0.05', '1.25'], () => {}));

test('a width that nothing declares is reported at its source position', () => {
	const fails = (source, code) => assert.throws(() => compileSource(source, { fileName: 'app.ts' }), code);
	fails('const l = [1, 2]; const total: f64 = l.reduce((a, b) => a + b / 2.0, 0); console.log("" + total);', /app\.ts:1:\d+: An integer constant and a floating result require an explicit type/);
	fails('const n: int = 5, ints = [1, 2], reals = [0.5, 1]; const l = n > 4 ? ints : reals; console.log("" + l[0]! / 2);', /app\.ts:1:\d+: The numeric type of an operand is not known here/);
});

// A value that is a number or something else keeps the width of its numeric arm.
const others = { string: ["'z'", x => `typeof ${x} === 'string'`], null: ['null', x => `${x} === null`], undefined: ['undefined', x => `${x} === undefined`], boolean: ['false', x => `typeof ${x} === 'boolean'`] };
const arms = { u8: ['8', 'v + 1', '2'], u64: ['18446744073709551614', 'v + 1', '4611686018427387903'], i64: ['-9223372036854775807', 'v - 1', '-2305843009213693952'], f32: ['2.5', 'v / 2', '0.3125'], f64: ['0.2', 'v / 2', '0.025'] };
const holders = {
	variable: (e, show) => `const x = ${e}; ${show('x')}`,
	list: (e, show) => `const l = [${e}]; for (const x of l) ${show('x')} l.forEach(x => ${show('x')}); const y = l[0]; ${show('y')}`,
	nested: (e, show) => `for (const [x] of [[${e}]]) ${show('x')}`,
	record: (e, show) => `const r = { a: { x: ${e} } }, { a: { x } } = r; ${show('x')} ${show('r.a.x')}`,
	set: (e, show) => `for (const x of new Set([${e}])) ${show('x')}`,
	mapValue: (e, show) => `for (const [k, x] of new Map([['k', ${e}]])) ${show('x')}`,
	mapKey: (e, show) => `for (const [x, n] of new Map([[${e}, 7]])) { ${show('x')} log(n / 2 === 3 ? '' : 'n'); }`,
	generic: (e, show) => `const x = id(${e}); ${show('x')}`,
	box: (e, show) => `const { x } = box(${e}); ${show('x')}`,
	built: (e, show) => `const { x } = new Box(${e}); ${show('x')}`,
	callback: (e, show) => `const x = run(() => ${e}); ${show('x')}`,
	mapped: (e, show) => `const l = [1].map(i => ${e}); l.forEach(x => ${show('x')});`,
	returned: (e, show) => `const make = () => ${e}; const x = make(); ${show('x')}`,
	settled: (e, show) => `const x = await Promise.resolve(${e}); ${show('x')}`,
	later: (e, show) => `const make = async () => ${e}; const x = await make(); ${show('x')}`,
};
for (const [other, [none, absent]] of Object.entries(others)) test(`a number or ${other} keeps its numeric width in every container`, t => {
	const functions = [], calls = [], expected = [];
	for (const [kind, [initial, value, quarter]] of Object.entries(arms)) for (const [name, write] of Object.entries(holders)) {
		const id = `${name}_${kind}`, body = write(`b ? ${value} : ${none}`, x => `{ log(${absent(x)} ? 'z' : '' + ${x} / 4); }`);
		functions.push(`async function ${id}(b: boolean, v: ${kind}): Promise<string> { let text = ''; const log = (s: string): void => { if (s !== '') text += s + ';'; }; ${body} return text; }`);
		calls.push(`console.log('${id} ' + await ${id}(true, ${initial}) + await ${id}(false, ${initial}));`);
		const count = { list: 3, record: 2 }[name] ?? 1;
		expected.push(`${id} ${`${quarter};`.repeat(count)}${'z;'.repeat(count)}`);
	}
	return compareTyped(t, `
		function id<T>(x: T): T { return x; }
		function box<T>(x: T): { x: T } { return { x }; }
		function run<T>(f: () => T): T { return f(); }
		class Box<T> { constructor(public x: T) {} }
		${functions.join('\n')}
		async function all(): Promise<void> { ${calls.join('\n')} }
		all().catch((error: Error) => console.log(error.message));
	`, expected, () => {});
});

// Every slot below is read with a division, which tells the integer kinds from the
// floating ones. n is an int with the value 5 and v is an f64 with the value 0.1.
const direct = [
	['for (const [x, y] of [[n, 0.5], [3, 4]]) add(x / 2, y / 2);', '2.5 0.25 1.5 2'],
	['for (const r of [[n, v], [3, 4]]) add(r[0]! / 2, r[1]! / 2);', '2.5 0.05 1.5 2'],
	['for (const { x } of [{ x: n }, { x: 0.5 }]) add(x / 2);', '2.5 0.25'],
	['for (const { x: [y] } of [{ x: [n] }, { x: [v] }]) add(y / 2);', '2.5 0.05'],
	['for (const [x, y] of [[1, 2], [3, 4]]) add(x / 2, y / 2);', '0 1 1 2'],
	['for (const [x, y] of [...[[n, 0.5], [3, 4]]]) add(x / 2, y / 2);', '2.5 0.25 1.5 2'],
	['for (const [x, y] of n > 3 ? [[n, 0.5], [3, 4]] : [[1, 2]]) add(x / 2, y / 2);', '2.5 0.25 1.5 2'],
	['[[n, 0.5], [3, 4]].forEach(([x, y]) => add(x / 2, y / 2));', '2.5 0.25 1.5 2'],
	['add(...[{ x: n }, { x: 0.5 }].map(r => r.x / 2));', '2.5 0.25'],
	['add([[n, 0.5], [3, 4]].reduce((a, [x, y]) => a + x / 2 + y / 2, 0.0));', '6.25'],
	['add([[n, 0.5], [3, 4]][1]![0]! / 2, [{ x: n }, { x: 0.5 }][0]!.x / 2);', '1.5 2.5'],
	['const l = [[n, v], [3, 4]]; add(l[1]![0]! / 2); for (const [x, y] of l) add(x / 2, y / 2);', '1.5 2.5 0.05 1.5 2'],
	['const l = [{ x: [v] }, { x: [3] }]; add(l[1]!.x[0]! / 2); for (const { x: [y] } of l) add(y / 2);', '1.5 0.05 1.5'],
	['const make = () => [[n, v], [3, 4]]; add(make()[1]![0]! / 2);', '1.5'],
	['const l: f64[][] = []; l.push([n], [7]); add(l[1]![0]! / 2);', '3.5'],
	['const l = [[0.5]]; l.push([n], [7]); add(l[1]![0]! / 2);', '2.5'],
	// Patterns that read a new literal.
	['const [a, l] = [n, [[1, 2]]]; add(l[0]![1]! / 4, a / 2);', '0 2'],
	['const { a, l } = { a: n, l: [[1, 2.0]] }; add(l[0]![1]! / 4, a / 2);', '0.5 2'],
	['const [a, l] = [n, { v: [[7]] }]; add(l.v[0]![0]! / 2, a / 2);', '3 2'],
	['const [a = 1, l] = [n, [1, 2]]; add(l[1]! / 4, a / 2);', '0 2'],
	['const [l, a = 1] = [[1, 0.5]]; add(l[0]! / 4, a / 2);', '0.25 0'],
	['const { a = 0.5, o: { b, c } } = { a: n, o: { b: 1, c: 2.5 } }; add(a / 2, b / 2, c / 2);', '2.5 0 1.25'],
	['const { a: { b = 7 }, l } = { a: {}, l: [n] }; add(b / 2, l[0]! / 2);', '3 2'],
	['const [[b = 7], l = [3]] = [[n, 0.5], [1, 2]]; add(b / 4, l[1]! / 2);', '1 1'],
	['const { o = { x: 7 } } = n > 3 ? { o: { x: 0.5 } } : {}; add(o.x / 2);', '0.25'],
	// Patterns that write existing variables.
	['let a: f64 = 0, l: f64[] = []; [a, l] = [n, [1, 2]]; add(l[1]! / 4, a / 2);', '0.5 2.5'],
	['let a: f64 = 0, l: [int, f64] = [0, 0]; ({ a, l } = { a: n, l: [1, 2] }); add(l[0] / 4, l[1] / 4, a / 2);', '0 0.5 2.5'],
	['let r = { x: 0.5 }, a: int = 0; [r, a] = [{ x: 7 }, 3.5]; add(r.x / 2, a / 2);', '3.5 1'],
	['let x: f32 = 0, y: int = 0; for ([x, y] of [[n, 0.5], [3, 4]]) add(x / 2, y / 2);', '2.5 0 1.5 2'],
	['let x: f32 = 0, y: int = 0; const l: Row[] = [{ a: [n], b: { c: 7.5 } }]; for ({ a: [x], b: { c: y } } of l) add(x / 2, y / 2);', '2.5 3'],
	// New records and lists that a generic function receives.
	['add(second([[n, v], [3, 4]])[0]! / 2, second([{ x: n }, { x: 0.5 }]).x / 2);', '1.5 0.25'],
	['add(held({ l: [{ x: 0.5 }, { x: n }] }).x / 2, both({ x: n }, { x: 0.5 })[0]!.x / 2);', '2.5 2.5'],
	['const r: { x: f64 } = second([{ x: n }, { x: 7 }]); add(r.x / 2);', '3.5'],
	['add(keep({ x: 7, l: [n, 7] }).x / 2, keep({ x: 7, l: [n, 7] }).l[1]! / 2);', '3.5 3.5'],
	['const r = { x: 0.5 }; add(both(r, { x: n })[1]!.x / 2, both({ x: n }, r)[0]!.x / 2);', '2.5 2.5'],
	['add(new Box({ x: n, y: 0.5 }).v.x / 2, new Box([{ x: n }, { x: 0.5 }]).v[0]!.x / 2);', '2 2.5'],
	// Values that stay read-only.
	['const hold = (l: readonly f64[]) => ({ l, k: 0.5 }); const r = hold([7]); add(r.l[0]! / 2, r.k / 2);', '3.5 0.25'],
	['const p: (readonly [int, f64])[] = [[7, 7]]; const d = [p[0]!]; add(d[0]![0] / 2, d[0]![1] / 2);', '3 3.5'],
	['const p: readonly (readonly f64[])[] = [[7]]; const d = { p: [...p], k: 0.5 }; add(d.p[0]![0]! / 2, d.k / 2);', '3.5 0.25'],
	// Fields that have no plain name.
	['add(...new Store().halves());', '1 0.25 3 1.5'],
];

// n selects the first record (5), the second record (2) or the default (1).
test('the default of a pattern stores the types that its readers expect', async t => {
	const setup = `const src: { v: f32 } = { v: 0.25 }, small: f32 = 1.5, wide: f64 = 2.5, big: i64 = 5000000000, half = 0.5; let level: f32 = 3.5;
		function get(): f32 { return 1.25; }
		function twice(v: f64): string { return '' + v * 2; }`;
	const bodies = [
		['const { o = { x: 7 } } = n > 3 ? { o: { x: 0.5 } } : {}; return twice(o.x) + o.x / 2;', '10.25 143.5 143.5'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: half } } : {}; return twice(o.x);', '1 14 14'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: small } } : {}; return twice(o.x);', '3 14 14'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: wide } } : {}; return twice(o.x);', '5 14 14'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: big } } : {}; return twice(o.x);', '10000000000 14 14'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: get() } } : {}; return twice(o.x);', '2.5 14 14'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: src.v } } : {}; return twice(o.x);', '0.5 14 14'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: small * 2 } } : {}; return twice(o.x);', '6 14 14'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: small } } : { o: { x: 3 } }; return twice(o.x);', '3 6 6'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: small } } : { o: { x: small * 2 } }; return twice(o.x);', '3 6 6'],
		['const { o = { x: 7 } } = n > 3 ? { o: { x: small } } : n > 1 ? { o: { x: 3 } } : {}; return twice(o.x);', '3 6 14'],
		['const x = 0.5, { o = { x: 7 } } = n > 3 ? { o: { x } } : {}; return twice(o.x);', '1 14 14'],
		['const x: f32 = 0.5, { o = { x: 7 } } = n > 3 ? { o: { x } } : { o: { x: 3 } }; return twice(o.x);', '1 6 6'],
		['const x: i64 = 5000000000, { o = { x: 7 } } = n > 3 ? { o: { x } } : { o: { x: 3 } }; return twice(o.x);', '10000000000 6 6'],
		['const x: f32 = 0.5, { o = { x: 7 } } = n > 3 ? { o: { x } } : {}; return twice(o.x);', '1 14 14'],
		['const { o: { x } = { x: 7 } } = n > 3 ? { o: { x: small } } : {}; return twice(x);', '3 14 14'],
		["const { o = { x: 7, s: 'd' } } = n > 3 ? { o: { x: small, s: 'a' } } : {}; return twice(o.x) + o.s;", '3a 14d 14d'],
		['const { o = { x: 7, y: 8 } } = n > 3 ? { o: { x: small, y: big } } : {}; return twice(o.x) + twice(o.y);', '310000000000 1416 1416'],
		['const { o = { p: { x: 7 } } } = n > 3 ? { o: { p: { x: 0.5 } } } : {}; return twice(o.p.x);', '1 14 14'],
		['const { o = { y: 0.5 } } = n > 3 ? { o: { y: 7 } } : n > 1 ? { o: { y: level } } : {}; return twice(o.y);', '14 7 1'],
		['const { o = { x: src.v, y: 0.5 } } = n > 3 ? { o: { x: level, y: 7 } } : n > 1 ? { o: { x: wide + 1, y: level } } : {}; return twice(o.x) + twice(o.y);', '714 77 0.51'],
		["const { o = { kind: 'a', v: 0.5 } } = n > 3 ? { o: { kind: 'a', v: 7 } } : n > 1 ? { o: { kind: 'b', v: level } } : {}; return o.kind + twice(o.v);", 'a14 b7 a1'],
	];
	const functions = bodies.map(([body], i) => `function f${i}(n: i32): string { ${body} }\nconsole.log([5, 2, 1].map(n => f${i}(n)).join(' '));`);
	const later = bodies.map(([body], i) => `async function g${i}(n: i32): Promise<string> { ${body.replace('return', 'await n; return')} }`);
	const calls = bodies.map((_, i) => `console.log(await g${i}(5) + ' ' + await g${i}(2) + ' ' + await g${i}(1));`);
	await compareTyped(t, `${setup}\n${functions.join('\n')}`, bodies.map(([, text]) => text), () => {});
	await compare(t, `${setup}\n${later.join('\n')}\nasync function main() { ${calls.join('\n')} }\nmain();`, bodies.map(([, text]) => text), () => {});
});

test('a new nested literal keeps one storage type for each slot, wherever it is read', t => compareTyped(t, `
	type Row = { a: f64[], b: { c: f64 } };
	function second<T>(list: T[]): T { return list[1]!; }
	function held<T>(from: { l: T[] }): T { return from.l[1]!; }
	function both<T>(...list: T[]): T[] { return list; }
	function keep<T extends { x: f64, l: f64[] }>(value: T): T { return value; }
	class Box<T> { constructor(public v: T) {} }
	class Store {
		#pair = [2, 0.5]; #row: [int, f64] = [7, 3]; 'a b' = { x: 7 }; static #rows = [[1, 3.0]];
		halves(): f64[] { return [this.#pair[0]! / 2, this.#pair[1]! / 2, this['a b'].x / 2, Store.#rows[0]![1]! / 2]; }
	}
	${direct.map(([body], i) => `function read${i}(n: int, v: f64): string { const out: string[] = []; const add = (...list: f64[]): void => { for (const item of list) out.push('' + item); }; ${body} return out.join(' '); }`).join('\n')}
	${direct.map((_, i) => `console.log('${i}: ' + read${i}(5, 0.1));`).join('\n')}
`, direct.map(([, expected], i) => `${i}: ${expected}`), () => {}));

test('a chain of generic calls settles without changing other inferred types', t => compareTyped(t, `
	const n: int = 5, given: i64[] = [5, 6], points = [{ x: 1.5, y: 2 }];
	const seen = new Set([1, 2]), table = new Map([['a', 1], ['b', 2]]), wide = n > 3 ? given : [n, 5];
	const one = points.map(p => ({ p, id: 1 })), two = one.map(x => ({ x, k: 0.5 }));
	const three = two.map(x => ({ x, u: given[0]! })), four = three.map(x => [x, x]).map(l => l[1]!.u);
	for (const x of seen) console.log('' + x / 2);
	for (const [k, v] of table) console.log(k + v / 2);
	for (const x of wide) console.log('' + x / 2);
	for (const { x, u } of three) console.log(\`\${x.x.p.x / 2} \${x.x.p.y / 4} \${x.x.id / 2} \${x.k / 2} \${u / 2}\`);
	const long: i64 = four[0]!, halves: i64[] = four.filter(x => x > 0).map(x => x / 2);
	console.log(\`\${long / 2} \${halves[0]!}\`);
`, ['0', '1', 'a0', 'b1', '2', '3', '0.75 0 0 0.25 2', '2 2'], () => {}));

test('a new literal has the declared type of a container beside it', t => compareTyped(t, `
	interface Path { start: f64; points: { x: f64 }[] }
	const out: string[] = [];
	const add = (...values: string[]): void => { for (const value of values) out.push(value); };
	let n: int = 5;
	const yes = n > 1;
	const pair: [int, f64] = [7, 1.5], path: Path = { start: 1, points: [{ x: 1 }] }, wide: i64[] = [5, 6];
	const first = yes ? pair : [n, n], second = !yes ? pair : [n, n];
	const [a, b] = second;
	add(\`\${first[1]} \${second[1] / 2} \${a / 2} \${b / 2} \${(!yes ? pair : [n, n])[1] / 2}\`);
	const paths = [path, { start: 3, points: [{ x: n }, { x: 7.5 }] }, { start: n, points: [] }];
	for (const { start, points } of paths) add(\`\${start / 2} \${points.map(point => point.x / 2).join()}\`);
	const either = !yes ? path : { start: n, points: [{ x: n }] };
	add(\`\${either.start / 2} \${either.points[0]!.x / 2} \${(!yes ? wide : [n, 5])[0]! / 2}\`);
	function choose(old: boolean) { if (old) return path; return { start: n, points: [{ x: 3 }] }; }
	add(\`\${choose(false).start / 2} \${choose(false).points[0]!.x / 2} \${choose(true).start / 2}\`);
	const kept = { x: 5 }, named = new Map([['a', kept], ['b', { x: 1 }]]);
	add(\`\${named.get('a')!.x / 2} \${named.get('b')!.x}\`);
	const read = (options: { size: f64, area?: { x: f32, y: i64 }[] }) => { const { size, area = [{ x: 5, y: 5 }] } = options; return area[0]!.x / 2 + size; };
	add(String(read({ size: 0.25 })));
	const object: { x: f64, f: () => int } = { x: 1, f: () => 1 }, other = !yes ? object : { x: 5, f: () => 2 };
	add(\`\${other.x / 2} \${other.f()}\`);
	console.log(out.join('|'));
`, ['1.5 2.5 2 2.5 2.5|0.5 0.5|1.5 2.5,3.75|2.5 |2.5 2.5 2|2.5 1.5 0.5|2 1|2.75|2.5 2'], () => {}));

test('a new literal takes the small integer type of its alternative', t => compareTyped(t, ['u8', 'i8', 'u16', 'i16'].map(kind => `{
	const options: { list: ${kind}[], size?: { x: ${kind}, y: ${kind} } } = { list: [7] };
	const go = (old: boolean): string => { const list = old ? options.list : [1, 100]; let text = ''; for (const x of list) text += x; return text; };
	const size = options.size ?? { x: 0, y: 3 }, both = [options.list, [1, 2]];
	const back = (old: boolean) => old ? options.list : [1, 2];
	back(false).push(-1);
	size.x -= 1;
	console.log(go(true) + ' ' + go(false) + ' ' + size.x + size.y + ' ' + both[1]![1]! / 2 + ' ' + back(false)[1]!);
}`).join('\n'), ['7 1100 2553 1 2', '7 1100 -13 1 2', '7 1100 655353 1 2', '7 1100 -13 1 2'], () => {}));

test('a literal that cannot join the container beside it is a compile error', () => {
	const start = 'let n: int = 300; let big: i64 = 5; const yes = n > 1; const bytes: u8[] = [1], half: { x: int, f?: () => int } = { x: 1 };';
	for (const use of ['const l = yes ? bytes : [n]; console.log(String(l[0]!));', 'const l = [bytes, [300]]; console.log(String(l[1]![0]!));',
		'const l = [half, { x: 0.5 }]; console.log(String(l[1]!.x));', 'const l = yes ? half : { x: big }; console.log(String(l.x));',
		'class P { x: f64 = 1; } const l = yes ? new P() : { x: 5 }; console.log(String(l.x));'])
		assert.throws(() => compileSource(start + use, { fileName: 'main.ts' }), /The alternatives store different numeric types/, use);
	compileSource(start + 'const l: { x: int }[] = [half, { x: big }]; console.log(String(l[1]!.x));', { fileName: 'main.ts' });
});

test('a new generic result stores an integer argument as the f64 of its destination', t => compareTyped(t, `
	class Box<T> { constructor(public v: T) {} }
	function wrap<T>(value: T): Box<T> { return new Box(value); }
	function list<T>(value: T): T[] { return [value]; }
	let n: int = 5;
	const wide: i64 = 7, box: Box<f64> = wrap(n), values: f64[] = list(wide), given: Promise<f64> = Promise.resolve(n);
	box.v += 0.5; values.push(0.1);
	console.log(box.v + ' ' + values[0]! / 2 + ' ' + values[1]!);
	async function read(request?: Promise<f64>) { return await (request ?? Promise.resolve(n)); }
	async function main() { console.log((await given) / 2 + ' ' + (await read()) / 2 + ' ' + (await read(Promise.resolve(0.1)))); }
	main().catch(() => {});
`, ['5.5 3.5 0.1', '2.5 2.5 0.1'], () => {}));

test('nested containers in a new Map or Set have the types of a written destination', t => compareTyped(t, `
	interface Step { x: f64; y?: i64 }
	const out: string[] = [];
	const add = (...values: string[]): void => { for (const value of values) out.push(value); };
	let n: int = 5;
	const rows: Set<int[]> = new Set([[1, 3], [n]]), pairs: Set<[int, f64]> = new Set([[1, 3], [n, 1]]);
	for (const row of rows) add('' + row[0]! / 2);
	for (const [x, y] of pairs) add('' + (x / 2 + y / 2));
	const groups: Map<string, Set<f64>> = new Map([['a', new Set([1, 3])]]), tables: Map<string, Map<int, f64>> = new Map([['a', new Map([[1, 3]])], ['b', new Map()]]);
	groups.get('a')!.add(0.1); tables.get('b')!.set(2, 0.1);
	add(groups.get('a')!.has(0.1) + ' ' + groups.get('a')!.has(3), '' + tables.get('a')!.get(1)! / 2 + tables.get('b')!.get(2)!);
	const sets: Set<Set<f64>> = new Set([new Set([1, 3])]), maps: Set<Map<int, f64>> = new Set([new Map([[1, 3]])]);
	for (const set of sets) for (const x of set) add('' + x / 2);
	for (const map of maps) add('' + map.get(1)! / 2);
	const deep: Map<string, Map<int, Set<f64>>> = new Map([['a', new Map([[1, new Set([n])]])]]);
	for (const x of deep.get('a')!.get(1)!) add('' + x / 2);
	const steps: Map<string, Step> = new Map([['a', { x: 1 }], ['b', { x: n, y: 4 }]]), handlers: Map<string, (x: f64) => f64> = new Map([['a', x => x / 2]]);
	add('' + steps.get('b')!.x / 2 + steps.get('b')!.y!, '' + handlers.get('a')!(n));
	function total(table: Map<int, { n: f64 }>, all: ReadonlySet<readonly f64[]>): f64 { let sum: f64 = table.get(1)!.n / 2; for (const [x] of all) sum += x! / 2; return sum; }
	function make(): Map<string, f64[]> { return new Map([['a', [n]]]); }
	add('' + total(new Map([[1, { n: 1 }]]), new Set([[n]])), '' + make().get('a')![0]! / 2);
	console.log(out.join('|'));
`, ['0|2|1.5|2.5|true true|1.50.1|0.5|1.5|1.5|2.5|2.54|2.5|3|2.5'], () => {}));

test('a new container has the numeric type of its alternative', t => compareTyped(t, `
	function wrap<T>(x: T): { x: T } { return { x }; }
	function settled(late: boolean): Promise<f64> { return late ? Promise.reject<f64>(new Error('late')) : Promise.resolve(2); }
	async function read(b: boolean, given: Promise<f64>, table: Map<string, f64>, maybe?: Promise<f64>): Promise<void> {
		const out = [
			await (b ? Promise.resolve(1) : Promise.resolve(0.5)) / 4, await (b ? given : Promise.resolve(3)) / 4,
			await (maybe ?? Promise.resolve(3)) / 4, (b ? wrap(1) : wrap(0.5)).x / 4, (b ? wrap(3) : wrap<f64>(1)).x / 4,
			(b ? table : new Map([['a', 3]])).get('a')! / 4,
		];
		try { out.push(await (b ? Promise.reject<f64>(new Error('no')) : Promise.resolve(2)) / 4); } catch { out.push(-1); }
		console.log(out.join(' '));
	}
	async function run(): Promise<void> {
		await read(true, Promise.resolve(7), new Map([['a', 1]]));
		await read(false, settled(false), new Map(), given());
	}
	function given(): Promise<f64> { return Promise.resolve(5); }
	run().catch((error: Error) => console.log(error.message));
`, ['0.25 1.75 0.75 0.25 0.75 0.25 -1', '0.125 0.75 1.25 0.125 0.25 0.75 0.5'], () => {}));

test('fields of mapped and union types keep their written widths', t => compareTyped(t, `
	type Frozen<T> = { readonly [K in keyof T]: T[K] };
	type R = { v: f64; n: int };
	type U = { k: 'a'; v: f64 } | { k: 'b'; v: f64 };
	const read: Frozen<R> = { v: 7, n: 7 }, part: Pick<R, 'v'> = { v: 7 };
	const named: Record<'a' | 'b', f64> = { a: 7, b: 3 }, wide: { [K in keyof R]: f64 } = { v: 1, n: 7 };
	const { v } = read, { a } = named;
	function either(u: U): string { const { v } = u; return [u.v / 2, v / 2, u['v'] / 2].join(' '); }
	console.log([read.v / 2, read.n / 2, v / 2, part.v / 2, named.a / 2, named['b'] / 2, a / 2, wide.n / 2].join(' '));
	console.log(either({ k: 'a', v: 7 }));
	let r: { -readonly [K in keyof R]: R[K] } = { v: 7, n: 7 };
	r.v += 0.5; r.v /= 2; r.n /= 2;
	console.log([r.v, r.n].join(' '));
	const list: Record<'a' | 'b', f64>[] = [{ a: 7, b: 1 }];
	for (const { a } of list) console.log(String(a / 2 + list[0]!.b / 2));
`, ['3.5 3 3.5 3.5 3.5 1.5 3.5 3.5', '3.5 3.5 3.5', '3.75 3', '4'], () => {}));

// An enum is a type of its own, stored in the machine type that holds all of its
// members. first and last are the smallest and the largest member.
const enums = { implicit: 'First, Last', plain: 'First = 1, Last = 2', single: 'First = 3', wide: 'First = -1, Last = 4000000000', unsigned: 'First = 1, Last = 4294967295', real: 'First = 0.5, Last = 2' };
const handlers = [
	'for (const x of l.map(x => x)) add(x);', 'for (const x of l.map(x => `<${x}>`)) add(x);', 'for (const { x, n } of l.map(x => ({ x, n: 6 }))) add(x === last ? n / 2 : x);',
	'const m = l.map(x => x), same: E[] = m; same.push(last); add(m[m.length - 1]!);', 'const m = l.map(x => first); m.push(last); add(m[m.length - 1]!);',
	'add(l.filter(x => x === last).length); add(l.filter(x => x !== last).at(0) ?? -5);', 'l.forEach(x => { add(x); }); l.forEach((x, i, all) => { add(all[i] === x); });',
	'add(l.some(x => x === last)); add(l.every(x => x === last));', 'add(l.find(x => x === last)!); add(l.findIndex(x => x === last));',
	'add(l.reduce((n, x) => n + (x === last ? 1 : 0), 0)); add(l.reduce((_, x) => x)); add(l.reduce((_, x) => x, first));',
	'new Set(l).forEach(x => { add(x); }); new Set<E>(l).forEach((x, y, all) => { add(all.has(y)); });', 'const s = new Set([first]); s.add(last); s.forEach(x => { add(x); });',
	'const m = new Map([[first, last]]); m.set(last, first); m.forEach((v, k) => { add(v); add(k); });', 'const m = new Map<E, E>([[last, first]]); m.forEach((v, k, all) => { add(all.get(k) === v); });',
	'add(both(l, x => x)[0]!); add(both(l, x => x === last)[0]!); const { v } = hold(last), box: { v: E } = hold(pick()); add(v); add(box.v);',
	'add(l.map(same)[0]!); add(l.filter(isLast).length); add(l.map(half)[0]!);', 'let e = pick(); const next = () => e; e = last; add(next()); const list = [pick()]; list.push(last); add(list[1]!);',
	'const t = [pick(), last] as const; add(t[0]); add(t[1]); const { a = first } = given(); add(a);',
];

for (const [name, members] of Object.entries(enums)) test(`callbacks over the values of an enum keep its type (${name})`, t => {
	const source = `
	enum E { ${members} }
	const first = E.First, last = E.${name === 'single' ? 'First' : 'Last'};
	const pick = () => E.First, same = (x: E): E => x, isLast = (x: E): boolean => x === last, half = (x: f64): f64 => x / 2, given = (): { a?: E } => ({});
	function both<T, U>(l: T[], f: (x: T) => U): U[] { return [f(l[0]!), f(l[1]!)]; }
	function hold<T>(v: T): { v: T } { return { v }; }
	${handlers.map((body, i) => `function use${i}(l: E[]): string { const out: string[] = []; const add = (x: string | boolean | f64): void => { out.push('' + x); }; ${body} return out.join(' '); }`).join('\n')}
	${handlers.map((_, i) => `console.log('${i}: ' + use${i}([first, last]));`).join('\n')}`;
	return compareTyped(t, source, inNode(source), () => {});
});

test('a settled enum value keeps the type of its enum', t => compareTyped(t, `
	enum E { First = -1, Last = 4000000000 }
	const late = async (last: boolean) => last ? E.Last : E.First, given: Promise<E> = Promise.resolve(E.First);
	async function run(): Promise<void> {
		await given.then(x => { console.log(String(x)); });
		await late(true).then(x => { console.log(String(x)); });
		const same: Promise<E> = given.then(x => x), next: E = await late(true);
		const [a, b] = await Promise.all([late(true), same]), all = await Promise.all([1, 2].map(x => late(x > 1)));
		all.push(b);
		console.log([await same, next, a, all[1]!, all[2]!].join(' '));
	}
	run().catch((error: Error) => console.log(error.message));
`, ['-1', '4000000000', '-1 4000000000 4000000000 4000000000 -1'], () => {}));

test('a copy of a list with other members converts its numbers only', t => compareTyped(t, `
	const list: (int | undefined | string)[] = [1, undefined, 'a'];
	const copy: (f64 | undefined | string)[] = [...list, 0.5];
	let text = '';
	for (const x of copy) text += typeof x === 'number' ? x / 2 : String(x);
	console.log(text + Uint8ClampedArray.of(300, -5, 1.5, 2.5).join());
`, ['0.5undefineda0.25255,0,2,2'], () => {}));

test('a container of a machine type is no container of an enum', () => {
	const fails = (source, code) => assert.throws(() => compileSource('enum E { A = 1, B } ' + source, { fileName: 'app.ts' }), code);
	fails('const l: int[] = [1], e: E[] = l; console.log(String(e[0]));', /app\.ts:1:\d+: .*i32 cannot become E/);
	fails('const l: E[] = [E.A], n: int[] = l; n.push(7); console.log(String(l[1]));', /app\.ts:1:\d+: .*this place can store any i32, but the value holds only E\.A \| E\.B/);
	// The expression itself creates this list, so nobody else reads it as a list of E.
	compileSource('enum E { A = 1, B } const l: E[] = [E.A], n: int[] = l.map(x => x); n.push(7); console.log(String(n[1]));', { fileName: 'app.ts' });
});

test('a list default and a value of another storage type are reported at the default', () => {
	assert.throws(() => compileSource('const a: int[] = [1]; function f(n: int): void { const { l = [0.5] } = n > 3 ? { l: a } : {}; console.log(String(l[0]! / 2)); } f(5);'),
		/app\.tsx:1:63: The alternatives store different numeric types\. Give them the same declared type\./);
});

// The pattern or the loop names a list that already stores its numbers.
test('a new container that holds or copies a bound list has its element type', t => compareTyped(t, `
	const u: int[] = [4, 3], v: f32[] = [0.1], w: i64 = 9, wide: i64[] = [10];
	function rows() { return [[u.length + 7], u]; }
	class Table { rows = [[u.length + 7], u]; }
	function list(): void {
		const [e] = [[u.length + 7], u], [f] = rows(), [g] = new Table().rows, [, h] = [[0.3], v], held = { l: e, x: 1 }, both = [e, [23]], alias = e;
		console.log([...e, 2][0] / 4, held.l[0] / 4, held.x, both[0][0] / 4, both[1][0] / 4, [...alias, 2][0] / 4);
		console.log([...f, 2][0] / 4, [g, [23]][1][0] / 4, [...h, 1][0], [...h, 1][0] / 3);
		const [first] = [w + 1, ...wide]; console.log(first / 3);
	}
	function loops(): void {
		for (const e of [[0.3], v]) { const l = [...e, 1]; if (e === v) console.log(l[0], l[0] / 3); }
		for (const [e] of [[[u.length + 7]], [u]]) { const o = { l: [...e, 6], k: [e, [7]] }; console.log(o.l[0] / 4, o.k[1][0] / 4); }
		for (const [k, e] of new Map([['a', [0.3]], ['b', v]])) { const l = [...e, 1]; if (k === 'b') console.log(l[0], l[0] / 3); }
		for (const [i, e] of rows().entries()) { const l = [...e, 11]; if (!i) console.log(l[0] / 4, l[1] / 4); }
	}
	function callbacks(): void {
		const all: int[][] = [[9], [4]], some: f32[][] = [[0.1], [4]];
		const ends = all.map(e => [...e, 2]), deep = all.map(e => ({ l: [...e, 2] })), small = some.map(e => [...e, 2]);
		console.log(ends[0][0] / 4, ends[1][1] / 4, deep[1].l[0] / 4, small[0][0], small[0][0] / 3);
		rows().forEach(e => { const o = { l: e, x: [2] }; console.log(o.l[0] / 4, o.x[0] / 4); });
	}
	list(); loops(); callbacks();
`, ['2 2 1 2 5 2', '2 5 0.1 0.033333335', '3', '0.1 0.033333335', '2 1', '1 1', '0.1 0.033333335', '2 2', '2 0 1 0.1 0.033333335', '2 0', '1 0'], () => {}));

test('an accumulator that a callback creates again keeps the numbers of its seed', t => compareTyped(t, `
	const u: int[] = [9, 4], d: f64 = 0.1;
	function fold<A>(n: int, step: (a: A) => A, seed: A): A { let a = seed; for (let i = 0; i < n; i++) a = step(a); return a; }
	const front = u.reduce((a, e) => [e, ...a], [0.5]), back = u.reduce((a, e) => [...a, e], [23]), real = u.reduce((a, e) => [...a, e], [d]);
	console.log(front[1] / 4.5, front[2], back[0] / 4, back[1] / 4, real[0], real[1] / 2);
	const both = u.reduce(({ s, l }, e) => ({ s: s + e, l: [...l, e] }), { s: 11, l: [23] });
	console.log(both.l[0] / 4, both.l[1] / 4, both.s / 4);
	const ints = fold(2, a => [...a, 21], [23]), reals = fold(2, a => [...a, 0.5], [23]);
	console.log(ints[0] / 4, ints[1] / 4, reals[0] / 2, reals[1]);
`, ['2 0.5 5 2 0.1 4.5', '5 2 6', '5 5 11.5 0.5'], () => {}));
