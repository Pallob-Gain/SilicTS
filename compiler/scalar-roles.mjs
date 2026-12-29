// SilicTS roles of numbers and booleans in native code. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';
import { MACHINE_OP as M, scalarRep, unaryMachineOp } from './numeric-bytecode.mjs';
import { reads } from './operands.mjs';

const integer = rep => rep >= REP.U8 && rep <= REP.I64;
const numeric = rep => rep === REP.NUMBER || rep >= REP.U8 && rep <= REP.F32;
const scalar = rep => numeric(rep) || rep === REP.BOOL;

/** Whether every value of a type converts without a check (`total` in aot/src/scalar/conversion.rs). */
function converts(from, to) {
	if (!integer(to)) return true;
	const width = rep => rep - REP.U8 >> 1, signed = rep => (rep - REP.U8 & 1) === 1;
	return integer(from) && (from === to || width(from) < width(to) && (!signed(from) || signed(to)));
}

// VALUE_OP selectors on numbers alone: Boolean(), Number(), the bitwise
// operations and the unary functions.
const PURE_VALUES = new Set([32, 35, 37, 38, 39, 40, 41, 42, 43, 96, 104, 111, 112, 113]);
const divides = ([op, , , c]) => op === OP.PRIMITIVE && ((c >>> 8 & 255) === M.DIV || (c >>> 8 & 255) === M.MOD) && integer(scalarRep(c & 255));

/** Whether native code runs the instruction on locals alone, without a check (`pure` in aot/src/scalar.rs and scalar/machine.rs). */
function isPure(instruction, reps, constant, kernel) {
	const [op, a, b, c] = instruction, operands = () => reads(instruction).every(register => scalar(reps[register]));
	switch (op) {
		case OP.JUMP: case OP.POLL: return true;
		case OP.CONST: case OP.LOAD_STATE: case OP.CELL_GET: return scalar(reps[a]);
		// The variable or state has the type of the value.
		case OP.STORE_STATE: return scalar(reps[a]);
		case OP.CELL_SET: return scalar(reps[b]);
		case OP.TAG_TEST: return reps[b] !== REP.DYN;
		case OP.UNBOX: return reps[b] === c;
		case OP.VALUE_OP: return PURE_VALUES.has(b) && operands();
		case OP.CALL: return kernel[b] && operands();
		case OP.PRIMITIVE: {
			if (!operands()) return false;
			const selector = c >>> 8 & 255;
			if (selector === M.CONVERT || selector === M.TRUNC) return converts(reps[b], scalarRep(c & 255));
			return !divides(instruction) || !!constant[c >>> 16];
		}
		default: return (op === OP.MOVE || op >= OP.ADD && op <= OP.NEG || op === OP.JUMP_FALSE) && operands();
	}
}

// Element accesses, which write an operand back only on their slow path
// (`element` in aot/src/seq/shared.rs).
const ELEMENTS = new Set([27, 37, 47, 48, 49, 50, 51, 52, 53, 54, 55, 57, ...Array.from({ length: 20 }, (_, i) => 58 + i)]);
const isElement = ([op, , b]) => op === OP.BUFFER_OP && ELEMENTS.has(b) || op === OP.SEQ_GET || op === OP.SEQ_SET || op === OP.SEQ_OP ||
	op === OP.PRIMITIVE || op === OP.AWAIT;

// How native code gets a result. The first two leave it in its local. A
// result of the third kind is written to the frame at once, and one of the
// last is loaded from there, but only if an operation needs it as a number.
const PURE = 0, LOADED = 1, STORED = 2, FRAME = 3, CONSTANT = 8, MANAGED = 4;
function source(instruction) {
	const [op, , b, c] = instruction;
	if (op === OP.PRIMITIVE || op === OP.SEQ_OP && !c ||
		op === OP.BUFFER_OP && (b >= 3 && b <= 5 || b === 19 || b >= 58 && b <= 77)) return LOADED;
	return op === OP.FIELD_GET || op === OP.UNBOX || op === OP.TAG_TEST || op >= OP.EQ && op <= OP.NOT ? STORED : FRAME;
}

/**
 * How native code treats each number and boolean, as a class from 0 to 15 for
 * the choice of values that share a register. Its facts hold for a register in
 * the whole function. A loop keeps a value in a local, or reads an array
 * inline, only while no other value of the register forbids it. The class only
 * selects a slot. Native code proves each fact again, so a class that is wrong
 * costs time and nothing else.
 */
export function scalarRoles(code, reps, arity, constants, kernel, required) {
	const constant = new Uint8Array(reps.length).fill(1, arity), roles = new Uint8Array(reps.length).fill(FRAME, 0, arity);
	// The registers that hold only literals other than zero. Division by one needs no check.
	for (let changed = true; changed;) {
		changed = false;
		for (const instruction of code) {
			const [op, , b] = instruction, value = op === OP.CONST ? constants[b] : undefined;
			if (value?.primitive >= 1 && value.primitive <= 8 && BigInt(value.bits) !== 0n || op === OP.MOVE && constant[b]) continue;
			for (const register of writes(instruction)) if (constant[register]) { constant[register] = 0; changed = true; }
		}
	}
	const divisors = new Set(code.filter(divides).map(([, , , c]) => c >>> 16));
	for (const instruction of code) {
		const pure = isPure(instruction, reps, constant, kernel);
		if (pure) continue;
		const from = source(instruction), managed = !isElement(instruction);
		for (const register of writes(instruction)) roles[register] = roles[register] & MANAGED | Math.max(roles[register] & 3, from);
		if (managed) for (const register of reads(instruction)) roles[register] |= MANAGED;
	}
	// A copy of a value that stays in the frame also stays there.
	for (let changed = true; changed;) {
		changed = false;
		for (const [op, a, b] of code) if (op === OP.MOVE && (roles[b] & 3) === FRAME && !required[b] && (roles[a] & 3) !== FRAME) { roles[a] |= FRAME; changed = true; }
	}
	for (const [register, role] of roles.entries()) {
		if ((role & 3) === FRAME) roles[register] = FRAME | (required[register] ? 0 : MANAGED);
		else if (constant[register] && divisors.has(register)) roles[register] |= CONSTANT;
	}
	return roles;
}
