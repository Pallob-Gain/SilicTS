// SilicTS register representations for UVM40. Project license not selected.
import { CALL_DISCARD, OP, REP, writes } from './opcodes.mjs';
import { capturedCells, solveCells } from './cells.mjs';
import { MACHINE_PACKAGE_VERSION, RECORD_REP, machineResult, checkMachineInputs, checkMachineOperands } from './numeric-bytecode.mjs';

export { REP } from './opcodes.mjs';
const UNSEEN = RECORD_REP - 1; // outside the wire scalar and record ranges
const ROUND_LIMIT = 32;

export function constantRep(value) {
	if (value === null) return REP.NULL;
	switch (typeof value) {
		case 'undefined': return REP.UNDEFINED;
		case 'number': return REP.NUMBER;
		case 'boolean': return REP.BOOL;
		case 'string': return REP.STRING;
		default: return Number.isInteger(value.primitive) ? REP.U8 + value.primitive - 1 : REP.DYN;
	}
}

/** What every read of each state yields. A state starts with its constant and
 * STORE_STATE traps before it assigns a value of another type. A reset restores
 * the constant. Nothing else writes a state.
 */
export function stateRepresentations({ states = [], constants }) {
	return states.map(state => {
		const rep = constantRep(constants[state.initial]);
		return rep === REP.NULL || rep === REP.UNDEFINED ? REP.DYN : rep;
	});
}

// VALUE_OP selectors whose every successful result is a Boolean or a string.
// Map and Set has() keep their exact check, which selects the native lookup.
const predicates = new Set([3, 28, 29, 33, 47, 48, 70, 71, 72, 112, 113, 164, 170, 175, 176, 177]);
const texts = new Set([14, 34, 36, 65, 67, 68, 73, 74, 75, 77, 78, 79, 237]);
// Number(x), the Math functions, parseInt and parseFloat.
const numbers = new Set([35, 64, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 114, 115, 218]);

function directResult([opcode, , b, c], constants, states) {
	switch (opcode) {
		case OP.CONST: return constantRep(constants[b]);
		case OP.LOAD_STATE: return states?.[b] ?? REP.DYN;
		case OP.TAG_TEST: case OP.FUNCTION_TEST: return REP.BOOL;
		case OP.BOX: return REP.DYN;
		case OP.UNBOX: return c;
		case OP.VALUE_OP:
			if (b === 32 || predicates.has(b)) return REP.BOOL;
			if (texts.has(b)) return REP.STRING;
			if (b === 211) return REP.U8;
			if (b === 236) return REP.I32;
			// Only successful string length reads produce a destination.
			return numbers.has(b) ? REP.NUMBER : REP.DYN;
		case OP.FIELD_GET: {
			const kind = c >>> 16;
			return kind === 13 ? REP.DYN : kind === 11 ? REP.NUMBER : kind === 12 ? REP.BOOL : REP.U8 + kind - 1;
		}
		case OP.PRIMITIVE: {
			const operation = (c >>> 8) & 255;
			return operation >= 12 && operation <= 14 ? REP.BOOL : REP.U8 + (c & 255) - 1;
		}
		case OP.EQ: case OP.LT: case OP.LE: case OP.NOT:
		case OP.GPIO_READ: case OP.IS_ERROR: return REP.BOOL;
		case OP.TEXT: case OP.ERROR_NAME: case OP.ERROR_MESSAGE: case OP.BUFFER_TEXT: return REP.STRING;
		case OP.BUFFER_GET: case OP.BUFFER_LENGTH: case OP.DATE_NOW: case OP.SEQ_OP:
		case OP.MONOTONIC_US: case OP.DATE_PARSE: case OP.DATE_UTC: return REP.NUMBER;
		default: return REP.DYN;
	}
}

function dependentResult([opcode, , b, c], reps) {
	if (opcode === OP.MOVE) return reps[b];
	if (opcode === OP.AWAIT) {
		// A bare scalar resumes unchanged. A promise gives no evidence
		// about its payload, and a pending dependency is not yet Dyn.
		const rep = reps[b];
		return rep === UNSEEN || rep === REP.BOOL || rep === REP.NUMBER ||
			rep >= REP.U8 && rep <= REP.F32 ? rep : REP.DYN;
	}
	if (opcode === OP.SEQ_GET) {
		// A checked read of a string produces a string of one unit.
		const rep = reps[b];
		return rep === UNSEEN || rep === REP.STRING ? rep : REP.DYN;
	}
	if (opcode === OP.VALUE_OP && b === 213) {
		const rep = reps[(c & 0xffff) + 1];
		return rep === UNSEEN || rep === REP.NUMBER || rep >= REP.U8 && rep <= REP.F32 ? rep : REP.DYN;
	}
	// VALUE_OP uses a contiguous window. Unary ~ has the same first and last input.
	const first = opcode === OP.VALUE_OP ? c & 0xffff : b;
	const last = opcode === OP.VALUE_OP ? first + (c >>> 16) - 1 : opcode === OP.NEG ? b : c;
	const left = reps[first], right = reps[last];
	if (left === UNSEEN || right === UNSEEN) return UNSEEN;
	// ADD may concatenate and generic arithmetic also accepts BigInt.
	if (left === REP.NUMBER && right === REP.NUMBER) return REP.NUMBER;
	const numeric = rep => rep === REP.NUMBER || rep >= REP.U8 && rep <= REP.F32;
	if (opcode === OP.ADD && ((left === REP.STRING && (right === REP.STRING || numeric(right))) ||
		(right === REP.STRING && numeric(left)))) return REP.STRING;
	return REP.DYN;
}

/** What an await of each register delivers, or REP.DYN. The Promise of a direct
 * async call settles with the value that the function returns, and a value of
 * a known type is no Promise that it would have to follow first. A register
 * keeps this fact only if every write to it is such a call or a copy of one.
 */
export function promisedResults(fn, arity, handlers, delivered) {
	const code = fn.instructions, promised = new Uint16Array(Math.max(fn.registers, 1)).fill(UNSEEN), copies = [];
	const merge = (slot, rep) => {
		if (rep === UNSEEN || promised[slot] === rep || promised[slot] === REP.DYN) return false;
		promised[slot] = promised[slot] === UNSEEN ? rep : REP.DYN;
		return true;
	};
	for (let slot = 0; slot < arity; ++slot) merge(slot, REP.DYN);
	for (const handler of handlers) merge(handler.catchRegister, REP.DYN);
	for (const instruction of code) {
		if (instruction[0] === OP.MOVE) copies.push(instruction);
		else if (instruction[0] === OP.ASYNC_CALL) merge(instruction[1], delivered[instruction[2]]);
		else for (const slot of writes(instruction)) merge(slot, REP.DYN);
	}
	for (let changed = true; changed;) {
		changed = false;
		for (const [, to, from] of copies) changed = merge(to, promised[from]) || changed;
	}
	return promised.map(rep => rep === UNSEEN ? REP.DYN : rep);
}

/** Compute one conservative representation over every write to each slot.
 * The worklist includes back edges, disjoint lifetimes, unreachable writes and
 * implicit call/catch/resume inputs. Each slot changes at most twice.
 * `cells` types the captured variables of this function (`solveCells`), and
 * `promised` the values behind its awaits (`promisedResults`). `inputs` has the
 * parameters of every function, which type the captures read from a closure.
 */
export function registerRepresentations(fn, constants, arity, handlers, parameters, results, version = 38, states = undefined, cells = undefined, promised = undefined, inputs = undefined) {
	const count = Math.max(fn.registers, 1);
	const reps = new Uint16Array(count).fill(UNSEEN);
	const dependents = new Array(count), pending = [];
	function merge(slot, incoming) {
		if (incoming === UNSEEN || reps[slot] === incoming || reps[slot] === REP.DYN) return;
		reps[slot] = reps[slot] === UNSEEN ? incoming : REP.DYN;
		pending.push(slot);
	}
	for (let i = 0; i < arity; ++i) merge(i, parameters?.[i] ?? REP.DYN);
	for (const handler of handlers) merge(handler.catchRegister, REP.DYN);
	for (const instruction of fn.instructions) {
		const [opcode, , b, c] = instruction;
		const binary = opcode >= OP.ADD && opcode <= OP.MOD;
		if (opcode === OP.VALUE_OP && b === 213) {
			// The checked pop verifies the list kind against its fallback before mutation.
			(dependents[(c & 0xffff) + 1] ??= []).push(instruction);
		} else if (opcode === OP.VALUE_OP && b >= 37 && b <= 43) {
			// BigInt uses these selectors too. Every operand must prove Number.
			const base = c & 0xffff;
			for (let i = 0; i < (c >>> 16); ++i) (dependents[base + i] ??= []).push(instruction);
		} else if (opcode === OP.AWAIT && promised && promised[b] !== REP.DYN) {
			merge(instruction[1], promised[b]);
		} else if (opcode === OP.MOVE || opcode === OP.NEG || binary ||
			(version === MACHINE_PACKAGE_VERSION && (opcode === OP.AWAIT || opcode === OP.SEQ_GET))) {
			(dependents[b] ??= []).push(instruction);
			if (binary && c !== b) (dependents[c] ??= []).push(instruction);
		} else {
			for (const destination of writes(instruction)) {
				// Only a checked allocation seeds this descriptor. Moves and
				// direct calls carry it through the same proof as scalar facts.
				// BOX, opaque producers and disagreeing layouts forget it.
				if (version === MACHINE_PACKAGE_VERSION && opcode === OP.STRUCT_NEW && b < RECORD_REP &&
					Array.isArray(constants[b]?.recordLayout)) {
					merge(destination, RECORD_REP | b);
				} else {
					const specific = version !== MACHINE_PACKAGE_VERSION ? undefined :
						opcode === OP.CELL_GET && cells?.of[b] >= 0 ? cells.kinds[cells.of[b]] :
						opcode === OP.CLOSURE_CAPTURE ? inputs?.[c & 0xffff]?.[c >>> 16] : machineResult(instruction);
					merge(destination, opcode === OP.CALL && results ? results[b] : specific ?? directResult(instruction, constants, states));
				}
			}
		}
	}
	function propagate() {
		while (pending.length) {
			const users = dependents[pending.pop()];
			if (users) for (const instruction of users) merge(instruction[1], dependentResult(instruction, reps));
		}
	}
	propagate();
	if (cells?.final === false) return reps;
	// A function may only be called with a missing optional argument.
	// Its assertion traps before the numeric use, so there is no concrete
	// value to propagate through the assertion. Keep the runtime check.
	if (version === MACHINE_PACKAGE_VERSION && (reps.includes(REP.NULL) || reps.includes(REP.UNDEFINED))) {
		for (const [op, slot] of fn.instructions)
			if (op === OP.UNWRAP && (reps[slot] === REP.NULL || reps[slot] === REP.UNDEFINED)) merge(slot, REP.DYN);
	}
	// Unseeded cycles, unused slots and unreachable inputs cannot prove a type.
	for (let i = 0; i < count; ++i) if (reps[i] === UNSEEN) merge(i, REP.DYN);
	propagate();
	return reps;
}

// A tag check refines just the immediately guarded copy. Never reuse the
// result of a second load, a getter or a cell read. All other predecessors
// (including exception targets) invalidate the edge proof.
export function markBoundaries(fn, constants, arity, handlers, states) {
	const code = fn.instructions;
	const targets = new Set(handlers.map(handler => handler.catchPC));
	for (const [op, , , target] of code) if (op === OP.JUMP || op === OP.JUMP_FALSE) targets.add(target);
	for (let pc = 2; pc < code.length; ++pc) {
		const [op, dest, source] = code[pc];
		if (op !== OP.MOVE || targets.has(pc) || targets.has(pc - 1)) continue;
		const [test, flag, input, mask] = code[pc - 2], [branch, condition] = code[pc - 1];
		if (test !== OP.TAG_TEST || branch !== OP.JUMP_FALSE || condition !== flag ||
			input === flag || source === flag || mask <= 1 || (mask & (mask - 1))) continue;
		if (input !== source) {
			const copy = code[pc - 3];
			if (!copy || targets.has(pc - 2) || copy[0] !== OP.MOVE || copy[1] !== input || copy[2] !== source) continue;
		}
		code[pc] = [OP.UNBOX, dest, input, 31 - Math.clz32(mask)];
	}
	// Preserve existing boundary candidates. An argument or a call result
	// can still be Dyn here simply because signatures are not available.
	// A BOX now would make that provisional result permanent.
	const local = registerRepresentations(fn, constants, arity, handlers, undefined, undefined, MACHINE_PACKAGE_VERSION, states);
	const candidates = [];
	for (let pc = 0; pc < code.length; ++pc) {
		const [op, dest, source] = code[pc];
		if (op === OP.MOVE && local[dest] === REP.DYN && local[source] !== REP.DYN) candidates.push(pc);
	}
	return candidates;
}

// The four-round program proof already assigns Dyn to each boxed slot.
// Forgetting the source on that edge therefore cannot change any result.
// The argument-window pass can rename slots, so read them at the saved PC.
export function markBoxes(fn, candidates, reps) {
	for (const pc of candidates) {
		const copy = fn.instructions[pc];
		if (reps[copy[1]] === REP.DYN && reps[copy[2]] !== REP.DYN) copy[0] = OP.BOX;
	}
}

function mergeRep(a, b) {
	return a === UNSEEN || a === b ? b : REP.DYN;
}

// The functions that the host itself can start.
export function hostEntries(program) {
	const entries = new Set([program.startup]);
	for (const list of [program.bindings, program.events, program.propertyBindings, program.dataCallbacks]) {
		for (const entry of list ?? []) entries.add(entry.fn);
	}
	for (const uart of program.application?.uarts ?? []) {
		entries.add(uart.onReadable);
		entries.add(uart.onData);
	}
	for (const pin of program.application?.gpios ?? []) entries.add(pin.onChange);
	return entries;
}

// Never specialize an entry point that may also be called from outside
// the visible set of direct calls, or through a saved callable. With
// `privateAsync` an ordinary CALL is such an outside entry as well.
export function indirectEntries(program, privateAsync = false) {
	const excluded = hostEntries(program);
	for (const [id, fn] of program.functions.entries()) {
		if (fn.generator || fn.captureCount || fn.receivesThis || (fn.restIndex ?? 255) !== 255) excluded.add(id);
		for (const [op, , b] of fn.instructions) {
			if (op === OP.CLOSURE || privateAsync && op === OP.CALL || op === OP.GENERATOR_CALL) excluded.add(b);
		}
	}
	return excluded;
}

// Dropping the result must not release a managed root early, transfer an
// argument or change string quota. Require a proven immediate on every exit.
export const discardableResult = rep => rep === REP.NUMBER || rep === REP.BOOL ||
	rep === REP.NULL || rep === REP.UNDEFINED || rep >= REP.U8 && rep <= REP.F32;

/** The instructions that something else than the previous one can start, for `passesCapture`. */
function entryPoints(code, handlers) {
	if (!code.some(([op]) => op === OP.CLOSURE_CAPTURE)) return;
	const entries = new Uint8Array(code.length);
	for (const [op, , , target] of code) if (op === OP.JUMP || op === OP.JUMP_FALSE) entries[target] = 1;
	for (const handler of handlers) entries[handler.catchPC] = 1;
	return entries;
}

/**
 * Whether a direct call only hands the captured value of a closure on to the
 * parameter that got it when the closure was created. The value adds no type
 * there. Without this rule the first round, which knows no parameter, would
 * keep the parameter opaque for ever. The verifier has the same rule.
 */
function passesCapture(code, entries, call, register, index) {
	if (!entries) return false;
	for (let pc = call; pc && !entries[pc];) {
		const instruction = code[--pc];
		if (writes(instruction).includes(register))
			return instruction[0] === OP.CLOSURE_CAPTURE && instruction[3] === (index << 16 | code[call][2]) >>> 0;
	}
	return false;
}

/**
 * The proof of the verifier has four rounds. With `checked`, the proof only
 * answers a question of the compiler and has as many rounds as it needs. It
 * names the type of each parameter that the function itself checks first. A
 * caller that nobody knows cannot change that, nor the type of the result.
 * `stored` holds the kinds of stores that would get a check.
 */
export function programTypes(program, { lowerOrdering, checked, stored } = {}) {
	const { functions, constants, packageVersion } = program;
	if (packageVersion === MACHINE_PACKAGE_VERSION) checkMachineInputs(program);
	const arity = functions.map(() => 0);
	for (const item of program.callables ?? []) arity[item.fn] = item.arity;
	const handlers = functions.map(() => []);
	for (const handler of program.handlers ?? []) handlers[handler.function].push(handler);
	const excluded = indirectEntries(program), states = stateRepresentations(program);
	const entries = functions.map((fn, id) => entryPoints(fn.instructions, handlers[id]));
	let parameters = arity.map(n => new Uint16Array(n)), results = new Uint16Array(functions.length);
	let delivered = new Uint16Array(functions.length), promised;
	const waits = functions.map(fn => packageVersion === MACHINE_PACKAGE_VERSION &&
		fn.instructions.some(([op]) => op === OP.ASYNC_CALL) && fn.instructions.some(([op]) => op === OP.AWAIT));
	const cells = packageVersion === MACHINE_PACKAGE_VERSION ? capturedCells(functions, arity, handlers, hostEntries(program)) : undefined;
	const solve = () => {
		promised = functions.map((fn, id) => waits[id] ? promisedResults(fn, arity[id], handlers[id], delivered) : undefined);
		return { promised, ...solveCells(functions, cells, UNSEEN, (id, view) =>
			registerRepresentations(functions[id], constants, arity[id], handlers[id], parameters[id], results, packageVersion, states, view, promised[id], parameters), stored) };
	};
	// The first round from which each register keeps its final type. Registers
	// with different rounds must not share a slot: the merged slot could delay
	// a result past the last round or make its proof depend on itself.
	const settled = functions.map(fn => new Uint8Array(fn.registers)), rounds = [];
	// A bounded proof depth keeps host verification linear even on cyclic
	// graphs. Round N reads only round N-1. A cycle cannot prove itself.
	for (let round = 0; round < (checked ? ROUND_LIMIT : 4); ++round) {
		const current = solve();
		const inputs = arity.map(n => new Uint16Array(n).fill(UNSEEN));
		const outputs = new Uint16Array(functions.length).fill(UNSEEN), settles = new Uint16Array(functions.length);
		for (const [id, fn] of functions.entries()) {
			const reps = current.registers[id];
			for (const [pc, [op, a, b, c]] of fn.instructions.entries()) {
				if (op === OP.RETURN) outputs[id] = mergeRep(outputs[id], reps[a]);
				// CLOSURE and direct calls supply the captures. An unknown
				// caller can only choose the arguments that follow.
				if (op !== OP.CALL && op !== OP.ASYNC_CALL && op !== OP.CLOSURE) continue;
				const args = op === OP.CALL && packageVersion === MACHINE_PACKAGE_VERSION ? c & ~CALL_DISCARD : c;
				const base = args & 0xffff, target = inputs[b], count = args >>> 16;
				for (let i = 0; i < count; ++i)
					if (op === OP.CLOSURE || !passesCapture(fn.instructions, entries[id], pc, base + i, i)) target[i] = mergeRep(target[i], reps[base + i]);
			}
		}
		for (const [id, input] of inputs.entries()) {
			if (excluded.has(id) && !checked || outputs[id] === UNSEEN) outputs[id] = REP.DYN;
			// The caller of an async function receives its Promise, and an
			// await of it the value. A nullish value stays opaque there.
			if (functions[id].async) {
				if (outputs[id] !== REP.NULL && outputs[id] !== REP.UNDEFINED) settles[id] = outputs[id];
				outputs[id] = REP.DYN;
			}
			for (let i = 0; i < input.length; i++) if (input[i] === UNSEEN) input[i] = REP.DYN;
			if (excluded.has(id)) input.fill(REP.DYN, functions[id].captureCount ?? 0);
			if (checked?.[id]) for (let i = 0; i < input.length; i++) if (input[i] === REP.DYN) input[i] = checked[id][i];
		}
		const isSettled = checked && results.every((rep, id) => rep === outputs[id] && delivered[id] === settles[id]) &&
			parameters.every((input, id) => input.every((rep, i) => rep === inputs[id][i]));
		parameters = inputs;
		results = outputs;
		delivered = settles;
		rounds.push(current);
		if (isSettled) break;
	}
	const { registers, kinds } = solve(), settledCells = new Uint8Array(kinds.length);
	// The value behind each Promise with the first round that knows it.
	const promises = promised.map(reps => reps && Uint32Array.from(reps));
	for (const [round, current] of rounds.entries()) {
		for (const [id, reps] of current.registers.entries())
			for (let r = 0; r < reps.length; r++) if (reps[r] !== registers[id][r]) settled[id][r] = round + 1;
		for (const [id, reps] of current.promised.entries())
			for (let r = 0; r < (reps?.length ?? 0); r++)
				if (reps[r] !== promised[id][r]) promises[id][r] = promised[id][r] | round + 1 << 16;
		for (let cell = 0; cell < kinds.length; cell++) if (current.kinds[cell] !== kinds[cell]) settledCells[cell] = round + 1;
	}
	// Check only the final proof. Intermediate rounds start with opaque
	// parameters and results. A source annotation is never a wire guarantee.
	if (packageVersion === MACHINE_PACKAGE_VERSION) {
		for (const [id, fn] of functions.entries()) {
			// Only the compiler may specialize the comparison, and both
			// encodings return Bool without changing reads, writes or PCs.
			// Verification of a serialized program never rewrites code.
			lowerOrdering?.(fn.instructions, registers[id]);
			try { checkMachineOperands(fn.instructions, registers[id], id); }
			catch (error) { throw Object.assign(error, { registers }); }
			for (const [op, , target, window] of fn.instructions)
				if (op === OP.CALL && (window & CALL_DISCARD) && !discardableResult(results[target]))
					throw new Error('Discarded CALL needs an immediate return in function ' + id);
		}
	}
	return { registers, parameters, results, settled, promises, delivered, cells: cells && { of: cells.of, kinds, settled: settledCells } };
}

export function writeRegisterTypes(writer, program) {
	const { registers, parameters, results } = programTypes(program);
	const heap = program.functions.some(fn => fn.instructions.some(([op]) =>
		op === OP.STRUCT_NEW || op === OP.FIELD_GET || op === OP.FIELD_SET));
	writer.u32(0x101 | (heap ? 2 : 0)); // TYPED | CONTRACTS | optional HEAP
	writer.u16(program.functions.length);
	for (const reps of registers) {
		writer.u16(reps.length);
		for (const rep of reps) writer.u16(rep);
	}
	for (const [id, fn] of program.functions.entries()) {
		writer.u8(parameters[id].length);
		// Conservatively fallible. Bit 3 asks for the early release of dead references.
		writer.u8(4 | (fn.async ? 1 : 0) | (fn.generator ? 2 : 0) | (fn.expanded ? 8 : 0));
		writer.u16(results[id]);
		for (const rep of parameters[id]) writer.u16(rep);
	}
}
