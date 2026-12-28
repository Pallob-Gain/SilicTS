// SilicTS values of reused registers. Project license not selected.
import { OP, writes } from './opcodes.mjs';
import { catchable, reads } from './operands.mjs';

const ends = op => op === OP.JUMP || op === OP.RETURN || op === OP.THROW || op === OP.PANIC;

/** The control flow of a function. Only code that some path can enter has edges. */
export class ControlFlow {
	#caught = new Map();

	constructor(code, handlers) {
		this.code = code;
		this.handlers = handlers;
		this.reached = new Uint8Array(code.length);
		// Control can come to these instructions from elsewhere.
		this.entries = new Uint8Array(code.length + 1);
		this.before = code.map(() => []);
		// The instructions whose error a handler can receive.
		this.raising = new Map(handlers.map(handler => [handler, []]));
		const work = [], visit = pc => { if (!this.reached[pc]) { this.reached[pc] = 1; work.push(pc); } };
		if (code.length) visit(0);
		for (const pc of work) {
			for (const next of this.after(pc)) {
				if (next !== pc + 1) this.entries[next] = 1;
				this.before[next].push(pc);
				visit(next);
			}
			for (const handler of this.caught(pc)) {
				this.raising.get(handler).push(pc);
				this.entries[handler.catchPC] = 1;
				visit(handler.catchPC);
			}
		}
	}
	/** Where an instruction continues without an error. */
	after(pc) {
		const [op, , , target] = this.code[pc], isJump = op === OP.JUMP || op === OP.JUMP_FALSE;
		const next = isJump ? [target] : [];
		if (!ends(op) && pc + 1 < this.code.length && !(isJump && target === pc + 1)) next.push(pc + 1);
		return next;
	}
	/** The handlers that an error of an instruction can reach. It leaves the instruction before its write. */
	caught(pc) {
		if (!this.handlers.length || this.code[pc][0] !== OP.THROW && !catchable(this.code[pc])) return [];
		if (!this.#caught.has(pc)) this.#caught.set(pc, this.handlers.filter(({ start, end }) => pc >= start && pc < end));
		return this.#caught.get(pc);
	}
	/** The instructions before which a register holds a value that one of `uses` can still read. */
	live(register, uses) {
		const live = new Set(), work = [];
		const mark = pc => { if (this.reached[pc] && !live.has(pc)) { live.add(pc); work.push(pc); } };
		for (const pc of uses) mark(pc);
		while (work.length) {
			const at = work.pop();
			for (const pc of this.before[at]) if (!writes(this.code[pc]).includes(register)) mark(pc);
			for (const [handler, raising] of this.raising)
				if (handler.catchPC === at && handler.catchRegister !== register) raising.forEach(mark);
		}
		return live;
	}
}

/**
 * The values of some registers. The compiler uses a register again for another
 * value, so one register can hold several. Two definitions belong to the same
 * value if one instruction can read either of them.
 */
export class ValueWebs {
	#points = new Map();
	#written = new Map();
	webs = [];

	constructor(flow, registers) {
		const { code } = flow, uses = new Map(), definitions = new Map();
		for (const register of registers) { uses.set(register, []); definitions.set(register, []); }
		for (const [pc, instruction] of code.entries()) {
			if (!flow.reached[pc]) continue;
			for (const register of new Set(reads(instruction))) uses.get(register)?.push(pc);
			for (const register of writes(instruction)) definitions.get(register)?.push(pc);
		}
		for (const register of registers) this.#follow(flow, register, uses.get(register), definitions.get(register));
	}
	#follow(flow, register, uses, definitions) {
		const live = flow.live(register, uses), points = new Map(), roots = [], found = [];
		const find = id => { while (roots[id] !== id) id = roots[id] = roots[roots[id]]; return id; };
		const define = (pc, starts) => {
			const id = roots.push(roots.length) - 1, work = [];
			const enter = at => {
				if (!live.has(at)) return;
				if (points.has(at)) roots[find(points.get(at))] = find(id);
				else { points.set(at, id); work.push(at); }
			};
			starts.forEach(enter);
			while (work.length) {
				const at = work.pop();
				if (!writes(flow.code[at]).includes(register)) flow.after(at).forEach(enter);
				for (const handler of flow.caught(at)) if (handler.catchRegister !== register) enter(handler.catchPC);
			}
			found.push({ id, pc });
		};
		for (const pc of definitions) define(pc, flow.after(pc));
		// A parameter or a caught error.
		if (live.has(0)) define(-1, [0]);
		for (const { catchPC, catchRegister } of flow.handlers) if (catchRegister === register && live.has(catchPC)) define(-1, [catchPC]);
		const webs = new Map(), web = id => {
			const root = find(id);
			if (!webs.has(root)) {
				webs.set(root, { register, definitions: [], uses: [], isForeign: false });
				this.webs.push(webs.get(root));
			}
			return webs.get(root);
		};
		for (const { id, pc } of found) {
			if (pc < 0) web(id).isForeign = true;
			else { web(id).definitions.push(pc); this.#written.set(pc, web(id)); }
		}
		for (const [pc, id] of points) points.set(pc, web(id));
		for (const pc of uses) points.get(pc).uses.push(pc);
		this.#points.set(register, points);
	}
	/** The value of a register before an instruction, if a later one can still read it. */
	at(pc, register) { return this.#points.get(register)?.get(pc); }
	/** The value that an instruction writes. */
	written(pc) { return this.#written.get(pc); }
}
