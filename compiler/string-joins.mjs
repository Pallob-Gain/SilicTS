// SilicTS string joins before register allocation. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';

// Only remove single-use temporaries in one uninterrupted basic block.
// This is a source compiler rewrite. The package verifier reconstructs
// every tag, every live owner and every instruction charge from scratch.
export function fuseStringJoins(compiler, fn, reps, info, boundary, reads) {
	const code = fn.instructions;
	if (fn.fixedRegisters || !code.some(([op, a]) => op === OP.ADD && reps[a] === REP.STRING)) return false;
	const arity = info.arity.get(fn.id) ?? 0;
	const handlers = info.handlers.get(fn.id) ?? [];
	const split = new Set(), uses = new Uint32Array(fn.registers), defs = new Uint32Array(fn.registers);
	for (const { start, end, catchPC, catchRegister } of handlers) {
		split.add(start); split.add(end); split.add(catchPC);
		defs[catchRegister]++;
	}
	for (const ins of code) {
		if (ins[0] === OP.JUMP || ins[0] === OP.JUMP_FALSE) split.add(ins[3]);
		for (const r of reads(ins)) uses[r]++;
		for (const r of writes(ins)) defs[r]++;
	}
	const temporary = r => r >= arity && defs[r] === 1 && uses[r] === 1;
	const remove = new Set();
	for (let pc = 1; pc < code.length; pc++) {
		const join = code[pc];
		if (join[0] !== OP.ADD || reps[join[1]] !== REP.STRING) continue;

		// TEXT can be consumed by the join itself. Require an independently
		// proved string on the other side, so arithmetic can never be selected.
		const [prev, text, source] = code[pc - 1];
		if (prev === OP.TEXT && !split.has(pc) && temporary(text) &&
			(reps[source] === REP.STRING || reps[source] >= REP.U8 && reps[source] <= REP.I64)) {
			const side = join[2] === text ? 2 : 3;
			if (join[side] === text && reps[join[5 - side]] === REP.STRING) {
				join[side] = source;
				remove.add(pc - 1);
			}
		}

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
	if (!remove.size) return false;
	const positions = new Uint32Array(code.length + 1);
	for (let pc = 0; pc < code.length; ++pc) positions[pc + 1] = positions[pc] + !remove.has(pc);
	fn.instructions = code.filter((_, pc) => !remove.has(pc));
	for (const ins of fn.instructions) if (ins[0] === OP.JUMP || ins[0] === OP.JUMP_FALSE) ins[3] = positions[ins[3]];
	for (const h of handlers) {
		h.start = positions[h.start]; h.end = positions[h.end]; h.catchPC = positions[h.catchPC];
	}
	if (boundary.code === code) {
		boundary.code = fn.instructions;
		boundary.boxes = boundary.boxes.filter(pc => !remove.has(pc)).map(pc => positions[pc]);
	}
	if (fn.implicitReturns) fn.implicitReturns = fn.implicitReturns.map(pc => positions[pc]);
	if (fn.scalarReads) fn.scalarReads = fn.scalarReads.filter(r => !remove.has(r.pc)).map(r => ({ ...r, pc: positions[r.pc] }));
	compiler.sourceMap?.remapPCs(fn.id, positions);
	return true;
}
