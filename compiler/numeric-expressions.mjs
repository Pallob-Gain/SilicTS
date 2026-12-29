// SilicTS machine numeric expression checking. Project license not selected.
// Source facts only. The general soundness pass still owns nonnumeric and
// lifetime checks. Never use a TS arithmetic result ("number") as width proof.
import ts from 'typescript';
import { includesBigInt, isBigInt } from './bigint-comparisons.mjs';
import { analyzeNumericRanges, numericAccessorNames } from './numeric-ranges.mjs';
import { numericAdapter } from './numeric-adapters.mjs';
import { createNumericConstantResolver } from './numeric-constants.mjs';
import { admitsNumber, argumentPosition, argumentText, checkNumericConstraint, resolveNumericSignature, resultTemplate, writtenCollection } from './numeric-overloads.mjs';
import { inferConstantBindings, integralExpression, numericReturns } from './numeric-assignment.mjs';
import { alternatives, assigns, eachValue, elementOf, fits, isFresh, isLiteral, pairLiterals, readValues } from './literal-types.mjs';
import { freshWidths, isMixed, isProjected, isWidened, joinWidths, projectedArgument } from './numeric-constructors.mjs';
import { commonType, constantType, defaultType, holds, isFloat, resultType, sharedType, underlyingType } from './numeric-rules.mjs';
import { chosenMember, contextualType, placeCalls, recordPlace, targetType } from './contextual-types.mjs';
import { isLengthKey, isList, keyTypes, openKey, readsLength } from './length-keys.mjs';
import { presentType } from './optional-types.mjs';
import { elementType, indexedType, isInferredField, patternTypes } from './pattern-members.mjs';
import { isCounting, isScriptRead, isTarget, scriptProblems } from './script-numbers.mjs';

const arithmetic = new Set(['+', '-', '*', '/', '%', '**', '<<', '>>', '>>>', '|', '&', '^']);
const mixedSlots = 'The slots of this tuple have different numeric types. Read them by position or declare one element type, for example f64[].';
const unknownNumber = 'The numeric type of this value is not known here. Declare the type of the variable, record or function that supplies it.';
const relations = new Set(['<', '>', '<=', '>=', '==', '!=', '===', '!==']);
const choice = new Set(['&&', '||', '??']), fallbacks = new Set(['||', '??', '||=', '??=']);
const mathOps = new Set(['floor', 'ceil', 'round', 'trunc', 'abs', 'sign', 'sqrt', 'sin', 'cos', 'tan',
	'log', 'exp', 'pow', 'min', 'max', 'clz32', 'imul']);
const numeric = t => !!(t?.flags & ts.TypeFlags.NumberLike);
const js = node => !!(node.flags & ts.NodeFlags.JavaScriptFile);
const isParam = type => !!(type?.flags & ts.TypeFlags.TypeParameter);
// Stop at a converted JavaScript read: its value is not the inner one.
const unwrap = node => {
	while (node && ts.isParenthesizedExpression(node) && !isScriptRead(node)) node = node.expression;
	return node;
};
const jsdocType = node => js(node) ? ts.isFunctionLike(node) ? ts.getJSDocReturnType(node) : ts.getJSDocType(node) : undefined;

export function machineExpressions(validator, declarations, options) {
	const { checker, types, program } = validator;
	const { pointer = 32, builtins } = options;
	const constant = createNumericConstantResolver(checker, { builtins });
	const kinds = new Map(), conversions = new Map(), casts = new Map(), operations = new Map(), adapters = new Map();
	const patternStores = new Map(), patternLiterals = new Set(), patternTargets = new Set(), assignedSlots = new Map();
	const callbacks = new Set(), callbackReceivers = new Map(), scalarIntrinsics = new WeakSet(), inferredSets = new Map();
	const appliedLists = new Set(), delegated = new Map(), indirectArguments = new Map(), scriptValues = new Set(), scriptUpdates = new Map();
	const scriptCalls = new Map(), scriptCopies = new Map(), searches = new Set();
	const inferredCallbackResults = new WeakMap(), exactCalls = new Map(), structuredCalls = new Set();
	// The write solver asks for widths before the declarations below run.
	// Keep every value that a width rule can read above the solver.
	let asserted, concealed, stored, sharing, decimals;
	const fixedTypes = new Map(), decimalTypes = new Map();
	const resolving = new Set(), askedLists = new Set(), rowKinds = new Map(), projected = new Map();
	// Callbacks whose result type comes only from an integer constant. A
	// fraction that they return is a floating write to that constant's slot.
	const seeded = new Set();
	const byteView = /^(?:Uint(?:8|16|32)|Int(?:8|16|32)|Packed)Array$/;
	const results = new Map(), contexts = new Map(), arrayKinds = new Map(), inProgress = new Set();
	let solved = false;
	const typeAt = node => presentType(checker, node);
	const symbolOf = node => types.symbol(node);
	const contextOf = node => {
		const type = contextualType(checker, node);
		return type?.isUnion() ? chosenContext(node) ?? type : type;
	};
	// TypeScript selects the member of a union by { kind: 'on', level: 1 }, but
	// not by { kind: 'on' as const, level: 1 } or by the names of its fields.
	function chosenContext(node) {
		const { parent } = node, field = ts.isPropertyAssignment(parent) && patternKey(parent.name);
		if (ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) && parent.condition !== node) return chosenContext(parent);
		if (field === false || field === undefined) {
			const owner = ts.isArrayLiteralExpression(parent) && chosenContext(parent), type = owner && checker.getNonNullableType(owner);
			return !type ? chosenSlot(node, parent) : checker.isTupleType(type) ? checker.getTypeArguments(type)[parent.elements.indexOf(node)] : indexType(type);
		}
		const literal = parent.parent, owner = contextOf(literal), members = owner ? objectParts(owner) : [], own = members.length && typeAt(literal);
		if (!own) return;
		const slotOf = (type, name) => {
			const slot = checker.getPropertyOfType(type, name);
			return slot ? checker.getTypeOfSymbol(slot) : checker.getIndexTypeOfType(type, ts.IndexKind.String);
		};
		const chosen = members.filter(member => own.getProperties().every(({ name }) => {
			const given = slotOf(own, name), slot = slotOf(member, name);
			return slot && (name === field || hidesNumber(given) || checker.isTypeAssignableTo(given, slot));
		}) && member.getProperties().every(item => item.flags & ts.SymbolFlags.Optional || checker.getPropertyOfType(own, item.name)));
		if (!chosen.length || chosen.length === members.length && owner === contextualType(checker, literal)) return;
		return checker.getUnionType(chosen.map(member => slotOf(member, field)));
	}
	// The 0.5 of ['gain', 0.5] takes the type of the tuple that starts with 'gain'.
	function chosenSlot(node, literal) {
		const owner = ts.isArrayLiteralExpression(literal) && !literal.elements.some(ts.isSpreadElement) && contextOf(literal), members = owner ? objectParts(owner) : [], index = members.length && literal.elements.indexOf(node);
		if (members.length < 2 || !members.every(type => checker.isTupleType(type))) return;
		const chosen = members.map(typeArguments).filter(slots => slots.length === literal.elements.length &&
			literal.elements.every((item, i) => i === index || ts.isOmittedExpression(item) || hidesNumber(typeAt(item)) || checker.isTypeAssignableTo(typeAt(item), slots[i])));
		if (chosen.length && chosen.length < members.length) return checker.getUnionType(chosen.map(slots => slots[index]));
	}
	const isCollection = type => ['Map', 'ReadonlyMap', 'Set', 'ReadonlySet', 'MapIterator', 'SetIterator'].some(name => builtins?.isType(type, name));
	const isProtocol = type => ['Generator', 'Iterable', 'IterableIterator', 'Iterator', 'IteratorObject', 'IterableCursor'].some(name => builtins?.isType(type, name));
	const isMap = type => builtins?.isType(type, 'Map') || builtins?.isType(type, 'ReadonlyMap');
	const typeArguments = type => type.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type) : [];
	const samePair = (type, args) => args.length === 2 && checker.isTupleType(type) &&
		typeArguments(type).length === 2 && typeArguments(type).every((item, i) => item === args[i]);
	const conflicts = new Map();
	const report = (node, code, msg) => validator.error(node, code, msg);
	// A contextual scalar slot can make TS report the whole constraint
	// instead of T. Keep the actual parameter identity for 98026.
	function numericParameter(type) {
		if (isParam(type) && admitsNumber(type, checker)) return type;
	}
	function parameterValue(node) {
		const type = typeAt(node);
		if (!type.isUnion()) return numericParameter(type);
		const symbol = symbolOf(unwrap(node));
		if (symbol) return numericParameter(checker.getTypeOfSymbol(symbol));
	}
	const genericError = node => report(node, 98026, 'A type parameter has no machine type here. Use a concrete type or an explicit conversion.');
	function guarded(node, work) {
		try { return work(); } catch (error) {
			if (!(error instanceof RangeError) || !(error.code >= 98016 && error.code <= 98026)) throw error;
			report(error.node ?? node, error.code, error.message);
		}
	}
	// Binary64 is projected to TS number for the machine SDK. Accept it
	// only at a type boundary, never as a fallback for a computed value.
	function annotated(type) {
		if (!type) return;
		const native = types.nativeKind(type);
		if (native) return native;
		if (type.flags === ts.TypeFlags.Number) return 'f64';
		if (type.flags & ts.TypeFlags.EnumLike) {
			const decl = type.symbol?.valueDeclaration, owner = decl && ts.isEnumMember(decl) ? decl.parent : decl;
			if (owner && ts.isEnumDeclaration(owner)) return checker.isTypeAssignableTo(type, checker.getNumberType()) ? enumKind(owner) : undefined;
		}
		if (type.isUnion()) {
			const members = new Set(type.types.map(annotated).filter(Boolean));
			const [kind] = members;
			// The i32 of i32 | 0.5 cannot store the 0.5.
			if (members.size === 1 && (isFloat(kind) || !type.types.some(part => part.flags === ts.TypeFlags.NumberLiteral && !holds(kind, part, pointer)))) return kind;
		}
	}
	// One member can fit a smaller type than the enum that names it.
	function enumWidth(type) {
		type &&= checker.getNonNullableType(type);
		return type?.flags & ts.TypeFlags.EnumLike ? annotated(type) : undefined;
	}
	// §19: a number in a JavaScript source is binary64 unless JSDoc or an
	// SDK declaration names a machine kind.
	function scriptWidth(type) {
		if (!type) return;
		const native = types.nativeKind(type);
		if (native) return native;
		if (numeric(type)) return 'f64';
		if (type.isUnion()) {
			const members = new Set(type.types.map(scriptWidth).filter(Boolean));
			if (members.size === 1) return [...members][0];
		}
	}
	// An f32 holds another number than the 0.1 of a script. If the program shares such a decimal, each fixed fraction is an f64.
	function writtenKind(nodes) {
		const kind = constant.underlyingType(nodes);
		return kind === 'f32' && sharesDecimals() ? 'f64' : kind;
	}
	// const STEP = 0.1 and { low: 0.1 } as const show a fixed number, just like the type 0.1 | 0.7.
	function isFixedPlace(node) {
		if (js(node) || !sharesDecimals()) return false;
		let { parent } = node, from = node;
		while (ts.isParenthesizedExpression(parent) || ts.isPrefixUnaryExpression(parent) || ts.isAsExpression(parent) && ts.isConstTypeReference(parent.type) || ts.isSatisfiesExpression(parent) && parent.projected ||
			ts.isConditionalExpression(parent) && parent.condition !== from) [from, parent] = [parent, parent.parent];
		const shown = ts.isPropertyAssignment(parent) || (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent)) && !parent.type ? parent.initializer === from && typeAt(parent.name) :
			ts.isArrayLiteralExpression(parent) ? checker.isTupleType(typeAt(parent)) && typeArguments(typeAt(parent))[parent.elements.indexOf(from)] : undefined;
		const fn = shown === undefined && (ts.isArrowFunction(parent) && parent.body === from ? parent : ts.isReturnStatement(parent) ? ts.findAncestor(parent, ts.isFunctionLike) : undefined);
		const result = fn && !fn.type && checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn));
		const type = shown || result && (checker.getPromisedTypeOfPromise(result) ?? result);
		return !!type && !annotated(type) && numbersOf(type).some(part => part.flags & ts.TypeFlags.NumberLiteral);
	}
	const fixedWidth = (kind, values) => kind === 'f32' && values.flatMap(alternatives).some(item => constant(item)?.family === 'floating' && isFixedPlace(item)) ? 'f64' : kind;
	const enumTypes = new Map(), mixedReads = new Map(), lengthReads = new Map(), openOperations = new Set();
	function enumKind(decl) {
		const symbol = symbolOf(decl.name);
		if (!enumTypes.has(symbol)) {
			const members = symbol.declarations.filter(ts.isEnumDeclaration).flatMap(d => [...d.members]);
			enumTypes.set(symbol, writtenKind(members));
		}
		return enumTypes.get(symbol);
	}
	const otherTypes = new Set([ts.SyntaxKind.UndefinedKeyword, ts.SyntaxKind.StringKeyword, ts.SyntaxKind.BooleanKeyword]);
	function declared(node) {
		if (!node?.type) return;
		const type = checker.getTypeFromTypeNode(node.type);
		// A script stores f64 in a field of @type {{ level: 0.5 | 5 }}.
		if (js(node) && ts.isPropertySignature(node) && holdsNumber(type)) return annotated(type) ?? 'f64';
		let annotation = node.type;
		// Follow real aliases, never a type spelling supplied by the program.
		const seen = new Set();
		while (ts.isTypeReferenceNode(annotation) && !seen.has(annotation)) {
			seen.add(annotation);
			const decl = symbolOf(annotation.typeName)?.declarations?.[0];
			if (decl && ts.isEnumDeclaration(decl)) return enumKind(decl);
			if (!decl || !ts.isTypeAliasDeclaration(decl)) break;
			annotation = decl.type;
		}
		if (ts.isLiteralTypeNode(annotation)) return writtenKind([annotation]);
		if (ts.isUnionTypeNode(annotation)) {
			// 0.5 | 5 | null and 1 | 5 | 'auto' have the type of their numbers.
			const literals = annotation.types.filter(item => ts.isLiteralTypeNode(item) &&
				(ts.isNumericLiteral(item.literal) || ts.isPrefixUnaryExpression(item.literal)));
			if (literals.length && annotation.types.every(item => ts.isLiteralTypeNode(item) || otherTypes.has(item.kind)))
				return writtenKind(literals);
		}
		// Level | null has the type of the numbers that Level names.
		return annotated(type) ?? literalKind(type);
	}
	// A numeric string index signature fixes the value width even when
	// TypeScript has erased the f64 alias. Keep dictionary keys as strings.
	// Explicit named properties and narrowed mixed slots retain their own
	// storage rules. Numeric sequence indices still use arrayElement.
	// The v of { v: f64 | string } can be a number. Its declaration names the storage of that number.
	function readsNumber(type, node) {
		return js(node) ? checker.isTypeAssignableTo(type, checker.getNumberType()) : holdsPlain(type);
	}
	function dictionaryWidth(node) {
		const owner = checker.getNonNullableType(typeAt(node.expression));
		const entry = checker.getIndexTypeOfType(owner, ts.IndexKind.String);
		// An absent dictionary key may read as undefined, and a key can hold
		// null. The declared slot still fixes the representation of a number.
		const value = entry && checker.getNonNullableType(entry);
		if (!value || !readsNumber(value, node)) return;
		const key = ts.isPropertyAccessExpression(node) ? node.name : unwrap(node.argumentExpression);
		if (ts.isElementAccessExpression(node) && !checker.isTypeAssignableTo(typeAt(key), checker.getStringType())) return;
		if ((ts.isPropertyAccessExpression(node) || ts.isStringLiteralLike(key)) &&
			checker.getPropertyOfType(owner, key.text)) return;
		const kind = annotated(value);
		if (!kind) return js(node) || !holdsPlain(typeAt(node)) ? undefined : literalKind(value);
		if (kind === annotated(typeAt(node))) return kind;
	}
	// The write solver runs before the general expression pass. Recover
	// only widths that need no provisional bindings or contextual typing.
	// TS has already widened these literals to number[] by this point.
	const literalWidths = new WeakMap();
	function integerArrayWidth(source) {
		let node = unwrap(source);
		const seen = new Set();
		while (ts.isIdentifier(node)) {
			const decl = symbolOf(node)?.valueDeclaration;
			if (!decl || !ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent)
				|| !(decl.parent.flags & ts.NodeFlags.Const) || decl.type || ts.getJSDocType(decl)
				|| !decl.initializer || seen.has(decl) || decl.getSourceFile() !== source.getSourceFile()) return;
			seen.add(decl);
			node = unwrap(decl.initializer);
		}
		if (!ts.isArrayLiteralExpression(node) || js(node) || !node.elements.length
			|| contextOf(node)) return;
		if (!literalWidths.has(node)) {
			const terms = node.elements.map(item => constant(item));
			const width = terms.every(t => t && t.family !== 'floating') ? underlyingType(terms) : undefined;
			literalWidths.set(node, width);
		}
		return literalWidths.get(node);
	}
	// The numbers in a list of a script, such as for (const v of ids()) or ids()[0].
	function scriptElements(source) {
		let node = unwrap(source);
		const item = checker.isArrayType(checker.getNonNullableType(typeAt(node))) && indexType(checker.getNonNullableType(typeAt(node)));
		if (!item || !(checker.getNonNullableType(item).flags & ts.TypeFlags.Number)) return;
		for (const seen = new Set(); ts.isIdentifier(node);) {
			const decl = symbolOf(node)?.valueDeclaration;
			if (!decl || !ts.isVariableDeclaration(decl) || seen.has(decl)) return;
			if (js(decl)) return 'f64';
			if (decl.type || !decl.initializer || !ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const)) return;
			seen.add(decl);
			node = unwrap(decl.initializer);
		}
		if (ts.isAwaitExpression(node)) node = unwrap(node.expression);
		const called = ts.isCallExpression(node) && checker.getResolvedSignature(node);
		return called && called.declaration && js(called.declaration) && !called.declaration.typeParameters && !called.mapper ? 'f64' : undefined;
	}
	function removedIntegerWidth(node) {
		if (!ts.isCallExpression(node) || node.arguments.length || node.questionDotToken) return;
		const prop = unwrap(node.expression);
		if (!ts.isPropertyAccessExpression(prop) || prop.questionDotToken ||
			!['pop', 'shift'].includes(prop.name.text)) return;
		const decl = checker.getResolvedSignature(node)?.declaration;
		if (decl?.parent?.name?.text === 'Array' && builtins?.isOwnedSource(decl.getSourceFile()) &&
			checker.isArrayType(typeAt(prop.expression))) return integerArrayWidth(prop.expression);
	}
	const declaredKind = type => type && (annotated(type) ?? literalKind(type));
	function leaf(node) {
		const own = enumWidth(typeAt(node));
		if (own) return own;
		if (isLengthRead(node)) return lengthRead(node);
		if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) {
			const key = ts.isPropertyAccessExpression(node) ? node.name : unwrap(node.argumentExpression);
			const kind = dictionaryWidth(node) ?? lengthWidth(typeAt(node.expression), key?.text);
			if (kind) return kind;
		}
		// The preview SDK deliberately erases the f64 brand. Recover it
		// from a declared index signature or the verified typed array,
		// never from a widened arithmetic result in an untyped array.
		if (ts.isElementAccessExpression(node)) {
			const base = unwrap(node.expression);
			const array = symbolOf(base)?.valueDeclaration;
			if (array?.type && !ts.isFunctionLike(array))
				return declaredKind(indexType(checker.getTypeFromTypeNode(array.type)));
			if (builtins?.isType(typeAt(base), 'Float64Array')) return 'f64';
			const width = integerArrayWidth(base) ?? scriptElements(base);
			if (width) return width;
		}
		const decl = symbolOf(node)?.valueDeclaration;
		if (decl && ts.isParameter(decl) && contexts.has(decl)) return contexts.get(decl);
		// ids().forEach(v => { sum += v; })
		if (decl && ts.isParameter(decl) && !decl.type && decl.parent.parameters[0] === decl && ts.isCallExpression(decl.parent.parent) && decl.parent.parent.arguments[0] === decl.parent &&
			ts.isPropertyAccessExpression(decl.parent.parent.expression) && !['reduce', 'reduceRight', 'sort'].includes(decl.parent.parent.expression.name.text)) {
			const width = scriptElements(decl.parent.parent.expression.expression);
			if (width) return width;
		}
		if (decl && ts.isVariableDeclaration(decl) && !decl.type && ts.isVariableDeclarationList(decl.parent)
			&& ts.isForOfStatement(decl.parent.parent)
			&& !decl.parent.parent.awaitModifier) {
			const list = decl.parent.parent.expression, width = integerArrayWidth(list) ?? loopWidth(list) ?? scriptElements(list);
			if (width) return width;
		}
		if (decl && ts.isBindingElement(decl) && !decl.dotDotDotToken && ts.isIdentifier(node)) {
			const width = patternWidth(decl);
			if (width) return width;
		}
		if (decl?.type && !ts.isFunctionLike(decl)) return declared(decl) ?? annotated(typeAt(node));
		if (ts.isCallExpression(node)) {
			const signature = checker.getResolvedSignature(node);
			if (signature?.declaration?.type) return removedIntegerWidth(node) ?? annotated(signature.getReturnType()) ?? foundElement(node) ??
				(js(node) || !node.typeArguments && namesParameter(signature.declaration.type, signature.declaration) ? undefined : literalKind(signature.getReturnType()));
		}
		// The declared Promise<i32 | undefined> of a call or a variable.
		if (ts.isAwaitExpression(node)) {
			const source = unwrap(node.expression), type = ts.isCallExpression(source) ? checker.getResolvedSignature(source)?.declaration?.type &&
				checker.getResolvedSignature(source).getReturnType() : symbolOf(source)?.valueDeclaration?.type && typeAt(source);
			return type && builtins?.isType(type, 'Promise') ? annotated(checker.getTypeArguments(type)[0]) : undefined;
		}
	}
	const seeds = new Map();
	const bindings = guarded(undefined, () => inferConstantBindings(validator, declarations, {
		constant, builtins, typeOf: leaf, literalKind, removedIntegerWidth, enumWidth, isFixedPlace, inferUninitialized: true, contexts, seeds,
	})) ?? new Map();
	solved = true;
	function fractionalWrite(node) {
		const c = constant(node);
		if (c) return c.family === 'floating' && !Number.isInteger(c.value);
		if (!isFloat(expression(node))) return false;
		const math = builtins?.value('Math');
		return !integralExpression(node, constant, call => {
			if (!math || !ts.isCallExpression(call)) return;
			const callee = unwrap(call.expression);
			if (ts.isPropertyAccessExpression(callee) && symbolOf(unwrap(callee.expression)) === math)
				return callee.name.text;
		}, arm => expression(arm));
	}
	// The value of a JavaScript literal or of a const that names one.
	function scriptConstant(node) {
		while (ts.isParenthesizedExpression(node)) node = node.expression;
		if (ts.isNumericLiteral(node)) return Number(node.text);
		if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
			const value = scriptConstant(node.operand);
			return value === undefined ? undefined : -value;
		}
		const decl = ts.isIdentifier(node) ? symbolOf(node)?.valueDeclaration : undefined;
		return decl && js(decl) && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer && !ts.getJSDocType(decl) &&
			decl.parent.flags & ts.NodeFlags.Const ? scriptConstant(decl.initializer) : undefined;
	}
	// A default of a JavaScript pattern, such as { a, b = a }, whose value the
	// integer slot stores exactly.
	function fitsSlot(node, to) {
		while (ts.isParenthesizedExpression(node)) node = node.expression;
		if (isFloat(to)) return true;
		if (ts.isConditionalExpression(node)) return fitsSlot(node.whenTrue, to) && fitsSlot(node.whenFalse, to);
		const value = scriptConstant(node);
		if (value !== undefined) return !Object.is(value, -0) && holds(to, { value }, pointer);
		const from = expression(node);
		return from && !isFloat(from) ? holds(to, from, pointer) : !fractionalWrite(node);
	}
	function record(node, kind) {
		if (kind && kind !== 'bool') kinds.set(node, kind);
		return kind;
	}
	function convert(node, to, extra) {
		// A Promise and the bigint of x: f64 | bigint keep what they hold.
		if (!to || !node || isBigInt(typeAt(node)) || promised(typeAt(node)).length && !holdsPlain(typeAt(node))) return;
		if (parameterValue(node) && (!extra?.mode || extra.mode === 'index')) return genericError(node);
		if (to === 'f64' && (!extra?.mode || extra.mode === 'common') && !js(node) && kinds.get(node) === 'f32') forget(node, !extra?.mode);
		// An index can lose a fraction. Preserve the original value for 98121.
		const from = expression(node, extra?.mode === 'index' ? undefined : to);
		if (extra?.mode === 'index' && !isFloat(from)) return;
		// TypeScript lets a script put 2.5 into a list of 1 | 5 through a name for number[]. Such a number must not lose its fraction.
		const isFixed = from === 'f64' && !extra && !isFloat(to) && js(node) && numbersOf(contextOf(node) ?? typeAt(node)).some(part => part.flags & ts.TypeFlags.NumberLiteral);
		if (from) conversions.set(node, { to, ...extra, ...isFixed && { exact: true } });
		// Without a known source there is no conversion, and the value would
		// keep a type that its new place may not have.
		else if (!js(node) && (!extra?.mode || extra.mode === 'common') && holdsNumber(typeAt(node))) reportUnknown(node);
	}
	// 0.1 in low ? 0.1 : 5 takes the type of its place, and so does low * 0.1
	// if the place is not only another branch. An earlier read without a
	// place gave them an f32. Forget it, so the next read sees the place.
	function forget(node, place) {
		const read = [], visit = at => {
			const held = unwrap(at), value = constant(held), op = ts.isBinaryExpression(held) && ts.tokenToString(held.operatorToken.kind);
			const parts = value ? [] : ts.isConditionalExpression(held) ? [held.whenTrue, held.whenFalse] : choice.has(op) || place && arithmetic.has(op) ? [held.left, held.right] :
				place && ts.isPrefixUnaryExpression(held) && held.operator === ts.SyntaxKind.MinusToken ? [held.operand] : [];
			if (value || parts.length) read.push(at, held);
			const open = parts.map(visit).some(Boolean);
			return open || value?.family === 'floating';
		};
		if (visit(node)) for (const item of read) {
			kinds.delete(item);
			conversions.delete(item);
		}
	}
	// The number of f64 | Promise<string> takes the type of its place.
	function holdsPlain(type) {
		type = checker.getNonNullableType(type);
		return (type.isUnion() ? type.types : [type]).some(part => numeric(part) || types.nativeKind(part));
	}
	// The type that the place of a new function requires. A method such as
	// { load() {} } has the place of its field.
	function functionPlace(fn) {
		if (!ts.isMethodDeclaration(fn) && !ts.isGetAccessorDeclaration(fn)) return contextOf(fn);
		return ts.isObjectLiteralExpression(fn.parent) ? checker.getContextualTypeForObjectLiteralElement(fn) : undefined;
	}
	function generatorChannel(decl, index) {
		const note = decl?.type ?? (decl && jsdocType(decl));
		if (!decl?.asteriskToken) return;
		// A generator without a written type takes the one of its place.
		const place = !note && !js(decl) && functionPlace(decl);
		const iterator = note ? checker.getTypeFromTypeNode(note) : place ? checker.getNonNullableType(place).getCallSignatures()[0]?.getReturnType() : undefined;
		if (iterator?.objectFlags & ts.ObjectFlags.Reference) {
			const type = checker.getTypeArguments(iterator)[index];
			return annotated(type) ?? (js(decl) ? undefined : literalKind(type));
		}
	}
	// What a reader of the generator finds in each value.
	function yieldedKind(decl) {
		const kind = generatorChannel(decl, 0), note = js(decl) ? jsdocType(decl) : undefined;
		if (kind || js(decl) && !note) return kind;
		// A script stores the numbers of a Generator<1 | 5 | null> like those of a (1 | 5 | null)[].
		const iterator = note ? checker.getTypeFromTypeNode(note) : checker.getSignatureFromDeclaration(decl).getReturnType();
		return iterator.objectFlags & ts.ObjectFlags.Reference ? scriptLiteral(checker.getTypeArguments(iterator)[0]) : undefined;
	}
	function signatureResult(decl) {
		if (!decl) return;
		if (decl.asteriskToken) return generatorChannel(decl, 1);
		const fixed = js(decl) && decl.body && isAsync(decl) && scriptDelivery(checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(decl)));
		if (fixed) return handedOn(decl) ?? fixed;
		const note = decl.type ?? jsdocType(decl);
		if (note) {
			const t = checker.getTypeFromTypeNode(note);
			return annotated(t) ?? promisedKind(t) ?? (js(decl) ? undefined : literalKind(checker.getPromisedTypeOfPromise(t) ?? t));
		}
		return contexts.get(decl) ?? (js(decl) ? undefined : writtenResult(decl));
	}
	// The word().then(size) that an async script function with a Promise<1 | 5> returns stores the i32 of that function.
	function returnedPlace(node) {
		let { parent } = node;
		for (let from = node; ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) && parent.condition !== from; parent = parent.parent) from = parent;
		const fn = ts.isReturnStatement(parent) ? ts.findAncestor(parent, ts.isFunctionLike) : ts.isArrowFunction(parent) ? parent : undefined;
		// Promise.all([load(), word().then(size)]) in a script makes one list of both numbers.
		return scriptDelivery(fn && isAsync(fn) ? checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn)) : typeAt(node));
	}
	// async () => word().then(size) hands on the number of that Promise as it is.
	function handedOn(decl) {
		if (resolving.has(decl)) return;
		resolving.add(decl);
		const given = numericReturns(decl.body).find(value => promised(typeAt(value)).length), kind = given && awaited(given);
		resolving.delete(decl);
		return kind;
	}
	// The Promise<1 | 2> of an async script function delivers the i32 that a list of Promise.all() and a typed module read.
	function scriptDelivery(type) {
		const item = checker.getPromisedTypeOfPromise(type);
		return item && !annotated(item) ? scriptLiteral(item) : undefined;
	}
	// The type that a place writes for a new function names its result, as in
	// v => v for a (v: string | i32) => string | f64.
	function writtenResult(fn) {
		// The same is true of { get level() { return 5; } } for a written { readonly level: 0.5 | 5 }.
		const field = ts.isGetAccessorDeclaration(fn) && functionPlace(fn);
		if (field) return annotated(field) ?? literalKind(field);
		const method = ts.isMethodDeclaration(fn);
		if (method ? !ts.isObjectLiteralExpression(fn.parent) : !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return;
		const place = functionPlace(fn), signature = place && placeCalls(checker, place)[0], decl = signature?.declaration;
		if (!decl?.type || decl.body || builtins?.isOwnedSource(decl.getSourceFile()) || namesParameter(decl.type, decl) || isInferred(fn)) return;
		const result = signature.getReturnType(), type = checker.getNonNullableType(checker.getPromisedTypeOfPromise(result) ?? result);
		const isOpen = !method && namesGeneric(decl.type) && isOpenArgument(fn);
		if (annotated(type) && !isOpen) return annotated(type);
		const kind = type.isUnion() && type.types.filter(numeric).every(part => part.flags & ts.TypeFlags.NumberLiteral) ? literalKind(type) : undefined;
		// The T of run<T>(o: { load: () => T }) has the values of { load: () => on ? 1.0 : 0.0 }, not their storage.
		return kind && !isFloat(kind) && isOpen && isFloat(ownResult(fn)) ? undefined : kind;
	}
	function namesGeneric(type) { return ts.isTypeReferenceNode(type) && !!(symbolOf(type.typeName)?.flags & ts.SymbolFlags.TypeParameter) || !!ts.forEachChild(type, namesGeneric); }
	// run<Bit>({ load: () => 1 }) names the T, and run({ load: () => 1 }) does not.
	function isOpenArgument(fn) {
		let node = fn.parent;
		while (ts.isObjectLiteralElementLike(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isParenthesizedExpression(node)) node = node.parent;
		return (ts.isCallExpression(node) || ts.isNewExpression(node)) && !node.typeArguments;
	}
	// A script function delivers the 5 of its 1 | 5 as an f64, but a Promise<1 | 5> as an i32.
	function scriptResult(fn) {
		const type = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn));
		return returns(fn) ?? (promised(type).length ? scriptLiteral(checker.getPromisedTypeOfPromise(type)) : scriptWidth(type));
	}
	const isAsync = fn => !!fn.modifiers?.some(item => item.kind === ts.SyntaxKind.AsyncKeyword);
	function returns(decl) {
		const declaredKind = signatureResult(decl);
		if (declaredKind || decl.type || !decl.body) return declaredKind;
		if (js(decl)) {
			if (decl.asteriskToken || jsdocType(decl)) return;
			const type = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(decl));
			return scriptWidth(checker.getPromisedTypeOfPromise(type) ?? type);
		}
		return ownResult(decl);
	}
	function ownResult(decl) {
		if (results.has(decl)) return results.get(decl);
		results.set(decl, undefined);
		const shown = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(decl)), own = enumWidth(checker.getPromisedTypeOfPromise(shown) ?? shown);
		if (own) {
			results.set(decl, own);
			return own;
		}
		const values = numericReturns(decl.body);
		if (!isAsync(decl) && values.some(n => promised(typeAt(n)).length)) {
			const kind = forwards(decl);
			results.set(decl, kind);
			return kind;
		}
		const variants = values.map(n => isAsync(decl) && promised(typeAt(n)).length ? awaited(n) : term(n)).filter(Boolean);
		// return on ? readTemp() : readCount() passes the f32 or the i32 on unchanged.
		const passed = isAsync(decl) ? values.flatMap(choices).filter(n => promised(typeAt(n)).length).map(n => [n, awaited(n)]) : [];
		const isNamed = new Set(passed.map(([, kind]) => kind)).size > 1 && passed.every(([n, kind]) => namesKind(n, kind));
		const result = variants.length && !isNamed ? fixedWidth(commonType(variants.map(t => typeof t === 'string' ? t : constantType(t)), { pointer }), values) : undefined;
		results.set(decl, result);
		return result;
	}

	// A field of Readonly<T>, of Record<K, V> or of a union has no single
	// declaration. The fields that it copies or the written type give its width.
	function derivedMember(base, key, node, member) {
		const width = lengthWidth(typeAt(base), key);
		if (width) return width;
		// The a of const { a = 0.5 } = row shows i32 | 0.5, but the record stores an i32.
		const isDefaulted = ts.isBindingElement(node.parent) && !!node.parent.initializer;
		const type = checker.getNonNullableType(isDefaulted ? checker.getTypeOfSymbol(member) : typeAt(node)), { declarations } = member;
		// The classes of A | B can store v = 1 and v = 0.5 in different types.
		const isOwn = item => ts.isPropertyDeclaration(item) || ts.isGetAccessorDeclaration(item) || ts.isParameter(item);
		const stored = (declarations ?? []).filter(item => !ts.isSetAccessorDeclaration(item) && item.name && holdsPlain(typeAt(item.name)));
		const widthOf = item => (item.type && !ts.isFunctionLike(item) ? declared(item) : isOwn(item) ? binding(item) : literalMember(item)) ?? types.nativeKind(checker.getNonNullableType(typeAt(item.name))) ?? (js(item) ? undefined : literalKind(typeAt(item.name)));
		if (stored.some(item => !item.type && isOwn(item)) && !stored.some(js)) return same(stored.map(widthOf));
		if (!readsNumber(type, node)) return;
		// v: f64 and v: 0.5 | 5 are stored in two types, although TypeScript shows number for the v of A | B.
		// Partial<T> copies the declarations of T, and the fields of Record<K, V> have none.
		const isWritten = (declarations?.length ? stored.length && stored.every(item => item.type) : !js(node)) && !stored.some(js);
		const written = isWritten && stored.length > 1 ? stored.map(widthOf) : [];
		if (written.length && written.every(Boolean)) return same(written);
		const own = annotated(type) ?? (isWritten && !written.length ? literalKind(type) : undefined);
		if (!own && stored.length && !stored.some(js)) return same(stored.map(widthOf));
		if (own !== 'f64' || declarations?.length && declarations.every(item => item.type && !ts.isFunctionLike(item))) return own;
		return inferredMember(member) ?? (js(node) ? undefined : slotWidth(ts.isExpressionNode(base) ? base : base.parent, checker.getNonNullableType(typeAt(base)), key)) ??
			(declarations?.length && declarations.every(isGenericField) ? own : undefined);
	}
	// The v of A | B, which each class declares for itself. The this.v = 0 of a script constructor belongs to its class.
	function isShared(member, node) {
		return !js(node) && new Set(member.declarations?.map(item => ts.isBinaryExpression(item) ? ts.findAncestor(item, ts.isClassLike) : item.parent)).size > 1;
	}
	// wrap(count).value of a function that returns { value: item } for a T.
	function isGenericField(decl) {
		return (ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl)) && !js(decl) && isParameter(present(typeAt(decl.initializer ?? decl.name)));
	}
	// The checker widens f64 to TS number. Recover the declared member
	// width for destructuring aliases and literal keys just as for obj.x.
	// A widened, inferred property has no declaration type to authorize it.
	function declaredMember(base, key, node) {
		if (ts.isObjectBindingPattern(base) && ts.isVariableDeclaration(base.parent) && base.parent.initializer) {
			const field = projectedMember(base.parent.initializer, 'workerFields')?.get(key);
			if (field) return field;
		}
		const member = checker.getPropertyOfType(checker.getNonNullableType(typeAt(base)), key);
		const decl = member?.declarations?.find(ts.isGetAccessorDeclaration) ?? member?.valueDeclaration;
		if (member && (!decl || isGenericField(decl) || isShared(member, node))) return derivedMember(base, key, node, member);
		// Literal indexing resolves the same accessor as dot syntax. Its
		// inferred result (including f64) survives TypeScript's widening.
		if (decl && ts.isGetAccessorDeclaration(decl)) return binding(decl);
		// An optional field or a chain adds undefined, never another width.
		if (!decl?.type || ts.isFunctionLike(decl) ||
			!readsNumber(checker.getNonNullableType(typeAt(node)), node)) return;
		return declared(decl) ?? (js(node) || mixesMember(base, key) ? undefined : literalKind(checker.getTypeOfSymbol(member)));
	}

	// TS shows an f64 slot of a tuple as number, but it also infers number
	// for computed widths. Follow aliases, elements and built-in accessors
	// back to a tuple type that the source wrote, to a literal, or to a
	// built-in collection. The storage checks of a collection reject every
	// width that its type arguments do not show.
	function slotWidth(node, type, key, seen = new Set()) {
		node = unwrap(node);
		if (!node || seen.has(node)) return;
		seen.add(node);
		const mentions = t => contains(t, type);
		const noted = annotation => annotation && mentions(checker.getTypeFromTypeNode(annotation)) ? 'f64' : undefined;
		const from = next => slotWidth(next, type, key, seen);
		const same = nodes => {
			const [width, ...others] = nodes.map(from);
			return others.every(item => item === width) ? width : undefined;
		};
		const access = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
		if (ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) return from(node.expression);
		if (assigns(node)) return slotWidth(node.left, checker.getNonNullableType(targetType(checker, node.left)), key, seen);
		if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node))
			// The numbers of [level] as (0.5 | 5)[] keep their type, although the T of wrap([level]) shows number[].
			return ts.isConstTypeReference(node.type) || isProjected(node.type) ? isSlotNumber(node) ?? from(node.expression) :
				noted(node.type) ?? (ts.isSatisfiesExpression(node) ? from(node.expression) : undefined);
		const arms = alternatives(node);
		if (arms[0] !== node) return same(arms.filter(arm => !(typeAt(arm).flags & ts.TypeFlags.Nullable)));
		if (ts.isObjectLiteralExpression(node)) return same(node.properties.map(field => field.initializer ?? field.expression ?? field.name)
			.filter(value => mentions(typeAt(value))));
		if (ts.isArrayLiteralExpression(node)) {
			const inner = node.elements.filter(item => mentions(typeAt(item)));
			if (solved && !inner.length && checker.isArrayType(type) && isSameType(typeAt(node), type)) return arrayElement(node);
			if (inner.length || !checker.isTupleType(typeAt(node))) return same(inner.length ? inner : node.elements);
			// The slots before the first spread have fixed positions.
			const item = solved && !node.elements.slice(0, Number(key) + 1).some(ts.isSpreadElement) ? node.elements[key] : undefined;
			if (!item) return;
			arrayElement(node);
			return conversions.get(item)?.to ?? expression(item);
		}
		if (ts.isSpreadElement(node)) return from(node.expression);
		if (ts.isExpressionNode(node)) {
			// A Map or Set names its exact types, also inside Promise<Map<int, f64>>.
			const named = (t, depth = 0) => isCollection(t) && (mentions(t) || isMap(t) && samePair(type, typeArguments(t))) ||
				depth < 8 && (t.isUnion() ? t.types : typeArguments(t)).some(item => named(item, depth + 1));
			if (named(checker.getNonNullableType(typeAt(node)))) return 'f64';
		}
		if (ts.isNewExpression(node)) return node.typeArguments?.map(noted).find(Boolean);
		if (ts.isCallExpression(node)) {
			const decl = checker.getResolvedSignature(node)?.declaration, callee = unwrap(node.expression);
			const written = noted(decl?.type ?? (decl && jsdocType(decl)));
			if (written) return written;
			const method = ts.isPropertyAccessExpression(callee) && callee.name.text;
			const sequence = method && checker.isArrayType(checker.getNonNullableType(typeAt(callee.expression)));
			// The call itself gives the parameters of its callbacks their widths.
			if (solved) expression(node);
			if (method === 'entries' && builtins?.isType(typeAt(node), 'ArrayIterator') && typeArguments(typeAt(node))[0] === type)
				return key === '0' ? 'i32' : elementWidth(callee.expression);
			if (sequence && method === 'map') {
				// The get of ids.map(get) can have a written result.
				let mapper = node.arguments[0] && unwrap(node.arguments[0]);
				const named = mapper && ts.isIdentifier(mapper) && symbolOf(mapper)?.valueDeclaration;
				if (named) mapper = ts.isVariableDeclaration(named) && !named.type && named.parent.flags & ts.NodeFlags.Const && named.initializer ? unwrap(named.initializer) : named;
				if (!mapper || !(ts.isArrowFunction(mapper) || ts.isFunctionExpression(mapper) || named && ts.isFunctionDeclaration(mapper) && mapper.body)) return;
				return noted(mapper.type) ?? same(numericReturns(mapper.body));
			}
			const returned = decl?.type || !decl?.body || decl.typeParameters || js(decl) ? undefined :
				type.flags & ts.TypeFlags.Number ? returns(decl) : same(numericReturns(decl.body));
			if (returned) return returned;
			const inputs = method === 'all' && decl?.parent?.name?.text === 'PromiseConstructor' &&
				builtins?.isOwnedSource(decl.getSourceFile()) && node.arguments[0] && unwrap(node.arguments[0]);
			// for (const [a] of await Promise.all([load(1), load(2)])) reads the lists that the Promises deliver.
			const isRow = inputs && checker.isArrayType(type) && !isSameType(checker.getAwaitedType(typeAt(node)), type);
			if (isRow) return ts.isArrayLiteralExpression(inputs) ? same(inputs.elements.filter(item => mentions(typeAt(item)))) : from(inputs);
			if (inputs && solved && ts.isArrayLiteralExpression(inputs) && !inputs.elements.some(ts.isSpreadElement))
				return settledWidth(inputs.elements[key], seen);
			// The call was resolved again if a type argument had another width.
			const exact = solved && decl?.typeParameters && exactCalls.get(node);
			const [result, given] = solved && decl && !js(decl) && !builtins?.isOwnedSource(decl.getSourceFile()) &&
				partOf(resultTemplate(checker, decl), typeAt(node), type) || [];
			const slot = isParameter(result) ? result : result && slotOf(result, key);
			if (isParameter(slot)) {
				const own = decl.typeParameters?.findIndex(item => checker.getTypeAtLocation(item.name) === slot) ?? -1;
				// both(): [B, A] of a class returns the exact numbers of its
				// instance. If T is a tuple, other calls can store a tuple there.
				if (own < 0 && slot !== result && slotOf(type, key)?.flags === ts.TypeFlags.Number) return 'f64';
				if (exact?.[own]) return exact[own];
				const passed = own < 0 || slot !== result ? undefined : passedWidth(node, decl, own, given, type, key, seen);
				if (passed) return passed;
			}
			if (exact) {
				const inferred = checker.getTypeArgumentsForResolvedSignature(checker.getResolvedSignature(node));
				if (exact.every((width, i) => width || inferred?.[i] && !hidesNumber(inferred[i]))) return 'f64';
			}
			return decl?.type && (!decl.typeParameters?.length || sequence) &&
				(method || ts.isElementAccessExpression(callee)) ? from(callee.expression) : undefined;
		}
		const written = noted(node.type ?? jsdocType(node));
		if (written) return written;
		if (ts.isVariableDeclaration(node))
			return from(node.initializer ?? (ts.isForOfStatement(node.parent.parent) ? node.parent.parent.expression : undefined));
		if (ts.isParameter(node)) {
			// An array method passes its receiver's elements to a callback.
			// The accumulator of reduce has a type of its own.
			const call = node.parent.parent, callee = ts.isCallExpression(call) && call.arguments[0] === node.parent && unwrap(call.expression);
			// The p of a (p: [f64, f64]) => f64 and the sum of a reduce<[f64, f64]>() have a written type.
			const place = js(node) ? undefined : functionPlace(node.parent), signature = place && checker.getNonNullableType(place).getCallSignatures()[0];
			const formal = signature?.parameters[node.parent.parameters.indexOf(node)]?.valueDeclaration?.type;
			const isOpen = formal && namesGeneric(formal), args = isOpen && (ts.isCallExpression(call) || ts.isNewExpression(call)) ? [...call.typeArguments ?? [], ...call.arguments ?? []] : [];
			const given = formal && !isOpen ? noted(formal) : args.map(item => ts.isTypeNode(item) ? noted(item) : item === node.parent ? noted(item.type) : from(item)).find(Boolean);
			if (given) return given;
			return callee && ts.isPropertyAccessExpression(callee) &&
				(callee.name.text !== 'reduce' || node.parent.parameters[0] !== node) ? from(callee.expression) : undefined;
		}
		if (ts.isBindingElement(node)) {
			// The rest of a tuple is a new tuple with the same slots.
			if (node.dotDotDotToken) {
				const owner = checker.getNonNullableType(typeAt(node.parent));
				return checker.isTupleType(owner) ? slotWidth(node.parent.parent, owner, String(node.parent.elements.indexOf(node) + Number(key)), seen) : undefined;
			}
			const name = ts.isArrayBindingPattern(node.parent) ? String(node.parent.elements.indexOf(node)) : patternKey(node.propertyName ?? node.name);
			const field = name !== undefined && checker.getPropertyOfType(checker.getNonNullableType(typeAt(node.parent)), name);
			return noted(field?.valueDeclaration?.type) ?? from(node.parent.parent);
		}
		const decl = symbolOf(node)?.valueDeclaration;
		if (access) return noted(decl?.type) ?? from(decl?.initializer) ?? (!decl || decl.type || ts.isObjectLiteralElement(decl) ? from(node.expression) : undefined);
		return decl && (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl)) ? from(decl) : undefined;
	}
	// If T is a list, tuple or record, a call returns a part of its arguments.
	function passedWidth(node, decl, own, given, type, key, seen) {
		const parameter = decl.typeParameters[own], parameters = decl.parameters.filter(item => !ts.isIdentifier(item.name) || item.name.text !== 'this');
		const args = node.arguments ?? [], passed = new Set();
		const uses = item => ts.isTypeReferenceNode(item) && symbolOf(item.typeName)?.declarations?.[0] === parameter || !!ts.forEachChild(item, uses);
		if (args.some(ts.isSpreadElement)) return;
		const [width, ...others] = args.flatMap((arg, i) => {
			const formal = parameters[Math.min(i, parameters.length - 1)]?.type, value = symbolOf(arg) ?? arg, shown = typeAt(arg);
			if (!formal || !uses(formal) || passed.has(value)) return [];
			passed.add(value);
			// The type of a new literal can differ from T in its numbers.
			const part = contains(shown, type) ? type : checker.getTypeFromTypeNode(formal) === checker.getTypeAtLocation(parameter.name) ? partOf(shown, given, type)?.[0] : undefined;
			return [part && slotWidth(arg, part, key, seen)];
		});
		return others.every(item => item === width) ? width : undefined;
	}
	function isParameter(type) {
		return !!type && !!(type.flags & ts.TypeFlags.TypeParameter);
	}
	// The checker copies the type of a tuple literal.
	function isSameType(a, b) {
		// The type of a new [level] is another object than the number[] of a parameter.
		return a === b || (checker.isTupleType(a) || checker.isArrayType(a)) && a.target === b.target && typeArguments(a).every((item, i) => item === typeArguments(b)[i]);
	}
	function contains(type, part, depth = 0, passed = new Set()) {
		if (isSameType(type, part)) return true;
		if (depth > 7 || passed.has(type)) return false;
		passed.add(type);
		const fields = type.objectFlags & ts.ObjectFlags.Anonymous ? type.getProperties().map(checker.getTypeOfSymbol) : [];
		return [...type.isUnionOrIntersection() ? type.types : typeArguments(type), ...fields].some(item => contains(item, part, depth + 1, passed));
	}
	// The type that a slot of a list, tuple or record has, without null and undefined.
	function slotOf(type, key) {
		const field = checker.getPropertyOfType(type, String(key));
		return present(checker.isArrayType(type) ? typeArguments(type)[0] : field && checker.getTypeOfSymbol(field));
	}
	// A type without null and undefined. The checker writes a present T as T & {}.
	function present(type) {
		if (!type?.isUnionOrIntersection()) return type;
		const rest = type.types.filter(item => type.isUnion() ? !(item.flags & ts.TypeFlags.Nullable) : isParameter(item) || item.getProperties().length);
		return rest.length === 1 ? present(rest[0]) : checker.getNonNullableType(type);
	}
	// The part of a type that stands where another type shows a part: [B, A]
	// for the tuple in { pair: [f64, int] }, or T if T contains that tuple. The
	// second result is what the other type shows there.
	function partOf(type, shown, part, depth = 0) {
		[type, shown] = [present(type), present(shown)];
		if (!type || !shown || depth > 8) return;
		if (isSameType(shown, part) || isParameter(type)) return contains(shown, part) ? [type, shown] : undefined;
		const pairs = typeArguments(type).length && type.target === shown.target ? typeArguments(type).map((item, i) => [item, typeArguments(shown)[i]]) :
			type.objectFlags & ts.ObjectFlags.Anonymous ? type.getProperties().map(field => [field, checker.getPropertyOfType(shown, field.name)]
				.map(item => item && checker.getTypeOfSymbol(item))) : [];
		// push() can add another T to a T[], and so can the methods of a class.
		const isFixed = checker.isTupleType(type) || !typeArguments(type).length;
		for (const [from, to] of pairs) {
			const found = partOf(from, to, part, depth + 1);
			if (found) return isFixed || !isParameter(found[0]) || part.flags & ts.TypeFlags.Number ? found : undefined;
		}
	}
	// Whether TypeScript shows a number without its machine type somewhere in a type.
	function hidesNumber(type, seen = new Set()) {
		if (type.flags & ts.TypeFlags.Number) return true;
		if (seen.has(type)) return false;
		seen.add(type);
		if (type.isUnionOrIntersection()) return !annotated(type) && type.types.some(item => hidesNumber(item, seen));
		if (!(type.flags & ts.TypeFlags.Object)) return false;
		if (typeArguments(type).some(item => hidesNumber(item, seen))) return true;
		// A field with a written type or of a list says what it stores.
		const fields = checker.isTupleType(type) || checker.isArrayType(type) ? [] : type.getProperties().filter(({ valueDeclaration: decl }) =>
			!decl?.type && !decl?.getSourceFile().isDeclarationFile);
		return fields.some(field => hidesNumber(checker.getTypeOfSymbol(field), seen));
	}
	function settledWidth(node, seen) {
		if (!node) return;
		const type = checker.getPromisedTypeOfPromise(typeAt(node)), width = type && promisedKind(typeAt(node));
		return !type ? expression(node) : width === 'f64' ? projectedMember(node, 'awaited') ?? slotWidth(node, type, 0, seen) : width;
	}
	// TypeScript names the length of a tuple, for example 2, but not its width.
	function lengthWidth(type, key) {
		if (key !== 'length' || !type) return;
		const present = checker.getNonNullableType(type), owner = checker.getBaseConstraintOfType(present) ?? present;
		return isTuples(checker.getNonNullableType(owner)) ? 'i32' : undefined;
	}
	// list[key] and const { [key]: v } = list, where the key can be 0 or 'length'.
	function isLengthRead(node) {
		if (ts.isElementAccessExpression(node)) return readsLength(checker, typeAt(node.expression), typeAt(node.argumentExpression));
		const name = ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && node.propertyName;
		return !!name && ts.isComputedPropertyName(name) && readsLength(checker, typeAt(node.parent), typeAt(name.expression));
	}
	/**
	 * The number type of such a read: that of the elements, or i32 if they are
	 * no numbers or too small for a length. A length fits each larger type.
	 * TypeScript shows u8 | i32 for a u8[], and the read converts both numbers.
	 * The [i32, u32] of a tuple gives an i64, the [8, 12.5] of a constant one an
	 * f32, and the default of a pattern counts like a slot. If no type stores
	 * all these numbers without a change, or if the elements are a T that can be
	 * any number, the result is undefined, and the numbers stay as they are. The
	 * program must then test the key. A store needs the type of the elements.
	 */
	function elementOrLength(node) {
		const isAccess = ts.isElementAccessExpression(node), holder = isAccess ? node.expression : node.parent, source = isAccess ? holder : holder.parent.initializer ?? holder;
		const present = checker.getNonNullableType(typeAt(holder)), owner = checker.getBaseConstraintOfType(present) ?? present;
		const key = isAccess ? node.argumentExpression : node.propertyName.expression, parts = owner.isUnion() ? owner.types : [owner];
		const slotAt = (name, type) => ({ types: [type], width: memberWidth(source, holder, name, isAccess ? node : node.name) });
		const slots = keyTypes(checker, typeAt(key)).filter(item => !isLengthKey(item)).flatMap(item => {
			const name = item.isStringLiteral() || item.isNumberLiteral() ? String(item.value) : undefined, field = name !== undefined && checker.getPropertyOfType(owner, name);
			if (field) return [slotAt(name, checker.getTypeOfSymbol(field))];
			// An i32 key reads every slot of a tuple.
			if (checker.isTupleType(owner)) return typeArguments(owner).map((type, i) => slotAt(String(i), type));
			return [{ types: parts.map(indexType), width: !js(node) && mixesElements(owner) ? undefined : elementWidth(source) }];
		});
		const isOpen = type => (type.isUnion() ? type.types : [type]).some(numericParameter);
		if (slots.some(slot => !slot.width && slot.types.some(type => type && (holdsPlain(type) || isOpen(type))))) return;
		const widths = slots.filter(slot => slot.width).flatMap(slotNumbersOf), kinds = widths.map(item => item.kind ?? item);
		// The length is the only number of texts[key] as string | f64, so the assertion can name its type.
		let place = node.parent;
		while (ts.isParenthesizedExpression(place) || ts.isNonNullExpression(place)) place = place.parent;
		const written = !widths.length && (ts.isAssertionExpression(place) || ts.isSatisfiesExpression(place)) && declared(place);
		if (written && commonType([written, 'i32'], { pointer }) === written) return { kind: written };
		const kind = sharedType(widths.length ? widths : ['i32'], pointer) ?? usualType(isAccess ? node : node.name, kinds);
		return { kind: !isAccess && node.initializer ? besideDefault(node.initializer, widths, kind) : kind, element: kinds.every(item => item === kinds[0]) ? kinds[0] : undefined };
	}
	// The slots that sharedType() compares: the values of a constant slot, or else its type.
	function slotNumbersOf({ types: [type], width }) {
		const own = numbersOf(type), isConstant = own.length && own.every(part => part.flags & ts.TypeFlags.NumberLiteral && !(part.flags & ts.TypeFlags.EnumLike)) && !annotated(type);
		return isConstant ? own.map(part => ({ kind: width, value: part.value })) : [width];
	}
	// An ordinary key reads the [count, 0.1] as const of an i32 as an f32, like count + 0.1.
	function usualType(node, kinds) {
		const kind = literalKind(typeAt(node));
		return isFloat(kind) && kinds.every(item => item === kind || !isFloat(item)) ? kind : undefined;
	}
	function besideDefault(node, widths, kind) {
		const value = constant(node) ?? (solved ? expression(node) : leaf(node));
		if (!value) return holdsNumber(typeAt(node)) || parameterValue(node) ? undefined : kind;
		if (typeof value === 'string') return sharedType([...widths, value], pointer);
		return kind && canHold(kind, value) ? kind : sharedType([...widths, value.family === 'floating' ? 'f64' : defaultType(value)], pointer);
	}
	// Whether a constant keeps its value in a slot of this type.
	function canHold(kind, { family, value }) {
		if (isFloat(kind)) return kind === 'f64' || family === 'floating' && !Number.isInteger(value) || Math.fround(Number(value)) === Number(value);
		return family !== 'floating' && holds(kind, { value }, pointer);
	}
	function lengthRead(node) {
		const { kind } = elementOrLength(node) ?? {};
		if (kind) lengthReads.set(node, kind);
		return kind;
	}
	// Whether a value comes from such a read, also through a constant.
	function isMixedRead(node, passed = new Set()) {
		node = unwrap(node);
		const decl = ts.isIdentifier(node) ? symbolOf(node)?.valueDeclaration : undefined;
		if (!decl || passed.has(decl)) return isLengthRead(node);
		passed.add(decl);
		return isLengthRead(decl) || ts.isVariableDeclaration(decl) && !decl.type && !!decl.initializer && !!(decl.parent.flags & ts.NodeFlags.Const) && isMixedRead(decl.initializer, passed);
	}
	const reportUnknown = node => report(node, 98019, isMixedRead(node) ? openKey : unknownNumber);
	// number, or constants such as 5 | 6. Neither names a machine type.
	function isPlainNumber(type) {
		return !!type && (type.flags === ts.TypeFlags.Number || !annotated(type) && checker.isTypeAssignableTo(type, checker.getNumberType()));
	}
	function isTuples(type) {
		return (type.isUnion() ? type.types : [type]).every(item => checker.isTupleType(item));
	}
	function memberWidth(source, holder, key, node) {
		const owner = checker.getNonNullableType(typeAt(holder)), field = checker.getPropertyOfType(owner, key);
		// Each row of [['a', 7], ['b', 9]] as const has a type of its own.
		if (isTuples(owner) && owner.isUnion()) {
			const slots = owner.types.map(row => typeArguments(row)[key]).filter(Boolean);
			const [width, ...others] = slots.map(slot => exactSlot(checker.getNonNullableType(slot), node));
			if (others.some(item => item !== width)) return;
			return width === 'f64' ? slotWidth(source, owner.types[0], key) : width;
		}
		if (!checker.isTupleType(owner)) return assignedMember(holder, key, node) ?? declaredMember(holder, key, node) ?? inferredMember(field);
		const slot = field && checker.getNonNullableType(checker.getTypeOfSymbol(field)), width = exactSlot(slot, node);
		if (width === 'f64') return slotWidth(source, owner, key);
		if (width || !slot) return width;
		if (!checker.isTypeAssignableTo(slot, checker.getNumberType())) return js(node) ? undefined : mixedSlot(slot);
		// Only the literal itself can tell the slot of 1.0 as const from 1.
		const traced = slotWidth(source, owner, key);
		return traced === 'f64' ? undefined : traced;
	}
	// The 0.5 | 1 | 'fit' of a tuple slot. A 1.0 as const looks like the 1 of an integer.
	function mixedSlot(type) {
		const numbers = numbersOf(type), kind = literalKind(type), stored = numbers.length > 1 ? checker.getUnionType(numbers) : numbers[0];
		return kind && !mixedConstants().has(stored) && (isFloat(kind) || !numbers.some(part => assertedReals().has(Math.abs(part.value)))) ? kind : undefined;
	}
	// The integral values that a const assertion writes as 1.0 or 1e3.
	// Their literal types look like integers, but the slots are floating.
	function assertedReals() {
		if (asserted) return asserted;
		asserted = new Set();
		const collect = node => {
			const value = ts.isNumericLiteral(node) && constant(node);
			if (value?.family === 'floating' && Number.isInteger(Number(node.text))) asserted.add(Number(node.text));
			ts.forEachChild(node, collect);
		};
		for (const file of validator.files) (function visit(node) {
			if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && ts.isConstTypeReference(node.type)) collect(node.expression);
			else ts.forEachChild(node, visit);
		})(file);
		return asserted;
	}
	// [1, 0.5] as const holds an int and an f32. The type 1 | 0.5 that
	// entries() and new Set() give its values therefore has no single width.
	function mixedConstants() {
		if (concealed) return concealed;
		concealed = new Set();
		const kind = type => assertedReals().has(Math.abs(type.value)) ? 'f32' : underlyingType([type]);
		for (const file of validator.files) (function visit(node) {
			const list = ts.isPropertyAccessExpression(node) && node.name.text === 'entries' ? node.expression :
				ts.isNewExpression(node) && node.arguments?.length === 1 ? node.arguments[0] : undefined;
			const type = list && checker.getNonNullableType(typeAt(list));
			const slots = type && checker.isTupleType(type) ? typeArguments(type).flatMap(item => item.isUnion() ? item.types : [item])
				.filter(item => item.flags & ts.TypeFlags.NumberLiteral) : [];
			if (new Set(slots.map(kind)).size > 1) concealed.add(checker.getUnionType(slots));
			ts.forEachChild(node, visit);
		})(file);
		return concealed;
	}
	// The write solver runs before the expression pass. Until then, read an
	// element width only from a declaration or from integer literals.
	// Mode[] | f64[] reads as number in TypeScript, but its lists hold an i32
	// and an f64. The same is true for the value of each other container.
	function storesVaried(type, slotsOf, isRead = () => true) {
		type = checker.getNonNullableType(type);
		if (!type.isUnion()) return false;
		const parts = type.types.filter(part => part.flags & ts.TypeFlags.Object).map(slotsOf);
		return !!parts[0]?.some((_, i) => {
			if (!isRead(i)) return false;
			const slots = parts.map(items => items[i]).filter(slot => slot && holdsPlain(slot));
			// TypeScript keeps i32 | number apart, and the rules for a value without one type apply.
			return slots.some(hidesStorage) && new Set(slots.map(slot => annotated(slot) ?? literalKind(slot) ?? 'literal')).size > 1;
		});
	}
	// number in a union hides 1 | 3 and the members of an enum.
	function hidesStorage(type) {
		type = checker.getNonNullableType(type);
		return (type.isUnion() ? type.types : [type]).some(part => !types.nativeKind(part) && part.flags & (ts.TypeFlags.NumberLiteral | ts.TypeFlags.EnumLike));
	}
	function elementSlots(part) {
		const slots = checker.isTupleType(part) || isMap(part) ? typeArguments(part) : [isCollection(part) || isProtocol(part) || builtins?.isType(part, 'ArrayIterator') ? typeArguments(part)[0] : indexType(part)];
		return slots.length === 1 && slots[0] && checker.isTupleType(slots[0]) ? typeArguments(slots[0]) : slots;
	}
	function mixesElements(type) { return storesVaried(type, elementSlots); }
	// The value of { value: 5 } | { value: 0.5 | 5 }, two forms of one generic type.
	function mixesMember(base, key) {
		return storesVaried(typeAt(base), part => {
			const member = checker.getPropertyOfType(part, key);
			return [member && checker.getTypeOfSymbol(member)];
		});
	}
	// A name, an awaited value and a dictionary read take the one number type that TypeScript shows.
	function checkMixed(node) {
		if (js(node)) return;
		// await p; and for (const _ of list) count++; read no number. The rows of
		// a loop are containers, and their patterns and indices have own checks.
		if (ts.isAwaitExpression(node) && (ts.isExpressionStatement(node.parent) || scriptKind(node.expression, promised(typeAt(node.expression))))) return;
		if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
			const { name } = node.initializer.declarations[0];
			// A loop over Set<f64> | Set<1 | 3> reads each member as a number, even without a use.
			const parts = objectParts(typeAt(node.expression));
			if (ts.isBindingPattern(name) || !isReferenced(name, node.statement) && parts.every(part => isMap(part) || checker.isArrayType(part) || checker.isTupleType(part))) return;
		}
		const at = ts.isForOfStatement(node) || ts.isAwaitExpression(node) || ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node) ? node.expression : node;
		const slotsOf = ts.isAwaitExpression(node) ? part => builtins?.isType(part, 'Promise') ? typeArguments(part) : [] : at === node || ts.isForOfStatement(node) ? elementSlots :
			part => [checker.getIndexTypeOfType(part, ts.IndexKind.String)];
		// const [name] = row leaves the number of [name, rate] alone.
		const isBound = i => node.elements.some((item, j) => !ts.isOmittedExpression(item) && (j === i || item.dotDotDotToken && i >= j));
		const type = typeAt(at), tuples = objectParts(checker.getNonNullableType(type)).every(part => checker.isTupleType(part));
		if (storesVaried(type, slotsOf, ts.isArrayBindingPattern(node) ? tuples ? isBound : () => node.elements.length > 0 : undefined) && (tuples ? showsOne(type, slotsOf) : true))
			report(at, 98019, 'The types of this value store different numeric types, but TypeScript shows one type for them. Narrow the value first or give its types the same numbers.');
	}
	// TypeScript keeps the literals of 1 | 0.5 apart, and an operand of that type is an error already.
	function showsOne(type, slotsOf) {
		const parts = objectParts(checker.getNonNullableType(type)).map(slotsOf);
		return parts[0].some((_, i) => { const slots = parts.map(items => items[i]).filter(slot => slot && holdsPlain(slot)); return slots.some(slot => annotated(slot)) && slots.some(hidesStorage); });
	}
	function isReferenced(name, body) {
		const symbol = symbolOf(name);
		return !!ts.forEachChild(body, function visit(node) { return ts.isIdentifier(node) && node.text === name.text && symbolOf(node) === symbol || ts.forEachChild(node, visit) || undefined; }) || ts.isIdentifier(body) && symbolOf(body) === symbol;
	}
	function elementWidth(node) {
		if (solved) return arrayElement(node);
		const type = checker.getNonNullableType(typeAt(node)), item = indexType(type), width = tupleSlot(item);
		if (width !== 'f64' || !checker.isArrayType(type) || numbersOf(item).every(part => part.flags & ts.TypeFlags.NumberLiteral)) return width;
		const decl = symbolOf(unwrap(node))?.valueDeclaration;
		return decl?.type && !ts.isFunctionLike(decl) ? 'f64' : integerArrayWidth(node);
	}
	// The numbers of a list whose TS element type hides their width: number
	// for [1, 2].map(...), 5 | 6 for a const assertion, or the union of the
	// slots of a tuple. [half, 5] as const holds an f64 and an int there.
	function slotWidths(node, type) {
		return typeArguments(type).flatMap((item, i) => {
			const slot = checker.getNonNullableType(item);
			return (slot.isUnion() ? slot.types : [slot]).some(part => numeric(part) || types.nativeKind(part)) ?
				[memberWidth(node, node, String(i), node)] : [];
		});
	}
	function slotNumbers(node) {
		const type = checker.getNonNullableType(typeAt(node)), item = checker.isArrayType(type) && indexType(type);
		if (js(node)) return;
		if (item && (item === checker.getNumberType() || !annotated(item) && checker.isTypeAssignableTo(item, checker.getNumberType())))
			return { width: arrayElement(node) };
		if (!checker.isTupleType(type)) return;
		const widths = slotWidths(node, type);
		if (!widths.length || !widths.every(Boolean)) return;
		const width = widths.every(item => item === widths[0]) ? widths[0] : undefined;
		return { width, mixed: !width, hidden: !width && !!annotated(indexType(type)), copies: checker.isTypeAssignableTo(indexType(type), checker.getNumberType()) };
	}
	// Reading a slot of another width as this type would trap.
	function checkTuple(node) {
		const { mixed, hidden, copies } = slotNumbers(node.expression) ?? {};
		if (!mixed) return;
		const list = ts.isSpreadElement(node) && ts.isArrayLiteralExpression(node.parent) && arrayElement(node.parent);
		const method = ts.isPropertyAccessExpression(node) && node.name.text;
		// slice() makes a list, whose readers expect one type.
		if (method ? copies && method === 'slice' || hidden && !['entries', 'length', 'join', 'includes', 'indexOf', 'lastIndexOf', 'keys'].includes(method) :
			list || hidden && !(ts.isElementAccessExpression(node) && expression(node))) report(node.expression, 98019, isLengthRead(node) ? openKey : mixedSlots);
	}
	// Each value of a loop or a spread. Only a declaration can name the
	// element type of a generator or of another iterator protocol.
	function protocolWidth(type, node) {
		if (!isMap(type) && (isCollection(type) || isProtocol(type)))
			return readKind(typeArguments(type)[0], node);
		// for (const v of led) runs the *[Symbol.iterator]() of the class.
		const own = type.flags & ts.TypeFlags.Object && checker.getPropertiesOfType(type).find(item => String(item.escapedName).startsWith('__@iterator') && item.valueDeclaration && !builtins?.isOwnedSource(item.valueDeclaration.getSourceFile()));
		const cursor = own && checker.getTypeOfSymbol(own).getCallSignatures()[0]?.getReturnType();
		return cursor && isProtocol(cursor) ? readKind(typeArguments(cursor)[0], node) : undefined;
	}
	// A literal or constant key names a slot. Every key of a union must
	// name a slot of the same width.
	function namedSlot(node, base, index) {
		const type = typeAt(index);
		// The config[key] of 'name' | 'rate' reads a number only behind one of them.
		const holds = item => js(node) || !item.isStringLiteral() || (field => !field || holdsPlain(checker.getTypeOfSymbol(field)))(checker.getPropertyOfType(checker.getNonNullableType(typeAt(base)), item.value));
		const [width, ...others] = ts.isStringLiteralLike(index) ? [memberWidth(base, base, index.text, node)] :
			(type.isUnion() ? type.types.filter(holds) : [type]).map(item => item.isStringLiteral() || item.isNumberLiteral()
				? memberWidth(base, base, String(item.value), node) : undefined);
		if (others.every(item => item === width)) return width;
		// The T[name] of const T = { low: 0.1, none: 0 } as const reads an f32 or an i32. The read converts to the type of both.
		const shown = js(node) || ![width, ...others].every(Boolean) ? undefined : literalKind(checker.getNonNullableType(typeAt(node)));
		if (shown) mixedReads.set(node, shown);
		return shown;
	}
	// The 2 of rows.at(3) ?? { n: 2, run } takes the type that rows = [{ n: 1, run }] stores.
	function takeSlots(node, target, formal) {
		for (const arm of alternatives(node)) if (ts.isArrayLiteralExpression(arm)) {
			const type = checker.getNonNullableType(target), slot = checker.isArrayType(type) && indexType(type);
			if (slot) for (const item of arm.elements) if (!ts.isSpreadElement(item)) takeSlots(item, slot, formal);
		} else if (ts.isObjectLiteralExpression(arm)) {
			const place = chosenMember(checker, checker.getNonNullableType(target), arm);
			for (const item of arm.properties) {
				const value = ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) ? item.name : undefined;
				const field = value && place.getProperty(patternKey(item.name)), width = field && inferredMember(field);
				if (!field) continue;
				// An existing number keeps its own type, which is an error. The 2.5 or 5000000000 for an i32 is one as well.
				const isNumber = width && numeric(checker.getNonNullableType(typeAt(value))), isFraction = isNumber && !isFloat(width) && fractionalWrite(value);
				if (formal && (isFraction || isNumber && constant(value) && !keeps(value, width))) report(formal, 98016, `A ${isFraction ? 'floating' : 'larger'} argument needs an explicit type on this integer default parameter.`);
				else if (!formal && isNumber && !keeps(value, width)) disagree(arm, arm);
				// f({ x: w }) converts the u8 of w for a default { x: 1 }, also beside a function.
				if (width && (numeric(typeAt(value)) || (formal ? annotated(typeAt(value)) : annotated(typeAt(value)) === width))) bindings.set(item, width), convert(value, width);
				else takeSlots(value, checker.getTypeOfSymbol(field), formal);
			}
		}
	}
	// An unannotated literal behind an alias already has storage. TS may
	// widen its field to number even for an exact i32 or u64 initializer.
	// A context, such as a callback result, converts the initializer.
	function inferredMember(field) {
		const [width, ...others] = (field?.valueDeclaration ? [field.valueDeclaration] : field?.declarations ?? []).map(literalMember);
		return others.every(item => item === width) ? width : undefined;
	}
	function literalMember(decl) {
		if (!solved || !decl || js(decl) || !(ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl))) return;
		const value = ts.isShorthandPropertyAssignment(decl) ? decl.name : decl.initializer;
		if (contextOf(decl.parent)) {
			// The place gives the stored type, also beside text.
			const type = checker.getNonNullableType(typeAt(value));
			return numeric(type) || type.isUnion() && type.types.some(numeric) ? literalSlot(value) ?? (slotField(value) === decl ? expression(value) : undefined) : undefined;
		}
		return joinedSlot(decl) ?? placedSlot(decl) ?? (ts.isShorthandPropertyAssignment(decl) ?
			binding(checker.getShorthandAssignmentValueSymbol(decl)?.valueDeclaration) : expression(value));
	}
	// The w: i64 of const { o = { x: 7 } } = on ? { o: { x: w } } : {} gives its own type to the 7.
	// Beside an { o: { x: 3 } } in the other arm, TypeScript shows only number for all of them.
	function keepsOwn(node) {
		if (ts.isJsxExpression(node) || js(node) || contextOf(node.parent)) return false;
		const kindOf = field => (type => numeric(type) ? undefined : annotated(type))(typeAt(field.initializer ?? field.name));
		const place = kindOf(node) && joinedPlace(node);
		if (!place) return !!kindOf(node);
		// All fields at one path share the answer. A list can hold hundreds of records.
		const known = ownKinds.get(place.key) ?? ownKinds.set(place.key, new Map()).get(place.key), path = JSON.stringify(place.path);
		if (!known.has(path)) known.set(path, new Set(joinedFields(node).map(kindOf)).size === 1);
		return known.get(path);
	}
	// The type that the place of a new field gives to its number. Each reader of the field needs the same type.
	function placedSlot(node) {
		if (!ts.isShorthandPropertyAssignment(node)) return keepsOwn(node) ? undefined : literalSlot(node.expression ?? node.initializer);
		// The place of { x } converts a number without a machine type, as in const x = 0.5, and the 1 | 5 of a parameter.
		const type = checker.getNonNullableType(typeAt(node.name)), isTyped = !js(node) && !contextOf(node.parent) && !!annotated(type);
		return numeric(type) || !js(node) && contextOf(node.parent) && literalKind(type) || isTyped && !keepsOwn(node) ? literalSlot(node.name) : undefined;
	}
	// The records of [{ n: 1 }, { n: 0.5 }] store both numbers as an f32, but each reader finds only the first n.
	function joinedSlot(decl) {
		// const { o = { x: 7 } } = on ? { o: { x: 0.5 } } : {} gives the x of the default to the 0.5.
		if (contextOf(decl.initializer ?? decl.name)) return;
		const { path, key, values, count } = joinedPlace(decl) ?? {};
		if (!values) return;
		if (!slotTables.has(key)) {
			slotTables.set(key, undefined);
			slotTables.set(key, slotTable(values, count));
		}
		return slotTables.get(key)?.get(JSON.stringify(path));
	}
	// All fields of the literals in values that lie at the path of this one.
	function joinedFields(decl) {
		const { path, values } = joinedPlace(decl), found = [decl];
		const visit = (value, [name, ...rest]) => {
			for (const item of alternatives(value)) {
				if (ts.isArrayLiteralExpression(item)) (name === '*' ? item.elements : [item.elements[name]]).forEach(part => part && !ts.isSpreadElement(part) && visit(part, rest));
				else if (ts.isObjectLiteralExpression(item)) for (const field of item.properties) {
					if (!ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field) || patternKey(field.name) !== name) continue;
					if (!rest.length) found.push(field);
					else if (ts.isPropertyAssignment(field)) visit(field.initializer, rest);
				}
			}
		};
		values.forEach(value => visit(value, path));
		return found;
	}
	// The place of this field in the new values that a list, a condition or a function joins.
	function joinedPlace(decl) {
		const path = [patternKey(decl.name)];
		let at = decl.parent, isJoined = false;
		for (;; at = at.parent) {
			const { parent } = at;
			if (ts.isArrayLiteralExpression(parent)) {
				const isTuple = [typeAt(parent), checker.getContextualType(parent)].some(type => type && checker.isTupleType(type));
				path.unshift(isTuple ? parent.elements.indexOf(at) : '*');
				isJoined ||= !isTuple && parent.elements.length > 1;
			} else if (ts.isPropertyAssignment(parent)) {
				path.unshift(patternKey(parent.name));
				at = parent;
			} else if (ts.isConditionalExpression(parent) && parent.condition !== at || ts.isBinaryExpression(parent) && choice.has(ts.tokenToString(parent.operatorToken.kind))) isJoined = true;
			else if (!ts.isParenthesizedExpression(parent)) break;
		}
		const read = path.includes(undefined) || js(decl) ? undefined : patternPlace(at, path);
		if (read) return read;
		const fn = ts.isReturnStatement(at.parent) ? ts.findAncestor(at, ts.isFunctionLike) : ts.isArrowFunction(at.parent) ? at.parent : undefined;
		const values = fn && !fn.type && !fn.asteriskToken ? numericReturns(fn.body) : [at];
		if (!isJoined && values.length < 2 || path.includes(undefined)) return;
		return { path, key: fn ?? at, values };
	}
	// const { o = { x: 7 } } = on ? { o: { x: 3 } } : {} reads the x of both records in one slot.
	function patternPlace(value, path) {
		const { parent } = value, isDefault = !!parent && ts.isBindingElement(parent);
		if (!isDefault && !(parent && ts.isVariableDeclaration(parent) && !parent.type) || parent.initializer !== value) return;
		const isNew = node => !!node.initializer && alternatives(node.initializer).some(isLiteral);
		let found = isDefault && isNew(parent) ? { key: parent, path } : undefined;
		for (let { name } = parent, i = 0; ts.isBindingPattern(name) && i < path.length - 1; i++) {
			const item = elementOf(checker, name, path[i]);
			if (!item) break;
			if (found || isNew(item)) found = { key: item, path: path.slice(i + 1) };
			({ name } = item);
		}
		const read = found ? readValues(checker, found.key) : [], values = found && [...read, ...found.key.initializer ? alternatives(found.key.initializer) : []];
		return values?.length > 1 ? { ...found, values, count: read.length } : undefined;
	}
	const slotTables = new Map(), ownKinds = new Map();
	// The w: u8 of const { o = { x: 300 } } = on ? { o: { x: w } } : {} names the type of both. The
	// default comes last: count values stand before it. A new { x: 7 } there names no type.
	function readSlots(values, count = values.length, widths, leaves, read) {
		let sizes, own;
		const sizesOf = map => new Map([...map].map(([key, items]) => [key, items.length]));
		const isTyped = node => (type => typeof listTerm(node) === 'string' && !numeric(type) && !!annotated(type) && !isSlotNumber(node))(checker.getNonNullableType(typeAt(node)));
		if (!values.every((value, i) => {
			if (i === count) [sizes, own] = [sizesOf(widths), sizesOf(leaves)];
			return read(value);
		})) return;
		return (key, items) => {
			const given = sizes ? items.slice(0, sizes.get(key) ?? 0) : items;
			const names = !!sizes && (given.some(item => item.held) || (leaves.get(key) ?? []).slice(0, own.get(key) ?? 0).some(isTyped));
			return joinWidths(names ? given : items, pointer);
		};
	}
	// The type of each number slot that several new values share.
	function slotTable(values, count) {
		const widths = new Map(), sources = [], leaves = new Map(), leaf = (key, value) => leaves.set(key, [...leaves.get(key) ?? [], value]);
		// No text exists for the type of a record with a function. declareNumbers() types its numbers.
		const join = readSlots(values, count, widths, leaves, value => freshWidths(value, widths, { checker, term: listTerm, leaf, annotated, arrayElement, shownKind, isRounded, isScript: field => !!field?.valueDeclaration && js(field.valueDeclaration), sources, written: placeKind }));
		if (join && values.every(value => projectedArgument(typeAt(value), widths, { checker, annotated, pointer, exact: true, literalWidth: joinedLiterals, declared: () => undefined, isDeclared: () => false, names: new Map() })))
			return new Map([...widths].map(([key, items]) => [key, join(key, items)]));
		const { slots, mixed } = numberSlots(values, listTerm, count) ?? {};
		return slots && new Map([...slots.filter(({ kinds, to }) => to && kinds.size === 1), ...mixed].map(({ key, to }) => [key, to]));
	}
	// TS binds (p = { x: 1 }).x to the literal's x. The store, however,
	// has already converted that initializer to p's original field width.
	function assignedMember(base, key, node) {
		const receiver = unwrap(base);
		if (typeAt(node) === checker.getNumberType()) {
			const field = projectedMember(receiver, 'workerFields')?.get(key);
			if (field) return field;
		}
		if (ts.isBinaryExpression(receiver) && receiver.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
			const target = checker.getNonNullableType(typeAt(receiver.left));
			return declaredMember(receiver.left, key, node) ?? inferredMember(checker.getPropertyOfType(target, key));
		}
	}
	// The projected sources give every JavaScript variable an honest type.
	// Only a value received directly from a TypeScript container can still
	// have an inferred machine width behind "number".
	function scriptBinding(decl) {
		const note = jsdocType(decl);
		if (note) return scriptWidth(checker.getTypeFromTypeNode(note));
		const received = receivedMember(decl);
		if (received) return received;
		const name = decl.name ?? (ts.isBinaryExpression(decl) ? decl.left : undefined);
		return name && !ts.isComputedPropertyName(name) ? scriptWidth(typeAt(name)) : undefined;
	}
	function binding(decl) {
		if (!decl) return;
		const joined = solved && (ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl)) && !js(decl) && !contextOf(decl.parent) && joinedSlot(decl);
		if (joined) {
			// The sound check compares these records. All of them show the same type.
			if (bindings.get(decl) !== joined) for (const item of joinedFields(decl)) bindings.set(item, joined);
			return joined;
		}
		if (bindings.has(decl)) return bindings.get(decl);
		if (contexts.has(decl)) return contexts.get(decl);
		if (decl.type) return declared(decl);
		if (ts.isGetAccessorDeclaration(decl)) return returns(decl);
		if (js(decl)) return scriptBinding(decl);
		// The checker reports a declaration that reads itself.
		if (resolving.has(decl)) return;
		resolving.add(decl);
		const kind = inferredBinding(decl);
		resolving.delete(decl);
		return kind;
	}
	function inferredBinding(decl) {
		if (isLengthRead(decl)) return lengthRead(decl);
		// The context of a literal converts its fields.
		if ((ts.isShorthandPropertyAssignment(decl) || ts.isPropertyAssignment(decl)) && contextOf(decl.parent)) return literalMember(decl);
		const placed = (ts.isShorthandPropertyAssignment(decl) || ts.isPropertyAssignment(decl)) && !js(decl) && placedSlot(decl);
		if (placed) return placed;
		if (ts.isShorthandPropertyAssignment(decl)) {
			// A shorthand snapshots its source binding. TS widens the
			// property to number even when the binding has a known width.
			const source = checker.getShorthandAssignmentValueSymbol(decl)?.valueDeclaration;
			if (source && source !== decl) return binding(source);
		}
		const received = receivedMember(decl);
		if (received) return received;
		if (ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) &&
			ts.isForOfStatement(decl.parent.parent)) return isOpenList(decl.parent.parent.expression) ? undefined :
			annotated(typeAt(decl.name)) ?? (literalKind(typeAt(decl.name)) && loopWidth(decl.parent.parent.expression));
		if (decl.initializer) {
			// A variable without a number has no width. The walk visits its initializer once.
			if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && widthless(typeAt(decl.name))) return;
			// const { k = 0 } = on ? a : b reads an i32 or an f32, whatever its default is.
			const shown = ts.isBindingElement(decl) ? checker.getNonNullableType(typeAt(decl.name)) : undefined, kept = shown?.isUnion() && besideShown(shown);
			if (kept || shown && isSplit(shown)) return kept || undefined;
			const kind = expression(decl.initializer);
			if (kind) bindings.set(decl, kind);
			return kind;
		}
		// The m of on(m => ...) can have a declared type such as 1 | 5.
		if (ts.isParameter(decl)) return isOpenItem(decl) ? undefined :
			annotated(typeAt(decl.name)) ?? literalKind(typeAt(decl.name));
		if (ts.isPropertyDeclaration(decl)) return constructedField(decl);
	}
	// The constructor gives class A { size; } the type of the field. Every
	// other write converts to it.
	function constructedField(decl) {
		const writes = (validator.assignments.get(symbolOf(decl.name)) ?? []).filter(write => ts.isBinaryExpression(write) &&
			write.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.findAncestor(write, ts.isFunctionLike)?.parent === decl.parent &&
			ts.isConstructorDeclaration(ts.findAncestor(write, ts.isFunctionLike)) && (holdsNumber(typeAt(write.right)) || promised(typeAt(write.right)).length));
		if (writes.some(write => promised(typeAt(write.right)).length)) return settled(writes.map(write => write.right), decl).own;
		const terms = writes.map(write => term(write.right));
		if (!terms.length || !terms.every(Boolean)) return;
		const kind = commonType(terms.map(t => typeof t === 'string' ? t : constantType(t)), { pointer });
		bindings.set(decl, kind);
		return kind;
	}
	// The evidence for a pattern element or a loop variable that needs no
	// other inferred width. The write solver uses it before that pass.
	function patternWidth(decl) {
		if (isLengthRead(decl)) return lengthRead(decl);
		const pattern = decl.parent, owner = checker.getNonNullableType(typeAt(pattern));
		const key = ts.isArrayBindingPattern(pattern) ? String(pattern.elements.indexOf(decl)) : patternKey(decl.propertyName ?? decl.name);
		if (key === undefined || !ts.isIdentifier(decl.name)) return;
		if (ts.isObjectBindingPattern(pattern)) {
			const width = lengthWidth(owner, key);
			if (width) return width;
			const member = checker.getPropertyOfType(owner, key)?.valueDeclaration;
			return member?.type && !ts.isFunctionLike(member) &&
				checker.isTypeAssignableTo(checker.getNonNullableType(typeAt(decl.name)), checker.getNumberType()) ? declared(member) : undefined;
		}
		if (checker.isTupleType(owner)) return memberWidth(pattern.parent, pattern, key, decl.name);
		return pattern.parent.initializer && elementWidth(pattern.parent.initializer);
	}
	function loopWidth(iterable) {
		const type = checker.getNonNullableType(typeAt(iterable));
		if (!js(iterable) && mixesElements(type)) return;
		return protocolWidth(type, iterable) ?? (indexType(type) ? elementWidth(iterable) : undefined);
	}
	// A written type gives this pattern its source, as in ([a = 1]: f64[]).
	function isDeclared(pattern) {
		const holder = pattern.parent;
		if (holder.type || !ts.isBindingElement(holder)) return !!holder.type;
		if (ts.isArrayBindingPattern(holder.parent)) return isDeclared(holder.parent);
		const key = patternKey(holder.propertyName ?? holder.name), owner = checker.getNonNullableType(typeAt(holder.parent));
		const field = key !== undefined && checker.getPropertyOfType(owner, key)?.valueDeclaration;
		return !!field?.type && !ts.isFunctionLike(field);
	}
	// for (const [x] of [[count + 1]]) reads x from a slot of the literal.
	function freshMember(decl) {
		const path = [];
		let node = decl;
		for (; ts.isBindingElement(node); node = node.parent.parent) {
			if (node.initializer || node.dotDotDotToken) return;
			const pattern = node.parent, key = ts.isObjectBindingPattern(pattern) ? patternKey(node.propertyName ?? node.name) :
				checker.isTupleType(checker.getNonNullableType(typeAt(pattern))) ? pattern.elements.indexOf(node) : '*';
			if (key === undefined) return;
			path.unshift(key);
		}
		if (node.type || js(node) || !path.length) return;
		const loop = ts.isVariableDeclaration(node) && ts.isForOfStatement(node.parent.parent) && node.parent.parent;
		const source = unwrap(loop ? loop.expression : node.initializer);
		if (loop) path.unshift('*');
		return source && isLiteral(source) ? mixedWidth(source, path) : undefined;
	}
	// A destructured slot or a loop variable has the width of its source.
	function receivedMember(decl) {
		if (isLengthRead(decl)) return lengthRead(decl);
		if (ts.isBindingElement(decl) && !decl.dotDotDotToken &&
			ts.isObjectBindingPattern(decl.parent) && ts.isIdentifier(decl.name)) {
			const key = decl.propertyName ?? decl.name;
			const name = patternKey(key);
			const member = name !== undefined && checker.getPropertyOfType(checker.getNonNullableType(typeAt(decl.parent)), name);
			// const { mode } = settings reads the field of a script like settings.mode.
			const shown = member?.valueDeclaration && js(member.valueDeclaration) && !js(decl) ? checker.getNonNullableType(typeAt(decl.name)) : undefined;
			if (shown && !enumWidth(shown) && (shown.flags & ts.TypeFlags.Number || shownKind(shown))) return 'f64';
			const field = member && (declaredMember(decl.parent, name, decl.name) ?? inferredMember(member));
			if (field) return field;
			// Like result.x, { x } trusts the type that a declaration such as x: T gives here.
			const entry = !member && name !== undefined && checker.getIndexTypeOfType(checker.getNonNullableType(typeAt(decl.parent)), ts.IndexKind.String);
			const listed = entry && annotated(checker.getNonNullableType(entry));
			if (listed) return listed;
			const source = member?.valueDeclaration;
			if (source?.type && !ts.isFunctionLike(source)) {
				const width = annotated(checker.getNonNullableType(checker.getTypeOfSymbol(member)));
				if (width) return width;
			}
			// const { count } = counter reads the field like counter.count.
			if (source && isInferredField(source)) {
				const width = binding(source);
				if (width) return width;
			}
		}
		if (ts.isBindingElement(decl) && !decl.dotDotDotToken && ts.isArrayBindingPattern(decl.parent)) {
			const index = decl.parent.elements.indexOf(decl), holder = decl.parent.parent;
			if (isTuples(checker.getNonNullableType(typeAt(decl.parent)))) {
				// The d of const [d] = [v] is the v itself. A test can leave only the 5 of its 0.5 | 5.
				const item = unwrap(literalField(decl)), own = item && ts.isIdentifier(item) && !annotated(typeAt(item)) && literalKind(typeAt(item)) && expression(item);
				if (own) return own;
				const field = memberWidth(holder, decl.parent, String(index), decl.name);
				if (field) return field;
			} else if ((holder.initializer || literalField(holder)) && holdsPlain(typeAt(decl.name))) {
				const field = arrayElement(holder.initializer ?? decl.parent);
				if (field) return field;
			}
			const row = checker.getNonNullableType(typeAt(decl.parent)), width = isTuples(row) ? undefined : protocolWidth(row, decl) ?? readKind(indexType(row), decl);
			const known = width === 'f64' && !isDeclared(decl.parent) ? slotWidth(holder, row, '0') : width;
			if (known) return known;
		}
		if (ts.isBindingElement(decl) && ts.isIdentifier(decl.name)) {
			const fresh = freshMember(decl);
			if (fresh) return fresh;
		}
		if (ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) &&
			ts.isForOfStatement(decl.parent.parent)) {
			const iterable = decl.parent.parent.expression;
			if (decl.parent.parent.awaitModifier) {
				const width = settledElements(iterable);
				if (width) return width;
				// The numbers beside the Promises of a list can have another type.
				const held = promised(indexType(checker.getNonNullableType(typeAt(iterable)))).filter(holdsPlain);
				if (held.length) {
					const own = arrayElement(iterable);
					return held.every(type => (annotated(type) ?? literalKind(type)) === own) ? own : undefined;
				}
			}
			return projectedMember(iterable, 'cursor') ?? arrayElement(iterable);
		}
	}
	function term(node, destination) {
		return constant(node) ?? expression(node, destination);
	}
	function joined(nodes, destination, op) {
		if (nodes.some(n => promised(typeAt(n)).length)) return settled(nodes, nodes[0].parent, destination).own;
		const param = nodes.find(parameterValue);
		if (param && nodes.some(n => numeric(typeAt(n)) || types.nativeKind(typeAt(n)))) return genericError(param);
		if (!destination) {
			const [width, ...others] = nodes.map(n => enumWidth(typeAt(n)));
			if (others.every(item => item === width)) destination = width;
		}
		// Read each operand once. A second read of a || b || c would double the
		// work at every level, because only a number leaves a cached result.
		const terms = nodes.map(n => term(n, destination));
		roundStored(nodes, terms, op === 'min' || op === 'max');
		const split = nodes.find((n, i) => !terms[i] && isSplit(typeAt(n)));
		if (split) return report(split, 98019, isMixedRead(split) ? openKey : 'This value can have different numeric types. Narrow it first or give each of its sources the same type.');
		const arms = terms.filter(Boolean);
		if (!arms.length) return;
		// The other operands would convert to a type that this one may not have.
		const open = nodes.find((n, i) => !terms[i] && !js(n) && holdsNumber(typeAt(n)));
		if (open) return reportUnknown(open);
		const common = commonType(arms, { destination, pointer, op }), result = destination ? common : fixedWidth(common, nodes);
		for (const node of nodes) convert(node, result, { mode: 'common' });
		return result;
	}
	function widthless(type) {
		type = checker.getNonNullableType(type);
		return (type.isUnion() ? type.types : [type]).every(part => part.flags & ts.TypeFlags.Object && !types.nativeKind(part));
	}
	function holdsNumber(type) {
		type = checker.getNonNullableType(type);
		return (type.isUnion() ? type.types : [type]).some(part => part.flags & ts.TypeFlags.NumberLike && !(part.flags & ts.TypeFlags.EnumLike));
	}
	// The v of { v: int } | { v: f64 } has no single width.
	function isSplit(type) {
		type = checker.getNonNullableType(type);
		return type.isUnion() && new Set(type.types.map(annotated).filter(Boolean)).size > 1;
	}
	// The number of number | f32 is only the shown type of a new 3 beside the f32 of an existing record. A script stores a real
	// number. The 6 of f32 | 6 is a default that takes the f32 as well.
	function besideShown({ types: parts }) {
		const others = parts.filter(part => part !== checker.getNumberType()), [kind, ...more] = new Set(others.map(annotated).filter(Boolean));
		return kind && !more.length && others.every(part => annotated(part) || part.flags & ts.TypeFlags.NumberLiteral && (isFloat(kind) || holds(kind, part, pointer))) &&
			(others.length === parts.length || !validator.files.some(js)) ? kind : undefined;
	}
	// flag ? 0.1 : 0.2 is as untyped as 0.1. The other operand gives its width.
	function isUntyped(node) {
		node = unwrap(node);
		return ts.isConditionalExpression(node) ? isUntyped(node.whenTrue) && isUntyped(node.whenFalse) : !!constant(node);
	}
	function compute(node, op, left, right, destination) {
		const operands = right ? [left, right] : [left];
		const eq = op === '===' || op === '!==';
		if (operands.some(parameterValue)) {
			if (!(eq && typeAt(left) === typeAt(right))) genericError(node);
			return;
		}
		if (right && (eq || arithmetic.has(op))) {
			const [a, b] = operands.map(n => typeAt(n).flags);
			if ((a & ts.TypeFlags.BigIntLike) && !(b & ts.TypeFlags.BigIntLike) ||
				(b & ts.TypeFlags.BigIntLike) && !(a & ts.TypeFlags.BigIntLike)) {
				const other = a & ts.TypeFlags.BigIntLike ? right : left;
				if (numeric(typeAt(other)) || types.nativeKind(typeAt(other))) report(node, 98023, 'Convert bigint explicitly before mixing it with a machine number.');
				return;
			}
		}
		// The numeric arm of a union can supply a destination width but
		// cannot prove that the current operand is a machine number.
		if (operands.some(n => isBigInt(typeAt(n)) || right && relations.has(op) && includesBigInt(typeAt(n)))) return;
		const untyped = right && [left, right].filter(isUntyped), literal = untyped?.length === 1 ? untyped[0] : undefined;
		const other = literal && term(literal === left ? right : left, destination);
		const context = isFloat(other) && !(other === 'f32' && op === '**') ? other : destination;
		const x = term(left, literal === left ? context : destination), y = right && term(right, literal === right ? context : destination);
		if (!x || (right && !y)) {
			if (right && (eq || op === '==' || op === '!=')) literalWidth(x ? right : left, x ?? y);
			// The verifier decides whether the operation works without a type.
			if (operands.some((n, i) => !(i ? y : x) && isMixedRead(n))) openOperations.add(node);
			return;
		}
		const args = { pointer, destination, op };
		// level * 2 calculates in f32 for every level: 0.1 | 0.7, also where a script reads all digits of the 0.1.
		const isSingle = (own, kind, other, beside) => right && arithmetic.has(op) && kind === 'f64' && isStoredDecimal(own) && (beside !== 'f64' || isStoredDecimal(other));
		const isLeft = isSingle(left, x, right, y), isRight = isSingle(right, y, left, x);
		let a = typeof x === 'string' ? x : constantType(x, isRight ? 'f32' : typeof y === 'string' ? y : undefined, args);
		let b = !right || typeof y === 'string' ? y : constantType(y, isLeft ? 'f32' : a, args);
		record(left, a);
		if (right) record(right, b);
		if (isLeft) convert(left, a = 'f32', absentToo(left));
		if (isRight) convert(right, b = 'f32', absentToo(right));
		// Beside an f32, the 0.1 of level has the type of a literal. So duty === level holds after duty = level.
		if (right && (eq || relations.has(op) || arithmetic.has(op))) {
			if (a === 'f32' && b === 'f64' && isStoredDecimal(right)) convert(right, b = a, absentToo(right));
			else if (b === 'f32' && a === 'f64' && isStoredDecimal(left)) convert(left, a = b, absentToo(left));
		}
		if ((op === '/' || op === '%') && y?.value === 0n && !isFloat(a))
			report(right, 98025, 'Constant integer divisor is zero.');
		const result = resultType(op, a, b, pointer, destination);
		operations.set(node, { op, left: a, right: b, result });
		if (result !== 'bool') return result;
	}
	// [duty, level] and Math.max(level, 0.05) are f32, like in a program that stores the 0.1 | 0.7 of level as f32.
	// Only such a decimal needs the answer. The question settles the type of the list, and the place of a new Set([5]) can still change it.
	const roundedLists = new Set(), isRounded = list => list.elements.some(isStoredDecimal) && (arrayElement(list), roundedLists.has(list));
	function roundStored(nodes, terms, isCalculated) {
		const stored = nodes.map((node, i) => terms[i] === 'f64' && isStoredDecimal(node));
		const isChanged = stored.includes(true) && (isCalculated || terms.includes('f32')) && terms.every((term, i) => term !== 'f64' || stored[i]);
		if (isChanged) stored.forEach((own, i) => { if (own) terms[i] = 'f32'; });
		return isChanged;
	}
	// Whether a typed value has one of the decimals that this program stores as f64.
	function isStoredDecimal(node) {
		if (js(node) || constant(node) || !sharesDecimals()) return false;
		// The 0.1 of 'auto' | 0.1 | 0.7 is one too.
		if (ts.isSpreadElement(node) && !checker.isArrayType(checker.getNonNullableType(typeAt(node.expression)))) return false;
		const type = checker.getNonNullableType(ts.isSpreadElement(node) ? indexType(typeAt(node.expression)) : typeAt(node)), all = (type.isUnion() ? type.types : [type]).filter(part => !(part.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike)));
		if (!all.length || !all.every(part => part.flags & ts.TypeFlags.NumberLiteral) || !all.some(isDecimal)) return false;
		// enum Rate { Low = 0.1, High = 0.7 } is such a type too.
		const owner = type.flags & ts.TypeFlags.EnumLike && checker.getBaseTypeOfLiteralType(all[0]).symbol;
		if (owner && all.length < (type.types?.length ?? 1)) return false;
		return owner ? constant.underlyingType(owner.declarations.filter(ts.isEnumDeclaration).flatMap(item => [...item.members])) === 'f32' : !annotated(type);
	}
	function absentToo(node) { return checker.getNonNullableType(typeAt(node)) === typeAt(node) ? undefined : { optional: true }; }
	// Next to a value of unknown width, a literal keeps its own type: f32
	// for a fraction, at most i64 for an integer. An f64 0.1 never equals
	// that, so reject a test that would always fail.
	function literalWidth(node, literal) {
		if (!literal || typeof literal === 'string') return;
		const value = Number(literal.value), type = checker.getNonNullableType(typeAt(node));
		const lost = literal.family === 'floating' ? !Object.is(Math.fround(value), value) && 'f64' : literal.value > 0x7fffffffffffffffn && 'u64';
		if (lost && (type.isUnion() ? type.types : [type]).some(item => (types.nativeKind(item) ?? (numeric(item) ? 'f64' : undefined)) === lost))
			report(node, 98018, `The machine type of this value is unknown, so it never equals this literal. Convert the value first, for example with ${lost}(value).`);
	}
	function clampedStore(node) {
		const lhs = unwrap(node);
		if (!ts.isElementAccessExpression(lhs)) return false;
		const symbol = typeAt(lhs.expression).getSymbol();
		return symbol?.name === 'Uint8ClampedArray' &&
			symbol.declarations?.some(d => builtins?.isOwnedSource(d.getSourceFile()));
	}
	// JavaScript stores a number in an integer view modulo its width. TS
	// source follows the assignment rule of the language and saturates.
	function modular(node, owner) {
		if (!js(node)) return;
		const symbol = checker.getNonNullableType(typeAt(owner)).getSymbol();
		if (symbol && (byteView.test(symbol.name) || symbol.name === 'DataView') &&
			symbol.declarations?.some(d => builtins?.isOwnedSource(d.getSourceFile()))) return { modular: true };
	}
	function modularStore(node) {
		const lhs = unwrap(node);
		return ts.isElementAccessExpression(lhs) ? modular(lhs, lhs.expression) : undefined;
	}
	function clamp(node) {
		const from = expression(node);
		if (from) conversions.set(node, { to: 'u8', from, mode: 'clamp' });
	}
	// A destructure copies each selected value. Its synthetic TS context
	// (e.g. [i32, number] for [a, b = 8]) is not the storage of the RHS.
	// Keep the original values intact for aliases and assignment results.
	function pattern(input) {
		const node = unwrap(input);
		return ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node);
	}
	function patternKey(name) {
		if (!name) return;
		if (ts.isComputedPropertyName(name)) {
			const t = typeAt(name.expression);
			if (t.flags & (ts.TypeFlags.NumberLiteral | ts.TypeFlags.StringLiteral)) return String(t.value);
			return;
		}
		return name.text;
	}
	function tupleSlot(type) {
		const width = annotated(type);
		if (width || !type || mixedConstants().has(type)) return width;
		// TS has already rounded large literals. Only use it as evidence
		// when every integral member can still be recovered exactly.
		return joinedLiterals(type.isUnion() ? type.types : [type]);
	}
	// A slot of a script holds the 0.1 as an f64.
	function exactSlot(type, node) {
		const width = tupleSlot(type);
		return width === 'f32' && !annotated(type) ? readKind(type, node) : width;
	}
	function joinedLiterals(members) {
		if (!members.every(t => t.flags === ts.TypeFlags.NumberLiteral && Number.isFinite(t.value) &&
			(!Number.isInteger(t.value) || Number.isSafeInteger(t.value)))) return;
		const kind = underlyingType(members);
		if (kind === 'f32' && sharesDecimals()) return 'f64';
		return isFloat(kind) || !members.some(t => assertedReals().has(Math.abs(t.value))) ? kind : undefined;
	}
	// A written type such as 0.5 | 5 stores all its values in one width.
	function literalKind(type) {
		type &&= checker.getNonNullableType(type);
		const numbers = type?.isUnion() ? type.types.filter(numeric) : [];
		// The 0 of 0 | Promise<f64> takes the type of that Promise.
		const beside = numbers.length && !annotated(type) ? promised(type).filter(part => annotated(part) || holdsNumber(part)) : [];
		if (beside.length) return same(beside.map(part => annotated(part) ?? literalKind(part)));
		// The 0.5 of i32 | f32 | 0.5 says nothing about the other two.
		return numbers.length ? annotated(type) ?? (isSplit(type) ? undefined : joinedLiterals(numbers)) : tupleSlot(type);
	}
	function isDecimal(type) { return !!(type.flags & ts.TypeFlags.NumberLiteral) && Math.fround(type.value) !== type.value; }
	// The 0.1 of a script is a binary64 number, and an f32 holds another one. A 0.5 | 5 fits.
	function scriptLiteral(type) {
		const kind = literalKind(type);
		return kind === 'f32' && numbersOf(type).some(isDecimal) ? undefined : kind;
	}
	// The type of such a number for its reader. A script reads the 0.1 of a list as an f64.
	function readKind(type, node) {
		return js(node) ? scriptLiteral(type) ?? (literalKind(type) && 'f64') : literalKind(type);
	}
	// The declared slot that receives a value of a literal. A field such as
	// mode: 1 | 2 names its width by the values of its own declaration.
	function literalSlot(value) {
		const type = contextOf(value), width = annotated(type), { parent } = value, isField = ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent);
		if (width && !(isField && width === 'f64' && !js(value)) || !isField) return width ?? tupleSlot(type);
		const field = slotField(value);
		// TypeScript shows number for the i32 of const lamp = { n: 1, get() { ... } }. Such a record has no written type.
		if (width) {
			if (!field || js(field) || field.type || !ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field)) return width;
			const call = argumentOf(parent);
			if (field === parent) return call || sharesPlace(field) ? width : undefined;
			if (call && ts.findAncestor(field, item => item === call)) return width;
			// The i32 of const lamp = { n: 9 } stays, but the 7 and the 0.5 of on ? () => ({ q: 7 }) : () => ({ q: 0.5 }) share the number that TypeScript shows.
			return sharesPlace(field) && ts.findAncestor(value, ts.isFunctionLike) !== ts.findAncestor(field, ts.isFunctionLike) ? width : armSlot(value) ?? binding(field) ?? width;
		}
		// The a of { /** @type {1 | 5} */ a: 5 } in a script is a plain number. The place of Thread.spawn(() => ({ real: 7.0 })) comes from the value itself.
		return field === parent ? undefined : !field ? js(value) && !isTypedPlace(parent.parent) ? undefined : armSlot(value) ?? literalKind(type) : ts.isFunctionLike(field) ? undefined : declared(field) ?? (js(value) ? undefined : literalKind(type));
	}
	// Whether new functions such as the two of on ? () => ({ q: 7 }) : () => ({ q: 0.5 }) share the place of this field.
	const sharedFields = new Map();
	function sharesPlace(field) {
		if (!sharedFields.has(field)) sharedFields.set(field, findShared(field));
		return sharedFields.get(field);
	}
	function findShared(field) {
		const own = ts.findAncestor(field, ts.isFunctionLike);
		if (!own || own.type || !ts.isArrowFunction(own) && !ts.isFunctionExpression(own) && !ts.isMethodDeclaration(own)) return false;
		let at = own, isJoined = false;
		for (;; at = at.parent) {
			const { parent } = at;
			if (ts.isConditionalExpression(parent) && parent.condition !== at || ts.isBinaryExpression(parent) && choice.has(ts.tokenToString(parent.operatorToken.kind)) ||
				ts.isArrayLiteralExpression(parent) && parent.elements.length > 1 || ts.isReturnStatement(parent)) isJoined = true;
			else if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(at)) {
				if (parent.arguments.length > 1) [at, isJoined] = [parent, true];
				break;
			} else if (!ts.isParenthesizedExpression(parent) && !ts.isArrayLiteralExpression(parent) && !ts.isObjectLiteralExpression(parent) && !ts.isPropertyAssignment(parent) &&
				!ts.isBlock(parent) && !ts.isIfStatement(parent) && !ts.isArrowFunction(parent)) break;
		}
		const name = patternKey(field.name), isOther = node => (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && patternKey(node.name) === name &&
			ts.findAncestor(node, ts.isFunctionLike) !== own && slotField(node.initializer ?? node.name) === field || !!ts.forEachChild(node, isOther);
		return isJoined && isOther(at);
	}
	// new Map([['a', { n: 1, run }], ['b', { n: 0.5, run }]]) and second({ n: 1, run }, { n: 0.5, run }) give all their new records one type T.
	// TypeScript names the first of them as the place of each one.
	function argumentOf(field) {
		for (let from = field, { parent } = field; parent && !ts.isStatement(parent) && !ts.isFunctionLike(parent); [from, parent] = [parent, parent.parent])
			if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(from)) return parent;
	}
	// A script gives { kind: 'set', level: 5 } or { a: 5 } to a function or a field of a typed module.
	function isTypedPlace(node) {
		const { parent } = node;
		if (ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isObjectLiteralExpression(parent) || ts.isPropertyAssignment(parent) || ts.isConditionalExpression(parent)) return isTypedPlace(parent);
		if (ts.isBinaryExpression(parent)) return parent.right === node && (parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? isTypedOwner(symbolOf(parent.left)?.valueDeclaration) : isTypedPlace(parent));
		return !!parent.arguments?.includes(node) && isTypedOwner(checker.getResolvedSignature(parent)?.declaration);
	}
	function isTypedOwner(declaration) { return !!declaration && !js(declaration) && !builtins?.isOwnedSource(declaration.getSourceFile()); }
	// The y of a default for { x: f32, y: number } | { x: number, y: f32 } takes the type that both records store.
	function armSlot({ parent }) {
		const owner = js(parent) ? undefined : contextOf(parent.parent), key = patternKey(parent.name);
		const fields = owner && key !== undefined ? objectParts(checker.getNonNullableType(owner)).map(type => checker.getPropertyOfType(type, key)?.valueDeclaration) : [];
		if (fields.length < 2 || !fields.every(field => field && (ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) && !contextOf(field.parent))) return;
		const [kind, ...others] = fields.map(binding);
		return others.every(item => item === kind) ? kind : undefined;
	}
	function slotField({ parent }) {
		const owner = contextOf(parent.parent), key = patternKey(parent.name);
		// The on of { kind: 'set', on: 0 | 1 } | { kind: 'get' }, and the one of a Msg that an async function returns.
		const fieldOf = type => checker.getPropertyOfType(type, key)?.valueDeclaration, whole = owner && key !== undefined && checker.getNonNullableType(owner);
		return whole && (fieldOf(recordPlace(checker, whole)) ?? objectParts(whole).map(fieldOf).find(item => item && js(item)));
	}
	const placeKind = value => literalSlot(value) ?? literalKind(contextOf(value));
	function mixes(type) { return type.isUnion() && type.types.some(t => !numeric(t) && !types.nativeKind(t)); }
	// Another member of the element type is copied unchanged.
	function copyElements(item, list, from, to) {
		const type = checker.getNonNullableType(typeAt(list)), element = indexType(type) ?? (isCollection(type) || isProtocol(type) || builtins?.isType(type, 'ArrayIterator') ? typeArguments(type)[0] : undefined);
		conversions.set(item, { mode: 'copy', from, to, ...(element && mixes(element) && { mixed: true }) });
	}
	// rows finds the width of a slot in the values of a loop, where no
	// single expression supplies the pattern.
	function patternPlan(target, receiver, type, entry, rows, path = []) {
		const array = ts.isArrayLiteralExpression(target);
		patternTargets.add(target);
		if (array) arrayKinds.set(target, undefined);
		const literal = receiver && (array ? ts.isArrayLiteralExpression(receiver) : isLiteral(receiver));
		const positional = literal && ts.isArrayLiteralExpression(receiver) && !receiver.elements.some(ts.isSpreadElement);
		let proved = 0, copied = false;
		if (positional) arrayKinds.set(receiver, undefined);
		const slots = array ? target.elements : target.properties;
		for (const [index, slot] of slots.entries()) {
			if (ts.isOmittedExpression(slot) || ts.isSpreadAssignment(slot) || ts.isSpreadElement(slot)) continue;
			const key = array ? String(index) : patternKey(slot.name);
			if (key === undefined) continue;
			let leaf = unwrap(array ? slot : ts.isPropertyAssignment(slot) ? slot.initializer : slot.name);
			if (!leaf) continue;
			let fallback = slot.objectAssignmentInitializer;
			if (ts.isBinaryExpression(leaf) && leaf.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
				fallback = leaf.right;
				leaf = unwrap(leaf.left);
			}
			const field = type && checker.getPropertyOfType(type, key);
			// ({ 0: value } = list) reads an element like [value] = list.
			const indexed = array || type && /^\d+$/.test(key) && (isTuples(type) || !field && !!indexedType(checker, type, key, slot));
			const member = entry ? entry[key] : field ? checker.getTypeOfSymbolAtLocation(field, slot) : type &&
				(indexed ? indexType(type) ?? elementType(checker, type, key, slot) : checker.getIndexTypeOfType(type, ts.IndexKind.String));
			const item = positional ? indexed ? receiver.elements[key] : undefined : literal && !array && ts.isObjectLiteralExpression(receiver) &&
				!receiver.properties.some(ts.isSpreadAssignment) ? receiver.properties.find(p => patternKey(p.name) === key) : undefined;
			const source = !item || ts.isOmittedExpression(item) ? undefined :
				indexed ? item : ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) ? item.name : undefined;
			const step = [...path, !indexed ? key : type && isTuples(type) ? +key : '*'];
			if (pattern(leaf)) {
				// The written type of a field names every slot below it.
				const { valueDeclaration: owner } = field ?? {}, written = owner?.type && !ts.isFunctionLike(owner) && !js(owner);
				patternPlan(leaf, unwrap(source), member && checker.getNonNullableType(member), undefined, written ? undefined : rows, step);
				continue;
			}
			const to = ts.isShorthandPropertyAssignment(slot)
				? binding(checker.getShorthandAssignmentValueSymbol(slot)?.valueDeclaration) ?? expression(leaf)
				: setterWidth(leaf) ?? expression(leaf);
			if (js(leaf) && !array) assignedSlots.set(slot, { member, to });
			if (!to) {
				// Another value is copied unchanged. The soundness checker still
				// compares the storage of a container with that of its target.
				if (source && checker.isTypeAssignableTo(typeAt(source), typeAt(leaf))) proved++;
				continue;
			}
			const clampStore = clampedStore(leaf);
			if (fallback) {
				if (clampStore) clamp(fallback);
				else convert(fallback, to, modularStore(leaf));
			}
			// A positional literal keeps each actual operand's width. For an
			// existing container, use the declared slot or the proven inferred
			// member/element width. Never cast shared storage to another layout.
			const varied = !source && type && !js(leaf) && storesVaried(type, part => {
				const own = checker.getPropertyOfType(part, key);
				return [own ? checker.getTypeOfSymbol(own) : indexed ? indexType(part) ?? typeArguments(part)[0] : checker.getIndexTypeOfType(part, ts.IndexKind.String)];
			});
			const from = varied ? undefined : source ? ts.isShorthandPropertyAssignment(item)
				? binding(checker.getShorthandAssignmentValueSymbol(item)?.valueDeclaration) ?? expression(source)
				: expression(source, to)
				: indexed ? (field ? tupleSlot(member) : receiver && arrayElement(receiver)) ?? annotated(member)
				: lengthWidth(type, key) ?? inferredMember(field) ?? binding(field?.valueDeclaration) ?? annotated(member);
			const known = !source && indexed && rows && from === 'f64' ? rows(type, key, step) : from;
			if ((from || varied) && !known) report(leaf, 98019,
				'The numeric type of this slot is not known here. Declare the type of the value that this pattern reads.');
			if (!known) continue;
			if (source && !conversions.has(source)) convert(source, known);
			const actual = source ? typeAt(source) : member;
			// A JavaScript binding can hold the undefined of a missing element.
			// The narrowed type of a variable can lack its number. An optional
			// field can be missing, although its type names only the number.
			const mixed = !source && !fallback && !!field && (field.flags & ts.SymbolFlags.Optional) !== 0 || js(leaf) && (known === to || array && !source && !field && !fallback) || !!actual && (actual.isUnion() ? actual.types : [actual]).some(t => !numeric(t) && !types.nativeKind(t) &&
				!(fallback && (t.flags & ts.TypeFlags.Undefined)));
			patternStores.set(leaf, { from: known, to, source, mixed, clamp: clampStore, ...modularStore(leaf) });
			if (source && !mixed) { proved++; copied = true; }
		}
		if (literal && copied && proved === slots.length) patternLiterals.add(receiver);
	}
	// for (x of list) assigns each value, like x = value.
	function loopStore({ initializer, expression: iterable, awaitModifier }) {
		const target = unwrap(initializer), type = checker.getNonNullableType(typeAt(iterable));
		const entry = isMap(type) ? typeArguments(type) : undefined;
		const awaited = item => item && awaitModifier ? checker.getAwaitedType(item) : item;
		const value = entry ? undefined : awaited(isCollection(type) || isProtocol(type) ? typeArguments(type)[0] : indexType(type));
		const source = unwrap(iterable), fresh = isLiteral(source);
		const rows = js(iterable) ? undefined : (row, key, path) => fresh && mixedWidth(source, ['*', ...path]) || slotWidth(iterable, row, key);
		if (pattern(target)) return patternPlan(target, undefined, value && checker.getNonNullableType(value), entry, entry ? undefined : rows);
		const to = setterWidth(target) ?? expression(target), from = awaitModifier && settledElements(iterable) || loopWidth(iterable) || annotated(value);
		if (!to || !from || !value) return;
		patternStores.set(target, { from, to, mixed: mixes(value), clamp: clampedStore(target), ...modularStore(target) });
	}
	function binary(node, destination) {
		const op = ts.tokenToString(node.operatorToken.kind);
		const { left, right } = node;
		if (choice.has(op)) return joined([left, right], destination, op);
		if (op === '=' && pattern(left)) {
			patternPlan(unwrap(left), unwrap(right), typeAt(right));
			return;
		}
		if (op === '=' || op === '??=' || op === '||=' || op === '&&=') {
			const read = expression(left), target = setterWidth(left) ?? read ?? ((ts.isElementAccessExpression(left) || ts.isPropertyAccessExpression(left))
				? dictionaryWidth(left) : undefined);
			if (target && clampedStore(left)) clamp(right);
			else convert(right, target, modularStore(left));
			return js(node) ? scriptStore(node, target) : target;
		}
		if (op?.endsWith('=') && arithmetic.has(op.slice(0, -1))) {
			const target = updatedWidth(left);
			if (js(node)) return scriptUpdate(node, target, left);
			const from = compute(node, op.slice(0, -1), left, right, target);
			if (target && from) conversions.set(node, { to: target, from, writeBack: true, ...(clampedStore(left) && { mode: 'clamp' }) });
			return target;
		}
		if (!arithmetic.has(op) && !relations.has(op)) return;
		if (op === '+' && typeAt(node).flags & ts.TypeFlags.StringLike) return;
		return compute(node, op, left, right, destination);
	}
	/** A write to an accessor stores the type of its setter's parameter. */
	function setterWidth(node) {
		node = unwrap(node);
		if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
		if (isLengthRead(node)) return elementOrLength(node)?.element;
		const symbol = symbolOf(ts.isPropertyAccessExpression(node) ? node : unwrap(node.argumentExpression));
		const slot = symbol?.declarations?.find(ts.isSetAccessorDeclaration)?.parameters[0];
		return slot && (binding(slot) ?? annotated(typeAt(node)));
	}
	/** The one type that a += b or a++ reads and stores. An accessor pair
	 * has one numeric type. */
	function updatedWidth(node) {
		const read = expression(node);
		return setterWidth(node) ?? read;
	}
	// An assignment in JavaScript has the value of its right side, which
	// the store may round. Keep that value where the program reads it.
	function discarded(node) {
		while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
		const { parent } = node;
		return ts.isExpressionStatement(parent) || ts.isForStatement(parent) ||
			ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.CommaToken && (parent.left === node || discarded(parent));
	}
	function scriptStore(node, target) {
		if (!target || target === 'f64' || discarded(node)) return target;
		if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
			report(node, 98019, 'The value of a logical assignment to a ' + target + ' slot is not used in JavaScript. Assign first, then read the slot.');
		const kind = scriptWidth(typeAt(node.right));
		if (kind) scriptValues.add(node);
		return kind;
	}
	// Compute an update in binary64 and convert only the stored value.
	function scriptUpdate(node, target, slot) {
		if (!target || target === 'f64') return target ?? scriptWidth(typeAt(node));
		scriptUpdates.set(node, { to: target, clamp: clampedStore(slot), ...modularStore(slot) });
		return 'f64';
	}
	function indexType(type) {
		if (checker.isArrayType(type)) return checker.getTypeArguments(type)[0];
		// The generated SDK brands its numeric index as int. TypeScript's
		// Number lookup alone can miss that index signature.
		return checker.getIndexTypeOfType(type, ts.IndexKind.Number) ??
			checker.getIndexInfosOfType(type).find(info => types.nativeKind(info.keyType))?.type;
	}
	// { list } = record has the storage of the literal's field. TS shows
	// number[] for it.
	function literalField(decl) {
		if (!ts.isBindingElement(decl) || decl.initializer || decl.dotDotDotToken) return;
		if (ts.isArrayBindingPattern(decl.parent)) {
			const holder = decl.parent.parent, list = unwrap(ts.isBindingElement(holder) ? literalField(holder) :
				holder.type || !ts.isVariableDeclaration(holder) ? undefined : holder.initializer);
			if (!list || js(list) || !ts.isArrayLiteralExpression(list) || list.elements.some(ts.isSpreadElement)) return;
			const item = list.elements[decl.parent.elements.indexOf(decl)];
			return item && !ts.isOmittedExpression(item) ? item : undefined;
		}
		const key = patternKey(decl.propertyName ?? decl.name);
		const field = key !== undefined && checker.getPropertyOfType(checker.getNonNullableType(typeAt(decl.parent)), key)?.valueDeclaration;
		if (field && ts.isPropertyAssignment(field) && !js(field) && !contextOf(field.parent)) return field.initializer;
	}
	// For an inferred matrix, TS presents each row as number[] even when
	// every fresh literal row stores i32. Follow a const binding only when
	// the matrix itself is consumed exclusively by for-of statements.
	function rowElement(declaration) {
		if (!declaration || !ts.isVariableDeclaration(declaration) || declaration.type ||
			!(declaration.parent.flags & ts.NodeFlags.Const) || !ts.isForOfStatement(declaration.parent.parent)) return;
		if (rowKinds.has(declaration)) return rowKinds.get(declaration);
		rowKinds.set(declaration, undefined);
		let source = unwrap(declaration.parent.parent.expression);
		if (ts.isIdentifier(source)) {
			const symbol = symbolOf(source), matrix = symbol?.valueDeclaration;
			if (!matrix || !ts.isVariableDeclaration(matrix) || matrix.type || !matrix.initializer ||
				matrix.getSourceFile() !== declaration.getSourceFile() || (ts.getCombinedModifierFlags(matrix) & ts.ModifierFlags.Export) ||
				!(matrix.parent.flags & ts.NodeFlags.Const) || !ts.isArrayLiteralExpression(unwrap(matrix.initializer))) return;
			const escapes = child => ts.isIdentifier(child) && child !== matrix.name && symbolOf(child) === symbol
				? !ts.isForOfStatement(child.parent) || child.parent.expression !== child : ts.forEachChild(child, escapes);
			if (escapes(matrix.parent.parent.parent)) return;
			source = unwrap(matrix.initializer);
		}
		if (!ts.isArrayLiteralExpression(source) || !source.elements.length ||
			!source.elements.every(item => ts.isArrayLiteralExpression(unwrap(item)))) return;
		const kinds = new Set(source.elements.map(item => arrayElement(item)));
		if (kinds.size !== 1) return;
		const [kind] = kinds;
		rowKinds.set(declaration, kind);
		return kind;
	}
	// A pattern hides that TypeScript made the tuple of a const assertion.
	function isConst(node) {
		if (typeAt(node).target?.readonly) return true;
		while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
		return ts.isAsExpression(node.parent) && ts.isConstTypeReference(node.parent.type) ||
			ts.isArrayLiteralExpression(node.parent) && isConst(node.parent);
	}
	// Every choice inside (a ? b : c) ?? d has the width of the whole value.
	function joins(node) {
		node = unwrap(node);
		if (ts.isNonNullExpression(node)) return [node, ...joins(node.expression)];
		if (ts.isConditionalExpression(node)) return [node, ...joins(node.whenTrue), ...joins(node.whenFalse)];
		return ts.isBinaryExpression(node) && choice.has(ts.tokenToString(node.operatorToken.kind))
			? [node, ...joins(node.left), ...joins(node.right)] : [];
	}
	// Alternative arrays need one element width. A literal has no aliases
	// yet, so it takes the width of an existing array.
	function joinedElement(node, arms, infer) {
		arrayKinds.set(node, undefined);
		const context = infer ? undefined : listContext(contextOf(node)), literals = arms.filter(ts.isArrayLiteralExpression);
		const shared = arms.filter(arm => !ts.isArrayLiteralExpression(arm) && indexType(checker.getNonNullableType(typeAt(arm)))).map(arm => arrayElement(arm)).filter(Boolean);
		const terms = shared.length ? shared : literals.filter(arm => arm.elements.length).map(arm => arrayElement(arm, infer)).filter(Boolean);
		// A pattern reads literals by position, but only if no arm is a list.
		const positions = !shared.length && literals.every(arm => checker.isTupleType(typeAt(arm)));
		if (!terms.length || (context ? checker.isTupleType(context) : positions)) return;
		if (shared.some(width => width !== shared[0]) || shared.length && !isFloat(shared[0]) &&
			literals.some(arm => arm.elements.some(item => !ts.isSpreadElement(item) && !ts.isOmittedExpression(item) && fractionalWrite(item))))
			return disagree(node, node);
		const width = context && tupleSlot(indexType(context)) || commonType(terms, { pointer });
		for (const arm of literals) if (arrayElement(arm) !== width) {
			arrayKinds.delete(arm);
			initialElements(arm, width);
		}
		for (const join of joins(node)) arrayKinds.set(join, width);
		return width;
	}
	// In T | readonly T[] only the list can be the type of a literal. Every
	// part of an intersection, such as T & ThreadReturn<T>, describes it.
	function listContext(type) {
		if (type?.isIntersection()) return type.types.find(checker.isTupleType) ?? type.types.find(checker.isArrayType) ?? type;
		if (!type?.isUnion()) return type;
		const lists = type.types.filter(item => checker.isTupleType(item) || listedType(item) && !(item.flags & ts.TypeFlags.StringLike));
		return lists.length === 1 ? lists[0] : type;
	}
	// The element type that a place gives to a new list. new Set<0.5 | 5>([5]) takes any Iterable.
	function listedType(type) { return indexType(type) ?? (!isMap(type) && isProtocol(type) ? typeArguments(type)[0] : undefined); }
	// The values that push and unshift store in a list declared by [] alone.
	// TypeScript gives it their types, but shows number for literals and for
	// arithmetic on them. Another store, or a use for which TypeScript finds
	// no type, hides what the list holds.
	function storedValues(decl) {
		if (!decl || !ts.isVariableDeclaration(decl) || decl.type || js(decl) || !decl.initializer) return;
		const list = unwrap(decl.initializer);
		if (!ts.isArrayLiteralExpression(list) || list.elements.length) return;
		if (!stored) {
			stored = new Map();
			for (const file of validator.files) (function visit(node) {
				const own = ts.isIdentifier(node) && !ts.isVariableDeclaration(node.parent) && symbolOf(node)?.valueDeclaration;
				if (own && ts.isVariableDeclaration(own)) {
					let at = node;
					while (ts.isParenthesizedExpression(at.parent)) at = at.parent;
					const member = ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at && at.parent.name.text;
					const call = ['push', 'unshift'].includes(member) && ts.isCallExpression(at.parent.parent) && at.parent.parent;
					if (!stored.has(own)) stored.set(own, []);
					if (call && call.expression === at.parent) stored.get(own).push(...call.arguments);
					// TypeScript shows any[] at list.length, which reads no element.
					else if (member !== 'length' && (ts.isAssignmentTarget(at) || indexType(typeAt(node))?.flags & ts.TypeFlags.Any)) stored.get(own).closed = true;
				}
				ts.forEachChild(node, visit);
			})(file);
		}
		const values = stored.get(decl);
		return values?.closed ? [] : values;
	}
	function grownElement(decl, values) {
		if (!arrayKinds.has(decl)) {
			arrayKinds.set(decl, undefined);
			const terms = values.filter(value => holdsNumber(typeAt(value)) || types.nativeKind(checker.getNonNullableType(typeAt(value)))).map(term);
			if (terms.length && terms.every(Boolean)) arrayKinds.set(decl, joinWidths(terms, pointer));
			// A later round of the inference can know the values.
			else { arrayKinds.delete(decl); return; }
		}
		return arrayKinds.get(decl);
	}
	// Such a list can hold values without one number type, as [1, 2.5] as const
	// has. TypeScript shows number for them, which is not the type of a value.
	function isOpenList(node) {
		node = unwrap(node);
		if (node && ts.isArrayLiteralExpression(node)) return node.elements.some(item => ts.isSpreadElement(item) && isOpenList(item.expression));
		const decl = node && ts.isIdentifier(node) && symbolOf(node)?.valueDeclaration;
		return !!storedValues(decl) && !arrayElement(node) ||
			!!decl && ts.isVariableDeclaration(decl) && !decl.type && !!(decl.parent.flags & ts.NodeFlags.Const) && !!decl.initializer &&
			ts.isIdentifier(unwrap(decl.initializer)) && isOpenList(decl.initializer);
	}
	// The x of list.forEach(x => ...) for such a list, or for a tuple with slots of several types.
	function isOpenItem(decl) {
		const call = decl.parent.parent, prop = ts.isCallExpression(call) && call.arguments[0] === decl.parent && unwrap(call.expression);
		return !!prop && ts.isPropertyAccessExpression(prop) && decl.parent.parameters.indexOf(decl) === (prop.name.text === 'reduce' ? 1 : 0) &&
			(isOpenList(prop.expression) || !!slotNumbers(prop.expression)?.mixed);
	}
	// A list without a type has none at the push either.
	function growing(list) {
		const decl = symbolOf(unwrap(list))?.valueDeclaration, values = storedValues(decl);
		return values && grownElement(decl, values);
	}
	function arrayElement(node, infer = false) {
		node = unwrap(node);
		if (node && isScriptRead(node)) return scriptWidth(indexType(typeAt(node)));
		// A const alias retains the same backing and element width. Stop
		// before an explicit annotation, a mutable binding or a cycle.
		let aliases;
		while (ts.isIdentifier(node)) {
			const alias = symbolOf(node)?.valueDeclaration;
			if (!alias || !ts.isVariableDeclaration(alias) || alias.type || !alias.initializer ||
				!(alias.parent.flags & ts.NodeFlags.Const) || !ts.isIdentifier(unwrap(alias.initializer))) break;
			aliases ??= new Set();
			if (aliases.has(alias)) return;
			aliases.add(alias);
			node = unwrap(alias.initializer);
		}
		if (ts.isCallExpression(node) && !arrayKinds.has(node) && ts.isPropertyAccessExpression(node.expression) &&
			(['map','filter'].includes(node.expression.name.text) || checker.isTupleType(typeAt(node.expression.expression)) || indexType(typeAt(node.expression.expression))?.flags === ts.TypeFlags.Number) &&
			checker.isArrayType(typeAt(node)) && !askedLists.has(node) && !inProgress.has(node)) {
			// Only the projections of the builtin methods below can establish a result
			// width when TypeScript presents arithmetic of a callback as number. One read of a
			// list.map(f) is enough. Each further one would multiply the work at every link of a chain.
			askedLists.add(node);
			expression(node);
		}
		if (arrayKinds.has(node)) return arrayKinds.get(node);
		if (ts.isSatisfiesExpression(node)) return arrayElement(node.expression);
		// The target of an assignment decides what a new literal stores.
		if (assigns(node)) return arrayElement(node.left) ?? annotated(indexType(checker.getNonNullableType(targetType(checker, node.left))));
		const arms = js(node) ? [] : alternatives(node);
		if (arms.length > 1) return joinedElement(node, arms, infer);
		if (arms[0] && arms[0] !== node) return arrayElement(arms[0], infer);
		// TS widens an inferred array result to number[]. Returning an
		// existing array preserves its backing, including its element width.
		// Follow only a directly resolved function with no declared result.
		const lists = ts.isCallExpression(node) && typeAt(node);
		if (lists && ts.isIdentifier(node.expression) && (lists.isUnion() ? lists.types : [lists]).every(item => checker.isArrayType(item))) {
			const fn = checker.getResolvedSignature(node)?.declaration;
			if (fn && fn === symbolOf(node.expression)?.valueDeclaration && ts.isFunctionDeclaration(fn) &&
				fn.body && !fn.type && !fn.typeParameters && !fn.asteriskToken) {
				arrayKinds.set(node, undefined);
				const widths = numericReturns(fn.body).map(value => arrayElement(value));
				const width = widths[0];
				if (width && widths.every(item => item === width)) {
					arrayKinds.set(node, width);
					return width;
				}
				if (widths.some(Boolean)) report(node, 98019,
					'Cannot infer one array element width across returns. Declare a consistent array return type.');
				return;
			}
		}
		const declaration = symbolOf(node)?.valueDeclaration;
		const receiver = callbackReceivers.get(declaration);
		if (receiver && (checker.isArrayType(typeAt(receiver)) || checker.isTupleType(typeAt(receiver)))) return arrayElement(receiver);
		if (declaration && checker.isArrayType(typeAt(node))) {
			// A property of an inferred record retains the array's backing.
			// TypeScript widens both {values} and {data: values} to number[],
			// even when the underlying array stores i32. Respect explicit
			// contextual widths and break cycles through recursive producers.
			if ((ts.isPropertyAssignment(declaration) || ts.isShorthandPropertyAssignment(declaration)) &&
				!js(declaration) && !contextOf(declaration.parent)) {
				const source = ts.isPropertyAssignment(declaration) ? declaration.initializer :
					checker.getShorthandAssignmentValueSymbol(declaration)?.valueDeclaration?.name;
				// The v of function wrap<T>(v: T) is any value. Only the call knows its type.
				if (source && source !== node && ts.isExpression(source) && !(typeAt(source).flags & ts.TypeFlags.TypeParameter)) {
					arrayKinds.set(node, undefined);
					const width = arrayElement(source) ?? (solved ? slotWidth(node, checker.getNonNullableType(typeAt(node)), 0) : undefined);
					arrayKinds.set(node, width);
					return width;
				}
			}
			const item = indexType(typeAt(node)), hidden = (item?.isUnion() ? item.types : [item]).some(part => part?.flags === ts.TypeFlags.Number);
			const values = hidden && storedValues(declaration);
			if (values) return grownElement(declaration, values);
			const projected = rowElement(declaration);
			if (projected) return projected;
			const field = literalField(declaration);
			if (field) return arrayElement(field);
		}
		if (ts.isArrayBindingPattern(node)) {
			const { parent } = node, field = literalField(parent);
			if (field) return arrayElement(field);
			if (ts.isVariableDeclaration(parent) && parent.initializer) return arrayElement(parent.initializer);
		}
		if (declaration && !declaration.type && declaration.initializer) {
			const init = unwrap(declaration.initializer);
			if (ts.isArrayLiteralExpression(init) || ts.isCallExpression(init) && declaration.parent.flags & ts.NodeFlags.Const)
				return arrayElement(init);
		}
		if (ts.isArrayLiteralExpression(node)) {
			const context = !infer && listContext(contextOf(node));
			if (context && checker.isTupleType(context)) {
				// A fixed tuple has a separate destination per slot. A rest
				// or spread has no fixed indexing proof here; use the existing
				// contextual and soundness checks instead of joining its slots.
				arrayKinds.set(node, undefined);
				if (context.target?.elementFlags?.some(flag => flag & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) ||
					node.elements.some(ts.isSpreadElement)) return;
				const slots = checker.getTypeArguments(context).map(type => exactSlot(type, node) ?? readKind(type, node));
				for (const [i, item] of node.elements.entries()) {
					if (slots[i] && !ts.isOmittedExpression(item)) convert(item, slots[i]);
				}
				const common = slots[0] && slots.every(kind => kind === slots[0]) ? slots[0] : undefined;
				arrayKinds.set(node, common);
				return common;
			}
			// A new list for a union of tuples gives each slot the type of the tuple that it matches.
			if (context && objectParts(context).length > 1 && objectParts(context).every(checker.isTupleType) && !node.elements.some(ts.isSpreadElement)) {
				arrayKinds.set(node, undefined);
				const slots = node.elements.map(item => { const type = !ts.isOmittedExpression(item) && chosenSlot(item, node); return type ? exactSlot(type, node) ?? readKind(type, node) : undefined; });
				if (slots.some(Boolean)) {
					for (const [i, item] of node.elements.entries()) if (slots[i]) convert(item, slots[i]);
					const common = slots[0] && slots.every(kind => kind === slots[0]) ? slots[0] : undefined;
					arrayKinds.set(node, common);
					return common;
				}
			}
			// const [a, b] = [1, 0.5] reads two slots, each with its own width.
			// A spread at the end copies its elements as they are.
			const own = !context && !js(node) && checker.isTupleType(typeAt(node)) && !node.elements.some(ts.isOmittedExpression);
			if (own) {
				arrayKinds.set(node, undefined);
				const slots = node.elements.map(item => {
					if (ts.isSpreadElement(item)) return arrayElement(item.expression);
					// const level: 0.5 | 5 = 5 is an f32, but the slot of [level] as const has the type 5.
					const value = term(item), shown = typeAt(item);
					const width = enumWidth(shown) ?? (value && (typeof value === 'string' ? value :
						// A const assertion gives the slot a literal type, which holds uint as well.
						value.family !== 'floating' && isConst(node) ? underlyingType([value]) : fixedWidth(constantType(value), [item])));
					if (width) convert(item, width);
					return width;
				});
				const common = slots[0] && slots.every(kind => kind === slots[0]) ? slots[0] : undefined;
				arrayKinds.set(node, common);
				return common;
			}
			// A list without a written type keeps the type that its Promises deliver.
			// The number of new Set([...list, n + 4]) is not a written type.
			const place = context && !(inferredFormal(node) && !indexType(context)) && (js(node) ? scriptLiteral : literalKind)(listedType(context)), to = (node.parent.projected || inferredFormal(node) ? besidePromises(node) : place) || place || (js(node) ? undefined : enumWidth(indexType(typeAt(node))) ?? besidePromises(node));
			// An element copied from a spread contributes its actual storage
			// kind to the common type. Break cycles in self-referential input.
			arrayKinds.set(node, undefined);
			const items = node.elements.filter(e => !ts.isOmittedExpression(e));
			let terms = items.map(n => ts.isSpreadElement(n) ? arrayElement(n.expression) : term(n, to));
			// TypeScript shows number[] for [...rates, 0.5], so this list has its own type.
			if (!to && !js(node) && roundStored(items, terms, isWidened(indexType(typeAt(node))))) roundedLists.add(node);
			terms = terms.filter(Boolean);
			// A script list of 1 | 3 values has the type (1 | 3)[] for every other module too.
			if (js(node) && terms.length && !to) terms.splice(0, terms.length, scriptElement(node));
			const integerConstants = terms.length && terms.every(t => typeof t !== 'string' && t.family !== 'floating');
			const kind = to ?? (integerConstants ? underlyingType(terms) : terms.length ? commonType(terms, { pointer }) : undefined);
			arrayKinds.set(node, kind);
			if (kind) for (const item of node.elements) {
				if (ts.isSpreadElement(item)) {
					const from = arrayElement(item.expression);
					if (from) copyElements(item, item.expression, from, kind);
				} else if (!ts.isOmittedExpression(item)) convert(item, kind);
			}
			return kind;
		}
		const type = checker.getNonNullableType(typeAt(node));
		// A tuple joins its slots here. memberWidth names one of them.
		if (checker.isTupleType(type)) {
			const widths = checker.getTypeArguments(type).map((_, i) => memberWidth(node, node, String(i), node));
			return widths[0] && widths.every(item => item === widths[0]) ? widths[0] : undefined;
		}
		if (!js(node) && mixesElements(type)) return;
		return protocolWidth(type, node) ?? (builtins?.isType(type, 'ArrayIterator') ? projectedMember(node, 'cursor') : readKind(indexType(type), node));
	}
	// The [v] of ready ? [v] : [0.5], and of a function that also returns [0.5], stores f64 like the list beside it.
	function scriptElement(node) {
		let top = node;
		while (ts.isParenthesizedExpression(top.parent) || ts.isConditionalExpression(top.parent) && top !== top.parent.condition ||
			ts.isBinaryExpression(top.parent) && ['||', '??', '&&'].includes(ts.tokenToString(top.parent.operatorToken.kind))) top = top.parent;
		const fn = ts.isReturnStatement(top.parent) || ts.isArrowFunction(top.parent) && top === top.parent.body ? ts.findAncestor(top.parent, ts.isFunctionLike) : undefined;
		const result = fn && checker.getSignatureFromDeclaration(fn)?.getReturnType(), type = result ? checker.getPromisedTypeOfPromise(result) ?? result : typeAt(top);
		const lists = objectParts(type).filter(part => checker.isArrayType(part) || checker.isTupleType(part));
		return lists.length && same(lists.map(part => scriptLiteral(indexType(part)) ?? 'f64')) || 'f64';
	}
	// new Set([1, 0.1]) stores each value in the written type of the set.
	function initialElements(list, width) {
		if (!width) return arrayElement(list);
		if (!arrayKinds.has(list)) for (const item of list.elements) {
			const from = ts.isSpreadElement(item) && loopWidth(item.expression);
			if (from) copyElements(item, item.expression, from, width);
			else if (!ts.isSpreadElement(item) && !ts.isOmittedExpression(item)) convert(item, width);
		}
		arrayKinds.set(list, width);
		return width;
	}
	// The key or value widths of the entries that initialize a new Map.
	function entryWidths(node, slot) {
		node = unwrap(node);
		if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(row => {
			if (ts.isSpreadElement(row)) return entryWidths(row.expression, slot);
			const pair = unwrap(row);
			return ts.isArrayLiteralExpression(pair) && !pair.elements.some(ts.isSpreadElement) && pair.elements[slot]
				? [term(pair.elements[slot])] : [memberWidth(row, row, String(slot), row)];
		});
		const type = checker.getNonNullableType(typeAt(node));
		if (isMap(type)) return [annotated(typeArguments(type)[slot])];
		const row = indexType(type) ?? (isCollection(type) || isProtocol(type) || builtins?.isType(type, 'ArrayIterator') ? typeArguments(type)[0] : undefined);
		const item = row && checker.isTupleType(row) && typeArguments(row)[slot], width = item && annotated(checker.getNonNullableType(item));
		return [width === 'f64' ? slotWidth(node, row, String(slot)) : width];
	}
	// The width of the numbers that a new literal holds beside other values.
	function mixedWidth(node, path) {
		const widths = new Map();
		if (!freshWidths(node, widths, { checker, term: listTerm, annotated, shownKind, isRounded, sources: [], whole: true, isOnly: true })) return;
		const found = widths.get(JSON.stringify(path));
		return found && joinWidths(found, pointer);
	}
	// The 9 of map(v => typeof v === 'string' ? v : 9) stands beside text. The
	// call shows its type, and the declared number of v says nothing about it.
	function deliveredKind(fn, shown) {
		if (js(fn) || !isMixed(checker.getNonNullableType(shown), checker)) return returns(fn);
		if (!checker.getNonNullableType(shown).types.some(part => part.flags & ts.TypeFlags.Number)) return literalKind(shown);
		return mixedKind(numericReturns(fn.body));
	}
	// The type of the numbers among values that can also be something else.
	function mixedKind(values) {
		const widths = new Map();
		for (const value of values) freshWidths(value, widths, { checker, term, annotated, arrayElement, isRounded, sources: [], mixed: true });
		const found = widths.get('[]');
		return found && joinWidths(found, pointer);
	}
	const signatureTools = { functionOf, scriptResult, joinedLiterals, listTerm, constructorProjections: options.constructorProjections, contextOf, alternatives, entryWidths, mixedWidth, seeded, checker, annotated, builtins, term, arrayElement, indexType, pointer, report, symbolOf, seeds, contexts, projectedMember, awaited, returns, binding, literalKind, enumWidth, reaches, hasProjection: options.hasProjection };
	const same = ([width, ...others]) => others.every(item => item === width) ? width : undefined;
	// The results of every Promise in the type.
	function promised(type) {
		return objectParts(type).map(part => checker.getPromisedTypeOfPromise(part)).filter(Boolean);
	}
	// TypeScript shows number for the value of a Promise<f64> | Promise<i64>.
	// Whether a type has fixed numbers such as 1 | 5, also inside of a list, a Promise, a record or a function.
	function namesFixed(type, isWanted, known, depth = 0) {
		if (!type || depth > 7) return false;
		if (known.has(type)) return known.get(type);
		known.set(type, false);
		const names = item => namesFixed(item, isWanted, known, depth + 1), namesCall = call => names(call.getReturnType()) || call.parameters.some(p => names(checker.getTypeOfSymbol(p)));
		const inside = part => isWanted(part) || part.flags & ts.TypeFlags.Object && (
			(part.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(part) : part.aliasTypeArguments ?? []).some(names) ||
			part.getCallSignatures().some(namesCall) || part.getConstructSignatures().some(namesCall) ||
			!types.nativeKind(part) && !(part.symbol?.declarations ?? []).some(decl => builtins?.isOwnedSource(decl.getSourceFile())) &&
				checker.getPropertiesOfType(part).some(p => names(checker.getTypeOfSymbol(p))));
		// A script stores the 5 of Mode.Fast as an f64. A typed module reads the i32 of its enum.
		const shown = checker.getNonNullableType(type), found = (isWanted === isDecimal || !annotated(type) || (enumWidth(type) ?? 'f64') !== 'f64') && (shown.isUnion() ? shown.types : [shown]).some(inside);
		known.set(type, found);
		return found;
	}
	// Such a number of a script or of a typed module can reach every place of the program that holds a number.
	function extendsScript(node) { return !!node.heritageClauses?.some(clause => clause.types.some(base => typeAt(base).symbol?.declarations?.some(js))); }
	function hasScriptBase(node) { return ts.isClassLike(node) && extendsScript(node) || !!ts.forEachChild(node, hasScriptBase); }
	function sharesFixed(node, isNamed, isExact) {
		if (node.jsDoc?.some(item => sharesFixed(item, isNamed, isExact))) return true;
		if (js(node) && ts.isTypeNode(node) && isNamed(ts.isConstTypeReference(node) ? typeAt(ts.findAncestor(node, ts.isExpression) ?? node.parent) : checker.getTypeFromTypeNode(node))) return true;
		// class Urgent extends Task gives its priority(): 1 | 5 to the script that declares Task.
		if (!js(node) && ts.isClassLike(node) && extendsScript(node) && isNamed(typeAt(node))) return true;
		const isCall = ts.isCallExpression(node) || ts.isNewExpression(node), signature = isCall ? checker.getResolvedSignature(node) : undefined;
		const decl = signature?.declaration ?? (ts.isIdentifier(node) && ts.isExpressionNode(node) || ts.isPropertyAccessExpression(node) ? symbolOf(node)?.valueDeclaration : undefined);
		if (decl && !builtins?.isOwnedSource(decl.getSourceFile())) {
			if (!js(node) && js(decl) && signature) {
				// new Cache<1 | 5>() and listOf(mode) give such a number to a script that names none.
				if (isNamed(signature.getReturnType()) || signature.parameters.some(p => isNamed(checker.getTypeOfSymbolAtLocation(p, node)))) return true;
				if (node.arguments?.some(arg => brings(arg, isNamed))) return true;
			} else if (js(node) && !js(decl) && isNamed(typeAt(node))) return true;
		}
		// rate === level compares the f64 of a script constant with the 0.1 | 0.7 of a typed one.
		if (isExact && !js(node) && !isCall && ts.isExpression(node) && (decl ? js(decl) : ts.isElementAccessExpression(node) && startsInScript(node))) {
			const type = typeAt(node);
			if ([type, ...promised(type)].some(item => numbersOf(item).length > 1) && isNamed(type)) return true;
		}
		// log[0] += level adds the 0.1 of a script.
		if (isExact && !js(node) && ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind) && storesInScript(node.left) && brings(node.right, isNamed)) return true;
		// knob.value = level and log.push(level) store such a number in a value of a script.
		if (!js(node) && assigns(node) && ts.isPropertyAccessExpression(unwrap(node.left)) && startsInScript(node.left) && brings(node.right, isNamed)) return true;
		if (!js(node) && isCall && ts.isPropertyAccessExpression(node.expression) && startsInScript(node.expression.expression) && node.arguments?.some(arg => brings(arg, isNamed))) return true;
		return !!ts.forEachChild(node, item => sharesFixed(item, isNamed, isExact));
	}
	function storesInScript(target) {
		target = unwrap(target);
		if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) return startsInScript(target);
		return (isLiteral(target) || ts.isPropertyAssignment(target) || ts.isSpreadElement(target) || ts.isBinaryExpression(target)) && !!ts.forEachChild(target, storesInScript);
	}
	// run([1, 5]) gives a script new numbers, and run([level]) or run(levels) those of a type.
	function startsInScript(node) {
		node = unwrap(node);
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return !!symbolOf(node)?.declarations?.some(js) || startsInScript(node.expression);
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) return !!checker.getResolvedSignature(node)?.declaration && js(checker.getResolvedSignature(node).declaration);
		return ts.isIdentifier(node) && !!symbolOf(node)?.declarations?.some(js);
	}
	function brings(value, isNamed) {
		value = unwrap(value);
		if (ts.isSpreadElement(value) || ts.isSpreadAssignment(value)) return isNamed(typeAt(value.expression));
		if (ts.isArrayLiteralExpression(value)) return value.elements.some(item => brings(item, isNamed));
		if (ts.isObjectLiteralExpression(value)) return value.properties.some(item => ts.isSpreadAssignment(item) ? brings(item, isNamed) : ts.isShorthandPropertyAssignment(item) || ts.isAccessor(item) || ts.isMethodDeclaration(item) ? isNamed(typeAt(item.name)) : !!item.initializer && brings(item.initializer, isNamed));
		return !constant(value) && isNamed(typeAt(value));
	}
	function sharesAny(isWanted, known) {
		const own = validator.files.filter(file => !file.isDeclarationFile && !builtins?.isOwnedSource(file));
		return own.some(js) && own.some(file => guarded(file, () => sharesFixed(file, type => namesFixed(type, isWanted, known), isWanted === isDecimal)));
	}
	/** What a list expression stores. Any problem there was reported above. */
	function storedElement(list) {
		const known = validator.diagnostics.length, width = guarded(list, () => arrayElement(list));
		validator.diagnostics.length = known;
		return width;
	}
	function isSharing() {
		return sharing ??= sharesAny(type => type.flags & ts.TypeFlags.NumberLiteral, fixedTypes);
	}
	function sharesDecimals() {
		if (decimals === undefined) {
			decimals = false;
			decimals = sharesAny(isDecimal, decimalTypes);
			// The search has asked for the type of an enum before it had an answer.
			enumTypes.clear();
		}
		return decimals;
	}
	function promisedKind(type) {
		const parts = promised(type);
		return parts.length < 2 ? annotated(checker.getPromisedTypeOfPromise(type)) :
			same(parts.filter(part => annotated(part) || holdsNumber(part)).map(part => annotated(part) ?? literalKind(part)));
	}
	// The values of a ? b : c, a ?? b, a || b and a && b, with the 0 of 0 && b.
	// Keep the parentheses of a value: the emitter converts it outside of them.
	function choices(node) {
		const held = unwrap(node);
		if (!promised(typeAt(held)).length) return [node];
		if (ts.isConditionalExpression(held)) return [held.whenTrue, held.whenFalse].flatMap(choices);
		return ts.isBinaryExpression(held) && choice.has(ts.tokenToString(held.operatorToken.kind)) ? [held.left, held.right].flatMap(choices) : [node];
	}
	// Promises that can take the place of each other need one number type,
	// because no conversion follows the await. A number beside them converts.
	// kind is what these Promises deliver, own is the type of the numbers beside them.
	// f32 | i32 names the types of both Promises, so each reader finds the type of its value.
	function namesKind(node, kind) {
		const results = promised(typeAt(node)), isKind = type => types.nativeKind(type) === kind;
		return results.length > 0 && results.every(type => isKind(checker.getNonNullableType(type)) || type.isUnion() && type.types.some(isKind) && type.types.every(part => isKind(part) || !numeric(part) && !types.nativeKind(part)));
	}
	// The numbers that a typed module awaits from Promises and handlers of a script. Each await converts the number that it finds.
	function scriptKind(join, held) {
		if (js(join) || !isSharing() || !mentionsScript(join)) return;
		const numbers = held.flatMap(numbersOf), kinds = numbers.map(annotated).filter(Boolean);
		if (!numbers.length || kinds.some(kind => /64$/.test(kind) && kind !== 'f64')) return;
		return numbers.every(part => part.flags & ts.TypeFlags.NumberLiteral) ? joinedLiterals(numbers) : same(numbers.map(part => annotated(part) ?? 'f64')) ?? 'f64';
	}
	function mentionsScript(node) {
		if (ts.isIdentifier(node)) return js(symbolOf(node)?.valueDeclaration ?? node);
		return !!ts.forEachChild(node, mentionsScript);
	}
	function settled(nodes, join, destination) {
		const arms = nodes.flatMap(choices), held = [], plain = [], varied = [];
		for (const arm of arms) {
			const results = promised(typeAt(arm));
			if (results.some(type => annotated(type) || holdsNumber(type))) held.push(arm);
			else if (results.some(type => new Set(parts(type).map(types.nativeKind, types).filter(Boolean)).size > 1)) varied.push(arm);
			else if (!results.length && holdsPlain(typeAt(arm))) plain.push(arm);
		}
		// The number of a Promise<u8 | f32> has no single type, so a Promise beside it cannot name one.
		if (held.length) held.push(...varied);
		const found = held.map(awaited), kind = same(found);
		if (!js(join) && new Set(found.filter(Boolean)).size > 1) {
			// The written type of a list can name each of these Promises.
			const context = ts.isArrayLiteralExpression(join) && !isOnlyChecked(join) && contextOf(join), written = context && promised(indexType(checker.getNonNullableType(context))).map(annotated);
			const isNamed = !plain.length && held.every((arm, i) => namesKind(arm, found[i]));
			const joined = isNamed ? undefined : scriptKind(join, held.flatMap(arm => promised(typeAt(arm))));
			if (joined) return { kind: joined, own: plain.length ? joined : undefined };
			if (!isNamed && !isUnused(join) && (!written || !found.every(item => written.includes(item)))) report(join, 98019, 'These Promises deliver different numeric types. Declare the same result type for the functions that create them.');
			return {};
		}
		// A join inside another one keeps the type that the outer join chose.
		const outer = plain.map(arm => owners.get(arm)).find(item => item && item.join !== join && ts.findAncestor(join, at => at === item.join));
		if (outer) return { kind, own: outer.own };
		// A number beside a Promise of an f64 is read as an f64, like the value of a variable of that type.
		const place = destination ?? (kind === 'f64' ? kind : undefined);
		const terms = plain.map(arm => term(arm, place)).filter(Boolean), widths = terms.map(t => typeof t === 'string' ? t : constantType(t));
		const lost = kind && !destination && !js(join) && plain.find(arm => {
			const t = term(arm, place);
			return t && (typeof t === 'string' ? commonType([kind, t], { pointer }) !== kind : !isFloat(kind) && !holds(kind, t, pointer));
		});
		if (lost) {
			report(lost, 98019, `The Promises beside this value deliver '${kind}', which cannot store it. Convert the value or declare the same type.`);
			return {};
		}
		// Without the type of every Promise the number beside them could get another one.
		if (terms.length && !kind && !destination && !js(join) && found.some(item => !item)) {
			reportUnknown(held[found.indexOf(undefined)]);
			return {};
		}
		const own = destination ?? kind ?? (widths.length ? commonType(widths, { pointer }) : undefined);
		if (own) for (const arm of plain) {
			owners.set(arm, { join, own });
			convert(arm, own);
		}
		return { kind, own };
	}
	const owners = new Map();
	// NaN and Infinity are declared as f32, and an f64 stores them unchanged.
	function isNonFinite(node) {
		node = unwrap(node);
		if (ts.isPrefixUnaryExpression(node)) return isNonFinite(node.operand);
		return ts.isIdentifier(node) && ['NaN', 'Infinity'].includes(node.text) && builtins?.value(node.text) === symbolOf(node);
	}
	// Whether a type has only fixed numbers that this storage keeps.
	function holdsFixed(type, to) {
		const values = parts(type);
		return values.every(part => part.flags & ts.TypeFlags.NumberLiteral && (to === 'f64' || (to === 'f32' ? Object.is(Math.fround(part.value), part.value) : literalKind(part) === to)));
	}
	// The 0.5 of load().catch(fallback) does not fit into the i32 of a Promise<1 | 5>.
	function fitting(fn, to) {
		const type = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn)), numbers = numbersOf(checker.getPromisedTypeOfPromise(type) ?? type);
		return js(fn) && !(to && numbers.length && numbers.every(part => holdsFixed(part, to))) ? undefined : to;
	}
	// Whether each number that the value can be has no type of its own or this one.
	function isOpenFor(node, to) {
		node = unwrap(node);
		if (ts.isConditionalExpression(node)) return isOpenFor(node.whenTrue, to) && isOpenFor(node.whenFalse, to);
		const own = types.nativeKind(checker.getNonNullableType(typeAt(node)));
		return !own || own === to || to === 'f64' && isNonFinite(node);
	}
	// The await of p.catch(f) delivers the number of p or the result of f.
	function settledHandlers(join, handlers, base, declaration) {
		const known = handlers.map(item => ({ item, kind: returns(item) })).filter(({ item, kind }) => kind || numericReturns(item.body).some(value => holdsPlain(typeAt(value)) || promised(typeAt(value)).length));
		const kinds = [base, ...known.map(({ kind }) => kind)].filter(Boolean);
		if (!kinds.length || !js(join) && known.some(({ item, kind }) => !kind && numericReturns(item.body).some(value => isSplit(typeAt(value))))) return;
		// A literal has no type of its own. It takes the type of the first Promise.
		const isTyped = item => item.type || numericReturns(item.body).flatMap(alternatives).some(value => promised(typeAt(value)).length || typeof term(value) === 'string');
		const typed = known.filter(({ item, kind }) => kind && isTyped(item)).map(({ kind }) => kind);
		const to = base ?? commonType(typed.length ? typed : kinds, { pointer }), shown = checker.getPromisedTypeOfPromise(typeAt(join));
		// i64 | f32 names both types, so each reader converts the value that it finds.
		const shows = (kind, written) => !kind || (shown?.isUnion() ? shown.types : []).some(part => types.nativeKind(part) === kind || written && kind === 'f64' && part.flags === ts.TypeFlags.Number);
		if (new Set(kinds).size > 1 && shows(base, true) && known.every(({ item, kind }) => kind && shows(kind, item.type))) return;
		for (const { item, kind } of known) {
			if (kind === to) continue;
			// yes ? 200 : 1 fits into a u8, because each of its literals does.
			const parts = value => {
				const held = unwrap(value);
				return ts.isConditionalExpression(held) ? [held.whenTrue, held.whenFalse].flatMap(parts) : [value];
			};
			const values = numericReturns(item.body).flatMap(parts), fits = value => {
				// The f64 of load().catch(() => 1) in a script converts to the i32 of a Promise<1 | 2>.
				if (js(value) && base) return holdsFixed(checker.getTypeAtLocation(ts.skipParentheses(value)), to);
				const t = term(value);
				return !promised(typeAt(value)).length && t && isOpenFor(value, to) && (typeof t === 'string' ? commonType([to, t], { pointer }) === to : isFloat(to) || holds(to, t, pointer));
			};
			// Each reader of a script accepts the i32 of the Promise and the f64 of the handler.
			if (js(join) && base && !values.every(fits)) return 'f64';
			if (item.type || jsdocType(item) || !values.filter(value => holdsPlain(typeAt(value)) || promised(typeAt(value)).length).every(fits))
			{
				if (isUnused(join)) return;
				const joined = scriptKind(join, [shown ?? typeAt(join)]);
				if (joined) return joined;
				// The program names both types if TypeScript shows number for one of them.
				if (declaration && !item.type) declareResult(join, declaration, handlers, handlers.map(handler => known.find(({ item }) => item === handler)?.kind));
				return report(join, 98019, `One result of this Promise is '${to}' and another one is '${kind}'. Give the callbacks one result type, for example (): ${to} => ...`);
			}
			contexts.set(item, to);
			results.delete(item);
		}
		return to;
	}
	// Nothing reads the number of await load().catch(() => failed = 1); as a statement.
	function isUnused(node) {
		let at = node.parent;
		while (ts.isParenthesizedExpression(at) || ts.isAwaitExpression(at) || ts.isVoidExpression(at)) at = at.parent;
		return ts.isExpressionStatement(at);
	}
	// The numbers of [load(1), 2] take the type that load delivers.
	function besidePromises(list) {
		const items = list.elements.filter(item => !ts.isOmittedExpression(item) && !ts.isSpreadElement(item));
		if (items.some(item => promised(typeAt(item)).length)) return settled(items, list).own;
	}
	// The number that Promise.race([load(), 5]) delivers. An existing list can
	// hold a number and a Promise of another type, and nothing converts them there.
	function firstSettled(list) {
		if (!list || js(list) || ts.isSpreadElement(list)) return;
		const literal = unwrap(list), item = indexType(typeAt(list));
		if (ts.isArrayLiteralExpression(literal)) return promised(item).some(holdsPlain) && holdsPlain(item) ? elementWidth(literal) : undefined;
		const kind = item && holdsPlain(item) && promisedKind(item), own = kind && elementWidth(list);
		if (own && own !== kind) report(list, 98019, `The Promises of this list deliver '${kind}', but its numbers are stored as '${own}'. Declare the same type for them.`);
	}
	function listTerm(item) {
		let list = holder(item);
		while (ts.isNonNullExpression(list) || ts.isConditionalExpression(list)) list = holder(list);
		return ts.isArrayLiteralExpression(list) && !js(list) && !checker.isTupleType(typeAt(list)) && besidePromises(list) || term(item);
	}
	// An ordinary function that passes on the Promises of other functions.
	const forwarded = new Map();
	function forwards(decl) {
		if (!forwarded.has(decl)) {
			forwarded.set(decl, undefined);
			forwarded.set(decl, settled(numericReturns(decl.body), decl, signatureResult(decl)).own);
		}
		return forwarded.get(decl);
	}
	// A function that returns a Promise passes its number on unchanged.
	function checkResult(value, to, owner) {
		if (js(value) || !isAsync(owner) || !promised(typeAt(value)).length) return convert(value, to, { inferred: !signatureResult(owner) });
		const from = same(choices(value).filter(arm => promised(typeAt(arm)).length).map(awaited));
		if (!from || from === to) convert(value, to, { inferred: !signatureResult(owner) });
		else report(value, 98019, `This Promise delivers '${from}', but the function returns '${to}'. Return the awaited value, which converts, or declare the same result type.`);
	}
	// The number type that an await of this expression delivers.
	// TypeScript shows Promise<1 | undefined> for a result that is always 1
	// or missing, and its literals name the storage.
	const delivered = new Map();
	function awaited(node) {
		if (delivered.has(node)) return delivered.get(node);
		const kind = awaitedKind(node);
		if (kind) delivered.set(node, kind);
		return kind;
	}
	function awaitedKind(node) {
		for (const seen = new Set();;) {
			node = unwrap(node);
			const arms = choices(node);
			if (arms.length > 1) {
				const { kind, own } = settled(arms, node);
				return kind ?? own;
			}
			const decl = ts.isIdentifier(node) && symbolOf(node)?.valueDeclaration;
			if (!decl || seen.has(decl) || !ts.isVariableDeclaration(decl) || decl.type || !decl.initializer || validator.assignments.get(symbolOf(node))?.length) break;
			seen.add(decl);
			node = decl.initializer;
		}
		const type = typeAt(node), shown = promisedKind(type);
		const isScripted = ts.isCallExpression(node) && (js(node) ? isPromiseMaker(checker.getResolvedSignature(node)?.declaration) : js(checker.getResolvedSignature(node)?.declaration));
		// @returns {Promise<number>} names an f64, also when the function hands on a Promise<1 | 5>.
		const maker = isScripted && checker.getResolvedSignature(node).declaration, note = maker && js(maker) && jsdocType(maker), noted = note && checker.getPromisedTypeOfPromise(checker.getTypeFromTypeNode(note));
		if (noted && parts(noted).some(part => part.flags & ts.TypeFlags.Number) && scriptWidth(noted) === 'f64') return 'f64';
		const width = (isScripted ? scriptPromise(node) : undefined) ?? projectedMember(node, 'awaited') ?? shown ?? scriptPromise(node);
		// Each Promise<1 | 5> that a script receives delivers an i32, whoever made it.
		if (width || js(node)) return width ?? scriptDelivery(type);
		if (ts.isCallExpression(node)) {
			const { declaration } = checker.getResolvedSignature(node) ?? {};
			if (declaration?.body && !declaration.type) return;
		}
		const shownParts = checker.getNonNullableType(type), plain = (shownParts.isUnion() ? shownParts.types : [shownParts]).filter(part => !checker.getPromisedTypeOfPromise(part) && (numeric(part) || types.nativeKind(part)));
		// The 7 of p = ready ? load() : 7 has the type that the place gives it, although TypeScript shows number.
		const place = plain.length && !ts.isCallExpression(node) && symbolOf(node)?.valueDeclaration, own = place && !place.type && !ts.isFunctionLike(place) && plain.every(part => part.flags & ts.TypeFlags.Number) ? binding(place) : undefined;
		return same([...promised(type).filter(part => annotated(part) || holdsNumber(part)).map(part => annotated(part) ?? literalKind(part)), ...plain.map(part => own ?? annotated(part) ?? literalKind(part))]);
	}
	const isPromiseMaker = decl => !!decl && ts.isInterfaceDeclaration(decl.parent) && decl.parent.name.text === 'PromiseConstructor';
	// What a call in a script or of a script function delivers. The Promise<1 | 2> of a typed function delivers an i32.
	const passing = new Set();
	function scriptPromise(node) {
		const decl = ts.isCallExpression(node) || ts.isNewExpression(node) ? checker.getResolvedSignature(node)?.declaration : undefined;
		if (js(node) && isPromiseMaker(decl) && (ts.isNewExpression(node) || ['resolve', 'race', 'any'].includes(decl.name?.text))) {
			// Promise.resolve(5) behind a Promise<1 | 5> shows a Promise<5>.
			const place = contextOf(node), own = checker.getPromisedTypeOfPromise(typeAt(node)), held = place && checker.getPromisedTypeOfPromise(checker.getNonNullableType(place));
			return scriptLiteral(own) ?? (held && !annotated(held) && scriptLiteral(held) ? shownKind(held) : undefined);
		}
		if (!decl?.body || !js(node) && !js(decl) || passing.has(decl)) return;
		if (isAsync(decl)) return js(decl) ? signatureResult(decl) : literalKind(checker.getPromisedTypeOfPromise(typeAt(node)));
		if (!js(decl)) return promised(typeAt(node)).length ? literalKind(checker.getPromisedTypeOfPromise(typeAt(node))) : undefined;
		passing.add(decl);
		const kind = same(numericReturns(decl.body).map(value => promised(typeAt(value)).length ? awaited(value) : undefined));
		passing.delete(decl);
		return kind;
	}
	// The function that a name or a constant holds.
	function functionOf(node) {
		const decl = ts.isIdentifier(node = unwrap(node)) && symbolOf(node)?.valueDeclaration;
		if (!decl) return;
		if (ts.isFunctionDeclaration(decl)) return decl.body && decl;
		const value = ts.isVariableDeclaration(decl) && !decl.type && decl.parent.flags & ts.NodeFlags.Const && decl.initializer && unwrap(decl.initializer);
		return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : undefined;
	}
	// TypeScript shows Promise<number> for the i32 of load().then(x => x + 1).
	// An await of the call finds the type. In a variable, a list, a field or a
	// result only the type itself carries it, so the call names it there.
	// Two handlers of then() can each have a kind of their own.
	function declareResult(node, declaration, args, kind) {
		const own = Array.isArray(kind) && kind, kindOf = i => own ? own[i] : kind;
		if (!kind || own && !own.every(Boolean) || js(node) || node.typeArguments || !options.constructorProjections) return;
		let at = node;
		while (ts.isParenthesizedExpression(at.parent) || ts.isConditionalExpression(at.parent) && at.parent.condition !== at ||
			ts.isPropertyAccessExpression(at.parent) || ts.isCallExpression(at.parent) && at.parent.expression === at) at = at.parent;
		if (!own && !args.some(functionOf) && (ts.isAwaitExpression(at.parent) || ts.isExpressionStatement(at.parent) || ts.isVoidExpression(at.parent))) return;
		const parts = type => type && (type.isUnion() ? type.types : [type]);
		const shown = args.map((arg, i) => {
			// Without a handler the value of the first Promise passes through.
			if (i === 0 && args.length === 2 && !typeAt(arg).getCallSignatures().length) return parts(checker.getPromisedTypeOfPromise(checker.getNonNullableType(typeAt(node.expression.expression))));
			const callback = checker.getNonNullableType(typeAt(arg)).getCallSignatures()[0], result = callback && callback.getReturnType();
			return parts(result && (checker.getPromisedTypeOfPromise(result) ?? result));
		});
		const plain = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Never | ts.TypeFlags.Void, names = new Map(), tools = { checker, annotated, pointer, exact: true, names };
		const isNumber = part => types.nativeKind(part) || part.flags & ts.TypeFlags.NumberLike;
		// The 5 of a value that m === 5 has narrowed is still stored like the 0.5 | 5 of m. A written type says so itself.
		const written = contextualType(checker, node), isLiteral = part => part.flags === ts.TypeFlags.NumberLiteral;
		const hides = (parts, i) => { const kind = kindOf(i), own = parts.filter(isLiteral); return parts.some(part => part.flags & ts.TypeFlags.Number || !written && !isLiteral(part) && isNumber(part) && !types.nativeKind(part) && literalKind(part) !== kind) || !written && own.length > 0 && joinedLiterals(own) !== kind; };
		const texts = shown.map((parts, i) => {
			// (): 0.5 | 5 => 5 keeps the type that it names.
			const keeps = !own && parts?.some(isLiteral) && !hides(parts, i);
			const listed = parts?.map(part => isNumber(part) ? keeps && isLiteral(part) ? checker.typeToString(part) : kindOf(i) : part.flags & plain ? checker.typeToString(part) : projectedArgument(part, new Map(), tools));
			return listed?.every(Boolean) && [...new Set(listed)].join(' | ');
		});
		if (texts.length && texts.every(Boolean) && (own || shown.some(hides)))
			options.constructorProjections.set(node, { declaration, argumentsText: texts.join(', '), names });
	}
	// levels.filter(x => x === 5) returns 5[], but its list stores the type of 0.5 | 5.
	function declareSelected(node, declaration, signature, element, kind) {
		const parts = type => type.isUnion() ? type.types : [type], literal = part => part.flags === ts.TypeFlags.NumberLiteral;
		const selected = checker.getTypeArgumentsForResolvedSignature(signature)?.[0], own = selected && element ? parts(selected).filter(literal) : [];
		if (js(node) || node.typeArguments || !options.constructorProjections || !own.length || joinedLiterals(own) === kind) return;
		const others = parts(selected).filter(part => !literal(part)), simple = ts.TypeFlags.StringLiteral | ts.TypeFlags.String | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined;
		// The 5 that x === 5 selects from an (f64 | null)[] is still an f64.
		const values = parts(element).filter(literal), stored = values.length ? values.map(part => checker.typeToString(part)) : [kind];
		if (others.every(part => part.flags & simple)) options.constructorProjections.set(node, { declaration, argumentsText: [...stored, ...others.map(part => checker.typeToString(part))].join(' | ') });
	}
	function projectedMember(node, member) {
		const seen = new Set();
		for (;;) {
			node = unwrap(node);
			if (member === 'workerFields' && ts.isAwaitExpression(node))
				return projectedMember(node.expression, 'settledFields');
			if (ts.isCallExpression(node)) {
				if (member === 'workerFields') return;
				if (!projected.has(node)) expression(node);
				return projected.get(node)?.[member];
			}
			if (!ts.isIdentifier(node)) return;
			const decl = symbolOf(node)?.valueDeclaration;
			if (!decl || seen.has(decl) || !ts.isVariableDeclaration(decl) || decl.type || !decl.initializer) return;
			if (!(decl.parent.flags & ts.NodeFlags.Const) &&
				(!['worker', 'workerFields', 'settledFields'].includes(member) || validator.assignments.get(symbolOf(node))?.length)) return;
			seen.add(decl);
			node = decl.initializer;
		}
	}
	// for-await unwraps an array's promises after next(). The array itself
	// still stores Promise objects, so never label it as a numeric array.
	function settledElements(node) {
		const seen = new Set();
		for (;;) {
			node = unwrap(node);
			if (ts.isCallExpression(node)) {
				if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'values' &&
					checker.isArrayType(typeAt(node.expression.expression)) &&
					builtins?.isType(typeAt(node), 'ArrayIterator')) {
					node = node.expression.expression;
					continue;
				}
				return;
			}
			if (ts.isArrayLiteralExpression(node)) {
				return same(node.elements.map(awaited)) ?? besidePromises(node);
			}
			// A const array binding still permits element replacement. Follow
			// immutable cursor aliases only, never infer from a mutable array.
			if (!ts.isIdentifier(node) || !builtins?.isType(typeAt(node), 'ArrayIterator')) return;
			const decl = symbolOf(node)?.valueDeclaration;
			if (!decl || seen.has(decl) || !ts.isVariableDeclaration(decl) ||
				decl.type || !decl.initializer || !(decl.parent.flags & ts.NodeFlags.Const)) return;
			seen.add(decl);
			node = decl.initializer;
		}
	}
	function convertDefault(formal, arg) {
		const initial = constant(formal.initializer);
		if (initial && initial.family !== 'floating' && arg.getSourceFile() === formal.getSourceFile()) {
			if (fractionalWrite(arg))
				report(formal, 98016, 'A floating argument needs an explicit type on this integer default parameter.');
		}
		convert(arg, binding(formal));
	}
	// The SDK's generic Function.call/apply signature infers its rest tuple
	// from the arguments. That tuple can say "number" for every slot, even
	// when the actual receiver has a default i32 and an i16 rest parameter.
	// Only a single concrete target signature can replace that inference.
	function indirectNumbers(node, receiver, name, args) {
		const signatures = typeAt(receiver).getCallSignatures();
		if (signatures.length !== 1 || !args.length || ts.isSpreadElement(args[0])) return;
		const signature = signatures[0], target = signature.declaration;
		if (!target || js(target)) return;
		if (signature.typeParameters?.length) {
			// The sound check compares the arguments with each other.
			const given = name === 'apply' ? args[1] && unwrap(args[1]) : undefined;
			const values = name === 'call' ? args.slice(1) : given && ts.isArrayLiteralExpression(given) ? [...given.elements] : [];
			const formals = signature.getParameters().map(item => item.valueDeclaration), slots = [];
			for (const [i, value] of values.entries()) {
				const formal = formals[i];
				if (!formal || ts.isSpreadElement(value) || formal.dotDotDotToken) break;
				slots.push({ value, formal, type: checker.getTypeAtLocation(formal) });
			}
			indirectArguments.set(node, Object.assign(slots, { isGeneric: true, isPartial: given && !ts.isArrayLiteralExpression(given) || slots.length < values.length }));
			return;
		}
		const fixed = [];
		let rest;
		for (const symbol of signature.getParameters()) {
			const formal = symbol.valueDeclaration;
			if (!formal || !ts.isParameter(formal)) return;
			const type = checker.getTypeOfSymbolAtLocation(symbol, node);
			if (!formal.dotDotDotToken) {
				const width = formal.initializer && !formal.type ? binding(formal) : annotated(type);
				fixed.push({ formal, type, width });
			} else if (checker.isArrayType(type)) {
				const item = indexType(type);
				rest = { formal, type: item, width: annotated(item) };
			} else if (checker.isTupleType(type) && !type.target.elementFlags.some(flag => flag & ts.ElementFlags.Variable)) {
				for (const item of checker.getTypeArguments(type))
					fixed.push({ formal, type: item, width: tupleSlot(item) });
			} else return;
		}
		const slot = i => fixed[i] ?? rest;
		const list = name === 'apply' && args[1] && unwrap(args[1]);
		const existing = list && !ts.isArrayLiteralExpression(list);
		const values = existing ? [] : list ? list.elements : args.slice(1);
		// INVOKE_METHOD_ARRAY reads an existing argument vector unchanged.
		// Its generic A may describe the caller's tuple rather than the actual
		// callee. Prove the stored widths by position, including aliases.
		function hasNumeric(item) {
			return numeric(item) || types.nativeKind(item) || item.isUnion() && item.types.some(hasNumeric);
		}
		function stored(source, start) {
			const type = typeAt(source);
			const issue = () => report(source, 98019,
				'Indirect call argument storage differs from the parameter widths. Pass the values explicitly in a fresh argument list.');
			function verify(item, width, dest) {
				if (!dest) return;
				if (dest.width ? width !== dest.width && hasNumeric(item)
					: mismatch(item, dest.type, source)) issue();
			}
			if (checker.isTupleType(type) && !type.target.elementFlags.some(flag => flag & ts.ElementFlags.Variable)) {
				const items = checker.getTypeArguments(type);
				for (const [i, item] of items.entries()) verify(item, tupleSlot(item), slot(start + i));
				return type.target.elementFlags.includes(ts.ElementFlags.Optional) ? undefined : items.length;
			}
			if (checker.isArrayType(type)) {
				const item = indexType(type), width = arrayElement(source);
				for (const dest of fixed.slice(start)) verify(item, width, dest);
				verify(item, width, rest);
			} else if (rest?.width || fixed.slice(start).some(dest => dest.width)) issue();
		}
		if (existing) stored(list, 0);
		const slots = [], lists = existing ? [{ list, start: 0 }] : [];
		let index = 0, spread = false;
		for (const [i, value] of values.entries()) {
			if (ts.isOmittedExpression(value)) return;
			if (ts.isSpreadElement(value)) {
				spread = true;
				const count = stored(value.expression, index);
				lists.push({ list: value.expression, start: index });
				if (count === undefined && i + 1 < values.length && index < fixed.length) {
					report(value, 98019, 'A variable-length spread cannot prove the widths of later indirect arguments.');
					return;
				}
				index += count ?? 0;
				continue;
			}
			const dest = slot(index++);
			if (!dest) return;
			slots.push({ value, ...dest });
		}
		const receiverType = signature.thisParameter && checker.getTypeOfSymbolAtLocation(signature.thisParameter, node);
		if (receiverType) slots.unshift({ value: args[0], formal: signature.thisParameter.valueDeclaration,
			type: receiverType, width: annotated(receiverType) });
		for (const { value, formal, type, width } of slots) {
			if (formal?.initializer && !formal.type) convertDefault(formal, value);
			else if (width) convert(value, width);
			else {
				matchStorage(value, type, true);
				// A generic argument can contextually widen a fresh object's
				// fields or a fresh array to number. Preserve the real stores
				// when the regular literal walk visits them later.
				const literal = unwrap(value);
				if (ts.isObjectLiteralExpression(literal)) {
					for (const field of literal.properties) {
						if (!ts.isPropertyAssignment(field)) continue;
						const to = conversions.get(field.initializer)?.to;
						if (to) bindings.set(field, to);
					}
				} else if (ts.isArrayLiteralExpression(literal) && checker.isArrayType(type) &&
					!literal.elements.some(ts.isSpreadElement)) {
					const to = annotated(indexType(type));
					if (to) {
						arrayKinds.set(literal, to);
						appliedLists.add(literal);
						for (const item of literal.elements) convert(item, to);
					}
				}
			}
		}
		const checked = slots.filter(({ value, width }) => width || pattern(value) ||
			(typeAt(value).flags & (ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike |
				ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
		indirectArguments.set(node, Object.assign(slots, { lists, places: fixed, rest }));
		if (list && !existing) {
			arrayKinds.set(list, undefined);
			if (!spread && (!values.length || checked.filter(s => s.value !== args[0]).length === values.length))
				appliedLists.add(list);
		}
		return { receiverType, result: target.type ? annotated(signature.getReturnType()) : returns(target) };
	}
	function call(node, destination) {
		const callee = unwrap(node.expression);
		const signature = checker.getResolvedSignature(node);
		if (!signature) return;
		const { declaration: decl } = signature;
		const args = node.arguments ?? [];
		const prop = ts.isPropertyAccessExpression(callee) && callee;
		const name = prop && prop.name.text;
		const noted = ts.isNewExpression(node) && js(node) && args.length === 1 && ts.isArrayLiteralExpression(unwrap(args[0])) && notedPlace(node);
		const copied = !noted && ts.isNewExpression(node) && js(node) && args.length === 1 && scriptCopy(node, decl, args[0]);
		// const table: Map<string, Set<f64>> = new Map([['a', new Set([1])]])
		// writes the types of every new container in the entries.
		const collection = ts.isNewExpression(node) && (!js(node) || noted) && args.length === 1 && !node.typeArguments?.length &&
			builtins?.isOwnedSource(decl?.getSourceFile()) && /^(Map|Set)Constructor$/.exec(decl.parent?.name?.text)?.[1];
		const place = noted || collection && writtenCollection(node, collection, signatureTools);
		const entries = ts.isNewExpression(node) && args.length === 1 && isCollection(typeAt(node)) && unwrap(args[0]);
		if (entries && ts.isArrayLiteralExpression(entries)) for (const item of entries.elements) {
			const entry = unwrap(item), value = isMap(typeAt(node)) ? ts.isArrayLiteralExpression(entry) && entry.elements[1] : entry;
			if (value) mixesSlots(value, typeArguments(typeAt(node)).at(-1));
		}
		let placed;
		if (place && !typeArguments(place).every(type => annotated(type))) {
			const names = new Map(), texts = typeArguments(place).map(type => projectedArgument(type, new Map(), { checker, annotated, pointer, exact: true, names }) ??
				(literalKind(type) && argumentText(type, new Map(), names, signatureTools)));
			if (texts.every(Boolean)) placed = { declaration: decl, argumentsText: texts.join(','), names };
		}
		// In new Set([1, 2]), TypeScript widens the element to number.
		// Resolve the constructor with the machine width before checking
		// consumers, so aliases, .add() and .has() agree on the same type.
		if (!copied && ts.isNewExpression(node) && args.length === 1 && !node.typeArguments?.length &&
			decl?.parent?.name?.text === 'SetConstructor' && builtins?.isOwnedSource(decl.getSourceFile()) &&
			builtins.isType(typeAt(node), 'Set')) {
			const type = checker.getTypeArguments(typeAt(node))[0], list = unwrap(args[0]);
			const written = noted || writtenCollection(node, 'Set', signatureTools), literal = ts.isArrayLiteralExpression(list);
			// const levels: Set<0.5 | 5> = new Set([5]) stores the 5 like a 0.5.
			const own = written && annotated(typeArguments(written)[0]), fixed = literal && written && !own && literalKind(typeArguments(written)[0]);
			const kind = literal ? initialElements(list, own ?? fixed) : loopWidth(args[0]);
			if (!kind && slotNumbers(args[0])?.hidden) report(args[0], 98019, mixedSlots);
			if (!kind && type && builtins.isType(type, 'Promise')) {
				const payload = settledElements(args[0]);
				if (payload && payload !== 'f64') {
					const value = checker.getPromisedTypeOfPromise(type);
					if (value?.flags === ts.TypeFlags.Number)
						options.constructorProjections?.set(node, { declaration: decl, argumentsText: 'Promise<' + payload + '>' });
					else if (value && types.nativeKind(value) === payload)
						inferredSets.set(node, { name: payload, promise: true });
				}
			}
			if (own && (own === 'f64' || literal) && annotated(type) !== own) {
				const names = new Map(), text = projectedArgument(typeArguments(written)[0], new Map(), { checker, annotated, pointer, exact: true, names }) ?? own;
				options.constructorProjections?.set(node, { declaration: decl, argumentsText: text, names });
			} else if (literal && !written && isMixed(type, checker)) {
				const width = mixedWidth(list, ['*']), names = new Map(), tools = { checker, annotated, pointer };
				const text = width && projectedArgument(type, new Map([['[]', [width]]]), { ...tools, names });
				if (text && text !== projectedArgument(type, new Map(), { ...tools, names: new Map() }))
					options.constructorProjections?.set(node, { declaration: decl, argumentsText: text, names });
				// new Set([...list]) of (1 | 2 | null)[] keeps the values and their type.
				else if (!width && literalKind(type)) inferredSets.set(node, { name: literalKind(type), declared: true });
			} else if (fixed) inferredSets.set(node, { name: fixed, declared: true });
			else if (kind) {
				// new Set(list = [byte]) reads the items as the list stores them.
				const shown = type?.flags === ts.TypeFlags.Number ? 'f64' : type && types.nativeKind(type);
				if (shown && shown !== kind) options.constructorProjections?.set(node, { declaration: decl, argumentsText: kind });
				else if (kind !== 'f64' && (shown || slotNumbers(args[0]))) inferredSets.set(node, { name: kind, ...!shown && { slots: true } });
			}
		}
		// A fresh collection initializer has no pre-existing aliases. Convert each
		// literal slot to its declared storage type, keeping the two halves of a
		// Map pair independent (including exact 64-bit keys).
		if (ts.isNewExpression(node) && args.length === 1 && node.typeArguments?.length &&
			decl && builtins?.isOwnedSource(decl.getSourceFile())) {
			const owner = decl.parent?.name?.text, list = unwrap(args[0]);
			if ((owner === 'MapConstructor' || owner === 'SetConstructor') && ts.isArrayLiteralExpression(list)) {
				const kinds = node.typeArguments.map(checker.getTypeFromTypeNode).map(type => annotated(type) ?? literalKind(type));
				const pair = owner === 'MapConstructor';
				const item = n => !ts.isSpreadElement(n) && !ts.isOmittedExpression(n);
				if (kinds.some(Boolean) && list.elements.every(n => {
					const row = unwrap(n);
					return pair ? ts.isArrayLiteralExpression(row) && row.elements.length === 2 && row.elements.every(item) : item(n);
				})) {
					arrayKinds.set(list, pair ? undefined : kinds[0]);
					for (const entry of list.elements) {
						if (!pair) convert(entry, kinds[0]);
						else {
							const row = unwrap(entry);
							arrayKinds.set(row, undefined);
							row.elements.forEach((value, i) => convert(value, kinds[i]));
						}
					}
					return;
				}
			}
		}
		// The SDK console accepts a heterogeneous tuple. Its projected TS
		// index type must not convert a wide expression to binary64.
		if ((name === 'log' || name === 'error') && builtins?.value('console') &&
			symbolOf(unwrap(prop.expression)) === builtins.value('console')) {
			scalarIntrinsics.add(node);
			for (const arg of args) expression(arg);
			return;
		}
		if (prop && builtins && symbolOf(unwrap(prop.expression)) === builtins.value('Math') &&
			builtins.value('Math') && mathOps.has(name) && args.length) {
			scalarIntrinsics.add(node);
			const param = args.find(parameterValue);
			if (param) return genericError(param);
			if (js(node) && (name === 'imul' || name === 'clz32')) {
				const kind = name === 'imul' ? 'i32' : 'u32';
				for (const arg of args) convert(arg, kind, { modular: true });
				operations.set(node, { op: name, left: kind, right: args[1] && kind, result: 'i32' });
				return 'i32';
			}
			if (name === 'min' || name === 'max') return joined([...args], destination === 'f64' ? destination : undefined, name);
			return compute(node, name, args[0], args[1], destination);
		}
		const declaration = decl?.name && ts.isFunctionDeclaration(decl) && symbolOf(decl.name);
		if (declaration && types.isPrimitiveSymbol(declaration) && args[0]) {
			const result = annotated(signature.getReturnType());
			if (result) {
				const mode = ['wrap', 'saturate', 'trunc', 'tryFrom'].includes(declaration.name) ? declaration.name : 'checked';
				const receiver = prop ? unwrap(prop.expression) : callee;
				// A declaration alone cannot prove a direct call. Eliding a computed
				// receiver would skip its effects or select a different conversion.
				if (!ts.isIdentifier(receiver) || !types.isPrimitiveSymbol(symbolOf(receiver)) ||
					(prop ? name !== declaration.name : mode !== 'checked')) {
					report(callee, 98028, 'Call the conversion directly on a primitive type, for example u8.wrap(x).');
					return result;
				}
				if (declaration.name === 'parse') {
					casts.set(node, 'parse');
					expression(args[0]);
					if (args[1]) convert(args[1], 'i32');
					return result;
				}
				casts.set(node, mode);
				convert(args[0], result, { mode });
				return result;
			}
		}
		const holder = decl && builtins?.isOwnedSource(decl.getSourceFile()) && decl.parent?.name?.text;

		// Promise<T> gives its fulfillment callback the exact settled T.
		// Recover it before TypeScript widens an inferred literal or chain.
		const promiseMethod = prop && holder === 'Promise' && builtins.isType(typeAt(prop.expression), 'Promise');
		const handler = promiseMethod && name === 'then' && args[0] && unwrap(args[0]);
		// then(null, handler) is another way to write catch(handler).
		const rejects = promiseMethod && (name === 'catch' || name === 'then' && args.length === 2 && !!(checker.getNonNullableType(typeAt(args[0])).flags & ts.TypeFlags.Never));
		// What then(level) or catch(level) converts the result of a script function to.
		let settledSlots;
		const fulfilled = handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler));
		if (fulfilled) {
			callbacks.add(handler);
			const param = handler.parameters[0];
			if (param && !param.type && !param.initializer && !param.dotDotDotToken &&
				ts.isIdentifier(param.name) && !ts.getJSDocType(param)) {
				const kind = awaited(prop.expression);
				if (kind) contexts.set(param, kind);
			}
		}
		const slotted = ['Array', 'ReadonlyArray'].includes(holder) && prop && slotNumbers(prop.expression);
		const ordinaryCallback = ['Array','ReadonlyArray'].includes(holder) &&
			['map','filter','reduce','forEach','some','every','find','findIndex'].includes(name);
		const arrayCallback = (ordinaryCallback ||
			['Set','ReadonlySet'].includes(holder) && name === 'forEach') && args[0] && unwrap(args[0]);
		const inline = arrayCallback && (ts.isFunctionExpression(arrayCallback) || ts.isArrowFunction(arrayCallback));
		if (inline) {
			callbacks.add(arrayCallback);
			const receiver = arrayCallback.parameters[name === 'reduce' ? 3 : 2];
			if (prop && receiver && !receiver.type && !receiver.initializer && !receiver.dotDotDotToken &&
				(checker.isArrayType(typeAt(prop.expression)) || slotted || builtins.isType(typeAt(prop.expression), 'Set')) &&
				ts.isIdentifier(receiver.name) && !ts.getJSDocType(receiver)) callbackReceivers.set(receiver, prop.expression);
			// An unannotated array literal is widened by TS to number[] even
			// when its elements are machine integers. The callback receives
			// that exact element, independently of its accumulator or output.
			const current = arrayCallback.parameters[name === 'reduce' ? 1 : 0];
			if (prop && (holder === 'Array' || holder === 'ReadonlyArray') && current && !current.type && !current.initializer && !current.dotDotDotToken &&
				ts.isIdentifier(current.name) && !ts.getJSDocType(current) &&
				(typeAt(current.name).flags === ts.TypeFlags.Number || slotted)) {
				const width = slotted ? slotted.width : arrayElement(prop.expression);
				if (width) {
					contexts.set(current, width);
					// With no seed, reduce uses the first array element as
					// the accumulator and the callback returns the same T.
					if (name === 'reduce' && args.length === 1 && !arrayCallback.type &&
						!arrayCallback.parameters[0].type) {
						contexts.set(arrayCallback.parameters[0], js(node) ? 'f64' : width);
						contexts.set(arrayCallback, js(node) ? 'f64' : width);
					}
				}
			}
		}
		const accumulator = args[0] && (ts.isFunctionExpression(args[0]) || ts.isArrowFunction(args[0]))
			? args[0].parameters[0] : undefined;
		if (name === 'reduce' && decl && builtins?.isOwnedSource(decl.getSourceFile()) && bindings.has(accumulator)) {
			// Keep the inferred storage of a literal-seeded reducer's
			// accumulator when checking its callback signature.
			callbacks.add(args[0]);
			const kind = bindings.get(accumulator);
			contexts.set(args[0], kind);
			convert(args[1], kind);
			return kind;
		}
		// shape.area() can run a method of each class in Circle | Square.
		const target = checker.getNonNullableType(typeAt(node.expression)), reached = (target.isUnion() ? target.types : [])
			.map(type => ({ type, own: (ts.isNewExpression(node) ? type.getConstructSignatures() : type.getCallSignatures())[0] })).filter(item => item.own);
		const isBuiltin = ({ own }) => !!builtins?.isOwnedSource(own.declaration?.getSourceFile());
		const [first, ...others] = reached.filter(item => !isBuiltin(item)), [method, ...methods] = reached.filter(isBuiltin);
		const unlike = others.some(({ type }) => mismatch(type, first.type, node)) ? 'Give them the same signature.' :
			methods.some(({ own }) => differs(own, method.own, args, name)) && 'Narrow the value first or give its types the same numbers.';
		if (unlike) return report(node, 98020, 'The functions that this call can reach have different numeric types. ' + unlike);
		const resolved = resolveNumericSignature(node, signature, signatureTools);
		// The written type wins over the types that the values show.
		if (copied || placed) options.constructorProjections?.set(node, copied || placed);
		const exact = copied ? scriptCopies.get(node).map(kind => kind && 'f64') : placed ? typeArguments(place).map(type => annotated(type)) : resolved.exact;
		if (exact?.some(Boolean)) exactCalls.set(node, exact);
		if (resolved.structured) structuredCalls.add(node);
		const indirect = holder === 'Function' && (name === 'call' || name === 'apply') &&
			indirectNumbers(node, prop.expression, name, args);
		const owned = decl && builtins?.isOwnedSource(decl.getSourceFile());
		// IteratorResult<T, undefined> is a union. Its synthetic value
		// property has no single declaration, so carry the source width
		// through native cursors and their immutable aliases.
		if (owned && (name === 'keys' || name === 'values') && builtins.isType(typeAt(node), 'ArrayIterator'))
			resolved.cursor = name === 'keys' ? 'i32' : arrayElement(prop.expression);

		if (owned && name === 'next' && builtins.isType(typeAt(prop.expression), 'ArrayIterator'))
			resolved.value = projectedMember(prop.expression, 'cursor');
		// Thread.spawn transfers the worker's exact result without changing
		// numeric widths. Only follow the canonical methods and immutable aliases.
		if (prop && name === 'spawn' && types.intrinsic(callee, 'thread-spawn') && !node.typeArguments &&
			args[0] && !args[0].type && (ts.isArrowFunction(args[0]) || ts.isFunctionExpression(args[0])) &&
			!args[0].asteriskToken && !contextOf(node)) {
			const worker = args[0], payload = checker.getTypeArguments(typeAt(node))[0];
			if (payload === checker.getNumberType()) resolved.worker = { width: isAsync(worker) ? returns(worker) : contexts.get(worker) ?? 'f64' };
			else if (payload?.symbol?.flags & ts.SymbolFlags.ObjectLiteral) {
				const arms = numericReturns(worker.body);
				if (arms.length === 1 && ts.isObjectLiteralExpression(arms[0]) &&
					arms[0].properties.every(item => (ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item)) &&
						!ts.isComputedPropertyName(item.name))) {
					const fields = new Map();
					for (const member of arms[0].properties) {
						if (checker.getTypeOfPropertyOfType(payload, member.name.text) !== checker.getNumberType()) continue;
						const kind = ts.isShorthandPropertyAssignment(member)
							? binding(checker.getShorthandAssignmentValueSymbol(member)?.valueDeclaration) : expression(member.initializer);
						if (kind) fields.set(member.name.text, kind);
					}
					if (fields.size) resolved.worker = { fields };
				}
			}
		}
		if (prop && name === 'join' && types.intrinsic(callee, 'thread-join')) {
			const worker = projectedMember(prop.expression, 'worker');
			if (worker?.width) resolved.awaited = worker.width;
			if (worker?.fields) resolved.settledFields = worker.fields;
		}
		if (promiseMethod) {
			// The i32 | f32 of load().catch((): f32 => 0.5) reaches the next handler or await as it is.
			const passes = rejects && !js(node) && isSplit(checker.getPromisedTypeOfPromise(typeAt(prop.expression)) ?? typeAt(prop.expression));
			// A second handler can introduce a different fulfillment type.
			// Never project only one arm through such a merge.
			if (fulfilled && args.length === 1 && !node.typeArguments &&
				holdsPlain(checker.getPromisedTypeOfPromise(typeAt(node)) ?? typeAt(node))) {
				// The 5 of a written Promise<0.5 | 5> is stored like its 0.5.
				const place = !js(node) && contextOf(node), held = place && checker.getPromisedTypeOfPromise(checker.getNonNullableType(place));
				const slot = held && !annotated(held) ? literalKind(held) : undefined;
				const passed = js(node) && js(handler) && !jsdocType(handler) ? returnedPlace(node) : undefined;
				if (passed) {
					contexts.set(handler, passed);
					results.delete(handler);
				}
				resolved.awaited = slot && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) ? settledHandlers(node, [handler], slot) : returns(handler);
			}
			// A function with a name delivers the type of its results as well.
			const written = js(node) && args.length === 1 && typeAt(args[0]).getCallSignatures()[0]?.declaration;
			const named = !fulfilled && args.length === 1 && !node.typeArguments && (functionOf(args[0]) ?? (written?.body && js(written) ? written : undefined));
			if (named && (js(node) || !named.type) && !named.typeParameters && holdsPlain(checker.getPromisedTypeOfPromise(typeAt(node)) ?? typeAt(node))) {
				const own = js(named) ? scriptResult(named) : returns(named), passed = name === 'catch' ? fitting(named, awaited(prop.expression)) : js(node) ? returnedPlace(node) : undefined;
				// ready.then(level) and load().catch(level) of a typed module store the f64 of a script function like the 1 | 5 that TypeScript shows.
				const held = js(named) && !js(node) && own === 'f64' && (checker.getPromisedTypeOfPromise(typeAt(node)) ?? typeAt(node));
				const kind = js(named) && own === 'f64' ? passed ?? (held && !annotated(held) && !enumWidth(held) ? shownKind(held) : undefined) ?? own : own;
				if (kind !== own) settledSlots = { inputs: [], output: kind };
				if (name === 'then' || kind === passed || !passed && js(named) && !holdsPlain(checker.getPromisedTypeOfPromise(typeAt(prop.expression)))) resolved.awaited = kind;
			}
			const handlers = args.slice(0, 2).map(unwrap).filter(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
			if (!passes && !node.typeArguments && handlers.length && handlers.length === args.length - (rejects && name === 'then' ? 1 : 0) && (rejects || args.length === 2) && holdsPlain(checker.getPromisedTypeOfPromise(typeAt(node)) ?? typeAt(node)))
			{
				resolved.awaited = settledHandlers(node, handlers, rejects ? awaited(prop.expression) : undefined, decl);
				// TypeScript shows the f32 of () => NaN as the result of the call.
				const shown = resolved.awaited === 'f64' ? checker.getTypeArgumentsForResolvedSignature(signature) : undefined;
				const exact = shown?.map(type => (type.isUnion() ? type.types : [type]).some(part => types.nativeKind(part) === 'f32') ? 'f64' : undefined);
				if (exact?.some(Boolean)) exactCalls.set(node, exact);
			}
			// The other handler can have a name, or its type can be all that is known.
			const outer = js(node) || node.typeArguments ? [] : args.slice(0, 2).filter(arg => !handlers.includes(unwrap(arg)) && typeAt(arg).getCallSignatures().length);
			if (!passes && outer.length && (rejects || args.length === 2) && holdsPlain(checker.getPromisedTypeOfPromise(typeAt(node)) ?? typeAt(node))) {
				const kindOf = arg => {
					const own = functionOf(arg);
					if (own) return js(own) ? settledSlots?.output ?? scriptResult(own) : returns(own);
					const result = typeAt(arg).getCallSignatures()[0].getReturnType();
					return promisedKind(result) ?? annotated(checker.getPromisedTypeOfPromise(result) ? undefined : result);
				};
				const known = [...rejects ? [awaited(prop.expression)] : [], ...outer.map(kindOf)].filter(Boolean);
				const joined = new Set(known).size > 1 && scriptKind(node, [checker.getPromisedTypeOfPromise(typeAt(node)) ?? typeAt(node)]);
				if (joined) resolved.awaited = joined;
				else if (new Set(known).size > 1) isUnused(node) || report(node, 98019, `One result of this Promise is '${known[0]}' and another one is '${known.find(item => item !== known[0])}'. Give the callbacks one result type, for example (): ${known[0]} => ...`);
				else if (known.length) resolved.awaited = handlers.length ? settledHandlers(node, handlers, known[0]) ?? (outer.some(arg => js(functionOf(arg) ?? node)) ? known[0] : undefined) : known.length === outer.length + (rejects && holdsPlain(checker.getPromisedTypeOfPromise(typeAt(prop.expression)) ?? typeAt(prop.expression)) ? 1 : 0) ? known[0] : undefined;
			}
			if (name === 'finally' || (!args.length && (name === 'then' || name === 'catch')))
				resolved.awaited = awaited(prop.expression);
			else declareResult(node, decl, args, resolved.awaited);
		}
		// TypeScript shows 1 | 2 or number for the literals that an async
		// function returns. The await delivers what the function stores.
		if (decl?.body && !decl.type && !js(decl)) resolved.awaited ??= isAsync(decl) ? returns(decl) :
			promised(typeAt(node)).length ? forwards(decl) : undefined;
		// Promise.race() and Promise.any() show Promise<i32>, but keep Awaited<T[number]> as their type.
		else if (decl && !decl.body && prop && ['race', 'any'].includes(name) && builtins?.isType(typeAt(node), 'Promise'))
			resolved.awaited = types.nativeKind(checker.getTypeArguments(typeAt(node))[0]) ?? firstSettled(args[0]);
		if (resolved.state) resolved.value = resolved.state;
		if (resolved.awaited || resolved.value || resolved.cursor || resolved.worker || resolved.settledFields) projected.set(node, resolved);
		if (inline && name === 'map' && !node.typeArguments && indexType(typeAt(node)) && holdsPlain(indexType(typeAt(node)))) {
			// Readers of @returns {(0 | 1)[]} expect the storage of those constants.
			const written = js(node) && js(arrayCallback) ? literalKind(indexType(typeAt(node))) : undefined;
			if (written) contexts.set(arrayCallback, written);
			const element = deliveredKind(arrayCallback, indexType(typeAt(node)));
			if (element) arrayKinds.set(node, element);
			if (element && element !== 'f64' && !js(node) && parts(indexType(typeAt(node))).every(part => part.flags & ts.TypeFlags.Number || part.flags & ts.TypeFlags.NumberLiteral && !(part.flags & ts.TypeFlags.EnumLiteral)))
				widenedMaps.set(node, { declaration: decl, argumentsText: element });
			// The 0 | 1 of l.map(x => x > 10 ? 1.0 : 0.0) says i32, and the list stores f32.
			const named = widenedMaps.has(node) && literalKind(indexType(typeAt(node)));
			if (named && named !== element) misnamedMaps.add(node);
		}
		// l.map(mode) stores what a script function with a name returns, as the 0 | 1 of its @returns.
		const listed = !inline && name === 'map' && ordinaryCallback && !node.typeArguments && args[0] && (functionOf(args[0]) ?? heldCallback(args[0])), mapped = listed && indexType(typeAt(node));
		const isScripted = listed && js(listed) && !js(node) && !listed.typeParameters && !annotated(mapped) && !enumWidth(mapped) && scriptResult(listed) === 'f64' && !!shownKind(mapped);
		if (listed && js(listed) && (isScripted || js(node)) && holdsPlain(mapped)) arrayKinds.set(node, (js(node) ? readKind(mapped, node) : shownKind(mapped)) ?? returns(listed));
		// TS widens an inferred array to number[]. Preserve the storage
		// type on all callback edges, including a named function's input.
		// Only an unseeded reducer uses the element as its accumulator.
		const items = ordinaryCallback && prop && indexType(typeAt(prop.expression));
		const width = !ordinaryCallback || !prop ? undefined : slotted ? slotted.width :
			items?.flags === ts.TypeFlags.Number || js(node) && items && !annotated(items) && literalKind(items) ? arrayElement(prop.expression) : undefined;
		const reduction = ordinaryCallback && name === 'reduce'
			? (args.length === 1 ? width : resolved.destinations.get(args[1])) : undefined;
		// JavaScript folds from the first element, and maps an integer view, in
		// binary64. The fold widens that element and the view wraps each result.
		const folds = js(node) && owned && prop && name === 'reduce' && args.length === 1;
		const scripted = folds || js(node) && owned && prop && name === 'map' && modular(node, prop.expression)
			? arrayElement(prop.expression) : undefined;
		if (scripted && scripted !== 'f64') scriptCalls.set(node, scripted);
		// l.reduce(..., null as f64 | null) keeps its number in the type that the start value names.
		const seeded = !ordinaryCallback || reduction || js(node) || name !== 'reduce' || args.length !== 2 || !holdsPlain(typeAt(node)) ? undefined : expression(args[1]);
		const slots = scripted ? { inputs: folds ? ['f64', scripted] : [scripted], output: 'f64' } : width || reduction ? {
			inputs: name === 'reduce' ? [reduction, width] : [width],
			output: name === 'map' ? arrayKinds.get(node) : reduction,
		} : listed && js(listed) && arrayKinds.get(node) ? { inputs: [], output: arrayKinds.get(node) } : settledSlots;
		// A script function that names a number takes the i32 of a Set, Map or Promise of 1 | 5 as an f64.
		const given = js(node) && owned && !slots && prop && args[0] && (promiseMethod && name === 'then' || ['Set', 'ReadonlySet', 'Map', 'ReadonlyMap'].includes(holder) && name === 'forEach') &&
			checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(signature.parameters[0], node)).getCallSignatures()[0];
		if (given) {
			const held = promiseMethod ? awaited(prop.expression) : undefined;
			settledSlots = { inputs: given.parameters.map(p => { const type = checker.getTypeOfSymbolAtLocation(p, node), shown = shownKind(type); return annotated(type) ?? (shown && (held ?? scriptLiteral(type) ?? 'f64')); }) };
		}
		if (width && name === 'filter') arrayKinds.set(node, width);
		if (['filter', 'find', 'findLast'].includes(name) && prop && ['Array', 'ReadonlyArray'].includes(holder)) {
			const element = indexType(typeAt(prop.expression)), kind = slotted?.width ?? literalKind(element) ?? annotated(element);
			if (kind) declareSelected(node, decl, signature, element, kind);
		}
		// slice() returns T[] and at() returns T | undefined, the slots themselves.
		const item = slotted && decl.type && checker.getTypeAtLocation(decl.parent.typeParameters[0]), result = item && checker.getTypeFromTypeNode(decl.type);
		const picks = item && (result.isUnion() ? result.types : [result]).includes(item);
		if (item && checker.isArrayType(result) && typeArguments(result)[0] === item && (slotted.width || slotted.mixed)) arrayKinds.set(node, slotted.width);
		if (resolved.copy) {
			const { from, to, clamped } = resolved.copy, source = ts.skipParentheses(args[0]);
			// JavaScript converts each copied number modulo the integer width.
			const wraps = js(node) && isFloat(from) && !isFloat(to) && !clamped && { modular: true };
			conversions.set(args[0], { ...resolved.copy, ...wraps });
			if (ts.isArrayLiteralExpression(source)) {
				arrayKinds.set(source, resolved.copy.to);
				for (const element of source.elements) {
					if (ts.isOmittedExpression(element) || ts.isSpreadElement(element)) continue;
					if (resolved.copy.clamped) clamp(element);
					else convert(element, to, js(node) && !isFloat(to) ? { modular: true } : undefined);
				}
			}
		}
		const params = signature.getParameters();
		const search = owned && ['indexOf', 'lastIndexOf', 'includes'].includes(name);
		// The TypeScript rest signature for an inferred integer list is
		// number[]. A push must use the width of the existing elements or
		// later reads through aliases and live cursors will see mixed tags.
		const itemWidth = holder === 'Array' && prop && ['push','unshift','splice','fill'].includes(name) &&
			checker.isArrayType(typeAt(prop.expression)) && isPlainNumber(indexType(typeAt(prop.expression)))
			? arrayElement(prop.expression) : holder === 'Array' && prop && ['push', 'unshift'].includes(name) ? growing(prop.expression) : undefined;
		for (const [i, arg] of args.entries()) {
			if (indirect && (i > 0 || indirect.receiverType)) continue;
			const j = Math.min(argumentPosition(args, i, checker), params.length - 1), p = params[j];
			if (!p) continue;
			if (i === 0 && (conversions.get(arg)?.mode === 'copy' || copied)) continue;
			if (owned && (i === 0 && name === 'fill' && decl.parent?.name?.text === 'Uint8ClampedArray' ||
				name === 'of' && decl.parent?.name?.text === 'Uint8ClampedArrayConstructor')) {
				clamp(arg);
				continue;
			}
			if (search && i === 0) {
				const element = arrayElement(prop.expression), value = constant(arg);
				// The search compares like ===, so a literal takes the same type here. The 0.1 of [i32, f64] needs all its digits.
				const list = value && !element && !js(arg) && checker.getNonNullableType(typeAt(prop.expression));
				const width = element ?? (list && (checker.isTupleType(list) && slotWidths(prop.expression, list).find(item => item === 'f64') || literalKind(indexType(list)) === 'f64' && 'f64'));
				if (width && value) record(arg, constantType(value, width, { pointer, op: '===' }));
				if (element === 'f32' && isStoredDecimal(arg)) convert(arg, element, absentToo(arg));
				else if (element) conversions.set(arg, { to: element, mode: 'search' });
				else searches.add(arg);
				continue;
			}
			// TypeScript omits the explicit receiver from getParameters().
			const first = decl?.parameters?.[0]?.name;
			const formal = decl?.parameters?.[j + (first && ts.isIdentifier(first) && first.text === 'this' ? 1 : 0)];
			// At the x of half(x) inside of half() itself, TypeScript would show the type of x after a test.
			let type = resolved.storage.get(arg) ?? checker.getTypeOfSymbol(p);
			// Each argument of (...v: [i32, f64]) has a type of its own.
			const single = formal?.dotDotDotToken && !ts.isSpreadElement(arg) && checker.isTupleType(type) && typeArguments(type)[argumentPosition(args, i, checker) - params.length + 1];
			if (formal?.dotDotDotToken) type = single || (indexType(type) ?? type);
			const dateValue = i === 0 && ts.isNewExpression(node) && owned && decl.parent?.name?.text === 'DateConstructor'
				&& (numeric(typeAt(arg)) || types.nativeKind(typeAt(arg)));
			const store = name === 'fill' ? i === 0 : name !== 'splice' || i >= 2;
			// JavaScript reduces stored bytes and character codes modulo.
			const wraps = js(arg) && owned && prop && (name === 'fill' ? i === 0 && modular(arg, prop.expression)
				: name === 'of' ? byteView.test(typeAt(node).symbol?.name) && { modular: true }
				: name.startsWith('set') ? i === 1 && modular(arg, prop.expression)
					: name === 'fromCharCode' ? { modular: true } : undefined) || undefined;
			let to = dateValue ? 'f64' : (store && itemWidth || resolved.destinations.get(arg)) ?? annotated(type);
			const isNamed = !!formal?.type && !namesParameter(formal.type, decl);
			// The resolve(b ? 1 : 2) of a script settles a Promise<1 | 2>, which delivers an i32 like that of an async function.
			// The 5 of values.add(5) takes the type of a Set<1 | 5> in the same way.
			const settles = js(arg) && owned && holdsPlain(typeAt(arg)) && (prop && isCollection(typeAt(prop.expression)) ||
				decl.parent.name?.text === 'PromiseConstructor' && name === 'resolve' || ts.findAncestor(decl, ts.isInterfaceDeclaration)?.name.text === 'PromiseResolver');
			if (settles && !annotated(type)) to = scriptLiteral(type) ?? to;
			if (!to && (js(arg) ? isNamed && !js(formal) && !owned && holdsPlain(typeAt(arg)) : owned || isNamed)) {
				const kind = literalKind(type), from = expression(arg);
				if (kind && kind !== from && (from || !js(arg))) to = kind;
			} else if (!to && !js(arg) && formal && !formal.type && !formal.initializer && !formal.dotDotDotToken && ts.isIdentifier(formal.name)) to = binding(formal);
			// The T of a script function is a plain number for id(0.5), so it holds and returns an f64.
			const note = !to && !js(arg) && formal && js(formal) && !formal.dotDotDotToken && jsdocType(formal), noted = note && checker.getTypeFromTypeNode(note);
			if (noted && !annotated(typeAt(arg)) && checker.isTypeAssignableTo(checker.getNonNullableType(typeAt(arg)), checker.getNumberType()) && (noted.isUnion() ? noted.types : [noted]).some(isParam)) to = listedParameter(decl, noted) && literalKind(type) || 'f64';
			// The 7 of values.has(7) has a type of its own in a Set that holds an i32 and an f32.
			if (!to && prop && !js(arg) && isSplit(type) && constant(arg)) {
				const own = constantType(constant(arg));
				if (parts(type).some(part => types.nativeKind(part) === own)) to = own;
			}
			// Text shows the number that is there, like a template. The v of A | B needs no single type for it.
			const shown = owned && !js(arg) && i === 0 && (prop ? name === 'stringify' : builtins?.isGlobal(callee, 'String'));
			if (to && shown && holdsNumber(typeAt(arg)) && !expression(arg)) continue;
			// A JavaScript key that the container cannot hold is missing there.
			// To add it stops the program.
			const keyed = js(arg) && owned && prop && i === 0 && ['Map', 'ReadonlyMap', 'Set', 'ReadonlySet'].includes(holder) && to && !isFloat(to)
				? ['get', 'has', 'delete'].includes(name) ? { key: true } : ['set', 'add'].includes(name) && { exact: true } : undefined;
			if (to && formal?.dotDotDotToken && ts.isSpreadElement(arg)) {
				const from = arrayElement(arg.expression);
				if (from) copyElements(arg, arg.expression, from, to);
			} else if (to && ts.isSpreadElement(arg) && !expression(arg)) {
				// The sound check compares each slot of f(...[2, 0.5] as const) with its own parameter.
			} else if (formal?.initializer && !formal.type) {
				convertDefault(formal, arg);
				if (!js(arg)) takeSlots(arg, typeAt(formal), formal);
			} else if (to) convert(arg, to, keyed || wraps);
			else {
				const immediate = i === 0 && owned && prop &&
					['map','filter','reduce','forEach','some','every','find','findIndex'].includes(name) &&
					!!(arrayElement(prop.expression) || slots?.output) || i === 0 && !!settledSlots;
				const clampedMap = immediate && name === 'map' && decl.parent?.name?.text === 'Uint8ClampedArray';
				matchStorage(arg, type, true, immediate, clampedMap, immediate ? slots ?? settledSlots : undefined);
			}
		}
		if (indirect?.result) return indirect.result;
		if (name === 'pop' || name === 'shift') {
			const removed = removedIntegerWidth(node);
			if (removed) return removed;
		}
		if (picks && slotted.width) return slotted.width;
		if (folds && scripted) return 'f64';
		if (resolved.kind) return resolved.kind;
		if (reduction ?? seeded) return reduction ?? seeded;
		if (inline && name === 'reduce' && args.length === 1 && contexts.has(arrayCallback))
			return contexts.get(arrayCallback);
		// job.next() can reach () => 3, which already has a written i32, and () => 4, for which TypeScript shows only number.
		if (reached.length > 1 && !js(node) && signature.getReturnType() === checker.getNumberType()) {
			const [kind, ...others] = reached.map(({ own: { declaration }, own }) => declaration?.body && !declaration.type && !js(declaration) ? returns(declaration) : annotated(own.getReturnType()));
			if (kind && others.every(item => item === kind)) return kind;
			if (kind && others.every(Boolean) && !isUnused(node)) return report(node, 98020, 'The functions that this call can reach have different numeric types. Give them the same signature.');
		}
		// get() { return this.item; } of a Box<T> returns the exact type of its instance.
		if (decl?.body && !decl.type && !js(decl)) return returns(decl) ?? (isParameter(present(resultTemplate(checker, decl))) ?
			(decl.typeParameters ? undefined : annotated(checker.getNonNullableType(signature.getReturnType()))) ?? shownKind(signature.getReturnType()) : undefined);
		if (decl && js(decl)) return returns(decl) ?? (listedParameter(decl, resultTemplate(checker, decl)) ? readKind(signature.getReturnType(), node) : undefined) ?? scriptWidth(signature.getReturnType());
		// A method or callback without a body, and the value of a Map<string, 0.5 | 5>.
		const written = decl?.body || decl?.type && (!owned || name === 'get' && prop && isMap(checker.getNonNullableType(typeAt(prop.expression))) && hasWrittenType(prop.expression));
		return annotated(signature.getReturnType()) ?? (written && !namesParameter(decl.type, decl) ? literalKind(signature.getReturnType()) : undefined) ??
			(js(node) || prop && (mixesElements(checker.getNonNullableType(typeAt(prop.expression))) || slotNumbers(prop.expression)?.mixed || holdsSlots(prop.expression)) ? undefined :
				foundElement(node) ?? (prop && indexType(checker.getNonNullableType(typeAt(prop.expression))) ? undefined : shownKind(signature.getReturnType())));
	}
	// Whether a script function takes the T of its result from a list or record, which stores the 1 | 3 as an i32.
	function listedParameter(decl, type) {
		const own = type && (type.isUnion() ? type.types : [type]).find(isParam);
		return !!own && decl.parameters.some(item => {
			const note = jsdocType(item), noted = note && checker.getTypeFromTypeNode(note);
			return noted && !(noted.isUnion() ? noted.types : [noted]).includes(own) && contains(noted, own);
		});
	}
	// Whether the source names the type of a Map. Entries alone can hold
	// different numbers, such as new Map(pair.entries()) of an [i32, f64].
	function hasWrittenType(node) {
		node = unwrap(node);
		if (ts.isNonNullExpression(node)) return hasWrittenType(node.expression);
		if (ts.isNewExpression(node)) return !!node.typeArguments?.length || !!writtenCollection(node, 'Map', signatureTools);
		const decl = ts.isCallExpression(node) ? checker.getResolvedSignature(node)?.declaration : symbolOf(node)?.valueDeclaration;
		return !!decl?.type || !!decl && (ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl)) && !!decl.initializer && hasWrittenType(decl.initializer);
	}
	// Whether set() or get() of Map<string, int> | Map<string, f64> takes or
	// returns different numbers. TypeScript shows only one of the two results.
	function differs(own, other, args, name) {
		const typeOf = slot => checker.getNonNullableType(checker.getTypeOfSymbol(slot));
		if (resultMismatch(own, other, other.declaration)) return true;
		if (args.some(ts.isSpreadElement)) return own.parameters.some((slot, i) => other.parameters[i] && memberMismatch(slot, other.parameters[i], args[0]));
		return args.some((arg, i) => {
			const slots = [own.parameters[i], other.parameters[i]], callback = unwrap(arg);
			if (!slots.every(Boolean)) return false;
			// A callback reads only the parameters that it declares.
			if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
				const [left, right] = slots.map(slot => typeOf(slot).getCallSignatures()[0]?.parameters ?? []);
				return callback.parameters.some((_, k) => left[k] && right[k] && memberMismatch(left[k], right[k], arg));
			}
			// has(1) finds the same key in a set of int and in one of f64.
			const key = ['has', 'get', 'delete'].includes(name) && constant(arg);
			return !!memberMismatch(...slots, arg) && !(key && slots.every(slot => holdsKey(annotated(typeOf(slot)), key)));
		});
	}
	// Every floating type stores each i16 exactly.
	const holdsKey = (width, key) => !!width && holds(isFloat(width) ? 'i16' : width, key, pointer);
	// The Set<1 | 5> that a JSDoc comment names for a new Set([1, 5]) stores its fixed numbers like one of a typed module.
	function notedPlace(node) {
		const context = contextOf(node), found = context && parts(context).find(type => isCollection(type) && typeArguments(type).some(item => !annotated(item) && scriptLiteral(item)));
		return found && checker.isTypeAssignableTo(typeAt(node), found) ? found : undefined;
	}
	// new Map(entries) and new Set(values) in JavaScript create a container that
	// can store any number, like [...list]. The constructor converts each value.
	// Each slot lists the machine types that its sources store.
	function scriptCopy(node, decl, input) {
		const map = decl?.parent?.name?.text === 'MapConstructor';
		if (!map && decl?.parent?.name?.text !== 'SetConstructor' || !builtins?.isOwnedSource(decl.getSourceFile())) return;
		const context = contextOf(node), declared = context && (context.isUnion() ? context.types : [context]).flatMap(typeArguments);
		if (declared?.some(type => types.nativeKind(checker.getNonNullableType(type)))) return;
		// The slots that one value of an iterable gives to the container.
		const slots = type => !map ? [type] : type && checker.isTupleType(type) ? checker.getTypeArguments(type) : [];
		const entries = list => {
			const source = checker.getNonNullableType(typeAt(list));
			return map && isMap(source) ? typeArguments(source) : slots(isCollection(source) || isProtocol(source) || builtins.isType(source, 'ArrayIterator')
				? typeArguments(source)[0] : indexType(source));
		};
		const list = ts.skipParentheses(input);
		// new Map([...counts, [0.5, 1]]) can take its entries from several sources.
		const sources = map && ts.isArrayLiteralExpression(list) ? list.elements.map(item =>
			ts.isSpreadElement(item) ? entries(item.expression) : slots(checker.getNonNullableType(typeAt(item)))) : [entries(input)];
		const from = Array.from({ length: Math.max(...sources.map(parts => parts.length), 0) }, (_, i) => {
			// new Map([...levels, ['a', level()]]) shows a number for the 1 | 5 of levels.
			const joined = sources.length > 1 && holdsPlain(typeArguments(typeAt(node))[i]);
			const kinds = new Set(sources.map(parts => (parts[i] && (annotated(checker.getNonNullableType(parts[i])) ?? (joined ? literalKind(parts[i]) : undefined))) ?? (map || !holdsPlain(typeArguments(typeAt(node))[i] ?? typeAt(node)) ? undefined : loopWidth(input))));
			kinds.delete('f64');
			kinds.delete(undefined);
			return kinds.size ? [...kinds] : undefined;
		});
		if (!from.some(Boolean)) return;
		// Only a number converts. A container in a slot is stored as it is.
		const shown = typeArguments(typeAt(node)), items = sources.length > 1 ? list.elements : [input];
		sources.forEach((parts, at) => parts.forEach((type, i) => checkShared(items[at], type, shown[i], node)));
		const names = new Map(), texts = typeArguments(typeAt(node)).map((type, i) => {
			if (!from[i]) return projectedArgument(type, new Map(), { checker, annotated, pointer, names });
			// new Set(levels) of a (1 | 5)[] holds an f64 for each number.
			const others = (type.isUnion() ? type.types : [type]).filter(part => !annotated(part) && !(part.flags & ts.TypeFlags.NumberLiteral));
			return ['f64', ...others.map(part => projectedArgument(part, new Map(), { checker, annotated, pointer, names }))]
				.reduce((text, part) => text && part && text + '|' + part);
		});
		if (texts.length !== from.length || !texts.every(Boolean)) {
			report(node, 98019, 'This copy would keep the integer type of its source, which cannot store every JavaScript number. Add the values one by one.');
			return;
		}
		scriptCopies.set(node, from);
		return { declaration: decl, argumentsText: texts.join(','), names };
	}
	function infer(node, destination) {
		if (js(node)) return script(node);
		return source(node, destination);
	}
	// const [x, y] = [1] leaves y undefined in JavaScript, although its type
	// names an element.
	function isAbsent(decl) {
		if (!decl || !ts.isBindingElement(decl) || !ts.isArrayBindingPattern(decl.parent) || decl.dotDotDotToken || decl.initializer) return false;
		const list = checker.getNonNullableType(typeAt(decl.parent));
		return !checker.isTupleType(list) || !(list.target.elementFlags[decl.parent.elements.indexOf(decl)] & ts.ElementFlags.Required);
	}
	// A script reads the 0 | 1 of bits.pop() or pins.get('a') from a container that stores it as an i32.
	function takenKind(node) {
		node = unwrap(node);
		const isRead = ts.isPropertyAccessExpression(node), member = isRead && checker.getPropertyOfType(checker.getNonNullableType(typeAt(node.expression)), node.name.text);
		// The o.g and o[key] of a Record<string, 1 | 3>.
		const entry = (isRead || ts.isElementAccessExpression(node)) && !member && checker.getIndexTypeOfType(checker.getNonNullableType(typeAt(node.expression)), ts.IndexKind.String);
		if (entry) return readKind(entry, node);
		const callee = ts.isCallExpression(node) && unwrap(node.expression), signature = callee && checker.getResolvedSignature(node), decl = isRead ? member?.valueDeclaration : signature?.declaration;
		// Before a test of done, the value of a step belongs to two declarations.
		if (isRead && node.name.text === 'value' && member?.declarations?.length && member.declarations.every(item => ['IteratorYieldResult', 'IteratorReturnResult'].includes(item.parent?.name?.text) && builtins?.isOwnedSource(item.getSourceFile()))) return stepWidth(node.expression);
		if (!decl || js(decl)) return;
		// The v of a Box<1 | 3> from another module.
		if (!builtins?.isOwnedSource(decl.getSourceFile())) return readKind(isRead ? checker.getTypeOfSymbol(member) : signature.getReturnType(), node);
		// The value of Promise.allSettled() is what the Promise delivers.
		if (isRead && node.name.text === 'value' && decl.parent?.name?.text === 'PromiseFulfilledResult') return readKind(checker.getTypeOfSymbol(member), node);
		if (!callee || !ts.isPropertyAccessExpression(callee)) return;
		const owner = decl.parent?.name?.text, isTaken = names => names.includes(callee.name.text);
		if (['Map', 'ReadonlyMap'].includes(owner) && isTaken(['get'])) return readKind(typeArguments(checker.getNonNullableType(typeAt(callee.expression)))[1], node);
		return ['Array', 'ReadonlyArray'].includes(owner) && isTaken(['pop', 'shift', 'at', 'find', 'findLast']) ? arrayElement(callee.expression) : undefined;
	}
	// The number in the value of step = values.next().
	function stepWidth(step) {
		step = unwrap(step);
		if (ts.isCallExpression(step)) {
			const callee = unwrap(step.expression);
			return ts.isPropertyAccessExpression(callee) && callee.name.text === 'next' ? iteratedWidth(callee.expression) : undefined;
		}
		const decl = ts.isIdentifier(step) && symbolOf(step)?.valueDeclaration;
		return decl && ts.isVariableDeclaration(decl) && decl.initializer && !ts.isIdentifier(unwrap(decl.initializer)) ? stepWidth(decl.initializer) : undefined;
	}
	function iteratedWidth(node) {
		node = unwrap(node);
		const decl = ts.isIdentifier(node) && symbolOf(node)?.valueDeclaration;
		return decl && ts.isVariableDeclaration(decl) && decl.initializer && !ts.isIdentifier(unwrap(decl.initializer)) ? iteratedWidth(decl.initializer) : loopWidth(node);
	}
	// The dialect is per file. JavaScript operators work on binary64, so only
	// reads, calls and stores of machine values need the rules of TS source.
	function script(node) {
		if (isCounting(node)) return source(node);
		const width = scriptWidth(typeAt(node));
		if (ts.isParenthesizedExpression(node)) {
			const from = expression(node.expression);
			if (!isScriptRead(node)) {
				// A JSDoc cast names a type. It is not a conversion.
				const type = ts.getJSDocTypeTag(node)?.typeExpression.type;
				const to = type && scriptWidth(checker.getTypeFromTypeNode(type));
				if (from && to && from !== to) report(node, 98024, 'Use an explicit conversion to change a numeric type.');
				return from;
			}
			// An object can share the union. Its narrowed read converts.
			if (!from || width && width !== 'f64') return from;
			if (from !== 'f64') conversions.set(node.expression, { to: 'f64', ...(isAbsent(symbolOf(node.expression)?.valueDeclaration) && { optional: true }) });
			return 'f64';
		}
		if (ts.isNumericLiteral(node)) return 'f64';
		if (ts.isBinaryExpression(node)) {
			const op = ts.tokenToString(node.operatorToken.kind);
			if (op?.endsWith('=') && !relations.has(op)) return binary(node) ?? (pattern(node.left) ? undefined : width);
			return width;
		}
		if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
			if (node.operator !== ts.SyntaxKind.PlusPlusToken && node.operator !== ts.SyntaxKind.MinusMinusToken) return width;
			return scriptUpdate(node, expression(node.operand), node.operand);
		}
		if (ts.isConditionalExpression(node)) return width;
		// These constants are binary32 values in TS source.
		if (width === 'f32' && constant(node)) return 'f64';
		return source(node) ?? takenKind(node) ?? width;
	}
	function source(node, destination) {
		if (ts.isPropertyAccessExpression(node) || ts.isIdentifier(node)) {
			const member = symbolOf(node)?.valueDeclaration;
			// Like every constant, a member takes the type of its destination.
			if (member && ts.isEnumMember(member)) return destination && constant(node) ? destination : enumKind(member.parent);
		}
		const c = constant(node);
		if (c) return destination ?? (c.family === 'floating' && isFixedPlace(node) ? 'f64' : defaultType(c));
		if (ts.isBinaryExpression(node)) return binary(node, destination);
		if (ts.isConditionalExpression(node)) return joined([node.whenTrue, node.whenFalse], destination, '?:');
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) return call(node, destination);
		if (ts.isParenthesizedExpression(node) && isScriptRead(node)) {
			const from = expression(node.expression), type = checker.getNonNullableType(typeAt(node)), to = from && (enumWidth(type) ?? readKind(type, node));
			if (to && from !== to) conversions.set(node.expression, { to });
			return to ?? from;
		}
		if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return expression(node.expression, destination);
		if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) {
			const to = declared(node);
			// 0.5 satisfies f64 gives the literal a place of that type. The type of
			// 4000000000 as const is its value, which is stored as a u32.
			// The 0.19 of 0.19 as 0.07 | 0.19 takes the storage of these numbers.
			if (to && (ts.isSatisfiesExpression(node) || ts.isConstTypeReference(node.type) || !annotated(checker.getTypeFromTypeNode(node.type))) && constant(node.expression)) {
				convert(node.expression, to);
				return to;
			}
			// projectLiteral() gives a number the type of its slot in this way.
			if (to && isSlotNumber(node)) {
				convert(node.expression, to);
				return to;
			}
			const from = expression(node.expression);
			if (from && to && from !== to) report(node, 98024, 'Use an explicit conversion to change a numeric type.');
			// The written type of a new literal has already converted its values.
			if (!to && !(node.projected && ts.isSatisfiesExpression(node.expression))) matchStorage(node.expression, checker.getTypeFromTypeNode(node.type));
			// The null of null as f64 | null holds no number. Later values of its place are f64.
			return from ?? (ts.isConstTypeReference(node.type) || holdsPlain(typeAt(node.expression)) ? undefined : literalKind(checker.getTypeFromTypeNode(node.type)));
		}
		if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
			const op = ts.tokenToString(node.operator);
			if (op === '++' || op === '--') {
				const to = updatedWidth(node.operand);
				if (to) conversions.set(node, { to, from: resultType(op[0], to, 'i32', pointer), writeBack: true,
					...(clampedStore(node.operand) && { mode: 'clamp' }) });
				return to;
			}
			if (op === '+' || op === '-' || op === '~') return compute(node, op, node.operand, undefined, destination);
		}
		if (ts.isElementAccessExpression(node)) {
			const base = unwrap(node.expression), index = unwrap(node.argumentExpression);
			if (isLengthRead(node)) {
				if (!js(node)) convert(node.argumentExpression, 'i32', { mode: 'index' });
				return lengthRead(node);
			}
			const field = namedSlot(node, base, index);
			if (field) return field;
			const width = dictionaryWidth(node);
			if (width) return width;
			const element = arrayElement(node.expression);
			if (!element && !js(node) && mixesElements(checker.getNonNullableType(typeAt(node.expression)))) return;
			if (element) {
				if (!js(node)) convert(node.argumentExpression, 'i32', { mode: 'index' });
				// A fractional index names no element of a JavaScript view.
				else if (!checker.isArrayType(checker.getNonNullableType(typeAt(node.expression))))
					convert(node.argumentExpression, 'i32', { exact: true });
				return element;
			}
		}
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			if (ts.isPropertyAccessExpression(node)) {
				const field = assignedMember(node.expression, node.name.text, node) ?? dictionaryWidth(node);
				if (field) return field;
			}
			if (ts.isPropertyAccessExpression(node) && node.name.text === 'value') {
				// Mutable aliases and parameters cannot borrow a previous
				// projection. Their narrowed brand is still direct evidence.
				const kind = projectedMember(node.expression, 'value') ??
					types.nativeKind(checker.getNonNullableType(typeAt(node)));
				if (kind) return kind;
			}
			// A read of an accessor pair has the type of its getter, whichever
			// of the two comes first.
			const symbol = symbolOf(node), decl = symbol?.declarations?.find(ts.isGetAccessorDeclaration) ?? symbol?.valueDeclaration;
			if (symbol && (!decl || isGenericField(decl) || isShared(symbol, node)) && ts.isPropertyAccessExpression(node)) {
				const width = derivedMember(node.expression, node.name.text, node, symbol);
				if (width || isShared(symbol, node)) return width;
			}
			if (decl && (!ts.isFunctionLike(decl) || ts.isGetAccessorDeclaration(decl))) {
				// get value() { return this.cur; } returns the T of its class.
				const written = decl.type || !js(decl) && ts.isGetAccessorDeclaration(decl) && isParameter(present(resultTemplate(checker, decl)));
				const kind = binding(decl) ?? (written && (annotated(typeAt(node)) ?? (js(node) || !ts.isPropertyAccessExpression(node) || mixesMember(node.expression, node.name.text) ? undefined : literalKind(checker.getTypeOfSymbol(symbol)))));
				if (kind) return kind;
				// A field or getter of a script class holds the 5 of its 1 | 5 as a plain number.
				if (js(decl) && !js(node) && !enumWidth(typeAt(node)) && shownKind(typeAt(node))) return 'f64';
				// A narrow of an actual union (such as JsonValue) can reveal
				// its f64 member. Do not mistake TS widening of an inferred
				// arithmetic expression for a declared binary64 slot.
				if (typeAt(node).flags === ts.TypeFlags.Number && decl.initializer) {
					const original = typeAt(decl.initializer);
					if (original.isUnion() && annotated(original) === 'f64') return 'f64';
				}
			}
		}
		if (ts.isAwaitExpression(node)) {
			const input = typeAt(node.expression);
			if (numeric(input) || types.nativeKind(input) || !js(node) && !promised(input).length && holdsPlain(input)) return expression(node.expression);
			const kind = awaited(node.expression) ?? annotated(typeAt(node));
			if (kind) return kind;
		}
		const type = typeAt(node);
		// The v of { v: u8 } | { v: 1 | 3 } holds a u8 or an i32. TypeScript shows u8 | 1 | 3 for a name that copies it.
		if (!js(node) && ts.isIdentifier(node) && type.isUnion() && type.types.some(part => types.nativeKind(part)) &&
			type.types.some(part => part.flags & ts.TypeFlags.NumberLiteral && !(part.flags & ts.TypeFlags.EnumLiteral))) return;
		return types.nativeKind(ts.isOptionalChain(node) ? checker.getNonNullableType(type) : type) ?? (js(node) ? undefined : literalValue(node, type));
	}
	// Without other evidence, the literals of 3 | undefined name the storage.
	// A test such as x === 3 also shows a literal, so ask the declaration too.
	// list.find(x => x === 3) shows 3, but every place that takes the result holds an element of the list.
	function foundElement(node) {
		return traced(node, call => {
			const prop = ts.isPropertyAccessExpression(call.expression) && call.expression, items = prop && checker.getNonNullableType(typeAt(prop.expression));
			const element = items && checker.isArrayType(items) && (['at', 'find', 'pop', 'shift'].includes(prop.name.text) || checker.getResolvedSignature(call)?.declaration?.typeParameters) && typeArguments(items)[0];
			return element && holdsNumber(element) && holdsNumber(typeAt(call)) ? literalKind(element) : undefined;
		});
	}
	// new Map(pair.entries()) of [5, 0.5] as const holds an int and an f32.
	// TypeScript shows Map<int, 5 | 0.5>, which is one type if it is written.
	function holdsSlots(node) {
		return traced(node, made => {
			if (ts.isNewExpression(made)) return !made.typeArguments?.length && made.arguments?.length === 1 && holdsSlots(made.arguments[0]);
			const list = ts.isPropertyAccessExpression(made.expression) && made.expression.name.text === 'entries' && made.expression.expression;
			return list && (slotNumbers(list)?.mixed || holdsSlots(list));
		});
	}
	function mixesSlots(node, target) {
		target = solved && !js(node) && checker.getNonNullableType(target);
		const mixed = target && isMap(target) && literalKind(typeArguments(target)[1]) && holdsSlots(node);
		if (mixed) report(node, 98019, mixedSlots);
		return mixed;
	}
	// The first answer of `made` for a call without a body or a constructor
	// that can deliver this value. Written types end the search.
	function traced(node, made, seen = new Set()) {
		node = unwrap(node);
		if (!node || seen.has(node)) return;
		seen.add(node);
		const list = items => { for (const item of items) { const found = traced(item, made, seen); if (found) return found; } };
		if (ts.isNonNullExpression(node)) return traced(node.expression, made, seen);
		if (ts.isConditionalExpression(node)) return list([node.whenTrue, node.whenFalse]);
		if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) return list([node.left, node.right]);
		if (ts.isCallExpression(node)) {
			const target = checker.getResolvedSignature(node)?.declaration;
			if (target?.body) return target.type || js(target) || isAsync(target) ? undefined : ts.isBlock(target.body) ? list(returnedValues(target)) : traced(target.body, made, seen);
			return made(node);
		}
		if (ts.isNewExpression(node)) return made(node);
		const place = (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && symbolOf(node)?.valueDeclaration;
		return place && !place.type && !js(place) && place.initializer && (ts.isVariableDeclaration(place) || ts.isPropertyAssignment(place) || ts.isPropertyDeclaration(place)) ? traced(place.initializer, made, seen) : undefined;
	}
	function returnedValues(owner) {
		const values = [], visit = at => { if (ts.isFunctionLike(at)) return; if (ts.isReturnStatement(at) && at.expression) values.push(at.expression); ts.forEachChild(at, visit); };
		ts.forEachChild(owner.body, visit);
		return values;
	}
	function literalValue(node, type) {
		const found = foundElement(node);
		if (found) return found;
		const symbol = symbolOf(unwrap(node)), numbers = [], call = unwrap(node);
		// list.find(x => x === 3) shows 3, but the element keeps the width of the list.
		const slot = symbol?.valueDeclaration, made = slot && ts.isVariableDeclaration(slot) && !slot.type && slot.initializer && !validator.assignments.get(symbol)?.length ? unwrap(slot.initializer) : call;
		// const { speed } = motor reads the declared 0.5 | 5 | 'auto' of the field.
		if (slot && ts.isBindingElement(slot) && ts.isObjectBindingPattern(slot.parent) && !slot.initializer && !slot.dotDotDotToken) {
			const key = patternKey(slot.propertyName ?? slot.name), field = key !== undefined && checker.getPropertyOfType(checker.getNonNullableType(typeAt(slot.parent)), key);
			if (field?.valueDeclaration?.type && !ts.isFunctionLike(field.valueDeclaration) && !mixesMember(slot.parent, key)) return literalKind(checker.getTypeOfSymbol(field));
		}
		const called = ts.isCallExpression(made) && checker.getResolvedSignature(made)?.declaration;
		if (called && !called.body && (called.typeParameters || !called.type)) {
			const list = ts.isPropertyAccessExpression(made.expression) && checker.getNonNullableType(typeAt(made.expression.expression)), element = list && checker.isArrayType(list) && typeArguments(list)[0];
			return element && made !== node && holdsNumber(element) ? literalKind(element) : undefined;
		}
		for (const shown of [type, symbol && checker.getTypeOfSymbol(symbol)]) {
			if (!shown) continue;
			const present = checker.getNonNullableType(shown);
			const all = present.isUnion() ? present.types : [present];
			// The f32 | 2 of an n ?? 2 has the type of n, not that of the 2.
			if (isSplit(present) || all.some(part => types.nativeKind(part) && !(part.flags & ts.TypeFlags.EnumLike))) return;
			numbers.splice(0, numbers.length, ...all.filter(numeric));
			if (!numbers.length || !numbers.every(part => part.flags & ts.TypeFlags.NumberLiteral)) return;
		}
		// Without a declared place 3 is stored as an int and 0.5 as an f32.
		const kind = joinedLiterals(numbers);
		return numbers.every(part => joinedLiterals([part]) === kind) ? kind : undefined;
	}
	function expression(node, destination) {
		if (!node || inProgress.has(node)) return;
		if (kinds.has(node)) return kinds.get(node);
		inProgress.add(node);
		try { return record(node, guarded(node, () => infer(node, destination))); }
		finally { inProgress.delete(node); }
	}
	// A TypeScript number inferred for an initializer or function result
	// is not necessarily f64. Compare these slots using the widths the
	// expression checker assigned, including when TS types are identical.
	function memberMismatch(left, right, at, seen) {
		const type = symbol => checker.getTypeOfSymbolAtLocation(symbol, at);
		function slot(symbol, actual) {
			const decl = symbol?.valueDeclaration;
			const width = inferredMember(symbol);
			if (width) return width;
			if (decl && !decl.type && !js(decl) && (ts.isPropertyDeclaration(decl) ||
				ts.isParameter(decl) && decl.initializer || ts.isGetAccessorDeclaration(decl)))
				return binding(decl) ?? annotated(actual);
			// The v of { v: 5 } is an i32, and the v of { v: 0.5 | 5 } an f32.
			return annotated(actual) ?? (decl?.type && !js(decl) && !ts.isFunctionLike(decl) && !(js(at) && builtins?.isOwnedSource(decl.getSourceFile())) ? literalKind(actual) : undefined);
		}
		const a = type(left), b = type(right);
		const x = slot(left, a), y = slot(right, b);
		if ((y || holdsScalars(b)) && isScriptFixed(left, a) || (x || holdsScalars(a)) && isScriptFixed(right, b)) return;
		if (x && y) return x === y ? undefined : 98019;
		return mismatch(a, b, at, seen);
	}
	// Each reader converts the fixed numbers of a script.
	function isScriptFixed(symbol, type) {
		const decl = symbol?.valueDeclaration, numbers = decl && js(decl) && isSharing() ? numbersOf(type) : [];
		return numbers.length > 0 && numbers.every(part => part.flags & ts.TypeFlags.NumberLiteral);
	}
	function resultMismatch(left, right, at, seen) {
		const a = left.getReturnType(), b = right.getReturnType();
		const promise = builtins?.isType(a, 'Promise') && builtins.isType(b, 'Promise');
		function slot(signature, type) {
			const decl = signature.declaration;
			if (decl?.body && !decl.type && !js(decl) && (promise || annotated(type) || type.isUnion() && literalKind(type))) {
				const inferred = returns(decl);
				if (inferred) return inferred;
			}
			const own = promise ? checker.getTypeArguments(type)[0] : type;
			// wrap<T>(get: () => T) keeps the f64 of a script function in a slot for its T, which holds an i32.
			const shown = !promise && right.target?.getReturnType();
			if (shown && !(shown.flags & ts.TypeFlags.Union) && isParameter(shown) && decl?.body && js(decl) && !js(at) && shownKind(own) && !enumWidth(own)) return scriptResult(decl);
			return annotated(own) ?? (own.isUnion() && !js(at) ? literalKind(own) : undefined);
		}
		// The new lists of { load() { return [5]; } } already store what their place requires.
		const fn = left.declaration;
		if (fn && ts.isMethodDeclaration(fn) && fn.body && !fn.type && functionPlace(fn) && !isOnlyChecked(fn) &&
			numericReturns(fn.body).every(value => alternatives(value).every(isLiteral))) return;
		// A script can read every storage, so priority(): 1 | 5 of a typed class can stand for its priority(): number.
		if (!js(at) && !js(fn ?? at) && right.declaration && js(right.declaration) && annotated(b) === 'f64' && holdsScalars(b) && holdsOnlyFixed(a) && isSharing()) return;
		const x = slot(left, a), y = slot(right, b);
		if (x && y) return x === y ? undefined : 98020;
		return mismatch(a, b, at, seen);
	}
	// A script and a typed module exchange a function whose parameter holds more numbers than its caller
	// gives, such as (m: f64) => void for (m: 1 | 5) => void. The function converts each number at its entry.
	const widened = new Set();
	function takesOthers(given, p, decl, place) {
		const own = decl?.body && p?.valueDeclaration;
		if (!own || !ts.isParameter(own) || !ts.isIdentifier(own.name) || own.dotDotDotToken || !js(decl) && !(place && js(place)) || !isSharing()) return false;
		const kind = binding(own), type = checker.getTypeOfSymbolAtLocation(p, own);
		// (m: f32) => void can take the f64 of a 0.5 | 5, but not that of a 0.1 | 0.7.
		const isExact = kind === 'f32' && annotated(type) === kind && numbersOf(given).every(part => part.flags & ts.TypeFlags.NumberLiteral && !isDecimal(part));
		const isTaken = kind && holdsScalars(given) && holdsNumber(given) && (isExact || holdsScalars(type) && holdsNumber(type));
		if (isTaken) widened.add(own);
		return isTaken;
	}
	// Conversion changes a value, never an existing piece of shared storage.
	// Compare recursively, memoizing type pairs so recursive records terminate.
	function mismatch(source, target, at, seen = new Map()) {
		if (!source || !target || source === target) return;
		// 1 | 3 is stored as one machine type too, although it shows none.
		const [a, b] = [source, target].map(type => annotated(type) ?? (type.isUnion() && !js(at) ? literalKind(type) : undefined));
		if (a || b) return a && b && a !== b ? 98019 : undefined;
		// Each type of a union needs one type through which it can be read.
		if (source.isUnion() || target.isUnion())
			return objectParts(source).some(part => isUnread(part, target, at, seen)) ? 98019 : undefined;
		if (!(source.flags & ts.TypeFlags.Object) || !(target.flags & ts.TypeFlags.Object)) return;
		if (!seen.has(source)) seen.set(source, new Map());
		const known = seen.get(source);
		if (!known.has(target)) {
			known.set(target, undefined);
			known.set(target, structureMismatch(source, target, at, seen));
		}
		return known.get(target);
	}
	// A script converts each number that it awaits. Its Promise<number> can be the Promise<1 | 5> of a typed module.
	function holdsOnlyFixed(type) {
		const own = numbersOf(type);
		return own.length > 0 && own.every(part => part.flags & ts.TypeFlags.NumberLiteral);
	}
	function awaitsFixed(source, target, at) {
		if (js(at) || !builtins?.isType(source, 'Promise') || !builtins.isType(target, 'Promise') || !isScriptPlace(at) || !isSharing()) return false;
		const type = checker.getPromisedTypeOfPromise(target);
		return annotated(type) === 'f64' && holdsScalars(type) && holdsOnlyFixed(checker.getPromisedTypeOfPromise(source));
	}
	// The value that a typed module gives to a function of a script, also inside of a new list or record.
	function isScriptPlace(node) {
		const { parent } = node;
		if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
			const declaration = node !== parent.expression && checker.getResolvedSignature(parent)?.declaration;
			return !!declaration && js(declaration);
		}
		return (ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isObjectLiteralExpression(parent) || ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent) || ts.isConditionalExpression(parent) || ts.isSpreadElement(parent)) && isScriptPlace(parent);
	}
	function structureMismatch(source, target, at, seen) {
		if (awaitsFixed(source, target, at)) return;
		for (const kind of [ts.SignatureKind.Call, ts.SignatureKind.Construct]) for (const ref of checker.getSignaturesOfType(target, kind)) {
			const own = checker.getSignaturesOfType(source, kind), actual = own.find(sig => sig.parameters.length === ref.parameters.length) ?? own[0];
			if (!actual) continue;
			for (const [i, p] of actual.parameters.entries()) {
				if (!ref.parameters[i]) continue;
				if (memberMismatch(ref.parameters[i], p, at, seen) && !takesOthers(checker.getTypeOfSymbolAtLocation(ref.parameters[i], at), p, actual.declaration, ref.declaration)) return 98020;
			}
			if (resultMismatch(actual, ref, at, seen)) return 98020;
		}
		if (source.target && target.target && source.target === target.target) {
			const args = checker.getTypeArguments(source), expected = checker.getTypeArguments(target);
			for (const [i, type] of expected.entries()) {
				// Box<5> stores an i32, and Box<0.5 | 5> an f32.
				const [own, other] = js(at) ? [] : [args[i], type].map(declaredKind);
				const code = own && other ? own === other ? undefined : 98019 : mismatch(args[i], type, at, seen);
				if (code) return code;
			}
			// A structural alias such as Box<T> = { value: T } can
			// share a TS target without exposing type arguments.
			// Compare its instantiated fields below in that case.
			if (expected.length) return;
		}
		const element = type => indexType(type);
		if (mismatch(element(source), element(target), at, seen)) return 98019;
		for (const field of target.getProperties()) {
			const other = source.getProperty(field.name);
			if (!other || other === field) continue;
			const code = memberMismatch(other, field, at, seen);
			if (code) return code;
		}
	}
	// new Pair(() => 1, 0.5) has one T for both arguments, which holds each of them.
	function decidesAlone(fn) {
		const made = fn.parent, decl = checker.getResolvedSignature(made)?.declaration, parameters = decl?.parameters ?? [];
		const formal = parameters[made.arguments.indexOf(fn)], result = formal && checker.getTypeAtLocation(formal).getCallSignatures()[0]?.getReturnType();
		const names = type => contains(type, result) || type.getCallSignatures().some(call => [call.getReturnType(), ...call.parameters.map(p => checker.getTypeOfSymbolAtLocation(p, made))].some(part => contains(part, result)));
		return !result || !parameters.some(p => p !== formal && names(checker.getTypeAtLocation(p)));
	}
	// The f of @param {(mode: 0 | 1) => void} f in a script can be a function of either language.
	function heldCallback(node) {
		const declaration = node && js(node) && checker.getNonNullableType(typeAt(node)).getCallSignatures()[0]?.declaration;
		return declaration && js(declaration) && !declaration.body ? declaration : undefined;
	}
	function matchStorage(node, target, argument = false, ephemeral = false, clampedMap = false, slots) {
		if (!target || !node) return;
		node = unwrap(node);
		// [count, 1] as const takes its slots from the same place.
		while (ts.isAsExpression(node) && ts.isConstTypeReference(node.type)) node = unwrap(node.expression);
		const arms = alternatives(node);
		// Each new list of a script takes its slots from the place too, as in sum(ready ? [5] : []).
		if (arms.length > 1 && (!js(node) || arms.every(arm => ts.isArrayLiteralExpression(unwrap(arm))))) return arms.forEach(arm => matchStorage(arm, target, argument, ephemeral, clampedMap, slots));
		if (!js(node)) [node] = arms;
		if (numericParameter(target) && (numeric(typeAt(node)) || types.nativeKind(typeAt(node)))) return genericError(node);
		if (mixesSlots(node, target)) return;
		// The n of a 1 | 5 is a plain number in [n], a list of (0.5 | 1 | 5)[]. A test can also leave 5 | 'auto' of 0.5 | 5 | 'auto'.
		const own = !js(node) && typeAt(node), parts = !own ? [] : own.isUnion() ? own.types : [own], isScalar = part => part.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined);
		const fixed = target.isUnion() && !annotated(own) && parts.some(part => part.flags & ts.TypeFlags.NumberLiteral) && parts.every(part => part.flags & ts.TypeFlags.NumberLiteral || isScalar(part)) && literalKind(target);
		if (fixed) return convert(node, fixed);
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
			const callback = (js(node) ? checker.getNonNullableType(target) : target).getCallSignatures()[0];
			if (!callback) return;
			// An inferred callback field can have a widened number signature
			// in TypeScript even though its actual return slot is a machine
			// integer. Preserve the defining implementation's width on writes.
			const decl = callback.declaration;
			const inferred = !slots?.output && !clampedMap && !node.type && decl?.body && !decl.type && !decl.asteriskToken &&
				!ts.getModifiers(decl)?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)
				? returns(decl) : undefined;
			if (inferred && !contexts.has(node)) inferredCallbackResults.set(node, inferred);
			// The list of map(v => typeof v === 'string' ? v : 0.5) shows string | 0.5 and stores that number.
			// The Promise of then() has the type that its handler returns.
			const isListed = !js(node) && isInferred(node) && !(ts.isPropertyAccessExpression(node.parent.expression) && promised(typeAt(node.parent.expression.expression)).length);
			const shown = slots?.output ?? inferred ?? annotated(callback.getReturnType()) ?? (isListed ? literalKind(checker.getPromisedTypeOfPromise(callback.getReturnType()) ?? callback.getReturnType()) : undefined);
			// The object of new Computed(() => on ? 1.0 : 0.0) keeps this function and its f32. A place that names another type decides.
			const own = shown && isListed && !slots?.output && !annotated(callback.getReturnType()) && !contexts.has(node) ? returns(node) : undefined;
			const result = own && (isFloat(own) && !isFloat(shown) || ts.isNewExpression(node.parent) && decidesAlone(node)) ? own : shown;
			const written = node.type ?? jsdocType(node), explicitResult = written && checker.getTypeFromTypeNode(written);
			let differs = explicitResult && ((slots?.output && (annotated(explicitResult) ?? literalKind(explicitResult)) !== result) ||
				mismatch(explicitResult, callback.getReturnType(), node));
			// A clamped destination rounds the result once, at the store.
			if (result && !clampedMap && !written && !contexts.has(node)) contexts.set(node, result);
			// The x of levels.forEach(x => ...) and ready.then(x => ...) in a script comes from a Set or Promise that stores its 1 | 5 as an i32.
			const isStored = js(node) && ts.isCallExpression(node.parent) && !!builtins?.isOwnedSource(checker.getResolvedSignature(node.parent)?.declaration?.getSourceFile());
			for (const [i, p] of node.parameters.entries()) {
				const formal = callback.parameters[i];
				if (!formal) continue;
				const type = checker.getTypeOfSymbolAtLocation(formal, node);
				const width = slots?.inputs[i] ?? annotated(type) ?? (isStored && shownKind(type) ? scriptLiteral(type) ?? 'f64' : undefined);
				const own = p.type ?? jsdocType(p);
				if (own) {
					const explicit = checker.getTypeFromTypeNode(own);
					differs ||= slots?.inputs[i] && annotated(explicit) !== width || mismatch(explicit, type, p) && !takesOthers(type, p.symbol, node, callback.declaration);
				} else if (width && !contexts.has(p) && !isOpenItem(p)) contexts.set(p, width);
			}
			if (clampedMap && !node.type && result && returns(node) && returns(node) !== result) differs = true;
			if (!differs) return;
			if (!ephemeral) return report(node, 98020, 'Explicit callback types must match their stored signature.');
			// A built-in synchronous array call can adapt a numeric callback.
		}
		// Literals create fresh storage only at the literal level. A nested
		// array or function reference is still shared with its original owner.
		if (ts.isObjectLiteralExpression(node)) {
			const place = target;
			if (!js(node)) target = chosenMember(checker, checker.getNonNullableType(target), node);
			for (const item of node.properties) {
				if (!item.name || !ts.isIdentifier(item.name) && !ts.isStringLiteralLike(item.name)) continue;
				const field = target.getProperty(item.name.text);
				if (!field) continue;
				const type = checker.getTypeOfSymbolAtLocation(field, item);
				const value = ts.isPropertyAssignment(item) ? item.initializer : item.name;
				const width = inferredMember(field);
				if (width && (ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item))) {
					// Give both stores the same boundary for the alias/soundness
					// check. The original initializer already has this width.
					for (const { initializer, name } of field.declarations)
						if (!conversions.has(initializer ?? name)) convert(initializer ?? name, width);
					bindings.set(item, width);
					convert(value, width);
				} else {
					// The 0.5 of { t: 'a', v: 0.5 } takes the type of the member with this t.
					let slot = target.isUnion() && ts.isPropertyAssignment(item) && literalSlot(value) || annotated(type);
					// 3.0 in a constant list hides whether the 3 of 1 | 3 is an integer. All members together can still name the type.
					if (!slot && place !== target && holdsPlain(type) && !literalKind(type)) {
						const shared = checker.getPropertyOfType(place, item.name.text);
						slot = shared && annotated(checker.getTypeOfSymbol(shared));
					}
					if (slot) convert(value, slot);
					else matchStorage(value, type);
				}
			}
			return;
		}
		if (ts.isArrayLiteralExpression(node)) {
			const element = indexType(target);
			// The call has already given a new list for T[] the width of T.
			if (element && !isParam(element) && !annotated(element)) {
				for (const [i, item] of node.elements.entries()) {
					if (ts.isOmittedExpression(item)) continue;
					if (ts.isSpreadElement(item)) {
						const code = mismatch(indexType(typeAt(item.expression)), element, item);
						if (code) report(item, code, 'A spread cannot change the numeric storage of shared elements.');
						continue;
					}
					const type = checker.isTupleType(target) ? checker.getTypeArguments(target)[i] : element;
					if (annotated(type)) convert(item, annotated(type));
					else matchStorage(item, type);
				}
			}
			return;
		}
		// The target of an assignment fixed the storage of a new literal.
		const source = assigns(node) && isFresh(node) ? checker.getNonNullableType(targetType(checker, node.left)) : typeAt(node);
		if (builtins?.isType(source, 'Promise') && builtins.isType(target, 'Promise')) {
			if (scriptKind(node, promised(target))) return;
			const actual = projectedMember(node, 'awaited');
			const expected = promisedKind(target);
			if (awaitsFixed(source, target, node)) return;
			if (actual && expected) {
				if (actual !== expected && !(js(node) && isSharing())) report(node, 98019, 'An existing Promise cannot change its fulfillment width.');
				return;
			}
		}
		if (checker.isArrayType(source) && checker.isArrayType(target)) {
			const a = arrayElement(node), b = annotated(indexType(target));
			if (a && b) {
				if (a !== b) report(node, 98019, 'An existing array cannot change its numeric element type.');
				return;
			}
		}
		// A declared f64 is also TS number, so a width change can be
		// necessary even when TypeScript presents identical signatures.
		const callback = slots && source.getCallSignatures()[0];
		const called = source.getCallSignatures()[0]?.declaration, isHeld = !!heldCallback(node), isScript = isHeld || !!called?.body && js(called);
		const slotOf = type => annotated(type) ?? literalKind(type);
		// A script function returns the numbers of its 0 | 1 as f64, while the new list stores them like each other (0 | 1)[].
		const delivered = slots?.output && js(callback.declaration) && (isHeld || callback.declaration.body) && checker.isTypeAssignableTo(checker.getNonNullableType(callback.getReturnType()), checker.getNumberType()) && !annotated(callback.getReturnType()) ? 'f64' : undefined;
		const adapted = callback && (delivered && delivered !== slots.output || callback.parameters.some((p, i) => slots.inputs[i] &&
			slots.inputs[i] !== (isScript && (isHeld || jsdocType(p.valueDeclaration)) && shownKind(checker.getTypeOfSymbolAtLocation(p, node)) && !enumWidth(checker.getTypeOfSymbolAtLocation(p, node)) ? 'f64' : slotOf(checker.getTypeOfSymbolAtLocation(p, node)))) ||
			(slots.output && slots.output !== (annotated(callback.getReturnType()) ?? literalKind(callback.getReturnType()))));
		const code = adapted ? 98020 : mismatch(source, target, node);
		if (code === 98020 && argument) {
			const adapter = numericAdapter(node, symbolOf(node)?.valueDeclaration, source, slots ? checker.getNonNullableType(target) : target, ephemeral,
				{ checker, annotated, returns, types, clampedMap, slots, contexts, delivered, fixedKind: (isScript || js(node)) && (type => annotated(type) || enumWidth(type) || !holdsScalars(type) ? undefined : shownKind(type)), scriptKind: isScript ? 'f64' : undefined });
			if (adapter) {
				adapters.set(node, adapter);
				return;
			}
		}
		// A script function converts each number that it reads, so load().then(half) can take an i32 for its number.
		if (code === 98019 && argument && isScript && isSharing() && called.parameters.every(p => holdsScalars(typeAt(p)))) return;
		if (code) report(node, code, code === 98020 ? 'Stored functions and overrides must have identical numeric signatures.' + (isScript && !js(node) ? ' A JavaScript function returns f64 numbers. Wrap it, for example value => convert(value).' : '')
			: 'Numeric storage types differ. Copy the values or use the same numeric representation.');
	}
	// ABI1 generated declarations spell a binary64 parameter/result as
	// "number". Restrict this exemption to direct slots on registered native
	// symbols. The emitter cross-checks each use against the ABI descriptor.
	function nativeAbiNumber(node) {
		if (!node.getSourceFile().isDeclarationFile) return false;
		const owner = node.parent;
		const signature = ts.isParameter(owner) ? owner.parent : owner;
		return owner.type === node && ts.isFunctionDeclaration(signature) && signature.name &&
			builtins?.intrinsics.get(symbolOf(signature.name))?.kind === 'declaration';
	}
	function check(node) {
		if (node.kind === ts.SyntaxKind.NumberKeyword && !js(node) && !(node.flags & ts.NodeFlags.JSDoc) && !nativeAbiNumber(node)) {
			report(node, 98017, 'Choose int, uint, a fixed-width type, f32 or f64 instead of number.');
		}
		checkNumericConstraint(node, signatureTools);
		if (ts.isClassLike(node)) {
			for (const clause of node.heritageClauses ?? []) for (const base of clause.types) {
				const parent = typeAt(base);
				for (const member of node.members) {
					if (!member.name || !ts.isIdentifier(member.name)) continue;
					const slot = checker.getPropertyOfType(parent, member.name.text);
					if (!slot) continue;
					const symbol = symbolOf(member.name);
					const code = symbol ? memberMismatch(symbol, slot, member.name) :
						mismatch(typeAt(member.name), checker.getTypeOfSymbolAtLocation(slot, member.name), member.name);
					if (code) report(member.name, code, 'Inherited and implemented members must keep their numeric storage and signatures.');
				}
			}
		}
		// c.v += 1 reads one of them and writes the other.
		if (ts.isSetAccessorDeclaration(node) && node.parameters.length) {
			const getter = node.symbol?.declarations?.find(ts.isGetAccessorDeclaration);
			const read = getter && returns(getter), written = binding(node.parameters[0]);
			if (read && written && read !== written) report(node.name, 98019,
				'The getter returns ' + read + ' and the setter takes ' + written + '. Give both one numeric type.');
		}
		// Both halves of a table entry have the width their uses see.
		if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && !node.initializer && !node.dotDotDotToken &&
			ts.isArrayBindingPattern(node.parent) && ts.isVariableDeclaration(node.parent.parent) &&
			ts.isForOfStatement(node.parent.parent.parent.parent)) record(node.name, binding(node) ?? annotated(typeAt(node.name)));
		// The default replaces a missing slot, so it takes that slot's width.
		if (ts.isBindingElement(node) && node.initializer && !js(node) && ts.isArrayLiteralExpression(unwrap(node.initializer))) {
			// const { list = [0.5] } = ready ? { list: [1] } : {} would give one name two storage types.
			const array = ts.isArrayBindingPattern(node.parent), key = patternKey(node.propertyName ?? node.name);
			const field = !array && key !== undefined && checker.getPropertyOfType(checker.getNonNullableType(typeAt(node.parent)), key);
			const list = unwrap(node.initializer), stored = (field?.declarations ?? []).filter(slot => ts.isPropertyAssignment(slot) &&
				!js(slot) && !contextOf(slot.parent) && checker.isArrayType(typeAt(slot.initializer))).map(slot => arrayElement(slot.initializer)).filter(Boolean);
			const width = arrayElement(list);
			if (width && stored.some(item => item !== width))
				report(list, 98019, 'A list default and the value that it replaces need one declared numeric type. Declare the type of the value that this pattern reads.');
		}
		if (ts.isBindingElement(node) && node.initializer && ts.isIdentifier(node.name)) {
			const target = binding(node);
			const row = checker.getNonNullableType(typeAt(node.parent)), source = unwrap(node.parent.parent.initializer);
			// A slot that a new literal leaves out has only the type of its default.
			const slot = !js(node) && !(source && isLiteral(source)) && !receivedMember(node) && (ts.isObjectBindingPattern(node.parent)
				? checker.getPropertyOfType(row, patternKey(node.propertyName ?? node.name) ?? '')?.valueDeclaration !== node &&
					checker.getTypeOfPropertyOfType(row, patternKey(node.propertyName ?? node.name) ?? '')
				: isTuples(row) ? checker.getTypeOfPropertyOfType(row, String(node.parent.elements.indexOf(node))) : indexType(row));
			if (slot && annotated(checker.getNonNullableType(slot)) === 'f64') report(node.initializer, 98019,
				'The numeric type of this slot is not known here, so its default has no type. Declare the type of the value that this pattern reads.');
			if (target) {
				bindings.set(node, target);
				if (js(node) && !fitsSlot(node.initializer, target)) report(node.initializer, 98019,
					'This default can have a value that ' + target + ' cannot store. Read the slot first, then replace undefined.');
				convert(node.initializer, target);
			}
		}
		// All members of an enum have one storage type, also the 1 of enum Speed { Slow = 1, Fast = 2.5 }.
		if (ts.isEnumMember(node)) {
			const kind = enumKind(node.parent);
			if (kind) kinds.set(node, kind);
			if (kind && node.initializer && !constant(node.initializer)) convert(node.initializer, kind);
		}
		if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node)) {
			declareLiteral(node);
			if (ts.isBindingPattern(node.name)) return;
			if (ts.isParameter(node) && js(node) && node.initializer) {
				const to = binding(node);
				if (to && !fitsSlot(node.initializer, to)) report(node.initializer, 98019,
					'This default can have a value that ' + to + ' cannot store. Give the parameter the type number.');
			}
			const target = binding(node);
			if (target) {
				bindings.set(node, target);
				record(node.name, target);
				if (node.initializer) convert(node.initializer, target, { inferred: !node.type });
			} else if (node.initializer) {
				const note = node.type ?? jsdocType(node);
				if (note) matchStorage(node.initializer, checker.getTypeFromTypeNode(note));
			}
		}
		if (ts.isPropertyAssignment(node) && !patternTargets.has(node.parent) && !patternLiterals.has(node.parent) ||
			ts.isJsxExpression(node) && ts.isJsxAttribute(node.parent) && node.expression) {
			const value = ts.isJsxExpression(node) ? node.expression : node.initializer;
			// No type is written for the i64 that const { a = 7 } = on ? { a: 7 } : { a: w } stores in both records.
			convert(value, bindings.get(node) ?? (ts.isPropertyAssignment(node) && !js(node) ? joinedSlot(node) : undefined) ?? placedSlot(node));
		}
		if (ts.isShorthandPropertyAssignment(node) && !patternTargets.has(node.parent) && !patternLiterals.has(node.parent)) {
			convert(node.name, (js(node) ? undefined : joinedSlot(node)) ?? placedSlot(node));
		}
		if (ts.isArrayLiteralExpression(node)) arrayElement(node);
		// A case compares like ===. A literal takes the width of the other side.
		if (ts.isSwitchStatement(node)) {
			const cases = node.caseBlock.clauses.filter(ts.isCaseClause).map(clause => clause.expression);
			if (isUntyped(node.expression)) {
				const widths = new Set(cases.filter(item => !isUntyped(item)).map(item => expression(item)).filter(isFloat));
				if (widths.size > 1) report(node.expression, 98018, 'The cases have different floating types. Convert the switch value first, for example with f64(value).');
				else expression(node.expression, [...widths][0]);
			}
			let kind = expression(node.expression);
			if (kind === 'f64' && cases.length && isStoredDecimal(node.expression) && cases.some(item => expression(item) === 'f32')) convert(node.expression, kind = 'f32', absentToo(node.expression));
			if (isFloat(kind)) for (const item of cases) if (isUntyped(item) && !constant(item)) expression(item, kind);
		}
		if (ts.isCaseClause(node)) {
			const compared = node.parent.parent.expression, kind = conversions.get(compared)?.to ?? expression(compared), value = constant(node.expression);
			if (kind && value) record(node.expression, constantType(value, kind, { pointer, op: '===' }));
			else if (kind === 'f32' && isStoredDecimal(node.expression)) convert(node.expression, kind, absentToo(node.expression));
			else literalWidth(node.parent.parent.expression, value);
		}
		if (ts.isYieldExpression(node) && node.expression) {
			const owner = ts.findAncestor(node, ts.isFunctionLike), kind = yieldedKind(owner);
			if (!node.asteriskToken) convert(node.expression, kind);
			else {
				// yield* passes the values on, so the numbers of a Generator<0 | 1> convert on their way into a Generator<f64>.
				const type = checker.getNonNullableType(typeAt(node.expression)), item = indexType(type) ?? typeArguments(type)[0];
				const from = loopWidth(node.expression), to = kind ?? (js(owner) ? 'f64' : undefined);
				if (from && to && from !== to) delegated.set(node, { from, to, isPlain: checker.isTypeAssignableTo(item, checker.getNumberType()) });
			}
		}
		if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isTarget(node)) checkTarget(node);
		if (ts.isBinaryExpression(node) && fallbacks.has(ts.tokenToString(node.operatorToken.kind)) && !js(node)) takeSlots(node.right, typeAt(node.left));
		if (ts.isConditionalExpression(node) || ts.isBinaryExpression(node) && choice.has(ts.tokenToString(node.operatorToken.kind))) checkJoin(node);
		if (ts.isArrayLiteralExpression(node)) checkElements(node);
		if (ts.isAwaitExpression(node)) checkAwait(node);
		if (ts.isAwaitExpression(node) || ts.isForOfStatement(node) || ts.isArrayBindingPattern(node) || ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) checkMixed(node);
		if (ts.isFunctionLike(node)) checkResults(node);
		if (ts.isBindingElement(node) && node.initializer) checkDefault(node);
		if (ts.isForOfStatement(node) && !ts.isVariableDeclarationList(node.initializer)) loopStore(node);
		if (ts.isFunctionLike(node)) declareLiteral(node);
		if (ts.isForOfStatement(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isSpreadElement(node)) {
			assertLiteral(node.expression);
			checkTuple(node);
		}
		if (ts.isSpreadAssignment(node)) assertLiteral(node.expression);
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) assertShown(node);
		if (ts.isSatisfiesExpression(node) || assigns(node) && !ts.isExpressionStatement(node.parent)) assertWritten(node);
		if (seeded.has(node) && !node.type) for (const value of numericReturns(node.body))
			if (fractionalWrite(value)) report(value, 98016, 'An integer constant and a floating result require an explicit type such as int, f32 or f64');
		if (ts.isFunctionLike(node) && node.body && !ts.isBlock(node.body)) {
			const to = returns(node);
			if (to) checkResult(node.body, to, node);
			else if (node.type ?? jsdocType(node)) matchStorage(node.body, checker.getTypeFromTypeNode(node.type ?? jsdocType(node)));
		}
		if (ts.isReturnStatement(node) && node.expression) {
			const owner = ts.findAncestor(node, ts.isFunctionLike);
			if (owner) {
				const to = returns(owner);
				if (to) checkResult(node.expression, to, owner);
				else if (owner.type ?? jsdocType(owner)) matchStorage(node.expression, checker.getTypeFromTypeNode(owner.type ?? jsdocType(owner)));
			}
		}
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			!pattern(node.left) && !expression(node.left) && !setterWidth(node.left)) matchStorage(node.right, typeAt(node.left));
		if (ts.isExpressionNode(node) && !ts.isDeclarationName(node) &&
			!(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) expression(node);
		if (ts.isParameter(node) && node.initializer && !node.type) {
			const initial = constant(node.initializer);
			if (!initial || initial.family === 'floating') return;
			for (const write of validator.assignments.get(symbolOf(node.name)) ?? []) {
				if (!ts.isBinaryExpression(write)) continue;
				if (fractionalWrite(write.right))
					report(node, 98016, 'A floating write needs an explicit type on this integer default parameter.');
			}
		}
	}
	function checkJoin(node) {
		// A fresh literal takes the storage of the other alternative.
		if (!js(node) && alternatives(node).some(isLiteral)) arrayElement(node);
		checkAlternatives([node], typeAt(node), node);
	}
	const holder = node => ts.isParenthesizedExpression(node.parent) ? holder(node.parent) : node.parent;
	// new Map([...counts, [0.5, 1]]) in a script converts the numbers of every entry.
	const isCopied = list => scriptCopies.has(holder(list));
	const isEntry = item => ts.isArrayLiteralExpression(holder(item)) && scriptCopies.get(holder(holder(item)))?.length === 2;
	// A store through a union writes to one of its types. The value converts
	// once, so the slot needs the same numeric type in each of them.
	function checkTarget(node) {
		let owner = typeAt(node.expression);
		owner = checker.getNonNullableType(checker.getBaseConstraintOfType(owner) ?? owner);
		if (!owner.isUnion()) return;
		const name = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
		const key = ts.isIdentifier(name) && name !== node.name ? undefined : patternKey(name);
		const field = type => key !== undefined && checker.getPropertyOfType(type, key);
		const element = type => checker.getIndexTypeOfType(type, ts.IndexKind.String) ?? indexType(type);
		const [first, ...others] = owner.types;
		if (others.some(type => field(type) && field(first) ? memberMismatch(field(type), field(first), node) : mismatch(element(type), element(first), node)))
			report(node, 98020, 'The slots that this assignment can reach have different numeric types. Narrow the value first or give them the same type.');
	}
	// The elements of [a, b] and [...a, ...b] share one type too.
	function checkElements(list) {
		if (patternTargets.has(list) || isCopied(list) || checker.isTupleType(typeAt(list))) return;
		const context = contextOf(list), written = context && indexType(checker.getNonNullableType(context));
		checkAlternatives(list.elements, objectParts(written).length ? written : indexType(typeAt(list)), list);
	}
	// So do the lists that await (ready ? load() : list) can deliver.
	function checkAwait(node) {
		const arms = alternatives(node.expression);
		if (arms.some(arm => promised(typeAt(arm)).length)) for (const arm of arms)
			if (!isLiteral(arm)) checkShared(arm, checker.getAwaitedType(typeAt(arm)), typeAt(node), node);
	}
	// So do the results of a function without a written type.
	function checkResults(decl) {
		if (decl.type || jsdocType(decl) || !decl.body || decl.asteriskToken || ts.isConstructorDeclaration(decl)) return;
		const result = signature => {
			const type = signature?.getReturnType();
			return type && (checker.getPromisedTypeOfPromise(type) ?? type);
		};
		const context = ts.isExpressionNode(decl) ? contextOf(decl) : undefined, written = context && result(checker.getNonNullableType(context).getCallSignatures()[0]);
		if (!(written && written.flags & ts.TypeFlags.Void))
			checkAlternatives(numericReturns(decl.body), objectParts(written).length ? written : result(checker.getSignatureFromDeclaration(decl)), decl);
	}
	// const { size = small } = options reads one of two values.
	function checkDefault(slot) {
		const shown = typeAt(slot.name), key = patternKey(slot.propertyName ?? slot.name);
		checkAlternatives([slot.initializer], shown, slot);
		for (const type of objectParts(shown).length && patternTypes(checker, slot.parent) || []) {
			const field = ts.isObjectBindingPattern(slot.parent) && key !== undefined && checker.getPropertyOfType(type, key);
			checkShared(slot.initializer, field ? checker.getTypeOfSymbol(field) : elementType(checker, type, slot.parent.elements.indexOf(slot), slot), shown, slot);
		}
	}
	function objectParts(type) {
		if (!type) return [];
		type = checker.getNonNullableType(type);
		return (type.isUnion() ? type.types : [type]).filter(part => part.flags & ts.TypeFlags.Object);
	}
	// The other types through which a value of this type can be read as shown.
	function readers(type, shown) {
		const parts = objectParts(shown);
		return parts.includes(type) ? [] : parts.filter(part => checker.isTypeAssignableTo(type, part));
	}
	// TypeScript merges int[] and f32[] into one of them, because both hold
	// numbers. A read through the merged type would use the wrong width.
	function isUnread(type, shown, node, seen) {
		const found = readers(type, shown);
		return found.length > 0 && found.every(reader => mismatch(type, reader, node, seen));
	}
	function checkShared(node, type, shown, join) {
		// A script reads each storage.
		if (js(join) && isSharing()) return;
		// TypeScript shows number for the [9] in some ? modes : [9], which stores the type of the other list.
		const own = type && checker.isArrayType(type) && checker.isArrayType(shown) && indexType(shown) === checker.getNumberType() ? literalKind(indexType(type)) : undefined;
		if (own && arrayElement(join) === own) return;
		if (objectParts(type).some(part => isUnread(part, shown, node)) && !scriptKind(join, promised(type))) disagree(node, join);
	}
	function checkAlternatives(nodes, shown, join) {
		if (!objectParts(shown).length) return;
		const slot = (type, key) => {
			const field = checker.getPropertyOfType(type, key);
			return field && checker.getTypeOfSymbol(field);
		};
		for (const node of nodes) for (const arm of alternatives(ts.isSpreadElement(node) ? node.expression : node)) {
			const type = checker.getNonNullableType(assigns(arm) && isFresh(arm) ? targetType(checker, arm.left) : typeAt(arm));
			if (ts.isSpreadElement(node)) {
				if (checker.isTupleType(type)) for (const item of typeArguments(type)) checkShared(node, item, shown, join);
				else checkShared(node, elementType(checker, type, 0, node), shown, join);
			} else if (!isLiteral(arm)) checkShared(arm, type, shown, join);
			// The slots of a new literal can hold existing values.
			else for (const reader of readers(type, shown)) {
				if (ts.isArrayLiteralExpression(arm)) arm.elements.forEach((item, i) => checkAlternatives([item], slot(reader, String(i)) ?? indexType(reader), join));
				else for (const field of checker.getPropertiesOfType(type)) {
					const own = arm.properties.findLast(item => patternKey(item.name) === field.name), target = slot(reader, field.name);
					if (own) checkAlternatives([own.initializer ?? own.name], target, join);
					else checkShared(arm, checker.getTypeOfSymbol(field), target, join);
				}
			}
		}
	}
	// TypeScript shows number for every inferred width in a literal, e.g.
	// for const list = [1, 2] and for all that is read from it. Check again
	// with the type that a declaration of this storage would write.
	const inferredLiterals = new Map();
	// A default needs a slot of the declared literal that has its type.
	function lacksDefault(name, value) {
		if (!ts.isBindingPattern(name)) return false;
		const literal = value && unwrap(value), array = ts.isArrayBindingPattern(name);
		return name.elements.some((item, i) => {
			if (ts.isOmittedExpression(item)) return false;
			const slot = !literal || !isLiteral(literal) ? undefined : array ? literal.elements?.[i] :
				literal.properties?.find(field => patternKey(field.name) === patternKey(item.propertyName ?? item.name));
			const source = !slot || !ts.isPropertyAssignment(slot) && !ts.isShorthandPropertyAssignment(slot) ? slot : slot.initializer ?? slot.name;
			return item.initializer && !(source && (checker.isTypeAssignableTo(typeAt(source), checker.getNumberType()) || isLiteral(unwrap(source)))) ||
				lacksDefault(item.name, source);
		});
	}
	// A list that map() or filter() made, or that push() filled. TypeScript shows
	// number for its elements, also to the callers of a function that returns it.
	function isWidenedList(value) {
		const item = indexType(checker.getNonNullableType(typeAt(value))), width = item?.flags === ts.TypeFlags.Number && arrayElement(value);
		return !!width && width !== 'f64';
	}
	// const l = []; l.push(1) declares l as i32[] for every reader. TypeScript
	// already shows the exact type of a list that receives no such number.
	function declareGrown(node) {
		const values = storedValues(node), width = grownElement(node, values), names = new Map(), sources = [], taken = [];
		const parts = new Set(width ? [width] : []);
		let hidden = false;
		for (const value of values) {
			const type = checker.getBaseTypeOfLiteralType(typeAt(value)), items = (type.isUnion() ? type.types : [type]).map(item => checker.getBaseTypeOfLiteralType(item));
			const isNumber = item => checker.isTypeAssignableTo(item, checker.getNumberType()), widths = new Map();
			hidden ||= items.some(item => item.flags === ts.TypeFlags.Number) && width !== 'f64';
			const numbers = [];
			if (items.some(isNumber) && !width || !freshWidths(value, widths, { checker, term: listTerm, annotated, arrayElement, isRounded, sources, numbers, written: placeKind })) return;
			taken.push(...takenNumbers(numbers, widths));
			if (items.some(isNumber) && !constant(value) && term(value)) taken.push({ node: value, width: term(value), to: width });
			hidden ||= [...widths.values()].some(slots => slots.some(item => (item.held ?? item) !== 'f64'));
			for (const item of items) {
				const text = isNumber(item) ? width : projectedArgument(item, widths, { checker, annotated, pointer, exact: true, names });
				if (!text) return;
				parts.add(text);
			}
		}
		if (hidden) inferredLiterals.set(node, { sources, projection: { argumentsText: '(' + [...parts].join('|') + ')[]', names, sources, taken } });
	}
	// TypeScript shows every number of { low: 0.1, high: 0.7 } as const.
	function isTable(literal) {
		const parent = ts.walkUpParenthesizedExpressions(literal.parent);
		const isKnown = value => value && isLiteral(unwrap(value)) ? (unwrap(value).elements ?? unwrap(value).properties).every(item => isKnown(item.initializer ?? item)) : !!value && (!!constant(value) || !holdsNumber(typeAt(value)));
		return ts.isAsExpression(parent) && ts.isConstTypeReference(parent.type) && isKnown(literal);
	}
	function declareLiteral(node) {
		if (!options.constructorProjections || node.type || js(node) || node.asteriskToken) return;
		if (storedValues(node)?.length) return declareGrown(node);
		if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer && declareRest(node)) return;
		if (ts.isParameter(node) && ts.isBindingPattern(node.name)) return declareInput(node);
		if (ts.isVariableDeclaration(node) && ts.isBindingPattern(node.name) && node.initializer && hasDefault(node.name) &&
			(alternatives(node.initializer).length > 1 || holdsLiteral(node.initializer)) && (declareInput(node) || declareRead(node.name))) return;
		const fn = ts.isFunctionLike(node), values = fn ? node.body && (!functionPlace(node) || isOnlyChecked(node) || isInferred(node) || hidesResult(node)) ? numericReturns(node.body) : [] :
			node.initializer && (!ts.isBindingPattern(node.name) || !lacksDefault(node.name, node.initializer) &&
				(alternatives(node.initializer).length > 1 || holdsLiteral(node.initializer))) ? [node.initializer] : [];
		const async = fn && isAsync(node);
		// The readers of a const list ask its initializer.
		const isFollowed = ts.isVariableDeclaration(node) && node.parent.flags & ts.NodeFlags.Const;
		const literal = values.some(value => alternatives(value).some(item => isFresh(item) && !isTable(item) || !isFollowed && isWidenedList(item))), hides = fn && !literal && hidesResult(node), worker = fn && !literal && !async && !hides && workerResult(node), settles = worker || !literal && (async || hides) && returns(node);
		// The i32 of i32 | 0 stands for both. A name of the Promise asks this type.
		const settledShown = async && settles && checker.getPromisedTypeOfPromise(checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(node)));
		const isOneKind = settledShown && (type => type.isUnion() && type.types.some(part => types.nativeKind(part)) && type.types.every(part => types.nativeKind(part) || part.flags === ts.TypeFlags.NumberLiteral) && annotated(type) === settles)(checker.getNonNullableType(settledShown));
		if (!literal && !isOneKind && (declareShown(node, fn ? values : node.initializer ? [node.initializer] : [], async) && !(hides && !inferredLiterals.has(node)) || !settles)) return;
		const result = fn ? checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(node)) :
			checker.getTypeAtLocation(ts.isBindingPattern(node.name) ? node.initializer : ts.isIdentifier(node.name) ? node.name : node);
		const settled = async ? checker.getPromisedTypeOfPromise(result) : undefined;
		// i64 | Mode shows the types of both values.
		const kinds = !literal && settled?.isUnion() ? settled.types.filter(part => part.flags & ts.TypeFlags.EnumLike || types.nativeKind(part)) : [];
		if (new Set(kinds).size > 1 && !holdsNumber(settled)) return;
		projectLiteral(node, literal ? values : [], settled ?? result, settles, settled);
		if (worker && inferredLiterals.has(node)) inferredLiterals.get(node).projection.isThread = true;
	}
	// (v: string | f64) => typeof v === 'string' ? v : 0.5 shows string | 0.5, but v gives the result an f64.
	// The declarations of other modules that a script uses. It has already planned its reads with the types shown there.
	let scripted;
	function isScripted(node) {
		if (!scripted) {
			scripted = new Set();
			const visit = item => {
				if (ts.isIdentifier(item)) scripted.add(symbolOf(item)?.valueDeclaration);
				ts.forEachChild(item, visit);
			};
			for (const file of validator.program.getSourceFiles()) if (js(file)) visit(file);
		}
		const { parent } = node;
		return scripted.has(node) || ts.isVariableDeclaration(parent) && scripted.has(parent);
	}
	// The entry of Thread.spawn(() => size(1) + size(2)) returns an i32, and TypeScript shows number.
	// If the program needs one type for several threads, they deliver f64. Only a 64-bit integer does not fit there.
	function workerResult(fn) {
		const call = ts.walkUpParenthesizedExpressions(fn.parent);
		if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !ts.isCallExpression(call) || call.typeArguments || unwrap(call.arguments[0]) !== fn ||
			!types.intrinsic(unwrap(call.expression), 'thread-spawn') || checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn)) !== checker.getNumberType()) return;
		const own = ownResult(fn), place = contextOf(call), stored = place && annotated(typeArguments(checker.getNonNullableType(place))[0]);
		return own !== 'f64' && (place ? stored === own : options.exactThreads !== false || /64|size/.test(own)) ? own : undefined;
	}
	function hidesResult(fn) {
		if (isScripted(fn)) return false;
		const result = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn));
		// The T of new Computed(() => on ? 1.0 : 0.0) is the f32 of the result, while TypeScript shows 1 | 0.
		const shown = literalKind(isAsync(fn) ? checker.getPromisedTypeOfPromise(result) : result), own = shown && returns(fn);
		if ([undefined, shown].includes(own)) return false;
		const place = functionPlace(fn);
		if (!place || ts.isNewExpression(fn.parent) && isInferred(fn)) return true;
		// declareResult() names the type of a then(), also of the 5 in const p: Promise<0.5 | 5> = load().then(x => 5).
		const parent = ts.walkUpParenthesizedExpressions(fn.parent), called = ts.isCallExpression(parent) && parent.expression;
		if (called && ts.isPropertyAccessExpression(called) && ['then', 'catch'].includes(called.name.text) && promised(typeAt(called.expression)).length) return false;
		// The place of a generic parameter shows the same 1 | 0 as the function.
		const output = isFloat(own) && !isFloat(shown) && checker.getNonNullableType(place).getCallSignatures()[0]?.getReturnType();
		return !!output && literalKind(isAsync(fn) ? checker.getPromisedTypeOfPromise(output) ?? output : output) === shown;
	}
	// function f({ w, h = 1 } = { w: 3 }) declares w and h by its defaults, for
	// every caller. A new literal of a call converts to these slots.
	// const { o = { x: 7 } } = on ? { o: { x: 0.5 } } : {} declares x in the same way.
	function declareInput(node) {
		if (!node.initializer || !alternatives(node.initializer).some(isFresh) || contextOf(node.initializer) || ts.isParameter(node) && contextOf(node.parent)) return false;
		let isOpen = false;
		const widths = new Map(), names = new Map(), sources = [], numbers = [], note = (_, value) => { isOpen ||= !term(value) && (holdsNumber(typeAt(value)) || isSplit(typeAt(value))); };
		const tools = { checker, term, annotated, arrayElement, isRounded, sources, numbers, written: placeKind, note };
		// Neither record of on ? { o: a } : { p: b } has both fields that const { o = c, p = d } reads. The other one has the type of its default.
		const read = new Map(), missing = path => read.get(JSON.stringify(path)), own = new Map();
		const defaults = (name, path) => name.elements.every((item, i) => {
			if (ts.isOmittedExpression(item)) return true;
			const key = ts.isArrayBindingPattern(name) ? i : patternKey(item.propertyName ?? item.name), place = JSON.stringify(path);
			const type = item.initializer && typeAt(item.initializer), isText = !!type && !!(type.flags & ts.TypeFlags.Literal);
			read.set(place, [...read.get(place) ?? [], [key, type && (isText && ts.isIdentifier(item.name) && keepsText(item.name, type) ? type : checker.getBaseTypeOfLiteralType(type)), isText]]);
			return key !== undefined && !item.dotDotDotToken && (!item.initializer || freshWidths(item.initializer, own, tools, [...path, key])) &&
				(!ts.isBindingPattern(item.name) || defaults(item.name, [...path, key]));
		});
		// The default of const { v = 2 } = on ? { v: load().n } : {} says nothing about a number without a type.
		if (!freshWidths(node.initializer, widths, tools) || !defaults(node.name, []) || isOpen) return false;
		// The k: 5 of an existing record keeps its type. The default of const { k = 1.5 } = on ? row : {} takes it.
		for (const [key, items] of own) if (!widths.get(key)?.some(item => item.held)) widths.set(key, [...widths.get(key) ?? [], ...items]);
		if ([...widths.values()].every(items => items.every(item => (item.held ?? item) === 'f64'))) return false;
		// Nothing converts the x: u8 of { x }.
		if (ts.isVariableDeclaration(node) && numbers.some(({ node, key, width }) => ts.isShorthandPropertyAssignment(node.parent) && !numeric(typeAt(node)) && joinWidths(widths.get(key), pointer) !== width)) return false;
		const text = projectedArgument(checker.getTypeAtLocation(node.initializer), widths, { checker, annotated, pointer, exact: true, names, missing });
		if (text) inferredLiterals.set(node, { sources, values: [node.initializer], projection: { argumentsText: text, names, sources, taken: takenNumbers(numbers, widths) } });
		return !!text;
	}
	// No text exists for the type of the value in const { list = [0.5], run } = on ? { list: [7], run } : { run }.
	// The numbers of all lists that one name reads then get their types one by one. A loop reads its rows.
	function declareRead(pattern, rows) {
		return pattern.elements.map(item => {
			if (ts.isOmittedExpression(item) || item.dotDotDotToken) return false;
			if (ts.isBindingPattern(item.name)) return declareRead(item.name, rows);
			const hidden = [], read = readValues(checker, item, rows, hidden), values = [...read, ...item.initializer ? alternatives(item.initializer) : []];
			// The type of row in for (const { w = 5 } of [row, { w: 3, run }]) already names the type of both numbers.
			// So does the type of rows in const { v = [6] } = rows.at(0) ?? { v: [1.5] }.
			if (rows && hidden.length || hidden.some(value => namesField(value, item))) return false;
			return values.length > 1 && (rows || ts.isArrayBindingPattern(item.parent) || values.some(isLiteral)) && declareNumbers(values, listTerm, false, read.length);
		}).includes(true);
	}
	// TypeScript shows a pair of numbers for the rest of const [a, ...rest] = [1, 2, 3]. The rest is one list
	// with one element type, which rest.push(4) needs.
	function declareRest({ name, initializer }) {
		const list = unwrap(initializer), first = name.elements.length - 1;
		if (!name.elements[first]?.dotDotDotToken || !ts.isArrayLiteralExpression(list) || contextOf(initializer)) return false;
		const items = list.elements.slice(first).flatMap(alternatives), numbers = items.filter(item => checker.isTypeAssignableTo(checker.getNonNullableType(typeAt(item)), checker.getNumberType()) && item.kind !== ts.SyntaxKind.NullKeyword);
		if (!numbers.length || list.elements.some(ts.isSpreadElement) || !items.every(item => numbers.includes(item) || !holdsNumber(typeAt(item)))) return false;
		const kinds = numbers.map(item => constant(item) ? expression(item) : term(item)), to = kinds.every(Boolean) && joinWidths(kinds, pointer);
		if (!to || !numbers.every(item => isSlotNumber(item) === to || typeAt(item) === checker.getNonNullableType(typeAt(item)))) return false;
		const slot = new Set(numbers), open = numbers.filter(item => isSlotNumber(item) !== to && (constant(item) || annotated(typeAt(item)) !== to));
		for (const node of open) inferredLiterals.set(node, { sources: [], slot, projection: { argumentsText: to, names: new Map(), undeclared: true, taken: numbers.filter(item => !constant(item)).map(item => ({ node: item, width: expression(item), to })) } });
		return open.length > 0;
	}
	// Whether the type of this existing value writes the type of the field or element that the pattern reads.
	function namesField(value, item) {
		const isWritten = symbol => !!symbol?.declarations?.length && symbol.declarations.every(decl => decl.type && !ts.isFunctionLike(decl)), owner = checker.getNonNullableType(typeAt(value));
		if (!ts.isArrayBindingPattern(item.parent)) return (key => key !== undefined && isWritten(checker.getPropertyOfType(owner, key)))(patternKey(item.propertyName ?? item.name));
		const names = type => !!type && (!!annotated(checker.getNonNullableType(type)) || parts(type).every(part => part !== checker.getNumberType() && (!(part.flags & ts.TypeFlags.Object) ||
			(list => list ? names(list) : part.getProperties().every(field => isWritten(field) || field.declarations?.every(ts.isFunctionLike)))(indexType(part)))));
		return !isLiteral(value) && names(indexType(owner));
	}
	// No written type shows the 'a' of const { o = 'a' } to show(o: 'a' | 'b') and a string to [o].push('z').
	function keepsText(name, type) {
		const symbol = checker.getSymbolAtLocation(name), whole = checker.getBaseTypeOfLiteralType(type);
		const isKept = node => {
			if (!ts.isIdentifier(node) || node === name || node.text !== name.text || checker.getSymbolAtLocation(node) !== symbol && !ts.isShorthandPropertyAssignment(node.parent)) return !!ts.forEachChild(node, child => isKept(child) || undefined);
			let from = node, place = contextOf(node);
			// The T of id(o) says nothing, although TypeScript shows the 'a' | 'b' there.
			for (let formal; formal = inferredFormal(from)?.formal; place = contextOf(from = from.parent)) {
				const given = checker.getTypeFromTypeNode(formal.type), limit = given.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(given) : given;
				if (limit === given || limit && !checker.isTypeAssignableTo(whole, limit)) break;
			}
			const { parent } = from;
			return place ? !checker.isTypeAssignableTo(whole, place) : ts.isElementAccessExpression(parent) || ts.isSwitchStatement(parent) || from === node && ts.isVariableDeclaration(parent) && !!(ts.getCombinedNodeFlags(parent) & ts.NodeFlags.Const);
		};
		return isKept(ts.findAncestor(name, node => ts.isBlock(node) || ts.isSourceFile(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isFunctionLike(node)));
	}
	function hasDefault(pattern) { return pattern.elements.some(item => ts.isBindingElement(item) && (!!item.initializer || ts.isBindingPattern(item.name) && hasDefault(item.name))); }
	// const f = () => level returns a 0.5 | 5 also after a test has shown a 5.
	function declareShown(node, values, async) {
		if (!values.length || ts.isBindingPattern(node.name ?? node)) return false;
		const result = ts.isFunctionLike(node) ? checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(node)) : checker.getTypeAtLocation(node), settled = async ? checker.getPromisedTypeOfPromise(result) : undefined;
		return (!async || !!settled) && projectLiteral(node, values, settled ?? result, undefined, settled, undefined, true);
	}
	// The parameter of keep<T>(x: T) that takes this argument.
	function inferredFormal(node) {
		const call = node.parent;
		if (!(ts.isCallExpression(call) || ts.isNewExpression(call)) || !call.arguments?.includes(node) || call.typeArguments) return;
		const decl = checker.getResolvedSignature(call)?.declaration, owner = decl && ts.isConstructorDeclaration(decl) ? decl.parent : decl;
		const parameters = decl?.parameters?.filter(item => !ts.isIdentifier(item.name) || item.name.text !== 'this') ?? [];
		const formal = parameters[Math.min(call.arguments.indexOf(node), parameters.length - 1)];
		return formal?.type && owner.typeParameters && namesParameter(formal.type, owner) ? { formal, owner } : undefined;
	}
	// The U of map<U>(use: (x: T) => U) is the result of this callback. The A of
	// fold<A>(step: (a: A) => A, seed: A) also comes from the other argument.
	function isInferred(node) {
		const { formal, owner } = inferredFormal(node) ?? {};
		const plain = item => item && ts.isParenthesizedTypeNode(item) ? plain(item.type) : item, given = plain(formal?.type);
		// The callback of then() can also be null.
		const type = given && ts.isUnionTypeNode(given) ? given.types.map(plain).find(ts.isFunctionTypeNode) : given;
		if (!type || !ts.isFunctionTypeNode(type)) return false;
		const others = [...owner.parameters ?? [], ...type.parameters].filter(item => item !== formal && item.type);
		return namesParameter(type.type, { typeParameters: owner.typeParameters.filter(item => !others.some(other => namesParameter(other.type, { typeParameters: [item] }))) });
	}
	// keep(level) gives T the 5 that a test of level has shown. T stands for
	// the declared 0.5 | 5 of the value instead.
	function assertShown(node) {
		if (!options.constructorProjections || js(node)) return;
		for (const arg of node.arguments ?? []) if (!ts.isSpreadElement(arg) && !ts.isFunctionLike(arg) && inferredFormal(arg))
			projectLiteral(arg, [arg], typeAt(arg), undefined, undefined, true, true) || alternatives(arg).some(isFresh) && declareNumbers([arg], listTerm, true);
	}
	// The type behind satisfies checks a function but does not declare it.
	function isOnlyChecked(node) {
		for (let isChecked = false; ;) {
			let { parent } = node;
			if (ts.isReturnStatement(parent)) parent = ts.findAncestor(parent, ts.isFunctionLike);
			const isCallback = ts.isArrowFunction(parent) || ts.isFunctionExpression(parent) || ts.isMethodDeclaration(parent) || ts.isGetAccessorDeclaration(parent);
			if (ts.isSatisfiesExpression(parent)) isChecked = true;
			else if (isCallback ? parent.type : !parent.projected && !ts.isParenthesizedExpression(parent) && !ts.isArrayLiteralExpression(parent) && !ts.isObjectLiteralExpression(parent) &&
				!ts.isPropertyAssignment(parent) && !(ts.isConditionalExpression(parent) && parent.condition !== node)) return isChecked && !contextOf(node);
			node = parent;
		}
	}
	// const [count, list] = [1, [2, 3]] copies the reference of a new list.
	function holdsLiteral(value) {
		return alternatives(value).some(item => isLiteral(item) && (item.elements ?? item.properties).some(slot =>
			(slot = ts.isPropertyAssignment(slot) ? slot.initializer : slot, alternatives(slot).some(isFresh))));
	}
	function projectLiteral(node, values, type, settles, promised, undeclared, onlyShown) {
		const widths = new Map(settles ? [['[]', [settles]]] : []), names = new Map(), sources = [], numbers = [], reads = !values.length && ts.isFunctionLike(node) && node.body ? [...numericReturns(node.body)] : [], isDeclared = !undeclared && !onlyShown;
		const shown = new Map(), note = (key, value) => shown.set(key, [...shown.get(key) ?? [], value]);
		// The results of a method or of a function behind satisfies can have a written place.
		const place = ts.isFunctionLike(node) && functionPlace(node);
		const term = place && !isInferred(node) ? value => placeKind(value) ?? listTerm(value) : listTerm;
		if (!values.every(value => freshWidths(value, widths, { checker, term, annotated, arrayElement, shownKind, isRounded, isScript: field => !!field?.valueDeclaration && js(field.valueDeclaration), sources, numbers, written: placeKind, note, mixed: onlyShown, isOnly: onlyShown }))) return isDeclared && declareNumbers(values, term);
		// The slot that a test has narrowed in one arm has one type in all arms.
		const texts = new Map(), declared = (key, width) => {
			if (!texts.has(key)) texts.set(key, valuesText(shown.get(key) ?? [], width));
			return texts.get(key);
		};
		const tools = { checker, annotated, pointer, exact: true, literalWidth: settles && !hidesResult(node) ? undefined : joinedLiterals, declared, isDeclared: key => !!texts.get(key) };
		let text = projectedArgument(type, widths, { ...tools, names });
		if (texts.size) text = projectedArgument(type, widths, { ...tools, names });
		if (isDeclared && !text && declareNumbers(values, term)) return true;
		// Nothing changes if TypeScript already shows these widths.
		if ((ts.isSatisfiesExpression(node) || onlyShown || [...widths.values()].every(items => items.every(item => (item.held ?? item) === 'f64'))) &&
			text === projectedArgument(type, new Map(), { ...tools, names: new Map() })) return !!text;
		if (onlyShown && (!texts.size || [...texts.values()].includes(undefined))) return false;
		if (text) inferredLiterals.set(node, { sources, reads, values, projection: { argumentsText: promised ? 'Promise<' + text + '>' : text, names, undeclared, isShown: texts.size > 0 && ![...texts.values()].includes(undefined), sources, taken: settles ? settledNumbers(node, settles) : takenNumbers(numbers, widths) } });
		return !!text;
	}
	// The result of (n) => m / 2 has the type of m, which a later round can change.
	function settledNumbers(fn, to) {
		return numericReturns(fn.body).flatMap(choices).filter(value => !constant(value)).map(value => ({ node: value, width: expression(value), to })).filter(({ width }) => width);
	}
	// The numbers that gave the slots of a new value their types.
	function takenNumbers(numbers, widths) {
		return numbers.map(({ node, key, width }) => ({ node, width, to: joinWidths(widths.get(key), pointer) }));
	}
	// The T of wrap(now.level) and the U of rows.map(x => ({ n: x.n })) come from these numbers.
	function readByCall(node) {
		const found = [], seen = new Set(), visit = value => {
			for (const item of alternatives(value)) {
				const made = unwrap(item), fn = ts.isArrowFunction(made) || ts.isFunctionExpression(made) ? made : functionOf(item);
				if (seen.has(fn ?? item)) continue;
				seen.add(fn ?? item);
				if (fn) { if (fn.body && !js(fn)) numericReturns(fn.body).forEach(visit); }
				else if (ts.isArrayLiteralExpression(item)) item.elements.forEach(part => !ts.isOmittedExpression(part) && !ts.isSpreadElement(part) && visit(part));
				else if (ts.isObjectLiteralExpression(item)) item.properties.forEach(field => (ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) && visit(field.initializer ?? field.name));
				else {
					const { parent } = item, isSlot = !!constant(item);
					const width = !isSlot ? expression(item) : (ts.isPropertyAssignment(parent) || ts.isArrayLiteralExpression(parent)) && literalSlot(item);
					if (width || isSlot && width !== false) found.push({ node: item, width, to: width, isSlot });
				}
			}
		};
		node.arguments?.forEach(item => visit(ts.isSpreadElement(item) ? item.expression : item));
		return found;
	}
	// A later round can find another type for a number that a new value has read.
	function outdatedValues() {
		const isOutdated = ({ node, width, to, isSlot }) => {
			// The { v: 3 } of rows.map(r => r.v > 3 ? r : { v: 3 }) has taken the type of the rows since then.
			if (isSlot) return literalSlot(node) !== width;
			// The level of one of two records is an i32 or an f32, which has no type of its own.
			const now = expression(node);
			return now !== width && now !== to && (!now || to === width || joinWidths([now, to], pointer) !== to);
		};
		const outdated = new Set([...options.projections ?? []].filter(([, { taken }]) => taken?.some(isOutdated)).map(([node]) => node)), clear = new Set();
		// The default { v: g() } of a pattern took the type that the pattern had given it.
		const isDefault = node => !!ts.findAncestor(node, item => ts.isVariableDeclaration(item) && ts.isBindingPattern(item.name) && item !== node && outdated.has(item));
		if (outdated.size) for (const [node, { sources = [], taken = [] }] of options.projections)
			if (isDefault(node) || reaches([...sources, ...taken.map(item => item.node)], item => outdated.has(item), clear)) outdated.add(node);
		return [...outdated];
	}
	// The reads of the program by the name of the field, and the uses of each variable.
	let fieldReads, nameUses;
	function collectReads() {
		fieldReads = new Map();
		nameUses = new Map();
		const add = (name, read) => fieldReads.set(name, [...fieldReads.get(name) ?? [], read]);
		const visit = node => {
			if (ts.isPropertyAccessExpression(node)) add(node.name.text, { owner: node.expression, value: node });
			else if (ts.isElementAccessExpression(node)) add(ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : '', { owner: node.expression, value: node });
			else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken && ts.isIdentifier(node.name)) add(patternKey(node.propertyName ?? node.name) ?? '', { owner: node.parent, name: node.name });
			else if (ts.isIdentifier(node) && ts.isExpressionNode(node) && !ts.isExpressionWithTypeArguments(node.parent)) nameUses.set(symbolOf(node), [...nameUses.get(symbolOf(node)) ?? [], node]);
			ts.forEachChild(node, visit);
		};
		for (const file of validator.files) if (!file.isDeclarationFile && !builtins?.isOwnedSource(file)) visit(file);
	}
	// Whether the program surely calculates with the field that this number belongs to. A text, a log, a test and ?? take
	// a number of each type, so the records of [row, { x: 0.5, run }] can store two types until something reads r.x + 1.
	function isCalculated(node) {
		const field = ts.walkUpParenthesizedExpressions(node.parent);
		if (!ts.isPropertyAssignment(field)) return true;
		if (!fieldReads) collectReads();
		const type = typeAt(field.parent), name = patternKey(field.name);
		const isOwner = part => part.flags & ts.TypeFlags.Object && checker.getPropertyOfType(part, name) &&
			part.getProperties().every(item => item.flags & ts.SymbolFlags.Optional || checker.getPropertyOfType(type, item.name));
		const reads = [...fieldReads.get(name) ?? [], ...fieldReads.get('') ?? []].filter(({ owner }) => (t => (t.isUnion() ? t.types : [t]).some(isOwner))(checker.getNonNullableType(typeAt(owner))));
		// The k in k.x + 1 can be another record with the same fields.
		return reads.some(({ owner, value, name }) => (value ? needsNumber(value) : usesNumber(name)) && reaches([value ? owner : name], item => item === node));
	}
	function usesNumber(name, seen = new Set()) {
		const symbol = symbolOf(name);
		if (seen.has(symbol)) return false;
		seen.add(symbol);
		return (nameUses.get(symbol) ?? []).some(use => needsNumber(use, seen));
	}
	function needsNumber(node, seen) {
		const { SyntaxKind: Kind } = ts, parent = ts.walkUpParenthesizedExpressions(node.parent), is = item => unwrap(item) === unwrap(node);
		if (ts.isNonNullExpression(parent)) return needsNumber(parent, seen);
		if (ts.isVariableDeclaration(parent) && !parent.type) return ts.isIdentifier(parent.name) && usesNumber(parent.name, seen);
		if (ts.isPrefixUnaryExpression(parent)) return parent.operator !== Kind.ExclamationToken;
		if (ts.isPostfixUnaryExpression(parent) || ts.isSwitchStatement(parent) || ts.isElementAccessExpression(parent) && is(parent.argumentExpression)) return true;
		if (ts.isConditionalExpression(parent)) return !is(parent.condition) && needsNumber(parent, seen);
		if (ts.isBinaryExpression(parent)) {
			const op = parent.operatorToken.kind, isLeft = is(parent.left), other = isLeft ? parent.right : parent.left;
			if ([Kind.QuestionQuestionToken, Kind.AmpersandAmpersandToken, Kind.CommaToken].includes(op)) return (op === Kind.QuestionQuestionToken || !isLeft) && needsNumber(parent, seen);
			// A store gives the field a new number.
			if (op !== Kind.EqualsToken) return holdsNumber(typeAt(other)) || !!annotated(checker.getNonNullableType(typeAt(other)));
			if (isLeft) return false;
		}
		// The source writes no type for the list in [r.x, 2].join(' ') or for the result of () => r.x.
		const maker = ts.isReturnStatement(parent) ? ts.findAncestor(parent, ts.isFunctionLike) : parent, isInferred = options.projections?.has(maker);
		if (ts.isArrayLiteralExpression(maker) && (isInferred || !contextOf(maker)) || ts.isFunctionLike(maker) && (isInferred || !maker.type)) return false;
		// Only the SDK writes number. Math.max() calculates with it, but String() takes each type.
		const place = ts.isExpressionNode(node) && contextOf(node), type = place && checker.getNonNullableType(place);
		if (type !== checker.getNumberType()) return !!type && !!annotated(type);
		return ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && symbolOf(unwrap(parent.expression.expression)) === builtins?.value('Math');
	}
	// The f32 that declareNumbers() has given to this number.
	function isSlotNumber(node) { return node.projected && !ts.isConstTypeReference(node.type) ? annotated(checker.getTypeFromTypeNode(node.type)) : undefined; }
	// No text exists for the type of { step: 1, run }. The 1 and 0.5 of two such records in a list
	// then get the type of their slot one by one. This never refuses a program: if a number that
	// cannot change has another type, all numbers of its slot stay as they are.
	function declareNumbers(values, term, isArgument, count) {
		const { slots, mixed, sources, absent, before, canChange, isMember, isDefault } = numberSlots(values, term, count) ?? {};
		if (!slots) return false;
		// The 2 beside the null of another record has a type of its own as well.
		// So has the 2.5 of [...lamps, { level: 2.5, run }] beside the f32 in lamps.
		// So has the 1 of { list: [1], run }. Without it, TypeScript shows a number[] to each reader and to each new list of this field.
		// The 1 of const [a, b] = on ? list : [1, 2] has no field. It takes the type of the elements in list.
		const isItem = node => ts.isArrayLiteralExpression(ts.walkUpParenthesizedExpressions(node.parent)), isListed = ({ key, to, own }) => to && to !== 'f64' && own.some(isItem) && JSON.parse(key).some(name => name !== '*' && typeof name === 'string');
		const isAlone = slot => (({ key, own, kinds, isShared }) => kinds.size === 1 && (absent.has(key) || isShared || isListed(slot)) && own.some(node => constant(node) && canChange(node) && !isMember(node)))(slot);
		// The function of { ...base, level: n * 10 } knows the i32 of the level in base. TypeScript shows only number for n * 10.
		const placeOf = node => (parent => ts.isArrayLiteralExpression(parent) ? placeOf(parent) : parent)(ts.walkUpParenthesizedExpressions(node.parent));
		const isBesideCopy = node => { const { parent } = placeOf(node); return ts.isObjectLiteralExpression(parent) && parent.properties.some(isGiven); };
		const computed = slots.filter(({ to, kinds }) => kinds.size === 1 && to && to !== 'f64').flatMap(({ to, own }) => own.filter(node => !constant(node) && canChange(node) && typeAt(node) === checker.getNumberType() && (isItem(node) || isBesideCopy(node))).map(node => [node, to]));
		// The T of box({ ...base, v: 4 }) shows only number for the v. The functions of base read an i32.
		if (isArgument) {
			const read = slots.filter(({ key, to, own }) => to && to !== 'f64' && own.length && (before.has(key) || own.every(node => ts.walkUpParenthesizedExpressions(node.parent).parent.properties?.some(item => !ts.isSpreadAssignment(item) && isGiven(item)))) && own.every(node => !node.projected && canChange(node) && !isMember(node)));
			const slot = new Set(read.flatMap(({ own }) => own));
			for (const { to, own } of read) for (const node of own) inferredLiterals.set(node, { sources: [], slot, projection: { argumentsText: to, names: new Map(), undeclared: true, taken: constant(node) ? [] : [{ node, width: expression(node), to }] } });
			return read.length > 0;
		}
		// Nothing converts the x: 9 of an existing record, so [h, { x: 0.5, run }] has no type for both.
		for (const { held, own } of slots) if (held.size === 1) {
			const lost = own.find(node => !isMember(node) && !isDefault(node) && !keeps(node, [...held][0]));
			if (lost && isCalculated(lost)) return disagree(lost, lost, true), false;
		}
		// TypeScript shows number for both lists of const { list = [1], run } = on ? { list: [7], run } : { run }.
		if (!mixed.length && !computed.length && !slots.some(item => count !== undefined ? item.to && item.to !== 'f64' && item.key !== '[]' : isAlone(item))) return false;
		// All numbers of a slot go together. One of an existing record can still change its type.
		const others = sources.filter(source => !ts.isFunctionLike(unwrap(source))), slot = new Set(slots.flatMap(({ own }) => own));
		let isDeclared = false;
		const declare = (node, to) => {
			// The n of { n, run } keeps its own type beside the f32 of the last round.
			if (isSlotNumber(node) === to) return;
			isDeclared = true;
			const { own, isShared } = slots.find(({ own }) => own.includes(node)), taken = own.filter(item => !constant(item)).map(item => ({ node: item, width: expression(item), to }));
			inferredLiterals.set(node, { sources: isShared ? others : [], slot, projection: { argumentsText: to, names: new Map(), undeclared: true, taken } });
		};
		for (const { to, own } of mixed) for (const node of own) if (canChange(node)) declare(node, to);
		for (const [node, to] of computed) declare(node, to);
		// Beside a (1 as f32) TypeScript keeps the 3 of { id: 3 } as a type of its own.
		// TypeScript shows number for the w * 2 of const [a = [w * 2]] = on ? [[0.5]] : [], also beside a (0.5 as f32).
		const isHidden = (node, to) => count !== undefined && to !== 'f64' && typeAt(node) === checker.getNumberType();
		for (const { to, own, kinds } of slots) if (kinds.size === 1 && to) for (const node of own) if ((constant(node) || isHidden(node, to)) && canChange(node) && !isMember(node)) declare(node, to);
		return isDeclared;
	}
	// An arrow function, or const run = () => 'r', has no this of its own.
	const isArrow = node => !!node && (ts.isArrowFunction(unwrap(node)) || ts.isVariableDeclaration(node) && !!node.initializer && isArrow(node.initializer) || ts.isPropertyAssignment(node) && isArrow(node.initializer));
	const holdsCode = (type, symbol) => type.getCallSignatures().length > 0 && !isArrow(symbol?.valueDeclaration);
	// Whether this part of a literal copies a function that can read the new record.
	const isGiven = item => ts.isSpreadAssignment(item) ? typeAt(item.expression).getProperties().some(field => holdsCode(checker.getTypeOfSymbol(field), field)) :
		(value => !!value && !ts.isFunctionLike(unwrap(value)) && holdsCode(typeAt(value), symbolOf(value)))(ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) ? item.name : undefined);
	// The slots of new records that hold a function, and those that need another type in some of the records.
	function numberSlots(values, term, count) {
		const widths = new Map(), sources = [], leaves = new Map(), leaf = (key, value) => leaves.set(key, [...leaves.get(key) ?? [], value]);
		// TypeScript shows a number for the i32 of const base = { n: 1, run }.
		const open = new Set(), unknown = key => open.add(key), absent = new Set();
		const isOpen = key => open.has(key) || JSON.parse(key).some((_, i, path) => open.has(JSON.stringify(path.slice(0, i))));
		const isNumber = type => checker.getNonNullableType(type) === checker.getNumberType();
		const written = field => {
			const node = field.valueDeclaration?.type, type = checker.getTypeOfSymbol(field);
			return node && (annotated(type) ?? (isNumber(type) && isNumber(checker.getTypeFromTypeNode(node)) && !js(node) ? 'f64' : undefined));
		};
		let steps = 0;
		const fieldKind = field => inferredMember(field) ?? written(field);
		// The functions of { ...lamp, level: 1 } read the f32 that the level of lamp stores.
		// A function run(this: { level: i32 }) names that type itself.
		const receivers = item => typeAt(item.expression).getProperties().flatMap(field => checker.getTypeOfSymbol(field).getCallSignatures()[0]?.thisParameter ?? []).map(slot => checker.getNonNullableType(checker.getTypeOfSymbol(slot)));
		const named = (item, name) => receivers(item).map(type => checker.getPropertyOfType(type, name)).filter(Boolean).map(field => annotated(checker.getNonNullableType(checker.getTypeOfSymbol(field))));
		const kindsOf = (item, field) => { const kinds = named(item, field.name); return kinds.length ? kinds : [fieldKind(field) ?? annotated(checker.getNonNullableType(checker.getTypeOfSymbol(field)))]; };
		const before = new Map(), note = (key, kinds) => before.set(key, [...before.get(key) ?? [], ...kinds]);
		const replaced = (item, field, key) => {
			if (!isGiven(item)) return;
			// The new list of { ...base, list: [1, 2] } takes the element type of the list in base.
			const type = checker.getNonNullableType(checker.getTypeOfSymbol(field)), decl = field.valueDeclaration;
			if (!checker.isArrayType(type)) return note(key, kindsOf(item, field));
			note(JSON.stringify([...JSON.parse(key), '*']), [!isNumber(indexType(type)) || decl?.type && !js(decl) ? annotated(indexType(type)) : decl && ts.isPropertyAssignment(decl) && !js(decl) ? storedElement(decl.initializer) : undefined]);
		};
		const tools = { checker, term, annotated, arrayElement, shownKind, isRounded, sources, written: placeKind, leaf, unknown, replaced, absent: key => absent.add(key), unfolds: () => ++steps < 1000, fieldKind, mixed: count !== undefined };
		const join = readSlots(values, count, widths, leaves, value => freshWidths(value, widths, tools));
		if (!join || [...leaves.keys()].some(isOpen)) return;
		// The 0.5 of const { r = { x: 0.5, run } } = on ? { r: { x: n, run } } : {} takes the type of n: i32.
		const defaults = new Set(count === undefined ? [] : values.slice(count)), isDefault = node => defaults.size > 0 && !!ts.findAncestor(node, item => defaults.has(item));
		const kindOf = item => item.held ?? joinWidths([item], pointer);
		// { n, run } has no place for a type, and an f32 cannot name the null of another value.
		const canChange = node => {
			const type = typeAt(node);
			return !ts.isShorthandPropertyAssignment(node.parent) && type === checker.getNonNullableType(type) && (!!annotated(type) || type === checker.getNumberType() || !!(type.flags & ts.TypeFlags.NumberLiteral));
		};
		// The record itself converts the n of { n, run } and the level: 1 | 5 of { n: level, run }.
		const canConvert = node => canChange(node) || !js(node) && (type => type === checker.getNonNullableType(type) && checker.isTypeAssignableTo(type, checker.getNumberType()))(typeAt(node));
		const slots = [...widths].map(([key, items]) => ({ key, to: join(key, items), own: leaves.get(key) ?? [], isShared: items.length > (leaves.get(key)?.length ?? 0), held: new Set(items.flatMap(item => item.held ?? [])), kinds: new Set(items.map(kindOf)),
			fixed: [...items.filter(item => item.held).map(kindOf), ...(leaves.get(key) ?? []).filter(node => !canConvert(node)).map(node => expression(node))] }));
		for (const slot of slots) {
			const [kind, ...others] = new Set(before.get(slot.key)), { own, kinds } = slot;
			if (!kind || others.length || slot.isShared || kinds.has(kind) && kinds.size === 1 || !own.every(node => canChange(node) && (constant(node) ? canHold(kind, constant(node)) : joinWidths([expression(node), kind], pointer) === kind))) continue;
			slot.to = kind;
			kinds.add(kind);
		}
		// The readers of a Speed.Slow | Speed.Fast need the enumeration, also if its members have two types.
		const isMember = node => !!(typeAt(node).flags & ts.TypeFlags.EnumLike);
		// { flags: 7, low() { return this.flags & 3; } } keeps its integer. An f32 has no bits.
		const isBits = node => bitFields().has(ts.walkUpParenthesizedExpressions(node.parent));
		// const [a = 0.5] = on ? [] : [n * 2] converts n * 2 like const { a = 0.5 } = on ? {} : { a: n * 2 } does.
		const mixed = slots.filter(({ key, to, own, kinds, fixed }) => kinds.size > 1 && to && fixed.every(kind => kind === to) && !own.every(isMember) && !own.some(isBits) && own.every(node => isDefault(node) || key === '[]' && isFloat(to) || keeps(node, to)));
		return { slots, mixed, sources, absent, before, canChange, isMember, isDefault };
	}
	// The new fields that a function of the same record reads or changes bit by bit.
	let bitPlaces;
	function bitFields() {
		if (bitPlaces) return bitPlaces;
		bitPlaces = new Set();
		const { SyntaxKind: Kind } = ts, kinds = new Set([Kind.AmpersandToken, Kind.BarToken, Kind.CaretToken, Kind.LessThanLessThanToken, Kind.GreaterThanGreaterThanToken, Kind.GreaterThanGreaterThanGreaterThanToken,
			Kind.AmpersandEqualsToken, Kind.BarEqualsToken, Kind.CaretEqualsToken, Kind.LessThanLessThanEqualsToken, Kind.GreaterThanGreaterThanEqualsToken, Kind.GreaterThanGreaterThanGreaterThanEqualsToken]);
		const visit = node => {
			const operands = ts.isBinaryExpression(node) && kinds.has(node.operatorToken.kind) ? [node.left, node.right] : ts.isPrefixUnaryExpression(node) && node.operator === Kind.TildeToken ? [node.operand] : [];
			for (const item of operands.map(unwrap)) if (ts.isPropertyAccessExpression(item) && unwrap(item.expression).kind === Kind.ThisKeyword) symbolOf(item)?.declarations?.forEach(field => bitPlaces.add(field));
			ts.forEachChild(node, visit);
		};
		for (const file of validator.files) if (!file.isDeclarationFile && !builtins?.isOwnedSource(file)) visit(file);
		return bitPlaces;
	}
	// After level === 5 TypeScript shows a 5 for level: 0.5 | 5, but the value keeps
	// its number type. These are all values that the declared types name.
	function valuesText(values, width) {
		const all = values.flatMap(alternatives).flatMap(value => {
			const symbol = symbolOf(value), types = [contextOf(value), symbol && checker.getTypeOfSymbol(symbol), typeAt(value)].map(type => type && numbersOf(type));
			return types.find(own => own?.length && joinedLiterals(own) === width) ?? types.at(-1);
		});
		return all.length && joinedLiterals(all) === width ? [...new Set(all.map(type => type.value))] : undefined;
	}
	// The number type of the 0.5 | 5 that stands for a T.
	function shownKind(type) {
		const own = numbersOf(type);
		// The 2 of i32 | f32 | 2 says nothing about the other two.
		return own.length && !isSplit(type) ? joinedLiterals(own) : undefined;
	}
	// Whether a type has only numbers, texts, booleans, null and undefined. The f64 | Promise<f64> of a handler has more.
	const holdsScalars = type => parts(type).every(part => !(part.flags & ts.TypeFlags.Object));
	function numbersOf(type) {
		type = checker.getNonNullableType(type);
		return (type.isUnion() ? type.types : [type]).filter(numeric);
	}
	// for (const [x, y] of [[count, 0.5], [3, 4]]) and [[1, 2]].map(...) read
	// rows that no declaration holds. Every row has the same storage.
	function assertLiteral(node) {
		if (!options.constructorProjections || js(node) || contextOf(node)) return;
		// (ready ? [1, 2] : undefined)?.at(0) can still receive undefined.
		// ([4] as const).map(f) shows a 4, which names no storage in a program that also writes 4.0.
		const own = ts.skipParentheses(node), isConstant = ts.isAsExpression(own) && ts.isConstTypeReference(own.type);
		if (!isConstant && alternatives(node).some(isFresh)) {
			// The type of [{ step: 0.5 }, {}] shows a step in both records only after this step.
			if (projectLiteral(node, [node], checker.getWidenedType(checker.getTypeAtLocation(node)), undefined, undefined, true)) return;
			declareNumbers([node], listTerm);
			const loop = node.parent, [decl] = ts.isForOfStatement(loop) && loop.expression === node && ts.isVariableDeclarationList(loop.initializer) ? loop.initializer.declarations : [];
			if (decl && ts.isBindingPattern(decl.name)) declareRead(decl.name, alternatives(node).flatMap(list => list.elements ?? [list]).flatMap(alternatives));
		}
		else if (alternatives(constValue(node)).some(isFresh)) projectLiteral(node, [node], checker.getTypeAtLocation(node), undefined, undefined, true, true);
	}
	// [1, 2] satisfies f64[] and list = [1, 2] name the slots of the new literal,
	// but their type shows the values. Every use must see the type of the slots.
	function assertWritten(node) {
		if (!options.constructorProjections || js(node) || node.parent.projected || !alternatives(constValue(node)).some(isFresh)) return;
		const type = checker.getTypeAtLocation(node);
		if (projectLiteral(node, [node], type, undefined, undefined, true)) return;
		// No type text exists for a record with functions, for example.
		const hidden = hiddenSlot(node, type);
		if (hidden) report(hidden, 98019, `This slot stores ${literalSlot(hidden)}, but its value has another numeric type. Convert the value first, for example with ${literalSlot(hidden)}(value), or declare the type of the variable.`);
	}
	// A number whose own type differs from the slot that the context gives it.
	function hiddenSlot(value, type) {
		value = constValue(value);
		type = checker.getNonNullableType(type);
		if (type.isUnion() && !checker.isTypeAssignableTo(type, checker.getNumberType())) return;
		const search = (item, slot) => item && slot && hiddenSlot(item, slot);
		if (ts.isArrayLiteralExpression(value)) return value.elements.map((item, i) => ts.isSpreadElement(item) ? undefined :
			search(item, checker.isTupleType(type) ? typeArguments(type)[i] : indexType(type))).find(Boolean);
		if (ts.isObjectLiteralExpression(value)) return value.properties.map(item => search(ts.isPropertyAssignment(item) ? item.initializer :
			ts.isShorthandPropertyAssignment(item) && item.name, item.name && checker.getTypeOfPropertyOfType(type, patternKey(item.name) ?? ''))).find(Boolean);
		const own = type.flags === ts.TypeFlags.Number ? undefined : tupleSlot(type), to = own && literalSlot(value);
		return to && to !== own ? value : undefined;
	}
	function constValue(node) {
		while (ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node) || assigns(node) ||
			ts.isAsExpression(node) && ts.isConstTypeReference(node.type)) node = node.expression ?? node.right;
		return node;
	}
	// A literal beside an existing container is written as the type of the
	// other. The types cannot show what it stores when TypeScript drops its own.
	const besides = [];
	// One conflict can show at several values of a join and of the joins
	// around it. Report it once, at a new literal if there is one.
	function disagree(node, join, isNew = false) {
		const root = joinRoot(join);
		conflicts.set(root, [...conflicts.get(root) ?? [], { node, isNew }]);
	}
	function joinRoot(node) {
		const { parent } = node;
		const isPart = ts.isParenthesizedExpression(parent) || ts.isSpreadElement(parent) || ts.isConditionalExpression(parent) && parent.condition !== node ||
			ts.isBinaryExpression(parent) && choice.has(ts.tokenToString(parent.operatorToken.kind)) ||
			ts.isArrayLiteralExpression(parent) && !checker.isTupleType(typeAt(parent));
		return isPart && !ts.isFunctionLike(node) ? joinRoot(parent) : node;
	}
	function joinArms(node) {
		const arms = alternatives(ts.isSpreadElement(node) ? node.expression : node);
		return arms.flatMap(arm => ts.isArrayLiteralExpression(arm) ? [arm, ...arm.elements.flatMap(joinArms)] : arm);
	}
	// The plan of a script knows more about its literals. Its text goes first.
	function reportConflicts(explained) {
		const text = 'The alternatives store different numeric types. Give them the same declared type.';
		for (const [root, found] of conflicts) {
			const { node } = found.find(item => item.isNew) ?? found[0], file = node.getSourceFile();
			const values = [...found.map(item => item.node), ...ts.isExpression(root) ? joinArms(root) : []];
			const isRepeat = item => item.code === 98019 && item.file === file &&
				values.some(value => item.start === value.getStart(file) && item.start + item.length === value.getEnd());
			const start = node.getStart(file), isSame = item => isRepeat(item) && item.messageText === text && item.start === start && item.length === node.getEnd() - start;
			// The return of a.at(9) ?? b and the function around it find the same error.
			const isKnown = validator.diagnostics.some(isSame);
			validator.diagnostics = validator.diagnostics.filter(item => isSame(item) || !isRepeat(item));
			if (isKnown) continue;
			const inside = value => !!ts.findAncestor(value, item => item === root);
			if (!explained.some(item => inside(item.node))) report(node, 98019, text);
		}
	}
	function adopt(node) {
		let written;
		pairLiterals(node, checker, (literal, type, source) => {
			if (!isExact(type, source)) return false;
			besides.push([literal, type, node]);
			// The plan of a script has already written the types of its literals.
			if (js(literal) || !options.constructorProjections || !fits(literal, type, checker)) return false;
			written ??= ts.isExpression(node) && isWritten(node);
			const lost = !written && eachValue(literal, type, checker, (item, slot) => annotated(slot) && !keeps(item, annotated(slot)) && item);
			if (lost) return disagree(lost, node, true), true;
			const names = new Map(), text = projectedArgument(type, new Map(), { checker, annotated, pointer, exact: true, names });
			if (text) inferredLiterals.set(literal, { sources: [source], projection: { argumentsText: text, names, undeclared: true, sources: [source] } });
			return !!text;
		});
	}
	// Whether a value joins a slot of this type without changing the type.
	function keeps(value, slot) {
		const c = constant(value), kind = c ? undefined : expression(value);
		if (c) return isFloat(slot) || c.family !== 'floating' && holds(slot, c, pointer);
		return !kind || kind === slot || !isFloat(kind) && !isFloat(slot) && holds(slot, kind, pointer) || commonType([kind, slot], { pointer }) === slot;
	}
	// A declared type around the value converts its numbers. An inferred one,
	// such as the parameter T of a call, only repeats the types of the value.
	function isWritten(node) {
		const { parent } = node;
		if (ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) return !isProjected(parent.type);
		if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
			const { declaration } = checker.getResolvedSignature(parent) ?? {};
			const parameters = declaration?.parameters?.filter(item => !ts.isIdentifier(item.name) || item.name.text !== 'this') ?? [];
			const type = parameters[Math.min(parent.arguments?.indexOf(node) ?? 0, parameters.length - 1)]?.type;
			return !type || !namesParameter(type, declaration);
		}
		if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
			const fn = ts.findAncestor(parent, ts.isFunctionLike);
			return fn.type ? !isProjected(fn.type) : !!contextOf(fn) && isWritten(fn);
		}
		if (parent.initializer === node && !ts.isPropertyAssignment(parent)) return !!parent.type && !isProjected(parent.type);
		return ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) || ts.isArrayLiteralExpression(parent) ||
			ts.isObjectLiteralExpression(parent) || ts.isPropertyAssignment(parent) || ts.isSpreadElement(parent) ||
			ts.isBinaryExpression(parent) && choice.has(ts.tokenToString(parent.operatorToken.kind)) ? isWritten(parent) : !!contextOf(node);
	}
	function namesParameter(type, declaration) {
		return ts.isTypeReferenceNode(type) && declaration.typeParameters?.some(item => item === symbolOf(type.typeName)?.declarations?.[0]) ||
			!!ts.forEachChild(type, child => namesParameter(child, declaration));
	}
	// Whether a type names the width of all its numbers. TypeScript shows
	// number for f64 and for every width that it has inferred.
	function isExact(type, node, seen = new Set()) {
		type = checker.getNonNullableType(type);
		if (type.isUnion()) return type.types.every(item => isExact(item, node, seen));
		if (!(type.flags & ts.TypeFlags.Object) || seen.has(type) || js(node)) return true;
		seen.add(type);
		const list = checker.isArrayType(type), items = list || checker.isTupleType(type) ? checker.getTypeArguments(type) : undefined;
		if (items) return items.every((item, i) => checker.getNonNullableType(item).flags !== ts.TypeFlags.Number ? isExact(item, node, seen) :
			list && arrayElement(node) === 'f64' || slotWidth(node, type, String(i)) === 'f64');
		return !(type.symbol?.flags & (ts.SymbolFlags.ObjectLiteral | ts.SymbolFlags.Class)) || type.getProperties().every(field => {
			const item = checker.getNonNullableType(checker.getTypeOfSymbol(field)), decl = field.valueDeclaration;
			if (decl?.type || decl && (ts.isMethodDeclaration(decl) || ts.isAccessor(decl))) return true;
			const width = item.flags === ts.TypeFlags.Number && (decl && ts.isPropertyDeclaration(decl) ? binding(decl) : inferredMember(field));
			return width === false ? isExact(item, decl?.initializer ?? node, seen) : width === 'f64';
		});
	}
	const parts = type => (type = checker.getNonNullableType(type)).isUnion() ? type.types : [type];
	// A literal beside a container of another shape keeps its own storage.
	// Report it where TypeScript shows only one of the two types.
	function checkBesides() {
		// The nl of { x: on ? nl : 1 } converts together with the 1.
		const converted = node => {
			const { parent } = node;
			const isArm = ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) && parent.condition !== node || ts.isBinaryExpression(parent) && choice.has(ts.tokenToString(parent.operatorToken.kind));
			return isArm && converted(parent) || conversions.get(node)?.to;
		};
		for (const [literal, type, join] of besides) {
			if (isEntry(literal)) continue;
			const own = typeAt(literal);
			if (!checker.isTypeAssignableTo(own, type) && !checker.isTypeAssignableTo(type, own)) continue;
			const item = eachValue(literal, type, checker, (item, slot) => {
				const width = annotated(slot), stored = converted(item) ?? kinds.get(item);
				return width && stored && width !== stored && item;
			});
			if (item) disagree(item, join, true);
		}
	}
	// TypeScript shows number[] for the i32 list of l.map(x => x + n), and so
	// for l itself in some ? l.map(...) : l. A program that is refused gets
	// another round with the exact type of these calls.
	const widenedMaps = new Map(), misnamedMaps = new Set();
	function declareMaps() {
		const { constructorProjections: found } = options;
		if (!found || [...found].some(item => !options.isSettled(...item))) return;
		for (const [node, projection] of widenedMaps) if (!found.has(node) && (validator.diagnostics.length || misnamedMaps.has(node))) found.set(node, projection);
	}
	// A literal that copies or holds another container needs the exact type
	// of that container, which this round can still be finding.
	function declareLiterals() {
		const { constructorProjections: found } = options, clear = new Set();
		if (!found) return;
		const literalOpen = node => inferredLiterals.has(node) && !options.isSettled(node, inferredLiterals.get(node).projection);
		// A number has its type before the record around it has one, so a long chain of r2 = { n: r1.n + 1 } needs no round for each link.
		const slots = new Map(), waits = ({ sources, reads = [], slot }) => {
			if (!slot || !sources.length) return reaches([...sources, ...reads], literalOpen, clear);
			if (!slots.has(slot)) slots.set(slot, reaches(sources, node => !slot.has(node) && literalOpen(node)));
			return slots.get(slot);
		};
		// In new Map([[1, new Map([[1, d]])]]) the outer call shows f64 for a
		// number that the inner call has not projected yet. It takes its turn
		// after the inner one, except in a cycle.
		const open = node => literalOpen(node) || found.has(node) && !options.isSettled(node, found.get(node));
		// The x.n in rows.map(x => ({ n: x.n })) has its type only after rows = [{ n: 1 }, { n: 0.5 }] has its own.
		const inputs = new Set(), lists = new Set(), waiting = [...found].filter(([node, projection]) => projection.declaration && !options.isSettled(node, projection) &&
			(reaches([node.expression], literalOpen, lists) || /\bf64\b/.test(projection.argumentsText) && reaches([node.expression, ...node.arguments ?? []], open, inputs)));
		for (const [node] of waiting) found.delete(node);
		// The new { v: 3, get: () => 3 } in [row, { v: 3, get: () => 3 }] gets the type of row: Row first. That type names the result of get.
		const isInside = node => ts.isFunctionLike(node) && !!ts.findAncestor(node.parent, at => ts.isBlock(at) || ts.isSourceFile(at) ? 'quit' : ts.isObjectLiteralExpression(at) && literalOpen(at) && inferredLiterals.get(at).projection.names?.size > 0);
		// twice() { return this.n; } gets the type of its result only after the n beside it has its type.
		// The last pass ends a cycle of literals that wait for each other.
		for (const ready of [literal => literal.slot && !waits(literal), (literal, node) => !literal.sources.length && !isInside(node), (literal, node) => !waits(literal) && !isInside(node), () => true]) {
			if ([...found].some(item => !options.isSettled(...item))) return;
			for (const [node, literal] of inferredLiterals) if (ready(literal, node)) found.set(node, literal.projection);
			awaitReceivers(found);
		}
		if (![...found].some(item => !options.isSettled(...item))) for (const [node, projection] of waiting) found.set(node, projection);
	}
	// Whether the types of these nodes depend on a node that accept() finds.
	// A search without a result adds its nodes to `clear`, for the next search.
	function reaches(nodes, accept, clear = new Set()) {
		const seen = new Set();
		const search = node => {
			if (accept(node)) return true;
			if (clear.has(node) || seen.has(node)) return false;
			seen.add(node);
			const decl = ts.isIdentifier(node) && symbolOf(node)?.valueDeclaration;
			return !!decl && origins(decl).some(search) || !!ts.forEachChild(node, search);
		};
		if (nodes.some(search)) return true;
		for (const node of seen) clear.add(node);
		return false;
	}
	// The nodes that give a declaration without a written type its type.
	function origins(decl) {
		if (decl.type || js(decl)) return [decl];
		if (ts.isBindingElement(decl)) return [decl, ...origins(decl.parent.parent)];
		if (ts.isFunctionLike(decl)) return [decl, ...decl.body && !decl.asteriskToken ? numericReturns(decl.body) : []];
		// A callback reads its input from the receiver of the call around it.
		const call = ts.isParameter(decl) && !decl.initializer && decl.parent.parent;
		if (call && ts.isCallExpression(call)) return [decl, call.expression];
		const loop = ts.isVariableDeclaration(decl) && ts.isForOfStatement(decl.parent.parent) ? decl.parent.parent : undefined;
		return [decl, loop?.expression ?? decl.initializer].filter(Boolean);
	}
	// new Map([[1, [5, 6].at(0)]]) learns the width of its value only after
	// the list inside has its exact type. The inner list goes first.
	function awaitReceivers(found) {
		if (![...found.values()].some(item => item.undeclared)) return;
		const ready = new Set(found.keys());
		const holds = node => ts.forEachChild(node, function reads(child) {
			return ready.has(child) && !!inferredLiterals.get(child)?.projection.undeclared || ts.forEachChild(child, reads);
		});
		for (const node of ready) if ((inferredLiterals.get(node)?.values ?? [node]).some(holds)) found.delete(node);
	}
	function walk(node) {
		guarded(node, () => check(node));
		adopt(node);
		ts.forEachChild(node, walk);
	}
	const explained = [];
	for (const file of validator.files) {
		if (builtins?.isOwnedSource(file) || file.isDeclarationFile && /(?:^|[\\/])node_modules[\\/]/.test(file.fileName)) continue;
		walk(file);
		explained.push(...scriptProblems(file));
	}
	checkBesides();
	reportConflicts(explained);
	for (const { node, text } of explained) report(node, 98019, text);
	declareLiterals();
	for (const [node, projection] of options.constructorProjections ?? []) if (projection.declaration && !options.isSettled?.(node, projection)) projection.taken = readByCall(node);
	declareMaps();
	const facts = new Map();
	// Another round follows if a site has no exact type yet. It replaces this result.
	const isOpen = [...options.constructorProjections ?? []].some(([node, projection]) => !options.isSettled?.(node, projection));
	if (!validator.diagnostics.length && options.ranges !== false && !isOpen) {
		const accessorNames = numericAccessorNames(program);
		for (const file of validator.files) {
			if (file.isDeclarationFile || js(file) || builtins?.isOwnedSource(file)) continue;
			const analysis = guarded(file, () => analyzeNumericRanges(file, { ...options, checker, program,
				accessorNames, constant, kindOf: node => kinds.get(node), conversions, adapters, patternStores }));
			if (!analysis) continue;
			for (const [node, fact] of analysis.facts) facts.set(node, fact);
			validator.diagnostics.push(...analysis.diagnostics);
		}
	}
	// A function value can come from the other language. A script holds the 5 of its 1 | 5 as an f64
	// and a typed module as an i32, so the receiver of such a number accepts both.
	const either = new Map(mixedReads);
	function accept(node, type, width) {
		const own = enumWidth(type) ?? (annotated(type) ? undefined : shownKind(type));
		const kind = own && (width ?? (js(node) ? 'f64' : own));
		if (kind) either.set(node, kind);
	}
	// A record of a typed module can hold the 5 of a script function in a field for a T.
	function isValueRead(node) {
		let at = node;
		while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isAsExpression(at.parent)) at = at.parent;
		const { parent } = at;
		return !(ts.isBinaryExpression(parent) && parent.left === at && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
			(ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator) ||
			ts.isDeleteExpression(parent) || ts.isExpressionStatement(parent) || isPatternTarget(parent) || (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === at);
	}
	// The o.v of [o.v] = pair and of ({ v: o.v = 1 } = item).
	function isPatternTarget(node) {
		for (let from = node;; from = from.parent) {
			const { parent } = from;
			if (ts.isArrayLiteralExpression(from) || ts.isObjectLiteralExpression(from)) {
				if (ts.isBinaryExpression(parent) && parent.left === from && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken || (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === from) return true;
			} else if (!ts.isPropertyAssignment(from) && !ts.isShorthandPropertyAssignment(from) && !ts.isSpreadElement(from) && !ts.isSpreadAssignment(from) && !ts.isParenthesizedExpression(from) &&
				!(ts.isBinaryExpression(from) && from.operatorToken.kind === ts.SyntaxKind.EqualsToken)) return false;
		}
	}
	let hasHeirs;
	function acceptBoth(node) {
		if (ts.isFunctionLike(node) && node.body && !ts.isConstructorDeclaration(node) && !ts.isAccessor(node))
			for (const p of node.parameters) if (widened.has(p)) either.set(p, binding(p)); else if (ts.isIdentifier(p.name) && !p.dotDotDotToken) accept(p, typeAt(p.name), binding(p));
		if (ts.isCallExpression(node) && !ts.isExpressionStatement(node.parent)) {
			const { declaration } = checker.getResolvedSignature(node) ?? {}, owned = declaration && builtins?.isOwnedSource(declaration.getSourceFile());
			// shift(), at() and get() hand on what a script has stored.
			const known = owned ? !isParameter(present(resultTemplate(checker, declaration))) : !!declaration?.body && !(js(node) && isParameter(present(resultTemplate(checker, declaration)))) && (ts.isFunctionDeclaration(declaration) || functionOf(node.expression) === declaration);
			if (!known) accept(node, typeAt(node), kinds.get(node));
			// The run(): number and the priority(): number that a script calls can be functions of a typed module.
			const isOpenCall = js(node) && declaration && !owned && (!known || js(declaration) && ts.isMethodDeclaration(declaration) && (hasHeirs ??= ownFiles.some(file => !js(file) && hasScriptBase(file))));
			if (isOpenCall && !either.has(node) && annotated(typeAt(node)) === 'f64' && isSharing()) either.set(node, 'f64');
		}
		// The same Promise can hold an i32 of load() and an f64 of load().catch(() => 0.5).
		const isRead = ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node);
		if (isRead && (js(node) || isSharing()) && isValueRead(node)) accept(node, typeAt(node), kinds.get(node));
		// The k of a pattern or a loop still has the storage of the list or record.
		const isShort = ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node;
		const source = !js(node) && ts.isIdentifier(node) && (isShort || ts.isExpressionNode(node) && isValueRead(node)) && isSharing() ? (isShort ? checker.getShorthandAssignmentValueSymbol(node.parent) : symbolOf(node))?.valueDeclaration : undefined;
		if (source && (ts.isBindingElement(source) || ts.isVariableDeclaration(source) && ts.isForOfStatement(source.parent.parent))) accept(node, typeAt(node), kinds.get(node));
		// The m of a script pattern gets its f64 here. A record, a list and a result take it as it is.
		if (js(node) && ts.isBindingElement(node) && isSharing() && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken && ts.isIdentifier(node.name)) {
			const row = checker.getNonNullableType(typeAt(node.parent)), field = checker.getPropertyOfType(row, patternKey(node.propertyName ?? node.name) ?? '');
			accept(node, field ? checker.getTypeOfSymbolAtLocation(field, node) : typeAt(node.name), slotKind(node));
		}
		const assigned = assignedSlots.get(node);
		if (assigned?.member && isSharing()) accept(node, assigned.member, slotKind(node) ?? assigned.to);
		if (ts.isAwaitExpression(node) && kinds.has(node)) either.set(node, kinds.get(node));
		else if (ts.isAwaitExpression(node)) accept(node, typeAt(node));
		const { expression, arguments: handlers } = ts.isCallExpression(node) ? node : {};
		if (handlers && ts.isPropertyAccessExpression(expression) && ['then', 'catch'].includes(expression.name.text) && promised(typeAt(expression.expression)).length) for (const item of handlers) {
			const [p] = (ts.isFunctionLike(unwrap(item)) ? unwrap(item) : functionOf(item))?.parameters ?? [];
			if (p && ts.isIdentifier(p.name) && !p.dotDotDotToken && binding(p)) either.set(p, binding(p));
		}
		ts.forEachChild(node, acceptBoth);
	}
	const ownFiles = validator.files.filter(file => !file.isDeclarationFile && !builtins?.isOwnedSource(file));
	if (!isOpen && ownFiles.some(js)) for (const file of ownFiles) guarded(file, () => acceptBoth(file));
	// An interface View { readonly [index: i32]: string; readonly length: i32 } can hold a list and a { length: i32 } the
	// result of match(). The length is an f64 behind such a type.
	const matches = !isOpen && ownFiles.some(file => /\b(match|exec)\b/.test(file.text)) ? ['RegExpMatchArray', 'RegExpExecArray'].map(name => checker.resolveName(name, undefined, ts.SymbolFlags.Type, false)).filter(Boolean).map(symbol => checker.getDeclaredTypeOfSymbol(symbol)) : [];
	function holdsList(type) {
		const field = !(type.flags & ts.TypeFlags.StringLike) && !type.isClass() && !isList(checker, type) && checker.getPropertyOfType(type, 'length');
		return !!field && annotated(checker.getNonNullableType(checker.getTypeOfSymbol(field))) === 'i32' &&
			(checker.getIndexInfosOfType(type).some(info => !(info.keyType.flags & ts.TypeFlags.String)) && checker.getPropertiesOfType(type).length === 1 || matches.some(item => checker.isTypeAssignableTo(item, type)));
	}
	function acceptLength(node) {
		const isAccess = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
		const isPattern = ts.isBindingElement(node) ? ts.isObjectBindingPattern(node.parent) : (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && isPatternTarget(node);
		const name = isPattern ? node.propertyName ?? node.name : node.name, key = ts.isElementAccessExpression(node) ? node.argumentExpression : name && ts.isComputedPropertyName(name) ? name.expression : undefined;
		const isLength = (isAccess && isValueRead(node) || isPattern) && (key ? keyTypes(checker, typeAt(key)).some(isLengthKey) : name.text === 'length');
		const owners = !isLength || js(node) ? [] : isPattern ? patternTypes(checker, node.parent) ?? [] : keyTypes(checker, checker.getNonNullableType(typeAt(node.expression)));
		if (owners.some(holdsList)) either.set(node, 'i32');
		ts.forEachChild(node, acceptLength);
	}
	if (!isOpen) for (const file of ownFiles) guarded(file, () => acceptLength(file));
	/** The number type that the program expects from a slot of an object pattern. */
	function slotKind(slot) {
		if (ts.isBindingElement(slot)) return ts.isIdentifier(slot.name) ? guarded(slot, () => infer(slot.name)) : undefined;
		let target = unwrap(ts.isPropertyAssignment(slot) ? slot.initializer : slot.name);
		if (ts.isBinaryExpression(target)) target = unwrap(target.left);
		return patternStores.get(target)?.from;
	}
	const outdated = isOpen ? [] : outdatedValues();
	return { outdated, either, lengthReads, openOperations, shares: !isOpen && isSharing(), literalKind, slotKind, searches, delegated, exactCalls, structuredCalls, inferredCallbackResults, appliedLists, indirectArguments, scriptValues, scriptUpdates, scriptCalls, scriptCopies, bindings, kinds, conversions, casts, operations, adapters, patternStores, patternLiterals, projected, callbacks, callbackReceivers, inferredSets, scalarIntrinsics, facts, constant, enumWidth, elementWidth: storedElement, mixed: [...conflicts.values()].flat().map(item => item.node), diagnostics: validator.diagnostics };
}
