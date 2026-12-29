// SilicTS closed class identities and virtual slots. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { receiverOrigins, MAX_RECEIVER_TABLES } from './class-choices.mjs';

// Number the actual inheritance forest in preorder. Descendants occupy a
// contiguous interval. Two classes may share every inherited method and
// even their constructor, but they must still be distinguishable by a test.
export function classTags(records, layout, choices, facts, inputs, parameterChoice) {
	const roots = [], guards = new Map(), keys = new Map();
	for (const [node, record] of records) {
		const row = layout(node);
		if (!row) continue;
		row.record = record;
		(row.base ? row.base.children ??= [] : roots).push(row);
	}
	let next = 0;
	function number(row, depth) {
		row.depth = depth;
		row.id = ++next;
		for (const child of row.children ?? []) number(child, depth + 1);
		row.end = next;
	}
	for (const row of roots) number(row, 1);

	// Dropping the class binding read is safe only after initialization.
	// A hoisted helper can run before a later declaration even when the
	// helper's own source text follows the class.
	const checked = new Map();
	function initialized(at, target, seen = new Set()) {
		const owner = ts.findAncestor(at, n => ts.isFunctionLike(n) || ts.isClassLike(n));
		if (!owner) return at.getSourceFile() === target.getSourceFile() && at.pos >= target.end;
		const calls = inputs.callers.get(owner);
		if (!calls?.length || seen.has(owner) || seen.size >= 32) return false;
		if (!checked.has(target)) checked.set(target, new Map());
		const cache = checked.get(target);
		if (cache.has(owner)) return cache.get(owner);
		seen.add(owner);
		const result = calls.every(call => initialized(call, target, seen));
		seen.delete(owner);
		cache.set(owner, result);
		return result;
	}

	const yes = { match: true }, no = { match: false };
	function classify(target, row) {
		return row.id >= target.id && row.id <= target.end ? yes : no;
	}
	function keyFor(target) {
		if (!keys.has(target)) keys.set(target, members => {
			const variants = choices.get(members);
			if (!variants?.length) return;
			const first = classify(target, variants[0]);
			if (variants.every(row => classify(target, row) === first)) return first;
		});
		return keys.get(target);
	}
	function guard(node) {
		const target = layout(facts.declaration(node.right));
		if (!target) return;
		const members = facts.origin(node.left), rows = choices.get(members);
		if (!rows?.length || rows.some(row => row.depth > 64) || !facts.isObject(node.left)) return;
		const key = keyFor(target), fixed = key(members);
		const ready = initialized(node, target.record.node);
		if (!ready) return;
		if (fixed) return guards.set(node, { value: fixed.match });
		guards.set(node, { rows, low: target.id, high: target.end, key });
	}
	// Resolve relayed parameters only after every guard is known. Otherwise
	// a guard in a later callee looks like a captured constructor reference.
	function resolve(compiler) {
		compiler.classGuards = guards;
		for (const [node, plan] of guards) {
			if (plan.key) plan.choice = select(node, plan.key);
		}
	}
	function select(node, key) {
		const assigned = facts.assignedPlan(node, node.left);
		if (assigned) {
			const arms = assigned.table.map(key);
			// A store with a mixed factory result needs the real class ID.
			if (arms.every(Boolean)) return { ...assigned, key, arms };
		}
		let choice = parameterChoice(node, key, node.left);
		if (!choice) {
			const local = receiverOrigins(node, node.left, facts);
			if (local) {
				const arms = local.arms.map(key);
				if (arms.every(Boolean)) choice = { selector: local.selector, table: local.arms, key, arms };
			}
		}
		// A capturing function may not take a selector in its public ABI.
		// Its object still carries the same immutable tag via the prototype.
		return choice;
	}
	// `slots` names what an access runs: a method, a getter or a setter. No
	// access of the program runs an unused one, so this one never meets its row.
	const used = (rows, key, slots) => rows.filter(({ members }) => !slots.some(slot => facts.isUnused(members.get(key)?.[slot])));
	/** The member of all rows that an access can meet, if it is the same one. */
	function shared(members, key, slots) {
		const [first, ...others] = used(choices.get(members) ?? [], key, slots), slot = first?.members.get(key);
		return others.every(row => row.members.get(key) === slot) ? slot : undefined;
	}
	function virtual(members, key, slots) {
		const variants = choices.get(members);
		if (!variants || variants.length < 2 || variants.length > MAX_RECEIVER_TABLES ||
			variants.some(row => row.depth > 64)) return;
		const rows = used(variants, key, slots).sort((a, b) => a.id - b.id);
		const arms = rows.map(row => row.members.get(key));
		if (arms.every(Boolean) && new Set(arms).size > 1)
			return { rows, arms, key, thresholds: rows.map(row => row.id) };
	}
	function publish(compiler, branches) {
		compiler.classInitialized = initialized;
		compiler.localClassTags = new Set();
		compiler.classTagAliases = new Set();
		const reads = new Set();
		const isItem = binding => ts.isVariableDeclarationList(binding.parent) && !!(binding.parent.flags & ts.NodeFlags.Const) &&
			ts.isForOfStatement(binding.parent.parent);
		function stable(binding, before) {
			return binding?.name && ts.isIdentifier(binding.name) && !facts.written.has(binding) &&
				binding.end <= before.pos &&
				ts.findAncestor(binding, ts.isFunctionLike) === ts.findAncestor(before, ts.isFunctionLike) &&
				(ts.isParameter(binding) || isItem(binding) || facts.lexical(binding) && binding.initializer &&
					ts.isVariableStatement(binding.parent.parent));
		}
		for (const [site, plan] of [...guards, ...branches]) {
			const value = ts.isBinaryExpression(site) ? site.left : site.expression;
			if (!plan.rows || plan.choice || !ts.isIdentifier(value)) continue;
			let binding = facts.declaration(value);
			if (!stable(binding, site)) continue;
			// Count immutable copies with their source. Every step moves
			// strictly earlier in the same activation, so cycles cannot join.
			while (ts.isVariableDeclaration(binding) && binding.initializer && ts.isIdentifier(binding.initializer)) {
				const source = facts.declaration(binding.initializer);
				if (!stable(source, binding)) break;
				compiler.classTagAliases.add(binding);
				binding = source;
			}
			// A variable that can be empty has no class to read here.
			if (!facts.isObject(binding.name, value) || ts.isVariableDeclaration(binding) && binding.initializer && !facts.isObject(binding.initializer)) continue;
			// A dominating immutable local can retain its tag once. Never
			// cache by source spelling across a store, closure or loop edge.
			// One syntactic read can execute on every trip. Cache at the
			// binding only if a repeated region starts after its definition.
			const repeated = ts.findAncestor(site, n => n.pos >= binding.end && ts.isIterationStatement(n, false));
			if (reads.has(binding) || repeated) compiler.localClassTags.add(binding);
			reads.add(binding);
		}
	}
	return { guard, guards, resolve, shared, virtual, publish };
}

// A two-way selector is already a boolean. For larger tables derive a
// union of disjoint ranges, sharing the method selector and its numbering.
export function classTest(fn, node, plan, readTag) {
	if (plan.value !== undefined) return fn.loadConstant(plan.value, node);
	const choice = plan.choice;
	const slot = choice && !choice.disabled && fn.receiverTags?.get(choice.selector);
	if (typeof slot !== 'number') {
		const tag = readTag();
		if (plan.low === plan.high) return compare(OP.EQ, tag, plan.low);
		return range(tag, plan.low, plan.high);
	}
	const { arms } = choice;
	if (arms.length === 2) {
		if (arms[0].match) return slot;
		const result = fn.register(node);
		fn.emit(OP.NOT, result, slot, 0, node);
		return result;
	}
	let result;
	for (let i = 0; i < arms.length; i++) {
		if (!arms[i].match) continue;
		const start = i;
		while (arms[i + 1]?.match) i++;
		const done = result !== undefined ? fn.emit(OP.JUMP_FALSE, result) : undefined;
		const skip = done !== undefined ? fn.emit(OP.JUMP) : undefined;
		if (done !== undefined) fn.patch(done);
		const matches = range(slot, start, i);
		if (skip !== undefined) {
			fn.emit(OP.MOVE, result, matches, 0, node);
			fn.patch(skip);
		} else result = matches;
	}
	return result;
	function compare(op, value, constant) {
		const out = fn.register(node);
		fn.emit(op, out, value, fn.loadConstant(constant, node), node);
		return out;
	}
	function range(value, low, high) {
		if (low === high) return compare(OP.EQ, value, low);
		const out = compare(OP.LE, value, high);
		if (low > 0) {
			const skip = fn.emit(OP.JUMP_FALSE, out);
			fn.emit(OP.LE, out, fn.loadConstant(low, node), value, node);
			fn.patch(skip);
		}
		return out;
	}
}
