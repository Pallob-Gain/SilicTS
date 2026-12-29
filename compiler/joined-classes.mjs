// SilicTS classes whose type can stand for another value. Project license not selected.
import ts from 'typescript';
import { contextualType } from './contextual-types.mjs';
import { isAccess, isFunction, items } from './effects.mjs';

const K = ts.SyntaxKind, F = ts.TypeFlags;
const unparen = node => { while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression; return node; };
const choices = new Set([K.BarBarToken, K.BarBarEqualsToken, K.QuestionQuestionToken, K.QuestionQuestionEqualsToken]);
const equality = new Set([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken]);
const EMPTY = F.Undefined | F.Null | F.Void | F.Never;
// A method can get another object as its receiver through these.
const LENDING = new Set(['call', 'apply', 'bind']);
// Programs stay far below both limits. A type that holds itself with other type arguments has no end.
const MAX_PAIRS = 200000, MAX_DEPTH = 64;

/**
 * Tells which values TypeScript can show as an instance of a class although they
 * are none. A place with a written type takes only values that belong there,
 * because the source check compares classes by name. TypeScript compares them
 * by shape. Where it joins several types, as in a list, a `?:` or two `return`
 * statements, it drops each one that fits another one. Then
 * `[{ u: new A() }, { u: new B() }]` is a list of `{ u: A }`, and a B can also
 * reach every other place for an A. A test such as `x === y` or
 * `x instanceof A` can drop the type of a value in the same way, and a call
 * behind the test can store another value. So a rule that takes the class of a
 * value from its type has to ask here first.
 */
export class Lookalikes {
	#find; #joins; #isLending; #known = new Map();
	/** `files` holds the modules of the program, and `find` makes the search in them. */
	constructor(files, find) { this.files = files.filter(file => !file.isDeclarationFile); this.#find = find; }
	/** What the types of the whole source hide. It also counts code that the program never runs. */
	static inSource(sound) { return new Lookalikes(sound.files, files => new Joins(sound.narrowing, files)); }

	// The search itself may not ask for its result. Then every answer has to count all values.
	get #found() {
		if (!this.#joins) { this.#joins = { isOpen: true }; this.#joins = this.#find(this.files); }
		return this.#joins;
	}
	#strangers(shown) {
		if (!this.#known.has(shown)) this.#known.set(shown, this.#found.strangers(shown));
		return this.#known.get(shown);
	}
	/** Whether an instance of a class or the record of a literal can be shown as an instance of `shown`, which it does not extend. With `isStatic` it is the class itself. */
	looksLike(node, shown, isStatic = false) {
		const found = this.#found;
		return found.isOpen || this.#strangers(shown).some(type => found.belongs(found.typeOf(node, isStatic), type));
	}
	/** Whether an instance of a class or the record of a literal can be in a place of the type. With `isStatic` it is the class itself. */
	belongs(node, type, isStatic = false) {
		const found = this.#found, own = !found.isOpen && found.classOf(type)?.valueDeclaration;
		return found.isOpen || found.belongs(found.typeOf(node, isStatic), type) || !!own && this.looksLike(node, own, isStatic);
	}
	/** Whether a value that is no instance of a class can be shown as one of `shown`, such as a record or a text. `accepts` selects the types of such values. */
	hidesOthers(shown, accepts = () => true) {
		const found = this.#found;
		return found.isOpen || this.#strangers(shown).some(type => !found.isInstance(type) && accepts(type));
	}
	/** The members with this name in values of the SDK that can be shown as an instance of `shown`, or undefined if they are not known. */
	builtins(shown, name) {
		const found = this.#found;
		return found.isOpen ? undefined : this.#strangers(shown).filter(type => !found.isInstance(type))
			.flatMap(type => found.checker.getPropertyOfType(found.checker.getApparentType(type), name)?.declarations ?? []).filter(node => node.getSourceFile().isDeclarationFile);
	}
	/** Whether the program can hand another receiver to a method. */
	lends() {
		const visit = node => (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && LENDING.has(node.text) || !!ts.forEachChild(node, visit);
		return this.#isLending ??= this.files.some(visit);
	}
}

export class Joins {
	/** The types whose values can be shown as an instance of a class that they do not belong to. */
	hidden = new Map();
	/** Whether some type has no end. Then every class counts. */
	isOpen = false;
	#classes = []; #found = { add: (node, type) => { if (!this.hidden.has(node)) this.hidden.set(node, new Set()); this.hidden.get(node).add(type); } };
	#seen = new Set(); #plain = new Map(); #count = 0; #depth = 0; #function; #tests = new Set(); #reads = [];
	/** `compiled` gives the node that the program runs for a source node. */
	constructor(narrowing, files, compiled = node => node) {
		this.narrowing = narrowing;
		this.checker = narrowing.checker;
		this.compiled = compiled;
		const collect = node => { if (ts.isClassLike(node)) this.#classes.push(node); ts.forEachChild(node, collect); };
		for (const file of files) collect(file);
		if (!this.#classes.length) return;
		for (const file of files) this.#visit(file);
		for (const node of this.#reads) this.#read(node);
	}
	/** The types that can stand behind a class. A value in a place for another class goes on with the instances of that class. */
	strangers(shown) {
		const result = new Set(), open = new Set([shown]);
		for (const node of open) for (const type of this.hidden.get(node) ?? []) if (!result.has(type)) {
			result.add(type);
			for (const other of this.hidden.keys()) if (this.belongs(this.typeOf(other), type)) open.add(other);
		}
		return [...result];
	}
	/** The type of an instance, of a class itself or of a new record. */
	typeOf(node, isStatic = false) {
		if (!ts.isClassLike(node)) return this.#typeAt(node);
		const symbol = this.#typeAt(node).symbol;
		return isStatic ? this.checker.getTypeOfSymbolAtLocation(symbol, node) : this.checker.getDeclaredTypeOfSymbol(symbol);
	}
	/** Whether a value can be one of `type`. A class takes only its own instances. For other types the names of the members are enough. */
	belongs(own, type) {
		const { checker } = this;
		if (own === type) return true;
		if (type.isUnionOrIntersection()) return type.types[type.isUnion() ? 'some' : 'every'](part => this.belongs(own, part));
		if (type.flags & F.Instantiable) { const bound = checker.getBaseConstraintOfType(type); return !bound || bound === type || this.belongs(own, bound); }
		if (type.flags & (F.Primitive | F.Void)) return false;
		if (this.classOf(type)) return this.#isInstance(own, this.classOf(type));
		if (type.getCallSignatures().length && !own.getCallSignatures().length || type.getConstructSignatures().length && !own.getConstructSignatures().length) return false;
		return type.getProperties().every(field => field.flags & ts.SymbolFlags.Optional || checker.getPropertyOfType(own, field.name));
	}

	// Types.
	#typeAt(node) { return this.checker.getTypeAtLocation(node); }
	/** The class whose instances a type describes. */
	classOf(type) { return (type.objectFlags | type.target?.objectFlags) & ts.ObjectFlags.Class ? type.symbol : undefined; }
	/** Whether a type describes the instances of a class of the program. */
	isInstance(type) { return !!this.classOf(type)?.declarations?.some(node => !node.getSourceFile().isDeclarationFile); }
	#basesOf(type) { return type.isClassOrInterface() || type.target?.isClassOrInterface() ? this.checker.getBaseTypes(type.target ?? type) : []; }
	/** Whether every value of a type is an instance of the class. An interface that extends the class describes other objects too. */
	#isInstance(type, symbol) {
		if (type.isIntersection()) return type.types.some(part => this.#isInstance(part, symbol));
		const own = this.classOf(type);
		return !!own && (own === symbol || this.#basesOf(type).some(base => this.#isInstance(base, symbol)));
	}
	/** Notes the value for a class and its base classes, except for those that it belongs to. */
	#hide(from, type, found) {
		const own = this.classOf(type);
		if (!own || this.#isInstance(from, own)) return;
		for (const declaration of own.declarations ?? []) if (ts.isClassLike(declaration)) found.add(declaration, from);
		for (const base of this.#basesOf(type)) for (const part of base.isIntersection() ? base.types : [base]) this.#hide(from, part, found);
	}
	// Any class within the limit of a type parameter can stand for it.
	#hideAll(from, parameter, found) {
		const limit = this.checker.getBaseConstraintOfType(parameter);
		for (const node of this.#classes) {
			const own = this.typeOf(node);
			if (!limit || limit === parameter || limit.flags & F.Unknown || own.typeParameters || this.checker.isTypeAssignableTo(own, limit)) this.#hide(from, own, found);
		}
	}
	/** Whether a type holds only scalars, also in its fields and elements. Then a join hides no class. */
	#isPlain(type) {
		if (!(type.flags & (F.StructuredOrInstantiable | F.NonPrimitive))) return true;
		if (this.#plain.has(type)) return this.#plain.get(type);
		// A type that contains itself.
		this.#plain.set(type, false);
		const { checker } = this, all = types => types.every(part => this.#isPlain(part));
		const result = type.isUnion() ? all(type.types) : this.#isList(type) ? all(checker.getTypeArguments(type)) :
			!!(type.flags & F.Object) && !this.classOf(type) && !type.getCallSignatures().length && !type.getConstructSignatures().length &&
			!checker.getIndexInfosOfType(type).length && all(type.getProperties().map(field => checker.getTypeOfSymbol(field)));
		this.#plain.set(type, result);
		return result;
	}
	#isList(type) { return this.checker.isArrayType(type) || this.checker.isTupleType(type); }
	/** What an element of a list or a value of a dictionary can be, or undefined. */
	#item(type) {
		const { checker } = this, types = this.#isList(type) ? checker.getTypeArguments(type) : checker.getIndexInfosOfType(type).map(info => info.type);
		return types.length ? checker.getUnionType([...types]) : undefined;
	}
	/** The element that a spread takes out of a value, or undefined. */
	#element(type) {
		const { checker } = this;
		const result = (owner, name) => {
			const member = checker.getApparentType(owner).getProperties().find(field => name.test(field.name));
			return member && checker.getTypeOfSymbol(member).getCallSignatures()[0]?.getReturnType();
		};
		const elements = items(type).map(part => {
			if (this.#isList(part)) return this.#item(part) ?? checker.getNeverType();
			const iterator = result(part, /^__@iterator/), step = iterator && result(iterator, /^next$/);
			const values = step ? items(step).map(item => checker.getPropertyOfType(item, 'value')) : [];
			return values.length && values.every(Boolean) ? checker.getUnionType(values.map(value => checker.getTypeOfSymbol(value))) : undefined;
		});
		return elements.every(Boolean) ? checker.getUnionType(elements) : undefined;
	}

	/**
	 * Follows a value of the type `from` into a place that shows the type `to`
	 * and notes it for each class that it does not belong to, at every depth. A
	 * place inside of an existing object can also store, so there the value of
	 * the place has to belong to `from` as well. `literal` is the new object
	 * that the value is. Nobody else reads its fields.
	 */
	#compare(from, to, literal, found = this.#found, seen = [this.#seen]) {
		if (from === to || this.isOpen || to.flags & (F.Any | F.Unknown) || from.flags & (EMPTY | F.Any)) return;
		if (from.isUnion()) return from.types.forEach(part => this.#compare(part, to, literal, found, seen));
		if (to.isUnion()) return this.#choose(from, to, literal, found, seen);
		if (to.flags & F.TypeParameter && to.isThisType) {
			const own = this.checker.getBaseConstraintOfType(to);
			return own && own !== to && this.#compare(from, own, literal, found, seen);
		}
		if (to.flags & F.InstantiableNonPrimitive) return this.#hideAll(from, to, found);
		const bound = from.flags & F.Instantiable ? this.checker.getBaseConstraintOfType(from) : undefined;
		if (bound && bound !== from && !(bound.flags & F.Unknown)) return this.#compare(bound, to, literal, found, seen);
		if (to.isIntersection()) return to.types.forEach(part => this.#compare(from, part, literal, found, seen));
		if (!(to.flags & F.Object)) return;
		// A text or a type parameter without a limit has no members to compare.
		if (!(from.flags & F.StructuredType)) return this.#hide(from, to, found);
		const key = from.id + ' ' + to.id;
		if (!literal && seen.some(list => list.has(key))) return;
		if (++this.#count > MAX_PAIRS || this.#depth > MAX_DEPTH) { this.isOpen = true; return; }
		if (!literal) seen.at(-1).add(key);
		this.#depth++;
		const read = (a, b, inner) => this.#compare(a, b, inner, found, seen);
		this.#hide(from, to, found);
		this.#members(from, to, literal, read, (a, b, inner) => {
			read(a, b, inner);
			if (!literal) read(b, a);
		});
		this.#depth--;
	}
	/** The value belongs to one part of a union. A part that hides nothing is the right one. */
	#choose(from, to, literal, found, seen) {
		if (to.types.includes(from)) return;
		const parts = to.types.filter(part => part.flags & F.StructuredOrInstantiable), fitting = parts.filter(part => this.checker.isTypeAssignableTo(from, part));
		const hidden = [];
		if (!(from.flags & F.StructuredOrInstantiable) && to.types.some(part => !(part.flags & F.StructuredOrInstantiable) && this.checker.isTypeAssignableTo(from, part))) return;
		for (const part of fitting.length ? fitting : parts) {
			const own = [], pairs = new Set();
			this.#compare(from, part, literal, { add: (node, type) => own.push([node, type]) }, [...seen, pairs]);
			if (!own.length) { for (const pair of pairs) seen.at(-1).add(pair); return; }
			hidden.push(...own);
		}
		for (const [node, type] of hidden) found.add(node, type);
	}
	#members(from, to, literal, read, both) {
		const { checker } = this, args = type => checker.getTypeArguments(type);
		if (this.#isList(from) && this.#isList(to)) {
			if (literal?.elements?.every(value => !ts.isSpreadElement(value)))
				return literal.elements.forEach((value, i) => read(this.#typeAt(value), checker.isTupleType(to) && args(to)[i] || this.#item(to) || to, newObject(value)));
			const pair = to.target.readonly || to.symbol?.name === 'ReadonlyArray' ? read : both;
			if (checker.isTupleType(from) && checker.isTupleType(to) && args(from).length === args(to).length) return args(from).forEach((slot, i) => pair(slot, args(to)[i]));
			const [a, b] = [from, to].map(type => this.#item(type));
			return a && b && pair(a, b);
		}
		const [given, shown] = [from, to].map(type => checker.getPromisedTypeOfPromise(type));
		if (given && shown) return read(given, shown);
		// The members of one generic type differ only in its type arguments.
		if (from.target && from.target === to.target) return from.target.typeParameters?.forEach((parameter, i) => both(args(from)[i], args(to)[i]));
		const values = new Map((literal?.properties ?? []).map(field => [field.name?.text, field.initializer && unparen(field.initializer)]));
		for (const field of checker.getPropertiesOfType(to)) {
			const source = checker.getPropertyOfType(from, field.name);
			if (source && source !== field) (isWritable(field) ? both : read)(checker.getTypeOfSymbol(source), checker.getTypeOfSymbol(field), newObject(values.get(field.name)));
		}
		for (const { keyType, type, isReadonly } of checker.getIndexInfosOfType(to)) {
			const index = checker.getIndexInfosOfType(from).find(info => checker.isTypeAssignableTo(keyType, info.keyType)), pair = isReadonly ? read : both;
			if (index) pair(index.type, type); else for (const field of checker.getPropertiesOfType(from)) pair(checker.getTypeOfSymbol(field), type);
		}
		for (const kind of [ts.SignatureKind.Call, ts.SignatureKind.Construct]) {
			const sources = checker.getSignaturesOfType(from, kind), signatures = checker.getSignaturesOfType(to, kind);
			for (const [i, signature] of signatures.entries()) for (const source of sources.length === signatures.length ? [sources[i]] : sources) this.#signature(source, signature, read);
		}
	}
	// A caller of the shown function gives arguments for its parameters.
	#signature(source, shown, read) {
		read(source.getReturnType(), shown.getReturnType());
		for (const i of source.parameters.keys()) {
			const own = this.#parameter(source, i), given = this.#parameter(shown, i);
			if (own && given) read(given, own);
		}
	}
	#parameter({ parameters }, index) {
		const parameter = parameters[Math.min(index, parameters.length - 1)], type = parameter && this.checker.getTypeOfSymbol(parameter);
		if (!parameter?.valueDeclaration?.dotDotDotToken) return index < parameters.length ? type : undefined;
		return this.checker.isTupleType(type) && this.checker.getTypeArguments(type)[index - parameters.length + 1] || this.#item(type) || type;
	}

	// Places where TypeScript joins types.
	#join(type, values, typeOf = value => this.#typeAt(value)) {
		if (type && this.#isPlain(type)) return;
		for (const value of values) {
			const own = type && typeOf(value);
			if (own) this.#compare(own, this.#place(value) ?? type, newObject(value)); else this.isOpen = true;
		}
	}
	/** The type of the place that takes a value, if no reader can see the type of the expression itself. */
	#place(node) {
		if (!this.#isTaken(node)) return;
		const { parent } = node, type = contextualType(this.checker, ts.isSpreadElement(node) ? parent : node);
		return type && !(type.flags & F.Any) ? ts.isSpreadElement(node) ? this.#item(this.checker.getNonNullableType(type)) : type : undefined;
	}
	// `const list: Shape[][] = [[new Square()], [new Circle()]]` shows a Shape to every reader.
	#isTaken(node) {
		const { parent } = node, isUp = ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isConditionalExpression(parent) && parent.condition !== node ||
			ts.isBinaryExpression(parent) && (parent.operatorToken.kind === K.QuestionQuestionToken || parent.operatorToken.kind === K.BarBarToken || parent.right === node && parent.operatorToken.kind === K.AmpersandAmpersandToken) ||
			ts.isPropertyAssignment(parent) && parent.initializer === node || ts.isSpreadElement(parent) || ts.isArrayLiteralExpression(parent) || ts.isObjectLiteralExpression(parent);
		if (isUp) return !ts.isSpreadElement(parent) && this.#isTaken(parent);
		// A variable shows only the members of its type that fit the value.
		const shows = type => items(type).every(part => part.flags & (F.Primitive | F.Void) || items(this.#typeAt(node)).some(own => this.checker.isTypeAssignableTo(own, part)));
		if (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isPropertyDeclaration(parent)) return parent.initializer === node && !!parent.type && shows(this.checker.getTypeFromTypeNode(parent.type));
		if (ts.isBinaryExpression(parent)) return parent.right === node && parent.operatorToken.kind === K.EqualsToken && ts.isExpressionStatement(parent.parent) && isAccessOrName(parent.left) &&
			shows(this.checker.getTypeAtLocation(parent.left));
		if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return parent.expression !== node;
		if (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) return !ts.isConstTypeReference(parent.type);
		if (ts.isJsxExpression(parent)) return ts.isJsxAttribute(parent.parent);
		const owner = ts.isArrowFunction(parent) && parent.body === node ? parent : ts.isReturnStatement(parent) ? ts.findAncestor(parent, isFunction) : undefined;
		return !!owner && !owner.asteriskToken && (!!owner.type || (ts.isArrowFunction(owner) || ts.isFunctionExpression(owner) && !owner.name) && this.#isTaken(owner));
	}
	#list(node) {
		const type = this.#typeAt(node), values = node.elements.filter(item => !ts.isOmittedExpression(item));
		if (values.length > 1 && this.checker.isArrayType(type))
			this.#join(this.#item(type), values, item => ts.isSpreadElement(item) ? this.#element(this.#typeAt(item.expression)) : this.#typeAt(item));
	}
	// The u of { ...first, ...second } joins both types if the second one is optional.
	#spread(node) {
		const { checker } = this;
		if (node.properties.some(ts.isSpreadAssignment)) for (const field of this.#typeAt(node).getProperties()) {
			const type = checker.getTypeOfSymbol(field);
			for (const part of this.#isPlain(type) ? [] : [...node.properties].reverse()) {
				const isSpread = ts.isSpreadAssignment(part);
				const source = isSpread ? checker.getPropertyOfType(this.#typeAt(part.expression), field.name) : part.name?.text === field.name && checker.getSymbolAtLocation(part.name);
				if (source) this.#compare(checker.getTypeOfSymbol(source), type);
				if (source && !(isSpread && source.flags & ts.SymbolFlags.Optional)) break;
			}
		}
	}
	// A default in a pattern stands beside the value that it replaces.
	#default(node) {
		const { checker } = this, owner = this.#typeAt(node.parent), type = this.#typeAt(node.name), key = this.narrowing.key(node, node.parent.elements.indexOf(node));
		if (this.#isPlain(type)) return;
		const field = key !== undefined && checker.getPropertyOfType(owner, key), source = field ? checker.getTypeOfSymbol(field) : this.#item(owner);
		this.#join(type, [node.initializer, node], value => value === node ? source : this.#typeAt(value));
	}
	// One call of (k ? a : b).get() runs one of several methods.
	#call(node) {
		const signature = this.checker.getResolvedSignature(node), shown = signature?.compositeSignatures ? signature : signature?.target;
		for (const part of shown?.compositeSignatures ?? []) this.#signature(part, shown, (from, to) => this.#compare(from, to));
	}
	#body(node) {
		const outer = this.#function, own = this.#function = { returns: [], yields: [] }, { checker } = this;
		if (node.body && !ts.isBlock(node.body)) own.returns.push(node.body);
		ts.forEachChild(node, child => this.#visit(child));
		this.#function = outer;
		if (node.type || !own.returns.length && !own.yields.length) return;
		const signature = checker.getSignatureFromDeclaration(node), result = signature.getReturnType();
		if (node.asteriskToken) {
			// Generator<yielded, returned, sent>.
			const [yielded, returned] = checker.getTypeArguments(result);
			this.#join(yielded, own.yields, value => value.parent.asteriskToken ? this.#element(this.#typeAt(value)) : this.#typeAt(value));
			this.#join(returned, own.returns);
		} else if (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Async) this.#join(checker.getAwaitedType(result), own.returns, value => checker.getAwaitedType(this.#typeAt(value)));
		else this.#join(result, own.returns);
		// For x => x instanceof A TypeScript finds the type that the test shows, and filter() makes a list of it.
		const tested = result.flags & F.Boolean && checker.getTypePredicateOfSignature(signature), parameter = tested?.type && node.parameters[tested.parameterIndex];
		if (parameter) for (const type of this.narrowing.passing(node, parameter)) this.#compare(type, tested.type);
	}

	// After `if (i instanceof A) log();` TypeScript joins the A of that branch
	// with the declared I of the other one. The flow of the source check tells
	// what the value can be. It is only asked for a value that some test reads.
	/** The text that all reads of one variable, field or element share, or undefined. */
	#name(node) {
		node = unparen(node);
		// A test of (v = next()) also tells the type of v.
		if (ts.isSatisfiesExpression(node)) return this.#name(node.expression);
		if (ts.isBinaryExpression(node)) return ts.isAssignmentOperator(node.operatorToken.kind) ? this.#name(node.left) : node.operatorToken.kind === K.CommaToken ? this.#name(node.right) : undefined;
		return this.#text(this.narrowing.reference(node));
	}
	#text(reference) { return reference && [reference.root, ...reference.steps].map(step => typeof step === 'string' ? step : '#' + ts.getSymbolId(step)).join(); }
	#note(node) {
		const name = this.#name(node);
		if (name) this.#tests.add(name);
	}
	/** Notes a comparison. It keeps only the types that TypeScript can compare with the other side, also of the record around a field. */
	#compared(node, other) {
		if (this.#isPlain(this.#typeAt(node)) || this.#isPlain(this.#typeAt(other))) return;
		for (let at of [node, other]) {
			this.#note(at);
			at = unparen(at);
			const declaration = ts.isIdentifier(at) ? this.checker.getSymbolAtLocation(at)?.valueDeclaration : undefined, source = declaration && this.narrowing.earlier(at);
			for (const access of [at, source]) if (access && isAccess(access)) this.#note(access.expression);
			// const { kind, item } = event: a test of the kind tells the type of the item.
			const names = declaration && (ts.isBindingElement(declaration) || ts.isParameter(declaration)) ? declaration.parent.elements ?? declaration.parent.parameters : [];
			for (const { name } of names) if (name && ts.isIdentifier(name)) this.#note(name);
			if (declaration && ts.isBindingElement(declaration) && ts.isVariableDeclaration(declaration.parent.parent) && declaration.parent.parent.initializer) this.#note(declaration.parent.parent.initializer);
		}
	}
	#read(node) {
		const isPattern = ts.isBindingElement(node), read = isPattern ? this.narrowing.patternRead(node) : { reference: this.narrowing.reference(node) };
		if (this.isOpen || !read?.reference) return;
		const shown = this.#typeAt(isPattern ? node.name : node);
		if (this.#isPlain(shown)) return;
		const declared = read.declared ?? this.narrowing.declared(node), parts = items(shown);
		const dropped = declared.filter(part => !parts.includes(part) && !(part.flags & EMPTY) && this.#hides(part, shown));
		if (!dropped.length) return;
		if (this.#tests.has(this.#text(read.reference))) for (const type of this.narrowing.view(read.node ?? node, isPattern ? read : undefined)) this.#compare(type, shown);
		// The source check refuses another class behind an outdated test, but it accepts a record.
		for (const type of this.narrowing.isChecked ? this.narrowing.returning(read.node ?? node, isPattern ? read : undefined) : this.narrowing.changes(read.reference) ? dropped : [])
			if (!this.classOf(type) && this.narrowing.covers(shown, type)) this.#compare(type, shown);
	}
	/** Whether a place of the type `to` shows a class for a value of the type `from` that does not belong to it. */
	#hides(from, to) {
		let hides = false;
		this.#compare(from, to, undefined, { add: () => { hides = true; } }, [new Set()]);
		return hides;
	}

	#visit(node) {
		if (this.isOpen || !(node = this.compiled(node)) || ts.isTypeNode(node)) return;
		if (ts.isFunctionLike(node)) return this.#body(node);
		if (ts.isReturnStatement(node)) { if (node.expression) this.#function?.returns.push(node.expression); }
		else if (ts.isYieldExpression(node)) { if (node.expression) this.#function?.yields.push(node.expression); }
		else if (ts.isConditionalExpression(node)) this.#join(this.#typeAt(node), [node.whenTrue, node.whenFalse]);
		else if (ts.isBinaryExpression(node)) {
			const { kind } = node.operatorToken;
			if (choices.has(kind)) this.#join(this.#typeAt(node), [node.left, node.right]);
			else if (equality.has(kind)) this.#compared(node.left, node.right);
			else if (kind === K.InstanceOfKeyword) this.#note(node.left);
			else if (kind === K.InKeyword) this.#note(node.right);
		} else if (ts.isCaseClause(node)) this.#compared(node.parent.parent.expression, node.expression);
		else if (ts.isArrayLiteralExpression(node)) this.#list(node);
		else if (ts.isObjectLiteralExpression(node)) this.#spread(node);
		else if (ts.isBindingElement(node) && node.initializer) this.#default(node);
		else if (ts.isCallExpression(node)) {
			this.#call(node);
			const signature = this.checker.getResolvedSignature(node), predicate = signature && this.checker.getTypePredicateOfSignature(signature);
			const tested = predicate?.type && (predicate.parameterIndex === undefined ? isAccess(node.expression) && node.expression.expression : node.arguments[predicate.parameterIndex]);
			if (tested) this.#note(tested);
		}
		if (node.flowNode && (ts.isIdentifier(node) || isAccess(node) || ts.isBindingElement(node) && ts.isIdentifier(node.name) && !node.dotDotDotToken)) this.#reads.push(node);
		ts.forEachChild(node, child => this.#visit(child));
	}
}
const isAccessOrName = node => isAccess(node) || ts.isIdentifier(node);
/** The new object that an expression is, or undefined. */
function newObject(node) {
	const value = node && unparen(node);
	return value && (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value)) ? value : undefined;
}
function isWritable(symbol) {
	if (symbol.flags & ts.SymbolFlags.Accessor) return !!(symbol.flags & ts.SymbolFlags.SetAccessor);
	return !!(symbol.flags & ts.SymbolFlags.Property) && !(ts.getCheckFlags(symbol) & ts.CheckFlags.Readonly) && !(ts.getDeclarationModifierFlagsFromSymbol(symbol) & ts.ModifierFlags.Readonly);
}
