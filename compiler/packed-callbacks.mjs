// SilicTS compiled packed-array callbacks. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

// Only simple, read-only bodies may share the loop registers. In
// particular a callback that mutates through an alias stays a real call
// and every iteration reloads the source after the previous invocation.
function inlineBody(compiler, literal, reduce) {
	if (!ts.isArrowFunction(literal) || literal.modifiers?.length ||
		!literal.parameters.every(p => ts.isIdentifier(p.name) && !p.initializer && !p.dotDotDotToken)) return;
	const typed = compiler.packageVersion === 38;
	let body = literal.body;
	if (ts.isBlock(body)) {
		if (!typed || body.statements.length !== 1 || !ts.isReturnStatement(body.statements[0])) return;
		body = body.statements[0].expression;
		if (!body) return;
	}
	const K = ts.SyntaxKind, reads = new Map(), numeric = compiler.primitiveLanguage;
	const same = (node, i) => literal.parameters[i] && ts.isIdentifier(node) &&
		compiler.resolveSymbol(node) === compiler.resolveSymbol(literal.parameters[i].name);
	function simple(node) {
		if (ts.isParenthesizedExpression(node)) return simple(node.expression);
		if (ts.isIdentifier(node) || ts.isNumericLiteral(node) || [K.TrueKeyword, K.FalseKeyword].includes(node.kind)) return true;
		if (ts.isPrefixUnaryExpression(node)) return [K.PlusToken, K.MinusToken, K.ExclamationToken, K.TildeToken].includes(node.operator) && simple(node.operand);
		if (ts.isConditionalExpression(node)) return [node.condition, node.whenTrue, node.whenFalse].every(simple);
		if (ts.isBinaryExpression(node)) {
			const op = node.operatorToken.kind;
			return op !== K.CommaToken && !(op >= K.FirstAssignment && op <= K.LastAssignment) && simple(node.left) && simple(node.right);
		}
		if (!typed || node.questionDotToken) return false;
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length === 1) {
			const symbol = compiler.checker.getSymbolAtLocation(node.expression);
			return numeric.trusted(symbol) && numeric.nameKind(symbol.name) && simple(node.arguments[0]);
		}
		if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
			same(node.expression, reduce ? 3 : 2)) {
			if (ts.isPropertyAccessExpression(node) && node.name.text === 'length') reads.set(node, 'length');
			else if (node.argumentExpression && same(node.argumentExpression, reduce ? 2 : 1)) reads.set(node, 'item');
			else return false;
			return true;
		}
		return false;
	}
	if (simple(body)) return { body, reads };
}
export function packedCallback(language, fn, name, object, node, expression, viewKind) {
	const compiler = language.compiler, lib = compiler.libraryLanguage;
	const reduce = name === 'reduce', typed = compiler.packageVersion === 38;
	const args = language.args(fn, node, 1, 2, reduce);
	const literal = args[0], inline = inlineBody(compiler, literal, reduce);
	const callback = inline ? undefined : fn.expression(literal);
	const extra = args[1] ? fn.expression(args[1]) : fn.loadConstant(undefined, node);
	if (!inline) language.op(fn, 35, [callback], node);
	const length = language.op(fn, 3, [object], node), zero = fn.loadConstant(0, node), one = fn.loadConstant(1, node);
	const index = fn.register(node); fn.emit(OP.MOVE, index, zero);
	const result = reduce ? fn.register(node) : language.op(fn, 34, [object, length], node);
	const used = name === 'filter' ? fn.register(node) : undefined;
	if (used !== undefined) fn.emit(OP.MOVE, used, zero);
	const needsFirst = reduce && (!typed || args.length === 1);
	const seen = needsFirst ? fn.loadConstant(args.length > 1, node) : undefined;
	if (reduce) fn.emit(OP.MOVE, result, extra);
	const start = fn.instructions.length, condition = fn.register(node); fn.emit(OP.LT, condition, index, length);
	const end = fn.emit(OP.JUMP_FALSE, condition);
	const ref = (array, offset) => Object.assign([array, offset], { viewKind });
	const direct = typed && inline;
	const value = direct ? language.indexRead(fn, ref(object, index), expression) : language.op(fn, 7, [object, index], node);
	let first, advance;
	if (needsFirst) first = fn.emit(OP.JUMP_FALSE, seen);
	const parameters = reduce ? [result, value, index, object] : [value, index, object];
	let returned;
	if (inline) {
		const previous = fn.expressionValues;
		fn.scopes.push(new Map());
		try {
			for (let i = 0; i < literal.parameters.length; i++) {
				const value = compiler.primitiveLanguage.boundary(fn, literal.parameters[i].name, parameters[i] ?? fn.loadConstant(undefined, node));
				const register = typed ? value : fn.register(node);
				if (!typed) fn.emit(OP.MOVE, register, value);
				fn.bind(literal.parameters[i].name, { register });
			}
			if (inline.reads.size) {
				fn.expressionValues = new Map(previous);
				for (const [access, field] of inline.reads) fn.expressionValues.set(access, field === 'length' ? length : value);
			}
			const boundary = {}; compiler.primitiveLanguage.functionReturn(boundary, literal);
			if (boundary.primitiveNumberReturn && compiler.primitiveLanguage.kind(inline.body)) fn.fail(inline.body, 'Use Number(value) explicitly when returning an ordinary number');
			returned = compiler.primitiveLanguage.convert(fn, fn.expression(inline.body, boundary.primitiveReturnKind), boundary.primitiveReturnKind, literal);
		} finally { fn.expressionValues = previous; fn.scopes.pop(); }
	} else returned = fn.callValues(reduce ? OP.INVOKE : OP.INVOKE_METHOD, callback, reduce ? parameters : [extra, ...parameters], node);
	const store = (at, item) => direct ? language.indexWrite(fn, ref(result, at), item, node) :
		language.op(fn, 8, [result, at, item], node);
	if (reduce) {
		fn.emit(OP.MOVE, result, returned);
		if (needsFirst) {
			advance = fn.emit(OP.JUMP); fn.patch(first);
			fn.emit(OP.MOVE, result, value); fn.emit(OP.CONST, seen, compiler.constant(true)); fn.patch(advance);
		}
	} else if (name === 'map') store(index, returned);
	else {
		const skip = fn.emit(OP.JUMP_FALSE, lib.truthy(fn, returned, node));
		store(used, value); fn.emit(OP.ADD, used, used, one); fn.patch(skip);
	}
	fn.emit(OP.ADD, index, index, one); fn.emit(OP.JUMP, 0, 0, start); fn.patch(end);
	if (needsFirst) {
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
