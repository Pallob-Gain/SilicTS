// SilicTS register representations for UVM38. Project license not selected.
import { OP, writes } from './opcodes.mjs';

// Dyn is existing runtime storage, not a source type. Zero is an actual rep.
// Unseen is a temporary dataflow state and must never appear on the wire.
export const REP = Object.freeze({
	DYN: 0, NUMBER: 1, BOOL: 2, STRING: 3, NULL: 4, UNDEFINED: 5,
	U8: 6, I8: 7, U16: 8, I16: 9, U32: 10, I32: 11, U64: 12, I64: 13, F32: 14, F64: 15,
});
const UNSEEN = 255;

function constantRep(value) {
	if (value === null) return REP.NULL;
	switch (typeof value) {
		case 'undefined': return REP.UNDEFINED;
		case 'number': return REP.NUMBER;
		case 'boolean': return REP.BOOL;
		case 'string': return REP.STRING;
		default: return Number.isInteger(value.primitive) ? REP.U8 + value.primitive - 1 : REP.DYN;
	}
}

function directResult([opcode, , b, c], constants) {
	switch (opcode) {
		case OP.CONST: return constantRep(constants[b]);
		case OP.PRIMITIVE: {
			const operation = (c >>> 8) & 255;
			return operation >= 12 && operation <= 14 ? REP.BOOL : REP.U8 + (c & 255) - 1;
		}
		case OP.EQ: case OP.LT: case OP.LE: case OP.NOT:
		case OP.GPIO_READ: case OP.IS_ERROR: return REP.BOOL;
		case OP.TEXT: case OP.ERROR_NAME: case OP.ERROR_MESSAGE: case OP.BUFFER_TEXT: return REP.STRING;
		case OP.BUFFER_GET: case OP.BUFFER_LENGTH: case OP.DATE_NOW:
		case OP.MONOTONIC_US: case OP.DATE_PARSE: case OP.DATE_UTC: return REP.NUMBER;
		default: return REP.DYN;
	}
}

function dependentResult([opcode, , b, c], reps) {
	if (opcode === OP.MOVE) return reps[b];
	const left = reps[b], right = opcode === OP.NEG ? REP.NUMBER : reps[c];
	if (left === UNSEEN || right === UNSEEN) return UNSEEN;
	// ADD may concatenate and generic arithmetic also accepts BigInt.
	if (left === REP.NUMBER && right === REP.NUMBER) return REP.NUMBER;
	if (opcode === OP.ADD && left === REP.STRING && right === REP.STRING) return REP.STRING;
	return REP.DYN;
}

/** Compute one conservative representation over every write to each slot.
 * The worklist includes back edges, disjoint lifetimes, unreachable writes and
 * implicit call/catch/resume inputs. Each slot changes at most twice.
 */
export function registerRepresentations(fn, constants, arity, handlers) {
	const count = Math.max(fn.registers, 1);
	const reps = new Uint8Array(count).fill(UNSEEN);
	const dependents = new Array(count), pending = [];
	function merge(slot, incoming) {
		if (incoming === UNSEEN || reps[slot] === incoming || reps[slot] === REP.DYN) return;
		reps[slot] = reps[slot] === UNSEEN ? incoming : REP.DYN;
		pending.push(slot);
	}
	for (let i = 0; i < arity; ++i) merge(i, REP.DYN);
	for (const handler of handlers) merge(handler.catchRegister, REP.DYN);
	for (const instruction of fn.instructions) {
		const [opcode, , b, c] = instruction;
		const binary = opcode >= OP.ADD && opcode <= OP.MOD;
		if (opcode === OP.MOVE || opcode === OP.NEG || binary) {
			(dependents[b] ??= []).push(instruction);
			if (binary && c !== b) (dependents[c] ??= []).push(instruction);
		} else {
			for (const destination of writes(instruction)) merge(destination, directResult(instruction, constants));
		}
	}
	function propagate() {
		while (pending.length) {
			const users = dependents[pending.pop()];
			if (users) for (const instruction of users) merge(instruction[1], dependentResult(instruction, reps));
		}
	}
	propagate();
	// Unseeded cycles, unused slots and unreachable inputs cannot prove a type.
	for (let i = 0; i < count; ++i) if (reps[i] === UNSEEN) merge(i, REP.DYN);
	propagate();
	return reps;
}

export function writeRegisterTypes(writer, program) {
	const arities = new Map(program.callables.map(item => [item.fn, item.arity]));
	const handlers = program.functions.map(() => []);
	for (const handler of program.handlers) handlers[handler.function].push(handler);
	writer.u32(1); // TYPED
	writer.u16(program.functions.length);
	for (const [id, fn] of program.functions.entries()) {
		const reps = registerRepresentations(fn, program.constants, arities.get(id) ?? 0, handlers[id]);
		writer.u16(reps.length);
		for (const rep of reps) writer.u16(rep);
	}
}
