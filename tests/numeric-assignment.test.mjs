// SilicTS N1 assignment analysis. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import path from 'node:path';
import { previewAssignmentKinds } from '../compiler/sound.mjs';
import { createNumericConstantResolver } from '../compiler/numeric-constants.mjs';
import { createBuiltinRegistry, standardLibraryFile, sdkDirectory } from '../compiler/builtins.mjs';
import { bitOperands, numericWrite, inferAssignedKinds } from '../compiler/numeric-assignment.mjs';
import { literal } from '../compiler/numeric-rules.mjs';

function expression(text) {
	const file = ts.createSourceFile('entry.ts', text, ts.ScriptTarget.ESNext, true);
	assert.deepEqual(file.parseDiagnostics, []);
	return file.statements[0].expression;
}

const named = name => node => ts.isIdentifier(node) && node.text === name;
const leafText = plan => plan.leaves.map(node => node.getText());

test('self-references stop at calls and indexes and ignore conditions and shift counts', () => {
	const write = (text, compound) => numericWrite(expression(text), compound, named('x'));
	const a = write('(x >>> 2) ^ (table[x] + 1)');
	assert.deepEqual(leafText(a), ['table[x] + 1']);
	assert.ok(a.self && a.unsigned);
	const b = write('x ? x + f(x) : y >>> x');
	assert.deepEqual(leafText(b), ['f(x)', 'y >>> x']);
	assert.ok(b.self && !b.unsigned);
	const c = write('x ? call(x) : table[x]');
	assert.ok(!c.self && !c.unsigned);
	assert.deepEqual(leafText(c), ['x ? call(x) : table[x]']);
	assert.deepEqual(leafText(write('x + other', '+')), ['other']);
	assert.deepEqual(leafText(write('longCount', '>>>')), []);
	assert.deepEqual(leafText(write('(~x) + (x << count)')), []);
	assert.deepEqual(bitOperands(expression('(-x) & (~y)')).map(n => n.getText()), ['x', 'y']);
	assert.deepEqual(bitOperands(expression('x >>>= y')).map(n => n.getText()), ['x']);
	assert.deepEqual(bitOperands(expression('~x')).map(n => n.getText()), ['x']);
	assert.deepEqual(bitOperands(expression('x + y')), []);
});

// This layer receives typed leaves from the checker. Test names stand for
// already resolved kinds. No inference from TS's widened Number is allowed.
const options = {
	constant: node => ts.isNumericLiteral(node) ? literal(node.getText()) : undefined,
	typeOf: (node, read) => {
		if (ts.isCallExpression(node)) return node.expression.getText() === 'Math.floor' ? 'f64' : 'i32';
		return read(node.getText()) ?? node.getText();
	},
	integralByForm: node => ts.isCallExpression(node) && node.expression.getText() === 'Math.floor',
};
const bind = (name, start, values, bitwise = false) => [name, {
	initial: literal(start), bitwise,
	writes: values.map(value => numericWrite(expression(value), undefined, named(name))),
}];
const solve = (...rows) => Object.fromEntries(inferAssignedKinds(new Map(rows), options));
const infer = (start, text, bitwise) => solve(bind('x', start, [text], bitwise)).x;

test('integer writes use the range, self leaves use promotion and bit widths stay stable', () => {
	for (const [initial, write, expected, bitwise] of [
		['0', 'x + 2', 'i32'], ['0', 'i64', 'i64'], ['0', 'x + u32', 'u32'],
		['-1', 'u32', 'i64'], ['0', 'u8', 'i32'], ['0', 'Math.floor(f64)', 'i32'],
		['0xFFFFFFFF', '(x >>> 1) ^ 0xEDB88320', 'u32', true],
		['0', '(x * 31 + u8) >>> 0', 'u32', true], ['0', '(x * 31 + u8) | 0', 'i32', true],
		['0', 'x + 2.0', 'i32'], ['0', 'x + u16', 'i32'], ['0', 'x + u64', 'u64', true],
		['0', '0xFFFFFFFFFFFFFFFF', 'u64'], ['0', 'x + usize', 'usize'], ['0', 'isize', 'isize'],
	]) assert.equal(infer(initial, write, bitwise), expected, initial + ' -> ' + write);
	for (const [initial, write, bitwise] of [
		['-1', '(x >>> 8) ^ u32', true], ['0x811C9DC5', 'Math.imul(x ^ u8, 0x01000193)', true],
		['0', 'x + 1.125'], ['0', 'x + f32'], ['-1', 'x + u64'], ['0', 'f64'],
	]) assert.throws(() => infer(initial, write, bitwise), { code: 98016 });
	assert.throws(() => infer('-1', 'usize'), { code: 98016 });
	assert.throws(() => infer('0', 'x + 0x10000000000000000'), { code: 98018 });
});

test('floating assignments remain open through mutually dependent writes and stabilize in both orders', () => {
	const a = bind('a', '0.0', ['a + b']);
	const b = bind('b', '0.0', ['a', 'b + f32']);
	for (const rows of [[a, b], [b, a]]) assert.deepEqual(solve(...rows), { a: 'f32', b: 'f32' });
	assert.equal(infer('25.5', '0'), 'f64');
	assert.equal(infer('0.0', 'x + f32'), 'f32');
	assert.deepEqual(solve(a, bind('b', '0.0', ['a'])), { a: 'f64', b: 'f64' });
	assert.deepEqual(solve(a, bind('b', '0.0', ['a', 'f32', 'f64'])), { a: 'f64', b: 'f64' });
	assert.deepEqual(solve(bind('a', '0', ['b']), bind('b', '0', ['u64'])), { a: 'u64', b: 'u64' });
	assert.throws(() => solve(bind('a', '0', ['b']), b), { code: 98016 });
	assert.throws(() => infer('0.0', 'number'), { code: 98017 });
});

test('unsigned cycles do not invent negative values from provisional signed types', () => {
	for (const [initial, kind] of [['0xffffffff', 'u32'], ['0xffffffffffffffff', 'u64']]) {
		const a = bind('a', initial, ['b'], true), b = bind('b', initial, ['a'], true);
		for (const order of [[a, b], [b, a]]) assert.deepEqual(solve(...order), { a: kind, b: kind });
	}
	assert.throws(() => infer('0x10000000000000000', '1'), { code: 98018 });
});

test('mutual assignments settle together without retaining transient widths of acyclic dependencies', () => {
	const a = bind('a', '0xffffffff', ['b']);
	const b = bind('b', '0', ['a']);
	for (const order of [[a, b], [b, a]]) assert.deepEqual(solve(...order), { a: 'i64', b: 'i64' });
	assert.deepEqual(solve(a, bind('b', '0', ['u32'])), { a: 'u32', b: 'u32' });
});

function sourceKinds(source, external) {
	const directory = path.resolve(import.meta.dirname);
	const entry = path.join(directory, 'assignment-probe.ts');
	const consumer = path.join(directory, 'consumer.ts');
	const options = { noLib: true, strict: true, noEmit: true, types: [], target: ts.ScriptTarget.ESNext,
		module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
	const host = ts.createCompilerHost(options);
	const read = host.readFile.bind(host), exists = host.fileExists.bind(host);
	const get = host.getSourceFile.bind(host);
	host.readFile = file => path.resolve(file) === entry ? source : path.resolve(file) === consumer ? external : read(file);
	host.getSourceFile = (file, version, ...rest) => [entry, consumer].includes(path.resolve(file))
		? ts.createSourceFile(file, host.readFile(file), version, true) : get(file, version, ...rest);
	host.fileExists = file => [entry, consumer].includes(path.resolve(file)) || exists(file);
	const program = ts.createProgram([entry, ...(external ? [consumer] : []), standardLibraryFile,
		path.join(sdkDirectory, 'primitives.d.ts')], options, host);
	assert.deepEqual(program.getSyntacticDiagnostics(), []);
	assert.ok(program.getSourceFile(entry));
	const builtins = createBuiltinRegistry(program);
	const constant = createNumericConstantResolver(program.getTypeChecker(), { builtins });
	const bindings = previewAssignmentKinds(program, { builtins, constant });
	return Array.from(bindings, ([node, kind]) => [node.name.text, kind]);
}

test('real write index follows a field, a closure and a shadowed variable by declaration identity', () => {
	const source = `
		export class Sensor {
			value = 0;
			update(input: u32) { this.value += input; }
		}
		let n = -1;
		function outer(x: u32) { const store = () => { n = x; }; store(); }
		function other() { let n = 0; n++; return n; }
		const immutable = 1;
		let declared: i32 = 0;
	`;
	const expected = [['value', 'u32'], ['n', 'i64'], ['n', 'i32']];
	assert.deepEqual(sourceKinds(source), expected);
	assert.deepEqual(sourceKinds(source, `
		import { Sensor } from './assignment-probe';
		const sensor = new Sensor();
		sensor.value = 0.5;
	`), expected);
});

test('inference keeps the conflicting write and reports 98016 at the declaration', () => {
	assert.throws(() => sourceKinds('let count = 0; function update(n: f32) { count += n; }'),
		e => e.code === 98016 && e.node.name.text === 'count' && e.conflict.getText() === 'n');
	assert.throws(() => sourceKinds('let mask = -1; function apply(x: u32) { mask = x; return mask | 0; }'), { code: 98016 });
	assert.deepEqual(sourceKinds('let n = 0; n = (n * 31 + 1) >>> 0;'), [['n', 'u32']]);
});

test('source inference handles shifts, typed array loads, trusted rounding and coupled floating filters', () => {
	assert.deepEqual(sourceKinds(`
		function sample(input: f32, ticks: u32[], index: i32) {
			let crc = 0xffffffff;
			crc = (crc >>> 8) ^ ticks[index];
			let previous = 0.0;
			const next = 0.2 * input + 0.8 * previous;
			previous = next;
			let rounded = 0;
			rounded = -Math.floor(input * 1.2);
			let sum = 0;
			sum += ticks[index];
		}
	`), [['crc', 'u32'], ['previous', 'f32'], ['rounded', 'i32'], ['sum', 'u32']]);
	assert.throws(() => sourceKinds('function f(Math: {floor(x: i32): f32}, x: i32) { let count = 0; count = Math.floor(x); }'),
		{ code: 98016 });
	assert.throws(() => sourceKinds('let h = 0x811c9dc5; h = Math.imul(h ^ 1, 0x01000193);'), { code: 98016 });
});
