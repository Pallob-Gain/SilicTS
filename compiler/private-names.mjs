// SilicTS private names as ordinary members. Project license not selected.
import ts from 'typescript';
import { isSingle } from './direct-calls.mjs';
import { compiledNode } from './reachability.mjs';

const K = ts.SyntaxKind;
const has = (node, kind) => !!node.modifiers?.some(modifier => modifier.kind === kind);
const isStatic = node => has(node, K.StaticKeyword);
const isDecorated = node => ts.canHaveDecorators(node) && !!ts.getDecorators(node)?.length;
const isEmpty = type => !!(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void));
const typesOf = type => type.isUnion() ? type.types : [type];
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
const inner = node => { while (isWrapper(node)) node = node.expression; return node; };
// These members of a class lead to its prototype or call it with another object.
const REFLECTION = new Set(['prototype', '__proto__', 'constructor', 'call', 'apply', 'bind']);

let keys = new WeakMap();
/**
 * The key of the property that a member name stands for. A private name has
 * one only if `privateKeys` found that it can be a property. Any other private
 * name keeps its brand, and the result is undefined.
 */
export const memberKey = name => ts.isIdentifier(name) ? name.text : keys.get(name);

/**
 * The private method or accessor behind an access that checks a brand. Every
 * object with this brand has the same one, so a call needs no lookup.
 */
export function brandedSlot(checker, node) {
	if (!ts.isPropertyAccessExpression(node) || !ts.isPrivateIdentifier(node.name) || memberKey(node.name)) return;
	const found = checker.getSymbolAtLocation(node.name)?.declarations ?? [], one = isKind => found.find(item => isKind(item) && item.body);
	const slot = { method: one(ts.isMethodDeclaration), get: one(ts.isGetAccessorDeclaration), set: one(ts.isSetAccessorDeclaration) };
	return slot.method || slot.get || slot.set ? slot : undefined;
}

/** The class member or the function that gives this expression its `this`. */
function holderOf(node) {
	let at = node.parent;
	while (at && !ts.isClassLike(at) && !ts.isClassElement(at) && (!ts.isFunctionLike(at) || ts.isArrowFunction(at))) at = at.parent;
	return at;
}

/** Whether this expression runs no code of the program. A static field with such a value is there before any use. */
function isInert(compiler, node) {
	node = inner(node);
	const isPart = item => isInert(compiler, item);
	return ts.isLiteralExpression(node) || [K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(node.kind) || ts.isArrowFunction(node) ||
		ts.isPrefixUnaryExpression(node) && ts.isLiteralExpression(node.operand) || ts.isArrayLiteralExpression(node) && node.elements.every(isPart) ||
		ts.isObjectLiteralExpression(node) && node.properties.every(item => ts.isPropertyAssignment(item) && !ts.isComputedPropertyName(item.name) && isPart(item.initializer)) ||
		ts.isNewExpression(node) && !node.arguments?.length && ['Map', 'Set'].some(name => compiler.builtins.isGlobal(node.expression, name));
}

// A constructor can return another object. The initializers of a derived class then run on that one.
function returnsObject(node) {
	if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
	return ts.isReturnStatement(node) && !!node.expression || !!ts.forEachChild(node, returnsObject);
}

/**
 * Gives private names a property key where the program cannot see the
 * difference. Every other pass then finds an ordinary member, which can have a
 * direct field or a direct call.
 *
 * A private name differs from a property in three ways, and each one needs a
 * proof. Nobody can list or guess it: no object of the class reaches code that
 * reads keys, and no text of the program spells the key. It belongs to one
 * class only: the container flow or the nominal type shows that each receiver
 * is an object of this class. It exists only from the initializers of its
 * class on: no constructor of a base class runs code that uses one. The source
 * check refuses to take a method out of its class. It does not cover scripts,
 * so a program with a script keeps all brands.
 *
 * The private members of the instances of a class qualify only together,
 * because one body serves all of them. The same holds for its static members.
 */
export function privateKeys(compiler, flow) {
	keys = new WeakMap();
	const { checker, graph } = compiler, { files } = graph;
	if (!flow || !files.some(file => file.text.includes('#')) || files.some(file => file.flags & ts.NodeFlags.JavaScriptFile)) return;
	const infos = new Map(), uses = [], texts = new Set();
	const classOf = node => (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) ?
		compiler.resolveSymbol(node)?.declarations?.find(ts.isClassLike) : undefined;
	const infoOf = node => {
		if (!infos.has(node)) infos.set(node, { node, derived: new Set(), made: [], uses: [], isClosed: true });
		return infos.get(node);
	};
	const declarationOf = name => checker.getSymbolAtLocation(name)?.declarations?.find(item => item.name && ts.isPrivateIdentifier(item.name));
	// The name of a class can stand in these places. Any other use passes the class on as a value.
	function isKnownUse(name) {
		const { parent } = name;
		if (ts.isPropertyAccessExpression(parent)) return parent.name === name ? isKnownUse(parent) : !REFLECTION.has(parent.name.text);
		return ts.isClassLike(parent) || ts.isNewExpression(parent) && parent.expression === name || ts.isHeritageClause(parent.parent) ||
			ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent) || ts.isExportAssignment(parent) ||
			ts.isBinaryExpression(parent) && parent.right === name && parent.operatorToken.kind === K.InstanceOfKeyword;
	}
	function visit(node) {
		if (!(node = compiledNode(compiler, node))) return;
		if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
		if (ts.isStringLiteralLike(node)) texts.add(node.text);
		// Only a literal shows which key it is.
		else if (ts.isComputedPropertyName(node) && ts.isClassLike(node.parent.parent) && !ts.isStringLiteralLike(node.expression)) infoOf(node.parent.parent).isClosed = false;
		else if (ts.isClassLike(node)) infoOf(node);
		else if (node.kind === K.ThisKeyword) {
			// A static member can pass its class on as well.
			const holder = holderOf(node), { parent } = node;
			if (holder && ts.isClassLike(holder.parent) && (isStatic(holder) || ts.isClassStaticBlockDeclaration(holder)) &&
				!(ts.isPropertyAccessExpression(parent) && !REFLECTION.has(parent.name.text))) infoOf(holder.parent).isClosed = false;
		}
		else if (ts.isPrivateIdentifier(node)) {
			if (node.parent.name !== node || ts.isPropertyAccessExpression(node.parent)) uses.push(node);
		} else if (ts.isIdentifier(node)) {
			const owner = classOf(node);
			if (owner && !isKnownUse(node)) infoOf(owner).isClosed = false;
		} else if (ts.isNewExpression(node)) {
			const owner = classOf(node.expression);
			if (owner) infoOf(owner).made.push(node);
		}
		ts.forEachChild(node, visit);
	}
	for (const file of files) visit(file);
	const privateMembers = node => node.members.filter(member => member.name && ts.isPrivateIdentifier(member.name));
	if (![...infos.keys()].some(node => privateMembers(node).length)) return;

	for (const info of [...infos.values()]) {
		const { node } = info, base = node.heritageClauses?.find(clause => clause.token === K.ExtendsKeyword)?.types[0].expression;
		const parent = base && classOf(base);
		if (parent) (info.base = infoOf(parent)).derived.add(info);
		if (base && !parent || !ts.isClassDeclaration(node) || !isSingle(node) || node.name && checker.getSymbolAtLocation(node.name).declarations.length !== 1 ||
			[node, ...node.members].some(isDecorated) || compiler.callbackContracts?.carries(node)) info.isClosed = false;
	}
	/** The class itself and every class that extends it. */
	function familyOf(info) {
		const found = new Set([info]);
		for (const item of found) for (const child of item.derived) found.add(child);
		return found;
	}
	function basesOf(info) {
		const found = new Set();
		for (let at = info.base; at && !found.has(at); at = at.base) found.add(at);
		return [...found];
	}
	const constructorOf = node => node.members.find(member => ts.isConstructorDeclaration(member) && member.body);
	/**
	 * Whether the construction of a base class can run code that uses a private
	 * member of this class, which does not exist yet. Only `this` and `super`
	 * stand for the unfinished object. An access runs the methods and accessors
	 * with its name, also those of a derived class. Any other use can hand the
	 * object on, for example in a list, and then every method can run.
	 */
	function isUsedEarly({ node: owner }, family, bases) {
		const members = new Map(), reached = new Set(), closures = new Set(), used = new Set();
		// A computed name can be any name.
		const nameOf = name => ts.isComputedPropertyName(name) ? undefined : name.text;
		for (const { node } of [...bases, ...family]) for (const member of node.members) {
			if (!ts.isFunctionLike(member) || !member.body || !member.name || isStatic(member) || ts.isPrivateIdentifier(member.name)) continue;
			const name = nameOf(member.name);
			members.set(name, [...members.get(name) ?? [], member]);
		}
		const methodsOf = key => ts.isPrivateIdentifier(key) ? (checker.getSymbolAtLocation(key)?.declarations ?? []).filter(member => ts.isFunctionLike(member) && member.body) :
			[...members.get(key.text) ?? [], ...members.get(undefined) ?? []];
		const outerOf = node => { while (isWrapper(node.parent)) node = node.parent; return node; };
		const isObject = node => [K.ThisKeyword, K.SuperKeyword].includes(inner(node).kind);
		let isEarly = false;
		function access(node) {
			const { parent } = outerOf(node), isMember = ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) && isObject(parent.expression);
			if (!isMember) return node.kind === K.SuperKeyword && ts.isCallExpression(parent);
			const key = ts.isPropertyAccessExpression(parent) ? parent.name : inner(parent.argumentExpression);
			if (!ts.isMemberName(key) && !ts.isStringLiteralLike(key)) return false;
			if (ts.isPrivateIdentifier(key) && declarationOf(key)?.parent === owner) return false;
			const methods = methodsOf(key), target = outerOf(parent), call = target.parent;
			for (const method of methods) reached.add(method);
			used.add(key.text);
			// The function in a field can have a `this` of its own.
			return methods.length > 0 || !(ts.isCallExpression(call) && call.expression === target || ts.isTaggedTemplateExpression(call));
		}
		// A closure in a field runs only through this field.
		function isStored(name, value) {
			if (!value || !ts.isArrowFunction(inner(value)) || methodsOf(name).length) return false;
			closures.add(name.text);
			return true;
		}
		function look(node) {
			if (isEarly || ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
			if ([K.ThisKeyword, K.SuperKeyword].includes(node.kind)) { isEarly = !access(node); return; }
			const store = ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression) && node.expression.operatorToken.kind === K.EqualsToken && node.expression;
			if (store && ts.isPropertyAccessExpression(store.left) && isObject(store.left.expression) && isStored(store.left.name, store.right)) return;
			ts.forEachChild(node, look);
		}
		for (const { node } of bases) for (const member of node.members) {
			if (ts.isConstructorDeclaration(member)) reached.add(member);
			else if (ts.isPropertyDeclaration(member) && !isStatic(member) && member.initializer &&
				(ts.isComputedPropertyName(member.name) || !isStored(member.name, member.initializer))) reached.add(member.initializer);
		}
		for (const item of reached) look(item);
		return isEarly || [...closures].some(name => used.has(name));
	}
	// The class that a type names. A type parameter stands for its constraint.
	function namedClass(type) {
		if (type.flags & ts.TypeFlags.TypeParameter) type = checker.getBaseConstraintOfType(type) ?? type;
		const target = type.objectFlags & ts.ObjectFlags.Reference ? type.target : type;
		return target.objectFlags & ts.ObjectFlags.Class ? infos.get(type.getSymbol().valueDeclaration) : undefined;
	}
	/** Whether this value is always an object of one of the classes in `family`. */
	function isInstance(receiver, { node }, family) {
		const holder = receiver.kind === K.ThisKeyword ? holderOf(receiver) : undefined;
		if (holder?.parent === node) return !isStatic(holder) && !ts.isClassStaticBlockDeclaration(holder);
		const site = flow.value(receiver);
		if (site?.instances && !site.open && !site.records && !site.literals && !site.results && !site.typed &&
			site.instances.every(made => family.has(infos.get(classOf(made.expression))))) return true;
		const isInside = type => isEmpty(type) || family.has(namedClass(type));
		return typesOf(checker.getTypeAtLocation(receiver)).every(isInside) && (compiler.sourceFacts?.narrowing?.hiddenTypes(receiver) ?? []).every(isInside);
	}
	/** Whether this value is always the class itself. A derived class inherits a static method, but not the private names. */
	function isClass(receiver, { node, derived }) {
		if (receiver.kind !== K.ThisKeyword) return classOf(receiver) === node;
		const holder = holderOf(receiver);
		return holder?.parent === node && (ts.isClassStaticBlockDeclaration(holder) || isStatic(holder) && (ts.isPropertyDeclaration(holder) || !derived.size));
	}

	for (const use of uses) {
		const declaration = declarationOf(use), info = infos.get(declaration?.parent);
		info?.uses.push({ access: use.parent, declaration });
	}
	const chosen = new Map();
	function choose(info, members, isReceiver) {
		const found = info.uses.filter(({ declaration }) => members.includes(declaration));
		if (members.length && !members.some(member => has(member, K.AccessorKeyword)) &&
			found.every(({ access }) => ts.isPropertyAccessExpression(access) && isReceiver(inner(access.expression)))) for (const member of members) chosen.set(member, info);
	}
	for (const info of infos.values()) {
		const members = privateMembers(info.node), family = familyOf(info), bases = basesOf(info);
		if (!members.length || ![...family, ...bases].every(item => item.isClosed)) continue;
		const data = info.node.members.filter(member => isStatic(member) && ts.isPropertyDeclaration(member) || ts.isClassStaticBlockDeclaration(member));
		const last = data.findLastIndex(member => member.name && ts.isPrivateIdentifier(member.name));
		// Until the last private field exists, no initializer can run code that reads one.
		if (data.slice(0, last + 1).every(member => !ts.isClassStaticBlockDeclaration(member) && (!member.initializer || isInert(compiler, member.initializer))))
			choose(info, members.filter(isStatic), receiver => isClass(receiver, info));
		const isHidden = [...family].every(({ made }) => made.every(node => { const site = flow.value(node); return !!site && !site.open && !site.visible && !site.records; }));
		if (!isHidden || [info, ...bases].some(({ node }) => { const { body } = constructorOf(node) ?? {}; return body && returnsObject(body); })) continue;
		if (isUsedEarly(info, family, bases)) continue;
		choose(info, members.filter(member => !isStatic(member)), receiver => isInstance(receiver, info, family));
	}
	if (!chosen.size) return;
	// Equal names of two classes are different members.
	const order = [...infos.values()];
	function keyOf({ name, parent }) {
		let key = `${name.text}@${order.indexOf(infos.get(parent))}`;
		while (texts.has(key)) key += '@';
		return key;
	}
	for (const [member, info] of chosen) {
		keys.set(member.name, keyOf(member));
		info.isChosen = true;
	}
	// A pass can look at a whole method, also at code that the compiler leaves out.
	function mark(node) {
		if (ts.isPrivateIdentifier(node) && !keys.has(node)) {
			const declaration = declarationOf(node);
			if (chosen.has(declaration)) keys.set(node, keyOf(declaration));
		}
		ts.forEachChild(node, mark);
	}
	for (const { node, isChosen } of order) if (isChosen) mark(node);
}
