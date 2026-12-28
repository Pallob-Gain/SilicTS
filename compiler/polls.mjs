// SilicTS checkpoint placement. Project license not selected.
import { OP } from './opcodes.mjs';
import { splitReleases } from './error-exits.mjs';

const MAX_UNPOLLED = 256;
const branch = opcode => opcode === OP.JUMP || opcode === OP.JUMP_FALSE;

function insertFunctionPolls(compiler, fn, handlers) {
	const code = fn.instructions;
	const prefix = fn.entryChecks ?? [];
	// Place an exact check in the same span as the read, so no branch
	// jumps into it and no checkpoint separates the read from its proof.
	const width = pc => fn.readChecks?.has(pc) ? 2 : 1;
	// Every cycle must pass through a poll. A handler can receive control from
	// any point in its half-open range, including the last protected PC.
	const before = new Uint8Array(code.length);
	for (let pc = 0; pc < code.length; ++pc) {
		const [op, , , target] = code[pc];
		if (branch(op) && target <= pc) before[target] = 1;
	}
	for (const handler of handlers)
		if (handler.catchPC < handler.end) before[handler.catchPC] = 1;

	// All remaining edges go forward. Track the longest unpolled path into
	// each position, including disconnected code. Exceptional edges already
	// settle the deferred instruction count and therefore start from zero.
	const distance = new Uint16Array(code.length + 1);
	distance[0] = prefix.length;
	let added = prefix.length + (fn.readChecks?.size ?? 0);
	for (let pc = 0; pc < code.length; ++pc) {
		const [op, , , target] = code[pc];
		if (op === OP.POLL) { before[pc] = 0; continue; }
		if (distance[pc] + width(pc) > MAX_UNPOLLED) before[pc] = 1;
		added += before[pc];
		if (op === OP.RETURN || op === OP.THROW || op === OP.PANIC) continue;
		const next = (before[pc] ? 0 : distance[pc]) + width(pc);
		if (branch(op) && target > pc) distance[target] = Math.max(distance[target], next);
		if (op !== OP.JUMP) distance[pc + 1] = Math.max(distance[pc + 1], next);
	}
	if (!added) return;
	if (code.length + added > 65536) {
		const declaration = compiler.callableQueue?.find(entry => entry.fn === fn)?.declaration, name = compiler.constants?.[fn.name];
		compiler.full(declaration ?? fn.sourceNode ?? compiler.sourceFile, `Function ${name ? `'${name}' ` : ''}exceeds 65536 instructions after inserting checkpoint polls`);
	}

	// Branches and handler boundaries point to the poll, if present. Metadata
	// identifying an actual opcode points to the end of its span minus one.
	const start = new Uint32Array(code.length + 1);
	// Entry checks run once. Even a back edge to the first instruction
	// must resume after the prefix, as arguments can change in the loop.
	start[0] = prefix.length;
	for (let pc = 0; pc < code.length; ++pc) start[pc + 1] = start[pc] + before[pc] + width(pc);
	const result = prefix.map(({ register, rep }) => [OP.UNBOX, register, register, rep]);
	for (let pc = 0; pc < code.length; ++pc) {
		if (before[pc]) result.push([OP.POLL, 0, 0, 0]);
		const [op, a, b, c] = code[pc];
		result.push(branch(op) ? [op, a, b, start[c]] : code[pc]);
		const rep = fn.readChecks?.get(pc);
		if (rep !== undefined) result.push([OP.UNBOX, a, a, rep]);
	}
	for (const handler of handlers) {
		handler.start = start[handler.start];
		handler.end = start[handler.end];
		handler.catchPC = start[handler.catchPC];
	}
	if (fn.implicitReturns) fn.implicitReturns = fn.implicitReturns.map(pc => start[pc + 1] - 1);
	compiler.sourceMap?.remapPCs(fn.id, start, prefix);
	fn.instructions = result;
	fn.entryChecks = fn.readChecks = undefined;
}

/** Run after allocation and all other instruction edits, before encoding. */
export function insertPolls(compiler) {
	if (compiler.packageVersion !== 38 && !compiler.machine) return;
	const handlers = compiler.functions.map(() => []);
	for (const handler of compiler.handlers ?? []) handlers[handler.function].push(handler);
	for (const fn of compiler.functions) {
		splitReleases(compiler, fn, handlers[fn.id]);
		insertFunctionPolls(compiler, fn, handlers[fn.id]);
	}
}
