// SilicTS operands that are never present. Project license not selected.
import { OP, REP } from './opcodes.mjs';
import { RECORD_REP, unaryMachineOp, wrongOperands } from './numeric-bytecode.mjs';
import { replaceCode } from './checked-operands.mjs';
import { programTypes } from './types.mjs';

const isNumber = rep => rep === REP.NUMBER || rep >= REP.U8 && rep < REP.F64;

/** Whether an operand of an instruction can be a value of this type. */
function takes([op, , , c], slot, register, rep) {
	if (slot === 'b' && (op === OP.FIELD_GET || op === OP.FIELD_SET)) return rep >= RECORD_REP;
	// The first operand is the view, whose type is general.
	if (slot === 'window' && register === (c & 0xffff)) return false;
	return isNumber(rep);
}

/** The operands of a refused instruction by the slot that names them. */
function operands([op, a, b, c]) {
	if (op === OP.PRIMITIVE) return unaryMachineOp(c >>> 8 & 255) ? [['b', b]] : [['b', b], ['right', c >>> 16]];
	if (op === OP.FIELD_GET || op === OP.NEG) return [['b', b]];
	if (op === OP.FIELD_SET) return [['b', b], ['a', a]];
	if (op === OP.BUFFER_OP) return Array.from({ length: c >>> 16 }, (_, i) => ['window', (c & 0xffff) + i]);
	return [['b', b], ['c', c]];
}

const slots = {
	a(instruction, register) { instruction[1] = register; },
	b(instruction, register) { instruction[2] = register; },
	c(instruction, register) { instruction[3] = register; },
	right(instruction, register) { instruction[3] = (register << 16 | instruction[3] & 0xffff) >>> 0; },
};

/**
 * Hide the type of each operand that its instruction cannot take. TypeScript
 * has excluded that value there, so the instruction never runs. An example is
 * a variable that only a removed handler could set: every other path leaves
 * `null` in it.
 */
function hideAbsent(compiler, registers, handlers, boundaries) {
	let changed = false;
	for (const fn of compiler.functions) {
		const code = fn.instructions, reps = registers[fn.id], wrong = new Set(wrongOperands(code, reps));
		if (!wrong.size) continue;
		const next = [], start = new Uint32Array(code.length + 1);
		for (const [pc, instruction] of code.entries()) {
			start[pc] = next.length;
			if (wrong.has(pc)) for (const [slot, register] of operands(instruction)) {
				const rep = reps[register];
				if (rep === undefined || rep === REP.DYN || takes(instruction, slot, register, rep)) continue;
				// The operands of a window keep their places.
				const hidden = slot === 'window' ? register : fn.registers++;
				next.push([OP.BOX, hidden, register, 0]);
				slots[slot]?.(instruction, hidden);
			}
			next.push(instruction);
		}
		start[code.length] = next.length;
		if (next.length === code.length) continue;
		replaceCode(compiler, fn, next, start, handlers(fn.id), boundaries?.[fn.id]);
		changed = true;
	}
	return changed;
}

/** The types of the program. `handlers` names the handlers of a function, `edited` reports new instructions. */
export function provenTypes(compiler, options, { handlers, boundaries, edited } = {}) {
	for (;;) {
		try { return programTypes(compiler, options); } catch (error) {
			if (!error.registers || !hideAbsent(compiler, error.registers, handlers, boundaries)) throw error;
			edited?.();
		}
	}
}
