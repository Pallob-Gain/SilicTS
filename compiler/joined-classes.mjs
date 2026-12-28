// SilicTS classes whose type can stand for another value. Project license not selected.
import ts from 'typescript';
import { items } from './effects.mjs';
import { compiledNode } from './reachability.mjs';

const K = ts.SyntaxKind, F = ts.TypeFlags;
const unparen = node => { while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression; return node; };
const choices = new Set([K.BarBarToken, K.BarBarEqualsToken, K.QuestionQuestionToken, K.QuestionQuestionEqualsToken]);
// Programs stay far below both limits. A type that holds itself with other type arguments has no end.
const MAX_PAIRS = 200000, MAX_DEPTH = 64;
const known = new WeakMap();

/**
 * Tells of the declaration of a class whether its type can stand for a value of
 * another class. A place with a written type takes only values that belong
 * there, because the source check compares classes by name. TypeScript compares
 * them by shape. Where it joins several types, as in a list, a `?:` or two
 * `return` statements, it drops each one that fits another one. Then
 * `[{ u: new A() }, { u: new B() }]` is a list of `{ u: A }`, and a B can also
 * reach every other place for an A. So a rule that takes the class of a value
 * from its type has to ask here first.
 */
export function joinedClasses(compiler) {
	return declaration => {
		if (!known.has(compiler)) known.set(compiler, new Joins(compiler));
		const { classes, isOpen } = known.get(compiler);
		return isOpen || classes.has(declaration);
	};
}

class Joins {
	/** The declarations of the classes and of their base classes. */
	classes = new Set();
	/** Whether some type has no end. Then every class counts. */
	isOpen = false;
	#seen = new Set(); #plain = new Map(); #count = 0; #depth = 0; #function; #tests = new Map(); #reads = [];
	constructor(compiler) {
		this.compiler = compiler;
		this.checker = compiler.checker;
		for (const file of compiler.graph.files) this.#visit(file);
		if (this.#tests.size) for (const node of this.#reads) this.#read(node);
	}

	// Types.
	#typeAt(node) { return this.checker.getTypeAtLocation(node); }
	#classOf(type) { return (type.objectFlags | type.target?.objectFlags) & ts.ObjectFlags.Class ? type.symbol : undefined; }
	#basesOf(type) { return type.isClassOrInterface() || type.target?.isClassOrInterface() ? this.checker.getBaseTypes(type.target ?? type) : []; }
	/** Whether every value of a type is an instance of the class. An interface that extends the class describes other objects too. */
	#isInstance(type, symbol) {
		if (type.isIntersection()) return type.types.some(part => this.#isInstance(part, symbol));
		const own = this.#classOf(type);
		return !!own && (own === symbol || this.#basesOf(type).some(base => this.#isInstance(base, symbol)));
	}
	#hide(type, classes) {
		for (const declaration of this.#classOf(type)?.declarations ?? []) classes.add(declaration);
		for (const base of this.#classOf(type) ? this.#basesOf(type) : []) for (const part of base.isIntersection() ? base.types : [base]) this.#hide(part, classes);
	}
	#extendsClass(type) { return this.#basesOf(type).some(base => this.#classOf(base) || this.#extendsClass(base)); }
	/** Whether a type holds only scalars, also in its fields and elements. Then a join hides no class. */
	#isPlain(type) {
		if (!(type.flags & (F.StructuredOrInstantiable | F.NonPrimitive))) return true;
		if (this.#plain.has(type)) return this.#plain.get(type);
		// A type that contains itself.
		this.#plain.set(type, false);
		const { checker } = this, all = types => types.every(part => this.#isPlain(part));
		const result = type.isUnion() ? all(type.types) : this.#isList(type) ? all(checker.getTypeArguments(type)) :
			!!(type.flags & F.Object) && !this.#classOf(type) && !type.getCallSignatures().length && !type.getConstructSignatures().length &&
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
	 * and adds each class that the value does not belong to, at every depth. A
	 * place inside of an existing object can also store, so there the value of
	 * the place has to belong to `from` as well. `literal` is the new object
	 * that the value is. Nobody else reads its fields.
	 */
	#compare(from, to, literal, classes = this.classes, seen = [this.#seen]) {
		if (from === to || this.isOpen || to.flags & (F.Any | F.Unknown | F.Instantiable) || !(from.flags & F.StructuredOrInstantiable)) return;
		if (from.isUnion()) return from.types.forEach(part => this.#compare(part, to, literal, classes, seen));
		if (from.flags & F.Instantiable) {
			const bound = this.checker.getBaseConstraintOfType(from);
			return bound && this.#compare(bound, to, literal, classes, seen);
		}
		if (to.isUnion()) return this.#choose(from, to, literal, classes, seen);
		if (to.isIntersection()) return to.types.forEach(part => this.#compare(from, part, literal, classes, seen));
		const key = from.id + (literal ? '!' : ' ') + to.id;
		if (!(to.flags & F.Object) || seen.some(list => list.has(key))) return;
		if (++this.#count > MAX_PAIRS || this.#depth > MAX_DEPTH) { this.isOpen = true; return; }
		seen.at(-1).add(key);
		this.#depth++;
		const own = this.#classOf(to), read = (a, b, inner) => this.#compare(a, b, inner, classes, seen);
		if (own && !this.#isInstance(from, own)) this.#hide(to, classes);
		this.#members(from, to, literal, read, (a, b, inner) => {
			read(a, b, inner);
			if (!literal) read(b, a);
		});
		this.#depth--;
	}
	/** The value belongs to one part of a union. A part that hides no class is the right one. */
	#choose(from, to, literal, classes, seen) {
		if (to.types.includes(from)) return;
		const parts = to.types.filter(part => part.flags & F.StructuredOrInstantiable), fitting = parts.filter(part => this.checker.isTypeAssignableTo(from, part));
		const hidden = new Set();
		for (const part of fitting.length ? fitting : parts) {
			const own = new Set(), pairs = new Set();
			this.#compare(from, part, literal, own, [...seen, pairs]);
			if (!own.size) { for (const pair of pairs) seen.at(-1).add(pair); return; }
			for (const node of own) hidden.add(node);
		}
		for (const node of hidden) classes.add(node);
	}
	#members(from, to, literal, read, both) {
		const { checker } = this, args = type => checker.getTypeArguments(type);
		if (this.#isList(from) && this.#isList(to)) {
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
			if (own) this.#compare(own, type, newObject(value)); else this.isOpen = true;
		}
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
		const { checker } = this, owner = this.#typeAt(node.parent), type = this.#typeAt(node.name), key = this.#key(node);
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
		const result = checker.getSignatureFromDeclaration(node).getReturnType();
		if (node.asteriskToken) {
			// Generator<yielded, returned, sent>.
			const [yielded, returned] = checker.getTypeArguments(result);
			this.#join(yielded, own.yields, value => value.parent.asteriskToken ? this.#element(this.#typeAt(value)) : this.#typeAt(value));
			this.#join(returned, own.returns);
		} else if (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Async) this.#join(checker.getAwaitedType(result), own.returns, value => checker.getAwaitedType(this.#typeAt(value)));
		else this.#join(result, own.returns);
	}

	// After `if (i instanceof A) log();` TypeScript joins the A of that branch
	// with the declared I of the other one.
	/** The name of a field or element, or undefined. */
	#key(node) {
		if (ts.isBindingElement(node)) {
			if (ts.isArrayBindingPattern(node.parent)) return String(node.parent.elements.indexOf(node));
			const name = node.propertyName ?? node.name;
			return ts.isComputedPropertyName(name) ? this.#constant(name.expression) : name.text;
		}
		return ts.isPropertyAccessExpression(node) ? node.name.text : this.#constant(node.argumentExpression);
	}
	#constant(node) { const { value } = this.#typeAt(node); return value === undefined ? undefined : String(value); }
	#variable(symbol) { return symbol && '#' + ts.getSymbolId(symbol) + ';'; }
	/** The text that all reads of one variable, field or element share, or undefined. */
	#place(node) {
		const { checker } = this;
		if (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) return ts.isIdentifier(node.name) ? this.#variable(checker.getSymbolAtLocation(node.name)) : undefined;
		node = unparen(node);
		// A test of (v = next()) also tells the type of v.
		if (ts.isSatisfiesExpression(node)) return this.#place(node.expression);
		if (ts.isBinaryExpression(node)) return ts.isAssignmentOperator(node.operatorToken.kind) ? this.#place(node.left) : node.operatorToken.kind === K.CommaToken ? this.#place(node.right) : undefined;
		if (node.kind === K.ThisKeyword) return 'this;';
		if (ts.isIdentifier(node)) return this.#variable(ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node));
		if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
		const owner = this.#place(node.expression), key = this.#key(node) ?? (ts.isIdentifier(node.argumentExpression) ? this.#place(node.argumentExpression) : undefined);
		return owner && key && owner + key + ';';
	}
	/** The place that a name of a pattern reads, as in `const { v } = this`. */
	#source(node) {
		const { parent } = node.parent, key = this.#key(node);
		const owner = ts.isBindingElement(parent) ? this.#source(parent) : ts.isVariableDeclaration(parent) && parent.initializer ? this.#place(parent.initializer) : undefined;
		return owner && key && owner + key + ';';
	}
	/** The value that a call tests, and the type that it can prove. */
	#asserted(call) {
		const signature = this.checker.getResolvedSignature(call), predicate = signature && this.checker.getTypePredicateOfSignature(signature), value = predicate?.type && call.arguments[predicate.parameterIndex];
		return value ? { value, type: predicate.type } : undefined;
	}
	/** Notes a value whose type a test changes. A function such as isA(value) drops all types of this shape where it is false. */
	#test(node, isShape) {
		const place = this.#place(node);
		if (place) this.#tests.set(place, isShape || this.#tests.get(place));
	}
	/** Whether a test with this result leaves no value of the type `part` that the type `shown` hides. */
	#settles(test, result, place, part, shown) {
		const next = (node, same = result) => this.#settles(node, same, place, part, shown);
		test = unparen(test);
		if (ts.isPrefixUnaryExpression(test) && test.operator === K.ExclamationToken) return next(test.operand, !result);
		if (ts.isBinaryExpression(test) && test.operatorToken.kind === (result ? K.AmpersandAmpersandToken : K.BarBarToken)) return next(test.left) || next(test.right);
		let tested;
		if (ts.isBinaryExpression(test) && test.operatorToken.kind === K.InstanceOfKeyword && this.#place(test.left) === place) {
			const prototype = this.#typeAt(test.right).getProperty('prototype');
			tested = prototype && this.checker.getTypeOfSymbol(prototype);
		} else if (ts.isCallExpression(test)) {
			const asserted = this.#asserted(test);
			if (asserted && this.#place(asserted.value) === place) tested = asserted.type;
		}
		if (!tested) return false;
		return result ? !this.#hidden(tested, shown).size : this.#classOf(tested) ? this.#isInstance(part, this.#classOf(tested)) : this.#isList(tested) && this.#isList(part);
	}
	/** The classes that a value of the type `from` does not belong to in a place of the type `to`. */
	#hidden(from, to) {
		const classes = new Set();
		this.#compare(from, to, undefined, classes, [new Set()]);
		return classes;
	}
	/** Whether a test on every way to this read settles the type. The binder of TypeScript has connected the ways. */
	#isSettled(node, place, part, shown) {
		const flags = ts.FlowFlags, open = [node.flowNode], seen = new Set();
		while (open.length) {
			const flow = open.pop();
			if (!flow) return false;
			if (seen.has(flow) || flow.flags & flags.Unreachable) continue;
			seen.add(flow);
			if (flow.flags & flags.Label) { open.push(...flow.antecedent ?? []); continue; }
			// A function also reads the variables around it.
			if (flow.flags & flags.Start) { open.push(ts.isIdentifier(node) ? flow.node?.flowNode : undefined); continue; }
			if (flow.flags & flags.Assignment) {
				const written = this.#place(flow.node), { parent } = flow.node, value = ts.isVariableDeclaration(flow.node) ? flow.node.initializer :
					ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.EqualsToken && parent.left === flow.node ? parent.right : undefined;
				if (written === place && value && !this.#hidden(this.#typeAt(value), shown).size) continue;
				if (!written || place.includes(written)) return false;
			}
			if (flow.flags & flags.Condition && this.#settles(flow.node, !!(flow.flags & flags.TrueCondition), place, part, shown) ||
				flow.flags & flags.Call && this.#settles(flow.node, true, place, part, shown)) continue;
			open.push(flow.antecedent);
		}
		return true;
	}
	#read(node) {
		const isPattern = ts.isBindingElement(node), place = isPattern ? this.#source(node) : this.#place(node), { checker } = this;
		if (this.isOpen || !this.#tests.has(place)) return;
		const owner = isPattern ? this.#typeAt(node.parent) : ts.isIdentifier(node) ? undefined : checker.getNonNullableType(this.#typeAt(node.expression));
		const key = owner && this.#key(node), symbol = !owner ? ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node) :
			key !== undefined && checker.getPropertyOfType(owner, key);
		const shown = this.#typeAt(isPattern ? node.name : node), declared = symbol ? checker.getTypeOfSymbol(symbol) : owner && this.#item(owner);
		if (!declared) { this.isOpen = true; return; }
		for (const part of items(declared)) {
			if (items(shown).includes(part) || !(part.flags & F.StructuredOrInstantiable)) continue;
			// Another type has left through a test of its fields. An interface
			// leaves with the class that it extends, although its values stay.
			const isDropped = this.#tests.get(place) || !this.#classOf(part) && this.#extendsClass(part) || items(shown).some(type => checker.isTypeAssignableTo(part, type));
			const hidden = isDropped ? this.#hidden(part, shown) : new Set();
			if (hidden.size && !this.#isSettled(node, place, part, shown)) for (const own of hidden) this.classes.add(own);
		}
	}

	#visit(node) {
		if (this.isOpen || !(node = compiledNode(this.compiler, node)) || ts.isTypeNode(node)) return;
		if (ts.isFunctionLike(node)) return this.#body(node);
		if (ts.isReturnStatement(node)) { if (node.expression) this.#function?.returns.push(node.expression); }
		else if (ts.isYieldExpression(node)) { if (node.expression) this.#function?.yields.push(node.expression); }
		else if (ts.isConditionalExpression(node)) this.#join(this.#typeAt(node), [node.whenTrue, node.whenFalse]);
		else if (ts.isBinaryExpression(node)) {
			const { kind } = node.operatorToken;
			if (choices.has(kind)) this.#join(this.#typeAt(node), [node.left, node.right]);
			else if (kind === K.InstanceOfKeyword) this.#test(node.left);
			else if (kind === K.InKeyword) this.#test(node.right);
		} else if (ts.isArrayLiteralExpression(node)) this.#list(node);
		else if (ts.isObjectLiteralExpression(node)) this.#spread(node);
		else if (ts.isBindingElement(node) && node.initializer) this.#default(node);
		else if (ts.isCallExpression(node)) {
			this.#call(node);
			const asserted = this.#asserted(node);
			if (asserted) this.#test(asserted.value, !!this.#classOf(asserted.type));
		}
		if (node.flowNode && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isBindingElement(node) && ts.isIdentifier(node.name) && !node.dotDotDotToken)) this.#reads.push(node);
		ts.forEachChild(node, child => this.#visit(child));
	}
}
/** The new object that an expression is, or undefined. */
function newObject(node) {
	const value = node && unparen(node);
	return value && (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value)) ? value : undefined;
}
function isWritable(symbol) {
	if (symbol.flags & ts.SymbolFlags.Accessor) return !!(symbol.flags & ts.SymbolFlags.SetAccessor);
	return !!(symbol.flags & ts.SymbolFlags.Property) && !(ts.getCheckFlags(symbol) & ts.CheckFlags.Readonly) && !(ts.getDeclarationModifierFlagsFromSymbol(symbol) & ts.ModifierFlags.Readonly);
}
