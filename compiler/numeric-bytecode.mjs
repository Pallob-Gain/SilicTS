// SilicTS machine numeric bytecode rules. Project license not selected.
// Internal UVM39 derivation only. The public package writer still emits UVM38.
import { OP, REP } from './opcodes.mjs';

export const MACHINE_PACKAGE_VERSION = 39;

// Selector numbers 0..15 retain their UVM24 meaning. Kind 0 is the
// binary64 scalar tag. Kind 10 exists only in element and field layouts.
export const MACHINE_OP = Object.freeze({
	CONVERT: 0, ADD: 1, SUB: 2, MUL: 3, DIV: 4, MOD: 5, NEG: 6, AND: 7, OR: 8, XOR: 9,
	SHL: 10, SHR: 11, EQ: 12, LT: 13, LE: 14, NOT: 15, WRAP: 16, TRUNC: 17, SATURATE: 18,
	FITS: 19, ABS: 20, MIN: 21, MAX: 22, MIXED_EQ: 23, MIXED_LT: 24, MIXED_LE: 25,
});
const M = MACHINE_OP;
const unary = op => op === M.CONVERT || op === M.NEG || (op >= M.NOT && op <= M.ABS);
const integer = rep => rep >= REP.U8 && rep <= REP.I64;
const native = rep => rep >= REP.U8 && rep <= REP.F32;
const numeric = rep => rep === REP.NUMBER || native(rep);
const scalarRep = kind => kind === 0 ? REP.NUMBER : REP.U8 + kind - 1;
const storageRep = kind => kind === 10 ? REP.NUMBER : scalarRep(kind);

function primitiveResult(c) {
	const kind = c & 255, op = (c >>> 8) & 255;
	const integerOnly = (op >= M.AND && op <= M.SHR) || (op >= M.NOT && op <= M.FITS);
	if (kind > 9 || op > M.MIXED_LE || (unary(op) && c >>> 16) ||
		(integerOnly && !integer(scalarRep(kind))))
		throw new Error('Invalid UVM39 primitive instruction');
	if ((op >= M.EQ && op <= M.LE) || op === M.FITS || op >= M.MIXED_EQ) return REP.BOOL;
	return scalarRep(kind);
}

// Return undefined for rules shared with UVM38. Legacy view selectors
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
				case 6: case 9: case 12: // Array push, unshift and indexOf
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
	if (unary(op)) return true;
	const right = reps[c >>> 16];
	if (right === REP.DYN) return true;
	if (op === M.SHL || op === M.SHR) return integer(right);
	if (op >= M.MIXED_EQ) return numeric(right);
	return right === want;
}

function validView(b, c, reps) {
	const base = c & 0xffff, count = c >>> 16;
	if (b > 77 || count !== (b < 68 ? 2 : 3) || base + count > reps.length || reps[base] !== REP.DYN)
		return false;
	const index = reps[base + 1];
	if (b < 68) return index === REP.DYN || integer(index);
	const endian = reps[base + 2];
	return (index === REP.DYN || index === REP.I32) && (endian === REP.DYN || endian === REP.BOOL);
}

export function checkMachineOperands(code, reps, id) {
	for (const [pc, [op, a, b, c]] of code.entries()) {
		let valid;
		switch (op) {
			case OP.PRIMITIVE: valid = validPrimitive(b, c, reps); break;
			case OP.ADD: case OP.SUB: case OP.MUL: case OP.DIV: case OP.MOD: case OP.LT: case OP.LE:
				valid = !native(reps[b]) && !native(reps[c]); break;
			case OP.NEG: valid = !native(reps[b]); break;
			case OP.UNBOX: valid = c > REP.DYN && c < REP.F64; break;
			case OP.TAG_TEST: valid = c > 0 && c < (1 << REP.F64); break;
			case OP.BUFFER_OP: valid = b < 58 ? b !== 56 : validView(b, c, reps); break;
			case OP.FIELD_SET:
				valid = c >>> 16 !== 10 || reps[a] === REP.DYN || reps[a] === REP.NUMBER;
				break;
			default: continue;
		}
		if (!valid) throw new Error('UVM39 numeric operand mismatch in function ' + id + ' at ' + pc);
	}
}
