// SilicTS closed scalar override planning. Project license not selected.

const F64_FIELD = 10, MAX_FIELD_INSTRUCTIONS = 128;

// Only compare proven scalar formulae at the same use site. Parameters are
// already positional and fields are keyed by name and representation. Never
// compare source text, reorder arithmetic or merge writes to different slots.
const sameField = (a, b) => a === b || a && b && a[0] === b[0] && a[1] === b[1];
function sameLayout(a, b) {
	return a.kind === b.kind && sameField(a.store, b.store) && a.keys.length === b.keys.length &&
		a.keys.every((key, i) => sameField(key, b.keys[i]));
}
function sameTree(a, b) {
	if (a.slot !== undefined) return a.slot === b.slot;
	if (a.arg !== undefined) return a.arg === b.arg;
	if (a.literal !== undefined) return Object.is(a.literal, b.literal) ||
		a.literal?.primitive !== undefined && a.literal.primitive === b.literal?.primitive && a.literal.bits === b.literal.bits;
	return a.op !== undefined && a.op === b.op && sameTree(a.left, b.left) && sameTree(a.right, b.right);
}

// If just one f64 literal changes, select that literal in the branch
// tree. The common body consumes it after the real arguments, exactly once.
function factor(targets) {
	const [first] = targets;
	if (targets.length < 2 || first.kind !== F64_FIELD || !targets.every(arm => sameLayout(first, arm))) return;
	let literals;
	function merge(nodes) {
		const [head] = nodes;
		if (nodes.every(node => sameTree(head, node))) return head;
		if (head.op !== undefined && nodes.every(node => node.op === head.op)) {
			const left = merge(nodes.map(node => node.left)), right = merge(nodes.map(node => node.right));
			if (left && right) return { op: head.op, left, right };
		} else if (!literals && nodes.every(node => Number.isFinite(node.literal))) {
			literals = new Map(targets.map((arm, i) => [arm, nodes[i].literal]));
			return { arg: first.args.length };
		}
	}
	const tree = merge(targets.map(arm => arm.tree));
	if (tree && literals) return { body: { ...first, tree }, literals };
}

function edges(arms) {
	let count = 0;
	for (let i = 1; i < arms.length; i++) if (arms[i] !== arms[i - 1]) count++;
	return count;
}

function cost(arm) {
	const tree = node => node.op !== undefined ? 1 + tree(node.left) + tree(node.right) : Number(node.arg === undefined);
	return arm.keys.length + tree(arm.tree) + Number(!!arm.store) + 1;
}

// Bound the expanded instructions for the entire alias group. Each split
// needs at most CONST, LT, JUMP_FALSE and one forward JUMP. Count every
// distinct body once, including its reads and write, even for disjoint runs.
// A later selector can reorder the classes but must stay within this bound.
export function planFieldDispatch(members) {
	// A short getter or increment need not disqualify a whole family
	// after its third use. Bound all sites together, and separately cap
	// duplication of any one implementation after the first three sites.
	if (members.length > MAX_FIELD_INSTRUCTIONS / 2) return false;
	let remaining = MAX_FIELD_INSTRUCTIONS;
	const repeats = new Map();
	for (const member of members) {
		const { bodies, thresholds, selector, part } = member;
		const targets = [], arms = [], byBody = new Map();
		for (const [i, arm] of member.arms.entries()) {
			const body = bodies[i];
			if (!byBody.has(body)) {
				const uses = (repeats.get(body) ?? 0) + 1;
				if (uses > 3 && uses * cost(arm) > MAX_FIELD_INSTRUCTIONS / 4) return false;
				repeats.set(body, uses);
				const prior = targets.find(target => sameLayout(target, arm) && sameTree(target.tree, arm.tree));
				if (!prior) targets.push(arm);
				byBody.set(body, prior ?? arm);
			}
			arms.push(byBody.get(body));
			// Even a single instruction per target needs at least n - 1 splits.
			if (targets.length + 4 * (targets.length - 1) > remaining) return false;
		}
		const factored = factor(targets), splits = edges(arms);
		remaining -= 1 + 4 * splits + (factored ? targets.length + cost(factored.body) :
			targets.reduce((sum, target) => sum + cost(target), 0));
		if (remaining < 0) return false;
		member.plan = { arms, thresholds, selector, part, byBody, factored, splits };
	}
	return true;
}

// Table planning can coalesce rows, reorder them or insert unreachable
// entries from a relay. Resolve by actual declaration even for repeated
// inherited bodies. The already proven class-ID tree is always available.
export function selectorArms(plan) {
	const arms = plan.selector.arms.map(slot => plan.byBody.get(slot[plan.part]));
	if (arms.every(Boolean) && edges(arms) <= plan.splits) return arms;
}
