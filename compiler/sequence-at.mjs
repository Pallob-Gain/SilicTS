// SilicTS sequence at() lowering. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

/** Existing-opcode Option access; no new runtime entry point or package format. */
export function sequenceAt(library, fn, object, args, node, kind) {
	if (args.length > 1 || args.some(ts.isSpreadElement)) fn.fail(node, 'at() expects at most one non-spread index');
	// Evaluate the argument once, before reading length; conversion follows length.
	const raw = args.length ? fn.expression(args[0]) : fn.loadConstant(0, node);
	const length = library.op(fn, kind === 'string' ? 64 : 1,
		kind === 'string' ? [object] : [object, fn.loadConstant('length', node)], node, kind !== 'string');
	const number = library.op(fn, 35, [raw], node, false);
	const index = library.op(fn, 100, [number], node, false);
	const zero = fn.loadConstant(0, node), result = library.undefined(fn, node);
	const finiteIndex = fn.emit(OP.JUMP_FALSE, library.op(fn, 113, [index], node, false));
	fn.emit(OP.MOVE, index, zero);
	fn.patch(finiteIndex);
	const negative = fn.register(node);
	fn.emit(OP.LT, negative, index, zero);
	const positive = fn.emit(OP.JUMP_FALSE, negative);
	fn.emit(OP.ADD, index, index, length);
	fn.patch(positive);
	// Infinity remains out of range; negative fractions truncate towards zero.
	const low = fn.register(node), high = fn.register(node);
	fn.emit(OP.LT, low, index, zero);
	const nonnegative = fn.emit(OP.JUMP_FALSE, low), outside = fn.emit(OP.JUMP);
	fn.patch(nonnegative);
	fn.emit(OP.LT, high, index, length);
	const end = fn.emit(OP.JUMP_FALSE, high);
	const value = library.op(fn, kind === 'string' ? 65 : 1, [object, index], node, kind !== 'string');
	fn.emit(OP.MOVE, result, value);
	fn.patch(outside); fn.patch(end);
	return result;
}
