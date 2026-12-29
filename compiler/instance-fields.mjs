// SilicTS direct fields of class instances across the program. Project license not selected.
import ts from 'typescript';
import { patternSlots } from './container-flow.mjs';
import { runsConstructor } from './crowded-records.mjs';
import { declaredClassMembers } from './direct-methods.mjs';

const K = ts.SyntaxKind;

/**
 * Give the instances of a class direct fields wherever the program keeps
 * them: in variables, lists, records, other instances or results.
 *
 * One site of the container flow holds every value that can meet there. All
 * of them have to come from constructions with a known order of fields. Either
 * no constructor body runs, or it runs on an object that has all fields.
 * Every store has to keep the kind of its field, and a
 * method can only run as a call on an instance. `this` in a method is then an
 * instance of its class or of a subclass. The same holds for a variable with a
 * class type that is never assigned: classes are nominal and only `instanceof`
 * narrows one. An assertion, an element that can change after its test and a
 * value from a script do not prove a class. The type can also hide another
 * class behind the shown one, so such a class counts as well.
 */
export function instanceFields(compiler, sites, state) {
	const { checker } = compiler, { classes, planFor, checkField, checkSlot, fields, slots, constructors, inputs, methodSites, erased, unrun, runs, starts, running, discarded, reserve, keyOf, outer, unwrap, uses } = state;
	const scripts = compiler.graph.files.some(file => file.flags & ts.NodeFlags.JavaScriptFile);
	const families = new Map();
	// The class of a declaration with its base classes, or undefined.
	function family(decl) {
		if (families.has(decl)) return families.get(decl);
		families.set(decl, undefined);
		const record = decl && ts.isClassDeclaration(decl) && classes.records.get(decl);
		if (!record?.plain || erased.has(decl)) return;
		const base = record.base && family(compiler.resolveSymbol(record.base)?.valueDeclaration);
		if (record.base && !base) return;
		const info = declaredClassMembers(decl, base?.info);
		if (!info) return;
		const result = { decl, info, chain: new Set([decl, ...base?.chain ?? []]) };
		families.set(decl, result);
		return result;
	}

	// The class of every value that this receiver can have, or undefined.
	function provenClass(receiver, inside, at) {
		if (inside) return at;
		while (ts.isParenthesizedExpression(receiver)) receiver = receiver.expression;
		if (scripts || !ts.isIdentifier(receiver)) return;
		const symbol = compiler.resolveSymbol(receiver), decl = symbol?.valueDeclaration;
		if (!decl || !ts.isVariableDeclaration(decl) && !ts.isParameter(decl) ||
			(uses.get(symbol) ?? []).some(use => ts.isAssignmentTarget(outer(use)))) return;
		return classOf(receiver);
	}
	function classOf(receiver) {
		const decl = checker.getNonNullableType(checker.getTypeAtLocation(receiver)).getSymbol()?.valueDeclaration;
		return decl && ts.isClassLike(decl) ? decl : undefined;
	}

	/** Whether TypeScript never shows a function as an instance of the class. A function has these members only. */
	const excludesFunctions = decl => checker.getPropertiesOfType(checker.getTypeAtLocation(decl)).some(({ name }) =>
		!['apply', 'bind', 'call', 'length', 'name', 'prototype', 'toString'].includes(name));

	function prove(site) {
		if (!site.instances || site.open || site.hasOthers || site.records || site.literals || site.results || site.typed) return;
		const plans = new Map(), shapes = new Map(), nodes = new Map(), begun = new Map(), bodies = new Map();
		for (const node of new Set(site.instances)) {
			const own = ts.isIdentifier(node.expression) && family(compiler.resolveSymbol(node.expression)?.valueDeclaration);
			if (!own) return;
			nodes.set(own, [...nodes.get(own) ?? [], node]);
		}
		for (const [own, list] of nodes) {
			const known = list.map(node => planFor(node, false, false, true));
			// All objects of a class have one layout.
			let { fields } = known.find(plan => plan) ?? {};
			if (!known.every(plan => plan && same(plan.fields, fields))) {
				const run = runPlan(own, list);
				if (!run || site.visible && showsLate(run)) return;
				fields = run.fields.map(({ key, kind }) => [key, kind]);
				for (const [i, node] of list.entries()) if (!known[i] || !same(known[i].fields, fields)) {
					if (constructors.has(node)) return;
					known[i] = undefined;
					begun.set(node, run);
				}
				for (let plan = run; plan; plan = plan.base) bodies.set(plan.node, plan);
			}
			for (const [i, node] of list.entries()) {
				if (constructors.has(node) && !same(constructors.get(node), fields)) return;
				if (known[i]) plans.set(node, known[i]);
			}
			shapes.set(own, { fields, own: new Map(fields) });
		}
		const receivers = [...shapes], direct = new Map(), members = new Map(), unread = [];
		for (const access of site.accesses ?? []) {
			const at = ts.findAncestor(access, ts.isClassLike), receiver = unwrap(access.expression).kind;
			// t.cb = function () { return this.id(); } inside of a method has a this of its own.
			const holder = ts.findAncestor(access, node => ts.isFunctionLike(node) && !ts.isArrowFunction(node) || ts.isClassLike(node));
			const inside = receiver === K.SuperKeyword || receiver === K.ThisKeyword && (holder === at || holder?.parent === at);
			const isInitial = inside && ts.isClassLike(at) && !!ts.findAncestor(access, node => node.parent === at &&
				(ts.isConstructorDeclaration(node) || ts.isPropertyDeclaration(node)));
			// The plans replace the constructor and the initializers.
			if (isInitial && (!bodies.has(at) || isStatic(access, at))) continue;
			const key = keyOf(access), target = outer(access), parent = target.parent, write = ts.isAssignmentTarget(target);
			if (!key) return;
			if (isInitial && isUnread(access, key, parent, target) && receivers.every(([own, shape]) => !shape.own.has(key) && !own.info.members.has(key))) {
				unread.push(access);
				continue;
			}
			if (receiver === K.SuperKeyword) {
				// The base class answers, whatever the class of the object is.
				const slot = family(compiler.resolveSymbol(classes.records.get(at)?.base)?.valueDeclaration)?.info.members.get(key);
				if (!slot || slot.method && !(ts.isCallExpression(parent) && parent.expression === target) || write && !slot.set) return;
				if (!ts.isOptionalChain(access)) members.set(access, slot);
				continue;
			}
			const limit = provenClass(access.expression, inside, at);
			// Without a proof the type still tells which classes the source
			// expects here. A direct field checks its layout in any case.
			const expected = limit ?? (access.flags & ts.NodeFlags.JavaScriptFile ? undefined : classOf(access.expression));
			if (site.isMixed && !(expected && excludesFunctions(expected))) return;
			const kinds = new Set(), slots = new Set();
			let narrowed = false;
			for (const [own, shape] of receivers) {
				const kind = shape.own.get(key), slot = own.info.members.get(key);
				if (limit && !own.chain.has(limit) && (classes.families.isProven(access.expression, limit) || !classes.families.looksLike(own.decl, limit)) || !kind && !slot && expected && !own.chain.has(expected)) {
					narrowed = true;
					if (!limit) slots.add(undefined);
					continue;
				}
				if (kind) {
					if (write && !checkField(access, key, kind)) return;
				} else if (!slot || slot.method && !(ts.isCallExpression(parent) && parent.expression === target) ||
					write && !slot.set) return;
				kinds.add(kind);
				slots.add(kind ? undefined : slot);
			}
			const [kind] = kinds;
			if (kind && kinds.size === 1 && checkField(access, key, kind, true)) direct.set(access, { key, kind });
			// A direct store checks the layout. It never adds a property.
			else if (narrowed && write && kind) return;
			// Every receiver runs the same method or accessor.
			const [slot] = slots;
			if (slot && slots.size === 1 && !ts.isOptionalChain(access)) members.set(access, slot);
		}
		if (!receivers.every(([, shape]) => reserve(shape.fields))) return;
		for (const pattern of site.patterns ?? []) {
			const script = pattern.flags & ts.NodeFlags.JavaScriptFile, expected = script ? undefined : classOf(pattern);
			if (site.isMixed && !(expected && excludesFunctions(expected))) continue;
			for (const [slot, key] of patternSlots(pattern)) {
				// The type tells which classes the source expects here. The read checks the layout.
				const kinds = new Set(receivers.filter(([own, shape]) => shape.own.has(key) || own.info.members.has(key) || !expected || own.chain.has(expected))
					.map(([, shape]) => shape.own.get(key))), [kind] = kinds;
				if (kind && kinds.size === 1 && checkSlot(slot, kind)) slots.set(slot, { key, kind });
			}
		}
		for (const [node, plan] of plans) if (!constructors.has(node)) {
			constructors.set(node, plan.fields);
			inputs.set(node, plan.inputs);
		}
		// Every construction of these classes and their subclasses has a plan.
		for (const own of shapes.keys()) for (const decl of own.chain) if (!bodies.has(decl)) unrun.add(decl);
		for (const [node, plan] of begun) starts.set(node, plan);
		for (const [decl, plan] of bodies) running.set(decl, plan);
		for (const access of unread) discarded.add(access);
		for (const [access, field] of direct) if (!fields.has(access)) fields.set(access, field);
		for (const [access, slot] of members) if (!methodSites.has(access) && !compiler.methodChoices?.has(access)) methodSites.set(access, slot);
	}
	function runPlan(own, list) {
		if ([...own.chain].some(decl => runsConstructor(compiler, decl)) || list.some(({ arguments: args = [] }) => args.some(ts.isSpreadElement))) return;
		return runs.of(own.decl);
	}
	/** Whether code that lists the keys can see a field before an ordinary object has it. */
	function showsLate(plan) {
		if (!plan.fields.some(field => field.isLate)) return false;
		while (plan && !plan.escapes) plan = plan.base;
		return !!plan;
	}
	const isStatic = (access, at) => ts.findAncestor(access, node => node.parent === at).modifiers?.some(modifier => modifier.kind === K.StaticKeyword);
	/** Whether this is a store in a declared field that the type flow found unused. */
	function isUnread(access, key, parent, target) {
		if (!ts.isBinaryExpression(parent) || parent.left !== target || parent.operatorToken.kind !== K.EqualsToken || !ts.isPropertyAccessExpression(access)) return false;
		const declaration = checker.getSymbolAtLocation(access.name)?.valueDeclaration;
		return !!declaration && ts.isPropertyDeclaration(declaration) && compiler.unusedClassMembers.has(declaration) &&
			!declaration.modifiers?.some(modifier => modifier.kind === K.AccessorKeyword);
	}
	const same = (a, b) => a.length === b.length && a.every(([key, kind], i) => key === b[i][0] && kind === b[i][1]);
	for (const site of sites) prove(site);
}
