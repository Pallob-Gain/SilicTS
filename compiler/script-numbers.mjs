// SilicTS number view of plain JavaScript sources. Project license not selected.
import ts from 'typescript';
import { eachValue, fits, isNumber, pairLiterals } from './literal-types.mjs';

// A JavaScript program knows one numeric type. Its reads of machine values
// (a string length, a typed array element, a TypeScript result) become f64
// where the program reads them. The projection makes that visible to the type
// checker: each such read is placed in parentheses with a JSDoc number cast.
// They cover the original source range, so positions stay exact, and the
// numeric checker records the one conversion on the read inside them.
const F = ts.factory, T = ts.TypeFlags;
const isScript = file => !file.isDeclarationFile && !!(file.flags & ts.NodeFlags.JavaScriptFile);
const casts = new WeakSet(), copies = new WeakSet(), counters = new WeakSet(), counting = new WeakSet(), problems = new WeakMap(), created = new WeakSet();
/** Parentheses around a read whose value a JavaScript program sees as f64. */
export const isScriptRead = node => casts.has(node);
/** The test or the step of a loop that counts in i32 with the same results. */
export const isCounting = node => counting.has(node);
/** A field that a constructor creates by assignment. */
export const isCreatedField = node => created.has(node);
/** The places in a script that the projection cannot give one numeric type,
 * as { node, text } with the text of the source error. */
export const scriptProblems = file => problems.get(file) ?? [];

const key = node => node.kind + ':' + node.pos + ':' + node.end;
const isUpdate = node => (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
	(node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken);
const isAssignment = node => ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind);
// The name of a tag is an expression in the syntax tree. It holds no number, and
// a question for the type of <p> would leave an error in the checker.
const isTag = node => (ts.isJsxOpeningElement(node.parent) || ts.isJsxClosingElement(node.parent) || ts.isJsxSelfClosingElement(node.parent)) && node.parent.tagName === node;
const isRead = node => (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ||
	ts.isCallExpression(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node) || ts.isArrayLiteralExpression(node)) && !isTag(node);

const isReturned = node => !!node.parent && (ts.isReturnStatement(node.parent) || ts.isYieldExpression(node.parent) || ts.isArrowFunction(node.parent) && node.parent.body === node);
const symbolName = node => node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) ? node.name.text : undefined;
function returnedValues(fn) {
	if (!ts.isBlock(fn.body)) return [fn.body];
	const values = [];
	(function visit(node) {
		if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
		if ((ts.isReturnStatement(node) || ts.isYieldExpression(node) && !node.asteriskToken) && node.expression) values.push(node.expression);
		ts.forEachChild(node, visit);
	})(fn.body);
	return values;
}

// The contextual type of an expression without what TypeScript infers from it (ts.ContextFlags.Completions).
const writtenOnly = 4;
// Whether this name can hand its function to other code, as in list.map(level). A call or a declaration does not.
function isValue(node) {
	let { parent } = node;
	if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportAssignment(parent)) return false;
	if (parent.name === node && !ts.isPropertyAccessExpression(parent) && !ts.isShorthandPropertyAssignment(parent)) return false;
	if (ts.isPropertyAccessExpression(parent) && parent.name === node) [node, parent] = [parent, parent.parent];
	while (ts.isParenthesizedExpression(parent)) [node, parent] = [parent, parent.parent];
	return !(ts.isCallExpression(parent) && parent.expression === node) && !ts.isTypeNode(parent);
}
// The constants that the program uses as the key of a table, as in names[await mode()].
function tableKeys(program, checker) {
	let found;
	const visit = node => {
		if (ts.isElementAccessExpression(node) && !ts.isNumericLiteral(node.argumentExpression)) {
			const keys = arms(checker.getTypeAtLocation(node.argumentExpression)).filter(arm => arm.flags & ts.TypeFlags.NumberLiteral);
			// A list takes any number.
			const table = keys.length && checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
			if (table && !checker.getIndexTypeOfType(table, ts.IndexKind.Number)) for (const item of keys) found.add(item.value);
		}
		ts.forEachChild(node, visit);
	};
	return () => {
		if (!found) {
			found = new Set();
			for (const file of program.getSourceFiles()) if (!file.isDeclarationFile) visit(file);
		}
		return found;
	};
}
// Tells whether a declared function also reaches other code as a value.
const values = new WeakMap();
function passedFunctions(program, checker) {
	const files = program.getSourceFiles().filter(file => !file.isDeclarationFile);
	const inFile = file => {
		if (!values.has(file)) {
			const found = new Map(), renames = [];
			(function visit(node) {
				if (ts.isIdentifier(node) && isValue(node)) found.set(node.text, [...found.get(node.text) ?? [], node]);
				if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.propertyName) renames.push([node.propertyName.text, node.name.text]);
				if (ts.isImportClause(node) && node.name) renames.push(['default', node.name.text]);
				if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) renames.push([node.expression.text, 'default']);
				ts.forEachChild(node, visit);
			})(file);
			values.set(file, { found, renames });
		}
		return values.get(file);
	};
	const namesOf = owner => {
		const names = new Set([owner.name.text]);
		for (let size = 0; size < names.size;) {
			size = names.size;
			for (const file of files) for (const [from, to] of inFile(file).renames) if (names.has(from)) names.add(to);
		}
		return [...names];
	};
	return owner => namesOf(owner).some(name => files.some(file => inFile(file).found.get(name)?.some(node => {
		let symbol = ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
		if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
		return !symbol || symbol.declarations?.includes(owner);
	})));
}

// A stored place, not a read. Destructuring targets nest in literals.
export function isTarget(node) {
	let { parent } = node;
	while (ts.isParenthesizedExpression(parent)) {
		node = parent;
		parent = node.parent;
	}
	if (isUpdate(parent) || ts.isDeleteExpression(parent)) return true;
	if (isAssignment(parent)) return parent.left === node;
	if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) return parent.initializer === node;
	if (ts.isPropertyAssignment(parent)) return parent.initializer === node && isTarget(parent.parent);
	if (ts.isShorthandPropertyAssignment(parent)) return parent.name === node && isTarget(parent.parent);
	return (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) || ts.isArrayLiteralExpression(parent)) && isTarget(parent);
}

// Nothing observes the number, or only whether it is present or zero.
function isUnused(node) {
	const { parent } = node;
	if (ts.isExpressionStatement(parent) || ts.isTypeOfExpression(parent) || ts.isVoidExpression(parent)) return true;
	if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return parent.expression === node;
	if (ts.isForStatement(parent)) return true;
	if (ts.isConditionalExpression(parent)) return parent.condition === node;
	return ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken;
}

const byteViews = /^(?:Uint(?:8|16|32)|Uint8Clamped|Int(?:8|16|32)|Float(?:32|64)|Packed)Array$/;
const isBranded = type => type.isIntersection() && type.types.some(item => item.flags & T.NumberLike);
const arms = type => type.isUnion() ? type.types : [type];
const storesMachine = (checker, type, seen = new Set()) => arms(type).some(arm => {
	if (isBranded(arm) || seen.has(arm) || !(arm.flags & T.Object)) return isBranded(arm);
	seen.add(arm);
	return (checker.isArrayType(arm) || checker.isTupleType(arm) ? checker.getTypeArguments(arm) : arm.getProperties().map(field => checker.getTypeOfSymbol(field)))
		.some(item => storesMachine(checker, item, seen));
});

// Whether a type that somebody wrote holds constants such as 0 | 1.
const holdsConstant = (checker, type, seen = new Set()) => !!type && arms(type).some(arm => {
	if (arm.flags & T.NumberLiteral || seen.has(arm) || !(arm.flags & T.Object)) return !!(arm.flags & T.NumberLiteral);
	seen.add(arm);
	return (arm.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(arm) : arm.getProperties().map(field => checker.getTypeOfSymbol(field)))
		.some(item => holdsConstant(checker, item, seen));
});

// The least and the greatest value of a machine integer type.
function rangeOf(kind) {
	const [, sign, size] = /^([iu])(8|16|32|64|size)$/.exec(kind) ?? [];
	const bits = size === 'size' ? 32 : +size;
	return sign === 'i' ? [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1] : sign ? [0, 2 ** bits - 1] : undefined;
}
function holdsNumber(slot, value) {
	if (slot === 'f32') return Object.is(Math.fround(value), value);
	const range = rangeOf(slot);
	return !!range && Number.isInteger(value) && !Object.is(value, -0) && value >= range[0] && value <= range[1];
}

// The type that JavaScript sees, as syntax, or undefined when a machine
// number shares a union with an object. A later narrowed read converts.
function castType(type, present) {
	const texts = new Set();
	for (const arm of arms(type)) {
		if (present && arm.flags & T.Undefined) continue;
		if (isBranded(arm) || arm.flags & T.NumberLike) texts.add('number');
		else if (arm.isStringLiteral()) texts.add(JSON.stringify(arm.value));
		else if (arm.flags & T.String) texts.add('string');
		else if (arm.flags & T.BooleanLike) texts.add('boolean');
		else if (arm.flags & T.BigIntLike) texts.add('bigint');
		else if (arm.flags & T.Null) texts.add('null');
		else if (arm.flags & (T.Undefined | T.Void)) texts.add('undefined');
		else return;
	}
	return [...texts].join(' | ');
}

// A container type with its machine numbers, as syntax.
function storedType(checker, type, depth = 0) {
	if (depth > 8) return;
	const texts = arms(type).map(arm => {
		if (isBranded(arm)) return arm.aliasSymbol?.name;
		if (!(arm.flags & T.Object)) return castType(arm);
		const list = checker.isArrayType(arm), tuple = checker.isTupleType(arm);
		if (list || tuple) {
			const items = checker.getTypeArguments(arm).map(item => storedType(checker, item, depth + 1));
			return items.every(Boolean) ? list ? '(' + items[0] + ')[]' : '[' + items.join(', ') + ']' : undefined;
		}
		const fields = arm.getProperties().map(field => {
			const text = storedType(checker, checker.getTypeOfSymbol(field), depth + 1);
			return text && JSON.stringify(field.name) + (field.flags & ts.SymbolFlags.Optional ? '?: ' : ': ') + text;
		});
		return fields.length && fields.every(Boolean) && !arm.getCallSignatures().length ? '{ ' + fields.join('; ') + ' }' : undefined;
	});
	return texts.every(Boolean) ? [...new Set(texts)].join(' | ') : undefined;
}

// Calls that build a new Array from existing elements. JavaScript may store
// any number in the result, so it receives binary64 copies.
const copying = new Set(['slice', 'splice', 'filter', 'flat', 'from', 'of', 'toSorted', 'toReversed', 'toSpliced', 'with', 'values']);
const joining = new Set(['concat']);

// for (let i = 0; i < list.length; i++) can count in i32. The test bounds the
// counter by an int before each step, and nothing else writes it. Counting
// down ends at a constant. All other reads of the counter still give f64.
const counts = new Set(['length', 'byteLength', 'size']);
const isSmall = node => ts.isNumericLiteral(node) && /^\d+$/.test(node.text) && Number(node.text) < 2 ** 31;
const parts = (node, token) => ts.isBinaryExpression(node) && node.operatorToken.kind === token
	? [...parts(node.left, token), ...parts(node.right, token)] : [node];
function findCounters(file, checker, declaration, writes) {
	const types = new Set(), steps = new Set(), exact = new Set();
	const result = { types, steps, exact };
	if (file.identifiers?.has('i32')) return result;
	const isOpen = decl => decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer &&
		(counters.has(decl) || !ts.getJSDocType(decl)) && decl.parent.parent.parent !== file;
	const isCount = node => ts.isPropertyAccessExpression(node) && counts.has(node.name.text) && !ts.isOptionalChain(node) &&
		isBranded(checker.getTypeAtLocation(node)) && !!declaration(node)?.getSourceFile().isDeclarationFile;
	// const n = list.length names the bound.
	const alias = node => {
		const decl = ts.isIdentifier(node) ? declaration(node) : undefined;
		return isOpen(decl) && decl.parent.flags & ts.NodeFlags.BlockScoped && !writes.has(decl) && isCount(decl.initializer) ? decl : undefined;
	};
	function bound(node) {
		const decl = alias(node);
		if (!decl && !isCount(node)) return false;
		if (decl) {
			types.add(key(decl));
			exact.add(key(decl.initializer));
		}
		return true;
	}
	(function visit(node) {
		ts.forEachChild(node, visit);
		if (!ts.isForStatement(node) || !node.condition || !node.incrementor || !node.initializer ||
			!ts.isVariableDeclarationList(node.initializer) || !(node.initializer.flags & ts.NodeFlags.Let)) return;
		for (const step of parts(node.incrementor, ts.SyntaxKind.CommaToken)) {
			const decl = isUpdate(step) && ts.isIdentifier(step.operand) ? declaration(step.operand) : undefined;
			if (decl?.parent !== node.initializer || !isOpen(decl) || writes.get(decl)?.length !== 1) continue;
			const up = step.operator === ts.SyntaxKind.PlusPlusToken, { initializer } = decl;
			const last = !up && ts.isBinaryExpression(initializer) && initializer.operatorToken.kind === ts.SyntaxKind.MinusToken &&
				isSmall(initializer.right) && (isCount(initializer.left) || alias(initializer.left));
			if (!isSmall(initializer) && !last) continue;
			const isCounter = item => ts.isIdentifier(item) && declaration(item) === decl;
			const test = parts(node.condition, ts.SyntaxKind.AmpersandAmpersandToken).find(item => {
				if (!ts.isBinaryExpression(item)) return false;
				const { left, right, operatorToken: { kind } } = item;
				if (!up) return isCounter(left) && isSmall(right) &&
					(kind === ts.SyntaxKind.GreaterThanToken || kind === ts.SyntaxKind.GreaterThanEqualsToken);
				return kind === ts.SyntaxKind.LessThanToken && isCounter(left) && bound(right) ||
					kind === ts.SyntaxKind.GreaterThanToken && isCounter(right) && bound(left);
			});
			if (!test) continue;
			types.add(key(decl));
			for (const item of [test, step]) steps.add(key(item));
			for (const item of [test.left, test.right]) exact.add(key(item));
		}
	})(file);
	return result;
}

// A class can create its fields by assignment in the constructor. TypeScript
// infers their types. Declare them, so that each instance has a fixed layout.
function assignedFields(node, checker) {
	const constructor = node.members.find(member => ts.isConstructorDeclaration(member) && member.body);
	const names = new Map();
	if (!constructor) return names;
	const type = checker.getTypeAtLocation(node), bases = type.isClassOrInterface() ? checker.getBaseTypes(type) : [];
	(function visit(child) {
		if (ts.isFunctionLike(child) && !ts.isArrowFunction(child) || ts.isClassLike(child)) return;
		// this.a = this.b = 0 creates b first.
		ts.forEachChild(child, visit);
		if (isAssignment(child) && child.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(child.left) &&
			child.left.expression.kind === ts.SyntaxKind.ThisKeyword && ts.isIdentifier(child.left.name)) {
			const name = child.left.name.text;
			if (!names.has(name) && !node.members.some(member => member.name && ts.isIdentifier(member.name) &&
				member.name.text === name && !ts.isStatic(member)) &&
				!bases.some(base => checker.getPropertyOfType(base, name))) names.set(name, child.left);
		}
	})(constructor.body);
	return names;
}

function scan(file, checker, isPassed, keys) {
	const reads = new Map(), writes = new Map(), shadows = new Map(), fields = new Map(), fieldTypes = new Map(), uses = new Map(), errors = new Map(), literals = new Map(), misfits = new Map();
	const declaration = node => {
		let symbol = checker.getSymbolAtLocation(node);
		if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
		return symbol?.valueDeclaration;
	};
	const inScript = decl => !!decl && isScript(decl.getSourceFile());
	const loopVariable = decl => ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) && ts.isForOfStatement(decl.parent.parent);
	// These receive a value whose machine kind can hide behind a widened
	// "number": an element, a callback argument or a TypeScript result.
	const received = decl => ts.isBindingElement(decl) || loopVariable(decl) ||
		ts.isParameter(decl) && !decl.initializer && !ts.getJSDocType(decl);
	function known(node, decl) {
		if (ts.isElementAccessExpression(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node)) return false;
		if (ts.isCallExpression(node)) return inScript(checker.getResolvedSignature(node)?.declaration);
		return inScript(decl) && !received(decl);
	}
	(function visit(node) {
		ts.forEachChild(node, visit);
		if (!ts.isIdentifier(node) || !isTarget(node)) return;
		const decl = ts.isShorthandPropertyAssignment(node.parent)
			? checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration : declaration(node);
		if (decl && decl.getSourceFile() === file) writes.set(decl, [...writes.get(decl) ?? [], node]);
	})(file);
	const { types, steps, exact } = findCounters(file, checker, declaration, writes);
	// A counter indexes a built-in list or a string directly.
	function indexes(node) {
		const { parent } = node, decl = ts.isIdentifier(node) && ts.isElementAccessExpression(parent) && parent.argumentExpression === node && declaration(node);
		if (!decl || !types.has(key(decl))) return false;
		const list = checker.getNonNullableType(checker.getTypeAtLocation(parent.expression));
		return checker.isArrayType(list) || !!(list.flags & T.StringLike) || byteViews.test(list.symbol?.name) &&
			list.symbol.declarations.every(item => item.getSourceFile().isDeclarationFile);
	}
	const builds = (node, names) => {
		const callee = ts.isCallExpression(node) && ts.skipParentheses(node.expression);
		return !!callee && ts.isPropertyAccessExpression(callee) && names.has(callee.name.text) &&
			['Array', 'ReadonlyArray', 'ArrayConstructor', 'ObjectConstructor'].includes(checker.getResolvedSignature(node)?.declaration?.parent?.name?.text);
	};
	// The call whose list also takes the elements of this one. Another part of
	// it can have a fraction, so each list is copied before the call.
	const joined = node => {
		const { parent } = node, call = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.parent : parent;
		return builds(call, joining) && (call === parent || call.expression === parent) ? call : undefined;
	};
	// Whether a machine slot holds every number that a value can have.
	function holdsExactly(value, slot) {
		if (ts.isParenthesizedExpression(value)) return holdsExactly(value.expression, slot);
		if (ts.isConditionalExpression(value)) return holdsExactly(value.whenTrue, slot) && holdsExactly(value.whenFalse, slot);
		const minus = ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.MinusToken, digits = minus ? value.operand : value;
		if (ts.isNumericLiteral(digits)) return holdsNumber(slot, minus ? -digits.text : +digits.text);
		const decl = ts.isIdentifier(value) && (ts.isShorthandPropertyAssignment(value.parent)
			? checker.getShorthandAssignmentValueSymbol(value.parent)?.valueDeclaration : declaration(value));
		// A default in a pattern still reads the received value.
		if (decl && writes.has(decl) && !(ts.isBindingElement(decl) && ts.findAncestor(value, node => node === decl.parent))) return false;
		const kind = arms(checker.getNonNullableType(checker.getTypeAtLocation(value))).find(isBranded)?.aliasSymbol?.name;
		if (kind) return kind === slot || rangeOf(kind)?.every(end => holdsNumber(slot, end));
		return !!decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && !!decl.initializer && holdsExactly(decl.initializer, slot);
	}
	// A new literal beside a declared container stores the same types.
	(function visit(node) {
		ts.forEachChild(node, visit);
		const context = !ts.isBindingElement(node) && !ts.isFunctionLike(node) && ts.isExpression(node) && checker.getContextualType(node);
		if (context && !(context.flags & T.Any)) return;
		pairLiterals(node, checker, (literal, type) => {
			if (!storesMachine(checker, type)) return false;
			const text = fits(literal, type, checker) && storedType(checker, type), problem = eachValue(literal, type, checker, (item, slot) =>
				isBranded(slot) && isNumber(checker, checker.getTypeAtLocation(item)) && !holdsExactly(item, slot.aliasSymbol?.name) &&
				{ item, kind: slot.aliasSymbol?.name });
			if (problem) {
				let { item } = problem;
				while (casts.has(item)) item = item.expression;
				misfits.set(key(item), 'The value beside this literal stores ' + problem.kind +
					', which cannot hold every number that this expression can have. Write the type of the literal in a JSDoc comment.');
			}
			else if (text) literals.set(key(literal), text);
			return !!text || !!problem;
		});
	})(file);
	const returnsConstant = type => !!type && checker.getNonNullableType(type).getCallSignatures().some(item => holdsConstant(checker, item.getReturnType()));
	// Whether a written type asks for the constants that a function returns.
	function namesConstants(fn) {
		if (ts.getJSDocReturnType(fn) || ts.getJSDocType(fn)) return true;
		const { parent } = fn;
		if (ts.isClassLike(parent)) {
			const bases = [...checker.getTypeAtLocation(parent).getBaseTypes() ?? [], ...ts.getEffectiveImplementsTypeNodes(parent)?.map(node => checker.getTypeAtLocation(node)) ?? []];
			const name = symbolName(fn), field = type => name && checker.getPropertyOfType(type, name), typeOf = item => item && checker.getTypeOfSymbol(item);
			return bases.map(field).map(typeOf).some(type => ts.isAccessor(fn) ? holdsConstant(checker, type) : returnsConstant(type));
		}
		if (ts.isObjectLiteralExpression(parent)) {
			const context = checker.getContextualType(parent), field = context && checker.getPropertyOfType(checker.getNonNullableType(context), symbolName(fn) ?? '');
			return !!field && (ts.isAccessor(fn) ? holdsConstant(checker, checker.getTypeOfSymbol(field)) : returnsConstant(checker.getTypeOfSymbol(field)));
		}
		if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
		let outer = fn;
		while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
		let call = outer.parent;
		if (!(ts.isCallExpression(call) || ts.isNewExpression(call)) || call.expression === outer) return returnsConstant(checker.getContextualType(fn));
		// The checker has already put 0 | 1 in the place of the U of map(). Ask the declaration.
		const typeFor = (item, argument) => {
			const formals = checker.getResolvedSignature(item)?.declaration?.parameters?.filter(slot => slot.name.text !== 'this') ?? [];
			const formal = formals[Math.min(item.arguments.indexOf(argument), formals.length - 1)];
			return formal && checker.getTypeAtLocation(formal);
		};
		if (returnsConstant(typeFor(call, outer))) return true;
		while (ts.isPropertyAccessExpression(call.parent) && ts.isCallExpression(call.parent.parent) && call.parent.parent.expression === call.parent) call = call.parent.parent;
		// Without what TypeScript infers from this very call, as in Promise.all(list.map(...)).
		const around = call.parent, isArgument = (ts.isCallExpression(around) || ts.isNewExpression(around)) && around.expression !== call;
		// The inner list of g.map(row => row.map(v => v > 1 ? 1 : 0)) is written where the outer one is.
		let from = call, at = around;
		while (ts.isParenthesizedExpression(at) || ts.isConditionalExpression(at) && at.condition !== from) from = at, at = at.parent;
		const host = ts.isReturnStatement(at) ? ts.findAncestor(at, ts.isFunctionLike) : ts.isArrowFunction(at) ? at : undefined;
		if (!isArgument && host && isInline(host) && host.parent.arguments?.includes(host)) return namesConstants(host);
		return holdsConstant(checker, isArgument ? typeFor(around, call) : checker.getContextualType(call, writtenOnly));
	}
	// TypeScript gives list.map(x => x > 10 ? 1 : 0) the type (0 | 1)[], but the
	// list stores binary64 numbers like each other list of a script. A direct
	// call of a function with a name keeps its constants. A Promise can reach a list.
	function resultConstants(fn) {
		const owner = fn.name ? fn : ts.isVariableDeclaration(fn.parent) || ts.isPropertyAssignment(fn.parent) || ts.isPropertyDeclaration(fn.parent) ? fn.parent : undefined;
		if (!fn.asteriskToken && !ts.hasSyntacticModifier(fn, ts.ModifierFlags.Async) && (ts.isAccessor(fn) || owner && ts.isIdentifier(owner.name) && !isPassed(owner))) return;
		const found = returnedValues(fn).map(value => [value, checker.getTypeAtLocation(value)]).filter(([, type]) => arms(type).some(arm => arm.flags & T.NumberLiteral));
		if (!found.length || namesConstants(fn) || found.every(([, type]) => arms(type).every(arm => !(arm.flags & T.NumberLiteral) || keys().has(arm.value)))) return;
		for (const [value, type] of found) {
			const text = castType(type);
			if (text) reads.set(key(value), text);
		}
	}
	(function visit(node) {
		ts.forEachChild(node, visit);
		if (ts.isFunctionLike(node) && node.body) resultConstants(node);
		if (ts.isClassLike(node)) for (const [name, target] of assignedFields(node, checker)) {
			fields.set(key(target), name);
			const statement = target.parent.parent, typed = ts.isExpressionStatement(statement) && ts.getJSDocTypeTag(statement);
			const text = typed ? undefined : castType(checker.getTypeOfPropertyOfType(checker.getTypeAtLocation(node), name) ?? checker.getAnyType());
			if (text) fieldTypes.set(key(target), text);
		}
		if (ts.isIdentifier(node) && isTarget(node) || exact.has(key(node)) || indexes(node)) return;
		if (!isRead(node) || casts.has(node.parent) || copies.has(node.parent) || !(ts.isExpressionNode(node) || ts.isShorthandPropertyAssignment(node.parent))) return;
		if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) return;
		if (isTarget(node) || isUnused(node) || ts.isOptionalChain(node.parent) && node.parent.expression === node) return;
		const type = checker.getTypeAtLocation(node);
		if (literals.has(key(node))) return;
		if (ts.isArrayLiteralExpression(node) || checker.isArrayType(type)) {
			if (!checker.isArrayType(type)) return;
			const [element] = checker.getTypeArguments(type);
			if (!arms(element).some(isBranded)) return;
			const joint = ts.isArrayLiteralExpression(node) ? undefined : joined(node);
			if (!joint && !ts.isArrayLiteralExpression(node) && !builds(node, copying)) return;
			// A declared machine array keeps its elements.
			const context = checker.getContextualType(joint ?? node), index = context && checker.getIndexTypeOfType(context, ts.IndexKind.Number);
			if (index && arms(index).some(isBranded)) return;
			const text = castType(element);
			if (text) reads.set(key(node), '(' + text + ')[]');
			return;
		}
		const native = arms(type).some(isBranded);
		if (!native && !arms(type).some(arm => arm.flags & T.NumberLike)) return;
		const decl = ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) ? ts.isShorthandPropertyAssignment(node.parent)
			? checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration : declaration(node) : undefined;
		if (!native && known(node, decl)) return;
		const text = native ? castType(type) : '';
		if (text !== undefined) reads.set(key(node), text);
	})(file);
	// The program may store a fraction in a received value. Copy it to a
	// binary64 variable of the same name first.
	for (const decl of writes.keys()) {
		if (!ts.isIdentifier(decl.name) || decl.dotDotDotToken || !(received(decl) || ts.isParameter(decl))) continue;
		const type = checker.getTypeAtLocation(decl.name);
		if (!arms(type).some(arm => isBranded(arm) || received(decl) && arm.flags & T.NumberLike)) continue;
		const text = castType(type, !!decl.initializer);
		if (text === undefined) continue;
		// A default beside the received value runs before the copy exists. It
		// can read the received value. A function in it would keep that value,
		// while the program goes on with the copy.
		let root = decl;
		while (ts.isBindingElement(root)) root = root.parent.parent;
		const found = [];
		let problem;
		for (const part of ts.isParameter(root) ? root.parent.parameters : [root.name]) (function visit(child, inner) {
			if (ts.isIdentifier(child) && child !== decl.name && (ts.isShorthandPropertyAssignment(child.parent)
				? checker.getShorthandAssignmentValueSymbol(child.parent)?.valueDeclaration : declaration(child)) === decl) {
				if (inner || isTarget(child)) problem ??= child;
				found.push(child);
			}
			ts.forEachChild(child, next => visit(next, inner || ts.isFunctionLike(child) || ts.isClassLike(child)));
		})(part, false);
		if (problem) errors.set(key(problem), 'A default value captures or assigns ' + decl.name.text +
			', which this code also assigns. Keep ' + decl.name.text + ' unchanged and assign to a new variable.');
		else {
			for (const use of found) uses.set(key(use), key(decl));
			shadows.set(key(decl), text);
		}
	}
	return { reads, shadows, fields, fieldTypes, literals, types, steps, uses, errors, misfits };
}

function place(node, parent, range, file) {
	node.parent = parent;
	node.flags = node.flags & ~ts.NodeFlags.Synthesized | file.flags & ts.NodeFlags.JavaScriptFile;
	ts.setTextRange(node, range);
	return node;
}

function replaceChild(parent, node, next) {
	for (const name of Object.keys(parent)) {
		const value = parent[name];
		if (name === 'parent') continue;
		if (value === node) parent[name] = next;
		else if (Array.isArray(value) && value.includes(node)) value[value.indexOf(node)] = next;
	}
}

function project(file, { reads, shadows, fields, fieldTypes, literals, types: counted, steps, uses, errors, misfits }, names) {
	problems.set(file, []);
	const types = ts.createSourceFile('cast.ts', [...new Set([...reads.values(), ...shadows.values(), ...fieldTypes.values(), ...literals.values()])].filter(Boolean)
		.map(text => 'type _ = ' + text + ';').join('\n'), ts.ScriptTarget.Latest, false);
	const syntax = new Map(types.statements.map(statement => [statement.type.getText(types), statement.type]));
	const copyType = node => ts.isUnionTypeNode(node) ? F.createUnionTypeNode(node.types.map(copyType))
		: ts.isParenthesizedTypeNode(node) ? F.createParenthesizedType(copyType(node.type))
			: ts.isArrayTypeNode(node) ? F.createArrayTypeNode(copyType(node.elementType))
			: ts.isTupleTypeNode(node) ? F.createTupleTypeNode(node.elements.map(copyType))
			: ts.isTypeReferenceNode(node) ? F.createTypeReferenceNode(node.typeName.text)
			: ts.isTypeLiteralNode(node) ? F.createTypeLiteralNode(node.members.map(field => F.createPropertySignature(undefined,
				F.createStringLiteral(field.name.text), field.questionToken && F.createToken(ts.SyntaxKind.QuestionToken), copyType(field.type))))
				: ts.isLiteralTypeNode(node) ? F.createLiteralTypeNode(node.literal.kind === ts.SyntaxKind.NullKeyword
					? F.createNull() : F.createStringLiteral(node.literal.text))
					: F.createKeywordTypeNode(node.kind);
	const locate = (node, parent, range) => {
		place(node, parent, range, file);
		ts.forEachChild(node, child => { locate(child, node, range); });
	};
	function read(node, text, parent = node.parent) {
		const cast = place(F.createParenthesizedExpression(node), parent, node, file);
		cast.expression = node;
		if (!literals.has(key(node))) casts.add(cast);
		if (text) {
			const type = F.createJSDocTypeExpression(copyType(syntax.get(text)));
			const doc = F.createJSDocComment(undefined, [F.createJSDocTypeTag(undefined, type)]);
			locate(doc, cast, node);
			cast.jsDoc = [doc];
		}
		node.parent = cast;
		return cast;
	}
	function countIn(decl) {
		const type = F.createJSDocTypeExpression(F.createTypeReferenceNode('i32'));
		const doc = F.createJSDocComment(undefined, [F.createJSDocTypeTag(undefined, type)]);
		locate(doc, decl, decl.name);
		decl.jsDoc = [doc];
		counters.add(decl);
	}
	const identifier = (text, range, parent) => place(F.createIdentifier(text), parent, range, file);
	const nodes = [];
	(function visit(node) {
		ts.forEachChild(node, visit);
		nodes.push(node);
	})(file);
	for (const node of nodes) {
		if (ts.isVariableDeclaration(node) && counted.has(key(node))) countIn(node);
		if ((ts.isBinaryExpression(node) || isUpdate(node)) && steps.has(key(node))) counting.add(node);
	}
	for (const node of nodes) {
		const text = errors.get(key(node)) ?? misfits.get(key(node));
		if (text) problems.get(file).push({ node, text });
	}
	for (const node of nodes) {
		const stored = ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) ? literals.get(key(node)) : undefined;
		if (stored) replaceChild(node.parent, node, read(node, stored));
		const text = (isRead(node) || isReturned(node)) && !stored ? reads.get(key(node)) : undefined;
		if (text === undefined || isTarget(node) || ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) continue;
		const { parent } = node;
		if (ts.isShorthandPropertyAssignment(parent)) {
			const field = place(F.createPropertyAssignment(node, node), parent.parent, parent, file);
			const value = identifier(node.text, node, field);
			field.name = node;
			field.initializer = read(value, text, field);
			node.parent = field;
			replaceChild(parent.parent, parent, field);
		} else if (text.endsWith('[]') && !ts.isArrayLiteralExpression(node)) {
			// The copy is a fresh list of binary64 elements.
			const list = place(F.createArrayLiteralExpression(), parent, node, file);
			const spread = place(F.createSpreadElement(node), list, node, file);
			copies.add(spread);
			spread.expression = node;
			node.parent = spread;
			list.elements = ts.setTextRange(F.createNodeArray([spread]), node);
			replaceChild(parent, node, read(list, text));
		} else if (ts.isExpressionNode(node)) replaceChild(parent, node, read(node, text));
	}
	const targets = new Map(nodes.filter(node => ts.isPropertyAccessExpression(node) && isTarget(node)).map(node => [key(node), node]));
	for (const [target, name] of fields) {
		const node = targets.get(target);
		const owner = ts.findAncestor(node, ts.isClassLike), statement = node.parent.parent;
		const field = place(F.createPropertyDeclaration(undefined, name), owner, node, file);
		field.name = identifier(name, node.name, field);
		created.add(field);
		const type = fieldTypes.get(key(node));
		if (type) {
			const doc = F.createJSDocComment(undefined, [F.createJSDocTypeTag(undefined, F.createJSDocTypeExpression(copyType(syntax.get(type))))]);
			locate(doc, field, node);
			field.jsDoc = [doc];
		} else if (ts.isExpressionStatement(statement) && statement.jsDoc) {
			field.jsDoc = statement.jsDoc;
			for (const doc of field.jsDoc) doc.parent = field;
			statement.jsDoc = undefined;
		}
		// Bind the fields before the assignments that would declare them. They
		// follow the fields of the class body, like their values at run time.
		const { members } = owner, isPlain = member => !member.modifiers?.some(ts.isDecorator) && !(member.name && ts.isComputedPropertyName(member.name));
		const first = member => ts.isPropertyDeclaration(member) || ts.isClassStaticBlockDeclaration(member);
		const at = members.every(isPlain) ? 0 : members.findLastIndex(first) + 1;
		owner.members = ts.setTextRange(F.createNodeArray([...members.slice(0, at), ...members.slice(at).filter(first), field,
			...members.slice(at).filter(member => !first(member))]), members);
	}
	let count = 0;
	for (const node of nodes) {
		const text = ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node) ? shadows.get(key(node)) : undefined;
		if (text === undefined) continue;
		const { name } = node;
		let hidden;
		// The module can already use such a name for another variable.
		do hidden = name.text + '$' + count++; while (names.has(hidden));
		names.add(hidden);
		let root = node;
		while (ts.isBindingElement(root)) root = root.parent.parent;
		const tags = ts.isParameter(node) ? ts.getJSDocParameterTags(node) : [];
		if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.propertyName) {
			node.propertyName = name;
			node.name = identifier(hidden, name, node);
		} else node.name = identifier(hidden, name, node);
		for (const tag of tags) if (ts.isIdentifier(tag.name)) tag.name = identifier(hidden, tag.name, tag);
		const copy = parent => {
			const variable = place(F.createVariableDeclaration(name.text), parent, name, file);
			variable.name = identifier(name.text, name, variable);
			variable.initializer = read(identifier(hidden, name, variable), text, variable);
			return variable;
		};
		const statement = parent => {
			const list = F.createVariableDeclarationList([], ts.NodeFlags.Let);
			const result = place(F.createVariableStatement(undefined, list), parent, name, file);
			place(list, result, name, file);
			list.declarations = ts.setTextRange(F.createNodeArray([copy(list)]), name);
			return result;
		};
		const enclose = (parent, inner) => {
			const block = place(F.createBlock([], true), parent, inner, file);
			inner.parent = block;
			block.statements = ts.setTextRange(F.createNodeArray([statement(block), inner]), inner);
			return block;
		};
		// A default in the same pattern or parameter list names the original.
		for (const part of ts.isParameter(root) ? root.parent.parameters : [root.name]) (function rename(child) {
			if (ts.isIdentifier(child) && ts.isExpressionNode(child) && uses.get(key(child)) === key(node))
				replaceChild(child.parent, child, identifier(hidden, child, child.parent));
			else ts.forEachChild(child, rename);
		})(part);
		if (ts.isParameter(root)) {
			const owner = root.parent;
			if (!ts.isBlock(owner.body)) {
				const { body } = owner;
				const result = place(F.createReturnStatement(body), owner, body, file);
				result.expression = body;
				body.parent = result;
				owner.body = enclose(owner, result);
			} else owner.body.statements = ts.setTextRange(
				F.createNodeArray([statement(owner.body), ...owner.body.statements]), owner.body.statements);
		} else if (ts.isForOfStatement(root.parent.parent)) {
			const loop = root.parent.parent;
			loop.statement = enclose(loop, loop.statement);
		} else {
			const list = root.parent, at = list.declarations.indexOf(root) + 1;
			list.declarations = ts.setTextRange(F.createNodeArray([
				...list.declarations.slice(0, at), copy(list), ...list.declarations.slice(at)]), list.declarations);
		}
	}
	return file;
}

/**
 * Give every plain JavaScript source of a program its binary64 view. A wrapped
 * read can settle the type of another one, so repeat until none is new.
 */
const isFixedPart = arm => arm.flags & (T.NumberLiteral | T.StringLike | T.BooleanLike | T.Undefined | T.Null), hasFixed = type => arms(type).some(arm => arm.flags & T.NumberLiteral);
const isFixed = type => hasFixed(type) && arms(type).every(isFixedPart), isFixedOrPromise = type => hasFixed(type) && arms(type).every(arm => isFixedPart(arm) || arm.flags & T.Object);
const isInline = node => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
function resultsOf(fn) {
	if (!ts.isBlock(fn.body)) return [fn.body];
	const found = [];
	(function visit(node) {
		if (ts.isFunctionLike(node)) return;
		if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
		ts.forEachChild(node, visit);
	})(fn.body);
	return found;
}
// A typed module calls wrap(level()) with the 1 | 5 of a script, whose value is an f64. TypeScript infers the T of wrap()
// from it, and each reader of a T of 1 | 5 expects an i32. The same is true of a slot of [level(), 7] as const and of
// const { mode = level() }. The value converts there. Everywhere else it stays an f64, so level() / 2 is the 2.5 of JavaScript.
function inferredSlots(program, checker, options, host) {
	const found = new Map(), typeOf = node => checker.getTypeAtLocation(node);
	const slotsOf = node => {
		if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments && !node.typeArguments) {
			const signature = checker.getResolvedSignature(node), { declaration } = signature ?? {};
			if (!declaration?.parameters || ts.isJSDocSignature(declaration)) return [];
			const owners = declaration.typeParameters ?? (ts.isConstructorDeclaration(declaration) ? declaration.parent.typeParameters : undefined), given = declaration.parameters.filter(item => !ts.isIdentifier(item.name) || item.name.text !== 'this');
			const own = new Set(owners?.map(item => checker.getTypeAtLocation(item.name))), isOwn = type => arms(type).some(arm => own.has(arm));
			if (!own.size) return [];
			// last([level(), other()]) makes a list for its T[].
			const listed = node.arguments.flatMap((item, i) => {
				const type = ts.isArrayLiteralExpression(item) && given[i]?.type && checker.getTypeFromTypeNode(given[i].type);
				return type && (checker.isArrayType(type) && isOwn(checker.getTypeArguments(type)[0])) ? item.elements.filter(part => !ts.isSpreadElement(part) && !ts.isOmittedExpression(part) && isFixed(typeOf(part))) : [];
			});
			if (listed.length) return listed;
			// The T that id(level()) returns has the storage of its argument, and so has Promise.resolve(level()) unless a list joins it with others.
			if (declaration.getSourceFile().isDeclarationFile ? !ts.isArrayLiteralExpression(node.parent) : isOwn(checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(declaration)))) return [];
			// memo(name => level(name)) gives the V of a memo<K, V>(get: (key: K) => V) to a Map.
			const made = declaration.body ? node.arguments.flatMap((item, i) => {
				const fn = ts.skipParentheses(item), type = isInline(fn) && !fn.type && given[i]?.type && !given[i].dotDotDotToken && checker.getTypeFromTypeNode(given[i].type);
				return type && type.getCallSignatures().some(own => isOwn(own.getReturnType())) ? resultsOf(fn) : [];
			}) : [];
			return [...made, ...node.arguments.filter((item, i) => given[i]?.type && !given[i].dotDotDotToken && !ts.isSpreadElement(item) && signature.parameters[i] &&
				isOwn(checker.getTypeFromTypeNode(given[i].type)) && isFixedOrPromise(checker.getTypeOfSymbolAtLocation(signature.parameters[i], node)))];
		}
		// const levels: (1 | 5)[] = names.map(name => level(name)) stores an i32 for each name.
		if (isInline(node) && !node.type && node.parent.arguments?.includes(node)) {
			const place = checker.getContextualType(node.parent);
			return place && arms(place).some(arm => arm.objectFlags & ts.ObjectFlags.Reference && checker.getTypeArguments(arm).some(isFixed)) ? resultsOf(node) : [];
		}
		if (ts.isArrayLiteralExpression(node) && !isTarget(node) && checker.isTupleType(typeOf(node))) return node.elements.filter(item => {
			const place = !ts.isSpreadElement(item) && !ts.isOmittedExpression(item) && checker.getContextualType(item);
			// The pattern of const [x, y = 1] = [level()] is no place of its own.
			return place !== false && (!place || !!(place.flags & T.Any) || isFixed(place));
		});
		return ts.isBindingElement(node) && node.initializer ? [node.initializer] : [];
	};
	for (const file of program.getSourceFiles()) if (!file.isDeclarationFile && !isScript(file)) (function visit(node) {
		for (const item of slotsOf(node)) if (!ts.isNumericLiteral(item) && isFixed(typeOf(item))) found.set(file.fileName, (found.get(file.fileName) ?? new Set()).add(key(item)));
		ts.forEachChild(node, visit);
	})(file);
	if (!found.size) return program;
	const cover = (file, slots) => {
		const nodes = [];
		(function visit(node) {
			ts.forEachChild(node, visit);
			if (slots.has(key(node)) && ts.isExpressionNode(node)) nodes.push(node);
		})(file);
		for (const node of nodes) {
			const { parent } = node, cast = place(F.createParenthesizedExpression(node), parent, node, file);
			cast.expression = node;
			casts.add(cast);
			replaceChild(parent, node, cast);
			node.parent = cast;
		}
		return file;
	};
	return ts.createProgram(program.getRootFileNames(), options, { ...host,
		getSourceFile: (name, ...rest) => found.has(name) ? cover(host.getSourceFile(name, ...rest), found.get(name)) : program.getSourceFile(name) ?? host.getSourceFile(name, ...rest),
	}, program);
}

// The program shows the id of rows.map(r => r.id) as a number, so show(id) with a show for 1 | 5 looks wrong
// to TypeScript, and so does ids.filter(isHigh). The source itself has no error there, and the sound check compares both types again.
export function sourceErrors(program, original, diagnostics) {
	const isShown = item => [2322, 2345, 2416, 2420, 2769].includes(item.code) && item.file && isScript(item.file) && !item.file.isDeclarationFile;
	const files = new Map();
	const isOwn = item => {
		const { fileName } = item.file;
		if (!files.has(fileName)) files.set(fileName, original.getSemanticDiagnostics(original.getSourceFile(fileName)));
		return files.get(fileName).some(other => other.start < item.start + item.length && item.start < other.start + other.length);
	};
	return diagnostics.filter(item => !isShown(item) || isOwn(item));
}

export function scriptProgram(program, options, host) {
	const files = program.getSourceFiles().filter(isScript).map(file => file.fileName);
	if (!files.length) return program;
	// An exported pattern also exports the names that its projection adds.
	const names = new Set();
	for (const file of program.getSourceFiles()) if (!file.isDeclarationFile) (function visit(node) {
		if (ts.isIdentifier(node)) names.add(node.text);
		ts.forEachChild(node, visit);
	})(file);
	const parts = ['reads', 'shadows', 'fields', 'fieldTypes', 'uses', 'errors', 'types', 'steps'];
	const plans = new Map(files.map(file => [file, Object.fromEntries([...parts, 'literals', 'misfits'].map(part => [part, new Map()]))]));
	// A round without a new plan returns the program. Every other round adds
	// one, and only a new literal clears plans, so the rounds end.
	for (;;) {
		const checker = program.getTypeChecker(), isPassed = passedFunctions(program, checker), keys = tableKeys(program, checker), found = new Map(files.map(file => [file, scan(program.getSourceFile(file), checker, isPassed, keys)]));
		const add = (...parts) => files.flatMap(file => parts.flatMap(part => [...found.get(file)[part]].map(item => {
			const [node, text] = Array.isArray(item) ? item : [item, true], plan = plans.get(file)[part];
			return !plan.has(node) && plan.set(node, text);
		}))).some(Boolean);
		// A record that a script makes from s.length holds binary64 numbers, but
		// its type shows them only after the reads are converted. A new literal
		// takes its types from the values beside it, so it waits for them. Each
		// other plan can depend on that literal and starts again.
		if (!add(...parts)) {
			if (add('literals')) for (const plan of plans.values()) for (const part of parts) plan[part].clear();
			else if (!add('misfits')) return inferredSlots(program, checker, options, host);
		}
		const previous = program, taken = new Set(names);
		program = ts.createProgram(program.getRootFileNames(), options, { ...host,
			getSourceFile: (name, ...rest) => plans.has(name) ? project(host.getSourceFile(name, ...rest), plans.get(name), taken)
				: previous.getSourceFile(name) ?? host.getSourceFile(name, ...rest),
		}, previous);
	}
}
