// SilicTS UVM40 emission and allocation tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';
import { OP, crc32 } from '../compiler/bytecode.mjs';
import { writes } from '../compiler/opcodes.mjs';
import { MACHINE_OP, scalarRep } from '../compiler/numeric-bytecode.mjs';
import { REP, registerRepresentations, stateRepresentations } from '../compiler/types.mjs';
import { heldLoads } from '../compiler/held-loads.mjs';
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

test('a state load has the representation of the initial value', () => {
	// The runtime rejects a store of another type, so the constant decides.
	const constants = [1.5, true, 'a', { primitive: 6, bits: 1n }, null, undefined];
	const expected = [REP.NUMBER, REP.BOOL, REP.STRING, REP.I32, REP.DYN, REP.DYN];
	const states = stateRepresentations({ states: constants.map((_, initial) => ({ initial })), constants });
	assert.deepEqual(states, expected);
	const fn = { instructions: constants.map((_, id) => [OP.LOAD_STATE, id, id, 0]), registers: constants.length };
	const analyze = (code, facts) => [...registerRepresentations({ ...fn, instructions: code }, constants, 0, [], undefined, undefined, 40, facts)];
	assert.deepEqual(analyze(fn.instructions, states), expected);
	assert.deepEqual(analyze(fn.instructions, undefined), expected.map(() => REP.DYN));
	assert.equal(analyze([...fn.instructions, [OP.LOAD_STATE, 0, 1, 0]], states)[0], REP.DYN);

	const bytes = compileSource(`import { state, render, View, Text, Button } from '@silicts/ui';
		import { createDisplay } from '@silicts/display';
		const display = createDisplay(); render(App, { display });
		function App() { const count = state(3); const on = state(true); return <View>
			<Text>{'Count ' + count.value}</Text><Button onClick={() => on.value = !on.value}>B</Button></View>; }`, { fileName: 'app.tsx' });
	const { functions, types } = packageSections(bytes);
	let code = functions + 2, table = types + 6, loads = [];
	for (let left = bytes.readUInt16LE(functions); left > 0; --left) {
		const registers = bytes.readUInt16LE(code + 2), count = bytes.readUInt32LE(code + 4);
		table += 2;
		for (let pc = 0; pc < count; ++pc) {
			const at = code + 8 + pc * 8;
			if (bytes[at] === OP.LOAD_STATE) loads.push(bytes.readUInt16LE(table + 2 * bytes[at + 1]));
		}
		table += 2 * registers;
		code += 8 + count * 8;
	}
	assert.deepEqual(loads, [REP.I32, REP.BOOL]);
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
	// Nothing changes c, so its value is computed in the third capture register.
	assert.deepEqual(cells, [0, 1]);
	assert.ok(code.some(at => bytes[at] === OP.CONST && bytes[at + 1] === 2));
	assert.ok(closure !== undefined);
	assert.equal(bytes.readUInt32LE(closure + 4), 3 << 16);
	assert.ok(!code.some(at => bytes[at] === OP.MOVE));
});

test('UVM40 proves the successful string length result independently of the input tag', () => {
	const fn = { registers: 5, instructions: [
		[OP.VALUE_OP, 1, 64, 1 << 16], [OP.MOVE, 2, 1, 0],
		[OP.VALUE_OP, 3, 65, 2 << 16], [OP.GENERATOR_RESUME, 4, 0, 1 << 16],
	] };
	// charAt returns a string for every input that does not trap.
	const { I32, STRING, DYN } = REP;
	const analyze = handlers => [...registerRepresentations(fn, [], 1, handlers, undefined, undefined, 40)];
	assert.deepEqual(analyze([]), [DYN, I32, I32, STRING, DYN]);
	assert.deepEqual(analyze([{ catchRegister: 1 }]), [DYN, DYN, DYN, STRING, DYN]);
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
	for (const count of [257, 300, 4000]) {
		const compact = allocate(count), kinds = new Map();
		// Only as many slots are joined as the limit requires.
		assert.equal(compact.registers, 256);
		for (const [op, slot] of compact.instructions) if (op === OP.GPIO_READ || op === OP.DATE_NOW) {
			assert.equal(kinds.get(slot) ?? op, op);
			kinds.set(slot, op);
		}
	}
});

test('register pressure joins straight-line scalars before those of a loop, and late loops before early ones', () => {
	const kinds = [REP.I32, REP.F32, REP.U32];
	// Each block reads one opaque value, checks it and adds a constant to it.
	// Blocks from `straight` on repeat until the reading is false.
	function allocate(blocks, straight) {
		const instructions = [[OP.CONST, 0, 0, 0], [OP.CONST, 1, 1, 0], [OP.CONST, 2, 2, 0]], sums = [];
		for (let i = 0; i < blocks; i++) {
			const base = 3 + i * 4, lane = i % 3, kind = kinds[lane] - REP.U8 + 1, head = instructions.length;
			instructions.push([OP.VALUE_OP, base, 160, 0], [OP.UNBOX, base + 1, base, kinds[lane]],
				[OP.MOVE, base + 2, base + 1, 0], [OP.LOG, base + 1, 0, 0],
				[OP.PRIMITIVE, base + 3, base + 2, (lane << 16 | MACHINE_OP.ADD << 8 | kind) >>> 0], [OP.LOG, base + 3, 0, 0]);
			sums.push([base + 3, instructions.length - 2]);
			if (i >= straight) instructions.push([OP.JUMP_FALSE, base, 0, head + 8], [OP.JUMP, 0, 0, head]);
		}
		instructions.push([OP.RETURN, 0, 0, 0]);
		const constants = kinds.map(kind => ({ primitive: kind - REP.U8 + 1, bits: '1' }));
		const fn = { id: 0, registers: 3 + blocks * 4, instructions: instructions.map(ins => [...ins]) };
		const plan = allocateFunction(fn, { packageVersion: 40, functions: [fn], constants }, {
			arity: new Map(), handlers: new Map(), kernel: [false], property: [false],
			machineReps: [registerRepresentations(fn, constants, 0, [], undefined, undefined, 40)],
		});
		const reps = registerRepresentations(plan, constants, 0, [], undefined, undefined, 40);
		const slots = sums.map(([, pc]) => plan.instructions[pc][1]), uses = new Map();
		slots.forEach((slot, i) => assert.equal(reps[slot], kinds[i % 3], 'one kind in each slot'));
		for (const [op, slot] of plan.instructions) if (op !== OP.JUMP && op !== OP.LOG && op !== OP.JUMP_FALSE) uses.set(slot, (uses.get(slot) ?? 0) + 1);
		return { registers: plan.registers, own: slots.map(slot => uses.get(slot) === 1) };
	}
	// No pressure: every sum keeps the range of its own definition.
	const free = allocate(60, 0);
	assert.ok(free.registers <= 256 && free.own.every(Boolean));
	// 60 loops still fit when the 60 straight blocks before them join.
	const mixed = allocate(120, 60);
	assert.ok(mixed.registers <= 256);
	assert.ok(mixed.own.slice(60).every(Boolean), 'loops keep their slots');
	assert.ok(!mixed.own.slice(0, 60).every(Boolean));
	// Loops alone: a prefix keeps its slots and only the rest joins.
	const loops = allocate(150, 0), kept = loops.own.indexOf(false);
	assert.ok(loops.registers <= 256);
	assert.ok(kept > 60, 'kept ' + kept);
	assert.ok(loops.own.slice(kept + 3).every(own => !own));
	assert.ok(allocate(2000, 0).registers <= 256);
});

test('register pressure never joins live values or a scalar that only a signature proves', () => {
	const compiler = (fn, more) => ({ packageVersion: 40, functions: [fn, ...more], startup: 0,
		constants: ['f', { primitive: 6, bits: '1' }], callables: more.map(({ id }) => ({ fn: id, arity: 0 })) });
	const leaf = { id: 1, name: 0, registers: 1, instructions: [[OP.CONST, 0, 1, 0], [OP.LOG, 0, 0, 0], [OP.RETURN, 0, 0, 0]] };
	// Results whose kind comes from the callee may be known one proof round
	// later than local ones, so the two never share a slot.
	const calls = [];
	for (let i = 0; i < 280; i++) calls.push([i % 2 ? OP.CALL : OP.CONST, i, 1, 0], [OP.LOG, i, 0, 0]);
	const fn = { id: 0, name: 0, registers: 281, instructions: [...calls, [OP.CONST, 280, 1, 0], [OP.RETURN, 280, 0, 0]] };
	allocateRegisters(compiler(fn, [leaf]), { enabled: true, report: false });
	const results = new Set(), locals = new Set();
	for (const [op, slot] of fn.instructions) if (op === OP.CALL) results.add(slot); else if (op === OP.CONST) locals.add(slot);
	assert.ok(fn.registers <= 256 && results.size < 140 && locals.size < 141);
	for (const slot of results) assert.ok(!locals.has(slot), 'slot ' + slot);
	// A result without a reader joins its like, not the slot of a used value.
	const mixed = [];
	for (let i = 0; i < 300; i++) mixed.push([OP.CONST, i, 1, 0], ...(i % 2 ? [] : [[OP.LOG, i, 0, 0]]));
	mixed.push([OP.RETURN, 0, 0, 0]);
	const unread = { id: 0, name: 0, registers: 300, instructions: mixed };
	allocateRegisters(compiler(unread, []), { enabled: true, report: false });
	const seen = new Set(mixed.filter(([op]) => op === OP.LOG).map(([, slot]) => slot));
	assert.ok(unread.registers <= 256 && seen.size > 1);
	let writes = 0;
	for (const [op, slot] of unread.instructions) if (op === OP.CONST) writes += seen.has(slot) ? 1 : 0;
	assert.equal(writes, 150);
	// 257 values that all stay live cannot be rescued.
	const live = [];
	for (let i = 0; i < 257; i++) live.push([OP.CONST, i, 1, 0]);
	for (let i = 0; i < 257; i++) live.push([OP.LOG, i, 0, 0]);
	live.push([OP.RETURN, 0, 0, 0]);
	const wide = { ...compiler({ id: 0, name: 0, registers: 257, instructions: live }, []),
		fail(node, message) { throw new Error(message); } };
	assert.throws(() => allocateRegisters(wide, { enabled: true, report: false }), /'f' needs 257 registers/);
});

test('UVM40 checks an opaque parameter once until exact machine operands can prove the leaf', () => {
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
		assert.equal(fn.instructions.filter(([op]) => op === OP.UNBOX).length, called ? 0 : 1);
		return fn.instructions;
	}
	assert.deepEqual(leaf(false)[0], [OP.UNBOX, 1, 0, scalarRep(6)]);
	const compact = leaf(true);
	assert.deepEqual(compact[0], [OP.PRIMITIVE, 1, 0, (6 << 8) | 6]);
	assert.equal(compact.length, 4);
	assert.equal(leaf(true, 128).length, 127);
	assert.equal(leaf(true, 129).length, 129);
});

test('UVM40 checks a machine operand but not the operands of mixed arithmetic and concatenation', () => {
	const format = { id: 0, registers: 8, instructions: [
		[OP.CONST, 2, 0, 0], [OP.PRIMITIVE, 3, 0, (2 << 16) | (3 << 8) | 6], [OP.CONST, 4, 1, 0],
		[OP.ADD, 5, 4, 1], [OP.MOVE, 6, 5, 0], [OP.ADD, 7, 6, 1], [OP.RETURN, 7, 0, 0],
	] };
	allocateRegisters({ packageVersion: 40, functions: [format], callables: [{ fn: 0, arity: 2 }],
		constants: [{ primitive: 6, bits: '2' }, ':'] }, { enabled: true, report: false });
	assert.deepEqual(format.instructions.filter(([op]) => op === OP.UNBOX).map(([, , source, rep]) => [source, rep]), [[0, scalarRep(6)]]);
	assert.equal(format.instructions.filter(([op]) => op === OP.ADD).length, 2);
});

test('repeated loads of references keep registers of their own in a loop', () => {
	const field = (kind, key) => 1 << 24 | kind << 16 | key, reference = 13;
	const loop = start => [
		[OP.CELL_GET, 10, 0, 0], [OP.MOVE, 11, 1, 0], [OP.CELL_GET, 12, 11, 0],
		// The same variable once more, then two fields.
		[OP.CELL_GET, 13, 1, 0], [OP.FIELD_GET, 14, 2, field(reference, 7)], [OP.FIELD_GET, 15, 2, field(6, 8)],
		// Elements with a constant index and with one that the loop changes.
		[OP.CONST, 16, 3, 0], [OP.SEQ_GET, 17, 2, 16], [OP.SEQ_GET, 18, 2, 4], [OP.ADD, 4, 4, 5],
		// A load through a loaded record, and one of a text.
		[OP.FIELD_GET, 19, 14, field(reference, 9)], [OP.CELL_GET, 20, 3, 0],
		[OP.JUMP_FALSE, 6, 0, start + 14], [OP.JUMP, 0, 0, start],
	];
	const later = loop(14).map(([op, a, b, c]) => [op, a >= 10 ? a + 20 : a, b >= 10 && op !== OP.CONST ? b + 20 : b, op === OP.SEQ_GET && c >= 10 ? c + 20 : c]);
	const code = [...loop(0), ...later, [OP.RETURN, 10, 0, 0]], reps = Array(41).fill(REP.DYN);
	reps[20] = reps[40] = REP.STRING;
	const numbers = [[10, 0], [12, 1], [13, 2], [14, 3], [17, 4], [19, 5]];
	// Both loops load the same places, except for the field of another record.
	assert.deepEqual([...heldLoads(code, 41, reps)], [...numbers, ...numbers.map(([register, number]) => [register + 20, number === 5 ? 6 : number])]);
	assert.equal(heldLoads(loop(0).slice(0, -2), 41, reps).size, 0);
	// In a compiled function nothing else writes the registers of these loads.
	const bytes = compileSource(`function run(k: i32): i32 {
		let a = new Int32Array(16), b = new Int32Array(16), sum: i32 = 0;
		const swap = (): void => { const t = a; a = b; b = t; };
		for (let j: i32 = 0; j < 4; j++) { for (let i: i32 = 0; i < k; i++) { a[i & 15] = i + sum; sum += b[i & 7]; } swap(); }
		return sum;
	}
	console.log(run(50));`, { fileName: 'app.ts' });
	let offset = packageSections(bytes).functions, found = 0;
	const count = bytes.readUInt16LE(offset);
	offset += 2;
	for (let id = 0; id < count; id++) {
		const length = bytes.readUInt32LE(offset + 4), instructions = [];
		offset += 8;
		for (let pc = 0; pc < length; pc++, offset += 8)
			instructions.push([bytes[offset], bytes[offset + 1], bytes.readUInt16LE(offset + 2), bytes.readUInt32LE(offset + 4)]);
		const loads = instructions.filter(([op]) => op === OP.CELL_GET);
		if (!instructions.some(([op, , , target], pc) => op === OP.JUMP && target <= pc) || loads.length < 2) continue;
		found++;
		for (const load of loads) assert.deepEqual(instructions.filter(instruction => writes(instruction).includes(load[1])
			&& (instruction[0] !== load[0] || instruction[2] !== load[2])), []);
	}
	assert.equal(found, 1);
});
