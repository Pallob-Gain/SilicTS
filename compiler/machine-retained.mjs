// SilicTS closed retained-array scalar arguments. Project license not selected.
import ts from 'typescript';
import { closedCalls } from './closed-calls.mjs';
import { machineFieldKind } from './records.mjs';

// SSA arguments in these inlined bodies come from literal values, immutable
// aliases or a private parameter whose *every* caller has the same storage.
// An annotation alone cannot represent a missing call or a callback edge.
export function retainedArguments(c, uses) {
	let callers;
	const K = ts.SyntaxKind;
	function scalar(node, reads, budget = { remaining: 128 }, seen = new Set()) {
		if (!node || --budget.remaining < 0 || seen.size >= 24 || seen.has(node)) return 0;
		const kind = machineFieldKind(c, node);
		if (!kind) return 0;
		if (reads?.get(node) === kind || ts.isNumericLiteral(node)) return kind;
		if (machineFieldKind(c, node, false) !== kind) return 0;
		const next = new Set(seen).add(node);
		const equal = source => scalar(source, reads, budget, next) === kind;
		if (ts.isParenthesizedExpression(node)) return equal(node.expression) ? kind : 0;
		if (ts.isBinaryExpression(node) && [K.PlusToken, K.MinusToken, K.AsteriskToken].includes(node.operatorToken.kind) &&
			c.machine.report.operations.has(node)) return equal(node.left) && equal(node.right) ? kind : 0;
		// Keep the conversion at the call site, including a checked parse's
		// failure. Only a trusted scalar constructor proves its output width.
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length === 1 &&
			(ts.isNumericLiteral(node.arguments[0]) || ts.isStringLiteralLike(node.arguments[0])) &&
			c.primitiveLanguage.trusted(c.checker.getSymbolAtLocation(node.expression))) return kind;
		if (!ts.isIdentifier(node)) return 0;
		const symbol = c.resolveSymbol(node), decl = symbol?.valueDeclaration;
		if (!decl || symbol.declarations?.length !== 1 || c.asyncLanguage.captured.has(symbol)) return 0;
		if (ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const)
			return equal(decl.initializer) ? kind : 0;
		if (!ts.isParameter(decl) || !ts.isFunctionDeclaration(decl.parent) ||
			uses.get(symbol)?.some(ref => ts.isAssignmentTarget(ref))) return 0;
		callers ??= closedCalls(c.graph, id => c.resolveSymbol(id));
		const calls = callers.get(decl.parent), index = decl.parent.parameters.indexOf(decl);
		if (!calls?.length || calls.length > 64) return 0;
		return calls.every(call => equal(call.arguments[index])) ? kind : 0;
	}
	return scalar;
}
