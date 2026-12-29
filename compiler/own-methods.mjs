// SilicTS calls of a method on its own receiver. Project license not selected.
import ts from 'typescript';
import { namedClass } from './class-families.mjs';
import { memberKey } from './private-names.mjs';
import { compiledNode } from './reachability.mjs';

const K = ts.SyntaxKind;
const has = (node, kind) => node.modifiers?.some(modifier => modifier.kind === kind);
// Reflection can give a method another receiver, or an object another prototype.
const REFLECTION = new Set(['prototype', '__proto__', 'constructor', 'getPrototypeOf', 'setPrototypeOf', 'defineProperty',
	'defineProperties', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors']);

/**
 * Find the member that `this.name` reaches inside a method.
 *
 * `this` is the object on which a call found the method, as long as no
 * expression takes the function out of its class. The object is then an
 * instance of the class or of a class derived from it. Every one of them must
 * agree on the member. A declaration never supplies this fact: all reads of a
 * method name without a call count, whatever the type of their receiver.
 */
export function ownMethods(compiler, records, layout, numericKey) {
	const taken = new Set(), derived = new Map();
	let open = false;
	for (const node of records.keys()) {
		const seen = new Set();
		for (let current = records.get(node); current?.base;) {
			const base = namedClass(compiler, current.base);
			if (!base) {
				// A builtin base has no methods of the program.
				open ||= !ts.isIdentifier(current.base) || !compiler.builtins.isGlobal(current.base, current.base.text);
				break;
			}
			if (seen.has(base)) break;
			seen.add(base);
			if (!derived.has(base)) derived.set(base, []);
			derived.get(base).push(node);
			current = records.get(base);
		}
	}
	const take = name => {
		const key = memberKey(name);
		if (key !== undefined || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) taken.add(key ?? name.text);
		else if (!ts.isPrivateIdentifier(name)) open = true;
	};
	function visit(node) {
		if (open || !(node = compiledNode(compiler, node))) return;
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
			const called = ts.isCallExpression(node.parent) && node.parent.expression === node;
			if (ts.isPropertyAccessExpression(node) && (REFLECTION.has(key.text) ||
				compiler.builtins.intrinsics.get(compiler.resolveSymbol(key))?.kind === 'object-create')) open = true;
			else if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(key)) open ||= !numericKey(key);
			else if (!called) take(key);
		} else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
			take(node.propertyName ?? node.name);
		} else if (ts.isObjectLiteralExpression(node) && ts.isAssignmentTarget(node)) {
			for (const property of node.properties) if (property.name) take(property.name);
		} else if (ts.isIdentifier(node) && node.text === 'Reflect') open = true;
		ts.forEachChild(node, visit);
	}
	for (const file of compiler.graph.files) visit(file);

	return access => {
		if (open || access.expression.kind !== K.ThisKeyword) return;
		// An arrow function shares the receiver of its method.
		let owner = access.parent;
		while (owner && !ts.isClassLike(owner) && (!ts.isFunctionLike(owner) || ts.isArrowFunction(owner))) owner = owner.parent;
		if (!owner || !ts.isMethodDeclaration(owner) || has(owner, K.StaticKeyword) || !memberKey(owner.name) ||
			taken.has(memberKey(owner.name))) return;
		const name = ts.isPropertyAccessExpression(access) ? memberKey(access.name) : undefined;
		const slot = name && layout(owner.parent)?.members.get(name);
		if (slot && (derived.get(owner.parent) ?? []).every(node => layout(node)?.members.get(name) === slot)) return slot;
	};
}
