// SilicTS jumps that hold the releases of error paths and loop entries. Project license not selected.
import { OP } from './opcodes.mjs';
import { replaceCode } from './checked-operands.mjs';
import { COLLECTION } from './collections.mjs';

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
 * The heads of the loops with an await that get a jump of their own in front
 * of them. The instruction before a loop can be part of another loop, or use
 * the values that end there. The creation of an iterator stays next to its
 * loop: native code can run the two without an iterator.
 */
function waitingHeads(code) {
	const awaits = new Uint32Array(code.length + 1), ends = new Map();
	for (const [pc, [op, , , target]] of code.entries()) {
		awaits[pc + 1] = awaits[pc] + (op === OP.AWAIT);
		if ((op === OP.JUMP || op === OP.JUMP_FALSE) && target <= pc) ends.set(target, pc);
	}
	const creates = pc => pc >= 0 && code[pc][0] === OP.VALUE_OP && code[pc][2] === COLLECTION.ITERATOR;
	return new Set([...ends].filter(([head, end]) => awaits[end + 1] > awaits[head] && !creates(head - 1)).map(([head]) => head));
}

/**
 * Give every way from code that only an error reaches back to the other code a
 * jump of its own. The values that only the error left in registers end there
 * (`runtime/src/typed/error_paths.rs`). An instruction cannot release a value
 * that it reads itself, and a release in a loop would run in every pass. For
 * the same reasons, the entry of a loop with an await gets a jump as well.
 */
export function splitReleases(compiler, fn, handlers) {
	const code = fn.instructions, waits = code.some(([op]) => op === OP.AWAIT);
	if (!waits && !(fn.expanded && handlers.length)) return;
	const heads = waits ? waitingHeads(code) : new Set();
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
	const next = [], start = new Uint32Array(code.length + 1), exits = [], again = [];
	const own = pc => start[pc] + heads.has(pc);
	for (const [pc, instruction] of code.entries()) {
		start[pc] = next.length;
		// The passes of the loop go past the jump.
		if (heads.has(pc)) next.push([OP.JUMP, 0, 0, pc]), again.push([next.at(-1), pc]);
		const [op, , , target] = instruction;
		if ((op === OP.JUMP || op === OP.JUMP_FALSE) && target <= pc && heads.has(target)) again.push([instruction, target]);
		next.push(instruction);
		if (joins(pc)) next.push([OP.JUMP, 0, 0, pc + 1]);
		for (const branch of jumps.get(pc) ?? []) {
			exits.push([branch, next.length]);
			next.push([OP.JUMP, 0, 0, branch[3]]);
		}
	}
	// These jumps only save work. They must not make a function too long.
	if (next.length === code.length || next.length > 49152) return;
	start[code.length] = next.length;
	replaceCode(compiler, fn, next, start, handlers, undefined, own);
	for (const [branch, at] of exits) branch[3] = at;
	for (const [branch, head] of again) branch[3] = own(head);
	if (fn.readChecks) fn.readChecks = new Map([...fn.readChecks].map(([pc, rep]) => [own(pc), rep]));
}
