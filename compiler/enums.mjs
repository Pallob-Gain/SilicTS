// SilicTS enum declarations and constant enum references. No license selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { VALUE, unwrapValue } from './library.mjs';
import { compiledNode } from './reachability.mjs';

const isConst = node => node.modifiers?.some(item => item.kind === ts.SyntaxKind.ConstKeyword) ?? false;
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
const isAccess = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

/**
 * Whether the program makes the same text as TypeScript. TypeScript writes a
 * number of a template with the digits of a binary64 and divides integers like
 * JavaScript, so the program has to make such a text itself. The type of a name
 * hides this, so follow it to its declaration.
 */
export function isExactText(node, symbolOf, depth = 0) {
	if (!node || depth > 64) return false;
	const read = part => isExactText(part, symbolOf, depth + 1);
	if (ts.isParenthesizedExpression(node)) return read(node.expression);
	if (ts.isStringLiteralLike(node)) return true;
	if (ts.isBinaryExpression(node)) return read(node.left) && read(node.right);
	if (ts.isTemplateExpression(node)) return node.templateSpans.every(span => read(span.expression));
	if (!ts.isIdentifier(node) && !isAccess(node)) return false;
	const declaration = symbolOf(ts.isElementAccessExpression(node) ? node.argumentExpression : node)?.valueDeclaration;
	// The program stores the text of TypeScript for a member of a const enum.
	if (declaration && ts.isEnumMember(declaration)) return isConst(declaration.parent) || read(declaration.initializer);
	return !!declaration && ts.isVariableDeclaration(declaration) && read(declaration.initializer);
}

/**
 * A read of a member with a constant value needs no object. An enum therefore
 * has an object only if the program uses it in another way: with a computed
 * key, as a value or in a script. The source check keeps every member
 * readonly, so the object always holds the constant values.
 */
export class EnumLanguage {
	#objects;
	#values = new Map();
	constructor(compiler) {
		this.compiler = compiler;
	}
	#declaration(node) {
		return this.compiler.resolveSymbol(node)?.declarations?.find(ts.isEnumDeclaration);
	}
	// Mode and lib.Mode name the enum itself. Any other receiver is a value
	// that the program has to evaluate.
	#isName(node, member) {
		while (isWrapper(node)) node = node.expression;
		if (ts.isPropertyAccessExpression(node)) {
			if (node.questionDotToken || !ts.isIdentifier(node.expression) ||
				!this.compiler.checker.getSymbolAtLocation(node.expression)?.declarations?.some(ts.isNamespaceImport)) return false;
		} else if (!ts.isIdentifier(node)) return false;
		return !!this.compiler.resolveSymbol(node)?.declarations?.includes(member.parent);
	}
	member(node) {
		node = unwrapValue(node);
		if (!ts.isIdentifier(node) && !isAccess(node)) return;
		let symbol = this.compiler.resolveSymbol(node);
		if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
			symbol = this.compiler.checker.getTypeAtLocation(node.expression).getProperty(node.argumentExpression.text);
		return symbol?.declarations?.find(ts.isEnumMember);
	}
	#valueOf(member) {
		if (this.#values.has(member)) return this.#values.get(member);
		const { checker, machine } = this.compiler, stored = isConst(member.parent) ? undefined : machine.typed.member(member);
		// TypeScript has the 7 of JavaScript for 7 / 2 * 2, where the program stores
		// a 6, and no value for an initializer that reads const P: i32 = 5.
		const value = stored ? Number(stored.value) : checker.getConstantValue(member);
		const isKnown = isConst(member.parent) ? typeof value === 'string' || Number.isFinite(value) :
			typeof value === 'string' ? isExactText(member.initializer, node => this.compiler.resolveSymbol(node)) :
				Number.isFinite(value) && (!!stored || !machine.report.kinds.has(member));
		const known = isKnown ? { value } : undefined;
		this.#values.set(member, known);
		return known;
	}
	/** Whether an expression names a member of an enum that is not a const enum. */
	isStored(node) {
		const member = this.member(node);
		return !!member && !isConst(member.parent);
	}
	/** The member that an expression names without a value that the program has to evaluate. */
	directMember(node) {
		node = unwrapValue(node);
		const member = this.member(node);
		if (!member || isConst(member.parent)) return member;
		const isDirect = !(node.flags & ts.NodeFlags.JavaScriptFile) &&
			(ts.isIdentifier(node) || !node.questionDotToken && this.#isName(node.expression, member));
		return isDirect ? member : undefined;
	}
	/** The text, boolean or finite number that a direct read of an enum member or a static constant always gives, as `{ value }`. */
	constantValue(node) {
		const member = this.directMember(node);
		return member ? this.#valueOf(member) : this.#staticValue(unwrapValue(node));
	}
	#staticValue(node) {
		const { statics, machine } = this.compiler, literal = statics?.value(node);
		if (typeof literal !== 'object') return literal === undefined ? undefined : { value: literal };
		const value = Number(machine.typed.number(node).value);
		return Number.isInteger(value) && !Number.isSafeInteger(value) ? undefined : { value };
	}
	/** Whether the program needs the object of this enum. */
	hasObject(declaration) {
		if (isConst(declaration)) return false;
		this.#objects ??= this.#findObjects();
		return this.#objects === true || this.#objects.has(this.compiler.checker.getSymbolAtLocation(declaration.name));
	}
	#findObjects() {
		const { compiler } = this, { checker, graph, asyncLanguage } = compiler, objects = new Set();
		const isModule = node => checker.getSymbolAtLocation(node)?.declarations?.some(ts.isNamespaceImport);
		const visit = node => {
			node = compiledNode(compiler, node);
			if (!node) return false;
			if (ts.isExpressionWithTypeArguments(node)) return visit(node.expression);
			if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isInterfaceDeclaration(node) ||
				ts.isTypeAliasDeclaration(node) || ts.isExportAssignment(node) && ts.isIdentifier(node.expression) || ts.isFunctionDeclaration(node) && !asyncLanguage.reachableFunctions.has(node)) return false;
			if (ts.isEnumDeclaration(node)) {
				// The initializer of a computed member can have effects.
				if (!isConst(node) && node.members.some(member => !this.#valueOf(member))) objects.add(checker.getSymbolAtLocation(node.name));
				return node.members.some(member => member.initializer && visit(member.initializer));
			}
			if (!ts.isIdentifier(node)) return ts.forEachChild(node, visit);
			// A module as a value shows all of its enums.
			if (isModule(node)) return !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node);
			const declaration = this.#declaration(node);
			if (!declaration) return false;
			let name = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
			while (isWrapper(name.parent)) name = name.parent;
			if (!isAccess(name.parent) || name.parent.expression !== name || !this.constantValue(name.parent))
				objects.add(checker.getSymbolAtLocation(declaration.name));
			return false;
		};
		return graph.files.some(visit) || objects;
	}
	prepareScope(fn, statements) {
		for (const node of statements) if (ts.isEnumDeclaration(node) && !isConst(node)) {
			if (node.modifiers?.some(item => item.kind === ts.SyntaxKind.DeclareKeyword)) fn.fail(node, 'Ambient enum values require an executable enum implementation');
			const symbol = this.compiler.checker.getSymbolAtLocation(node.name);
			if (!this.hasObject(node) || fn.scopes.at(-1).has(symbol)) continue;
			const register = fn.register(node);
			fn.emit(OP.CELL, register, this.compiler.libraryLanguage.undefined(fn, node));
			fn.bind(node.name, { register, cell: true, mutable: false });
		}
	}
	object(fn, declaration, node) {
		const symbol = this.compiler.checker.getSymbolAtLocation(declaration.name), local = fn.localSymbol(symbol);
		if (!local?.cell) fn.fail(node, 'Enum value is outside its lexical environment');
		const value = fn.register(node);
		fn.emit(OP.CELL_GET, value, local.register);
		return value;
	}
	#load(fn, node, member, value) {
		const { machine } = this.compiler;
		return typeof value === 'number' && !isConst(member.parent) && machine.report.kinds.has(member) ? machine.enumMember(fn, node, member) : fn.loadConstant(value, node);
	}
	read(fn, node) {
		const declaration = this.#declaration(node);
		if (declaration && !isConst(declaration)) return this.object(fn, declaration, node);
		const member = this.member(node);
		if (!member) return;
		const constant = this.constantValue(node);
		if (constant) return this.#load(fn, node, member, constant.value);
		if (isConst(member.parent)) fn.fail(node, 'Const enum members require a finite compile-time value');
		// Bare member names in initializers refer to the current enum object.
		if (ts.isIdentifier(node)) return this.compiler.libraryLanguage.get(fn, this.object(fn, member.parent, node), fn.loadConstant(member.name.text, node), node);
	}
	declaration(fn, node) {
		if (!this.hasObject(node)) return;
		const lib = this.compiler.libraryLanguage, local = fn.local(node.name), object = this.object(fn, node, node);
		const missing = fn.emit(OP.JUMP_FALSE, lib.truthy(fn, object, node)), present = fn.emit(OP.JUMP);
		fn.patch(missing);
		const created = lib.op(fn, VALUE.OBJECT, [fn.loadConstant(null, node)], node);
		fn.emit(OP.CELL_SET, local.register, created);
		fn.emit(OP.MOVE, object, created);
		fn.patch(present);
		for (const member of node.members) {
			const key = lib.key(fn, member.name, member), constant = this.#valueOf(member);
			const number = this.compiler.checker.getConstantValue(member);
			let value;
			if (constant) value = this.#load(fn, member, member, constant.value);
			// The program calculates 2 ** -1 in its own types.
			else if (member.initializer && this.compiler.machine.report.kinds.has(member)) value = fn.expression(member.initializer);
			else if (typeof number === 'number') value = this.compiler.machine.configuration(fn, member, number);
			else if (member.initializer) value = fn.expression(member.initializer);
			else fn.fail(member, 'Enum member needs a numeric or string initializer');
			lib.set(fn, object, key, value, member);
			const type = member.initializer ? this.compiler.checker.getTypeAtLocation(member.initializer) : undefined;
			if (!type || numericRepresentation(type).like) {
				lib.set(fn, object, value, key, member);
				continue;
			}
			if (type.flags & ts.TypeFlags.StringLike) continue;
			const numeric = fn.register(member);
			fn.emit(OP.EQ, numeric, lib.op(fn, VALUE.TYPEOF, [value], member, false), fn.loadConstant('number', member));
			const skip = fn.emit(OP.JUMP_FALSE, numeric);
			lib.set(fn, object, value, key, member);
			fn.patch(skip);
		}
	}
}
