// SilicTS compiled packed-array callbacks. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { listCounter } from './number-map.mjs';

const isElementView = kind => kind < 9 || kind === 10 || kind === 12;

// Only simple, read-only bodies may share the loop registers. In
// particular a callback that mutates through an alias stays a real call
// and every iteration reloads the source after the previous invocation.
function inlineBody(compiler, literal, reduce, channel = false) {
	if (!ts.isArrowFunction(literal) || literal.modifiers?.length ||
		!literal.parameters.every(p => ts.isIdentifier(p.name) && !p.initializer && !p.dotDotDotToken)) return;
	const typed = compiler.packageVersion === 38;
	let body = literal.body;
	const locals = [];
	if (ts.isBlock(body)) {
		const last = body.statements.at(-1);
		if (!typed || !last || !ts.isReturnStatement(last) || !last.expression) return;
		for (const statement of body.statements.slice(0, -1)) {
			if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) return;
			for (const decl of statement.declarationList.declarations) {
				if (locals.length === 8 || !ts.isIdentifier(decl.name) || !decl.initializer) return;
				locals.push(decl);
			}
		}
		body = last.expression;
	}
	const K = ts.SyntaxKind, reads = new Map(), numeric = compiler.primitiveLanguage;
	const aliases = new Map(literal.parameters.map((p, i) => [compiler.resolveSymbol(p.name), i]));
	if (aliases.has(undefined)) return;
	const same = (node, i) => ts.isIdentifier(node) && aliases.get(compiler.resolveSymbol(node)) === i;
	// Keep longer blocks outlined to bound the cost of expanding a loop.
	let remaining = locals.length ? 32 : Infinity;
	// A numeric-looking comparison can reenter application code through
	// valueOf/toString. Reusing source[i] after that call would return the
	// value from before the hook, even if it wrote through a different view.
	const scalarType = type => type.isUnion() ? type.types.every(scalarType) :
		numericRepresentation(type).like || !!(type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike |
			ts.TypeFlags.BigIntLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) || !!numeric.typeKind(type);
	function simple(node) {
		if (--remaining < 0) return false;
		if (ts.isParenthesizedExpression(node)) return simple(node.expression);
		if (ts.isIdentifier(node)) return scalarType(compiler.checker.getTypeAtLocation(node));
		if (ts.isNumericLiteral(node) || [K.TrueKeyword, K.FalseKeyword].includes(node.kind)) return true;
		if (ts.isPrefixUnaryExpression(node)) return [K.PlusToken, K.MinusToken, K.ExclamationToken, K.TildeToken].includes(node.operator) && simple(node.operand);
		if (ts.isConditionalExpression(node)) return [node.condition, node.whenTrue, node.whenFalse].every(simple);
		if (ts.isBinaryExpression(node)) {
			const op = node.operatorToken.kind;
			return op !== K.CommaToken && !(op >= K.FirstAssignment && op <= K.LastAssignment) && simple(node.left) && simple(node.right);
		}
		if (!typed || node.questionDotToken) return false;
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length === 1) {
			const symbol = compiler.checker.getSymbolAtLocation(node.expression);
			return numeric.trusted(symbol) && numeric.nameKind(symbol.name) && simple(node.arguments[0]);
		}
		if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
			same(node.expression, reduce ? 3 : 2)) {
			if (ts.isPropertyAccessExpression(node) && node.name.text === 'length') reads.set(node, 'length');
			else if (node.argumentExpression && same(node.argumentExpression, reduce ? 2 : 1)) reads.set(node, 'item');
			else return false;
			return true;
		}
		// A second typed array, Buffer or PackedArray is also a checked
		// indexed load. Keep the capture inside the callback, after the
		// primary read, preserving short inputs, empty loops and the TDZ.
		if (channel && ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) &&
			same(node.argumentExpression, 1) && isElementView(compiler.bufferLanguage.kind(compiler.checker.getTypeAtLocation(node.expression)))) {
			channel = false;
			return true;
		}
		return false;
	}
	// Every local must be a read-only expression. A bare alias can reuse
	// the argument slot, including the source subview and its current index.
	const bindings = [];
	let computed = 0;
	for (const decl of locals) {
		const parameter = !decl.type && ts.isIdentifier(decl.initializer)
			? aliases.get(compiler.resolveSymbol(decl.initializer)) : undefined;
		if (parameter !== undefined) aliases.set(compiler.resolveSymbol(decl.name), parameter);
		else if (++computed > 3 || !simple(decl.initializer)) return;
		bindings.push({ decl, parameter });
	}
	if (simple(body)) return { body, reads, bindings };
}

// A named mapper can be expanded at one call, or twice for short expressions
// (e.g. left and right audio channels). Every reference must be a synchronous
// built-in packed callback in this activation. Escaping or mutating functions
// retain the closure and the next iteration must load the source again.
export function namedPackedCallback(compiler, declaration) {
	const arrow = declaration.initializer;
	if (!arrow || !ts.isArrowFunction(arrow) || !ts.isIdentifier(declaration.name) ||
		!ts.isVariableStatement(declaration.parent.parent) || !(declaration.parent.flags & ts.NodeFlags.Const)) return;
	const block = declaration.parent.parent.parent;
	if (!ts.isBlock(block)) return;
	const symbol = compiler.resolveSymbol(declaration.name);
	if (!symbol || symbol.declarations?.length !== 1) return;
	const argumentsUsed = [];
	function escapes(node) {
		if (ts.isIdentifier(node) && node !== declaration.name && node.text === declaration.name.text &&
			compiler.resolveSymbol(node) === symbol) {
			const call = node.parent;
			if (argumentsUsed.length === 2 || node.pos < declaration.end || !ts.isCallExpression(call) ||
				call.arguments[0] !== node || call.questionDotToken || !ts.isPropertyAccessExpression(call.expression) ||
				call.expression.questionDotToken || !['map','filter','reduce'].includes(call.expression.name.text)) return true;
			for (let parent = call; parent !== block; parent = parent.parent) {
				if (ts.isFunctionLike(parent) || ts.isClassLike(parent) || ts.isOptionalChain(parent)) return true;
			}
			const kind = compiler.bufferLanguage.kind(compiler.checker.getTypeAtLocation(call.expression.expression));
			if (!isElementView(kind)) return true;
			argumentsUsed.push(node);
		}
		return ts.forEachChild(node, escapes);
	}
	if (escapes(block) || !argumentsUsed.length) return;
	if (argumentsUsed.length === 2) {
		// Bound duplicated code. Inlining reads lexical captures at each
		// actual use, so values written between the two calls remain live.
		let remaining = 12;
		const tooLarge = node => --remaining < 0 || ts.forEachChild(node, tooLarge);
		if (ts.isBlock(arrow.body) || tooLarge(arrow.body)) return;
	}
	const plans = [];
	for (const argument of argumentsUsed) {
		const expression = argument.parent.expression;
		const mix = expression.name.text === 'map';
		const inline = inlineBody(compiler, arrow, expression.name.text === 'reduce', mix);
		if (!inline) return;
		plans.push({ argument, arrow, inline });
	}
	return plans;
}

export function packedCallback(language, fn, name, object, node, expression, viewKind) {
	const compiler = language.compiler, lib = compiler.libraryLanguage;
	const machine = compiler.machine, reduce = name === 'reduce', typed = compiler.packageVersion >= 38;
	const args = language.args(fn, node, 1, 2, reduce);
	const named = compiler.asyncLanguage.packedCallbacks.get(args[0]);
	const literal = named?.arrow ?? args[0];
	const adapted = compiler.numericAdapters?.nodes.has(ts.skipParentheses(literal));
	const inline = adapted ? undefined : named?.inline ?? inlineBody(compiler, literal, reduce, name === 'map');
	const callback = inline ? undefined : fn.expression(literal);
	const extra = args[1] ? fn.expression(args[1]) : fn.loadConstant(undefined, node);
	if (!inline) language.op(fn, 35, [callback], node);
	const length = language.op(fn, 3, [object], node);
	const counter = machine && listCounter(fn, node, 6);
	const zero = !machine ? fn.loadConstant(0, node)
		: name === 'filter' ? fn.loadConstant({ primitive: 6, bits: '0' }, node) : undefined;
	const one = !machine ? fn.loadConstant(1, node) : undefined;
	const index = counter ? counter.index : fn.register(node);
	if (!counter) fn.emit(OP.MOVE, index, zero);
	const result = reduce ? fn.register(node) : language.op(fn, 34, [object, length], node);
	const filtered = machine && name === 'filter' && listCounter(fn, node, 6);
	const used = name === 'filter' ? (filtered ? filtered.index : fn.register(node)) : undefined;
	if (used !== undefined && !filtered) fn.emit(OP.MOVE, used, zero);
	const needsFirst = reduce && (!typed || args.length === 1);
	const seen = needsFirst ? fn.loadConstant(args.length > 1, node) : undefined;
	if (reduce) fn.emit(OP.MOVE, result, extra);
	const start = fn.instructions.length, condition = fn.register(node);
	if (counter) counter.test(condition, length);
	else fn.emit(OP.LT, condition, index, length);
	const end = fn.emit(OP.JUMP_FALSE, condition);
	const ref = (array, offset) => Object.assign([array, offset], { viewKind });
	const direct = machine || typed && inline;
	// UVM39 selects storage from the actual receiver, never the callback's
	// potentially different parameter type. PackedArray carries its own kind.
	const storage = machine && (viewKind === 12
		? language.packedKind(compiler.checker.getTypeAtLocation(expression.expression), node)
		: [2, 1, 1, 4, 3, 6, 5, 9, 10, undefined, 1][viewKind]);
	const value = machine ? language.op(fn, 57 + storage, [object, index], node)
		: direct ? language.indexRead(fn, ref(object, index), expression) : language.op(fn, 7, [object, index], node);
	let first, advance;
	if (needsFirst) first = fn.emit(OP.JUMP_FALSE, seen);
	const parameters = reduce ? [result, value, index, object] : [value, index, object];
	let returned;
	if (inline) {
		const previous = fn.expressionValues;
		fn.scopes.push(new Map());
		try {
			const slots = [];
			for (let i = 0; i < literal.parameters.length; i++) {
				const value = compiler.primitiveLanguage.boundary(fn, literal.parameters[i].name, parameters[i] ?? fn.loadConstant(undefined, node));
				const register = typed ? value : fn.register(node);
				if (!typed) fn.emit(OP.MOVE, register, value);
				slots.push(register);
				fn.bind(literal.parameters[i].name, { register });
			}
			if (inline.reads.size) {
				fn.expressionValues = new Map(previous);
				for (const [access, field] of inline.reads) fn.expressionValues.set(access, field === 'length' ? length : value);
			}
			for (const { decl, parameter } of inline.bindings) {
				if (parameter === undefined) fn.variable(decl, true);
				else fn.bind(decl.name, { register: slots[parameter], mutable: false });
			}
			const boundary = {}; compiler.primitiveLanguage.functionReturn(boundary, literal);
			if (boundary.primitiveNumberReturn && compiler.primitiveLanguage.kind(inline.body)) fn.fail(inline.body, 'Use Number(value) explicitly when returning an ordinary number');
			returned = compiler.primitiveLanguage.convert(fn, fn.expression(inline.body, boundary.primitiveReturnKind), boundary.primitiveReturnKind, literal);
		} finally { fn.expressionValues = previous; fn.scopes.pop(); }
	} else returned = fn.callValues(reduce ? OP.INVOKE : OP.INVOKE_METHOD, callback, reduce ? parameters : [extra, ...parameters], node);
	const store = (at, item) => direct ? language.indexWrite(fn, ref(result, at), item, node) :
		language.op(fn, 8, [result, at, item], node);
	if (reduce) {
		fn.emit(OP.MOVE, result, returned);
		if (needsFirst) {
			advance = fn.emit(OP.JUMP); fn.patch(first);
			fn.emit(OP.MOVE, result, value); fn.emit(OP.CONST, seen, compiler.constant(true)); fn.patch(advance);
		}
	} else if (name === 'map') store(index, returned);
	else {
		const skip = fn.emit(OP.JUMP_FALSE, lib.truthy(fn, returned, node));
		store(used, value);
		if (filtered) filtered.advance();
		else fn.emit(OP.ADD, used, used, one);
		fn.patch(skip);
	}
	if (counter) counter.advance();
	else fn.emit(OP.ADD, index, index, one);
	fn.emit(OP.JUMP, 0, 0, start); fn.patch(end);
	if (needsFirst) {
		const missing = fn.emit(OP.JUMP_FALSE, seen), done = fn.emit(OP.JUMP); fn.patch(missing);
		const error = lib.op(fn, 133, [fn.loadConstant('Reduce of empty array with no initial value', node)], node);
		compiler.minimumVersion = Math.max(compiler.minimumVersion, 34); fn.emit(OP.THROW, error); fn.patch(done);
	}
	if (name === 'filter') {
		const output = fn.register(node), full = fn.register(node); fn.emit(OP.MOVE, output, result); fn.emit(OP.EQ, full, used, length);
		const partial = fn.emit(OP.JUMP_FALSE, full), done = fn.emit(OP.JUMP); fn.patch(partial);
		fn.emit(OP.MOVE, output, language.op(fn, 9, [result, zero, used], node)); fn.patch(done); return output;
	}
	return result;
}
