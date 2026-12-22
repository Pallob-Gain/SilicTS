// SilicTS machine numeric expression checking. Project license not selected.
// Source facts only. The general soundness pass still owns nonnumeric and
// lifetime checks. Never use a TS arithmetic result ("number") as width proof.
import ts from 'typescript';
import { includesBigInt } from './bigint-comparisons.mjs';
import { analyzeNumericRanges, numericAccessorNames } from './numeric-ranges.mjs';
import { numericAdapter } from './numeric-adapters.mjs';
import { createNumericConstantResolver } from './numeric-constants.mjs';
import { admitsNumber, checkNumericConstraint, resolveNumericSignature } from './numeric-overloads.mjs';
import { inferConstantBindings, integralExpression, numericReturns } from './numeric-assignment.mjs';
import { commonType, constantType, defaultType, isFloat, resultType, underlyingType } from './numeric-rules.mjs';
import { presentType } from './optional-types.mjs';

const arithmetic = new Set(['+', '-', '*', '/', '%', '**', '<<', '>>', '>>>', '|', '&', '^']);
const relations = new Set(['<', '>', '<=', '>=', '==', '!=', '===', '!==']);
const choice = new Set(['&&', '||', '??']);
const mathOps = new Set(['floor', 'ceil', 'round', 'trunc', 'abs', 'sign', 'sqrt', 'sin', 'cos', 'tan',
	'log', 'exp', 'pow', 'min', 'max', 'clz32', 'imul']);
const numeric = t => !!(t?.flags & ts.TypeFlags.NumberLike);
const js = node => !!(node.flags & ts.NodeFlags.JavaScriptFile);
const isParam = type => !!(type?.flags & ts.TypeFlags.TypeParameter);
const unwrap = node => {
	while (node && ts.isParenthesizedExpression(node)) node = node.expression;
	return node;
};

export function machineExpressions(validator, declarations, options) {
	const { checker, types, program } = validator;
	const { pointer = 32, builtins } = options;
	const constant = createNumericConstantResolver(checker, { builtins });
	const kinds = new Map(), conversions = new Map(), casts = new Map(), operations = new Map(), adapters = new Map();
	const patternStores = new Map(), patternLiterals = new Set(), patternTargets = new Set();
	const callbacks = new Set(), callbackReceivers = new Map(), scalarIntrinsics = new WeakSet(), inferredSets = new Map();
	const appliedLists = new Set(), indirectArguments = new Map();
	const inferredCallbackResults = new WeakMap();
	const results = new Map(), contexts = new Map(), arrayKinds = new Map(), inProgress = new Set();
	const typeAt = node => presentType(checker, node);
	const symbolOf = node => types.symbol(node);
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
		if (type.isUnion()) {
			const members = new Set(type.types.map(annotated).filter(Boolean));
			if (members.size === 1) return [...members][0];
		}
	}
	const enumTypes = new Map();
	function enumKind(decl) {
		const symbol = symbolOf(decl.name);
		if (!enumTypes.has(symbol)) {
			const members = symbol.declarations.filter(ts.isEnumDeclaration).flatMap(d => [...d.members]);
			enumTypes.set(symbol, constant.underlyingType(members));
		}
		return enumTypes.get(symbol);
	}
	function declared(node) {
		if (!node?.type) return;
		const type = checker.getTypeFromTypeNode(node.type);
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
		if (ts.isLiteralTypeNode(annotation)) return constant.underlyingType([annotation]);
		if (ts.isUnionTypeNode(annotation) && annotation.types.every(ts.isLiteralTypeNode))
			return constant.underlyingType(annotation.types);
		return annotated(type);
	}
	// A numeric string index signature fixes the value width even when
	// TypeScript has erased the f64 alias. Keep dictionary keys as strings.
	// Explicit named properties and narrowed mixed slots retain their own
	// storage rules. Numeric sequence indices still use arrayElement.
	function dictionaryWidth(node, writing = false) {
		const owner = checker.getNonNullableType(typeAt(node.expression));
		const entry = checker.getIndexTypeOfType(owner, ts.IndexKind.String);
		// An absent dictionary key may read as undefined. On a numeric
		// store the declared slot still fixes the value's representation.
		const value = writing && entry ? checker.getNonNullableType(entry) : entry;
		if (!value || !checker.isTypeAssignableTo(value, checker.getNumberType())) return;
		const key = ts.isPropertyAccessExpression(node) ? node.name : unwrap(node.argumentExpression);
		if (ts.isElementAccessExpression(node) && !checker.isTypeAssignableTo(typeAt(key), checker.getStringType())) return;
		if ((ts.isPropertyAccessExpression(node) || ts.isStringLiteralLike(key)) &&
			checker.getPropertyOfType(owner, key.text)) return;
		const kind = annotated(value);
		if (kind && kind === annotated(typeAt(node))) return kind;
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
			|| checker.getContextualType(node)) return;
		if (!literalWidths.has(node)) {
			const terms = node.elements.map(item => constant(item));
			const width = terms.every(t => t && t.family !== 'floating') ? underlyingType(terms) : undefined;
			literalWidths.set(node, width);
		}
		return literalWidths.get(node);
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
	function leaf(node) {
		if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) {
			const kind = dictionaryWidth(node);
			if (kind) return kind;
		}
		// The preview SDK deliberately erases the f64 brand. Recover it
		// from a declared index signature or the verified typed array,
		// never from a widened arithmetic result in an untyped array.
		if (ts.isElementAccessExpression(node)) {
			const base = unwrap(node.expression);
			const array = symbolOf(base)?.valueDeclaration;
			if (array?.type && !ts.isFunctionLike(array))
				return annotated(indexType(checker.getTypeFromTypeNode(array.type)));
			if (builtins?.isType(typeAt(base), 'Float64Array')) return 'f64';
			const width = integerArrayWidth(base);
			if (width) return width;
		}
		const decl = symbolOf(node)?.valueDeclaration;
		if (decl && ts.isParameter(decl) && contexts.has(decl)) return contexts.get(decl);
		if (decl && ts.isVariableDeclaration(decl) && !decl.type && ts.isVariableDeclarationList(decl.parent)
			&& (decl.parent.flags & ts.NodeFlags.Const) && ts.isForOfStatement(decl.parent.parent)
			&& !decl.parent.parent.awaitModifier) {
			const width = integerArrayWidth(decl.parent.parent.expression);
			if (width) return width;
		}
		if (decl?.type && !ts.isFunctionLike(decl)) return declared(decl) ?? annotated(typeAt(node));
		if (ts.isCallExpression(node)) {
			const signature = checker.getResolvedSignature(node);
			if (signature?.declaration?.type) return removedIntegerWidth(node) ?? annotated(signature.getReturnType());
		}
	}
	const seeds = new Map();
	const bindings = guarded(undefined, () => inferConstantBindings(validator, declarations, {
		constant, builtins, typeOf: leaf, removedIntegerWidth, inferUninitialized: true, contexts, seeds,
	})) ?? new Map();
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
	function record(node, kind) {
		if (kind && kind !== 'bool') kinds.set(node, kind);
		return kind;
	}
	function convert(node, to, extra) {
		if (!to || !node) return;
		if (parameterValue(node) && (!extra?.mode || extra.mode === 'index')) return genericError(node);
		// An index can lose a fraction. Preserve the original value for 98121.
		const from = expression(node, extra?.mode === 'index' ? undefined : to);
		if (extra?.mode === 'index' && !isFloat(from)) return;
		if (from) conversions.set(node, { to, ...extra });
	}
	function generatorChannel(decl, index) {
		if (!decl?.asteriskToken || !decl.type) return;
		const iterator = checker.getTypeFromTypeNode(decl.type);
		if (iterator.objectFlags & ts.ObjectFlags.Reference)
			return annotated(checker.getTypeArguments(iterator)[index]);
	}
	function signatureResult(decl) {
		if (!decl) return;
		if (decl.asteriskToken) return generatorChannel(decl, 1);
		if (decl.type) {
			const t = checker.getTypeFromTypeNode(decl.type);
			return annotated(t) ?? annotated(checker.getPromisedTypeOfPromise(t));
		}
		return contexts.get(decl);
	}
	function returns(decl) {
		const declaredKind = signatureResult(decl);
		if (declaredKind || decl.type || !decl.body) return declaredKind;
		if (results.has(decl)) return results.get(decl);
		results.set(decl, undefined);
		const variants = numericReturns(decl.body).map(n => term(n)).filter(Boolean);
		const result = variants.length ? commonType(variants.map(t => typeof t === 'string' ? t : constantType(t)), { pointer }) : undefined;
		results.set(decl, result);
		return result;
	}
	// An entries() pair has two distinct widths. The numeric index signature
	// joins them and loses f64's identity, so project literal slots separately.
	function entrySlot(decl, index) {
		if (!decl || !ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent) ||
			!(decl.parent.flags & ts.NodeFlags.Const) || !ts.isForOfStatement(decl.parent.parent)) return;
		return projectedMember(decl.parent.parent.expression, 'entry')?.[index];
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
		const decl = member?.valueDeclaration;
		// Literal indexing resolves the same accessor as dot syntax. Its
		// inferred result (including f64) survives TypeScript's widening.
		if (decl && ts.isGetAccessorDeclaration(decl)) return binding(decl);
		// An optional field or a chain adds undefined, never another width.
		if (!decl?.type || ts.isFunctionLike(decl) ||
			!checker.isTypeAssignableTo(checker.getNonNullableType(typeAt(node)), checker.getNumberType())) return;
		return declared(decl);
	}
	// TS shows an f64 slot of a tuple as number, but it also infers number
	// for computed widths. Accept only a tuple type that the source wrote.
	// Follow aliases, elements and built-in accessors back to it.
	function written(node, type, seen = new Set()) {
		node = unwrap(node);
		if (!node || seen.has(node)) return false;
		seen.add(node);
		const mentions = (t, depth = 0) => t === type || depth < 8 && (t.isUnionOrIntersection() ? t.types :
			t.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t) : []).some(item => mentions(item, depth + 1));
		const noted = annotation => !!annotation && mentions(checker.getTypeFromTypeNode(annotation));
		const from = next => written(next, type, seen);
		const access = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
		if (ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) return from(node.expression);
		if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) return noted(node.type);
		if (ts.isConditionalExpression(node)) return from(node.whenTrue) && from(node.whenFalse);
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
			return from(node.left) && from(node.right);
		if (ts.isArrayLiteralExpression(node)) return !!node.elements.length && node.elements.every(from);
		if (ts.isSpreadElement(node)) return from(node.expression);
		if (ts.isNewExpression(node)) return !!node.typeArguments?.some(noted);
		if (ts.isCallExpression(node)) {
			const decl = checker.getResolvedSignature(node)?.declaration, callee = unwrap(node.expression);
			return noted(decl?.type) || !!decl?.type && !decl.typeParameters?.length &&
				(ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && from(callee.expression);
		}
		if (noted(node.type)) return true;
		if (ts.isVariableDeclaration(node))
			return from(node.initializer ?? (ts.isForOfStatement(node.parent.parent) ? node.parent.parent.expression : undefined));
		if (ts.isParameter(node)) {
			// An array method passes its receiver's elements to a callback.
			// The accumulator of reduce has a type of its own.
			const call = node.parent.parent, callee = ts.isCallExpression(call) && call.arguments[0] === node.parent && unwrap(call.expression);
			return callee && ts.isPropertyAccessExpression(callee) &&
				(callee.name.text !== 'reduce' || node.parent.parameters[0] !== node) && from(callee.expression);
		}
		if (ts.isBindingElement(node)) {
			const key = ts.isArrayBindingPattern(node.parent) ? String(node.parent.elements.indexOf(node)) : patternKey(node.propertyName ?? node.name);
			const field = key !== undefined && checker.getPropertyOfType(checker.getNonNullableType(typeAt(node.parent)), key);
			return noted(field?.valueDeclaration?.type) || from(node.parent.parent);
		}
		const decl = symbolOf(node)?.valueDeclaration;
		if (access) return noted(decl?.type) || from(decl?.initializer) || (!decl || !!decl.type) && from(node.expression);
		return !!decl && (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl)) && from(decl);
	}
	function memberWidth(source, holder, key, node) {
		const owner = checker.getNonNullableType(typeAt(holder)), field = checker.getPropertyOfType(owner, key);
		if (!checker.isTupleType(owner)) return assignedMember(holder, key, node) ?? declaredMember(holder, key, node) ?? inferredMember(field);
		const width = field && annotated(checker.getNonNullableType(checker.getTypeOfSymbol(field)));
		return width !== 'f64' || written(source, owner) ? width : undefined;
	}
	// A literal or constant key names a slot. Every key of a union must
	// name a slot of the same width.
	function namedSlot(node, base, index) {
		const type = typeAt(index);
		const [width, ...others] = ts.isStringLiteralLike(index) ? [memberWidth(base, base, index.text, node)] :
			(type.isUnion() ? type.types : [type]).map(item => item.isStringLiteral() || item.isNumberLiteral()
				? memberWidth(base, base, String(item.value), node) : undefined);
		return others.every(item => item === width) ? width : undefined;
	}
	// An unannotated literal behind an alias already has storage. TS may
	// widen its field to number even for an exact i32 or u64 initializer.
	function inferredMember(field) {
		const decl = field?.valueDeclaration;
		if (!decl || js(decl) || !(ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl)) ||
			checker.getContextualType(decl.parent)) return;
		return ts.isShorthandPropertyAssignment(decl) ?
			binding(checker.getShorthandAssignmentValueSymbol(decl)?.valueDeclaration) : expression(decl.initializer);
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
	function binding(decl) {
		if (!decl) return;
		if (bindings.has(decl)) return bindings.get(decl);
		if (contexts.has(decl)) return contexts.get(decl);
		if (decl.type) return declared(decl);
		if (ts.isGetAccessorDeclaration(decl)) return returns(decl);
		if (ts.isShorthandPropertyAssignment(decl) && !js(decl) && !checker.getContextualType(decl.parent)) {
			// A shorthand snapshots its source binding. TS widens the
			// property to number even when the binding has a known width.
			const source = checker.getShorthandAssignmentValueSymbol(decl)?.valueDeclaration;
			if (source && source !== decl) return binding(source);
		}
		if (ts.isBindingElement(decl) && !decl.initializer && !decl.dotDotDotToken &&
			ts.isObjectBindingPattern(decl.parent) && ts.isIdentifier(decl.name)) {
			const key = decl.propertyName ?? decl.name;
			const name = patternKey(key);
			if (name !== undefined) return declaredMember(decl.parent, name, decl.name);
		}
		if (ts.isBindingElement(decl) && !decl.initializer && !decl.dotDotDotToken &&
			ts.isArrayBindingPattern(decl.parent)) {
			const index = decl.parent.elements.indexOf(decl);
			const field = entrySlot(decl.parent.parent, index) ??
				(checker.isTupleType(checker.getNonNullableType(typeAt(decl.parent))) ? memberWidth(decl.parent.parent, decl.parent, String(index), decl.name) : undefined);
			if (field) return field;
		}
		if (ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) &&
			ts.isForOfStatement(decl.parent.parent)) {
			const iterable = decl.parent.parent.expression;
			if (decl.parent.parent.awaitModifier) {
				const width = settledElements(iterable);
				if (width) return width;
			}
			return projectedMember(iterable, 'cursor') ?? arrayElement(iterable) ?? annotated(typeAt(decl.name));
		}
		if (decl.initializer) {
			const kind = expression(decl.initializer);
			if (kind) bindings.set(decl, kind);
			return kind;
		}
		if (ts.isParameter(decl)) return annotated(typeAt(decl.name));
	}
	function term(node, destination) {
		return constant(node) ?? expression(node, destination);
	}
	function joined(nodes, destination, op) {
		const param = nodes.find(parameterValue);
		if (param && nodes.some(n => numeric(typeAt(n)) || types.nativeKind(typeAt(n)))) return genericError(param);
		const arms = nodes.map(n => term(n, destination)).filter(Boolean);
		if (!arms.length) return;
		const result = commonType(arms, { destination, pointer, op });
		for (const node of nodes) convert(node, result, { mode: 'common' });
		return result;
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
		if (right && relations.has(op) && operands.some(n => includesBigInt(typeAt(n)))) return;
		const x = term(left, destination), y = right && term(right, destination);
		if (!x || (right && !y)) {
			if (right && (eq || op === '==' || op === '!=')) literalWidth(x ? right : left, x ?? y);
			return;
		}
		const args = { pointer, destination, op };
		const a = typeof x === 'string' ? x : constantType(x, typeof y === 'string' ? y : undefined, args);
		const b = !right || typeof y === 'string' ? y : constantType(y, a, args);
		record(left, a);
		if (right) record(right, b);
		if ((op === '/' || op === '%') && y?.value === 0n && !isFloat(a))
			report(right, 98025, 'Constant integer divisor is zero.');
		const result = resultType(op, a, b, pointer, destination);
		operations.set(node, { op, left: a, right: b, result });
		if (result !== 'bool') return result;
	}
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
		if (width || !type) return width;
		// TS has already rounded large literals. Only use it as evidence
		// when every integral member can still be recovered exactly.
		const members = type.isUnion() ? type.types : [type];
		if (members.every(t => t.flags === ts.TypeFlags.NumberLiteral && Number.isFinite(t.value) &&
			(!Number.isInteger(t.value) || Number.isSafeInteger(t.value)))) return underlyingType(members);
	}
	function patternPlan(target, receiver, type) {
		const array = ts.isArrayLiteralExpression(target);
		patternTargets.add(target);
		if (array) arrayKinds.set(target, undefined);
		const literal = receiver && (array ? ts.isArrayLiteralExpression(receiver) : ts.isObjectLiteralExpression(receiver));
		const positional = literal && array && !receiver.elements.some(ts.isSpreadElement);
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
			const member = field ? checker.getTypeOfSymbolAtLocation(field, slot) : type &&
				(array ? indexType(type) : checker.getIndexTypeOfType(type, ts.IndexKind.String));
			const item = positional ? receiver.elements[index] : literal && !array && !receiver.properties.some(ts.isSpreadAssignment)
				? receiver.properties.find(p => patternKey(p.name) === key) : undefined;
			const source = !item || ts.isOmittedExpression(item) ? undefined :
				array ? item : ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) ? item.name : undefined;
			if (pattern(leaf)) {
				patternPlan(leaf, unwrap(source), member && checker.getNonNullableType(member));
				continue;
			}
			const to = ts.isShorthandPropertyAssignment(slot)
				? binding(checker.getShorthandAssignmentValueSymbol(slot)?.valueDeclaration) ?? expression(leaf)
				: expression(leaf);
			if (!to) {
				// A plain string, boolean or bigint is copied unchanged. Count
				// only proven compatible leaves in the synthetic-context exemption.
				if (source && typeAt(source).flags & (ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike) &&
					checker.isTypeAssignableTo(typeAt(source), typeAt(leaf))) proved++;
				continue;
			}
			const clampStore = clampedStore(leaf);
			if (fallback) {
				if (clampStore) clamp(fallback);
				else convert(fallback, to);
			}
			// A positional literal keeps each actual operand's width. For an
			// existing container, use the declared slot or the proven inferred
			// member/element width. Never cast shared storage to another layout.
			const from = source ? ts.isShorthandPropertyAssignment(item)
				? binding(checker.getShorthandAssignmentValueSymbol(item)?.valueDeclaration) ?? expression(source)
				: expression(source, to)
				: array ? (field ? tupleSlot(member) : receiver && arrayElement(receiver)) ?? annotated(member)
				: inferredMember(field) ?? binding(field?.valueDeclaration) ?? annotated(member);
			if (!from) continue;
			if (source && !conversions.has(source)) convert(source, from);
			const actual = source ? typeAt(source) : member;
			const mixed = actual?.isUnion() && actual.types.some(t => !numeric(t) && !types.nativeKind(t) &&
				!(fallback && (t.flags & ts.TypeFlags.Undefined)));
			patternStores.set(leaf, { from, to, source, mixed, clamp: clampStore });
			if (source && !mixed) { proved++; copied = true; }
		}
		if (literal && copied && proved === slots.length) patternLiterals.add(receiver);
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
			const target = expression(left) ?? ((ts.isElementAccessExpression(left) || ts.isPropertyAccessExpression(left))
				? dictionaryWidth(left, true) : undefined);
			if (target && clampedStore(left)) clamp(right);
			else convert(right, target);
			return target;
		}
		if (op?.endsWith('=') && arithmetic.has(op.slice(0, -1))) {
			const target = expression(left);
			const from = compute(node, op.slice(0, -1), left, right, target);
			if (target && from) conversions.set(node, { to: target, from, writeBack: true, ...(clampedStore(left) && { mode: 'clamp' }) });
			return target;
		}
		if (!arithmetic.has(op) && !relations.has(op)) return;
		if (op === '+' && typeAt(node).flags & ts.TypeFlags.StringLike) return;
		return compute(node, op, left, right, destination);
	}
	function indexType(type) {
		if (checker.isArrayType(type)) return checker.getTypeArguments(type)[0];
		// The generated SDK brands its numeric index as int. TypeScript's
		// Number lookup alone can miss that index signature.
		return checker.getIndexTypeOfType(type, ts.IndexKind.Number) ??
			checker.getIndexInfosOfType(type).find(info => types.nativeKind(info.keyType))?.type;
	}
	// For an inferred matrix, TS presents each row as number[] even when
	// every fresh literal row stores i32. Follow a const binding only when
	// the matrix itself is consumed exclusively by for-of statements.
	const rowKinds = new Map();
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
	function arrayElement(node, infer = false) {
		node = unwrap(node);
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
			['map','filter'].includes(node.expression.name.text) && checker.isArrayType(typeAt(node))) {
			// Only the builtin callback projections below can establish a result
			// width when TypeScript presents its arithmetic callback as number.
			expression(node);
		}
		if (arrayKinds.has(node)) return arrayKinds.get(node);
		// TS widens an inferred array result to number[]. Returning an
		// existing array preserves its backing, including its element width.
		// Follow only a directly resolved function with no declared result.
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && checker.isArrayType(typeAt(node))) {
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
		if (receiver && checker.isArrayType(typeAt(receiver))) return arrayElement(receiver);
		if (declaration && checker.isArrayType(typeAt(node))) {
			// A property of an inferred record retains the array's backing.
			// TypeScript widens both {values} and {data: values} to number[],
			// even when the underlying array stores i32. Respect explicit
			// contextual widths and break cycles through recursive producers.
			if ((ts.isPropertyAssignment(declaration) || ts.isShorthandPropertyAssignment(declaration)) &&
				!js(declaration) && !checker.getContextualType(declaration.parent)) {
				const source = ts.isPropertyAssignment(declaration) ? declaration.initializer :
					checker.getShorthandAssignmentValueSymbol(declaration)?.valueDeclaration?.name;
				if (source && source !== node && ts.isExpression(source)) {
					arrayKinds.set(node, undefined);
					const width = arrayElement(source);
					arrayKinds.set(node, width);
					return width;
				}
			}
			const projected = rowElement(declaration);
			if (projected) return projected;
		}
		if (declaration && !declaration.type && declaration.initializer) {
			const init = unwrap(declaration.initializer);
			if (ts.isArrayLiteralExpression(init) || ts.isCallExpression(init) && declaration.parent.flags & ts.NodeFlags.Const)
				return arrayElement(init);
		}
		if (ts.isArrayLiteralExpression(node)) {
			const context = !infer && checker.getContextualType(node);
			if (context && checker.isTupleType(context)) {
				// A fixed tuple has a separate destination per slot. A rest
				// or spread has no fixed indexing proof here; use the existing
				// contextual and soundness checks instead of joining its slots.
				arrayKinds.set(node, undefined);
				if (context.target?.elementFlags?.some(flag => flag & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) ||
					node.elements.some(ts.isSpreadElement)) return;
				const slots = checker.getTypeArguments(context).map(tupleSlot);
				for (const [i, item] of node.elements.entries()) {
					if (slots[i] && !ts.isOmittedExpression(item)) convert(item, slots[i]);
				}
				const common = slots[0] && slots.every(kind => kind === slots[0]) ? slots[0] : undefined;
				arrayKinds.set(node, common);
				return common;
			}
			const to = context ? annotated(indexType(context)) : undefined;
			// An element copied from a spread contributes its actual storage
			// kind to the common type. Break cycles in self-referential input.
			arrayKinds.set(node, undefined);
			const items = node.elements.filter(e => !ts.isOmittedExpression(e));
			const terms = items.map(n => ts.isSpreadElement(n) ? arrayElement(n.expression) : term(n, to)).filter(Boolean);
			const integerConstants = terms.length && terms.every(t => typeof t !== 'string' && t.family !== 'floating');
			const kind = to ?? (integerConstants ? underlyingType(terms) : terms.length ? commonType(terms, { pointer }) : undefined);
			arrayKinds.set(node, kind);
			if (kind) for (const item of node.elements) {
				if (ts.isSpreadElement(item)) {
					const from = arrayElement(item.expression);
					if (from) conversions.set(item, { mode: 'copy', from, to: kind });
				} else if (!ts.isOmittedExpression(item)) convert(item, kind);
			}
			return kind;
		}
		return annotated(indexType(checker.getNonNullableType(typeAt(node))));
	}
	const signatureTools = { constructorProjections: options.constructorProjections, checker, annotated, builtins, term, arrayElement, indexType, pointer, report, symbolOf, seeds, contexts, projectedMember, returns, binding };
	const projected = new Map();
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
				const widths = node.elements.map(item => projectedMember(item, 'awaited'));
				return widths.length && widths.every(width => width === widths[0]) ? widths[0] : undefined;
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
		if (signatures.length !== 1 || signatures[0].typeParameters?.length || !args.length ||
			ts.isSpreadElement(args[0])) return;
		const signature = signatures[0], target = signature.declaration;
		if (!target || js(target)) return;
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
		const slots = [];
		let index = 0, spread = false;
		for (const [i, value] of values.entries()) {
			if (ts.isOmittedExpression(value)) return;
			if (ts.isSpreadElement(value)) {
				spread = true;
				const count = stored(value.expression, index);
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
		// Existing containers keep the full shared-storage check above.
		// TS widens their inferred members to number, so only re-check the
		// by-value conversions and fresh literals against individual slots.
		const checked = slots.filter(({ value, width }) => width || pattern(value) ||
			(typeAt(value).flags & (ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike |
				ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
		indirectArguments.set(node, checked);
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
		// In new Set([1, 2]), TypeScript widens the element to number.
		// Resolve the constructor with the machine width before checking
		// consumers, so aliases, .add() and .has() agree on the same type.
		if (ts.isNewExpression(node) && args.length === 1 && !node.typeArguments?.length &&
			decl?.parent?.name?.text === 'SetConstructor' && builtins?.isOwnedSource(decl.getSourceFile()) &&
			ts.isArrayLiteralExpression(args[0]) && builtins.isType(typeAt(node), 'Set')) {
			const type = checker.getTypeArguments(typeAt(node))[0];
			const kind = arrayElement(args[0]);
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
			if (kind && kind !== 'f64') {
				if (type?.flags === ts.TypeFlags.Number)
					options.constructorProjections?.set(node, { declaration: decl, argumentsText: kind });
				else if (type && types.nativeKind(type) === kind) inferredSets.set(node, { name: kind });
			}
		}
		// A fresh collection initializer has no pre-existing aliases. Convert each
		// literal slot to its declared storage type, keeping the two halves of a
		// Map pair independent (including exact 64-bit keys).
		if (ts.isNewExpression(node) && args.length === 1 && node.typeArguments?.length &&
			decl && builtins?.isOwnedSource(decl.getSourceFile())) {
			const owner = decl.parent?.name?.text, list = unwrap(args[0]);
			if ((owner === 'MapConstructor' || owner === 'SetConstructor') && ts.isArrayLiteralExpression(list)) {
				const kinds = node.typeArguments.map(t => annotated(checker.getTypeFromTypeNode(t)));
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
		// Inference of Promise.resolve(x) widens primitive literals in the
		// TypeScript view. Retain the exact slot width across await and then.
		// Explicit type arguments continue through normal boundary checks.
		if (prop && args.length === 1 && !node.typeArguments && types.intrinsic(callee, 'promise-resolve')) {
			const kind = expression(args[0]);
			if (kind) {
				projected.set(node, { awaited: kind });
				return;
			}
		}
		// Promise<T> gives its fulfillment callback the exact settled T.
		// Recover it before TypeScript widens an inferred literal or chain.
		const promiseMethod = prop && holder === 'Promise' && builtins.isType(typeAt(prop.expression), 'Promise');
		const handler = promiseMethod && name === 'then' && args[0] && unwrap(args[0]);
		const fulfilled = handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler));
		if (fulfilled) {
			callbacks.add(handler);
			const param = handler.parameters[0];
			if (param && !param.type && !param.initializer && !param.dotDotDotToken &&
				ts.isIdentifier(param.name) && !ts.getJSDocType(param)) {
				const kind = projectedMember(prop.expression, 'awaited') ??
					annotated(checker.getPromisedTypeOfPromise(typeAt(prop.expression)));
				if (kind) contexts.set(param, kind);
			}
		}
		const ordinaryCallback = ['Array','ReadonlyArray'].includes(holder) &&
			['map','filter','reduce','forEach','some','every','find','findIndex'].includes(name);
		const arrayCallback = (ordinaryCallback ||
			['Set','ReadonlySet'].includes(holder) && name === 'forEach') && args[0] && unwrap(args[0]);
		const inline = arrayCallback && (ts.isFunctionExpression(arrayCallback) || ts.isArrowFunction(arrayCallback));
		if (inline) {
			callbacks.add(arrayCallback);
			const receiver = arrayCallback.parameters[name === 'reduce' ? 3 : 2];
			if (prop && receiver && !receiver.type && !receiver.initializer && !receiver.dotDotDotToken &&
				(checker.isArrayType(typeAt(prop.expression)) || builtins.isType(typeAt(prop.expression), 'Set')) &&
				ts.isIdentifier(receiver.name) && !ts.getJSDocType(receiver)) callbackReceivers.set(receiver, prop.expression);
			// An unannotated array literal is widened by TS to number[] even
			// when its elements are machine integers. The callback receives
			// that exact element, independently of its accumulator or output.
			const current = arrayCallback.parameters[name === 'reduce' ? 1 : 0];
			if (prop && (holder === 'Array' || holder === 'ReadonlyArray') && current && !current.type && !current.initializer && !current.dotDotDotToken &&
				ts.isIdentifier(current.name) && !ts.getJSDocType(current) &&
				typeAt(current.name).flags === ts.TypeFlags.Number) {
				const width = arrayElement(prop.expression);
				if (width) {
					contexts.set(current, width);
					// With no seed, reduce uses the first array element as
					// the accumulator and the callback returns the same T.
					if (name === 'reduce' && args.length === 1 && !arrayCallback.type &&
						!arrayCallback.parameters[0].type) {
						contexts.set(arrayCallback.parameters[0], width);
						contexts.set(arrayCallback, width);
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
		const resolved = resolveNumericSignature(node, signature, signatureTools);
		const indirect = holder === 'Function' && (name === 'call' || name === 'apply') &&
			indirectNumbers(node, prop.expression, name, args);
		const owned = decl && builtins?.isOwnedSource(decl.getSourceFile());
		// IteratorResult<T, undefined> is a union. Its synthetic value
		// property has no single declaration, so carry the source width
		// through native cursors and their immutable aliases.
		if (owned && (name === 'keys' || name === 'values') && builtins.isType(typeAt(node), 'ArrayIterator'))
			resolved.cursor = name === 'keys' ? 'i32' : arrayElement(prop.expression);
		if (owned && name === 'entries' && builtins.isType(typeAt(node), 'ArrayIterator'))
			resolved.entry = ['i32', arrayElement(prop.expression)];
		if (owned && name === 'next' && builtins.isType(typeAt(prop.expression), 'ArrayIterator'))
			resolved.value = projectedMember(prop.expression, 'cursor');
		// Thread.spawn transfers the worker's exact result without changing
		// numeric widths. Only follow the canonical methods and immutable aliases.
		if (prop && name === 'spawn' && types.intrinsic(callee, 'thread-spawn') && !node.typeArguments &&
			args[0] && !args[0].type && (ts.isArrowFunction(args[0]) || ts.isFunctionExpression(args[0])) &&
			!args[0].asteriskToken && !checker.getContextualType(node)) {
			const worker = args[0], payload = checker.getTypeArguments(typeAt(node))[0];
			if (payload === checker.getNumberType()) resolved.worker = { width: returns(worker) };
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
			// A second handler can introduce a different fulfillment type.
			// Never project only one arm through such a merge.
			if (fulfilled && args.length === 1 && !node.typeArguments &&
				numeric(checker.getPromisedTypeOfPromise(typeAt(node))))
				resolved.awaited = returns(handler);
			if (name === 'finally' || (!args.length && (name === 'then' || name === 'catch')))
				resolved.awaited = projectedMember(prop.expression, 'awaited');
		}
		if (resolved.state) resolved.value = resolved.state;
		if (resolved.awaited || resolved.value || resolved.cursor || resolved.entry || resolved.worker || resolved.settledFields) projected.set(node, resolved);
		if (inline && name === 'map' && !node.typeArguments && numeric(indexType(typeAt(node)))) {
			const element = returns(arrayCallback);
			if (element) arrayKinds.set(node, element);
		}
		// TS widens an inferred array to number[]. Preserve the storage
		// type on all callback edges, including a named function's input.
		// Only an unseeded reducer uses the element as its accumulator.
		const width = ordinaryCallback && prop && indexType(typeAt(prop.expression))?.flags === ts.TypeFlags.Number
			? arrayElement(prop.expression) : undefined;
		const reduction = ordinaryCallback && name === 'reduce'
			? (args.length === 1 ? width : resolved.destinations.get(args[1])) : undefined;
		const slots = width || reduction ? {
			inputs: name === 'reduce' ? [reduction, width] : [width],
			output: name === 'map' ? arrayKinds.get(node) : reduction,
		} : undefined;
		if (width && name === 'filter') arrayKinds.set(node, width);
		if (resolved.copy) {
			conversions.set(args[0], resolved.copy);
			const source = ts.skipParentheses(args[0]);
			if (ts.isArrayLiteralExpression(source)) {
				arrayKinds.set(source, resolved.copy.to);
				for (const element of source.elements) {
					if (ts.isOmittedExpression(element) || ts.isSpreadElement(element)) continue;
					if (resolved.copy.clamped) clamp(element);
					else convert(element, resolved.copy.to);
				}
			}
		}
		const params = signature.getParameters();
		const search = owned && ['indexOf', 'lastIndexOf', 'includes'].includes(name);
		// The TypeScript rest signature for an inferred integer list is
		// number[]. A push must use the width of the existing elements or
		// later reads through aliases and live cursors will see mixed tags.
		const itemWidth = holder === 'Array' && prop && ['push','unshift','splice','fill'].includes(name) &&
			checker.isArrayType(typeAt(prop.expression)) && indexType(typeAt(prop.expression))?.flags === ts.TypeFlags.Number
			? arrayElement(prop.expression) : undefined;
		for (const [i, arg] of args.entries()) {
			if (indirect && (i > 0 || indirect.receiverType)) continue;
			const j = Math.min(i, params.length - 1), p = params[j];
			if (!p) continue;
			if (i === 0 && conversions.get(arg)?.mode === 'copy') continue;
			if (i === 0 && owned && name === 'fill' && decl.parent?.name?.text === 'Uint8ClampedArray') {
				clamp(arg);
				continue;
			}
			if (search && i === 0) {
				const element = arrayElement(prop.expression);
				if (element) conversions.set(arg, { to: element, mode: 'search' });
				continue;
			}
			// TypeScript omits the explicit receiver from getParameters().
			const first = decl?.parameters?.[0]?.name;
			const formal = decl?.parameters?.[j + (first && ts.isIdentifier(first) && first.text === 'this' ? 1 : 0)];
			let type = resolved.storage.get(arg) ?? checker.getTypeOfSymbolAtLocation(p, arg);
			if (formal?.dotDotDotToken) type = indexType(type) ?? type;
			const dateValue = i === 0 && ts.isNewExpression(node) && owned && decl.parent?.name?.text === 'DateConstructor'
				&& (numeric(typeAt(arg)) || types.nativeKind(typeAt(arg)));
			const store = name === 'fill' ? i === 0 : name !== 'splice' || i >= 2;
			const to = dateValue ? 'f64' : (store && itemWidth || resolved.destinations.get(arg)) ?? annotated(type);
			if (to && formal?.dotDotDotToken && ts.isSpreadElement(arg)) {
				const from = arrayElement(arg.expression);
				if (from) conversions.set(arg, { mode: 'copy', from, to });
			} else if (formal?.initializer && !formal.type) {
				convertDefault(formal, arg);
			} else if (to) convert(arg, to);
			else {
				const immediate = i === 0 && owned && prop &&
					['map','filter','reduce','forEach','some','every','find','findIndex'].includes(name) &&
					!!arrayElement(prop.expression);
				const clampedMap = immediate && name === 'map' && decl.parent?.name?.text === 'Uint8ClampedArray';
				matchStorage(arg, type, true, immediate, clampedMap, immediate ? slots : undefined);
			}
		}
		if (indirect?.result) return indirect.result;
		if (name === 'pop' || name === 'shift') {
			const removed = removedIntegerWidth(node);
			if (removed) return removed;
		}
		if (resolved.kind) return resolved.kind;
		if (reduction) return reduction;
		if (inline && name === 'reduce' && args.length === 1 && contexts.has(arrayCallback))
			return contexts.get(arrayCallback);
		if (decl?.body && !decl.type && !js(decl)) return returns(decl);
		const value = annotated(signature.getReturnType());
		return value && decl && js(decl) ? 'f64' : value;
	}
	function infer(node, destination) {
		if (js(node)) {
			const t = typeAt(node);
			if (numeric(t) || types.nativeKind(t)) return 'f64';
			return;
		}
		if (ts.isPropertyAccessExpression(node) || ts.isIdentifier(node)) {
			const member = symbolOf(node)?.valueDeclaration;
			if (member && ts.isEnumMember(member)) return enumKind(member.parent);
		}
		const c = constant(node);
		if (c) return destination ?? defaultType(c);
		if (ts.isBinaryExpression(node)) return binary(node, destination);
		if (ts.isConditionalExpression(node)) return joined([node.whenTrue, node.whenFalse], destination, '?:');
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) return call(node, destination);
		if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return expression(node.expression, destination);
		if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) {
			const from = expression(node.expression), to = declared(node);
			if (from && to && from !== to) report(node, 98024, 'Use an explicit conversion to change a numeric type.');
			if (!to) matchStorage(node.expression, checker.getTypeFromTypeNode(node.type));
			return from;
		}
		if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
			const op = ts.tokenToString(node.operator);
			if (op === '++' || op === '--') {
				const to = expression(node.operand);
				if (to) conversions.set(node, { to, from: resultType(op[0], to, 'i32', pointer), writeBack: true,
					...(clampedStore(node.operand) && { mode: 'clamp' }) });
				return to;
			}
			if (op === '+' || op === '-' || op === '~') return compute(node, op, node.operand, undefined, destination);
		}
		if (ts.isElementAccessExpression(node)) {
			const base = unwrap(node.expression), index = unwrap(node.argumentExpression);
			if (ts.isIdentifier(base) && ts.isNumericLiteral(index) && (index.text === '0' || index.text === '1')) {
				const field = entrySlot(symbolOf(base)?.valueDeclaration, Number(index.text));
				if (field) return field;
			}
			const field = namedSlot(node, base, index);
			if (field) return field;
			const width = dictionaryWidth(node);
			if (width) return width;
			const element = arrayElement(node.expression);
			if (element) {
				convert(node.argumentExpression, 'i32', { mode: 'index' });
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
			const decl = symbolOf(node)?.valueDeclaration;
			if (decl && (!ts.isFunctionLike(decl) || ts.isGetAccessorDeclaration(decl))) {
				const kind = binding(decl) ?? (decl.type && annotated(typeAt(node)));
				if (kind) return kind;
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
			if (numeric(input) || types.nativeKind(input)) return expression(node.expression);
			return projectedMember(node.expression, 'awaited') ?? annotated(typeAt(node));
		}
		const type = typeAt(node);
		return types.nativeKind(ts.isOptionalChain(node) ? checker.getNonNullableType(type) : type);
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
			return annotated(actual);
		}
		const a = type(left), b = type(right);
		const x = slot(left, a), y = slot(right, b);
		if (x && y) return x === y ? undefined : 98019;
		return mismatch(a, b, at, seen);
	}
	function resultMismatch(left, right, at, seen) {
		const a = left.getReturnType(), b = right.getReturnType();
		const promise = builtins?.isType(a, 'Promise') && builtins.isType(b, 'Promise');
		function slot(signature, type) {
			const decl = signature.declaration;
			if (decl?.body && !decl.type && !js(decl) && (promise || annotated(type))) {
				const inferred = returns(decl);
				if (inferred) return inferred;
			}
			return annotated(promise ? checker.getTypeArguments(type)[0] : type);
		}
		const x = slot(left, a), y = slot(right, b);
		if (x && y) return x === y ? undefined : 98020;
		return mismatch(a, b, at, seen);
	}
	// Conversion changes a value, never an existing piece of shared storage.
	// Compare recursively, memoizing type pairs so recursive records terminate.
	function mismatch(source, target, at, seen = new Map()) {
		if (!source || !target || source === target) return;
		const a = annotated(source), b = annotated(target);
		if (a || b) return a && b && a !== b ? 98019 : undefined;
		if (!(source.flags & ts.TypeFlags.Object) || !(target.flags & ts.TypeFlags.Object)) return;
		if (seen.get(source)?.has(target)) return;
		if (!seen.has(source)) seen.set(source, new Set());
		seen.get(source).add(target);
		const s = source.getCallSignatures(), t = target.getCallSignatures();
		for (const ref of t) {
			const actual = s.find(sig => sig.parameters.length === ref.parameters.length) ?? s[0];
			if (!actual) continue;
			for (const [i, p] of actual.parameters.entries()) {
				if (!ref.parameters[i]) continue;
				if (memberMismatch(p, ref.parameters[i], at, seen)) return 98020;
			}
			if (resultMismatch(actual, ref, at, seen)) return 98020;
		}
		if (source.target && target.target && source.target === target.target) {
			const args = checker.getTypeArguments(source), expected = checker.getTypeArguments(target);
			for (const [i, type] of expected.entries()) {
				const code = mismatch(args[i], type, at, seen);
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
	function matchStorage(node, target, argument = false, ephemeral = false, clampedMap = false, slots) {
		if (!target || !node) return;
		node = unwrap(node);
		if (numericParameter(target) && (numeric(typeAt(node)) || types.nativeKind(typeAt(node)))) return genericError(node);
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
			const callback = target.getCallSignatures()[0];
			if (!callback) return;
			// An inferred callback field can have a widened number signature
			// in TypeScript even though its actual return slot is a machine
			// integer. Preserve the defining implementation's width on writes.
			const decl = callback.declaration;
			const inferred = !slots?.output && !clampedMap && !node.type && decl?.body && !decl.type && !decl.asteriskToken &&
				!ts.getModifiers(decl)?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)
				? returns(decl) : undefined;
			if (inferred && !contexts.has(node)) inferredCallbackResults.set(node, inferred);
			const result = slots?.output ?? inferred ?? annotated(callback.getReturnType());
			const explicitResult = node.type && checker.getTypeFromTypeNode(node.type);
			let differs = explicitResult && ((slots?.output && annotated(explicitResult) !== result) ||
				mismatch(explicitResult, callback.getReturnType(), node));
			// A clamped destination rounds the result once, at the store.
			if (result && !clampedMap && !node.type && !contexts.has(node)) contexts.set(node, result);
			for (const [i, p] of node.parameters.entries()) {
				const formal = callback.parameters[i];
				if (!formal) continue;
				const type = checker.getTypeOfSymbolAtLocation(formal, node);
				const width = slots?.inputs[i] ?? annotated(type);
				if (p.type) {
					const explicit = checker.getTypeFromTypeNode(p.type);
					differs ||= (slots?.inputs[i] && annotated(explicit) !== width) || mismatch(explicit, type, p);
				} else if (width && !contexts.has(p)) contexts.set(p, width);
			}
			if (clampedMap && !node.type && result && returns(node) && returns(node) !== result) differs = true;
			if (!differs) return;
			if (!ephemeral) return report(node, 98020, 'Explicit callback types must match their stored signature.');
			// A built-in synchronous array call can adapt a numeric callback.
		}
		// Literals create fresh storage only at the literal level. A nested
		// array or function reference is still shared with its original owner.
		if (ts.isObjectLiteralExpression(node)) {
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
					const original = field.valueDeclaration.initializer ?? field.valueDeclaration.name;
					if (!conversions.has(original)) convert(original, width);
					bindings.set(item, width);
					convert(value, width);
				} else if (annotated(type)) convert(value, annotated(type));
				else matchStorage(value, type);
			}
			return;
		}
		if (ts.isArrayLiteralExpression(node)) {
			const element = indexType(target);
			if (element && !annotated(element)) {
				for (const [i, item] of node.elements.entries()) {
					if (ts.isOmittedExpression(item)) continue;
					if (ts.isSpreadElement(item)) {
						const code = mismatch(indexType(typeAt(item.expression)), element, item);
						if (code) report(item, code, 'A spread cannot change the numeric storage of shared elements.');
					} else matchStorage(item, checker.isTupleType(target) ? checker.getTypeArguments(target)[i] : element);
				}
			}
			return;
		}
		const source = typeAt(node);
		if (builtins?.isType(source, 'Promise') && builtins.isType(target, 'Promise')) {
			const actual = projectedMember(node, 'awaited');
			const expected = annotated(checker.getPromisedTypeOfPromise(target));
			if (actual && expected) {
				if (actual !== expected) report(node, 98019, 'An existing Promise cannot change its fulfillment width.');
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
		const adapted = callback && (callback.parameters.some((p, i) => slots.inputs[i] &&
			slots.inputs[i] !== annotated(checker.getTypeOfSymbolAtLocation(p, node))) ||
			(slots.output && slots.output !== annotated(callback.getReturnType())));
		const code = adapted ? 98020 : mismatch(source, target, node);
		if (code === 98020 && argument) {
			const adapter = numericAdapter(node, symbolOf(node)?.valueDeclaration, source, target, ephemeral,
				{ checker, annotated, returns, types, clampedMap, slots, contexts });
			if (adapter) {
				adapters.set(node, adapter);
				return;
			}
		}
		if (code) report(node, code, code === 98020 ? 'Stored functions and overrides must have identical numeric signatures.'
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
		// Both halves of a table entry have the width their uses see.
		if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && !node.initializer && !node.dotDotDotToken &&
			ts.isArrayBindingPattern(node.parent) && ts.isVariableDeclaration(node.parent.parent) &&
			ts.isForOfStatement(node.parent.parent.parent.parent)) record(node.name, binding(node) ?? annotated(typeAt(node.name)));
		if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node)) {
			if (!ts.isIdentifier(node.name)) return;
			const target = binding(node);
			if (target) {
				bindings.set(node, target);
				record(node.name, target);
				if (node.initializer) convert(node.initializer, target, { inferred: !node.type });
			} else if (node.initializer && node.type) matchStorage(node.initializer, checker.getTypeFromTypeNode(node.type));
		}
		if (ts.isPropertyAssignment(node) && !patternTargets.has(node.parent) && !patternLiterals.has(node.parent) ||
			ts.isJsxExpression(node) && ts.isJsxAttribute(node.parent) && node.expression) {
			const value = ts.isJsxExpression(node) ? node.expression : node.initializer;
			const contextual = checker.getContextualType(value);
			convert(value, bindings.get(node) ?? annotated(contextual));
		}
		if (ts.isArrayLiteralExpression(node)) arrayElement(node);
		if (ts.isCaseClause(node)) {
			// A case compares like ===. A literal takes the width of the value.
			const kind = expression(node.parent.parent.expression), value = constant(node.expression);
			if (kind && value) record(node.expression, constantType(value, kind, { pointer, op: '===' }));
			else literalWidth(node.parent.parent.expression, value);
		}
		if (ts.isYieldExpression(node) && !node.asteriskToken && node.expression)
			convert(node.expression, generatorChannel(ts.findAncestor(node, ts.isFunctionLike), 0));
		if (ts.isFunctionLike(node) && node.body && !ts.isBlock(node.body)) {
			const to = returns(node);
			if (to) convert(node.body, to, { inferred: !signatureResult(node) });
			else if (node.type) matchStorage(node.body, checker.getTypeFromTypeNode(node.type));
		}
		if (ts.isReturnStatement(node) && node.expression) {
			const owner = ts.findAncestor(node, ts.isFunctionLike);
			if (owner) {
				const to = returns(owner);
				if (to) convert(node.expression, to, { inferred: !signatureResult(owner) });
				else if (owner.type) matchStorage(node.expression, checker.getTypeFromTypeNode(owner.type));
			}
		}
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			!pattern(node.left) && !expression(node.left)) matchStorage(node.right, typeAt(node.left));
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
	function walk(node) {
		guarded(node, () => check(node));
		ts.forEachChild(node, walk);
	}
	for (const file of validator.files) {
		if (builtins?.isOwnedSource(file) || file.isDeclarationFile && /(?:^|[\\/])node_modules[\\/]/.test(file.fileName)) continue;
		walk(file);
	}
	const facts = new Map();
	if (!validator.diagnostics.length && options.ranges !== false) {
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
	return { inferredCallbackResults, appliedLists, indirectArguments, bindings, kinds, conversions, casts, operations, adapters, patternStores, patternLiterals, projected, callbacks, callbackReceivers, inferredSets, scalarIntrinsics, facts, constant, diagnostics: validator.diagnostics };
}
