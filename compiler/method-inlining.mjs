// SilicTS inline expansion of direct calls. Project license not selected.
import { OP, writes } from './opcodes.mjs';
import { WINDOWS, awaitedOnce, catchable, reads, rename, window } from './operands.mjs';
import { followTable } from './reachability.mjs';
import { REP, programTypes } from './types.mjs';
import { provenTypes } from './absent-operands.mjs';
import { loopRegisters, registerPeak, scalarBodies } from './registers.mjs';
import { around, failingFunctions } from './idle-handlers.mjs';
import { expansionKey } from './crowded-records.mjs';

const BODY_LIMIT = 80, GROWTH_LIMIT = 600, DEPTH_LIMIT = 4;
export const REGISTER_LIMIT = 224;
// Outside of a loop, a body of this size is about as long as its call. A body with one call moves as a whole.
const SMALL_LIMIT = 24, SMALL_GROWTH_LIMIT = 300;
// The allocation can share registers. Then only those that hold a value at the same time count.
// Values of different types need different slots. There the rest of the frame holds windows and checks.
export const PEAK_LIMIT = 144;
export const SLOT_LIMIT = 208;
// The peak together with all registers of the loops that can have a fast form. A loop that shares them loses that form.
// That costs more than a call that stays, unless the call runs as often as the loop.
const LOOPED_LIMIT = 160;
const HANDLER_LIMIT = 4096, NESTED_HANDLERS = 32;
// A function can have 65,536 instructions and 65,535 virtual registers. The passes after this one add polls and checks.
const CODE_LIMIT = 60000;
// These operations belong to the activation they run in.
const ACTIVATION = new Set([OP.AWAIT, OP.GENERATOR_START, OP.GENERATOR_YIELD]);

const jumps = op => op === OP.JUMP || op === OP.JUMP_FALSE;
const ENDS = new Set([OP.JUMP, OP.RETURN, OP.THROW, OP.PANIC]);

function describe(fn, arity, handlers, fails) {
	if (arity === undefined || fn.generator || fn.fixedRegisters || (fn.restIndex ?? 255) !== 255 ||
		fn.instructions.length > BODY_LIMIT || fn.instructions.some(([op]) => ACTIVATION.has(op))) return;
	// An error that leaves an async body reaches the handler at an AWAIT, after a
	// turn. The body handles its own errors at once.
	const rejects = !!fn.async && fn.instructions.some((instruction, pc) =>
		(instruction[0] === OP.CALL ? fails()[instruction[2]] : instruction[0] === OP.THROW || catchable(instruction)) && !handled(handlers, pc));
	const written = new Set(handlers.map(handler => handler.catchRegister)), windowed = new Set();
	for (const instruction of fn.instructions) {
		for (const register of writes(instruction)) written.add(register);
		// A window needs neighbouring registers, so its members keep their own.
		const range = WINDOWS.has(instruction[0]) && window(instruction[3]);
		for (let i = 0; i < (range?.count ?? 0); i++) windowed.add(range.base + i);
	}
	// The entry checks of the parameters. A call site can use the proof of
	// its own argument instead.
	const checks = new Map((fn.scalarInputs ?? []).map(({ register, rep }) => [register, rep]));
	return { fn, arity, checks, windowed, written, rejects, handlers: handlers.map(handler => ({ ...handler })) };
}

/** The number of handlers around an instruction. */
const handled = (handlers, pc) => handlers.filter(handler => pc >= handler.start && pc < handler.end).length;

/** The type of each register. They only tell which registers can share a slot, so an operand of a wrong type does not matter here. */
function registerTypes(compiler) {
	try { return programTypes(compiler).registers; }
	catch (error) {
		if (!error.registers) throw error;
		return error.registers;
	}
}

/** The functions that direct calls can lead back to themselves. */
function recursive(functions) {
	const targets = functions.map(fn => new Set(fn.instructions.filter(([op]) => op === OP.CALL || op === OP.ASYNC_CALL).map(([, , target]) => target)));
	return new Set(targets.flatMap((_, id) => {
		const seen = new Set(targets[id]);
		for (const next of seen) for (const target of targets[next] ?? []) seen.add(target);
		return seen.has(id) ? [id] : [];
	}));
}

// The result of these operations is a text, a number, a Boolean or a new record.
const PLAIN = new Set([OP.CONST, OP.TEXT, OP.ADD, OP.STRUCT_NEW, OP.UNBOX]);
/** Whether the value of a RETURN is never a Promise. An async function would wait for that. */
function returnsPlain(code, pc, reps, handlers) {
	const targets = new Set(code.filter(([op]) => jumps(op)).map(([, , , target]) => target));
	for (const handler of handlers) targets.add(handler.catchPC);
	let register = code[pc][1];
	for (;;) {
		if (reps[register] !== REP.DYN) return true;
		if (targets.has(pc) || --pc < 0) return false;
		const instruction = code[pc], [op, , source] = instruction;
		if (jumps(op) || !writes(instruction).includes(register)) continue;
		if (op !== OP.MOVE) return PLAIN.has(op);
		register = source;
	}
}

/** Registers of the loops of a function: every pc between a jump back and its target. */
export function loopPCs(code) {
	const inside = new Uint8Array(code.length);
	for (const [pc, [op, , , target]] of code.entries()) if (jumps(op) && target <= pc) inside.fill(1, target, pc + 1);
	return inside;
}
/** How many loops contain each instruction. */
function loopDepths(code) {
	const ends = new Map(), depths = new Int32Array(code.length + 1);
	for (const [pc, [op, , , target]] of code.entries()) if (jumps(op) && target <= pc) ends.set(target, pc + 1);
	for (const [start, end] of ends) { depths[start]++; depths[end]--; }
	for (let pc = 1; pc < code.length; pc++) depths[pc] += depths[pc - 1];
	return depths;
}

/** How many places of the program name each function. */
function countUses(functions) {
	const uses = new Uint32Array(functions.length);
	for (const { instructions } of functions) for (const [op, , target] of instructions) if (op === OP.CALL || op === OP.ASYNC_CALL || op === OP.CLOSURE) uses[target]++;
	return uses;
}

/**
 * Expand small functions and methods at their direct calls in loops, and the
 * smallest ones also at other calls. Code that runs once at startup keeps the
 * calls outside of its loops. The body
 * then works on the caller's registers: arguments and the result keep their
 * types, and field accesses of one receiver share their checks. All effects
 * keep their order. The variables that a function captures are arguments of a
 * direct call, so the body uses the same cells. A function that native code
 * calls without a frame keeps its call, and so does a recursive one.
 * Only a body that cannot suspend is expanded. The handlers of the body move
 * with it, and any other failure reaches the handler around the call. Its
 * source position stays that of the function. The caller may suspend: its
 * registers then keep the expanded values.
 * A call of an async function is expanded if the next instruction awaits it and
 * its result cannot be a Promise. The AWAIT stays and takes the same turn. An
 * error that leaves the body becomes the AWAIT of a rejected Promise.
 * Returns whether any call was expanded.
 */
export function inlineCalls(compiler) {
	const { functions } = compiler;
	const arity = new Map((compiler.callables ?? []).map(item => [item.fn, item.arity]));
	const handlers = new Map();
	for (const handler of compiler.handlers ?? []) {
		if (!handlers.has(handler.function)) handlers.set(handler.function, []);
		handlers.get(handler.function).push(handler);
	}
	const scalar = scalarBodies(compiler), returning = recursive(functions);
	const own = id => handlers.get(id) ?? [], describeAll = () => {
		let failing;
		const fails = () => failing ??= failingFunctions(functions, functions.map(fn => own(fn.id)));
		return functions.map((fn, id) => fn.receivesThis || !scalar[id] && !returning.has(id) ? describe(fn, arity.get(fn.id), own(fn.id), fails) : undefined);
	};
	let bodies = describeAll();
	if (!bodies.some(Boolean)) return false;
	let expanded = false;
	const waits = functions.some(fn => fn.instructions.some(([op, , target]) => op === OP.ASYNC_CALL && bodies[target]));
	const shares = process.env.SILICTS_REGISTER_ALLOCATION !== '0';
	const reps = waits ? provenTypes(compiler, {}, { handlers: own, edited() { bodies = describeAll(); } }).registers : registerTypes(compiler);
	for (const [id, body] of bodies.entries())
		if (body?.fn.async && !(waits && body.fn.instructions.every(([op], pc) => op !== OP.RETURN || returnsPlain(body.fn.instructions, pc, reps[id], body.handlers)))) bodies[id] = undefined;
	// Expand from the original bodies, whatever happens to a function itself.
	const originals = bodies.map((body, id) => body && {
		...body, foldsCopies: !!functions[id].recordSlots?.size, code: functions[id].instructions.map(instruction => followTable(compiler, instruction, [...instruction])), registers: functions[id].registers, types: reps[id].slice(0, functions[id].registers),
		scalarReads: (functions[id].scalarReads ?? []).filter(({ pc, op }) => functions[id].instructions[pc] === op),
		argumentChecks: new Set([...functions[id].instructions.entries()].filter(([, ins]) => functions[id].inlineArgumentChecks?.has(ins)).map(([pc]) => pc)),
		positions: compiler.sourceMap?.positions.get(id),
	});
	const uses = countUses(functions), loops = originals.map(body => !!body && loopPCs(body.code).some(Boolean));
	// A call costs little beside the loop of its body. The loop gains nothing here.
	const isSmall = target => !loops[target] && originals[target].code.length <= (uses[target] === 1 ? BODY_LIMIT : SMALL_LIMIT);
	const count = flags => flags.reduce((sum, flag) => sum + flag, 0);
	const looped = [], bodyLooped = target => looped[target] ??= count(loopRegisters(originals[target].code, originals[target].registers));
	const peaks = [], bodyPeak = target => peaks[target] ??= registerPeak(originals[target].code, originals[target].registers, originals[target].handlers, originals[target].types);
	for (const fn of functions) {
		if (fn.generator || fn.fixedRegisters) continue;
		if (!handlers.has(fn.id)) handlers.set(fn.id, []);
		const own = handlers.get(fn.id);
		const isRepeated = fn !== compiler.asyncLanguage?.startup;
		let growth = 0, smallGrowth = 0;
		// A function that found no room for more keeps its other calls.
		const isNarrow = !shares || !!compiler.closedHelpers?.has(expansionKey(compiler, fn));
		let peak, depths, inLoops = [], isExact = false;
		const types = [...reps[fn.id].slice(0, fn.registers)];
		// An expansion adds at most what its body needs. Count again only if that is too much.
		const shareable = (target, at) => {
			const body = bodyPeak(target), isLow = () => !!peak && peak.values + body.values + 2 <= PEAK_LIMIT && peak.slots + body.slots + 2 <= SLOT_LIMIT && keepsLoops(target, at);
			if (isLow() || isExact) return isLow();
			peak = registerPeak(fn.instructions, fn.registers, own, types);
			isExact = true;
			return isLow();
		};
		// An expanded call can be the last one of its loop, so the count of these registers can grow by more than the body has.
		const keepsLoops = (target, at) => {
			const depth = (depths ??= loopDepths(fn.instructions))[at], held = bodyLooped(target) + (inLoops[depth] ??= count(loopRegisters(fn.instructions, fn.registers, depth)));
			return !held || peak.values + held <= LOOPED_LIMIT;
		};
		const fits = (target, at) => fn.registers + originals[target].registers + 2 <= REGISTER_LIMIT ||
			!isNarrow && fn.registers + originals[target].registers <= CODE_LIMIT && shareable(target, at);
		// The functions an instruction came from. A body never enters itself.
		let origin = fn.instructions.map(() => []);
		for (;;) {
			const inside = loopPCs(fn.instructions);
			const find = accepts => fn.instructions.findIndex(([op, , target], at) => (op === OP.CALL || op === OP.ASYNC_CALL) && originals[target] && accepts(target, at) &&
				target !== fn.id && (op === OP.CALL || awaitedOnce(fn.instructions, own, at)) && origin[at].length < DEPTH_LIMIT && !origin[at].includes(target) &&
				(!originals[target].handlers.length && !originals[target].rejects || compiler.handlers.length + originals[target].handlers.length + 2 <= HANDLER_LIMIT &&
					handled(own, at) + originals[target].handlers.length + 1 <= NESTED_HANDLERS) &&
				fn.instructions.length + originals[target].code.length <= CODE_LIMIT && fits(target, at));
			let pc = find((target, at) => inside[at] && growth + originals[target].code.length <= GROWTH_LIMIT);
			const isLoop = pc >= 0;
			if (!isLoop && isRepeated) pc = find((target, at) => !inside[at] && isSmall(target) && smallGrowth + originals[target].code.length <= SMALL_GROWTH_LIMIT);
			if (pc < 0) break;
			const [, result, target] = fn.instructions[pc], body = originals[target];
			if (isLoop) growth += body.code.length;
			else smallGrowth += body.code.length;
			// The copies of record fields can go here as well.
			fn.foldsCopies ||= body.foldsCopies;
			// The references of the body now end in this function.
			expanded = fn.expanded = true;
			origin = expand(compiler, fn, pc, body, own, origin);
			types.push(...body.types);
			while (types.length < fn.registers) types.push(types[result]);
			if (fn.registers > REGISTER_LIMIT) fn.sharesExpansions = true;
			isExact = false;
			depths = undefined;
			inLoops = [];
			if (peak) { peak.values += bodyPeak(target).values + 2; peak.slots += bodyPeak(target).slots + 2; }
		}
	}
	return expanded;
}

/** Follow copies back to a register that keeps the value until the call. `passed` collects the copies. */
function sourceOf(code, entries, pc, register, passed) {
	passed.add(register);
	const changed = new Set();
	for (let at = pc - 1; at >= 0 && !entries.has(at + 1); at--) {
		const instruction = code[at], [op, a, b, transfer] = instruction;
		if (a === register && op === OP.MOVE && !transfer && !changed.has(b)) passed.add(register = b);
		else if (writes(instruction).includes(register)) break;
		for (const written of writes(instruction)) changed.add(written);
	}
	return register;
}

function expand(compiler, fn, call, body, handlers, origin) {
	const code = fn.instructions, [, result, target, c] = code[call];
	const args = window(c), base = fn.registers;
	const entries = new Set(handlers.flatMap(handler => [handler.start, handler.end, handler.catchPC]));
	for (const [op, , , to] of code) if (jumps(op)) entries.add(to);
	const map = Array.from({ length: body.registers }, (_, register) => base + register), prefix = [], passed = new Set();
	const joined = base + body.registers, rejected = joined + 1, error = joined + 2;
	fn.registers += body.registers + (body.rejects ? 3 : 1);
	for (let i = 0; i < body.arity; i++) {
		const register = args.base + i, source = sourceOf(code, entries, call, register, passed), check = body.checks.get(i);
		const kept = body.windowed.has(i) || body.written.has(i) && check === undefined;
		if (check !== undefined) {
			const instruction = [OP.UNBOX, map[i], source, check];
			(fn.inlineArgumentChecks ??= new Set()).add(instruction);
			prefix.push(instruction);
		} else if (kept) prefix.push([OP.MOVE, map[i], source, 0]);
		else map[i] = source;
	}
	const used = code.some((instruction, pc) => pc !== call && reads(instruction).includes(result));
	const inlined = [], from = [], reached = [];
	const first = call + prefix.length;
	// A return leaves the body. Its last one simply continues. If it is the only
	// one, the variable of its value goes straight to the result.
	const returns = body.code.filter(([op]) => op === OP.RETURN);
	const single = returns.length === 1 && body.code.at(-1) === returns[0] && map[returns[0][1]] !== result ? map[returns[0][1]] : undefined;
	const joins = used && single === undefined, start = [];
	let size = 0;
	for (const [pc, instruction] of body.code.entries()) {
		start.push(size);
		size += instruction[0] === OP.RETURN ? Number(joins) + Number(pc !== body.code.length - 1) : 1;
	}
	start.push(size);
	const end = first + size;
	for (const [pc, instruction] of body.code.entries()) {
		const [op, value] = instruction;
		const emit = next => { inlined.push(next); from.push(pc); };
		if (op === OP.RETURN) {
			if (joins) emit([OP.MOVE, joined, map[value], 0]);
			if (pc !== body.code.length - 1) emit([OP.JUMP, 0, 0, end]);
			continue;
		}
		const next = followTable(compiler, instruction, rename(instruction, map));
		if (jumps(op)) next[3] = first + start[instruction[3]];
		if (body.argumentChecks.has(pc)) (fn.inlineArgumentChecks ??= new Set()).add(next);
		reached.push([pc, next]);
		emit(next);
	}
	const tail = used ? [[OP.MOVE, result, single ?? joined, 0]] : [];
	const added = [...prefix, ...inlined, ...tail], shift = added.length - 1;
	const position = pc => pc <= call ? pc : pc + shift;
	for (const [at, instruction] of code.entries()) if (jumps(instruction[0]) && at !== call) instruction[3] = position(instruction[3]);
	for (const handler of handlers) {
		handler.start = position(handler.start);
		handler.end = position(handler.end);
		handler.catchPC = position(handler.catchPC);
	}
	const protect = (start, end, catchPC, catchRegister) => {
		const handler = { function: fn.id, start, end, catchPC, catchRegister };
		handlers.push(handler);
		compiler.handlers.push(handler);
	};
	const outer = body.rejects ? around(handlers, first) : undefined, site = compiler.sourceMap?.positions.get(fn.id)?.find(entry => entry.pc === call);
	moveSources(compiler, fn, call, shift, prefix.length, from, body.positions, tail.length);
	for (const { start: from, end: to, catchPC, catchRegister } of body.handlers)
		protect(first + start[from], first + start[to], first + start[catchPC], map[catchRegister]);
	const reading = (fn.scalarReads ?? []).filter(({ pc, op }) => code[pc] === op).map(read => read.pc === call
		? tail.length ? { ...read, pc: call + shift, op: tail[0] } : undefined : { ...read, pc: position(read.pc) }).filter(Boolean);
	const copies = new Map(reached);
	for (const read of body.scalarReads)
		if (copies.has(read.pc)) reading.push({ ...read, pc: first + start[read.pc], op: copies.get(read.pc), value: map[read.value] });
	fn.scalarReads = reading.length ? reading : undefined;
	fn.implicitReturns = fn.implicitReturns?.map(position);
	fn.instructions = [...code.slice(0, call), ...added, ...code.slice(call + 1)];
	const chain = [...origin[call], target], origins = [...origin.slice(0, call), ...added.map(() => chain), ...origin.slice(call + 1)];
	if (body.rejects) {
		const at = outer && ENDS.has(fn.instructions[outer.catchPC - 1][0]) ? outer.catchPC : fn.instructions.length;
		// The AWAIT of a rejected Promise always throws. The THROW only ends the block.
		const steps = [[OP.PROMISE_REJECT, rejected, error, 0], [OP.AWAIT, rejected, rejected, 0], [OP.THROW, error, 0, 0]];
		insert(compiler, fn, handlers, at, steps, site);
		if (outer) protect(at, at + steps.length, outer.catchPC, outer.catchRegister);
		protect(first, end, at, error);
		origins.splice(at, 0, ...steps.map(() => chain));
	}
	return dropUnused(compiler, fn, handlers, register => register >= base || passed.has(register), origins);
}

/**
 * Put steps for an error into a function where the normal code does not pass:
 * in front of the handler that receives the error, or behind the function.
 */
function insert(compiler, fn, handlers, at, steps, site) {
	const move = pc => pc < at ? pc : pc + steps.length;
	for (const instruction of fn.instructions) if (jumps(instruction[0])) instruction[3] = move(instruction[3]);
	for (const handler of handlers) {
		handler.start = move(handler.start);
		handler.end = move(handler.end - 1) + 1;
		handler.catchPC = move(handler.catchPC);
	}
	fn.instructions.splice(at, 0, ...steps);
	fn.implicitReturns = fn.implicitReturns?.map(move);
	fn.scalarReads = fn.scalarReads?.map(read => ({ ...read, pc: move(read.pc) }));
	const entries = compiler.sourceMap?.positions.get(fn.id);
	if (entries) compiler.sourceMap.positions.set(fn.id, [...entries.filter(entry => entry.pc < at),
		...site ? steps.map((_, i) => ({ ...site, pc: at + i })) : [], ...entries.filter(entry => entry.pc >= at).map(entry => ({ ...entry, pc: move(entry.pc) }))]);
}

/** Give each expanded instruction the position of its original. */
function moveSources(compiler, fn, call, shift, prefix, from, positions, tail) {
	const map = compiler.sourceMap;
	if (!map) return;
	const own = map.positions.get(fn.id) ?? [], site = own.find(entry => entry.pc === call), byPC = new Map();
	for (const entry of positions ?? []) if (!byPC.has(entry.pc)) byPC.set(entry.pc, entry);
	const result = own.filter(entry => entry.pc < call);
	const add = (pc, entry) => { if (entry) result.push({ ...entry, pc }); };
	for (let i = 0; i < prefix; i++) add(call + i, site);
	for (const [i, pc] of from.entries()) add(call + prefix + i, byPC.get(pc) ?? site);
	for (let i = 0; i < tail; i++) add(call + shift, site);
	for (const entry of own) if (entry.pc > call) result.push({ ...entry, pc: entry.pc + shift });
	map.positions.set(fn.id, result);
}

/** Remove the copies and constants that only the call would have read. */
function dropUnused(compiler, fn, handlers, mine, origin) {
	const uses = new Uint32Array(fn.registers), remove = new Set();
	for (const instruction of fn.instructions) for (const register of reads(instruction)) uses[register]++;
	for (let count = -1; count !== remove.size;) {
		count = remove.size;
		for (const [pc, [op, a, source, transfer]] of fn.instructions.entries()) {
			if (op !== OP.CONST && (op !== OP.MOVE || transfer) || uses[a] || !mine(a) || remove.has(pc)) continue;
			remove.add(pc);
			if (op === OP.MOVE) uses[source]--;
		}
	}
	if (!remove.size) return origin;
	const positions = new Uint32Array(fn.instructions.length + 1);
	for (let pc = 0; pc < fn.instructions.length; pc++) positions[pc + 1] = positions[pc] + !remove.has(pc);
	for (const instruction of fn.instructions) if (jumps(instruction[0])) instruction[3] = positions[instruction[3]];
	for (const handler of handlers) for (const key of ['start', 'end', 'catchPC']) handler[key] = positions[handler[key]];
	fn.instructions = fn.instructions.filter((_, pc) => !remove.has(pc));
	if (fn.implicitReturns) fn.implicitReturns = fn.implicitReturns.filter(pc => !remove.has(pc)).map(pc => positions[pc]);
	if (fn.scalarReads) fn.scalarReads = fn.scalarReads.filter(read => !remove.has(read.pc)).map(read => ({ ...read, pc: positions[read.pc] }));
	compiler.sourceMap?.remapPCs(fn.id, positions);
	return origin.filter((_, pc) => !remove.has(pc));
}
