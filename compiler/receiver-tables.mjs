// SilicTS closed parameter and selector table planning. Project license not selected.
import ts from 'typescript';
import { receiverOrigins, MAX_RECEIVER_TABLES } from './class-choices.mjs';
import { selectorKey } from './direct-calls.mjs';

function parameterOf(site, value, { declaration, written, lexical, returned }) {
	const owner = ts.findAncestor(site, ts.isFunctionLike);
	for (let depth = 0; depth < 32; depth++) {
		while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) ||
			ts.isSatisfiesExpression(value) || ts.isTypeAssertionExpression(value) ||
			ts.isNonNullExpression(value)) value = value.expression;
		const argument = returned(value)?.argument;
		if (argument) { value = argument; continue; }
		const binding = declaration(value);
		if (!binding || written.has(binding)) return;
		if (ts.isParameter(binding)) return binding.parent === owner ? binding : undefined;
		if (!lexical(binding) || !ts.isIdentifier(binding.name) || !binding.initializer ||
			binding.end > site.pos || ts.findAncestor(binding, ts.isFunctionLike) !== owner) return;
		value = binding.initializer;
	}
}

// A relay needs an extra argument in its own activation. Functions with
// captures use the closure ABI. Exclude them, including indirect captures
// through named callees, before requiring an incoming selector.
function closedRelay(compiler, fn) {
	const seen = new Set();
	// Match the closure scan, including transitive default expressions.
	// A captured value changes the ABI even when the body is closed.
	function captures(target) {
		seen.add(target);
		for (const param of target.parameters)
			if (param.initializer && external(param.initializer)) return true;
		return external(target.body);
	}
	function external(node) {
		if (ts.isExpressionWithTypeArguments(node)) return external(node.expression);
		if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
		if (compiler.classGuards?.has(node)) return external(node.left);
		if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword) return true;
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			if (compiler.asyncLanguage.valueSymbol(node)) return true;
			const target = compiler.resolveSymbol(node)?.valueDeclaration;
			if (target && !target.getSourceFile().isDeclarationFile) {
				if (ts.isFunctionDeclaration(target) && target.body && !seen.has(target) && captures(target)) return true;
				if ((ts.isVariableDeclaration(target) || ts.isParameter(target) || ts.isClassDeclaration(target) ||
					ts.isBindingElement(target) || ts.isEnumDeclaration(target)) &&
					!ts.findAncestor(target, item => seen.has(item))) return true;
			}
		}
		return ts.forEachChild(node, external);
	}
	return fn.parameters.length <= 16 && !compiler.closedCalls.has(selectorKey(fn)) && !captures(fn);
}

// Trace the closed producer graph backwards, retaining each parameter as
// an edge. A recursive or unresolved edge opens the entire set. The arity
// check reserves at most one hidden argument per ordinary parameter.
export function parameterChoices(compiler, inputs, facts, assigned) {
	const cache = new Map(), eligible = new Map();
	function canRelay(fn) {
		if (!eligible.has(fn)) eligible.set(fn, closedRelay(compiler, fn));
		return eligible.get(fn);
	}
	function plan(selector, depth = 0) {
		if (cache.has(selector)) return cache.get(selector);
		const fn = selector.parent, calls = inputs.callers.get(fn);
		if (!calls?.length || fn.parameters.length >= 32 || depth >= 32) return;
		cache.set(selector, undefined);
		const index = fn.parameters.indexOf(selector), sources = new Map(), table = new Set();
		for (const call of calls) {
			const arg = call.arguments[index], members = facts.origin(arg);
			const source = members && receiverOrigins(call, arg, facts);
			if (source) {
				sources.set(call, source);
				for (const row of source.arms) table.add(row);
			} else {
				const parent = parameterOf(call, arg, facts);
				let relay;
				if (parent) {
					if (canRelay(parent.parent)) relay = plan(parent, depth + 1);
				} else relay = assigned(call, arg);
				if (relay) {
					sources.set(call, { relay });
					for (const row of relay.table) table.add(row);
				} else if (members) {
					sources.set(call, { members });
					table.add(members);
				} else return;
			}
			if (table.size > MAX_RECEIVER_TABLES) return;
		}
		const result = { selector, sources, table: [...table] };
		cache.set(selector, result);
		return result;
	}
	return (access, key, receiver = access.expression) => {
		const selector = parameterOf(access, receiver, facts);
		const param = selector && plan(selector);
		// A closure may still have a closed set of inputs. Let the caller
		// select by actual class ID when no selector fits its signature.
		if (!param || param.table.length < 2 || !canRelay(selector.parent)) return;
		const arms = param.table.map(members => typeof key === 'function' ? key(members) : members.get(key));
		if (arms.every(Boolean) && new Set(arms).size > 1)
			return { ...param, arms, key };
	};
}

// Partition complete tables by just the methods and accessors observed at
// this selector. Order low-cardinality columns first. Alternating inherited
// targets then become adjacent ranges, even with many distinct overrides
// of another method. Actual receiver objects always retain their identity.
function orderRows(rows, keys) {
	const columns = [];
	for (const key of keys) {
		const ids = new Map();
		const order = rows.map(row => {
			const member = typeof key === 'function' ? key(row) : row.get(key);
			if (!ids.has(member)) ids.set(member, ids.size);
			return ids.get(member);
		});
		columns.push({ order, count: ids.size });
	}
	columns.sort((a, b) => a.count - b.count);
	function compare(a, b) {
		for (const { order } of columns) if (order[a] !== order[b]) return order[a] - order[b];
		return 0;
	}
	const ordinal = new Map();
	let count = 0, previous;
	for (const pos of [...rows.keys()].sort(compare)) {
		if (previous === undefined || compare(previous, pos)) count++;
		ordinal.set(rows[pos], count - 1);
		previous = pos;
	}
	return { count, ordinal };
}

// A complete binary tree costs a constant, comparison and branch for
// each split. Only the last run of a target emits its call. Bound the
// generated work across all sites of this family, after coalescing.
function cost(arms, slot) {
	const targets = arms.map(arm => arm[slot]);
	if (!targets.every(Boolean)) return 0;
	let edges = 0;
	for (let i = 1; i < targets.length; i++) if (targets[i] !== targets[i - 1]) edges++;
	return 4 * edges + new Set(targets).size;
}

// At most 8 KiB of 8-byte branch/call instructions per dispatch family.
const MAX_DISPATCH_INSTRUCTIONS = 1024;
const dispatchCost = arms => cost(arms, 'method') + cost(arms, 'get') + cost(arms, 'set');

// Class-ID trees use the existing prototype tags and bypass selector
// installation. The sorted IDs identify the same concrete family across
// factories and aliases, even if the sites call different virtual slots.
export function reserveClassDispatch(budgets, choice) {
	if (!choice.thresholds) return true;
	const family = choice.thresholds.join(',');
	const next = (budgets.get(family) ?? 0) + dispatchCost(choice.arms);
	if (next > MAX_DISPATCH_INSTRUCTIONS) return false;
	budgets.set(family, next);
	return true;
}

function installFamily(compiler, family, encodings) {
	const rows = [...new Set(family.flatMap(plan => plan.table))];
	if (rows.length > MAX_RECEIVER_TABLES) return false;
	const sites = family.flatMap(plan => plan.sites);
	const { count, ordinal } = orderRows(rows, new Set(sites.map(site => site.key)));
	const encode = row => count === 2 ? ordinal.get(row) === 0 : ordinal.get(row);
	let instructions = 0;
	for (const site of sites) {
		const arms = Array(count);
		for (const [i, row] of site.table.entries()) arms[ordinal.get(row)] = site.arms[i];
		// A relay may supply a strict subset of the component. Extend the
		// neighboring run across impossible ordinals without adding a target.
		let prior = arms.find(Boolean);
		for (let i = 0; i < count; i++) {
			arms[i] ??= prior;
			prior = arms[i];
		}
		instructions += dispatchCost(arms);
		if (typeof site.key === 'function')
			instructions += 1 + 8 * arms.filter((arm, i) => arm.match && !arms[i - 1]?.match).length;
		if (instructions > MAX_DISPATCH_INSTRUCTIONS) return false;
		site.arms = arms;
	}
	for (const { sources } of family) if (sources) {
		for (const source of sources.values()) if (source.arms) {
			const maps = encodings.get(source.selector) ?? new Map();
			const values = source.arms.map(encode), key = values.join(',');
			if (!maps.has(key)) {
				if (maps.size >= 4) return false;
				maps.set(key, { selector: source.selector, values });
				encodings.set(source.selector, maps);
			}
			source.encoded = maps.get(key);
		}
	}
	for (const { selector, sources, table, stores, sites, required } of family) {
		if (sources) {
			const tag = new Map();
			for (const [call, source] of sources)
				tag.set(call, source.relay ? { relay: source.relay.selector } :
					source.encoded ?? encode(source.members));
			for (const site of sites) site.tag = tag;
			if (required) compiler.receiverRelays.set(selector, tag);
		} else if (stores) {
			const next = new Map();
			for (const [node, id] of stores)
				next.set(node, encode(table[typeof id === 'boolean' ? (id ? 0 : 1) : id]));
			for (const site of sites) site.stores = next;
			if (required) compiler.receiverRelays.set(selector, next);
		} else {
			const values = table.map(encode);
			for (const site of sites) site.values = values;
		}
	}
	return true;
}

// Join connected parameters before numbering. A selector travels through
// the chain in one scalar register, even when intermediate functions call
// different methods, or another caller contributes additional alternatives.
export function prepareReceiverTables(compiler) {
	const plans = new Map(), encodings = new Map();
	function register(choice) {
		if (plans.has(choice.selector)) return plans.get(choice.selector);
		const plan = { ...choice, sites: [], links: [] };
		plans.set(choice.selector, plan);
		for (const { relay } of choice.sources?.values() ?? []) {
			if (!relay) continue;
			const source = register(relay);
			source.required = true;
			plan.links.push(source);
			source.links.push(plan);
		}
		return plan;
	}
	for (const choice of compiler.methodChoices?.values() ?? [])
		if (!choice.thresholds) register(choice).sites.push(choice);
	for (const { choice } of compiler.classGuards?.values() ?? [])
		if (choice) register(choice).sites.push(choice);
	for (const { choice } of compiler.methodForwarders?.values() ?? []) if (choice) register(choice).sites.push(choice);
	compiler.receiverRelays = new Map();
	for (const plan of plans.values()) {
		if (plan.used) continue;
		const family = [plan];
		plan.used = true;
		for (const current of family) for (const other of current.links) {
			if (other.used) continue;
			other.used = true;
			family.push(other);
		}
		if (!installFamily(compiler, family, encodings))
			for (const { sites } of family) for (const site of sites) site.disabled = true;
	}
	// A successful closed relay always carries its own selector. Only
	// other mixed receivers need storage in the shared class prototype.
	for (const guard of compiler.classGuards?.values() ?? []) {
		const choice = guard.choice;
		if (choice?.tag && !choice.disabled) continue;
		for (const row of guard.rows ?? []) row.record.classTag = row.id;
	}
	for (const plan of compiler.methodChoices?.values() ?? [])
		for (const row of plan.rows ?? []) row.record.classTag = row.id;
}
