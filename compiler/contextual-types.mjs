// SilicTS contextual types of literals. Project license not selected.
import ts from 'typescript';

/** The type that the place of an expression requires. The index of an SDK
 * array is an int, so TypeScript finds only `any` for a literal in a rest
 * argument such as list.push([1, 2]). Read the declared element instead. */
export function contextualType(checker, node) {
	const shown = checker.getContextualType(node), { parent } = node;
	// After list = undefined, TypeScript knows only undefined for list ??= [1].
	const type = shown && shown.flags & ts.TypeFlags.Nullable ? undefined : shown;
	if (!type && ts.isBinaryExpression(parent) && parent.right === node && isLogicalAssignment(parent)) return targetType(checker, parent.left);
	// const { a } = { a: 1 } declares nothing: the pattern reads the literal.
	const holder = ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent) ? parent.parent :
		ts.isArrayLiteralExpression(parent) ? parent : undefined;
	const pattern = type?.pattern ?? (holder && checker.getContextualType(holder)?.pattern);
	// [count, list] = [1, [2, 3]] converts the number, but list declares its elements.
	if (pattern && (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern) || !type || type.pattern ||
		checker.isTypeAssignableTo(checker.getNonNullableType(type), checker.getNumberType()))) return;
	if (type && !(type.flags & ts.TypeFlags.Any)) return type;
	if (ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) && parent.condition !== node)
		return contextualType(checker, parent);
	if (ts.isArrayLiteralExpression(parent)) return slot(checker, contextualType(checker, parent), parent.elements.indexOf(node)) ?? type;
	if (ts.isPropertyAssignment(parent)) {
		const place = contextualType(checker, parent.parent), owner = place && chosenMember(checker, place, parent.parent), name = parent.name;
		const field = owner && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) &&
			checker.getPropertyOfType(checker.getNonNullableType(owner), name.text);
		return field ? checker.getTypeOfSymbol(field) : type;
	}
	if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) return type;
	const index = parent.arguments?.indexOf(node) ?? -1, parameters = checker.getResolvedSignature(parent)?.parameters ?? [];
	const rest = parameters.at(-1), declaration = rest?.valueDeclaration;
	if (index < parameters.length - 1 || !declaration || !ts.isParameter(declaration) || !declaration.dotDotDotToken) return type;
	return slot(checker, checker.getTypeOfSymbolAtLocation(rest, parent), index - parameters.length + 1) ?? type;
}

/** The one member of { k: 'a'; n: i32 } | { k: 'b'; s: string } that a new record can be. */
export function chosenMember(checker, type, literal) {
	const nameOf = ({ name }) => name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : undefined;
	if (!type.isUnion() || literal.properties.some(item => !ts.isSpreadAssignment(item) && nameOf(item) === undefined)) return type;
	// Only a constant selects a member. Another value is checked later. The { ...a } of a circle a brings its kind.
	const values = new Map();
	for (const item of literal.properties) {
		if (ts.isSpreadAssignment(item)) {
			const source = checker.getTypeAtLocation(item.expression);
			if (source.isUnion()) return type;
			for (const field of source.getProperties()) values.set(field.name, field.flags & ts.SymbolFlags.Optional ? undefined : checker.getTypeOfSymbol(field));
		} else values.set(nameOf(item), ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item) ? checker.getTypeAtLocation(item.initializer ?? item.name) : undefined);
	}
	const found = type.types.filter(part => (part.flags & ts.TypeFlags.Object || part.isIntersection()) && [...values].every(([name, value]) => {
		const field = checker.getPropertyOfType(part, name), slot = field && checker.getTypeOfSymbol(field);
		return !!slot && (!value || !(value.flags & ts.TypeFlags.Literal) || checker.isTypeAssignableTo(value, slot));
	}));
	return found.length === 1 ? found[0] : type;
}

const isLogicalAssignment = node => [ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken,
	ts.SyntaxKind.AmpersandAmpersandEqualsToken].includes(node.operatorToken.kind);

/** The type that an assignment target can hold, not the type of its current value. */
export function targetType(checker, node) {
	node = ts.skipParentheses(node);
	const property = ts.isPropertyAccessExpression(node), symbol = (property || ts.isIdentifier(node)) && checker.getSymbolAtLocation(property ? node.name : node);
	const type = symbol && checker.getTypeOfSymbol(symbol);
	if (type && !(type.flags & ts.TypeFlags.Any)) return type;
	const owner = ts.isElementAccessExpression(node) && checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
	return owner && checker.isArrayType(owner) ? checker.getTypeArguments(owner)[0] : checker.getTypeAtLocation(node);
}

function slot(checker, type, index) {
	if (!type || type.flags & ts.TypeFlags.Any) return;
	type = checker.getNonNullableType(type);
	if (checker.isArrayType(type)) return checker.getTypeArguments(type)[0];
	if (checker.isTupleType(type)) return checker.getTypeArguments(type)[index];
	// ConcatArray<T> and other lists declare the element as an index type.
	// Only one arm of T | ConcatArray<T> does.
	const element = part => checker.getIndexInfosOfType(part)[0]?.type;
	return element(type) ?? (type.isUnion() ? type.types.map(element).find(Boolean) : undefined);
}
