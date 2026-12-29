// SilicTS enum members as constants. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset } from './package-sections.mjs';

// The instructions of each function, without the calls that the compiler expands.
function code(source, files = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { files, fileName: 'enums.ts', target: 'desktop', expandCalls: false });
	return Object.fromEntries(sourceMap.functions.map(({ id, name }) => {
		const start = instructionOffset(binary, id);
		return [name, Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => [binary[start + i * 8], binary.readUInt16LE(start + i * 8 + 2)])];
	}));
}
const operations = body => body.map(([op]) => op);
const makesObject = program => program.startup.some(([op, selector]) => op === OP.VALUE_OP && selector === VALUE.OBJECT);
const MODE = "enum Mode { Off = 'off', Heat = 'heat' }\n";

test('a member read is a constant and needs no object', () => {
	const program = code(`import { Level as L } from './levels.js'; import * as lib from './levels.js';
		${MODE} enum Big { A = 9007199254740993 } enum Next { Low = L.High, Top }
		const later = [() => Mode.Heat];
		function text(): string { return Mode.Off; }
		function quoted(): string { return Mode['Heat']; }
		function joined(): string { return \`<\${Mode.Off}>\` + lib.Name.Long; }
		function number(): i32 { return L.High; }
		function space(): i32 { return lib.Level.Low; }
		function big(): i64 { return Big.A; }
		function other(): i32 { return Next.Top; }
		console.log(text(), quoted(), joined(), number(), space(), big(), other(), later[0]());`,
	{ 'levels.ts': "export enum Level { Low = -3, High = 200 }\nexport enum Name { Short = 's', Long = Short + 'x' }" });
	for (const name of ['text', 'quoted', 'joined', 'number', 'space', 'big', 'other', Object.keys(program).find(name => name.startsWith('callback'))])
		assert.deepEqual(operations(program[name]), [OP.CONST, OP.RETURN], name);
	assert.ok(!operations(program.startup).some(op => op === OP.CELL || op === OP.CELL_SET));
	assert.equal(makesObject(program), false);
});

test('only another use of the enum keeps its object', () => {
	const uses = {
		'a computed key': "function f(k: 'Off' | 'Heat'): Mode { return Mode[k]; } console.log(f('Off'));",
		'a list of the names': 'console.log(Object.keys(Mode).length);',
		'a loop over the names': 'for (const name in Mode) console.log(name);',
		'a value': 'const m = Mode; console.log(m.Off);',
		'an argument': 'function f(m: typeof Mode): string { return m.Off; } console.log(f(Mode));',
		'a pattern': 'const { Off } = Mode; console.log(Off);',
		'a record': 'const o = { Mode }; console.log(o.Mode.Off);',
	};
	for (const [name, use] of Object.entries(uses)) assert.equal(makesObject(code(MODE + use)), true, name);
	assert.equal(makesObject(code(`${MODE} function names(): string { return Object.keys(Mode).join(); } console.log(Mode.Off);`)), false);
	assert.equal(makesObject(code("import { get } from './s.js'; console.log(get());",
		{ 'm.ts': 'export ' + MODE, 's.js': "import { Mode } from './m';\nexport function get() { return Mode.Off; }" })), true);
	// A computed initializer runs, although the other members are constants.
	const computed = code('function f(): i32 { console.log("run"); return 4; } enum E { A = f(), B = 2 } function g(): i32 { return E.B; } console.log(g());');
	assert.equal(makesObject(computed), true);
	assert.deepEqual(operations(computed.g), [OP.CONST, OP.RETURN]);
});

test('members keep their values in the interpreter and in native code', t => compareAll(t, [
	['names, labels and comparisons', `${MODE}
		let mode = Mode.Off; const flips = [() => { mode = mode === Mode.Off ? Mode.Heat : Mode.Off; }];
		function rank(m: Mode): i32 { switch (m) { case Mode.Off: return 1; case Mode.Heat: return 2; } }
		for (const flip of [...flips, ...flips, ...flips]) flip();
		console.log(mode, rank(mode), rank(Mode.Off), \`\${Mode.Off}-\${Mode.Heat}\`);`, 'heat 2 1 off-heat'],
	['numbers keep the type of the enum', `enum E { A = -1, B = 200, C, D = 9007199254740993 } enum F { X = 0.1, Y = 16777217 }
		const small: u8 = E.B; let x: u8 = 100; x += small;
		function f(): string { return \`\${E.A} \${E.C} \${E.D}\`; }
		console.log(f(), x, F.X, F.Y, E[201]);`, '-1 201 9007199254740993 44 0.1 16777216 C'],
	['an integer division in a constant', `enum E { A = 1, B = 2 } const enum C { A = 1, B = 2 }
		const big = E.A / E.B > 0.4, other = C.A / C.B > 0.4; console.log(big, other, E.A / E.B);`, 'false false 0'],
	['a member with another value than in TypeScript', `enum E { A = 7 / 2 * 2, B = A + 1, C = -7 / 2 } enum F { X = 2 ** -1, Y = 2 ** 3, Z = 0.5 } enum G { P = 2.5, Q = 7 }
		console.log(E.A, E.B, E.C, E[6], E[7], Object.keys(E).join()); console.log(F.X, F.Y, F.Z, \`\${G.Q / 2} \${G.P}\`);`, '6 7 -3 A B 6,7,A,B,C,-3', '0.5 8 0.5 3 2.5'],
	['a text with a calculated number', `const W = 325, NAME = \`\${W / 2}px\`; enum T { Half = \`\${325 / 2}px\`, Default = Half, Named = NAME, Long = 'x' + Default, Plain = 'p', Same = Plain }
		const enum Fixed { Half = \`\${325 / 2}px\` } enum U { A = T.Half, B = \`<\${T.Plain}>\`, C = Fixed.Half }
		function f(t: string): string { switch (t) { case T.Default: return 'half'; case U.B: return 'plain'; } return '?'; }
		console.log(T.Half, T.Default, T.Named, T.Long, T.Same, U.A, U.B, U.C, f('162px'), f('<p>'), T.Half === T.Default);`, '162px 162px 162px x162px p 162px <p> 162.5px half plain true'],
	['a name hides another one', `${MODE} function f(): string { enum Mode { Off = 'x', Heat = 'y' } const g = (): string => Mode.Heat + Object.keys(Mode).join(); return g(); }
		for (const i of [1, 2]) { enum Mode { Off = 'q' } console.log(i, Mode.Off); }
		console.log(f(), Mode.Heat);`, '1 q', '2 q', 'yOff,Heat heat'],
	['merged and mixed enums', `enum M { A = 'a' } enum M { B = 5 } const o = M;
		console.log(M.A, M.B, o.A, o.B, M[5]);`, 'a 5 a 5 B'],
	['defaults, fields and tables', `${MODE} const table = { [Mode.Off]: 1, [Mode.Heat]: 2 }, names = { on: Mode.Heat, list: [Mode.Off] };
		class Device { static first: Mode = Mode.Off; mode: Mode = Mode.Heat; is(m: Mode = Mode.Heat): boolean { return this.mode === m; } }
		const d = new Device(); console.log(d.is(), d.is(Device.first), table[Mode.Heat], names.on, names.list[0]);`, 'true false 2 heat off'],
	['a script reads the object', { main: "import { get, count } from './lib.js'; import { M } from './dev.js'; console.log(get(true), count(), M.B);",
		lib: "import { M } from './dev.js';\n/** @param {boolean} x */\nexport function get(x) { return x ? M.A : M.B; }\nexport function count() { return Object.keys(M).length; }",
		dev: "export enum M { A = 'a', B = 'b' }" }, 'a 2 b'],
]));
