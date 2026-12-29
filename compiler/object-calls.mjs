// SilicTS calls of static methods and of functions in one object. Project license not selected.
import ts from 'typescript';
import { namedClass } from './class-families.mjs';
import { isSingle } from './direct-calls.mjs';
import { memberKey } from './private-names.mjs';
import { compiledNode } from './reachability.mjs';

const K = ts.SyntaxKind;
const has = (node, kind) => !!node.modifiers?.some(modifier => modifier.kind === kind);
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
export const inner = node => { while (node && isWrapper(node)) node = node.expression; return node; };
export const outer = node => { while (isWrapper(node.parent)) node = node.parent; return node; };
const isAccessor = node => ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
// Every function has these keys, also a class.
const BUILT_IN = new Set(['name', 'length', 'prototype', 'call', 'apply', 'bind', 'constructor', '__proto__']);
// A number can also name such a member, as in store[0].
const isNumber = name => /^[-\d]/.test(name);
// These built-ins can give an object other members, or a member another object.
const CHANGES = new Set(['object-assign', 'object-create', 'prototype-mutation']);
const REFLECTION = new Set(['getPrototypeOf', 'setPrototypeOf', 'defineProperty', 'defineProperties', 'assign']);

// The functions of `const store = { add() {}, get: () => 1 }`.
function literalMembers(literal) {
	const members = new Map(), fields = new Set();
	for (const property of literal.properties) {
		const { name } = property;
		if (ts.isSpreadAssignment(property) || !(ts.isIdentifier(name) || ts.isStringLiteral(name)) || name.text === '__proto__' || isNumber(name.text)) return;
		const known = members.get(name.text), value = ts.isPropertyAssignment(property) ? inner(property.initializer) : undefined;
		if (fields.has(name.text)) return;
		if (isAccessor(property)) {
			const slot = ts.isGetAccessorDeclaration(property) ? 'get' : 'set';
			if (known && (known.method || known.arrow || known[slot])) return;
			members.set(name.text, { ...known, [slot]: property });
		} else if (known) return;
		else if (ts.isMethodDeclaration(property)) members.set(name.text, { method: property });
		else if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value) && !value.name)) members.set(name.text, { arrow: value });
		else fields.add(name.text);
	}
	return members;
}

/**
 * Finds the calls and accessors of a class or of an object that exists once, such
 * as `Config.load()` or `store.add(1)`. Each one always runs the same function,
 * because nothing in the program stores another member under its name.
 */
export function objectCalls(compiler, records, { derived }) {
	const { graph } = compiler, owners = new Map(), sites = new Map(), accesses = [], written = new Set(), taken = new Set(), kept = new Set(), copied = new Set();
	let isOpen = false;
	const declarationOf = id => {
		const symbol = compiler.resolveSymbol(id);
		return symbol?.declarations?.length === 1 ? symbol.valueDeclaration : undefined;
	};
	function classMembers(node) {
		const record = records.get(node);
		if (!record?.plain || !isSingle(node)) return;
		let members = new Map();
		if (record.base) {
			const base = namedClass(compiler, record.base);
			members = base && membersOf(base);
			if (!members) return;
			members = new Map(members);
		}
		const own = new Map();
		for (const member of node.members) {
			if (!has(member, K.StaticKeyword) || !member.name || ts.isPrivateIdentifier(member.name) && !memberKey(member.name)) continue;
			if (!memberKey(member.name) && !ts.isStringLiteral(member.name)) return;
			const text = memberKey(member.name) ?? member.name.text, known = own.get(text);
			if (BUILT_IN.has(text) || isNumber(text) || known && !isAccessor(member)) return;
			if (ts.isMethodDeclaration(member) && member.body) own.set(text, { method: member });
			else if (isAccessor(member) && member.body) own.set(text, { ...known, [ts.isGetAccessorDeclaration(member) ? 'get' : 'set']: member });
			else own.set(text, undefined);
		}
		for (const [key, slot] of own) if (slot) members.set(key, slot); else members.delete(key);
		return members;
	}
	function membersOf(object) {
		if (!owners.has(object)) {
			// A class that extends itself has no members.
			owners.set(object, undefined);
			owners.set(object, ts.isClassLike(object) ? classMembers(object) : literalMembers(object));
		}
		return owners.get(object);
	}
	// The field of a literal that gives another literal, as in `{ log: { put() {} } }`.
	const nestedIn = (literal, name) => {
		const fields = literal.properties.filter(property => property.name && property.name.text === name);
		const value = fields.length === 1 && ts.isPropertyAssignment(fields[0]) ? inner(fields[0].initializer) : undefined;
		return value && ts.isObjectLiteralExpression(value) ? value : undefined;
	};
	/** The one class or literal that this expression always names. No store may change one of the fields in `via`. */
	function objectOf(expression, seen = new Set()) {
		expression = inner(expression);
		const named = namedClass(compiler, expression);
		if (named) return { object: named, via: [] };
		if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name) && !ts.isOptionalChain(expression)) {
			const owner = objectOf(expression.expression, seen), { text } = expression.name;
			const object = owner && ts.isObjectLiteralExpression(owner.object) && membersOf(owner.object) ? nestedIn(owner.object, text) : undefined;
			return object && { object, via: [...owner.via, text] };
		}
		const declaration = ts.isIdentifier(expression) ? declarationOf(expression) : undefined;
		if (!declaration || seen.has(declaration)) return;
		seen.add(declaration);
		if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) || !declaration.initializer || !ts.isVariableDeclarationList(declaration.parent) ||
			!(declaration.parent.flags & ts.NodeFlags.Const) || !isSingle(declaration) || graph.namespaces.has(declaration)) return;
		const value = inner(declaration.initializer);
		return ts.isObjectLiteralExpression(value) ? { object: value, via: [] } : objectOf(value, seen);
	}
	// The members that a class and the classes below it share. In a static method, `this` can be each of them.
	function sharedMember(node, name) {
		const slot = membersOf(node)?.get(name);
		return slot && (derived.get(node) ?? []).every(child => sharedMember(child, name) === slot) ? slot : undefined;
	}
	// The object around `this`, if a call gives this function no other one.
	// `copied` and `kept` tell whether another use can copy its functions.
	function ownerOf(node) {
		let member = node.parent;
		while (member && (!ts.isFunctionLike(member) || ts.isArrowFunction(member))) {
			if (ts.isClassLike(member) || ts.isClassStaticBlockDeclaration(member)) return;
			member = member.parent;
		}
		if (!member || !ts.isMethodDeclaration(member) || !member.name || !memberKey(member.name)) return;
		const object = member.parent, name = memberKey(member.name);
		if (ts.isClassLike(object)) return derived && has(member, K.StaticKeyword) ? { object, name, via: [] } : undefined;
		const via = [];
		for (let literal = object; ;) {
			const { parent } = outer(literal);
			if (ts.isVariableDeclaration(parent)) return { object, name, via, declaration: parent };
			if (!ts.isPropertyAssignment(parent) || !ts.isIdentifier(parent.name)) return;
			via.push(parent.name.text);
			literal = parent.parent;
		}
	}
	const visit = node => {
		if (isOpen || !(node = compiledNode(compiler, node))) return;
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
			const name = ts.isPropertyAccessExpression(node) ? memberKey(key) : ts.isStringLiteralLike(key) ? key.text : undefined;
			const target = outer(node), { parent } = target;
			const isStore = ts.isAssignmentTarget(target), isCall = ts.isCallExpression(parent) && parent.expression === node;
			if (CHANGES.has(compiler.builtins.intrinsics.get(compiler.resolveSymbol(key))?.kind) || ts.isPropertyAccessExpression(node) && REFLECTION.has(name)) isOpen = true;
			if (name === undefined) {
				if ((isStore || ts.isDeleteExpression(parent)) && !ts.isPrivateIdentifier(key) && !compiler.checker.isTypeAssignableTo(compiler.checker.getTypeAtLocation(key), compiler.checker.getNumberType())) isOpen = true;
			} else {
				if (ts.isDeleteExpression(parent)) written.add(name);
				if (!isCall) taken.add(name);
				if (!isCall && !(ts.isPropertyAccessExpression(parent) && parent.expression === target)) copied.add(name);
				const { expression } = node, own = expression.kind === K.ThisKeyword ? ownerOf(expression) : undefined;
				const owner = ts.isOptionalChain(node) ? undefined : own ?? objectOf(expression);
				const slot = own && ts.isClassLike(own.object) ? !ts.isOptionalChain(node) && sharedMember(own.object, name) : owner && membersOf(owner.object)?.get(name);
				if (slot && (slot.method || slot.arrow ? isCall && !ts.isOptionalChain(parent) : !isCall && (isStore ? slot.set && (slot.get || ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.EqualsToken) : slot.get)))
					accesses.push({ node, name, slot, own, via: owner.via });
				else if (isStore) written.add(name);
			}
		} else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
			const name = node.propertyName ?? node.name;
			if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) { taken.add(name.text); copied.add(name.text); }
		} else if (ts.isObjectLiteralExpression(node) && ts.isAssignmentTarget(node)) {
			for (const { name } of node.properties) if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) { taken.add(name.text); copied.add(name.text); }
		} else if (ts.isIdentifier(node)) {
			// Another use can copy the functions into a second object.
			const { parent } = node;
			const isName = parent.name === node || ts.isPropertyAccessExpression(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isTypeNode(parent);
			if (!isName) { const declaration = declarationOf(node); if (declaration && ts.isVariableDeclaration(declaration)) kept.add(declaration); }
			if (ts.isAssignmentTarget(node)) { const declaration = declarationOf(node); if (declaration && ts.isClassDeclaration(declaration)) isOpen = true; }
		}
		ts.forEachChild(node, visit);
	};
	for (const file of graph.files) visit(file);
	if (isOpen) return sites;
	for (const { node, name, slot, own, via } of accesses)
		if (!written.has(name) && !via.some(field => written.has(field)) &&
			!(own && (taken.has(own.name) || kept.has(own.declaration) || via.some(field => copied.has(field))))) sites.set(node, slot);
	return sites;
}
