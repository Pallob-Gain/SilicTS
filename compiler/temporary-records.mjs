// SilicTS single-use record scalar replacement. Project license not selected.
import ts from 'typescript';
import { OP } from './opcodes.mjs';
import { machineFieldKind, recordFields } from './records.mjs';
import { copyField } from './native-records.mjs';

const K = ts.SyntaxKind;
const numeric = new Set([K.PlusToken, K.MinusToken, K.AsteriskToken]);

// Collect only linear, block-local const chains. A single syntactic use
// under a second loop or in a closure can observe earlier mutations.
export function temporarySites(c, roots, uses, startupSuspends) {
	const sites = new Map();
	for (const root of roots) {
		if (!(root.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(root.parent.parent) ||
			!(ts.isNewExpression(root.initializer) || ts.isCallExpression(root.initializer) ||
				ts.isObjectLiteralExpression(root.initializer))) continue;
		const block = root.parent.parent.parent;
		if (!ts.isBlock(block) || !ts.findAncestor(block, n => ts.isIterationStatement(n, false)) ||
			ts.findAncestor(block, ts.isTryStatement) ||
			startupSuspends && !ts.findAncestor(block, ts.isFunctionLike)) continue;
		const aliases = [];
		let decl = root;
		for (;;) {
			const symbol = c.resolveSymbol(decl.name), refs = uses.get(symbol);
			if (symbol?.declarations?.length !== 1 || c.asyncLanguage.captured.has(symbol) ||
				refs?.length !== 1 || refs[0].pos < decl.end) break;
			const [id] = refs, parent = id.parent;
			if (ts.isVariableDeclaration(parent) && parent.initializer === id &&
				ts.isIdentifier(parent.name) && parent.parent.flags & ts.NodeFlags.Const &&
				ts.isVariableStatement(parent.parent.parent) && parent.parent.parent.parent === block) {
				aliases.push(parent);
				decl = parent;
				continue;
			}
			if (!ts.isCallExpression(parent) || !ts.isIdentifier(parent.expression) ||
				parent.arguments.length !== 1 || parent.arguments[0] !== id) break;
			const statement = ts.findAncestor(parent, n => ts.isStatement(n) || ts.isFunctionLike(n) || ts.isClassLike(n));
			if (statement?.parent === block && (ts.isExpressionStatement(statement) ||
				ts.isReturnStatement(statement) || ts.isVariableStatement(statement)))
				sites.set(root, { call: parent, aliases });
			break;
		}
	}
	return sites;
}

function available(callee) {
	return !callee.captureCount && !callee.receivesThis && !callee.async && !callee.generator &&
		!callee.parameterDispatch?.length && !callee.recordSignature && (callee.inlineSites ?? 0) < 2;
}

// Snapshot the producer here, but defer every consumer operation to the
// original call. Effects between these two statements stay in place.
export function bindTemporary(fn, decl) {
	const c = fn.compiler, heap = c.machineFields, site = heap?.temporarySites?.get(decl);
	if (!site || !fn.loops.length || fn.fixedRegisters || fn.pure || fn.generator ||
		fn.async && fn !== c.asyncLanguage.startup || fn.local(decl.name) ||
		heap.fieldCalls.has(site.call) || c.methodForwarders?.has(site.call)) return false;
	const consumer = c.graph.functionDeclaration(site.call.expression);
	const plan = prepare(fn, consumer, site.call, decl.initializer);
	if (!plan || (fn.temporaryInputs ?? 0) + plan.inputs.length > 16) return false;
	const callee = c.asyncLanguage.function(fn, consumer, site.call);
	if (!available(callee)) return false;
	fn.temporaryInputs = (fn.temporaryInputs ?? 0) + plan.inputs.length;
	(fn.temporaryCalls ??= new Map()).set(site.call, plan.bind(callee));
	for (const alias of site.aliases) (fn.promotedAliases ??= new Set()).add(alias);
	return true;
}

// A copy-only factory and its immediate consumer may share field slots.
// Class construction stays with the independent prototype and TDZ proof.
export function inlineTemporary(fn, callee, consumer, call) {
	const deferred = fn.temporaryCalls?.get(call);
	if (deferred) return emitTerms(fn, deferred);
	if (!fn.compiler.machineFields || fn.fixedRegisters || fn.pure ||
		!fn.loops.length || !available(callee) || call.arguments.length !== 1) return;
	const plan = prepare(fn, consumer, call, call.arguments[0]);
	if (plan) return emitTerms(fn, plan.bind(callee));
}

function prepare(fn, consumer, call, arg) {
	const c = fn.compiler;
	if (!plain(call, consumer) || consumer.body.statements.length !== 1) return;
	const direct = ts.isObjectLiteralExpression(arg);
	const factory = !direct && ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)
		? c.graph.functionDeclaration(arg.expression) : undefined;
	if (!direct && (!plain(arg, factory) || factory.body.statements.length !== 1 ||
		!ts.isReturnStatement(factory.body.statements[0]) || arg.arguments.length > 4)) return;
	const init = direct ? arg : factory.body.statements[0].expression;
	if (!init || !ts.isObjectLiteralExpression(init) || init.properties.length > 8) return;
	const shape = recordFields(c, init, false, true);
	if (!shape) return;
	const parameter = c.resolveSymbol(consumer.parameters[0].name);
	const [statement] = consumer.body.statements;
	if (!parameter || !ts.isReturnStatement(statement) || !statement.expression) return;
	const result = statement.expression, kind = machineFieldKind(c, result);
	if (!kind || kind !== machineFieldKind(c, call, false)) return;
	function plain(site, decl) {
		return decl && ts.isFunctionDeclaration(decl) && decl.body && ts.isSourceFile(decl.parent) &&
			c.graph.functions.has(decl) && !decl.modifiers?.length && !decl.asteriskToken && !decl.typeParameters &&
			ts.isIdentifier(site.expression) && c.resolveSymbol(site.expression)?.valueDeclaration === decl &&
			!ts.isOptionalChain(site) && !site.typeArguments && site.arguments.length === decl.parameters.length &&
			!site.arguments.some(ts.isSpreadElement) && decl.parameters.every(p =>
				ts.isIdentifier(p.name) && p.name.text !== 'this' && !p.dotDotDotToken && !p.initializer && !p.questionToken);
	}
	// Keep the factory argument order, even for duplicate, reordered or
	// unused parameters. A width change requires ordinary argument binding.
	const sources = direct ? init.properties.map(p => ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer)
		: arg.arguments;
	const fields = new Map();
	for (const [i, [key, tag]] of shape.entries()) {
		const p = init.properties[i], value = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer;
		let index = i;
		if (factory) {
			if (!ts.isIdentifier(value) || machineFieldKind(c, value, false) !== tag) return;
			const symbol = c.resolveSymbol(value);
			index = factory.parameters.findIndex(p => c.resolveSymbol(p.name) === symbol);
			if (!symbol || index < 0 || machineFieldKind(c, sources[index]) !== tag) return;
		}
		fields.set(key, { index, tag });
	}
	// Analyze only. Do not emit or spend the caller's register budget until
	// every read and arithmetic operation has an exact UVM40 machine plan.
	const reads = new Map();
	let operations = 0;
	function valid(expr) {
		if (ts.isParenthesizedExpression(expr)) return valid(expr.expression);
		if (ts.isNumericLiteral(expr)) return !!machineFieldKind(c, expr);
		if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) &&
			!ts.isOptionalChain(expr) && c.resolveSymbol(expr.expression) === parameter) {
			const field = fields.get(expr.name.text);
			if (!field || machineFieldKind(c, expr, false) !== field.tag) return false;
			reads.set(expr, field);
			return true;
		}
		return ts.isBinaryExpression(expr) && numeric.has(expr.operatorToken.kind) && ++operations <= 8 &&
			c.machine.report.operations.has(expr) && valid(expr.left) && valid(expr.right);
	}
	if (!valid(result) || !reads.size) return;
	function bind(callee) {
		if (factory) {
			c.libraryLanguage.checkArguments(arg);
			for (const value of sources) c.assertRuntimeValue(value);
		}
		callee.inlineSites = (callee.inlineSites ?? 0) + 1;
		const args = sources.map(n => {
			const value = ts.isShorthandPropertyAssignment(n.parent) ? c.libraryLanguage.shorthand(fn, n.parent) : fn.expression(n);
			if (arg === call.arguments[0]) return value;
			const slot = fn.register(n);
			fn.emit(OP.MOVE, slot, value, 0, n);
			return slot;
		});
		return { args, reads, result };
	}
	return { inputs: sources, bind };
}

function emitTerms(fn, { args, reads, result }) {
	// Lower the consumer's real expression so mixed widths, f32 rounding
	// and the declared return conversion survive inlining.
	const previous = fn.expressionValues, checked = new Map(), values = new Map(previous);
	for (const [expr, { index, tag }] of reads) {
		if (!checked.has(index)) {
			const slot = fn.register(expr);
			copyField(fn, slot, args[index], tag, expr);
			checked.set(index, slot);
		}
		values.set(expr, checked.get(index));
	}
	fn.expressionValues = values;
	try { return fn.expression(result); }
	finally { fn.expressionValues = previous; }
}
