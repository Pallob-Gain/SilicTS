// SilicTS bytecode operand roles. Project license not selected.
import { CALL_DISCARD, OP, writes, writesA } from './opcodes.mjs';
import { unaryMachineOp } from './numeric-bytecode.mjs';

// Operand roles mirror the verifier in runtime/src/lib.rs (writes, reads,
// arguments and successors). A new opcode must be added here before it can be
// allocated; an unknown opcode leaves its function unallocated.
export const KNOWN = new Set(Object.values(OP));
const READS_A = new Set([2, 15, 16, 18, 19, 22, 27, 28, 39, 47, OP.UNWRAP, OP.FIELD_SET, OP.SEQ_SET]);
const READS_B = new Set([3, 12, 13, 17, 23, 24, 25, 26, 30, 32, 4, 5, 6, 7, 8, 9, 10, 11, 31, 56,
	38, 39, 40, 42, 43, 44, 45, 46, 50, 51, 52, 57, 58, 60, 63, OP.TAG_TEST, OP.BOX, OP.UNBOX, OP.FIELD_GET, OP.FIELD_SET, OP.SEQ_GET, OP.SEQ_SET, OP.SEQ_AT, OP.SEQ_OP,
	OP.FUNCTION_TEST, OP.CLOSURE_CAPTURE]);
const READS_C = new Set([4, 5, 6, 7, 8, 9, 10, 11, 31, 56, OP.SEQ_GET, OP.SEQ_SET, OP.SEQ_AT]);
export const WINDOWS = new Set([33, 35, 36, 40, 41, 53, 54, 55, 57, 58, 59, 61, 64, OP.STRUCT_NEW]);

// VALUE_OP selectors that only read objects or change an array, a Map or a
// Set. `keeps_bodies` in aot/src/scalar/views.rs has the same list.
export const VALUE_READS = new Set([1, 3, 5, 6, 7, ...Array.from({ length: 13 }, (_, i) => 32 + i), ...Array.from({ length: 13 }, (_, i) => 160 + i)]);

export const window = c => {
	const count = c >>> 16;
	return count ? { base: c & 0xffff, count } : undefined;
};

// Instructions with a normal successor and an exceptional edge to the handler.
const CAUGHT = new Set([33, 40, 42, 43, 56, 57, 58, 61, 64]);
/** Whether a handler can receive an error of this instruction. A failing typed JSON.parse<T> enters it before writing its result. */
export const catchable = ([op, , b]) => CAUGHT.has(op) || (op === OP.VALUE_OP && b === 209);

/** Whether the AWAIT after an ASYNC_CALL is the only reader of its Promise. */
export function awaitedOnce(code, handlers, pc) {
	const promise = code[pc][1], [op, result, operand] = code[pc + 1] ?? [];
	if (op !== OP.AWAIT || operand !== promise) return false;
	for (const [at, instruction] of code.entries())
		if (at !== pc && (instruction[0] === OP.JUMP || instruction[0] === OP.JUMP_FALSE) && instruction[3] === pc + 1) return false;
	const seen = new Uint8Array(code.length), work = [];
	const visit = at => { if (at < code.length && !seen[at]) { seen[at] = 1; work.push(at); } };
	const caught = at => { for (const handler of handlers) if (at >= handler.start && at < handler.end) visit(handler.catchPC); };
	caught(pc + 1);
	if (result !== promise) visit(pc + 2);
	while (work.length) {
		const at = work.pop(), instruction = code[at], [opcode, , , target] = instruction;
		if (reads(instruction).includes(promise)) return false;
		if (opcode === OP.THROW || catchable(instruction)) caught(at);
		if (writes(instruction).includes(promise)) continue;
		if (opcode === OP.JUMP || opcode === OP.JUMP_FALSE) visit(target);
		if (![OP.JUMP, OP.RETURN, OP.THROW, OP.PANIC].includes(opcode)) visit(at + 1);
	}
	return true;
}

/** The registers that an instruction reads, including its argument window. */
export function reads(instruction) {
	const [opcode, a, b, c] = instruction, result = [];
	if (READS_A.has(opcode)) result.push(a);
	if (READS_B.has(opcode) || (opcode === 37 && b !== 65535)) result.push(b);
	if (READS_C.has(opcode)) result.push(c);
	// SEQ_OP stores a mode and a one-based source register. Zero reads length.
	if (opcode === OP.SEQ_OP && c !== 0) result.push((c & 0xffff) - 1);
	if (opcode === 46) result.push(c & 0xffff);
	if (opcode === 60 && !unaryMachineOp((c >>> 8) & 255)) result.push(c >>> 16);
	const args = WINDOWS.has(opcode) ? window(opcode === OP.CALL ? c & ~CALL_DISCARD : c) : undefined;
	if (args) for (let i = 0; i < args.count; i++) result.push(args.base + i);
	return result;
}

/** The instruction with every register operand replaced through `map`. */
export function rename(instruction, map) {
	const [opcode, a, b, c] = instruction;
	const next = [opcode, a, b, c];
	if (writesA(opcode) || READS_A.has(opcode)) next[1] = map[a];
	if (READS_B.has(opcode) || (opcode === 37 && b !== 65535)) next[2] = map[b];
	if (READS_C.has(opcode)) next[3] = map[c];
	else if (opcode === OP.SEQ_OP && c !== 0) next[3] = (c & 0xffff0000) | (map[(c & 0xffff) - 1] + 1);
	else if (opcode === 46 || opcode === 63) next[3] = ((c & 0xffff0000) | map[c & 0xffff]) >>> 0;
	else if (opcode === 60 && !unaryMachineOp((c >>> 8) & 255)) next[3] = ((map[c >>> 16] << 16) | (c & 0xffff)) >>> 0;
	else if (WINDOWS.has(opcode) && window(c)) next[3] = ((c & 0xffff0000) | map[c & 0xffff]) >>> 0;
	return next;
}
