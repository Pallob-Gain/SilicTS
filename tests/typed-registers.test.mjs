// SilicTS UVM40 emission and allocation tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';
import { OP, crc32 } from '../compiler/bytecode.mjs';
import { REP, registerRepresentations } from '../compiler/types.mjs';
import { allocateFunction, allocateRegisters } from '../compiler/registers.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';

test('UVM40 is required and protects its canonical register and signature tables with the package CRC', () => {
	const source = 'function step(i: u8) { return u8(i + u8(1)); } console.log(step(u8(7)));';
	const build = packageVersion => compileSource(source, { fileName: 'app.ts', packageVersion });
	const bytes = build();
	assert.deepEqual(build(40), bytes);
	for (const version of [37, 38, 39, 41]) assert.throws(() => build(version), /Package version must be 40/);
	assert.equal(bytes.toString('ascii', 0, 4), 'UVMe');
	assert.equal(bytes.readUInt16LE(4), 40);
	assert.equal(bytes.readUInt16LE(6), 40);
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
		if (f === 1) {
			assert.equal(arity, 1);
			assert.equal(bytes.readUInt16LE(table + 2), REP.U8);
			assert.equal(bytes.readUInt16LE(table + 4), REP.U8);
		}
		table += 4 + 2 * arity;
	}
	assert.equal(table, bytes.length);
	assert.ok(seen.has(REP.U8));
	// The single call to step proves both its u8 input and its result.
	assert.ok(!seen.has(REP.DYN));
});

test('typed calls reuse contiguous argument registers without dropping a reachable fallback', () => {
	const source = `
		function pair(a: int, b: int) { return a + b; }
		function done(ok: boolean) { if (ok) return; }
		console.log(pair(1, 2));
		done(false);
	`;
	const typed = compileSource(source, { fileName: 'app.ts' });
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
});

test('earlier contiguous capture cells feed a closure without temporary moves', () => {
	const source = `
		let a = 1;
		let b = 2;
		let c = 3;
		function increment() { a++; b++; return a + b; }
		setTimeout(() => console.log(increment(), c), 50);
	`;
	const bytes = compileSource(source, { fileName: 'app.ts' });
	const first = instructionOffset(bytes, 0);
	const code = Array.from({ length: bytes.readUInt32LE(first - 4) }, (_, pc) => first + 8 * pc);
	const cells = code.filter(at => bytes[at] === OP.CELL).map(at => bytes[at + 1]);
	const closure = code.find(at => bytes[at] === OP.CLOSURE);
	assert.deepEqual(cells, [0, 1, 2]);
	assert.ok(closure !== undefined);
	assert.equal(bytes.readUInt32LE(closure + 4), 3 << 16);
	assert.ok(!code.some(at => bytes[at] === OP.MOVE));
});

test('UVM40 proves the successful string length result independently of the input tag', () => {
	const fn = { registers: 5, instructions: [
		[OP.VALUE_OP, 1, 64, 1 << 16], [OP.MOVE, 2, 1, 0],
		[OP.VALUE_OP, 3, 65, 2 << 16], [OP.GENERATOR_RESUME, 4, 0, 1 << 16],
	] };
	const { I32, DYN } = REP;
	const analyze = handlers => [...registerRepresentations(fn, [], 1, handlers, undefined, undefined, 40)];
	assert.deepEqual(analyze([]), [DYN, I32, I32, DYN, DYN]);
	assert.deepEqual(analyze([{ catchRegister: 1 }]), [DYN, DYN, DYN, DYN, DYN]);
});

test('loop facts propagate, mixed writes widen dependent values and unseeded cycles remain dynamic', () => {
	const fn = { registers: 6, instructions: [
		[OP.CONST, 0, 0, 0], [OP.MOVE, 1, 0, 0], [OP.ADD, 2, 1, 0], [OP.MOVE, 1, 2, 0],
		[OP.LT, 3, 1, 0], [OP.JUMP_FALSE, 3, 2, 0], [OP.MOVE, 4, 5, 0], [OP.MOVE, 5, 4, 0],
	] };
	const analyze = () => [...registerRepresentations(fn, [1, 'changed'], 0, [], undefined, undefined, 40)];
	const { NUMBER, BOOL, DYN } = REP;
	assert.deepEqual(analyze(), [NUMBER, NUMBER, NUMBER, BOOL, DYN, DYN]);
	fn.instructions.push([OP.CONST, 1, 1, 0]);
	assert.deepEqual(analyze(), [NUMBER, DYN, DYN, BOOL, DYN, DYN]);
});

test('implicit writes, primitive widths, booleans and string concatenation retain independent representations', () => {
	const fn = { registers: 10, instructions: [
		[OP.CONST, 0, 0, 0], [OP.CONST, 1, 0, 0], [OP.CONST, 2, 0, 0], [OP.CONST, 3, 0, 0],
		[OP.GENERATOR_YIELD, 2, 1, 3], [OP.CONST, 4, 0, 0], [OP.ADD, 5, 4, 4],
		[OP.CONST, 6, 1, 0], [OP.PRIMITIVE, 7, 6, (6 << 16) | (12 << 8) | 9],
		[OP.CONST, 8, 2, 0], [OP.CONST, 9, 3, 0],
	] };
	const reps = registerRepresentations(fn, ['A', { primitive: 9 }, null, undefined], 1, [{ catchRegister: 1 }], undefined, undefined, 40);
	const { DYN, STRING, F32, BOOL, NULL, UNDEFINED } = REP;
	assert.deepEqual([...reps], [DYN, DYN, DYN, DYN, STRING, STRING, F32, BOOL, NULL, UNDEFINED]);
});

test('UVM40 allocation separates incompatible results even when lifetimes are disjoint', () => {
	const fn = { id: 0, registers: 2, instructions: [
		[OP.GPIO_READ, 0, 0, 0], [OP.LOG, 0, 0, 0], [OP.DATE_NOW, 1, 0, 0], [OP.RETURN, 1, 0, 0],
	] };
	const slots = () => allocateFunction(fn, { constants: [], functions: [fn], packageVersion: 40 })?.registers ?? fn.registers;
	assert.equal(slots(), 2);
	fn.instructions[2][0] = OP.MONOTONIC_US;
	assert.equal(slots(), 2);
	fn.instructions[2][0] = OP.GPIO_READ;
	assert.equal(slots(), 1);
});

test('UVM40 preserves private scalar slots and retries with exact-width sharing under pressure', () => {
	function allocate(count) {
		const instructions = [];
		for (let i = 0; i < count; i++) {
			instructions.push([i % 2 ? OP.GPIO_READ : OP.DATE_NOW, i, 0, 0], [OP.LOG, i, 0, 0]);
		}
		instructions.push([OP.RETURN, count - 1, 0, 0]);
		const fn = { id: 0, registers: count, instructions };
		allocateRegisters({ packageVersion: 40, functions: [fn], constants: [], startup: 0 },
			{ enabled: true, report: false });
		return fn;
	}
	assert.equal(allocate(4).registers, 4);
	const compact = allocate(257);
	assert.equal(compact.registers, 2);
	const writes = compact.instructions.filter(([op]) => op === OP.GPIO_READ || op === OP.DATE_NOW);
	for (let i = 0; i < writes.length; i++) assert.equal(writes[i][1], i % 2);
});

test('UVM40 keeps opaque parameter reads until exact machine operands can prove the leaf', () => {
	function leaf(called, size = 5) {
		const fn = { id: 1, registers: size, instructions: [
			[OP.MOVE, 1, 0, 0],
			...Array.from({ length: size - 2 }, (_, i) => [OP.PRIMITIVE, i + 2, i + 1, (6 << 8) | 6]),
			[OP.RETURN, size - 1, 0, 0],
		] };
		const caller = { id: 0, registers: 2, instructions: [
			[OP.CONST, 0, 0, 0],
			...(called ? [[OP.CALL, 1, 1, 1 << 16], [OP.CALL, 0, 1, (1 << 16) | 1]] : []),
			[OP.RETURN, 0, 0, 0],
		] };
		allocateRegisters({ packageVersion: 40, startup: 0, functions: [caller, fn],
			callables: [{ fn: 1, arity: 1 }], constants: [{ primitive: 6, bits: '2' }] },
			{ enabled: true, report: false });
		assert.ok(!fn.instructions.some(([op]) => op === OP.UNBOX));
		return fn.instructions;
	}
	assert.equal(leaf(false)[0][0], OP.MOVE);
	const compact = leaf(true);
	assert.deepEqual(compact[0], [OP.PRIMITIVE, 1, 0, (6 << 8) | 6]);
	assert.equal(compact.length, 4);
	assert.equal(leaf(true, 128).length, 127);
	assert.equal(leaf(true, 129).length, 129);
});

test('UVM40 does not insert speculative argument checks into mixed arithmetic and concatenation', () => {
	const format = { id: 0, registers: 8, instructions: [
		[OP.CONST, 2, 0, 0], [OP.PRIMITIVE, 3, 0, (2 << 16) | (3 << 8) | 6], [OP.CONST, 4, 1, 0],
		[OP.ADD, 5, 4, 1], [OP.MOVE, 6, 5, 0], [OP.ADD, 7, 6, 1], [OP.RETURN, 7, 0, 0],
	] };
	allocateRegisters({ packageVersion: 40, functions: [format], callables: [{ fn: 0, arity: 2 }],
		constants: [{ primitive: 6, bits: '2' }, ':'] }, { enabled: true, report: false });
	assert.ok(!format.instructions.some(([op]) => op === OP.UNBOX));
	assert.equal(format.instructions.filter(([op]) => op === OP.ADD).length, 2);
});
