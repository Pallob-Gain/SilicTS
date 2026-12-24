// SilicTS closed private call sites. Project license not selected.
import ts from 'typescript';

// A single callback, export, alias or indirect invocation opens the input
// set. Resolve shorthand properties as value references, just like calls.
// An async function has the same inputs. Its result is a Promise, so a user
// that follows results has to look for the await.
export function closedCalls(graph, symbolOf, inspect, select, allowDefaults = false) {
	const callers = new Map();
	for (const fn of graph.functions) {
		if (fn.name && ts.isSourceFile(fn.parent) && !fn.modifiers?.some(m => m.kind !== ts.SyntaxKind.AsyncKeyword) && !fn.asteriskToken &&
			fn.parameters.every(p => ts.isIdentifier(p.name) && p.name.text !== 'this' &&
				(allowDefaults || !p.initializer) && !p.questionToken && !p.dotDotDotToken) &&
			symbolOf(fn.name)?.declarations?.length === 1) callers.set(fn, []);
	}
	// Type flow also uses this scan before its reachability facts exist.
	function visit(node) {
		if (select) {
			node = select(node);
			if (!node) return;
		}
		if (ts.isIdentifier(node)) {
			const decl = symbolOf(node)?.valueDeclaration;
			if (decl && decl.name !== node) {
				const calls = callers.get(decl);
				if (calls) {
					const call = node.parent;
					if (!ts.isCallExpression(call) || call.expression !== node || ts.isOptionalChain(call) ||
						(call.arguments.length !== decl.parameters.length &&
							(!allowDefaults || call.arguments.length > decl.parameters.length ||
							decl.parameters.slice(call.arguments.length).some(p => !p.initializer))) ||
						call.arguments.some(ts.isSpreadElement))
						callers.delete(decl);
					else calls.push(call);
				}
				inspect?.(node, decl);
			}
		}
		ts.forEachChild(node, visit);
	}
	for (const file of graph.files) visit(file);
	return callers;
}
