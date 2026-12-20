// SilicTS scalar await register proofs. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { registerRepresentations } from '../compiler/types.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';

test('UVM40 preserves the exact scalar input of AWAIT and leaves other payloads dynamic', () => {
	const fn = { registers: 4, instructions: [
		[OP.CONST, 1, 0, 0], [OP.AWAIT, 2, 1, 0], [OP.AWAIT, 3, 2, 0],
	] };
	const analyze = value => [...registerRepresentations(fn, [value], 1, [], undefined, undefined, 40)];
	for (let kind = 1; kind <= 9; ++kind) {
		const rep = REP.U8 + kind - 1;
		assert.deepEqual(analyze({ primitive: kind, bits: '1' }), [REP.DYN, rep, rep, rep]);
	}
	for (const value of [null, undefined, 'text']) assert.deepEqual(analyze(value).slice(2), [REP.DYN, REP.DYN]);
	fn.instructions[0] = [OP.FIELD_GET, 1, 0, 10 << 16];
	assert.deepEqual(analyze().slice(1), [REP.NUMBER, REP.NUMBER, REP.NUMBER]);
	fn.instructions[0] = [OP.BOX, 1, 0, 0];
	assert.deepEqual(analyze(), Array(4).fill(REP.DYN));
});

test('AWAIT dependencies widen through back edges, catch bindings and other writers', () => {
	const fn = { registers: 4, instructions: [
		[OP.CONST, 0, 0, 0], [OP.AWAIT, 1, 0, 0], [OP.MOVE, 0, 1, 0],
		[OP.AWAIT, 2, 3, 0], [OP.MOVE, 3, 2, 0],
	] };
	const analyze = (handlers = []) => [...registerRepresentations(fn, [true, 1], 0, handlers, undefined, undefined, 40)];
	assert.deepEqual(analyze(), [REP.BOOL, REP.BOOL, REP.DYN, REP.DYN]);
	for (const catchRegister of [0, 1]) assert.deepEqual(analyze([{ catchRegister }]), Array(4).fill(REP.DYN));
	fn.instructions.push([OP.CONST, 1, 1, 0]);
	assert.deepEqual(analyze(), Array(4).fill(REP.DYN));
});

test('a private scalar loop serializes an exact await result while a stored Promise stays dynamic', () => {
	const binary = compileSource(`
		async function twice(n: int): Promise<int> { const value = n + n; return value; }
		let total = 0;
		for (let i = 0; i < 4; ++i) total += await twice(i);
		const saved = Promise.resolve(total);
		console.log(total, await saved);
	`, { fileName: 'await.ts' });
	const start = instructionOffset(binary, 0), table = packageSections(binary).types + 8;
	const rep = slot => binary.readUInt16LE(table + 2 * slot);
	const sites = [];
	for (let pc = 0; pc < binary.readUInt32LE(start - 4); ++pc) {
		const offset = start + 8 * pc;
		if (binary[offset] === OP.AWAIT)
			sites.push([rep(binary.readUInt16LE(offset + 2)), rep(binary[offset + 1])]);
	}
	assert.deepEqual(sites, [[REP.I32, REP.I32], [REP.DYN, REP.DYN]]);
});
