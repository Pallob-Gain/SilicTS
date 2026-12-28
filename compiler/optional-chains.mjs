// SilicTS optional chains. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { unwrapValue, VALUE } from './library.mjs';
import { guardType } from './narrowing.mjs';
import { chainStep, isAccess } from './optional-types.mjs';

/** The steps whose receiver has already been checked for null and undefined.
 * Each one uses the ordinary lowering of the same step without `?.`, so no
 * language needs a second set of rules. TypeScript still reports a nullable
 * receiver there, so the overlay removes that part for the active step only.
 * It also adds undefined to a read that can miss, which TypeScript does not.
 */
export class PresentSteps {
	#steps = new Set();
	#types = new Set();
	// Values with types that TypeScript does not show. Each names the values
	// that its variable takes them from.
	guards = new Map();
	#open = new Set();
	missing = { values: new Set(), checked: new Set(), leaks: new Set() };
	overlay(checker) {
		const view = Object.create(checker);
		view.getTypeAtLocation = node => {
			const guard = !this.#open.has(node) && this.guards.get(node), type = guard ? this.#guarded(checker, view, node, guard) : checker.getTypeAtLocation(node);
			if (this.#types.has(node)) return checker.getNonNullableType(type);
			return this.missing.values.has(node) ? checker.getNullableType(type, ts.TypeFlags.Undefined) : type;
		};
		return view;
	}
	// A variable can take its value from itself.
	#guarded(checker, view, node, sources) {
		this.#open.add(node);
		try { return guardType(checker, view, node, sources); } finally { this.#open.delete(node); }
	}
	has(node) { return this.#steps.has(node); }
	// Arguments and computed keys run inside. Their own chains nest.
	lower(fn, step, access, receiver) {
		const previous = fn.expressionValues, key = access.expression;
		fn.expressionValues = new Map(previous).set(unwrapValue(key), receiver);
		this.#steps.add(step);
		this.#types.add(key);
		if (access !== step) this.#types.add(access);
		try { return fn.expression(step, 0, true); }
		finally {
			this.#types.delete(access);
			this.#types.delete(key);
			this.#steps.delete(step);
			fn.expressionValues = previous;
		}
	}
}

// Built-in methods always exist and cannot be read as function values.
function builtinMethod(compiler, access) {
	const { checker } = compiler, declarations = checker.getSymbolAtLocation(access.name)?.declarations;
	const native = compiler.isSerialBufferType(checker.getNonNullableType(checker.getTypeAtLocation(access.expression)));
	return !!declarations?.length && declarations.every(item => ts.isMethodSignature(item) && !item.questionToken &&
		(native || compiler.builtins.isOwnedSource(item.getSourceFile())));
}

export function lowerChain(library, fn, node) {
	const { compiler } = library, { checker, presentSteps } = compiler;
	if (presentSteps.missing.leaks.has(node)) fn.fail(node, 'This receiver is always present, so the type hides a missing element. ' +
		'Use [index] for a checked read, test the optional read, or give its destination a type with undefined');
	library.use(fn, node, false);
	const steps = [];
	let base = node;
	// The first `?.` applies to an ordinary expression. Leave that expression,
	// including its calls and property reads, to its usual lowering.
	for (let step = node; step; step = chainStep(base)) {
		if (isAccess(step) && compiler.isNativeHandleType(checker.getNonNullableType(checker.getTypeAtLocation(step.expression))))
			fn.fail(step, 'Optional calls on opaque SDK hardware handles are unsupported');
		steps.unshift(step);
		base = step.expression;
	}
	let value, receiver, method;
	// obj.run?.() still calls run on obj.
	const callee = ts.isCallExpression(steps[0]) ? unwrapValue(base) : undefined;
	if (callee && ts.isPropertyAccessExpression(callee) && builtinMethod(compiler, callee)) {
		method = callee;
		receiver = fn.expression(callee.expression);
	} else {
		const reference = callee && library.reference(fn, callee);
		receiver = reference?.object;
		value = reference ? fn.checkPresent(unwrapValue(base, true), reference.get()) : fn.expression(base);
	}
	const joins = item => ts.isNonNullExpression(item) && !ts.isOptionalChain(item);
	// A register read after a join needs a value on the absent path as well.
	let result = library.undefined(fn, node), self = steps.some(joins) ? library.undefined(fn, node) : undefined;
	let exits = [];
	for (const [index, step] of steps.entries()) {
		// In obj?.member!.next the assertion runs only on the present path.
		// In (obj?.member)! and obj?.member!?.next it also covers an absent obj.
		if (ts.isNonNullExpression(step)) {
			if (joins(step)) {
				fn.emit(OP.MOVE, result, value);
				if (receiver !== undefined) {
					fn.emit(OP.MOVE, self, receiver);
					receiver = self;
				}
				for (const exit of exits) fn.patch(exit);
				value = result;
				result = library.undefined(fn, node);
				self = library.undefined(fn, node);
				exits = [];
			}
			fn.checkPresent(step, value);
			continue;
		}
		if (step.questionDotToken && !method) {
			const absent = library.op(fn, VALUE.NULLISH, [value], step, false);
			const present = fn.emit(OP.JUMP_FALSE, absent);
			exits.push(fn.emit(OP.JUMP));
			fn.patch(present);
		}
		if (isAccess(step)) {
			receiver = value;
			const next = steps[index + 1];
			if (ts.isPropertyAccessExpression(step) && next && ts.isCallExpression(next) &&
				(builtinMethod(compiler, step) || !next.questionDotToken && compiler.classes?.directMethod(next, fn))) method = step;
			else {
				if (ts.isPropertyAccessExpression(step) && next && ts.isCallExpression(next)) library.checkMethodOwner(fn, step);
				value = presentSteps.lower(fn, step, step, receiver);
			}
		} else {
			if (method) value = presentSteps.lower(fn, step, method, receiver);
			else {
				compiler.callbackContracts.validate(step);
				value = library.invoke(fn, value, step.arguments, step, receiver);
			}
			receiver = method = undefined;
		}
	}
	fn.emit(OP.MOVE, result, value);
	for (const exit of exits) fn.patch(exit);
	return result;
}

/** Read view?.[index]. Compare at an unsigned width, so that neither a
 * negative nor a 64-bit index can wrap into the range. */
export function optionalIndex(fn, node, index, length, read) {
	const { compiler } = fn, result = compiler.libraryLanguage.undefined(fn, node);
	const inside = compiler.machine.insideLength(fn, node.argumentExpression, index, length);
	const missing = fn.emit(OP.JUMP_FALSE, inside);
	fn.emit(OP.MOVE, result, read());
	fn.patch(missing);
	return result;
}
