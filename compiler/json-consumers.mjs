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
	function visit(value, base) {
		const target = outer(value), call = target.parent;
		if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.typeArguments) return false;
		const index = call.arguments.indexOf(target), fn = compiler.graph.functionDeclaration(call.expression);
		if (index < 0 || !fn?.body || !ts.isFunctionDeclaration(fn) || !ts.isSourceFile(fn.parent) ||
			fn.typeParameters || compiler.asyncLanguage.namedValues.has(fn) || active.has(fn) || active.size >= 4 ||
			compiler.resolveSymbol(call.expression)?.valueDeclaration !== fn ||
			compiler.typedHeap?.signatures.has(fn) || compiler.typedHeap?.fieldCalls.has(call) ||
			compiler.methodForwarders?.has(call)) return false;
		if (!programs.has(compiler)) programs.set(compiler, {
			callers: closedCalls(compiler.graph, id => compiler.resolveSymbol(id)), bindings: new Map(),
		});
		const { callers, bindings } = programs.get(compiler);
		if (!callers.get(fn)?.includes(call)) return false;
		if (!bindings.has(fn)) bindings.set(fn, jsonUses(compiler, fn.body));
		const uses = bindings.get(fn), param = fn.parameters[index];
		const symbol = compiler.resolveSymbol(param.name);
		if (uses.implicit || symbol?.valueDeclaration !== param || symbol.declarations?.length !== 1 ||
			compiler.asyncLanguage.captured.has(symbol)) return false;
		active.add(fn);
		const family = new Map([[symbol, base]]);
		for (const [binding, start] of family) {
			const refs = uses.get(binding);
			if (!refs?.length || (remaining -= refs.length) < 0) return false;
			for (const id of refs) {
				if (id.pos < binding.valueDeclaration.end ||
					ts.findAncestor(id, n => ts.isFunctionLike(n) || ts.isClassLike(n)) !== fn) return false;
				const access = read(id);
				let path = start, receiver = id;
				if (access) {
					if (!access.plain || start.length + access.path.length > 16) return false;
					path = start.concat(access.path.map(({ key }) => ({ key })));
					if (leaf(path)) {
						paths.push(path);
						continue;
					}
					if (!aliasable(path)) return false;
					receiver = access.path.at(-1).access;
				}
				const expr = outer(receiver), next = expr.parent;
				if (ts.isVariableDeclaration(next) && !next.type && next.initializer === expr &&
					next.parent.flags & ts.NodeFlags.Const) {
					const alias = local(compiler, next);
					if (!alias || family.has(alias)) return false;
					family.set(alias, path);
				} else if (!visit(expr, path)) return false;
			}
		}
		active.delete(fn);
		return true;
	}
	if (visit(argument, prefix) && paths.length) return paths;
}
