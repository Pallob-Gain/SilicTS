// SilicTS variables that take the result of a call. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { OP, REP, writes } from '../compiler/opcodes.mjs';
import { callResults } from './call-results-fixtures.mjs';
import { functionCode, inLoops } from './helpers/function-code.mjs';

for (const [title, source, count] of callResults) test(`the result of a call in a variable: ${title}`, () => {
	// The callee stays unknown without a comparison of the functions that the program shows.
	const [{ code, types }] = functionCode(source, { callbackHints: false }).filter(({ name }) => name === 'run'), inside = inLoops(code);
	// The registers that only calls write.
	const called = new Set(code.filter(([op]) => op === OP.CALL || op === OP.AWAIT).map(([, register]) => register));
	for (const instruction of code) if (instruction[0] !== OP.CALL && instruction[0] !== OP.AWAIT) for (const register of writes(instruction)) called.delete(register);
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

test('a function near the register limit gives up the checks of its call results', () => {
	const values = Array.from({ length: 236 }, (_, i) => i);
	const [{ registers }] = functionCode(`let level: i32 = 1;
		class Ring { readonly data = new Int32Array(8); readonly other = new Float64Array(8); }
		const ring = new Ring();
		function clamp(v: i32, high: i32): i32 { return v > high ? high : v; }
		function run(n: i32, ring: Ring): string {
			${values.map(i => `let v${i}: i32 = n + ${i};`).join(' ')}
			let r: i32 = 0;
			for (let i: i32 = 0; i < n; i++) {
				ring.data[i & 7] = r + i; r = r ^ ring.data[i * 3 & 7]; r = clamp(r, 900); ring.other[i & 7] = r;
				level = level + i; level = clamp(level, 70); v118 = v1 + r;
			}
			return r + ':' + level + ':' + (${values.map(i => 'v' + i).join(' + ')});
		}
		console.log(run(20, ring), run(0, ring));`).filter(({ name }) => name === 'run');
	assert(registers <= 256);
});
