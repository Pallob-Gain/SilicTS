// SilicTS mount-local record lifetime proofs. Project license not selected.
import ts from 'typescript';

const K = ts.SyntaxKind;
const owner = node => ts.findAncestor(node.parent, parent => ts.isFunctionLike(parent) || ts.isClassLike(parent));

// A single private call can contribute the literal that actually escapes.
// Keep the function call, arguments, effects, exception edges and all its
// locals. A return type alone cannot exclude a getter or a different owner.
export function moduleFactoryLiteral(compiler, root, call, uses, inner) {
	if (!(root.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(root.parent.parent) ||
		!ts.isSourceFile(root.parent.parent.parent) || !ts.isIdentifier(call.expression) ||
		call.questionDotToken || call.typeArguments || call.arguments.some(ts.isSpreadElement)) return;
	const fn = compiler.graph.functionDeclaration(call.expression);
	if (!fn?.body || !fn.name || fn.parent !== root.getSourceFile() || !compiler.graph.functions.has(fn) ||
		fn.modifiers?.length || fn.asteriskToken || fn.typeParameters || compiler.asyncLanguage.namedValues.has(fn)) return;
	const symbol = compiler.resolveSymbol(fn.name), refs = uses.get(symbol);
	if (symbol?.declarations?.length !== 1 || refs?.length !== 1 || refs[0] !== call.expression) return;
	const expr = onlyReturn(fn);
	const value = expr && inner(expr);
	if (value && ts.isObjectLiteralExpression(value) && value.properties.length <= 64) return value;
}
function onlyReturn(fn) {
	const last = fn.body.statements.at(-1);
	if (!last || !ts.isReturnStatement(last) || !last.expression) return;
	function alternate(node) {
		if (node === last || ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
		return ts.isReturnStatement(node) || ts.forEachChild(node, alternate);
	}
	if (!alternate(fn.body)) return last.expression;
}

// Capture a reference, never a pointer into the startup frame. The ordinary
// closure / continuation then owns its reference across every suspension or
// callback. This is safe only when even the earliest closure creation occurs
// after initialization. A private function can be hoisted, so follow *every*
// use of its binding back to startup, including uses as values.
export function moduleConsumers(compiler, root, reads, uses, chainRead, importers = false) {
	const source = root.getSourceFile(), consumers = new Set(), direct = new Set();
	let startup = false;
	function reachedAfterInit(node) {
		if (node.getSourceFile() !== source) return false;
		for (let scope = owner(node); scope; scope = owner(scope)) {
			if (ts.isArrowFunction(scope) || ts.isFunctionExpression(scope)) {
				// Static resource callbacks have no lexical capture window.
				const call = scope.parent;
				if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) &&
					compiler.sdk.callbacks.has(compiler.checker.getSymbolAtLocation(call.expression.name))) return false;
				node = scope;
				continue;
			}
			// Class environments and nested hoisted declarations can create
			// cells before the first textual use. Preserve that environment.
			if (!ts.isFunctionDeclaration(scope) || scope.parent !== source || !scope.name || !scope.body ||
				scope.modifiers?.some(m => m.kind !== K.AsyncKeyword && !(importers && m.kind === K.ExportKeyword)) ||
				scope.typeParameters ||
				!compiler.graph.functions.has(scope) || scope.parameters.some(p =>
					!ts.isIdentifier(p.name) || p.name.text === 'this' || p.initializer || p.questionToken || p.dotDotDotToken))
				return false;
			consumers.add(scope);
			return true;
		}
		if (node.pos < root.end) return false;
		startup = true;
		return true;
	}
	for (const read of reads) if (!reachedAfterInit(read)) return;
	for (const fn of consumers) {
		const symbol = compiler.resolveSymbol(fn.name), refs = uses.get(symbol);
		if (symbol?.declarations?.length !== 1 || !refs?.length) return;
		let onlyCalls = !compiler.asyncLanguage.namedValues.has(fn);
		for (const id of refs) {
			// SourceGraph rejects cycles and emits every dependency before
			// its importers. A consumer used by a later file is initialized
			// there even if called during that file's startup. Keep the
			// exported callable ABI and still prove every same-file use.
			if (importers && id.getSourceFile() !== source &&
				fn.modifiers?.some(m => m.kind === K.ExportKeyword) &&
				compiler.graph.files.indexOf(id.getSourceFile()) > compiler.graph.files.indexOf(source)) {
				onlyCalls = false;
				if (!ts.isImportSpecifier(id.parent)) startup = true;
				continue;
			}
			if (!reachedAfterInit(id)) return;
			const call = id.parent;
			if (!ts.isCallExpression(call) || call.expression !== id || chainRead(call) ||
				call.arguments.some(ts.isSpreadElement) || compiler.graph.functionDeclaration(id) !== fn) onlyCalls = false;
		}
		// An escaping function must keep its closure arity and identity.
		if (onlyCalls) direct.add(fn);
	}
	if (startup) return direct;
}

// Prove every alias independently. An alias captured by a later arrow
// needs a rooted reference in that arrow, but no second heap cell.
export function moduleOwner(compiler, root, pending, sites, uses, { inner, outer, chainRead, importers, carried }) {
	const symbol = compiler.resolveSymbol(root.name);
	const reads = [...(uses.get(symbol) ?? [])], aliases = new Map(), copied = [];
	for (const alias of pending.slice(1)) {
		const fn = owner(alias), local = compiler.resolveSymbol(alias.name), refs = uses.get(local);
		const init = inner(alias.initializer);
		if (!ts.isVariableStatement(alias.parent.parent) || !ts.isIdentifier(init) || !refs?.length) return;
		const from = compiler.resolveSymbol(init);
		if (from !== symbol && (!aliases.has(from) || aliases.get(from) && aliases.get(from) !== fn)) return;
		const captured = compiler.asyncLanguage.captured.has(local);
		if ((captured || !fn) && !(alias.parent.flags & ts.NodeFlags.Const)) return;
		// A top-level alias has its own initialization point. Even if the
		// original was already live, a function could observe the alias TDZ.
		if (!fn) {
			if (!ts.isSourceFile(alias.parent.parent.parent) ||
				!moduleConsumers(compiler, alias, refs, uses, chainRead, importers)) return;
			aliases.set(local, undefined);
			if (captured) copied.push(local);
			for (const read of refs) reads.push(read);
			continue;
		}
		// A later switch clause can skip an earlier declaration even though
		// its reads are textually later. Keep the original lexical cell there.
		if (!ts.isBlock(alias.parent.parent.parent)) return;
		for (const read of refs) {
			if (ts.isAssignmentTarget(outer(read))) {
				// A carried alias snapshots the seed once. Only a proven
				// fresh replacement can subsequently write that local.
				if (carried?.get(alias)?.replacements?.has(outer(read).parent)) continue;
				return;
			}
			let point = read;
			for (let scope = owner(read); scope !== fn; scope = owner(scope)) {
				if (!scope || !(ts.isArrowFunction(scope) || ts.isFunctionExpression(scope))) return;
				point = scope;
			}
			if (point.pos < alias.end) return;
			reads.push(read);
		}
		aliases.set(local, fn);
		if (captured) copied.push(local);
	}
	if (reads.length !== sites.length + pending.length - 1 ||
		!sites.every(([site]) => ts.isIdentifier(site.expression))) return;
	const direct = moduleConsumers(compiler, root, reads, uses, chainRead, importers);
	if (direct) return { direct, copied };
}

/** Names a module function alike in every compilation of the same sources. */
export const helperKey = declaration => declaration.getSourceFile().fileName + ':' + declaration.pos;

// Grouped class proofs may cover several independent allocations. Publishing
// capture and startup plans therefore requires a separate proof per owner.
// The direct call prefix carries the same rooted reference as a closure.
export function machineModuleOwners(compiler, uses, copiedCaptures, { inner, outer, chainRead, closed, sealed }) {
	const moduleFields = new Map(), moduleAliases = new Map(), moduleReceivers = new Map(), literalOwners = [];
	const views = new Map();
	const moduleRoot = decl => (decl.parent.flags & ts.NodeFlags.Const) &&
		ts.isVariableStatement(decl.parent.parent) && ts.isSourceFile(decl.parent.parent.parent);
	const symbol = decl => compiler.resolveSymbol(decl.name);
	function share(key, direct) {
		copiedCaptures.add(key);
		for (const fn of direct) {
			if (!moduleReceivers.has(fn)) moduleReceivers.set(fn, new Set());
			moduleReceivers.get(fn).add(key);
		}
	}
	function component(root, group, queue, sites) {
		const key = symbol(root), pending = [root], aliases = new Set([key]);
		for (const decl of queue) {
			if (group.includes(decl)) continue;
			const init = inner(decl.initializer);
			if (ts.isIdentifier(init) && aliases.has(compiler.resolveSymbol(init))) {
				aliases.add(symbol(decl));
				pending.push(decl);
			}
		}
		const reads = [...sites].filter(([access]) => ts.isIdentifier(access.expression) &&
			aliases.has(compiler.resolveSymbol(access.expression)));
		return { key, pending, aliases, reads };
	}
	function stableRoot(root, group, queue, sites, carried) {
		if (!moduleRoot(root) || !compiler.asyncLanguage.captured.has(symbol(root))) return;
		const { key, pending, reads } = component(root, group, queue, sites);
		const lifetime = moduleOwner(compiler, root, pending, reads, uses, { inner, outer, chainRead, carried });
		if (lifetime) share(key, lifetime.direct);
	}
	function plan(group, queue, sites, shape, factory) {
		for (const root of group) {
			if (!moduleRoot(root)) continue;
			const { key, pending, aliases, reads } = component(root, group, queue, sites);
			if (!reads.length) continue;
			const lifetime = moduleOwner(compiler, root, pending, reads, uses, { inner, outer, chainRead, importers: !!factory });
			if (!lifetime) continue;
			const node = factory ?? inner(root.initializer);
			if (ts.isNewExpression(node)) {
				closed.add(node);
				if (shape.every(([, kind]) => kind !== 13)) sealed.add(node);
			}
			const writes = reads.some(([access]) => ts.isAssignmentTarget(outer(access)));
			if (!writes && !factory && ts.isObjectLiteralExpression(node) &&
				pending.every(decl => decl.parent.flags & ts.NodeFlags.Const))
				literalOwners.push({ node, pending, reads });
			if ([...aliases].some(id => compiler.asyncLanguage.captured.has(id))) {
				if (factory && pending.length === 1)
					stableModuleViews(compiler, root, node, reads, outer, views);
				share(key, lifetime.direct);
				for (const alias of pending.slice(1)) moduleAliases.set(alias, compiler.resolveSymbol(inner(alias.initializer)));
				for (const id of lifetime.copied) {
					if (moduleRoot(id.valueDeclaration)) share(id, lifetime.direct);
					else copiedCaptures.add(id);
				}
			} else if (!factory && writes && shape.length <= 8 && pending.length === 1 &&
				reads.every(([access]) => !ts.findAncestor(access, n => ts.isFunctionLike(n) ||
					ts.isClassLike(n) || ts.isTryStatement(n)))) {
				moduleFields.set(root, { node, keys: shape.map(([name]) => name), sites: reads });
			}
		}
	}
	// A private helper called directly at every reference can receive its
	// captures as hidden parameters. Each call site would otherwise create a
	// closure over the same handles just to invoke it once. Value references
	// must keep the original closure arity, identity and invocation convention.
	const directCalls = new Set();
	for (const [symbol, refs] of uses) {
		const fn = symbol.valueDeclaration;
		if (!fn || !ts.isFunctionDeclaration(fn) || !ts.isSourceFile(fn.parent) || !fn.body ||
			!fn.name || fn.asteriskToken || fn.typeParameters || symbol.declarations?.length !== 1 ||
			fn.modifiers?.some(modifier => modifier.kind !== K.AsyncKeyword) ||
			compiler.asyncLanguage.namedValues.has(fn) || compiler.closedHelpers.has(helperKey(fn)) ||
			fn.parent.statements.some(item => ts.isExportDeclaration(item) || ts.isExportAssignment(item)) ||
			fn.parameters.some(p => !ts.isIdentifier(p.name) || p.name.text === 'this' || p.dotDotDotToken)) continue;
		// The call supplies undefined or the constant default for each
		// omitted argument, as for a helper without captures.
		if (refs.length && refs.every(id => {
			const call = id.parent;
			return id.getSourceFile() === fn.parent && ts.isCallExpression(call) && call.expression === id &&
				!chainRead(call) && !call.typeArguments && call.arguments.length <= fn.parameters.length &&
				fn.parameters.slice(call.arguments.length).every(p => p.initializer || p.questionToken) &&
				!call.arguments.some(ts.isSpreadElement) && compiler.graph.functionDeclaration(id) === fn;
		})) directCalls.add(fn);
	}
	return { stableRoot, plan, share, bindings: { moduleFields, moduleAliases, moduleReceivers, literalOwners, moduleViews: views, directCalls } };
}

// Fixed-width arithmetic emits an exact primitive or throws. Follow only
// the same receiver's fields, numeric literals and const aliases. In particular
// a direct indexed read can return null even with a native numeric annotation.
// A successful proof is conditional on every field it reads remaining exact.
export function fixedFieldSources(compiler, target, kind, symbol, fields) {
	const node = target.parent, primitive = compiler.primitiveLanguage;
	if (kind > 10 || !ts.isBinaryExpression(node) || node.left !== target || ts.isAssignmentTarget(node) ||
		node.operatorToken.kind !== K.EqualsToken || primitive.kind(target) !== kind ||
		primitive.kind(node.right) !== kind) return;
	const seen = new Set(), sources = new Set();
	function operand(expr, depth = 0) {
		if (depth > 16) return false;
		if (ts.isParenthesizedExpression(expr)) return operand(expr.expression, depth + 1);
		if (ts.isNumericLiteral(expr)) return true;
		if (ts.isPropertyAccessExpression(expr)) {
			if (expr.questionDotToken || !ts.isIdentifier(expr.expression) ||
				compiler.resolveSymbol(expr.expression) !== symbol || fields.get(expr.name.text) !== kind ||
				primitive.kind(expr) !== kind) return false;
			sources.add(expr.name.text);
			return true;
		}
		if (ts.isIdentifier(expr)) {
			const decl = compiler.resolveSymbol(expr)?.valueDeclaration;
			if (!decl || seen.has(decl) || !ts.isVariableDeclaration(decl) ||
				!(decl.parent.flags & ts.NodeFlags.Const) || !decl.initializer) return false;
			seen.add(decl);
			return operand(decl.initializer, depth + 1);
		}
		return ts.isBinaryExpression(expr) && [K.PlusToken, K.MinusToken, K.AsteriskToken,
			K.SlashToken, K.PercentToken].includes(expr.operatorToken.kind) &&
			operand(expr.left, depth + 1) && operand(expr.right, depth + 1);
	}
	if (operand(node.right)) return sources;
}

// Keep the extra input slots in hot calls limited to small, proven views.
// Each slot holds a rooted ByteView reference with the same backing store.
// Resolve a size from trusted constructors, never from a type annotation.
function smallView(compiler, node, depth = 0) {
	if (!node || depth > 12) return;
	const next = expr => smallView(compiler, expr, depth + 1);
	if (ts.isIdentifier(node)) {
		const decl = compiler.resolveSymbol(node)?.valueDeclaration;
		if (decl && ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const)
			return next(decl.initializer);
	} else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
		const fn = compiler.graph.functionDeclaration(node.expression);
		if (fn?.body && !fn.modifiers?.length && !fn.asteriskToken) return next(onlyReturn(fn));
	} else if (ts.isNewExpression(node) && node.arguments?.length === 1) {
		const kind = compiler.bufferLanguage.constructorKind(node.expression);
		if (!(kind <= 8 || kind === 12)) return;
		const arg = node.arguments[0];
		if (ts.isPropertyAccessExpression(arg) && arg.name.text === 'buffer') {
			const base = next(arg.expression);
			if (base) return { bytes: base.bytes, count: base.bytes };
			return;
		}
		const count = ts.isNumericLiteral(arg) ? Number(arg.text) :
			ts.isArrayLiteralExpression(arg) ? (arg.elements.some(ts.isSpreadElement) ? undefined : arg.elements.length) :
			next(arg)?.count;
		// Even the widest element fits within a 2 KiB alias.
		if (Number.isInteger(count) && count <= 256) return { count, bytes: count * 8 };
	}
}

// A private const binding can pass the view itself through the ordinary
// argument window. The element storage stays live and shared. A closure
// created before initialization must instead see the later cell update.
export function shareConstViews(compiler, roots, uses, chainRead, outer, shareOwner) {
	for (const root of roots) {
		const statement = root.parent.parent;
		if (!(root.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(statement) ||
			!ts.isSourceFile(statement.parent) || statement.modifiers?.length ||
			!ts.isNewExpression(root.initializer)) continue;
		const symbol = compiler.resolveSymbol(root.name), reads = uses.get(symbol);
		if (!compiler.asyncLanguage.captured.has(symbol) || symbol.declarations?.length !== 1 ||
			!reads?.length || !smallView(compiler, root.initializer) ||
			reads.some(id => ts.isAssignmentTarget(outer(id)))) continue;
		const direct = moduleConsumers(compiler, root, reads, uses, chainRead);
		if (direct?.size) shareOwner(symbol, direct);
	}
}

// An immutable binding to a mutable typed array may be copied. Mutations of
// the elements remain visible everywhere. Never snapshot a replaceable view.
export function stableModuleViews(compiler, root, literal, sites, outer, views) {
	const writes = new Set(sites.filter(([site]) => ts.isAssignmentTarget(outer(site))).map(([, f]) => f.key));
	const symbol = compiler.resolveSymbol(root.name);
	for (const field of literal.properties) {
		const key = field.name.text;
		if (writes.has(key) || !smallView(compiler, field.initializer ?? field.name)) continue;
		let slot;
		for (const [site, f] of sites) {
			if (f.key !== key || !ts.isPropertyAccessExpression(site)) continue;
			// Carry the actual access so emission can consult the final
			// verified field table after any subsequent alias analysis.
			slot ??= { symbol, key, site };
			views.set(site, slot);
		}
	}
}

// Lift immutable reads out of loops and forward them across repeated
// direct calls with one lexical caller. Stop at the outer activation,
// never in a process global. Leave cold calls and escaping closures alone.
export function planModuleViews(compiler, heap, uses, views) {
	if (!views.size) return;
	const plans = new Map();
	const plan = fn => {
		if (!plans.has(fn)) plans.set(fn, { inputs: new Set(), cache: new Set() });
		return plans.get(fn);
	};
	function loop(node, scope) {
		for (let n = node.parent; n !== scope; n = n.parent)
			if (ts.isIterationStatement(n, false)) return true;
		return false;
	}
	const simple = fn => fn && ts.isFunctionDeclaration(fn) && ts.isSourceFile(fn.parent) &&
		!fn.asteriskToken && fn.parameters.every(p => ts.isIdentifier(p.name) && !p.initializer);
	const repeated = new Map(), requested = new Map();
	for (const [site, slot] of views) {
		const fn = owner(site);
		if (!requested.has(fn)) requested.set(fn, new Set());
		requested.get(fn).add(slot);
	}
	for (const [fn, receivers] of heap.moduleReceivers) {
		if (!simple(fn) || fn.modifiers?.length || heap.signatures.has(fn) ||
			fn.parameters.length + receivers.size + (requested.get(fn)?.size ?? 0) > 32) continue;
		const refs = uses.get(compiler.resolveSymbol(fn.name)), caller = refs?.length && owner(refs[0]);
		if (!simple(caller) || caller === fn || caller.parent !== fn.parent ||
			refs.some(id => owner(id) !== caller || !ts.isCallExpression(id.parent) ||
				id.parent.arguments.length !== fn.parameters.length)) continue;
		if (refs.length > 1 || loop(refs[0], caller)) repeated.set(fn, caller);
	}
	for (const [site, slot] of views) {
		let fn = owner(site);
		if (!simple(fn) || !(repeated.has(fn) || loop(site, fn))) continue;
		const seen = new Set();
		for (;;) {
			if (seen.has(fn)) break;
			seen.add(fn);
			const { inputs, cache } = plan(fn);
			if (cache.has(slot) || inputs.has(slot) || cache.size + inputs.size >= 8) break;
			if (!repeated.has(fn) || !heap.moduleReceivers.get(fn).has(slot.symbol) ||
				fn.parameters.length + heap.moduleReceivers.get(fn).size + inputs.size >= 32) {
				cache.add(slot);
				break;
			}
			inputs.add(slot);
			fn = repeated.get(fn);
		}
	}
	heap.moduleViewPlans = plans;
	heap.moduleViews = views;
}
