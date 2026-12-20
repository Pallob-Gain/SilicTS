// SilicTS frame-local machine records. Project license not selected.
import ts from 'typescript';
import { OP, REP } from './opcodes.mjs';
import { machineFieldKind } from './records.mjs';

// Keep FIELD_GET/SET checks when a field is promoted. The independently
// verified AOT facts turn checks of known tags into ordinary copies.
export function copyField(fn, to, from, kind, node) {
	const rep = kind === 12 ? REP.BOOL : kind === 10 ? REP.NUMBER : kind && kind < 10 ? REP.U8 + kind - 1 : REP.DYN;
	fn.emit(rep ? OP.UNBOX : OP.MOVE, to, from, rep, node);
}

// machineRecordSites has already proved each field's storage width, including
// assignment conversions. Removing object identity requires a stronger proof:
// every reference must be a particular field access or an immutable alias in
// this same invocation. A helper parameter, instanceof, or capture needs the
// original receiver even when all its fields have statically known offsets.
function localMachineRecord(compiler, node, shape, bindings, sites, uses, projected) {
	// Traced members stay in managed MOVE slots. The owner and all its
	// aliases must be private to this activation, even if a member escapes.
	// A scalar projection may read its numeric siblings, never an
	// untyped reference slot. Check its actual read set, not the owner.
	if (shape.length > 8 || shape.some(([, k]) => k !== 12 && k !== 13 && !(k >= 1 && k <= 10)) ||
		shape.some(([, k]) => k === 13) && projected.some(([, plan]) => !plan.reads ||
			[...plan.reads.values()].some(({ key, kind }) => kind === 13 ||
				!shape.some(([name, tag]) => name === key && tag === kind)))) return;
	const root = bindings[0];
	const frame = n => ts.findAncestor(n, p => ts.isFunctionLike(p) || ts.isClassLike(p) || ts.isTryStatement(p));
	const owner = frame(root);
	if (!owner || !(ts.isFunctionDeclaration(owner) || ts.isArrowFunction(owner) ||
		ts.isFunctionExpression(owner) || ts.isMethodDeclaration(owner)) || owner.asteriskToken ||
		owner.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return;

	const consumed = new Set(projected.map(([call, plan]) => plan.receiver ?? call.arguments[0]));
	for (const site of sites.keys()) {
		if (!ts.isIdentifier(site.expression)) return;
		consumed.add(site.expression);
	}
	for (const decl of bindings) {
		// A block-scoped let is just as stable as a const when every use
		// below is consumed. A rebinding is never a consumed use.
		if (!ts.isVariableDeclaration(decl) || !(decl.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) ||
			!ts.isVariableStatement(decl.parent.parent) || !ts.isBlock(decl.parent.parent.parent) ||
			frame(decl) !== owner) return;
		if (decl !== root) {
			if (!ts.isIdentifier(decl.initializer)) return;
			consumed.add(decl.initializer);
		}
	}
	for (const decl of bindings) {
		const symbol = compiler.resolveSymbol(decl.name);
		if (compiler.asyncLanguage.captured.has(symbol)) return;
		for (const use of uses.get(symbol) ?? []) {
			if (use.pos < decl.end || frame(use) !== owner || !consumed.delete(use)) return;
		}
	}
	if (consumed.size) return;
	return { node, keys: shape.map(([key]) => key), sites, projected, aliases: bindings.slice(1) };
}

// A factory can return an addressable record while retaining direct field
// accesses in each caller. Demand one concrete literal and account for every
// direct call. Unknown exports, aliases of the function, overloads and other
// return paths never supply a layout proof.
export function* machineRecordFactories(compiler, uses) {
	for (const [symbol, refs] of uses) {
		const fn = symbol.valueDeclaration;
		if (!ts.isFunctionDeclaration(fn) || !ts.isSourceFile(fn.parent) || !fn.name ||
			symbol.declarations?.length !== 1 || fn.modifiers?.length || fn.asteriskToken ||
			fn.typeParameters || fn.body?.statements.length !== 1 || !compiler.graph.functions.has(fn)) continue;
		const exit = fn.body.statements[0];
		if (!ts.isReturnStatement(exit) || !exit.expression || !ts.isObjectLiteralExpression(exit.expression)) continue;
		const bindings = [];
		for (const use of refs) {
			const call = use.parent, decl = call.parent;
			if (!ts.isCallExpression(call) || call.expression !== use || call.questionDotToken ||
				compiler.graph.functionDeclaration(use) !== fn || !ts.isVariableDeclaration(decl) ||
				!ts.isIdentifier(decl.name) || decl.initializer !== call ||
				!ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const)) break;
			bindings.push(decl);
		}
		if (bindings.length === refs.length && bindings.length) yield [bindings, exit.expression];
	}
}

// Only inline a closed, synchronous expression over checked own data fields
// and machine arguments. Reuse the actual AST (including argument promotions
// and return conversion) rather than rebuilding an untyped arithmetic tree.
function terminalResult(node) {
	if (ts.isBlock(node) && node.statements.length === 1) node = node.statements[0];
	return ts.isReturnStatement(node) ? node.expression : undefined;
}

function fieldBody(c, fn, sites, param) {
	if (fn.typeParameters || fn.asteriskToken || !fn.body?.statements.length ||
		fn.modifiers?.some(m => m.kind !== ts.SyntaxKind.PublicKeyword &&
			m.kind !== ts.SyntaxKind.OverrideKeyword) || fn.parameters.length > 4) return;
	const [stmt, next] = fn.body.statements;
	let result, branch, store;
	// In a closed data layout a small read-modify-return helper may
	// update a caller's frame slot. No address crosses a call boundary.
	if (fn.body.statements.length === 2 && ts.isExpressionStatement(stmt) &&
		ts.isBinaryExpression(stmt.expression) && ts.isReturnStatement(next) && next.expression) {
		const assignment = stmt.expression, op = assignment.operatorToken.kind, k = ts.SyntaxKind;
		const left = sites.get(assignment.left), returned = sites.get(next.expression);
		if (!left || left.kind === 13 || left.kind !== returned?.kind || left.key !== returned.key) return;
		const compound = op !== k.EqualsToken;
		if (compound && (![k.PlusEqualsToken, k.MinusEqualsToken, k.AsteriskEqualsToken].includes(op) ||
			!c.machine.report.operations.has(assignment))) return;
		store = { ...left, compound };
		result = compound ? assignment : assignment.right;
	} else if (ts.isIfStatement(stmt) && !param && fn.body.statements.length === (stmt.elseStatement ? 1 : 2)) {
		result = terminalResult(stmt.thenStatement);
		const other = terminalResult(stmt.elseStatement ?? next);
		if (!other) return;
		branch = { condition: stmt.expression, whenTrue: result, whenFalse: other };
	} else if (!next && ts.isReturnStatement(stmt)) result = stmt.expression;
	if (!result) return;
	const kind = machineFieldKind(c, result);
	if (!kind || branch && machineFieldKind(c, branch.whenFalse) !== kind) return;
	const args = new Map(), reads = new Map(), inputs = [];
	for (const [index, p] of fn.parameters.entries()) {
		if (p === param) continue;
		if (!ts.isIdentifier(p.name) || p.name.text === 'this' || p.initializer || p.questionToken ||
			p.dotDotDotToken || p.modifiers?.length) return;
		const type = c.machine.report.bindings.get(p);
		const tag = machineFieldKind(c, p.name, false) || (type && (c.machine.kind(type) || 10));
		if (!tag || tag < 0) return;
		inputs.push({ index, tag });
	}
	let operators = 0, branches = 0;
	function validBranch(node) {
		if (++branches > 3) return false;
		// Never read a field speculatively. Each arm must use the
		// same key set, allowing a different order or arithmetic.
		if (!valid(node.condition)) return false;
		const start = reads.size;
		if (!valid(node.whenTrue)) return false;
		const mid = reads.size;
		if (!valid(node.whenFalse)) return false;
		const keys = [...reads.values()].map(field => field.key);
		const yes = new Set(keys.slice(start, mid)), no = new Set(keys.slice(mid));
		return yes.size === no.size && [...yes].every(key => no.has(key));
	}
	function valid(node) {
		if (ts.isParenthesizedExpression(node)) return valid(node.expression);
		if (ts.isNumericLiteral(node)) return !!machineFieldKind(c, node);
		const field = sites.get(node);
		if (field) {
			if (field.kind === 13 || machineFieldKind(c, node, false) !== field.kind) return false;
			if (param ? !ts.isIdentifier(node.expression) ||
				c.resolveSymbol(node.expression)?.valueDeclaration !== param : node.expression.kind !== ts.SyntaxKind.ThisKeyword)
				return false;
			reads.set(node, field);
			return true;
		}
		if (ts.isIdentifier(node)) {
			const decl = c.resolveSymbol(node)?.valueDeclaration;
			const input = inputs.find(i => fn.parameters[i.index] === decl);
			if (!input || machineFieldKind(c, node, false) !== input.tag) return false;
			args.set(node, input.index);
			return true;
		}
		if (ts.isConditionalExpression(node)) return validBranch(node);
		if (!ts.isBinaryExpression(node) || ++operators > 24 || !c.machine.report.operations.has(node)) return false;
		const k = ts.SyntaxKind;
		return [k.PlusToken, k.MinusToken, k.AsteriskToken, k.BarToken, k.AmpersandToken, k.CaretToken,
			k.LessThanToken, k.LessThanEqualsToken, k.GreaterThanToken, k.GreaterThanEqualsToken,
			k.EqualsEqualsEqualsToken, k.ExclamationEqualsEqualsToken]
			.includes(node.operatorToken.kind) && valid(node.left) && valid(node.right);
	}
	if (store?.compound) {
		operators++;
		if (!valid(result.left) || !valid(result.right)) return;
	} else if (!(branch ? validBranch(branch) : valid(result)) || !reads.size) return;
	if (store) {
		// Only consume a field that the RHS unconditionally reads at
		// its storage width. Both extra sites must name the same owner.
		if (branches || operators > 3 || store.kind !== kind ||
			![...reads.values()].some(field => field.key === store.key) ||
			!valid(stmt.expression.left) || !valid(next.expression)) return;
	}
	return {
		plan: { decl: fn, result, branch, store, reads, args },
		limit: branches || operators > 3 ? 0 : store || operators || inputs.length ? 2 : Infinity,
		accept(site) {
			const values = ts.isCallExpression(site) ? site.arguments : [];
			return !ts.isOptionalChain(site) && !site.typeArguments && values.length === fn.parameters.length &&
				!values.some(ts.isSpreadElement) && machineFieldKind(c, site, false) === kind &&
				inputs.every(({ index, tag }) => machineFieldKind(c, values[index]) === tag);
		},
	};
}

// Reused arithmetic bodies are emitted once. The first selected field
// takes the record's original parameter index and remaining fields append
// to the typed argument window, which the scalar AOT call ABI already
// handles. Only synchronous direct users with the very same closed owner
// enter this signature. No box, pointer or hidden argument is required.
function signature(fn, reads) {
	const fields = new Map();
	let arity = fn.parameters.length;
	for (const [site, { key, kind }] of reads) {
		if (!fields.has(key)) fields.set(key, { key, kind, index: fields.size ? arity++ : 0, sites: [] });
		fields.get(key).sites.push(site);
	}
	if (arity > 8) return;
	return { arity, params: new Map([[0, [...fields.values()]]]), aliases: [], forwarded: [], members: [] };
}

export function machineFieldHelper(compiler, param, sites, uses, literals) {
	const fn = param.parent;
	if (fn.parameters[0] !== param || fn.modifiers?.length || compiler.asyncLanguage.namedValues.has(fn) ||
		compiler.resolveSymbol(fn.name)?.declarations?.length !== 1) return;
	const body = fieldBody(compiler, fn, sites, param);
	if (!body) return;
	const calls = [];
	for (const use of uses.get(compiler.resolveSymbol(fn.name)) ?? []) {
		const call = use.parent;
		if (!ts.isCallExpression(call) || call.expression !== use || !body.accept(call) ||
			(!ts.isIdentifier(call.arguments[0]) && !literals.has(call)) ||
			compiler.graph.functionDeclaration(use) !== fn || compiler.methodForwarders?.has(call)) return;
		calls.push(call);
	}
	if (!calls.length) return;
	if (calls.length > body.limit) {
		if (body.plan.store) return;
		body.plan.signature = signature(fn, body.plan.reads);
		if (!body.plan.signature) return;
	}
	return { calls, plan: body.plan };
}

// The closed owner proof has selected the actual override or accessor,
// including shadowed inherited members. Never select from a TS annotation.
export function machineFieldMethods(c, calls, sites) {
	const methods = new Map(), projections = new Map();
	for (const [access, slot] of calls) {
		if (slot.set || !ts.isIdentifier(access.expression) || !ts.isPropertyAccessExpression(access)) continue;
		const decl = slot.method ?? slot.get;
		if (!methods.has(decl)) methods.set(decl, []);
		methods.get(decl).push(access);
	}
	for (const [decl, accesses] of methods) {
		const body = fieldBody(c, decl, sites);
		if (!body) continue;
		if (accesses.length > body.limit) {
			if (body.plan.store) continue;
			// This is one closed implementation, including inherited members.
			// Reuse it with scalar arguments instead of duplicating a large
			// expression in each caller or materializing a receiver for it.
			const fields = new Map();
			for (const { key, kind } of body.plan.reads.values()) fields.set(key, kind);
			if (decl.parameters.length + fields.size > 8) continue;
			body.plan.sharedMethod = fields;
		}
		for (const access of accesses) {
			const site = ts.isGetAccessorDeclaration(decl) ? access : access.parent;
			if (!body.accept(site)) continue;
			projections.set(site, { ...body.plan, receiver: access.expression });
		}
	}
	return projections;
}

// Build one private scalar function for a repeated or larger closed method.
// Keep field loads in the caller, after argument evaluation. The ordinary
// expression emitter still applies source-width conversions, and the same
// package verifier checks the direct call as for a free function.
export function callFieldMethod(fn, node, plan, args, read) {
	const { sharedMethod, decl } = plan, { compiler } = fn;
	// Different concrete class groups can inherit the same implementation.
	// The source expression fixes first-read order, and fieldBody verified
	// the exact source kinds against each group's physical fields.
	const kernels = compiler.fieldKernels ??= new Map();
	let target = kernels.get(decl);
	if (!target) {
		target = compiler.makeFunction(`__fields_${decl.name.text}_${compiler.functions.length}`);
		const values = decl.parameters.map(parameter => target.register(parameter));
		const fields = new Map();
		for (const key of sharedMethod.keys()) fields.set(key, target.register(decl));
		compiler.callables.push({ fn: target.id, arity: values.length + fields.size });
		compiler.machine.parameterChecks(target,
			decl.parameters.map((parameter, i) => ({ parameter, register: values[i] })));
		target.expressionValues = new Map();
		for (const [expr, index] of plan.args) target.expressionValues.set(expr, values[index]);
		for (const [expr, field] of plan.reads) target.expressionValues.set(expr, fields.get(field.key));
		// A source if/else has the same field proof as a conditional
		// expression. Preserve both return locations in the native body.
		const jump = plan.branch && target.emit(OP.JUMP_FALSE, target.condition(plan.branch.condition));
		target.emit(OP.RETURN, target.expression(plan.result), 0, 0, plan.result);
		if (plan.branch) {
			target.patch(jump);
			const other = plan.branch.whenFalse;
			target.emit(OP.RETURN, target.expression(other), 0, 0, other);
		}
		target.finish();
		kernels.set(decl, target);
	}
	for (const [key, kind] of sharedMethod) args.push(read({ key, kind }));
	fn.calls.add(target.id);
	fn.callSites.push({ function: target.id, node });
	return fn.callValues(OP.CALL, target.id, args, node);
}

// A factory returning a literal can transfer scalar values directly into
// the caller's slots. Account for every actual argument (including unused
// ones) in source order; field order and duplicate reads are independent.
function factorySlots(c, call, literal, fields) {
	const decl = literal.parent.parent.parent;
	if (!ts.isFunctionDeclaration(decl) || call.typeArguments || decl.parameters.length > 4 ||
		call.arguments.length !== decl.parameters.length || call.arguments.some(ts.isSpreadElement) ||
		decl.parameters.some(p => !ts.isIdentifier(p.name) || p.name.text === 'this' ||
			p.initializer || p.dotDotDotToken || p.questionToken || p.modifiers?.length)) return;
	const sources = [];
	for (const [i, prop] of literal.properties.entries()) {
		const tag = fields[i][1];
		const value = ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer;
		if (ts.isNumericLiteral(value) || value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword) {
			sources.push({ value, tag });
			continue;
		}
		if (!ts.isIdentifier(value) || machineFieldKind(c, value, false) !== tag) return;
		const symbol = c.resolveSymbol(value);
		const index = decl.parameters.findIndex(p => c.resolveSymbol(p.name) === symbol);
		if (!symbol || index < 0 || machineFieldKind(c, call.arguments[index]) !== tag) return;
		sources.push({ index, tag, value });
	}
	return sources;
}

// Each fresh construction has independent storage, even with the same
// producer. Partition aliases first. localMachineRecord accounts for every
// use again, so an unresolved alias or identity use keeps that owner live.
export function promoteMachineGroup(c, roots, shape, bindings, sites, uses, projected, factory) {
	const groups = new Map();
	for (const root of roots) {
		let node = root.initializer;
		while (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
		const sources = factory && factorySlots(c, node, factory, shape);
		if (factory && !sources) continue;
		groups.set(c.resolveSymbol(root.name), { node, sources, bindings: [root], sites: new Map(), projected: [] });
	}
	for (const alias of bindings) {
		if (!ts.isVariableDeclaration(alias) || !ts.isIdentifier(alias.initializer)) continue;
		const group = groups.get(c.resolveSymbol(alias.initializer));
		if (!group) continue;
		groups.set(c.resolveSymbol(alias.name), group);
		group.bindings.push(alias);
	}
	for (const [access, field] of sites) {
		if (ts.isIdentifier(access.expression)) groups.get(c.resolveSymbol(access.expression))?.sites.set(access, field);
	}
	for (const [call, plan] of projected) {
		const receiver = plan.receiver ?? call.arguments[0];
		groups.get(c.resolveSymbol(receiver))?.projected.push([call, plan]);
	}
	const results = [];
	for (const group of new Set(groups.values())) {
		const local = localMachineRecord(c, group.node, shape, group.bindings, group.sites, uses, group.projected);
		if (local) results.push([group.bindings[0], { ...local, sources: group.sources }]);
	}
	return results;
}

// Multiple literal initializers can feed the same private helper. Group
// those concrete inputs before checking *every* incoming edge, including
// aliases. A shared interface declaration alone establishes no connection.
export function machineRecordGroups(c, roots, uses) {
	const groups = new Map(), first = new Map(), parent = new Map();
	function root(decl) {
		let leader = decl;
		while (parent.has(leader)) leader = parent.get(leader);
		if (leader !== decl) parent.set(decl, leader);
		return leader;
	}
	for (const [literal, [decl]] of roots) {
		if (!ts.isObjectLiteralExpression(literal)) continue;
		const aliases = new Set([decl]);
		for (const alias of aliases) for (const ref of uses.get(c.resolveSymbol(alias.name)) ?? []) {
			const call = ref.parent;
			if (ts.isVariableDeclaration(call) && call.initializer === ref && ts.isIdentifier(call.name) &&
				ts.isVariableDeclarationList(call.parent) && call.parent.flags & ts.NodeFlags.Const) {
				aliases.add(call);
				continue;
			}
			if (!ts.isCallExpression(call) || call.arguments[0] !== ref || !ts.isIdentifier(call.expression)) continue;
			const fn = c.graph.functionDeclaration(call.expression);
			if (!fn || !c.graph.functions.has(fn) || fn.modifiers?.length || !fn.parameters.length) continue;
			if (!first.has(fn)) first.set(fn, decl);
			else {
				const a = root(first.get(fn)), b = root(decl);
				if (a !== b) parent.set(b, a);
			}
		}
	}
	for (const group of roots.values()) {
		const leader = root(group[0]);
		if (!groups.has(leader)) groups.set(leader, []);
		for (const decl of group) groups.get(leader).push(decl);
	}
	return groups.values();
}
