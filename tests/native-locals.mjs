// SilicTS check of native locals in generated code. Project license not selected.

// A fresh start and a resumed frame share the block `resume_dispatch`. The
// first goes only to instruction 0. The second restores what its target needs,
// so every target gets its own copy of the restore path.
function separateResumes(blocks, body) {
	const targets = blocks.get('resume_dispatch')?.next;
	if (!targets) return;
	const conditions = new Map([...body.matchAll(/^  %initialized_(\d+) = icmp (eq|ne) i32 %resume_pc, (\d+)$/gm)]
		.map(([, register, test, pc]) => ['restore_' + register, resume => (resume === pc) === (test === 'eq')]));
	const original = new Map(blocks);
	const reach = (from, suffix, follow) => {
		const work = [from], seen = new Set();
		while (work.length) {
			const label = work.pop();
			if (seen.has(label)) continue;
			seen.add(label);
			const { steps, next } = original.get(label), kept = follow(next);
			blocks.set(label + suffix, { steps, next: kept.map(([target, inside]) => inside ? target + suffix : target) });
			work.push(...kept.filter(([, inside]) => inside).map(([target]) => target));
		}
	};
	const leave = (next, target) => next.map(label => label === 'resume_dispatch' ? [target, false] : [label, true]);
	reach('fresh_entry', '', next => leave(next, 'pc_0'));
	const entries = [];
	for (const target of targets) {
		const resume = target.match(/_(\d+)$/)?.[1];
		if (!resume || target === 'pc_0') continue;
		entries.push('restore_entry@' + resume);
		reach('restore_entry', '@' + resume, next => {
			const restore = next.find(label => /^restore_\d+$/.test(label));
			if (!restore || next.length !== 2) return leave(next, target);
			// A probe skips only a register that this resume does not need.
			const taken = conditions.get(restore)?.(resume) ?? true;
			return leave(next.filter(label => (label === restore) === taken), target);
		});
	}
	for (const block of blocks.values()) block.next = block.next.flatMap(label => label === 'restore_entry' ? entries : [label]);
}

// The blocks of one function: its loads and stores of registers' native
// locals, its stores to flags, and the blocks that can follow. A flag is any
// other local that a branch compares with zero, such as `dirty_3` or the open
// length of a window.
function controlFlow(body) {
	const blocks = new Map(), flags = new Map();
	let block = { steps: [], next: [] };
	let loaded = new Map();
	blocks.set('', block);
	const flag = name => flags.get(name) ?? flags.set(name, flags.size).get(name);
	for (const line of body.split('\n')) {
		const label = line.match(/^([\w.$-]+):/)?.[1];
		if (label) {
			const fallsIn = blocks.size === 1 && !block.steps.length && !block.next.length;
			blocks.set(label, block = { steps: [], next: [] });
			loaded = new Map();
			if (fallsIn) blocks.get('').next.push(label);
			continue;
		}
		// A generator leaves the function here, so its successful arm is dead.
		if (/ = call i32 @uvm_aot_generator_(?:start|yield)\(/.test(line)) block.leaves = true;
		const next = [...line.matchAll(/label %([\w.$-]+)/g)].map(([, target]) => target);
		block.next.push(...block.leaves ? next.slice(1) : next);
		const load = line.match(/^\s*%([\w.]+) = load (\S+), ptr %([\w.]+)/), store = !load && line.match(/^\s*store \S+ (.+), ptr %([\w.]+)/);
		const register = (load?.[3] ?? store?.[2])?.match(/^r(\d+)$/)?.[1];
		if (register) block.steps.push({ write: !load, register, line: line.trim() });
		else if (load) loaded.set(load[1], { names: [load[3]], set: true });
		else if (store) {
			block.steps.push({ flag: flag(store[2]), clear: /^(?:0|false)$/.test(store[1]) });
			for (const [name, known] of loaded) if (known.names.includes(store[2])) loaded.delete(name);
		} else {
			const [, name, test, input] = line.match(/^\s*%([\w.]+) = icmp (eq|ne) i\d+ %([\w.]+), 0$/) ?? [];
			if (loaded.has(input)) loaded.set(name, { names: loaded.get(input).names, set: test === 'ne' });
			// Both conditions hold if their conjunction does.
			const both = line.match(/^\s*%([\w.]+) = and i1 %([\w.]+), %([\w.]+)$/);
			const parts = both?.slice(2).map(part => loaded.get(part)).filter(part => part?.set);
			if (parts?.length) loaded.set(both[1], { names: parts.flatMap(part => part.names), set: true, partial: true });
			const condition = loaded.get(line.match(/^\s*br i1 %([\w.]+),/)?.[1]);
			if (condition) block.test = { ...condition, flags: condition.names.map(flag) };
		}
	}
	separateResumes(blocks, body);
	return { blocks, flags: flags.size };
}

// Loads of a register's native local that some path reaches without a store.
// A managed result stays in the frame unless a native reader is registered,
// so such a load means that the emitter forgot to register one. LLVM may give
// it any value, which a comparison of results can miss. An older value that
// an earlier store left in the local is not found here.
export function unwrittenLocals(ir) {
	const found = new Set();
	for (const [, name, body] of ir.matchAll(/^define [^\n]*@([\w.]+)\([^\n]*\{\n([\s\S]*?)^\}/gm)) {
		if (!/, ptr %r\d/.test(body)) continue;
		const { blocks, flags } = controlFlow(body);
		// The status of an optional read has three values and selects its present
		// arm. Accept a value that some other block stores.
		const stored = new Set([...blocks.values()].flatMap(({ steps }) => steps.filter(step => step.write).map(step => step.register)));
		const optional = (label, register) => label.startsWith('optional_present_') && stored.has(register);
		// The first number of a state has a bit for every register written on all
		// paths. The others hold the same for the paths on which one flag is set.
		// They are complete if no path sets the flag.
		const run = (label, state, report) => {
			for (const { flag, clear, write, register, line } of blocks.get(label).steps) {
				if (flag !== undefined) state[flag + 1] = clear ? -1n : state[0];
				else if (write) for (let i = 0; i < state.length; i++) state[i] |= 1n << BigInt(register);
				else if (report && !(state[0] >> BigInt(register) & 1n) && !optional(label, register)) found.add(`${name} ${label}: ${line}`);
			}
			return state;
		};
		const entry = new Map([['', new Array(flags + 1).fill(0n)]]), work = new Set(['']);
		for (const label of work) {
			work.delete(label);
			const { next, test } = blocks.get(label), state = run(label, [...entry.get(label)]);
			next.forEach((target, arm) => {
				let arriving = state;
				if (test) {
					arriving = [...state];
					if ((arm === 0) === test.set) for (const flag of test.flags) arriving[0] |= state[flag + 1];
					else if (!test.partial) arriving[test.flags[0] + 1] = -1n;
				}
				const known = entry.get(target);
				const joined = known ? known.map((bits, i) => bits & arriving[i]) : arriving;
				if (known?.every((bits, i) => bits === joined[i])) return;
				entry.set(target, joined);
				work.add(target);
			});
		}
		for (const [label, state] of entry) run(label, [...state], true);
	}
	return [...found];
}

// A run of record stores jumps past the start of the group that holds the first
// store. Returns each flag that this start clears and the run does not. The
// desktop runtime never grants a run, so no comparison of results can see it.
export function skippedResets(ir) {
	const found = [];
	for (const [, name, body] of ir.matchAll(/^define [^\n]*@([\w.]+)\([^\n]*\{\n([\s\S]*?)^\}/gm))
		for (const [, pc, done] of body.matchAll(/^run_done_(\d+):\n([\s\S]*?)^  br label/gm)) {
			const start = body.match(new RegExp(`^pc_${Number(pc) + 1}:\\n((?:  (?:;|store ).*\\n)*)`, 'm'))?.[1] ?? '';
			const stores = new Set(done.split('\n'));
			for (const [reset] of start.matchAll(/^  store (?:i1 false|i32 0|ptr null), ptr %.*$/gm)) if (!stores.has(reset)) found.push(`${name} run_done_${pc}:${reset}`);
		}
	return found;
}
