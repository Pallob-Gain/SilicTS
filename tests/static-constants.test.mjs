// SilicTS static constants and constant conditions. Project license not selected.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset } from './package-sections.mjs';
import { execute, fixture, runtime } from './thread-fixtures.mjs';

// The operations of each function, without the calls that the compiler expands.
function operations(source, files = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { files, fileName: 'statics.ts', target: 'desktop', expandCalls: false });
	return Object.fromEntries(sourceMap.functions.map(({ id, name }) => {
		const start = instructionOffset(binary, id);
		return [name, Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => binary[start + i * 8])];
	}));
}

test('a static readonly member is the same as its literal', () => {
	const form = (max, name, on, ratio, twice, inherited) => `
		class Pump { level: i32 = ${max}; label: string = ${name}; fill(n: i32): i32 { this.level += n; if (this.level > ${max}) this.level = ${max}; return this.level; } }
		function check(n: i32 = ${max}): i32 { return ${on} ? n * ${twice} : ${inherited}; }
		function label(n: i32, text: string): string { switch (n) { case ${max}: return 'max'; case ${twice}: return 'twice'; } return text === ${name} ? 'name' : ''; }
		function real(): f64 { return ${ratio}; }
		const pump = new Pump(), rows = [${max}, ${twice}], later = [() => ${max}];
		console.log(pump.fill(5), pump.label, check(), check(3), label(7, ''), label(0, 'cfg'), real(), rows[1], later[0]());`;
	const literal = operations(form('7', "'cfg'", 'true', '0.1', '14', '7'));
	assert.deepEqual(operations(`class Config { static readonly MAX: i32 = 7; static readonly NAME: string = 'cfg'; static readonly ON: boolean = true;
		static readonly RATIO: f32 = 0.1; static readonly TWICE: i32 = this.MAX * 2; }
		class Small extends Config {}` + form('Config.MAX', 'Config.NAME', 'Config.ON', 'Config.RATIO', 'Config.TWICE', 'Small.MAX')), literal);
	assert.deepEqual(operations(`import { Limits, Limits as L } from './limits.js'; import * as cfg from './limits.js'; import D from './default.js';`
		+ form('Limits.MAX', 'cfg.Limits.NAME', 'L.ON', 'D.RATIO', 'Limits.TWICE', 'cfg.Limits.MAX'), {
		'limits.ts': "export class Limits { static readonly MAX = 7; static readonly NAME = 'c' + 'fg'; static readonly OFF = false; static readonly ON = !Limits.OFF; static readonly TWICE = Limits.MAX * 2; }",
		'default.ts': 'export default class Rates { static readonly RATIO: f32 = 0.1; }',
	}), literal);
});

test('a class keeps a member that the program can use in another way', () => {
	const read = (source, name = 'read') => operations(`${source} console.log(read());`)[name];
	const constant = [OP.CONST, OP.RETURN], write = 'function read(): i32 { return K.A; }';
	assert.deepEqual(read(`class K { static readonly A: i32 = 5; v: i32 = 1; } ${write} console.log(new K().v, new K() instanceof K);`), constant);
	for (const source of ['class K { static A: i32 = 5; } K.A = 6;', 'class K { static readonly A: i32 = Date.now() > 0 ? 5 : 6; }',
		'class K { static readonly A: i32 = 5; } const list = [K]; console.log(list.length);',
		"class K { static readonly A: i32 = 5; } console.log(Object.keys(K).join());",
		'class K { static readonly A: i32 = 5; } console.log(Object.getPrototypeOf(new K()) === null);',
		'function h(f: () => i32): void { if (Date.now() < 0) console.log(f()); } h(read); class K { static readonly A: i32 = 5; }'])
		assert.notDeepEqual(read(`${source} ${write}`), constant, source);
});

test('eager construction cannot put a missing static value in a required slot', () => {
	for (const [create, body] of [
		['new C()', 'constructor(public n: i32 = C.LIMIT) {}'],
		['new C(undefined)', "constructor(public n: i32 = C['LIMIT']) {}"],
		['new this()', 'n: i32 = C.LIMIT;'],
		['new C()', 'n: i32; constructor() { this.n = C.LIMIT; }'],
	]) {
		const source = `class C { static readonly one = ${create}; static readonly LIMIT: i32 = 7; ${body} } console.log(C.one.n);`;
		assert.throws(() => operations(source), /construction can read .*LIMIT.* before initialization/, source);
	}
});

test('a constant condition leaves out the code that never runs', () => {
	const program = operations(`console.log('start');
		const DEBUG: boolean = false, LEVEL: i32 = 2, BOARD: string = 'es3c';
		class Build { static readonly TRACE: boolean = false; static readonly REV: i32 = 3; }
		function log(n: i32): i32 { if (DEBUG) console.log('n', n); if (Build.TRACE || LEVEL > 5) { console.log(n * 2); return 0; } return 1; }
		function board(): string { if (BOARD === 'es3c' && Build.REV >= 3) return 'new'; else return 'old'; }
		function choice(): string { return LEVEL === 2 ? 'two' : 'many'; }
		console.log(log(1), board(), choice());`);
	assert.deepEqual(program.board, [OP.CONST, OP.RETURN]);
	assert.ok(!program.log.some(op => [OP.LOG, OP.JUMP_FALSE].includes(op)));
	assert.ok(!program.choice.includes(OP.JUMP_FALSE));
	assert.ok(!Object.keys(program).some(name => name.startsWith('Object_definition')), 'nothing uses the class');
	assert.throws(() => operations("function f(): void { if (ON) console.log('on'); } f(); const ON: boolean = false;"), /before initialization/);
});

test('static constants keep the values of JavaScript', t => compareAll(t, [
	['construction only reads the defaults it uses', `class C {
		static readonly first = new C(3);
		static readonly make = () => new C();
		static readonly LIMIT: i32 = 7;
		static readonly later = new C();
		constructor(public n: i32 = C.LIMIT) {}
	}
	console.log(C.first.n, C.make().n, C.later.n);`, '3 7 7'],
	['an early default with an allowed value', `class Base { static readonly LIMIT: i32 = 4; }
		class Derived extends Base {
			static readonly one = new Derived();
			static override readonly LIMIT: i32 = 8;
			constructor(public n: i32 = Derived.LIMIT) { super(); }
		}
		class Optional {
			static readonly one = new Optional();
			static readonly LIMIT: i32 = 5;
			constructor(public n: i32 | undefined = Optional.LIMIT) {}
		}
		console.log(Derived.one.n, new Derived().n, Optional.one.n, new Optional().n);`, '4 8 undefined 5'],
	['each machine type', `class K { static readonly B: u8 = 200; static readonly S: i8 = -128; static readonly F: f32 = 16777217; static readonly D: f64 = 0.1;
		static readonly U: u32 = 4294967295; static readonly L: u64 = 0xffff_ffff_ffff_fff0; static readonly Z: f64 = -0.0; static readonly N: f64 = NaN; }
		console.log(K.B + 100, K.S - 1, K.F, K.D * 3, K.U, K.L, 1 / K.Z, K.N === K.N);`, '300 -129 16777216 0.30000000000000004 4294967295 18446744073709551600 -Infinity false'],
	['a method that runs before the value', `class K { static readonly X: i32 = K.get(); static readonly A: i32 = 5; static get(): i32 { return [1, 2].length + (typeof K.A === 'undefined' ? 10 : 20); } }
		console.log(K.X, K.get());`, '12 22'],
	['a function that a later statement reaches', `const f = (): i32 => K.A; class P { run(): i32 { return K.A + T.length; } } class K { static readonly A: i32 = 5; } const T: string = 'four';
		console.log(f(), new P().run());`, '5 9'],
	['a derived class with its own value', `class B { static readonly A: i32 = 5; static get(): i32 { return this.A; } } class D extends B { static override readonly A: i32 = 9; }
		class E extends D { static readonly B: i32 = super.get() + E.A; } console.log(B.A, D.A, E.A, B.get(), D.get(), E.B);`, '5 9 9 5 9 18'],
	['texts, tests and enum members', `enum Mode { Off = 'off', Heat = 'heat' } const BASE = 'http://', TLS: boolean = false;
		class Net { static readonly MODE: Mode = Mode.Heat; static readonly URL: string = (TLS ? 'https://' : BASE) + 'host'; static readonly PATH: string = Net.URL + '/a'; static readonly NONE: string | null = null; }
		console.log(Net.MODE, Net.PATH, Net.PATH.length, Net.NONE ?? 'none', Net.MODE === Mode.Heat ? 1.5 : 2);`, 'heat http://host/a 13 none 1.5'],
	['conditions with effects', `const ON: boolean = false, N: i32 = 3; let count: i32 = 0; const hit = (): boolean => { count++; return true; };
		if (hit() && ON) console.log('a'); if (ON && hit()) console.log('b'); if (ON || hit()) console.log('c'); if (!ON || hit()) console.log('d');
		let left: i32 = 1; const sum = (N > 2 ? left : 5) + (left = 7); let turns: i32 = 0; while (N < 5) { if (++turns > 3) break; } do turns++; while (ON);
		console.log(count, sum, left, turns);`, 'c', 'd', '2 8 7 5'],
	['a class with only constants in a script', { main: `import { total } from './lib.js'; import { Limits } from './dev.js'; console.log(total(2), Limits.MAX);`,
		lib: "import { Limits } from './dev.js';\n/** @param {number} n */ export function total(n) { return n * Limits.MAX + 0.5; }", dev: 'export class Limits { static readonly MAX: i32 = 5; }' }, '10.5 5'],
]));

test('a worker reads static constants and enum members', { timeout: 600000 }, async () => {
	const files = fixture();
	try {
		const { file } = files.compile(`class Config { static readonly MAX: i32 = 5; static readonly NAME: string = 'cfg'; } enum Mode { Off = 'off', Heat = 'heat' }
			const first = Thread.spawn((): i32 => Config.MAX * 2), second = Thread.spawn((): string => Config.NAME + Mode.Heat);
			console.log(await first.join(), await second.join()); console.log('done');`);
		assert.deepEqual((await execute(runtime, [file])).logs, ['10 cfgheat', 'done']);
		const app = await buildAot({ input: file, clang: findClang(), output: join(files.directory, process.platform === 'win32' ? 'native.exe' : 'native') }, { build: process.env.UVM_TEST_AOT_NO_BUILD !== '1', quiet: true });
		assert.deepEqual((await execute(app.output, [])).logs, ['10 cfgheat', 'done']);
		assert.throws(() => files.compile('class Config { static count: i32 = 5; } Thread.spawn((): i32 => Config.count);'), /cannot capture an ordinary class/);
	} finally { files.close(); }
});
