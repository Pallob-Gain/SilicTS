// SilicTS dense numeric array callbacks. Project license not selected.
import ts from 'typescript';
import { isNumberAnnotation, numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { REP } from './types.mjs';
import { MACHINE_OP as M } from './numeric-bytecode.mjs';

const K = ts.SyntaxKind;
const arithmetic = new Set([K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken,
	K.AmpersandToken, K.BarToken, K.CaretToken, K.LessThanLessThanToken,
	K.GreaterThanGreaterThanToken, K.GreaterThanGreaterThanGreaterThanToken]);

const comparison = new Set([K.LessThanToken, K.LessThanEqualsToken, K.GreaterThanToken, K.GreaterThanEqualsToken,
	K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken]);
const plans = new WeakMap();

// The callback can see its current element and the snapshotted length,
// but cannot change the source, expose a partial result or invoke user code.
export function numberCallback(compiler, call, numberProducer, machine) {
	const { checker } = compiler, name = call.expression.name.text;
	const reduce = name === 'reduce', predicate = !reduce && name !== 'map';
	const unseeded = machine && reduce && call.arguments.length === 1;
	if (call.questionDotToken || call.arguments.length !== (reduce && !unseeded ? 2 : 1)) return false;
	if (!machine && call.typeArguments && !(reduce && call.typeArguments.length === 1 &&
		isNumberAnnotation(compiler, call.typeArguments[0]))) return false;
	// Without a seed, element zero is the original accumulator and must
	// already be in its exact lane. With a seed, prove its emitted conversion.
	if (unseeded && machine.kind !== machine.target) return false;
	if (reduce && !unseeded && (machine ? machine.output(call.arguments[1]) !== machine.target :
		!numberProducer(call.arguments[1]) || !numericRepresentation(checker.getTypeAtLocation(call)).exact)) return false;
	const arrow = call.arguments[0];
	if (!ts.isArrowFunction(arrow) || arrow.modifiers?.length || arrow.typeParameters ||
		arrow.parameters.length < 1 || arrow.parameters.length > (reduce ? 4 : 3) ||
		!machine && arrow.type && !isNumberAnnotation(compiler, arrow.type)) return false;
	const body = ts.isBlock(arrow.body) ? (arrow.body.statements.length === 1 &&
		ts.isReturnStatement(arrow.body.statements[0]) && arrow.body.statements[0].expression) : arrow.body;
	if (!body) return false;
	if (predicate) {
		// The branch consumes the actual boolean, never a truthy reference.
		if (!machine || !ts.isBinaryExpression(body) || !comparison.has(body.operatorToken.kind) ||
			!(checker.getTypeAtLocation(body).flags & ts.TypeFlags.BooleanLike)) return false;
	} else if (machine) {
		const emitted = machine.output(body);
		if (emitted === undefined || !machine.infer && emitted !== machine.target) return false;
		machine.target = emitted;
	}
	const params = new Set(), sources = new Set(), reads = new Map();
	const sourceIndex = reduce ? 3 : 2;
	let index;
	for (const [i, param] of arrow.parameters.entries()) {
		if (!ts.isIdentifier(param.name) || param.dotDotDotToken || param.questionToken || param.initializer) return false;
		if (machine) {
			const kind = i === sourceIndex - 1 ? 6 : reduce && !i ? machine.target : machine.kind;
			if (i !== sourceIndex && machine.output(param.name) !== kind) return false;
		} else if (i !== sourceIndex && !numericRepresentation(checker.getTypeAtLocation(param.name)).exact) return false;
		const symbol = compiler.resolveSymbol(param.name);
		if (!symbol) return false;
		if (i === sourceIndex) sources.add(symbol);
		else params.add(symbol);
		if (i === sourceIndex - 1) index = symbol;
	}
	// The list proof checked all const aliases. Restrict captured reads
	// to the receiver itself and the bindings used to initialize it.
	let receiver = call.expression.expression;
	while (ts.isIdentifier(receiver)) {
		const symbol = compiler.resolveSymbol(receiver), declaration = symbol?.valueDeclaration;
		if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
			!ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
			sources.has(symbol)) break;
		sources.add(symbol);
		receiver = declaration.initializer;
	}
	let remaining = 20;
	function simple(node) {
		if (--remaining < 0) return false;
		if (ts.isParenthesizedExpression(node)) return simple(node.expression);
		if (ts.isIdentifier(node)) return params.has(compiler.resolveSymbol(node));
		if (ts.isNumericLiteral(node)) return !!machine || !compiler.primitiveLanguage.context(node);
		if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
			!node.questionDotToken && ts.isIdentifier(node.expression) && sources.has(compiler.resolveSymbol(node.expression))) {
			if (ts.isPropertyAccessExpression(node) && node.name.text === 'length') reads.set(node, 'length');
			else if (index && node.argumentExpression && ts.isIdentifier(node.argumentExpression) &&
				compiler.resolveSymbol(node.argumentExpression) === index) reads.set(node, 'item');
			else return false;
			return true;
		}
		// The numeric report identifies the trusted integer intrinsic.
		// Only wrap is total here, and its sole input must independently pass
		// this closed scalar proof (including any nested list reads).
		if (machine && ts.isCallExpression(node) && node.arguments.length === 1 &&
			compiler.machine.report.casts.get(node) === 'wrap') return simple(node.arguments[0]);
		if (ts.isConditionalExpression(node)) {
			const test = node.condition;
			return ts.isBinaryExpression(test) && comparison.has(test.operatorToken.kind) &&
				simple(test.left) && simple(test.right) && simple(node.whenTrue) && simple(node.whenFalse);
		}
		if (ts.isPrefixUnaryExpression(node)) return (node.operator === K.MinusToken || node.operator === K.PlusToken || node.operator === K.TildeToken) && simple(node.operand);
		return ts.isBinaryExpression(node) && arithmetic.has(node.operatorToken.kind) && simple(node.left) && simple(node.right);
	}
	if (predicate ? !simple(body.left) || !simple(body.right) : !simple(body)) return false;
	if (machine) {
		// A cached read replaces only the raw element or length. Keep the
		// use site's normal numeric conversion and reject a mismatched lane.
		for (const [node, field] of reads) {
			const type = compiler.machine.report.kinds.get(node);
			if (!type || compiler.machine.kind(type) !== (field === 'length' ? 6 : machine.kind)) return false;
		}
	} else if (compiler.primitiveLanguage.context(body) || compiler.primitiveLanguage.kind(body)) return false;
	plans.set(call, { body, reads });
	return true;
}

// Sequence lengths and indices are i32 in the machine package. Keep this
// invariant across map/reduce and for-of without a conversion per item.
export function listCounter(fn, node, kind) {
	const machine = kind !== undefined;
	const index = fn.loadConstant(machine ? { primitive: 6, bits: '0' } : 0, node);
	const one = fn.loadConstant(machine ? { primitive: 6, bits: '1' } : 1, node);
	return {
		index, rep: kind ? REP.U8 + kind - 1 : REP.NUMBER,
		test(more, length) {
			if (machine) fn.emit(OP.PRIMITIVE, more, index, (6 | M.LT << 8 | length << 16) >>> 0, node);
			else fn.emit(OP.LT, more, index, length);
		},
		advance() {
			if (machine) fn.emit(OP.PRIMITIVE, index, index, (6 | M.ADD << 8 | one << 16) >>> 0, node);
			else fn.emit(OP.ADD, index, index, one);
		},
	};
}

// The caller snapshotted length and initialized a fresh output or accumulator.
export function emitNumberCallback(fn, array, node, length, result, kind) {
	const arrow = node.arguments[0], name = node.expression.name.text, reduce = name === 'reduce';
	const counter = listCounter(fn, node, kind), index = counter.index;
	const more = fn.register(node), item = fn.register(node);
	let empty, found, failed;
	if (reduce && node.arguments.length === 1) {
		counter.test(more, length);
		empty = fn.emit(OP.JUMP_FALSE, more);
		fn.emit(OP.SEQ_GET, result, array, index, node);
		fn.emit(OP.UNBOX, result, result, counter.rep, node);
		counter.advance();
	}
	const start = fn.instructions.length;
	counter.test(more, length);
	const end = fn.emit(OP.JUMP_FALSE, more);
	fn.emit(OP.SEQ_GET, item, array, index);
	fn.emit(OP.UNBOX, item, item, counter.rep, arrow.parameters[reduce ? 1 : 0] ?? node);
	const { body, reads } = plans.get(node), previous = fn.expressionValues;
	fn.scopes.push(new Map());
	try {
		const inputs = reduce ? [result, item, index] : [item, index];
		for (const [i, parameter] of arrow.parameters.entries()) {
			if (i < inputs.length) fn.bind(parameter.name, { register: inputs[i] });
		}
		if (reads.size) {
			fn.expressionValues = new Map(previous);
			for (const [access, field] of reads) fn.expressionValues.set(access, field === 'length' ? length : item);
		}
		const next = fn.expression(body);
		if (reduce) fn.emit(OP.MOVE, result, next);
		else if (name === 'map') fn.emit(OP.SEQ_SET, result, index, next);
		else if (name === 'every') failed = fn.emit(OP.JUMP_FALSE, next);
		else {
			const skip = fn.emit(OP.JUMP_FALSE, next);
			if (name === 'filter') fn.compiler.libraryLanguage.listPush(fn, result, item, node);
			else {
				fn.emit(OP.MOVE, result, name === 'some' ? next : name === 'findIndex' ? index : item);
				found = fn.emit(OP.JUMP);
			}
			fn.patch(skip);
		}
	} finally { fn.expressionValues = previous; fn.scopes.pop(); }
	counter.advance();
	fn.emit(OP.JUMP, 0, 0, start);
	if (empty !== undefined) {
		fn.patch(empty);
		const error = fn.register(node);
		fn.emit(OP.NEW_ERROR, error, fn.loadConstant('Reduce of empty array with no initial value', node), 0, node);
		fn.emit(OP.THROW, error, 0, 0, node);
	}
	if (failed !== undefined) {
		fn.patch(failed);
		fn.emit(OP.CONST, result, fn.compiler.constant(false), 0, node);
	}
	if (found !== undefined) fn.patch(found);
	fn.patch(end);
	return result;
}
