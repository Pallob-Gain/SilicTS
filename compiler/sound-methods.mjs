// SilicTS source-level method ownership. Project license not selected.
import ts from 'typescript';

// A function *value* can live in a writable field. Only the declaration of
// the member (including one inherited from a base) fixes the slot itself.
export function fixedMember(symbol) {
	return !!(symbol?.flags & (ts.SymbolFlags.Method | ts.SymbolFlags.Prototype)) ||
		!!symbol?.declarations?.some(d => ts.isMethodDeclaration(d) || ts.isMethodSignature(d));
}

function matchesKey(checker, key, member) {
	if (typeof key === 'string') return member.name === key;
	if (key.isUnion()) return key.types.some(part => matchesKey(checker, part, member));
	if (key.flags & ts.TypeFlags.UniqueESSymbol) return member.escapedName === key.escapedName;
	if (member.name.startsWith('__@')) return !!(key.flags & ts.TypeFlags.ESSymbolLike);
	if (checker.isTypeAssignableTo(checker.getStringLiteralType(member.name), key)) return true;
	// JavaScript canonicalizes a numeric index into the corresponding property name.
	const number = Number(member.name);
	return String(number) === member.name && checker.isTypeAssignableTo(checker.getNumberLiteralType(number), key);
}

function finiteKey(key) {
	return typeof key === 'string' || !!(key.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral | ts.TypeFlags.UniqueESSymbol)) ||
		key.isUnion() && key.types.every(finiteKey);
}

// Check each union alternative separately. A synthetic property on the union
// may be absent or carry only the flags of a data field. Never infer a safe
// writable slot merely from a generic T[K] accepting another T[K].
export function mayWriteMethod(checker, owner, key) {
	if (!owner) return false;
	if (owner.isUnionOrIntersection()) return owner.types.some(part => mayWriteMethod(checker, part, key));
	if (typeof key !== 'string') key = checker.getBaseConstraintOfType(key) ?? key;
	if (owner.flags & ts.TypeFlags.TypeParameter) {
		const base = checker.getBaseConstraintOfType(owner);
		if (!base || !finiteKey(key)) return true;
		return mayWriteMethod(checker, base, key);
	}
	if (typeof key === 'string' && !key.startsWith('__@')) return fixedMember(checker.getPropertyOfType(owner, key));
	return checker.getPropertiesOfType(owner).some(member => fixedMember(member) && matchesKey(checker, key, member));
}
