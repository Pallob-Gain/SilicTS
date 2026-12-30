// SilicTS direct calls of callbacks. Project license not selected.
import ts from 'typescript';
import { OP, callOp, writes } from './opcodes.mjs';
import { WINDOWS, awaitedOnce, reads, rename, window } from './operands.mjs';
import { namedFunction } from './reachability.mjs';
import { replaceCode } from './checked-operands.mjs';
import { loopPCs } from './method-inlining.mjs';
import { isSingle } from './direct-calls.mjs';
import { helperKey } from './module-owners.mjs';
import { LEAVES, removeCopies } from './scalar-copies.mjs';
import { callbacksKey } from './crowded-records.mjs';

// So many functions one call can compare. More of them cost as much as the call.
const TARGET_LIMIT = 4;
// One function grows by at most so many instructions and stays below so many registers.
const GROWTH = 600, REGISTERS = 2048, INSTRUCTIONS = 32768;
// After so many attempts without the direct calls of one function, no function has any.
const ATTEMPTS = 4;

const jumps = op => op === OP.JUMP || op === OP.JUMP_FALSE;

/** Remember the source of the indirect call just emitted, so that `callbackTargets` can ask for its functions. */
export function noteCallback(compiler, fn, call, callee = call.expression) {
	if (ts.isCallExpression(call)) (compiler.callbackSites ??= new WeakMap()).set(fn.instructions.at(-1), { call, callee });
}

/**
 * The declarations that a call can reach, or nothing if there are too many.
 * This is only a hint. The program tests each function before it calls it, so
 * a function that is missing here runs through the ordinary call.
 */
function declarationsAt(compiler, { call, callee }) {
	const found = compiler.libraryLanguage.machineLists?.flow?.targets(callee);
	const known = callee === call.expression ? compiler.typeFlow?.callTargets(call)?.functions : undefined;
	const fits = list => list?.length > 0 && list.length <= TARGET_LIMIT;
	const lists = [found?.functions, known && [...known]];
	return (found?.open ? lists.reverse() : lists).find(fits) ?? [];
}

/** Whether an object of this function takes its arguments one by one, like a direct call. */
function isPlain(compiler, fn, declaration, arity) {
	return !fn.generator && !fn.fixedRegisters && (fn.restIndex ?? 255) === 255 && !fn.moduleInputs && !fn.recordSignature &&
		!fn.parameterDispatch && !fn.privateCallback && !fn.componentContext && !compiler.closedHelpers?.has(helperKey(declaration)) &&
		!declaration.parameters.some(parameter => compiler.machine?.directDefault(compiler, parameter)) &&
		arity === (fn.captureCount ?? 0) + Number(!!fn.receivesThis) + declaration.parameters.filter(parameter => parameter.name.text !== 'this').length;
}

/** The compiled functions of each declaration that some instruction makes an object of. */
function closedFunctions(compiler, arity) {
	const closed = new Set(), result = new Map();
	for (const fn of compiler.functions) for (const [op, , target] of fn.instructions) if (op === OP.CLOSURE) closed.add(target);
	for (const { declaration, fn } of compiler.callableQueue) {
		if (compiler.functions[fn.id] !== fn || !closed.has(fn.id) || !ts.isFunctionLike(declaration) || ts.isConstructorDeclaration(declaration) ||
			!isPlain(compiler, fn, declaration, arity.get(fn.id))) continue;
		result.set(declaration, [...result.get(declaration) ?? [], fn]);
	}
	return result;
}

/** Direct calls between functions. A cycle would keep all functions in it from being expanded. */
class CallGraph {
	#targets = new Map();
	constructor(functions) {
		for (const fn of functions) this.#targets.set(fn.id, new Set(fn.instructions.filter(([op]) => op === OP.CALL || op === OP.ASYNC_CALL).map(namedFunction)));
	}
	add(from, to) { this.#targets.get(from).add(to); }
	reaches(from, to) {
		const seen = new Set([from]);
		for (const id of seen) {
			if (id === to) return true;
			for (const next of this.#targets.get(id) ?? []) seen.add(next);
		}
		return false;
	}
	/** The functions that run once for each round of some loop. */
	repeated(functions, found) {
		const seen = new Set();
		for (const fn of functions) {
			const inside = loopPCs(fn.instructions);
			for (const [pc, instruction] of fn.instructions.entries()) {
				if (!inside[pc]) continue;
				if (instruction[0] === OP.CALL || instruction[0] === OP.ASYNC_CALL) seen.add(instruction[2]);
				for (const target of found.get(instruction) ?? []) seen.add(target.id);
			}
		}
		const callbacks = new Map(functions.map(fn => [fn.id, fn.instructions.flatMap(instruction => found.get(instruction) ?? [])]));
		for (const id of seen) {
			for (const next of this.#targets.get(id) ?? []) seen.add(next);
			for (const next of callbacks.get(id) ?? []) seen.add(next.id);
		}
		return seen;
	}
}

/**
 * The instructions after a call that are the only readers of its result: an
 * AWAIT, a check of the type, or both. Each direct call gets a copy of them.
 * Then it can be expanded, and the result keeps the type of its function.
 */
function resultReaders(code, handlers, entries, pc, readCounts) {
	const readers = [];
	let at = pc + 1, register = code[pc][1];
	if (code[at]?.[0] === OP.AWAIT && !entries.has(at) && awaitedOnce(code, handlers, pc)) {
		readers.push(code[at]);
		register = code[at++][1];
	}
	const [op, dest, source] = code[at] ?? [];
	if (op === OP.UNBOX && source === register && !entries.has(at) && (dest === register || readCounts[register] === 1)) readers.push(code[at]);
	return readers;
}

/**
 * Compare the callback of an indirect call with the few functions that it can
 * be, and call the one that it is directly. A direct call costs no lookup, its
 * result has a type, and `inlineCalls` can expand it in place. The ordinary
 * call stays as the last choice, so a wrong or missing function changes
 * nothing. The captured variables come from the object of the function.
 * Returns whether any call was added. A test can replace the expected functions
 * with others of the program (`callbackHints`).
 */
export function callbackTargets(compiler) {
	const { functions, callbackSites, callbackHints } = compiler;
	if (!callbackSites || !callbackHints) return false;
	const arity = new Map((compiler.callables ?? []).map(item => [item.fn, item.arity])), handlers = new Map(functions.map(fn => [fn.id, []]));
	for (const handler of compiler.handlers ?? []) handlers.get(handler.function)?.push(handler);
	const closed = closedFunctions(compiler, arity), found = new Map(), hints = new Map();
	for (const fn of functions) {
		if (fn.pure || fn.generator || fn.fixedRegisters || fn.instructions.length > INSTRUCTIONS || isRefused(compiler, fn)) continue;
		for (const instruction of fn.instructions) {
			const site = (instruction[0] === OP.INVOKE || instruction[0] === OP.INVOKE_METHOD) && callbackSites.get(instruction);
			if (!site) continue;
			if (!hints.has(site)) {
				const expected = declarationsAt(compiler, site), declarations = typeof callbackHints === 'function' ? callbackHints(expected, [...closed.keys()]) : expected;
				hints.set(site, declarations.flatMap(declaration => closed.get(declaration) ?? []));
			}
			if (hints.get(site).length) found.set(instruction, hints.get(site));
		}
	}
	if (!found.size) return false;
	const graph = new CallGraph(functions), repeated = graph.repeated(functions, found);
	let added = false;
	for (const fn of functions) {
		const code = fn.instructions, own = handlers.get(fn.id), isStartup = fn === compiler.asyncLanguage?.startup;
		if (!code.some(instruction => found.has(instruction))) continue;
		const inside = loopPCs(code), entries = new Set(own.flatMap(handler => [handler.start, handler.end, handler.catchPC]));
		for (const [op, , , target] of code) if (jumps(op)) entries.add(target);
		const readCounts = new Uint32Array(fn.registers);
		for (const instruction of code) for (const register of reads(instruction)) readCounts[register]++;
		const next = [], start = new Uint32Array(code.length + 1), placed = new Set(), copies = new Map();
		for (const [pc, instruction] of code.entries()) {
			start[pc] = next.length;
			const isRepeated = inside[pc] || !isStartup && repeated.has(fn.id), targets = found.get(instruction) ?? [];
			const chosen = isRepeated || !isStartup && targets.length === 1 ? targets.filter(target => target !== fn && !graph.reaches(target.id, fn.id)) : [];
			if (chosen.length && chosen.length <= TARGET_LIMIT && next.length - pc < GROWTH && fn.registers < REGISTERS) {
				const readers = resultReaders(code, own, entries, pc, readCounts), jumpsToEnd = [];
				readOriginal(code, entries, pc);
				for (const target of chosen) {
					graph.add(fn.id, target.id);
					addTarget(compiler, fn, instruction, target, arity, readers, { next, placed, copies, jumpsToEnd, pc });
				}
				// The end follows the call and the readers of its result.
				const end = next.length + 1 + readers.length;
				for (const jump of jumpsToEnd) jump[3] = end;
				added = fn.callbackCalls = true;
				compiler.callbackCallers.add(callbacksKey(compiler, fn));
			}
			next.push(instruction);
		}
		start[code.length] = next.length;
		if (next.length === code.length) continue;
		const positions = compiler.sourceMap?.positions.get(fn.id)?.map(entry => ({ ...entry }));
		replaceCode(compiler, fn, next, start, own, undefined, undefined, placed);
		if (positions) moveReaders(compiler.sourceMap.positions.get(fn.id), positions, copies);
	}
	return added;
}

const isRefused = (compiler, fn) => {
	const key = callbacksKey(compiler, fn);
	return !!compiler.closedHelpers?.has(key) || compiler.closedCalls.has(key);
};

/**
 * A callback that can never be at a call can take values of other types. The
 * proof of the types then fails in its expanded body, although the program
 * never runs that. Give up the direct calls of the function, or of all
 * functions if the calls came with an expanded body. Returns whether any call
 * was left to give up.
 */
export function refuseTargets(compiler, id) {
	const { callbackCallers: callers, closedCalls } = compiler, key = callbacksKey(compiler, compiler.functions[id]);
	const isKnown = callers.has(key) && [...closedCalls].filter(known => known.startsWith('callbacks ')).length < ATTEMPTS;
	for (const caller of isKnown ? [key] : callers) closedCalls.add(caller);
	return callers.size > 0;
}

/** Read the callee from the register that it was copied from, so that each comparison has the same single owner. */
function readOriginal(code, entries, pc) {
	const register = code[pc][2], changed = new Set();
	for (let at = pc; at > 0 && !entries.has(at);) {
		const [op, dest, source, transfer] = code[--at];
		if (dest === register && writes(code[at]).includes(register)) {
			if (op === OP.MOVE && !transfer && !changed.has(source)) code[pc][2] = source;
			return;
		}
		for (const written of writes(code[at])) changed.add(written);
	}
}

/** Give each copy of a reader the source position of its original. */
function moveReaders(entries, original, copies) {
	const byPC = new Map(original.map(entry => [entry.pc, entry]));
	for (const entry of entries) {
		const from = byPC.get(copies.get(entry.pc));
		if (from) Object.assign(entry, from, { pc: entry.pc });
	}
}

function addTarget(compiler, fn, instruction, target, arity, readers, { next, placed, copies, jumpsToEnd, pc }) {
	const [op, result, callee, c] = instruction, args = window(c) ?? { base: 0, count: 0 };
	const method = Number(op === OP.INVOKE_METHOD), captures = target.captureCount ?? 0, own = Number(!!target.receivesThis);
	const count = arity.get(target.id), register = () => fn.registers++;
	const emit = (...item) => {
		next.push(item);
		return item;
	};
	const tested = register();
	emit(OP.FUNCTION_TEST, tested, callee, target.id);
	const skip = emit(OP.JUMP_FALSE, tested, 0, 0);
	placed.add(skip);
	let base = count ? args.base + method - own : 0;
	const passed = Math.min(args.count - method, count - captures - own);
	if (captures || own > method || passed < count - captures - own) {
		base = fn.registers;
		fn.registers += count;
		// Each of these windows would keep its last arguments. Release them like those of an expanded body.
		fn.expanded = true;
		for (let i = 0; i < captures; i++) emit(OP.CLOSURE_CAPTURE, base + i, callee, (i << 16 | target.id) >>> 0);
		for (let i = 0; i < count - captures; i++) {
			const index = i - own;
			if (index < 0 && method) emit(OP.MOVE, base + captures, args.base, 0);
			else if (index >= 0 && index < passed) emit(OP.MOVE, base + captures + i, args.base + method + index, 0);
			else emit(OP.CONST, base + captures + i, compiler.constant(undefined), 0);
		}
	}
	let value = readers.length ? register() : result;
	emit(callOp(target), value, target.id, (count << 16 | base) >>> 0);
	for (const [i, [reader, dest, , rep]] of readers.entries()) {
		copies.set(next.length, pc + 1 + i);
		const to = i === readers.length - 1 ? dest : register();
		emit(reader, to, value, rep);
		value = to;
	}
	const jump = emit(OP.JUMP, 0, 0, 0);
	placed.add(jump);
	jumpsToEnd.push(jump);
	skip[3] = next.length;
}

/**
 * The register that holds a captured variable in this function, if the program
 * has only one such variable. Then each object of a function shares it. The
 * register must have it before the first branch, whatever calls follow. The
 * name of a class or of a function expression has a second variable inside of
 * its own body, so only the variables of declarations count.
 */
function ownVariable(compiler, fn, arity, symbol) {
	const declaration = symbol?.valueDeclaration, local = fn.scopes[0]?.get(symbol);
	if (!declaration || !ts.isVariableDeclaration(declaration) && !ts.isBindingElement(declaration)) return;
	if (!local?.cell || !isSingle(declaration) || compiler.asyncLanguage.copiedCaptures?.has(symbol)) return;
	const { register } = local;
	const code = fn.instructions, written = code.flatMap((instruction, pc) => writes(instruction).includes(register) ? [pc] : []);
	if (register < arity) return written.length ? undefined : register;
	if (written.length !== 1) return;
	const [at] = written, isEntered = code.some(([op, , , target], pc) => jumps(op) && (pc < at || target <= at));
	return isEntered || compiler.handlers?.some(handler => handler.function === fn.id && (handler.start <= at || handler.catchPC <= at || handler.catchRegister === register))
		? undefined : register;
}

/**
 * Use the variables of a function instead of those that a callback has
 * captured, where both are the same. This runs after the expansion, because
 * the callback often runs in a small function that does not name the variable.
 */
export function shareCaptures(compiler) {
	if (!compiler.callbackSites) return;
	const arity = new Map((compiler.callables ?? []).map(item => [item.fn, item.arity]));
	for (const fn of compiler.functions) {
		const code = fn.instructions;
		if (!code.some(([op]) => op === OP.CLOSURE_CAPTURE)) continue;
		const known = new Map(), map = Array.from({ length: fn.registers }, (_, register) => register), writers = new Uint32Array(fn.registers), windowed = new Set();
		for (const instruction of code) {
			for (const register of writes(instruction)) writers[register]++;
			const range = WINDOWS.has(instruction[0]) && window(instruction[3]);
			for (let i = 0; i < (range?.count ?? 0); i++) windowed.add(range.base + i);
		}
		for (const handler of compiler.handlers ?? []) if (handler.function === fn.id) writers[handler.catchRegister]++;
		for (const instruction of code) {
			const [op, dest, , c] = instruction;
			if (op !== OP.CLOSURE_CAPTURE) continue;
			const symbol = compiler.functions[c & 0xffff].captureSymbols?.[c >>> 16];
			if (!known.has(symbol)) known.set(symbol, ownVariable(compiler, fn, arity.get(fn.id) ?? 0, symbol));
			const register = known.get(symbol);
			if (register === undefined) continue;
			instruction.splice(0, 4, OP.MOVE, dest, register, 0);
			// A copy of a variable that nothing changes has the same readers.
			if (writers[dest] === 1 && !windowed.has(dest)) map[dest] = register;
		}
		if (!map.some((register, i) => register !== i)) continue;
		const remove = new Set();
		for (const [pc, instruction] of code.entries()) {
			if (instruction[0] === OP.MOVE && map[instruction[1]] === instruction[2] && instruction[1] !== instruction[2]) remove.add(pc);
			else instruction.splice(0, 4, ...rename(instruction, map));
		}
		removeCopies(compiler, fn, {}, (compiler.handlers ?? []).filter(handler => handler.function === fn.id), remove);
	}
}

/**
 * Give the receiver and other references to the general call only where it
 * runs. The direct calls in front of it often need no copy of them, and the
 * loop then copies nothing. The way from the copy to the call passes the tests
 * of the functions only, so the source still holds the same value there.
 */
export function delayArguments(compiler) {
	for (const fn of compiler.functions) {
		if (!fn.callbackCalls || fn.fixedRegisters) continue;
		const code = fn.instructions, handlers = (compiler.handlers ?? []).filter(handler => handler.function === fn.id);
		const boundaries = new Set(handlers.flatMap(handler => [handler.start, handler.end, handler.catchPC])), entries = new Map();
		const readers = new Uint32Array(fn.registers), writers = new Uint32Array(fn.registers);
		for (const { catchRegister } of handlers) writers[catchRegister]++;
		for (const [pc, instruction] of code.entries()) {
			for (const register of reads(instruction)) readers[register]++;
			for (const register of writes(instruction)) writers[register]++;
			if (jumps(instruction[0])) entries.set(instruction[3], [...entries.get(instruction[3]) ?? [], pc]);
		}
		// The first of the tests that lead to `pc`, if no other way does.
		const firstTest = pc => {
			for (let at = pc; ;) {
				const [skip, ...more] = entries.get(at) ?? [], test = code[skip - 1];
				if (skip === undefined || more.length || skip >= at || !LEAVES.has(code[at - 1][0]) || boundaries.has(at) || boundaries.has(skip) ||
					code[skip][0] !== OP.JUMP_FALSE || entries.has(skip) || test?.[0] !== OP.FUNCTION_TEST || test[1] !== code[skip][1]) return at === pc ? undefined : at;
				at = skip - 1;
			}
		};
		const delayed = new Map(), moved = new Set();
		for (const [pc, instruction] of code.entries()) {
			const args = instruction[0] === OP.INVOKE || instruction[0] === OP.INVOKE_METHOD ? window(instruction[3]) : undefined;
			const first = args && firstTest(pc);
			if (first === undefined || boundaries.has(first)) continue;
			const own = [], changed = new Set();
			for (let at = first; at > 0 && !entries.has(at) && !boundaries.has(at);) {
				const [op, dest, source, transfer] = code[--at];
				if (LEAVES.has(op) || op === OP.JUMP_FALSE) break;
				if (op === OP.MOVE && !transfer && dest >= args.base && dest < args.base + args.count && dest !== source &&
					readers[dest] === 1 && writers[dest] === 1 && !changed.has(source)) {
					own.unshift(code[at]);
					moved.add(at);
					continue;
				}
				// The source can be a copy itself. Its own source serves as well.
				if (op === OP.MOVE && !transfer && writers[dest] === 1 && !changed.has(source))
					for (const [i, [, to, from]] of own.entries()) if (from === dest) own[i] = [OP.MOVE, to, source, 0];
				for (const written of writes(code[at])) changed.add(written);
				if (op === OP.MOVE && transfer) changed.add(source);
			}
			if (own.length) delayed.set(pc, own);
		}
		if (!moved.size) continue;
		const next = [], start = new Uint32Array(code.length + 1);
		for (const [pc, instruction] of code.entries()) {
			start[pc] = next.length;
			next.push(...delayed.get(pc) ?? []);
			if (!moved.has(pc)) next.push(instruction);
		}
		start[code.length] = next.length;
		replaceCode(compiler, fn, next, start, handlers);
	}
}
