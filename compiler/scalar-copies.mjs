// SilicTS local scalar copies. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';
import { unaryMachineOp } from './numeric-bytecode.mjs';

// Run on typed virtual registers, before slot reuse. A promoted constructor
// can have a snapshot per argument, per field and per read. Replace only
// single-use, single-definition copies feeding a machine instruction in
// the same straight-line interval. A mutation ends the source lifetime.
export function foldRecordCopies(compiler, fn, reps, info, boundary, reads) {
	const code = fn.instructions;
	if (!fn.recordSlots?.size || fn.fixedRegisters || fn.async || fn.generator) return false;
	const handlers = info.handlers.get(fn.id) ?? [];
	const arity = info.arity.get(fn.id) ?? 0;
	const defs = new Uint32Array(fn.registers), uses = new Uint32Array(fn.registers);
	const split = new Set();
	for (const h of handlers) {
		split.add(h.start); split.add(h.end); split.add(h.catchPC);
		defs[h.catchRegister]++;
	}
	for (const ins of code) {
		if (ins[0] === OP.JUMP || ins[0] === OP.JUMP_FALSE) split.add(ins[3]);
		for (const r of reads(ins)) uses[r]++;
		for (const r of writes(ins)) defs[r]++;
	}
	const remove = new Set();
	const source = (pc, reg) => {
		if (reps[reg] !== REP.NUMBER && reps[reg] !== REP.BOOL &&
			!(reps[reg] >= REP.U8 && reps[reg] <= REP.F64)) return reg;
		const changed = new Set();
		for (let j = pc - 1; j >= 0 && j >= pc - 48 && !split.has(j + 1); --j) {
			const [op, dst, input, tag] = code[j];
			if (op !== OP.CONST && op !== OP.PRIMITIVE && op !== OP.MOVE && op !== OP.UNBOX) break;
			if (dst === reg) {
				if (reg < arity || uses[reg] !== 1 || defs[reg] !== 1 || input === reg ||
					changed.has(input) || reps[reg] !== reps[input] ||
					!((op === OP.MOVE && !tag) || (op === OP.UNBOX && tag === reps[input]))) break;
				remove.add(j);
				reg = input;
			}
			changed.add(dst);
		}
		return reg;
	};
	for (const [pc, ins] of code.entries()) {
		if (ins[0] !== OP.PRIMITIVE) continue;
		ins[2] = source(pc, ins[2]);
		if (!unaryMachineOp((ins[3] >>> 8) & 255))
			ins[3] = ((source(pc, ins[3] >>> 16) << 16) | (ins[3] & 0xffff)) >>> 0;
	}
	return removeCopies(compiler, fn, boundary, handlers, remove);
}

// Preserve all alternate entries and diagnostic locations, including
// boundaries inserted by the independent tag analysis.
export function removeCopies(compiler, fn, boundary, handlers, remove) {
	const code = fn.instructions;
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
