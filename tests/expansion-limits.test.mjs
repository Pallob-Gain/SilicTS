// SilicTS limits of the expansion of calls. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { inlineCalls } from '../compiler/method-inlining.mjs';
import { Crowding } from '../compiler/crowded-records.mjs';
import { OP } from '../compiler/opcodes.mjs';

test('a function near its limits of instructions and virtual registers keeps its calls', () => {
	const count = 5;
	// A loop with some calls behind straight code of the given length.
	const program = (length, registers) => {
		const body = [...Array(40).fill([OP.MONOTONIC_US, 0, 0, 0]), [OP.RETURN, 0, 0, 0]];
		const calls = Array.from({ length: count }, () => [OP.CALL, 1, 1, 0]);
		const code = [[OP.CONST, 0, 0, 0], ...Array(length - count - 3).fill([OP.MONOTONIC_US, 1, 0, 0]), ...calls, [OP.JUMP_FALSE, 0, 0, length - count - 2], [OP.RETURN, 1, 0, 0]];
		return { packageVersion: 40, constants: [true, 'big', 'body'], states: [], handlers: [], callables: [{ fn: 0, arity: 0 }, { fn: 1, arity: 0 }],
			functions: [{ id: 0, name: 1, registers, instructions: code }, { id: 1, name: 2, registers: 1, instructions: body }] };
	};
	const calls = compiler => compiler.functions[0].instructions.filter(([op]) => op === OP.CALL).length;
	for (const [length, registers, left] of [[2000, 2, 0], [2000, 65500, count], [65400, 2, count], [59900, 2, 3]]) {
		const compiler = program(length, registers);
		assert.equal(inlineCalls(compiler), left < count);
		assert.equal(calls(compiler), left, `${length} instructions, ${registers} registers`);
		assert.ok(compiler.functions[0].instructions.length <= 65400 && compiler.functions[0].registers < 65535);
	}
});

test('a program that is too large with expanded calls compiles without them', () => {
	// The code before the assets has a limit of 1 MiB.
	const filled = size => `let total: i32 = 0;
		function add(a: i32, b: i32): i32 { total++; a = (a ^ b) + 1; a = (a ^ b) + 2; a = (a ^ b) + 3; a = (a ^ b) + 4; return a & 1023; }
		${Array.from({ length: 12 }, (_, i) => `function f${i}(n: i32): i32 { let r = n; for (let i: i32 = 0; i < n; i++) { ${Array.from({ length: 12 }, (_, j) => `r = add(r, ${j});`).join(' ')} } return r; }`).join('\n')}
		console.log(${Array.from({ length: 12 }, (_, i) => `f${i}(2)`).join(' + ')}, total);
		${Array.from({ length: Math.ceil(size / 50000) }, (_, i) => `console.log('${String(i).padStart(Math.min(50000, size - i * 50000), 'x')}');`).join('\n')}`;
	const options = { fileName: 'fixture.ts' }, plain = { ...options, expandCalls: false };
	const expanded = compileSourceArtifact(filled(0), options).binary.length, small = compileSourceArtifact(filled(0), plain).binary.length;
	assert.ok(expanded > small + 40000);
	const source = filled(1048576 - 10000 - small);
	assert.deepEqual(compileSourceArtifact(source, options).binary, compileSourceArtifact(source, plain).binary);
});

test('an expansion counts the slots of each number type', t => {
	// Few values live at the same time, but values of different types never share a slot.
	const kinds = ['i32', 'f64', 'i64', 'f32'];
	const source = count => `${kinds.map(k => `function step_${k}(a: ${k}, b: ${k}): ${k} { const l: ${k}[] = [a, b]; return l[0] > l[1] ? a : l[1]; }`).join('\n')}
		function big(n: i32): string { let s = ''; for (let i: i32 = 0; i < 2; i++) {
			${kinds.map(k => `{ ${Array.from({ length: count }, (_, v) => `let ${k}_${v}: ${k} = ${k}(n + ${v % 90});`).join(' ')}
				${Array.from({ length: 4 }, (_, v) => `${k}_${v} = step_${k}(${k}_${v + 1}, ${k}_${v + 2});`).join(' ')}
				let m: ${k} = ${k}_0; ${Array.from({ length: count - 1 }, (_, v) => `if (${k}_${v + 1} > m) m = ${k}_${v + 1};`).join(' ')} s = (s + m).slice(-12); }`).join('\n')} }
			return s; } console.log(big(1), big(7));`;
	const lines = [], calls = binary => binary.toString('latin1').split('step_').length;
	t.mock.method(console, 'error', line => lines.push(line));
	process.env.SILICTS_REGISTER_REPORT = '1';
	t.after(() => { delete process.env.SILICTS_REGISTER_REPORT; });
	const attempts = count => {
		lines.length = 0;
		const { binary } = compileSourceArtifact(source(count), { fileName: 'fixture.ts' });
		return [lines.filter(line => line.startsWith('registers big:')).length, calls(binary) - 1];
	};
	assert.deepEqual(attempts(62), [1, 4]);
	assert.deepEqual(attempts(30), [1, 0]);
});

test('expanded calls that a crowded function has given up never come back', () => {
	const report = (excess, helpers) => ({ crowded: [{ key: 'big', excess, error: Error(`${excess} too many`), helpers,
		records: Array.from({ length: 30 }, (_, i) => ({ key: `record ${i}`, size: 2, uses: i, window: ['0 i32', '1 i32'] })) }] });
	// The ordinary function needs more registers at first, because more of its records are in registers.
	const attempts = (first, helpers) => {
		const crowding = new Crowding();
		let count = 1;
		for (let error = report(first, helpers); crowding.retry(error); error = report(40, [])) {
			count++;
			assert.equal(crowding.refused.has('expansions big'), helpers.includes('expansions big'));
		}
		return count;
	};
	assert.equal(attempts(24, ['expansions big']), attempts(60, []) + 1);
	assert.equal(attempts(80, ['expansions big']), attempts(60, []) + 1);
});
