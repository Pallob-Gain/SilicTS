// SilicTS closed class instances retained by ordinary arrays. Project license not selected.
import ts from 'typescript';
import { moduleConsumers } from './module-owners.mjs';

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
	const { constructors, managedFields, shareOwner } = facts;
	function prove(root, literal, owner) {
		const owned = decl => local(decl) && (owner ? ts.findAncestor(decl, ts.isFunctionLike) === owner :
			decl.getSourceFile() === root.getSourceFile());
		const arrays = new Set([root]), reads = new Set(), stores = new Set(literal.elements.map(inner));
		const items = new Set(), loopBindings = new Set(), allocations = new Set(), accesses = new Set();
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
			if (owned(parent) && parent.initializer === item) {
				items.add(parent);
				return true;
			}
			if (parent.expression !== item || !keyOf(parent) || chainRead(parent)) return false;
			accesses.add(parent);
			return true;
		}
		for (const value of stores) if (!producer(value)) return;
		for (const read of reads) if (!consumer(read)) return;
		for (const item of items) {
			if (!loopBindings.has(item) && (!item.initializer || !producer(inner(item.initializer)))) return;
			const refs = references(item);
			if (!refs || !refs.every(consumer)) return;
		}
		let constructor, layout;
		const managed = new Set(), origins = new Map();
		for (const node of allocations) {
			const symbol = compiler.resolveSymbol(node.expression), own = shape(node);
			if (!symbol || !own || constructor && constructor !== symbol) return;
			if (!constructor) for (const [key, kind] of constructors.get(node)) {
				if (kind === 13) managed.add(key);
			}
			if ([...own].some(([key, kind]) => !kind && !managed.has(key))) return;
			constructor = symbol;
			layout = own;
			origins.set(node, own);
		}
		if (!layout) return;
		const proven = [];
		for (const access of accesses) {
			const key = keyOf(access), kind = layout.get(key);
			const target = outer(access), parent = target.parent;
			if (asserted(parent) || ts.isDeleteExpression(parent) || ts.isTaggedTemplateExpression(parent) ||
				ts.isCallExpression(parent) && parent.expression === target) return;
			const actual = checker.getTypeAtLocation(access);
			if (managed.has(key)) {
				if (kindOf(actual) || !(actual.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Object))) return;
				proven.push([access, { key, origins }]);
			} else {
				if (!kind || kindOf(actual) !== kind || ts.isAssignmentTarget(target) && !stableWrite(target, kind)) return;
				proven.push([access, { key, kind }]);
			}
		}
		// An immutable array binding can outlive startup. The array owns
		// the instances and each callback retains the original array.
		// Capturing an individual element or alias needs a separate proof.
		if (!owner) {
			const symbol = compiler.resolveSymbol(root.name);
			if (compiler.asyncLanguage.captured.has(symbol)) {
				const consumers = moduleConsumers(compiler, root, uses.get(symbol), uses, chainRead);
				if (!consumers) return;
				shareOwner(symbol, consumers);
			}
		}
		for (const [access, field] of proven) {
			if (field.kind) fields.set(access, field);
			else managedFields.set(access, field);
		}
		for (const node of allocations) {
			closed.add(node);
			if (!managed.size) sealed.add(node);
		}
	}
	for (const root of roots) {
		const literal = inner(root.initializer);
		if (!ts.isArrayLiteralExpression(literal)) continue;
		const owner = ts.findAncestor(root, ts.isFunctionLike);
		if (local(root) && (owner ? !ts.isClassElement(owner) : ts.isSourceFile(root.parent.parent.parent)))
			prove(root, literal, owner);
	}
}
