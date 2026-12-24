// SilicTS mixed BigInt relations. Project license not selected.
import ts from 'typescript';

export function includesBigInt(type) {
	return !!(type.flags & ts.TypeFlags.BigIntLike) ||
		(type.isUnion() && type.types.some(t => !!(t.flags & ts.TypeFlags.BigIntLike)));
}

/** Whether every value of the type is a bigint. */
export function isBigInt(type) {
	return type.isUnion() ? type.types.every(isBigInt) : !!(type.flags & ts.TypeFlags.BigIntLike);
}

const order = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
	ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken]);

function mixed(checker, node) {
	const a = checker.getTypeAtLocation(node.left), b = checker.getTypeAtLocation(node.right);
	if (!includesBigInt(a) && !includesBigInt(b)) return false;
	// Accept only concrete numeric and BigInt arms. Do not hide a TS
	// diagnostic on a string, object, nullish or unproved generic value.
	const numeric = t => !(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown |
		ts.TypeFlags.Never | ts.TypeFlags.TypeParameter)) && checker.isTypeAssignableTo(t, checker.getNumberType());
	const arms = [a, b].flatMap(t => t.isUnion() ? t.types : [t]);
	return arms.some(numeric) && arms.every(t => includesBigInt(t) || numeric(t));
}

export function mixedBigIntOrder(checker, node) {
	return order.has(node.operatorToken.kind) && mixed(checker, node);
}

// The compiler adds declarations to a catch clause that have no text of their
// own. ts.getTokenAtPosition rejects such a clause, so search the tree itself.
function comparisonAt(node, start, end, file) {
	if (node.pos > start || node.end < end) return undefined;
	if (node.end === end && ts.isBinaryExpression(node) && node.getStart(file) === start) return node;
	return ts.forEachChild(node, child => comparisonAt(child, start, end, file));
}

// TS2367 also fires for the loose comparison specified in section 18. Exempt
// only the diagnosed == or != expression, never === or an enclosing test.
export function filterBigIntDiagnostics(program, diagnostics) {
	return diagnostics.filter(d => {
		if (d.code !== 2367 || !d.file || d.start === undefined || !d.length) return true;
		const comparison = comparisonAt(d.file, d.start, d.start + d.length, d.file);
		if (!comparison) return true;
		return (comparison.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsToken &&
			comparison.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsToken) || !mixed(program.getTypeChecker(), comparison);
	});
}
