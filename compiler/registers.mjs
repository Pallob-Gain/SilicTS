// SilicTS register allocation. Project license not yet selected.
//
// Code generation gives every value a fresh virtual register. This pass runs
// after a function is complete and renames those registers, as a native
// compiler assigns machine registers after optimization: liveness gives each
// value an interval, and values whose intervals do not overlap share a
// register. UVM38 also requires matching representations for every shared
// slot. Instructions are never added, removed or reordered, so program
// counters, handler ranges and source maps are unchanged.
//
// Only values the LLVM AOT compiler always keeps as dynamic VM values share
// registers. Its scalar analyses (native kinds, unsigned ranges, nonzero
// divisors, dead-temporary pruning) summarize each register over the whole
// function, so a shared register must not join the facts of two different
// values. Every other value keeps a register of its own and is only
// renumbered, which those analyses cannot observe. Parameter and read guards
// come from per-value use requirements (aot/src/values.rs): values whose live
// ranges do not overlap stay separate there, so the requirement classes below
// are a conservative superset rather than a correctness condition. Set
// SILICTS_REGISTER_ALLOCATION=0 to emit virtual registers unchanged, or
// SILICTS_REGISTER_REPORT=1 to print each function's register counts.

import { writes, writesA } from './opcodes.mjs';
import { registerRepresentations } from './types.mjs';

export const MAX_REGISTERS = 256;
export const MAX_VIRTUAL_REGISTERS = 65535;
// prove_kernel in aot/src/scalar.rs: MAX_SCALAR_KERNEL_INSTRUCTIONS.
const KERNEL_INSTRUCTIONS = 128;

// Operand roles mirror the verifier in runtime/src/lib.rs (writes, reads,
// arguments and successors). A new opcode must be added here before it can be
// allocated; an unknown opcode leaves its function unallocated.
const KNOWN = new Set(Array.from({ length: 65 }, (_, opcode) => opcode));
const READS_A = new Set([2, 15, 16, 18, 19, 22, 27, 28, 39, 47]);
const READS_B = new Set([3, 12, 13, 17, 23, 24, 25, 26, 30, 32, 4, 5, 6, 7, 8, 9, 10, 11, 31, 56,
	38, 39, 40, 42, 43, 44, 45, 46, 50, 51, 52, 57, 58, 60, 63]);
const READS_C = new Set([4, 5, 6, 7, 8, 9, 10, 11, 31, 56]);
const WINDOWS = new Set([33, 35, 36, 40, 41, 53, 54, 55, 57, 58, 59, 61, 64]);
// Instructions with a normal successor and an exceptional edge to the handler.
const CAUGHT = new Set([33, 40, 42, 43, 56, 57, 58, 61, 64]);
// Results the AOT always types as dynamic (`_ => Kind::Dynamic` in infer) and
// ranges as unknown. CONST, MOVE, arithmetic, PRIMITIVE, CALL and indexed
// buffer reads depend on their operands or callee and are handled separately.
const OPAQUE = new Set([1, 17, 20, 21, 23, 24, 25, 26, 29, 30, 31, 32, 34, 35, 36, 37, 38,
	40, 41, 42, 43, 44, 45, 46, 48, 49, 50, 51, 52, 53, 55, 56, 57, 58, 59, 61, 63, 64]);
// Operations a scalar kernel may contain before its RETURN (prove_kernel).
const KERNEL_OPERATIONS = new Set([0, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 33, 60]);

const unaryPrimitive = operation => operation === 0 || operation === 6 || operation === 15;
const window = c => {
	const count = c >>> 16;
	return count ? { base: c & 0xffff, count } : undefined;
};

function reads(instruction) {
	const [opcode, a, b, c] = instruction, result = [];
	if (READS_A.has(opcode)) result.push(a);
	if (READS_B.has(opcode) || (opcode === 37 && b !== 65535)) result.push(b);
	if (READS_C.has(opcode)) result.push(c);
	if (opcode === 46) result.push(c & 0xffff);
	if (opcode === 60 && !unaryPrimitive((c >>> 8) & 255)) result.push(c >>> 16);
	const args = WINDOWS.has(opcode) ? window(c) : undefined;
	if (args) for (let i = 0; i < args.count; i++) result.push(args.base + i);
	return result;
}

function rename(instruction, map) {
	const [opcode, a, b, c] = instruction;
	const next = [opcode, a, b, c];
	if (writesA(opcode) || READS_A.has(opcode)) next[1] = map[a];
	if (READS_B.has(opcode) || (opcode === 37 && b !== 65535)) next[2] = map[b];
	if (READS_C.has(opcode)) next[3] = map[c];
	else if (opcode === 46 || opcode === 63) next[3] = ((c & 0xffff0000) | map[c & 0xffff]) >>> 0;
	else if (opcode === 60 && !unaryPrimitive((c >>> 8) & 255)) next[3] = ((map[c >>> 16] << 16) | (c & 0xffff)) >>> 0;
	else if (WINDOWS.has(opcode) && window(c)) next[3] = ((c & 0xffff0000) | map[c & 0xffff]) >>> 0;
	return next;
}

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
		if (opcode === 14 || opcode === 15 || opcode === 16 || opcode === 27 || (CAUGHT.has(opcode) && handlerAt[pc])) leader[pc + 1] = 1;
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
		const normal = opcode === 14 ? [c] : opcode === 15 ? [c, last + 1] : opcode === 16 || opcode === 27 ? [] : [last + 1];
		block.successors = normal.filter(pc => pc < count).map(pc => blockOf[pc]);
		const handler = (opcode === 27 || CAUGHT.has(opcode)) ? handlerAt[last] : undefined;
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
		const code = fn.instructions, ret = code.findIndex(([opcode]) => opcode === 16);
		const shape = !fn.async && !fn.generator && !fn.captureCount && !fn.receivesThis && (fn.restIndex ?? 255) === 255 &&
			!handlers.has(fn.id) && ret >= 0 && ret < KERNEL_INSTRUCTIONS &&
			code.slice(0, ret).every(([opcode, , b]) => KERNEL_OPERATIONS.has(opcode) && (opcode !== 0 || scalarConstant(compiler.constants[b])));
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
	return { arity, handlers, kernel, property };
}

/** A constant the AOT types as Number, Bool or a native primitive (constant_kind). */
const scalarConstant = value => typeof value === 'number' || typeof value === 'boolean' ||
	(value !== null && typeof value === 'object' && Number.isInteger(value.primitive) && typeof value.bits === 'string');

/**
 * Registers that may have a use requirement (`requirements` in
 * aot/src/scalar.rs, a subset of these): an operand of arithmetic, comparison,
 * NOT, a branch, a PRIMITIVE operation or a possible kernel call, or the source
 * of a MOVE whose destination has one. A register without one keeps an empty
 * requirement however many such values share it.
 */
function requiredRegisters(code, registers, kernel) {
	const required = new Uint8Array(registers);
	for (const [opcode, a, b, c] of code) {
		if (opcode >= 4 && opcode <= 11) { required[b] = 1; required[c] = 1; }
		else if (opcode === 12 || opcode === 13) required[b] = 1;
		else if (opcode === 15) required[a] = 1;
		else if (opcode === 60) { required[b] = 1; if (!unaryPrimitive((c >>> 8) & 255)) required[c >>> 16] = 1; }
		else if (opcode === 33 && kernel[b]) { const args = window(c); if (args) for (let i = 0; i < args.count; i++) required[args.base + i] = 1; }
	}
	for (let changed = true; changed;) {
		changed = false;
		for (const [opcode, a, b] of code) if (opcode === 3 && required[a] && !required[b]) { required[b] = 1; changed = true; }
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
 * dynamic only while its register has no use requirement.
 */
function opaqueRegisters(code, registers, constants, info, required, arity) {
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
			else if (opcode === 54) result = b !== 7 || !required[a];
			else result = OPAQUE.has(opcode);
			if (!result) continue;
			for (const register of writes(instruction)) if (!opaque[register]) { opaque[register] = 1; changed = true; }
		}
	}
	return opaque;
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
	for (const [opcode, a, b] of code) if ((opcode === 54 && b === 7) || (opcode === 33 && info.property[b])) guarded[a] = 1;
	for (let changed = true; changed;) {
		changed = false;
		for (const [opcode, a, b] of code) if (opcode === 3 && guarded[b] && !guarded[a]) { guarded[a] = 1; changed = true; }
	}
	return guarded;
}

/**
 * Allocate one function. Returns the physical register count and the renamed
 * instructions and handler registers, or undefined to keep the virtual layout.
 */
export function allocateFunction(fn, compiler, info = information(compiler)) {
	const code = fn.instructions, registers = fn.registers;
	if (fn.fixedRegisters || registers <= 1 || !code.every(([opcode]) => KNOWN.has(opcode))) return;
	const handlers = info.handlers.get(fn.id) ?? [];
	const arity = info.arity.get(fn.id) ?? 0;
	const reps = compiler.packageVersion === 38 ? registerRepresentations(fn, compiler.constants, arity, handlers) : undefined;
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
	for (const handler of handlers) shared[handler.catchRegister] = 0;
	// Argument windows must stay contiguous: adjacent members of one window
	// form a unit that is placed as a whole.
	const joined = new Uint8Array(registers);
	for (const [opcode, , , c] of code) {
		const args = WINDOWS.has(opcode) ? window(c) : undefined;
		if (args) for (let i = args.base; i < args.base + args.count - 1; i++) joined[i] = 1;
	}
	const used = new Uint8Array(registers);
	for (let register = 0; register < registers; register++) used[register] = first[register] >= 0 ? 1 : 0;
	for (const handler of handlers) used[handler.catchRegister] = 1;
	// Parameters, and any window that includes one, keep their virtual numbers.
	let fixed = arity;
	for (let start = 0; start < registers;) {
		let end = start;
		while (joined[end]) end++;
		if (start < arity) fixed = Math.max(fixed, end + 1);
		start = end + 1;
	}
	const map = new Int32Array(registers).fill(-1);
	for (let register = 0; register < fixed; register++) map[register] = register;
	const units = [];
	for (let start = fixed; start < registers;) {
		let end = start;
		while (joined[end]) end++;
		let low = Infinity, high = -1, kind = -1, live = false;
		for (let register = start; register <= end; register++) {
			if (!used[register]) continue;
			live = true;
			kind = kind === -1 || kind === shared[register] ? shared[register] : 0;
			if (first[register] >= 0) { low = Math.min(low, first[register]); high = Math.max(high, last[register]); }
		}
		if (live) units.push({ start, size: end - start + 1, low: low === Infinity ? 0 : low, high: Math.max(high, 0), kind: Math.max(kind, 0) });
		start = end + 1;
	}
	units.sort((left, right) => left.low - right.low || left.start - right.start);
	// Physical registers keep one class for the whole function. A shared
	// register records when its current value ends; an own register (class 0)
	// is never reused.
	const busy = [], classes = [], physicalReps = [];
	for (let register = 0; register < fixed; register++) { busy.push(Infinity); classes.push(0); }
	for (const unit of units) {
		let base = busy.length;
		if (unit.kind) {
			for (let candidate = fixed; candidate < busy.length; candidate++) {
				let fits = true;
				for (let i = 0; i < unit.size && candidate + i < busy.length; i++)
					if (classes[candidate + i] !== unit.kind || !(busy[candidate + i] < unit.low) ||
						(reps && physicalReps[candidate + i] !== reps[unit.start + i])) { fits = false; break; }
				if (fits) { base = candidate; break; }
			}
		}
		for (let i = 0; i < unit.size; i++) {
			busy[base + i] = unit.kind ? unit.high : Infinity;
			classes[base + i] = unit.kind;
			if (reps) physicalReps[base + i] = reps[unit.start + i];
			map[unit.start + i] = base + i;
		}
	}
	const count = Math.max(1, busy.length);
	if (count >= registers) return;
	return {
		registers: count,
		instructions: code.map(instruction => rename(instruction, map)),
		handlers: handlers.map(handler => [handler, map[handler.catchRegister]]),
	};
}

/** Allocate every function of a compiled program in place. */
export function allocateRegisters(compiler, { enabled = process.env.SILICTS_REGISTER_ALLOCATION !== '0', report = process.env.SILICTS_REGISTER_REPORT === '1' } = {}) {
	const info = enabled ? information(compiler) : undefined;
	for (const fn of compiler.functions) {
		const result = enabled ? allocateFunction(fn, compiler, info) : undefined;
		if (report) console.error(`registers ${compiler.constants[fn.name]}: ${fn.registers} virtual, ${result?.registers ?? fn.registers} allocated`);
		if (result) {
			fn.virtualRegisters = fn.registers;
			fn.registers = result.registers;
			fn.instructions = result.instructions;
			for (const [handler, register] of result.handlers) handler.catchRegister = register;
		}
		if (fn.registers > MAX_REGISTERS) {
			const name = compiler.constants[fn.name];
			compiler.fail(fn.sourceNode ?? compiler.sourceFile, `Function ${typeof name === 'string' && name ? `'${name}' ` : ''}needs ${fn.registers} registers${result ? ' after register allocation' : ''}; the limit is ${MAX_REGISTERS}. Split it into smaller functions.`);
		}
	}
}
