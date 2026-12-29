// SilicTS limits of the expansion of calls. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { inlineCalls } from '../compiler/method-inlining.mjs';
import { Crowding } from '../compiler/crowded-records.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { compareAll } from './compare-programs.mjs';
import { functionCode } from './helpers/function-code.mjs';

/** Compiles a program and counts the attempts by the reports about one of its functions. */
function attempts(t) {
	const lines = [];
	t.mock.method(console, 'error', line => lines.push(line));
	process.env.SILICTS_REGISTER_REPORT = '1';
	t.after(() => { delete process.env.SILICTS_REGISTER_REPORT; });
	return (source, name) => {
		lines.length = 0;
		const { binary } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
		return { binary, count: lines.filter(line => line.startsWith(`registers ${name}:`)).length };
	};
}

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
	assert.ok(expanded > small + 30000);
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
	const compile = attempts(t), names = binary => binary.toString('latin1').split('step_').length - 1;
	const results = [62, 30].map(count => compile(source(count), 'big')).map(({ count, binary }) => [count, names(binary)]);
	assert.deepEqual(results, [[1, 4], [1, 0]]);
});

test('an expanded argument keeps its check if another function would know its type too late', t => {
	// The result of the check is an i32 at once. That of a copy depends on all callers.
	const source = `let count: i32 = 0;
		const f0 = (x: i32): i32 => { for (let i: i32 = 0; i < 2; i++) count++; let best = x; if (count > 2) best = (x + x) + x; else best = x - x; return best; };
		function f1(x: i32, y: i32): i32 { return f0(x); }
		function f2(x: i32): i32 { return f1(f1(x, x), x); }
		function f3(x: i32, y: i32): i32 { return f1(x, y) + y; }
		function f4(x: i32): i32 { return f3(f3(x, x), x); }
		console.log(f0(1), f1(1, 3), f2(1), f3(1, 3), f4(1)); const r = f4(1); console.log(r * 2, 'r' + r, count);`;
	assert.equal(attempts(t)(source, 'startup').count, 1);
	return compareAll(t, [['chain', source, '0 3 9 6 13', '26 r13 18']]);
});

test('a small function in the innermost loop never stays a call because of other loops', t => {
	// Each of the loops before it wants registers of its own.
	const source = count => `const data = new Int16Array(256), out = new Int32Array(256);
		for (let i: i32 = 0; i < 256; i++) data[i] = i % 50;
		let calls: i32 = 0;
		function at(cells: Int16Array, x: i32, y: i32): i32 { return cells[y * 16 + x]; }
		function later(n: i32): i32 { calls++; let r = n; for (let i: i32 = 0; i < 3; i++) r = (r * 5 + i) & 1023; return r; }
		function run(count: i32): i32 {
			let all: i32 = 0;
			${Array.from({ length: count }, (_, i) => `for (let i: i32 = 0; i < data.length; i++) {
				const a = data[i] + ${i}, b = a * 3; out[i] = (b ^ all) & 1023; all = (all + a) & 0xffff; }`).join('\n')}
			for (let r: i32 = 0; r < count; r++) for (let y: i32 = 0; y < 16; y++) for (let x: i32 = 0; x < 16; x++) all = (all + at(data, x, y)) & 0xffff;
			return later(all);
		}
		console.log(run(3), run(5), out[9], calls);`;
	for (const count of [4, 5, 8, 12]) {
		const functions = functionCode(source(count)), { code } = functions.find(({ name }) => name === 'run');
		assert.ok(!code.some(([op, , target]) => op === OP.CALL && functions[target].name === 'at'), `${count} loops`);
	}
	return compareAll(t, [['helper', source(5), '615 639 543 2']]);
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
