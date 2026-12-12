// SilicTS closed conditional receiver dispatch. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

const bare = node => ts.isParenthesizedExpression(node) ? bare(node.expression) : node;

// A receiver's original condition is evaluated exactly once. Carry the chosen
// arm in an ordinary typed local, never in a JS-visible property. The tag is
// local to this activation. An escape to another function cannot read it.
export function receiverChoice(access, value, key, { origin, declaration, written }) {
	const scope = ts.findAncestor(access, ts.isFunctionLike);
	let constructor = false;
	for (let depth = 0; depth <= 32; depth++) {
		value = bare(value);
		if (!constructor && ts.isNewExpression(value)) {
			value = value.expression;
			constructor = true;
			continue;
		}
		if (ts.isConditionalExpression(value)) break;
		const decl = declaration(value);
		if (!decl || !ts.isVariableDeclaration(decl) || written.has(decl) ||
			!ts.isIdentifier(decl.name) || !decl.initializer || decl.end > access.pos ||
			!ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const) ||
			!ts.isVariableStatement(decl.parent.parent) ||
			ts.findAncestor(decl, ts.isFunctionLike) !== scope ||
			decl.getSourceFile() !== access.getSourceFile() || ts.findAncestor(decl, ts.isTryStatement)) return;
		value = decl.initializer;
	}
	if (!ts.isConditionalExpression(value) || ts.findAncestor(value, ts.isFunctionLike) !== scope) return;
	const arms = [];
	function add(node) {
		if (arms.length >= 8) return false;
		const inner = bare(node);
		if (ts.isConditionalExpression(inner)) return add(inner.whenTrue) && add(inner.whenFalse);
		const slot = origin(node, constructor)?.get(key);
		if (!slot) return false;
		arms.push(slot);
		return true;
	}
	if (add(value) && new Set(arms).size > 1) return { selector: value, arms, key };
}

// Emit the original receiver expression, also keeping the selected arm
// available across argument evaluation, writes and later calls on the alias.
export function emitReceiverChoice(fn, root, count) {
	const result = fn.register(root), tag = fn.register(root);
	let next = 0;
	function emit(node) {
		const inner = bare(node);
		if (!ts.isConditionalExpression(inner)) {
			fn.emit(OP.MOVE, result, fn.expression(node), 0, node);
			if (count !== 2) fn.emit(OP.CONST, tag, fn.compiler.constant(next++, node), 0, node);
			return;
		}
		const test = fn.condition(inner.condition);
		if (count === 2) fn.emit(OP.MOVE, tag, test, 0, inner.condition);
		const other = fn.emit(OP.JUMP_FALSE, test);
		emit(inner.whenTrue);
		const done = fn.emit(OP.JUMP);
		fn.patch(other); emit(inner.whenFalse); fn.patch(done);
	}
	emit(root);
	(fn.receiverTags ??= new Map()).set(root, tag);
	return result;
}

// Keep each callee as a single native body. A balanced tree needs at most
// three scalar comparisons for eight implementations. Shared subtrees whose
// leaves inherit one implementation collapse to a single direct call.
export function dispatchChoice(fn, node, tag, targets, receiver, args) {
	const result = fn.register(node);
	function branch(begin, end) {
		const target = targets[begin];
		if (targets.slice(begin, end).every(t => t === target)) {
			fn.calls.add(target.id);
			fn.callSites.push({ function: target.id, node });
			const value = fn.callValues(OP.CALL, target.id, target.receivesThis ? [receiver, ...args] : args, node);
			fn.emit(OP.MOVE, result, value, 0, node);
			return;
		}
		const middle = (begin + end) >>> 1;
		let test = tag;
		if (targets.length !== 2) {
			test = fn.register(node);
			fn.emit(OP.LT, test, tag, fn.loadConstant(middle, node), node);
		}
		const other = fn.emit(OP.JUMP_FALSE, test);
		branch(begin, middle);
		const done = fn.emit(OP.JUMP);
		fn.patch(other); branch(middle, end); fn.patch(done);
	}
	branch(0, targets.length);
	return result;
}
