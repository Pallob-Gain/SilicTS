// SilicTS static readonly members with a constant value. Project license not selected.
import ts from 'typescript';
import { constantText, foldableRead, moduleReference } from './module-literals.mjs';
import { RunOrder } from './run-order.mjs';

const K = ts.SyntaxKind;
const has = (node, kind) => !!node.modifiers?.some(item => item.kind === kind);
const skip = node => {
	while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
	return node;
};
// They can find a class that no name shows.
const FINDERS = ['constructor', 'getPrototypeOf', '__proto__'];

/**
 * The reads such as `Config.LIMIT` that always give the constant of a `static
 * readonly` member. Nothing may write the member, which needs a class that the
 * program never uses as a value, and the class must have its value there.
 */
export class StaticConstants {
	#members = new Map();
	#values = new Map();
	#chains = new Map();
	#order;
	constructor(compiler) {
		this.compiler = compiler;
		this.#order = new RunOrder(compiler.checker);
		const closed = this.#findReads();
		for (const [node, chain] of this.#chains) if (!chain.every(item => closed.has(item))) this.#members.delete(node);
	}
	/** Evaluate each read. A constant can read another one, so this needs all of them. */
	solve() {
		for (const node of this.#members.keys()) this.value(node);
		this.reads = new Map([...this.#values].filter(([, value]) => value !== undefined));
	}
	/** The literal of a read, if it is known. */
	value(node) {
		if (!this.#members.has(node)) return;
		if (!this.#values.has(node)) {
			this.#values.set(node, undefined);
			this.#values.set(node, this.#evaluate(node));
		}
		return this.#values.get(node);
	}
	/** The declaration that a read takes its value from. */
	member(node) { return this.#members.get(node); }
	/** The expression that gave a name its only value. It has always run before this read. */
	origin(node) {
		return this.#members.get(node)?.initializer ?? this.#initializer(moduleReference(this.compiler, node), node);
	}
	#initializer(symbol, place) {
		const node = symbol?.declarations?.length === 1 ? symbol.valueDeclaration : undefined;
		if (node && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isVariableStatement(node.parent.parent) &&
			node.parent.flags & ts.NodeFlags.Const && !((node.flags | place.flags) & ts.NodeFlags.JavaScriptFile) &&
			this.#order.isEarlier(node.parent.parent, place)) return node.initializer;
	}
	/** A text that only consists of constants. */
	text(node, depth = 0) {
		const place = node = ts.skipParentheses(node);
		if (depth > 32) return;
		if (ts.isConditionalExpression(node)) {
			const choice = this.compiler.machine.typed.choice(node);
			return choice && this.text(choice, depth + 1);
		}
		return constantText(this.compiler, node, { get: symbol => {
			const initializer = this.#initializer(symbol, place);
			return initializer && this.text(initializer, depth + 1);
		} });
	}
	/** Whether an expression only reads constants and can do nothing else. */
	isConstant(node) {
		const { machine, enumLanguage } = this.compiler;
		return machine.report.kinds.has(node) ? !!machine.typed.converted(node) :
			!!enumLanguage.constantValue(node) || this.text(node) !== undefined || machine.typed.truth(node) !== undefined;
	}

	#findReads() {
		const { compiler } = this, { checker, graph } = compiler;
		const closed = new Set(), open = new Set(), written = new Set(), names = new Set();
		let hasModule = false;
		const classOf = symbol => symbol?.declarations?.length === 1 && ts.isClassDeclaration(symbol.valueDeclaration ?? symbol.declarations[0]) ? symbol.valueDeclaration : undefined;
		// A use of the class through its name or through `this` of a static member.
		const use = (owner, base, isExact) => {
			const parent = base.parent;
			if (ts.isNewExpression(parent) && parent.expression === base || ts.isExpressionWithTypeArguments(parent) ||
				ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.InstanceOfKeyword && parent.right === base) return;
			const isName = ts.isPropertyAccessExpression(parent) && parent.expression === base;
			if (!isName && !(ts.isElementAccessExpression(parent) && parent.expression === base && ts.isStringLiteralLike(parent.argumentExpression))) return open.add(owner);
			const member = checker.getSymbolAtLocation(isName ? parent.name : parent.argumentExpression)?.valueDeclaration;
			if (!foldableRead(parent)) {
				let target = skip(parent);
				while (ts.isAsExpression(target.parent) || ts.isTypeAssertionExpression(target.parent) || ts.isNonNullExpression(target.parent) || ts.isSatisfiesExpression(target.parent)) target = skip(target.parent);
				if (ts.isAssignmentTarget(target) || ts.isDeleteExpression(target.parent)) member ? written.add(member) : open.add(owner);
			} else if (isName && isExact && this.#isConstant(member)) {
				const chain = this.#chain(owner, member.parent, classOf);
				if (!chain || !this.#isReady(owner, member, parent)) return;
				this.#members.set(parent, member);
				this.#chains.set(parent, chain);
			}
		};
		const visit = node => {
			if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
				ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) return;
			if (ts.isHeritageClause(node) && node.token === K.ImplementsKeyword) return;
			if (ts.isClassDeclaration(node)) {
				closed.add(node);
				// A decorator can keep the class.
				if ([node, ...node.members.filter(member => has(member, K.StaticKeyword))].some(item => ts.getDecorators(item)?.length)) open.add(node);
			}
			if (node.kind === K.ThisKeyword) {
				const member = ts.getThisContainer(node, false, false), owner = member.parent;
				// In a method, `this` can also be a derived class.
				if (ts.isClassDeclaration(owner) && (ts.isClassStaticBlockDeclaration(member) || has(member, K.StaticKeyword)))
					use(owner, skip(node), ts.isClassStaticBlockDeclaration(member) || ts.isPropertyDeclaration(member));
			} else if (ts.isStringLiteralLike(node)) names.add(node.text);
			else if (ts.isIdentifier(node)) {
				names.add(node.text);
				const symbol = ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : undefined;
				const owner = classOf(symbol ?? compiler.resolveSymbol(node));
				if (owner && node !== owner.name) {
					const isMember = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
					if (!isMember || moduleReference(compiler, node.parent)) use(owner, skip(isMember ? node.parent : node), true);
					else open.add(owner);
				} else if (compiler.resolveSymbol(node)?.declarations?.some(ts.isSourceFile) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)) hasModule = true;
			}
			ts.forEachChild(node, visit);
		};
		graph.files.forEach(visit);
		// A module as a value shows its classes.
		if (hasModule || FINDERS.some(name => names.has(name))) return new Set();
		for (const [node, member] of this.#members) if (written.has(member)) this.#members.delete(node);
		for (const owner of open) closed.delete(owner);
		return closed;
	}
	// The classes from the named one to the one that declares the member.
	#chain(owner, last, classOf) {
		const chain = [owner];
		while (owner !== last) {
			const base = owner.heritageClauses?.find(item => item.token === K.ExtendsKeyword)?.types[0].expression;
			if (!base || owner.members.some(item => has(item, K.StaticKeyword) && item.name && ts.isComputedPropertyName(item.name))) return;
			owner = classOf(this.compiler.resolveSymbol(ts.isPropertyAccessExpression(base) ? base.name : base));
			if (!owner || chain.includes(owner)) return;
			chain.push(owner);
		}
		return chain;
	}
	#isConstant(member) {
		return !!member && ts.isPropertyDeclaration(member) && ts.isClassDeclaration(member.parent) && (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) &&
			!!member.initializer && has(member, K.StaticKeyword) && has(member, K.ReadonlyKeyword) && !has(member, K.AccessorKeyword) && !has(member, K.DeclareKeyword) &&
			!ts.getDecorators(member)?.length && !['name', 'length', 'prototype'].includes(member.name.text) &&
			member.parent.members.every(other => other === member || !other.name || other.name.text !== member.name.text || !has(other, K.StaticKeyword));
	}
	// The code of the class itself can run while its static members get their
	// values. The code around it cannot use the class before all of them are done.
	#isReady(owner, member, node) {
		if (node.flags & ts.NodeFlags.JavaScriptFile) return false;
		if (!ts.findAncestor(node, parent => parent === owner)) return this.#order.isEarlier(owner, node);
		const part = ts.findAncestor(node, parent => parent.parent === owner);
		// A computed name and a decorator run before the class has a value.
		if (!ts.isClassElement(part) || ts.findAncestor(node, parent => parent === part ? 'quit' : parent === part.name || ts.isDecorator(parent))) return false;
		if (member.parent !== owner) return true;
		// Static data gets its value in the order of the members. A method can run
		// as soon as an earlier member uses the class.
		if (ts.isClassStaticBlockDeclaration(part) || ts.isPropertyDeclaration(part) && has(part, K.StaticKeyword)) return part.pos > member.pos;
		return owner.members.slice(0, owner.members.indexOf(member)).every(item => !ts.isClassStaticBlockDeclaration(item) &&
			!(ts.isPropertyDeclaration(item) && has(item, K.StaticKeyword) && item.initializer && !this.#isApart(owner, item.initializer)));
	}
	// Uses nothing of the class except other static data, so no method of it can run.
	#isApart(owner, node) {
		if (ts.isTypeNode(node)) return true;
		if (node.kind === K.SuperKeyword || node.kind === K.ThisKeyword || ts.isIdentifier(node) && node.text === owner.name?.text) {
			const access = node.parent, member = ts.isPropertyAccessExpression(access) && access.expression === node && this.compiler.checker.getSymbolAtLocation(access.name)?.valueDeclaration;
			return !!member && ts.isPropertyDeclaration(member) && foldableRead(access) && !ts.isCallExpression(skip(access).parent);
		}
		return !ts.forEachChild(node, part => !this.#isApart(owner, part));
	}
	#evaluate(node) {
		const { compiler } = this, { machine, checker } = compiler, member = this.#members.get(node);
		if (machine.report.kinds.has(node)) {
			const known = machine.typed.number(node);
			return known && machine.isLoadable(known) ? machine.literalOf(known) : undefined;
		}
		const type = checker.getTypeAtLocation(node), isOnly = flag => (type.isUnion() ? type.types : [type]).every(part => part.flags & flag);
		if (isOnly(ts.TypeFlags.StringLike | ts.TypeFlags.EnumLiteral)) return this.text(member.initializer);
		if (isOnly(ts.TypeFlags.BooleanLike)) return machine.typed.truth(member.initializer);
	}
}
