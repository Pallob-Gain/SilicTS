// SilicTS removal of handlers that no error can reach. Project license not selected.
import { OP, writes } from './opcodes.mjs';
import { catchable } from './operands.mjs';
import { removeCopies } from './scalar-copies.mjs';

/** The innermost handler around an instruction. */
export const around = (handlers, pc) => handlers.reduce((best, handler) => pc >= handler.start && pc < handler.end &&
	(!best || handler.end - handler.start < best.end - best.start) ? handler : best, undefined);

/** The instructions that can run, the handlers that can receive an error and whether an error can leave the function. */
function follow(fn, handlers, fails) {
	const code = fn.instructions, seen = new Uint8Array(code.length), used = new Set(), work = [];
	let escapes = false;
	const visit = pc => { if (pc < code.length && !seen[pc]) { seen[pc] = 1; work.push(pc); } };
	visit(0);
	while (work.length) {
		const pc = work.pop(), instruction = code[pc], [op, , target, to] = instruction;
		if (op === OP.THROW || (op === OP.CALL ? fails[target] : catchable(instruction))) {
			const handler = around(handlers, pc);
			if (handler) { used.add(handler); visit(handler.catchPC); } else escapes = true;
		}
		if (op === OP.JUMP || op === OP.JUMP_FALSE) visit(to);
		if (op !== OP.JUMP && op !== OP.RETURN && op !== OP.THROW && op !== OP.PANIC) visit(pc + 1);
	}
	return { seen, used, escapes };
}

/** For each function, whether an error can leave it. A call can fail only if its target can. */
export function failingFunctions(functions, owned) {
	const fails = functions.map(() => false);
	for (let changed = true; changed;) {
		changed = false;
		for (const [id, fn] of functions.entries())
			if (!fails[id] && follow(fn, owned[id], fails).escapes) fails[id] = changed = true;
	}
	return fails;
}

/**
 * Remove each handler that no error can reach and the code that only it could
 * enter. The function then compiles like one without `try`. A panic ends the
 * program and enters no handler.
 * The instructions in `idleState` of a function write the state of a `finally`
 * block that no code reads.
 */
export function dropIdleHandlers(compiler) {
	const { functions } = compiler;
	if (!compiler.handlers?.length) return;
	const owned = functions.map(() => []);
	for (const handler of compiler.handlers) owned[handler.function].push(handler);
	const fails = failingFunctions(functions, owned), idle = new Set();
	for (const [id, fn] of functions.entries()) {
		if (!owned[id].length) continue;
		const code = fn.instructions, { seen, used } = follow(fn, owned[id], fails), remove = new Set();
		for (const handler of owned[id]) if (!used.has(handler)) idle.add(handler);
		for (const [pc, instruction] of code.entries())
			if (!seen[pc] || fn.idleState?.has(instruction)) remove.add(pc);
		// A jump over removed code only leads to the next instruction.
		for (const [pc, [op, , , target]] of code.entries())
			if (op === OP.JUMP && target > pc && !remove.has(pc) && code.slice(pc + 1, target).every((_, i) => remove.has(pc + 1 + i))) remove.add(pc);
		if (remove.size === code.length) continue;
		// These stores can have been the only ones of a type.
		compiler.droppedHandlers ||= code.some((instruction, pc) => !seen[pc] && (instruction[0] === OP.CELL_SET || writes(instruction).length));
		removeCopies(compiler, fn, {}, owned[id].filter(handler => used.has(handler)), remove);
	}
	if (idle.size) compiler.handlers = compiler.handlers.filter(handler => !idle.has(handler));
}
