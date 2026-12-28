// SilicTS variables that take the result of a call. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { OP, REP } from '../compiler/opcodes.mjs';
import { callResults } from './call-results-fixtures.mjs';
import { functionCode, inLoops } from './helpers/function-code.mjs';

for (const [title, source, count] of callResults) test(`the result of a call in a variable: ${title}`, () => {
	const [{ code, types }] = functionCode(source).filter(({ name }) => name === 'run'), inside = inLoops(code);
	const called = new Set(code.filter(([op]) => op === OP.CALL || op === OP.AWAIT).map(([, register]) => register));
	// A copy that forgets the type of its value, or a check of a value without a type.
	const checks = code.filter(([op, , source], pc) => inside[pc] &&
		(op === OP.BOX || op === OP.UNBOX && types[source] === REP.DYN && !called.has(source)));
	assert.equal(checks.length, count);
});

test('a variable that takes the result of a call keeps one check for each call', () => {
	const [, source] = callResults.find(([title]) => title === 'a method');
	const [{ code, types }] = functionCode(source).filter(({ name }) => name === 'run'), inside = inLoops(code);
	const loop = code.filter((_, pc) => inside[pc]), checks = loop.filter(([op]) => op === OP.UNBOX);
	assert.equal(loop.filter(([op]) => op === OP.CALL).length, 1);
	assert.equal(checks.length, 1);
	assert.equal(checks[0][3], REP.I32);
	assert.equal(types[checks[0][1]], REP.I32);
});
