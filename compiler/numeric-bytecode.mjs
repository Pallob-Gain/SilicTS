// SilicTS machine numeric bytecode rules. Project license not selected.
// UVM40 machine instruction result rules.
import { OP, REP, writes } from './opcodes.mjs';

export { CURRENT_PACKAGE_VERSION as MACHINE_PACKAGE_VERSION } from './opcodes.mjs';

// Only u16 register/signature table entries may carry a layout index.
export const RECORD_REP = 0x8000;

// Selector numbers 0..15 retain their UVM24 meaning. Kind 0 is the
// binary64 scalar tag. Kind 10 exists only in element and field layouts.
export const MACHINE_OP = Object.freeze({
	CONVERT: 0, ADD: 1, SUB: 2, MUL: 3, DIV: 4, MOD: 5, NEG: 6, AND: 7, OR: 8, XOR: 9,
	SHL: 10, SHR: 11, EQ: 12, LT: 13, LE: 14, NOT: 15, WRAP: 16, TRUNC: 17, SATURATE: 18,
	FITS: 19, ABS: 20, MIN: 21, MAX: 22, MIXED_EQ: 23, MIXED_LT: 24, MIXED_LE: 25,
	FLOOR: 26, CEIL: 27, TRUNC_FLOAT: 28, ROUND: 29, SIGN: 30,
	SIN: 31, COS: 32, TAN: 33, SQRT: 34, EXP: 35, LOG: 36, POW: 37,
});
const M = MACHINE_OP;
export const unaryMachineOp = op => op === M.CONVERT || op === M.NEG || (op >= M.NOT && op <= M.ABS) ||
	(op >= M.FLOOR && op <= M.LOG);
const integer = rep => rep >= REP.U8 && rep <= REP.I64;
const native = rep => rep >= REP.U8 && rep <= REP.F32;
const numeric = rep => rep === REP.NUMBER || native(rep);
export const scalarRep = kind => kind === 0 ? REP.NUMBER : REP.U8 + kind - 1;
// The types that hold a fixed number such as the 5 of 1 | 5. A script stores each of them as an f64.
export const fixedStorage = new Map([['f64', 0], ['u32', 5], ['i32', 6], ['u64', 7], ['i64', 8], ['f32', 9]].map(([type, kind]) => [scalarRep(kind), type]));
const storageRep = kind => kind === 10 ? REP.NUMBER : scalarRep(kind);

// Check destinations before fixed-point inference. An out-of-range write
// to a JS typed array is ignored and cannot establish a representation.
export function checkMachineInputs({ constants, functions }) {
	for (const value of constants) {
		const kind = value?.primitive;
		if (kind === undefined) continue;
		if (!Number.isInteger(kind) || kind < 1 || kind > 9)
			throw new Error('Invalid UVM40 primitive constant kind. Use 1 through 9 or Number for f64');
	}
	for (const [id, fn] of functions.entries()) {
		const count = Math.max(fn.registers, 1);
		for (const [pc, instruction] of fn.instructions.entries())
			for (const slot of writes(instruction))
				if (!Number.isInteger(slot) || slot < 0 || slot >= count)
					throw new Error('Invalid UVM40 destination in function ' + id + ' at ' + pc);
	}
}

function primitiveResult(c) {
	const kind = c & 255, op = (c >>> 8) & 255;
	const integerOnly = (op >= M.AND && op <= M.SHR) || (op >= M.NOT && op <= M.FITS);
	if (kind > 9 || op > M.POW || (unaryMachineOp(op) && c >>> 16) ||
		(op >= M.FLOOR && kind !== 0 && kind !== 9) ||
		(integerOnly && !integer(scalarRep(kind))))
		throw new Error('Invalid UVM40 primitive instruction');
	if ((op >= M.EQ && op <= M.LE) || op === M.FITS || (op >= M.MIXED_EQ && op <= M.MIXED_LE)) return REP.BOOL;
	return scalarRep(kind);
}

// Return undefined for the common verifier rules. Legacy view selectors
// remain dynamic: their width hints alone do not prove a result tag.
export function machineResult([op, , b, c]) {
	switch (op) {
		case OP.PRIMITIVE: return primitiveResult(c);
		case OP.FIELD_GET: if (c >>> 16 === 10) return REP.NUMBER; break;
		case OP.BUFFER_GET: return REP.U8;
		case OP.BUFFER_LENGTH: case OP.SEQ_OP: return REP.I32;
		case OP.SET_TIMER: return REP.U32;
		case OP.DATE_NOW: case OP.MONOTONIC_US: return REP.I64;
		case OP.DATE_GET:
			if (c === 0) return REP.NUMBER;
			if (c >= 2 && c <= 10) return REP.I32;
			break;
		case OP.VALUE_OP:
			switch (b) {
				case 13: return REP.BOOL; // Array includes
				case 6: case 9: case 12: case 225: // Array push, unshift and searches
				case 64: case 69: // String length and indexOf
				case 110: case 111: // imul and clz32
				case 166: case 172: case 201: return REP.I32; // Map/Set size and search
				case 66: return REP.U16; // charCodeAt
			}
			break;
		case OP.BUFFER_OP:
			if ((b >= 3 && b <= 5) || b === 19) return REP.I32;
			if (b >= 58 && b <= 67) return storageRep(b - 57);
			if (b >= 68 && b <= 77) return storageRep(b - 67);
			if (b === 78) return REP.BOOL;
			if (b === 79 || b === 80) return REP.I32;
			break;
	}
}

// An opaque source remains subject to the consuming instruction's exact
// runtime checks. A contradictory concrete tag is a malformed instruction.
function validPrimitive(b, c, reps) {
	const op = (c >>> 8) & 255, want = scalarRep(c & 255), left = reps[b];
	if (op === M.CONVERT && left === REP.STRING) return true;
	if (op === M.CONVERT || (op >= M.WRAP && op <= M.FITS))
		return left === REP.DYN || numeric(left);
	if (left !== REP.DYN && left !== want) return false;
	if (unaryMachineOp(op)) return true;
	const right = reps[c >>> 16];
	if (right === REP.DYN) return true;
	if (op === M.SHL || op === M.SHR) return integer(right);
	if (op >= M.MIXED_EQ && op <= M.MIXED_LE) return numeric(right);
	return right === want;
}

function validView(b, c, reps) {
	const base = c & 0xffff, count = c >>> 16;
	if (b > 80 || base + count > reps.length || reps[base] !== REP.DYN) return false;
	const index = reps[base + 1];
	if (b >= 78) {
		if (index !== REP.DYN && !numeric(index)) return false;
		return count === 2 || count === 3 && [REP.DYN, REP.I32, REP.UNDEFINED].includes(reps[base + 2]);
	}
	if (count !== (b < 68 ? 2 : 3)) return false;
	if (b < 68) return index === REP.DYN || integer(index);
	const endian = reps[base + 2];
	return (index === REP.DYN || index === REP.I32) && (endian === REP.DYN || endian === REP.BOOL);
}

// A successful field read requires an object. For a write, the value
// must match the declared storage kind unless that field is traced (13).
function validField(op, a, b, c, reps) {
	const kind = c >>> 16;
	if (kind < 1 || kind > 13 || reps[b] !== REP.DYN && reps[b] < RECORD_REP) return false;
	if (op === OP.FIELD_GET) return true;
	if (kind === 13 || reps[a] === REP.DYN) return true;
	const want = kind === 11 ? REP.NUMBER : kind === 12 ? REP.BOOL : storageRep(kind);
	return reps[a] === want;
}

export function checkMachineOperands(code, reps, id) {
	for (const pc of wrongOperands(code, reps)) {
		const [op, a, b, c] = code[pc];
		throw Object.assign(new Error(`UVM40 numeric operand mismatch in function ${id} at ${pc} (opcode ${op}, a=${a}, b=${b}, c=${c}, left=${reps[b]}, right=${reps[op === OP.PRIMITIVE ? c >>> 16 : c]})`),
			{ operand: { id, pc } });
	}
}

/** The instructions whose operands have a type that they cannot take. */
export function* wrongOperands(code, reps) {
	const reg = r => Number.isInteger(r) && r >= 0 && r < reps.length;
	for (const [pc, [op, a, b, c]] of code.entries()) {
		let valid;
		switch (op) {
			case OP.PRIMITIVE: valid = reg(b) && validPrimitive(b, c, reps); break;
			// BigInt has the Dyn representation. Ordering checks it at
			// consumption and never authorizes native arithmetic on Dyn.
			case OP.LT: case OP.LE:
				valid = reg(b) && reg(c) && (reps[b] === REP.DYN || reps[c] === REP.DYN ||
					(!native(reps[b]) && !native(reps[c]))); break;
			case OP.ADD: case OP.SUB: case OP.MUL: case OP.DIV: case OP.MOD:
				// ADD with a proved String formats its numeric peer directly.
				// Never allow a dynamic peer to select native-width arithmetic.
				valid = reg(b) && reg(c) && ((!native(reps[b]) && !native(reps[c])) ||
					op === OP.ADD && ((reps[b] === REP.STRING && native(reps[c])) ||
					(reps[c] === REP.STRING && native(reps[b])))); break;
			case OP.NEG: valid = reg(b) && !native(reps[b]); break;
			case OP.UNBOX: valid = reg(b) && c > REP.DYN && c < REP.F64; break;
			case OP.TAG_TEST: valid = reg(b) && c > 0 && c < (1 << REP.F64); break;
			case OP.BUFFER_OP: valid = b < 58 ? b !== 56 : validView(b, c, reps); break;
			case OP.FIELD_GET: case OP.FIELD_SET: valid = reg(b) && reg(a) && validField(op, a, b, c, reps); break;
			default: continue;
		}
		if (!valid) yield pc;
	}
}
