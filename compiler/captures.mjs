// SilicTS captures of constant variables. Project license not selected.
import { OP, writes } from './opcodes.mjs';
import { reads } from './operands.mjs';
import { capturedCells } from './cells.mjs';
import { removeCopies } from './scalar-copies.mjs';
import { hostEntries } from './types.mjs';

const EMPTY = 1, ASSIGNED = 2;

/**
 * Whether one register always holds an assigned cell where it is used, and an
 * unassigned one where it is stored. Each cell then has a single value from
 * its first use on. A handler can start before or after each instruction in
 * its range.
 */
function constantCell(code, handlers, register, parameter) {
	const states = new Uint8Array(code.length + 1);
	states[0] = parameter ? ASSIGNED : 0;
	const after = ([op, a, b], state) => a !== register ? state :
		op === OP.CELL ? b === 65535 ? EMPTY : ASSIGNED : op === OP.CELL_SET || op === OP.MOVE || op === OP.CLOSURE_CAPTURE ? ASSIGNED : state;
	for (let changed = true; changed;) {
		changed = false;
		const flow = (target, state) => {
			if ((states[target] | state) === states[target]) return;
			states[target] |= state;
			changed = true;
		};
		for (const [pc, instruction] of code.entries()) {
			const [op, , , target] = instruction, next = after(instruction, states[pc]);
			if (op === OP.JUMP || op === OP.JUMP_FALSE) flow(target, next);
			if (op !== OP.JUMP && op !== OP.RETURN && op !== OP.THROW && op !== OP.PANIC) flow(pc + 1, next);
			for (const handler of handlers)
				if (pc >= handler.start && pc < handler.end) flow(handler.catchPC, states[pc] | next);
		}
	}
	return code.every((instruction, pc) => {
		if (instruction[0] === OP.CELL_SET && instruction[1] === register) return !(states[pc] & ASSIGNED);
		return !(states[pc] & EMPTY) || !reads(instruction).includes(register);
	});
}

/** Compute a stored value directly in the register of its variable. */
function joinStores(code, handlers, stores, remove) {
	const uses = new Map(), entered = new Set(handlers.flatMap(handler => [handler.start, handler.end, handler.catchPC]));
	for (const instruction of code) {
		for (const register of reads(instruction)) uses.set(register, (uses.get(register) ?? 0) + 1);
		if (instruction[0] === OP.JUMP || instruction[0] === OP.JUMP_FALSE) entered.add(instruction[3]);
	}
	for (const pc of stores) {
		const [, variable, value] = code[pc], producer = code[pc - 1];
		if (!producer || entered.has(pc) || remove.has(pc - 1) || uses.get(value) !== 1) continue;
		const written = writes(producer);
		if (written.length !== 1 || written[0] !== value || producer[1] !== value || reads(producer).includes(variable)) continue;
		producer[1] = variable;
		remove.add(pc);
	}
}

/**
 * Pass the value of a captured variable instead of its cell if no function can
 * see the cell before its only assignment. Most `const` bindings and unchanged
 * parameters qualify. The capture then keeps the type of its value, and a read
 * needs no cell. The order of all effects stays the same.
 */
export function captureValues(compiler) {
	const { functions } = compiler;
	const arity = functions.map(() => 0), handlers = functions.map(() => []);
	for (const item of compiler.callables ?? []) arity[item.fn] = item.arity;
	for (const handler of compiler.handlers ?? []) handlers[handler.function].push(handler);
	const cells = capturedCells(functions, arity, handlers, hostEntries(compiler));
	if (!cells) return;
	const mutable = new Uint8Array(cells.count);
	for (const [id, fn] of functions.entries()) {
		const slots = cells.of[id], owned = new Set();
		for (const [op, a] of fn.instructions) {
			if ((op !== OP.CELL && op !== OP.CELL_SET) || slots[a] < 0) continue;
			if (fn.fixedRegisters) mutable[slots[a]] = 1;
			owned.add(a);
		}
		for (const register of owned)
			if (!mutable[slots[register]] && !constantCell(fn.instructions, handlers[id], register, register < arity[id])) mutable[slots[register]] = 1;
	}
	for (const [id, fn] of functions.entries()) {
		const constant = register => cells.of[id][register] >= 0 && !mutable[cells.of[id][register]];
		const remove = new Set(), stores = [];
		for (const [pc, instruction] of fn.instructions.entries()) {
			const [op, a, b] = instruction;
			if (op === OP.CELL && constant(a)) {
				if (b === 65535) remove.add(pc);
				else {
					instruction[0] = OP.MOVE;
					stores.push(pc);
				}
			} else if (op === OP.CELL_SET && constant(a)) {
				instruction[0] = OP.MOVE;
				stores.push(pc);
			} else if (op === OP.CELL_GET && constant(b)) instruction[0] = OP.MOVE;
		}
		joinStores(fn.instructions, handlers[id], stores, remove);
		removeCopies(compiler, fn, {}, handlers[id], remove);
	}
}
