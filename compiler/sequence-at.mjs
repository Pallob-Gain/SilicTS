// SilicTS sequence at() lowering. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { REP } from './types.mjs';

// Only source-level access to known sequences uses the dense operations.
// Internal protocol reads and map construction still need absence/holes.
export function sequenceReference(library, fn, node, type) {
	const compiler = library.compiler;
	if ((!compiler.machine && compiler.packageVersion !== 38) || node.questionDotToken) return;
	const string = library.string(type);
	const owner = compiler.checker.getNonNullableType(type);
	if (!string && !(owner.isUnion() ? owner.types : [owner]).every(item => library.array(item))) return;

	const argument = ts.isElementAccessExpression(node) ? node.argumentExpression : undefined;
	const key = argument && compiler.checker.getTypeAtLocation(argument);
	const length = key ? key.isStringLiteral() && key.value === 'length'
		: ts.isPropertyAccessExpression(node) && node.name.text === 'length';
	if (!length) {
		if (!key) return;
		const numeric = (key.isUnion() ? key.types : [key]).every(item =>
			numericRepresentation(item).like || compiler.primitiveLanguage.typeKind(item) ||
			(item.isStringLiteral() && /^(0|[1-9][0-9]*)$/.test(item.value)));
		if (!numeric) return;
	}
	library.use(fn, node, !string);
	// Capture the receiver and index only once, before a right-hand side
	// or a callback can mutate the original references.
	const object = fn.expression(node.expression);
	// A call or getter can return a stale asserted key. Evaluate it once,
	// before the RHS, and require the promised key before using length.
	if (length && argument && !ts.isStringLiteralLike(argument)) {
		const actual = fn.expression(argument), match = fn.register(argument);
		fn.emit(OP.EQ, match, actual, fn.loadConstant('length', argument), argument);
		fn.emit(OP.NOT, match, match, 0, argument);
		const valid = fn.emit(OP.JUMP_FALSE, match);
		fn.emit(OP.PANIC, 2, 0, 0, argument); // Unreachable for a valid singleton key.
		fn.patch(valid);
	}
	const index = length ? undefined : fn.expression(argument);
	return {
		object, key: index,
		get() {
			const result = fn.register(node);
			fn.emit(length ? OP.SEQ_OP : OP.SEQ_GET, result, object, length ? 0 : index);
			const kind = library.machineLists?.reads.get(node);
			if (kind !== undefined) fn.emit(OP.UNBOX, result, result, kind ? REP.U8 + kind - 1 : REP.NUMBER, node);
			else if (!length && !string) fn.checkScalarRead(node, result, type, true);
			return result;
		},
		set(value) {
			if (string) fn.fail(node, 'Strings are read-only');
			if (length) fn.emit(OP.SEQ_OP, fn.register(node), object, value + 1);
			else fn.emit(OP.SEQ_SET, object, index, value);
		},
	};
}

/** Older versions expand .at() into the original operations. */
export function sequenceAt(library, fn, object, args, node, kind) {
	if (args.length > 1 || args.some(ts.isSpreadElement)) fn.fail(node, 'at() expects at most one non-spread index');
	// Evaluate the argument once, before reading length; conversion follows length.
	const raw = args.length ? fn.expression(args[0]) : fn.loadConstant(0, node);
	if (library.compiler.machine || library.compiler.packageVersion === 38) {
		library.use(fn, node, kind !== 'string');
		const result = fn.register(node);
		fn.emit(OP.SEQ_AT, result, object, raw);
		return result;
	}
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
