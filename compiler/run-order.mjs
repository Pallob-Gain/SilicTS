// SilicTS order of declarations and their readers. Project license not selected.
import ts from 'typescript';

const K = ts.SyntaxKind;
const isFunction = node => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const isStatic = node => !!node.modifiers?.some(item => item.kind === K.StaticKeyword);
const isErased = node => ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
	ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isHeritageClause(node) && node.token === K.ImplementsKeyword;

const usesThis = node => node.kind === K.ThisKeyword || node.kind === K.SuperKeyword || !!ts.forEachChild(node, usesThis);

/** The parts of a class that run where the class stands. All others wait for a use of the class. */
function definition(node) {
	return [...node.modifiers ?? [], ...node.heritageClauses ?? [], ...node.members.flatMap(member => [
		...(ts.getDecorators(member) ?? []), ...(member.name && ts.isComputedPropertyName(member.name) ? [member.name] : []),
		...(ts.isClassStaticBlockDeclaration(member) ? [member.body] : ts.isPropertyDeclaration(member) && isStatic(member) && member.initializer ? [member.initializer] : [])])];
}

/**
 * Answers whether a statement has always run before the code at another place.
 * A function, a method or a constant arrow function runs only after another
 * piece of code has named it. So the code in front of the statement tells
 * which of them can run too early.
 */
export class RunOrder {
	#checker; #first = new Map();
	constructor(checker) { this.#checker = checker; }

	isEarlier(statement, place) {
		// Modules run in the order of their imports, and no two import each other.
		if (statement.getSourceFile() !== place.getSourceFile()) return true;
		const scope = statement.parent;
		if (!ts.isSourceFile(scope) && !ts.isBlock(scope)) return false;
		let part = place;
		while (part && part.parent !== scope) part = part.parent;
		if (!part) return false;
		if (part.pos > statement.pos && !ts.isFunctionDeclaration(part)) return true;
		const waiting = part !== statement && this.#waiting(part, place);
		if (!waiting) return false;
		const first = this.#reached(scope).get(waiting);
		return !first || first.pos > statement.pos;
	}
	// The declaration that somebody has to name before the code at this place runs.
	#waiting(part, place) {
		const isInside = node => !!ts.findAncestor(place, parent => parent === node);
		if (ts.isFunctionDeclaration(part)) return part;
		if (ts.isClassDeclaration(part)) return definition(part).some(isInside) ? undefined : part;
		return ts.isVariableStatement(part) && part.declarationList.declarations.find(item => this.#isArrow(item) && isInside(ts.skipParentheses(item.initializer)));
	}
	#isArrow(node) {
		return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && !!node.initializer && isFunction(ts.skipParentheses(node.initializer));
	}
	// The first statement that can run each waiting declaration.
	#reached(scope) {
		if (this.#first.has(scope)) return this.#first.get(scope);
		const found = new Map(), file = scope.getSourceFile();
		let statement;
		const visit = node => {
			if (isErased(node) || ts.isFunctionDeclaration(node)) return;
			if (ts.isIdentifier(node)) return reach(node);
			if (ts.isClassDeclaration(node)) {
				const parts = definition(node);
				// `this`, `super` and a decorator can use the class as well.
				if (parts.some(part => ts.isDecorator(part) || usesThis(part))) run(node);
				return parts.forEach(visit);
			}
			if (this.#isArrow(node)) return;
			ts.forEachChild(node, visit);
		};
		const run = node => {
			if (found.has(node)) return;
			found.set(node, statement);
			ts.forEachChild(node, visit);
		};
		const reach = name => {
			let symbol = ts.isShorthandPropertyAssignment(name.parent) ? this.#checker.getShorthandAssignmentValueSymbol(name.parent) : this.#checker.getSymbolAtLocation(name);
			if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.#checker.getAliasedSymbol(symbol);
			for (const node of symbol?.declarations ?? [])
				if (node.getSourceFile() === file && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || this.#isArrow(node))) run(node);
		};
		this.#first.set(scope, found);
		for (statement of scope.statements) visit(statement);
		return found;
	}
}
