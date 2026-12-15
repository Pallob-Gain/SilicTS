// SilicTS source-level numeric inference. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { evaluateStaticScalar, isStaticScalarExpression } from './static-values.mjs';

const K = ts.SyntaxKind;
// Distinguish a declared binary64 contract from TypeScript's widening of
// numeric literals to number. These facts never authorize an unchecked cast.
const INTEGER = 1, FRACTION = 2, DECLARED = 4, UNRESOLVED = 8;
const bitwise = new Set([K.AmpersandToken, K.BarToken, K.CaretToken, K.LessThanLessThanToken,
	K.GreaterThanGreaterThanToken, K.GreaterThanGreaterThanGreaterThanToken,
	K.AmpersandEqualsToken, K.BarEqualsToken, K.CaretEqualsToken, K.LessThanLessThanEqualsToken,
	K.GreaterThanGreaterThanEqualsToken, K.GreaterThanGreaterThanGreaterThanEqualsToken]);
const alternatives = new Set([K.BarBarToken, K.AmpersandAmpersandToken, K.QuestionQuestionToken]);
const mixed = facts => (facts & (INTEGER | FRACTION)) === (INTEGER | FRACTION);
const literal = n => Number.isInteger(n) ? INTEGER : FRACTION;
const numeric = type => type.kind === 'number' || type.kind === 'union' && type.items.every(numeric);
const annotated = node => node.type || ts.getJSDocType(node);

function unwrap(node) {
	while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
		ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
	return node;
}

function returnsOf(declaration) {
	const values = [];
	function visit(node) {
		if (ts.isReturnStatement(node)) {
			if (node.expression) values.push(node.expression);
		} else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
	}
	if (ts.isBlock(declaration.body)) visit(declaration.body);
	else values.push(declaration.body);
	return values;
}

// Join alternatives at stores, but propagate the result of arithmetic. A
// fractional operand selects floating arithmetic. An exact division of
// constants is handled by the same scalar evaluator as static initializers.
function arithmetic(op, left, right) {
	if (!left || !right) return 0;
	if ((left | right) & UNRESOLVED || mixed(left) || mixed(right)) return UNRESOLVED;
	if ((left | right) & FRACTION) return FRACTION;
	if ((left | right) & DECLARED) return DECLARED;
	// Division of two integers can produce either family. An explicit
	// binary64 input or an exactly folded expression is handled above.
	if (op === K.SlashToken || op === K.SlashEqualsToken || op === K.AsteriskAsteriskToken ||
		op === K.AsteriskAsteriskEqualsToken) return UNRESOLVED;
	return INTEGER;
}

export function checkNumericBindings(validator, declarations, report) {
	const { checker, types, assignments } = validator;
	// TypeScript can instantiate a new symbol at each receiver (including
	// inherited fields). All writes to that slot share its source declaration.
	const keyOf = symbol => symbol?.valueDeclaration ?? symbol;
	const stores = new Map();
	for (const [symbol, writes] of assignments) {
		const key = keyOf(symbol);
		if (!stores.has(key)) stores.set(key, []);
		stores.get(key).push(...writes);
	}
	const bindings = new Map(), pending = new Set(), returns = new Map();
	const destinations = new WeakSet();
	for (const node of declarations) {
		if (annotated(node) || !ts.isIdentifier(node.name)) continue;
		const symbol = types.symbol(node.name);
		if (!symbol) continue;
		const writes = stores.get(keyOf(symbol)) ?? [];
		let initial = node.initializer;
		if (ts.isBindingElement(node)) {
			// A binding pattern can carry an explicit annotation on its owner.
			const owner = node.parent.parent;
			if (!ts.isVariableDeclaration(owner) || annotated(owner) || !owner.initializer || node.dotDotDotToken) continue;
			const source = unwrap(owner.initializer);
			if (ts.isArrayBindingPattern(node.parent) && ts.isArrayLiteralExpression(source))
				initial = source.elements[node.parent.elements.indexOf(node)];
			else if (ts.isObjectBindingPattern(node.parent) && ts.isObjectLiteralExpression(source)) {
				const field = source.properties.find(p => p.name?.text === (node.propertyName ?? node.name).text);
				initial = field && ts.isPropertyAssignment(field) ? field.initializer : undefined;
			} else continue;
			if (!initial || !numeric(types.expression(node.name))) continue;
		}
		if (initial) {
			if (!numeric(types.expression(initial))) continue;
		} else {
			// TypeScript gives a bare let's write targets an evolving any.
			// Only replace those precise destinations when every store is a
			// direct numeric assignment. Reads still require a concrete type.
			if (!ts.isVariableDeclaration(node) || !(node.parent.flags & ts.NodeFlags.Let) ||
				!writes.length || !writes.every(w => ts.isBinaryExpression(w) &&
				w.operatorToken.kind === K.EqualsToken && ts.isIdentifier(w.left) &&
				numeric(types.expression(w.right)))) continue;
			for (const write of writes) destinations.add(write.left);
		}
		const binding = { node, initial, writes, facts: 0, users: new Set() };
		bindings.set(keyOf(symbol), binding);
		pending.add(binding);
	}

	const constants = new Map();
	function constant(node) {
		node = unwrap(node);
		if (constants.has(node)) return constants.get(node);
		let result;
		if (ts.isNumericLiteral(node)) result = Number(node.text);
		else if (ts.isIdentifier(node)) {
			result = checker.getTypeAtLocation(node).value;
			const binding = bindings.get(keyOf(types.symbol(node)));
			if (result === undefined && binding?.initial && !binding.writes.length && ts.isVariableDeclaration(binding.node)) {
				constants.set(node, undefined);
				result = constant(binding.initial);
			}
		}
		else if (isStaticScalarExpression(node) && !ts.isConditionalExpression(node)) {
			const inputs = ts.isBinaryExpression(node) ? [node.left, node.right] : [node.operand];
			if (inputs.every(input => typeof constant(input) === 'number')) {
				const value = evaluateStaticScalar(node, constant, message => { throw new Error(message); });
				if (typeof value === 'number') result = value;
			}
		}
		constants.set(node, result);
		return result;
	}

	// Memoize per worklist visit. An upstream binding can gain new facts
	// between visits, so its old result must not be reused on the next pass.
	const computed = new Map();
	function expression(node, user) {
		node = unwrap(node);
		if (computed.has(node)) return computed.get(node);
		computed.set(node, UNRESOLVED);
		const result = infer(node, user);
		computed.set(node, result);
		return result;
	}

	// A widened number[] from an inferred array literal is not an
	// explicit binary64 contract. For a dynamic index, join every slot.
	function arrayLiteral(node) {
		const seen = new Set();
		for (;;) {
			node = unwrap(node);
			if (ts.isArrayLiteralExpression(node)) return node;
			if (!ts.isIdentifier(node) || seen.has(node)) return;
			seen.add(node);
			const declaration = types.symbol(node)?.valueDeclaration;
			if (!declaration?.initializer || annotated(declaration) || stores.has(declaration)) return;
			node = declaration.initializer;
		}
	}
	function infer(node, user) {
		const read = value => expression(value, user);
		const join = items => items.reduce((facts, item) => facts | read(item), 0);
		if (ts.isConditionalExpression(node)) return read(node.whenTrue) | read(node.whenFalse);
		if (ts.isBinaryExpression(node)) {
			const op = node.operatorToken.kind;
			if (bitwise.has(op)) return INTEGER;
			if (alternatives.has(op)) return read(node.left) | read(node.right);
			if (op === K.CommaToken || op === K.EqualsToken) return read(node.right);
			const value = constant(node);
			if (typeof value === 'number') return literal(value);
			return arithmetic(op, read(node.left), read(node.right));
		}
		if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
			return node.operator === K.TildeToken ? INTEGER : read(node.operand);
		if (ts.isElementAccessExpression(node)) {
			const array = arrayLiteral(node.expression);
			if (array && array.elements.length && !array.elements.some(ts.isSpreadElement)) {
				const index = constant(node.argumentExpression);
				if (typeof index === 'number' && array.elements[index]) return read(array.elements[index]);
				if (types.expression(node.argumentExpression).kind === 'number') return join(array.elements);
			}
		}
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			const symbol = ts.isIdentifier(node) ? types.symbol(node) : validator.memberSymbol(node);
			const source = bindings.get(keyOf(symbol));
			if (source) {
				source.users.add(user);
				return source.facts;
			}
			const decl = symbol?.valueDeclaration;
			if (decl && ts.isPropertyAssignment(decl)) return read(decl.initializer);
		}
		if (ts.isCallExpression(node)) {
			const declaration = checker.getResolvedSignature(node)?.declaration;
			if (declaration?.body && !declaration.type && !ts.getJSDocReturnType(declaration)) {
				if (!returns.has(declaration)) returns.set(declaration, returnsOf(declaration));
				return join(returns.get(declaration));
			}
		}
		// The enclosing binding has an ordinary numeric result. Optional
		// reads on the left of ?? contribute only on the present edge.
		const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
		if (type.flags & ts.TypeFlags.NumberLiteral) return literal(type.value);
		if (type.isUnion() && type.types.every(t => t.flags & ts.TypeFlags.NumberLiteral))
			return type.types.reduce((bits, t) => bits | literal(t.value), 0);
		// A numeric parameter, typed method result or collection element
		// has a binary64 contract. It never grants an integer range proof.
		return numericRepresentation(type).exact ? DECLARED : UNRESOLVED;
	}

	// Destructuring assigns each target its own element, not the numeric
	// union of the entire right-hand side. Preserve literal positions.
	function projected(target, source, value, user) {
		target = unwrap(target);
		if (ts.isBinaryExpression(target) && target.operatorToken.kind === K.EqualsToken)
			return projected(target.left, source, value, user) |
				(possiblyMissing(value) ? projected(target.left, target.right, types.expression(target.right), user) : 0);
		const array = ts.isArrayLiteralExpression(target);
		if (!array && !ts.isObjectLiteralExpression(target)) {
			const symbol = ts.isShorthandPropertyAssignment(target.parent)
				? checker.getShorthandAssignmentValueSymbol(target.parent)
				: ts.isElementAccessExpression(target) ? validator.memberSymbol(target) : types.symbol(target);
			if (bindings.get(keyOf(symbol)) !== user) return 0;
			if (source) return expression(source, user);
			return typeFacts(value);
		}
		let facts = 0;
		for (const [i, part] of (array ? target.elements : target.properties).entries()) {
			if (ts.isOmittedExpression(part) || ts.isSpreadElement(part) || ts.isSpreadAssignment(part)) continue;
			const key = part.name?.text;
			const child = array ? part : ts.isPropertyAssignment(part) ? part.initializer : part.name;
			const item = source && array && ts.isArrayLiteralExpression(source) ? source.elements[i] : undefined;
			const field = item ? types.expression(item) : !value ? undefined :
				array ? types.element(value, i) : types.property(value, key, part)?.value;
			facts |= projected(child, item, field, user);
			if (part.objectAssignmentInitializer && possiblyMissing(field)) {
				const fallback = part.objectAssignmentInitializer;
				facts |= projected(child, fallback, types.expression(fallback), user);
			}
		}
		return facts;
	}
	function possiblyMissing(value) {
		return !value || value.kind === 'undefined' || value.kind === 'union' && value.items.some(possiblyMissing);
	}
	function typeFacts(value) {
		if (!value || value.kind === 'undefined' || value.kind === 'null') return 0;
		if (value.kind === 'union') return value.items.reduce((facts, item) => facts | typeFacts(item), 0);
		if (value.kind !== 'number') return UNRESOLVED;
		return value.literal === undefined ? DECLARED : literal(value.literal);
	}

	// Grow facts to a fixed point over references, back edges and closure
	// writes. No host or device code executes during this analysis.
	for (const binding of pending) {
		pending.delete(binding);
		computed.clear();
		const { node, initial, writes } = binding;
		let facts = binding.facts;
		if (initial) facts |= expression(initial, binding);
		for (const write of writes) {
			if (ts.isPrefixUnaryExpression(write) || ts.isPostfixUnaryExpression(write)) continue;
			if (ts.isForOfStatement(write)) {
				const element = types.iterationElement(types.expression(write.expression), !!write.awaitModifier);
				facts |= projected(write.initializer, undefined, element, binding);
				continue;
			}
			if (!ts.isBinaryExpression(write)) { facts |= UNRESOLVED; continue; }
			if (ts.isArrayLiteralExpression(unwrap(write.left)) || ts.isObjectLiteralExpression(unwrap(write.left))) {
				facts |= projected(write.left, unwrap(write.right), types.expression(write.right), binding);
				continue;
			}
			const op = write.operatorToken.kind;
			// One unconditional division in the same block has an exact
			// starting value. A loop or a closure may execute it repeatedly.
			if (op === K.SlashEqualsToken && initial && writes.length === 1 &&
				ts.isVariableDeclaration(node) && ts.isVariableStatement(node.parent.parent) &&
				ts.isExpressionStatement(write.parent) && write.parent.parent === node.parent.parent.parent &&
				node.end < write.pos) {
				const first = constant(initial), by = constant(write.right);
				if (typeof first === 'number' && typeof by === 'number') {
					facts |= literal(first / by);
					continue;
				}
			}
			const rhs = expression(write.right, binding);
			if (bitwise.has(op)) facts |= INTEGER;
			else if ([K.EqualsToken, K.BarBarEqualsToken, K.AmpersandAmpersandEqualsToken, K.QuestionQuestionEqualsToken].includes(op))
				facts |= rhs;
			else facts |= arithmetic(op, facts, rhs);
		}
		if (facts === binding.facts) continue;
		binding.facts = facts;
		for (const user of binding.users) pending.add(user);
	}
	for (const { node, facts } of bindings.values()) {
		if (!facts || facts & UNRESOLVED || mixed(facts)) report(node.name);
	}
	return destinations;
}
