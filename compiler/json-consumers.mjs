// SilicTS typed JSON private consumer analysis. Project license not selected.
import ts from 'typescript';
import { closedCalls } from './closed-calls.mjs';

const programs = new WeakMap();

// Index complete lexical scopes, including shorthand values, references
// before declarations and reads captured by nested functions.
export function jsonUses(compiler, scope) {
	const uses = new Map();
	function collect(node) {
		if (!ts.isIdentifier(node)) return ts.forEachChild(node, collect);
		if (node.text === 'arguments') uses.implicit = true;
		const binding = compiler.resolveSymbol(node);
		if (!binding?.valueDeclaration || binding.valueDeclaration.name === node) return;
		if (!uses.has(binding)) uses.set(binding, []);
		uses.get(binding).push(node);
	}
	collect(scope);
	return uses;
}

// Only return schema requests. No read site in another activation can
// authorize scalar replacement or a direct property read in that helper.
export function privateJsonPaths(compiler, argument, prefix, { read, outer, local, leaf, aliasable }) {
	if (!compiler.graph) return;
	const active = new Set(), paths = [];
	let remaining = 128;
	const owner = n => ts.findAncestor(n, part => ts.isFunctionLike(part) || ts.isClassLike(part));
	function privateCalls(fn) {
		if (!fn?.body || !ts.isFunctionDeclaration(fn) || !ts.isSourceFile(fn.parent) ||
			fn.typeParameters || compiler.asyncLanguage.namedValues.has(fn) || active.has(fn) || active.size >= 4 ||
			compiler.typedHeap?.signatures.has(fn)) return;
		if (!programs.has(compiler)) {
			const callers = closedCalls(compiler.graph, id => compiler.resolveSymbol(id));
			for (const [fn, calls] of callers) callers.set(fn, new Set(calls));
			programs.set(compiler, { callers, bindings: new Map() });
		}
		return programs.get(compiler).callers.get(fn);
	}
	function direct(fn, call) {
		return !call.typeArguments && compiler.graph.functionDeclaration(call.expression) === fn &&
			compiler.resolveSymbol(call.expression)?.valueDeclaration === fn &&
			!compiler.typedHeap?.fieldCalls.has(call) && !compiler.methodForwarders?.has(call);
	}
	function select(path) {
		if (!leaf(path)) return false;
		paths.push(path);
		return true;
	}
	// Only plain named bindings may split a read across declarations.
	// Initializers and rest can observe more than the named fields.
	function pattern(name, base, family, decl) {
		if (!ts.isObjectBindingPattern(name) || base.length >= 16 ||
			!name.elements.length || (remaining -= name.elements.length) < 0) return false;
		for (const item of name.elements) {
			const key = item.propertyName ?? item.name;
			if (item.dotDotDotToken || item.initializer ||
				!(ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return false;
			const path = [...base, { key: key.text }];
			if (ts.isIdentifier(item.name) && select(path)) continue;
			if (!aliasable(path)) return false;
			if (!ts.isIdentifier(item.name)) {
				if (!pattern(item.name, path, family, decl)) return false;
				continue;
			}
			const alias = local(compiler, decl, item);
			if (!alias || family.has(alias)) return false;
			family.set(alias, { path, decl });
		}
		return true;
	}
	function consume(value, base, current) {
		const access = read(value);
		let path = base, receiver = value;
		if (access) {
			if (!access.plain || base.length + access.path.length > 16) return false;
			path = base.concat(access.path.map(({ key }) => ({ key })));
			if (select(path)) return true;
			if (!aliasable(path)) return false;
			receiver = access.path.at(-1).access;
		}
		const expr = outer(receiver), next = expr.parent;
		if (!ts.isVariableDeclaration(next) || next.initializer !== expr) return argumentUse(expr, path);
		if (next.type || !(next.parent.flags & ts.NodeFlags.Const) ||
			!ts.isVariableStatement(next.parent.parent)) return false;
		const family = current ?? new Map();
		if (ts.isIdentifier(next.name)) {
			const alias = local(compiler, next);
			if (!alias || family.has(alias)) return false;
			family.set(alias, { path, decl: next });
		} else if (!pattern(next.name, path, family, next)) return false;
		return !!current || !family.size || follow(owner(next), family);
	}
	function follow(fn, family) {
		if (!fn?.body || !ts.isFunctionLike(fn) || !ts.isBlock(fn.body)) return false;
		const { bindings } = programs.get(compiler);
		if (!bindings.has(fn)) bindings.set(fn, jsonUses(compiler, fn.body));
		const uses = bindings.get(fn);
		if (uses.implicit) return false;
		for (const [symbol, { path, decl }] of family) {
			const refs = uses.get(symbol);
			if (!refs?.length || (remaining -= refs.length) < 0) return false;
			for (const id of refs) {
				if (id.pos < decl.end || owner(id) !== fn || !consume(id, path, family)) return false;
			}
		}
		return true;
	}
	function argumentUse(target, base) {
		const call = target.parent;
		if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
		const index = call.arguments.indexOf(target), fn = compiler.graph.functionDeclaration(call.expression);
		if (index < 0 || !privateCalls(fn)?.has(call) || !direct(fn, call)) return false;
		const param = fn.parameters[index], symbol = compiler.resolveSymbol(param.name);
		if (symbol?.valueDeclaration !== param || symbol.declarations?.length !== 1 ||
			compiler.asyncLanguage.captured.has(symbol)) return false;
		active.add(fn);
		const valid = follow(fn, new Map([[symbol, { path: base, decl: param }]]));
		active.delete(fn);
		return valid;
	}
	const target = outer(argument);
	if (ts.isReturnStatement(target.parent)) {
		// Every use of a private decoder's result must agree to a single
		// union of masks. Even one unproved call keeps the original result.
		const fn = owner(target), calls = privateCalls(fn);
		if (!calls?.size || (remaining -= calls.size) < 0) return;
		const suspends = fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
		active.add(fn);
		for (const call of calls) {
			// The call of an async decoder delivers its value to one await.
			const result = suspends ? outer(call).parent : call;
			if (!direct(fn, call) || owner(call) === fn || suspends && !ts.isAwaitExpression(result) ||
				!consume(result, prefix)) return;
		}
	} else if (!argumentUse(target, prefix)) return;
	if (paths.length) return paths;
}
