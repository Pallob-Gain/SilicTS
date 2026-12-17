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
				parent.arguments.length > 4 || !parent.arguments.includes(id)) break;
			const statement = ts.findAncestor(parent, n => ts.isStatement(n) || ts.isFunctionLike(n) || ts.isClassLike(n));
			if (statement?.parent === block && (ts.isExpressionStatement(statement) ||
				ts.isReturnStatement(statement) || ts.isVariableStatement(statement)))
				sites.set(root, { call: parent, position: parent.arguments.indexOf(id), aliases });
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
	const plan = prepare(fn, consumer, site.call, decl.initializer, site.position);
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
		!fn.loops.length || !available(callee) || call.arguments.length > 4) return;
	for (const [position, arg] of call.arguments.entries()) {
		if (!ts.isCallExpression(arg) && !ts.isNewExpression(arg) && !ts.isObjectLiteralExpression(arg)) continue;
		const plan = prepare(fn, consumer, call, arg, position);
		if (plan) return emitTerms(fn, plan.bind(callee));
	}
}

function prepare(fn, consumer, call, arg, position) {
	const c = fn.compiler, heap = c.machineFields;
	if (!plain(call, consumer) || consumer.body.statements.length > 5) return;
	const direct = ts.isNewExpression(arg) || ts.isObjectLiteralExpression(arg);
	const factory = !direct && ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)
		? c.graph.functionDeclaration(arg.expression) : undefined;
	if (!direct && (!plain(arg, factory) || factory.body.statements.length !== 1 ||
		!ts.isReturnStatement(factory.body.statements[0]) || arg.arguments.length > 4)) return;
	const init = direct ? arg : factory.body.statements[0].expression;
	if (!init) return;
	const object = ts.isObjectLiteralExpression(init);
	if (!object && (!ts.isNewExpression(init) || !ts.isIdentifier(init.expression) ||
		!heap.erased.has(c.resolveSymbol(init.expression)?.valueDeclaration))) return;
	// Only the class erasure proof can remove prototype and initialization
	// checks. Demand a one-to-one copy in argument order as well.
	const shape = object ? recordFields(c, init, true, true) : heap.layouts.get(init)?.recordLayout;
	if (!shape || shape.length > 8) return;
	const inputs = object ? init.properties.map(p => ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer)
		: heap.inputs.get(init);
	if (!inputs || inputs.length !== shape.length || !object &&
		(inputs.length !== init.arguments?.length || inputs.some((v, i) => v !== init.arguments[i]))) return;
	const parameter = c.resolveSymbol(consumer.parameters[position].name);
	const body = consumer.body.statements, last = body.at(-1);
	if (!parameter || !last || !ts.isReturnStatement(last) || !last.expression) return;
	const result = last.expression, kind = machineFieldKind(c, result);
	if (!kind || kind !== machineFieldKind(c, call, false)) return;
	function plain(site, decl) {
		return decl && ts.isFunctionDeclaration(decl) && decl.body && ts.isSourceFile(decl.parent) &&
			c.graph.functions.has(decl) && !decl.modifiers?.length && !decl.asteriskToken && !decl.typeParameters &&
			ts.isIdentifier(site.expression) && c.resolveSymbol(site.expression)?.valueDeclaration === decl &&
			!ts.isOptionalChain(site) && !site.typeArguments && site.arguments.length === decl.parameters.length &&
			!site.arguments.some(ts.isSpreadElement) && decl.parameters.every(p =>
				ts.isIdentifier(p.name) && p.name.text !== 'this' && !p.dotDotDotToken && !p.initializer && !p.questionToken);
	}
	const string = c.checker.getStringType();
	const tagOf = (node, stored = true) => machineFieldKind(c, node, stored) ||
		(c.checker.isTypeAssignableTo(c.checker.getTypeAtLocation(node), string) ? 13 : 0);
	const sources = direct ? inputs : arg.arguments;
	const fields = new Map(), locals = new Map(), terms = [], literals = new Set();
	// Flatten one private receiver in place. All other parameters must be
	// scalar or immutable strings with independently matching storage tags.
	const operands = [...call.arguments];
	operands.splice(position, 1, ...sources);
	if (operands.length > 8) return;
	for (const [i, p] of consumer.parameters.entries()) {
		if (i === position) continue;
		const input = call.arguments[i], symbol = c.resolveSymbol(p.name);
		const type = c.machine.report.bindings.get(p);
		const tag = tagOf(p.name, false) || (type && (c.machine.kind(type) || 10));
		if (!symbol || !tag || tag < 0 || tagOf(input) !== tag) return;
		const index = i < position ? i : i + sources.length - 1;
		locals.set(symbol, text(input) ?? { tag, index });
	}
	function text(node) {
		if (!ts.isStringLiteralLike(node)) return;
		literals.add(node);
		return { tag: 13, length: node.text.length };
	}
	for (const [i, [key, tag]] of shape.entries()) {
		const input = inputs[i];
		if (tagOf(input) !== tag) return;
		let value;
		if (direct) value = text(input) ?? { tag, index: position + i };
		else if (ts.isIdentifier(input)) {
			// A factory may reorder or repeat its arguments. Never bypass a
			// conversion at the second (constructor or property) boundary.
			const symbol = c.resolveSymbol(input);
			const index = factory.parameters.findIndex(p => c.resolveSymbol(p.name) === symbol);
			if (!symbol || index < 0 || tagOf(input, false) !== tag || tagOf(sources[index]) !== tag) return;
			value = text(sources[index]) ?? { tag, index: position + index };
		} else if (ts.isNumericLiteral(input)) {
			value = { tag, expr: input };
			terms.push(value);
		} else if (!(value = text(input))) return;
		fields.set(key, value);
	}
	const receivers = new Set([parameter]);
	const extended = !object || body.length > 1 || shape.some(([, tag]) => tag === 13);
	function field(expr) {
		if (!ts.isPropertyAccessExpression(expr) || ts.isOptionalChain(expr) || !ts.isIdentifier(expr.name) ||
			!ts.isIdentifier(expr.expression) || !receivers.has(c.resolveSymbol(expr.expression))) return;
		const key = expr.name.text, value = fields.get(key);
		if (!value || tagOf(expr, false) !== value.tag) return;
		const site = heap.fields.get(expr);
		if (extended && (site?.key !== key || site.kind !== value.tag)) return;
		return key;
	}
	function reference(expr) {
		if (ts.isIdentifier(expr)) return locals.get(c.resolveSymbol(expr));
		return fields.get(field(expr));
	}
	// Record definitions, not names. A local captured before a write points
	// to the original slot and every overwritten calculation is still emitted.
	let operations = 0, readCount = 0, reads;
	function valid(expr) {
		if (ts.isParenthesizedExpression(expr)) return valid(expr.expression);
		if (ts.isNumericLiteral(expr)) return !!machineFieldKind(c, expr);
		if (ts.isBinaryExpression(expr)) return numeric.has(expr.operatorToken.kind) &&
			++operations <= 8 && c.machine.report.operations.has(expr) && valid(expr.left) && valid(expr.right);
		const value = reference(expr);
		if (value && value.tag === machineFieldKind(c, expr, false)) {
			reads.set(expr, value);
			return true;
		}
		if (!ts.isPropertyAccessExpression(expr) || ts.isOptionalChain(expr) ||
			expr.name.text !== 'length' || machineFieldKind(c, expr, false) !== 6) return false;
		const source = reference(expr.expression);
		if (source?.tag !== 13) return false;
		reads.set(expr, { source });
		return true;
	}
	function evaluate(expr) {
		const tag = tagOf(expr);
		if (tag === 13) {
			const value = text(expr) ?? reference(expr);
			return value?.tag === 13 ? value : undefined;
		}
		reads = new Map();
		if (!tag || !valid(expr)) return;
		readCount += reads.size;
		const value = { tag, expr, reads };
		terms.push(value);
		return value;
	}
	for (const statement of body.slice(0, -1)) {
		if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const &&
			statement.declarationList.declarations.length === 1) {
			const [d] = statement.declarationList.declarations;
			if (!ts.isIdentifier(d.name) || d.type || !d.initializer) return;
			const symbol = c.resolveSymbol(d.name);
			if (!symbol) return;
			if (ts.isIdentifier(d.initializer) && receivers.has(c.resolveSymbol(d.initializer))) {
				receivers.add(symbol);
				continue;
			}
			const value = evaluate(d.initializer);
			if (!value) return;
			locals.set(symbol, value);
		} else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) &&
			statement.expression.operatorToken.kind === K.EqualsToken) {
			const key = field(statement.expression.left);
			if (!key) return;
			const value = evaluate(statement.expression.right);
			if (!value || value.tag !== fields.get(key).tag) return;
			fields.set(key, value);
		} else return;
	}
	if (!evaluate(result) || !readCount) return;
	function bind(callee) {
		if (factory) {
			c.libraryLanguage.checkArguments(arg);
			for (const value of sources) c.assertRuntimeValue(value);
		}
		for (const literal of literals) c.checkStringLiteral(literal.text, literal);
		callee.inlineSites = (callee.inlineSites ?? 0) + 1;
		// A named producer runs at its declaration. For inline producers,
		// preserve left-to-right evaluation across the flattened call. Even
		// unused arguments run, and later effects cannot change earlier reads.
		const deferred = arg !== call.arguments[position];
		function capture(n, last) {
			if (literals.has(n)) return;
			const value = ts.isShorthandPropertyAssignment(n.parent) ? c.libraryLanguage.shorthand(fn, n.parent) : fn.expression(n);
			if (last) return value;
			const slot = fn.register(n);
			fn.emit(OP.MOVE, slot, value, 0, n);
			return slot;
		}
		const saved = deferred && sources.map(n => capture(n, false));
		function argumentsAtCall() {
			return operands.map((n, i) => saved && i >= position && i < position + saved.length
				? saved[i - position] : capture(n, i === operands.length - 1));
		}
		return { argumentsAtCall, terms };
	}
	return { inputs: sources, bind };
}

function emitTerms(fn, { argumentsAtCall, terms }) {
	const args = argumentsAtCall();
	// Lower real numeric expressions (including field and return conversions)
	// at the consumer call. Each statement sees only preceding definitions.
	const previous = fn.expressionValues, checked = new Map(), values = new Map(previous);
	fn.expressionValues = values;
	try {
		for (const value of terms) {
			for (const [expr, read] of value.reads ?? []) {
				if (read.source) {
					const { length, index } = read.source;
					if (length !== undefined) values.set(expr, fn.compiler.machine.configuration(fn, expr, length));
					else {
						const slot = fn.register(expr);
						fn.emit(OP.SEQ_OP, slot, args[index], 0, expr);
						values.set(expr, slot);
					}
				} else if (read.index !== undefined) {
					if (!checked.has(read.index)) {
						const slot = fn.register(expr);
						copyField(fn, slot, args[read.index], read.tag, expr);
						checked.set(read.index, slot);
					}
					values.set(expr, checked.get(read.index));
				} else values.set(expr, read.slot);
			}
			value.slot = fn.expression(value.expr);
		}
		return terms.at(-1).slot;
	} finally { fn.expressionValues = previous; }
}
