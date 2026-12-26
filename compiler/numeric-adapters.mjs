// SilicTS UVM40 numeric callback adapters. Project license not yet selected.
import ts from 'typescript';
import { OP, REP } from './opcodes.mjs';

// Restrict the exception to bare scalar conversions. In particular, a
// partially numeric union can carry a nonnumeric member and must never be
// silently converted. Rest, optional, generic and receiver-bound callbacks
// require more than the scalar adapter ABI.
export function numericAdapter(node, declaration, source, target, ephemeral, tools) {
	const { checker, annotated, returns, types } = tools;
	const [called] = source.getCallSignatures(), [expected] = target.getCallSignatures();
	if (!called || !expected || source.getCallSignatures().length !== 1 || target.getCallSignatures().length !== 1 ||
		target.getProperties().length || target.getConstructSignatures().length ||
		called.parameters.length > expected.parameters.length || called.parameters.length >= 32 ||
		(called.thisParameter && !(ephemeral && ts.isArrowFunction(node) &&
			checker.getTypeOfSymbolAtLocation(called.thisParameter, node).flags === ts.TypeFlags.Void)) ||
		called.typeParameters || expected.typeParameters ||
		!called.declaration || types.needsReceiver(called.declaration)) return;
	const named = declaration && ts.isFunctionDeclaration(declaration) && ts.isSourceFile(declaration.parent);
	const method = declaration && ts.isMethodDeclaration(declaration) &&
		declaration.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword) &&
		ts.isClassDeclaration(declaration.parent) && ts.isSourceFile(declaration.parent.parent) &&
		ts.isPropertyAccessExpression(node) && types.symbol(ts.skipParentheses(node.expression))?.valueDeclaration === declaration.parent;
	const stable = !!(named || method);
	if (!stable && !ephemeral) return;
	const parameter = p => checker.getTypeOfSymbolAtLocation(p, node);
	const plain = p => !(p.flags & ts.SymbolFlags.Optional) && !p.valueDeclaration?.dotDotDotToken && !p.valueDeclaration?.initializer;
	if (!called.parameters.every(plain) || !expected.parameters.every(plain)) return;
	const scalar = t => (!t.isUnion() || t.flags & ts.TypeFlags.EnumLike) && annotated(t);
	const inputs = [], identity = [];
	for (const [index, formal] of expected.parameters.entries()) {
		const supplied = parameter(formal), from = tools.slots?.inputs[index] ?? scalar(supplied);
		identity.push(from || supplied);
		if (index >= called.parameters.length) continue;
		const actual = parameter(called.parameters[index]);
		const to = (tools.slots && tools.contexts.get(called.parameters[index].valueDeclaration)) ?? scalar(actual);
		if (supplied !== actual && !(from && to)) return;
		inputs.push({ from, to });
	}
	const result = called.getReturnType(), required = expected.getReturnType();
	const from = tools.delivered ?? (scalar(result) && (called.declaration.body && !called.declaration.type
		? returns(called.declaration) : scalar(result)));
	const expectedResult = tools.slots?.output ?? scalar(required);
	if (result !== required && !(from && expectedResult)) return;
	// A synchronous Uint8ClampedArray.map consumes the raw numeric
	// return in its clamping store. Converting it to u8 first would wrap.
	const to = tools.clampedMap ? from : expectedResult;
	identity.push(to || required);
	return { declaration, signature: expected, stable, identity, inputs, output: { from, to } };
}

export class NumericAdapters {
	constructor(compiler, plans) {
		this.compiler = compiler;
		this.nodes = new Map();
		const definitions = new Map();
		for (const [node, plan] of plans) {
			// Skip a wrapper if only the clamped store converts the result.
			if (plan.output.from === plan.output.to && plan.inputs.every(p => p.from === p.to)) continue;
			if (!plan.stable) { this.nodes.set(node, { plan }); continue; }
			const key = plan.identity.map(t => typeof t === 'string' ? compiler.machine.kind(t) : t);
			let entries = definitions.get(plan.declaration);
			if (!entries) definitions.set(plan.declaration, entries = []);
			let entry = entries.find(e => e.key.length === key.length && key.every((slot, i) => e.key[i] === slot));
			if (!entry) {
				entry = { plan, key, cell: Symbol('numeric callback adapter') };
				entries.push(entry);
			}
			this.nodes.set(node, entry);
		}
	}
	reachable(node) {
		const entry = this.nodes.get(node);
		if (entry?.cell) entry.site = node;
	}
	prepare(startup) {
		for (const { cell, site } of new Set(this.nodes.values())) {
			if (!cell || !site) continue;
			const register = startup.register(site);
			startup.emit(OP.CELL, register, startup.loadConstant(null, site), 0, site);
			startup.scopes[0].set(cell, { register, cell: true, mutable: false });
		}
	}
	capture(fn, node, captures) {
		const cell = this.nodes.get(node)?.cell;
		if (!cell) return;
		const local = fn.localSymbol(cell) ?? this.compiler.asyncLanguage.startup?.localSymbol(cell);
		if (local) captures.set(cell, local);
	}
	directTarget(fn, node, plan) {
		const ref = ts.skipParentheses(node);
		if (!plan.stable || !ts.isFunctionDeclaration(plan.declaration) || fn.componentContext ||
			!ts.isIdentifier(ref) || this.compiler.graph.functionDeclaration(ref) !== plan.declaration) return;
		const target = this.compiler.asyncLanguage.function(fn, plan.declaration, ref);
		if (!target.captureCount && !target.captureSymbols.length && !target.moduleInputs &&
			!target.receivesThis && !target.generator && !target.async && !target.recordSignature &&
			!target.parameterDispatch?.length && target.restIndex === 255) return target;
	}
	helper(node, plan, direct) {
		const { compiler } = this;
		const helper = compiler.makeFunction('__numeric_adapter_' + compiler.functions.length);
		helper.captureCount = direct ? 0 : 1;
		helper.effectful = true;
		helper.sourceNode = node;
		const callable = direct ? direct.id : helper.register(node);
		const args = plan.inputs.map(() => helper.register(node));
		compiler.callables.push({ fn: helper.id, arity: args.length + helper.captureCount });
		const convert = (raw, {from, to}) => {
			if (!from || !to || compiler.machine.kind(from) === compiler.machine.kind(to)) return raw;
			const source = helper.register(node), kind = compiler.machine.kind(from);
			helper.emit(OP.UNBOX, source, raw, kind ? REP.U8 + kind - 1 : REP.NUMBER, node);
			return compiler.machine.coerce(helper, node, source, from, to);
		};
		const inputs = args.map((arg, index) => convert(arg, plan.inputs[index]));
		if (direct) {
			helper.calls.add(direct.id);
			helper.callSites.push({ function: direct.id, node });
		}
		const raw = helper.callValues(direct ? OP.CALL : OP.INVOKE, callable, inputs, node);
		helper.emit(OP.RETURN, convert(raw, plan.output));
		return helper;
	}
	emit(fn, node, entry) {
		this.compiler.asyncLanguage.use(fn, node);
		const direct = this.directTarget(fn, node, entry.plan);
		// Only a stateless module identifier is inert. A cache hit still
		// evaluates every other reference in ordinary argument order.
		const original = !direct || entry.helper?.captureCount ? fn.compileExpression(node, 0, true) : undefined;
		const helper = entry.helper ??= this.helper(node, entry.plan, direct);
		fn.calls.add(helper.id);
		fn.callSites.push({ function: helper.id, node });
		const create = () => fn.callValues(OP.CLOSURE, helper.id, helper.captureCount ? [original] : [], node);
		if (!entry.cell) return create();
		const holder = fn.localSymbol(entry.cell);
		if (!holder?.cell) fn.fail(node, 'Numeric callback cache is outside its lexical environment');
		const value = fn.register(node), missing = fn.register(node);
		fn.emit(OP.CELL_GET, value, holder.register);
		fn.emit(OP.EQ, missing, value, fn.loadConstant(null, node));
		const present = fn.emit(OP.JUMP_FALSE, missing);
		const closure = create();
		fn.emit(OP.CELL_SET, holder.register, closure);
		fn.emit(OP.MOVE, value, closure);
		fn.patch(present);
		return value;
	}
}
