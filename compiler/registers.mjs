// SilicTS register allocation. Project license not yet selected.
//
// Code generation gives every value a fresh virtual register. This pass runs
// after a function is complete and renames those registers, as a native
// compiler assigns machine registers after optimization: liveness gives each
// value an interval, and values whose intervals do not overlap share a
// register. Typed packages require matching representations for every shared
// slot. Instructions are never added, removed or reordered, so program
// counters, handler ranges and source maps are unchanged.
//
// Only disjoint values of the same representation may share registers.
// Scalar analyses (native kinds, unsigned ranges, nonzero
// divisors, dead-temporary pruning) summarize each register over the whole
// function, so a shared register must not join the facts of two different
// values. Every other value keeps a register of its own and is only
// renumbered, which those analyses cannot observe. Parameter and read guards
// come from per-value use requirements (aot/src/values.rs): values whose live
// ranges do not overlap stay separate there, so the requirement classes below
// are a conservative superset rather than a correctness condition. Set
// SILICTS_REGISTER_ALLOCATION=0 to emit virtual registers unchanged, or
// SILICTS_REGISTER_REPORT=1 to print each function's register counts.

import { CALL_DISCARD, OP, writes, writesA } from './opcodes.mjs';
import { KNOWN, WINDOWS, awaitedOnce, catchable, reads, rename, window } from './operands.mjs';
import { discardableResult, indirectEntries, markBoundaries, markBoxes, promisedResults, registerRepresentations, programTypes, stateRepresentations, REP } from './types.mjs';
import { MACHINE_OP, MACHINE_PACKAGE_VERSION, RECORD_REP, checkMachineOperands, unaryMachineOp } from './numeric-bytecode.mjs';
import { heldLoads } from './held-loads.mjs';
import { fieldWriters, holdLoopFields } from './loop-fields.mjs';
import { insertPolls } from './polls.mjs';
import { fuseStringJoins, joinNumbers, keepsTypes, sharedTypes } from './string-joins.mjs';
import { foldRecordCopies, forwardOperands } from './scalar-copies.mjs';
import { aimResults } from './aimed-results.mjs';
import { argumentSources, checkCopies, shareArgumentWindows } from './collection-keys.mjs';
import { cellView } from './cells.mjs';
import { checkOperands, checkResults } from './checked-operands.mjs';
import { provenTypes } from './absent-operands.mjs';
import { dropUnreadStarts } from './unread-starts.mjs';
import { aimsKey, callbacksKey, cleanupKey, expansionKey, fieldsKey, followedClasses, functionKey, literalKey, loadsKey, passKey, recordsInRegisters, resultsKey, windowsOfClasses } from './crowded-records.mjs';
import { scalarRoles } from './scalar-roles.mjs';

export const MAX_REGISTERS = 256;
export const MAX_VIRTUAL_REGISTERS = 65535;
// Match MAX_SCALAR_KERNEL_INSTRUCTIONS in runtime/src/aot.rs.
const KERNEL_INSTRUCTIONS = 128;

const DIRECT_CALLS = new Set([OP.CALL, OP.ASYNC_CALL, OP.GENERATOR_CALL]);
// The field kind of FIELD_GET for a slot that holds any managed value.
const TRACED_FIELD = 13;
// The sharing classes of `managedArguments` and `storeSinks`, of results without
// a reader and of values in the copy of a `finally` block for an error. Each
// needs a number of its own: `shareArgumentWindows` takes 64 to 191, and the
// other classes of `allocateFunction` are below 56.
const ARGUMENTS = 255, SINK = 254, AWAITED = 253, UNREAD = 63, ERRORS = 62;
// The first of the 16 classes for `scalarRoles` and of those for `heldLoads`.
const ROLES = 32, HELD = 48;
// Results the AOT always types as dynamic (`_ => Kind::Dynamic` in infer) and
// ranges as unknown. CONST, MOVE, arithmetic, PRIMITIVE, CALL and indexed
// buffer reads depend on their operands or callee and are handled separately.
const OPAQUE = new Set([1, 17, 20, 21, 23, 24, 25, 26, 29, 30, 31, 32, 34, 35, 36, 37, 38,
	40, 41, 42, 43, 44, 45, 46, 48, 49, 50, 51, 52, 53, 55, 56, 57, 58, 59, 61, 63, 64, OP.STRUCT_NEW, OP.SEQ_AT]);
const guardedIndexRead = (op, b) => op === OP.SEQ_GET || (op === OP.VALUE_OP && b === 1) || (op === OP.BUFFER_OP && (b === 3 || b === 7 || b === 26 || b === 36 || (b >= 38 && b <= 46)));
// The native proof accepts only forward edges. A conditional body can
// return early, so its bounds must include calls after its first return.
// Number(value) and bitwise operations can stay native when their
// argument windows carry verified scalars. Mirror the AOT over-approximation.
const scalarWindow = (op, selector) => op === OP.VALUE_OP && (selector === 35 || selector >= 37 && selector <= 43);
const KERNEL_OPERATIONS = new Set([0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 33, 60, OP.UNWRAP, OP.TAG_TEST, OP.BOX, OP.UNBOX, OP.RETURN]);
function kernelEnd(code, typed) {
	const first = code.findIndex(([op]) => op === OP.RETURN);
	if (first < 0 || first >= KERNEL_INSTRUCTIONS) return -1;
	if (typed && code.slice(0, first).some(([op]) => op === OP.JUMP || op === OP.JUMP_FALSE))
		return code.findLastIndex(([op]) => op === OP.RETURN);
	return first;
}

const typedVersion = version => version === MACHINE_PACKAGE_VERSION;
const numeric = rep => rep === REP.NUMBER || rep >= REP.U8 && rep <= REP.F32;
class Bits {
	constructor(size) { this.words = new Uint32Array((size + 31) >>> 5); }
	static from(other) { const bits = new Bits(0); bits.words = other.words.slice(); return bits; }
	has(index) { return (this.words[index >>> 5] & (1 << (index & 31))) !== 0; }
	add(index) { this.words[index >>> 5] |= 1 << (index & 31); }
	delete(index) { this.words[index >>> 5] &= ~(1 << (index & 31)); }
	union(other) { for (let i = 0; i < this.words.length; i++) this.words[i] |= other.words[i]; }
	equals(other) { for (let i = 0; i < this.words.length; i++) if (this.words[i] !== other.words[i]) return false; return true; }
	forEach(callback) {
		for (let i = 0; i < this.words.length; i++) {
			let word = this.words[i];
			while (word) {
				const bit = 31 - Math.clz32(word & -word);
				callback((i << 5) + bit);
				word &= word - 1;
			}
		}
	}
}

/** The innermost handler covering each pc (handlers are disjoint or properly nested). */
function handlerTable(handlers, count) {
	const at = new Array(count).fill(undefined);
	const order = [...handlers].sort((left, right) => left.start - right.start || right.end - left.end);
	for (const handler of order) for (let pc = handler.start; pc < Math.min(handler.end, count); pc++) at[pc] = handler;
	return at;
}

/**
 * The value interval [start, end] of each virtual register: every pc where it
 * is read, written or live on entry. Disjoint intervals never hold a value at
 * the same point, so their registers can be shared.
 */
function intervals(code, registers, handlerAt) {
	const count = code.length;
	const leader = new Uint8Array(count + 1);
	leader[0] = 1;
	for (let pc = 0; pc < count; pc++) {
		const [opcode, , , c] = code[pc];
		if (opcode === 14 || opcode === 15) leader[c] = 1;
		if (opcode === 14 || opcode === 15 || opcode === 16 || opcode === 27 || opcode === OP.PANIC || (catchable(code[pc]) && handlerAt[pc])) leader[pc + 1] = 1;
	}
	for (const handler of new Set(handlerAt)) if (handler) leader[handler.catchPC] = 1;
	const starts = [];
	for (let pc = 0; pc < count; pc++) if (leader[pc]) starts.push(pc);
	const blockOf = new Int32Array(count);
	const blocks = starts.map((start, id) => {
		const end = (starts[id + 1] ?? count) - 1;
		for (let pc = start; pc <= end; pc++) blockOf[pc] = id;
		return { start, end };
	});
	for (const block of blocks) {
		const last = block.end, [opcode, , , c] = code[last];
		const normal = opcode === 14 ? [c] : opcode === 15 ? [c, last + 1] : opcode === 16 || opcode === 27 || opcode === OP.PANIC ? [] : [last + 1];
		block.successors = normal.filter(pc => pc < count).map(pc => blockOf[pc]);
		const handler = (opcode === 27 || catchable(code[last])) ? handlerAt[last] : undefined;
		block.handler = handler && { block: blockOf[handler.catchPC], register: handler.catchRegister };
		block.liveIn = new Bits(registers);
	}
	// Backward dataflow over blocks. An exceptional edge leaves before the
	// throwing instruction writes its destination; it defines only the catch
	// register, so the rest of the handler's live set is live into that instruction.
	const transfer = (block, visit) => {
		const live = new Bits(registers);
		for (const successor of block.successors) live.union(blocks[successor].liveIn);
		for (let pc = block.end; pc >= block.start; pc--) {
			const instruction = code[pc];
			for (const register of writes(instruction)) live.delete(register);
			if (pc === block.end && block.handler) {
				const exceptional = Bits.from(blocks[block.handler.block].liveIn);
				exceptional.delete(block.handler.register);
				live.union(exceptional);
			}
			for (const register of reads(instruction)) live.add(register);
			visit?.(pc, live, instruction);
		}
		return live;
	};
	for (let changed = true; changed;) {
		changed = false;
		for (let id = blocks.length - 1; id >= 0; id--) {
			const liveIn = transfer(blocks[id]);
			if (!liveIn.equals(blocks[id].liveIn)) { blocks[id].liveIn = liveIn; changed = true; }
		}
	}
	const first = new Int32Array(registers).fill(-1), last = new Int32Array(registers).fill(-1);
	const touch = (register, pc) => {
		if (first[register] < 0 || pc < first[register]) first[register] = pc;
		if (pc > last[register]) last[register] = pc;
	};
	for (const block of blocks) transfer(block, (pc, live, instruction) => {
		live.forEach(register => touch(register, pc));
		for (const register of writes(instruction)) touch(register, pc);
	});
	return { first, last };
}

/**
 * How many registers of the code hold a value at the same time, and how many
 * slots the allocation needs at least. Values of different types never share a
 * slot, so each type needs as many as it has values at one time.
 */
export function registerPeak(code, registers, handlers, types) {
	const { first, last } = intervals(code, registers, handlerTable(handlers, code.length));
	const changes = new Map(), all = new Int32Array(code.length + 1);
	for (let register = 0; register < registers; register++) {
		if (first[register] < 0) continue;
		const type = types[register];
		if (!changes.has(type)) changes.set(type, new Int32Array(code.length + 1));
		for (const change of [all, changes.get(type)]) { change[first[register]]++; change[last[register] + 1]--; }
	}
	const most = change => {
		let peak = 0, held = 0;
		for (const step of change) peak = Math.max(peak, held += step);
		return peak;
	};
	return { values: most(all), slots: [...changes.values()].reduce((sum, change) => sum + most(change), 0) };
}

// A loop with another operation never has a fast form.
const NUMERIC = new Set([OP.CONST, OP.MOVE, OP.ADD, OP.SUB, OP.MUL, OP.DIV, OP.MOD, OP.EQ, OP.LT, OP.LE, OP.NOT, OP.NEG, OP.JUMP, OP.JUMP_FALSE,
	OP.RETURN, OP.PRIMITIVE, OP.POLL, OP.TAG_TEST, OP.BOX, OP.UNBOX]);
const ELEMENTS = new Set([OP.BUFFER_GET, OP.BUFFER_OP, OP.SEQ_GET, OP.SEQ_SET, OP.SEQ_AT]);
const MEMORY = new Set([...ELEMENTS, OP.VALUE_OP, OP.BUFFER_LENGTH, OP.SEQ_OP, OP.FIELD_GET, OP.FIELD_SET, OP.CELL_GET, OP.CELL_SET,
	OP.LOAD_STATE, OP.STORE_STATE, OP.UNWRAP, OP.THROW, OP.PANIC]);
/** The steps of a `for-of` over a Map, a Set or a list of rows. */
const isStep = ([op, , selector]) => op === OP.VALUE_OP && selector >= 214 && selector <= 217;

/** The registers of the innermost loops that can have a fast form: loops over elements, and those that only calculate. More than `depth` loops contain their code. */
export function loopRegisters(code, registers, depth = 0) {
	const ends = new Map(), used = new Uint8Array(registers);
	for (const [pc, [op, , , target]] of code.entries()) if ((op === OP.JUMP || op === OP.JUMP_FALSE) && target <= pc) ends.set(target, pc + 1);
	const loops = [...ends];
	for (const [start, end] of loops) {
		if (loops.some(([from, to]) => from > start && to <= end)) continue;
		if (loops.filter(([from, to]) => from <= start && to >= end).length <= depth) continue;
		const body = code.slice(start, end), isNumeric = body.every(([op]) => NUMERIC.has(op));
		if (!isNumeric && !(body.every(([op]) => NUMERIC.has(op) || MEMORY.has(op)) && body.some(instruction => ELEMENTS.has(instruction[0]) || isStep(instruction)))) continue;
		for (const instruction of body) for (const list of [reads(instruction), writes(instruction)]) for (const register of list) used[register] = 1;
	}
	return used;
}

function information(compiler) {
	const arity = new Map();
	for (const callable of compiler.callables ?? []) arity.set(callable.fn, Math.max(arity.get(callable.fn) ?? 0, callable.arity));
	const handlers = new Map();
	for (const handler of compiler.handlers ?? []) {
		if (!handlers.has(handler.function)) handlers.set(handler.function, []);
		handlers.get(handler.function).push(handler);
	}
	// An over-approximation of the AOT's scalar kernels (prove_kernel) and
	// generated property helpers (property::recognize): a call to one of these
	// may produce a native result, so it is never treated as dynamic.
	// A kernel's prefix holds only scalar constants (pure in aot/src/scalar.rs)
	// and calls to other kernels, so iterate to the greatest fixed point.
	const prefixes = compiler.functions.map(fn => {
		const code = fn.instructions, typed = typedVersion(compiler.packageVersion), ret = kernelEnd(code, typed);
		const shape = !fn.async && !fn.generator && !fn.captureCount && !fn.receivesThis && (fn.restIndex ?? 255) === 255 &&
			!handlers.has(fn.id) && ret >= 0 && ret < KERNEL_INSTRUCTIONS &&
			code.slice(0, ret).every(([opcode, , b, target], pc) =>
				typed && (opcode === OP.JUMP || opcode === OP.JUMP_FALSE) ? target > pc && target <= ret :
				scalarWindow(opcode, b) || KERNEL_OPERATIONS.has(opcode) && (opcode !== 0 || scalarConstant(compiler.constants[b])));
		return shape ? code.slice(0, ret) : undefined;
	});
	const kernel = prefixes.map(Boolean);
	for (let changed = true; changed;) {
		changed = false;
		prefixes.forEach((prefix, id) => {
			if (kernel[id] && prefix.some(([opcode, , b]) => opcode === 33 && !kernel[b])) { kernel[id] = false; changed = true; }
		});
	}
	const property = compiler.functions.map(fn => (fn.instructions.length === 13 || fn.instructions.length === 15) && [2, 3].includes(arity.get(fn.id)));
	return { arity, handlers, kernel, property, states: stateRepresentations(compiler) };
}

/**
 * The functions that the AOT calls without a frame. Their arguments are all
 * scalars with an entry check, because a copy of a managed value has the same
 * shape as one of a number.
 */
export function scalarBodies(compiler) {
	const { arity, kernel } = information(compiler);
	return compiler.functions.map((fn, id) => kernel[id] && (fn.scalarInputs?.length ?? 0) === (arity.get(id) ?? 0));
}

/** A constant the AOT types as Number, Bool or a native primitive (constant_kind). */
const scalarConstant = value => typeof value === 'number' || typeof value === 'boolean' ||
	(value !== null && typeof value === 'object' && Number.isInteger(value.primitive) && typeof value.bits === 'string');

/**
 * Registers that may have a use requirement (`requirements` in
 * aot/src/scalar.rs, a subset of these): an operand of arithmetic, comparison,
 * NOT, a branch, a PRIMITIVE operation or a possible kernel call, or the source
 * of a MOVE whose destination has one. A checked copy (`checkCopies`) replaces
 * such a MOVE and keeps its rule, or the read it checks could share a slot with
 * a managed value and lose its native form. A register without a requirement
 * keeps an empty one however many such values share it.
 */
function requiredRegisters(code, registers, kernel) {
	const required = new Uint8Array(registers);
	for (const [opcode, a, b, c] of code) {
		if (opcode >= 4 && opcode <= 11) { required[b] = 1; required[c] = 1; }
		else if (opcode === 12 || opcode === 13) required[b] = 1;
		else if (opcode === 15) required[a] = 1;
		else if (opcode === 60) { required[b] = 1; if (!unaryMachineOp((c >>> 8) & 255)) required[c >>> 16] = 1; }
		else if (opcode === 33 && kernel[b] || scalarWindow(opcode, b)) { const args = window(c); if (args) for (let i = 0; i < args.count; i++) required[args.base + i] = 1; }
	}
	for (let changed = true; changed;) {
		changed = false;
		for (const [opcode, a, b] of code) if ((opcode === 3 || opcode === OP.UNBOX) && required[a] && !required[b]) { required[b] = 1; changed = true; }
	}
	return required;
}

/**
 * PCs of the `parameter === undefined` tests of default-parameter prologues
 * (`defaultValue` in compiler/library.mjs) with a scalar literal initializer:
 *
 *   MOVE r,p; CONST u,undefined; EQ m,p,u; JUMP_FALSE m -> +6; CONST d,literal; MOVE r,d
 *
 * for a parameter p. The AOT (`default_parameters` in aot/src/scalar.rs, which
 * recognizes a subset of these) types m from p alone, since its parameter guard
 * also accepts undefined.
 */
function defaultTests(code, arity, constants) {
	const tests = new Set();
	for (let pc = 0; pc + 5 < code.length; pc++) {
		const [move, binding, parameter] = code[pc], [load, undefinedRegister, undefinedConstant] = code[pc + 1];
		const [equal, missing, compared, against] = code[pc + 2], [branch, condition, , target] = code[pc + 3];
		const [literal, fallback, value] = code[pc + 4], [copy, destination, source] = code[pc + 5];
		if (move === 3 && parameter < arity && load === 0 && undefinedConstant < constants.length && constants[undefinedConstant] === undefined &&
			equal === 9 && compared === parameter && against === undefinedRegister && branch === 15 && condition === missing && target === pc + 6 &&
			literal === 0 && scalarConstant(constants[value]) && copy === 3 && destination === binding && source === fallback) tests.add(pc + 2);
	}
	return tests;
}

/**
 * Registers whose every summary in the AOT is fixed regardless of sharing:
 * one definition is always dynamic with an unknown range, so the register's
 * kind is Dynamic and its range Unknown however many values it holds. A
 * property read or indexed buffer read is typed from its uses, so it is
 * dynamic only while its register has no use requirement. The read of a traced
 * record field is dynamic as well, but its slot stays private except as an
 * argument (`managedArguments`), so it counts only with `fields`.
 */
function opaqueRegisters(code, registers, constants, info, required, arity, fields = false) {
	const opaque = new Uint8Array(registers);
	const tests = defaultTests(code, arity, constants);
	for (let changed = true; changed;) {
		changed = false;
		for (const [pc, instruction] of code.entries()) {
			const [opcode, a, b, c] = instruction;
			let result;
			if (opcode === 0) result = !scalarConstant(constants[b]);
			else if (opcode === 3 || opcode === 12 || opcode === 13 || tests.has(pc)) result = opaque[b] === 1;
			else if (opcode >= 4 && opcode <= 11) result = opaque[b] === 1 || opaque[c] === 1;
			else if (opcode === 33) result = !info.kernel[b] && (!info.property[b] || !required[a]);
			else if (guardedIndexRead(opcode, b)) result = !required[a];
			else if (opcode === OP.BUFFER_OP) result = true;
			else if (opcode === OP.FIELD_GET) result = fields && c >>> 16 === TRACED_FIELD;
			else if (scalarWindow(opcode, b)) {
				// Keep a possible Number result out of unrelated managed slots.
				// Number and bitwise NOT use one operand. Binary ops use two.
				const first = c & 0xffff;
				result = opaque[first] === 1 || (c >>> 16) === 2 && opaque[first + 1] === 1;
			}
			else result = OPAQUE.has(opcode);
			if (!result) continue;
			for (const register of writes(instruction)) if (!opaque[register]) { opaque[register] = 1; changed = true; }
		}
	}
	return opaque;
}

/**
 * Outgoing arguments of direct calls that can only hold managed values. The
 * call is their sole use and the AOT always types them as dynamic, so no fact
 * depends on which call sites share the slot. A window reserves all its slots
 * together: one private member would keep every call site's window apart.
 */
function managedArguments(code, registers, reps, constants, info, required, arity) {
	const passed = new Uint8Array(registers), other = new Uint8Array(registers);
	for (const instruction of code) {
		const used = DIRECT_CALLS.has(instruction[0]) ? passed : other;
		for (const register of reads(instruction)) used[register] = 1;
	}
	const dynamic = opaqueRegisters(code, registers, constants, info, required, arity, true);
	return passed.map((used, register) => {
		const rep = reps[register];
		if (!used || other[register] || required[register] || numeric(rep) || rep === REP.BOOL) return 0;
		return dynamic[register] || rep === REP.STRING || rep === REP.NULL || rep === REP.UNDEFINED || rep >= RECORD_REP ? 1 : 0;
	});
}

/**
 * Registers whose requirements reach a register the AOT types from its uses: a
 * parameter, a property read or an indexed buffer read. Requirements flow from
 * a MOVE's destination to its source, so such a register may share only with
 * registers that keep its requirement empty.
 */
function guardedRegisters(code, registers, arity, info) {
	const guarded = new Uint8Array(registers);
	for (let register = 0; register < Math.min(arity, registers); register++) guarded[register] = 1;
	for (const [opcode, a, b] of code) if (guardedIndexRead(opcode, b) || (opcode === 33 && info.property[b])) guarded[a] = 1;
	for (let changed = true; changed;) {
		changed = false;
		for (const [opcode, a, b] of code) if (opcode === 3 && guarded[b] && !guarded[a]) { guarded[a] = 1; changed = true; }
	}
	return guarded;
}

/** Results of element stores that no instruction reads or otherwise writes. */
function storeSinks(code) {
	const store = ([op, , b]) => op === OP.BUFFER_OP && (b === 27 || b === 37 || b >= 47 && b <= 55 || b === 57);
	const sinks = new Set(), blocked = new Set();
	for (const ins of code) {
		if (store(ins)) sinks.add(ins[1]);
		else for (const register of writes(ins)) blocked.add(register);
		for (const register of reads(ins)) blocked.add(register);
	}
	for (const register of blocked) sinks.delete(register);
	return sinks;
}

/**
 * Loop depth of the deepest access to each register. The operands of an
 * iterator count as accesses in the loop that it opens.
 */
function accessDepths(code, registers) {
	const ends = new Map(), change = new Int32Array(code.length + 1), depths = new Uint16Array(registers);
	for (const [pc, [op, , , target]] of code.entries())
		if ((op === OP.JUMP || op === OP.JUMP_FALSE) && target <= pc) ends.set(target, pc);
	for (const [start, end] of ends) { change[start]++; change[end + 1]--; }
	for (let pc = 0, depth = 0; pc < code.length; pc++) {
		depth += change[pc];
		const opens = code[pc][0] === OP.VALUE_OP && code[pc][2] === 173 ? 1 : 0;
		for (const list of [reads(code[pc]), writes(code[pc])])
			for (const register of list) depths[register] = Math.max(depths[register], depth + opens);
	}
	return depths;
}

/**
 * Allocate one function. Returns the physical register count and the renamed
 * instructions and handler registers, or undefined to keep the virtual layout.
 * A count above the limit is the smallest one found. `proves` tells whether
 * the program still has a proof with a result.
 */
export function allocateFunction(fn, compiler, info = information(compiler), proves = undefined) {
	const code = fn.instructions, registers = fn.registers;
	if (fn.fixedRegisters || registers <= 1 || !code.every(([opcode]) => KNOWN.has(opcode))) return;
	const handlers = info.handlers.get(fn.id) ?? [];
	const arity = info.arity.get(fn.id) ?? 0;
	const reps = info.machineReps?.[fn.id] ?? (typedVersion(compiler.packageVersion)
		? registerRepresentations(fn, compiler.constants, arity, handlers, undefined, undefined, compiler.packageVersion, info.states) : undefined);
	// Registers that share a slot must also reach their type in the same proof
	// round. Then the slot has that type in every round too, and the final
	// verification derives exactly the signatures this function was built for.
	const settled = info.settled?.[fn.id];
	// A slot can hold the cells of several captured variables only if those
	// have one type, reached in one round. Any other value in the slot of a
	// cell would end the proof of its variable (`capturedCells`).
	const cells = info.cells?.of[fn.id];
	// The same holds for Promises whose await has a known type.
	const promises = info.promises?.[fn.id];
	const cellOf = register => {
		const cell = cells?.[register] ?? -1;
		return cell < 0 || info.cells.kinds[cell] === REP.DYN ? -1 : info.cells.kinds[cell] << 8 | info.cells.settled[cell];
	};
	const handlerAt = handlerTable(handlers, code.length);
	const { first, last } = intervals(code, registers, handlerAt);
	const required = requiredRegisters(code, registers, info.kernel);
	const opaque = opaqueRegisters(code, registers, compiler.constants, info, required, arity);
	const guarded = guardedRegisters(code, registers, arity, info);
	// Two sharing classes, like a native compiler's register classes: dynamic
	// values without a use requirement (1), and dynamic values with one whose
	// requirement reaches no use-typed register (2).
	const shared = new Uint8Array(registers);
	for (let register = 0; register < registers; register++)
		shared[register] = !opaque[register] ? 0 : !required[register] ? 1 : guarded[register] ? 0 : 2;
	// The classes to fall back to when the function exceeds the register
	// limit. They also join scalars of one kind, which only costs the range
	// facts of each, and copies of parameters without a use requirement. A
	// result that nothing reads, like the length after a push, stays apart: in
	// the slot of a used value it would look like a native read.
	const joined = shared.slice(), read = new Uint8Array(registers);
	const isScalar = rep => numeric(rep) || rep === REP.BOOL;
	if (reps) {
		for (const instruction of code) for (const register of reads(instruction)) read[register] = 1;
		for (let register = 0; register < registers; register++)
			if (isScalar(reps[register]) || !required[register]) joined[register] = read[register] ? 1 : UNREAD;
	}
	// A verified clock sample can stay native, unless a disjoint cell read
	// or other opaque owner reuses its register. Group samples only in
	// functions with a loop. This is a placement preference. The AOT still
	// resolves the linked clock identity and checks every definition.
	if (reps && code.some(([op, , , target], pc) => op === OP.JUMP && target <= pc)) {
		const clock = compiler.nativeImports?.findIndex(b => b.name === 'uvm.clock.microseconds' && b.version === 1);
		let loopStart = code.length;
		for (let pc = code.length - 1; pc >= 0; pc--) {
			const [op, a, b, c] = code[pc];
			if (op === OP.JUMP && c <= pc) loopStart = Math.min(loopStart, c);
			if (c !== 0 || !(op === OP.NATIVE_CALL && b === clock ||
				op === OP.DATE_NOW || op === OP.MONOTONIC_US)) continue;
			if (shared[a]) shared[a] = 6;
			// Keep the receiving binding independent too. An unrelated use
			// after the loop would force a managed MOVE on each sample.
			const next = code[pc + 1];
			if (pc >= loopStart && next?.[0] === OP.MOVE && next[2] === a && shared[next[1]]) shared[next[1]] = 7;
		}
	}
	if (reps) for (let pc = 0; pc + 1 < code.length; pc++) {
		const [op, value, selector] = code[pc];
		if (!shared[value]) continue;
		const next = code[pc + 1];
		// An indexed read and its in-place check become one native read only in
		// a slot that nothing else writes. Whether the value has a requirement
		// does not matter: a collection key or an argument copy has none. Some
		// checks join the code only after this allocation.
		if (info.machineReps && guardedIndexRead(op, selector) && (fn.readChecks?.has(pc) ||
			next[0] === OP.UNBOX && next[1] === value && next[2] === value && isScalar(next[3]))) {
			shared[value] = 0;
			continue;
		}
		if (op !== OP.VALUE_OP) continue;
		// Keep a projected decoder's checked and unchecked slots separate
		// from unrelated lifetimes. The native pass can fuse these only
		// when neither has a competing definition or release.
		if (selector === 209 && next[0] === OP.UNBOX && next[2] === value) {
			shared[value] = 0;
			continue;
		}
		const optional = selector === 1 || selector === 161 || selector === 214 || selector >= 226 && selector <= 235;
		// A cursor projection can stage the literal into the join register
		// before jumping over the present arm. Keep that arm's result kind
		// separate from opaque slots too. The AOT still proves both edges
		// and checks the exact tag at the original UNBOX instruction.
		const staged = selector === 214 && code[pc + 5]?.[0] === OP.JUMP;
		const check = optional && next[0] === OP.TAG_TEST && next[2] === value && next[3] === 48
			? code[pc + (staged ? 6 : 5)] : selector === 163 || selector === 169 ? next : undefined;
		if (check?.[0] === OP.UNBOX && check[2] === value &&
			(check[3] === REP.NUMBER || check[3] === REP.BOOL || info.machineReps && check[3] >= REP.U8)) shared[value] = 2 + check[3];
	}
	// The AOT derives ranges and scalar producer chains per slot. Keep each
	// proven machine scalar private, including results of direct calls.
	if (info.machineReps) {
		for (let register = 0; register < registers; register++) if (isScalar(reps[register])) shared[register] = 0;
		for (const [from, to] of fn.errorCopies ?? []) for (let register = from; register < to; register++) shared[register] = ERRORS;
		shareArgumentWindows(fn, reps, shared, first, last);
	}
	// A native element store leaves its unread result alone, so that slot must
	// not hold a value from elsewhere. Such results share one slot of their own.
	if (reps) for (const register of storeSinks(code)) if (shared[register]) shared[register] = SINK;
	// The AOT reads a list inline while its slot holds nothing but lists that
	// this function made. A wait brings a Promise and an unknown value, so
	// they keep out of those slots.
	if (reps && code.some(([op, , selector]) => op === OP.VALUE_OP && (selector === 212 || selector === 219)))
		for (const [op, a, b] of code) if (op === OP.AWAIT)
			for (const register of [a, b]) if (shared[register]) shared[register] = AWAITED;
	// Native code skips a repeated load only if its slot keeps the value.
	if (reps) for (const [register, load] of heldLoads(code, registers, reps)) if (shared[register]) shared[register] = HELD + load;
	const any = new Uint8Array(registers).fill(1);
	for (const handler of handlers) for (const classes of [shared, joined, any]) classes[handler.catchRegister] = 0;
	// Before that, scalars of one kind share only if native code treats them
	// alike. Its facts about the slot then hold for each of them.
	const alike = joined.slice();
	if (reps) for (const [register, role] of scalarRoles(code, reps, arity, compiler.constants, info.kernel, required).entries())
		if (isScalar(reps[register]) && joined[register] === 1) alike[register] = ROLES + role;
	// A window that would be private shares with others of its kind only. No
	// other value moves into its slots, where it could lose a native type.
	const managed = reps ? managedArguments(code, registers, reps, compiler.constants, info, required, arity) : new Uint8Array(registers);
	for (const handler of handlers) managed[handler.catchRegister] = 0;
	// Argument windows must stay contiguous: adjacent members of one window
	// form a unit that is placed as a whole.
	const adjacent = new Uint8Array(registers);
	for (const [opcode, , , c] of code) {
		const args = WINDOWS.has(opcode) ? window(opcode === OP.CALL ? c & ~CALL_DISCARD : c) : undefined;
		if (args) for (let i = args.base; i < args.base + args.count - 1; i++) adjacent[i] = 1;
	}
	const used = new Uint8Array(registers);
	for (let register = 0; register < registers; register++) used[register] = first[register] >= 0 ? 1 : 0;
	for (const handler of handlers) used[handler.catchRegister] = 1;
	// Parameters, and any window that includes one, keep their virtual numbers.
	let fixed = arity;
	for (let start = 0; start < registers;) {
		let end = start;
		while (adjacent[end]) end++;
		if (start < arity) fixed = Math.max(fixed, end + 1);
		start = end + 1;
	}
	const units = [];
	// The members of a window can have different roles. Each finds its own one
	// in the slots of another window.
	const rolesOf = (start, end) => {
		const kinds = Array.from(alike.subarray(start, end + 1), (kind, i) => used[start + i] ? kind : 1);
		return kinds.includes(0) ? 0 : kinds.every(kind => kind === kinds[0]) ? kinds[0] : kinds;
	};
	const slotKind = (kind, i) => kind[i] ?? kind;
	const kindOf = (classes, start, end) => {
		let kind = -1;
		for (let register = start; register <= end; register++)
			if (used[register]) kind = kind === -1 || kind === classes[register] ? classes[register] : 0;
		return Math.max(kind, 0);
	};
	for (let start = fixed; start < registers;) {
		let end = start;
		while (adjacent[end]) end++;
		let low = Infinity, high = -1, live = false, passed = true;
		for (let register = start; register <= end; register++) {
			if (!used[register]) continue;
			live = true;
			if (!managed[register]) passed = false;
			if (first[register] >= 0) { low = Math.min(low, first[register]); high = Math.max(high, last[register]); }
		}
		const own = passed ? ARGUMENTS : 0;
		if (live) units.push({ start, size: end - start + 1, low: low === Infinity ? 0 : low, high: Math.max(high, 0),
			kind: kindOf(shared, start, end) || own, alike: rolesOf(start, end) || own, joined: kindOf(joined, start, end) || own, any: kindOf(any, start, end) });
		start = end + 1;
	}
	units.sort((left, right) => left.low - right.low || left.start - right.start);
	const sameCell = (left, right) => !cells || cellOf(left) === cellOf(right);
	const sameValue = (left, right) => (!reps || reps[left] === reps[right]) && sameCell(left, right);
	// A slot for records of several layouts has no type. Each access then checks the layout of its record.
	const isRecord = register => reps[register] >= RECORD_REP;
	const sameShape = (left, right) => sameValue(left, right) || isRecord(left) && isRecord(right) && sameCell(left, right);
	const sameRound = (left, right) => (!settled || settled[left] === settled[right]) && (!promises || promises[left] === promises[right]);
	// The value behind a Promise without the round that knows it.
	const samePromise = (left, right) => !promises || !((promises[left] ^ promises[right]) & 0xffff);
	// Physical registers keep one class for the whole function. A shared
	// register records when its current value ends; an own register (class 0)
	// is never reused.
	const place = (kindOf, sameTime = sameRound, sameType = sameValue) => {
		const map = new Int32Array(registers).fill(-1), busy = [], classes = [], owners = [];
		for (let register = 0; register < fixed; register++) { map[register] = register; busy.push(Infinity); classes.push(0); }
		for (const unit of units) {
			const kind = kindOf(unit);
			let base = busy.length;
			if (kind) {
				for (let candidate = fixed; candidate < busy.length; candidate++) {
					let fits = true;
					for (let i = 0; i < unit.size && candidate + i < busy.length; i++) {
						const owner = owners[candidate + i], register = unit.start + i;
						if (classes[candidate + i] !== slotKind(kind, i) || !(busy[candidate + i] < unit.low) ||
							!sameType(owner, register) || !sameTime(owner, register)) { fits = false; break; }
					}
					if (fits) { base = candidate; break; }
				}
			}
			for (let i = 0; i < unit.size; i++) {
				busy[base + i] = kind ? unit.high : Infinity;
				classes[base + i] = slotKind(kind, i);
				owners[base + i] = unit.start + i;
				map[unit.start + i] = base + i;
			}
		}
		return { map, count: Math.max(1, busy.length) };
	};
	// A long value that takes one slot of a free window splits it, and the next
	// call needs a new window. Place the windows first, the widest ones before
	// the others, and then every other value in the gaps that they leave.
	const pack = (kindOf, sameTime = sameRound, sameType = sameValue) => {
		const map = new Int32Array(registers).fill(-1), slots = [];
		for (let register = 0; register < fixed; register++) { map[register] = register; slots.push({ kind: 0 }); }
		// The units of one slot never overlap. Count those that start up to `pc`.
		const started = (placed, pc) => {
			let low = 0, high = placed.length;
			while (low < high) {
				const middle = (low + high) >> 1;
				if (placed[middle].low <= pc) low = middle + 1;
				else high = middle;
			}
			return low;
		};
		const free = ({ placed }, unit) => {
			const before = started(placed, unit.high);
			return !before || placed[before - 1].high < unit.low;
		};
		for (const unit of [...units].sort((left, right) => right.size - left.size)) {
			const kind = kindOf(unit);
			let base = kind ? fixed : slots.length;
			for (let fits = false; base < slots.length; base++) {
				fits = true;
				for (let i = 0; fits && i < unit.size && base + i < slots.length; i++) {
					const slot = slots[base + i], register = unit.start + i;
					fits = slot.kind === slotKind(kind, i) && sameType(slot.owner, register) && sameTime(slot.owner, register) && free(slot, unit);
				}
				if (fits) break;
			}
			for (let i = 0; i < unit.size; i++) {
				const register = unit.start + i, { placed } = slots[base + i] ??= { kind: slotKind(kind, i), owner: register, placed: [] };
				placed.splice(started(placed, unit.high), 0, unit);
				map[register] = base + i;
			}
		}
		return { map, count: Math.max(1, slots.length) };
	};
	const finish = ({ map, count }) => ({
		registers: count,
		instructions: code.map(instruction => rename(instruction, map)),
		handlers: handlers.map(handler => [handler, map[handler.catchRegister]]),
	});
	let best = place(unit => unit.kind);
	if (best.count > MAX_REGISTERS && reps) {
		// Give up as few separate slots as the limit allows: straight-line
		// code first, then the last loops, so the other loops keep their facts.
		// Each of the two parts shares slots of one role before all others.
		// At one depth the loops that can have a fast form come last.
		const depths = accessDepths(code, registers), fast = loopRegisters(code, registers), ranked = units.filter(unit => unit.kind !== unit.joined || unit.kind !== unit.alike);
		for (const unit of ranked) {
			unit.depth = 0;
			for (let i = unit.start; i < unit.start + unit.size; i++) unit.depth = Math.max(unit.depth, depths[i] * 2 + fast[i]);
		}
		ranked.sort((left, right) => left.depth - right.depth || right.low - left.low || right.start - left.start);
		const straight = ranked.findLastIndex(unit => !unit.depth) + 1;
		ranked.forEach((unit, rank) => {
			unit.alikeAt = unit.depth ? straight + rank : rank;
			unit.joinedAt = unit.alikeAt + (unit.depth ? ranked.length - straight : straight);
		});
		const squeeze = place => {
			const join = limit => place(unit => unit.joinedAt < limit ? unit.joined : unit.alikeAt < limit ? unit.alike : unit.kind);
			let low = 0, high = 2 * ranked.length, found = join(high);
			// Next every value of one type and proof round shares.
			if (found.count > MAX_REGISTERS) return place(unit => unit.any);
			while (high - low > 1) {
				const middle = (low + high) >> 1, trial = join(middle);
				if (trial.count > MAX_REGISTERS) low = middle;
				else { high = middle; found = trial; }
			}
			return found;
		};
		best = squeeze(place);
		if (best.count > MAX_REGISTERS) {
			const packed = squeeze(pack);
			if (packed.count < best.count) best = packed;
		}
		// Values of different proof rounds and records of different layouts can
		// share a slot only if the whole program still has a proof.
		if (best.count > MAX_REGISTERS && settled && proves) {
			const attempts = [() => place(unit => unit.any, () => true), () => pack(unit => unit.any, samePromise), () => pack(unit => unit.any, samePromise, sameShape)];
			for (const attempt of attempts) {
				const joined = attempt();
				if (joined.count > MAX_REGISTERS ? joined.count < best.count : proves(finish(joined))) best = joined;
				if (best.count <= MAX_REGISTERS) break;
			}
		}
	}
	if (best.count >= registers) return;
	return finish(best);
}

// A nested early return can have several false edges into a single
// suffix. Keep one copy of that suffix and its original diagnostic PCs.
// A slot names an argument at a join only if every predecessor agrees.
function joinedSelection(code, arity) {
	if (code.length > KERNEL_INSTRUCTIONS || code.some(([op]) => op === OP.JUMP)) return;
	const incoming = new Map(), nodes = [];
	let source = new Map(Array.from({ length: arity }, (_, i) => [i, i]));
	let shared = false, tests = 0;
	const positions = new Uint32Array(code.length + 1);
	for (let pc = 0; pc < code.length; pc++) {
		const [op, a, b, c] = code[pc];
		const other = incoming.get(pc);
		if (!source) source = other;
		else if (other) {
			shared = true;
			intersect(source, other);
		}
		if (!source) return;
		positions[pc] = nodes.length;
		if (op === OP.MOVE && !c && a >= arity && !source.has(a) && source.has(b)) {
			source.set(a, source.get(b));
		} else if (op === OP.JUMP_FALSE && source.has(a) && c > pc && c < code.length && ++tests <= 7) {
			nodes.push([op, source.get(a), 0, c]);
			if (incoming.has(c)) {
				shared = true;
				intersect(incoming.get(c), source);
			} else {
				incoming.set(c, new Map(source));
			}
		} else if (op === OP.RETURN && source.has(a)) {
			nodes.push([op, source.get(a), 0, 0]);
			source = undefined;
		} else return;
	}
	if (!shared || source || nodes.length > 15) return;
	positions[code.length] = nodes.length;
	for (const [index, node] of nodes.entries()) {
		if (node[0] !== OP.JUMP_FALSE) continue;
		node[3] = positions[node[3]];
		if (node[3] <= index + 1) return;
	}
	return { nodes, positions };

	function intersect(left, right) {
		for (const [slot, origin] of left) if (right.get(slot) !== origin) left.delete(slot);
	}
}

// Normalize a small, effect-free decision tree to branches on parameters
// and parameter returns. Track aliases per path through ternary joins. No
// mutation, shared test duplication, loops or dead instructions are allowed.
function simplifySelection(fn, compiler, arity) {
	const code = fn.instructions;
	if (!code.some(([op]) => op === OP.JUMP_FALSE)) return false;
	const visited = new Set(), tests = new Set(), nodes = [];
	function arm(start, source) {
		const locations = [];
		for (let pc = start; pc < code.length; pc++) {
			const [op, a, b, c] = code[pc];
			visited.add(pc);
			if (op === OP.MOVE && !c && a >= arity && !source.has(a) && source.has(b)) {
				source.set(a, source.get(b));
				locations.push(pc);
			} else if (op === OP.JUMP_FALSE && source.has(a) && c > pc) {
				if (tests.has(pc) || tests.size === 7) return false;
				tests.add(pc);
				const instruction = [op, source.get(a), 0, 0];
				nodes.push({ instruction, locations: [pc] });
				if (!arm(pc + 1, new Map(source))) return false;
				instruction[3] = nodes.length;
				return arm(c, source);
			} else if (op === OP.JUMP && tests.size && c > pc) {
				pc = c - 1;
			} else if (op === OP.RETURN && source.has(a)) {
				locations.push(pc);
				nodes.push({ instruction: [op, source.get(a), 0, 0], locations });
				return true;
			} else return false;
		}
		return false;
	}
	const parameters = new Map(Array.from({ length: arity }, (_, i) => [i, i]));
	if (!arm(0, parameters) || visited.size !== code.length) {
		const join = joinedSelection(code, arity);
		if (!join) return false;
		compiler.sourceMap?.remapPCs(fn.id, join.positions);
		fn.instructions = join.nodes;
		return true;
	}

	// A shared RETURN belongs to its last path. Attribute earlier returns
	// to the last distinct MOVE on their arm. Fall back if no ordered
	// source location exists instead of manufacturing a diagnostic PC.
	const positions = new Uint32Array(code.length + 1);
	let before = code.length;
	for (let i = nodes.length - 1; i >= 0; i--) {
		const start = nodes[i].locations.findLast(pc => pc < before);
		if (start === undefined) return false;
		positions.fill(i + 1, start + 1, before + 1);
		before = start;
	}
	compiler.sourceMap?.remapPCs(fn.id, positions);
	fn.instructions = nodes.map(node => node.instruction);
	return true;
}

// Scalar leaf calls charge the caller for their expanded bodies. In a
// straight-line single-assignment body, a MOVE is just another name for
// the same value. Remove it before allocation and checkpoint placement.
// Restrict this to independent scalar operations with no argument windows.
function simplifyLeaf(fn, compiler, info) {
	const code = fn.instructions;
	if (!info.kernel[fn.id] || fn.fixedRegisters || code.at(-1)?.[0] !== OP.RETURN ||
		fn.implicitReturns?.length || !code.some(([op]) => op === OP.MOVE)) return;
	// Never shorten the lifetime of a managed value or discard a move
	// carrying an unknown runtime tag. Check all slots, including inputs.
	if (!info.machineReps[fn.id].every(rep => numeric(rep) || rep === REP.BOOL)) return;
	const arity = info.arity.get(fn.id) ?? 0;
	if (simplifySelection(fn, compiler, arity)) return;
	const assigned = new Uint8Array(fn.registers);
	assigned.fill(1, 0, arity);
	const aliases = Uint16Array.from({ length: fn.registers }, (_, r) => r);
	const positions = new Uint32Array(code.length + 1), simplified = [];
	for (const [pc, instruction] of code.entries()) {
		const [op, a, b] = instruction;
		if (op === OP.RETURN) {
			if (pc !== code.length - 1) return;
		} else if (op !== OP.CONST && op !== OP.MOVE && op !== OP.PRIMITIVE && !(op >= OP.ADD && op <= OP.NEG)) return;
		if (reads(instruction).some(r => !assigned[r])) return;
		if (op !== OP.RETURN) {
			if (assigned[a]) return;
			assigned[a] = 1;
		}
		if (op === OP.MOVE) aliases[a] = aliases[b];
		else simplified.push(rename(instruction, aliases));
		positions[pc + 1] = simplified.length;
	}
	compiler.sourceMap?.remapPCs(fn.id, positions);
	fn.instructions = simplified;
}

// Move one whole argument group to the top of the register stack. Only
// rotate across cuts outside *every* operand window. This changes neither
// frame size nor slot sharing. The AOT verifier independently proves that
// the final callee never consumes or overwrites a borrowed slot.
function preferCallSuffix(fn, info, readers) {
	const code=fn.instructions, size=fn.registers;
	if(fn.fixedRegisters||size>MAX_REGISTERS||!code.some(([op,,id,c])=>op===OP.CALL&&readers[id]&&window(c)))return;
	const arity=info.arity.get(fn.id)??0;
	const joined=new Uint8Array(size+1), scores=new Uint32Array(size+1);
	for(const [op,,,c] of code){
		if(!KNOWN.has(op))return;
		const args=WINDOWS.has(op)&&window(c);
		if(args)joined.fill(1,args.base+1,args.base+args.count);
	}
	let best=size, cut=size;
	for(const [op,,id,c] of code){
		if(op!==OP.CALL||!readers[id])continue;
		const args=window(c);
		if(!args||args.base<arity)continue;
		const end=args.base+args.count;
		if(joined[end])continue;
		scores[end]+=args.count;
		if(scores[end]>scores[best]||(end===size&&scores[end]===scores[best])){
			best=end;
			cut=args.base;
		}
	}
	if(best===size)return;
	while(cut>arity&&joined[cut])cut--;
	if(joined[cut])return;
	const map=Array.from({length:size},(_,i)=>i<cut?i:i<best?i+size-best:i-(best-cut));
	fn.instructions=code.map(op=>rename(op,map));
	for(const handler of info.handlers.get(fn.id)??[])handler.catchRegister=map[handler.catchRegister];
}

// A reducer may use one mutable binding for a numeric pass and later for
// an opaque iterator result. Give the proved numeric prefix its own slot.
// Only a complete reset that no control-flow edge can cross divides the
// lifetimes. This preserves all PCs, the checked lookup and all effects.
function splitLookupSum(fn, compiler, info, baseline, boundary) {
	const code = fn.instructions, arity = info.arity.get(fn.id) ?? 0, handlers = info.handlers.get(fn.id) ?? [];
	if (fn.generator || fn.fixedRegisters || fn.registers >= MAX_VIRTUAL_REGISTERS) return;
	const lookup = code.findIndex(([op, , key]) => op === OP.VALUE_OP && (key === 161 || key === 163 || key === 169));
	if (lookup < 0 || !code.every(([op]) => KNOWN.has(op))) return;
	const reps = info.machineReps[fn.id];
	const edges = new Int32Array(code.length + 1);
	const inWindow = new Set(handlers.map(handler => handler.catchRegister));
	const edge = (from, to) => {
		edges[Math.min(from, to) + 1]++;
		edges[Math.max(from, to) + 1]--;
	};
	// Any instruction of a protected range can enter its handler.
	for (const { start, end, catchPC } of handlers) edge(catchPC < start ? end - 1 : start, catchPC);
	for (const [pc, [op, , , c]] of code.entries()) {
		if (op === OP.JUMP || op === OP.JUMP_FALSE) edge(pc, c);
		if (WINDOWS.has(op)) {
			for (let i = 0; i < (c >>> 16); i++) inWindow.add((c & 0xffff) + i);
		}
	}
	// Only reconsider boxes introduced by the late boundary pass. A
	// deliberate representation barrier must survive the split.
	const copiesToBox = new Set(boundary.code === code ? boundary.boxes : []);
	const cuts = [], reducers = new Set(), copies = new Map();
	for (let pc = 0, crossing = 0; pc < code.length; pc++) {
		crossing += edges[pc];
		const [op, dest, input] = code[pc];
		// The addition reads the binding through a checked copy.
		if (op === OP.UNBOX && dest !== input) copies.set(dest, input);
		if (op !== OP.MOVE && !(op === OP.BOX && copiesToBox.has(pc))) continue;
		copies.set(dest, input);
		if (pc <= lookup || dest < arity || inWindow.has(dest) || reps[dest] !== REP.DYN) continue;
		// Only spend a slot on an actual self-addition after a lookup. The
		// representation proof below still covers every write in the prefix.
		const [prev, sum, left, imm] = code[pc - 1];
		const addition = prev === OP.ADD || prev === OP.PRIMITIVE && ((imm >>> 8) & 255) === MACHINE_OP.ADD;
		if (addition && sum === input && (left === dest || copies.get(left) === dest)) {
			reducers.add(dest);
		} else if (!crossing && reducers.has(dest) && numeric(reps[input])) {
			cuts.push([pc, dest]);
		}
	}
	// Bound compiler work independently of the number of resets. Prefer a
	// long numeric prefix and keep the original allocation on slot pressure.
	for (const [pc, dest] of cuts.slice(-12).reverse()) {
		const map = Int32Array.from({ length: fn.registers }, (_, i) => i);
		map[dest] = fn.registers;
		const instructions = code.map((ins, at) => {
			if (at >= pc) return ins;
			const copy = rename(ins, map);
			if (ins[0] === OP.BOX && ins[1] === dest && copiesToBox.has(at)) copy[0] = OP.MOVE;
			return copy;
		});
		const split = { ...fn, registers: fn.registers + 1, instructions };
		const splitReps = registerRepresentations(split, compiler.constants, arity, handlers,
			info.parameters[fn.id], info.results, compiler.packageVersion, info.states, cellView(info, fn.id),
			promisedResults(split, arity, handlers, info.delivered), info.parameters);
		if (!numeric(splitReps[fn.registers])) continue;
		// The proof of the prefix makes the check of such a copy needless.
		for (const ins of instructions) {
			if (ins[0] !== OP.UNBOX || ins[2] !== fn.registers || ins[3] !== splitReps[fn.registers]) continue;
			ins[0] = OP.MOVE;
			ins[3] = 0;
		}
		// A narrower fact must remain local. Otherwise a downstream call
		// might gain a new signature halfway through register allocation.
		const changed = r => splitReps[r] !== reps[r === fn.registers ? dest : r];
		if (instructions.some(ins => (ins[0] === OP.CALL || ins[0] === OP.CLOSURE || ins[0] === OP.RETURN) &&
			reads(ins).some(changed))) continue;
		// A Dyn input can carry a runtime check. If the narrower fact would
		// contradict that check, retain the original, already verified code.
		try { checkMachineOperands(instructions, splitReps, fn.id); } catch { continue; }
		const settled = info.settled?.[fn.id];
		const splitInfo = { ...info, machineReps: { [fn.id]: splitReps },
			settled: settled && { [fn.id]: [...settled, settled[dest]] },
			promises: info.promises?.[fn.id] && { [fn.id]: [...info.promises[fn.id], info.promises[fn.id][dest]] } };
		const plan = allocateFunction(split, compiler, splitInfo) ?? { ...split, handlers: [] };
		if (plan.registers <= Math.min(MAX_REGISTERS, baseline + 8)) return plan;
	}
}

// Run last. Renaming, argument packing and poll insertion may all affect
// which physical slots are unobservable. No callee effect is elided. A
// dedicated sink has no inputs, reads, catch/resume writes or other writers.
function markDiscardedCalls(compiler, info) {
	const { results } = programTypes(compiler);
	for (const fn of compiler.functions) {
		const code = fn.instructions;
		if (!code.some(([op]) => op === OP.CALL) || fn.generator) continue;
		const sinks = new Set(), blocked = new Set();
		for (const h of info.handlers.get(fn.id) ?? []) blocked.add(h.catchRegister);
		for (const ins of code) {
			const [op, a, b] = ins;
			for (const input of reads(ins)) blocked.add(input);
			if (op === OP.CALL && a >= (info.arity.get(fn.id) ?? 0) && discardableResult(results[b]))
				sinks.add(a);
			else for (const dest of writes(ins)) blocked.add(dest);
		}
		for (const id of blocked) sinks.delete(id);
		if (sinks.size) for (const ins of code)
			if (ins[0] === OP.CALL && sinks.has(ins[1])) ins[3] = (ins[3] | CALL_DISCARD) >>> 0;
	}
}

// Private, non-suspending scalar callees can use the ordinary direct
// convention. Their caller still executes AWAIT, which accounts for the
// private promise and enqueues the original continuation. Keep the whole
// function asynchronous if even one call can observe the promise.
function lowerPrivateCompletions(compiler, proof, info) {
	const candidates = new Map(), blocked = indirectEntries(compiler, true), scalars = new Map();
	// The argument kinds of a body with scalar work only. Such a body cannot
	// throw. A trap, as in a division by zero, ends the program at the same
	// instruction in both conventions.
	function scalarBody(id) {
		if (scalars.has(id)) return scalars.get(id);
		scalars.set(id, undefined);
		const fn = compiler.functions[id];
		if (fn.generator || info.handlers.has(id) || fn.fixedRegisters || fn.instructions.length > 96) return;
		const arity = info.arity.get(id) ?? 0;
		const expected = new Map(), reps = proof.registers[id];
		const safe = fn.instructions.every(([op, a, b, c], pc) => {
			switch (op) {
				case OP.UNBOX:
					// Converting a dynamic argument could throw. Prove the
					// actual caller slots below before removing this boundary.
					if (b >= arity || a < arity || !discardableResult(c) ||
						expected.has(b) && expected.get(b) !== c) return false;
					expected.set(b, c);
					return true;
				case OP.RETURN: return discardableResult(reps[a]);
				case OP.JUMP: case OP.JUMP_FALSE: return c > pc;
				case OP.CONST: return a >= arity && discardableResult(reps[a]);
				case OP.MOVE: case OP.ADD: case OP.SUB: case OP.MUL:
				case OP.NEG: case OP.EQ: case OP.NOT: case OP.LT: case OP.LE:
					return a >= arity;
				case OP.PRIMITIVE: return a >= arity;
				case OP.CALL: return a >= arity && !compiler.functions[b].async && accepts(b, reps, c);
				default: return false;
			}
		});
		if (safe) scalars.set(id, { arity, expected });
		return scalars.get(id);
	}
	function accepts(id, reps, window) {
		const body = scalarBody(id), base = window & 0xffff;
		return !!body && (window >>> 16) === body.arity && Array.from({ length: body.arity }, (_, i) => reps[base + i])
			.every((rep, i) => discardableResult(rep) && (!body.expected.has(i) || body.expected.get(i) === rep));
	}
	for (const [id, fn] of compiler.functions.entries())
		if (fn.async && !blocked.has(id) && scalarBody(id)) candidates.set(id, { fn, sites: [] });
	if (!candidates.size) return false;
	for (const [caller, fn] of compiler.functions.entries()) {
		const code = fn.instructions, reps = proof.registers[caller];
		if (!code.some(([op,,id]) => op === OP.ASYNC_CALL && candidates.has(id))) continue;
		for (const [pc, call] of code.entries()) {
			const [op, , id, window] = call, entry = candidates.get(id);
			if (!entry || op !== OP.ASYNC_CALL) continue;
			if (!awaitedOnce(code, info.handlers.get(caller) ?? [], pc) || !accepts(id, reps, window)) {
				candidates.delete(id);
			} else entry.sites.push(call);
		}
	}
	let changed = false;
	for (const { fn, sites } of candidates.values()) {
		if (!sites.length) continue;
		fn.async = false;
		for (const call of sites) call[0] = OP.CALL;
		changed = true;
	}
	return changed;
}

// A bigint union uses exact generic ordering while its actual arm is
// unknown. When every caller supplies machine numbers, the closed proof
// determines both widths and the normal PRIMITIVE path applies instead.
function lowerOrdering(code, reps) {
	for (const ins of code) {
		const [op, , b, c] = ins;
		if (op !== OP.LT && op !== OP.LE) continue;
		const left = reps[b], right = reps[c];
		if (!numeric(left) || !numeric(right) || left === REP.NUMBER && right === REP.NUMBER) continue;
		const kind = left === REP.NUMBER ? 0 : left - REP.U8 + 1;
		const selector = left === right ? (op === OP.LT ? MACHINE_OP.LT : MACHINE_OP.LE) :
			(op === OP.LT ? MACHINE_OP.MIXED_LT : MACHINE_OP.MIXED_LE);
		ins[0] = OP.PRIMITIVE;
		ins[3] = ((c << 16) | (selector << 8) | kind) >>> 0;
	}
}

// A check on a kernel input is optional. Preserve native direct calls
// whose inlined instruction count is already near the runtime limit.
function protectKernelBudgets(functions, kernel) {
	for (const root of functions) {
		if (!kernel[root.id]) continue;
		let cost = 0;
		const extra = new Map();
		function count(fn, depth) {
			if (depth > 8) { cost = Infinity; return; } // MAX_SCALAR_KERNEL_DEPTH
			if (fn.entryChecks?.length) extra.set(fn, (extra.get(fn) ?? 0) + fn.entryChecks.length);
			for (const [op, , target] of fn.instructions) {
				if (++cost > KERNEL_INSTRUCTIONS || op === OP.RETURN) break;
				if (op === OP.CALL) count(functions[target], depth + 1);
			}
		}
		count(root, 1);
		if (cost > KERNEL_INSTRUCTIONS) continue;
		for (const [fn, checks] of extra) {
			if (cost + checks > KERNEL_INSTRUCTIONS && !fn.keepsInputs) fn.entryChecks = [];
			else cost += checks;
		}
	}
}

// The leading copies of checked parameters into their own locals. The copy can
// itself perform the entry check, which gives the local one exact definition.
// The argument slot keeps its opaque type, as callers and closures require.
function checkedBindings(compiler, info, parameters) {
	const found = [];
	for (const fn of compiler.functions) {
		if (!fn.scalarInputs?.length || fn.generator || info.kernel[fn.id]) continue;
		const code = fn.instructions, arity = info.arity.get(fn.id) ?? 0;
		let end = 0;
		while (end < code.length && (code[end][0] === OP.MOVE && !code[end][3] || code[end][0] === OP.UNBOX) &&
			(code[end][1] >= arity || code[end][1] === code[end][2]) && code[end][2] < arity) end++;
		// Nothing may enter the prologue again, so each check runs once.
		if (code.some(([op, , , target]) => (op === OP.JUMP || op === OP.JUMP_FALSE) && target < end) ||
			(info.handlers.get(fn.id) ?? []).some(handler => handler.catchPC < end)) continue;
		const required = requiredRegisters(code, fn.registers, info.kernel);
		for (const input of fn.scalarInputs) {
			if (!required[input.register] || parameters[fn.id][input.register] !== REP.DYN) continue;
			const copies = code.slice(0, end).filter(([, , source]) => source === input.register);
			if (copies.length === 1 && copies[0][0] === OP.MOVE) found.push({ fn, input, copy: copies[0] });
		}
	}
	return found;
}

/** The types of the parameters that each function checks at its start, unless the proof already knows them. */
function checkedInputs(compiler, info) {
	return compiler.functions.map(fn => {
		if (!fn.scalarInputs?.length || fn.generator || info.kernel[fn.id]) return;
		const required = requiredRegisters(fn.instructions, fn.registers, info.kernel), inputs = new Uint16Array(info.arity.get(fn.id) ?? 0);
		// A check stops the program. A parameter that no number operation reads has none.
		for (const { register, rep } of fn.scalarInputs) if (required[register]) inputs[register] = rep;
		return inputs;
	});
}

/**
 * Run the entry checks first, in parameter order, and then the plain copies of
 * the other parameters. Copy removal and separate in-place checks can leave
 * another order, and native code joins only an ordered prefix of checks with
 * the argument loads. These instructions read arguments and each fills a local
 * of its own, so their order changes only which check reports first.
 */
export function orderEntryChecks(compiler, fn, arity, handlers) {
	const code = fn.instructions, filled = new Set();
	let end = 0;
	for (; end < code.length; end++) {
		const [op, to, from, c] = code[end];
		if (from >= arity || filled.has(to) || !(op === OP.UNBOX && (to === from || to >= arity) || op === OP.MOVE && !c && to >= arity)) break;
		filled.add(to);
	}
	const inside = pc => pc > 0 && pc < end;
	if (code.some(([op, , , target]) => (op === OP.JUMP || op === OP.JUMP_FALSE) && inside(target)) ||
		handlers.some(h => inside(h.start) || inside(h.end) || h.catchPC < end)) return;
	const key = pc => code[pc][0] === OP.UNBOX ? code[pc][2] : arity + pc;
	const order = Array.from({ length: end }, (_, pc) => pc).sort((left, right) => key(left) - key(right) || left - right);
	if (order.every((from, to) => from === to)) return;
	fn.instructions = [...order.map(pc => code[pc]), ...code.slice(end)];
	const positions = compiler.sourceMap?.positions.get(fn.id);
	if (positions) compiler.sourceMap.positions.set(fn.id, positions
		.map(entry => entry.pc < end ? { ...entry, pc: order.indexOf(entry.pc) } : entry).sort((left, right) => left.pc - right.pc));
}

/** What `compileSourceArtifact` can give up for a function above the limit, and the error if that is not enough. */
function crowdedFunction(compiler, fn, allocated, reps) {
	const name = compiler.constants[fn.name], declaration = compiler.callableQueue?.find(entry => entry.fn === fn)?.declaration;
	try {
		compiler.fail(declaration ?? fn.sourceNode ?? compiler.sourceFile, `Function ${typeof name === 'string' && name ? `'${name}' ` : ''}needs ${fn.registers} registers${allocated ? ' after register allocation' : ''}; the limit is ${MAX_REGISTERS}. Split it into smaller functions.`);
	} catch (error) {
		return { key: functionKey(compiler, fn), excess: fn.registers - MAX_REGISTERS, error,
			helpers: [...fn.directHelpers ?? [], ...compiler.captures?.passes(functionKey(compiler, fn)) ? [passKey(compiler, fn)] : [], ...fn.copiedCleanups ? [cleanupKey(compiler, fn)] : [], ...fn.sharesExpansions ? [expansionKey(compiler, fn)] : [], ...fn.callbackCalls ? [callbacksKey(compiler, fn)] : [],
				...fn.recordFields ? [fieldsKey(compiler, fn)] : [], ...[...fn.wideLiterals ?? []].map(literalKey), ...fn.aimsResults ? [aimsKey(compiler, fn)] : [], ...fn.holdsLoads ? [loadsKey(compiler, fn)] : [], ...fn.checksResults ? [resultsKey(compiler, fn)] : [], ...compiler.functions.some(each => each.checksResults) ? [resultsKey(compiler)] : [], ...followedClasses(compiler, declaration)], records: recordsInRegisters(compiler, fn), windows: windowsOfClasses(compiler, fn, reps) };
	}
}

/** The proof of the program with this allocation of a function, or undefined if an operand loses its type. */
function proofWith(compiler, fn, { registers, instructions, handlers }) {
	const previous = { registers: fn.registers, instructions: fn.instructions }, caught = handlers.map(([handler]) => handler.catchRegister);
	Object.assign(fn, { registers, instructions });
	for (const [handler, register] of handlers) handler.catchRegister = register;
	try {
		return programTypes(compiler);
	} catch {} finally {
		Object.assign(fn, previous);
		for (const [i, [handler]] of handlers.entries()) handler.catchRegister = caught[i];
	}
}

/**
 * Replace each argument check of an expanded call by a copy if the type of the
 * argument is known. Each such check writes a fresh register, so inspect the
 * type of its input before simplification or slot reuse can conflate the two.
 * The result of a check has its type at once and a copy only that of its input.
 * If a type of another function would then come too late, those checks stay.
 */
function dropInlineChecks(compiler, proof, prove) {
	const dropped = [], late = [];
	for (const fn of compiler.functions) {
		if (!fn.inlineArgumentChecks) continue;
		const reps = proof.registers[fn.id], settled = proof.settled[fn.id];
		let shared;
		for (const ins of fn.instructions) {
			const [op, dst, src, expected] = ins;
			if (op !== OP.UNBOX || dst === src || !fn.inlineArgumentChecks.has(ins) || reps[src] !== expected) continue;
			if (settled[src] && (shared ??= sharedTypes(fn, reads))[dst]) late.push([ins, expected]);
			ins[0] = OP.MOVE;
			ins[3] = 0;
			dropped.push(ins);
		}
	}
	if (late.length && !keepsTypes(proof, prove)) for (const [ins, expected] of late) { ins[0] = OP.UNBOX; ins[3] = expected; }
	return dropped.length > 0;
}

const adopt = (info, { registers, parameters, results, settled, promises, delivered, cells }) =>
	Object.assign(info, { machineReps: registers, parameters, results, settled, promises, delivered, cells });

export function allocateRegisters(compiler, { enabled = process.env.SILICTS_REGISTER_ALLOCATION !== '0', report = process.env.SILICTS_REGISTER_REPORT === '1' } = {}) {
	const typed = typedVersion(compiler.packageVersion);
	let info = typed || enabled ? information(compiler) : undefined;
	if (typed) {
		let dropped = false;
		for (const fn of compiler.functions)
			dropped = dropUnreadStarts(fn, compiler.constants, info.arity.get(fn.id) ?? 0, info.handlers.get(fn.id) ?? []) || dropped;
		if (dropped) info = information(compiler);
	}
	const boundaries = typed && compiler.functions.map(fn => ({
		code: fn.instructions,
		boxes: markBoundaries(fn, compiler.constants, info.arity.get(fn.id) ?? 0, info.handlers.get(fn.id) ?? [], info.states),
	}));
	// Use a single program-wide proof before renumbering any slots. The
	// local pass alone sees call results as Dyn. Recompute if a scalar leaf
	// was simplified because path-local aliases may sharpen its return.
	const checkAll = proof => {
		let changed = false;
		for (const fn of compiler.functions) {
			const n = info.arity.get(fn.id) ?? 0, handlers = info.handlers.get(fn.id) ?? [];
			changed = checkOperands(compiler, fn, proof.registers[fn.id], n, handlers, boundaries[fn.id]) || changed;
		}
		return changed;
	};
	const prove = () => provenTypes(compiler, { lowerOrdering }, { handlers: id => info.handlers.get(id) ?? [], boundaries, edited: () => { info = information(compiler); } });
	if (typed && !enabled) {
		let proof = prove();
		if (checkAll(proof)) {
			info = information(compiler);
			proof = programTypes(compiler, { lowerOrdering });
		}
		adopt(info, proof);
	}
	if (typed && enabled) {
		let proof = prove();
		const reproof = () => {
			info = information(compiler);
			proof = programTypes(compiler, { lowerOrdering });
		};
		if (lowerPrivateCompletions(compiler, proof, info)) reproof();
		const inputs = checkedInputs(compiler, info);
		if (checkResults(compiler, proof, info, inputs, boundaries)) {
			for (const fn of compiler.functions) fn.keepsInputs = inputs[fn.id];
			reproof();
		}
		if (checkAll(proof)) reproof();
		let held = false;
		const leaves = fieldWriters(compiler.functions);
		for (const fn of compiler.functions) held = holdLoopFields(compiler, fn, proof.registers[fn.id], info, boundaries[fn.id], leaves) || held;
		if (held) reproof();
		let joins = false;
		const converted = joinNumbers(compiler, proof, info, reads, () => programTypes(compiler, { lowerOrdering }));
		for (const fn of compiler.functions) {
			if (fuseStringJoins(compiler, fn, proof.registers[fn.id], info, boundaries[fn.id], reads, converted)) joins = true;
		}
		if (joins) reproof();
		info.machineReps = proof.registers;
		let edited = dropInlineChecks(compiler, proof, () => programTypes(compiler, { lowerOrdering }));
		for (const fn of compiler.functions) {
			const before = fn.instructions;
			if (!compiler.keepCopies) aimResults(compiler, fn, proof.registers[fn.id], info, boundaries[fn.id]);
			foldRecordCopies(compiler, fn, proof.registers[fn.id], info, boundaries[fn.id], reads);
			if (!compiler.keepCopies) forwardOperands(compiler, fn, proof.registers[fn.id], info, boundaries[fn.id], reads, rename);
			simplifyLeaf(fn, compiler, info);
			edited ||= before !== fn.instructions;
		}
		let current = edited ? programTypes(compiler, { lowerOrdering }) : proof;
		// Copy removal can move a function below the native kernel size limit.
		if (edited) info = information(compiler);
		let bindings = checkedBindings(compiler, info, current.parameters);
		for (const { input, copy } of bindings) { copy[0] = OP.UNBOX; copy[3] = input.rep; }
		while (bindings.length) {
			current = programTypes(compiler, { lowerOrdering });
			// Another write of a different kind leaves the local opaque. Keep
			// the copy and the ordinary entry check there.
			const kept = bindings.filter(({ fn, input, copy }) => {
				if (current.registers[fn.id][copy[1]] === input.rep) return true;
				copy[0] = OP.MOVE;
				copy[3] = 0;
			});
			if (kept.length === bindings.length) break;
			bindings = kept;
			if (!kept.length) current = programTypes(compiler, { lowerOrdering });
		}
		for (const { fn, input } of bindings) fn.scalarInputs = fn.scalarInputs.filter(other => other !== input);
		adopt(info, current);
	}
	const crowded = [];
	for (const fn of compiler.functions) {
		if (typed) {
			const { code, boxes } = boundaries[fn.id];
			if (fn.instructions === code) markBoxes(fn, boxes, info.machineReps[fn.id]);
			if (fn.scalarInputs || fn.scalarReads) {
				const required = requiredRegisters(fn.instructions, fn.registers, info.kernel);
				const keys = fn.generator || fn.fixedRegisters ? undefined : argumentSources(fn.instructions, fn.registers);
				const checked = new Set();
				for (const [op, , source] of fn.instructions) {
					if (op !== OP.UNBOX) break;
					checked.add(source);
				}
				fn.entryChecks = fn.scalarInputs?.filter(({ register }) =>
					(required[register] || fn.keepsInputs?.[register]) && !checked.has(register) && info.parameters[fn.id][register] === REP.DYN);
				for (const { pc, op, value, rep } of fn.scalarReads ?? []) {
					if (fn.instructions[pc] !== op || !required[value] && !keys?.[value] || info.machineReps[fn.id][value] !== REP.DYN) continue;
					if (fn.instructions[pc + 1]?.[0] !== OP.UNBOX || fn.instructions[pc + 1][2] !== value)
						(fn.readChecks ??= new Map()).set(pc, rep);
				}
			}
			checkCopies(fn, compiler, info, info.handlers.get(fn.id) ?? []);
		}
		let proof;
		let result = enabled ? allocateFunction(fn, compiler, info, plan => proof = proofWith(compiler, fn, plan)) : undefined;
		if (typed && enabled) result = splitLookupSum(fn, compiler, info, result?.registers ?? fn.registers, boundaries[fn.id]) ?? result;
		// Joined proof rounds can prove a type of another function later or not
		// at all. The functions that follow need the new proof.
		if (proof) adopt(info, proof);
		if (report) console.error(`registers ${compiler.constants[fn.name]}: ${fn.registers} virtual, ${result?.registers ?? fn.registers} allocated`);
		if (result) {
			fn.virtualRegisters = fn.registers;
			fn.registers = result.registers;
			fn.instructions = result.instructions;
			for (const [handler, register] of result.handlers) handler.catchRegister = register;
		}
		if (fn.registers > MAX_REGISTERS) crowded.push(crowdedFunction(compiler, fn, !!result, info?.machineReps?.[fn.id]));
	}
	if (crowded.length) throw Object.assign(Object.defineProperty(crowded[0].error, 'crowded', { value: crowded }), { followedClasses: !!compiler.followedClasses?.size });
	if (typed && enabled) {
		const readers = compiler.functions.map(fn => {
			const n = info.arity.get(fn.id) ?? 0;
			return n > 0 && !info.kernel[fn.id] && !fn.async && !fn.generator &&
				!fn.instructions.some(([op, a]) => (writesA(op) || op === OP.RETURN) && a < n);
		});
		for (const fn of compiler.functions) preferCallSuffix(fn, info, readers);
	}
	if (typed) {
		protectKernelBudgets(compiler.functions, info.kernel);
		insertPolls(compiler);
		for (const fn of compiler.functions) orderEntryChecks(compiler, fn, info.arity.get(fn.id) ?? 0, info.handlers.get(fn.id) ?? []);
	}
	if (typed && enabled) markDiscardedCalls(compiler, info);
}
