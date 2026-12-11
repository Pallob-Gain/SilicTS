// SilicTS default compiler soundness gates. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';

const compile = source => compileSource(source, { fileName: 'main.ts' });

test('ordinary compilation rejects any and unsupported value assertions before lowering', () => {
	for (const source of [
		'const value: any = 1; console.log(value);',
		'function unused(value: any) { return value; } console.log(1);',
		'const value: unknown = JSON.parse("{}"); const object = value as { id: number }; console.log(object.id);',
	]) assert.throws(() => compile(source), /any|Unsafe type assertion/);
});

test('ordinary compilation rejects holes and consumed void results', () => {
	assert.throws(() => compile('const values = [1, , 3]; console.log(values.length);'), /Sparse array literals/);
	assert.throws(() => compile('const result = console.log(1);'), /void result/);
});

test('native numeric representations cannot silently cross ordinary number boundaries', () => {
	assert.throws(() => compile('let value: number = u8(1); console.log(value);'), /native numeric kinds|Number\(value\)/);
	assert.ok(compile('const value = u8(1); console.log(Number(value));').length > 0);
});

test('mutable aliases cannot erase readonly element ownership', () => {
	assert.throws(() => compile('const input: readonly number[] = [1, 2]; const output = input as number[]; output[0] = 3;'), /readonly|Unsafe type assertion/);
});

test('methods that use this require their receiver at call sites', () => {
	assert.throws(() => compile('class Counter { value = 1; read() { return this.value; } } const c = new Counter(); const read = c.read; console.log(read());'), /this-using method|receiver/);
	assert.ok(compile('class Counter { value = 1; read() { return this.value; } } const c = new Counter(); console.log(c.read());').length > 0);
});

test('genuine promises and native byte views compile under the same default gate', () => {
	assert.ok(compile('const bytes = new Uint8Array([4, 5]); const value = await Promise.resolve(bytes[0]); console.log(value, bytes.at(-1));').length > 0);
});

test('unsupported class index signatures produce a source diagnostic, not an internal exception', () => {
	assert.throws(() => compile("class C { [key: number]: () => string; '-1'() { return 'x'; } } const key: i8 = -1; console.log(new C()[key]());"), /main\.ts:\d+:\d+: Class index signatures are unsupported/);
});
