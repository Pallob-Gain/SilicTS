// SilicTS bytecode operand roles. Project license not selected.
import { CALL_DISCARD, OP, writesA } from './opcodes.mjs';
import { unaryMachineOp } from './numeric-bytecode.mjs';

// Operand roles mirror the verifier in runtime/src/lib.rs (writes, reads,
// arguments and successors). A new opcode must be added here before it can be
// allocated; an unknown opcode leaves its function unallocated.
export const KNOWN = new Set(Object.values(OP));
const READS_A = new Set([2, 15, 16, 18, 19, 22, 27, 28, 39, 47, OP.UNWRAP, OP.FIELD_SET, OP.SEQ_SET]);
const READS_B = new Set([3, 12, 13, 17, 23, 24, 25, 26, 30, 32, 4, 5, 6, 7, 8, 9, 10, 11, 31, 56,
	38, 39, 40, 42, 43, 44, 45, 46, 50, 51, 52, 57, 58, 60, 63, OP.TAG_TEST, OP.BOX, OP.UNBOX, OP.FIELD_GET, OP.FIELD_SET, OP.SEQ_GET, OP.SEQ_SET, OP.SEQ_AT, OP.SEQ_OP]);
const READS_C = new Set([4, 5, 6, 7, 8, 9, 10, 11, 31, 56, OP.SEQ_GET, OP.SEQ_SET, OP.SEQ_AT]);
export const WINDOWS = new Set([33, 35, 36, 40, 41, 53, 54, 55, 57, 58, 59, 61, 64, OP.STRUCT_NEW]);

// VALUE_OP selectors that only read objects or change an array, a Map or a
// Set. `keeps_bodies` in aot/src/scalar/views.rs has the same list.
export const VALUE_READS = new Set([1, 3, 5, 6, 7, ...Array.from({ length: 13 }, (_, i) => 32 + i), ...Array.from({ length: 13 }, (_, i) => 160 + i)]);

export const window = c => {
	const count = c >>> 16;
	return count ? { base: c & 0xffff, count } : undefined;
};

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
