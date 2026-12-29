// SilicTS constants with a written type. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset } from './package-sections.mjs';

// The operations of each function, without the calls that the compiler expands.
function operations(source, files = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { files, fileName: 'constants.ts', target: 'desktop', expandCalls: false });
	return Object.fromEntries(sourceMap.functions.map(({ id, name }) => {
		const start = instructionOffset(binary, id);
		return [name, Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => binary[start + i * 8])];
	}));
}

test('a constant with a written type needs no variable, conversion or calculation', () => {
	const program = operations(`import { WIDTH as W } from './sizes.js'; import * as sizes from './sizes.js'; import { AGAIN } from './again.js';
		console.log('start');
		class Counter { total: i32 = 0; add(): void { this.total += STEP; } }
		function read(): i32 { return STEP; }
		function wide(): i64 { return STEP; }
		function real(): f64 { return RATIO; }
		function sum(): i32 { return STEP * 2 + BYTE; }
		function wrapped(): u8 { return STEP * BYTE; }
		function imported(): i32 { return W + sizes.HEIGHT / 7 + AGAIN; }
		function chosen(): i32 { return STEP > BYTE ? STEP : BYTE; }
		function local(): i32 { const n: u16 = 65535, m = 3; return n * m; }
		function member(): i32 { return Pin.Clock; }
		function big(): u64 { return MASK; }
		const later = [() => STEP], inner = (): i32 => { const own: i32 = 4; return [1].map(x => x + own)[0]; };
		const STEP: i32 = 50, BYTE: u8 = 200, RATIO: f32 = 0.1, MASK: u64 = 0xffff_ffff_ffff_fff0;
		enum Pin { Data = BYTE, Clock = STEP + 1 }
		const counter = new Counter(); counter.add();
		console.log(counter.total, read(), wide(), real(), sum(), wrapped(), imported(), chosen(), local(), member(), big(), later[0](), inner());`,
	{ 'sizes.ts': 'export const WIDTH: i32 = 320; export const HEIGHT: u16 = 240;', 'again.ts': "export { WIDTH as AGAIN } from './sizes.js';" });
	for (const name of ['read', 'wide', 'real', 'sum', 'wrapped', 'imported', 'chosen', 'local', 'member', 'big'])
		assert.deepEqual(program[name], [OP.CONST, OP.RETURN], name);
	for (const [name, body] of Object.entries(program)) assert.ok(!body.some(op => [OP.CELL, OP.CELL_GET, OP.CELL_SET].includes(op)), name);
});

test('a table, a label and a default take the constant', () => {
	const form = (a, b) => operations(`console.log('start');
		const A: i32 = 7, B: i32 = 9;
		const table = { first: ${a}, list: [${a}, ${b}] };
		function label(n: i32): string { switch (n) { case ${a}: return 'a'; case ${b}: return 'b'; } return ''; }
		function add(n: i32, step: i32 = ${a}): i32 { return n + step; }
		function read(): i32 { return table.first + table.list[1]; }
		console.log(label(7), label(9), add(1), add(1, 5), read());`);
	assert.deepEqual(form('A', 'B'), form('7', '9'));
});

test('a field starts with a constant like with the literal', t => {
	const form = (a, size, mode, name) => `const A: i32 = 7, SIZE: u16 = 16, NAME = 'n', LATER: i32 = 9; enum Mode { Off = 'off', On = 'on' }
		class Base { step: i32 = ${a}; mode: string = ${mode}; constructor(readonly id: i32) {} }
		class Pump extends Base { level: f32 = ${a}; name: string = ${name}; buffer = new Uint8Array(${size}); steps: i32[] = [${a}, ${a} + 1];
			run(): f32 { this.level += this.step + this.steps[1]; this.buffer[1] = this.id; return this.level + this.buffer[1] + this.buffer.length; } }
		class Timer { left: i32; mode: string; constructor(extra: i32) { this.left = ${a} * 2 + extra; this.mode = ${mode}; } }
		const pump = new Pump(3), timer = new Timer(4); console.log(pump.run(), pump.mode, pump.name, timer.left, timer.mode);`;
	const named = form('A', 'SIZE', 'Mode.On', 'NAME');
	assert.deepEqual(operations(named), operations(form('7', '16', "'on'", "'n'")));
	return compareAll(t, [['the fields of two instances', named, '41 on n 18 on'],
		['an infinite number', 'const NONE: f64 = 1.0 / 0.0; class A { v: f64 = NONE; } const a = new A(), b = new A(); a.v = 2; console.log(a.v, b.v);', '2 Infinity']]);
});

test('a boolean or null constant is the same as the literal', t => {
	const form = (on, off, none, names = '') => `${names} class Pump { on: boolean = ${on}; idle = ${off}; error: string | null = ${none}; level = 0;
			next(): string { this.on = !this.on; if (this.on) this.error = 'e'; this.level++; return \`\${this.on} \${this.idle} \${this.error} \${this.level}\`; } }
		const pumps = [new Pump(), new Pump()], later = [() => ${on}]; pumps[0].next(); if (${on}) console.log(pumps.map(pump => pump.next()).join(), later[0]());`;
	const named = form('ON', 'OFF', 'NONE', 'const ON = true, OFF: boolean = false, NONE = null;');
	assert.deepEqual(operations(named), operations(form('true', 'false', 'null')));
	// The constructor does not run, also with a literal behind the constant.
	assert.ok(operations(named).startup.includes(OP.STRUCT_NEW));
	const first = (step, title) => operations(`const STEP: i32 = 7, TITLE = 'a'; class Row { step: i32 = ${step}; title: string = ${title}; n = 1; } const rows = [new Row(), new Row()]; rows[0].n = 3; console.log(rows.map(row => row.n + row.step).join(), rows[1].title);`);
	assert.deepEqual(first('STEP', 'TITLE'), first('7', "'a'"));
	return compareAll(t, [['the fields of two instances', named, 'true false e 2,false false null 1 true'],
		['a read before the constant', `const seen: string[] = []; function show(): void { seen.push(ready()); } console.log('start');
			const ON: boolean = true, NONE: i32 | null = null; const ready = (): string => \`\${ON} \${NONE}\`; class A { on: boolean = ON; none: i32 | null = NONE; } show(); const a = new A(); console.log(seen.join(), a.on, a.none);`, 'start', 'true null true null']]);
});

test('a value that the program changes, calculates or cannot store stays a variable', () => {
	const program = operations(`const TIME: i32 = clock(), NONE: f64 = NaN; let count: i32 = 5; count++;
		function clock(): i32 { console.log('clock'); return 3; }
		function read(): i32 { return TIME; }
		function none(): f64 { return NONE; }
		function changed(): i32 { return count; }
		console.log(read(), none(), changed());`);
	for (const name of ['read', 'none', 'changed']) assert.ok(!program[name].includes(OP.CONST), name);
	assert.throws(() => operations('console.log(P); const P: i32 = 5;'), /before/);
	assert.throws(() => operations('function f(): i32 { return P; } f(); const P: i32 = 5;'), /before initialization/);
});

// Each number has one typed constant and one variable that the compiler cannot know.
const numbers = [['u8', '200'], ['i8', '-128'], ['u16', '65535'], ['i16', '-32768'], ['i32', '-2147483648'], ['i32', '2147483647'], ['u32', '4294967295'],
	['i64', '9007199254740993'], ['i64', '-9223372036854775808'], ['u64', '18446744073709551615'], ['f32', '0.1'], ['f32', '16777217'], ['f64', '-0.7'], ['f64', '1e300'],
	['i32', '-1'], ['u8', '3']];
const mixed = ['+', '-', '*', '/', '%', '<', '===', '>='], whole = ['&', '|', '^', '<<', '>>', '>>>'];
function pairs() {
	const lines = [];
	for (const [i, [a]] of numbers.entries()) for (const [j, [b]] of numbers.entries()) {
		const isReal = a[0] === 'f' || b[0] === 'f', list = isReal ? mixed : [...mixed, ...whole], op = list[(i * 5 + j * 3) % list.length], to = numbers[(i + j * 7) % numbers.length][0];
		const compares = ['<', '===', '>='].includes(op), form = prefix => `${prefix}${i} ${op} ${prefix}${j}`;
		lines.push(`same('${form('')}', \`\${${form('C')}}\`, \`\${${form('v')}}\`);`);
		if (!compares) lines.push(`{ const folded: ${to} = ${form('C')}, made: ${to} = ${form('v')}; same('${to} ${form('')}', \`\${folded}\`, \`\${made}\`); }`);
	}
	const parts = [];
	while (lines.length) parts.push(lines.splice(0, 40));
	return `${numbers.map(([type, value], i) => `const C${i}: ${type} = ${value}; let v${i}: ${type} = ${value};`).join(' ')}
		function same(name: string, folded: string, made: string): void { if (folded !== made) console.log(name, folded, made); }
		export function change(): void { ${numbers.map((_, i) => `v${i} = v${i};`).join(' ')} }
		${parts.map((part, i) => `function part${i}(): void { ${part.join('\n')} }`).join('\n')}
		change(); ${parts.map((_, i) => `part${i}();`).join(' ')} console.log('compared');`;
}

test('each step has the value that the program calculates', t => compareAll(t, [
	['pairs of numbers', pairs(), 'compared'],
	['conversions and functions', `const P: i32 = 300, R: f64 = 2.5, N: f64 = -0.0, Q: f32 = -2.5, L: u64 = 18446744073709551615;
		const a: u8 = P, b: i32 = R, c: u8 = Q, d: f32 = L; let x: u8 = 250; x += P;
		console.log(a, b, c, d, x, u8.wrap(P), i32(R - 0.5), Math.round(R), Math.trunc(Q), Math.abs(Q), 1 / N, -N === 0, Math.min(P, R), Math.max(P, -1, x), ~P, -L);`,
		'44 2 0 18446744000000000000 38 44 2 3 -2 2.5 -Infinity true 2.5 300 -301 1'],
	['a union, null and a test', `console.log('s'); const A: i32 | null = 5, B: 1 | 5 = 5, C: i32 | string = 6, D: f64 | null = 7;
		function f(): string { return \`\${A === null ? 0 : A + 1} \${B + 1} \${typeof C === 'string' ? C : C + 1} \${D ?? 1}\`; }
		console.log(f(), A, B, C, D);`, 's', '6 6 7 7 5 5 6 7'],
	['choices', `const ZERO: i32 = 0, SMALL: f64 = 1e-300, NO: f32 = -0.0, SIX: u8 = 6;
		function f(n: i32): string { return \`\${ZERO || n} \${ZERO && n} \${SMALL || 2.5} \${SMALL && n} \${NO || n} \${SIX && n} \${SIX || n} \${SIX ?? n}\`; }
		console.log(f(9), ZERO ? 'a' : 'b', !SMALL, NO ? 'a' : 'b');`, '9 0 1e-300 9 9 9 6 6 b false b'],
	['a constant that a callback reads early', `const reads: string[] = []; const read = (): void => { reads.push(\`\${LATE}\`); };
		[1].forEach(read); const LATE: i32 = 5; read(); console.log(reads.join());`, '5,5'],
	['constants of functions and loops', `function f(xs: i32[]): i32 { const k: i32 = 50, half = k / 4; let total = 0;
			for (const x of xs) { const scale: i32 = 3; total += [x].map(y => y * scale + half)[0]; } return total; }
		const make = (): ((n: i32) => i32) => { const step: i32 = 4; return n => { const step = 7; return n + step; }; };
		const rows = [1, 2].map(n => { const { v } = { v: SHOWN }; const o = { SHOWN, n }; return o.SHOWN + o.n + v; });
		const SHOWN: i32 = 9; const step = make(); console.log(f([1, 2]), step(1), rows.join());`, '33 8 19,20'],
	['a script and a module', { main: "import { twice, KEPT } from './lib.js'; import * as dev from './dev.js'; console.log(twice(), KEPT, dev.LIMIT, dev.names.length);",
		lib: "import { LIMIT, names } from './dev.js';\nexport const KEPT = LIMIT / 2;\nexport function twice() { return LIMIT * 2 + names[0]; }",
		dev: 'export const LIMIT: u8 = 5; export const names: i32[] = [LIMIT, 2];' }, '15 2.5 5 2'],
	['constants across an await', `const WAIT: i32 = 1, STEP: i64 = 9007199254740993; async function f(n: i64): Promise<i64> { await Promise.resolve(); return n + STEP; }
		f(WAIT).then(v => console.log(v));`, '9007199254740994'],
]));
