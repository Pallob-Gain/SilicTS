// SilicTS closed scalar field proofs for UVM38. Project license not selected.
import ts from 'typescript';
import { reserveLayout } from './records.mjs';
import { scalarReceivers } from './scalar-dispatch.mjs';
import { projectClasses } from './scalar-classes.mjs';
import { constructorPlans } from './class-layouts.mjs';
import { carriedClasses, nextFieldKind } from './carried-classes.mjs';
import { retainedClasses } from './retained-classes.mjs';
import { directMethodSites } from './direct-methods.mjs';
import { numberCallback } from './number-map.mjs';

const K = ts.SyntaxKind;
const NUMBER = 11, BOOL = 12;
const update = node => (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) &&
	(node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken);
const asserted = node => ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node);
const wrapped = node => ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node);
function outer(node) {
	while (wrapped(node.parent)) node = node.parent;
	return node;
}
function inner(node) {
	while (wrapped(node)) node = node.expression;
	return node;
}
function binding(node) {
	return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
		ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const));
}
function keyOf(node) {
	if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) return node.name.text;
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}
const validKey = key => key && key !== '__proto__' && key.isWellFormed() && Buffer.byteLength(key, 'utf8') <= 4096;

// LibraryLanguage.chain reads the entire unparenthesized receiver path using
// the property table. In p.x?.toString() only the outer step has a ?. token.
function chainRead(node) {
	for (;;) {
		if (ts.isOptionalChain(node)) return true;
		const parent = node.parent;
		if (parent.expression !== node || !(ts.isPropertyAccessExpression(parent) ||
			ts.isElementAccessExpression(parent) || ts.isCallExpression(parent))) return false;
		node = parent;
	}
}

// A module-level data class can disappear only if startup cannot reach an
// allocation while the binding is still in its temporal dead zone. A call
// before the declaration can enter a hoisted function that constructs it.
function dataClass(node) {
	return ts.isClassDeclaration(node) && node.name &&
		!node.heritageClauses?.some(c => c.token !== K.ImplementsKeyword) &&
		!node.modifiers?.length && node.members.every(member =>
			ts.isConstructorDeclaration(member) || ts.isSemicolonClassElement(member) ||
			ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && !member.modifiers?.length &&
				!!member.body && !member.asteriskToken ||
			ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name) &&
			!member.questionToken && !member.modifiers?.some(m => m.kind !== K.ReadonlyKeyword && m.kind !== K.PublicKeyword));
}
function inert(node) {
	if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isInterfaceDeclaration(node) ||
		ts.isTypeAliasDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isEmptyStatement(node)) return true;
	if (dataClass(node)) return true;
	return ts.isVariableStatement(node) && node.declarationList.declarations.every(d => {
		if (!binding(d) || !d.initializer) return false;
		const value = inner(d.initializer);
		return ts.isNumericLiteral(value) || ts.isStringLiteralLike(value) ||
			[K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(value.kind);
	});
}

// Account for every runtime reference to the class itself, in addition to
// the alias proof for each instance. A single escape keeps all prototypes.
function eraseDataClasses(compiler, uses, constructors, closed) {
	const erased = new Set(), layouts = new Map();
	if (compiler.prune !== false) for (const file of compiler.graph.files) {
		for (const statement of file.statements) {
			if (!inert(statement)) break;
			if (!dataClass(statement)) continue;
			const symbol = compiler.resolveSymbol(statement.name);
			if (symbol?.declarations?.length !== 1) continue;
			const refs = uses.get(statement);
			if (!refs?.length || !refs.every(id => id.getSourceFile() === file && ts.isNewExpression(id.parent) &&
				id.parent.expression === id && constructors.has(id.parent) && closed.has(id.parent))) continue;
			// Reserve before dropping the binding. The optional layout budget
			// may be exhausted by other allocations before a deferred function.
			const layout = reserveLayout(compiler, constructors.get(refs[0].parent));
			if (!layout) continue;
			erased.add(statement);
			for (const id of refs) layouts.set(id.parent, layout);
		}
	}
	return { erased, layouts };
}

// A const module binding can carry mutable fields. Pass the same instance
// to private consumers if the entire call chain starts after initialization.
// A reference as a value, a deferred callback or an earlier call would need
// the original cell, including its temporal-dead-zone check.
function moduleConsumers(compiler, root, pending, sites, uses) {
	const source = root.getSourceFile(), consumers = new Set();
	const owner = node => ts.findAncestor(node, parent => ts.isFunctionLike(parent) || ts.isClassLike(parent));
	const symbol = compiler.resolveSymbol(root.name);
	let references = uses.get(symbol)?.length ?? 0;
	// Aliases were discovered from the root outwards. Every link must
	// read an earlier immutable binding in this activation. A deferred or
	// captured read would require an independently rooted reference.
	const locals = new Map();
	for (const alias of pending.slice(1)) {
		const fn = owner(alias), local = compiler.resolveSymbol(alias.name), reads = uses.get(local);
		const init = inner(alias.initializer);
		if (!fn || !ts.isVariableStatement(alias.parent.parent) ||
			!ts.isIdentifier(init) || !reads?.length || compiler.asyncLanguage.captured.has(local) ||
			reads.some(read => read.pos < alias.end || ts.isAssignmentTarget(outer(read)) || owner(read) !== fn)) return;
		const from = compiler.resolveSymbol(init);
		if (from !== symbol && locals.get(from) !== fn) return;
		locals.set(local, fn);
		references += reads.length;
	}
	if (references !== sites.length + pending.length - 1) return;
	function reachedAfterInit(node) {
		if (node.getSourceFile() !== source) return false;
		const fn = owner(node);
		if (!fn) return node.pos >= root.end;
		if (!ts.isFunctionDeclaration(fn) || fn.parent !== source || !fn.name || !fn.body ||
			fn.modifiers?.length || fn.asteriskToken || fn.typeParameters || !compiler.graph.functions.has(fn) ||
			compiler.asyncLanguage.namedValues.has(fn) || fn.parameters.some(p =>
				!ts.isIdentifier(p.name) || p.name.text === 'this' || p.initializer || p.questionToken || p.dotDotDotToken)) return false;
		consumers.add(fn);
		return true;
	}
	for (const [site] of sites) if (!ts.isIdentifier(site.expression) || !reachedAfterInit(site)) return;
	let startup = false;
	for (const fn of consumers) {
		const symbol = compiler.resolveSymbol(fn.name), calls = uses.get(symbol);
		if (symbol?.declarations?.length !== 1 || !calls?.length) return;
		for (const id of calls) {
			const call = id.parent;
			if (!ts.isCallExpression(call) || call.expression !== id || chainRead(call) ||
				call.arguments.some(ts.isSpreadElement) || compiler.graph.functionDeclaration(id) !== fn ||
				!reachedAfterInit(call)) return;
			if (!owner(call)) startup = true;
		}
	}
	if (startup) return consumers;
}

// A one-argument data projection can be replaced at a closed call site.
// Its parameter annotation is only a cross-check. The caller has to prove
// each own property, its writers and every alias of the concrete receiver.
function projection(compiler, call, argument, own) {
	if (!ts.isCallExpression(call) || chainRead(call) || call.typeArguments ||
		!ts.isIdentifier(call.expression) || call.arguments.length !== 1 || call.arguments[0] !== argument) return;
	const decl = compiler.graph.functionDeclaration(call.expression);
	if (!decl || !compiler.graph.functions.has(decl) || !ts.isSourceFile(decl.parent) ||
		decl.modifiers?.length || decl.asteriskToken || decl.typeParameters || decl.parameters.length !== 1 ||
		!decl.body || decl.body.statements.length !== 1 ||
		compiler.resolveSymbol(call.expression)?.declarations?.length !== 1) return;
	const param = decl.parameters[0], statement = decl.body.statements[0];
	if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken || param.questionToken ||
		!ts.isReturnStatement(statement) || !statement.expression) return;
	const expression = inner(statement.expression), checker = compiler.checker;
	const parameter = compiler.resolveSymbol(param.name);
	const read = node => {
		const key = keyOf(node), kind = own.get(key);
		if (!kind || node.questionDotToken || !ts.isIdentifier(node.expression) ||
			compiler.resolveSymbol(node.expression) !== parameter) return;
		const type = checker.getTypeAtLocation(node);
		if ((kind === NUMBER && type.flags === ts.TypeFlags.Number) ||
			(kind === BOOL && type === checker.getBooleanType())) return { key, kind };
	};
	if (!ts.isBinaryExpression(expression)) {
		const field = read(expression);
		return field && { decl, left: field };
	}
	const op = expression.operatorToken.kind;
	if (op !== K.PlusToken && op !== K.MinusToken && op !== K.AsteriskToken) return;
	const left = read(inner(expression.left)), right = read(inner(expression.right));
	if (left?.kind === NUMBER && right?.kind === NUMBER) return { decl, left, right, op };
}

// Inline a single numeric expression only after proving all fields from the
// actual receiver, the exact method body and every alias and write. Reads
// happen after evaluating the arguments, including any argument side effects.
function methodProjection(compiler, call, method, receiver, own, scalar) {
	if (!method || chainRead(call) || call.typeArguments || method.typeParameters || method.asteriskToken ||
		method.modifiers?.some(m => m.kind === K.AsyncKeyword) || method.body?.statements.length !== 1 ||
		method.parameters.length !== call.arguments.length || method.parameters.length > 2) return;
	const checker = compiler.checker;
	const params = new Map();
	for (const [index, param] of method.parameters.entries()) {
		if (!ts.isIdentifier(param.name) || param.name.text === 'this' || param.initializer ||
			param.questionToken || param.dotDotDotToken || ts.isSpreadElement(call.arguments[index]) ||
			checker.getTypeAtLocation(param.name).flags !== ts.TypeFlags.Number ||
			scalar(call.arguments[index]) !== NUMBER) return;
		params.set(compiler.resolveSymbol(param.name), index);
	}
	const stmt = method.body.statements[0], sig = checker.getSignatureFromDeclaration(method);
	if (!sig || checker.getReturnTypeOfSignature(sig).flags !== ts.TypeFlags.Number ||
		!ts.isReturnStatement(stmt) || !stmt.expression) return;
	const expression = inner(stmt.expression);
	if (!ts.isBinaryExpression(expression)) return;
	const op = expression.operatorToken.kind;
	if (![K.PlusToken, K.MinusToken, K.AsteriskToken].includes(op)) return;
	function operand(raw) {
		const node = inner(raw);
		if (ts.isNumericLiteral(node) && scalar(node) === NUMBER) return { literal: Number(node.text) };
		if (ts.isIdentifier(node)) {
			const arg = params.get(compiler.resolveSymbol(node));
			if (arg !== undefined) return { arg };
		}
		const key = keyOf(node);
		if (key && node.expression.kind === K.ThisKeyword && !node.questionDotToken && own.get(key) === NUMBER &&
			checker.getTypeAtLocation(node).flags === ts.TypeFlags.Number) return { key, kind: NUMBER };
	}
	const left = operand(expression.left), right = operand(expression.right);
	if (left && right && (left.key || right.key)) return { decl: method, receiver, left, right, op };
}

// A layout is only an allocation hint. FIELD_GET/SET additionally require a
// closed family of concrete allocations, stable data descriptors and exact
// values on every write. Never derive that proof from a structural annotation.
export function typedHeapSites(compiler, classes) {
	const { checker, primitiveLanguage: primitive } = compiler;
	const fields = new Map(), constructors = new Map(), uses = new Map(), roots = [], allocations = [];
	const classUses = new Map(), closed = new Set(), literalCallbacks = [];
	function kindOf(type) {
		return primitive.typeKind(type) || (type.flags & ts.TypeFlags.NumberLike ? NUMBER :
			type.flags & ts.TypeFlags.BooleanLike ? BOOL : 0);
	}
	const inputs = new Map(), moduleFields = new Map(), sharedInstances = new Map();
	let startupSuspends = false;
	function visit(node) {
		if ((ts.isAwaitExpression(node) || ts.isForOfStatement(node) && node.awaitModifier) &&
			!ts.findAncestor(node, ts.isFunctionLike)) startupSuspends = true;
		if (ts.isNewExpression(node)) allocations.push(node);
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
			(node.expression.name.text === 'map' || node.expression.name.text === 'reduce') &&
			ts.isArrayLiteralExpression(node.expression.expression)) literalCallbacks.push(node);
		if (binding(node) && node.initializer && !ts.isIdentifier(inner(node.initializer))) roots.push(node);
		if (ts.isIdentifier(node)) {
			// resolveSymbol follows the value side of shorthand properties too.
			const symbol = compiler.resolveSymbol(node);
			const decl = symbol?.valueDeclaration;
			if (decl && ts.isClassDeclaration(decl) && decl.name !== node && !ts.isTypeReferenceNode(node.parent)) {
				if (!classUses.has(decl)) classUses.set(decl, []);
				classUses.get(decl).push(node);
			}
			if (decl && decl.name !== node && (binding(decl) ||
				ts.isFunctionDeclaration(decl) && compiler.graph.functions.has(decl))) {
				if (!uses.has(symbol)) uses.set(symbol, []);
				uses.get(symbol).push(node);
			}
		}
		ts.forEachChild(node, visit);
	}
	for (const file of compiler.graph.files) visit(file);

	// Trace values, including loop counters, back to concrete scalar producers.
	// An assignment through a destructuring target, a parameter or a call with
	// only an annotated result does not provide that evidence.
	const scalars = new Map();
	function scalar(expr, depth = 0) {
		if (depth > 64) return 0;
		const node = inner(expr);
		if (ts.isNumericLiteral(node)) return primitive.context(node) || NUMBER;
		if (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) return BOOL;
		if (ts.isCallExpression(node)) {
			const symbol = checker.getSymbolAtLocation(node.expression);
			return primitive.trusted(symbol) ? primitive.nameKind(symbol.name) : 0;
		}
		if (ts.isPrefixUnaryExpression(node)) {
			if (node.operator === K.ExclamationToken) return BOOL;
			if (node.operator === K.MinusToken || node.operator === K.PlusToken) {
				const kind = scalar(node.operand, depth + 1);
				return kind === NUMBER ? primitive.context(node) || NUMBER : kind;
			}
		}
		if (!ts.isIdentifier(node)) return 0;
		const symbol = compiler.resolveSymbol(node), decl = symbol?.valueDeclaration;
		if (!decl || !binding(decl) || !decl.initializer) return 0;
		if (scalars.has(symbol)) return scalars.get(symbol);
		scalars.set(symbol, 0);
		const kind = scalar(decl.initializer, depth + 1);
		if (!kind || kind !== kindOf(checker.getTypeAtLocation(decl.name))) return 0;
		for (const use of uses.get(symbol) ?? []) {
			const target = outer(use);
			// A widened assertion may be the actual assignment target.
			if (asserted(target.parent) || ts.isAssignmentTarget(target) && !stableWrite(target, kind, depth)) return 0;
		}
		scalars.set(symbol, kind);
		return kind;
	}
	function shape(node, receiver, previous) {
		const own = new Map();
		if (ts.isObjectLiteralExpression(node)) {
			for (const field of node.properties) {
				if (!(ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) ||
					!(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) return;
				const key = field.name.text;
				if (!validKey(key) || own.has(key)) return;
				own.set(key, scalar(ts.isPropertyAssignment(field) ? field.initializer : field.name));
			}
		} else if (constructors.has(node)) {
			for (const [index, [key, kind]] of constructors.get(node).entries()) {
				const value = inputs.get(node)[index];
				const actual = receiver ? nextFieldKind(compiler, value, receiver, previous, { scalar, inner, keyOf }) : scalar(value);
				own.set(key, actual === kind ? kind : 0);
			}
		}
		if (own.size) return own;
	}
	function stableWrite(target, kind, depth = 0) {
		const parent = target.parent;
		if (update(parent)) return kind !== BOOL;
		// In an assignment pattern, x = fallback gets its actual value from
		// the destructured source. A numeric fallback alone proves nothing.
		if (!ts.isBinaryExpression(parent) || parent.left !== target || ts.isAssignmentTarget(parent)) return false;
		const op = parent.operatorToken.kind;
		return (op === K.EqualsToken || kind !== BOOL && [K.PlusEqualsToken, K.MinusEqualsToken,
			K.AsteriskEqualsToken, K.SlashEqualsToken, K.PercentEqualsToken].includes(op)) &&
			scalar(parent.right, depth + 1) === kind;
	}
	// A sealed body has no prototype or dynamic property table. Every alias
	// must use exact scalar field operations, even on optional reads.
	const sealed = new Set(), localRecords = new Map(), projections = new Map(), counts = new Map();
	function prove(root) {
		const own = shape(inner(root.initializer));
		if (!own) return;
		const pending = [root], seen = new Set(), sites = [], instances = [inner(root.initializer)];
		const projected = [], localReads = [];
		// A local record can contain references without becoming a heap
		// layout. Keep the original reference in its own rooted register,
		// only for a plain literal with no replacement of that slot.
		const literal = instances[0], refs = new Map();
		// Managed class fields have a known own data descriptor but no
		// scalar proof. They must never become FIELD_GET/SET or raw words.
		const managed = new Set(), managedSites = [];
		for (const [key, kind] of constructors.get(literal) ?? []) if (kind === 13) managed.add(key);
		if (ts.isObjectLiteralExpression(literal) && own.size <= 8) {
			for (const field of literal.properties) {
				if (own.get(field.name.text) || !ts.isPropertyAssignment(field)) continue;
				const value = inner(field.initializer);
				if (ts.isStringLiteralLike(value)) refs.set(field.name.text, 'text');
				else if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) ||
					ts.isNewExpression(value) && compiler.bufferLanguage?.isType(checker.getTypeAtLocation(value)))
					refs.set(field.name.text, 'object');
			}
		}
		// A closed module literal has the same own data descriptors as a
		// copy-only constructor. Keep references traced in the mixed body.
		const sharedLiteral = ts.isObjectLiteralExpression(literal) && ts.isVariableStatement(root.parent.parent) &&
			ts.isSourceFile(root.parent.parent.parent) && compiler.asyncLanguage.captured.has(compiler.resolveSymbol(root.name));
		if (sharedLiteral && refs.size < own.size) for (const key of refs.keys()) managed.add(key);
		let observesPrototype = false;
		let exact = [...own.values()].every(Boolean);
		for (const decl of pending) {
			if (ts.isVariableStatement(decl.parent.parent) &&
				decl.parent.parent.modifiers?.some(m => m.kind === K.ExportKeyword)) return;
			const symbol = compiler.resolveSymbol(decl.name);
			if (symbol?.declarations?.length !== 1 || seen.has(symbol)) return;
			seen.add(symbol);
			for (const use of uses.get(symbol) ?? []) {
				const target = outer(use), access = target.parent;
				if (binding(access) && access.initializer === target) {
					pending.push(access);
					continue;
				}
				// A reassigned local may be a different instance on each pass.
				// Require another fresh allocation with the same own fields.
				if (ts.isBinaryExpression(access) && access.left === target && access.operatorToken.kind === K.EqualsToken &&
					ts.isExpressionStatement(access.parent)) {
					instances.push(inner(access.right));
					const other = shape(inner(access.right), symbol, own);
					if (!other || other.size !== own.size) return;
					for (const [key, kind] of own) if (other.get(key) !== kind) return;
					continue;
				}
				if (ts.isBinaryExpression(access)) {
					const op = access.operatorToken.kind;
					if (op === K.InstanceOfKeyword) observesPrototype = true;
					if (op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken || op === K.InstanceOfKeyword) continue;
				}
				if (ts.isCallExpression(access)) {
					const plan = projection(compiler, access, target, own);
					if (!plan || (counts.get(plan.decl) ?? 0) + projected.length >= 2) return;
					projected.push([access, plan]);
					continue;
				}
				const key = keyOf(access);
				if (!key || access.expression !== target) return;
				if (!own.has(key)) {
					const method = methodSites.get(access)?.method, call = access.parent;
					if (!method || !ts.isCallExpression(call) || call.expression !== access ||
						(counts.get(method) ?? 0) + projected.length >= 2) return;
					const plan = methodProjection(compiler, call, method, target, own, scalar);
					if (!plan) return;
					projected.push([call, plan]);
					continue;
				}
				const property = outer(access), parent = property.parent;
				if (asserted(parent) ||
					ts.isDeleteExpression(parent) || ts.isCallExpression(parent) && parent.expression === property ||
					ts.isTaggedTemplateExpression(parent) && parent.tag === property) return;
				const kind = own.get(key);
				if (!kind) {
					const managedField = managed.has(key);
					const ref = refs.get(key);
					if ((managedField || ref && !ts.isAssignmentTarget(property)) && !chainRead(access)) {
						const type = checker.getTypeAtLocation(target), field = checker.getPropertyOfType(type, key);
						if (!type.isUnion() && compiler.libraryLanguage.object(type) && !compiler.libraryLanguage.array(type) &&
							field && !(field.flags & ts.SymbolFlags.Optional)) {
							const actual = checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration ?? access);
							if (managedField) {
								if (!kindOf(actual) && actual.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Object))
									managedSites.push([access, { key }]);
							} else if (actual.flags & (ref === 'text' ? ts.TypeFlags.StringLike : ts.TypeFlags.Object))
								localReads.push([access, { key }]);
						}
					}
					continue;
				}
				if (ts.isAssignmentTarget(property) && !stableWrite(property, kind)) return;
				const type = checker.getTypeAtLocation(target), field = checker.getPropertyOfType(type, key);
				if (chainRead(access) || type.isUnion() || !field || field.flags & ts.SymbolFlags.Optional ||
					!compiler.libraryLanguage.object(type) || compiler.libraryLanguage.array(type) ||
					kindOf(checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration ?? access)) !== kind) {
					exact = false;
					continue;
				}
				sites.push([access, { key, kind }]);
			}
		}
		for (const [access, field] of sites) fields.set(access, field);
		for (const [call, plan] of projected) {
			projections.set(call, plan);
			counts.set(plan.decl, (counts.get(plan.decl) ?? 0) + 1);
		}
		if (exact && !observesPrototype && instances.length > 1 && own.size <= 8)
			carriedClasses(compiler, root, pending, sites, localRecords, uses, { inner, outer });
		// A block-local record can share its field slots with aliases in
		// this activation. Count the reference that initializes each alias
		// and reject identity tests, constructor escapes and rebinding.
		// Stay out of catch/finally and resumable scopes. A duplicated
		// finalizer or a resumed function can have a different local frame.
		const references = uses.get(compiler.resolveSymbol(root.name)) ?? [];
		// Scalar replacement requires a single activation. Shared instances
		// retain an actual layout and pass their reference to proven consumers.
		// A mixed constructor can use ordinary rooted registers as long
		// as every actual use is accounted for. The managed fields stay
		// in their original slots, even when a later assignment replaces one.
		const mixedClass = managed.size && [...own].every(([key, kind]) => kind || managed.has(key));
		const directSites = mixedClass ? [...sites, ...managedSites] : sites;
		const hasWrites = directSites.some(([site]) => ts.isAssignmentTarget(outer(site)));
		if (!startupSuspends && (exact || mixedClass) && !observesPrototype && instances.length === 1 &&
			own.size <= 8 && directSites.length && root.parent.flags & ts.NodeFlags.Const &&
			ts.isVariableStatement(root.parent.parent) && ts.isSourceFile(root.parent.parent.parent)) {
			if (compiler.asyncLanguage.captured.has(compiler.resolveSymbol(root.name))) {
				// Immutable module literals are handled separately by moduleLiterals.
				if (ts.isNewExpression(literal) || sharedLiteral && hasWrites)
					sharedInstances.set(root, { node: literal, pending, directSites, managedSites, mixedClass });
			} else if (hasWrites && pending.length === 1 && references.length === directSites.length &&
				directSites.every(([access]) => access.getSourceFile() === root.getSourceFile() && access.pos >= root.end &&
				ts.isIdentifier(access.expression) && !ts.findAncestor(access, parent =>
					ts.isFunctionLike(parent) || ts.isClassLike(parent) || ts.isTryStatement(parent))))
				moduleFields.set(root, { node: instances[0], keys: [...own.keys()], sites: directSites });
		}
		const localSites = localReads.length ? [...directSites, ...localReads] : directSites;
		// All recorded reads and writes must be accounted for. Never add
		// reference slots to the scalar-only heap fallback.
		if ((exact || mixedClass || localReads.length && [...own].every(([key, kind]) => kind || refs.has(key))) &&
			!observesPrototype && instances.length === 1 && own.size <= 8 && references.length &&
			ts.isVariableStatement(root.parent.parent) && ts.isBlock(root.parent.parent.parent)) {
			const owner = ts.findAncestor(root, ts.isFunctionLike);
			const local = node => ts.findAncestor(node, parent => ts.isFunctionLike(parent) || ts.isClassLike(parent)) === owner &&
				!ts.findAncestor(node, ts.isTryStatement);
			let count = 0;
			// Each link was discovered only through an initializer that reads
			// the previous binding. A let is eligible only without rebinding.
			// Prove initialization order separately for each alias, including
			// declarations sharing a statement or inside a nested loop.
			const stable = decl => {
				const symbol = compiler.resolveSymbol(decl.name);
				const reads = uses.get(symbol) ?? [];
				count += reads.length;
				return ts.isVariableStatement(decl.parent.parent) && ts.isBlock(decl.parent.parent.parent) &&
					local(decl) && !compiler.asyncLanguage.captured.has(symbol) &&
					reads.every(read => read.pos >= decl.end && !ts.isAssignmentTarget(outer(read)) && local(read));
			};
			if (owner && !owner.asteriskToken && !owner.modifiers?.some(m => m.kind === K.AsyncKeyword) &&
				pending.every(stable) && count === localSites.length + projected.length + pending.length - 1 &&
				localSites.every(([access]) => ts.isIdentifier(access.expression)))
				localRecords.set(root, { node: instances[0], keys: [...own.keys()], sites: localSites, projected,
					aliases: pending.slice(1) });
		}
		if (!observesPrototype) for (const node of instances) {
			if (constructors.has(node)) closed.add(node);
			if (exact) sealed.add(node);
		}
	}
	const planFor = constructorPlans(compiler, classes, classUses, kindOf, scalar, validKey);
	for (const node of allocations) {
		const plan = planFor(node);
		if (!plan) continue;
		constructors.set(node, plan.fields);
		inputs.set(node, plan.inputs);
	}
	// A captured const is a value when every closure is created after its
	// initializer in the same activation. Hoisted declarations, deeper
	// captures, class environments and TDZ reads keep the shared cell.
	// Only copy exact scalar producers into escaping closures. The separate
	// module proof below may also forward a non-escaping instance reference.
	const copiedCaptures = new Set();
	for (const symbol of compiler.asyncLanguage.captured) {
		const decl = symbol.valueDeclaration, reads = uses.get(symbol);
		if (!decl || !binding(decl) || !(decl.parent.flags & ts.NodeFlags.Const) ||
			!decl.initializer || !reads?.length || !scalar(decl.name)) continue;
		const statement = decl.parent.parent, block = statement.parent;
		if (!ts.isVariableStatement(statement) || !ts.isBlock(block)) continue;
		const owner = ts.findAncestor(block, ts.isFunctionLike);
		if (!owner || ts.isClassElement(owner)) continue;
		if (reads.every(read => {
			if (read.pos < statement.end || ts.isAssignmentTarget(outer(read))) return false;
			let nested = false;
			for (let node = read.parent; node; node = node.parent) {
				if (node === block) return true;
				if (ts.isClassLike(node)) return false;
				if (!ts.isFunctionLike(node)) continue;
				if (nested || node.pos < statement.end ||
					!(ts.isArrowFunction(node) || ts.isFunctionExpression(node))) return false;
				nested = true;
			}
			return false;
		})) copiedCaptures.add(symbol);
	}
	const numberProducer = node => scalar(node) === NUMBER;
	const methodSites = directMethodSites(compiler, classes.records, numberProducer);
	for (const root of roots) prove(root);
	if (constructors.size) retainedClasses(compiler, roots, {
		inner, outer, asserted, keyOf, chainRead, kindOf, stableWrite, shape, uses, fields, closed, sealed,
	});
	// Only unobservable storage may lose Array's holes and named properties.
	// All aliases must retain the same plain number element type. A cast,
	// opaque callback, spread, export or use by a reflective API cancels the whole
	// allocation. Check scalar provenance independently of the declaration.
	const lists = new Set(), listLoops = new Set(), listMaps = new Set(), listReductions = new Set(), listPops = new Set(), listPushes = new Set();
	function registerCallback(call) {
		if (call.expression.name.text === 'reduce') {
			listReductions.add(call);
			return;
		}
		listMaps.add(call);
		// An immediately consumed map result cannot escape or acquire holes.
		const access = outer(call).parent;
		if (ts.isPropertyAccessExpression(access) && access.name.text === 'reduce' && !chainRead(access) &&
			ts.isCallExpression(access.parent) && access.parent.expression === access &&
			numberCallback(compiler, access.parent, numberProducer)) {
			lists.add(call);
			listReductions.add(access.parent);
		}
	}
	function denseLiteral(node) {
		return ts.isArrayLiteralExpression(node) && node.elements.every(item => scalar(item) === NUMBER);
	}
	function proveNumberList(root) {
		const literal = inner(root.initializer);
		if (!listMaps.has(literal) && !denseLiteral(literal)) return;
		const aliases = [root], seen = new Set(), loops = [], callbacks = [], pops = [], pushes = [];
		// A nested push of the same list also produces an ordinary Number.
		// Delay membership checking until the complete alias set is known.
		const required = new Set();
		function numeric(value, depth = 0) {
			if (depth > 16) return false;
			const node = inner(value);
			if (scalar(node) === NUMBER) return true;
			if (ts.isCallExpression(node) && !ts.isOptionalChain(node) &&
				ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'push' &&
				ts.isIdentifier(node.expression.expression)) {
				required.add(compiler.resolveSymbol(node.expression.expression));
				return true;
			}
			return ts.isBinaryExpression(node) &&
				[K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken].includes(node.operatorToken.kind) &&
				!primitive.kind(node) && !primitive.context(node) &&
				numeric(node.left, depth + 1) && numeric(node.right, depth + 1);
		}
		for (const declaration of aliases) {
			if (!(declaration.parent.flags & ts.NodeFlags.Const) ||
				declaration.parent.parent.modifiers?.some(m => m.kind === K.ExportKeyword)) return;
			const type = checker.getTypeAtLocation(declaration.name);
			if (!checker.isArrayType(type) || kindOf(checker.getIndexTypeOfType(type, ts.IndexKind.Number)) !== NUMBER) return;
			const symbol = compiler.resolveSymbol(declaration.name);
			if (symbol?.declarations?.length !== 1 || seen.has(symbol)) return;
			seen.add(symbol);
			for (const use of uses.get(symbol) ?? []) {
				const target = outer(use), access = target.parent;
				if (binding(access) && access.initializer === target) {
					aliases.push(access);
					continue;
				}
				if (ts.isForOfStatement(access) && !access.awaitModifier && access.expression === target) {
					loops.push(access);
					continue;
				}
				if (access.expression !== target || chainRead(access) ||
					!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return;
				const key = keyOf(access), prop = outer(access), parent = prop.parent;
				if (asserted(parent) || ts.isDeleteExpression(parent)) return;
				if (key === 'map' || key === 'reduce') {
					if (!ts.isPropertyAccessExpression(access) || !ts.isCallExpression(parent) || parent.expression !== access ||
						!numberCallback(compiler, parent, numberProducer)) return;
					callbacks.push(parent);
					continue;
				}
				if (key === 'push' || key === 'pop' || key === 'at') {
					if (!ts.isPropertyAccessExpression(access) || !ts.isCallExpression(parent) || parent.expression !== access ||
						parent.arguments.some(ts.isSpreadElement)) return;
					if (key === 'push' && parent.arguments.some(arg => !numeric(arg))) return;
					if (key === 'pop' && !parent.arguments.length && !ts.isOptionalChain(parent)) pops.push(parent);
					if (key === 'push' && parent.arguments.length === 1 && !ts.isOptionalChain(parent)) pushes.push(parent);
					continue;
				}
				if (key !== 'length') {
					if (!ts.isElementAccessExpression(access)) return;
					const index = checker.getTypeAtLocation(access.argumentExpression);
					if (!(index.flags & ts.TypeFlags.NumberLike) && !primitive.typeKind(index)) return;
				}
				if (ts.isAssignmentTarget(prop) && !(ts.isBinaryExpression(parent) && parent.left === prop &&
					parent.operatorToken.kind === K.EqualsToken && !ts.isAssignmentTarget(parent) && scalar(parent.right) === NUMBER)) return;
			}
		}
		for (const symbol of required) if (!seen.has(symbol)) return;
		lists.add(literal);
		for (const loop of loops) listLoops.add(loop);
		for (const call of pops) listPops.add(call);
		for (const call of pushes) listPushes.add(call);
		for (const call of callbacks) registerCallback(call);
	}
	for (const call of literalCallbacks) {
		const literal = call.expression.expression;
		if (!chainRead(call.expression) && denseLiteral(literal) && numberCallback(compiler, call, numberProducer)) {
			lists.add(literal);
			registerCallback(call);
		}
	}
	for (const root of roots) proveNumberList(root);
	const heap = { constructors, inputs, methodSites, fields, sealed, copiedCaptures, localRecords, moduleFields, fieldCalls: projections, lists, listLoops, listMaps, listReductions, listPops, listPushes, numberProducer,
		...eraseDataClasses(compiler, classUses, constructors, closed) };
	heap.moduleReceivers = new Map();
	heap.moduleRecords = new Set();
	heap.moduleAliases = new Map();
	heap.managedFields = new Map();
	for (const [root, { node, pending, directSites, managedSites, mixedClass }] of sharedInstances) {
		if (!sealed.has(node) && !mixedClass) continue;
		const consumers = moduleConsumers(compiler, root, pending, directSites, uses);
		if (!consumers) continue;
		if (ts.isObjectLiteralExpression(node)) heap.moduleRecords.add(node);
		// A class may keep its prototype for other instances. Reserve this
		// constructor's ordinary layout without erasing the class binding.
		else if (!heap.layouts.has(node) && !reserveLayout(compiler, constructors.get(node))) continue;
		const symbol = compiler.resolveSymbol(root.name);
		for (const [site, field] of managedSites) heap.managedFields.set(site, field);
		copiedCaptures.add(symbol);
		for (const alias of pending.slice(1)) heap.moduleAliases.set(alias, symbol);
		for (const fn of consumers) {
			if (!heap.moduleReceivers.has(fn)) heap.moduleReceivers.set(fn, new Set());
			heap.moduleReceivers.get(fn).add(symbol);
		}
	}
	heap.projections = projectClasses(compiler, heap, {
		classUses, uses, scalar, kindOf, stableWrite, inert, keyOf, chainRead, outer,
	});
	heap.scalarReceivers = scalarReceivers(compiler, heap, roots, uses, { scalar, kindOf, chainRead, planFor, outer, asserted });
	return heap;
}
