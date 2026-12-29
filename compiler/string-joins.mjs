// SilicTS string joins before register allocation. Project license not selected.
import { removeCopies } from './scalar-copies.mjs';
import { OP, REP, writes } from './opcodes.mjs';

/** Block boundaries and the registers with one definition and one use. `skip` names instructions that go away. */
function describe(fn, info, reads, skip) {
	const arity = info.arity.get(fn.id) ?? 0, handlers = info.handlers.get(fn.id) ?? [];
	const split = new Set(), uses = new Uint32Array(fn.registers), defs = new Uint32Array(fn.registers);
	for (const { start, end, catchPC, catchRegister } of handlers) {
		split.add(start); split.add(end); split.add(catchPC);
		defs[catchRegister]++;
	}
	for (const ins of fn.instructions) {
		if (ins[0] === OP.JUMP || ins[0] === OP.JUMP_FALSE) split.add(ins[3]);
		if (skip?.has(ins)) continue;
		for (const r of reads(ins)) uses[r]++;
		for (const r of writes(ins)) defs[r]++;
	}
	return { arity, handlers, split, temporary: r => r >= arity && defs[r] === 1 && uses[r] === 1 };
}

const joinsTexts = (fn, reps) => !fn.fixedRegisters && fn.instructions.some(([op, a]) => op === OP.ADD && reps[a] === REP.STRING);

// Other functions see the types of the operands of these operations.
const SHARES = new Set([OP.RETURN, OP.CALL, OP.ASYNC_CALL, OP.GENERATOR_CALL, OP.CLOSURE, OP.CELL, OP.CELL_SET]);
/** The registers whose types can decide a type of another function. */
export function sharedTypes(fn, reads) {
	const shared = new Uint8Array(fn.registers);
	for (let changed = true; changed;) {
		changed = false;
		for (const ins of fn.instructions.toReversed())
			if (SHARES.has(ins[0]) || writes(ins).some(r => shared[r])) for (const r of reads(ins)) if (!shared[r]) shared[r] = changed = true;
	}
	return shared;
}

/** Whether `prove` still finds every type of a proof. */
export function keepsTypes({ registers }, prove) {
	try {
		const next = prove().registers;
		return registers.every((reps, id) => reps.every((rep, r) => rep === next[id][r]));
	} catch { return false; }
}

/**
 * Let each join of texts convert its numbers itself. Returns the TEXT
 * instructions that are no longer needed. The result of such a join is a text
 * only once the type of the number is known, while the result of a TEXT always
 * is one. The program has a bounded number of proof rounds, so a type that
 * passes through several functions can come too late. `prove` checks this, and
 * the joins that delay a type of another function then keep their TEXT.
 */
export function joinNumbers(compiler, { registers, settled }, info, reads, prove) {
	const converted = new Set(), late = [];
	for (const fn of compiler.functions) {
		const code = fn.instructions, reps = registers[fn.id];
		if (!joinsTexts(fn, reps)) continue;
		const { split, temporary } = describe(fn, info, reads);
		let shared;
		for (let pc = 1; pc < code.length; pc++) {
			const join = code[pc], conversion = code[pc - 1], [prev, text, source] = conversion;
			if (join[0] !== OP.ADD || reps[join[1]] !== REP.STRING) continue;
			// Require an independently proved string on the other side, so
			// arithmetic can never be selected.
			if (prev !== OP.TEXT || split.has(pc) || !temporary(text) || !(reps[source] === REP.STRING ||
				reps[source] === REP.NUMBER || reps[source] >= REP.U8 && reps[source] <= REP.F32)) continue;
			const side = join[2] === text ? 2 : 3, other = join[5 - side];
			if (join[side] !== text || reps[other] !== REP.STRING) continue;
			if (settled[fn.id][source] > settled[fn.id][other] && (shared ??= sharedTypes(fn, reads))[join[1]]) late.push({ join, side, conversion });
			join[side] = source;
			converted.add(conversion);
		}
	}
	if (!late.length || keepsTypes({ registers }, prove)) return converted;
	for (const { join, side, conversion } of late) {
		join[side] = conversion[1];
		converted.delete(conversion);
	}
	return converted;
}

// Only remove single-use temporaries in one uninterrupted basic block.
// This is a source compiler rewrite. The package verifier reconstructs
// every tag, every live owner and every instruction charge from scratch.
// `converted` holds the TEXT instructions that `joinNumbers` has replaced.
export function fuseStringJoins(compiler, fn, reps, info, boundary, reads, converted) {
	const code = fn.instructions;
	if (!joinsTexts(fn, reps)) return false;
	const { arity, handlers, split, temporary } = describe(fn, info, reads, converted);
	const remove = new Set(code.flatMap((ins, pc) => converted.has(ins) ? [pc] : []));
	for (let pc = 1; pc < code.length; pc++) {
		const join = code[pc];
		if (join[0] !== OP.ADD || reps[join[1]] !== REP.STRING) continue;

		// Publish directly to the final local. In particular "s += x" can
		// now use the unique-owner append in both executors. Never overwrite
		// a parameter or a slot whose earlier owner could have another tag.
		const [next, dst, result, mode] = code[pc + 1] ?? [];
		if (next === OP.MOVE && !mode && !split.has(pc + 1) && result === join[1] &&
			temporary(result) && dst >= arity && reps[dst] === REP.STRING) {
			join[1] = dst;
			remove.add(pc + 1);
		}

		// A saved prefix is redundant only if no operation between its
		// capture and the join could have changed it. Stop at a branch
		// target, a write, a call, or any observable operation.
		const prefix = join[2];
		if (!temporary(prefix) || reps[prefix] !== REP.STRING) continue;
		for (let i = pc - 1; i >= 0 && i >= pc - 8 && !split.has(i + 1); --i) {
			if (remove.has(i)) continue;
			const [op, target, input, flags] = code[i];
			if (target === prefix) {
				if (op === OP.MOVE && !flags && input === join[1]) {
					join[2] = input;
					remove.add(i);
				}
				break;
			}
			if (target === join[1] || ![OP.MOVE, OP.CONST, OP.TEXT, OP.PRIMITIVE].includes(op)) break;
		}
	}
	return removeCopies(compiler, fn, boundary, handlers, remove);
}
