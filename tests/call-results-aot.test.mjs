// SilicTS native variables that take the result of a call. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { callResults } from './call-results-fixtures.mjs';
import { compareAll } from './compare-programs.mjs';
import { printed } from './loop-fields-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

const isAsync = source => source.includes('await ');

test('variables that take the result of a call hold the same values as in Node', { timeout: 600000 }, async t => {
	const programs = [];
	for (const [title, source] of callResults) if (!isAsync(source)) programs.push([title, source, ...await printed(ts, source)]);
	await compareAll(t, programs);
});

for (const [title, source] of callResults) if (isAsync(source))
	test(`the result of a call after an await: ${title}`, { timeout: 600000 }, async t => compareTyped(t, source, await printed(ts, source), () => {}));

test('a loop reads the variable without a runtime check', { timeout: 600000 }, async t => {
	const [, source] = callResults[0];
	await compareTyped(t, source, await printed(ts, source), ir => assert.doesNotMatch(ir, /call [^\n]*@uvm_aot_unbox_scalar\(/));
});
