// SilicTS default exports of values. Project license not selected.
import ts from 'typescript';

const F = ts.factory;

// export default App only gives another name to a constant, a function, a
// class or a type. For TypeScript that also holds for a variable or a field,
// although the module exports the value that they have there.
function isAlias(node, checker) {
	if (!ts.isEntityNameExpression(node)) return false;
	let symbol = checker.getSymbolAtLocation(node);
	if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
	return !symbol || !(symbol.flags & ts.SymbolFlags.Value) || !!(symbol.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Class | ts.SymbolFlags.Enum | ts.SymbolFlags.ValueModule)) ||
		!!(symbol.flags & ts.SymbolFlags.Variable) && !!symbol.valueDeclaration && (symbol.valueDeclaration.getSourceFile().isDeclarationFile || !!(ts.getCombinedNodeFlags(symbol.valueDeclaration) & ts.NodeFlags.Constant));
}

// const _default = value; export { _default as default };
function project(source, places) {
	let name = '_default';
	while (source.identifiers.has(name)) name += '$';
	const script = source.flags & ts.NodeFlags.JavaScriptFile;
	// The new nodes stand at the place of the statement, with its value
	// unchanged. TypeScript takes a name without any text for a missing one.
	const locate = (node, parent, value, range) => {
		node.parent = parent;
		if (node === value) return;
		node.flags = node.flags & ~ts.NodeFlags.Synthesized | script;
		ts.setTextRange(node, range);
		ts.forEachChild(node, child => locate(child, node, value, range));
	};
	source.statements = ts.setTextRange(F.createNodeArray(source.statements.flatMap(node => {
		if (!places.has(node.pos)) return [node];
		const { expression: value, jsDoc } = node, inner = ts.skipParentheses(value), empty = ts.isArrayLiteralExpression(inner) && !inner.elements.length;
		const stored = F.createVariableStatement(undefined, F.createVariableDeclarationList([F.createVariableDeclaration(name, undefined, empty && !script ? F.createArrayTypeNode(F.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword)) : undefined, value)], ts.NodeFlags.Const));
		const exported = F.createExportDeclaration(undefined, false, F.createNamedExports([F.createExportSpecifier(false, name, 'default')]));
		locate(stored, source, value, node);
		locate(exported, source, undefined, node);
		if (jsDoc) {
			stored.jsDoc = jsDoc;
			for (const doc of jsDoc) doc.parent = stored;
		}
		return [stored, exported];
	})), source.statements);
	return source;
}

/** The program with a constant for every value that is a default export, and the host for the programs after it. */
export function defaultExports(program, options, host) {
	const places = new Map();
	for (const file of program.getSourceFiles()) if (!file.isDeclarationFile) for (const node of file.statements)
		if (ts.isExportAssignment(node) && !node.isExportEquals && !isAlias(node.expression, program.getTypeChecker())) places.set(file.fileName, new Set([node.pos]));
	if (!places.size) return { program, host };
	const next = { ...host, getSourceFile: (name, ...rest) => {
		const source = host.getSourceFile(name, ...rest);
		return places.has(name) ? project(source, places.get(name)) : source;
	} };
	return { program: ts.createProgram(program.getRootFileNames(), options, { ...next,
		getSourceFile: (name, ...rest) => places.has(name) ? next.getSourceFile(name, ...rest) : program.getSourceFile(name) ?? next.getSourceFile(name, ...rest),
	}, program), host: next };
}
