// SilicTS direct fields of class instances across the program. Project license not selected.
import ts from 'typescript';
import { declaredClassMembers } from './direct-methods.mjs';

const K = ts.SyntaxKind;

/**
 * Give the instances of a class direct fields wherever the program keeps
 * them: in variables, lists, records, other instances or results.
 *
 * One site of the container flow holds every value that can meet there. All
 * of them have to come from constructions with a known order of fields, so no
 * constructor body runs. Every store has to keep the kind of its field, and a
 * method can only run as a call on an instance. `this` in a method is then an
 * instance of its class or of a subclass. The same holds for a receiver with a
 * class type: classes are nominal and only `instanceof` can narrow one.
 */
export function instanceFields(compiler, sites, state) {
	const { checker } = compiler, { classes, planFor, checkField, fields, constructors, inputs, methodSites, erased, reserve, keyOf, outer, unwrap } = state;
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

	function prove(site) {
		if (!site.instances || site.open || site.records || site.literals || site.results || site.typed) return;
		const plans = new Map(), shapes = new Map();
		for (const node of site.instances) {
			if (plans.has(node)) continue;
			const own = ts.isIdentifier(node.expression) && family(compiler.resolveSymbol(node.expression)?.valueDeclaration);
			const plan = own && planFor(node, false, false, true), known = shapes.get(own);
			if (!plan || known && !same(known.fields, plan.fields) ||
				constructors.has(node) && !same(constructors.get(node), plan.fields)) return;
			plans.set(node, plan);
			if (!known) shapes.set(own, { fields: plan.fields, own: new Map(plan.fields) });
		}
		const receivers = [...shapes], direct = new Map(), members = new Map();
		for (const access of site.accesses ?? []) {
			const at = ts.findAncestor(access, ts.isClassLike), receiver = unwrap(access.expression).kind;
			const inside = receiver === K.ThisKeyword || receiver === K.SuperKeyword;
			// The plans replace the constructor and the initializers.
			if (inside && ts.isClassLike(at) && ts.findAncestor(access, node => node.parent === at &&
				(ts.isConstructorDeclaration(node) || ts.isPropertyDeclaration(node)))) continue;
			const key = keyOf(access), target = outer(access), parent = target.parent, write = ts.isAssignmentTarget(target);
			if (!key) return;
			const type = checker.getNonNullableType(checker.getTypeAtLocation(access.expression));
			const declared = inside ? at : access.flags & ts.NodeFlags.JavaScriptFile ? undefined : type.getSymbol()?.valueDeclaration;
			const limit = declared && ts.isClassLike(declared) ? declared : undefined;
			const kinds = new Set(), slots = new Set();
			let narrowed = false;
			for (const [own, shape] of receivers) {
				if (limit && !own.chain.has(limit)) {
					narrowed = true;
					continue;
				}
				const kind = shape.own.get(key), slot = own.info.members.get(key);
				if (kind) {
					if (write && !checkField(access, key, kind)) return;
				} else if (!slot || slot.method && !(ts.isCallExpression(parent) && parent.expression === target) ||
					write && !slot.set) return;
				kinds.add(kind);
				slots.add(kind ? undefined : slot);
			}
			const [kind] = kinds;
			if (kind && kinds.size === 1 && receiver !== K.SuperKeyword && checkField(access, key, kind)) direct.set(access, { key, kind });
			// A direct store checks the layout. It never adds a property.
			else if (narrowed && write && kind) return;
			// Every receiver runs the same method or accessor.
			const [slot] = slots;
			if (slot && slots.size === 1 && !ts.isOptionalChain(access)) members.set(access, slot);
		}
		if (!receivers.every(([, shape]) => reserve(shape.fields))) return;
		for (const [node, plan] of plans) if (!constructors.has(node)) {
			constructors.set(node, plan.fields);
			inputs.set(node, plan.inputs);
		}
		for (const [access, field] of direct) if (!fields.has(access)) fields.set(access, field);
		for (const [access, slot] of members) if (!methodSites.has(access) && !compiler.methodChoices?.has(access)) methodSites.set(access, slot);
	}
	const same = (a, b) => a.length === b.length && a.every(([key, kind], i) => key === b[i][0] && kind === b[i][1]);
	for (const site of sites) prove(site);
}
