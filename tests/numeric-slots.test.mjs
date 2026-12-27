// SilicTS declared widths of tuple slots, constant keys and case values. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

// 0.1 separates f64 from f32, and division separates an integer from both.
const values = `
	type Pair = [int, f64];
	interface Row { n: int; f: f32; d: f64; e: f64; pair: Pair }
	const seven: int = 7, most: u64 = 18446744073709551615, wide: i64 = 9007199254740993;
	const pair: Pair = [7, 0.1], other: Pair = [2, 3], row: Row = { n: 7, f: 0.1, d: 0.1, e: 0.1, pair };`;

test('an f64 tuple slot has its declared width in every read, write and pattern', t => compareTyped(t, `${values}
	class Holder<T> { held: T; own: Pair = [1, 0.1]; constructor(held: T) { this.held = held; } get first(): T { return this.held; } take(): T { return this.held; } }
	function make(x: boolean): Pair | undefined { return x ? pair : undefined; }
	function half([n, d]: Pair): string { return n / 2 + ' ' + d / 2; }
	function single(x: f32): f32 { return x / 2; }
	function reads(): void {
		const alias = pair, all: Pair[] = [pair, other], table = new Map<string, Pair>([['a', pair]]), held = new Holder<Pair>(pair);
		console.log(\`\${pair[1] === 0.1} \${pair[1] / 2} \${pair[0] / 2} \${alias[1] === 0.1} \${other[1] === 3} \${other[1] / 2} \${row.pair[1] === 0.1}\`);
		console.log(\`\${all[0][1] === 0.1} \${table.get('a')![1] === 0.1} \${held.held[1] === 0.1} \${held.first[1] === 0.1} \${held.take()[1] === 0.1} \${held.own[1] === 0.1}\`);
		console.log(\`\${all.filter(p => p[1] === 0.1).length} \${all.map(p => p[1] * 2)[1]} \${(seven > 3 ? pair : other)[1] === 0.1} \${half(pair)} \${single(other[1])}\`);
	}
	function chains(): void {
		const hit = make(true), miss = make(false), table = new Map<string, Pair>([['a', pair]]);
		console.log(\`\${hit?.[1] === 0.1} \${hit?.[1]! / 2} \${(hit?.[1] ?? 0) / 2} \${miss?.[1] === 0.1} \${(miss?.[1] ?? 3) / 2} \${hit?.[0]! / 2}\`);
		console.log(\`\${table.get('a')?.[1] === 0.1} \${table.get('b')?.[1]} \${row?.pair?.[1] === 0.1} \${single(hit?.[1] ?? 0)}\`);
	}
	function writes(): void {
		const to: Pair = [1, 3], sum: Pair = [0, 0];
		to[1] = seven; to[1] += 0.5; to[1]++;
		for (let i: int = 0; i < 4; i++) sum[1] += 0.25;
		const narrow: f32 = to[1];
		console.log(\`\${to[1]} \${to[1] === 8.5} \${sum[1] === 1} \${sum[1] / 4} \${narrow / 2}\`);
	}
	function patterns(): void {
		const [n, d] = pair, { pair: [, inner] } = row;
		console.log(\`\${n / 2} \${d === 0.1} \${d / 2} \${inner === 0.1}\`);
		for (const [m, e] of [pair, other]) console.log(\`\${m / 2} \${e / 2} \${e === 0.1}\`);
	}
	reads(); chains(); writes(); patterns();
`, ['true 0.05 3 true true 1.5 true', 'true true true true true true', '1 6 true 3 0.05 1.5', 'true 0.05 0.05 false 1.5 3', 'true undefined true 0.05',
	'8.5 true true 0.25 4.25', '3 true 0.05 true', '3 0.05 true', '1 1.5 false'], () => {}));

test('a constant key has the width of the field or slot it names', t => compareTyped(t, `${values}
	const D = 'd', SLOT = 1;
	function read(key: 'd' | 'e'): boolean { return row[key] === 0.1; }
	function field(key: 'd' | 'e'): f64 { return row?.[key] / 2; }
	console.log(\`\${row[D] === 0.1} \${row[D] / 2} \${row?.[D] === 0.1} \${pair[SLOT] === 0.1} \${pair?.[SLOT] === 0.1} \${read('d')} \${read('e')} \${field('e')}\`);
	const { [D]: named, ['e']: text } = row;
	console.log(\`\${named === 0.1} \${named / 2} \${text === 0.1}\`);
	row[D] = seven; row[D] += 0.5; other[SLOT] = seven;
	console.log(\`\${row.d} \${row[D] / 2} \${other[1] / 2}\`);
`, ['true 0.05 true true true true true 0.05', 'true 0.05 true', '7.5 3.75 3.5'], () => {}));

// TypeScript shows number for this slot too, but it holds an int.
test('a tuple slot with a computed type keeps its actual width', t => compareTyped(t, `${values}
	function duo<A, B>(a: A, b: B): [A, B] { const made: [A, B] = [a, b]; return made; }
	const ints = duo(seven, seven * 2), reals: Pair = duo(seven, row.d);
	row.n = 1;
	console.log(\`\${ints[1]} \${ints[1] === 14} \${reals[1] === 0.1} \${reals[1] / 2}\`);
`, ['14 true true 0.05'], () => {}));

// A numeric label needs no runtime call. A label with an effect runs only
// after every earlier label failed.
test('numeric case labels compare in native code', async t => {
	const kinds = ['i8', 'u8', 'i16', 'u16', 'i32', 'u32', 'i64', 'u64', 'f32', 'f64'];
	const source = kinds.map(kind => `function by_${kind}(k: ${kind}): i32 {
		switch (k) { case 0: return 5; case 1: return 7; case 9: case 11: return 8; case 300: return 9; case 2.5: return 4; default: return 1; } }
	`).join('') + `let seen = '';
	function label(value: i32): i32 { seen += String(value); return value; }
	function dynamic(k: u8): i32 { switch (k) { case label(1): return 10; case label(2): return 20; default: return 30; } }
	class Level { get value(): i16 { seen += 'g'; return 2; } }
	function level(from: Level): i32 { switch (from.value) { case 1: return 1; case 2: return 2; default: return 3; } }
	function wide(k: i64, other: f64): string { switch (k) { case other: return 'same'; default: return 'apart'; } }
	console.log(dynamic(1), dynamic(2), dynamic(3), level(new Level()), seen);
	console.log(wide(9007199254740993, 9007199254740992), wide(9007199254740992, 9007199254740992));
	console.log(by_f32(2.5), by_f64(2.5), by_f64(0.0 / 0.0), by_f32(-0.0));
` + kinds.map(kind => `console.log('${kind}', by_${kind}(0), by_${kind}(1), by_${kind}(11), by_${kind}(44), by_${kind}(2));
`).join('');
	await compareTyped(t, source, ['10 20 30 2 11212g', 'apart same', '4 4 1 5',
		...kinds.map(kind => kind + ' 5 7 8 1 1')], ir => {
		const fast = ir.replace(/^define[^\n]*_strict\([\s\S]*?\n}/gm, '');
		// Startup converts the folded NaN. No comparison is left.
		const calls = [...fast.matchAll(/call [^\n]*@uvm_aot_(eq|primitive|primitive_scalar)\(/g)].map(match => match[1]);
		assert.deepEqual(calls, ['primitive_scalar']);
	});
});

test('a case literal takes the width of the switch value', t => compareTyped(t, `${values}
	const TENTH = 0.1;
	function real(x: f64): string { switch (x) { case -0.1: return 'minus'; case 0.05 + 0.05: return 'tenth'; case 3: return 'three'; case 1e300: return 'huge'; default: return 'none'; } }
	function named(x: f64): string { switch (x) { case (TENTH): return 'tenth'; default: return 'none'; } }
	function single(x: f32): string { switch (x) { case 0.1: return 'tenth'; case 16777217: return 'WRONG'; case 16777216: return 'large'; default: return 'none'; } }
	function large(x: u64): string { switch (x) { case 18446744073709551615: return 'most'; case 9007199254740993: return 'wide'; default: return 'none'; } }
	function signed(x: i64): string { switch (x) { case -9007199254740993: return 'low'; case 9007199254740993: return 'wide'; default: return 'none'; } }
	function byte(x: u8): string { switch (x) { case 300: return 'WRONG'; case 44: return 'byte'; default: return 'none'; } }
	function whole(x: int): string { switch (x) { case 7.5: return 'WRONG'; case 7: return 'seven'; default: return 'none'; } }
	function mixed(x: f64 | string | undefined): string { switch (x) { case 'a': return 'text'; case 0.1: return 'tenth'; case undefined: return 'absent'; default: return 'none'; } }
	console.log(\`\${real(0.1)} \${real(-0.1)} \${real(3)} \${real(1e300)} \${real(0.2)} \${named(0.1)} \${single(0.1)} \${single(16777216)}\`);
	console.log(\`\${large(most)} \${large(9007199254740993)} \${signed(wide)} \${signed(-9007199254740993)} \${byte(44)} \${whole(seven)}\`);
	console.log(mixed(0.1) + mixed('a') + mixed(undefined) + mixed(2));
	switch (row.d) { case 0.1: console.log('field'); break; default: console.log('WRONG'); }
	switch (pair?.[1]) { case 0.1: console.log('slot'); break; default: console.log('WRONG'); }
	row.n = 1;
`, ['tenth minus three huge none tenth tenth large', 'most wide wide low byte seven', 'tenthtextabsentnone', 'field', 'slot'], () => {}));

test('a conditional literal and the literal value of a switch take the width of the other side', t => compareTyped(t, `
	const hit = (x: f64, first: boolean): string => {
		let text = '';
		text += x === (first ? 0.1 : 0.2); text += (first ? 0.1 : 0.2) == x; text += x < (first ? 0.1 : 0.2);
		text += x * (first ? 0.1 : first === false ? 0.2 : 7);
		switch (0.1) { case x: text += ' hit'; break; default: text += ' miss'; }
		switch (first ? 0.1 : 0.2) { case x: text += ' hit'; break; default: text += ' miss'; }
		switch (x) { case first ? 0.1 : 0.2: text += ' hit'; break; default: text += ' miss'; }
		return text;
	};
	const single = (x: f32): string => { switch (0.1) { case x: return 'hit'; default: return 'miss'; } };
	const part = (x: int): f64 => x * (x > 1 ? 0.5 : 0.25);
	console.log(hit(0.1, true));
	console.log(hit(0.2, false));
	console.log(single(0.1) + ' ' + single(0.2) + ' ' + part(3));
`, ['truetruefalse0.010000000000000002 hit hit hit', 'truetruefalse0.04000000000000001 miss hit hit', 'hit miss 1.5'], () => {}));

test('a union of literals stores all its values in one type', t => compareTyped(t, `
	type Gain = 0.5 | 5;
	class Mixer { constructor(public gain: Gain) {} set(gain: Gain): f64 { return gain / 2 + this.gain / 2; } }
	function pick(high: boolean): Gain { if (high) return 5; return 0.5; }
	function half(gain: Gain): f64 { return gain === 5 ? 2.5 : gain / 2; }
	function large(x: 1 | 4000000000): boolean { return x === 1; }
	function optional(gain: Gain = 5, more?: Gain): f64 { return gain / 2 + (more ?? 0); }
	const mixer = new Mixer(5), list: Gain[] = [5, 0.5];
	list.push(5);
	const next: Gain = pick(true);
	console.log([half(5), half(0.5), pick(true) / 2, pick(false) / 2, next / 2, mixer.set(5), mixer.gain / 2, list[2]! / 2].join(' '));
	console.log([large(1), large(4000000000), optional(), optional(0.5, 5), list.includes(5)].join(' '));
	function each(use: (gain: Gain) => void): void { use(5); use(0.5); }
	each((gain: Gain) => { console.log(String(gain === 5) + gain); });
`, ['2.5 0.25 2.5 0.25 2.5 5 2.5 2.5', 'true false 2.5 5.25 true', 'true5', 'false0.5'], () => {}));

test('a new record takes the numbers of the union member that its other fields select', t => compareTyped(t, `
	type Level = { kind: 'step'; at: int } | { kind: 'ratio' | 'rate'; at: f64; list?: f64[] };
	const on: boolean = [1].length > 0, step: { kind: 'step'; at: int } = { kind: 'step', at: 3 };
	const half = (x: Level): f64 => x.kind === 'step' ? x.at / 2 : x.at / 2;
	const written: Level = { kind: 'ratio' as const, at: 5 }, chosen = (): Level => ({ kind: on ? 'ratio' : 'rate', at: 5 });
	const base = { kind: 'rate' as const }, copied: Level = { ...base, at: 5 }, whole: Level = { kind: 'step' as const, at: 5 };
	console.log(half(written), half(chosen()), half(copied), half(whole), half({ kind: 'rate' as const, at: 7, list: [1] }));
	for (const x of [step, { kind: 'ratio' as const, at: 0.5 }]) console.log(x.kind, half(x.kind === 'step' ? x : { kind: x.kind, at: x.at }));
	const other = on ? { kind: 'rate' as const, at: 0.5 } : step;
	console.log(other.at);
	// The type of any other field can select the member too.
	type Named = { at: int; name: string } | { at: f64; name: boolean };
	const named: Named[] = [{ at: 5, name: 'a' }, { at: 5, name: on }];
	for (const x of named) if (typeof x.name === 'string') console.log(x.at / 2); else console.log(x.at / 2);
`, ['2.5 2.5 2.5 2 3.5', 'step 1', 'ratio 0.25', '0.5', '2', '2.5'], () => {}));

test('a literal switch value needs one floating type for its cases', () => {
	assert.throws(() => compileSource("const f = (x: f32, y: f64): string => { switch (0.1) { case x: return 'x'; case y: return 'y'; default: return ''; } }; console.log(f(0.1, 0.1));",
		{ fileName: 'main.ts' }), /The cases have different floating types/);
});

test('an equality test that can never hold for an unknown width is a compile error', () => {
	const compile = source => compileSource(`${values} row.n = 1; const at: int = seven - 6, slots: [int, u64] = [7, most], map = new Map<int, f64>([[1, 0.1]]);
		function duo<A, B>(a: A, b: B): [A, B] { const made: [A, B] = [a, b]; return made; }
		${source}`, { fileName: 'main.ts' });
	for (const use of ['pair[at] === 0.1', '0.1 !== pair[at]', 'pair?.[at] === 0.1', 'slots[at] === 18446744073709551615', "row[at > 0 ? 'd' : 'n'] === 0.1"])
		assert.throws(() => compile(`console.log('' + (${use}));`), /never equals this literal/, use);
	assert.throws(() => compile("switch (pair[at]) { case 0.1: console.log('x'); }"), /never equals this literal/);
	compile("for (const [k, v] of map) console.log('' + k + (v === 0.1)); console.log('' + (duo(seven, row.d)[1] === 0.1));");
	// These literals have the same value at every width, or are only ordered.
	compile("console.log('' + (pair[at] === 0.5) + (pair[at] === 7) + (pair[at] < 0.1) + (slots[at] === 9007199254740993)); for (const [k, v] of map) if (v > 0.05) console.log('' + k);");
	compile("console.log('' + (f64(pair[at]) === 0.1) + (u64(slots[at]) === 18446744073709551615) + (pair[at] === row.d));");
});

// Each place of a literal, with the lines that show its exact value in the type T.
const literalPlaces = {
	parameter: v => [`const f = (x: T = ${v}): T => x; show(f()); show(f(${v}));`, 2],
	pattern: v => [`const f = ({ a = ${v} }: { a?: T }): T => a; show(f({}));`, 1],
	arrayPattern: v => [`const f = ([a = ${v}]: T[]): T => a; show(f([])); const rows: T[][] = [[]]; for (const [a = ${v}] of rows) show(a); const [[a = ${v}]] = rows; show(a);`, 3],
	assignedPattern: v => [`let a: T = 0; const none: { a?: T, l: T[] } = { l: [] }; ({ a = ${v} } = none); show(a); a = 0; [a = ${v}] = none.l; show(a);`, 2],
	field: v => [`class C { v: T = ${v}; #own: T = ${v}; static #all: T = ${v}; get own(): T { return this.#own; } static all(): T { return C.#all; } } const c = new C(); show(c.v); show(c.own); show(C.all());`, 3],
	record: v => [`const r: { v: T, l: T[], d: Record<string, T> } = { v: ${v}, l: [${v}], d: { k: ${v} } }; show(r.v); show(r.l[0]); show(r.d.k);`, 3],
	branch: v => [`const f = (b: boolean, x?: T): T => b ? ${v} : x ?? ${v}; show(f(true)); show(f(false));`, 2],
	satisfied: v => [`const x = ${v} satisfies T, l = [${v}] satisfies T[]; show(x); show(l[0]);`, 2],
	table: v => [`const l: readonly T[] = [${v}]; for (const x of l) if (x === ${v} && ${v} === x && !(x < ${v})) show(x);`, 1],
	search: v => [`const l: T[] = [${v}]; if (l.includes(${v}) && l.indexOf(${v}) === 0 && l.lastIndexOf(${v}) === 0) show(l[0]);`, 1],
	collection: v => [`const s = new Set<T>([${v}]), m = new Map<T, T>([[${v}, ${v}]]); s.add(${v}); if (s.has(${v}) && s.size === 1) show(m.get(${v})!);`, 1],
	label: v => [`const x: T = ${v}; switch (x) { case ${v}: show(x); break; default: text += 'missed '; }`, 1],
	produced: v => [`function* g(): Generator<T> { yield ${v}; } for (const x of g()) show(x); show(id<T>(${v}));`, 2],
};
const literals = {
	f64: [['0.1', '0.1', '0.05'], ['1e300', '1e+300', '5e+299'], ['7', '7', '3.5']],
	f32: [['0.1', '0.1', '0.05'], ['7', '7', '3.5']],
	i64: [['-9223372036854775808', '-9223372036854775808', '-4611686018427387904'], ['7', '7', '3']],
	u64: [['18446744073709551615', '18446744073709551615', '9223372036854775807'], ['7', '7', '3']],
	uint: [['4294967295', '4294967295', '2147483647']],
	u8: [['255', '255', '127']],
	i8: [['-128', '-128', '-64']],
};
for (const [kind, values] of Object.entries(literals)) test(`a literal in every place of a ${kind} has its exact value`, t => {
	const functions = [], calls = [], expected = [];
	for (const [i, [value, text, half]] of values.entries()) for (const [place, write] of Object.entries(literalPlaces)) {
		const id = `${place}${i}`, [body, count] = write(value);
		functions.push(`function ${id}(): string { let text = ''; const show = (x: T): void => { text += \`\${x} \${x / 2} \`; }; ${body} return text; }`);
		calls.push(`console.log('${id} ' + ${id}());`);
		expected.push(`${id} ${`${text} ${half} `.repeat(count)}`);
	}
	return compareTyped(t, `type T = ${kind}; function id<X>(x: X): X { return x; } ${functions.join('\n')} ${calls.join('\n')}`, expected, () => {});
});

test('an enum member is a constant and an enum value has the type of its enum', t => compareTyped(t, `
	enum Real { Tenth = 0.1, Three = 3 }
	enum Whole { Seven = 7, Three = 3 }
	enum Wide { Most = 9007199254740993, One = 1 }
	const half = (x: f64): f64 => x / 2, seven: int = 7;
	const tenth: f64 = Real.Tenth, table = new Map<Whole, Whole>([[Whole.Seven, Whole.Three]]), pair: [Whole, string] = [Whole.Seven, 'x'];
	console.log(\`\${tenth} \${tenth === Real.Tenth} \${half(Real.Tenth)} \${half(Whole.Seven)} \${tenth * Real.Three}\`);
	switch (tenth) { case Real.Tenth: console.log('tenth'); break; default: console.log('WRONG'); }
	const reals: Real[] = [Real.Tenth, Real.Three], wholes: Whole[] = [Whole.Seven, Whole.Three], wides: Wide[] = [Wide.Most, Wide.One];
	console.log(\`\${reals[1]! / 2} \${wholes[0]! / 2} \${wholes[0]! * 1.5} \${wides[0]! + 1} \${wholes.includes(Whole.Three)} \${reals.indexOf(Real.Tenth)}\`);
	for (const x of wholes) { const plain: int = x, long: i64 = x; console.log(\`\${x * 0.5} \${plain / 2} \${long}\`); }
	for (const [k, v] of table) console.log(\`\${k * 0.5} \${v / 2} \${table.get(k)! * 0.5}\`);
	const flip = (x: Whole): Whole => x === Whole.Seven ? Whole.Three : Whole.Seven, [first, name] = pair;
	console.log(\`\${flip(Whole.Three) * 0.5} \${first * 0.5}\${name}\`);
	function wide(x: Wide): string { switch (x) { case Wide.Most: return 'most ' + x; case Wide.One: return 'one'; } }
	console.log(wide(wides[0]!) + ' ' + wide(Wide.One) + ' ' + (seven === Whole.Seven));
`, ['0.1 true 0.05 3.5 0.30000000000000004', 'tenth', '1.5 3 10.5 9007199254740994 true 0', '3.5 3 7', '1.5 1 3', '3.5 1 1.5', '3.5 3.5x', 'most 9007199254740993 one true'], () => {}));

test('a constant table and a destructured literal keep one type for each slot', t => compareTyped(t, `
	const n: int = 5, real: f64 = 0.1;
	const flags = [4294967295, 7] as const, mixed = [1.0, 0.5] as const, large = [18446744073709551615] as const;
	const first: uint = flags[0], most: u64 = large[0], one: f32 = mixed[0], real1: f64 = real satisfies f64;
	console.log(\`\${first} \${flags[1]! / 2} \${most} \${one / 2} \${mixed[1] / 2} \${real1 / 2}\`);
	const rows = [['a', 7], ['b', 9]] as const;
	for (const [k, v] of rows) console.log(k + v / 2);
	const [a, b] = [n, 0.5], { p: { x }, q: [y] } = { p: { x: 5 }, q: [real] }, [c, d] = n > 4 ? [n, 0.5] : [1, 7];
	console.log(\`\${a / 2} \${b / 2} \${x / 2} \${y / 2} \${c / 2} \${d / 4}\`);
	const f = ({ u = 7, w = 0.5 } = { u: 9 }): string => \`\${u / 2} \${w / 2}\`, g = ({ u = 7 } = {}): string => '' + u / 2;
	console.log(f() + ' ' + g());
`, ['4294967295 3 18446744073709551615 0.5 0.25 0.05', 'a3', 'b4', '2 0.25 2 0.05 2 0.125', '4 0.25 3'], () => {}));

test('an accessor pair has the type of its getter, and a constructor reads the fields that it has set', t => compareTyped(t, `
	class Level {
		half: f64; twice: f64; list: int[]; count: int;
		constructor(private step: f64) { this.half = this.twice = step / 2; this.half += 0.25; this.twice = this.half * 2; this.list = [1, 2]; this.count = this.list.length; }
		set value(x: f64) { this.half = x; }
		get value(): f64 { return this.half; }
		get wide() { return this.step; }
	}
	const level = new Level(1.5);
	console.log(\`\${level.value / 2} \${level.twice} \${level.count / 2} \${level.wide / 2}\`);
	level.value = 2.5; level.value += 1;
	console.log(\`\${level.value / 2} \${Object.keys(level).join()}\`);
`, ['0.5 2 1 0.75', '1.75 step,half,twice,list,count'], () => {}));

test('a getter and a setter of different numeric types are a compile error', () => {
	assert.throws(() => compileSource('class C { n: int = 1; get v(): int { return this.n; } set v(x: f64) { this.n = x; } } const c = new C(); c.v = 2.5; console.log(String(c.v));',
		{ fileName: 'main.ts' }), /The getter returns i32 and the setter takes f64/);
});

test('a default for a slot of unknown type is a compile error', () => {
	for (const source of ['const f = ({ a = 7 }) => "" + a / 2; const v: f64 = 2.5; console.log(f({ a: v }));'])
		assert.throws(() => compileSource(source, { fileName: 'main.ts' }), /numeric type of this slot is not known here/, source);
});

// The Map and Set below need several rounds to find their types. That must not
// stop the search for the types of the literals beside them.
test('a new literal takes its slots whatever other containers the program creates', t => compareTyped(t, {
	source: `
		import { copy } from './copy.js';
		const n: int = 5, m: int = 7, table: Map<string, f32[]> = new Map([['k', [m]]]);
		const groups: Map<string, Set<f64>> = new Map([['a', new Set([1, 3])]]);
		const rows: { a: f32 }[] = [{ a: 3 }], more = [{ a: n + 1 }, ...rows];
		console.log(table.get('k')![0] / 3, more[0].a / 4, groups.get('a')!.size);
		const { a } = ({ a: { a: m }, c: new Map([[1, m]]) } satisfies { a: { a: f32 }; c: Map<int, int> });
		console.log(a.a / 3, copy(new Map([[1, 2]])));
	`,
	files: { 'copy.js': '/** @param {Map<int, int>} m */ export function copy(m) { const c = new Map(m); c.set(0.5, 0.25); return c.size; }' },
}, ['2.3333333 1.5 2', '2.3333333 2'], () => {}));

test('the result of a generic call has the exact type of each argument', t => compareTyped(t, `
	function pairOf<A, B>(a: A, b: B): [A, B] { return [a, b]; }
	const d: f64 = 0.1, n: int = [1].length, on: boolean = n > 0;
	const reals = pairOf([1.5, 0.25], 'x'), [ints] = pairOf([5, 6], 'x'), deep = pairOf([{ a: [1.5] }], 'x'), wide = pairOf([d], 'x');
	console.log(reals[0].filter(x => x > 1).length, ints.filter(x => x > 5).map(x => x / 4)[0], deep[0][0].a.filter(x => x > 1)[0] / 3, wide[0].filter(x => x < 1)[0] / 3);
	console.log(pairOf('x', d)[1] / 3, pairOf(n, 'x')[0] / 2);
	const nested = new Map([[1, new Map([[1, d]])]]);
	for (const [k, v] of nested.get(1)!) console.log(k / 2.0, k / 2, v / 3);
	const table: Map<string, f64> = (on ? new Map([['k', n + 1]]) : undefined) ?? new Map([['k', d]]);
	console.log(table.get('k')! / 4);
	function each(run: (m: 1 | 5) => void): void { run(5); }
	each(m => { console.log(m / 2, m / 2.0); });
`, ['1 1 0.5 0.03333333333333333', '0.03333333333333333 0', '0.5 0 0.03333333333333333', '0.5', '2 2.5'], () => {}));

// A check that reads each part twice doubles its work at every level. These
// programs would then need hours, so a process with a deadline compiles them.
test('deep expressions compile in one pass over their parts', () => {
	const nest = (count, wrap, value) => Array.from({ length: count }).reduce(wrap, value);
	const sources = [
		`function known(s: string): boolean { return ${Array.from({ length: 60 }, (_, i) => `s === 'k${i}'`).join(' || ')}; } console.log(known('k1'));`,
		`class Box<T> { constructor(readonly v: T) {} } const x = ${nest(24, s => `new Box(${s})`, 'new Set([5])')}; console.log(1);`,
		`const x = ${nest(20, s => `new Map([[1, ${s}]])`, '5')}; console.log(x.size);`,
		`const x = ${nest(24, s => `new Set([${s}])`, '5')}; console.log(x.size);`,
	];
	for (const source of sources) {
		const code = `import { compileSource } from ${JSON.stringify(new URL('../compiler/index.mjs', import.meta.url).href)}; compileSource(${JSON.stringify(source)}, { fileName: 'main.ts' });`;
		const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 90_000, windowsHide: true });
		assert.equal(result.status, 0, source.slice(0, 80) + '\n' + (result.error ?? result.stderr));
	}
});
test('a tuple in a class never lends its first numbers to a later call', async t => {
	const holder = `
		let n: int = 4;
		const d: f64 = 0.1;
		class Holder<A> {
			items: A[] = [];
			constructor(item: A) { this.items.push(item); }
			get(i: int): A { return this.items[i]; }
			both(): [A, A] { return [this.items[0], this.items[0]]; }
		}
		const t = [n + 1, 'q'] as const, u = [d, 'q'] as const, h = new Holder(t);`;
	await compareTyped(t, holder + 'console.log(h.get(0)[0] / 2, h.both()[1][0] / 2, h.items[0][0] / 2);', ['2 2 2'], () => {});
	// The second object has its own type, or the program names it.
	await compareTyped(t, holder + `
		function show(k: Holder<readonly [f64, 'q']>) { console.log(k.get(0)[0] / 2, k.both()[1][0] / 2); }
		show(new Holder(u));
		console.log(h.get(0)[0] / 2);`, ['0.05 0.05', '2'], () => {});
	for (const source of ["new Holder([d, 'q'] as const).get(0)[0] / 2", '[new Holder(u)][0].get(0)[0] / 2'])
		assert.throws(() => compileSource(holder + 'console.log(h.get(0)[0] / 2, ' + source + ');', { fileName: 'main.ts' }), /numeric type of an operand is not known here/, source);
	await compareTyped(t, `
		let n: int = 4;
		const d: f64 = 0.1;
		class Holder<A> {
			constructor(readonly item: A) {}
			both(): [A, A] { return [this.item, this.item]; }
		}
		function same<T>(value: T) { return value; }
		const pair = [n + 1, 'q'] as const, real: Holder<[f64, string]> = new Holder([d, 'q']), whole: Holder<[int, string]> = new Holder([n + 1, 'q']);
		console.log(same(pair)[0] / 2, real.both()[1][0] / 2, whole.both()[1][0] / 2);
	`, ['2 0.05 2'], () => {});
});

test('a pattern and a nested read find the type of each argument of a generic call', t => compareTyped(t, `
	const d: f64 = 0.1; let n: int = 4;
	function id<T>(x: T): T { return x; }
	function same<T>(x: T) { return x; }
	function pairOf<A, B>(a: A, b: B): [A, B] { return [a, b]; }
	function record<A, B>(a: A, b: B) { return { x: b, y: a, list: [b] }; }
	class Both<A, B> {
		constructor(readonly a: A, readonly b: B) {}
		both(): [B, A] { return [this.b, this.a]; }
		second() { return this.b; }
	}
	const [a] = id([d, 0.3]), { e: [b] } = id({ e: [d] }), [[c]] = id([[d]]), [whole] = id([n + 1, 0.3]);
	const { list: [e] } = ({ list: [d, 5] } satisfies { list: f64[] });
	console.log(a / 3, b / 3, c / 3, whole / 2, e / 3);
	const pairs = pairOf(pairOf(d, n + 1), pairOf(n + 1, 'x'));
	console.log(pairs[0][0] / 3, pairs[0][1] / 2, pairs[1][0] / 2, pairOf(pairOf(d, 1), 'x')[0][0] / 3);
	const made = record(n + 1, d), { x, y } = record(d, n + 1), nested = record(record(1, d), record(d, n + 1));
	console.log(made.x / 3, made.y / 2, made.list[0]! / 3, x / 2, y / 3, nested.y.x / 3, nested.x.x / 2);
	console.log(new Both(1, d).both()[0] / 3, new Both(d, n + 1).both()[0] / 2, new Both(1, d).second() / 3, same(d) / 3, same(n + 1) / 2);
	// A function that the call returns holds the value of T.
	function box<T>(value: T) { return { get: () => value, all: () => [value], pass: (use: (x: T) => void): void => use(value) }; }
	console.log(box(n + 1).get() / 2, box(d).get() / 3, box(n + 1).all()[0]! / 2);
	box(n + 1).pass(x => { console.log(x / 2); });
`, ['0.03333333333333333 0.03333333333333333 0.03333333333333333 2 0.03333333333333333',
	'0.03333333333333333 2 2 0.03333333333333333', '0.03333333333333333 2 0.03333333333333333 2 0.03333333333333333 0.03333333333333333 2',
	'0.03333333333333333 2 0.03333333333333333 0.03333333333333333 2', '2 0.03333333333333333 2', '2'], () => {}));

test('a slot before a spread has the type of its own value', t => compareTyped(t, `
	const w: i64 = 9, wide: i64[] = [10], n: int = 3, small: f32[] = [10], d: f64 = 0.1, words: string[] = ['a'];
	const [a] = [w + 1, ...wide], [b, c] = [n, 1.5, ...small], [e] = [d, ...wide], [g] = [n, ...words], [first, ...rest] = [n, 1.5, ...small];
	console.log(a / 3, b / 2, c / 2, e / 2, g / 2, first / 2, rest.length);
	const kept = [n, ...small] as const, [slot] = kept;
	console.log(kept[0] / 2, slot / 2);
	for (const [x] of [[w + 1, ...wide]]) console.log(x / 3);
`, ['3 1 0.75 0.05 1 1 2', '1 1', '3'], () => {}));
