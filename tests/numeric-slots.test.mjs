// SilicTS declared widths of tuple slots, constant keys and case values. Project license not selected.
import assert from 'node:assert/strict';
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

test('an equality test that can never hold for an unknown width is a compile error', () => {
	const compile = source => compileSource(`${values} row.n = 1; const at: int = seven - 6, slots: [int, u64] = [7, most], map = new Map<int, f64>([[1, 0.1]]);
		function duo<A, B>(a: A, b: B): [A, B] { const made: [A, B] = [a, b]; return made; }
		${source}`, { fileName: 'main.ts' });
	for (const use of ['pair[at] === 0.1', '0.1 !== pair[at]', 'pair?.[at] === 0.1', 'slots[at] === 18446744073709551615', "row[at > 0 ? 'd' : 'n'] === 0.1", 'duo(seven, row.d)[1] === 0.1'])
		assert.throws(() => compile(`console.log('' + (${use}));`), /never equals this literal/, use);
	assert.throws(() => compile("switch (pair[at]) { case 0.1: console.log('x'); }"), /never equals this literal/);
	assert.throws(() => compile("for (const [k, v] of map) console.log('' + k + (v === 0.1));"), /never equals this literal/);
	// These literals have the same value at every width, or are only ordered.
	compile("console.log('' + (pair[at] === 0.5) + (pair[at] === 7) + (pair[at] < 0.1) + (slots[at] === 9007199254740993)); for (const [k, v] of map) if (v > 0.05) console.log('' + k);");
	compile("console.log('' + (f64(pair[at]) === 0.1) + (u64(slots[at]) === 18446744073709551615) + (pair[at] === row.d));");
});
