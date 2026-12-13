// SilicTS single-use record scalar replacement. Project license not selected.
import ts from 'typescript';
import { OP } from './opcodes.mjs';

const K = ts.SyntaxKind;
const numeric = new Map([[K.PlusToken, OP.ADD], [K.MinusToken, OP.SUB], [K.AsteriskToken, OP.MUL]]);

// A private factory and its only immediate consumer may share field values
// instead of passing an owner. The closed layout proves the class initialization
// order and the copy-only constructor. This pass separately proves that the
// temporary's identity, mutations and prototype are never observed.
export function inlineTemporary(fn, callee, consumer, call) {
	const c = fn.compiler, heap = c.typedHeap;
	if (!heap || c.packageVersion !== 38 || fn.fixedRegisters || fn.pure || !fn.loops.length ||
		callee.receivesThis || callee.async || callee.generator || callee.parameterDispatch?.length ||
		callee.recordSignature || (callee.inlineSites ?? 0) >= 2 || call.arguments.length !== 1 ||
		!plain(call, consumer) || consumer.body.statements.length > 5) return;
	const arg = call.arguments[0], direct = ts.isNewExpression(arg);
	const factory = !direct && ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)
		? c.graph.functionDeclaration(arg.expression) : undefined;
	if (!direct && (!plain(arg, factory) || factory.body.statements.length !== 1 ||
		!ts.isReturnStatement(factory.body.statements[0]) || arg.arguments.length > 4)) return;
	const init = direct ? arg : factory.body.statements[0].expression;
	if (!init || !ts.isNewExpression(init)) return;
	const layout = heap.layouts.get(init);
	if (!layout || layout.recordLayout.length > 8) return;
	const inputs = heap.inputs.get(init) ?? init.arguments;
	if (!inputs || inputs.length !== layout.recordLayout.length) return;
	const { checker } = c;
	const number = checker.getNumberType(), string = checker.getStringType();
	const symbol = id => c.resolveSymbol(id);
	const parameter = symbol(consumer.parameters[0].name);
	if (!parameter || checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(consumer)) !== number) return;
	function plain(site, decl) {
		return decl && ts.isFunctionDeclaration(decl) && decl.body && ts.isSourceFile(decl.parent) &&
			c.graph.functions.has(decl) && !decl.modifiers?.length && !decl.asteriskToken && !decl.typeParameters &&
			ts.isIdentifier(site.expression) && c.resolveSymbol(site.expression)?.valueDeclaration === decl &&
			!ts.isOptionalChain(site) && !site.typeArguments && site.arguments.length === decl.parameters.length &&
			!site.arguments.some(ts.isSpreadElement) && decl.parameters.every(p =>
				ts.isIdentifier(p.name) && p.name.text !== 'this' && !p.dotDotDotToken && !p.initializer && !p.questionToken);
	}
	function type(node) {
		const t = checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(node));
		return t === number ? number : t === string ? string : undefined;
	}

	// Keep this a short straight-line program. All input expressions run once
	// in source order, including unused or overwritten arguments. Scalar names
	// point at definitions so an alias taken before a write sees the old value.
	const fields = new Map(), locals = new Map(), terms = [];
	const term = (node, t, values) => {
		if (!t || terms.length >= 24) return;
		const result = { node, type: t, ...values };
		terms.push(result);
		return result;
	};
	function literal(node) {
		if (ts.isStringLiteralLike(node)) return term(node, string, { literal: node.text });
		if (ts.isNumericLiteral(node)) return term(node, number, { literal: Number(node.text) });
	}
	if (factory) for (const [i, p] of factory.parameters.entries()) {
		const t = type(p.name);
		if (!t || t !== type(arg.arguments[i])) return;
		const key = symbol(p.name);
		if (!key || locals.has(key)) return;
		locals.set(key, t === string && ts.isStringLiteralLike(arg.arguments[i])
			? literal(arg.arguments[i]) : term(p, t, { input: i }));
	}
	for (const [i, [key, kind]] of layout.recordLayout.entries()) {
		const input = inputs[i];
		const value = direct
			? (ts.isStringLiteralLike(input) ? literal(input) : term(input, type(input), { input: i }))
			: (ts.isIdentifier(input) ? locals.get(symbol(input)) : literal(input));
		if (!value || value.type !== (kind === 11 ? number : kind === 13 ? string : undefined)) return;
		fields.set(key, value);
	}
	locals.clear();
	function field(n) {
		if (!ts.isPropertyAccessExpression(n) || ts.isOptionalChain(n) || !ts.isIdentifier(n.name) ||
			!ts.isIdentifier(n.expression) || symbol(n.expression) !== parameter) return;
		const entry = heap.fields.get(n) ?? heap.managedFields.get(n);
		if (entry?.key === n.name.text) return entry.key;
	}
	function read(n, depth = 0) {
		if (depth > 12) return;
		if (ts.isParenthesizedExpression(n)) return read(n.expression, depth + 1);
		if (ts.isIdentifier(n)) return locals.get(symbol(n));
		if (ts.isPropertyAccessExpression(n) && !ts.isOptionalChain(n)) {
			const key = field(n);
			if (key) return fields.get(key);
			if (n.name.text !== 'length') return;
			const text = read(n.expression, depth + 1);
			if (text?.type === string) return term(n, number, typeof text.literal === 'string'
				? { literal: text.literal.length } : { op: OP.SEQ_OP, left: text });
			return;
		}
		if (ts.isBinaryExpression(n) && numeric.has(n.operatorToken.kind) && type(n) === number) {
			const left = read(n.left, depth + 1), right = read(n.right, depth + 1);
			if (left?.type === number && right?.type === number)
				return term(n, number, { op: numeric.get(n.operatorToken.kind), left, right });
			return;
		}
		return literal(n);
	}
	const body = consumer.body.statements;
	for (const s of body.slice(0, -1)) {
		if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const &&
			s.declarationList.declarations.length === 1) {
			const d = s.declarationList.declarations[0];
			if (!ts.isIdentifier(d.name) || d.type || !d.initializer || !symbol(d.name)) return;
			const value = read(d.initializer);
			if (!value) return;
			locals.set(symbol(d.name), value);
		} else if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) &&
			s.expression.operatorToken.kind === K.EqualsToken) {
			const key = field(s.expression.left);
			if (!key) return;
			const value = read(s.expression.right);
			if (!value || value.type !== fields.get(key)?.type) return;
			fields.set(key, value);
		} else return;
	}
	const last = body.at(-1);
	if (!last || !ts.isReturnStatement(last) || !last.expression) return;
	const result = read(last.expression);
	if (result?.type !== number) return;

	if (factory) {
		c.libraryLanguage.checkArguments(arg);
		for (const value of arg.arguments) c.assertRuntimeValue(value);
	}
	for (const value of terms) if (typeof value.literal === 'string')
		c.checkStringLiteral(value.literal, value.node);
	callee.inlineSites = (callee.inlineSites ?? 0) + 1;
	// A literal's only possible observation here is its checked UTF-16
	// length. Omit its payload entirely when the final use is projected.
	const args = (direct ? inputs : arg.arguments).map(n => ts.isStringLiteralLike(n) ? undefined : fn.expression(n));
	function emit(value) {
		if (value.input !== undefined) return args[value.input];
		if (value.reg !== undefined) return value.reg;
		if (value.literal !== undefined) return value.reg = fn.loadConstant(value.literal, call);
		const left = emit(value.left), right = value.right ? emit(value.right) : 0;
		value.reg = fn.register(call);
		fn.emit(value.op, value.reg, left, right, call);
		return value.reg;
	}
	// Preserve the evaluation (and any numeric faults) of overwritten terms.
	for (const value of terms) if (value.op !== undefined) emit(value);
	return emit(result);
}
