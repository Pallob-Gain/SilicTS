// SilicTS isolated S1a standard-library declaration checks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { installMachineDeclarations } from '../compiler/numeric-representation.mjs';

const root = path.resolve(import.meta.dirname, '..');
const library = path.join(root, 'sdk/lib/silicts.d.ts');
// The compiler supplies these two ambient roots together, even for an isolated entry.
const primitives = path.join(root, 'sdk/primitives.d.ts');
const fixture = path.join(root, 'out/s1a/sound-lib-case.ts');
const options = {
	noLib: true, strict: true, noEmit: true, target: ts.ScriptTarget.ES2022,
	module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
	types: [], exactOptionalPropertyTypes: true, noImplicitOverride: true,
	noImplicitReturns: true, skipLibCheck: false,
};
function diagnostics(source, additional = []) {
	const host = ts.createCompilerHost(options);
	const original = host.getSourceFile.bind(host);
	host.getSourceFile = (name, version, error, fresh) => path.resolve(name) === fixture
		? ts.createSourceFile(name, source, version, true)
		: original(name, version, error, fresh);
	installMachineDeclarations(host, path.join(root, 'sdk'));
	const program = ts.createProgram([library, primitives, fixture, ...additional.map(name => path.join(root, name))], options, host);
	return { program, errors: ts.getPreEmitDiagnostics(program) };
}
function message(error) { return ts.flattenDiagnosticMessageText(error.messageText, '\n'); }
function accepts(source, additional) {
	const result = diagnostics(source, additional);
	assert.deepEqual(result.errors.map(message), []);
	return result.program;
}
function rejects(source, expression) {
	const { errors } = diagnostics(source);
	assert.ok(errors.some(error => expression.test(message(error))), errors.map(message).join('\n'));
}
const assertions = `
	type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
	type Check<T extends true> = T;
`;

test('noLib declarations are self-contained and contain no explicit top types or implicit any', () => {
	const program = accepts('');
	assert.equal(program.getSourceFiles().some(source => /[\\/]typescript[\\/]lib[\\/]lib\./.test(source.fileName)), false);
	const source = program.getSourceFile(library), checker = program.getTypeChecker();
	let declarations = 0;
	const visit = node => {
		assert.notEqual(node.kind, ts.SyntaxKind.AnyKeyword, `Explicit any at ${node.pos}`);
		assert.notEqual(node.kind, ts.SyntaxKind.UnknownKeyword, `Explicit unknown at ${node.pos}`);
		if (ts.isParameter(node) || ts.isPropertySignature(node) || ts.isIndexSignatureDeclaration(node)) {
			assert.ok(node.type, `Missing type: ${node.getText(source)}`);
			assert.ok(!(checker.getTypeFromTypeNode(node.type).flags & ts.TypeFlags.Any), `Implicit any: ${node.getText(source)}`);
			declarations++;
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	assert.ok(declarations > 250);
});

test('JSON boundaries require narrowing and stringify accounts for undefined results', () => {
	accepts(assertions + `
		const parsed = JSON.parse('{"value":1}');
		const typed = JSON.parse<{name:string; id?:number}>('{"name":"lamp"}');
		const scalar = JSON.stringify(1);
		const maybe = JSON.stringify({ value: 1 });
		const custom = JSON.stringify({ toJSON() { return undefined; } });
		type Parsed = Check<Equal<typeof parsed, import('../../sdk/json/types').JsonValue>>;
		type Typed = Check<Equal<typeof typed, {name:string; id?:number}>>;
		type Scalar = Check<Equal<typeof scalar, string>>;
		type Maybe = Check<Equal<typeof maybe, string | undefined>>;
		type Custom = Check<Equal<typeof custom, string | undefined>>;
	`);
	rejects(`const value: { name: string } = JSON.parse('{}');`, /not assignable/s);
	rejects(`const value: string = JSON.stringify(undefined);`, /undefined.*not assignable/s);
	rejects(`const name: number = JSON.parse<{name: string}>('{}').name;`, /not assignable/);
});

test('Promise payloads and rejection reasons have concrete contracts', () => {
	accepts(assertions + `
		const number = Promise.resolve(3);
		const flattened = Promise.resolve(number);
		const pair = Promise.all([number, Promise.resolve('ok')] as const);
		const empty = Promise.resolve();
		type Flattened = Check<Equal<typeof flattened, Promise<number>>>;
		type Pair = Check<Equal<typeof pair, Promise<[number, string]>>>;
		type Empty = Check<Equal<typeof empty, Promise<undefined>>>;
		const compatibility: PromiseLike<number> = number;
		type Rejection = Check<Equal<PromiseRejectedResult['reason'], Error>>;
		const handled = number.catch(reason => reason.message);
		new Promise<number>((resolve, reject) => { resolve(1); reject(new Error('failure')); });
		async function task(): Promise<number> {
			const value = await number;
			await new Promise<void>(resolve => resolve());
			return value;
		}
		const started: Promise<number> = task();
	`);
	rejects(`Promise.reject('failure');`, /not assignable.*Error/s);
	rejects(`Promise.reject();`, /Expected 1 arguments/);
	rejects(`Promise.all(new Set([Promise.resolve(1)]));`, /not assignable/);
});

test('iterator and generator defaults include completion and retain next-input types', () => {
	accepts(assertions + `
		declare const sequence: Generator<number>;
		const step = sequence.next();
		type Step = Check<Equal<typeof step.value, number | undefined>>;
		declare const exchange: Generator<number, string, boolean>;
		const output = exchange.next(true);
		if (output.done) { const done: string | undefined = output.value; }
		else { const yielded: number = output.value; }
		declare const asynchronous: AsyncIterator<number>;
		const future = asynchronous.next();
		type Future = Check<Equal<typeof future, Promise<IteratorResult<number, undefined>>>>;
		function* count(): Generator<number, undefined, undefined> { yield 1; return undefined; }
		const values: number[] = [];
		for (const value of count()) values.push(value);
	`);
	rejects(`declare const it: Generator<number>; it.next(1);`, /not assignable/);
	rejects(`declare const it: Generator<number, number>; const step = it.next(); if (step.done) { const value: number = step.value; }`, /undefined.*not assignable/s);
	rejects(`declare const it: AsyncGenerator<number, number>; it.return(Promise.resolve(1)).then(step => { if (step.done) { const value: number = step.value; } });`, /undefined.*not assignable/s);
	rejects(`declare const it: Iterator<number>; const value: number = it.next().value;`, /undefined.*not assignable/s);
	rejects(`declare const it: AsyncIterator<number>; it.throw?.(new Error('problem')).then(step => { const value: number = step.value; });`, /undefined.*not assignable/s);
});

test('RegExp captures and match metadata remain optional', () => {
	accepts(assertions + `
		const pattern = /(a)?b/g;
		const match = pattern.exec('b');
		if (match) {
			const whole: string = match[0];
			const group: string | undefined = match[1];
			const named: string | undefined = match.groups?.name;
		}
		const pieces = 'b'.split(pattern);
		type Pieces = Check<Equal<typeof pieces, (string | undefined)[]>>;
		const emptyPattern = new RegExp();
		const emptyMatch = 'a'.match();
		'a'.replace(pattern, (whole, ...rest) => whole + String(rest[0]));
	`);
	rejects(`const match = /(a)?b/.exec('b'); if (match) { const group: string = match[1]; }`, /undefined.*not assignable/s);
	rejects(`const match = 'a'.match(/a/g); if (match) { const index: number = match.index; }`, /undefined.*not assignable/s);
});

test('supported arrays, collections, primitives and buffer views compose without duplicate SDK types', () => {
	accepts(assertions + `
		declare module '@uvm/hardware' { export interface SerialBuffer { readonly length: number } }
		const numbers = [1, 2, 3];
		const doubled = numbers.map(value => value * 2);
		const total = numbers.reduce((sum, value) => sum + value, 0);
		const map = new Map<string, number>([['answer', total]]);
		const set = new Set<number>(doubled);
		const maybe: number | undefined = map.get('answer');
		for (const [name, value] of map) { const key: string = name; const amount: number = value; }
		const memory = new ArrayBuffer(16);
		const bytes = new Uint8Array(memory);
		const copied: Uint8Array<ArrayBuffer> = bytes.map(value => value + 1);
		const view = new DataView(memory);
		view.setU64(0, u64('18446744073709551615'), true);
		const exact: u64 = view.getU64(0, true);
		const packed = new PackedArray<u16>(4);
		packed.fill(u16(12));
		const optional: u16 | undefined = packed.at(0);
		const buffer = Buffer.from(bytes);
		const sliced: Buffer = buffer.slice(1);
		const text: string = buffer.toString('hex');
	`, ['sdk/buffer.d.ts']);
	rejects(`const missing: number = [1].at(2);`, /undefined.*not assignable/s);
	rejects(`const missing: number = new Uint8Array(1).at(2);`, /undefined.*not assignable/s);
	rejects(`const missing: number = new Map<string, number>().get('missing');`, /undefined.*not assignable/s);
});

test('Array.isArray narrows an explicit array union without erasing its element type', () => {
 accepts(`
  declare const input: number[] | string;
  if (Array.isArray(input)) { const value: number = input[0]; input.push(2); }
 `);
 rejects(`declare const input: number[] | string;
  if (Array.isArray(input)) input.push('wrong');`, /not assignable/);
});

test('filled allocations and empty null-prototype dictionaries preserve optional reads', () => {
	accepts(`
		const values: number[] = new Array<number>(4).fill(0);
		const dictionary = Object.create<number>(null);
		dictionary.value = 3;
		const missing: number | undefined = dictionary.missing;
	`);
	rejects(`const dictionary = Object.create<number>(null); const missing: number = dictionary.missing;`, /undefined.*not assignable/s);
	rejects(`const required: {name: string} = Object.create<{name: string}>(null);`, /name.*missing/s);
	rejects(`Object.create({ inherited: 1 });`, /not assignable/);
});

test('typed modern decorator contexts preserve receivers and values', () => {
	accepts(`
		function trace<This, Args extends Args[number][], Result>(method: (this: This, ...args: Args) => Result,
			context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Result>) {
			return function(this: This, ...args: Args): Result { return method.apply(this, args); };
		}
		class Counter {
			@trace add(value: number): number { return value + 1; }
		}
		function accessor(target: ClassAccessorDecoratorTarget<Counter, number>,
			context: ClassAccessorDecoratorContext<Counter, number>): ClassAccessorDecoratorResult<Counter, number> {
			return { get(this: Counter) { return target.get.call(this); } };
		}
	`);
	rejects(`declare const field: ClassFieldDecoratorContext<object, number>; field.access.set({}, 'wrong');`, /not assignable/);
});

test('unsupported host features are not advertised by the MCU standard library', () => {
	rejects(`fetch('https://example.test');`, /Cannot find name 'fetch'/);
	rejects(`new WeakMap();`, /Cannot find name 'WeakMap'/);
	rejects(`new SharedArrayBuffer(4);`, /Cannot find name 'SharedArrayBuffer'/);
	rejects(`Object.setPrototypeOf({}, {});`, /setPrototypeOf.*does not exist/s);
	assert.equal(/\b(interface|type)\s+(Buffer|PackedArray|u8|i64)\b/.test(fs.readFileSync(library, 'utf8')), false);
});

test('void Promise resolvers retain their existing no-argument callback contract', () => {
	accepts('new Promise<void>(resolve => { const ready: () => void = resolve; ready(); resolve(undefined); }); new Promise<number>(resolve => resolve(123));');
	rejects('new Promise<number>(resolve => resolve());', /Expected 1 arguments/);
});
