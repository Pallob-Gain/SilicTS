// SilicTS fields that a loop loads in advance. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadsKey } from '../compiler/crowded-records.mjs';
import { fieldWriters, holdLoopFields } from '../compiler/loop-fields.mjs';
import { RECORD_REP } from '../compiler/numeric-bytecode.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { functionCode, inLoops } from './helpers/function-code.mjs';
import { loopFields } from './loop-fields-fixtures.mjs';

const isLoad = ([op, , , operand]) => op === OP.FIELD_GET && (operand >>> 16 & 255) === 13;
for (const [title, source, count] of loopFields) test(`a field in a loop: ${title}`, () => {
	const functions = functionCode(source).filter(({ name }) => /(^|_)run(_|$)/.test(name));
	assert(functions.length);
	for (const { code } of functions) {
		const inside = inLoops(code), loops = code.filter((_, pc) => inside[pc]);
		// Every field has a slot of its own, or the count says nothing.
		assert(code.some(isLoad) && !loops.some(([op, , selector]) => op === OP.VALUE_OP && selector === 1));
		assert.equal(loops.filter(isLoad).length, count);
	}
});

test('a large function loads a field in advance while its values leave room', () => {
	const DATA = 13 << 16 | 1;
	/** Whether the pass moves the load. `live` values stand in registers during the loop. */
	const moves = (registers, live = 0, closed = false) => {
		const values = Array.from({ length: live }, (_, i) => i + 3);
		const fn = { id: 0, name: 0, registers, instructions: [
			...values.map(register => [OP.CONST, register, 0, 0]),
			[OP.POLL, 0, 0, 0], [OP.FIELD_GET, 2, 0, DATA], [OP.JUMP_FALSE, 1, 0, live + 4], [OP.JUMP, 0, 0, live],
			...values.map(register => [OP.LOG, register, 0, 0]), [OP.RETURN, 2, 0, 0],
		] };
		const compiler = { functions: [fn], constants: ['run', 'data'] }, info = { handlers: new Map(), arity: new Map([[0, 2]]), kernel: [] };
		if (closed) compiler.closedHelpers = new Set([loadsKey(compiler, fn)]);
		const reps = Array.from({ length: registers }, (_, i) => i ? i === 1 ? REP.BOOL : REP.DYN : RECORD_REP);
		const moved = holdLoopFields(compiler, fn, reps, info, {}, fieldWriters(compiler.functions));
		assert.equal(moved, fn.instructions[live][0] === OP.FIELD_GET);
		assert.equal(!!fn.holdsLoads, moved && registers >= 224);
		return moved;
	};
	assert(moves(3));
	assert(moves(200, 180));
	assert(moves(700, 100));
	assert(!moves(700, 180));
	// The allocation found no room for it before.
	assert(!moves(700, 100, true));
	assert(moves(200, 100, true));
});
