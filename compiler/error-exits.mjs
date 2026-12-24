// SilicTS exits of loops that only an error can enter. Project license not selected.
import { OP } from './opcodes.mjs';
import { replaceCode } from './checked-operands.mjs';

/** The instructions that can follow an instruction without an error. */
function following([op, , , target], pc) {
	if (op === OP.JUMP) return [target];
	if (op === OP.JUMP_FALSE) return [pc + 1, target];
	return op === OP.RETURN || op === OP.THROW || op === OP.PANIC ? [] : [pc + 1];
}
function reached(code, from) {
	const seen = new Uint8Array(code.length + 1), work = [...from];
	while (work.length) {
		const pc = work.pop();
		if (pc >= code.length || seen[pc]) continue;
		seen[pc] = 1;
		work.push(...following(code[pc], pc));
	}
	return seen;
}

/**
 * Give the exit of a loop in a handler a jump of its own if it leads to code
 * that runs without an error. The values that only the error left in registers
 * end there (`runtime/src/typed/error_paths.rs`). In the loop, their release
 * would run in every pass.
 */
export function splitErrorExits(compiler, fn, handlers) {
	const code = fn.instructions;
	if (!handlers.length || !code.some(([op, , , target], pc) => op === OP.JUMP && target <= pc)) return;
	const usual = reached(code, [0]), added = new Map();
	for (const [pc, [op, , , target]] of code.entries()) {
		if (op !== OP.JUMP_FALSE || usual[pc] || !usual[target] || !reached(code, following(code[pc], pc))[pc]) continue;
		// The jump follows the loop. Nothing runs into it.
		const end = code.findLastIndex(([op, , , to], at) => op === OP.JUMP && to <= pc && at >= pc && !usual[at]);
		if (end < 0 || target > pc && target <= end) continue;
		added.set(end, [...added.get(end) ?? [], code[pc]]);
	}
	if (!added.size) return;
	const next = [], start = new Uint32Array(code.length + 1), exits = [];
	for (const [pc, instruction] of code.entries()) {
		start[pc] = next.length;
		next.push(instruction);
		for (const branch of added.get(pc) ?? []) {
			exits.push([branch, next.length]);
			next.push([OP.JUMP, 0, 0, branch[3]]);
		}
	}
	start[code.length] = next.length;
	replaceCode(compiler, fn, next, start, handlers);
	for (const [branch, at] of exits) branch[3] = at;
	if (fn.readChecks) fn.readChecks = new Map([...fn.readChecks].map(([pc, rep]) => [start[pc], rep]));
}
