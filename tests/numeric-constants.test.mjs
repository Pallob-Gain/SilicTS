// SilicTS N1 source-constant tests. Project license not selected.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { createBuiltinRegistry, standardLibraryFile } from '../compiler/builtins.mjs';
import { createNumericConstantResolver } from '../compiler/numeric-constants.mjs';
import { convertConstant, defaultType } from '../compiler/numeric-rules.mjs';

function fixture(source, imports = {}) {
	const options = { noEmit: true, strict: true, noLib: true, types: [], allowJs: true,
		target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
	const file = name => path.resolve(import.meta.dirname, name);
	const inputs = new Map(Object.entries({ 'entry.ts': source, ...imports }).map(([name, text]) => [file(name), text]));
	const host = ts.createCompilerHost(options);
	const exists = host.fileExists.bind(host), load = host.getSourceFile.bind(host);
	host.fileExists = name => inputs.has(path.resolve(name)) || exists(name);
	host.getSourceFile = (name, version, ...args) => {
		const value = inputs.get(path.resolve(name));
		return value === undefined ? load(name, version, ...args) : ts.createSourceFile(name, value, version, true);
	};
	const program = ts.createProgram([...inputs.keys(), standardLibraryFile], options, host);
	assert.deepEqual(program.getSyntacticDiagnostics().map(d => d.messageText), []);
	const checker = program.getTypeChecker(), builtins = createBuiltinRegistry(program);
	const warnings = [];
	const resolve = createNumericConstantResolver(checker, { builtins, onWarning: (node, code) => warnings.push([node.getText(), code]) });
	const entry = program.getSourceFile(file('entry.ts'));
	const nodes = new Map();
	function collect(node) {
		if (ts.isVariableDeclaration(node) || ts.isEnumDeclaration(node) || ts.isTypeAliasDeclaration(node))
			nodes.set(node.name.getText(), node);
		ts.forEachChild(node, collect);
	}
	collect(entry);
	const constant = name => resolve(nodes.get(name).initializer);
	return { checker, nodes, resolve, warnings, constant };
}

test('emitted f32 literals round once but preserve an explicit f64 intermediate', () => {
	const pack = args => compileSource('console.log(' + args + ');', { fileName: 'numbers.ts', packageVersion: 38 });
	// The first five inputs lie just beyond a midpoint. Going through
	// Number first rounds each of them to that midpoint and loses one bit.
	const actual = pack([
		'f32(1.00000005960464477539062501)', "f32('-1.00000005960464477539062501')",
		'f32(9223372586610589697)', 'f32(-0x4000_0040_0000_0001)', "f32('7.006492321624086e-46')",
		'f32(f64(1.00000005960464477539062501))',
	]);
	const expected = pack([
		'f32(1.00000011920928955078125)', 'f32(-1.00000011920928955078125)',
		'f32(0x8000_0100_0000_0000)', 'f32(-0x4000_0080_0000_0000)', 'f32(1.401298464324817e-45)',
		'f32(f64(1.000000059604644775390625))',
	]);
	assert.deepEqual(actual, expected);
});

test('source tokens survive imports, renamed exports, namespace imports and contextual f32 rounding', () => {
	const { constant } = fixture(`
		import { aliased as big, fraction } from './barrel';
		import * as values from './values';
		const integer = big + values.extra;
		const bits = values['mask'] + 1;
		const negative = fraction;
		const mixed = values.mask | 1;
		const typed = values.annotated;
		const mutable = values.variable;
		const nested = values.Protocol.Timeout;
	`, {
		'barrel.ts': "export { exact as aliased, fraction } from './values';",
		'values.ts': `
			export const exact = 9_007_199_254_740_993;
			export const extra = 2;
			export const mask = 0xFFFF_FFFE;
			export const fraction = -1.00000005960464477539062501;
			export const annotated: 42 = 42;
			export let variable = 55;
			export namespace Protocol { export const Timeout = 30 * 24 * 60 * 60 * 1_000; }
		`,
	});
	assert.equal(constant('integer').value, 9007199254740995n);
	assert.equal(constant('bits').value, 4294967295n);
	assert.equal(constant('bits').family, 'bits');
	assert.equal(defaultType(constant('mixed')), 'u32');
	assert.equal(Math.fround(constant('negative').value), -1);
	assert.equal(convertConstant(constant('negative'), 'f32').value, -(1 + 2 ** -23));
	assert.equal(constant('typed'), undefined);
	assert.equal(constant('mutable'), undefined);
	assert.equal(constant('nested').value, 2592000000n);
});

test('exact enum initializers, unqualified members, auto increments and numeric literal types', () => {
	const { constant, resolve, nodes, warnings } = fixture(`
		import { Words as W } from './words';
		enum Counts { Zero, One, Half = 7 / 2, Next, Offset = One + Next, End }
		const calculated = Counts.Offset + Counts['End'];
		const imported = W.Second;
		type Exact = 9_007_199_254_740_993 | -4 | 2;
		type Unsigned = 0x80000000 | 1;
		type Mixed = 1 | 2.25;
		type Optional = 1 | undefined;
		declare function read(): number;
		enum WithRuntime { Known = 0x80000000, Other = read() }
	`, { 'words.ts': 'export const enum Words { First = 9_007_199_254_740_993, Second }' });
	assert.equal(constant('calculated').value, 11n);
	assert.equal(constant('imported').value, 9007199254740994n);
	const members = nodes.get('Counts').members;
	assert.deepEqual(members.map(m => resolve(m).value), [0n, 1n, 3n, 4n, 5n, 6n]);
	assert.deepEqual(warnings, [['7 / 2', 98114]]);
	assert.equal(resolve.underlyingType(members), 'i32');
	assert.equal(resolve.underlyingType(nodes.get('WithRuntime').members), 'u32');
	assert.equal(resolve(nodes.get('Exact').type.types[0]).value, 9007199254740993n);
	for (const [name, expected] of [['Exact', 'i64'], ['Unsigned', 'u32'], ['Mixed', 'f64'], ['Optional', undefined]])
		assert.equal(resolve.underlyingType(nodes.get(name).type.types), expected);
});

test('only compiler-owned globals fold, and no receiver evaluation disappears', () => {
	const { checker, constant, nodes } = fixture(`
		export {};
		const pi = Math.PI;
		const e = Math['E'];
		const negativeInfinity = -Infinity;
		const nan = NaN;
		const signedZero = -0.0;
		enum Direction { Right = 7 }
		declare function getDirection(): typeof Direction;
		declare const dynamic: typeof Direction;
		const effect = getDirection().Right;
		const supplied = dynamic.Right;
		const property = ({ Right: 7 }).Right;
		const method = Math.abs;
		const methodCall = Math.floor(2.5);
		function f(Math: { PI: number }, NaN: number, Infinity: number) {
			const localPi = Math.PI;
			const localNan = NaN;
			const localInf = Infinity;
		}
		function g() {
			const Infinity = 6;
			const local = Infinity + 1;
		}
	`);
	assert.equal(constant('pi').value, Math.PI);
	assert.equal(constant('e').value, Math.E);
	assert.equal(constant('negativeInfinity').value, -Infinity);
	assert.ok(Number.isNaN(constant('nan').value));
	assert.ok(Object.is(constant('signedZero').value, -0));
	assert.equal(constant('local').value, 7n);
	for (const name of ['effect', 'supplied', 'property', 'method', 'methodCall', 'localPi', 'localNan', 'localInf'])
		assert.equal(constant(name), undefined, name);
	const untrusted = createNumericConstantResolver(checker);
	for (const name of ['pi', 'e', 'nan', 'negativeInfinity']) assert.equal(untrusted(nodes.get(name).initializer), undefined);
});

test('constant conditions keep the selected arm and nonconstant expressions stay typed', () => {
	const { constant, warnings } = fixture(`
		const yes = true;
		const precise = 9007199254740993 > 9007199254740992 ? 1 : 2;
		const choose = yes ? 0xFFFFFFFF : 3;
		const other = NaN ? 2 : 4;
		const truth = !(0) ? 7 : 0;
		const math = (2 ** 63) + (1 << 33);
		const complement = ~0x80000000;
		const truncation = (-7 / 2) * 5;
		const remainder = -7 % 2;
		const floatingZero = 1.0 / 0;
		const bool = true + 1;
		const floatingPower = 2.0 ** 2;
		const negativePower = 2 ** -2;
		const annotated = 3 as 3;
		declare function device(): number;
		const conditional = yes ? 2 : device();
		const call = device();
		const big = 1n + 2n;
	`);
	assert.equal(constant('precise').value, 1n);
	assert.equal(constant('choose').family, 'bits');
	assert.equal(constant('other').value, 4n);
	assert.equal(constant('truth').value, 7n);
	assert.equal(constant('math').value, (1n << 63n) + 2n);
	assert.equal(constant('complement').value, 0x7FFFFFFFn);
	assert.equal(constant('truncation').value, -15n);
	assert.equal(constant('remainder').value, -1n);
	assert.equal(constant('floatingZero').value, Infinity);
	assert.deepEqual(warnings, [['1 << 33', 98116], ['-7 / 2', 98114]]);
	for (const name of ['bool', 'floatingPower', 'negativePower', 'annotated', 'conditional', 'call', 'big'])
		assert.equal(constant(name), undefined, name);
});

test('cycles stop, unresolved or JavaScript imports stay typed and imported diagnostics point to the source', () => {
	const { constant } = fixture(`
		import { bad, loop } from './cycle';
		import { half } from './legacy.js';
		const external = half;
		const first = second + 1;
		const second = first;
		const forwarded = loop;
		const badUse = bad + 10;
		const remainder = 1 % 0;
		const shifts = 1.0 << 2;
		const large = 2 ** 257;
		const unknown = missing;
		enum Cycle { A = B, B = A }
		const circular = Cycle.A;
		const good = 1 + 2;
	`, {
		'cycle.ts': "import { other } from './other'; export const loop = other; export const bad = 4 / 0;",
		'other.ts': "import { loop } from './cycle'; export const other = loop;",
		'legacy.js': 'export const half = 1 / 2;',
	});
	for (const name of ['first', 'second', 'forwarded', 'unknown', 'circular', 'external'])
		assert.equal(constant(name), undefined, name);
	for (const [name, code, text] of [['badUse', 98025, '4 / 0'], ['remainder', 98025, '1 % 0'],
		['shifts', 98022, '1.0 << 2'], ['large', 98018, '2 ** 257']]) {
		assert.throws(() => constant(name), error => error.code === code && error.node.getText() === text);
	}
	assert.equal(constant('good').value, 3n);
});

test('type-only re-exports, mixed enum values and computed numeric members are distinguished', () => {
	const { constant, nodes, resolve } = fixture(`
		import type { limit } from './source';
		import { alias } from './bridge';
		const direct = limit;
		const indirect = alias;
		declare function getCode(): number;
		enum Dynamic { A = getCode(), B = getCode() }
		enum Mixed { A = 2, B = 'text' }
		type TooWide = -1 | 0xffff_ffff_ffff_ffff;
	`, { 'source.ts': 'export const limit = 42;', 'bridge.ts': "export type { limit as alias } from './source';" });
	assert.equal(constant('direct'), undefined);
	assert.equal(constant('indirect'), undefined);
	assert.equal(resolve.underlyingType(nodes.get('Dynamic').members), 'i32');
	assert.equal(resolve.underlyingType(nodes.get('Mixed').members), undefined);
	const group = nodes.get('TooWide').type;
	assert.throws(() => resolve.underlyingType(group.types), error => error.code === 98018 && error.node === group);
});

test('a long auto-numbered run resolves from the end and overflow reports the first failing member', () => {
	const names = Array.from({ length: 4000 }, (_, i) => 'Entry' + i);
	const { nodes, resolve } = fixture('enum Big { ' + names.join(',') + ' } enum Overflow { Max = 2 ** 256, TooBig, Later }');
	const big = nodes.get('Big').members;
	assert.equal(resolve(big.at(-1)).value, 3999n);
	assert.equal(resolve(big[2000]).value, 2000n);
	const overflow = nodes.get('Overflow').members;
	assert.throws(() => resolve(overflow[2]), error => error.code === 98018 && error.node === overflow[1]);
});
