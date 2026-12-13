// SilicTS bounded inlining of guarded reference returns. Project license not selected.
import ts from 'typescript';

const K = ts.SyntaxKind;
const literal = node => ts.isNumericLiteral(node) || ts.isStringLiteral(node) ||
	node.kind === K.TrueKeyword || node.kind === K.FalseKeyword || node.kind === K.NullKeyword;

// A tiny synchronous helper can validate a record and return one of its
// arguments without opening a second managed frame. Only the successful
// continuation forwards a reference. Lower the guard with normal field and
// exception rules inside the caller's current try/catch/finally region.
export function inlineGuardedReference(fn, callee, declaration, args, call) {
	const { compiler } = fn;
	if (compiler.packageVersion !== 38 || !fn.loops.length || fn.fixedRegisters || fn.pure ||
		callee.async || callee.generator || callee.captureCount || callee.receivesThis ||
		callee.parameterDispatch?.length || (callee.inlineSites ?? 0) >= 2 ||
		!ts.isFunctionDeclaration(declaration) || declaration.typeParameters || !declaration.body ||
		declaration.body.statements.length !== 2 || args.length < 1 || args.length > 3 ||
		args.length !== call.arguments.length || declaration.parameters.length !== args.length) return;

	const [guard, result] = declaration.body.statements;
	if (!ts.isIfStatement(guard) || guard.elseStatement || !ts.isBinaryExpression(guard.expression) ||
		!ts.isReturnStatement(result) || !result.expression || !ts.isIdentifier(result.expression)) return;
	const { left, operatorToken, right } = guard.expression;
	if (![K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken].includes(operatorToken.kind) ||
		!ts.isPropertyAccessExpression(left) || left.questionDotToken || !ts.isIdentifier(left.expression) ||
		!ts.isIdentifier(left.name) || !literal(right)) return;
	let failure = guard.thenStatement;
	if (ts.isBlock(failure) && failure.statements.length === 1) [failure] = failure.statements;
	if (!ts.isThrowStatement(failure)) return;
	const error = failure.expression;
	if (!ts.isNewExpression(error) || !compiler.isErrorConstructor(error.expression) ||
		error.typeArguments || (error.arguments?.length && (error.arguments.length !== 1 ||
			!ts.isStringLiteral(error.arguments[0])))) return;

	// Bind by declaration identity, never by spelling. Reuse evaluated argument
	// snapshots so later argument side effects cannot replace earlier ones.
	const bindings = new Map();
	for (const [i, param] of declaration.parameters.entries()) {
		if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken || param.questionToken) return;
		const type = compiler.checker.getTypeAtLocation(param);
		if (!(type.objectFlags & ts.ObjectFlags.Interface) || !compiler.libraryLanguage.object(type)) return;
		const symbol = compiler.checker.getSymbolAtLocation(param.name);
		if (!symbol || bindings.has(symbol)) return;
		bindings.set(symbol, { register: args[i], mutable: false });
	}
	const selected = bindings.get(compiler.checker.getSymbolAtLocation(result.expression));
	if (!selected || !bindings.has(compiler.checker.getSymbolAtLocation(left.expression))) return;
	const index = declaration.parameters.findIndex(p =>
		compiler.resolveSymbol(p.name) === compiler.resolveSymbol(left.expression));
	const slot = fn.cachedArguments?.get(call.arguments[index])?.get(left.name.text);
	if (slot !== undefined) fn.recordSlots.set(left, slot);
	fn.scopes.push(bindings);
	try {
		fn.statement(guard);
	} finally {
		fn.scopes.pop();
		if (slot !== undefined) fn.recordSlots.delete(left);
	}
	callee.inlineSites = (callee.inlineSites ?? 0) + 1;
	return selected.register;
}
