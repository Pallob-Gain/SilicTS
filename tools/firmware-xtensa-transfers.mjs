// SilicTS linked Xtensa call targets. Project license not selected.
// Read only the literal value printed by objdump, never the name of a
// nearby symbol. At an incoming edge a fact survives only by agreement.
const transfer = /^(?:callx?(?:0|4|8|12)|jx?)$/;
const direct = /^(?:call(?:0|4|8|12)|j)$/;
const returns = /^(?:retw?|ill|break)(?:\.n)?$/;
const loopStart = /^loop(?:nez|gtz)?$/;
const destination = text => {
	const match = /^(?:0x)?([0-9a-f]+)\b/i.exec(text);
	if (match) return Number.parseInt(match[1], 16);
};
const reg = text => /^a(?:[0-9]|1[0-5])$/.test(text);

// A frame word written through a1 that holds a code address is a register
// spill. LLVM never places a spill slot inside an addressable object, and
// generated bodies never store a function address as data, so no pointer
// can change that word. Any other frame value remains unknown.
const code = value => value >= 0x40000000 && value < 0x44000000;
const frameWord = ([, base, offset]) => base === 'a1' && /^\d+$/.test(offset) ? Number(offset) : undefined;
function forgetFrame(state, at = -Infinity, size = Infinity) {
	for (const key of state.keys()) if (typeof key === 'number' && key < at + size && key + 4 > at) state.delete(key);
}

// Track the windowed ABI's unmodified low registers and spilled code
// addresses, never values loaded from the application's writable memory.
function execute(ins, state) {
	const { op, operands, literal } = ins, [dst, src] = operands;
	const word = /^(?:[ls](?:8|16|32)\w*|[ls]si)(?:\.n)?$/.test(op) ? frameWord(operands) : undefined;
	if (op === 'entry') state.clear();
	else if (dst === 'a1') state.clear();
	else if (word !== undefined && /^s/.test(op)) {
		forgetFrame(state, word, op.startsWith('s8') ? 1 : op.startsWith('s16') ? 2 : 4);
		if (/^s32i(?:\.n)?$/.test(op) && code(state.get(dst))) state.set(word, state.get(dst));
	} else if (word !== undefined && /^l32i(?:\.n)?$/.test(op) && state.has(word)) state.set(dst, state.get(word));
	else if (op.startsWith('call')) {
		const window = Number(op.match(/\d+$/)?.[0] ?? 0);
		for (const key of state.keys()) if (typeof key === 'string' && Number(key.slice(1)) >= window) state.delete(key);
	} else if (op === 'l32r' && reg(dst) && literal !== undefined) state.set(dst, literal);
	else if ((op === 'mov' || op === 'mov.n') && reg(dst) && state.has(src)) state.set(dst, state.get(src));
	else if (/^(?:b\w+|j|s(?:8|16|32)i|ssi|nop|retw?|loop\w*)(?:\.n)?$/.test(op)) return;
	else if (reg(dst)) state.delete(dst);
	else if (!/^(?:\w+\.s|wfr|lsi|memw)$/.test(op)) state.clear();
}

// Every instruction's possible next instructions, or undefined when they are
// unknown. A hardware loop returns to its first instruction whenever execution
// falls through to its end address, also from code placed outside its range.
function successors(insns) {
	const byAddress = new Map(insns.map((ins, i) => [ins.at, i])), ends = new Map();
	for (const [i, ins] of insns.entries()) {
		if (ins.op === 'jx' || (ins.op.startsWith('loop') && !loopStart.test(ins.op))) return;
		if (loopStart.test(ins.op)) ends.set(ins.target, [...(ends.get(ins.target) ?? []), i + 1]);
	}
	const result = insns.map((ins, i) => {
		if (returns.test(ins.op)) return [];
		const jumps = ins.op.startsWith('b') || ins.op === 'j' || /^loop./.test(ins.op) ? [ins.target] : [];
		if (jumps.includes(undefined)) return;
		const next = jumps.map(at => byAddress.get(at));
		if (ins.op !== 'j') next.push(i + 1, ...(ends.get(insns[i + 1]?.at) ?? []));
		return next.filter(index => index < insns.length);
	});
	return result.includes(undefined) ? undefined : result;
}

function indirectTargets(insns) {
	const state = new Map(), pending = [];
	// An indirect jump can enter any block. Give up indirect inference
	// rather than guessing its possible successors.
	const next = successors(insns);
	if (!next) return state;
	function merge(index, facts) {
		if (index === undefined || index >= insns.length) return;
		const old = state.get(index);
		if (old) {
			const count = old.size;
			for (const [key, value] of old) if (facts.get(key) !== value) old.delete(key);
			if (count === old.size) return;
		} else state.set(index, new Map(facts));
		pending.push(index);
	}
	merge(0, new Map());
	while (pending.length) {
		const index = pending.pop();
		if (returns.test(insns[index].op)) continue;
		const output = new Map(state.get(index));
		execute(insns[index], output);
		for (const target of next[index]) merge(target, output);
	}
	return state;
}

// LLVM moves the start of a hardware loop to the top of its block, over any
// reload or copy that the register allocator placed there. Only a reload of the
// loop count directly in front of the loop moves with it. The other instructions
// then start the body, so they stand between the loop and the first transfer.
// They are wrong if they define the count, or if a moved reload replaced
// a value they use. This check cannot tell them from the rest of that code, so
// it can also reject a valid loop.
function losesCount(insns, loop) {
	const [count] = insns[loop].operands;
	let before = loop - 1;
	while (/^_?nop(?:\.n)?$/.test(insns[before]?.op)) before--;
	const source = insns[before], reload = /^l32i(?:\.n)?$/.test(source?.op) && source.operands[0] === count;
	const slot = reload && source.operands.slice(1).join();
	for (let i = loop + 1; i < insns.length && insns[i].at !== insns[loop].target; i++) {
		const { op, operands } = insns[i], store = /^s(?:8|16|32|s)i/.test(op), jump = /^(?:b|j|loop|call)/.test(op);
		if (reload ? operands.includes(count) || (store && operands.slice(1).join() === slot)
			: !store && !jump && operands[0] === count) return true;
		if (jump || returns.test(op)) break;
	}
	return false;
}

/** Whether a function has a hardware loop whose count LLVM may have replaced. */
export function losesLoopCount(lines) {
	const insns = parse(lines);
	return insns.some(({ op }, i) => loopStart.test(op) && losesCount(insns, i));
}

// Check the hardware loops of one function and return their count. The loop
// registers hold one loop, and any callee may replace them. So on every path
// the last loop started before a loop's end must be that loop, with no call
// in between. Only a fall into the end starts another pass. A loop without one
// runs once, although its count says otherwise. The first instruction of a loop
// must lie within one aligned four-byte fetch. Without one of these conditions
// the hardware runs wrong code.
export function checkHardwareLoops(lines, name) {
	const insns = parse(lines), loops = insns.flatMap((ins, i) => ins.op.startsWith('loop') ? [i] : []);
	if (!loops.length) return 0;
	const fail = reason => { throw new Error(`Hardware loop in ${name} ${reason}`); };
	const next = successors(insns);
	if (!next) fail('has an unknown control path');
	const active = new Map([[0, new Set([-1])]]), pending = [0];
	while (pending.length) {
		const index = pending.pop(), { op } = insns[index];
		const out = op.startsWith('loop') ? [index] : op.startsWith('call') || op === 'entry' ? [-1] : active.get(index);
		for (const target of next[index]) {
			const known = active.get(target) ?? new Set(), size = known.size;
			for (const loop of out) known.add(loop);
			if (active.has(target) && known.size === size) continue;
			active.set(target, known);
			pending.push(target);
		}
	}
	for (const loop of loops) {
		const first = insns[loop + 1], end = insns.findIndex(ins => ins.at === insns[loop].target);
		if (!first || end <= loop + 1) fail('has no body');
		if (first.at % 4 + (first.op.endsWith('.n') ? 2 : 3) > 4) fail('starts across a fetch boundary');
		if (losesCount(insns, loop)) fail('may lose its count');
		const last = insns[end - 1];
		if (returns.test(last.op) || last.op === 'j' || !active.has(end - 1)) fail('never starts another pass');
		const state = active.get(end - 1);
		if (last.op.startsWith('call') || last.op.startsWith('loop') || state.size !== 1 || !state.has(loop))
			fail('loses its loop registers');
	}
	return loops.length;
}

function parse(lines) {
	const instructions = [];
	for (const line of lines) {
		const raw = /^\s*([\da-f]+):\s+([\w.]+)\s*(.*)$/i.exec(line);
		if (!raw) continue;
		const at = Number.parseInt(raw[1], 16), op = raw[2];
		const operands = raw[3].split('<', 1)[0].trim().split(/,\s*/);
		const literal = op === 'l32r' && /\(((?:0x)?[\da-f]+)(?:\s+<[^>]*>)?\)\s*$/i.exec(raw[3]);
		instructions.push({ at, op, operands, literal: literal ? destination(literal[1]) : undefined,
			target: destination(operands.at(-1)) });
	}
	return instructions;
}

export function collectTransfers(lines, start, stop) {
	const instructions = parse(lines);
	if (!instructions.length) throw new Error('Missing linked application disassembly');
	const state = indirectTargets(instructions), edges = [];
	for (const [i, ins] of instructions.entries()) {
		if (!transfer.test(ins.op)) continue;
		const dest = direct.test(ins.op) ? ins.target : state.get(i)?.get(ins.operands[0]);
		if (ins.op === 'j' && dest >= start && dest < stop) continue;
		edges.push({ at: ins.at, dest });
	}
	return edges;
}
