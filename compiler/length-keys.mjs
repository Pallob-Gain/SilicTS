// SilicTS keys that can name the length of a list. Project license not selected.

/** The types of a key, also behind a K extends 0 | 'length'. */
export function keyTypes(checker, type) {
	type = checker.getBaseConstraintOfType(type) ?? type;
	return type.isUnion() ? type.types : [type];
}

/** An array, a tuple or a type that extends one, such as RegExpMatchArray. */
export function isList(checker, type) {
	if (checker.isArrayType(type) || checker.isTupleType(type)) return true;
	if (type.isIntersection()) return type.types.some(part => isList(checker, part));
	const owner = type.target ?? type;
	return owner.isClassOrInterface() && (checker.getBaseTypes(owner) ?? []).some(base => isList(checker, base));
}
