// SilicTS linked Xtensa call targets. Project license not selected.
// Read only the literal value printed by objdump, never the name of a
// nearby symbol. At an incoming edge a fact survives only by agreement.
const transfer = /^(?:callx?(?:0|4|8|12)|jx?)$/;
const direct = /^(?:call(?:0|4|8|12)|j)$/;
const returns = /^(?:retw?|ill|break)(?:\.n)?$/;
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
	else if (/^(?:b\w+|j|s(?:8|16|32)i|ssi|nop|retw?)(?:\.n)?$/.test(op)) return;
	else if (reg(dst)) state.delete(dst);
	else if (!/^(?:\w+\.s|wfr|lsi|memw)$/.test(op)) state.clear();
}

function indirectTargets(insns) {
	const state = new Map(), pending = [];
	const byAddress = new Map(insns.map((ins, i) => [ins.at, i]));
	// An indirect jump or an implicit backedge can enter any block. Give
	// up indirect inference rather than guessing its possible successors.
	if (insns.some(ins => /^(?:jx|loop\w*)$/.test(ins.op))) return state;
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
		const index = pending.pop(), ins = insns[index];
		if (returns.test(ins.op)) continue;
		const output = new Map(state.get(index));
		execute(ins, output);
		if (ins.op.startsWith('b') || ins.op === 'j') {
			if (ins.target === undefined) return new Map();
			merge(byAddress.get(ins.target), output);
		}
		if (ins.op !== 'j') merge(index + 1, output);
	}
	return state;
}

export function collectTransfers(lines, start, stop) {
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
