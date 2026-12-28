// SilicTS types of new literals beside existing containers. Project license not selected.
import ts from 'typescript';
import { numericReturns } from './numeric-assignment.mjs';
import { elementType } from './pattern-members.mjs';
import { isScriptRead, isTarget } from './script-numbers.mjs';

const choice = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);
const isChoice = node => ts.isBinaryExpression(node) && choice.has(node.operatorToken.kind);
export const isLiteral = node => ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node);

const writes = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken,
	ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
/** An assignment to one name, member or element in a typed source. */
export const assigns = node => ts.isBinaryExpression(node) && writes.has(node.operatorToken.kind) &&
	!(node.flags & ts.NodeFlags.JavaScriptFile) && !isLiteral(ts.skipParentheses(node.left));
/** (list = [1, 2]).at(-1) reads the new literal that it has just stored. */
export const isFresh = node => isLiteral(node) || assigns(node) && alternatives(node.right).some(isFresh);

/** The values that a?b:c, a??b, a||b or a&&b can have. A JSDoc cast in a
 * script declares the type of its value. */
export function alternatives(node) {
	while (ts.isParenthesizedExpression(node) && !isScriptRead(node) && !ts.getJSDocTypeTag(node)) node = node.expression;
	if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse].flatMap(alternatives);
	// (ready ? [1, 2] : undefined)! is still one of these values.
	if (ts.isNonNullExpression(node)) {
		const arms = alternatives(node.expression);
		if (arms.length > 1 || isFresh(arms[0])) return arms;
	}
	// [1, x] as const is this new literal.
	if (ts.isAsExpression(node) && ts.isConstTypeReference(node.type) && isLiteral(ts.skipParentheses(node.expression))) return [ts.skipParentheses(node.expression)];
	if (!isChoice(node)) return [node];
	return (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [node.right] : [node.left, node.right]).flatMap(alternatives);
}

/** The constant name of a property or of a pattern element. The type of the KEY in { [KEY]: 1 } shows its text. */
export const nameOf = (checker, name) => ts.isComputedPropertyName(name) ? (type => type.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral) ? String(type.value) : undefined)(checker.getTypeAtLocation(name.expression)) : ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined;
const keyOf = (checker, node) => ts.isArrayBindingPattern(node.parent) ? String(node.parent.elements.indexOf(node)) : nameOf(checker, node.propertyName ?? node.name);
const parts = (checker, type) => !type ? [] : (type = checker.getNonNullableType(type)).isUnion() ? type.types : [type];
/** Whether a type is a number, perhaps beside null or undefined. */
export const isNumber = (checker, type) => !((type = checker.getNonNullableType(type)).flags & ts.TypeFlags.Never) &&
	checker.isTypeAssignableTo(type, checker.getNumberType());

// The values that a pattern reads. A value without a known source has the
// type that the pattern shows.
function patternSources(checker, pattern, rows, hidden) {
	const { parent } = pattern;
	if (ts.isVariableDeclaration(parent)) return parent.initializer && !parent.type ? alternatives(parent.initializer) : rows;
	return ts.isBindingElement(parent) ? [...readValues(checker, parent, rows, hidden), ...parent.initializer ? alternatives(parent.initializer) : []] : [];
}
/** The values in new literals that an element of a pattern reads. Its default is not one of them. A loop reads its rows. */
export function readValues(checker, node, rows = [], hidden = []) {
	const { parent } = node, key = keyOf(checker, node);
	return patternSources(checker, parent, rows, hidden).flatMap(value => {
		if (!isLiteral(value) || value.elements?.some(ts.isSpreadElement) || value.properties?.some(ts.isSpreadAssignment)) {
			hidden.push(value);
			return [];
		}
		const slot = ts.isArrayLiteralExpression(value) ? value.elements[key] : value.properties.find(item => item.name && nameOf(checker, item.name) === key);
		return !slot ? [] : ts.isObjectLiteralElement(slot) ? slot.initializer ?? slot.name : slot;
	});
}
/** The element of a pattern that reads this key. */
export const elementOf = (checker, pattern, key) => pattern.elements.find(node => ts.isBindingElement(node) && !node.dotDotDotToken && keyOf(checker, node) === String(key));

/**
 * yes ? pair : [n, n], [record, { x: 1 }] and let { size = { x: 1 } } = options
 * hold an existing container beside a new literal. Call found(literal, type,
 * source) for each such pair until it returns true for that literal.
 */
export function pairLiterals(node, checker, found) {
	const typeAt = value => checker.getTypeAtLocation(value);
	const element = (source, at) => {
		const list = checker.getNonNullableType(typeAt(source));
		return { source, type: checker.getIndexTypeOfType(list, ts.IndexKind.Number) ?? elementType(checker, list, 0, at) };
	};
	// The literal of ready ? load() : [1, 2] can take the type that load delivers.
	const delivered = item => [item, ...parts(checker, item.type).map(part => checker.getPromisedTypeOfPromise(part)).filter(Boolean)
		.map(type => ({ source: item.source, type }))];
	function pair(values, declared = []) {
		const items = values.filter(value => !ts.isOmittedExpression(value)).flatMap(alternatives);
		const literals = items.filter(isLiteral), others = items.filter(item => !isLiteral(item))
			.map(item => ts.isSpreadElement(item) ? element(item.expression, item) : { source: item, type: typeAt(item) })
			.concat(declared).flatMap(delivered).filter(({ type }) => parts(checker, type).some(part => part.flags & ts.TypeFlags.Object));
		if (others.length) for (const literal of literals) others.some(({ source, type }) => found(literal, checker.getNonNullableType(type), source));
		else if (literals.length > 1) {
			// New literals share the slots of their elements and properties.
			const slots = new Map(), add = (key, value) => slots.set(key, [...slots.get(key) ?? [], value]);
			for (const literal of literals) {
				if (ts.isArrayLiteralExpression(literal)) literal.elements.forEach((item, i) => add(checker.isTupleType(typeAt(literal)) ? i : '*', item));
				else for (const field of literal.properties) if (ts.isPropertyAssignment(field)) add('.' + nameOf(checker, field.name), field.initializer);
			}
			for (const items of slots.values()) pair(items);
		}
	}
	// new Map([...groups, [key, [1]]]) in a script stores the values of its
	// entries in one slot. A number in a slot converts and needs no neighbour.
	function pairEntries(node) {
		const name = node.expression.text, owner = typeAt(node).symbol;
		if (name !== 'Map' && name !== 'Set' || owner?.name !== name || !owner.declarations.every(decl => decl.getSourceFile().isDeclarationFile)) return;
		const slots = [[], []], declared = [[], []];
		const add = ({ source, type }) => parts(checker, type).filter(part => checker.isTupleType(part))
			.forEach(part => checker.getTypeArguments(part).slice(0, 2).forEach((type, i) => declared[i].push({ source, type })));
		for (const list of alternatives(node.arguments[0])) {
			if (name === 'Set') slots[0].push(...ts.isArrayLiteralExpression(list) ? list.elements : []);
			else if (!ts.isArrayLiteralExpression(list)) add(element(list, list));
			else for (const item of list.elements.flatMap(alternatives)) {
				if (ts.isArrayLiteralExpression(item)) item.elements.slice(0, 2).forEach((value, i) => slots[i].push(value));
				else add(ts.isSpreadElement(item) ? element(item.expression, item) : { source: item, type: typeAt(item) });
			}
		}
		slots.forEach((values, i) => pair(values, declared[i]));
	}
	if (ts.isConditionalExpression(node) || isChoice(node)) pair([node]);
	else if (ts.isNewExpression(node)) { if (node.flags & ts.NodeFlags.JavaScriptFile && node.arguments?.length === 1) pairEntries(node); }
	else if (ts.isArrayLiteralExpression(node)) { if (node.elements.length > 1 && !isTarget(node)) pair([...node.elements]); }
	else if (ts.isBindingElement(node)) {
		if (!node.initializer || !alternatives(node.initializer).some(isLiteral)) return;
		const { parent } = node, values = readValues(checker, node), key = keyOf(checker, node);
		if (values.length) return pair([node.initializer, ...values]);
		const owner = checker.getNonNullableType(typeAt(parent)), field = key !== undefined && checker.getPropertyOfType(owner, key);
		const type = field ? checker.getTypeOfSymbol(field) : checker.isArrayType(owner) && !node.dotDotDotToken ? checker.getTypeArguments(owner)[0] : undefined;
		if (type) pair([node.initializer], [{ source: parent.parent.initializer ?? parent, type }]);
	} else if (ts.isFunctionLike(node) && node.body && !node.type && !ts.getJSDocReturnType(node)) pair(numericReturns(node.body));
}

/** Visit each value in a new literal with the types of the slot that a
 * container type gives it, until visit(item, type) returns a result. */
export function eachValue(value, type, checker, visit) {
	for (const item of alternatives(value)) for (const part of parts(checker, type)) {
		let found = isLiteral(item) ? undefined : visit(item, part);
		if (found) return found;
		if (!isLiteral(item) || !(part.flags & ts.TypeFlags.Object)) continue;
		if (ts.isObjectLiteralExpression(item)) for (const field of item.properties) {
			const key = (ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) && nameOf(checker, field.name);
			const slot = key && checker.getPropertyOfType(part, key);
			if (found = slot && eachValue(field.initializer ?? field.name, checker.getTypeOfSymbol(slot), checker, visit)) return found;
		}
		else if (checker.isArrayType(part) || checker.isTupleType(part)) for (const [i, slot] of item.elements.entries()) {
			const element = checker.getTypeArguments(part)[checker.isTupleType(part) ? i : 0];
			if (found = element && !ts.isSpreadElement(slot) && !ts.isOmittedExpression(slot) && eachValue(slot, element, checker, visit)) return found;
		}
	}
}

/** Whether a container type names every value of a new literal and holds it. */
export function fits(value, type, checker) {
	const typeAt = node => checker.getTypeAtLocation(node), whole = typeAt(value), present = checker.getNonNullableType(whole) === whole;
	return alternatives(value).every(item => {
		// (ready ? [1] : undefined) ?? [2] drops the missing value of its left side.
		const own = present ? checker.getNonNullableType(typeAt(item)) : typeAt(item);
		if (!isLiteral(item)) return isNumber(checker, own) ? parts(checker, type).some(part => isNumber(checker, part)) :
			checker.isTypeAssignableTo(own, type);
		return parts(checker, type).some(part => {
			if (ts.isArrayLiteralExpression(item)) {
				const [element] = checker.isArrayType(part) ? checker.getTypeArguments(part) : [];
				if (element) return item.elements.every(slot => ts.isSpreadElement(slot) ? checker.isTypeAssignableTo(typeAt(slot.expression), part) :
					!ts.isOmittedExpression(slot) && fits(slot, element, checker));
				return checker.isTupleType(part) && part.target.elementFlags.every(flag => flag === ts.ElementFlags.Required) &&
					part.target.elementFlags.length === item.elements.length && item.elements.every((slot, i) =>
					!ts.isSpreadElement(slot) && !ts.isOmittedExpression(slot) && fits(slot, checker.getTypeArguments(part)[i], checker));
			}
			if (!(part.flags & ts.TypeFlags.Object) || part.symbol?.flags & ts.SymbolFlags.Class || checker.getIndexInfosOfType(part).length ||
				part.getCallSignatures().length) return false;
			const given = new Set();
			return item.properties.every(field => {
				if (!ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field)) return false;
				const key = nameOf(checker, field.name), slot = key !== undefined && checker.getPropertyOfType(part, key);
				given.add(key);
				return slot && fits(field.initializer ?? field.name, checker.getTypeOfSymbol(slot), checker);
			}) && part.getProperties().every(field => given.has(field.name) || field.flags & ts.SymbolFlags.Optional);
		});
	});
}
