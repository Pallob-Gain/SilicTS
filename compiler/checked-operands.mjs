// SilicTS typed copies of number operands. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';
import { reads } from './operands.mjs';
import { MACHINE_OP as M, scalarRep, unaryMachineOp } from './numeric-bytecode.mjs';
import { constantRep } from './types.mjs';

const REGISTER_LIMIT = 4096, PATH_LIMIT = 16;
const PLAIN = new Set([OP.CONST, OP.MOVE, OP.PRIMITIVE, OP.POLL]);
const jumps = op => op === OP.JUMP || op === OP.JUMP_FALSE;

/** A number operation that no value of its operands can stop. */
function total([op, , , c]) {
	const selector = c >>> 8 & 255, rep = scalarRep(c & 255);
	return op !== OP.PRIMITIVE || selector !== M.CONVERT &&
		(selector !== M.DIV && selector !== M.MOD || rep === REP.F32 || rep === REP.NUMBER);
}

/** The operands that must have the kind of the operation, as registers. */
function operands([op, , left, c]) {
	const selector = c >>> 8 & 255;
	if (op !== OP.PRIMITIVE || selector === M.CONVERT || selector >= M.WRAP && selector <= M.FITS ||
		selector >= M.MIXED_EQ && selector <= M.MIXED_LE) return [];
	return unaryMachineOp(selector) || selector === M.SHL || selector === M.SHR ? [left] : [left, c >>> 16];
}

/**
 * A copy whose only readers are operations on one machine kind. Each writer
 * must supply that kind, or copy an untyped value that the first operation
 * after it would check. Checking the copy then stops the same programs.
 */
function checkCopies(fn, reps, arity, constants, excluded) {
	const code = fn.instructions, uses = new Map(), definitions = new Map(), checks = new Set();
	for (const [pc, instruction] of code.entries()) {
		const typed = operands(instruction), rep = scalarRep(instruction[3] & 255);
		const shift = typed.length === 1 && instruction[3] >>> 16;
		for (const register of reads(instruction)) {
			const want = typed.includes(register) && !(shift === register && typed[0] !== register) ? rep : REP.DYN;
			uses.set(register, (uses.get(register) ?? want) === want ? want : REP.DYN);
		}
		for (const register of writes(instruction))
			definitions.set(register, [...definitions.get(register) ?? [], pc]);
	}
	// Follow the one path from the copy to its first reader. Nothing with an
	// effect may run in between, and nothing that can stop the program first.
	const reaches = (pc, register) => {
		for (let at = pc + 1, steps = 0; at < code.length && steps < PATH_LIMIT; steps++) {
			const instruction = code[at], [op, , , target] = instruction;
			if (reads(instruction).includes(register)) return true;
			if (op === OP.JUMP) { at = target; continue; }
			if (!checks.has(at) && (!PLAIN.has(op) || !total(instruction)) || writes(instruction).includes(register)) return false;
			at++;
		}
		return false;
	};
	let changed = false;
	for (const [register, want] of uses) {
		const writers = definitions.get(register) ?? [];
		if (want === REP.DYN || register < arity || excluded.has(register) || reps[register] !== REP.DYN) continue;
		const open = writers.filter(pc => {
			const [op, , b] = code[pc];
			return (op === OP.MOVE ? reps[b] : op === OP.CONST ? constantRep(constants[b]) : undefined) !== want;
		});
		if (!open.length || !open.every(pc => code[pc][0] === OP.MOVE && !code[pc][3] && reps[code[pc][2]] === REP.DYN &&
			reaches(pc, register))) continue;
		for (const pc of open) {
			code[pc] = [OP.UNBOX, register, code[pc][2], want];
			checks.add(pc);
		}
		reps[register] = want;
		changed = true;
	}
	return changed;
}

/**
 * Registers that hold only checked values. A read such as `list[i]` stores an
 * untyped value and the next instruction checks it in place. No other
 * instruction can see it before that check, and a failed check runs no handler.
 */
function checkedReads(code, reps, arity, handlers) {
	const kinds = new Map(), entries = new Set(handlers.map(handler => handler.catchPC));
	for (const [op, , , target] of code) if (jumps(op)) entries.add(target);
	for (const [pc, instruction] of code.entries()) {
		const next = code[pc + 1];
		for (const register of writes(instruction)) {
			if (register < arity || reps[register] !== REP.DYN) continue;
			const kind = instruction[0] === OP.UNBOX ? instruction[3] :
				next?.[0] === OP.UNBOX && next[1] === register && next[2] === register && !entries.has(pc + 1) ? next[3] : REP.DYN;
			kinds.set(register, (kinds.get(register) ?? kind) === kind ? kind : REP.DYN);
		}
	}
	for (const { catchRegister } of handlers) kinds.delete(catchRegister);
	return [...kinds].filter(([, kind]) => kind !== REP.DYN);
}

/**
 * A value of type `T | undefined` stays untyped after its test, and so do some
 * call results. An operation with such an operand leaves native code, and the
 * runtime checks the operand there. Check it in an instruction of its own, so
 * the operation itself stays native. A value of another kind stops the program
 * in both forms, before any effect. The verifier proves every type again.
 */
export function checkOperands(compiler, fn, reps, arity, handlers, boundary) {
	// A declared parameter and a list element get their own check later, which
	// also covers their copies.
	const declared = new Set([...(fn.scalarInputs ?? []).map(input => input.register), ...(fn.scalarReads ?? []).map(read => read.value)]);
	const code = fn.instructions, kinds = [...reps], start = new Uint32Array(code.length + 1), next = [];
	for (const [op, dst, src] of code) if (op === OP.MOVE && declared.has(src)) declared.add(dst);
	for (const [register, kind] of checkedReads(code, reps, arity, handlers)) kinds[register] = kind;
	const changed = checkCopies(fn, kinds, arity, compiler.constants, new Set([...declared, ...handlers.map(h => h.catchRegister)]));
	for (const [pc, instruction] of code.entries()) {
		const checks = new Map(), want = scalarRep(instruction[3] & 255);
		for (const register of operands(instruction)) {
			if (kinds[register] !== REP.DYN || declared.has(register) || checks.has(register) || fn.registers >= REGISTER_LIMIT) continue;
			checks.set(register, fn.registers++);
			next.push([OP.UNBOX, checks.get(register), register, want]);
		}
		start[pc] = next.length - checks.size;
		if (checks.size) {
			const [, , left, c] = instruction, right = c >>> 16;
			instruction[2] = checks.get(left) ?? left;
			if (operands([OP.PRIMITIVE, 0, left, c]).length === 2) instruction[3] = ((checks.get(right) ?? right) << 16 | c & 0xffff) >>> 0;
		}
		next.push(instruction);
	}
	start[code.length] = next.length;
	if (next.length === code.length) return changed;
	replaceCode(compiler, fn, next, start, handlers, boundary);
	return true;
}

/** Give a function code with new instructions before some old ones. `start` holds the position of the first of them. */
export function replaceCode(compiler, fn, next, start, handlers, boundary, own = pc => start[pc + 1] - 1) {
	const code = fn.instructions;
	for (const instruction of next) if (jumps(instruction[0])) instruction[3] = start[instruction[3]];
	fn.instructions = next;
	for (const handler of handlers) {
		handler.start = start[handler.start];
		handler.end = start[handler.end];
		handler.catchPC = start[handler.catchPC];
	}
	// By default, the operation itself now follows its checks.
	if (boundary?.code === code) {
		boundary.code = next;
		boundary.boxes = boundary.boxes.map(own);
	}
	if (fn.implicitReturns) fn.implicitReturns = fn.implicitReturns.map(own);
	if (fn.scalarReads) fn.scalarReads = fn.scalarReads.map(read => ({ ...read, pc: own(read.pc) }));
	compiler.sourceMap?.remapPCs(fn.id, start);
}
