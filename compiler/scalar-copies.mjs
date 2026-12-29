// SilicTS local scalar copies. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';
import { VALUE } from './library.mjs';
import { RECORD_REP, unaryMachineOp } from './numeric-bytecode.mjs';

// Run on typed virtual registers, before slot reuse. A promoted constructor
// can have a snapshot per argument, per field and per read. Replace only
// single-use, single-definition copies feeding a machine instruction in
// the same straight-line interval. A mutation ends the source lifetime.
export function foldRecordCopies(compiler, fn, reps, info, boundary, reads) {
	const code = fn.instructions;
	if (!fn.recordSlots?.size && !fn.foldsCopies || fn.fixedRegisters || fn.generator) return false;
	const handlers = info.handlers.get(fn.id) ?? [];
	const arity = info.arity.get(fn.id) ?? 0;
	const defs = new Uint32Array(fn.registers), uses = new Uint32Array(fn.registers);
	const split = new Set();
	for (const h of handlers) {
		// Control falls into a protected range. A copy in front of it may go,
		// but one inside must not leave the range empty.
		split.add(h.end); split.add(h.catchPC);
		defs[h.catchRegister]++;
	}
	for (const ins of code) {
		if (ins[0] === OP.JUMP || ins[0] === OP.JUMP_FALSE) split.add(ins[3]);
		for (const r of reads(ins)) uses[r]++;
		for (const r of writes(ins)) defs[r]++;
	}
	const remove = new Set();
	const source = (pc, reg) => {
		if (reps[reg] !== REP.NUMBER && reps[reg] !== REP.BOOL &&
			!(reps[reg] >= REP.U8 && reps[reg] <= REP.F64)) return reg;
		const changed = new Set();
		for (let j = pc - 1; j >= 0 && j >= pc - 48 && !split.has(j + 1); --j) {
			const [op, dst, input, tag] = code[j];
			if (op !== OP.CONST && op !== OP.PRIMITIVE && op !== OP.MOVE && op !== OP.UNBOX) break;
			if (dst === reg) {
				if (reg < arity || uses[reg] !== 1 || defs[reg] !== 1 || input === reg ||
					changed.has(input) || reps[reg] !== reps[input] ||
					!((op === OP.MOVE && !tag) || (op === OP.UNBOX && tag === reps[input]))) break;
				remove.add(j);
				reg = input;
			}
			changed.add(dst);
		}
		return reg;
	};
	for (const [pc, ins] of code.entries()) {
		if (ins[0] !== OP.PRIMITIVE) continue;
		ins[2] = source(pc, ins[2]);
		if (!unaryMachineOp((ins[3] >>> 8) & 255))
			ins[3] = ((source(pc, ins[3] >>> 16) << 16) | (ins[3] & 0xffff)) >>> 0;
	}
	return removeCopies(compiler, fn, boundary, handlers, remove);
}

// Operations that read a value from the operand itself, not from a window.
// The window of these two tests is that one operand.
const OPERANDS = new Set([OP.MOVE, OP.ADD, OP.EQ, OP.TEXT, OP.CELL_SET, OP.TAG_TEST, OP.BOX, OP.UNBOX,
	OP.FIELD_GET, OP.FIELD_SET, OP.SEQ_GET, OP.SEQ_SET, OP.SEQ_AT, OP.SEQ_OP, OP.FUNCTION_TEST, OP.CLOSURE_CAPTURE]);
const readsOperand = ([op, , selector, last]) => op === OP.VALUE_OP ? selector === VALUE.TRUTHY || selector === VALUE.NULLISH : OPERANDS.has(op) && !(op === OP.MOVE && last);
export const SUSPENDS = new Set([OP.AWAIT, OP.GENERATOR_START, OP.GENERATOR_YIELD]);
/** Control never falls out of these instructions. */
export const LEAVES = new Set([OP.JUMP, OP.RETURN, OP.THROW, OP.PANIC]);
export const FORWARD_LIMIT = 48;

// A managed value copied only for one later operand costs a retain and a
// release, and its second owner prevents an in-place append. Read the source
// instead when it still holds the same value: one definition and one use of
// the copy, no other entry between them and no write to the source. An
// argument slot stays separate, since a callee or a closure can own it. A
// copy that nothing reads, like the receiver of a load that left its loop, goes.
// The way from the end of a `try` block over its handlers has no other entry.
// Copies at its end move in front of the jump, next to the source.
export function forwardOperands(compiler, fn, reps, info, boundary, reads, rename) {
	const code = fn.instructions;
	if (fn.fixedRegisters || !code.some(([op]) => op === OP.MOVE || op === OP.CONST)) return false;
	const handlers = info.handlers.get(fn.id) ?? [];
	const arity = info.arity.get(fn.id) ?? 0;
	const defs = new Uint32Array(fn.registers), uses = new Uint32Array(fn.registers);
	const split = new Set(), jumps = new Uint32Array(code.length + 1);
	for (const h of handlers) {
		split.add(h.end); split.add(h.catchPC);
		jumps[h.catchPC]++;
		defs[h.catchRegister]++;
	}
	for (const ins of code) {
		if (ins[0] === OP.JUMP || ins[0] === OP.JUMP_FALSE) { split.add(ins[3]); jumps[ins[3]]++; }
		for (const r of reads(ins)) uses[r]++;
		for (const r of writes(ins)) defs[r]++;
	}
	const map = Array.from({ length: fn.registers }, (_, r) => r);
	const remove = new Set();
	// The texts that a register holds from the start of the function to its end.
	// `mode === 'auto'` in a loop does not load the text again.
	const held = new Map();
	for (let pc = 0; pc < code.length && !split.has(pc) && !handlers.some(h => h.start === pc); pc++) {
		const [op, r, constant] = code[pc];
		if (LEAVES.has(op) || op === OP.JUMP_FALSE) break;
		if (op === OP.CONST && r >= arity && defs[r] === 1 && reps[r] === REP.STRING && !held.has(constant) &&
			!code.some(ins => ins[0] === OP.MOVE && ins[2] === r && ins[3])) held.set(constant, r);
	}
	for (let pc = 0; pc < code.length; pc++) {
		const [op, copy, from, transfer] = code[pc];
		const source = op === OP.CONST ? held.get(from) ?? copy : from;
		if (op !== OP.MOVE && op !== OP.CONST || remove.has(pc) || transfer || copy === source || copy < arity || defs[copy] !== 1 || uses[copy] > 1 ||
			reps[copy] !== reps[source] || reps[copy] !== REP.STRING && reps[copy] !== REP.DYN && reps[copy] < RECORD_REP) continue;
		if (!uses[copy]) {
			if (op === OP.CONST) continue;
			remove.add(pc);
			continue;
		}
		for (let at = pc + 1, left = FORWARD_LIMIT; at < code.length && left > 0 && !split.has(at); at++, left--) {
			if (code[at][0] === OP.JUMP) {
				let to = code[at][3];
				if (to <= at || jumps[to] !== 1 || !LEAVES.has(code[to - 1][0])) break;
				while (remove.has(to) && !split.has(to + 1)) to++;
				const [next, target, value, moves] = code[to];
				if (op === OP.MOVE && at === pc + 1 && next === OP.MOVE && value === copy && target !== source && !moves && !remove.has(to)) {
					code[pc][1] = target;
					// The new copy can have a single use as well.
					remove.add(to);
					pc--;
					break;
				}
				at = to;
			}
			const ins = code[at];
			if (reads(ins).includes(copy)) {
				if (!readsOperand(ins)) break;
				map[copy] = source;
				code[at].splice(0, 4, ...rename(ins, map));
				map[copy] = copy;
				remove.add(pc);
				break;
			}
			// A transfer empties its source, and a suspended frame can be
			// inspected or disposed through its saved registers.
			if (SUSPENDS.has(ins[0]) || ins[0] === OP.MOVE && ins[3] && ins[2] === source ||
				ins[0] === OP.JUMP || ins[0] === OP.RETURN || ins[0] === OP.THROW || writes(ins).includes(source)) break;
		}
	}
	return removeCopies(compiler, fn, boundary, handlers, remove);
}

// Preserve all alternate entries and diagnostic locations, including
// boundaries inserted by the independent tag analysis.
export function removeCopies(compiler, fn, boundary, handlers, remove) {
	const code = fn.instructions;
	if (!remove.size) return false;
	const positions = new Uint32Array(code.length + 1);
	for (let pc = 0; pc < code.length; ++pc) positions[pc + 1] = positions[pc] + !remove.has(pc);
	fn.instructions = code.filter((_, pc) => !remove.has(pc));
	for (const ins of fn.instructions) if (ins[0] === OP.JUMP || ins[0] === OP.JUMP_FALSE) ins[3] = positions[ins[3]];
	for (const h of handlers) {
		h.start = positions[h.start]; h.end = positions[h.end]; h.catchPC = positions[h.catchPC];
	}
	if (boundary.code === code) {
		boundary.code = fn.instructions;
		boundary.boxes = boundary.boxes.filter(pc => !remove.has(pc)).map(pc => positions[pc]);
	}
	if (fn.implicitReturns) fn.implicitReturns = fn.implicitReturns.map(pc => positions[pc]);
	if (fn.scalarReads) fn.scalarReads = fn.scalarReads.filter(r => !remove.has(r.pc)).map(r => ({ ...r, pc: positions[r.pc] }));
	compiler.sourceMap?.remapPCs(fn.id, positions);
	return true;
}
