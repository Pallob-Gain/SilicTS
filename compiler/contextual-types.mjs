// SilicTS contextual types of literals. Project license not selected.
import ts from 'typescript';

/** The type that the place of an expression requires. The index of an SDK
 * array is an int, so TypeScript finds only `any` for a literal in a rest
 * argument such as list.push([1, 2]). Read the declared element instead. */
export function contextualType(checker, node) {
	const shown = checker.getContextualType(node), { parent } = node;
	if (isTypedDefault(node)) {
		if (ts.isBindingElement(parent)) return checker.getTypeAtLocation(parent.name);
		if (ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent)) return contextualType(checker, parent);
		const holder = ts.isArrayLiteralExpression(parent) ? parent : parent.parent, place = contextualType(checker, holder);
		if (ts.isArrayLiteralExpression(parent)) return slot(checker, place, parent.elements.indexOf(node));
		const field = place && ts.isObjectLiteralExpression(holder) && propertyType(checker, chosenMember(checker, place, holder), parent.name);
		return field || undefined;
	}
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
	// Nor does the 9 of const [{ c = 1 } = { c: 9 }] = on ? [{ c: 0.75 }] : [], but TypeScript shows it as the place of the 0.75.
	if (type && holder && isPatternSource(checker, holder)) return;
	if (type && !(type.flags & ts.TypeFlags.Any)) return type;
	if (ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) && parent.condition !== node || ts.isAsExpression(parent) && ts.isConstTypeReference(parent.type))
		return contextualType(checker, parent);
	if (ts.isArrayLiteralExpression(parent)) return slot(checker, contextualType(checker, parent), parent.elements.indexOf(node)) ?? type;
	if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
		const place = contextualType(checker, parent.parent);
		return place && propertyType(checker, chosenMember(checker, place, parent.parent), parent.name) || type;
	}
	if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) return type;
	const index = parent.arguments?.indexOf(node) ?? -1, parameters = checker.getResolvedSignature(parent)?.parameters ?? [];
	const rest = parameters.at(-1), declaration = rest?.valueDeclaration;
	if (index < parameters.length - 1 || !declaration || !ts.isParameter(declaration) || !declaration.dotDotDotToken) return type;
	return slot(checker, checker.getTypeOfSymbolAtLocation(rest, parent), index - parameters.length + 1) ?? type;
}

/** The signatures of the function that a place takes. TypeScript gives the functions of a union one common signature,
 * but none to (() => f64) | string | null. */
export function placeCalls(checker, type) {
	const present = checker.getNonNullableType(type), calls = present.getCallSignatures();
	if (calls.length || !present.isUnion()) return calls;
	const functions = present.types.filter(part => part.getCallSignatures().length);
	return functions.length ? checker.getUnionType(functions).getCallSignatures() : [];
}

function propertyType(checker, owner, name) {
	const field = (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && checker.getPropertyOfType(checker.getNonNullableType(owner), name.text);
	return field ? checker.getTypeOfSymbol(field) : undefined;
}

/** Whether this value belongs to the default of a pattern with a written type, such as the 9 of const [{ a } = { a: 9 }]: Row[] = rows.
 * TypeScript names only the pattern { a } as its place. */
function isTypedDefault(node) {
	for (let at = node; ; at = at.parent) {
		const { parent } = at;
		if (ts.isBindingElement(parent)) {
			let root = parent;
			while (ts.isBindingElement(root)) root = root.parent.parent;
			return parent.initializer === at && !!root.type;
		}
		if (!(ts.isPropertyAssignment(parent) ? parent.initializer === at : ts.isShorthandPropertyAssignment(parent) || ts.isObjectLiteralExpression(parent) || ts.isArrayLiteralExpression(parent) ||
			ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) && parent.condition !== at)) return false;
	}
}

/** Whether only a pattern reads this new list or record. */
function isPatternSource(checker, literal) {
	for (let at = literal; ; at = at.parent) {
		const { parent } = at;
		if (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent)) return parent.initializer === at && ts.isBindingPattern(parent.name) && !parent.type && !!checker.getContextualType(at)?.pattern;
		if (!(ts.isPropertyAssignment(parent) || ts.isObjectLiteralExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) && parent.condition !== at)) return false;
	}
}

/** The place of a new record. The callback of then() can also give a Promise of it, which has no field of the record. */
export function recordPlace(checker, type) {
	const place = checker.getNonNullableType(type), own = place.isUnion() ? place.types.filter(part => !['Promise', 'PromiseLike'].includes(part.symbol?.name)) : [];
	return own.length === 1 ? own[0] : place;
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
