// SilicTS sequence at() lowering. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { REP } from './types.mjs';
import { optionalIndex } from './optional-chains.mjs';
import { optionalRead } from './optional-types.mjs';
import { isLengthKey, keyTypes, readsLength } from './length-keys.mjs';

// A key that names one element: a number or a text such as '0'.
const isIndex = (library, type) => numericRepresentation(type).like || library.compiler.primitiveLanguage.typeKind(type) ||
	type.isStringLiteral() && /^(0|[1-9][0-9]*)$/.test(type.value);

const sequences = (library, type) => {
	const owner = library.compiler.checker.getNonNullableType(type);
	return (owner.isUnion() ? owner.types : [owner]).every(item => library.array(item) || library.string(item));
};

// Only source-level access to known sequences uses the dense operations.
// Internal protocol reads and map construction still need absence/holes.
export function sequenceReference(library, fn, node, type) {
	const compiler = library.compiler;
	const argument = ts.isElementAccessExpression(node) ? node.argumentExpression : undefined;
	const key = argument && compiler.checker.getTypeAtLocation(argument);
	const optional = optionalRead(node);
	if (key && compiler.machine && readsLength(compiler.checker, type, key)) return mixedReference(library, fn, node, type, optional);
	const keys = key && keyTypes(compiler.checker, key);
	const length = keys ? keys.every(isLengthKey)
		: ts.isPropertyAccessExpression(node) && node.name.text === 'length';
	// T extends i32[] has the length operation of its constraint.
	if (length) type = compiler.checker.getBaseConstraintOfType(type) ?? type;
	const string = library.string(type);
	if (!sequences(library, type)) return;
	if (!length) {
		// Array elements can be absent inside the length as well.
		if (!key || optional && !(string && compiler.machine?.integerIndex(argument))) return;
		if (!keys.every(item => isIndex(library, item))) return;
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
			if (optional && !length) {
				const count = fn.register(node);
				fn.emit(OP.SEQ_OP, count, object, 0);
				return optionalIndex(fn, node, index, count, () => {
					const result = fn.register(node);
					fn.emit(OP.SEQ_GET, result, object, index);
					return result;
				});
			}
			const result = fn.register(node);
			fn.emit(length ? OP.SEQ_OP : OP.SEQ_GET, result, object, length ? 0 : index);
			const kind = library.machineLists?.reads.get(node);
			if (kind !== undefined && !fn.compiler.machine.report.either.has(node)) fn.emit(OP.UNBOX, result, result, kind ? REP.U8 + kind - 1 : REP.NUMBER, node);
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

// Run one of two parts, depending on whether the key is 'length'.
function chooseLength(fn, key, node, atLength, atIndex) {
	const named = fn.register(node);
	fn.emit(OP.EQ, named, key, fn.loadConstant('length', node), node);
	const other = fn.emit(OP.JUMP_FALSE, named);
	atLength();
	const done = fn.emit(OP.JUMP);
	fn.patch(other);
	atIndex();
	fn.patch(done);
}

/**
 * Read list[key] with a key of a type such as 0 | 'length'. The element and
 * the length can have two number types. The read gives both the type that the
 * numeric rules found for it. `node` is the access or the slot of a pattern.
 */
export function mixedRead(library, fn, node, object, key, element) {
	const { machine } = fn.compiler, kind = machine.report.lengthReads.get(node), result = fn.register(node);
	chooseLength(fn, key, node, () => {
		const count = fn.register(node);
		fn.emit(OP.SEQ_OP, count, object, 0);
		fn.emit(OP.MOVE, result, count);
	}, () => fn.emit(OP.MOVE, result, element()));
	return kind ? machine.accept(fn, node, result, kind) : result;
}

// An ordinary property store would add holes in front of a far index, or grow
// the list to any length.
function mixedReference(library, fn, node, type, optional) {
	const { checker } = fn.compiler, argument = node.argumentExpression;
	library.use(fn, node, !library.string(type));
	const object = fn.expression(node.expression), key = fn.expression(argument);
	const isElement = keyTypes(checker, checker.getTypeAtLocation(argument)).every(item => isLengthKey(item) || isIndex(library, item));
	return {
		object, key,
		get: () => mixedRead(library, fn, node, object, key, () => {
			if (optional || !isElement) return library.readMember(fn, node, type, object, key);
			const value = fn.register(node);
			fn.emit(OP.SEQ_GET, value, object, key);
			return value;
		}),
		set(value) {
			chooseLength(fn, key, argument, () => fn.emit(OP.SEQ_OP, fn.register(node), object, value + 1), () => {
				if (isElement) fn.emit(OP.SEQ_SET, object, key, value);
				else library.set(fn, object, key, value, node);
			});
		},
	};
}

/** Evaluate the index once, before reading the sequence length. */
export function sequenceAt(library, fn, object, args, node, kind) {
	if (args.length > 1 || args.some(ts.isSpreadElement)) fn.fail(node, 'at() expects at most one non-spread index');
	const raw = args.length ? fn.expression(args[0]) : fn.loadConstant(0, node);
	library.use(fn, node, kind !== 'string');
	const result = fn.register(node);
	fn.emit(OP.SEQ_AT, result, object, raw);
	return result;
}
