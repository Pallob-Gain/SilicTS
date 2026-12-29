// SilicTS typed copies of number operands. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';
import { reads } from './operands.mjs';
import { fixedStorage, MACHINE_OP as M, scalarRep, unaryMachineOp } from './numeric-bytecode.mjs';
import { constantRep, programTypes } from './types.mjs';
import { resultsKey } from './crowded-records.mjs';

const REGISTER_LIMIT = 4096, PATH_LIMIT = 16;
const numberMask = Array.from({ length: 10 }, (_, kind) => 1 << scalarRep(kind)).reduce((a, b) => a | b);
// These store a value of any kind.
const CALLS = new Set([OP.CALL, OP.INVOKE, OP.INVOKE_METHOD, OP.AWAIT]);
const PLAIN = new Set([OP.CONST, OP.MOVE, OP.PRIMITIVE, OP.POLL]);
const jumps = op => op === OP.JUMP || op === OP.JUMP_FALSE;

/** A number operation that no value of its operands can stop. */
function total([op, , , c]) {
	const selector = c >>> 8 & 255, rep = scalarRep(c & 255);
	return op !== OP.PRIMITIVE || selector !== M.CONVERT &&
		(selector !== M.DIV && selector !== M.MOD || rep === REP.F32 || rep === REP.NUMBER);
}

/** The operands that must have the kind of the operation, as registers. */
function operands([op, , left, c]) {
	const selector = c >>> 8 & 255;
	if (op !== OP.PRIMITIVE || selector === M.CONVERT || selector >= M.WRAP && selector <= M.FITS ||
		selector >= M.MIXED_EQ && selector <= M.MIXED_LE) return [];
	return unaryMachineOp(selector) || selector === M.SHL || selector === M.SHR ? [left] : [left, c >>> 16];
}

/**
 * A copy whose only readers are operations on one machine kind. Each writer
 * must supply that kind, or copy an untyped value that the first operation
 * after it would check. Checking the copy then stops the same programs. The
 * result of a call beside such copies gets its check directly after the call.
 * `results` receives the call and the new register of its result.
 */
function checkCopies(fn, reps, arity, constants, excluded, isShared, results) {
	const code = fn.instructions, uses = new Map(), definitions = new Map(), checks = new Set();
	for (const [pc, instruction] of code.entries()) {
		const typed = operands(instruction), rep = scalarRep(instruction[3] & 255);
		const shift = typed.length === 1 && instruction[3] >>> 16;
		for (const register of reads(instruction)) {
			const want = typed.includes(register) && !(shift === register && typed[0] !== register) ? rep : REP.DYN;
			uses.set(register, (uses.get(register) ?? want) === want ? want : REP.DYN);
		}
		for (const register of writes(instruction))
			definitions.set(register, [...definitions.get(register) ?? [], pc]);
	}
	// Follow the one path from the copy to its first reader. Nothing with an
	// effect may run in between, and nothing that can stop the program first.
	const reaches = (pc, register) => {
		for (let at = pc + 1, steps = 0; at < code.length && steps < PATH_LIMIT; steps++) {
			const instruction = code[at], [op, , , target] = instruction;
			if (reads(instruction).includes(register)) return true;
			if (op === OP.JUMP) { at = target; continue; }
			if (!checks.has(at) && (!PLAIN.has(op) || !total(instruction)) || writes(instruction).includes(register)) return false;
			at++;
		}
		return false;
	};
	let changed = false;
	for (const [register, want] of uses) {
		const writers = definitions.get(register) ?? [];
		if (want === REP.DYN || isShared && fixedStorage.has(want) || register < arity || excluded.has(register) || reps[register] !== REP.DYN) continue;
		const open = writers.filter(pc => {
			const [op, , b] = code[pc];
			return (op === OP.MOVE ? reps[b] : op === OP.CONST ? constantRep(constants[b]) : undefined) !== want;
		});
		const isCall = pc => CALLS.has(code[pc][0]) && open.length < writers.length;
		if (!open.length || fn.registers + open.length >= REGISTER_LIMIT || !open.every(pc => (isCall(pc) || code[pc][0] === OP.MOVE && !code[pc][3] && reps[code[pc][2]] === REP.DYN) &&
			reaches(pc, register))) continue;
		for (const pc of open) {
			if (isCall(pc)) {
				const value = code[pc][1] = fn.registers++;
				reps[value] = REP.DYN;
				results.set(pc, [OP.UNBOX, register, value, want]);
				continue;
			}
			code[pc] = [OP.UNBOX, register, code[pc][2], want];
			checks.add(pc);
		}
		reps[register] = want;
		changed = true;
	}
	return changed;
}

/**
 * Registers that hold only checked values. A read such as `list[i]` stores an
 * untyped value and the next instruction checks it in place. No other
 * instruction can see it before that check, and a failed check runs no handler.
 */
function checkedReads(code, reps, arity, handlers) {
	const kinds = new Map(), entries = new Set(handlers.map(handler => handler.catchPC));
	for (const [op, , , target] of code) if (jumps(op)) entries.add(target);
	for (const [pc, instruction] of code.entries()) {
		const next = code[pc + 1];
		for (const register of writes(instruction)) {
			if (register < arity || reps[register] !== REP.DYN) continue;
			const kind = instruction[0] === OP.UNBOX ? instruction[3] :
				next?.[0] === OP.UNBOX && next[1] === register && next[2] === register && !entries.has(pc + 1) ? next[3] : REP.DYN;
			kinds.set(register, (kinds.get(register) ?? kind) === kind ? kind : REP.DYN);
		}
	}
	for (const { catchRegister } of handlers) kinds.delete(catchRegister);
	return [...kinds].filter(([, kind]) => kind !== REP.DYN);
}

/**
 * A value of type `T | undefined` stays untyped after its test, and so do some
 * call results. An operation with such an operand leaves native code, and the
 * runtime checks the operand there. Check it in an instruction of its own, so
 * the operation itself stays native. A value of another kind stops the program
 * in both forms, before any effect. The verifier proves every type again.
 */
export function checkOperands(compiler, fn, reps, arity, handlers, boundary) {
	// A declared parameter and a list element get their own check later, which
	// also covers their copies.
	const declared = new Set([...(fn.scalarInputs ?? []).map(input => input.register), ...(fn.scalarReads ?? []).map(read => read.value)]);
	const code = fn.instructions, kinds = [...reps], start = new Uint32Array(code.length + 1), next = [];
	const isShared = compiler.machine?.report.shares, known = isShared ? converted(code, reps, arity) : undefined, skips = [], results = new Map();
	for (const [op, dst, src] of code) if (op === OP.MOVE && declared.has(src)) declared.add(dst);
	for (const [register, kind] of checkedReads(code, reps, arity, handlers)) kinds[register] = kind;
	const changed = checkCopies(fn, kinds, arity, compiler.constants, new Set([...declared, ...handlers.map(h => h.catchRegister)]), isShared, results);
	// In such a program (`shares`), a number of another machine type converts (NumericEmission.check).
	const convert = (register, dest, want) => {
		const from = next.length;
		if (isShared && known.get(register) !== want && fixedStorage.has(want)) {
			const value = fn.registers++, other = fn.registers++, skip = [OP.JUMP_FALSE, other, 0, 0];
			next.push([OP.MOVE, value, register, 0], [OP.TAG_TEST, other, register, numberMask & ~(1 << want)], skip,
				[OP.PRIMITIVE, value, register, (want === REP.NUMBER ? 0 : want - REP.U8 + 1) | M.CONVERT << 8]);
			skips.push([skip, next.length]);
			register = value;
		}
		next.push([OP.UNBOX, dest, register, want]);
		return next.length - from;
	};
	for (const [pc, instruction] of code.entries()) {
		const checks = new Map(), want = scalarRep(instruction[3] & 255);
		let added = 0;
		for (const register of operands(instruction)) {
			if (kinds[register] !== REP.DYN || declared.has(register) || checks.has(register) || fn.registers >= REGISTER_LIMIT) continue;
			checks.set(register, fn.registers++);
			added += convert(register, checks.get(register), want);
		}
		start[pc] = next.length - added;
		if (checks.size) {
			const [, , left, c] = instruction, right = c >>> 16;
			instruction[2] = checks.get(left) ?? left;
			if (operands([OP.PRIMITIVE, 0, left, c]).length === 2) instruction[3] = ((checks.get(right) ?? right) << 16 | c & 0xffff) >>> 0;
		}
		next.push(instruction);
		if (results.has(pc)) next.push(results.get(pc));
	}
	start[code.length] = next.length;
	if (next.length === code.length) return changed;
	const targets = new Set(skips.map(([skip]) => skip));
	replaceCode(compiler, fn, next, start, handlers, boundary, pc => start[pc + 1] - 1 - Number(results.has(pc)), targets);
	for (const [skip, target] of skips) skip[3] = target;
	return true;
}

/**
 * The registers that hold a number of one machine type after a conversion. The
 * conversion (`accept` in numeric-emission.mjs) stands behind a test for the
 * other types, and every other writer copies the tested value.
 */
function converted(code, reps, arity) {
	const kinds = new Map(), writers = new Map();
	for (const [pc, instruction] of code.entries()) for (const register of writes(instruction))
		writers.set(register, [...writers.get(register) ?? [], pc]);
	for (const [register, at] of writers) {
		if (reps[register] !== REP.DYN) continue;
		const own = at.filter(pc => code[pc][0] === OP.PRIMITIVE && (code[pc][3] >>> 8 & 255) === M.CONVERT);
		if (own.length !== 1) continue;
		const [pc] = own, want = scalarRep(code[pc][3] & 255), test = code[pc - 2];
		if (test?.[0] !== OP.TAG_TEST || code[pc - 1]?.[0] !== OP.JUMP_FALSE || code[pc - 1][1] !== test[1] || test[2] !== code[pc][2] ||
			test[3] !== (numberMask & ~(1 << want))) continue;
		const others = at.filter(other => other !== pc);
		if (register < arity ? !others.length && test[2] === register : others.length === 1 && others[0] === pc - 3 && code[pc - 3][0] === OP.MOVE && code[pc - 3][2] === test[2])
			kinds.set(register, want);
	}
	return kinds;
}

const REVISION_LIMIT = 8;
const RESULTS = new Set([OP.CALL, OP.AWAIT]);
const isScalar = rep => rep === REP.BOOL || rep === REP.NUMBER || rep >= REP.U8 && rep <= REP.F32;

/** The registers of a function without a type that hold only values of one kind and results of calls. */
class OpenResults {
	constructor(fn, reps, arity, handlers, isClosed) {
		Object.assign(this, { reps, arity, isClosed, code: fn.instructions, caught: new Set(handlers.map(handler => handler.catchRegister)) });
		this.writers = Array.from({ length: fn.registers }, () => []);
		for (const [pc, instruction] of this.code.entries()) for (const register of writes(instruction)) this.writers[register].push(pc);
	}

	isOpen(register) {
		return this.reps[register] === REP.DYN && register >= this.arity && !this.caught.has(register) && this.writers[register].length > 0;
	}

	isResult(register, kind, seen = new Set()) {
		if (this.reps[register] === kind || seen.has(register)) return true;
		if (this.isClosed || !this.isOpen(register)) return false;
		seen.add(register);
		return this.writers[register].every(pc => RESULTS.has(this.code[pc][0]) ||
			this.code[pc][0] === OP.MOVE && this.isResult(this.code[pc][2], kind, seen));
	}
}

/** The kind of a variable that gets `values`, if all of them without a type are such results. */
function resultKind(values) {
	const kinds = new Set(values.map(({ flow, register }) => flow.reps[register]).filter(rep => rep !== REP.DYN)), [kind] = kinds;
	if (kinds.size === 1 && isScalar(kind) && values.every(({ flow, register }) => flow.isResult(register, kind))) return kind;
}

/** The copies and stores that put such a result into a variable with a known kind. */
function resultStores(compiler, { registers, cells }, info) {
	const found = [], variables = new Map();
	for (const fn of compiler.functions) {
		const { instructions: code, id } = fn, of = cells?.of[id];
		if (!code.some(([op]) => RESULTS.has(op)) && !of?.some((cell, register) => register >= 0 && cell >= 0 && cells.kinds[cell] === REP.DYN)) continue;
		const flow = new OpenResults(fn, registers[id], info.arity.get(id) ?? 0, info.handlers.get(id) ?? [], !!compiler.closedHelpers?.has(resultsKey(compiler, fn)));
		const collect = (values, stores) => {
			const kind = resultKind(values);
			if (kind !== undefined) for (const [i, { register }] of values.entries())
				if (values[i].flow.reps[register] === REP.DYN) found.push({ ...stores[i], register, kind });
		};
		for (const [register, at] of flow.writers.entries()) {
			if (at.length < 2 || !flow.isOpen(register) || !at.every(pc => code[pc][0] === OP.MOVE && !code[pc][3])) continue;
			collect(at.map(pc => ({ flow, register: code[pc][2] })), at.map(pc => ({ id, copy: code[pc] })));
		}
		// Functions share a captured variable.
		for (const instruction of code) {
			const [op, target, register] = instruction, cell = of?.[target] ?? -1;
			if (cell < 0 || cells.kinds[cell] !== REP.DYN || op !== OP.CELL_SET && !(op === OP.CELL && register !== 65535)) continue;
			if (!variables.has(cell)) variables.set(cell, { values: [], stores: [], collect });
			variables.get(cell).values.push({ flow, register });
			variables.get(cell).stores.push({ id, store: instruction });
		}
	}
	for (const { values, stores, collect } of variables.values()) collect(values, stores);
	return found;
}

/**
 * Check the result of a call once where a variable gets it. The call can take
 * its argument from the same variable, as in `r = clamp(r)`. No type is known
 * then, because each one waits for the other, and every use of the variable
 * needs a check. No new check can fail: with all of them, the result has this
 * type, so a first wrong value has no place to come from. A check without
 * such a proof would stop a correct program and goes away again. `checked`
 * names the parameters that a function checks before anything else.
 */
export function checkResults(compiler, proof, info, checked, boundaries) {
	// The new types take registers from each other in a function near the limit.
	if (compiler.closedHelpers?.has(resultsKey(compiler))) return false;
	// The proof treats these stores as if their checks were there already.
	const checks = new Set(), stored = new Map();
	const types = () => {
		try { return programTypes(compiler, { checked, stored }); } catch (error) {
			// A wrong guess can also give an operand a type that it cannot have.
			if (!error.registers) throw error;
		}
	};
	const place = ({ copy, store, kind }) => { if (store) stored.set(store, kind); else { copy[0] = OP.UNBOX; copy[3] = kind; } };
	const remove = ({ copy, store }) => { if (store) stored.delete(store); else { copy[0] = OP.MOVE; copy[3] = 0; } };
	// The type of one variable can show the kind of another one.
	for (let round = 0; proof && round < REVISION_LIMIT; round++) {
		const found = resultStores(compiler, proof, info);
		if (!found.length) break;
		for (const check of found) { place(check); checks.add(check); }
		proof = types();
	}
	for (let revision = 0; checks.size; revision++) {
		const wrong = [...checks].filter(({ id, register, kind }) => proof?.registers[id][register] !== kind);
		if (!wrong.length) break;
		for (const check of revision < REVISION_LIMIT ? wrong : checks) { remove(check); checks.delete(check); }
		proof = types();
	}
	for (const fn of stored.size ? compiler.functions : []) {
		const next = [], start = new Uint32Array(fn.instructions.length + 1);
		for (const [pc, instruction] of fn.instructions.entries()) {
			start[pc] = next.length;
			if (stored.has(instruction)) {
				next.push([OP.UNBOX, fn.registers, instruction[2], stored.get(instruction)]);
				instruction[2] = fn.registers++;
			}
			next.push(instruction);
		}
		start[fn.instructions.length] = next.length;
		if (next.length > fn.instructions.length) replaceCode(compiler, fn, next, start, info.handlers.get(fn.id) ?? [], boundaries[fn.id]);
	}
	for (const { id } of checks) compiler.functions[id].checksResults = true;
	return checks.size > 0;
}

/** Give a function code with new instructions before some old ones. `start` holds the position of the first of them. */
export function replaceCode(compiler, fn, next, start, handlers, boundary, own = pc => start[pc + 1] - 1, placed) {
	const code = fn.instructions;
	for (const instruction of next) if (jumps(instruction[0]) && !placed?.has(instruction)) instruction[3] = start[instruction[3]];
	fn.instructions = next;
	for (const handler of handlers) {
		handler.start = start[handler.start];
		handler.end = start[handler.end];
		handler.catchPC = start[handler.catchPC];
	}
	// By default, the operation itself now follows its checks.
	if (boundary?.code === code) {
		boundary.code = next;
		boundary.boxes = boundary.boxes.map(own);
	}
	if (fn.implicitReturns) fn.implicitReturns = fn.implicitReturns.map(own);
	if (fn.scalarReads) fn.scalarReads = fn.scalarReads.map(read => ({ ...read, pc: own(read.pc) }));
	compiler.sourceMap?.remapPCs(fn.id, start);
}
