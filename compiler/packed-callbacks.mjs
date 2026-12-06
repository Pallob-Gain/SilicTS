// SilicTS compiled packed-array callbacks. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

function inlineExpression(node) {
	if (ts.isParenthesizedExpression(node)) return inlineExpression(node.expression);
	if (ts.isIdentifier(node) || ts.isNumericLiteral(node) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(node.kind)) return true;
	if (ts.isPrefixUnaryExpression(node)) return [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.ExclamationToken, ts.SyntaxKind.TildeToken].includes(node.operator) && inlineExpression(node.operand);
	if (ts.isConditionalExpression(node)) return [node.condition, node.whenTrue, node.whenFalse].every(inlineExpression);
	if (ts.isBinaryExpression(node)) return ![ts.SyntaxKind.EqualsToken, ts.SyntaxKind.CommaToken].includes(node.operatorToken.kind) && !(node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) && inlineExpression(node.left) && inlineExpression(node.right);
	return false;
}
export function packedCallback(language, fn, name, object, node) {
	const compiler = language.compiler, lib = compiler.libraryLanguage;
	const args = language.args(fn, node, 1, 2, name === 'reduce');
	const literal = args[0];
	const inline = ts.isArrowFunction(literal) && !literal.modifiers?.length && !ts.isBlock(literal.body) && literal.parameters.every(p => ts.isIdentifier(p.name) && !p.initializer && !p.dotDotDotToken) && inlineExpression(literal.body);
	const callback = inline ? undefined : fn.expression(literal);
	const extra = args[1] ? fn.expression(args[1]) : fn.loadConstant(undefined, node);
	if (!inline) language.op(fn, 35, [callback], node);
	const length = language.op(fn, 3, [object], node), zero = fn.loadConstant(0, node), one = fn.loadConstant(1, node);
	const index = fn.register(node); fn.emit(OP.MOVE, index, zero);
	const reduce = name === 'reduce';
	const result = reduce ? fn.register(node) : language.op(fn, 34, [object, length], node);
	const used = name === 'filter' ? fn.register(node) : undefined;
	if (used !== undefined) fn.emit(OP.MOVE, used, zero);
	const seen = reduce ? fn.loadConstant(args.length > 1, node) : undefined;
	if (reduce) fn.emit(OP.MOVE, result, extra);
	const start = fn.instructions.length, condition = fn.register(node); fn.emit(OP.LT, condition, index, length);
	const end = fn.emit(OP.JUMP_FALSE, condition);
	const value = language.op(fn, 7, [object, index], node);
	let first, advance;
	if (reduce) first = fn.emit(OP.JUMP_FALSE, seen);
	const parameters = reduce ? [result, value, index, object] : [value, index, object];
	let returned;
	if (inline) {
		fn.scopes.push(new Map());
		try {
			for (let i = 0; i < literal.parameters.length; i++) {
				const value = compiler.primitiveLanguage.boundary(fn, literal.parameters[i].name, parameters[i] ?? fn.loadConstant(undefined, node));
				const copy = fn.register(node); fn.emit(OP.MOVE, copy, value);
				fn.bind(literal.parameters[i].name, { register: copy, mutable: true });
			}
			const boundary = {}; compiler.primitiveLanguage.functionReturn(boundary, literal);
			if (boundary.primitiveNumberReturn && compiler.primitiveLanguage.kind(literal.body)) fn.fail(literal.body, 'Use Number(value) explicitly when returning an ordinary number');
			returned = compiler.primitiveLanguage.convert(fn, fn.expression(literal.body, boundary.primitiveReturnKind), boundary.primitiveReturnKind, literal);
		} finally { fn.scopes.pop(); }
	} else returned = fn.callValues(reduce ? OP.INVOKE : OP.INVOKE_METHOD, callback, reduce ? parameters : [extra, ...parameters], node);
	if (reduce) {
		fn.emit(OP.MOVE, result, returned); advance = fn.emit(OP.JUMP); fn.patch(first);
		fn.emit(OP.MOVE, result, value); fn.emit(OP.CONST, seen, compiler.constant(true)); fn.patch(advance);
	} else if (name === 'map') language.op(fn, 8, [result, index, returned], node);
	else {
		const skip = fn.emit(OP.JUMP_FALSE, lib.truthy(fn, returned, node));
		language.op(fn, 8, [result, used, value], node); fn.emit(OP.ADD, used, used, one); fn.patch(skip);
	}
	fn.emit(OP.ADD, index, index, one); fn.emit(OP.JUMP, 0, 0, start); fn.patch(end);
	if (reduce) {
		const missing = fn.emit(OP.JUMP_FALSE, seen), done = fn.emit(OP.JUMP); fn.patch(missing);
		const error = lib.op(fn, 133, [fn.loadConstant('Reduce of empty array with no initial value', node)], node);
		compiler.minimumVersion = Math.max(compiler.minimumVersion, 34); fn.emit(OP.THROW, error); fn.patch(done);
	}
	if (name === 'filter') {
		const output = fn.register(node), full = fn.register(node); fn.emit(OP.MOVE, output, result); fn.emit(OP.EQ, full, used, length);
		const partial = fn.emit(OP.JUMP_FALSE, full), done = fn.emit(OP.JUMP); fn.patch(partial);
		fn.emit(OP.MOVE, output, language.op(fn, 9, [result, zero, used], node)); fn.patch(done); return output;
	}
	return result;
}
