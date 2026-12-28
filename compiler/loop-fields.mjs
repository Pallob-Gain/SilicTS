// SilicTS field references held across loops. Project license not selected.
import { OP, writes } from './opcodes.mjs';
import { RECORD_REP } from './numeric-bytecode.mjs';
import { VALUE_READS } from './operands.mjs';

const REFERENCE = 13, REGISTER_LIMIT = 224, FIELD_LIMIT = 4;
const jumps = op => op === OP.JUMP || op === OP.JUMP_FALSE;
const field = operand => operand & 0xffff, kind = operand => (operand >>> 16) & 255;

// Operations that neither run application code nor write a named property.
// FIELD_SET names the field it writes and is compared separately.
const QUIET = new Set([OP.CONST, OP.LOAD_STATE, OP.STORE_STATE, OP.MOVE, OP.ADD, OP.SUB, OP.MUL, OP.DIV, OP.MOD, OP.EQ,
	OP.LT, OP.LE, OP.NOT, OP.NEG, OP.JUMP, OP.JUMP_FALSE, OP.RETURN, OP.THROW, OP.TEXT, OP.CELL, OP.CELL_GET, OP.CELL_SET,
	OP.BUFFER_OP, OP.PRIMITIVE, OP.POLL, OP.PANIC, OP.UNWRAP, OP.TAG_TEST, OP.BOX, OP.UNBOX, OP.STRUCT_NEW, OP.FIELD_GET,
	OP.SEQ_GET, OP.SEQ_SET, OP.SEQ_AT, OP.SEQ_OP, OP.FUNCTION_TEST, OP.CLOSURE_CAPTURE]);

/** Loops with one entry, widest first. A loop spans from its header to its
 * last back edge. An error can enter a handler inside only from inside. */
function loops(code, handlers) {
	const ends = new Map();
	for (const [pc, [op, , , target]] of code.entries())
		if (jumps(op) && target <= pc) ends.set(target, Math.max(pc, ends.get(target) ?? 0));
	return [...ends].filter(([start, end]) => code.every(([op, , , target], pc) =>
		!jumps(op) || pc >= start && pc <= end || target <= start || target > end) &&
		handlers.every(handler => handler.catchPC < start || handler.catchPC > end || handler.start >= start && handler.end <= end + 1))
		.sort(([a, b], [c, d]) => (d - c) - (b - a));
}

/**
 * Load a reference field once before a loop that cannot write it. The
 * receiver is a proven record, so the load has no failure to move. All
 * effects in the loop are known not to run application code, and a store
 * must name another field.
 */
export function holdLoopFields(compiler, fn, reps, info, boundary) {
	const code = fn.instructions, handlers = info.handlers.get(fn.id) ?? [];
	if (fn.generator || fn.fixedRegisters ||
		!code.some(([op, , , c]) => op === OP.FIELD_GET && kind(c) === REFERENCE)) return false;
	const arity = info.arity.get(fn.id) ?? 0, inserted = new Map(), regions = loops(code, handlers);
	const definitions = Array.from({ length: fn.registers }, () => []);
	for (const [pc, instruction] of code.entries()) for (const register of writes(instruction)) definitions[register].push(pc);
	// The receiver holds its record on every path into the loop.
	const ready = (receiver, start) => {
		const [at, ...others] = definitions[receiver];
		if (handlers.some(handler => handler.catchRegister === receiver)) return false;
		if (receiver < arity) return at === undefined;
		return at !== undefined && !others.length && at < start &&
			!handlers.some(handler => handler.start <= at && handler.catchPC > at && handler.catchPC <= start || handler.end > at + 1 && handler.catchPC <= at) &&
			!code.some(([op, , , target], pc) => jumps(op) && (pc < at && target > at && target <= start || pc > at && target <= at));
	};
	const quiet = (start, end, key) => {
		for (let pc = start; pc <= end; pc++) {
			const [op, , b, c] = code[pc];
			if (op === OP.FIELD_SET ? field(c) === key : op === OP.CALL ? !info.kernel[b] :
				op === OP.VALUE_OP ? !VALUE_READS.has(b) : !QUIET.has(op)) return false;
		}
		return true;
	};
	const held = new Map();
	for (const [pc, instruction] of code.entries()) {
		const [op, , receiver, operand] = instruction;
		if (op !== OP.FIELD_GET || kind(operand) !== REFERENCE || !(reps[receiver] & RECORD_REP)) continue;
		const region = regions.find(([start, end]) => pc >= start && pc <= end && ready(receiver, start) && quiet(start, end, field(operand)));
		if (!region) continue;
		const [start, end] = region, id = `${start}:${receiver}:${operand}`;
		if (!held.has(id)) {
			const list = inserted.get(start) ?? { end, loads: [] };
			if (list.loads.length === FIELD_LIMIT || fn.registers >= REGISTER_LIMIT) continue;
			inserted.set(start, list);
			held.set(id, fn.registers++);
			list.loads.push([OP.FIELD_GET, held.get(id), receiver, operand]);
		}
		instruction[0] = OP.MOVE;
		instruction[2] = held.get(id);
		instruction[3] = 0;
	}
	if (!inserted.size) return false;
	const start = new Uint32Array(code.length + 1);
	let added = 0;
	for (let pc = 0; pc <= code.length; pc++) {
		added += inserted.get(pc)?.loads.length ?? 0;
		start[pc] = pc + added;
	}
	const next = [];
	for (const [pc, instruction] of code.entries()) {
		next.push(...inserted.get(pc)?.loads ?? [], instruction);
		if (!jumps(instruction[0])) continue;
		// A back edge skips the loads.
		const target = instruction[3], loop = inserted.get(target);
		instruction[3] = start[target] - (loop && !(pc >= target && pc <= loop.end) ? loop.loads.length : 0);
	}
	fn.instructions = next;
	for (const handler of handlers) for (const key of ['start', 'end', 'catchPC']) handler[key] = start[handler[key]];
	if (boundary.code === code) {
		boundary.code = next;
		boundary.boxes = boundary.boxes.map(pc => start[pc]);
	}
	if (fn.implicitReturns) fn.implicitReturns = fn.implicitReturns.map(pc => start[pc]);
	if (fn.scalarReads) fn.scalarReads = fn.scalarReads.map(read => ({ ...read, pc: start[read.pc] }));
	compiler.sourceMap?.remapPCs(fn.id, start);
	return true;
}
