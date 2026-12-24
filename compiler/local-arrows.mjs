// SilicTS UVM40 local arrow specialization. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { callOp } from './opcodes.mjs';
import { REP } from './types.mjs';

const arithmetic = new Set([ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
	ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken,
	ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken]);
const updates = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken,
	ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken]);

// A local may be declared in an enclosing block (including a per-iteration
// block), but a new activation, class environment or future initializer
// invalidates the lexical proof. Keep using the actual symbol at each call.
function availableIn(origin, declaration, owner) {
	if (origin.end > declaration.pos || !ts.isVariableStatement(origin.parent.parent)) return false;
	const scope = origin.parent.parent.parent;
	for (let node = declaration.parent.parent.parent; node !== owner; node = node.parent) {
		if (node === scope && ts.isBlock(node)) return true;
	}
	return false;
}

// Forward the cell itself only after its binding has been initialized
// in this activation. Loop headers and deferred scopes remain indirect.
export function localArrowCell(origin, declaration, owner) {
	if (!origin?.name || !ts.isIdentifier(origin.name)) return false;
	if (ts.isParameter(origin)) return origin.parent === owner;
	return ts.isVariableDeclaration(origin) && !!origin.initializer &&
		!!(origin.parent.flags & ts.NodeFlags.Let) && availableIn(origin, declaration, owner);
}

// Substitute only a small numeric expression or one outermost write. Each
// capture still reads the caller's live binding, including shared cells. The
// cost limit keeps repeated call sites from duplicating a larger callback.
function isNumberAnnotation(compiler, type) {
	if (!type) return false;
	const { checker } = compiler;
	return checker.isTypeAssignableTo(checker.getTypeFromTypeNode(type), checker.getNumberType());
}

function inlineOf(compiler, declaration, calls, owner) {
	if (calls.length > 2) return;
	const arrow = declaration.initializer;
	const parameters = new Map(arrow.parameters.map((p, index) => [compiler.resolveSymbol(p.name), index]));
	if (parameters.has(undefined) || parameters.size !== arrow.parameters.length) return;
	let expression = arrow.body, returned, discarded = false;
	if (ts.isBlock(expression)) {
		const [first, second, extra] = expression.statements;
		if (!first || extra || !(ts.isExpressionStatement(first) || ts.isReturnStatement(first))) return;
		expression = first.expression;
		if (!expression) return;
		if (second) {
			if (!ts.isExpressionStatement(first) || !ts.isReturnStatement(second) ||
				!second.expression || !ts.isIdentifier(second.expression)) return;
			returned = second.expression;
		} else discarded = ts.isExpressionStatement(first);
	}
	if (discarded && calls.some(call => !ts.isExpressionStatement(call.parent))) return;
	if (arrow.type && (discarded ? arrow.type.kind !== ts.SyntaxKind.VoidKeyword : !isNumberAnnotation(compiler, arrow.type))) return;
	const { machine } = compiler, { bindings, kinds, conversions } = machine.report;
	const argumentKinds = [];
	for (const [i, p] of arrow.parameters.entries()) {
		const target = bindings.get(p);
		if (!target) return;
		const kind = machine.kind(target);
		if (kind < 0 || !calls.every(call => {
			const input = call.arguments[i];
			const converted = conversions.get(input)?.to ?? kinds.get(input);
			return converted && machine.kind(converted) === kind;
		})) return;
		argumentKinds.push(kind);
	}
	// Inline only if the last expression already includes the declared
	// result conversion. A conversion on the call itself still runs once.
	if (!discarded) {
		const value = returned ?? expression;
		const converted = conversions.get(value)?.to ?? kinds.get(value);
		if (!converted || calls.some(call => !kinds.has(call) ||
			machine.kind(kinds.get(call)) !== machine.kind(converted))) return;
	}
	const captures = [], argumentsUsed = new Map();
	const ownerNumber = target => target && ts.isParameter(target) && target.parent === owner &&
		ts.isIdentifier(target.name) && isNumberAnnotation(compiler, target.type) &&
		!target.initializer && !target.questionToken && !target.dotDotDotToken;
	function capture(node, write) {
		const target = compiler.resolveSymbol(node)?.valueDeclaration;
		// A required numeric argument of the owner already has a live
		// binding. Its value can change between calls, just like a let.
		if (ownerNumber(target)) {
			captures.push(node);
			return true;
		}
		if (!target || !ts.isVariableDeclaration(target) || !ts.isIdentifier(target.name) ||
			!availableIn(target, declaration, owner) || !(target.parent.flags & (write ? ts.NodeFlags.Let : ts.NodeFlags.Let | ts.NodeFlags.Const)) ||
			!target.initializer || !(ts.isNumericLiteral(target.initializer) ||
				ts.isIdentifier(target.initializer) && ownerNumber(compiler.resolveSymbol(target.initializer)?.valueDeclaration)) ||
			(target.type && !isNumberAnnotation(compiler, target.type)) ||
			!bindings.has(target) ||
			!compiler.checker.isTypeAssignableTo(compiler.checker.getTypeAtLocation(target.name),
				compiler.checker.getNumberType())) return false;
		captures.push(node);
		return true;
	}
	let budget = 2;
	function numeric(node) {
		if (ts.isParenthesizedExpression(node)) return numeric(node.expression);
		if (ts.isNumericLiteral(node)) return true;
		if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.TildeToken)
			return --budget >= 0 && numeric(node.operand);
		if (ts.isIdentifier(node)) {
			const index = parameters.get(compiler.resolveSymbol(node));
			if (index === undefined) return capture(node, false);
			argumentsUsed.set(node, index);
			return true;
		}
		return ts.isBinaryExpression(node) && arithmetic.has(node.operatorToken.kind) &&
			--budget >= 0 && numeric(node.left) && numeric(node.right);
	}
	while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
	let written;
	if (ts.isBinaryExpression(expression) && updates.has(expression.operatorToken.kind)) {
		written = expression.left;
		budget--;
		if (!numeric(expression.right)) return;
	} else if ((ts.isPrefixUnaryExpression(expression) || ts.isPostfixUnaryExpression(expression)) &&
		(expression.operator === ts.SyntaxKind.PlusPlusToken || expression.operator === ts.SyntaxKind.MinusMinusToken)) {
		written = expression.operand;
	} else if (returned || discarded || !numeric(expression)) return;
	if (written && (!ts.isIdentifier(written) || !capture(written, true))) return;
	if (returned) {
		if (compiler.resolveSymbol(returned) !== compiler.resolveSymbol(written)) return;
		captures.push(returned);
	}
	// A postfix expression yields the old value. A separate return reads
	// the updated binding, as do the assignment and prefix forms already.
	const reread = ts.isPostfixUnaryExpression(expression) && returned;
	if ((captures.length || parameters.size) && new Set(argumentsUsed.values()).size === parameters.size)
		return { expression, captures, argumentsUsed, argumentKinds, reread };
}

// Gather same-block, inferred const aliases before inspecting references.
// An earlier nested callback can capture a later alias, so extending the
// set while visiting uses in source order would miss a real escape.
function arrowBindings(compiler, declaration, symbol, block) {
	const bindings = new Map([[symbol, declaration]]);
	const names = new Set([declaration.name.text]), aliases = new Set();
	if (declaration.initializer.parameters.length) for (const statement of block.statements) {
		if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
		for (const item of statement.declarationList.declarations) {
			const init = item.initializer;
			if (!init || !ts.isIdentifier(init) || !names.has(init.text) || item.type || !ts.isIdentifier(item.name)) continue;
			const origin = bindings.get(compiler.resolveSymbol(init));
			if (!origin || origin.end > item.pos) continue;
			const alias = compiler.resolveSymbol(item.name);
			if (bindings.size >= 8 || alias?.declarations?.length !== 1 || bindings.has(alias)) return;
			names.add(item.name.text);
			bindings.set(alias, item);
			aliases.add(item);
		}
	}
	return { bindings, names, aliases };
}

// Inspect every reference, including shorthand escapes and unreachable code.
// The declaration must dominate every call in the same ordinary activation.
// Keep deferred scopes, optional chains and spread on the closure path.
export function localArrow(compiler, declaration) {
	const arrow = declaration.initializer, statement = declaration.parent.parent;
	if (!arrow || !ts.isArrowFunction(arrow) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
		!ts.isIdentifier(declaration.name) || declaration.type || !ts.isVariableStatement(statement) ||
		arrow.typeParameters?.length || arrow.parameters.length > 4) return;
	const block = statement.parent;
	if (!ts.isBlock(block)) return;
	const owner = ts.findAncestor(block, node => ts.isFunctionLike(node) || ts.isClassLike(node));
	if (!owner || !(ts.isFunctionDeclaration(owner) || ts.isFunctionExpression(owner) || ts.isArrowFunction(owner) ||
		ts.isMethodDeclaration(owner)) || owner.asteriskToken ||
		arrow.parameters.some(p => !ts.isIdentifier(p.name) || !isNumberAnnotation(compiler, p.type) ||
			p.initializer || p.dotDotDotToken || p.questionToken)) return;
	const symbol = compiler.resolveSymbol(declaration.name), calls = [];
	if (symbol?.declarations?.length !== 1) return;
	const group = arrowBindings(compiler, declaration, symbol, block);
	if (!group) return;
	const { bindings, names, aliases } = group;
	function invalid(node) {
		if (ts.isIdentifier(node) && names.has(node.text)) {
			const origin = bindings.get(compiler.resolveSymbol(node));
			if (!origin || origin.name === node || aliases.has(node.parent) && node.parent.initializer === node) return;
			const call = node.parent;
			if (node.pos < origin.end || !ts.isCallExpression(call) || call.expression !== node ||
				call.questionDotToken || call.typeArguments || call.arguments.length !== arrow.parameters.length ||
				call.arguments.some(ts.isSpreadElement)) return true;
			for (let parent = call.parent; parent !== block; parent = parent.parent) {
				if (ts.isFunctionLike(parent) || ts.isClassLike(parent) || ts.isOptionalChain(parent)) return true;
			}
			calls.push(call);
		}
		return ts.forEachChild(node, invalid);
	}
	if (invalid(block) || !calls.length) return;
	// Nested event handlers have their own activation. Only substitute
	// proven local scalar operations there, never manufacture a new capture
	// prefix across an enclosing callback or a TSX component boundary.
	// The call of an async arrow is a Promise, not the value of its body.
	const inline = arrow.modifiers?.length ? undefined : inlineOf(compiler, declaration, calls, owner);
	if (!inline && (!ts.isFunctionDeclaration(owner) || !ts.isSourceFile(owner.parent) ||
		owner.parent.languageVariant === ts.LanguageVariant.JSX)) return;
	return { arrow, inline, aliases, owner };
}

export function callLocalArrow(fn, node, local) {
	const values = node.arguments.map(arg => fn.expression(arg));
	if (!local.inline) {
		fn.calls.add(local.callee.id);
		fn.callSites.push({ function: local.callee.id, node });
		return fn.callValues(callOp(local.callee), local.callee.id, [...local.prefix, ...values], node);
	}
	// Evaluate every argument once before checking any of them. A later
	// argument may mutate a captured binding or throw before the call.
	for (const [index, arg] of node.arguments.entries()) {
		const kind = local.inline.argumentKinds[index];
		if (!kind && fn.compiler.typedHeap?.numberProducer(arg)) continue;
		const checked = fn.register(node);
		fn.emit(OP.UNBOX, checked, values[index], kind ? REP.U8 + kind - 1 : REP.NUMBER, arg);
		// Only a post-lowering proof of this exact input register may
		// eliminate the check. The callee's annotation is insufficient.
		(fn.inlineArgumentChecks ??= new Set()).add(fn.instructions.at(-1));
		values[index] = checked;
	}
	// Reuse ordinary expression lowering (including lexical lookup and
	// CELL_GET/SET). Only parameter reads reuse the checked argument.
	const saved = fn.expressionValues;
	fn.expressionValues = new Map(saved);
	for (const [read, index] of local.inline.argumentsUsed) fn.expressionValues.set(read, values[index]);
	try {
		const value = fn.expression(local.inline.expression);
		return local.inline.reread ? fn.expression(local.inline.reread) : value;
	} finally { fn.expressionValues = saved; }
}
