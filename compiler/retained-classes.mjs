// SilicTS closed class instances retained by ordinary arrays. Project license not selected.
import ts from 'typescript';
import { referenceField } from './class-layouts.mjs';
import { numericRepresentation } from './numeric-representation.mjs';
import { closedCalls } from './closed-calls.mjs';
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
	let callers;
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
				if (!numericRepresentation(index).like && !compiler.primitiveLanguage.typeKind(index)) return;
				if (!ts.isAssignmentTarget(target)) {
					reads.add(access);
					continue;
				}
				if (!ts.isBinaryExpression(parent) || parent.left !== target ||
					parent.operatorToken.kind !== K.EqualsToken || !ts.isExpressionStatement(parent.parent)) return;
				stores.add(inner(parent.right));
			}
		}
		// Private parameters can carry the original object, including aliases
		// made inside the helper. Record each actual call and require every
		// caller of that parameter to join this same proof before publishing.
		const parameters = new Map(), helpers = new Set();
		const alias = decl => owned(decl) || local(decl) && helpers.has(ts.findAncestor(decl, ts.isFunctionLike));
		function argument(call, item) {
			if (!ts.isIdentifier(call.expression) || call.typeArguments) return false;
			const index = call.arguments.indexOf(item), fn = compiler.graph.functionDeclaration(call.expression);
			if (index < 0 || !fn?.body || fn.typeParameters || compiler.asyncLanguage.namedValues.has(fn) ||
				compiler.resolveSymbol(call.expression)?.valueDeclaration !== fn) return false;
			callers ??= closedCalls(compiler.graph, id => compiler.resolveSymbol(id));
			const inputs = callers.get(fn);
			if (!inputs?.length || index >= fn.parameters.length) return false;
			if (!helpers.has(fn)) {
				const implicit = node => ts.isIdentifier(node) && node.text === 'arguments' || ts.forEachChild(node, implicit);
				if (implicit(fn.body)) return false;
				helpers.add(fn);
			}
			const param = fn.parameters[index];
			if (!parameters.has(param)) {
				parameters.set(param, new Set());
				items.add(param);
			}
			parameters.get(param).add(call);
			return true;
		}
		// Follow both arms of a selection, never the condition. The original
		// expression still evaluates exactly one arm at the original site.
		const producers = new Set();
		function producer(node) {
			const pending = [node];
			for (const value of pending) {
				if (producers.has(value) || reads.has(value)) continue;
				producers.add(value);
				if (ts.isConditionalExpression(value)) {
					pending.push(inner(value.whenTrue), inner(value.whenFalse));
					continue;
				}
				if (ts.isNewExpression(value) && ts.isIdentifier(value.expression)) {
					allocations.add(value);
					continue;
				}
				if (!ts.isIdentifier(value)) return false;
				const decl = compiler.resolveSymbol(value)?.valueDeclaration;
				if (parameters.has(decl)) continue;
				if (!alias(decl)) return false;
				items.add(decl);
			}
			return true;
		}
		function consumer(node) {
			let item = outer(node);
			while (ts.isConditionalExpression(item.parent) && item.parent.condition !== item) item = outer(item.parent);
			const value = inner(item), parent = item.parent;
			if (stores.has(value)) return true;
			if (value !== node && !producer(value)) return false;
			if (same(parent)) return true;
			if (ts.isBinaryExpression(parent) && parent.left === item && parent.operatorToken.kind === K.InstanceOfKeyword) {
				guards.add(parent);
				return true;
			}
			if (alias(parent) && parent.initializer === item) {
				items.add(parent);
				return true;
			}
			if (ts.isCallExpression(parent)) return argument(parent, item);
			if (parent.expression !== item || !keyOf(parent) || chainRead(parent)) return false;
			accesses.add(parent);
			return true;
		}
		for (const value of stores) if (!producer(value)) return;
		for (const read of reads) if (!consumer(read)) return;
		for (const item of items) {
			if (!loopBindings.has(item) && !parameters.has(item) &&
				(!item.initializer || !producer(inner(item.initializer)))) return;
			const refs = references(item);
			if (!refs || !refs.every(consumer)) return;
		}
		for (const [param, seen] of parameters) {
			const inputs = callers.get(param.parent);
			if (seen.size !== inputs.length || !inputs.every(call => seen.has(call))) return;
		}
		// The ordinary constructor plan checks the whole base chain. An
		// interface can join different roots, but it proves neither field
		// kinds nor private identities. Validate every physical allocation
		// before taking the intersection of publicly addressable slots.
		let layout;
		const origins = new Map(), variants = new Map();
		for (const node of allocations) {
			const decl = compiler.resolveSymbol(node.expression)?.valueDeclaration;
			const plan = constructors.get(node), own = shape(node);
			if (!plan || !own || !compiler.classes.records.get(decl)?.plain) return;
			const slots = new Map(plan);
			for (const [key, kind] of slots)
				if (typeof key !== 'string' || kind !== 13 && own.get(key) !== kind) return;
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
		pending.push({ symbol, consumers, guards, accesses, allocations, layout, origins, loopBindings, parameters });
	}
	function publish({ symbol, consumers, guards, accesses, allocations, layout, origins, loopBindings, parameters }, state) {
		// A forwarded adapter can call the original method directly in its
		// caller. Its parameter reads alone cannot authorize erasure.
		for (const calls of parameters.values())
			for (const call of calls) if (compiler.methodForwarders?.has(call)) return;
		const { managedFields, shareOwner, methodSites, fieldMethods, markBranded, scalar } = state;
		const proven = [], members = [], writes = [], ownReads = new Map();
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
				if (target !== access || (!direct && !choice?.thresholds) ||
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
				if (kindOf(actual, access) || !referenceField(actual)) return;
				proven.push([access, { key, origins }]);
			} else {
				if (kindOf(actual, access) !== kind) return;
				if (ts.isAssignmentTarget(target)) writes.push([target, kind]);
				else ownReads.set(access, kind);
				proven.push([access, { key, kind }]);
			}
		}
		// Constructor values and every subsequent store must preserve the
		// same kind. A read can supply another store only in this proof.
		const source = value => scalar(value, ownReads);
		for (const [target, kind] of writes) if (!stableWrite(target, kind, 0, source)) return;
		if (!planFieldDispatch(members)) return;
		// Rooted slots require physical mixed layouts, even when another
		// allocation prevents erasure of the class's prototype. The ordinary
		// object fallback has no slot that a traced FIELD_GET/SET can borrow.
		if (state.reserveRoots && proven.some(([, field]) => field.origins) &&
			!state.reserveRoots(allocations)) return;
		const needsIdentity = members.some(m => m.thresholds) ||
			[...guards].some(guard => compiler.classGuards.get(guard).value === undefined);
		// IDs come from the global class preorder. Keep one for each
		// concrete class even when two roots share every field and formula.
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
