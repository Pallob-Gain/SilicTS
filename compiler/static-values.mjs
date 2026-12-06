// SilicTS static scalar expressions. Project license not selected; see README.md.
import ts from 'typescript';

const numeric = new Map([
	[ts.SyntaxKind.PlusToken, (left, right) => left + right],
	[ts.SyntaxKind.MinusToken, (left, right) => left - right],
	[ts.SyntaxKind.AsteriskToken, (left, right) => left * right],
	[ts.SyntaxKind.SlashToken, (left, right) => left / right],
	[ts.SyntaxKind.PercentToken, (left, right) => left % right],
	[ts.SyntaxKind.AsteriskAsteriskToken, (left, right) => left ** right],
	[ts.SyntaxKind.LessThanToken, (left, right) => left < right],
	[ts.SyntaxKind.LessThanEqualsToken, (left, right) => left <= right],
	[ts.SyntaxKind.GreaterThanToken, (left, right) => left > right],
	[ts.SyntaxKind.GreaterThanEqualsToken, (left, right) => left >= right],
]);
const binary = new Set([...numeric.keys(), ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.AmpersandAmpersandToken,
	ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);

export function isStaticScalarExpression(node) {
	return ts.isConditionalExpression(node) ||
		(ts.isBinaryExpression(node) && binary.has(node.operatorToken.kind)) ||
		(ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken,
			ts.SyntaxKind.ExclamationToken].includes(node.operator));
}

// Only recursively read scalar AST operands. Application functions, property
// accessors, coercion hooks, and host eval are never invoked by this evaluator.
export function evaluateStaticScalar(node, read, fail) {
	const scalar = expression => {
		const value = read(expression);
		if (value !== null && !['undefined', 'number', 'string', 'boolean'].includes(typeof value))
			fail(expression, 'Static expressions require scalar operands, not objects or resource handles');
		return value;
	};
	if (ts.isConditionalExpression(node))
		return scalar(node.condition) ? scalar(node.whenTrue) : scalar(node.whenFalse);
	if (ts.isPrefixUnaryExpression(node)) {
		const value = scalar(node.operand);
		if (node.operator === ts.SyntaxKind.ExclamationToken) return !value;
		if (typeof value !== 'number') fail(node.operand, 'Static numeric prefixes require a number');
		return node.operator === ts.SyntaxKind.MinusToken ? -value : value;
	}
	const operator = node.operatorToken.kind, left = scalar(node.left);
	if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return left ? scalar(node.right) : left;
	if (operator === ts.SyntaxKind.BarBarToken) return left ? left : scalar(node.right);
	if (operator === ts.SyntaxKind.QuestionQuestionToken) return left === null || left === undefined ? scalar(node.right) : left;
	const right = scalar(node.right);
	// Both operands above are validated scalars; no application coercion hooks run here.
	if (operator === ts.SyntaxKind.EqualsEqualsToken) return left == right;
	if (operator === ts.SyntaxKind.ExclamationEqualsToken) return left != right;
	if (operator === ts.SyntaxKind.EqualsEqualsEqualsToken) return left === right;
	if (operator === ts.SyntaxKind.ExclamationEqualsEqualsToken) return left !== right;
	if (typeof left !== 'number' || typeof right !== 'number')
		fail(node, 'Static arithmetic and ordered comparisons require numeric operands');
	return numeric.get(operator)(left, right);
}
