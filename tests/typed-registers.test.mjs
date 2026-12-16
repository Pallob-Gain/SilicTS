// SilicTS UVM38 emission and allocation tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';
import { OP, crc32 } from '../compiler/bytecode.mjs';
import { REP, registerRepresentations } from '../compiler/types.mjs';
import { allocateFunction, allocateRegisters } from '../compiler/registers.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';

test('UVM38 is opt-in, includes one canonical register table per function, and protects it with the package CRC', () => {
	const source = 'function step(i: u8) { return i + u8(1); } console.log(step(u8(7)));';
	const build = packageVersion => compileSource(source, { fileName: 'app.ts', packageVersion });
	const original = build();
	assert.ok(original.readUInt16LE(4) < 38);
	assert.equal(packageSections(original).types, undefined);
	assert.equal(build(37).toString('ascii', 0, 4), 'UVMb');
	assert.throws(() => build(39), /packageVersion/);
	const bytes = build(38);
	assert.equal(bytes.toString('ascii', 0, 4), 'UVMc');
	assert.equal(bytes.readUInt16LE(4), 38);
	assert.equal(bytes.readUInt16LE(6), 38);
	assert.equal(bytes.readUInt32LE(12), crc32(bytes.subarray(16)));
	const { functions, types } = packageSections(bytes);
	assert.equal(bytes.readUInt32LE(types), 0x101);
	const count = bytes.readUInt16LE(functions);
	assert.ok(count >= 2);
	assert.equal(bytes.readUInt16LE(types + 4), count);
	let code = functions + 2, table = types + 6;
	const seen = new Set();
	for (let f = 0; f < count; ++f) {
		const registers = bytes.readUInt16LE(code + 2);
		assert.equal(bytes.readUInt16LE(table), registers);
		table += 2;
		for (let i = 0; i < registers; ++i, table += 2) {
			const rep = bytes.readUInt16LE(table);
			assert.ok(Object.values(REP).includes(rep));
			seen.add(rep);
		}
		code += 8 + bytes.readUInt32LE(code + 4) * 8;
	}
	assert.equal(table, packageSections(bytes).signatures);
	for (let f = 0; f < count; ++f) {
		const arity = bytes[table];
		assert.ok(bytes[table + 1] & 4);
		table += 4 + 2 * arity;
	}
	assert.equal(table, bytes.length);
	assert.ok(seen.has(REP.U8));
	// The single call to step proves both its u8 input and its result.
	assert.ok(!seen.has(REP.DYN));
});

test('typed calls reuse contiguous argument registers without dropping a reachable fallback', () => {
	const source = `
		function pair(a: number, b: number) { return a + b; }
		function done(ok: boolean) { if (ok) return; }
		console.log(pair(1, 2));
		done(false);
	`;
	const build = packageVersion => compileSource(source, { fileName: 'app.ts', packageVersion });
	const typed = build(38);
	const code = (bytes, index) => {
		const first = instructionOffset(bytes, index);
		return Array.from({ length: bytes.readUInt32LE(first - 4) }, (_, pc) => {
			const offset = first + 8 * pc;
			return { op: bytes[offset], dest: bytes[offset + 1], c: bytes.readUInt32LE(offset + 4) };
		});
	};
	const startup = code(typed, 0);
	assert.deepEqual(startup.slice(0, 3).map(i => i.op), [OP.CONST, OP.CONST, OP.CALL]);
	assert.equal(startup[2].c >>> 16, 2);
	assert.equal(startup[2].c & 65535, startup[0].dest);
	assert.equal(startup[1].dest, startup[0].dest + 1);
	assert.notEqual(startup[2].dest, startup[0].dest);
	assert.notEqual(startup[2].dest, startup[1].dest);
	assert.equal(code(typed, 1).filter(i => i.op === OP.RETURN).length, 1);
	const conditional = code(typed, 2);
	const branch = conditional.find(i => i.op === OP.JUMP_FALSE);
	assert.equal(conditional[branch.c].op, OP.CONST);
	assert.equal(conditional[branch.c + 1].op, OP.RETURN);
	assert.deepEqual(code(build(37), 0).slice(0, 5).map(i => i.op), [OP.CONST, OP.CONST, OP.MOVE, OP.MOVE, OP.CALL]);
});

test('earlier contiguous capture cells feed a closure without temporary moves', () => {
	const source = `
		let a = 1;
		let b = 2;
		let c = 3;
		function increment() { a++; b++; return a + b; }
		setTimeout(() => console.log(increment(), c), 50);
	`;
	const bytes = compileSource(source, { fileName: 'app.ts', packageVersion: 38 });
	const first = instructionOffset(bytes, 0);
	const code = Array.from({ length: bytes.readUInt32LE(first - 4) }, (_, pc) => first + 8 * pc);
	const cells = code.filter(at => bytes[at] === OP.CELL).map(at => bytes[at + 1]);
	const closure = code.find(at => bytes[at] === OP.CLOSURE);
	assert.deepEqual(cells, [0, 1, 2]);
	assert.ok(closure !== undefined);
	assert.equal(bytes.readUInt32LE(closure + 4), 3 << 16);
	assert.ok(!code.some(at => bytes[at] === OP.MOVE));
});

test('UVM38 proves the successful string length result independently of the input tag', () => {
	const fn = { registers: 5, instructions: [
		[OP.VALUE_OP, 1, 64, 1 << 16], [OP.MOVE, 2, 1, 0],
		[OP.VALUE_OP, 3, 65, 2 << 16], [OP.GENERATOR_RESUME, 4, 0, 1 << 16],
	] };
	const { NUMBER, DYN } = REP;
	const analyze = handlers => [...registerRepresentations(fn, [], 1, handlers)];
	assert.deepEqual(analyze([]), [DYN, NUMBER, NUMBER, DYN, DYN]);
	assert.deepEqual(analyze([{ catchRegister: 1 }]), [DYN, DYN, DYN, DYN, DYN]);
});

test('loop facts propagate, mixed writes widen dependent values and unseeded cycles remain dynamic', () => {
	const fn = { registers: 6, instructions: [
		[OP.CONST, 0, 0, 0], [OP.MOVE, 1, 0, 0], [OP.ADD, 2, 1, 0], [OP.MOVE, 1, 2, 0],
		[OP.LT, 3, 1, 0], [OP.JUMP_FALSE, 3, 2, 0], [OP.MOVE, 4, 5, 0], [OP.MOVE, 5, 4, 0],
	] };
	const analyze = () => [...registerRepresentations(fn, [1, 'changed'], 0, [])];
	const { NUMBER, BOOL, DYN } = REP;
	assert.deepEqual(analyze(), [NUMBER, NUMBER, NUMBER, BOOL, DYN, DYN]);
	fn.instructions.push([OP.CONST, 1, 1, 0]);
	assert.deepEqual(analyze(), [NUMBER, DYN, DYN, BOOL, DYN, DYN]);
});

test('implicit writes, primitive widths, booleans and string concatenation retain independent representations', () => {
	const fn = { registers: 10, instructions: [
		[OP.CONST, 0, 0, 0], [OP.CONST, 1, 0, 0], [OP.CONST, 2, 0, 0], [OP.CONST, 3, 0, 0],
		[OP.GENERATOR_YIELD, 2, 1, 3], [OP.CONST, 4, 0, 0], [OP.ADD, 5, 4, 4],
		[OP.CONST, 6, 1, 0], [OP.PRIMITIVE, 7, 6, (6 << 16) | (12 << 8) | 10],
		[OP.CONST, 8, 2, 0], [OP.CONST, 9, 3, 0],
	] };
	const reps = registerRepresentations(fn, ['A', { primitive: 10 }, null, undefined], 1, [{ catchRegister: 1 }]);
	const { DYN, STRING, F64, BOOL, NULL, UNDEFINED } = REP;
	assert.deepEqual([...reps], [DYN, DYN, DYN, DYN, STRING, STRING, F64, BOOL, NULL, UNDEFINED]);
});

test('UVM38 allocation separates incompatible results even when lifetimes are disjoint', () => {
	const fn = { id: 0, registers: 2, instructions: [
		[OP.GPIO_READ, 0, 0, 0], [OP.LOG, 0, 0, 0], [OP.DATE_NOW, 1, 0, 0], [OP.RETURN, 1, 0, 0],
	] };
	const slots = packageVersion => allocateFunction(fn, { constants: [], functions: [fn], packageVersion })?.registers ?? fn.registers;
	assert.equal(slots(37), 1);
	assert.equal(slots(38), 2);
	fn.instructions[2][0] = OP.GPIO_READ;
	assert.equal(slots(38), 1);
});

// A callable with no known callers starts with dynamic arguments.
function entryGuards(...functions) {
	const callables = functions.map((fn, id) => {
		fn.id = id;
		fn.scalarInputs = Array.from({ length: fn.arity }, (_, register) => ({ register, rep: REP.NUMBER }));
		return { fn: id, arity: fn.arity };
	});
	allocateRegisters({ packageVersion: 38, functions, callables, handlers: [], constants: [2, ':'] },
		{ enabled: true, report: false });
	return functions.map(fn => fn.instructions.filter(([op]) => op === OP.UNBOX).map(([, reg]) => reg));
}

test('only arithmetic consumers request a numeric entry check across chained text concatenation', () => {
	const format = { arity: 2, registers: 8, instructions: [
		[OP.CONST, 2, 0, 0], [OP.MUL, 3, 0, 2], [OP.CONST, 4, 1, 0],
		[OP.ADD, 5, 3, 4], [OP.MOVE, 6, 5, 0], [OP.ADD, 7, 6, 1], [OP.RETURN, 7, 0, 0],
	] };
	assert.deepEqual(entryGuards(format), [[0]]);
});

test('optional entry checks preserve the 128-instruction budget for leaves and repeated calls', () => {
	const leaf = size => ({ arity: 1, registers: size, instructions: [
		...Array.from({ length: size - 1 }, (_, i) => [OP.NEG, i + 1, i, 0]),
		[OP.RETURN, size - 1, 0, 0],
	] });
	const twice = () => ({ arity: 1, registers: 3, instructions: [
		[OP.CALL, 1, 1, 1 << 16], [OP.CALL, 2, 1, (1 << 16) | 1], [OP.RETURN, 2, 0, 0],
	] });
	assert.deepEqual(entryGuards(leaf(127)), [[0]]);
	assert.deepEqual(entryGuards(leaf(128)), [[]]);
	// 3 + 2 * 61 instructions leave room for all three checks. At 62
	// only the outer check fits, even though the leaf alone has space.
	assert.deepEqual(entryGuards(twice(), leaf(61)), [[0], [0]]);
	assert.deepEqual(entryGuards(twice(), leaf(62)), [[0], []]);
});
