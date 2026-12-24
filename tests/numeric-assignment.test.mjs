// SilicTS N1 assignment analysis. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { previewAssignmentKinds } from '../compiler/sound.mjs';
import { createNumericConstantResolver } from '../compiler/numeric-constants.mjs';
import { createBuiltinRegistry, sdkDirectory } from '../compiler/builtins.mjs';
import { bitOperands, numericWrite, inferAssignedKinds } from '../compiler/numeric-assignment.mjs';
import { literal } from '../compiler/numeric-rules.mjs';
import { compileSource } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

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
	assert.equal(infer('25.5', '0'), 'f32');
	assert.equal(infer('0.0', 'x + f32'), 'f32');
	assert.deepEqual(solve(a, bind('b', '0.0', ['a'])), { a: 'f32', b: 'f32' });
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

function sourceKinds(source, external, sdk = sdkDirectory) {
	const primitiveFile = path.join(sdk, 'primitives.d.ts');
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
	const program = ts.createProgram([entry, ...(external ? [consumer] : []), path.join(sdk, 'lib/silicts.d.ts'), primitiveFile], options, host);
	assert.deepEqual(program.getSyntacticDiagnostics(), []);
	assert.ok(program.getSourceFile(entry));
	const builtins = createBuiltinRegistry(program, { sdk });
	const constant = createNumericConstantResolver(program.getTypeChecker(), { builtins });
	const bindings = previewAssignmentKinds(program, { builtins, constant, primitiveFile });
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

test('array and object write projections preserve independent widths and every repeated target', () => {
	assert.deepEqual(sourceKinds([
		'function collect(pair: [u32, f32], raw: { info: { stamp: i64 } }, word: u32) {',
		'  let count = 0, level = 0.0, ticks = 0, flags = 0, both = 0;',
		'  [count, level] = pair;',
		'  ({ info: { stamp: ticks } } = raw);',
		'  ({ flags } = { flags: word });',
		'  [both, both] = [-1, word];',
		'}',
	].join('\n')), [['count', 'u32'], ['level', 'f32'], ['ticks', 'i64'], ['flags', 'u32'], ['both', 'i64']]);
	assert.deepEqual(sourceKinds('let a = 0, b = 0; [a, , b] = [a >>> 1, 1.25, 0xffffffff];'), [['a', 'u32'], ['b', 'u32']]);
	assert.throws(() => sourceKinds('let x = 0; [x, x] = [0.5, 1];'), { code: 98016 });
});

test('projected writes include defaults and iterator elements, never the entire iterable type', () => {
	assert.deepEqual(sourceKinds('function f(v: { n?: u32 }) { let n = 0; ({ n = -1 } = v); }'), [['n', 'i64']]);
	assert.deepEqual(sourceKinds('function f(words: u32[]) { let n = 0; for(n of words) {} }'), [['n', 'u32']]);
	assert.deepEqual(sourceKinds('function f(data: [f32, u32][]) { let v = 0.0, n = 0; for ([v, n] of data) {} }'),
		[['v', 'f32'], ['n', 'u32']]);
	assert.throws(() => sourceKinds('function f(data: f32[]) { let n = 0; for(n of data) {} }'), { code: 98016 });
	assert.throws(() => sourceKinds('function f(data: number[]) { let n = 0; [n] = data; }'), { code: 98016 });
	assert.throws(() => sourceKinds('function f(data: usize[]) { let n = -1; [n] = data; }'), { code: 98016 });
});

test('projection uses the verified async iterator type and rejects forged element widths', () => {
	assert.deepEqual(sourceKinds('async function f(rows: AsyncIterable<u32>) { let n = 0; for await (n of rows) {} }'), [['n', 'u32']]);
	assert.throws(() => sourceKinds('function f(a: number[]) { let n = 0; [n] = a as u32[]; }'), { code: 98016 });
	assert.throws(() => sourceKinds('function f(v: { a: u32 }, key: string) { let n = 0; ({ [key]: n } = v); }'), { code: 98016 });
});

test('numeric reduce with a constant seed follows the same width rules as a loop', () => {
	assert.deepEqual(sourceKinds('function f(words: u32[]) { return words.reduce((sum, w) => sum + w, 0); }'), [['sum', 'u32']]);
	assert.deepEqual(sourceKinds('function f(words: readonly f32[]) { return words.reduce((sum, w) => sum + w, 0.0); }'), [['sum', 'f32']]);
	assert.throws(() => sourceKinds('function f(words: f32[]) { return words.reduce((sum, w) => sum + w, 0); }'),
		e => e.code === 98016 && e.node.name.text === 'sum');
	assert.deepEqual(sourceKinds('function f(words: PackedArray<i64>) { return words.reduce((sum, w) => sum + w, 0); }'), [['sum', 'i64']]);
});

test('numeric reduce links the result to its accumulator and respects callback scope and method identity', () => {
	assert.deepEqual(sourceKinds([
		'function f(words: u32[]) {',
		'  let last = -1;',
		'  last = words.reduce((total, word) => {',
		'    function separate() { return 0.5; }',
		'    if (word) return total + word;',
		'    return total;',
		'  }, 0);',
		'}',
	].join('\n')), [['last', 'i64'], ['total', 'u32']]);
	assert.deepEqual(sourceKinds('function f(words: u32[]) { return words.reduce<u64>((sum, w) => sum + w, 0); }'), []);
	assert.deepEqual(sourceKinds('function f(items: { reduce<T>(cb: (x: T, y: u32) => T, init: T): T }) { return items.reduce((total, w) => total + w, 0); }'), []);
});

test('projections preserve arithmetic widths and do not guess at shifted tuple positions', () => {
	assert.deepEqual(sourceKinds('function f(a: u8, b: u32) { let n = 0; for(n of [a + b]) {} }'), [['n', 'u32']]);
	assert.throws(() => sourceKinds('function f(a: u8, b: f32) { let n = 0; for(n of [a + b]) {} }'), { code: 98016 });
	assert.throws(() => sourceKinds('function f(a: u8, b: f32) { const list = [a + b]; let n = 0; for(n of list) {} }'), { code: 98016 });
	assert.throws(() => sourceKinds('function f(p: [u32, u32], b: u8) { let n = 0; [, n] = [...p, b]; }'), { code: 98016 });
	assert.deepEqual(sourceKinds('const word = 0xffffffff; let n = 0; ({word:n} = {word});'), [['n', 'u32']]);
	assert.deepEqual(sourceKinds('function f(word: u32, maybe: u32 | undefined) { let n = 0, x = -1; [n = word,x = 0] = [undefined,maybe]; }'),
		[['n', 'u32'], ['x', 'i64']]);
});

test('generated typed-array declarations feed checksum, filter and reduction widths', async t => {
	const { previewSdk } = await import('../tools/numeric-codemod.mjs');
	const { files } = previewSdk();
	const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-n1-widths-'));
	t.after(() => fs.rmSync(sdk, { recursive: true, force: true }));
	fs.mkdirSync(path.join(sdk, 'lib'));
	for (const file of ['lib/silicts.d.ts', 'primitives.d.ts']) fs.writeFileSync(path.join(sdk, file), files.get(file));
	const infer = body => sourceKinds('function f(bytes: Uint8Array, words: Uint32Array, samples: Float32Array, i: int) { ' + body + ' }', undefined, sdk);
	for (const [body, expected] of [
		['let h = 0; h = (h * 31 + bytes[i]) >>> 0;', 'u32'],
		['let h = 5381; h = ((h << 5) + h + bytes[i]) | 0;', 'i32'],
		['let h = 0x811c9dc5; h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;', 'u32'],
		['let h = 0xffffffff; h = (h >>> 8) ^ words[i];', 'u32'],
		['let h = 0xffff; h ^= bytes[i] << 8; h = h & 0x8000 ? ((h << 1) ^ 0x1021) & 0xffff : (h << 1) & 0xffff;', 'i32'],
		['let h = 0x92D68CA2; h ^= h << 13; h ^= h >>> 17; h ^= h << 5;', 'u32'],
		['let h = 0.0; const next = 0.2 * samples[i] + 0.8 * h; h = next;', 'f32'],
		['return words.reduce((h, x) => h + x, 0);', 'u32'],
		['return samples.reduce((h, x) => h + x, 0.0);', 'f32'],
	]) assert.deepEqual(infer(body), [['h', expected]], body);
	for (const seed of ['-1', '~0']) assert.throws(() => infer('let h = ' + seed + '; h = (h >>> 8) ^ words[i];'), { code: 98016 });
	assert.throws(() => infer('return samples.reduce((h, x) => h + x, 0);'), { code: 98016 });
});

test('an assignment to a setter without a getter converts its number', async t => {
	await compareTyped(t, `
		let last: f64 = 0;
		const gauge = { set at(x: f64) { last = x; } };
		class Meter {
			static top: f64 = 0;
			static set max(x: f64) { Meter.top = x; }
			held: f64 = 0;
			set at(x: f64) { this.held = x; }
			set maybe(x: f64 | undefined) { this.held = x ?? 0.5; }
			set small(x: f32) { this.held = x; }
			put(k: int): void { this.at = k; }
		}
		const five: int = 5, byte: u8 = 200, real: f32 = 0.7, meter = new Meter();
		gauge.at = five; Meter.max = byte;
		console.log(last / 2, Meter.top / 3);
		meter.at = five; console.log(meter.held / 2);
		meter.at = real; console.log(meter.held / 2);
		meter.put(7); console.log(meter.held / 2);
		meter.small = five; console.log(meter.held / 2);
		let some: int | undefined = byte > 3 ? 5 : undefined;
		meter.maybe = some; console.log(meter.held / 2);
		some = undefined; meter.maybe = some; console.log(meter.held);
	`, ['2.5 66.66666666666667', '2.5', '0.3499999940395355', '3.5', '2.5', '2.5', '0.5'], () => {});
	// A list keeps its storage, so the setter needs the exact element type.
	assert.throws(() => compileSource('class M { held: f64[] = []; set all(x: f64[]) { this.held = x; } } const m = new M(), k: int[] = [5]; m.all = k; console.log(m.held[0] / 2);',
		{ fileName: 'fixture.ts' }), /i32 cannot become f64/);
});

test('literals and constant names fold in any order', async t => {
	await compareTyped(t, `
		const HOURS = 24, GAIN = 0.5, BIG = 3000000000;
		function seconds(): i32 { return 60 * 60 * HOURS; }
		const half: f64 = 3 * 5 * GAIN, wide: i64 = 2 * 3 * BIG;
		const list: i32[] = [60 * 60 * HOURS, 13 % 4 + HOURS, (13 & 4) - HOURS, 1 << 4 | HOURS];
		console.log(seconds(), HOURS * 60 * 60, 60 * (60 * HOURS), half, list.join(' '), wide);
		console.log(2 * 3 < HOURS, (13 & 4) === HOURS, 2 * 12 === HOURS);
		function local(): f64 { const c = 20 & 7; let x: f64 = 13 % 4 + (3 - c); x += 60 * 60 * HOURS; return x; }
		console.log(local());
	`, ['86400 86400 86400 7.5 86400 25 -20 24 18000000000', 'true false true', '86400'], () => {});
	assert.throws(() => compileSource('const Z = 4; console.log(2 * 3 / (Z - 4));', { fileName: 'fixture.ts' }), /division by zero/);
	assert.throws(() => compileSource('const Z = 4; let v: i32 = 5; v++; const s: string = v * Z; console.log(s);', { fileName: 'fixture.ts' }), /string/);
});

test('a variable that starts with an expression keeps its type and feeds other variables', async t => {
	await compareTyped(t, `
		function digits(n: i32): i32 { let r = 0; while (n > 0) { let d = n % 10; r = r * 10 + d; n = (n - d) / 10; } return r; }
		function fibonacci(): i32 { let a = 0, b = 1; for (let i = 0; i < 10; i++) { let t = a + b; a = b; b = t; } return a; }
		class Sum { v = 0; add(n: i32): void { let k = n * 2; k++; this.v += k; } }
		const sum = new Sum(); sum.add(4); sum.add(5);
		let s = 0;
		for (let i = 0; i < 12; i++) { let k = i * 2; const f = (a: i32): i32 => { k += a; return k + i; }; s += f(3); s += k; }
		console.log(digits(12345), fibonacci(), sum.v, s);
		let real = 0.5; const third: f64 = 0.1; let twice = third * 2; twice += 1; real += twice;
		let wide = 0; const five: i64 = 5000000000; let ten = five * 2; ten++; wide += ten;
		let chosen = 0, on = false; on = !on; let one = on ? 1 : 2; one += 3; chosen += one;
		console.log(real, wide, chosen);
		// The declaration fixes the type. A later store converts, as in C++.
		let whole = 0, count = 200; count++; let part = count / 7; part += 0.5; whole += part;
		console.log(whole, part);
	`, ['54321 55 20 402', '1.7 10000000001 4', '28 28'], () => {});
	// A variable without an own type still needs one from its writes.
	assert.throws(() => compileSource('let s = 0; const x: f64 = 0.5; let k = x * 2; s += k; console.log(s);', { fileName: 'fixture.ts' }), /floating write/);
});
