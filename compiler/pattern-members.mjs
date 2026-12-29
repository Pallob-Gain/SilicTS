// SilicTS members read by destructuring patterns. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { contextualType } from './contextual-types.mjs';
import { readsLength } from './length-keys.mjs';
import { mixedRead } from './sequence-at.mjs';

const isLiteral = node => ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node);

function constituents(checker, type) {
	const present = checker.getNonNullableType(type);
	const owner = checker.getNonNullableType(checker.getBaseConstraintOfType(present) ?? present);
	return owner.isUnion() ? owner.types : [owner];
}

/** The name that a property of an object pattern reads, or undefined. */
export function memberName(checker, name) {
	if (!ts.isComputedPropertyName(name)) return name.text;
	const key = checker.getTypeAtLocation(name.expression);
	return key.isStringLiteral() || key.isNumberLiteral() ? String(key.value) : undefined;
}

/** The value that a slot of a binding pattern takes: an expression of a new
 * literal, or the name of a field that a class declares without a type. */
export function slotSource(checker, slot) {
	if (!ts.isBindingElement(slot) || slot.dotDotDotToken) return;
	const pattern = slot.parent, holder = pattern.parent;
	const name = ts.isArrayBindingPattern(pattern) ? String(pattern.elements.indexOf(slot)) : memberName(checker, slot.propertyName ?? slot.name);
	if (/^\d+$/.test(name)) {
		const list = ts.isBindingElement(holder) ? slotSource(checker, holder) : !holder.type && holder.initializer;
		const literal = list && constValue(list), item = literal && ts.isArrayLiteralExpression(literal) &&
			!literal.elements.some(ts.isSpreadElement) && literal.elements[name];
		return item && !ts.isOmittedExpression(item) ? item : undefined;
	}
	const owner = checker.getNonNullableType(checker.getTypeAtLocation(pattern));
	const field = name !== undefined && checker.getPropertyOfType(owner, name)?.valueDeclaration;
	if (!field || field.flags & ts.NodeFlags.JavaScriptFile) return;
	if (isInferredField(field)) return field.name;
	if (contextualType(checker, field.parent)) return;
	return ts.isPropertyAssignment(field) ? field.initializer : ts.isShorthandPropertyAssignment(field) ? field.name : undefined;
}

/** A field, a getter or a constructor property without a written type. */
export const isInferredField = node => !node.type && ts.isIdentifier(node.name ?? node) &&
	(ts.isPropertyDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isParameter(node));

function constValue(node) {
	while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) && ts.isConstTypeReference(node.type)) node = node.expression;
	return node;
}

/** The element that ({ 0: value } = list) reads, or undefined for a record. */
export function indexedType(checker, type, name, node) {
	if (!/^\d+$/.test(name)) return;
	const slot = checker.isTupleType(type) && checker.getPropertyOfType(type, name);
	return slot ? checker.getTypeOfSymbolAtLocation(slot, node) :
		checker.getIndexInfosOfType(type).find(info => !(info.keyType.flags & ts.TypeFlags.StringLike))?.type;
}

// [{ size }] = sets reads its pattern from an element of any iterable. A
// class can return its own cursor, so only next() states the element.
export function elementType(checker, type, index, node) {
	const element = indexedType(checker, type, String(index), node);
	if (element) return element;
	const result = (owner, name) => {
		const method = owner && checker.getPropertiesOfType(owner).find(item => name(String(item.escapedName)));
		return method && checker.getTypeOfSymbolAtLocation(method, node).getCallSignatures()[0]?.getReturnType();
	};
	const next = result(result(type, name => name.startsWith('__@iterator')), name => name === 'next');
	const values = (next?.isUnion() ? next.types : next ? [next] : []).flatMap(item => {
		const done = item.getProperty('done'), value = item.getProperty('value');
		const ends = done && checker.typeToString(checker.getTypeOfSymbolAtLocation(done, node)) === 'true';
		return value && !ends ? [checker.getTypeOfSymbolAtLocation(value, node)] : [];
	});
	return values.length ? checker.getUnionType(values) : undefined;
}

/** Every type of value that this pattern can receive. TypeScript names the
 * source of a binding pattern. A nested assignment pattern takes a member of
 * the outer source, or its own default. The result is undefined if one of
 * these members has no known type. */
export function patternTypes(checker, pattern) {
	if (!isLiteral(pattern)) return constituents(checker, checker.getTypeAtLocation(pattern));
	const types = [];
	let slot = pattern;
	if (ts.isBinaryExpression(slot.parent)) {
		types.push(...constituents(checker, checker.getTypeAtLocation(slot.parent.right)));
		slot = slot.parent;
		if (!ts.isAssignmentTarget(slot)) return types;
	}
	const { parent } = slot;
	if (ts.isForOfStatement(parent)) return constituents(checker, checker.getTypeOfAssignmentPattern(pattern));
	const name = ts.isPropertyAssignment(parent) ? memberName(checker, parent.name) : undefined;
	const sources = patternTypes(checker, ts.isPropertyAssignment(parent) ? parent.parent : parent);
	for (const type of sources ?? [undefined]) {
		if (!type) return;
		if (type.flags & ts.TypeFlags.Any) {
			types.push(type);
			continue;
		}
		const field = name !== undefined && checker.getPropertyOfType(type, name);
		const member = field ? checker.getTypeOfSymbolAtLocation(field, pattern) : !ts.isPropertyAssignment(parent) ?
			elementType(checker, type, parent.elements.indexOf(slot), pattern) :
			indexedType(checker, type, name, pattern) ?? checker.getIndexTypeOfType(type, ts.IndexKind.String);
		if (member) types.push(...constituents(checker, member));
		// A shorter tuple holds undefined here, so only the default is read.
		else if (!checker.isTupleType(type)) return;
	}
	return types;
}

/** Read one member of an object pattern from a value that the pattern has
 * evaluated. A built-in value uses the operation of value.name. */
export function patternMember(library, fn, pattern, name, value, key, node) {
	const { compiler } = library, { checker } = compiler, types = patternTypes(checker, pattern);
	const kindOf = type => {
		const kind = library.builtinKind(type);
		return kind === 'protocol' ? undefined : kind ?? (library.regexp.isType(type) ? 'regexp' :
			compiler.isSerialBufferType(type) || compiler.isNativeHandleType(type) || compiler.asyncLanguage.isDate(type) ||
			compiler.asyncLanguage.isPromise(type) || type.getCallSignatures().length ? 'opaque' : undefined);
	};
	if (!types?.length) fn.fail(node, 'The type of the value that this pattern reads is not known here. Store the value in a variable with a written type first');
	const kinds = new Set(types.map(kindOf));
	const named = memberName(checker, name);
	const sequence = [...kinds].every(kind => kind === 'string' || kind === 'array');
	const special = [...kinds].some(kind => kind !== undefined && kind !== 'string' && kind !== 'array');
	const mixed = kinds.size > 1 && library.mixesLength(node, named, kinds);
	const given = compiler.machine?.report.either.get(node);
	const plain = () => library.slotField(fn, node, value) ??
		(given ? compiler.machine.accept(fn, node, library.get(fn, value, key(), node), given) : library.get(fn, value, key(), node));
	// const { [key]: v } = list with a key of the type 0 | 'length' reads like list[key].
	if (sequence && ts.isComputedPropertyName(name) && compiler.machine && types.every(type => readsLength(checker, type, checker.getTypeAtLocation(name.expression))))
		return mixedRead(library, fn, node, value, key(), plain);
	if (!special && !mixed && !(sequence && named === 'length')) return plain();
	if (kinds.size > 1 && !sequence) library.failMixed(fn, node, types.map(type => library.typeText(type)).join(' | '), named);
	if (named === undefined) fn.fail(name, 'A pattern can read a member of a built-in value only by a literal name');
	// A cast can hide a key that differs from its type.
	if (ts.isComputedPropertyName(name) && !ts.isStringLiteralLike(ts.skipParentheses(name.expression))) {
		const match = fn.register(name);
		fn.emit(OP.EQ, match, key(), fn.loadConstant(named, name), name);
		fn.emit(OP.NOT, match, match, 0, name);
		const valid = fn.emit(OP.JUMP_FALSE, match);
		fn.emit(OP.PANIC, 2, 0, 0, name);
		fn.patch(valid);
	}
	if (sequence) {
		library.use(fn, node, false);
		const result = fn.register(node);
		fn.emit(OP.SEQ_OP, result, value, 0, node);
		return result;
	}
	const [type] = types, read = () => value;
	if (/^\d+$/.test(named)) fn.fail(node, 'An object pattern cannot read an element of this value. Use an array pattern or an index');
	const member = compiler.collectionLanguage.member(fn, type, named, node, read) ??
		compiler.bufferLanguage.member(fn, type, named, node, read) ??
		library.regexp.member(fn, type, named, node, read) ??
		(compiler.isSerialBufferType(type) ? fn.serialMember(named, node, read) : undefined);
	if (member === undefined) fn.fail(node, `A pattern cannot read ${named} of ${library.typeText(type)}`);
	return member;
}
