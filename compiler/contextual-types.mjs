// SilicTS contextual types of literals. Project license not selected.
import ts from 'typescript';

/** The type that the place of an expression requires. The index of an SDK
 * array is an int, so TypeScript finds only `any` for a literal in a rest
 * argument such as list.push([1, 2]). Read the declared element instead. */
export function contextualType(checker, node) {
	const type = checker.getContextualType(node), { parent } = node;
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
		const owner = contextualType(checker, parent.parent), name = parent.name;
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

function slot(checker, type, index) {
	if (!type || type.flags & ts.TypeFlags.Any) return;
	type = checker.getNonNullableType(type);
	if (checker.isArrayType(type)) return checker.getTypeArguments(type)[0];
	if (checker.isTupleType(type)) return checker.getTypeArguments(type)[index];
	// ConcatArray<T> and other lists declare the element as an index type.
	return checker.getIndexInfosOfType(type)[0]?.type;
}
