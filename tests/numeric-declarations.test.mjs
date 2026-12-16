// SilicTS N1 declarations. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { machinePrimitiveDeclarations } from '../compiler/numeric-declarations.mjs';
import { validateSoundTypes, SOUND_CODES } from '../compiler/sound.mjs';

const sdk = path.resolve(import.meta.dirname, '../sdk');
const primitiveFile = path.join(sdk, 'primitives.d.ts');
const generated = machinePrimitiveDeclarations(fs.readFileSync(primitiveFile, 'utf8'));
const sample = path.join(sdk, '../out/n1/declaration-case.ts');

function check(source) {
	const options = { noLib: true, strict: true, target: ts.ScriptTarget.ES2022, types: [],
		exactOptionalPropertyTypes: true, noEmit: true };
	const host = ts.createCompilerHost(options);
	const read = host.readFile.bind(host);
	host.readFile = name => path.resolve(name) === primitiveFile ? generated :
		path.resolve(name) === sample ? source : read(name);
	const original = host.getSourceFile.bind(host);
	host.getSourceFile = (name, version, ...args) => [primitiveFile, sample].includes(path.resolve(name))
		? ts.createSourceFile(name, host.readFile(name), version, true) : original(name, version, ...args);
	const program = ts.createProgram([sample, primitiveFile,
		path.join(sdk, 'lib/silicts.d.ts')], options, host);
	return { program, diagnostics: ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')) };
}

test('machine declarations expose distinct keys, exact aliases and open assignment in plain TypeScript', () => {
	const integer = ['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'usize', 'isize', 'int', 'uint'];
	const { program, diagnostics } = check(`
		type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
		type Check<T extends true> = T;
		type I = Check<Equal<i32, int>>;
		type U = Check<Equal<u32, uint>>;
		type Distinct = Check<Equal<u8, i32> extends false ? true : false>;
		const bytes: u8[] = [1, 2];
		const wide: i32[] = bytes; // plain tsc only, the checker owns mutable storage
		const compatible: number = bytes[0];
		${integer.map(k => `
			const a_${k}: ${k}[] = [${k}(42n), ${k}('0x20'), ${k}.wrap(300), ${k}.trunc(1.5),
				${k}.saturate(-1), ${k}.MIN, ${k}.MAX, ${k}.tryFrom(42) ?? 0, ${k}.parse('10', 2) ?? 0];
		`).join('')}
		const floats: f32[] = [f32(1), f64(24n), f32.MAX, f32.MIN_POSITIVE, f64.EPSILON, f64.parse('2.0') ?? 0];
	`);
	assert.deepEqual(diagnostics, []);
	const brands = program.getSourceFile(primitiveFile).statements.filter(ts.isVariableStatement)
		.flatMap(s => [...s.declarationList.declarations]).filter(d => d.name.text.startsWith('__silictsNumericKind_'));
	assert.equal(new Set(brands.map(d => d.name.text)).size, 12);
	assert.ok(brands.every(d => program.getTypeChecker().getTypeAtLocation(d.name).flags & ts.TypeFlags.UniqueESSymbol));
});

test('numeric namespaces reject unsupported members, argument kinds and unchecked parse results', () => {
	const { diagnostics } = check(`
		f32.wrap(1); f64.trunc(2); f64.saturate(-1); u8.wrap('5'); i32.parse(1);
		const byte: u8 = u8.tryFrom(7);
		const rounded: f64 = f64.parse('1');
	`);
	assert.equal(diagnostics.length, 7, diagnostics.join('\n'));
});

test('planned APIs are unavailable during translation, including extracted and indexed members', () => {
	const { program, diagnostics } = check(`
		const count: number = 1;
		const local = { wrap(x: number) { return x; } };
		const ok = local.wrap(count);
		const a = u8.wrap(300);
		const b = f64['MAX'];
		const c = uint.parse;
		const d = int(42);
		const e = u16(1n);
		const { wrap } = i32;
		const indirect: (x: bigint) => u8 = u8;
		function convert<T extends bigint>(x: T) { return u16(x); }
		const captured = { u32 };
		const okNumber: u8 = u8(2);
		const okText: i64 = (i64)('42');
		type Constructor = typeof i32;
		function custom(u16: (n: bigint) => number) { return u16(1n); }
	`);
	assert.deepEqual(diagnostics, []);
	const errors = validateSoundTypes(program, { primitiveFile, numerics: 'machine' });
	const planned = errors.filter(error => error.code === SOUND_CODES.unsupported && /machine numeric/.test(error.messageText));
	assert.deepEqual(planned.map(error => error.file.getLineAndCharacterOfPosition(error.start).line), [4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test('the preview withholds checked f64 text conversions until they have a lowering', () => {
	const { program, diagnostics } = check(`
		const bad = f64('bad');
		const numericText = (f64)('42');
		function mixed(x: string | number) { return f64(x); }
		function bounded<T extends string>(x: T) { return f64(x); }
		function narrowed(x: string | number) {
			return typeof x === 'number' ? f64(x) : Number(x);
		}
		const ok = f64(1.5);
		const checked = i64('42');
	`);
	assert.deepEqual(diagnostics, []);
	const errors = validateSoundTypes(program, { primitiveFile, numerics: 'machine' });
	const pending = errors.filter(error => error.code === SOUND_CODES.unsupported && /machine numeric/.test(error.messageText));
	assert.deepEqual(pending.map(error => error.file.getLineAndCharacterOfPosition(error.start).line), [1, 2, 3, 4]);
});
