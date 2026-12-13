// SilicTS closed class instances retained by ordinary arrays. Project license not selected.
import ts from 'typescript';
import { moduleConsumers } from './module-owners.mjs';
import { memberOperands } from './scalar-dispatch.mjs';
import { planFieldDispatch } from './field-dispatch.mjs';

const K = ts.SyntaxKind;
const same = node => ts.isBinaryExpression(node) &&
	(node.operatorToken.kind === K.EqualsEqualsEqualsToken || node.operatorToken.kind === K.ExclamationEqualsEqualsToken);
const local = decl => decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) &&
	ts.isVariableDeclarationList(decl.parent) && !!(decl.parent.flags & ts.NodeFlags.Const) &&
	!decl.parent.parent.modifiers?.some(m => m.kind === K.ExportKeyword);

// Keep the array, the identities of its elements, the original construction
// sites and every quota/bounds check. Only the element layout and its field
// access can change. Following the array alone is insufficient: a seed may
// also be aliased and mutated before or after being pushed.
export function retainedClasses(compiler, roots, facts) {
	const { inner, outer, asserted, keyOf, chainRead, kindOf, stableWrite, shape, uses, fields, closed, sealed } = facts;
	const { checker } = compiler;
	const { constructors } = facts;
	const receivers = new Map(), pending = [], loops = new Set(), tagged = new Set();
	function familyOf(decl) {
		let record = compiler.classes.records.get(decl);
		const seen = new Set();
		while (record?.base) {
			if (seen.has(record)) return;
			seen.add(record);
			record = compiler.classes.records.get(compiler.resolveSymbol(record.base)?.valueDeclaration);
		}
		return record?.node;
	}
	function prove(root, literal, owner) {
		const owned = decl => local(decl) && (owner ? ts.findAncestor(decl, ts.isFunctionLike) === owner :
			decl.getSourceFile() === root.getSourceFile());
		const arrays = new Set([root]), reads = new Set(), stores = new Set(literal.elements.map(inner));
		const items = new Set(), loopBindings = new Set(), allocations = new Set(), accesses = new Set();
		const guards = new Set();
		const references = decl => {
			const symbol = compiler.resolveSymbol(decl.name);
			if (symbol?.declarations?.length !== 1 ||
				(!!owner || decl !== root) && compiler.asyncLanguage.captured.has(symbol)) return;
			return uses.get(symbol) ?? [];
		};
		for (const array of arrays) {
			const refs = references(array);
			if (!refs || !checker.isArrayType(checker.getTypeAtLocation(array.name))) return;
			for (const ref of refs) {
				const id = outer(ref), access = id.parent;
				if (owned(access) && access.initializer === id) {
					arrays.add(access);
					continue;
				}
				if (same(access)) continue;
				if (ts.isForOfStatement(access) && !access.awaitModifier && access.expression === id &&
					ts.isVariableDeclarationList(access.initializer) && access.initializer.declarations.length === 1) {
					const decl = access.initializer.declarations[0];
					if (!owned(decl)) return;
					loopBindings.add(decl);
					items.add(decl);
					continue;
				}
				if (access.expression !== id || chainRead(access)) return;
				const target = outer(access), parent = target.parent;
				if (ts.isDeleteExpression(parent)) return;
				if (ts.isPropertyAccessExpression(access)) {
					if (access.name.text === 'length' && !ts.isAssignmentTarget(target)) continue;
					if (access.name.text !== 'push' || !ts.isCallExpression(parent) ||
						parent.expression !== target || ts.isOptionalChain(parent)) return;
					for (const arg of parent.arguments) stores.add(inner(arg));
					continue;
				}
				if (!ts.isElementAccessExpression(access)) return;
				// Require the checked numeric SEQ_GET/SEQ_SET path. Arbitrary
				// named properties and optional indexing can bypass the bounds trap.
				const index = checker.getTypeAtLocation(access.argumentExpression);
				if (!(index.flags & ts.TypeFlags.NumberLike) && !compiler.primitiveLanguage.typeKind(index)) return;
				if (!ts.isAssignmentTarget(target)) {
					reads.add(access);
					continue;
				}
				if (!ts.isBinaryExpression(parent) || parent.left !== target ||
					parent.operatorToken.kind !== K.EqualsToken || !ts.isExpressionStatement(parent.parent)) return;
				stores.add(inner(parent.right));
			}
		}
		function producer(node) {
			if (reads.has(node)) return true;
			if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
				allocations.add(node);
				return true;
			}
			if (!ts.isIdentifier(node)) return false;
			const decl = compiler.resolveSymbol(node)?.valueDeclaration;
			if (!owned(decl)) return false;
			items.add(decl);
			return true;
		}
		function consumer(node) {
			if (stores.has(node)) return true;
			const item = outer(node), parent = item.parent;
			if (same(parent)) return true;
			if (ts.isBinaryExpression(parent) && parent.left === item && parent.operatorToken.kind === K.InstanceOfKeyword) {
				guards.add(parent);
				return true;
			}
			if (owned(parent) && parent.initializer === item) {
				items.add(parent);
				return true;
			}
			if (parent.expression !== item || !keyOf(parent) || chainRead(parent)) return false;
			accesses.add(parent);
			return true;
		}
		// A conditional selects one existing value or fresh allocation. Follow
		// both arms through nested choices, never the condition itself. The
		// original expression still evaluates and stores exactly one reference.
		// An unproven leaf invalidates the entire array, including older reads.
		for (const value of stores) {
			if (ts.isConditionalExpression(value)) {
				stores.add(inner(value.whenTrue));
				stores.add(inner(value.whenFalse));
			} else if (!producer(value)) return;
		}
		for (const read of reads) if (!consumer(read)) return;
		for (const item of items) {
			if (!loopBindings.has(item) && (!item.initializer || !producer(inner(item.initializer)))) return;
			const refs = references(item);
			if (!refs || !refs.every(consumer)) return;
		}
		// A retained family can have different physical layouts. Prove
		// each allocation independently and intersect exact field kinds.
		let family, layout;
		const origins = new Map(), variants = new Map();
		for (const node of allocations) {
			const decl = compiler.resolveSymbol(node.expression)?.valueDeclaration;
			const own = shape(node);
			if (!decl || !own) return;
			const base = familyOf(decl);
			if (!base || family && base !== family) return;
			family = base;
			const slots = new Map(constructors.get(node));
			for (const [key, kind] of slots) if (kind !== 13 && own.get(key) !== kind) return;
			if (!layout) layout = slots;
			else for (const [key, kind] of layout) if (slots.get(key) !== kind) layout.delete(key);
			origins.set(node, own);
			variants.set(decl, node);
		}
		if (!layout) return;
		// An immutable array binding can outlive startup. The array owns
		// the instances and each callback retains the original array.
		// Capturing an individual element or alias needs a separate proof.
		const symbol = compiler.resolveSymbol(root.name);
		let consumers;
		if (!owner && compiler.asyncLanguage.captured.has(symbol)) {
			consumers = moduleConsumers(compiler, root, uses.get(symbol), uses, chainRead);
			if (!consumers) return;
		}
		// Only checked array loads and const iteration variables need extra
		// origin evidence. An alias of a seed may have a more precise class.
		const sources = [...variants.values()];
		for (const read of reads) receivers.set(read, sources);
		for (const item of loopBindings) for (const ref of references(item)) receivers.set(ref, sources);
		pending.push({ symbol, consumers, guards, accesses, allocations, layout, origins, loopBindings });
	}
	function publish({ symbol, consumers, guards, accesses, allocations, layout, origins, loopBindings }, state) {
		const { managedFields, shareOwner, methodSites, fieldMethods, markBranded, scalar } = state;
		const proven = [], members = [];
		for (const guard of guards) if (!compiler.classGuards?.has(guard)) return;
		for (const access of accesses) {
			const key = keyOf(access), kind = layout.get(key);
			const target = outer(access), parent = target.parent;
			if (asserted(parent) || ts.isDeleteExpression(parent) || ts.isTaggedTemplateExpression(parent)) return;
			const call = ts.isCallExpression(parent) && parent.expression === target;
			if (!kind) {
				// Removing a prototype requires a complete scalar body for every
				// reachable target. Otherwise keep the dispatch and class object.
				const choice = compiler.methodChoices?.get(access), direct = methodSites.get(access);
				if (members.length >= 3 || target !== access || (!direct && !choice?.thresholds) ||
					call && (ts.isOptionalChain(parent) || parent.typeArguments)) return;
				const setter = ts.isAssignmentTarget(access);
				if (setter && (!ts.isBinaryExpression(parent) || parent.left !== access ||
					parent.operatorToken.kind !== K.EqualsToken || ts.isAssignmentTarget(parent))) return;
				const site = call ? parent : access, part = call ? 'method' : setter ? 'set' : 'get';
				const bodies = (choice?.arms ?? [direct]).map(slot => slot[part]);
				const plans = new Map();
				for (const body of new Set(bodies)) {
					const plan = body && memberOperands(compiler, site, body, origins, scalar, kindOf);
					if (!plan) return;
					plans.set(body, plan);
				}
				members.push({ site, part, bodies, thresholds: choice?.thresholds, arms: bodies.map(body => plans.get(body)) });
				continue;
			}
			if (call) return;
			const actual = checker.getTypeAtLocation(access);
			if (kind === 13) {
				if (kindOf(actual) || !(actual.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Object))) return;
				proven.push([access, { key, origins }]);
			} else {
				if (kindOf(actual) !== kind || ts.isAssignmentTarget(target) && !stableWrite(target, kind)) return;
				proven.push([access, { key, kind }]);
			}
		}
		if (!planFieldDispatch(members)) return;
		const needsIdentity = members.some(m => m.thresholds) ||
			[...guards].some(guard => compiler.classGuards.get(guard).value === undefined);
		if (needsIdentity && !markBranded(allocations, origins)) return;
		// Every access to this array is known. Index writes can append but
		// never create a hole. No custom iterator can replace enumeration.
		// Re-read length after the body because it may append a new sibling.
		for (const decl of loopBindings) loops.add(decl.parent.parent);
		if (needsIdentity && loopBindings.size) {
			const seen = new Set();
			const read = source => {
				if (!ts.isIdentifier(source)) return;
				const decl = compiler.resolveSymbol(source)?.valueDeclaration;
				if (!loopBindings.has(decl)) return;
				if (seen.has(decl)) tagged.add(decl);
				seen.add(decl);
			};
			for (const member of members) if (member.thresholds) {
				read(member.part === 'method' ? member.site.expression.expression : member.site.expression);
			}
			for (const guard of guards) if (compiler.classGuards.get(guard).value === undefined) read(guard.left);
		}
		if (consumers) shareOwner(symbol, consumers);
		for (const { site, plan } of members) fieldMethods.set(site, plan);
		for (const [access, field] of proven) {
			if (field.kind) fields.set(access, field);
			else managedFields.set(access, field);
		}
		if (!needsIdentity) for (const node of allocations) {
			closed.add(node);
			if (constructors.get(node).every(([, kind]) => kind !== 13)) sealed.add(node);
		}
	}
	for (const root of roots) {
		const literal = inner(root.initializer);
		if (!ts.isArrayLiteralExpression(literal)) continue;
		const owner = ts.findAncestor(root, ts.isFunctionLike);
		if (local(root) && (owner ? !ts.isClassElement(owner) : ts.isSourceFile(root.parent.parent.parent)))
			prove(root, literal, owner);
	}
	return { receivers, loops, tagged, finish(state) { for (const group of pending) publish(group, state); } };
}
