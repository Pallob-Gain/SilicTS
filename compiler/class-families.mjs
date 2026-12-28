// SilicTS relations between the classes of a program. Project license not selected.
import ts from 'typescript';

const K = ts.SyntaxKind;
const HIDDEN = ts.ModifierFlags.Private | ts.ModifierFlags.Protected;
const EMPTY = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never;
const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike;
// No store can change what these hold.
const FIXED = new Set(['Promise', 'ReadonlyArray', 'ReadonlyMap', 'ReadonlySet']);
const MOST_TYPES = 20000;
const LOGICAL = new Set([K.QuestionQuestionToken, K.BarBarToken, K.AmpersandAmpersandToken, K.QuestionQuestionEqualsToken, K.BarBarEqualsToken, K.AmpersandAmpersandEqualsToken]);
// These have the type of one value, or a type of their own.
const SINGLE = new Set([K.PrivateIdentifier, K.ThisKeyword, K.SuperKeyword, K.ImportKeyword,
	K.StringLiteral, K.NumericLiteral, K.BigIntLiteral, K.NoSubstitutionTemplateLiteral, K.TemplateExpression, K.TaggedTemplateExpression, K.RegularExpressionLiteral,
	K.TrueKeyword, K.FalseKeyword, K.NullKeyword, K.OmittedExpression, K.ParenthesizedExpression, K.AsExpression, K.TypeAssertionExpression, K.SatisfiesExpression,
	K.NonNullExpression, K.AwaitExpression, K.YieldExpression, K.TypeOfExpression, K.VoidExpression, K.DeleteExpression, K.PrefixUnaryExpression, K.PostfixUnaryExpression,
	K.ClassExpression, K.MetaProperty, K.ExpressionWithTypeArguments, K.JsxElement, K.JsxSelfClosingElement, K.JsxFragment]);
const memoize = make => { const known = new Map(); return key => { if (!known.has(key)) known.set(key, make(key)); return known.get(key); }; };
const signaturesOf = type => [...type.getCallSignatures(), ...type.getConstructSignatures()];
const partsOf = type => type.isUnion() ? type.types : [type];
// A method can get another object as its receiver through these.
const LENDING = new Set(['call', 'apply', 'bind']);
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
// Only the class that declares it has a private member.
const isHidden = ({ valueDeclaration: node }) => !!node && (!!node.name && ts.isPrivateIdentifier(node.name) || !!(ts.getCombinedModifierFlags(node) & HIDDEN));
const isReference = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isIdentifier(node) && node.parent.name !== node;
const isGeneric = type => !!(type.target ?? type).typeParameters;
const leaves = node => ts.isBlock(node) ? !!node.statements.length && leaves(node.statements.at(-1)) :
	ts.isReturnStatement(node) || ts.isThrowStatement(node) || ts.isBreakOrContinueStatement(node);

/**
 * The class that an expression always names: the class itself, a constant with
 * it, or a member of a module. A parameter, a variable, a choice, the result of
 * a call and the field of a record can name another class. An assertion or a
 * written type proves nothing, so only the value counts.
 */
export function namedClass(compiler, expression, seen = new Set()) {
	while (expression && isWrapper(expression)) expression = expression.expression;
	if (!expression) return;
	if (ts.isClassExpression(expression)) return expression;
	if (!ts.isIdentifier(expression) && !(ts.isPropertyAccessExpression(expression) && !expression.questionDotToken)) return;
	const symbol = compiler.resolveSymbol(expression), declaration = symbol?.declarations?.length === 1 ? symbol.valueDeclaration : undefined;
	if (!declaration || seen.has(declaration)) return;
	if (ts.isClassLike(declaration)) return declaration;
	seen.add(declaration);
	return ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && ts.isVariableDeclarationList(declaration.parent) &&
		declaration.parent.flags & ts.NodeFlags.Const ? namedClass(compiler, declaration.initializer, seen) : undefined;
}

/**
 * Tells which values TypeScript can show as an instance of a class although they
 * are none. It compares only the members when it joins types, so the list
 * [{ pet: new Cat() }, { pet: new Dog() }] can get the type { pet: Cat }[]. It
 * also keeps the class of a test after a call has stored another value. The
 * source check keeps classes apart in every other place, so only the types that
 * meet in such an expression can hide each other.
 */
export class Lookalikes {
	#isLending; #mixed; #meeting;
	/** `files` holds the modules of the program. */
	constructor(checker, files) { this.checker = checker; this.files = files.filter(file => !file.isDeclarationFile); }

	#type(node) { return ts.isClassLike(node) ? this.checker.getDeclaredTypeOfSymbol(this.checker.getTypeAtLocation(node).getSymbol()) : this.checker.getTypeAtLocation(node); }
	/** The class of the program that a type names for its values. */
	#classOf(type) {
		if (type.flags & ts.TypeFlags.Instantiable) type = this.checker.getBaseConstraintOfType(type) ?? type;
		return (type.target ?? type).isClass?.() && !type.symbol.valueDeclaration.getSourceFile().isDeclarationFile ? type.symbol.valueDeclaration : undefined;
	}
	#extends(type, node) {
		if (type.flags & ts.TypeFlags.Instantiable) type = this.checker.getBaseConstraintOfType(type) ?? type;
		return !!(type.target ?? type).isClassOrInterface?.() && (type.symbol.valueDeclaration === node || this.checker.getBaseTypes(type.target ?? type).some(base => this.#extends(base, node)));
	}
	// Whether TypeScript takes a value of this type for an instance of the class.
	#resembles(from, node) {
		const to = this.#type(node), members = new Map(from.getProperties().map(member => [member.escapedName, member]));
		return to.getProperties().every(member => {
			const own = members.get(member.escapedName);
			return own ? own.valueDeclaration === member.valueDeclaration || !isHidden(own) && !isHidden(member) : member.flags & ts.SymbolFlags.Optional;
		}) && (isGeneric(from) || isGeneric(to) || this.checker.isTypeAssignableTo(from, to));
	}
	// Whether some joined type shows an instance of `shown` for a value of another type that passes the test.
	#hides(shown, test) {
		const { types } = this.#meeting ??= this.#findMeeting();
		if (!types) return true;
		return this.#shownAs(shown).some(node => this.#strangers(node).some(test));
	}
	#shownAs = memoize(shown => [...new Set([...this.#meeting.types].map(type => this.#classOf(type)))].filter(node => node && this.#extends(this.#type(node), shown)));
	#strangers = memoize(node => [...this.#meeting.types].filter(type => !type.isUnion() && !(type.flags & EMPTY) && !this.#extends(type, node) && this.#resembles(type, node)));

	/** Whether an instance of a class or the record of a literal can be shown as an instance of `shown`, which it does not extend. */
	looksLike(node, shown) {
		const own = this.#type(node), names = new Set(own.getProperties().map(member => member.escapedName));
		const isBelow = type => type.isIntersection() ? type.types.every(isBelow) : this.#classOf(type) ? this.#extends(own, this.#classOf(type)) :
			!(type.flags & PRIMITIVE) && type.getProperties().every(member => names.has(member.escapedName) || member.flags & ts.SymbolFlags.Optional);
		return this.#hides(shown, isBelow);
	}
	/** Whether a value that is no instance of a class can be shown as one of `shown`, such as a record or a text. */
	hidesOthers(shown) { return this.#hides(shown, type => !this.#classOf(type)); }
	/** Whether the program can hand another receiver to a method. */
	lends() {
		const visit = node => (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && LENDING.has(node.text) || !!ts.forEachChild(node, visit);
		return this.#isLending ??= this.files.some(visit);
	}
	/**
	 * Whether any object can be in a place for an instance of `shown`. A store
	 * through `rows[0]` of `rows = [cats, animals]` can put a Dog into the list
	 * `cats`, because TypeScript shows an Animal[] there.
	 */
	isMixed(shown) {
		this.#mixed ??= this.#mixedClasses();
		return this.#mixed === true || this.#mixed.has(shown);
	}

	// The values whose types TypeScript joins at this node. The source check compares
	// a value with each written type, but it does not see what such a joined type hides.
	#joined(node) {
		const typeOf = item => this.checker.getTypeAtLocation(ts.isSpreadElement(item) || ts.isSpreadAssignment(item) ? item.expression : item);
		const partsIn = item => { const type = typeOf(item); return type.isUnion() ? type.types : []; };
		if (ts.isFunctionLike(node)) {
			const results = [], visit = item => {
				if (ts.isFunctionLike(item) || ts.isClassLike(item)) return;
				if ((ts.isReturnStatement(item) || ts.isYieldExpression(item)) && item.expression) results.push(item.expression);
				ts.forEachChild(item, visit);
			};
			if (node.body && !node.type) ts.forEachChild(node.body, visit);
			return results.map(typeOf);
		}
		if (isReference(node)) {
			// The narrowing check follows the other classes after an outdated test, but not records and interfaces.
			const shown = partsOf(typeOf(node)), excluded = shown.some(type => this.#classOf(type)) ? this.excluded(node).filter(type => !this.#classOf(type)) : [];
			return excluded.length ? [...excluded, ...shown] : [];
		}
		if (ts.isBindingElement(node)) return node.initializer ? [typeOf(node.parent), typeOf(node.initializer)] : [];
		if (ts.isForOfStatement(node)) return partsIn(node.expression);
		if (!ts.isExpression(node) || ts.isTypeNode(node)) return ts.isSpreadElement(node) ? partsIn(node) : [];
		if (ts.isArrayLiteralExpression(node)) return node.elements.map(typeOf);
		if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse].map(typeOf);
		if (ts.isBinaryExpression(node)) return LOGICAL.has(node.operatorToken.kind) ? [node.left, node.right].map(typeOf) : [];
		if (ts.isObjectLiteralExpression(node)) return node.properties.some(ts.isSpreadAssignment) ? node.properties.map(typeOf) : [];
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
			// Object.assign() joins the members of its arguments.
			const type = typeOf(node), isAssign = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'assign';
			return isAssign && type.isIntersection() ? [type, ...type.types] : partsIn(node.expression).flatMap(item => signaturesOf(item).map(one => one.getReturnType()));
		}
		if (ts.isYieldExpression(node) && node.asteriskToken) return partsIn(node.expression);
		if (SINGLE.has(node.kind)) return [];
		const parts = [];
		ts.forEachChild(node, item => { if (ts.isExpression(item)) parts.push(typeOf(item)); });
		return parts;
	}

	/** The declared types of a variable, field or element that a test before it excludes. A store behind the test can bring them back. */
	excluded(node) {
		while (isWrapper(node)) node = node.expression;
		if (!isReference(node)) return [];
		const shown = partsOf(this.checker.getTypeAtLocation(node));
		return this.#declared(node).flatMap(partsOf).filter(type => !(type.flags & (EMPTY | PRIMITIVE)) && !shown.includes(type));
	}
	#declared(node) {
		if (!ts.isElementAccessExpression(node)) { const symbol = this.checker.getSymbolAtLocation(node); return symbol ? [this.checker.getTypeOfSymbol(symbol)] : []; }
		const key = node.argumentExpression;
		return partsOf(this.checker.getTypeAtLocation(node.expression)).flatMap(type => {
			const member = ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) ? type.getProperty(key.text) : undefined;
			return member ? [this.checker.getTypeOfSymbol(member)] : this.checker.getIndexInfosOfType(type).map(item => item.type);
		});
	}

	// The types that the program joins with all types inside of them, and the
	// places in such values that it can store into, by the types of their owners.
	#findMeeting() {
		const { checker } = this, places = new Map(), seen = new Set(), pending = [];
		const put = (name, owner, type) => {
			if (!places.has(name)) places.set(name, new Map());
			const types = places.get(name);
			if (!types.has(type)) types.set(type, []);
			types.get(type).push(owner);
		};
		const next = type => { if (!seen.has(type)) { seen.add(type); pending.push(type); } };
		const visit = node => {
			if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
			const types = new Set(this.#joined(node));
			if (types.size > 1) types.forEach(next);
			ts.forEachChild(node, visit);
		};
		this.files.forEach(visit);
		for (const type of pending) {
			// A type can contain ever larger types of its own.
			if (seen.size > MOST_TYPES) return {};
			if (type.isUnionOrIntersection()) { type.types.forEach(next); continue; }
			if (!(type.flags & ts.TypeFlags.Object)) continue;
			// A tuple can also be shown as a list.
			if (checker.isTupleType(type)) { for (const item of checker.getTypeArguments(type)) { put('Array<0>', type, item); next(item); } continue; }
			const { symbol } = type;
			if (!(type.target ?? type).isClassOrInterface?.()) for (const signature of signaturesOf(type)) {
				next(signature.getReturnType());
				for (const item of signature.parameters) next(checker.getTypeOfSymbol(item));
			}
			const isOutside = symbol?.declarations?.every(item => item.getSourceFile().isDeclarationFile);
			if (isOutside) {
				if (!type.target) continue;
				checker.getTypeArguments(type).forEach((item, at) => { next(item); if (!FIXED.has(symbol.name)) put(`${symbol.name}<${at}>`, type, item); });
				continue;
			}
			const parameters = (name, list) => list.forEach((item, at) => put(`${name}()${at}`, type, checker.getTypeAtLocation(item)));
			if (symbol?.valueDeclaration && ts.isClassLike(symbol.valueDeclaration)) parameters('new', symbol.valueDeclaration.members.find(ts.isConstructorDeclaration)?.parameters ?? []);
			for (const member of type.getProperties()) {
				if (member.flags & ts.SymbolFlags.Prototype) continue;
				const { valueDeclaration: node } = member, own = checker.getTypeOfSymbol(member);
				if (node && (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)))
					for (const signature of own.getCallSignatures()) signature.parameters.forEach((item, at) => put(`${member.name}()${at}`, type, checker.getTypeOfSymbol(item)));
				else put(member.name, type, own);
				next(own);
			}
			for (const { type: item } of checker.getIndexInfosOfType(type)) { put('[]', type, item); next(item); }
		}
		return { types: seen, places };
	}

	// TypeScript takes Cat[] for Animal[], and a method feed(pet: Cat) for a method
	// feed(pet: Animal). So such places with one name can belong to one object.
	#mixedClasses() {
		const { checker } = this, { places } = this.#meeting ??= this.#findMeeting(), arrivals = new Map();
		if (!places) return true;
		// The checker takes any tuple for any list of the SDK, so compare the elements.
		const fits = (one, other) => {
			if (!checker.isTupleType(one)) return !checker.isTupleType(other) && checker.isTypeAssignableTo(one, other);
			const own = checker.getTypeArguments(one), list = checker.getTypeArguments(other), isTuple = checker.isTupleType(other);
			return (!isTuple || own.length === list.length) && own.every((item, at) => fits(item, list[isTuple ? at : 0]));
		};
		const isRelated = (one, other) => fits(one, other) || fits(other, one);
		const all = [], collect = node => { if (ts.isClassLike(node)) all.push(node); ts.forEachChild(node, collect); };
		this.files.forEach(collect);
		// A type parameter can stand for every class that fits its limit.
		const classesOf = memoize(type => partsOf(type).flatMap(part => {
			if (!(part.flags & ts.TypeFlags.Instantiable)) return this.#classOf(part) ?? [];
			const limit = checker.getBaseConstraintOfType(part);
			return all.filter(node => !limit || isGeneric(this.#type(node)) || checker.isTypeAssignableTo(this.#type(node), limit));
		}));
		for (const types of places.values()) for (const [shown, owners] of types) {
			const classes = classesOf(shown), own = partsOf(shown);
			if (!classes.length) continue;
			for (const [other, others] of types) {
				if (other === shown) continue;
				const strangers = partsOf(other).filter(part => !(part.flags & EMPTY) && !own.includes(part)), found = classes.map(node => [node, strangers.filter(part => !this.#extends(part, node))]).filter(([, list]) => list.length);
				if (!found.length || !owners.some(owner => others.some(item => owner !== item && isRelated(owner, item)))) continue;
				for (const [node, list] of found) { if (!arrivals.has(node)) arrivals.set(node, new Set()); for (const part of list) arrivals.get(node).add(part); }
			}
		}
		// What arrives in a place of one class goes on with the values of this class.
		for (let isDone = false; !isDone;) {
			isDone = true;
			for (const list of arrivals.values()) for (const part of list) for (const node of classesOf(part)) for (const item of arrivals.get(node) ?? []) if (!list.has(item)) { list.add(item); isDone = false; }
		}
		return new Set(all.filter(node => [...arrivals].some(([from, list]) =>
			(this.#extends(this.#type(from), node) || this.looksLike(from, node)) && [...list].some(part => !this.#extends(part, node)))));
	}
}

/** Tells which classes extend another one, and which receivers are an instance of a class for sure. */
export class ClassFamilies extends Lookalikes {
	/** The classes that extend each class directly, or undefined if any class can stand behind the base of one. */
	derived = new Map();

	constructor(compiler, records) {
		super(compiler.checker, compiler.graph.files);
		this.compiler = compiler;
		for (const { node, base } of records.values()) {
			if (!base || ts.isIdentifier(base) && compiler.builtins.isGlobal(base, base.text)) continue;
			const parent = namedClass(compiler, base);
			if (!parent) { this.derived = undefined; return; }
			// A constant can have a wider type than its class. A place with the shown base then takes this class as well.
			const shown = compiler.checker.getBaseTypes(compiler.checker.getDeclaredTypeOfSymbol(compiler.checker.getTypeAtLocation(node).getSymbol()))
				.map(type => type.getSymbol()?.valueDeclaration);
			for (const item of new Set([parent, ...shown.filter(item => item && ts.isClassLike(item))])) {
				if (!this.derived.has(item)) this.derived.set(item, []);
				this.derived.get(item).push(node);
			}
		}
	}

	/**
	 * Whether the value is an instance of the class `shown`, whatever TypeScript
	 * joined before: `this` in a method of the class, or a name that nothing
	 * assigns again behind a test such as `pet instanceof Cat`.
	 */
	isProven(value, shown) {
		while (isWrapper(value)) value = value.expression;
		if (value.kind === K.ThisKeyword) {
			const holder = ts.findAncestor(value, node => ts.isFunctionLike(node) && !ts.isArrowFunction(node) || ts.isClassLike(node));
			return (holder === shown || holder?.parent === shown) && !this.lends();
		}
		if (!ts.isIdentifier(value) || !this.compiler.controlFlowLanguage.boundOnce(value)) return false;
		const symbol = this.compiler.resolveSymbol(value);
		// Whether the value has the class if the test gives this answer.
		const proves = (test, answer) => {
			while (isWrapper(test)) test = test.expression;
			if (ts.isPrefixUnaryExpression(test)) return test.operator === K.ExclamationToken && proves(test.operand, !answer);
			if (!ts.isBinaryExpression(test)) return false;
			if (test.operatorToken.kind === (answer ? K.AmpersandAmpersandToken : K.BarBarToken)) return proves(test.left, answer) || proves(test.right, answer);
			return answer && test.operatorToken.kind === K.InstanceOfKeyword && ts.isIdentifier(test.left) &&
				this.compiler.resolveSymbol(test.left) === symbol && namedClass(this.compiler, test.right) === shown;
		};
		for (let node = value; node.parent; node = node.parent) {
			const { parent } = node, operator = ts.isBinaryExpression(parent) && parent.right === node ? parent.operatorToken.kind : undefined;
			if (ts.isIfStatement(parent) && parent.expression !== node && proves(parent.expression, parent.thenStatement === node) ||
				ts.isConditionalExpression(parent) && parent.condition !== node && proves(parent.condition, parent.whenTrue === node) ||
				operator === K.AmpersandAmpersandToken && proves(parent.left, true) || operator === K.BarBarToken && proves(parent.left, false)) return true;
			// The code behind `if (!(pet instanceof Cat)) return;`. A declared function can run before it.
			if ((ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isCaseOrDefaultClause(parent)) && !ts.isFunctionDeclaration(node) &&
				parent.statements.slice(0, Math.max(0, parent.statements.indexOf(node)))
					.some(item => ts.isIfStatement(item) && leaves(item.thenStatement) && proves(item.expression, false))) return true;
		}
		return false;
	}
}
