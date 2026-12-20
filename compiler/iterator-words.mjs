// SilicTS word operations in scalar iterator loops. Project license not selected.
import ts from 'typescript';
import { OP } from './opcodes.mjs';
import { MACHINE_OP as M } from './numeric-bytecode.mjs';

export const isWord = type => type === 'i32' || type === 'int';

export function wordBinary(fn, dest, left, selector, right, at) {
	fn.emit(OP.PRIMITIVE, dest, left, (6 | selector << 8 | right << 16) >>> 0, at);
}

// An uncaptured postfix update can write the counter directly. The yielded
// snapshot is separate, even when the loop assigns to the counter itself.
export function postfixWord(fn, value, expr) {
	if (fn.fixedRegisters || !ts.isPostfixUnaryExpression(expr) || !ts.isIdentifier(expr.operand)) return;
	const { checker, machine } = fn.compiler;
	const { conversions, kinds } = machine.report;
	const target = fn.local(expr.operand);
	if (!target?.mutable || target.cell || !isWord(kinds.get(expr)) ||
		!checker.isTypeAssignableTo(checker.getTypeAtLocation(expr.operand), checker.getNumberType())) return;
	const edge = conversions.get(expr);
	if (edge && (edge.mode || !isWord(edge.to))) return;
	const op = expr.operator === ts.SyntaxKind.PlusPlusToken ? M.ADD : M.SUB;
	fn.emit(OP.MOVE, value, target.register, 0, expr);
	const one = fn.loadConstant({ primitive: 6, bits: '1' }, expr);
	wordBinary(fn, target.register, value, op, one, expr);
	return true;
}

const reductions = new Map([
	['+', M.ADD], ['-', M.SUB], ['*', M.MUL], ['&', M.AND], ['|', M.OR], ['^', M.XOR],
]);

// Use the local accumulator as the primitive destination. Neither read
// needs a snapshot: both operands are plain registers and the result is
// discarded. Retain the original operation order, including signed wrap.
export function reduceWord(fn, node, index, group = 1, advance) {
	const body = node.statement;
	const statement = ts.isBlock(body) && body.statements.length === 1 ? body.statements[0] : body;
	if (fn.pure || !ts.isExpressionStatement(statement)) return;
	const write = ts.skipParentheses(statement.expression);
	if (!ts.isBinaryExpression(write) || !ts.isIdentifier(write.left)) return;
	const compound = write.operatorToken.kind !== ts.SyntaxKind.EqualsToken;
	const expr = compound ? write : ts.skipParentheses(write.right);
	if (!ts.isBinaryExpression(expr) || !ts.isIdentifier(expr.left) || !ts.isIdentifier(expr.right)) return;
	const { machine, checker } = fn.compiler;
	const { operations, conversions, kinds } = machine.report;
	const op = operations.get(expr), selector = reductions.get(op?.op);
	if (!selector || ts.tokenToString(expr.operatorToken.kind) !== op.op + (compound ? '=' : '')) return;
	if (![op.left, op.right, op.result, kinds.get(write.left)].every(isWord)) return;
	for (const input of [write, expr, expr.left, expr.right]) {
		const edge = conversions.get(input);
		if (edge && (edge.mode || !isWord(edge.to) || edge.from && !isWord(edge.from))) return;
	}
	const target = fn.local(write.left);
	if (!target?.mutable || target.cell || target.register === index) return;
	const scalar = arg => {
		const slot = fn.local(arg);
		if (slot && !slot.cell && checker.isTypeAssignableTo(checker.getTypeAtLocation(arg), checker.getNumberType()))
			return slot.register;
	};
	const left = scalar(expr.left), right = scalar(expr.right);
	if (!(left === target.register && right === index || left === index && right === target.register)) return;
	// A private iterator has already evaluated its next step, including
	// any observable await. Group only a proven synchronous range.
	for (let i = 0; i < group; ++i) {
		if (i) advance();
		wordBinary(fn, target.register, left, selector, right, expr);
	}
	return true;
}
