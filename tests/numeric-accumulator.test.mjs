// SilicTS numeric accumulator inference. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';

function compile(source) {
	return compileSourceArtifact(source + ' console.log(total);', {
		fileName: 'main.ts', target: 'uvm-esp32s3-reference',
	});
}

// Compare the emitted program, not just TS diagnostics. A silent conversion
// to double or an accidentally narrowed accumulator changes the bytecode.
function sameWidth(source, kind) {
	const inferred = compile(source);
	assert.deepEqual(inferred.warnings, []);
	assert.deepEqual(inferred.binary, compile(source.replace('total', 'total: ' + kind)).binary);
}

test('literal array reads prove the same accumulator as explicit integer widths', () => {
	sameWidth('const arr = [1, 2, 3]; let total = 0; for (const v of arr) total += v;', 'int');
	sameWidth('const arr = [1, 2, 3]; const alias = arr; let total = 0; total += alias[1];', 'int');
	sameWidth('const arr = [9007199254740993]; let total = 0; for (const v of arr) total += v;', 'i64');
});

test('nullable reads use the backing integer width for initialization and assignment', () => {
	sameWidth('const a = [1, 2]; const total = a.pop() ?? 0;', 'int');
	sameWidth('const a = [1, 2]; const b = a; let total = 0; total = b.shift() ?? 0;', 'int');
	sameWidth('const a = [9007199254740993]; const total = a.shift() ?? 0;', 'i64');
	sameWidth('const a = [1, 2]; let total = 0; total += a.pop() ?? 0;', 'int');
	sameWidth('const m = new Map<string,int>(); const total = m.get("a") ?? 0;', 'int');
	sameWidth('const m = new Map<string,int>(); let total = 0; total = m.get("a") ?? 0;', 'int');
});

test('nullish array and Map reads keep the proven slot width in writes', () => {
	sameWidth('const a: int[] = [7]; let total = 0; total += a.pop() ?? 0;', 'int');
	sameWidth('const m = new Map<string,int>(); m.set("a", 1); let total = 0; total += m.get("a") ?? 0;', 'int');
	sameWidth('const m = new Map<string,u64>(); let total = 0; total += m.get("a") ?? 0;', 'u64');
});

test('integer text with an integer default needs no accumulator cast', () => {
	sameWidth('let total = 0; total += int.parse("42") ?? 0;', 'int');
});

test('mixed and unresolved inputs still require explicit types', () => {
	for (const source of [
		'const a = [1, 2.5]; let total = 0; for (const n of a) total += n;',
		'const a: int[] = [1]; let total = 0; total += a.pop() ?? 0.5;',
		'const a: f64[] = [1]; let total = 0; total += a.shift() ?? 0;',
		'const a: f32[] = [1.25]; let total = 0; total += a.pop() ?? 0;',
		'let total = 0; total += parseInt("42");',
	]) assert.throws(() => compile(source), /no resolved numeric type|floating write/);
});
