// SilicTS array callbacks inside their caller. Project license not selected.
import ts from 'typescript';
import { noteCallback } from './callback-targets.mjs';
import { OP } from './bytecode.mjs';
import { listCounter } from './number-map.mjs';
import { helperKey } from './module-owners.mjs';
import { VALUE } from './library.mjs';
import { REP } from './types.mjs';

const K = ts.SyntaxKind;
export const callbackMethods = new Set(['forEach', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'reduce']);
// A longer body keeps its own function, so it cannot fill the caller's frame.
const MAX_NODES = 600;

const jsx = node => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node);
function some(root, test) {
	const visit = node => test(node) || !!ts.forEachChild(node, visit);
	return visit(root);
}

/**
 * The array method call whose loop can contain the body of this function.
 * Capture analysis asks before any code exists, so only the source decides:
 * a literal function of one synchronous call on a checked array type.
 */
export function inlineCallback(compiler, arrow) {
	if (!compiler.machine || !ts.isArrowFunction(arrow) && !ts.isFunctionExpression(arrow)) return;
	let argument = arrow;
	while (ts.isParenthesizedExpression(argument.parent)) argument = argument.parent;
	const call = argument.parent;
	if (!ts.isCallExpression(call) || call.arguments[0] !== argument || ts.isOptionalChain(call) ||
		!ts.isPropertyAccessExpression(call.expression) || arrow.flags & ts.NodeFlags.JavaScriptFile) return;
	const { checker } = compiler, name = call.expression.name.text, reduce = name === 'reduce';
	const type = checker.getTypeAtLocation(call.expression.expression);
	if (!callbackMethods.has(name) || call.arguments.length > (reduce ? 2 : 1) || call.arguments.some(ts.isSpreadElement) ||
		!checker.isArrayType(type) && !checker.isTupleType(type)) return;
	if (arrow.modifiers?.length || arrow.asteriskToken || arrow.typeParameters || arrow.name ||
		arrow.parameters.length > (reduce ? 4 : 3) || arrow.parameters.some(p => p.name.text === 'this' ||
			p.dotDotDotToken || p.questionToken || p.initializer) ||
		compiler.numericAdapters?.nodes.has(arrow) || compiler.closedHelpers?.has(helperKey(arrow))) return;
	// The body of a component is expanded, and a binding must stay pure.
	for (let at = call.parent; at && !ts.isSourceFile(at); at = at.parent) {
		if (jsx(at)) return;
		if (!ts.isFunctionLike(at)) continue;
		if (at.body && some(at.body, node => jsx(node))) return;
		break;
	}
	let left = MAX_NODES;
	const own = !ts.isArrowFunction(arrow);
	if (some(arrow.body, node => --left < 0 || jsx(node) || ts.isClassLike(node) || ts.isFunctionDeclaration(node) ||
		node.kind === K.Identifier && node.text === 'arguments' || own && node.kind === K.ThisKeyword)) return;
	return call;
}

/** The expressions that a function returns, or undefined if its end can be reached. */
export function returnedValues(fn) {
	if (!ts.isBlock(fn.body)) return [fn.body];
	if (fn.flags & ts.NodeFlags.HasImplicitReturn) return;
	const found = [];
	const visit = node => {
		if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
		if (ts.isReturnStatement(node)) found.push(node.expression);
		else ts.forEachChild(node, visit);
	};
	visit(fn.body);
	return found.every(Boolean) ? found : undefined;
}

/** Whether control can pass the last instruction of the code after `start`. */
function reachesEnd(fn, start) {
	const code = fn.instructions, seen = new Set([start]);
	for (const { function: id, start: from, catchPC } of fn.compiler.handlers) if (id === fn.id && from >= start) seen.add(catchPC);
	for (const pc of seen) {
		if (pc === code.length) return true;
		const [op, , , target] = code[pc];
		// A jump out of the body has no target yet.
		if ((op === OP.JUMP || op === OP.JUMP_FALSE) && target > start) seen.add(target);
		if (![OP.JUMP, OP.RETURN, OP.THROW, OP.PANIC].includes(op)) seen.add(pc + 1);
	}
	return false;
}

function bindParameter(lib, fn, parameter, value) {
	const { compiler } = lib, { name } = parameter;
	const fixed = ts.isIdentifier(name) && !compiler.controlFlowLanguage.assignedNames().has(compiler.resolveSymbol(name)) &&
		!compiler.asyncLanguage.captured.has(compiler.parameterSymbol(name) ?? compiler.checker.getSymbolAtLocation(name));
	if (fixed) fn.bind(name, { register: value, cell: false, mutable: false });
	else lib.bindPattern(fn, name, value, false, parameter);
	if (!fn.fixedRegisters && compiler.localClassTags?.has(parameter)) {
		const local = fn.local(name);
		if (local && !local.cell) local.classTag = compiler.classes.classTag(fn, name, local.register, parameter);
	}
}

/**
 * Run an array method as a loop in the caller. The length is read once.
 * Holes and elements that a callback removed are skipped, except that find
 * and findIndex visit them as undefined. A `dense` array has no holes, and
 * no code shortens a `steady` one either. `body` is the function to compile
 * in place; without it the callback value is called.
 */
export function emitArrayCallback(lib, fn, name, object, node, body, { dense, steady }) {
	const { compiler } = lib, args = node.arguments, reduce = name === 'reduce', search = name === 'find' || name === 'findIndex';
	lib.use(fn, node);
	if (body) (fn.directHelpers ??= new Set()).add(helperKey(body));
	const callback = body ? undefined : fn.expression(args[0]);
	const extra = args[1] ? fn.expression(args[1]) : undefined;
	const length = fn.register(node);
	fn.emit(OP.SEQ_OP, length, object, 0, node);
	const counter = listCounter(fn, node, 6), { index } = counter;
	const more = fn.register(node), item = fn.register(node);
	let result;
	if (reduce) {
		result = fn.register(node);
		if (extra !== undefined) fn.emit(OP.MOVE, result, extra);
	} else if (name === 'map' || name === 'filter') result = lib.callbackResult(fn, name, length, node);
	else if (name !== 'forEach') {
		result = fn.register(node);
		fn.emit(OP.MOVE, result, fn.loadConstant(name === 'find' ? undefined :
			name === 'findIndex' ? { primitive: 6, bits: '4294967295' } : name === 'every', node));
	}
	const element = compiler.controlFlowLanguage.elementScalar(node.expression.expression);
	const missing = [];
	const read = target => {
		if (dense || search) {
			fn.emit(search && !steady ? OP.SEQ_AT : OP.SEQ_GET, target, object, index, node);
			// A script can have stored the 5 of a 1 | 5 in another type.
			if (element !== undefined && compiler.machine?.report.shares) compiler.machine.check(fn, target, target, element, node);
			else if (element !== undefined) fn.recordScalarRead(target, element);
			return;
		}
		// Only an undefined value needs the test for a hole.
		const value = element === undefined ? target : fn.register(node), absent = fn.register(node);
		fn.emit(OP.SEQ_AT, value, object, index, node);
		fn.emit(OP.TAG_TEST, absent, value, 1 << REP.UNDEFINED, node);
		const present = fn.emit(OP.JUMP_FALSE, absent);
		missing.push(fn.emit(OP.JUMP_FALSE, lib.op(fn, VALUE.HAS, [object, index], node)));
		fn.patch(present);
		if (element !== undefined) compiler.machine ? compiler.machine.check(fn, target, value, element, node) : fn.emit(OP.UNBOX, target, value, element, node);
	};
	let empty;
	if (reduce && extra === undefined) {
		const restart = fn.instructions.length;
		counter.test(more, length);
		empty = fn.emit(OP.JUMP_FALSE, more);
		// JavaScript folds a list of machine numbers in binary64.
		const from = compiler.machine?.report.scriptCalls.get(node), first = from ? fn.register(node) : result;
		read(first);
		if (missing.length) {
			const found = fn.emit(OP.JUMP);
			fn.patch(missing.pop());
			counter.advance();
			fn.emit(OP.JUMP, 0, 0, restart);
			fn.patch(found);
		}
		if (from) fn.emit(OP.MOVE, result, lib.copied(fn, node, first, { from, to: 'f64' }), 0, node);
		counter.advance();
	}
	const start = fn.instructions.length, exits = [];
	let failed;
	counter.test(more, length);
	exits.push(fn.emit(OP.JUMP_FALSE, more));
	const loop = { finalizerDepth: fn.finalizers.length, breaks: [], continues: [] };
	const skipped = [];
	if (dense && !steady && !search) {
		const live = fn.register(node);
		fn.emit(OP.SEQ_OP, live, object, 0, node);
		counter.test(more, live);
		skipped.push(fn.emit(OP.JUMP_FALSE, more));
	}
	read(item);
	skipped.push(...missing);
	const inputs = reduce ? [result, item, index, object] : [item, index, object];
	const used = name !== 'forEach';
	let returned, boolean = false;
	if (body) {
		const signature = compiler.checker.getSignatureFromDeclaration(body);
		boolean = compiler.checker.getReturnTypeOfSignature(signature) === compiler.checker.getBooleanType();
		fn.scopes.push(new Map());
		fn.loops.push(loop);
		for (const [i, parameter] of body.parameters.entries()) bindParameter(lib, fn, parameter, inputs[i]);
		if (ts.isBlock(body.body)) {
			const last = body.body.statements.at(-1), entry = fn.instructions.length;
			returned = loop.returned = used ? fn.register(node) : undefined;
			(fn.inlineBodies ??= []).push({ loop, last });
			fn.block(body.body);
			fn.inlineBodies.pop();
			if (used && body.flags & ts.NodeFlags.HasImplicitReturn) fn.emit(OP.MOVE, returned, lib.undefined(fn, node));
			// The verifier also follows the normal end of a finally and the
			// exit of `while (true)`, which the program never takes.
			else if (used && !ts.isReturnStatement(last) && reachesEnd(fn, entry)) fn.emit(OP.PANIC, 2, 0, 0, last);
		} else if (used) returned = fn.expression(body.body);
		else fn.discardExpression(body.body);
		fn.loops.pop();
		fn.scopes.pop();
		for (const jump of loop.continues) fn.patch(jump);
	} else {
		returned = fn.callValues(reduce ? OP.INVOKE : OP.INVOKE_METHOD, callback,
			reduce ? inputs : [extra ?? lib.undefined(fn, node), ...inputs], node);
		noteCallback(compiler, fn, node, node.arguments[0]);
	}
	const test = () => boolean ? returned : lib.truthy(fn, returned, node);
	if (reduce) fn.emit(OP.MOVE, result, returned);
	else if (name === 'map') fn.emit(OP.SEQ_SET, result, index, returned, node);
	else if (name === 'every') failed = fn.emit(OP.JUMP_FALSE, test());
	else if (used) {
		skipped.push(fn.emit(OP.JUMP_FALSE, test()));
		if (name === 'filter') lib.listPush(fn, result, item, node);
		else {
			if (name === 'some') fn.emit(OP.CONST, result, compiler.constant(true), 0, node);
			else fn.emit(OP.MOVE, result, name === 'find' ? item : index);
			exits.push(fn.emit(OP.JUMP));
		}
	}
	for (const jump of skipped) fn.patch(jump);
	counter.advance();
	fn.emit(OP.JUMP, 0, 0, start);
	if (empty !== undefined) {
		fn.patch(empty);
		const error = fn.register(node);
		fn.emit(OP.NEW_ERROR, error, fn.loadConstant('Reduce of empty array with no initial value', node), 0, node);
		fn.emit(OP.THROW, error, 0, 0, node);
	} else if (failed !== undefined) {
		fn.patch(failed);
		fn.emit(OP.CONST, result, compiler.constant(false), 0, node);
	}
	for (const jump of exits) fn.patch(jump);
	return result ?? lib.undefined(fn, node);
}
