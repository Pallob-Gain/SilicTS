// SilicTS mount-local record lifetime proofs. Project license not selected.
import ts from 'typescript';

const K = ts.SyntaxKind;
const owner = node => ts.findAncestor(node.parent, parent => ts.isFunctionLike(parent) || ts.isClassLike(parent));

// Capture a reference, never a pointer into the startup frame. The ordinary
// closure / continuation then owns its reference across every suspension or
// callback. This is safe only when even the earliest closure creation occurs
// after initialization. A private function can be hoisted, so follow *every*
// use of its binding back to startup, including uses as values.
export function moduleConsumers(compiler, root, reads, uses, chainRead) {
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
				scope.modifiers?.some(m => m.kind !== K.AsyncKeyword) || scope.typeParameters ||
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
export function moduleOwner(compiler, root, pending, sites, uses, { inner, outer, chainRead }) {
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
				!moduleConsumers(compiler, alias, refs, uses, chainRead)) return;
			aliases.set(local, undefined);
			if (captured) copied.push(local);
			for (const read of refs) reads.push(read);
			continue;
		}
		// A later switch clause can skip an earlier declaration even though
		// its reads are textually later. Keep the original lexical cell there.
		if (!ts.isBlock(alias.parent.parent.parent)) return;
		for (const read of refs) {
			if (ts.isAssignmentTarget(outer(read))) return;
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
	const direct = moduleConsumers(compiler, root, reads, uses, chainRead);
	if (direct) return { direct, copied };
}
