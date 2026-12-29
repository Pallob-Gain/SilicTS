// SilicTS keys that can name the length of a list. Project license not selected.
import ts from 'typescript';

/** The types of a key, also behind a K extends 0 | 'length'. */
export function keyTypes(checker, type) {
	type = checker.getBaseConstraintOfType(type) ?? type;
	return type.isUnion() ? type.types : [type];
}

export const isLengthKey = type => type.isStringLiteral() && type.value === 'length';

/** An array, a tuple or a type that extends one, such as RegExpMatchArray. */
export function isList(checker, type) {
	if (checker.isArrayType(type) || checker.isTupleType(type)) return true;
	if (type.isIntersection()) return type.types.some(part => isList(checker, part));
	const owner = type.target ?? type;
	return owner.isClassOrInterface() && (checker.getBaseTypes(owner) ?? []).some(base => isList(checker, base));
}

/** Whether owner[key] can read an element or another member as well as the length of a list or text. */
export function readsLength(checker, owner, key) {
	const keys = keyTypes(checker, key);
	if (!keys.some(isLengthKey) || keys.every(isLengthKey)) return false;
	const present = checker.getNonNullableType(owner);
	return keyTypes(checker, present).every(part => isList(checker, part) || part.flags & ts.TypeFlags.StringLike);
}
