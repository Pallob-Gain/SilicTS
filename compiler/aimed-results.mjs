// SilicTS results that go straight to their variable. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';
import { catchable, reads } from './operands.mjs';
import { RECORD_REP } from './numeric-bytecode.mjs';
import { LEAVES, removeCopies } from './scalar-copies.mjs';
import { aimsKey } from './crowded-records.mjs';

// Operations that write one managed result after they have read all operands.
const PRODUCERS = new Set([OP.CONST, OP.STRUCT_NEW, OP.CALL, OP.VALUE_OP, OP.FIELD_GET, OP.INVOKE, OP.CELL_GET, OP.MOVE, OP.ADD, OP.TEXT, OP.SEQ_GET]);
// Native code computes these faster for a place that holds only text.
const TEXTS = new Set([OP.VALUE_OP, OP.TEXT, OP.SEQ_GET]);
const DISTANCE = 48;

/** Whether a register of type `to` can take the result of type `from` without a conversion. */
const holds = (to, from) => to === from ? to === REP.STRING || to === REP.DYN || to >= RECORD_REP :
	to === REP.DYN && (from === REP.STRING || from >= RECORD_REP);

/**
 * A managed result that is only copied into a variable goes there directly. The
 * copy would retain and release one reference. The result has one definition
 * and one use, both in the same block. In between, nothing reads or writes the
 * variable and nothing can fail for a handler, which could still see its old
 * value. An operation that fails has not written its result yet. The copy can
 * also stand behind the handlers of a `try` block if only the jump from the end
 * of the block leads there.
 */
export function aimResults(compiler, fn, reps, info, boundary) {
	const code = fn.instructions;
	if (fn.fixedRegisters || fn.generator || !code.some(([op]) => op === OP.MOVE) || compiler.closedHelpers?.has(aimsKey(compiler, fn))) return false;
	const handlers = info.handlers.get(fn.id) ?? [], arity = info.arity.get(fn.id) ?? 0;
	const defs = new Uint32Array(fn.registers), uses = new Uint32Array(fn.registers), split = new Set(), remove = new Set();
	const jumps = new Map();
	for (const { start, end, catchPC, catchRegister } of handlers) {
		split.add(start).add(end).add(catchPC);
		jumps.set(start, -1).set(catchPC, -1);
		defs[catchRegister]++;
	}
	for (const [pc, instruction] of code.entries()) {
		if (instruction[0] === OP.JUMP || instruction[0] === OP.JUMP_FALSE) {
			split.add(instruction[3]);
			jumps.set(instruction[3], jumps.has(instruction[3]) || instruction[0] !== OP.JUMP ? -1 : pc);
		}
		for (const register of reads(instruction)) uses[register]++;
		for (const register of writes(instruction)) defs[register]++;
	}
	// A later check belongs to the instruction or the register that it names.
	const named = new Set((fn.scalarReads ?? []).map(({ value }) => value)), checked = new Set((fn.scalarReads ?? []).map(({ op }) => op));
	// The instruction in front of this one on the only way to it, or a negative number.
	const before = pc => !split.has(pc) ? pc - 1 : LEAVES.has(code[pc - 1]?.[0]) && jumps.get(pc) >= 0 && jumps.get(pc) < pc ? before(jumps.get(pc)) : -1;
	for (const [pc, copy] of code.entries()) {
		const [op, variable, result, transfer] = copy;
		if (op !== OP.MOVE || transfer || variable === result || result < arity || defs[result] !== 1 || uses[result] !== 1 ||
			named.has(result) || checked.has(copy) || !holds(reps[variable], reps[result])) continue;
		for (let at = before(pc), left = DISTANCE; at >= 0 && left > 0; at = before(at), left--) {
			const instruction = code[at];
			if (remove.has(at)) continue;
			if (writes(instruction).includes(result)) {
				if (PRODUCERS.has(instruction[0]) && !(instruction[0] === OP.MOVE && instruction[3]) && !checked.has(instruction) &&
					(reps[variable] === reps[result] || !TEXTS.has(instruction[0]))) {
					instruction[1] = variable;
					remove.add(pc);
				}
				break;
			}
			if (catchable(instruction) || instruction[0] === OP.JUMP || instruction[0] === OP.JUMP_FALSE ||
				reads(instruction).includes(variable) || writes(instruction).includes(variable)) break;
		}
	}
	if (remove.size) fn.aimsResults = true;
	return removeCopies(compiler, fn, boundary, handlers, remove);
}
