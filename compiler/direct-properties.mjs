// SilicTS direct property reads and writes. Project license not selected.
import { OP, writes } from './opcodes.mjs';
import { VALUE } from './library.mjs';

// Every property access first compiles to a call of a shared helper. It looks
// for a getter or setter on the receiver and its prototypes, invokes that, or
// otherwise performs the plain VALUE_OP itself. Only ACCESSOR instructions can
// create an accessor. The runtime and thread transfers copy existing ones
// under the same key. When no live instruction can install one under a key,
// the probe always answers undefined and the helper is exactly its VALUE_OP.
// Frozen receivers, read-only fields, arrays, prototypes and nullish
// receivers keep the checks and the error order of that operation.
//
// This runs after unreachable functions are gone and before register
// allocation. Instructions change in place, so positions, handlers, source
// maps and argument windows keep their meaning.
export function directProperties(compiler) {
	const helpers = new Map();
	for (const [set, fn] of compiler.libraryLanguage.accessHelpers)
		if (compiler.functions[fn.id] === fn) helpers.set(fn.id, set ? VALUE.SET : VALUE.GET);
	if (!helpers.size) return false;

	// Undefined means that a computed key can name any property.
	let installed = new Set();
	const keys = compiler.functions.map(fn => {
		let resolve;
		return (pc, register) => (resolve ??= constantStrings(compiler, fn))(pc, register);
	});
	for (const [id, fn] of compiler.functions.entries()) for (const [pc, [op, , selector, window]] of fn.instructions.entries()) {
		if (op !== OP.VALUE_OP || selector !== VALUE.ACCESSOR) continue;
		const key = keys[id](pc, (window & 0xffff) + 1);
		if (key === undefined) installed = undefined;
		else installed?.add(key);
	}

	let changed = false;
	for (const [id, fn] of compiler.functions.entries()) {
		// The helpers remain exact for the native recognizer.
		if (helpers.has(id)) continue;
		for (const [pc, ins] of fn.instructions.entries()) {
			const [op, , target, window] = ins;
			if (op !== OP.CALL || !helpers.has(target)) continue;
			if (installed?.size !== 0) {
				const key = installed && keys[id](pc, (window & 0xffff) + 1);
				if (key === undefined || installed.has(key)) continue;
			}
			ins[0] = OP.VALUE_OP;
			ins[2] = helpers.get(target);
			changed = true;
		}
	}
	return changed;
}

// The one string constant a register holds just before an instruction, if every
// path to it agrees. Copies are followed. A path from the function entry, a
// catch binding or any other producer makes the key unknown.
function constantStrings(compiler, fn) {
	const code = fn.instructions;
	const handlers = compiler.handlers.filter(handler => handler.function === fn.id);
	let before;
	const predecessors = pc => {
		if (!before) {
			before = Array.from(code, () => []);
			for (const [at, [op, , , target]] of code.entries()) {
				if (op === OP.JUMP || op === OP.JUMP_FALSE) before[target].push(at);
				if (op !== OP.JUMP && op !== OP.RETURN && op !== OP.THROW && op !== OP.PANIC) before[at + 1]?.push(at);
			}
		}
		return before[pc];
	};
	const known = new Map();
	const resolve = (pc, register, depth = 0) => {
		const query = pc * 65536 + register;
		if (!known.has(query)) known.set(query, search(pc, register, depth));
		return known.get(query);
	};
	const produced = (pc, depth) => {
		const [op, , source] = code[pc];
		if (op === OP.CONST) {
			const constant = compiler.constants[source];
			return typeof constant === 'string' ? constant : undefined;
		}
		return (op === OP.MOVE || op === OP.BOX) && depth < 8 ? resolve(pc, source, depth + 1) : undefined;
	};
	const search = (pc, register, depth) => {
		let found;
		const seen = new Set([pc]);
		for (const at of seen) {
			if (at === 0 || seen.size > 4096) return;
			const reach = (source, defines) => {
				if (!defines) { seen.add(source); return true; }
				const value = produced(source, depth);
				if (value === undefined || found !== undefined && found !== value) return false;
				found = value;
				return true;
			};
			for (const source of predecessors(at))
				if (!reach(source, writes(code[source]).includes(register))) return;
			// An exception can arrive before or after the write of any
			// protected instruction.
			for (const handler of handlers) if (handler.catchPC === at) {
				if (handler.catchRegister === register) return;
				for (let source = handler.start; source < handler.end; source++) {
					if (!reach(source, false)) return;
					if (writes(code[source]).includes(register) && !reach(source, true)) return;
				}
			}
		}
		return found;
	};
	return resolve;
}
