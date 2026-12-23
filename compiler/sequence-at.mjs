// SilicTS sequence at() lowering. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { REP } from './types.mjs';
import { optionalIndex } from './optional-chains.mjs';
import { optionalRead } from './optional-types.mjs';

const sequences = (library, type) => {
	const owner = library.compiler.checker.getNonNullableType(type);
	return (owner.isUnion() ? owner.types : [owner]).every(item => library.array(item) || library.string(item));
};

/** Read one member of an object pattern. { length } is the int that .length
 * reads. The generic property read returns a binary64 Number and knows no
 * member of a Map, a Set or a binary buffer. */
export function patternMember(library, fn, type, name, value, key, node) {
	const { compiler } = library, { checker } = compiler;
	const owner = type && checker.getNonNullableType(type), arms = owner?.isUnion() ? owner.types : [owner];
	const computed = ts.isComputedPropertyName(name) ? checker.getTypeAtLocation(name.expression) : undefined;
	const text = computed ? computed.isStringLiteral() ? computed.value : undefined : name.text;
	if (!type || text === undefined) return library.get(fn, value, key, node);
	const count = text === 'length' && sequences(library, type) ? OP.SEQ_OP :
		(text === 'length' || text === 'byteLength') && arms.every(arm => compiler.isSerialBufferType(arm)) ? OP.BUFFER_LENGTH : undefined;
	if (count !== undefined) {
		const result = fn.register(node);
		fn.emit(count, result, value, 0, node);
		return result;
	}
	const collection = compiler.collectionLanguage.kind(owner);
	if (collection === 'map' || collection === 'set') return compiler.collectionLanguage.member(fn, collection, text, value, node);
	const buffers = arms.map(arm => compiler.bufferLanguage.kind(arm));
	if (buffers.every(kind => kind !== undefined)) return compiler.bufferLanguage.member(fn, buffers, text, value, node);
	if (buffers.some(kind => kind !== undefined) || arms.some(arm => ['map', 'set'].includes(compiler.collectionLanguage.kind(arm))))
		fn.fail(node, text + ' is a built-in property for some types of this value (' + checker.typeToString(owner) + '). Narrow the value first, for example with typeof, Array.isArray or instanceof');
	return library.get(fn, value, key, node);
}

// Only source-level access to known sequences uses the dense operations.
// Internal protocol reads and map construction still need absence/holes.
export function sequenceReference(library, fn, node, type) {
	const compiler = library.compiler;
	const string = library.string(type);
	if (!sequences(library, type)) return;

	const argument = ts.isElementAccessExpression(node) ? node.argumentExpression : undefined;
	const key = argument && compiler.checker.getTypeAtLocation(argument);
	const optional = optionalRead(node);
	const length = key ? key.isStringLiteral() && key.value === 'length'
		: ts.isPropertyAccessExpression(node) && node.name.text === 'length';
	if (!length) {
		// Array elements can be absent inside the length as well.
		if (!key || optional && !(string && compiler.machine?.integerIndex(argument))) return;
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

/** Evaluate the index once, before reading the sequence length. */
export function sequenceAt(library, fn, object, args, node, kind) {
	if (args.length > 1 || args.some(ts.isSpreadElement)) fn.fail(node, 'at() expects at most one non-spread index');
	const raw = args.length ? fn.expression(args[0]) : fn.loadConstant(0, node);
	library.use(fn, node, kind !== 'string');
	const result = fn.register(node);
	fn.emit(OP.SEQ_AT, result, object, raw);
	return result;
}
