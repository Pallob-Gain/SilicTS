// SilicTS default compiler soundness gates. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';

const compile = source => compileSource(source, { fileName: 'main.ts' });

test('ordinary compilation rejects any and unsupported value assertions before lowering', () => {
	for (const source of [
		'const value: any = 1; console.log(value);',
		'function unused(value: any) { return value; } console.log(1);',
	]) assert.throws(() => compile(source), /any is not supported|any is forbidden/);
	assert.throws(() => compile('const value: unknown = JSON.parse("{}"); const object = value as { id: int }; console.log(object.id);'),
		/unknown is not supported/);
	assert.throws(() => compile('const value:u16=1; const byte=value as u8; console.log(byte);'),
		/Unsafe type assertion: native numeric kinds are disjoint/);
});

test('an asserted write cannot widen the underlying storage', () => {
	for (const source of [
		"let n:f64=1; (n as f64|string)='x'; const widened={x:n}; console.log(widened.x);",
		"let box:{x:f64}={x:1}; ((box.x as f64|string))='x';",
		"let n:f64=1; (<f64|string>n)='x';",
		"let n:f64=1; (n as f64|string)+='x';",
		"let n:f64=0; (n as f64|string)||='x';",
	]) assert.throws(() => compile(source), /Write through a type assertion/);
	assert.throws(() => compile("let n:f64=1; [(n as f64|string)] = ['x'];"), /Destructuring assignment/);
	assert.ok(compile("let n:f64=1; (n as f64|string)=3; console.log(n);").length);
	assert.ok(compile("let n:f64|string=1; (n as f64|string)='x'; console.log(n);").length);
});

test('compound string concatenation accepts native operands only for string destinations', () => {
	assert.ok(compile("let s=''; const box={s:''}; const n:u64=u64(7); s+=n; box.s+=n; console.log(s,box.s);").length);
	assert.throws(() => compile("let n:int=3; n+='4';"), /assignable|compound arithmetic|numeric kind/i);
	assert.throws(() => compile("let s='4'; s-=i32(3);"), /arithmetic operation|compound arithmetic|numeric kind/i);
});

test('ordinary compilation rejects holes and consumed void results', () => {
	assert.throws(() => compile('const values = [1, , 3]; console.log(values.length);'), /Sparse array literals/);
	assert.throws(() => compile('const result = console.log(1);'), /void result/);
});

test('the number type is rejected while explicit conversions remain valid', () => {
	assert.throws(() => compile('let value: number = u8(1); console.log(value);'), /instead of number/);
	assert.ok(compile('const value = u8(1); console.log(Number(value), f64(value));').length > 0);
});

test('mutable aliases cannot erase readonly element ownership', () => {
	assert.throws(() => compile('const input: readonly int[] = [1, 2]; const output = input as int[]; output[0] = 3;'), /readonly|Unsafe type assertion/);
});

test('methods that use this require their receiver at call sites', () => {
	assert.throws(() => compile('class Counter { value = 1; read() { return this.value; } } const c = new Counter(); const read = c.read; console.log(read());'), /this-using method|receiver/);
	assert.ok(compile('class Counter { value = 1; read() { return this.value; } } const c = new Counter(); console.log(c.read());').length > 0);
});

test('genuine promises and native byte views compile under the same default gate', () => {
	assert.ok(compile('const bytes = new Uint8Array([4, 5]); const value = await Promise.resolve(bytes[0]); console.log(value, bytes.at(-1));').length > 0);
});

test('unsupported class index signatures produce a source diagnostic, not an internal exception', () => {
	assert.throws(() => compile("class C { [key: int]: () => string; '-1'() { return 'x'; } } const key: i8 = -1; console.log(new C()[key]());"), /main\.ts:\d+:\d+: Class index signatures are unsupported/);
});
