// SilicTS members that a constructor finds in a subclass. Project license not selected.
import ts from 'typescript';

const hasModifier = (node, kind) => node.modifiers?.some(item => item.kind === kind) ?? false;
const isField = node => ts.isPropertyDeclaration(node) || ts.isParameter(node);
const classOf = member => ts.isParameter(member) ? member.parent.parent : member.parent;
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
const isSame = kind => kind === ts.SyntaxKind.EqualsEqualsEqualsToken || kind === ts.SyntaxKind.ExclamationEqualsEqualsToken;
const holdsUndefined = type => type.isUnion() ? type.types.some(holdsUndefined) : !!(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void));
/** The expression around a value that only changes its type. */
const outer = node => { while (isWrapper(node.parent)) node = node.parent; return node; };

/** How an expression uses a member. */
function useOf(access) {
	const node = outer(access), { parent } = node, isStored = ts.isAssignmentTarget(node);
	const isChanged = ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent) ||
		ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind !== ts.SyntaxKind.EqualsToken;
	return { isStored, isRead: !isStored || isChanged, isCalled: ts.isCallExpression(parent) && parent.expression === node };
}
/** Calls `use` for each `this` and `super` of this code with the member access around it. A result ends the walk. */
function eachReceiver(code, use) {
	const visit = node => {
		if (ts.isClassLike(node) || ts.isFunctionLike(node) && !ts.isArrowFunction(node)) return;
		const isSuper = node.kind === ts.SyntaxKind.SuperKeyword;
		if (!isSuper && node.kind !== ts.SyntaxKind.ThisKeyword) return ts.forEachChild(node, visit);
		const receiver = outer(node), access = receiver.parent;
		const isMember = (ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) && access.expression === receiver;
		return use(receiver, isMember ? access : undefined, isSuper);
	};
	return visit(code);
}

/**
 * The constructor of a base class runs before the fields of a subclass have
 * values. So it can use a member that a subclass overrides only if the code of
 * that subclass reads no such field and hands on no `this`.
 *
 * `memberSymbol` finds the member of an access, `writes` its assignments, and
 * `report` gets an access of the constructor with a message.
 */
export class ConstructorOverrides {
	#checker; #files; #memberSymbol; #writes; #report; #subclasses; #below = new Map();
	constructor(checker, files, { memberSymbol, writes, report }) {
		this.#checker = checker;
		this.#files = files;
		this.#memberSymbol = memberSymbol;
		this.#writes = writes;
		this.#report = report;
	}
	/** Checks what this code of a constructor uses, also in the bodies that it runs. `filled` names the fields that have a value. */
	check(code, constructed, filled, seen = new Set()) {
		if (!code || seen.has(code)) return;
		seen.add(code);
		eachReceiver(code, (receiver, access, isSuper) => {
			const symbol = access && this.#memberSymbol(access);
			if (!symbol?.declarations) return;
			// super.m() starts at the base class, whatever a subclass declares.
			if (!isSuper) this.checkAccess(access, constructed, filled);
			const use = useOf(access);
			for (const member of symbol.declarations) {
				// Compound assignments and updates can invoke the declared setter
				// even when there is no override. Check its own uses of this too.
				if (use.isStored && ts.isSetAccessorDeclaration(member)) {
					const early = this.#early(member, symbol, use, { owner: constructed, constructed, filled, seen: new Map() });
					if (early) {
						const reason = early === 'this' ? 'publish this' : `read uninitialized field ${early}`;
						this.#report(access, `Setter ${symbol.name} may ${reason} before derived construction completes`);
						return;
					}
				}
				for (const body of this.#bodies(member, symbol, use)) this.check(body, constructed, filled, seen);
			}
		});
	}
	/** Checks one access of a constructor against the classes below its own one. */
	checkAccess(access, constructed, filled) {
		const symbol = this.#memberSymbol(access);
		if (!symbol?.declarations) return;
		for (const [member, owner] of this.#members(constructed, symbol)) {
			if (symbol.declarations.includes(member)) continue;
			const early = this.#early(member, symbol, useOf(access), { owner, constructed, filled, seen: new Map() });
			if (!early) continue;
			const { name } = classOf(member), reads = early === 'this' ? 'hands on this, whose fields have' : `reads ${early}, which has`;
			this.#report(access, `A constructor may not use ${symbol.name}, because ${name ? 'the class ' + name.text : 'a subclass'} overrides it and ${reads} no value yet. Use a private field or a private helper`);
			return;
		}
	}
	/** The first field that a member reads before it has a value, or `this` for code that hands on the object. */
	#early(member, symbol, use, state) {
		if (isField(member) && use.isRead && !this.#isFilled(member, state)) return member.name.getText();
		const { owner, seen } = state;
		if (!seen.has(owner)) seen.set(owner, new Set());
		for (const body of this.#bodies(member, symbol, use)) {
			if (seen.get(owner).has(body)) continue;
			seen.get(owner).add(body);
			const early = eachReceiver(body, (receiver, access, isSuper) => {
				const inner = access && this.#memberSymbol(access);
				if (!inner?.declarations) {
					// A comparison of the object itself reads nothing.
					const parent = !access && ts.isBinaryExpression(receiver.parent) && receiver.parent.operatorToken.kind;
					return parent && (isSame(parent) || parent === ts.SyntaxKind.InstanceOfKeyword) ? undefined : 'this';
				}
				for (const [next, nextOwner] of isSuper ? inner.declarations.map(item => [item, owner]) : this.#members(owner, inner)) {
					const found = this.#early(next, inner, useOf(access), { ...state, owner: nextOwner });
					if (found) return found;
				}
			});
			if (early) return early;
		}
	}
	/** Each declaration that this member can have in an object of `owner` or of a class below it, with the first such class. */
	*#members(owner, symbol) {
		for (const item of this.#withSubclasses(owner)) {
			// A private name has only one declaration.
			const declarations = this.#checker.getDeclaredTypeOfSymbol(item.symbol).getProperties().find(({ escapedName }) => escapedName === symbol.escapedName)?.declarations ??
				(item === owner ? symbol.declarations : []);
			for (const member of declarations) if ((item === owner || classOf(member) === item) && !hasModifier(member, ts.SyntaxKind.AbstractKeyword)) yield [member, item];
		}
	}
	/** The code that this use of a member runs. */
	#bodies(member, symbol, { isRead, isStored, isCalled }) {
		if (!isField(member)) return ts.isGetAccessorDeclaration(member) && !isRead || ts.isSetAccessorDeclaration(member) && !isStored || !member.body ? [] : [member.body];
		const values = isCalled ? [member.initializer, ...(this.#writes(symbol) ?? []).map(write => write.right)] : [];
		return values.map(value => {
			while (value && isWrapper(value)) value = value.expression;
			return value?.body;
		}).filter(Boolean);
	}
	/** Whether a field has its value when the constructor of `constructed` runs. */
	#isFilled(field, { constructed, filled }) {
		const owner = classOf(field), name = ts.isStringLiteralLike(field.name) ? field.name.text : field.name.getText();
		if (holdsUndefined(this.#checker.getTypeAtLocation(field.name))) return true;
		if (owner === constructed) return filled.has(name);
		if (!this.#withSubclasses(constructed).has(owner)) return true;
		// A subclass can declare a field again that already has a value.
		const first = this.#checker.getDeclaredTypeOfSymbol(constructed.symbol).getProperty(name)?.declarations?.find(item => isField(item) && !hasModifier(item, ts.SyntaxKind.AbstractKeyword));
		return !!first && (classOf(first) !== constructed || filled.has(name));
	}
	#withSubclasses(owner) {
		if (!this.#subclasses) {
			this.#subclasses = new Map();
			const visit = node => {
				ts.forEachChild(node, visit);
				const base = ts.isClassLike(node) && node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
				if (!base) return;
				// The base can have another name, such as const Alias = Base.
				const type = this.#checker.getTypeAtLocation(base);
				for (const part of type.isIntersection() ? type.types : [type]) for (const item of part.symbol?.declarations ?? []) {
					if (!this.#subclasses.has(item)) this.#subclasses.set(item, []);
					this.#subclasses.get(item).push(node);
				}
			};
			for (const file of this.#files) if (!file.isDeclarationFile) visit(file);
		}
		if (!this.#below.has(owner)) {
			const classes = new Set([owner]);
			for (const item of classes) for (const next of this.#subclasses.get(item) ?? []) classes.add(next);
			this.#below.set(owner, classes);
		}
		return this.#below.get(owner);
	}
}
