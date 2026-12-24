// SilicTS whole-program argument layout proofs. Project license not selected.
import ts from 'typescript';
import { memberOperands } from './scalar-dispatch.mjs';
import { planFieldDispatch } from './field-dispatch.mjs';
import { factoryExits } from './direct-methods.mjs';

const K = ts.SyntaxKind;
const owner = node => ts.findAncestor(node, part => ts.isFunctionLike(part) || ts.isClassLike(part));
const assignment = node => ts.isBinaryExpression(node) && node.operatorToken.kind === K.EqualsToken &&
	ts.isExpressionStatement(node.parent);
const NUMBER = 11, BOOL = 12;

// Build the alias component in both directions. A formal unifies *all* its
// incoming edges. A returned alias links the callee to *every* use of its
// result. No type assertion or structural annotation can introduce a layout.
export function argumentLayouts(compiler, state) {
	const { checker, graph } = compiler;
	const { uses, fields, managedFields, sealed, constructors, closed, localRecords, projections,
		binding, inner, outer, keyOf, shape, scalar, kindOf, chainRead, asserted } = state;
	const calls = new Map(), visited = new Set(), scalarArgs = new Map();
	// The result of an async function is a Promise. Its parameters have the
	// same private inputs as those of any other function.
	const suspends = fn => fn.modifiers?.some(m => m.kind === K.AsyncKeyword);

	function direct(fn) {
		if (calls.has(fn)) return calls.get(fn);
		calls.set(fn, undefined);
		if (!fn || !ts.isFunctionDeclaration(fn) || !fn.name || !ts.isSourceFile(fn.parent) ||
			!graph.functions.has(fn) || !fn.body || fn.modifiers?.some(m => m.kind !== K.AsyncKeyword) || fn.asteriskToken ||
			fn.typeParameters || compiler.asyncLanguage.namedValues.has(fn) ||
			fn.parameters.some(p => !ts.isIdentifier(p.name) || p.name.text === 'this' ||
				p.questionToken || p.initializer || p.dotDotDotToken)) return;
		const symbol = compiler.resolveSymbol(fn.name), refs = uses.get(symbol);
		if (!refs?.length || symbol.declarations?.length !== 1) return;
		const edges = [];
		for (const id of refs) {
			const call = id.parent;
			if (!ts.isCallExpression(call) || call.expression !== id || chainRead(call) ||
				call.typeArguments || call.arguments.some(ts.isSpreadElement) ||
				call.arguments.length !== fn.parameters.length || graph.functionDeclaration(id) !== fn ||
				compiler.methodForwarders?.has(call)) return;
			edges.push(call);
		}
		calls.set(fn, edges);
		return edges;
	}

	// Verify the scalar sources of stores, including values supplied to a
	// private helper. Enter a pessimistic fact before following recursive edges.
	function producer(expr, depth = 0, ownReads) {
		if (depth > 64) return 0;
		const node = inner(expr), known = scalar(node);
		if (known || state.machineSlots) return known;
		if (ownReads?.has(node)) return ownReads.get(node);
		if (ts.isBinaryExpression(node) && [K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken,
			K.PercentToken, K.AmpersandToken, K.BarToken, K.CaretToken].includes(node.operatorToken.kind)) {
			const kind = producer(node.left, depth + 1, ownReads);
			if (kind && kind !== BOOL && producer(node.right, depth + 1, ownReads) === kind &&
				kindOf(checker.getTypeAtLocation(node)) === kind) return kind;
		}
		if (!ts.isIdentifier(node)) return 0;
		const symbol = compiler.resolveSymbol(node), p = symbol?.valueDeclaration;
		if (!p || !ts.isParameter(p) || symbol.declarations?.length !== 1) return 0;
		if (scalarArgs.has(p)) return scalarArgs.get(p);
		scalarArgs.set(p, 0);
		const edges = direct(p.parent), kind = kindOf(checker.getTypeAtLocation(p.name));
		if (!edges || !kind || uses.get(symbol)?.some(id =>
			ts.isAssignmentTarget(outer(id)) || asserted(outer(id).parent))) return 0;
		const index = p.parent.parameters.indexOf(p);
		if (!edges.every(call => producer(call.arguments[index], depth + 1) === kind)) return 0;
		scalarArgs.set(p, kind);
		return kind;
	}

	const constructor = state.constructorFor?.(producer);
	const formalSites = new Map(), allocations = new Map(), caches = new Map(), fieldMethods = new Map();
	const deferred = [], memberUses = new Map();
	function prove(first, localGuard = false) {
		const queue = new Set([first]), origins = new Map(), reads = [], edges = [], stores = [];
		let identity = false, observesPrototype = false, closedTests = true;
		function source(input) {
			const node = inner(input);
			if (ts.isConditionalExpression(node)) return source(node.whenTrue) && source(node.whenFalse);
			if (ts.isIdentifier(node)) {
				const decl = compiler.resolveSymbol(node)?.valueDeclaration;
				if (!decl || !(binding(decl) || ts.isParameter(decl))) return false;
				queue.add(decl);
				return true;
			}
			if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
				const decl = graph.functionDeclaration(node.expression);
				if (!direct(decl)?.includes(node) || suspends(decl)) return false;
				queue.add(decl);
				return true;
			}
			if (state.machineSlots) {
				const own = shape(node);
				if (!own) return false;
				origins.set(node, own);
				return true;
			}
			if (state.machineGroup) {
				// Keep the prototype and the machine constructor's actual widths.
				// No structural type, assertion or opaque origin is admissible.
				if (!ts.isNewExpression(node) || !constructors.has(node)) return false;
				origins.set(node, new Map(constructors.get(node)));
				return true;
			}
			if (ts.isNewExpression(node) && !constructors.has(node)) {
				const plan = constructor(node);
				if (!plan) return false;
				constructors.set(node, plan.fields);
				state.inputs.set(node, plan.inputs);
			}
			const own = shape(node);
			if (!own) return false;
			if (ts.isObjectLiteralExpression(node)) {
				for (const field of node.properties) {
					const value = ts.isPropertyAssignment(field) ? field.initializer : field.name;
					if (!own.get(field.name.text)) own.set(field.name.text, producer(value));
				}
			}
			if (constructors.has(node)) {
				for (const [i, [key, kind]] of constructors.get(node).entries())
					if (!own.get(key) && producer(state.inputs.get(node)[i]) === kind) own.set(key, kind);
			}
			origins.set(node, own);
			return true;
		}
		function consume(raw, decl) {
			const target = outer(raw), use = target.parent;
			if (binding(use) && use.initializer === target) {
				queue.add(use);
				return true;
			}
			if (assignment(use)) {
				if (use.left === target) return source(use.right);
				if (use.right === target && ts.isIdentifier(use.left)) return source(use.left);
			}
			if (ts.isConditionalExpression(use) && use.condition !== target)
				return source(use) && consume(use, undefined);
			if (ts.isBinaryExpression(use) &&
				[K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.InstanceOfKeyword].includes(use.operatorToken.kind)) {
				identity = true;
				if (use.operatorToken.kind === K.InstanceOfKeyword && compiler.classGuards?.get(use)?.value === undefined) {
					observesPrototype = true;
					if (use.left !== target || !compiler.classGuards?.has(use)) closedTests = false;
				}
				return true;
			}
			if (ts.isReturnStatement(use)) {
				const fn = owner(use);
				const all = direct(fn);
				if (!all || suspends(fn)) return false;
				// A private result discarded at every edge cannot escape, even
				// if the callee's normal exits pass through a finally block.
				if (state.machineGroup && all.every(call => ts.isExpressionStatement(call.parent))) return true;
				queue.add(fn);
				return true;
			}
			if (ts.isCallExpression(use) && ts.isIdentifier(use.expression)) {
				const fn = graph.functionDeclaration(use.expression), i = use.arguments.indexOf(target);
				if (i < 0) return false;
				if (!direct(fn)?.includes(use)) return state.machineGroup?.callback(use, target, direct, reads) ?? false;
				const param = fn.parameters[i];
				queue.add(param);
				edges.push({ decl, param, target, call: use });
				return true;
			}
			if (ts.isExpressionStatement(use) && ts.isCallExpression(target)) return true;
			const key = keyOf(use);
			if (!key || use.expression !== target || chainRead(use)) return false;
			if (state.machineGroup) {
				reads.push({ use });
				return true;
			}
			const access = outer(use), context = access.parent;
			const method = state.methodSites.get(use);
			const selector = compiler.methodChoices?.get(use);
			const choice = selector?.byId ?? selector;
			if (state.machineSlots) {
				// Reuse only already proven exact-width member projections.
				// They retain the original AST and its numeric conversions.
				const site = ts.isCallExpression(context) && context.expression === access ? context : use;
				const projection = projections.get(site);
				// A copy of a parameter cannot receive a write on behalf
				// of a retained or caller-owned object.
				if (projection?.store) return false;
				if (!choice?.thresholds && projection?.receiver === target && access === use && decl && ts.isIdentifier(target)) {
					const keys = [...projection.reads.values()].map(({ key, kind }) => [key, kind]);
					const args = ts.isCallExpression(site) ? site.arguments : [];
					reads.push({ decl, use, member: projection.decl, site, kind: scalar(site),
						computed: { keys, args, site, projected: true } });
					return true;
				}
			}
			if ((method || choice?.thresholds) && access === use && decl && ts.isIdentifier(use.expression)) {
				const setter = ts.isAssignmentTarget(access);
				if (setter && (!assignment(context) || context.left !== access)) return false;
				const call = ts.isCallExpression(context) && context.expression === access;
				if (call && (ts.isOptionalChain(context) || context.typeArguments)) return false;
				const part = setter ? 'set' : call ? 'method' : 'get';
				const bodies = (choice?.thresholds ? choice.arms : [method]).map(slot => slot[part]);
				if (bodies.some(body => !body || (memberUses.get(body) ?? 0) >= 2)) return false;
				reads.push({ decl, use, member: bodies[0], setter, part, bodies, thresholds: choice?.thresholds,
					selector: selector?.byId && selector, site: call ? context : use });
				return true;
			}
			if (state.machineSlots) {
				if (method || choice) return false;
				const kind = kindOf(checker.getTypeAtLocation(use), use) || 13;
				if (!state.machineSlots.checkField(use, key, kind)) return false;
				reads.push({ decl, use, key, kind, write: ts.isAssignmentTarget(access) });
				return true;
			}
			if (asserted(context) || ts.isDeleteExpression(context) ||
				ts.isCallExpression(context) && context.expression === access ||
				ts.isTaggedTemplateExpression(context) && context.tag === access) return false;
			const type = checker.getTypeAtLocation(target), prop = checker.getPropertyOfType(type, key);
			if (!prop || prop.flags & ts.SymbolFlags.Optional || type.isUnion() ||
				!compiler.libraryLanguage.object(type) || compiler.libraryLanguage.array(type)) return false;
			const actual = checker.getTypeOfSymbolAtLocation(prop, prop.valueDeclaration ?? use);
			const kind = kindOf(actual), write = ts.isAssignmentTarget(access);
			// A traced field can hold a new owner. Require a simple assignment
			// to a proven own data property. Never infer scalar bits from it.
			const managed = !kind && !!(actual.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Object));
			if (write) {
				const store = assignment(context) && context.left === access;
				if (!kind) {
					if (!managed || !store) return false;
				} else if (!state.stableWrite(access, kind)) {
					if (!store) return false;
					stores.push({ value: context.right, kind });
				}
			}
			reads.push({ decl, use, key, kind, write, managed });
			return true;
		}

		for (const decl of queue) {
			if (ts.isFunctionDeclaration(decl)) {
				visited.add(decl);
				// A normal exit must return an actual source. Include returns from
				// handlers and finally as well, excluding nested declarations.
				if (!ts.isReturnStatement(decl.body.statements.at(-1) ?? decl) && !factoryExits(decl.body)) return;
				let valid = true;
				function scan(node) {
					if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
					if (ts.isReturnStatement(node)) {
						if (!node.expression || !source(node.expression)) valid = false;
					} else ts.forEachChild(node, scan);
				}
				scan(decl.body);
				if (!valid || !direct(decl).every(call => consume(call, decl))) return;
				continue;
			}
			const symbol = compiler.resolveSymbol(decl.name);
			if (symbol?.declarations?.length !== 1 || compiler.asyncLanguage.captured.has(symbol)) return;
			visited.add(decl);
			if (ts.isParameter(decl)) {
				const all = direct(decl.parent);
				if (!all || !all.every(call => source(call.arguments[decl.parent.parameters.indexOf(decl)]))) return;
			} else if (!binding(decl) || !decl.initializer || !ts.isVariableStatement(decl.parent.parent) ||
				decl.parent.parent.modifiers?.length || !source(decl.initializer)) return;
			for (const id of uses.get(symbol) ?? []) {
				if (id.pos < decl.end || owner(id) !== owner(decl) || !consume(id, decl)) return;
			}
		}
		if (!origins.size || !reads.length && !(observesPrototype && closedTests)) return;
		if (state.machineGroup) return state.machineGroup.publish(origins, reads);
		// Field order may differ across allocations. Each receiver carries
		// its own offsets. Only share the proven key and physical kind.
		const members = reads.filter(r => r.member);
		// Local class tests have no argument edge to start from. Keep every
		// owner and every binding in this path. No method, helper, or slot
		// projection can reuse a snapshot across a receiver reassignment.
		if (localGuard && (!observesPrototype || !closedTests || members.length ||
			[...queue].some(decl => !binding(decl)) ||
			[...origins.keys()].some(node => !ts.isNewExpression(node)))) return;
		const dispatch = members.some(r => r.thresholds) || members.length && observesPrototype;
		const inputs = new Map(reads.filter(r => !r.member && !r.write && r.kind).map(r => [r.use, r.kind]));
		// Prove getter results before inspecting a setter's RHS. This is a
		// compile-time dependency order only. Emission keeps the source order.
		for (const r of members.slice().sort((a, b) => Number(a.setter) - Number(b.setter))) {
			if (r.computed?.projected) {
				if (!r.kind || dispatch || members.some(m => !m.computed?.projected) || r.computed.keys.some(([key, kind]) =>
					[...origins.values()].some(own => own.get(key) !== kind))) return;
				continue;
			}
			const plans = new Map();
			for (const body of new Set(r.bodies)) {
				const plan = memberOperands(compiler, r.site, body, origins, value => producer(value, 0, inputs), kindOf);
				if (!plan) return;
				plans.set(body, plan);
			}
			r.computed = plans.get(r.member);
			r.kind = r.computed.kind;
			r.arms = r.bodies.map(body => plans.get(body));
			if (r.arms.some(plan => plan.store)) r.write = true;
			if (!r.write) inputs.set(r.site, r.kind);
		}
		const expand = dispatch || members.some(r => r.write);
		if (expand && (!closedTests || members.some(r => !direct(owner(r.use))) ||
			!planFieldDispatch(members))) return;
		const scalars = reads.filter(r => r.kind && !r.member);
		for (const { key, kind, member } of reads) {
			if (member) continue;
			for (const own of origins.values()) if (own.get(key) !== kind) return;
		}
		// A scalar store can depend on another field of this alias group.
		// Check all initial layouts and every store before publishing any
		// offsets. A property of an unrelated receiver is never evidence.
		if (stores.length) {
			const ownReads = new Map(scalars.filter(r => !r.write).map(r => [r.use, r.kind]));
			if (stores.some(s => producer(s.value, 0, ownReads) !== s.kind)) return;
		}
		if (state.machineSlots && !state.machineSlots.publish(origins)) return;
		for (const { use, key, kind } of scalars) fields.set(use, { key, kind });
		// A bounded dispatch still reads the real owner, including on mixed
		// layouts. Only the snapshot ABI below requires scalar-only layouts.
		if (state.machineSlots && !expand && [...origins.values()].some(own => [...own.values()].includes(13))) {
			// Every actual origin supplies the same key and slot kind. The
			// traced references stay rooted in the original receiver through
			// calls and mutation; do not snapshot them into a scalar ABI.
			if (observesPrototype && closedTests && !members.length) state.markBranded(origins.keys(), origins);
			else if (!observesPrototype && !members.length)
				for (const node of origins.keys()) if (constructors.has(node)) closed.add(node);
			return;
		}
		for (const { use, key, managed } of reads) if (managed) managedFields.set(use, { key, origins });
		// A single proven scalar still benefits from an offset when this
		// mixed object crosses a private call and the callee reads it.
		if (scalars.length && reads.some(r => r.managed)) {
			for (const node of origins.keys()) if (ts.isObjectLiteralExpression(node)) state.sharedRecords.add(node);
		}
		const markClassLayouts = () => state.markBranded(origins.keys(), origins);
		if (expand) {
			// Every target is a scalar formula with at most one final own-field
			// write. Never pass a snapshot in place of a mutable receiver.
			if (dispatch) {
				if (!markClassLayouts()) return;
			} else for (const [node, own] of origins) {
				if (constructors.has(node)) closed.add(node);
				if ([...own.values()].every(kind => kind && kind !== 13)) sealed.add(node);
			}
			for (const { site, bodies, selector, plan } of members) {
				for (const body of new Set(bodies)) memberUses.set(body, (memberUses.get(body) ?? 0) + 1);
				if (selector && plan.splits) {
					selector.fieldDispatch = true;
					for (const row of selector.byId.rows) row.record.classTag = row.id;
				}
				fieldMethods.set(site, plan);
			}
			return;
		}
		function finalize() {
			// Equality requires the allocation and a stable identity, but only
			// open class tests need a prototype. A numeric class test can
			// read from a descriptor even when the body also traces references.
			if (observesPrototype && closedTests) markClassLayouts();
			if (!observesPrototype) for (const [literal, own] of origins) {
				if (constructors.has(literal)) closed.add(literal);
				if ([...own.values()].every(Boolean)) sealed.add(literal);
			}
			if (identity || reads.some(r => !r.kind)) return;
			for (const [node, own] of origins) localPlan(node, own, reads, edges);
		}
		if (members.length) {
			for (const r of members) memberUses.set(r.member, (memberUses.get(r.member) ?? 0) + 1);
			deferred.push({ members, finalize });
		} else finalize();
		if (localGuard) return;
		for (const decl of queue) {
			if (!ts.isParameter(decl)) continue;
			const group = aliasGroup(decl, reads, edges);
			if (group && (group.sites.length || group.localEdges.length) &&
				group.sites.every(r => r.kind && !r.write)) formalSites.set(decl, group);
		}
		if (!members.length) {
			const cache = ownerCache(queue, origins, reads, edges, direct, inner);
			if (cache) caches.set(cache.param, cache);
		}
	}

	// Every occurrence must be a direct read, a checked edge or the one
	// initializer of a stable alias. This excludes rebinding, identity tests
	// and returns without needing to assume anything about annotations.
	function aliasGroup(root, reads, edges) {
		const locals = [root];
		let count = 0;
		for (const d of locals) {
			for (const id of uses.get(compiler.resolveSymbol(d.name)) ?? []) {
				const target = outer(id), alias = target.parent;
				if (ts.isAssignmentTarget(target)) return;
				count++;
				if (binding(alias) && alias.initializer === target) {
					if (!ts.isBlock(alias.parent.parent.parent) || locals.includes(alias)) return;
					locals.push(alias);
				}
			}
		}
		const localEdges = edges.filter(e => locals.includes(e.decl));
		const sites = reads.filter(r => locals.includes(r.decl));
		if (count === sites.length + localEdges.length + locals.length - 1 &&
			sites.every(r => ts.isIdentifier(r.use.expression))) return { locals, localEdges, sites };
	}

	function localPlan(node, own, reads, edges) {
		if (!sealed.has(node) || own.size > 8) return;
		const root = outer(node).parent;
		if (!binding(root) || root.initializer !== outer(node) || localRecords.has(root) ||
			!ts.isBlock(root.parent.parent.parent) || !owner(root)) return;
		const fn = owner(root);
		if (fn.asteriskToken || ts.findAncestor(root, ts.isTryStatement)) return;
		const group = aliasGroup(root, reads, edges);
		if (!group?.localEdges.length || group.sites.some(s => s.member) || group.locals.some(d => uses.get(compiler.resolveSymbol(d.name))?.some(id =>
			ts.findAncestor(id, ts.isTryStatement)))) return;
		const { locals, localEdges, sites } = group;
		allocations.set(root, { node, keys: [...own.keys()], aliases: locals.filter(d => d !== root),
			sites: sites.map(({ use, key, kind }) => [use, { key, kind }]), localEdges });
	}

	for (const fn of graph.functions) {
		if (!direct(fn)) continue;
		for (const p of fn.parameters) {
			if (visited.has(p)) continue;
			const type = checker.getTypeAtLocation(p.name);
			if (!type.isUnion() && compiler.libraryLanguage.object(type) && !compiler.libraryLanguage.array(type)) prove(p);
		}
		// A factory may have only scalar inputs. Start from the result
		// as well so every producer and every receiving caller is checked.
		if (!visited.has(fn) && !suspends(fn)) {
			const sig = checker.getSignatureFromDeclaration(fn);
			const type = sig && checker.getReturnTypeOfSignature(sig);
			if (type && !type.isUnion() && compiler.libraryLanguage.object(type) && !compiler.libraryLanguage.array(type)) prove(fn);
		}
	}
	if (state.machineGroup) return;
	if (state.machineSlots) for (const [test, guard] of compiler.classGuards ?? []) {
		const receiver = inner(test.left);
		if (guard.value !== undefined || !ts.isIdentifier(receiver)) continue;
		const decl = compiler.resolveSymbol(receiver)?.valueDeclaration;
		if (decl && binding(decl) && owner(decl) && !visited.has(decl) && !localRecords.has(decl))
			prove(decl, true);
	}
	const signatures = new Map(), checked = new Set();
	// Visit callees first. Recursive and partially known groups keep their
	// reference ABI. A relay passes the same scalar slots to every consumer.
	function planFor(fn, depth = 0) {
		if (checked.has(fn)) return signatures.get(fn);
		if (depth > 32) return;
		checked.add(fn);
		const signature = scalarSignature(compiler, fn, formalSites, kindOf, child => planFor(child, depth + 1));
		if (signature) signatures.set(fn, signature);
		return signature;
	}
	for (const p of formalSites.keys()) planFor(p.parent);
	// A prototype stays live unless every member use really becomes
	// scalar code. In particular, rejecting a relay must retain its methods.
	for (const { members, finalize } of deferred) {
		if (members.every(r => signatures.get(owner(r.use))?.members.has(r.site))) finalize();
	}
	for (const [root, plan] of allocations) {
		if (plan.localEdges.every(({ call, param }) => projections.has(call) || signatures.has(param.parent))) {
			const projected = plan.localEdges.map(({ call, target }) => [projections.has(call) ? call : target]);
			localRecords.set(root, { ...plan, projected });
		}
	}
	return { signatures, caches, fieldMethods, privateScalar: (value, ownReads) => producer(value, 0, ownReads) };
}

// A parameter supplied exclusively by fresh allocations owns that concrete
// instance for this activation. Every reachable alias must come from it. Keep
// hot fields in registers across loop backedges and catches. Write through to
// the original object before updating the slot, so non-inlined callees still
// see the new value and an exception cannot publish a speculative assignment.
function ownerCache(queue, origins, reads, edges, direct, inner) {
	if (reads.some(r => !r.kind || !r.decl || !ts.isIdentifier(r.use.expression))) return;
	const hot = node => !!ts.findAncestor(node, ts.isIterationStatement);
	for (const param of queue) {
		if (!ts.isParameter(param)) continue;
		const fn = param.parent, incoming = direct(fn);
		// A recursive invocation may return a *different* instance from
		// the same syntactic source. Never merge separate activations.
		if (queue.has(fn) || incoming.length !== origins.size ||
			!incoming.every(call => origins.has(inner(call.arguments[fn.parameters.indexOf(param)])))) continue;
		if (reads.some(r => r.write && owner(r.use) !== fn)) return;
		const keys = new Set();
		for (const r of reads) if (owner(r.use) === fn && hot(r.use)) keys.add(r.key);
		const forwarded = new Set();
		for (const edge of edges) {
			if (!edge.decl || owner(edge.call) !== fn || !hot(edge.call) || !ts.isIdentifier(edge.target)) continue;
			// Only a guard actually inlined here can consume the cached slot.
			const body = edge.param.parent.body.statements;
			if (body.length !== 2 || !ts.isIfStatement(body[0]) || !ts.isReturnStatement(body[1])) continue;
			for (const r of reads) if (r.decl === edge.param && !r.write && r.use.parent === body[0].expression) {
				keys.add(r.key);
				forwarded.add(edge.target);
			}
		}
		if (!keys.size || keys.size > 8) return;
		const sites = reads.filter(r => keys.has(r.key) && owner(r.use) === fn);
		return { param, layout: [...origins.values()][0], keys, sites, forwarded };
	}
}

// Flatten only private computations with no opaque calls, captures or writes. The
// original parameters retain their positions. Extra fields go at the end,
// so the existing type and stack planners can use the actual call arity.
function scalarSignature(compiler, fn, formalSites, kindOf, childPlan) {
	const aliases = new Set(), forwarded = new Map(), calls = new Set(), members = new Map();
	const params = new Map(), access = new Set(), locals = new Set();
	let arity = fn.parameters.length;
	for (const [index, p] of fn.parameters.entries()) {
		const group = formalSites.get(p);
		if (!group) {
			if (!kindOf(compiler.checker.getTypeAtLocation(p.name), p.name)) return;
			locals.add(compiler.resolveSymbol(p.name));
			continue;
		}
		for (const alias of group.locals.slice(1)) aliases.add(alias);
		const byKey = new Map();
		function field(key, kind) {
			if (!byKey.has(key)) byKey.set(key, { key, kind, index: byKey.size ? arity++ : index, sites: [] });
			return byKey.get(key);
		}
		for (const { use, key, kind, computed } of group.sites) {
			if (computed) {
				const operands = computed.keys.map(([name, type]) => field(name, type));
				members.set(computed.site, { computed, operands });
				if (computed.projected) forwarded.set(computed.site, index);
			} else {
				field(key, kind).sites.push(use);
				access.add(use);
			}
		}
		for (const { param, target, call } of group.localEdges) {
			const child = childPlan(param.parent);
			const slots = child?.params.get(param.parent.parameters.indexOf(param));
			if (!slots) return;
			for (const { key, kind } of slots) field(key, kind);
			access.add(target);
			calls.add(call);
			forwarded.set(target, index);
		}
		params.set(index, [...byKey.values()]);
	}
	if (!params.size || arity > 8) return;
	function pure(node) {
		if (access.has(node) || ts.isNumericLiteral(node) || node.kind === K.TrueKeyword || node.kind === K.FalseKeyword)
			return true;
		if (ts.isIdentifier(node)) return locals.has(compiler.resolveSymbol(node));
		if (members.has(node)) return members.get(node).computed.args.every(pure);
		if (calls.has(node)) return node.arguments.every(pure);
		if (ts.isParenthesizedExpression(node)) return pure(node.expression);
		if (ts.isPrefixUnaryExpression(node) && [K.MinusToken, K.PlusToken, K.ExclamationToken, K.TildeToken].includes(node.operator))
			return pure(node.operand);
		if (ts.isBinaryExpression(node) && !ts.isAssignmentExpression(node, false))
			return pure(node.left) && pure(node.right);
		if (ts.isConditionalExpression(node)) return pure(node.condition) && pure(node.whenTrue) && pure(node.whenFalse);
		return false;
	}
	// A field snapshot remains valid on either arm of a pure guard. Prove
	// every exit, without evaluating an untaken expression or moving work
	// out of its branch. Bindings use TS symbols, including shadowed names.
	const fallsThrough = 1, returns = 2;
	function flow(statement) {
		if (ts.isBlock(statement)) {
			let state = fallsThrough;
			for (const child of statement.statements) {
				if (state !== fallsThrough) return;
				state = flow(child);
			}
			return state;
		}
		if (ts.isIfStatement(statement)) {
			if (!pure(statement.expression)) return;
			const yes = flow(statement.thenStatement);
			const no = statement.elseStatement ? flow(statement.elseStatement) : fallsThrough;
			if (yes && no) return yes === returns && no === returns ? returns : fallsThrough;
			return;
		}
		if (ts.isReturnStatement(statement)) return statement.expression && pure(statement.expression) ? returns : undefined;
		if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) return;
		for (const d of statement.declarationList.declarations) {
			if (aliases.has(d)) continue;
			if (!ts.isIdentifier(d.name) || !d.initializer || !pure(d.initializer)) return;
			locals.add(compiler.resolveSymbol(d.name));
		}
		return fallsThrough;
	}
	if (flow(fn.body) === returns) return { params, arity, aliases, forwarded, members };
}
