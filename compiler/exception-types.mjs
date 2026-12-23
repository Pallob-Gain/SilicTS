// SilicTS compile-time exception binding projection. Project license not selected.
import ts from 'typescript';

const bindings = new WeakMap();
const declarations = new WeakSet();
const statements = new WeakSet();
const files = new WeakSet();

export function projectedCatchBinding(clause) { return bindings.get(clause); }
export function isProjectedCatchBinding(node) { return declarations.has(node); }
export function isProjectedCatchStatement(node) { return statements.has(node); }

// Every name that a pattern or the statements of one block declare.
function boundNames(name, names = new Set()) {
	if (!name) return names;
	if (ts.isIdentifier(name)) names.add(name.text);
	else for (const item of name.elements) if (!ts.isOmittedExpression(item)) boundNames(item.name, names);
	return names;
}
function declaredNames(statements) {
	const names = new Set();
	for (const item of statements) {
		if (ts.isVariableStatement(item)) for (const decl of item.declarationList.declarations) boundNames(decl.name, names);
		else if (ts.isFunctionDeclaration(item) || ts.isClassDeclaration(item) || ts.isEnumDeclaration(item)) boundNames(item.name, names);
	}
	return names;
}

// TypeScript reserves catch annotations for any/unknown. A compiler-owned local
// gives the checker the concrete Error protocol without either type. The
// firmware compiler binds this symbol directly to its existing caught register;
// this declaration never emits an initializer, copy, constructor or helper.
export function projectExceptionTypes(source) {
	if (!source || source.isDeclarationFile || files.has(source)) return source;
	files.add(source);
	const visit = node => {
		ts.forEachChild(node, visit);
		if (!ts.isCatchClause(node)) return;
		const original = node.variableDeclaration;
		// Preserve explicit source annotations so ordinary diagnostics and the
		// soundness pass reject them. Source spelling cannot manufacture metadata.
		if (!original || original.type) return;
		// catch ({ message }) reads its pattern from a hidden binding.
		const pattern = ts.isIdentifier(original.name) ? undefined : original.name;
		let name = pattern ? '__silictsCaught' : original.name.text;
		if (pattern) while (source.identifiers.has(name)) name += '_';
		const readonly = () => [ts.factory.createModifier(ts.SyntaxKind.ReadonlyKeyword)];
		const type = ts.factory.createTypeLiteralNode(['name','message'].map(name =>
			ts.factory.createPropertySignature(readonly(), name, undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword))));
		const javascript=!!(source.flags & ts.NodeFlags.JavaScriptFile);
		const declaration = ts.factory.createVariableDeclaration(name,
			javascript?undefined:ts.factory.createToken(ts.SyntaxKind.ExclamationToken), javascript?undefined:type,
			javascript?ts.factory.createObjectLiteralExpression(['name','message'].map(name=>ts.factory.createPropertyAssignment(name,ts.factory.createStringLiteral('')))):undefined);
		const statement = ts.factory.createVariableStatement(undefined,
			ts.factory.createVariableDeclarationList([declaration], ts.NodeFlags.Let));
		if(javascript)statement.jsDoc=[ts.factory.createJSDocComment(undefined,[ts.factory.createJSDocTypeTag(undefined,ts.factory.createJSDocTypeExpression(type))])];
		const copies = pattern && ts.factory.createVariableStatement(undefined, ts.factory.createVariableDeclarationList(
			[ts.factory.createVariableDeclaration(pattern, undefined, undefined, ts.factory.createIdentifier(name))], ts.NodeFlags.Let));
		const locate = (child, parent) => {
			child.parent = parent;
			if (child === pattern) return;
			child.flags = child.flags & ~ts.NodeFlags.Synthesized | (source.flags & ts.NodeFlags.JavaScriptFile);
			ts.setTextRange(child, original);
			ts.forEachChild(child, nested => locate(nested, child));
		};
		locate(statement, node.block);
		if (copies) locate(copies, node.block);
		for(const doc of statement.jsDoc ?? [])locate(doc,statement);
		bindings.set(node, declaration); declarations.add(declaration); statements.add(statement);
		node.variableDeclaration = undefined;
		const { statements: body } = node.block, names = declaredNames(body);
		// A key or default of the pattern cannot see what the block declares.
		// Without a block of its own, a second declaration of a name stays an error.
		if (pattern && ![...boundNames(pattern)].some(name => names.has(name))) {
			const inner = ts.factory.createBlock(body, true);
			inner.parent = node.block;
			inner.flags = node.block.flags;
			ts.setTextRange(inner, node.block);
			for (const item of body) item.parent = inner;
			node.block.statements = ts.factory.createNodeArray([statement, copies, inner]);
		} else node.block.statements = ts.factory.createNodeArray([statement, ...copies ? [copies] : [], ...body]);
	};
	visit(source);
	return source;
}

export function installExceptionTypeProjection(host) {
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (...args) => projectExceptionTypes(getSourceFile(...args));
	return host;
}
