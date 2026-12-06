// SilicTS exact, resource-bounded BigInt lowering. No project license selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

export const BIGINT_MAX_BITS = 4096;
export function bigintConstant(text) {
	const value = BigInt(text.replaceAll('_', '').replace(/n$/, ''));
	if ((value < 0n ? -value : value).toString(2).length > BIGINT_MAX_BITS) throw new Error('BigInt magnitude exceeds 4096-bit resource limit');
	return { bigint: value.toString() };
}
export class BigIntLanguage {
	constructor(compiler) { this.compiler = compiler; }
	use() { this.compiler.minimumVersion = Math.max(this.compiler.minimumVersion, 33); }
	type(node) {
		const type = this.compiler.checker.getTypeAtLocation(node);
		return (type.isUnion() ? type.types : [type]).some(type => !!(type.flags & ts.TypeFlags.BigIntLike));
	}
	dynamicUpdate(node) {
		const type = this.compiler.checker.getTypeAtLocation(node);
		return !!(type.flags & ts.TypeFlags.Any) || (type.isUnion() &&
			type.types.some(item => !!(item.flags & ts.TypeFlags.BigIntLike)) &&
			type.types.some(item => !(item.flags & ts.TypeFlags.BigIntLike)));
	}
	op(fn, code, args, node) { this.use(); return this.compiler.libraryLanguage.op(fn, code, args, node, false); }
	literal(fn, text, node) {
		this.use();
		try { return fn.loadConstant(bigintConstant(text), node); }
		catch (error) { fn.fail(node, error.message); }
	}
	expression(fn, node) {
		if (ts.isBigIntLiteral(node)) return this.literal(fn, node.text, node);
		const k = ts.SyntaxKind;
		if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
			[k.PlusPlusToken, k.MinusMinusToken].includes(node.operator) &&
			this.dynamicUpdate(node.operand)) {
			const library = this.compiler.libraryLanguage;
			const ref = this.compiler.classes?.reference?.(fn, node.operand) ?? library.reference(fn, node.operand);
			const raw = ref ? ref.get() : fn.readTarget(node.operand);
			const old = this.op(fn, 139, [raw, fn.loadConstant(0, node)], node);
			const value = this.op(fn, 139, [old, fn.loadConstant(node.operator === k.PlusPlusToken ? 1 : -1, node)], node);
			if (ref) ref.set(value); else fn.writeTarget(node.operand, value);
			return ts.isPostfixUnaryExpression(node) ? old : value;
		}
		if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && this.type(node.operand)) {
			const op = node.operator;
			if (op === k.PlusToken) fn.fail(node, 'Unary + is not defined for BigInt; use Number(value) for an explicit conversion');
			if (op === k.PlusPlusToken || op === k.MinusMinusToken) {
				this.use();
				const library = this.compiler.libraryLanguage;
				const ref = this.compiler.classes?.reference?.(fn, node.operand) ?? library.reference(fn, node.operand);
				const old = ref ? ref.get() : fn.readTarget(node.operand);
				const value = fn.register(node), one = this.literal(fn, '1', node);
				fn.emit(op === k.PlusPlusToken ? OP.ADD : OP.SUB, value, old, one);
				if (ref) ref.set(value); else fn.writeTarget(node.operand, value);
				return ts.isPostfixUnaryExpression(node) ? old : value;
			}
			if (op === k.MinusToken) {
				this.use(); const value = fn.expression(node.operand), result = fn.register(node);
				fn.emit(OP.NEG, result, value); return result;
			}
			if (op === k.TildeToken) return this.op(fn, 40, [fn.expression(node.operand)], node);
		}
		if (ts.isBinaryExpression(node) && (this.type(node.left) || this.type(node.right))) return this.binary(fn, node);
	}
	nativeComparison(fn, node, leftKind, rightKind, operation) {
		const compiler = this.compiler, k = ts.SyntaxKind;
		const big = operand => this.type(operand);
		const dynamic = operand => !!(compiler.checker.getTypeAtLocation(operand).flags & ts.TypeFlags.Any) || this.dynamicUpdate(operand);
		if (!big(node.left) && !big(node.right) && !dynamic(node.left) && !dynamic(node.right)) return;
		const exactBig = operand => {
			const type = compiler.checker.getTypeAtLocation(operand);
			return (type.isUnion() ? type.types : [type]).every(item => !!(item.flags & ts.TypeFlags.BigIntLike));
		};
		if (exactBig(node.left) || exactBig(node.right)) return this.binary(fn, node);
		this.use();
		const primitive = compiler.primitiveLanguage;
		const target = primitive.agree(node, 0, leftKind, rightKind);
		// Evaluate both operands before either conversion, exactly once. Dynamic
		// operands keep the original primitive conversion path unless BigInt is
		// actually present; fully typed primitive comparisons never enter here.
		const left = fn.expression(node.left), right = fn.expression(node.right), result = fn.register(node);
		const branches = [];
		for (const [operand, value] of [[node.left,left],[node.right,right]]) {
			if (!dynamic(operand) && !big(operand)) continue;
			const kind = compiler.libraryLanguage.op(fn, 34, [value], node, false), isBig = fn.register(node);
			fn.emit(OP.EQ, isBig, kind, fn.loadConstant('bigint', node));
			const next = fn.emit(OP.JUMP_FALSE, isBig); branches.push(fn.emit(OP.JUMP)); fn.patch(next);
		}
		const reverse = node.operatorToken.kind === k.GreaterThanToken || node.operatorToken.kind === k.GreaterThanEqualsToken;
		const a = primitive.convert(fn, left, target, node.left), b = primitive.convert(fn, right, target, node.right);
		fn.emit(OP.MOVE, result, primitive.op(fn, target, operation, reverse ? b : a, reverse ? a : b, node));
		const done = fn.emit(OP.JUMP);
		for (const branch of branches) fn.patch(branch);
		fn.emit(operation === 12 ? OP.EQ : operation === 13 ? OP.LT : OP.LE, result, reverse ? right : left, reverse ? left : right);
		fn.patch(done);
		if (node.operatorToken.kind === k.ExclamationEqualsEqualsToken) fn.emit(OP.NOT, result, result);
		return result;
	}
	binary(fn, node) {
		const k = ts.SyntaxKind, kind = node.operatorToken.kind;
		const plain = new Map([[k.PlusToken, OP.ADD], [k.MinusToken, OP.SUB], [k.AsteriskToken, OP.MUL], [k.SlashToken, OP.DIV], [k.PercentToken, OP.MOD],
			[k.EqualsEqualsEqualsToken, OP.EQ], [k.ExclamationEqualsEqualsToken, OP.EQ], [k.LessThanToken, OP.LT], [k.GreaterThanToken, OP.LT], [k.LessThanEqualsToken, OP.LE], [k.GreaterThanEqualsToken, OP.LE]]);
		const values = new Map([[k.AmpersandToken, 37], [k.BarToken, 38], [k.CaretToken, 39], [k.LessThanLessThanToken, 41], [k.GreaterThanGreaterThanToken, 42], [k.GreaterThanGreaterThanGreaterThanToken, 43], [k.AsteriskAsteriskToken, 44]]);
		const compounds = new Map([[k.PlusEqualsToken, OP.ADD], [k.MinusEqualsToken, OP.SUB], [k.AsteriskEqualsToken, OP.MUL], [k.SlashEqualsToken, OP.DIV], [k.PercentEqualsToken, OP.MOD]]);
		const valueCompounds = new Map([[k.AmpersandEqualsToken, 37], [k.BarEqualsToken, 38], [k.CaretEqualsToken, 39], [k.LessThanLessThanEqualsToken, 41], [k.GreaterThanGreaterThanEqualsToken, 42], [k.GreaterThanGreaterThanGreaterThanEqualsToken, 43], [k.AsteriskAsteriskEqualsToken, 44]]);
		if (!plain.has(kind) && !values.has(kind) && !compounds.has(kind) && !valueCompounds.has(kind)) return;
		this.use();
		if (compounds.has(kind) || valueCompounds.has(kind)) {
			const library = this.compiler.libraryLanguage;
			const ref = this.compiler.classes?.reference?.(fn, node.left) ?? library.reference(fn, node.left);
			const left = ref ? ref.get() : fn.readTarget(node.left), right = fn.expression(node.right);
			let result;
			if (valueCompounds.has(kind)) result = this.op(fn, valueCompounds.get(kind), [left, right], node);
			else { result = fn.register(node); fn.emit(compounds.get(kind), result, left, right); }
			if (ref) ref.set(result); else fn.writeTarget(node.left, result);
			return result;
		}
		const left = fn.expression(node.left), right = fn.expression(node.right);
		if (values.has(kind)) return this.op(fn, values.get(kind), [left, right], node);
		const result = fn.register(node), reverse = kind === k.GreaterThanToken || kind === k.GreaterThanEqualsToken;
		fn.emit(plain.get(kind), result, reverse ? right : left, reverse ? left : right);
		if (kind === k.ExclamationEqualsEqualsToken) fn.emit(OP.NOT, result, result);
		return result;
	}
	call(fn, node) {
		if (!ts.isCallExpression(node)) return;
		const expression = node.expression, library = this.compiler.libraryLanguage;
		if (ts.isIdentifier(expression) && library.global(expression, 'BigInt')) {
			if (node.arguments.length !== 1 || ts.isSpreadElement(node.arguments[0])) fn.fail(node, 'BigInt requires one scalar argument');
			return this.op(fn, 134, [fn.expression(node.arguments[0])], node);
		}
		if (!ts.isPropertyAccessExpression(expression)) return;
		const name = expression.name.text;
		if (library.global(expression.expression, 'BigInt') && ['asIntN', 'asUintN'].includes(name)) {
			if (node.arguments.length !== 2 || node.arguments.some(ts.isSpreadElement)) fn.fail(node, `BigInt.${name} requires a width and a BigInt`);
			return this.op(fn, name === 'asIntN' ? 135 : 136, node.arguments.map(argument => fn.expression(argument)), node);
		}
		if (!this.type(expression.expression)) return;
		if (['valueOf', 'toString'].includes(name)) {
			const type = this.compiler.checker.getTypeAtLocation(expression.expression);
			if (type.isUnion() && type.types.some(item => !(item.flags & ts.TypeFlags.BigIntLike)))
				fn.fail(node, 'Narrow the receiver to bigint before calling BigInt.toString/valueOf; Number instance methods are not implemented');
		}
		if (name === 'valueOf') {
			if (node.arguments.length) fn.fail(node, 'BigInt.valueOf takes no arguments');
			// Validate the receiver even if a source assertion lied.
			return this.op(fn, 138, [fn.expression(expression.expression)], node);
		}
		if (name === 'toString') {
			if (node.arguments.length > 1 || node.arguments.some(ts.isSpreadElement)) fn.fail(node, 'BigInt.toString supports an optional radix');
			const receiver = fn.expression(expression.expression);
			return this.op(fn, 137, [receiver, node.arguments.length ? fn.expression(node.arguments[0]) : library.undefined(fn, node)], node);
		}
	}
}
