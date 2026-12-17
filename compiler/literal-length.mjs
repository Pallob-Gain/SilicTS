// SilicTS bounded string-length projection. Project license not selected.
import ts from 'typescript';
import { OP } from './opcodes.mjs';

// Evaluate only returns, local aliases and branches over the passed values.
// Both flag values must prove an exact UTF-16 length without reading any
// mutable state. An unknown expression, including an unused one, aborts.
function project(compiler, root, inputs) {
	const { checker } = compiler;
	let fuel = 48;
	function run(decl, args, depth) {
		if (depth > 3 || !ts.isFunctionDeclaration(decl) || !ts.isSourceFile(decl.parent) ||
			decl.modifiers?.length || decl.asteriskToken || !decl.body || decl.typeParameters ||
			decl.parameters.length !== args.length || decl.getSourceFile() !== root.getSourceFile()) return;
		const locals = new Map();
		for (const [i, p] of decl.parameters.entries()) {
			if (!ts.isIdentifier(p.name) || p.questionToken || p.dotDotDotToken || p.initializer ||
				!accepts(p.name, args[i])) return;
			locals.set(compiler.resolveSymbol(p.name), args[i]);
		}
		function accepts(id, value) {
			const type = checker.getTypeAtLocation(id);
			return typeof value === 'string' && type === checker.getStringType() ||
				typeof value === 'boolean' && type === checker.getBooleanType();
		}
		function read(node) {
			if (--fuel < 0) return;
			if (ts.isIdentifier(node)) return locals.get(compiler.resolveSymbol(node));
			if (ts.isParenthesizedExpression(node)) return read(node.expression);
			if (ts.isConditionalExpression(node)) {
				const flag = read(node.condition);
				if (typeof flag === 'boolean') return read(flag ? node.whenTrue : node.whenFalse);
			}
			if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && node.name.text === 'length') {
				const text = read(node.expression);
				if (typeof text === 'string') return text.length;
			}
			if (ts.isCallExpression(node) && !node.questionDotToken && !node.typeArguments &&
				ts.isIdentifier(node.expression) && node.arguments.length <= 4) {
				const next = compiler.graph.functionDeclaration(node.expression);
				if (!next || next !== compiler.resolveSymbol(node.expression)?.valueDeclaration) return;
				return run(next, node.arguments.map(read), depth + 1);
			}
		}
		const next = Symbol();
		function statement(s) {
			if (--fuel < 0) return;
			if (ts.isReturnStatement(s) && s.expression) return read(s.expression);
			if (ts.isBlock(s)) {
				for (const item of s.statements) {
					const result = statement(item);
					if (result !== next) return result;
				}
				return next;
			}
			if (ts.isIfStatement(s)) {
				const flag = read(s.expression);
				if (typeof flag !== 'boolean') return;
				return flag ? statement(s.thenStatement) : s.elseStatement ? statement(s.elseStatement) : next;
			}
			if (ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.BlockScoped)) {
				for (const d of s.declarationList.declarations) {
					if (!ts.isIdentifier(d.name) || !d.initializer) return;
					const value = read(d.initializer);
					if (!accepts(d.name, value)) return;
					locals.set(compiler.resolveSymbol(d.name), value);
				}
				return next;
			}
			if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression)) {
				const {left, operatorToken, right} = s.expression;
				if (operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isIdentifier(left)) return;
				const symbol = compiler.resolveSymbol(left), value = read(right);
				if (!locals.has(symbol) || !accepts(left, value)) return;
				locals.set(symbol, value);
				return next;
			}
		}
		const result = statement(decl.body);
		const signature = checker.getSignatureFromDeclaration(decl);
		if (!signature) return;
		const output = checker.getReturnTypeOfSignature(signature);
		if (depth ? output !== checker.getStringType() :
			!checker.isTypeAssignableTo(output, checker.getNumberType())) return;
		return result;
	}
	return run(root, inputs, 0);
}

export function inlineLiteralLength(fn, callee, decl, node) {
	if (fn.fixedRegisters || fn.pure || !fn.loops.length ||
		callee.receivesThis || callee.async || callee.generator || callee.parameterDispatch?.length ||
		(callee.inlineSites ?? 0) >= 2 || node.arguments.length < 2 || node.arguments.length > 4 ||
		!ts.isIdentifier(node.expression) || decl !== fn.compiler.resolveSymbol(node.expression)?.valueDeclaration) return;
	// Project only exact .length results. Let ordinary lowering perform
	// any narrow or floating conversion at the boundary of the call.
	const type = fn.compiler.machine.report.kinds.get(node);
	if (!type || fn.compiler.machine.kind(type) !== 6) return;
	const word = length => ({ primitive: 6, bits: String(length) });
	const flag = node.arguments.findIndex(arg => !ts.isStringLiteralLike(arg));
	if (flag < 0 || !node.arguments.every((arg, i) => i === flag || ts.isStringLiteralLike(arg))) return;
	const evaluate = value => project(fn.compiler, decl, node.arguments.map((arg, i) => i === flag ? value : arg.text));
	const yes = evaluate(true), no = evaluate(false);
	if (typeof yes !== 'number' || typeof no !== 'number') return;
	// Keep the literal limits even though the bytes can leave the package.
	for (const [i, arg] of node.arguments.entries())
		if (i !== flag) fn.compiler.checkStringLiteral(arg.text, arg);
	// Preserve the test and its effects even when the two lengths agree.
	const condition = fn.expression(node.arguments[flag]);
	callee.inlineSites = (callee.inlineSites ?? 0) + 1;
	const out = fn.register(node), otherwise = fn.emit(OP.JUMP_FALSE, condition);
	fn.emit(OP.CONST, out, fn.compiler.constant(word(yes)), 0, node);
	const end = fn.emit(OP.JUMP);
	fn.patch(otherwise);
	fn.emit(OP.CONST, out, fn.compiler.constant(word(no)), 0, node);
	fn.patch(end);
	return out;
}
