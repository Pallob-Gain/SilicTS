// SilicTS field references held across loops. Project license not selected.
import { OP, writes } from './opcodes.mjs';
import { RECORD_REP } from './numeric-bytecode.mjs';
import { VALUE_READS, catchable } from './operands.mjs';
import { registerPeak } from './registers.mjs';
import { PEAK_LIMIT, REGISTER_LIMIT, SLOT_LIMIT } from './method-inlining.mjs';
import { loadsKey } from './crowded-records.mjs';
import { followTable } from './reachability.mjs';
import { isInstance } from './present-values.mjs';

const REFERENCE = 13, FIELD_LIMIT = 4, PATH_LIMIT = 4, COPY_LIMIT = 8;
const jumps = op => op === OP.JUMP || op === OP.JUMP_FALSE;
const field = operand => operand & 0xffff, kind = operand => (operand >>> 16) & 255;

// Operations that neither run application code nor write a named property.
// FIELD_SET names the field it writes and is compared separately. So is a
// direct call, by what its function does (`fieldWriters`).
const QUIET = new Set([OP.CONST, OP.LOAD_STATE, OP.STORE_STATE, OP.MOVE, OP.ADD, OP.SUB, OP.MUL, OP.DIV, OP.MOD, OP.EQ,
	OP.LT, OP.LE, OP.NOT, OP.NEG, OP.JUMP, OP.JUMP_FALSE, OP.RETURN, OP.THROW, OP.TEXT, OP.CELL, OP.CELL_GET, OP.CELL_SET,
	OP.BUFFER_OP, OP.PRIMITIVE, OP.POLL, OP.PANIC, OP.UNWRAP, OP.TAG_TEST, OP.BOX, OP.UNBOX, OP.STRUCT_NEW, OP.FIELD_GET,
	OP.SEQ_GET, OP.SEQ_SET, OP.SEQ_AT, OP.SEQ_OP, OP.LOG, OP.LOG_ERROR, OP.NEW_ERROR, OP.ERROR_MESSAGE, OP.ERROR_NAME, OP.IS_ERROR,
	OP.FUNCTION_TEST, OP.CLOSURE_CAPTURE]);
const isQuiet = ([op, , b]) => op === OP.VALUE_OP ? VALUE_READS.has(b) : QUIET.has(op);

/**
 * Tells whether a direct call leaves a field of all records alone. The
 * function and every one that it calls may store other fields, and must have
 * no operation that can run unknown code.
 */
export function fieldWriters(functions) {
	let stores;
	const solve = () => {
		const calls = functions.map(() => new Set());
		stores = functions.map(({ instructions }, id) => {
			const keys = new Set();
			for (const instruction of instructions) {
				const [op, , target, c] = instruction;
				if (op === OP.FIELD_SET) keys.add(field(c));
				else if (op === OP.CALL) calls[id].add(target);
				else if (!isQuiet(instruction)) return;
			}
			return keys;
		});
		for (let changed = true; changed;) {
			changed = false;
			for (const [id, targets] of calls.entries()) for (const target of targets) {
				if (!stores[id]) break;
				const size = stores[id].size;
				if (stores[target]) for (const key of stores[target]) stores[id].add(key);
				else stores[id] = undefined;
				changed ||= stores[id]?.size !== size;
			}
		}
	};
	return (id, key) => {
		if (!stores) solve();
		return !!stores[id] && !stores[id].has(key);
	};
}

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

/** The instructions that the function can reach without passing `at`. An error of `at` itself leaves before its result. */
function reachableWithout(at, code, handlers) {
	const seen = new Uint8Array(code.length + 1), work = [0];
	seen[0] = 1;
	const visit = pc => { if (!seen[pc]) { seen[pc] = 1; work.push(pc); } };
	while (work.length) {
		const pc = work.pop(), instruction = code[pc];
		if (!instruction) continue;
		const [op, , , target] = instruction;
		if (op === OP.THROW || catchable(instruction))
			for (const { start, end, catchPC } of handlers) if (pc >= start && pc < end) visit(catchPC);
		if (pc === at) continue;
		if (jumps(op)) visit(target);
		if (![OP.JUMP, OP.RETURN, OP.THROW, OP.PANIC].includes(op)) visit(pc + 1);
	}
	return seen;
}

/**
 * Load a reference field once before a loop that cannot write it. The
 * receiver is an object with this field, by its type in the code or by the
 * declarations of the source (`present-values.mjs`), so the load has no failure
 * to move. All effects in the loop are known not to run unknown code, and a
 * store must name another field. A path such as `a.b.c` takes one round for
 * each of its fields.
 */
export function holdLoopFields(compiler, fn, reps, info, boundary, leaves) {
	const loads = new Map();
	let rounds = 0;
	while (rounds < PATH_LIMIT && holdFields(compiler, fn, reps, info, boundary, leaves, loads)) rounds++;
	return rounds > 0;
}

// `loads` counts the loads in front of each loop, by its first instruction.
function holdFields(compiler, fn, reps, info, boundary, leaves, loads) {
	const code = fn.instructions, handlers = info.handlers.get(fn.id) ?? [];
	if (fn.generator || fn.fixedRegisters ||
		!code.some(([op, , , c]) => op === OP.FIELD_GET && kind(c) === REFERENCE)) return false;
	const arity = info.arity.get(fn.id) ?? 0, inserted = new Map(), regions = loops(code, handlers);
	const definitions = Array.from({ length: fn.registers }, () => []), skipping = new Map(), silent = new Map();
	for (const [pc, instruction] of code.entries()) for (const register of writes(instruction)) definitions[register].push(pc);
	for (const { catchRegister } of handlers) definitions[catchRegister].push(-1);
	// The one instruction that gives a register its value has run on every path to `pc`.
	const isSet = (register, pc) => {
		// This round has not placed the loads of `held` yet.
		const [at, ...others] = definitions[register] ?? [];
		if (register < arity) return at === undefined;
		if (at === undefined || at < 0 || others.length) return false;
		if (!skipping.has(at)) skipping.set(at, reachableWithout(at, code, handlers));
		return !skipping.get(at)[pc];
	};
	// The receiver, or a register it was copied from, if that holds an object
	// with the field before the loop. Each copy runs between its source and its
	// use, so all of them hold the same one in the loop. A test in the loop can
	// stand before a copy, so each register needs a proof of its own.
	const sourceOf = (load, pc, start, end) => {
		let register = load[2], found;
		const isTyped = reps[register] & RECORD_REP, decl = compiler.commonLoads?.get(load);
		const isObject = register => {
			if (isTyped || !decl && reps[register] & RECORD_REP) return true;
			const type = register >= arity ? compiler.presentValues?.get(code[definitions[register][0]]) : register === fn.thisRegister ? fn.instanceType : undefined;
			return !!type && (!decl || isInstance(compiler, type, decl));
		};
		for (let copies = 0; copies <= COPY_LIMIT && isSet(register, pc); copies++) {
			const at = definitions[register][0];
			if (isSet(register, start) && !(at >= start && at <= end) && isObject(register)) found = register;
			if (at === undefined || code[at][0] !== OP.MOVE || code[at][3]) break;
			[register, pc] = [code[at][2], at];
		}
		return found;
	};
	const quiet = (start, end, key) => {
		const id = start + ':' + key;
		if (!silent.has(id)) silent.set(id, code.slice(start, end + 1).every(instruction => {
			const [op, , b, c] = instruction;
			return op === OP.FIELD_SET ? field(c) !== key : op === OP.CALL ? info.kernel[b] || leaves(b, key) : isQuiet(instruction);
		}));
		return silent.get(id);
	};
	const held = new Map();
	// How many more registers the function can have. The allocation can share
	// them, so a large function needs room only for the values that it holds
	// at the same time. One that did not fit has no such loads.
	let room;
	const shared = () => {
		if (compiler.closedHelpers?.has(loadsKey(compiler, fn))) return 0;
		const { values, slots } = registerPeak(code, fn.registers, handlers, reps);
		return Math.min(PEAK_LIMIT - values, SLOT_LIMIT - slots);
	};
	const fits = () => held.size < (room ??= Math.max(REGISTER_LIMIT - fn.registers, shared()));
	for (const [pc, instruction] of code.entries()) {
		const [op, , receiver, operand] = instruction;
		if (op !== OP.FIELD_GET || kind(operand) !== REFERENCE || !(reps[receiver] & RECORD_REP) && !compiler.commonLoads?.has(instruction)) continue;
		let source;
		const region = regions.find(([start, end]) => pc >= start && pc <= end && quiet(start, end, field(operand)) &&
			(source = sourceOf(instruction, pc, start, end)) !== undefined);
		if (!region) continue;
		const [start, end] = region, id = `${start}:${source}:${operand}`;
		if (!held.has(id)) {
			const list = inserted.get(start) ?? { end, loads: [] }, count = loads.get(code[start]) ?? 0;
			if (count === FIELD_LIMIT || !fits()) continue;
			loads.set(code[start], count + 1);
			inserted.set(start, list);
			held.set(id, fn.registers++);
			if (fn.registers > REGISTER_LIMIT) fn.holdsLoads = true;
			list.loads.push(followTable(compiler, instruction, [OP.FIELD_GET, held.get(id), source, operand]));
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
