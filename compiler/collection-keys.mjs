// SilicTS typed Map and Set argument slots. Project license not selected.
import { OP, REP } from './opcodes.mjs';
import { cellView } from './cells.mjs';
import { promisedResults, registerRepresentations } from './types.mjs';

// get, set, has and delete of a Map, then add, has and delete of a Set.
const ARGUMENTS = new Map([[161, 2], [162, 3], [163, 2], [164, 2], [168, 2], [169, 2], [170, 2]]);
const scalar = rep => rep === REP.NUMBER || rep === REP.BOOL || rep >= REP.U8 && rep <= REP.F32;

/** The operand window of a keyed operation whose copies directly precede it. */
function keyed(code, pc) {
	const [op, , selector, c] = code[pc];
	const count = op === OP.VALUE_OP ? ARGUMENTS.get(selector) : undefined;
	if (!count || c >>> 16 !== count || pc < count) return;
	const first = c & 0xffff;
	for (let i = 0; i < count; i++) {
		const [copy, slot, source, last] = code[pc - count + i];
		if (copy !== OP.UNBOX && (copy !== OP.MOVE || last) || slot !== first + i || source === slot) return;
	}
	return { first, count };
}

function branchTargets(code) {
	const targets = new Set();
	for (const [op, , , target] of code) if (op === OP.JUMP || op === OP.JUMP_FALSE) targets.add(target);
	return targets;
}

/**
 * An indexed read and its in-place check share one register. The unchecked
 * value is only visible to the check: a mismatch panics past every handler.
 * Every other read therefore has the checked kind, which the representation
 * of the whole register cannot express. Repeat the proof on copies of such a
 * register, so locals and argument slots that only hold checked values have a
 * single verified kind. A copy and a check that cannot fail have the same
 * charge.
 */
export function checkCopies(fn, compiler, info, handlers) {
	const code = fn.instructions, reps = info.machineReps[fn.id];
	if (fn.fixedRegisters || fn.generator) return;
	const hidden = new Set();
	const visible = code.map((instruction, pc) => {
		const next = code[pc + 1], rep = fn.readChecks?.get(pc);
		if (rep !== undefined) { hidden.add(instruction[1]); return [OP.UNBOX, instruction[1], instruction[1], rep]; }
		if (next?.[0] !== OP.UNBOX || next[1] !== next[2] || instruction[1] !== next[1] ||
			![OP.SEQ_GET, OP.BUFFER_OP, OP.VALUE_OP].includes(instruction[0])) return instruction;
		hidden.add(instruction[1]);
		return [OP.POLL, 0, 0, 0];
	});
	if (!hidden.size) return;
	const prove = (parameters, results) => registerRepresentations({ registers: fn.registers, instructions: visible }, compiler.constants,
		info.arity.get(fn.id) ?? 0, handlers, parameters, results, compiler.packageVersion, info.states, cellView(info, fn.id),
		promisedResults(fn, info.arity.get(fn.id) ?? 0, handlers, info.delivered));
	const exact = prove(info.parameters[fn.id], info.results);
	// Registers that receive an unchecked value keep their opaque kind.
	const typed = reg => reps[reg] === REP.DYN && !hidden.has(reg) && scalar(exact[reg]);
	for (const instruction of code) {
		const [op, dest, source] = instruction;
		if (op === OP.MOVE && typed(dest) && hidden.has(source))
			instruction.splice(0, 4, OP.UNBOX, dest, source, exact[dest]);
	}
	// A check proves its kind in every round. A register that also takes a
	// kind from a call signature has it later and may not join such a slot.
	const promoted = [...exact.keys()].filter(typed), settled = info.settled?.[fn.id];
	const local = settled && promoted.length ? prove() : exact;
	for (const reg of promoted) {
		reps[reg] = exact[reg];
		if (local[reg] !== exact[reg]) settled[reg] = 255;
	}
}

/**
 * Registers whose value can become a key, or the value of `Map.set`, through
 * copies. A checked scalar there selects the flat lookup, so the read of such
 * a value is worth its check even without arithmetic on the value.
 */
export function argumentSources(code, registers) {
	const sources = new Uint8Array(registers);
	for (const [op, , selector, c] of code) {
		const count = op === OP.VALUE_OP ? ARGUMENTS.get(selector) : undefined;
		if (count && c >>> 16 === count) for (let i = 1; i < count; i++) sources[(c & 0xffff) + i] = 1;
	}
	for (let changed = true; changed;) {
		changed = false;
		for (const [op, a, b] of code) if (op === OP.MOVE && sources[a] && !sources[b]) { sources[b] = 1; changed = true; }
	}
	return sources;
}

/**
 * Give operand windows with typed arguments classes of their own. Such a
 * window may serve another keyed operation with the same kinds, but not one
 * in the same loop: its receiver copy can then stay valid across iterations.
 */
export function shareArgumentWindows(fn, reps, shared, first, last) {
	const code = fn.instructions, targets = branchTargets(code), loops = [], classes = new Map();
	for (const [pc, [op, , , target]] of code.entries())
		if ((op === OP.JUMP || op === OP.JUMP_FALSE) && target <= pc) loops.push([target, pc]);
	const outer = pc => loops.reduce((best, loop) => loop[0] <= pc && pc <= loop[1] && loop[1] - loop[0] > (best ? best[1] - best[0] : -1) ? loop : best, undefined);
	const seen = new Map();
	for (let pc = 0; pc < code.length; pc++) {
		const window = keyed(code, pc);
		if (!window) continue;
		const slots = Array.from({ length: window.count }, (_, i) => window.first + i), start = pc - window.count;
		// Only temporaries of this one operation can move together.
		if (reps[slots[0]] !== REP.DYN || !slots.slice(1).some(slot => scalar(reps[slot])) ||
			slots.some((slot, i) => first[slot] !== start + i || last[slot] !== pc) ||
			slots.some((_, i) => targets.has(start + i + 1))) continue;
		const loop = outer(pc);
		const index = loop ? Math.min(seen.get(loop) ?? 0, 8) : 8;
		if (loop) seen.set(loop, index + 1);
		const key = index + ':' + slots.map(slot => reps[slot]).join();
		if (!classes.has(key)) {
			if (classes.size === 128) break;
			classes.set(key, 64 + classes.size);
		}
		for (const slot of slots) shared[slot] = classes.get(key);
	}
	return classes.size > 0;
}
