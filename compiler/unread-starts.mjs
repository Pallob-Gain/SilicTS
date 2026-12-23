// SilicTS variables that are declared without a value. Project license not selected.
import { OP, writes } from './opcodes.mjs';
import { KNOWN, reads } from './operands.mjs';

const CANDIDATES = 256, REGISTER_LIMIT = 4096;

/**
 * `let z: i32;` stores undefined first. If every path writes z before a read,
 * that store has no reader, but it still makes the variable untyped. Give the
 * store a register of its own. The search follows the bytecode, because an
 * exhaustive switch has a path that TypeScript does not count. The number and
 * the order of the instructions stay the same, and native code recognizes the
 * unread pair.
 */
export function dropUnreadStarts(fn, constants, arity, handlers) {
	const code = fn.instructions, only = new Map(), found = [];
	// These functions keep one slot for each register, so a new one costs a slot.
	if (fn.fixedRegisters || code.some(([op]) => !KNOWN.has(op))) return false;
	for (const [pc, instruction] of code.entries())
		for (const register of writes(instruction)) only.set(register, only.has(register) ? -1 : pc);
	for (const [pc, [op, to, from, c]] of code.entries()) {
		if (op !== OP.MOVE || c || to === from || to < arity || from < arity || only.get(to) === pc) continue;
		const source = code[only.get(from)];
		if (source?.[0] === OP.CONST && constants[source[2]] === undefined) found.push(pc);
	}
	let changed = false;
	for (const store of found.slice(0, CANDIDATES)) {
		if (fn.registers >= REGISTER_LIMIT) break;
		const variable = code[store][1];
		const seen = new Uint8Array(code.length), pending = [store + 1];
		let read = false;
		while (!read && pending.length) {
			const pc = pending.pop();
			if (pc >= code.length || seen[pc]) continue;
			seen[pc] = 1;
			const instruction = code[pc], [op, , , target] = instruction;
			if (reads(instruction).includes(variable)) { read = true; break; }
			// A failing instruction can enter the handler before it writes.
			for (const handler of handlers) if (pc >= handler.start && pc < handler.end) pending.push(handler.catchPC);
			if (writes(instruction).includes(variable)) continue;
			if (op === OP.JUMP || op === OP.JUMP_FALSE) pending.push(target);
			if (op !== OP.JUMP && op !== OP.RETURN && op !== OP.THROW && op !== OP.PANIC) pending.push(pc + 1);
		}
		if (read) continue;
		code[store][1] = fn.registers++;
		changed = true;
	}
	return changed;
}
