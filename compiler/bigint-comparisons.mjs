// SilicTS mixed BigInt relations. Project license not selected.
import ts from 'typescript';

export function includesBigInt(type) {
	return !!(type.flags & ts.TypeFlags.BigIntLike) ||
		(type.isUnion() && type.types.some(t => !!(t.flags & ts.TypeFlags.BigIntLike)));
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

// TS2367 also fires for the loose comparison specified in section 18. Exempt
// only the diagnosed == or != expression, never === or an enclosing test.
export function filterBigIntDiagnostics(program, diagnostics) {
	return diagnostics.filter(d => {
		if (d.code !== 2367 || !d.file || d.start === undefined || !d.length) return true;
		for (let n = ts.getTokenAtPosition(d.file, d.start); n && n.getStart() === d.start; n = n.parent) {
			if (n.end !== d.start + d.length || !ts.isBinaryExpression(n)) continue;
			return (n.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsToken &&
				n.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsToken) || !mixed(program.getTypeChecker(), n);
		}
		return true;
	});
}
