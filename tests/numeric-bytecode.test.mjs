// SilicTS internal numeric package contract. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CURRENT_PACKAGE_VERSION, OP, REP } from '../compiler/opcodes.mjs';
import { MACHINE_OP as M, MACHINE_PACKAGE_VERSION } from '../compiler/numeric-bytecode.mjs';
import { programTypes } from '../compiler/types.mjs';

const packed = (kind, op, right = 0) => (kind | op << 8 | right << 16) >>> 0;
const scalar = kind => kind ? { primitive: kind, bits: '1' } : 1;
const result = kind => kind ? REP.U8 + kind - 1 : REP.NUMBER;
const bad = /UVM40/;
function derive(instructions, constants = [], packageVersion = MACHINE_PACKAGE_VERSION, registers = 5) {
	const program = { packageVersion, constants, startup: 0, handlers: [], callables: [{ fn: 0, arity: 1 }],
		functions: [{ instructions, registers }] };
	return programTypes(program).registers[0];
}

function primitive(kind, op, left = scalar(kind), right) {
	const word = packed(kind, op, right === undefined ? 0 : 2);
	return derive([[OP.CONST, 1, 0, 0], [OP.CONST, 2, 1, 0], [OP.PRIMITIVE, 3, 1, word]], [left, right])[3];
}

test('an always-absent asserted input traps at UNWRAP and never proves a numeric type', () => {
	const load = [OP.CONST, 1, 0, 0], guard = [OP.UNWRAP, 1, 0, 0];
	const use = [OP.PRIMITIVE, 2, 1, packed(6, M.NEG)];
	for (const input of [null, undefined]) {
		assert.throws(() => derive([load, use], [input]), bad);
		assert.equal(derive([load, guard, use], [input])[1], REP.DYN);
	}
	assert.equal(derive([load, guard, use], [scalar(6)])[1], REP.I32);
});

test('machine proof is package-selected and preserves UVM38 scalar and Number storage', () => {
	assert.equal(CURRENT_PACKAGE_VERSION, 40);
	assert.equal(MACHINE_PACKAGE_VERSION, 40);
	const old = [[OP.CONST, 1, 0, 0], [OP.UNBOX, 2, 0, 15], [OP.PRIMITIVE, 3, 1, packed(10, M.NEG)]];
	assert.deepEqual([...derive(old, [scalar(10)], 38)], [REP.DYN, REP.F64, REP.F64, REP.F64, REP.DYN]);
	assert.throws(() => derive([], [scalar(10)]), bad);
	for (const op of old.slice(1)) assert.throws(() => derive([op]), bad);
	assert.throws(() => derive([[OP.TAG_TEST, 1, 0, 1 << 15]]), bad);
	assert.equal(derive([[OP.TAG_TEST, 1, 0, 0x7fc2]])[1], REP.BOOL);
	assert.equal(derive([[OP.FIELD_GET, 1, 0, 10 << 16]])[1], REP.NUMBER);
	assert.equal(derive([[OP.FIELD_GET, 1, 0, 10 << 16]], [], 38)[1], REP.F64);
	assert.throws(() => derive([[OP.CONST, 1, 0, 0], [OP.FIELD_SET, 1, 0, 10 << 16]], [scalar(9)]), bad);
});

test('machine proof rejects invalid constant kinds and register indices even on unused writes', () => {
	for (const primitive of [0, -1, 1.5, 10, 11, 250])
		assert.throws(() => derive([], [{ primitive, bits: '0' }]), bad);
	for (const slot of [-1, 1.5, 5, 55]) {
		for (const op of [
			[OP.PRIMITIVE, slot, 0, packed(0, M.CONVERT)],
			[OP.BUFFER_OP, slot, 58, 2 << 16], [OP.FIELD_GET, slot, 0, 10 << 16],
			[OP.FIELD_SET, slot, 0, 13 << 16], [OP.ADD, 1, slot, 0], [OP.NEG, 1, slot, 0],
		]) assert.throws(() => derive([op]), bad);
	}
});

test('field receivers must be opaque and writes must agree with the storage kind', () => {
	const constant = [OP.CONST, 1, 0, 0];
	for (let kind = 1; kind <= 13; ++kind) {
		const field = kind << 16;
		const get = [OP.FIELD_GET, 1, 0, field], set = [OP.FIELD_SET, 1, 0, field];
		const expected = kind === 13 ? REP.DYN : kind === 12 ? REP.BOOL : kind >= 10 ? REP.NUMBER : result(kind);
		assert.equal(derive([get, set])[1], expected);
		assert.throws(() => derive([constant, [OP.FIELD_GET, 2, 1, field]], [1]), bad);
		assert.throws(() => derive([constant, [OP.FIELD_SET, 2, 1, field]], [1]), bad);
		if (kind === 13) assert.doesNotThrow(() => derive([constant, set], [1]));
		else assert.throws(() => derive([constant, set], [kind === 12 ? 1 : true]), bad);
	}
	for (const kind of [0, 14])
		for (const op of [OP.FIELD_GET, OP.FIELD_SET]) assert.throws(() => derive([[op, 1, 0, kind << 16]]), bad);
});

test('floating Math selectors require a single matching f32 or Number operand', () => {
	for (const op of [M.FLOOR, M.CEIL, M.TRUNC_FLOAT, M.ROUND, M.SIGN, M.SIN, M.COS, M.TAN, M.SQRT, M.EXP, M.LOG]) {
		for (const kind of [0, 9]) {
			assert.equal(primitive(kind, op), result(kind));
			assert.throws(() => primitive(kind, op, scalar(9 - kind)), bad);
			assert.throws(() => primitive(kind, op, scalar(kind), scalar(kind)), bad);
		}
		assert.throws(() => primitive(6, op), bad);
	}
	assert.throws(() => primitive(9, 38), bad);
});

test('power requires two same-width floats and admits register zero for the exponent', () => {
	for (const kind of [0, 9]) {
		const value = scalar(kind);
		assert.equal(primitive(kind, M.POW, value, value), result(kind));
		for (const other of [scalar(9 - kind), scalar(6), true, '1']) {
			assert.throws(() => primitive(kind, M.POW, value, other), bad);
			assert.throws(() => primitive(kind, M.POW, other, value), bad);
		}
		assert.equal(derive([[OP.CONST, 0, 0, 0], [OP.PRIMITIVE, 1, 0, packed(kind, M.POW)]], [value])[1], result(kind));
		assert.throws(() => derive([[OP.PRIMITIVE, 1, 0, packed(kind, M.POW, 5)]]), bad);
	}
	assert.throws(() => primitive(6, M.POW, scalar(6), scalar(6)), bad);
});

test('numeric selectors preserve widths, checked conversions and exact comparisons', () => {
	for (let kind = 0; kind <= 9; ++kind) {
		const value = scalar(kind), width = result(kind);
		assert.equal(primitive(kind, M.CONVERT, '1'), width);
		assert.equal(primitive(kind, M.ABS), width);
		for (const op of [M.ADD, M.SUB, M.MUL, M.DIV, M.MOD, M.MIN, M.MAX])
			assert.equal(primitive(kind, op, value, value), width);
		for (const op of [M.EQ, M.LT, M.LE]) assert.equal(primitive(kind, op, value, value), REP.BOOL);
		for (const op of [M.MIXED_EQ, M.MIXED_LT, M.MIXED_LE])
			for (let rhs = 0; rhs <= 9; rhs++) assert.equal(primitive(kind, op, value, scalar(rhs)), REP.BOOL);
		if (kind === 0 || kind === 9) continue;
		for (const op of [M.SHL, M.SHR]) {
			for (let rhs = 1; rhs <= 8; rhs++) assert.equal(primitive(kind, op, value, scalar(rhs)), width);
			assert.throws(() => primitive(kind, op, value, scalar(9)), bad);
		}
		for (const op of [M.WRAP, M.TRUNC, M.SATURATE, M.FITS]) {
			for (const left of [scalar(0), scalar(9), scalar(7)])
				assert.equal(primitive(kind, op, left), op === M.FITS ? REP.BOOL : width);
			assert.throws(() => primitive(kind, op, '1'), bad);
		}
	}
});

test('invalid machine words or contradictory concrete operands fail even with unused results', () => {
	for (const f of [
		() => primitive(0, M.NOT), () => primitive(9, M.AND, scalar(9), scalar(9)),
		() => primitive(0, M.FITS), () => primitive(9, M.WRAP), () => primitive(1, 26),
		() => primitive(1, M.ABS, scalar(1), scalar(1)), () => primitive(2, M.ABS, scalar(1)),
		() => primitive(3, M.MIN, scalar(3), scalar(2)), () => primitive(3, M.MIXED_EQ, scalar(2), scalar(3)),
		() => primitive(3, M.MIXED_LT, scalar(3), '1'), () => primitive(3, M.CONVERT, true),
		() => derive([[OP.PRIMITIVE, 1, 0, packed(1, M.ADD, 5)]]),
	]) assert.throws(f, bad);
	// A merged or opaque source is checked at execution, without assuming
	// anything about the tag on a failing path.
	assert.equal(derive([[OP.PRIMITIVE, 1, 0, packed(7, M.TRUNC)]])[1], REP.U64);
});

test('record layouts propagate through calls without becoming scalar tags', () => {
	const descriptor = 0x8000;
	const layout = key => ({ recordLayout: [[key, 11]] });
	const program = {
		packageVersion: CURRENT_PACKAGE_VERSION, startup: 0, callables: [{ fn: 1, arity: 1 }],
		constants: [layout('x'), layout('other'), null, 42, 'x'],
		functions: [
			{ registers: 5, instructions: [
				[OP.CONST, 0, 2, 0], [OP.CONST, 1, 3, 0],
				[OP.STRUCT_NEW, 2, 0, 2 << 16], [OP.CALL, 3, 1, 1 << 16 | 2],
				[OP.FIELD_GET, 4, 3, 11 << 16 | 4], [OP.RETURN, 4, 0, 0],
			] },
			{ registers: 2, instructions: [[OP.MOVE, 1, 0, 0], [OP.RETURN, 1, 0, 0]] },
		],
	};
	const facts = programTypes(program);
	assert.equal(facts.parameters[1][0], descriptor);
	assert.equal(facts.results[1], descriptor);
	assert.deepEqual([...facts.registers[0]], [REP.NULL, REP.NUMBER, descriptor, descriptor, REP.NUMBER]);
	const body = program.functions[0].instructions;
	// An object on one path is insufficient for a proven-present result.
	body.splice(3, 0, [OP.JUMP_FALSE, 1, 0, 5], [OP.CONST, 2, 2, 0]);
	for (const absent of [null, undefined]) {
		program.constants[2] = absent;
		const joined = programTypes(program);
		assert.equal(joined.parameters[1][0], REP.DYN);
		assert.equal(joined.results[1], REP.DYN);
		assert.equal(joined.registers[0][3], REP.DYN);
	}
	program.constants[2] = null;
	body.splice(4, 1, [OP.STRUCT_NEW, 2, 1, 2 << 16]);
	assert.equal(programTypes(program).results[1], REP.DYN);
	body.splice(4, 1, [OP.STRUCT_NEW, 2, 0, 2 << 16]);
	assert.equal(programTypes(program).results[1], descriptor);
	program.functions[1].instructions[0][0] = OP.BOX;
	assert.equal(programTypes(program).results[1], REP.DYN);
	assert.throws(() => derive([[OP.UNBOX, 1, 0, descriptor]]), bad);
});

test('generic arithmetic rejects concrete native inputs after the four-round call proof', () => {
	for (const op of [OP.LT, OP.LE]) {
		for (const [b, c] of [[1, 0], [0, 1]]) {
			// The unknown slot can contain a BigInt. Only a checked
			// comparison may consume it alongside a native width.
			for (const kind of [7, 9])
				assert.equal(derive([[OP.CONST, 1, 0, 0], [op, 2, b, c]], [scalar(kind)])[2], REP.BOOL);
			for (const other of [scalar(7), scalar(9), scalar(0), true, 'bad'])
				assert.throws(() => derive([[OP.CONST, 1, 0, 0], [OP.CONST, 2, 1, 0], [op, 3, b + 1, c + 1]],
					[other, scalar(7)]), bad);
		}
	}
	for (const op of [OP.ADD, OP.SUB, OP.MUL, OP.DIV, OP.MOD, OP.NEG]) {
		for (const [b, c] of (op === OP.NEG ? [[1, 0]] : [[1, 0], [0, 1]]))
			assert.throws(() => derive([[OP.CONST, 1, 0, 0], [op, 2, b, c]], [scalar(7)]), bad);
	}
	assert.equal(derive([[OP.CONST, 1, 0, 0], [OP.EQ, 2, 0, 1]], [scalar(7)])[2], REP.BOOL);
	// A proven text operand also allows a native f32 suffix or prefix.
	for (const kind of [1,2,3,4,5,6,7,8,9]) {
		const values = [scalar(kind), 'prefix'];
		for (const [b, c] of [[1, 2], [2, 1]]) {
			const code = [[OP.CONST, 1, 0, 0], [OP.CONST, 2, 1, 0]];
			assert.equal(derive([...code, [OP.ADD, 3, b, c]], values)[3], REP.STRING);
			assert.throws(() => derive([...code, [OP.SUB, 3, b, c]], values), bad);
			assert.throws(() => derive([...code, [OP.ADD, 3, b, c]], [scalar(kind), true]), bad);
		}
	}
	const consumer = [OP.ADD, 1, 0, 0];
	const program = { packageVersion: 40, startup: 0, constants: [scalar(8)], handlers: [],
		callables: [{ fn: 1, arity: 1 }], functions: [
			{ registers: 2, instructions: [[OP.CONST, 0, 0, 0], [OP.CALL, 1, 1, 1 << 16], [OP.RETURN, 1, 0, 0]] },
			{ registers: 2, instructions: [consumer, [OP.RETURN, 1, 0, 0]] },
		] };
	assert.throws(() => programTypes(program), /function 1 at 0/);
	consumer[0] = OP.PRIMITIVE;
	consumer[3] = packed(8, M.ADD, 0);
	assert.equal(programTypes(program).results[1], REP.I64);
});

test('clock, time field, size and character result rules select only the contracted variants', () => {
	const tag = (op, b = 0, c = 0) => derive([[op, 1, b, c]])[1];
	for (const op of [OP.MONOTONIC_US, OP.DATE_NOW]) assert.equal(tag(op), REP.I64);
	for (const op of [OP.DATE_PARSE, OP.DATE_UTC, OP.DATE_GET]) assert.equal(tag(op), REP.NUMBER);
	for (let field = 2; field <= 10; ++field) assert.equal(tag(OP.DATE_GET, 0, field), REP.I32);
	for (const field of [1, 11]) assert.equal(tag(OP.DATE_GET, 0, field), REP.DYN);
	assert.equal(tag(OP.SET_TIMER), REP.U32);
	assert.equal(tag(OP.BUFFER_GET), REP.U8);
	for (const op of [OP.BUFFER_LENGTH, OP.SEQ_OP]) assert.equal(tag(op), REP.I32);
	for (const selector of [6, 9, 12, 64, 69, 110, 111, 166, 172, 201])
		assert.equal(tag(OP.VALUE_OP, selector), REP.I32);
	for (const selector of [3, 4, 5, 19]) assert.equal(tag(OP.BUFFER_OP, selector), REP.I32);
	assert.equal(tag(OP.VALUE_OP, 66), REP.U16);
	assert.equal(tag(OP.VALUE_OP, 65), REP.STRING);
	assert.equal(derive([[OP.VALUE_OP, 1, 64, 1 << 16]], [], 38)[1], REP.NUMBER);
});

test('typed load selectors bind the element kind and validate the entire input window', () => {
	const load = (selector, count, index = scalar(6), endian = false, base = 0) => derive([
		[OP.CONST, 1, 0, 0], [OP.CONST, 2, 1, 0], [OP.BUFFER_OP, 3, selector, count << 16 | base],
	], [index, endian])[3];
	for (let k = 1; k <= 10; ++k) {
		const expected = k === 10 ? REP.NUMBER : result(k);
		assert.equal(load(57 + k, 2, scalar(7)), expected);
		assert.equal(load(67 + k, 3), expected);
	}
	for (const b of [7, 26, 32, 36, 38, 46]) assert.equal(load(b, b === 26 || b === 32 ? 4 : 2), REP.DYN);
	for (const [selector, rep] of [[78, REP.BOOL], [79, REP.I32], [80, REP.I32]]) {
		assert.equal(load(selector, 2, scalar(7)), rep);
		assert.equal(load(selector, 3, 1, scalar(6)), rep);
		assert.throws(() => load(selector, 2, true), bad);
		assert.throws(() => load(selector, 3, 1, scalar(7)), bad);
	}
	for (const args of [[56, 2], [81, 3], [78, 1], [79, 4], [58, 3], [68, 2], [58, 2, scalar(9)], [68, 3, scalar(5)],
		[68, 3, scalar(6), 1], [68, 3, scalar(6), false, 1], [58, 2, scalar(5), false, 4]])
		assert.throws(() => load(...args), bad);
});
