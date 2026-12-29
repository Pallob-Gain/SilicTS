// SilicTS representations of captured variables. Project license not selected.
import { CALL_DISCARD, OP, REP, writes } from './opcodes.mjs';
import { reads, window } from './operands.mjs';

const CALLS = new Set([OP.CALL, OP.ASYNC_CALL, OP.GENERATOR_CALL, OP.CLOSURE]);

/**
 * The captured variables whose cells never leave the registers that create,
 * copy, pass, read and write them. Registers that can hold the same cell form
 * one class. A class stays open if any of its registers has another use or
 * another producer, for example a host argument or a caught error. A cell of a
 * closed class is then reached only through the registers of that class, so
 * its writes are all known. The verifier repeats this in typed/cells.rs.
 */
export function capturedCells(functions, arity, handlers, external) {
	if (!functions.some(fn => fn.instructions.some(([op]) => op === OP.CELL))) return;
	const base = [0];
	for (const fn of functions) base.push(base.at(-1) + Math.max(fn.registers, 1));
	const parent = Int32Array.from({ length: base.at(-1) }, (_, i) => i);
	const created = new Uint8Array(parent.length), open = new Uint8Array(parent.length);
	const find = slot => {
		while (parent[slot] !== slot) slot = parent[slot] = parent[parent[slot]];
		return slot;
	};
	for (const [id, fn] of functions.entries()) {
		const at = base[id];
		for (const handler of handlers[id]) open[at + handler.catchRegister] = 1;
		// Only the captures of a closure come from a visible window.
		const supplied = external.has(id) ? 0 : (fn.restIndex ?? 255) !== 255 ? fn.captureCount ?? 0 : arity[id];
		for (let slot = supplied; slot < arity[id]; slot++) open[at + slot] = 1;
		for (const instruction of fn.instructions) {
			const [op, a, b, c] = instruction;
			if (op === OP.CELL) created[at + a] = 1;
			// The captured cell is one that some CLOSURE of the function passed
			// to the same parameter.
			else if (op === OP.CLOSURE_CAPTURE) parent[find(at + a)] = find(base[c & 0xffff] + (c >>> 16));
			else if (op !== OP.CELL_SET && op !== OP.MOVE) for (const slot of writes(instruction)) open[at + slot] = 1;
			if (op === OP.CELL_GET) continue;
			if (op === OP.MOVE) parent[find(at + a)] = find(at + b);
			else if (op === OP.CELL_SET) open[at + b] = 1;
			else if (CALLS.has(op)) {
				const args = window(op === OP.CALL ? c & ~CALL_DISCARD : c), count = args?.count ?? 0;
				for (let i = 0; i < count; i++) parent[find(at + args.base + i)] = find(base[b] + i);
				for (let i = count; i < arity[b]; i++) open[base[b] + i] = 1;
			} else for (const slot of reads(instruction)) open[at + slot] = 1;
		}
	}
	const roots = new Uint8Array(parent.length);
	for (let slot = 0; slot < parent.length; slot++) roots[find(slot)] |= created[slot] | open[slot] << 1;
	const classes = new Map();
	const of = functions.map((fn, id) => Int32Array.from({ length: fn.registers }, (_, r) => {
		const root = find(base[id] + r);
		if (roots[root] !== 1) return -1;
		if (!classes.has(root)) classes.set(root, classes.size);
		return classes.get(root);
	}));
	const loads = [], stores = [];
	for (const [id, fn] of functions.entries()) {
		const slots = of[id], load = new Set(), store = [];
		for (const instruction of fn.instructions) {
			const [op, a, b] = instruction;
			if (op === OP.CELL_GET && slots[b] >= 0) load.add(slots[b]);
			else if ((op === OP.CELL && b !== 65535 || op === OP.CELL_SET) && slots[a] >= 0) store.push([slots[a], b, instruction]);
		}
		loads.push(load);
		stores.push(store);
	}
	return { count: classes.size, of, loads, stores };
}

/**
 * The type of each function's registers and of each closed class. The type of
 * a class is the join of everything stored in its cells. This is a least fixed
 * point: a value computed from a variable is no evidence against the type of
 * the other values in it. A nullish variable stays opaque, like a state.
 * `stored` names stores whose value counts as one kind (`checkResults`).
 */
export function solveCells(functions, cells, unseen, analyze, stored) {
	const registers = functions.map(() => undefined);
	const kinds = new Uint16Array(cells?.count ?? 0).fill(unseen);
	if (kinds.length) for (const final of [false, true]) {
		// A variable without any evidence is opaque, exactly like a register.
		if (final) for (let cell = 0; cell < kinds.length; cell++) if (kinds[cell] === unseen) kinds[cell] = REP.DYN;
		let pending = functions.map((_, id) => id).filter(id => cells.stores[id].length || cells.loads[id].size);
		while (pending.length) {
			const changed = new Set();
			for (const id of pending) {
				const reps = registers[id] = analyze(id, { of: cells.of[id], kinds, final });
				for (const [cell, value, instruction] of cells.stores[id]) {
					const rep = stored?.get(instruction) ?? (reps[value] === REP.NULL || reps[value] === REP.UNDEFINED ? REP.DYN : reps[value]);
					if (rep === unseen || rep === kinds[cell] || kinds[cell] === REP.DYN) continue;
					kinds[cell] = kinds[cell] === unseen ? rep : REP.DYN;
					changed.add(cell);
				}
			}
			pending = functions.map((_, id) => id).filter(id => [...cells.loads[id]].some(cell => changed.has(cell)));
		}
	}
	for (const id of functions.keys()) registers[id] ??= analyze(id, cells && { of: cells.of[id], kinds, final: true });
	return { registers, kinds };
}

/** The solved types of one function's captured variables, for `registerRepresentations`. */
export const cellView = (info, id) => info.cells && { of: info.cells.of[id], kinds: info.cells.kinds, final: true };
