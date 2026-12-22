// SilicTS loop ends and block order of hardware loops. Project license not selected.
// LLVM orders the blocks of a function without a cost for the implicit branch
// at the end of a hardware loop. The empty last block can then directly follow
// the loop instruction, and each pass jumps to the rest of the body behind the
// loop and back. This step moves the body of such a loop into its range.

const inverse = new Map([['beq', 'bne'], ['beqi', 'bnei'], ['beqz', 'bnez'], ['blt', 'bge'], ['blti', 'bgei'], ['bltz', 'bgez'],
	['bltu', 'bgeu'], ['bltui', 'bgeui'], ['bany', 'bnone'], ['ball', 'bnall'], ['bbs', 'bbc'], ['bbsi', 'bbci'], ['bt', 'bf']]
	.flatMap(([a, b]) => [[a, b], [b, a]]));
const transfer = /^_?(?:b(?!reak)|j|loop)/;
const known = op => inverse.has(op) || op === 'j' || op === 'loop';
const stops = /^(?:retw?|ill|break)(?:\.n)?$/;
// First and last target of a transfer, relative to its own address.
const reach = op => op === 'j' ? [-131068, 131075] : op === 'loop' ? [4, 259] : /^b\w+z$/.test(op) ? [-2044, 2051] : [-124, 131];

// Only a fall into the end of a loop starts the next pass, a taken transfer to
// it leaves the loop. LLVM names the end label, and the labels in front of it,
// only as targets for the next pass: an exit has a label of its own behind them.
// It can still emit such a transfer when the last block is empty, because
// branch relaxation puts a far exit behind a short branch to the next block.
// Then a nop between these labels and the end gives the last block an address of
// its own. LLVM's filler nop, which stands behind the end label, serves for it.
function separateEnds(body) {
	const lines = body.split('\n'), targets = new Set(lines.map(line => /^\t_?(?:b(?!reak)[\w.]*|j)\t(?:.*, )?(\S+)$/.exec(line)?.[1] + ':'));
	const location = line => line?.startsWith('\t.loc\t');
	for (const [i, line] of lines.entries()) {
		const end = /^\tloop\w*\t\w+, (\S+)$/.exec(line)?.[1], stop = lines.indexOf(end + ':');
		if (stop < 0) continue;
		let first = stop, filler = stop + 1;
		while (location(lines[first - 1]) || /^\S+:$/.test(lines[first - 1])) first--;
		if (!lines.slice(first, stop + 1).some(label => targets.has(label))) continue;
		while (location(lines[filler])) filler++;
		if (lines[filler] === '\tnop') lines.splice(filler + 1, 0, end + '_end:');
		else lines.splice(stop + 1, 0, '\tnop', end + '_end:');
		lines[i] = line + '_end';
	}
	return lines.join('\n');
}

// Instructions of one function body with their labels and complete source
// line state, or undefined for a body with other directives or transfers.
// `labels` keeps the labels behind the last instruction.
function instructions(body) {
	const code = [], files = [];
	let labels = [], place = '', stmt = '1', note = '';
	for (const line of body.split('\n')) {
		const label = /^([^\s:]+):$/.exec(line)?.[1], [, op, args = ''] = /^\t([\w.]+)(?:\t(.*))?$/.exec(line) ?? [];
		if (!line) continue;
		if (label) labels.push(label);
		else if (op === '.file') files.push(line);
		else if (op === '.loc') {
			// The statement flag holds until the next change, the others do not.
			stmt = /\bis_stmt (\d)/.exec(args)?.[1] ?? stmt;
			note = (args.match(/\b(?:prologue_end|epilogue_begin)\b/g) ?? []).map(flag => ' ' + flag).join('');
			place = args.replace(/\s*\b(?:is_stmt \d|prologue_end|epilogue_begin)\b/g, '');
		} else if (!op || op.startsWith('.') || (transfer.test(op) && !known(op))) return;
		else {
			code.push({ labels, op, args, loc: place && `${place} is_stmt ${stmt}`, note });
			labels = [];
			note = '';
		}
	}
	return { code, files, labels };
}
const target = ({ args }) => args.split(', ').at(-1);

// Basic blocks in text order. `to` is the target of a conditional branch and
// `next` the block that follows otherwise. `end` marks the block behind a
// hardware loop, `closes` the block whose fall into it starts the next pass.
function blocks({ code }) {
	const list = [], names = new Map();
	let block;
	for (const ins of code) {
		if (!block || ins.labels.length || block.jump || block.loop || block.stop || (block.branch && ins.op !== 'j')) {
			block = { labels: ins.labels, code: [] };
			list.push(block);
			for (const label of ins.labels) names.set(label, block);
		}
		if (inverse.has(ins.op)) block.branch = ins;
		else if (ins.op === 'j') block.jump = ins;
		else {
			block.code.push(ins);
			if (ins.op === 'loop') block.loop = ins;
			block.stop = stops.test(ins.op);
		}
	}
	for (const [i, item] of list.entries()) {
		item.after = list[i + 1];
		item.next = item.jump ? names.get(target(item.jump)) : item.stop ? undefined : item.after;
		if (item.branch) item.to = names.get(target(item.branch));
		if (item.loop) item.last = names.get(target(item.loop));
		if ((item.jump && !item.next) || (item.branch && !item.to) || (item.loop && !item.last)) return;
		if (item.loop) item.last.end = true;
	}
	for (const item of list) item.closes = !item.jump && item.next?.end;
	return list;
}

// Print the blocks in a new order. A block of the joined body and any block
// with a new neighbour drops the jump to it or gets the jump it needs. Only the
// closing block may fall into the end of a loop, because there the fall starts
// the next pass. A branch to a block outside the body can be long, so it keeps
// its form.
function print(order, body, { files, labels }) {
	const lines = [...files];
	let loc = '';
	const put = ({ op, args, loc: place, note = '' }) => {
		if (place && (place !== loc || note)) lines.push(`\t.loc\t${place}${note}`);
		loc = place;
		lines.push('\t' + op + (args && '\t' + args));
	};
	for (const [i, block] of order.entries()) {
		let { branch, jump } = block;
		const after = order[i + 1], place = (branch ?? block.code.at(-1) ?? jump)?.loc;
		if (block.closes && after !== block.after) return;
		if (block.next && !block.closes && (after !== block.after || body.has(block))) {
			const fall = after?.end ? undefined : after, name = block.next.labels[0];
			if (block.next === fall) jump = undefined;
			else if (!name) return;
			else if (branch && block.to === fall && body.has(block.next)) {
				branch = { ...branch, op: inverse.get(branch.op), args: branch.args.replace(/\S+$/, () => name) };
				jump = undefined;
			} else jump ??= { op: 'j', args: name, loc: place };
		}
		lines.push(...block.labels.map(label => label + ':'));
		for (const ins of [...block.code, branch, jump]) if (ins) put(ins);
	}
	lines.push(...labels.map(label => label + ':'));
	return lines.map(line => line + '\n').join('');
}

// LLVM prints the short forms, so the name gives the size of an instruction.
// The builder may later add two bytes before each hardware loop. The assembler
// checks a body that this step cannot read.
function inReach(body) {
	const { code, labels: rest } = instructions(body) ?? { code: [], labels: [] }, labels = new Map();
	let at = 0;
	for (const ins of code) {
		for (const label of ins.labels) labels.set(label, at);
		if (ins.op === 'loop') at += 2;
		ins.at = at;
		at += ins.op.endsWith('.n') ? 2 : 3;
	}
	for (const label of rest) labels.set(label, at);
	return code.every(ins => {
		if (!known(ins.op)) return true;
		const [first, last] = reach(ins.op), distance = labels.get(target(ins)) - ins.at;
		return distance >= first && distance <= last;
	});
}

const successors = block => [block.to, block.next].filter(Boolean);
// Blocks reached from one block on paths inside `within`.
function reachable(block, within) {
	const seen = new Set([block]);
	for (const item of seen) for (const next of successors(item)) if (within.includes(next)) seen.add(next);
	return seen;
}

// Blocks of a loop body in an order that follows the control flow. The path a
// branch does not take stays behind it, and the blocks of an inner loop keep
// their old order.
function bodyOrder(first, body) {
	const reached = new Map(body.map(block => [block, reachable(block, body)])), seen = new Set(), order = [];
	const visit = block => {
		if (!body.includes(block) || seen.has(block)) return;
		const group = body.filter(other => reached.get(block).has(other) && reached.get(other).has(block));
		for (const item of group) seen.add(item);
		for (const item of group) for (const next of successors(item)) visit(next);
		order.unshift(...group);
	};
	visit(first);
	return order;
}

// Move the outer blocks of loop `index` into its range. Returns the new body,
// `false` when a path stays inside the range, or undefined for an unsupported
// shape. LLVM keeps the likely path together, so moving an unlikely block
// between its blocks would only add a jump there.
function joinLoop(body, index) {
	const source = instructions(body), list = source && blocks(source);
	if (!list) return;
	const start = list.filter(block => block.loop)[index], head = list.indexOf(start), stop = list.indexOf(start.last);
	const first = list[head + 1], last = list[stop - 1], inside = list.slice(head + 1, stop);
	if (stop <= head + 1 || !last.closes || list.filter(block => block.last === start.last).length !== 1) return;
	if (reachable(first, inside).has(last)) return false;
	const loop = new Set([last]);
	for (const block of loop) if (block !== first) for (const other of list) if (successors(other).includes(block)) loop.add(other);
	const blocked = block => block === list[0] || block.loop || block.end
		|| block.code.some(({ op }) => op.startsWith('call'));
	if (!inside.every(block => loop.has(block)) || [...loop].some(blocked)) return;
	if (list.some(block => block !== start && !loop.has(block) && successors(block).includes(first))) return;
	const order = bodyOrder(first, list.filter(block => loop.has(block)));
	if (order.length !== loop.size || order[0] !== first || order.at(-1) !== last) return;
	// LLVM fills an empty last block with a nop, for the jumps to it. A plain
	// instruction that falls into the block can end the loop itself.
	const before = order.at(-2);
	if (last.code.length === 1 && last.code[0].op === 'nop' && before.next === last && !before.branch && before.code.length
		&& list.every(block => block === before || !successors(block).includes(last))) last.code = [];
	const rest = list.filter(block => !loop.has(block));
	rest.splice(rest.indexOf(start) + 1, 0, ...order);
	const result = print(rest, loop, source);
	return result && inReach(result) ? result : undefined;
}

// Control flow of a function body, read again from its text. A step names the
// next instruction that does work: a nop and an unconditional jump do none, and
// falling into the end of a hardware loop is a step of its own.
function flow(body, name) {
	const code = [], labels = new Map(), ends = new Map();
	// Steps without a successor: a call that never returns can be the last
	// instruction, and jumps can form an endless loop without work.
	const leave = { op: 'leave', operands: [] }, endless = { op: 'endless', operands: [] };
	const fail = reason => { throw new Error(`Hardware loop layout of ${name} ${reason}`); };
	let place = '', stmt = '1';
	for (const line of body.split('\n')) {
		const [op, args = ''] = line.trim().split('\t');
		if (/^\S+:$/.test(line)) labels.set(line.slice(0, -1), code.length);
		else if (op === '.loc') {
			stmt = /is_stmt (\d)/.exec(args)?.[1] ?? stmt;
			place = args.split(' ').slice(0, 3).join(' ');
		} else if (op && op !== '.file') code.push({ at: code.length, op, operands: args.split(', '), line: `${place} ${stmt}` });
	}
	const at = label => labels.get(label) ?? fail('has an unknown target');
	for (const [i, { op, operands }] of code.entries()) if (op === 'loop') {
		const end = at(operands[1]);
		if (ends.has(end)) fail('has two loops with one end');
		ends.set(end, { op: 'end', operands: [operands[1]], start: i + 1, end });
	}
	const step = (index, falls) => {
		for (let count = 0; count <= code.length; count++) {
			if (falls && ends.has(index)) return ends.get(index);
			const ins = code[index] ?? leave;
			if (ins.op !== 'nop' && ins.op !== 'j') return ins;
			falls = ins.op === 'nop';
			index = falls ? index + 1 : at(ins.operands[0]);
		}
		return endless;
	};
	// The untaken path comes first.
	const next = ins => {
		if (ins.op === 'end') return [step(ins.end, false), step(ins.start, true)];
		if (ins === leave || ins === endless || stops.test(ins.op)) return [];
		const falls = step(ins.at + 1, true);
		if (inverse.has(ins.op)) return [falls, step(at(ins.operands.at(-1)), false)];
		if (transfer.test(ins.op) && ins.op !== 'loop') fail('has an unknown transfer');
		return [falls];
	};
	return { first: step(0, true), next };
}

/**
 * Fail unless both bodies run the same instructions, with the same source
 * lines, on every path. Only nops, jumps and inverted branches may differ.
 */
export function checkLoopLayout(before, after, name) {
	const old = flow(before, name), now = flow(after, name), partner = new Map(), used = new Set(), pending = [[old.first, now.first]];
	while (pending.length) {
		const [a, b] = pending.pop();
		if (partner.get(a) === b) continue;
		const paths = [old.next(a), now.next(b)], branch = inverse.has(a.op), turned = branch && b.op === inverse.get(a.op);
		if (turned) paths[1].reverse();
		const values = ({ operands }) => (branch ? operands.slice(0, -1) : operands).join(', ');
		if (partner.has(a) || used.has(b) || !(turned || a.op === b.op) || a.line !== b.line
			|| values(a) !== values(b) || paths[0].length !== paths[1].length)
			throw new Error(`Hardware loop layout of ${name} changed the program at ${a.op} ${a.operands.join(', ')}`.trim());
		partner.set(a, b);
		used.add(b);
		for (const [i, path] of paths[0].entries()) pending.push([path, paths[1][i]]);
	}
}

/**
 * Correct the ends of the hardware loops in LLVM assembly text, then join the
 * split loops. `joined` counts the joined loops and `skipped` those of a shape
 * this step does not support. `unfit` names the functions that cannot be built
 * with hardware loops: LLVM left a loop pseudo instruction, a loop or branch is
 * out of reach, or the checks cannot follow the jump table of a switch.
 */
export function layoutHardwareLoops(assembly) {
	const unfit = [];
	let joined = 0, skipped = 0, found = 0;
	const source = assembly.replaceAll('\r\n', '\n'), count = text => text.match(/^\s*loop/gm)?.length ?? 0;
	// LLVM prints the label at the start of a body only with debug information.
	const text = source.replace(/^(\t\.type\t(\S+),@function\n\2:\n(?:\.Lfunc_begin\d+:\n)?)([^]*?)(?=^\.Lfunc_end\d+:\n)/gm, (whole, head, name, body) => {
		const loops = count(body), separate = loops ? separateEnds(body) : body;
		found += loops;
		if (/^\t!loop/m.test(body) || (loops && (/^\tjx\t/m.test(body) || !inReach(separate)))) unfit.push(name);
		let result = separate;
		for (let index = 0; index < loops; index++) {
			const changed = joinLoop(result, index);
			if (changed) {
				result = changed;
				joined++;
			} else if (changed === undefined) skipped++;
		}
		if (result === body) return whole;
		if (result !== separate) checkLoopLayout(separate, result, name);
		return head + result;
	});
	if (found !== count(source)) throw new Error('Hardware loop outside a known function body');
	return { text, joined, skipped, unfit };
}
