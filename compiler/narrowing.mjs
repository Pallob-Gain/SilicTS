// SilicTS validity of TypeScript's flow narrowing. Project license not selected.
import path from 'node:path';
import ts from 'typescript';
import { presentType } from './optional-types.mjs';

const K = ts.SyntaxKind;
const unparen = node => { while (ts.isParenthesizedExpression(node)) node = node.expression; return node; };
const inside = (node, scope) => !!scope && !!ts.findAncestor(node, parent => parent === scope);
const isFunction = node => ts.isFunctionLike(node) && !ts.isCallSignatureDeclaration(node) && !ts.isConstructSignatureDeclaration(node);
const functionOwner = node => ts.findAncestor(node.parent, isFunction);
const isLoop = node => ts.isIterationStatement(node, false);
const isWrite = node => ts.isBinaryExpression(node) && node.operatorToken.kind >= K.FirstAssignment && node.operatorToken.kind <= K.LastAssignment;
const isStep = node => (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [K.PlusPlusToken, K.MinusMinusToken].includes(node.operator);
const isAccess = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
const isChoice = node => ts.isBinaryExpression(node) && [K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken].includes(node.operatorToken.kind);
const isComparison = node => ts.isBinaryExpression(node) &&
	[K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken].includes(node.operatorToken.kind);
const isCondition = (node, parent) => (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === node ||
	(ts.isForStatement(parent) || ts.isConditionalExpression(parent)) && parent.condition === node;
const items = type => type.isUnion() ? type.types : [type];
const walk = (node, callback) => { callback(node); ts.forEachChild(node, child => walk(child, callback)); };
const isEmpty = node => node.kind === K.NullKeyword || ts.isIdentifier(node) && node.text === 'undefined';

/** The symbol, declaration and type of a variable, property or element without flow narrowing. */
export function declaredRead(checker, node) {
	const element = ts.isElementAccessExpression(node), number = checker.getNumberType();
	const name = ts.isPropertyAccessExpression(node) ? node.name : node;
	let symbol = ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node ?
		checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(name);
	if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
	const owner = isAccess(node) ? presentType(checker, node.expression) : undefined;
	const key = element ? checker.getTypeAtLocation(node.argumentExpression) : undefined;
	if (!symbol && key?.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)) symbol = checker.getPropertyOfType(owner, String(key.value));
	const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
	if (symbol && !(declaration && owner && ts.isIndexSignatureDeclaration(declaration)))
		return { symbol, declaration, type: checker.getTypeOfSymbolAtLocation(symbol, declaration ?? node) };
	if (!owner) return {};
	// The index of an SDK list has a machine type of its own.
	const signatures = checker.getIndexInfosOfType(owner), text = info => !!(info.keyType.flags & ts.TypeFlags.String);
	const signature = key && checker.isTypeAssignableTo(key, number) && signatures.find(info => !text(info)) || signatures.find(text);
	return { symbol, declaration, type: signature?.type ?? (declaration && checker.getTypeOfSymbolAtLocation(symbol, declaration)) };
}
const isOptional = symbol => !!(symbol?.flags & ts.SymbolFlags.Optional);
const fullType = (checker, { symbol, type }) => isOptional(symbol) ? checker.getNullableType(type, ts.TypeFlags.Undefined) : type;
/** The type that a guard found by `retest` has to test. */
export const guardType = (checker, node) => fullType(checker, declaredRead(checker, node));

// Built-in types whose calls run no application code for plain arguments.
const inert = new Set(['console', 'Math', 'String', 'StringConstructor', 'Number', 'NumberConstructor', 'BooleanConstructor',
	'Array', 'ReadonlyArray', 'Map', 'ReadonlyMap', 'Set', 'ReadonlySet']);
const plain = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike |
	ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;

// The statements after `node` in the list that holds it, or itself.
function* following(node) {
	const list = ts.isBlock(node.parent) || ts.isSourceFile(node.parent) || ts.isCaseOrDefaultClause(node.parent) ? node.parent.statements : undefined;
	if (list?.includes(node)) yield* list.slice(list.indexOf(node));
	else if (ts.isStatement(node)) yield node;
}
function jumpTarget(jump) {
	return ts.findAncestor(jump.parent, parent => jump.label ? ts.isLabeledStatement(parent) && parent.label.text === jump.label.text :
		isLoop(parent) || ts.isBreakStatement(jump) && ts.isSwitchStatement(parent));
}
// Whether a `try` between the statement and `scope` can go on in its handler
// or, for every other jump, in its `finally` block.
const caught = (node, scope, thrown) => {
	for (let at = node; at && !isFunction(at); at = at.parent) {
		if (ts.isTryStatement(at) && (thrown || at.finallyBlock)) return true;
		if (at === scope) return false;
	}
	return false;
};
/** Whether a statement always leaves `scope`, which holds it. `back` also asks for the next pass of a loop. */
function leaves(statement, scope, back) {
	if (ts.isBlock(statement)) return statement.statements.some(child => leaves(child, scope, back));
	if (ts.isIfStatement(statement)) return !!statement.elseStatement && leaves(statement.thenStatement, scope, back) && leaves(statement.elseStatement, scope, back);
	if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return !caught(statement, scope, ts.isThrowStatement(statement));
	if (ts.isBreakStatement(statement) || ts.isContinueStatement(statement)) {
		const target = jumpTarget(statement);
		return !!target && inside(scope, target) && !(back && ts.isContinueStatement(statement) && target === scope) && !caught(statement, scope, false);
	}
	return false;
}

/**
 * Whether the type that TypeScript shows for a read can be out of date. It
 * keeps the narrowing of a property, an element and a variable that a closure
 * writes across a call, although the call can change the value. TypeScript
 * follows every store to the same reference itself.
 */
export class NarrowingCheck {
	/** Guards that test a value again. Each names the read whose narrowing is out of date. */
	retested = new Map();
	constructor(sound) { this.sound = sound; this.checker = sound.checker; }

	matcher(node, owner) {
		const root = expression => {
			while (isAccess(expression) || ts.isNonNullExpression(expression) || ts.isParenthesizedExpression(expression)) expression = expression.expression;
			return ts.isIdentifier(expression) ? this.sound.types.symbol(expression) : expression.kind === K.ThisKeyword ? 'this' : expression;
		};
		const text = node.getText(), base = root(node);
		return other => other.kind === node.kind && other.getText() === text && functionOwner(other) === owner && root(other) === base;
	}
	// Whether every path from the test to the read passes its result.
	dominates(test, node) {
		for (let at = test, control = at.parent; control && !isFunction(control); at = control, control = control.parent) {
			if (inside(node, at)) return false;
			if (isChoice(control)) { if (control.left === at && inside(node, control.right)) return true; continue; }
			if (ts.isConditionalExpression(control) && control.condition === at) { if (inside(node, control)) return true; continue; }
			if (ts.isSwitchStatement(control)) return control.expression === at && inside(node, control.caseBlock);
			if (!ts.isStatement(control)) continue;
			if (!isCondition(at, control)) return false;
			if (inside(node, control)) return true;
			if (!inside(node, control.parent)) return false;
			if (!ts.isIfStatement(control)) {
				// The condition has the last word unless the loop breaks.
				let jumps = false;
				walk(control, child => { if (ts.isBreakStatement(child) && jumpTarget(child) === control) jumps = true; });
				return !jumps;
			}
			return [control.thenStatement, control.elseStatement].some(branch => branch && leaves(branch, control.parent, false));
		}
		return false;
	}
	// The test that `read` belongs to and what remains of the declared type.
	testOf(read, declared) {
		const { checker } = this, empty = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
		let at = read, parent = at.parent;
		while (ts.isParenthesizedExpression(parent)) { at = parent; parent = at.parent; }
		const without = flags => items(declared).filter(item => !(item.flags & flags));
		if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.InstanceOfKeyword && parent.left === at) {
			const type = checker.getTypeAtLocation(parent.right).getProperty('prototype');
			return { test: parent, left: type && [checker.getTypeOfSymbolAtLocation(type, parent.right)] };
		}
		if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.InKeyword && parent.right === at || ts.isSwitchStatement(parent) && parent.expression === at) return { test: at };
		if (isComparison(parent)) {
			const other = unparen(parent.left === at ? parent.right : parent.left);
			if (!isEmpty(other)) return { test: parent };
			const loose = [K.EqualsEqualsToken, K.ExclamationEqualsToken].includes(parent.operatorToken.kind);
			return { test: parent, left: without(loose ? empty : other.kind === K.NullKeyword ? ts.TypeFlags.Null : ts.TypeFlags.Undefined | ts.TypeFlags.Void) };
		}
		if (ts.isCallExpression(parent) && parent.arguments.includes(at)) {
			const signature = checker.getResolvedSignature(parent);
			if (signature && checker.getTypePredicateOfSignature(signature)) return { test: parent };
			return;
		}
		while (ts.isTypeOfExpression(parent) || ts.isParenthesizedExpression(parent)) { at = parent; parent = at.parent; }
		if (at.kind === K.TypeOfExpression || ts.isParenthesizedExpression(at) && ts.isTypeOfExpression(unparen(at))) return isComparison(parent) ? { test: parent } : undefined;
		return this.sound.isFreshGuardRead(read) ? { test: at, left: without(empty) } : undefined;
	}
	// Whether a constructor of the program can change anything but its object.
	constructs(node, seen = new Set()) {
		const decl = ts.isIdentifier(node.expression) && this.sound.types.symbol(node.expression)?.valueDeclaration;
		// A built-in constructor can call its argument, as Promise does.
		if (decl && decl.getSourceFile().isDeclarationFile)
			return !!node.arguments?.some(arg => ts.isSpreadElement(arg) || this.checker.getTypeAtLocation(arg).getCallSignatures().length);
		if (!decl || !ts.isClassLike(decl)) return true;
		if (seen.has(decl)) return false;
		seen.add(decl);
		let effects = false;
		const check = child => {
			if (isFunction(child) && !ts.isConstructorDeclaration(child)) return;
			if (ts.isCallExpression(child) && child.expression.kind !== K.SuperKeyword) effects = true;
			if (isWrite(child) && !(ts.isPropertyAccessExpression(child.left) && child.left.expression.kind === K.ThisKeyword)) effects = true;
			if (isAccess(child) && this.sound.memberSymbol(child)?.declarations?.some(ts.isAccessor)) effects = true;
			if (ts.isNewExpression(child) && this.constructs(child, seen)) effects = true;
			ts.forEachChild(child, check);
		};
		for (const member of decl.members) if (ts.isConstructorDeclaration(member) || ts.isPropertyDeclaration(member)) check(member);
		const base = decl.heritageClauses?.find(clause => clause.token === K.ExtendsKeyword)?.types[0];
		return effects || !!base && this.constructs(base, seen);
	}
	// Whether a built-in call can neither reach application code nor change a field.
	inert(call) {
		const { checker, sound } = this;
		let declaration = checker.getResolvedSignature(call)?.declaration;
		if (declaration && ts.isFunctionTypeNode(declaration) && ts.isPropertySignature(declaration.parent)) declaration = declaration.parent;
		const { primitiveFile } = sound.options, file = declaration?.getSourceFile();
		if (!file?.isDeclarationFile || !primitiveFile || path.relative(path.dirname(primitiveFile), file.fileName).startsWith('..')) return false;
		const isPlain = type => items(type).every(item => item.flags & plain || sound.types.nativeKind(item));
		if (!call.arguments.every(arg => !ts.isSpreadElement(arg) && isPlain(checker.getTypeAtLocation(arg)))) return false;
		if (path.resolve(file.fileName) === path.resolve(primitiveFile)) return true;
		const owner = ts.isTypeLiteralNode(declaration.parent) ? declaration.parent.parent : declaration.parent;
		if (!(ts.isInterfaceDeclaration(owner) || ts.isVariableDeclaration(owner)) || !inert.has(owner.name.text)) return false;
		// The text of a list can come from its elements.
		if (!['join', 'toString', 'toLocaleString'].includes(declaration.name?.text)) return true;
		const receiver = checker.getTypeAtLocation(call.expression.expression);
		return isPlain(receiver) || checker.getIndexInfosOfType(receiver).every(info => isPlain(info.type));
	}
	// Whether a candidate can change the value of a reference with these keys.
	// They are undefined for a reference to an element or a built-in member.
	changes(candidate, keys) {
		const { sound } = this;
		if (ts.isCallExpression(candidate)) return candidate.expression.kind !== K.SuperKeyword && !(keys && this.inert(candidate));
		if (ts.isNewExpression(candidate)) return this.constructs(candidate);
		if (ts.isAwaitExpression(candidate) || ts.isYieldExpression(candidate)) return true;
		// Only the iterator of a list runs no application code.
		if (ts.isForOfStatement(candidate)) return !!candidate.awaitModifier || !sound.isArray(candidate.expression);
		if (isAccess(candidate) && sound.memberSymbol(candidate)?.declarations?.some(ts.isGetAccessorDeclaration)) return true;
		const target = isWrite(candidate) ? unparen(candidate.left) : isStep(candidate) ? unparen(candidate.operand) : ts.isDeleteExpression(candidate) ? unparen(candidate.expression) : undefined;
		if (!target || ts.isIdentifier(target)) return false;
		if (keys && ts.isElementAccessExpression(target) && sound.isArray(target.expression)) return false;
		if (!ts.isPropertyAccessExpression(target) || !keys || keys.has(target.name.text)) return true;
		// A data field of another name is another slot, whatever the object is.
		const decl = sound.memberSymbol(target)?.valueDeclaration;
		return !decl || !ts.isPropertyDeclaration(decl) && !ts.isParameter(decl);
	}
	/** Whether a call or store can lie between the test and the read. */
	outdated(node, read, narrowed) {
		const { declaration } = read, declared = fullType(this.checker, read);
		const owner = functionOwner(node), scope = owner?.body ?? node.getSourceFile(), end = node.getStart();
		const matches = this.matcher(node, owner);
		let keys = new Set();
		for (let at = node; isAccess(at) || ts.isNonNullExpression(at) || ts.isParenthesizedExpression(at); at = at.expression) {
			if (!isAccess(at)) continue;
			const member = ts.isPropertyAccessExpression(at) && this.sound.memberSymbol(at)?.valueDeclaration;
			if (!member || member.getSourceFile().isDeclarationFile) { keys = undefined; break; }
			keys.add(at.name.text);
		}
		const own = candidate => isWrite(candidate) && matches(unparen(candidate.left)) || isStep(candidate) && matches(unparen(candidate.operand));
		let start = declaration && declaration.getSourceFile() === node.getSourceFile() && declaration.getEnd() < end && inside(declaration, scope) ? declaration.getEnd() : scope.getStart();
		walk(scope, candidate => {
			if (candidate.getEnd() >= end || functionOwner(candidate) !== owner) return;
			// The last store on every path gives the type.
			if (own(candidate) && ts.isExpressionStatement(candidate.parent) && inside(node, candidate.parent.parent) && !ts.isIfStatement(candidate.parent.parent) &&
				!isLoop(candidate.parent.parent) && !ts.isCaseOrDefaultClause(candidate.parent.parent)) start = Math.max(start, candidate.getEnd());
			if (matches(candidate)) {
				const found = this.testOf(candidate, declared);
				// A test of an outdated value has to prove the whole type.
				if (found && this.dominates(found.test, node) && (!this.retested.has(candidate) ||
					found.left?.every(item => this.checker.isTypeAssignableTo(item, narrowed)))) start = Math.max(start, found.test.getEnd());
			} else if (isComparison(candidate) && this.dominates(candidate, node) && [candidate.left, candidate.right].some(side => {
				// A discriminant. Its receiver is a read with a check of its own.
				let read = false;
				walk(side, child => { if (isAccess(child) && matches(unparen(child.expression))) read = true; });
				return read;
			})) start = Math.max(start, candidate.getEnd());
			else if (ts.isSwitchStatement(candidate.parent) && candidate.parent.expression === candidate && isAccess(unparen(candidate)) &&
				matches(unparen(unparen(candidate).expression)) && this.dominates(candidate, node)) start = Math.max(start, candidate.getEnd());
		});
		// A loop around the read, but not around the test, repeats its body.
		let loop;
		for (let parent = node.parent; parent && parent !== scope.parent && !isFunction(parent); parent = parent.parent)
			if (isLoop(parent) && parent.getStart() >= start) loop = parent;
		// The last part of a `for` runs after the body.
		const step = ts.findAncestor(node, parent => isFunction(parent) ? 'quit' : !!parent.parent && ts.isForStatement(parent.parent) && parent.parent.incrementor === parent);
		let changed = false;
		const visit = candidate => {
			// TypeScript follows a store to the same reference on every path.
			if (changed || own(candidate) || isFunction(candidate) && candidate !== owner) return;
			const before = candidate.getStart() >= start && candidate.getEnd() <= end, repeated = loop && inside(candidate, loop) && candidate !== loop;
			const body = step && inside(candidate, step.parent.statement) && this.repeats(candidate, step.parent);
			if ((before && this.reaches(candidate, node) || repeated && this.repeats(candidate, loop) || body) && this.changes(candidate, keys)) changed = true;
			ts.forEachChild(candidate, visit);
		};
		visit(scope);
		return changed;
	}
	// Whether control can go from an earlier candidate on to the read.
	reaches(candidate, node) {
		for (let at = candidate, parent = at.parent; parent; at = parent, parent = parent.parent) {
			if (inside(node, parent)) {
				if (ts.isIfStatement(parent) && at !== parent.expression || ts.isConditionalExpression(parent) && at !== parent.condition) return false;
				return true;
			}
			const common = ts.findAncestor(parent, scope => inside(node, scope));
			if (ts.isReturnStatement(parent) && !caught(parent, common, false)) return false;
			for (const statement of following(at)) if (leaves(statement, common, false)) return false;
		}
		return true;
	}
	repeats(candidate, loop) {
		for (let at = candidate, parent = at.parent; at !== loop; at = parent, parent = parent.parent) {
			if (ts.isReturnStatement(parent) && !caught(parent, loop, false)) return false;
			for (const statement of following(at)) if (leaves(statement, loop, true)) return false;
		}
		return true;
	}
	/**
	 * A guard reads the value again, so its test is right with the declared
	 * type. The result can still show the lost part: `flag && other` is then
	 * undefined where TypeScript promises a Boolean. Only a condition hides it.
	 */
	retest(node, read) {
		const { checker } = this, declared = fullType(checker, read);
		let at = node, parent = at.parent, value = true;
		while (ts.isParenthesizedExpression(parent) || ts.isTypeOfExpression(parent) || ts.isPrefixUnaryExpression(parent) && parent.operator === K.ExclamationToken) {
			if (!ts.isParenthesizedExpression(parent)) value = false;
			at = parent; parent = at.parent;
		}
		const nodes = [node];
		// A test gives a Boolean or selects a branch.
		const tests = !value || isCondition(at, parent) || isComparison(parent) || ts.isSwitchStatement(parent) && parent.expression === at;
		if (!tests) {
			if (!isChoice(parent)) return false;
			const left = parent.left === at, choice = parent;
			while (isChoice(parent) || ts.isParenthesizedExpression(parent)) {
				nodes.push(parent);
				at = parent; parent = at.parent;
			}
			if (!isCondition(at, parent) && !(ts.isPrefixUnaryExpression(parent) && parent.operator === K.ExclamationToken)) {
				if (!left || choice.operatorToken.kind === K.AmpersandAmpersandToken) return false;
				nodes.length = 1;
				const present = checker.getNonNullableType(declared), result = checker.getTypeAtLocation(choice);
				const numeric = type => items(type).every(item => item.flags & ts.TypeFlags.NumberLike || this.sound.types.nativeKind(item));
				if (!(numeric(present) && numeric(result)) && !checker.isTypeAssignableTo(present, checker.getBaseTypeOfLiteralType(result))) return false;
			}
		}
		for (const item of nodes) this.retested.set(item, node);
		return true;
	}
}
