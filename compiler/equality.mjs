// SilicTS loose equality lowering. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { VALUE, unwrapValue } from './library.mjs';

// The native probe is allocation-free for scalar comparisons. Calls into user
// conversion hooks remain ordinary bytecode calls, so both interpreter and AOT
// preserve receiver binding, exceptions, instruction budgets and cancellation.
export class EqualityLanguage {
	constructor(library) { this.library = library; this.compiler = library.compiler; this.helpers = new Map(); }
	op(fn, operation, args, node, mutable = true) {
		this.compiler.minimumVersion = Math.max(this.compiler.minimumVersion, 32);
		return this.library.op(fn, operation, args, node, mutable);
	}
	call(fn, helper, values, node) {
		fn.calls.add(helper.id);
		return fn.callValues(OP.CALL, helper.id, values, node);
	}
	// Only runtime-producing syntax and immutable initializer origins count as
	// proof. Type annotations/assertions alone never eliminate coercion hooks.
	scalar(fn, input, seen = new Set()) {
		const node = unwrapValue(input), k = ts.SyntaxKind;
		if (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node) ||
			[k.TrueKeyword, k.FalseKeyword, k.NullKeyword].includes(node.kind) || ts.isTypeOfExpression(node) || ts.isVoidExpression(node)) return true;
		if (fn.stateId(node) !== undefined) return true;
		if (ts.isIdentifier(node)) {
			if (['undefined', 'NaN', 'Infinity'].some(name => this.library.global(node, name))) return true;
			const symbol = this.compiler.resolveSymbol(node), declaration = symbol?.valueDeclaration;
			if (declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer &&
				(declaration.parent.flags & ts.NodeFlags.Const) && !seen.has(declaration)) {
				const visited = new Set(seen); visited.add(declaration); return this.scalar(fn, declaration.initializer, visited);
			}
		}
		if (ts.isPrefixUnaryExpression(node) && [k.PlusToken, k.MinusToken, k.ExclamationToken, k.TildeToken].includes(node.operator)) return true;
		if (ts.isBinaryExpression(node)) {
			if ([k.PlusToken, k.MinusToken, k.AsteriskToken, k.SlashToken, k.PercentToken, k.AsteriskAsteriskToken,
				k.AmpersandToken, k.BarToken, k.CaretToken, k.LessThanLessThanToken, k.GreaterThanGreaterThanToken, k.GreaterThanGreaterThanGreaterThanToken,
				k.EqualsEqualsToken, k.ExclamationEqualsToken, k.EqualsEqualsEqualsToken, k.ExclamationEqualsEqualsToken,
				k.LessThanToken, k.LessThanEqualsToken, k.GreaterThanToken, k.GreaterThanEqualsToken, k.InKeyword, k.InstanceOfKeyword].includes(node.operatorToken.kind)) return true;
			if ([k.AmpersandAmpersandToken, k.BarBarToken, k.QuestionQuestionToken].includes(node.operatorToken.kind))
				return this.scalar(fn, node.left, seen) && this.scalar(fn, node.right, seen);
		}
		if (ts.isConditionalExpression(node)) return this.scalar(fn, node.whenTrue, seen) && this.scalar(fn, node.whenFalse, seen);
		if (ts.isCallExpression(node)) {
			if (['Number', 'String', 'Boolean', 'BigInt'].some(name => this.library.global(node.expression, name))) return true;
			const symbol = this.compiler.checker.getSymbolAtLocation(node.expression);
			if (this.compiler.primitiveLanguage.nameKind(symbol?.name) && symbol?.declarations?.some(item => /[/\\]sdk[/\\]primitives\.d\.ts$/i.test(item.getSourceFile().fileName))) return true;
		}
		return false;
	}
	binary(fn, node) {
		const kind = node.operatorToken.kind;
		if (kind !== ts.SyntaxKind.EqualsEqualsToken && kind !== ts.SyntaxKind.ExclamationEqualsToken) return;
		const left = fn.expression(node.left), right = fn.expression(node.right);
		let result;
		// Nullish comparison never calls user code, even for arbitrary objects.
		if (unwrapValue(node.left).kind === ts.SyntaxKind.NullKeyword || unwrapValue(node.right).kind === ts.SyntaxKind.NullKeyword) {
			result = this.op(fn, VALUE.NULLISH, [unwrapValue(node.left).kind === ts.SyntaxKind.NullKeyword ? right : left], node, false);
		} else if (this.scalar(fn, node.left) && this.scalar(fn, node.right)) {
			result = this.op(fn, 130, [left, right], node, false);
		} else {
			this.library.use(fn, node);
			result = this.op(fn, 130, [left, right], node, false);
			const unresolved = fn.register(node);
			fn.emit(OP.EQ, unresolved, result, this.library.undefined(fn, node));
			const complete = fn.emit(OP.JUMP_FALSE, unresolved);
			fn.emit(OP.MOVE, result, this.call(fn, this.equalityHelper(node), [left, right], node));
			fn.patch(complete);
		}
		if (kind === ts.SyntaxKind.ExclamationEqualsToken) {
			const inverse = fn.register(node); fn.emit(OP.NOT, inverse, result); return inverse;
		}
		return result;
	}
	make(name, arity, node) {
		const fn = this.compiler.makeFunction(name), args = Array.from({ length: arity }, () => fn.register(node));
		this.compiler.callables.push({ fn: fn.id, arity });
		return { fn, args };
	}
	failConversion(fn, message, node) {
		const error = this.op(fn, 133, [fn.loadConstant(message, node)], node);
		fn.emit(OP.THROW, error);
	}
	equalityHelper(node) {
		if (this.helpers.has('equal')) return this.helpers.get('equal');
		const { fn, args: [left, right] } = this.make('__loose_equal', 2, node);
		this.helpers.set('equal', fn);
		const primitive = this.primitiveHelper(false, node), path = this.library.undefined(fn, node);
		const leftObject = this.op(fn, 29, [left], node), convertRight = fn.emit(OP.JUMP_FALSE, leftObject);
		const a = this.call(fn, primitive, [left, path], node);
		fn.emit(OP.RETURN, this.op(fn, 130, [a, right], node, false));
		fn.patch(convertRight);
		const b = this.call(fn, primitive, [right, path], node);
		fn.emit(OP.RETURN, this.op(fn, 130, [left, b], node, false));
		return fn;
	}
	primitiveHelper(stringHint, node) {
		const key = stringHint ? 'string' : 'default';
		if (this.helpers.has(key)) return this.helpers.get(key);
		const { fn, args: [value, path] } = this.make(`__to_primitive_${key}`, 2, node);
		this.helpers.set(key, fn);
		const builtin = this.op(fn, 131, [value, fn.loadConstant(stringHint ? 2 : 0, node)], node);
		const isObject = this.op(fn, 29, [builtin], node), doneBuiltin = fn.emit(OP.JUMP_FALSE, isObject);
		const array = this.op(fn, 47, [value], node), ordinary = fn.emit(OP.JUMP_FALSE, array);
		fn.emit(OP.RETURN, this.call(fn, this.arrayStringHelper(node), [value, path], node));
		fn.patch(ordinary);
		const result = this.library.undefined(fn, node), returns = [];
		for (const name of stringHint ? ['toString', 'valueOf'] : ['valueOf', 'toString']) {
			const property = fn.loadConstant(name, node), has = this.op(fn, VALUE.HAS, [value, property], node);
			const absent = fn.emit(OP.JUMP_FALSE, has);
			const method = this.library.get(fn, value, property, node);
			const type = this.op(fn, VALUE.TYPEOF, [method], node, false), callable = fn.register(node);
			fn.emit(OP.EQ, callable, type, fn.loadConstant('function', node));
			const notCallable = fn.emit(OP.JUMP_FALSE, callable);
			const returned = fn.callValues(OP.INVOKE_METHOD, method, [value], node);
			fn.emit(OP.MOVE, result, returned);
			returns.push(fn.emit(OP.JUMP_FALSE, this.op(fn, 29, [result], node)));
			const skipFallback = fn.emit(OP.JUMP);
			fn.patch(absent);
			if (name === 'toString') {
				fn.emit(OP.MOVE, result, this.op(fn, 131, [value, fn.loadConstant(1, node)], node));
				returns.push(fn.emit(OP.JUMP_FALSE, this.op(fn, 29, [result], node)));
			}
			fn.patch(notCallable); fn.patch(skipFallback);
		}
		this.failConversion(fn, 'Cannot convert object to primitive value', node);
		for (const jump of returns) fn.patch(jump);
		fn.emit(OP.RETURN, result);
		fn.patch(doneBuiltin); fn.emit(OP.RETURN, builtin);
		return fn;
	}
	arrayStringHelper(node) {
		if (this.helpers.has('array')) return this.helpers.get('array');
		const { fn, args: [array, path] } = this.make('__equality_array_string', 2, node);
		this.helpers.set('array', fn);
		// Ordinary object hooks need no path allocation; allocate only on the
		// first array, then share it through nested conversions.
		const missingPath = this.op(fn, VALUE.NULLISH, [path], node, false);
		const reusePath = fn.emit(OP.JUMP_FALSE, missingPath);
		fn.emit(OP.MOVE, path, this.op(fn, VALUE.ARRAY, [], node)); fn.patch(reusePath);
		const active = this.op(fn, VALUE.INCLUDES, [path, array, fn.loadConstant(0, node)], node);
		const enter = fn.emit(OP.JUMP_FALSE, active); fn.emit(OP.RETURN, fn.loadConstant('', node)); fn.patch(enter);
		const depth = this.library.get(fn, path, fn.loadConstant('length', node), node);
		const tooDeep = fn.register(node); fn.emit(OP.LE, tooDeep, fn.loadConstant(32, node), depth);
		const withinLimit = fn.emit(OP.JUMP_FALSE, tooDeep);
		this.failConversion(fn, 'Array string conversion exceeds 32 levels', node);
		fn.patch(withinLimit);
		this.op(fn, VALUE.PUSH, [path, array], node);
		const length = this.library.get(fn, array, fn.loadConstant('length', node), node);
		const index = fn.loadConstant(0, node), zero = fn.loadConstant(0, node), one = fn.loadConstant(1, node);
		const text = fn.loadConstant('', node), comma = fn.loadConstant(',', node);
		const start = fn.instructions.length, more = fn.register(node); fn.emit(OP.LT, more, index, length);
		const end = fn.emit(OP.JUMP_FALSE, more), separator = fn.register(node); fn.emit(OP.LT, separator, zero, index);
		const first = fn.emit(OP.JUMP_FALSE, separator); fn.emit(OP.ADD, text, text, comma); fn.patch(first);
		const value = this.library.get(fn, array, index, node), nullish = this.op(fn, VALUE.NULLISH, [value], node, false);
		const convert = fn.emit(OP.JUMP_FALSE, nullish), skip = fn.emit(OP.JUMP); fn.patch(convert);
		const primitive = this.call(fn, this.primitiveHelper(true, node), [value, path], node);
		const string = this.op(fn, VALUE.STRING, [primitive], node, false); fn.emit(OP.ADD, text, text, string);
		fn.patch(skip); fn.emit(OP.ADD, index, index, one); fn.emit(OP.JUMP, 0, 0, start);
		fn.patch(end); this.op(fn, VALUE.POP, [path], node); fn.emit(OP.RETURN, text);
		return fn;
	}
}
