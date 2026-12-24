// SilicTS exits of code that only an error can enter. Project license not selected.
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
 * Give every way from code that only an error reaches back to the other code a
 * jump of its own. The values that only the error left in registers end there
 * (`runtime/src/typed/error_paths.rs`). An instruction cannot release a value
 * that it reads itself, and a release in a loop would run in every pass.
 */
export function splitErrorExits(compiler, fn, handlers) {
	const code = fn.instructions;
	if (!handlers.length || !fn.expanded && !code.some(([op]) => op === OP.AWAIT)) return;
	const usual = reached(code, [0]), late = reached(code, handlers.map(handler => handler.catchPC)).map((seen, pc) => seen && !usual[pc]);
	const ends = pc => [OP.JUMP, OP.RETURN, OP.THROW, OP.PANIC].includes(code[pc][0]);
	const joins = pc => late[pc] && usual[pc + 1] && !ends(pc), jumps = new Map();
	for (const [pc, [op, , , target]] of code.entries()) {
		if (!late[pc] || op !== OP.JUMP_FALSE || !usual[target]) continue;
		// The jump lies behind all loops, where nothing runs into it.
		let at = pc;
		for (;;) {
			while (!ends(at) && !joins(at)) at++;
			const last = code.findLastIndex(([op, , , to], end) => op === OP.JUMP && to <= at && end >= at && late[end] && late[to]);
			if (last <= at) break;
			at = last;
		}
		jumps.set(at, [...jumps.get(at) ?? [], code[pc]]);
	}
	const next = [], start = new Uint32Array(code.length + 1), exits = [];
	for (const [pc, instruction] of code.entries()) {
		start[pc] = next.length;
		next.push(instruction);
		if (joins(pc)) next.push([OP.JUMP, 0, 0, pc + 1]);
		for (const branch of jumps.get(pc) ?? []) {
			exits.push([branch, next.length]);
			next.push([OP.JUMP, 0, 0, branch[3]]);
		}
	}
	if (next.length === code.length) return;
	start[code.length] = next.length;
	replaceCode(compiler, fn, next, start, handlers, undefined, pc => start[pc]);
	for (const [branch, at] of exits) branch[3] = at;
	if (fn.readChecks) fn.readChecks = new Map([...fn.readChecks].map(([pc, rep]) => [start[pc], rep]));
}
