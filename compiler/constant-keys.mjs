// SilicTS keys with a constant text. Project license not selected.
import ts from 'typescript';

const F = ts.factory, K = ts.SyntaxKind;
// A computed key never means the prototype or the constructor. The written names do.
const special = new Set(['', '__proto__', 'constructor', 'prototype']);
const isName = text => /^[A-Za-z_$][\w$]*$/.test(text);
const placeOf = node => `${node.pos}:${node.end}`;

// Runs no code of the program, so nothing can call a function below it.
function isInert(node, checker) {
	const quiet = part => isInert(part, checker);
	if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
		ts.isFunctionLike(node) || ts.isEmptyStatement(node) || ts.isTypeNode(node)) return true;
	if (ts.isClassDeclaration(node)) return !ts.getDecorators(node)?.length && !node.heritageClauses && node.members.every(member =>
		!ts.getDecorators(member)?.length && !ts.isClassStaticBlockDeclaration(member) && !(member.name && ts.isComputedPropertyName(member.name)) &&
		!(ts.isPropertyDeclaration(member) && member.initializer && member.modifiers?.some(item => item.kind === K.StaticKeyword)));
	if (ts.isPropertyAccessExpression(node)) return !!(checker.getSymbolAtLocation(node)?.flags & ts.SymbolFlags.EnumMember);
	return (ts.isVariableStatement(node) || ts.isVariableDeclarationList(node) || ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) ||
		ts.isEnumDeclaration(node) || ts.isEnumMember(node) || ts.isIdentifier(node) || ts.isLiteralExpression(node) || ts.isToken(node) ||
		ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) || ts.isPropertyAssignment(node) || ts.isBinaryExpression(node) && node.operatorToken.kind !== K.InstanceOfKeyword ||
		ts.isPrefixUnaryExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) &&
		!ts.forEachChild(node, part => !quiet(part));
}

class Keys {
	#checker; #first = new Map();
	constructor(program) { this.#checker = program.getTypeChecker(); }

	// Whether a declaration has always run before this place. Only a function
	// declaration can run before the code in front of it.
	#isEarlier(declaration, place) {
		if (declaration.getSourceFile() !== place.getSourceFile()) return true;
		const statement = declaration.parent.parent, scope = statement.parent;
		if (!ts.isVariableStatement(statement) || declaration.end > place.pos || !(ts.isSourceFile(scope) || ts.isBlock(scope))) return false;
		for (let node = place; node !== scope; node = node.parent) if (ts.isFunctionDeclaration(node)) return this.#isFirst(statement, scope);
		return true;
	}
	#isFirst(statement, scope) {
		if (!this.#first.has(statement))
			this.#first.set(statement, scope.statements.slice(0, scope.statements.indexOf(statement) + 1).every(item => isInert(item, this.#checker)));
		return this.#first.get(statement);
	}
	#symbol(node) {
		const symbol = this.#checker.getSymbolAtLocation(node);
		return symbol && symbol.flags & ts.SymbolFlags.Alias ? this.#checker.getAliasedSymbol(symbol) : symbol;
	}
	// Reads an enum or a module, never a value that a variable holds.
	#isOwner(node) {
		return (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) && !node.questionDotToken && this.#isOwner(node.expression)) &&
			!!(this.#symbol(node)?.flags & (ts.SymbolFlags.Enum | ts.SymbolFlags.Module));
	}
	#value(node, place, depth = 0) {
		node = ts.skipOuterExpressions(node);
		if (ts.isStringLiteralLike(node)) return node.text;
		if (depth > 8 || !(ts.isIdentifier(node) || (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) &&
			!node.questionDotToken && this.#isOwner(node.expression))) return;
		const declaration = this.#symbol(node)?.valueDeclaration;
		if (!declaration) return;
		if (ts.isEnumMember(declaration)) {
			const list = declaration.parent, isAmbient = list.getSourceFile().isDeclarationFile || !!(ts.getCombinedModifierFlags(list) & ts.ModifierFlags.Ambient);
			// A read in front of the enum is an error, except in a function.
			if (isAmbient || list.getSourceFile() === place.getSourceFile() && list.pos > place.pos && !ts.findAncestor(place, ts.isFunctionLike)) return;
			return this.#checker.getConstantValue(declaration);
		}
		if (ts.isVariableDeclaration(declaration) && declaration.initializer && ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const &&
			ts.isVariableDeclarationList(declaration.parent) && this.#isEarlier(declaration, place)) return this.#value(declaration.initializer, place, depth + 1);
	}
	/** The text of a key that the source does not write as a literal. */
	of(node) {
		if (!ts.isEntityNameExpression(ts.skipParentheses(node)) && !ts.isElementAccessExpression(ts.skipParentheses(node))) return;
		const value = this.#value(node, node), type = this.#checker.getTypeAtLocation(node);
		// A key with a wider type can name each field of its record.
		if (value === undefined || type.value !== value || typeof value === 'number' && !(Number.isSafeInteger(value) && value >= 0)) return;
		return special.has(String(value)) ? undefined : String(value);
	}
	/** Whether a type has a field of this name and no elements. */
	hasField(node, text) {
		const type = this.#checker.getTypeAtLocation(node);
		return isName(text) || !!type.getProperty(text) && !type.getProperty('length');
	}
}

const keyOf = name => !name ? undefined : ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined;

// The keys of one object or class. Two equal names stay as they are.
function memberKeys(members, keys) {
	const found = new Map(), seen = new Map();
	for (const member of members) {
		const { name } = member, text = name && ts.isComputedPropertyName(name) ? keys.of(name.expression) : keyOf(name);
		if (text === undefined) continue;
		const isStatic = member.modifiers?.some(item => item.kind === K.StaticKeyword), id = `${isStatic ? 'static ' : ''}${text}`;
		const isPair = ts.isAccessor(member) && ts.isAccessor(seen.get(id) ?? member) && seen.get(id)?.kind !== member.kind;
		if (seen.has(id) && !isPair) return new Map();
		seen.set(id, member);
		if (ts.isComputedPropertyName(name)) found.set(name, text);
	}
	return found;
}

function findKeys(source, keys) {
	const places = new Map(), add = (node, text) => places.set(placeOf(node), text);
	(function visit(node) {
		if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
		if (ts.isElementAccessExpression(node)) {
			const text = keys.of(node.argumentExpression);
			if (text !== undefined && keys.hasField(node.expression, text)) add(node.argumentExpression, text);
		} else if (ts.isObjectLiteralExpression(node) || ts.isClassLike(node)) {
			for (const [name, text] of memberKeys(node.properties ?? node.members, keys)) if (isName(text) || !ts.isClassLike(node)) add(name, text);
		} else if (ts.isBindingElement(node) && node.propertyName && ts.isComputedPropertyName(node.propertyName)) {
			const text = keys.of(node.propertyName.expression);
			if (text !== undefined) add(node.propertyName, text);
		}
		ts.forEachChild(node, visit);
	})(source);
	return places;
}

function project(source, places) {
	const literal = (text, old, parent) => {
		const node = isName(text) ? F.createIdentifier(text) : F.createStringLiteral(text);
		node.parent = parent;
		node.flags &= ~ts.NodeFlags.Synthesized;
		return ts.setTextRange(node, old);
	};
	(function visit(node) {
		if (ts.isElementAccessExpression(node) && places.has(placeOf(node.argumentExpression))) {
			const key = literal(places.get(placeOf(node.argumentExpression)), node.argumentExpression, node);
			// record[Mode.Heat] is record.heat. The node keeps its place in the tree.
			if (ts.isIdentifier(key)) Object.assign(node, { kind: K.PropertyAccessExpression, name: key, argumentExpression: undefined });
			else node.argumentExpression = key;
		}
		for (const part of ['name', 'propertyName']) if (node[part] && ts.isComputedPropertyName(node[part]) && places.has(placeOf(node[part])))
			node[part] = literal(places.get(placeOf(node[part])), node[part], node);
		ts.forEachChild(node, visit);
	})(source);
	return source;
}

/**
 * The program with the text of each constant key in the place of its name:
 * `table[Mode.Heat]` and `{ [Mode.Heat]: 1 }` become `table.heat` and
 * `{ heat: 1 }`, so every later pass sees a field. The new nodes stand at the
 * place of the old ones. Returns undefined if the program has no such key.
 */
export function constantKeys(program, options, host) {
	const keys = new Keys(program), places = new Map();
	for (const source of program.getSourceFiles()) {
		if (source.isDeclarationFile || source.flags & ts.NodeFlags.JavaScriptFile) continue;
		const found = findKeys(source, keys);
		if (found.size) places.set(source.fileName, found);
	}
	if (!places.size) return;
	const next = { ...host, getSourceFile: (name, ...rest) => {
		const source = host.getSourceFile(name, ...rest);
		return places.has(name) ? project(source, places.get(name)) : source;
	} };
	return { program: ts.createProgram(program.getRootFileNames(), options, { ...next,
		getSourceFile: (name, ...rest) => places.has(name) ? next.getSourceFile(name, ...rest) : program.getSourceFile(name) ?? next.getSourceFile(name, ...rest),
	}, program), host: next };
}
