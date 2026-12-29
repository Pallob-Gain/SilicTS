// SilicTS numeric lookup register proofs. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { allocateRegisters } from '../compiler/registers.mjs';
import { registerRepresentations, REP } from '../compiler/types.mjs';

// As in "if (m.has(1)) total++; total = 0; total = 'x'; return total".
// Observe the accumulator's representation before the reset, independently
// of physical register numbering or how the backend lowers it.
function prefixRep(edit) {
	const constants = [{ primitive: 6, bits: '0' }, { primitive: 6, bits: '1' }, 'x'];
	const fn = { id: 0, registers: 11, instructions: [
		[OP.VALUE_OP, 0, 160, 0], [OP.CONST, 1, 0, 0], [OP.MOVE, 2, 1, 0],
		[OP.MOVE, 3, 0, 0], [OP.CONST, 4, 1, 0], [OP.VALUE_OP, 5, 163, (2 << 16) | 3],
		[OP.UNBOX, 5, 5, REP.BOOL], [OP.JUMP_FALSE, 5, 0, 12],
		[OP.MOVE, 6, 2, 0], [OP.CONST, 7, 1, 0], [OP.PRIMITIVE, 8, 6, (7 << 16) | (1 << 8) | 6], [OP.MOVE, 2, 8, 0],
		[OP.CONST, 9, 0, 0], [OP.MOVE, 2, 9, 0],
		[OP.CONST, 10, 2, 0], [OP.MOVE, 2, 10, 0], [OP.RETURN, 2, 0, 0],
	] };
	edit?.(fn.instructions);
	allocateRegisters({ packageVersion: 40, functions: [fn], handlers: [], constants },
		{ enabled: true, report: false });
	return registerRepresentations(fn, constants, 0, [], undefined, undefined, 40)[fn.instructions[2][1]];
}

test('numeric lookup reducers split only at an unavoidable complete reset', () => {
	assert.equal(prefixRep(), REP.I32);
	assert.equal(prefixRep(code => { code[7][3] = 16; }), REP.DYN, 'bypass reset');
	assert.equal(prefixRep(code => { code.splice(16, 0, [OP.JUMP_FALSE, 5, 0, 8]); }), REP.DYN, 'back edge');
	assert.equal(prefixRep(code => { code[8][2] = 1; }), REP.DYN, 'unrelated addition');
	assert.equal(prefixRep(code => { code.splice(12, 0, [OP.VALUE_OP, 5, 163, (2 << 16) | 2]); }),
		REP.DYN, 'argument window');
});

test('clock samples share a register class independent of unrelated opaque reads', () => {
	const fn = { id: 0, registers: 9, instructions: [
		[OP.CONST, 0, 0, 0], [OP.JUMP_FALSE, 0, 0, 5],
		[OP.NATIVE_CALL, 1, 0, 0], [OP.MOVE, 2, 1, 0], [OP.JUMP, 0, 0, 1],
		[OP.NATIVE_CALL, 3, 0, 0], [OP.MOVE, 4, 3, 0],
		[OP.NATIVE_CALL, 5, 1, 0],
		// A copy without a reader would go.
		[OP.JUMP_FALSE, 4, 0, 10], [OP.RETURN, 2, 0, 0], [OP.JUMP_FALSE, 2, 0, 12], [OP.RETURN, 4, 0, 0],
		[OP.RETURN, 5, 0, 0],
	] };
	allocateRegisters({ packageVersion: 40, functions: [fn], handlers: [], constants: [false],
		nativeImports: [{ name: 'uvm.clock.microseconds', version: 1 }, { name: 'other', version: 1 }] },
		{ enabled: true, report: false });
	assert.equal(fn.instructions[2][1], fn.instructions[5][1]);
	assert.notEqual(fn.instructions[2][1], fn.instructions[7][1]);
	assert.notEqual(fn.instructions[3][1], fn.instructions[7][1]);
});

test('one function or module body can hold 60 traversals of any kind', () => {
	const loops = {
		pairs: ['m: Map<int, int>', 'new Map<int, int>()', 'for (const [k, v] of m) t += k * v;'],
		values: ['m: Map<int, f64>', 'new Map<int, f64>()', 'for (const v of m.values()) if (v > 0) t++;'],
		words: ['m: Map<string, int>', 'new Map<string, int>()', 'for (const [k, v] of m) t += k.length * v;'],
		members: ['m: Set<int>', 'new Set<int>()', 'for (const v of m) t += v;'],
		list: ['m: int[]', '[1]', 'for (const v of m) t += v;'],
		counted: ['m: int[]', '[1]', 'for (let i: int = 0; i < m.length; i++) t += m[i];'],
	};
	for (const [name, [parameter, value, loop]] of Object.entries(loops)) {
		const body = 'let t: int = 0;\n' + (loop + '\n').repeat(60);
		compileSource(`function f(${parameter}): int { ${body} return t; }\nconsole.log(f(${value}));`, { fileName: name + '.ts' });
		compileSource(`const ${parameter} = ${value};\n${body}console.log(t);`, { fileName: name + '-module.ts' });
	}
});
