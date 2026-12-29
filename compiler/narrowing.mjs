// SilicTS validity of TypeScript's flow narrowing. Project license not selected.
import ts from 'typescript';
import { bare, Effects, isAccess, isFunction, isStep, isTarget, isWrite, items } from './effects.mjs';
import { readsLength } from './length-keys.mjs';
import { presentType } from './optional-types.mjs';

const K = ts.SyntaxKind;
const unparen = node => { while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression; return node; };
const functionOwner = node => ts.findAncestor(node.parent, isFunction);
const choices = new Map([[K.AmpersandAmpersandToken, '&&'], [K.BarBarToken, '||'], [K.QuestionQuestionToken, '??']]);
const logicalStores = new Map([[K.AmpersandAmpersandEqualsToken, '&&'], [K.BarBarEqualsToken, '||'], [K.QuestionQuestionEqualsToken, '??']]);
/** The operator of a choice, also of one that stores its result. */
const choiceOf = node => ts.isBinaryExpression(node) ? choices.get(node.operatorToken.kind) ?? logicalStores.get(node.operatorToken.kind) : undefined;
const isChoice = node => ts.isBinaryExpression(node) && choices.has(node.operatorToken.kind);
const isStore = node => ts.isBinaryExpression(node) && node.operatorToken.kind === K.EqualsToken;
const isPattern = node => ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node);
const isNot = node => ts.isPrefixUnaryExpression(node) && node.operator === K.ExclamationToken;
const equality = new Map([[K.EqualsEqualsEqualsToken, [true, false]], [K.ExclamationEqualsEqualsToken, [false, false]], [K.EqualsEqualsToken, [true, true]], [K.ExclamationEqualsToken, [false, true]]]);
const isComparison = node => ts.isBinaryExpression(node) && equality.has(node.operatorToken.kind);
const isCondition = (node, parent) => (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === node ||
	(ts.isForStatement(parent) || ts.isConditionalExpression(parent)) && parent.condition === node;
const emptyFlags = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const isEmpty = type => !!(type.flags & emptyFlags);
/** The class of an instance type. */
const classOf = type => (type.objectFlags | type.target?.objectFlags) & ts.ObjectFlags.Class ? type.symbol : undefined;
/** Whether every value of a type is an instance of the class. Only a class has base classes, and an interface can describe any object. */
function extendsClass(checker, type, symbol) {
	if (type.flags & ts.TypeFlags.Intersection) return type.types.some(part => extendsClass(checker, part, symbol));
	if (type.flags & ts.TypeFlags.Instantiable) {
		const bound = checker.getBaseConstraintOfType(type);
		return !!bound && bound !== type && items(bound).every(part => extendsClass(checker, part, symbol));
	}
	const own = classOf(type);
	return !!own && (own === symbol || checker.getBaseTypes(type.target ?? type).some(base => extendsClass(checker, base, symbol)));
}
/**
 * Whether a value of a type fits another one. TypeScript compares the fields of
 * two classes. Here a class takes only its own instances and those of the
 * classes that extend it.
 */
function fits(checker, type, other) {
	if (type === other) return true;
	if (!checker.isTypeAssignableTo(type, other)) return false;
	const parts = items(other), needsClass = part => part.flags & ts.TypeFlags.Intersection ? part.types.some(needsClass) : !!classOf(part);
	if (!parts.some(needsClass)) return true;
	const takes = (part, item) => part.flags & ts.TypeFlags.Intersection ? part.types.every(member => takes(member, item)) :
		classOf(part) ? extendsClass(checker, item, classOf(part)) : checker.isTypeAssignableTo(item, part);
	return items(type).every(item => parts.some(part => part === item || takes(part, item) && checker.isTypeAssignableTo(item, part)));
}
/** Whether two types name classes that share no instance. */
const isApart = (checker, type, other) => !!classOf(type) && !!classOf(other) && !extendsClass(checker, type, classOf(other)) && !extendsClass(checker, other, classOf(type));
const literalOf = (checker, type) => type.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral) ? type.value :
	type.flags & ts.TypeFlags.BooleanLiteral ? checker.typeToString(type) === 'true' : undefined;
/** Whether a type passes a test: `??` asks for an empty value, the other tests for a true one. */
function passes(checker, type, test, result) {
	if (test === 'empty') return isEmpty(type) === result;
	if (isEmpty(type)) return !result;
	const literal = literalOf(checker, type);
	return literal !== undefined ? !!literal === result : result || !(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive | ts.TypeFlags.ESSymbolLike));
}
const testOf = operator => operator === '??' ? 'empty' : 'truthy';

/** The symbol, declaration and type of a variable, property or element without flow narrowing. */
export function declaredRead(checker, node) {
	const element = ts.isElementAccessExpression(node), number = checker.getNumberType();
	const name = ts.isPropertyAccessExpression(node) ? node.name : node;
	let symbol = ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node ?
		checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(name);
	if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
	const owner = isAccess(node) ? presentType(checker, node.expression) : undefined;
	const key = element ? checker.getTypeAtLocation(node.argumentExpression) : undefined;
	if (!symbol && key?.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)) symbol = checker.getPropertyOfType(owner, String(key.value));
	const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
	if (symbol && !(declaration && owner && ts.isIndexSignatureDeclaration(declaration)))
		return { symbol, declaration, type: checker.getTypeOfSymbolAtLocation(symbol, declaration ?? node) };
	if (!owner) return {};
	// A key with a few names selects one of these fields.
	const fields = key?.isUnion() ? key.types.map(item => item.flags & ts.TypeFlags.StringLiteral && checker.getPropertyOfType(owner, item.value)) : [];
	const typeOf = field => fullType(checker, { symbol: field, type: checker.getTypeOfSymbolAtLocation(field, node) });
	if (fields.length && fields.every(Boolean)) return { parts: fields.flatMap(field => items(typeOf(field))) };
	// The index of an SDK list has a machine type of its own.
	const signatures = checker.getIndexInfosOfType(owner), text = info => !!(info.keyType.flags & ts.TypeFlags.String), listed = signatures.find(info => !text(info));
	// The 0 of 0 | 'length' selects an element. Nothing can store into a text.
	if (key && listed && !items(owner).every(part => part.flags & ts.TypeFlags.StringLike) && readsLength(checker, owner, key)) return { parts: [...items(listed.type), ...fields.filter(Boolean).flatMap(field => items(typeOf(field)))] };
	const signature = key && checker.isTypeAssignableTo(key, number) && listed || signatures.find(text);
	return { symbol, declaration, type: signature?.type ?? (declaration && checker.getTypeOfSymbolAtLocation(symbol, declaration)) };
}
const isOptional = symbol => !!(symbol?.flags & ts.SymbolFlags.Optional);
const fullType = (checker, { symbol, type }) => isOptional(symbol) ? checker.getNullableType(type, ts.TypeFlags.Undefined) : type;
/**
 * The type that lowering uses for a value with types that TypeScript does not
 * show. It follows from the operands, so `view` has to know their types as
 * well. A variable without a declared type can hold each of its `sources`.
 */
export function guardType(checker, view, node, sources) {
	const type = item => view.getTypeAtLocation(item), join = (...lists) => checker.getUnionType([...new Set(lists.flat())]);
	if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) return type(node.expression);
	if (ts.isNonNullExpression(node)) return checker.getNonNullableType(type(node.expression));
	if (isStore(node) || ts.isBinaryExpression(node) && node.operatorToken.kind === K.CommaToken) return type(node.right);
	if (isNot(node)) return checker.getBooleanType();
	if (ts.isConditionalExpression(node)) return join(type(node.whenTrue), type(node.whenFalse));
	const operator = choiceOf(node);
	if (!operator) {
		const read = ts.isCallExpression(node) ? { type: checker.getTypeAtLocation(node) } : declaredRead(checker, node);
		return join(read.parts ?? fullType(checker, read), ts.isOptionalChain(node) ? checker.getUndefinedType() : [], sources.map(type));
	}
	const left = items(type(node.left)), side = result => left.filter(item => passes(checker, item, testOf(operator), result));
	return join(side(operator === '||'), side(operator !== '||').length ? items(type(node.right)) : []);
}

const isFunctionValue = node => ts.isArrowFunction(node) || ts.isFunctionExpression(node) ||
	isFunction(node) && (ts.isObjectLiteralExpression(node.parent) || ts.isClassExpression(node.parent));
/** Whether the code around a function calls it in place. */
function isCalled(node) {
	while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
	return ts.isCallExpression(node.parent) && node.parent.expression === node;
}
/** Whether an error or a jump after a store can pass more than one block of `try` statements. */
function isGuarded(write) {
	let count = 0;
	for (let node = write; !isFunction(node) && !ts.isSourceFile(node); node = node.parent) if (ts.isTryStatement(node.parent)) count += node === node.parent.finallyBlock ? 2 : 1;
	return count > 1;
}
/** Whether a pattern takes the values out of a literal. */
function isUnpacked(node) {
	while (isPattern(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isParenthesizedExpression(node.parent)) node = node.parent;
	return isStore(node.parent) && isPattern(bare(node.parent.left)) || ts.isVariableDeclaration(node.parent) && !ts.isIdentifier(node.parent.name);
}
/** The targets or the values of a literal, without spreads and defaults. */
const targets = node => ts.isArrayLiteralExpression(node) ? node.elements.map(item => ts.isSpreadElement(item) ? item.expression : item) :
	node.properties.map(item => item.initializer ?? item.expression ?? item.name);

/** Adds a value that is found when somebody asks for it. */
function later(object, name, find) {
	Object.defineProperty(object, name, { configurable: true, get() {
		const value = find();
		Object.defineProperty(object, name, { value });
		return value;
	} });
}

// A flow state holds the types that a value can have although TypeScript does
// not expect them. An empty state proves TypeScript's type. `null` is code that
// never runs.
const clean = new Set();
const join = (...states) => {
	const known = states.filter(Boolean);
	if (known.length < 2) return known[0] ?? null;
	const result = new Set(known[0]);
	for (const state of known) for (const type of state) result.add(type);
	return result.size === known[0].size ? known[0] : result;
};
const covers = (state, other) => !other || !!state && [...other].every(type => state.has(type));

/**
 * Follows one reference through one function. A call, a store or an await that
 * can change it adds all declared types. Tests remove types as TypeScript does.
 * The walk needs no fixed order of statements: every jump has its own state.
 *
 * An open flow holds every type that the tests leave, also the shown ones. A
 * view is open and ignores calls, as TypeScript does. It must not ask what a
 * call or an accessor changes, because that answer can depend on views.
 */
class Flow {
	states = new Map(); readers = new Map();
	#events = 0; #stores = 0; #seen = {}; #jumps = new Map(); #handlers = [];
	constructor(check, owner, reference, declared, isOpen) {
		this.isOpen = isOpen;
		this.isView = isOpen === 'view';
		this.check = check; this.checker = check.checker; this.effects = this.isView ? check.effects.still : check.effects;
		this.owner = owner; this.reference = reference; this.all = this.declared = new Set(declared);
		// Moving parts of the path can switch to another object during a store.
		const { root, steps } = reference;
		this.fixed = !steps.length || steps.length < 2 && !check.sound.assignments.get(root)?.length;
		// Each call of a function has its own variables. Nothing else can write them while it calls or waits.
		const home = ts.isSourceFile(owner) ? undefined : owner;
		this.local = !steps.length && functionOwner(root.valueDeclaration) === home && check.local(root, home);
		this.unstable = !this.isView && reference.unstable;
		// No store turns a { v: string } into an { v: i32 }, so other code cannot change what a test of a fixed r has found.
		this.isKept = isOpen === 'store' && steps.length === 1 && !check.sound.assignments.get(root)?.length;
	}
	/** The state at a read or at the place that creates a function. The walk does not reach dead code. */
	answer(node) { return this.states.get(node) ?? (this.ended ? this.all : undefined); }
	#note(node, state) { if (state) this.states.set(node, join(this.states.get(node), state)); }
	// The state before the first statement.
	#entry() {
		const { check, owner, reference: { root, steps } } = this;
		if (this.isOpen && !this.isView || ts.isClassStaticBlockDeclaration(owner)) return this.all;
		const variable = !steps.length, literal = isFunctionValue(owner);
		if (variable && ts.findAncestor(root.valueDeclaration.parent, node => node === owner)) return this.isView ? this.all : clean;
		// An inline call continues the code around it. Any other function starts
		// without a narrowing, except for variables that keep their value.
		const inline = literal && !owner.asteriskToken && isCalled(owner) && (root !== 'this' || ts.isArrowFunction(owner));
		if (inline || variable && literal && check.keeps(root, owner)) return check.ask(check.flow(owner, this.reference, this.declared, this.isOpen), owner);
		return this.isView ? this.all : variable ? check.lost(root) : clean;
	}
	run() {
		const { owner } = this;
		this.#seen = {};
		if (!this.isView && !this.reference.steps.length) this.all = join(this.declared, this.check.lost(this.reference.root));
		let state = this.#entry();
		if (ts.isSourceFile(owner)) this.list(owner.statements, state);
		else if (ts.isPropertyDeclaration(owner)) this.value(owner.initializer, state);
		else if (ts.isClassStaticBlockDeclaration(owner)) this.statement(owner.body, state);
		else {
			for (const parameter of owner.parameters) {
				if (parameter.initializer) state = join(state, this.value(parameter.initializer, state));
				state = this.bind(parameter.name, state, undefined, parameter.initializer);
			}
			if (ts.isBlock(owner.body)) this.statement(owner.body, state); else this.#result(owner.body, state);
		}
	}
	// A view also knows what has passed when the function returns true.
	#result(node, state) {
		if (!this.isView || !node) return this.value(node, state);
		const [yes, no] = this.condition(node, state);
		this.#note(this.owner, yes);
		return join(yes, no);
	}
	matches(node) { return this.check.same(this.reference, this.check.reference(node)); }

	// Events.
	thrown(state) { const handler = this.#handlers.at(-1); if (handler) handler.thrown = join(handler.thrown, state); }
	change(stores, state) {
		if (!state || this.local || this.isKept || !this.check.affects(stores, this.reference)) return state;
		this.#events++;
		this.thrown(this.all);
		return this.all;
	}
	after(node, state) { return state && this.change(this.effects.of(node), state); }
	read(node, state) {
		if (!state) return state;
		if (this.unstable) state = this.all;
		this.#note(node, state);
		this.#seen = { node, events: this.#events };
		// TypeScript knows every type that it shows here. The target of `&&=` shows the declared type.
		if (isWrite(node.parent) && node.parent.left === node) return state;
		// A test of r.kind can also change the type that TypeScript shows for r.v. Only a test of r.v itself proves it.
		if (this.isOpen) return state;
		return this.check.beyond(this.check.shown(node), state);
	}
	// The value of the reference that was read last is still its value.
	#current(node) { return this.#seen.events === this.#events && !this.unstable; }

	// Expressions. Each method returns the state after the evaluation.
	value(node, state) {
		if (!node || !state) return state;
		if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) return this.value(node.expression, state);
		if (isFunction(node)) {
			if (ts.isComputedPropertyName(node.name ?? node)) state = this.value(node.name.expression, state);
			this.#note(node, state);
			return state;
		}
		if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return state;
		if (ts.isConditionalExpression(node)) {
			const [yes, no] = this.condition(node.condition, state);
			return join(this.value(node.whenTrue, yes), this.value(node.whenFalse, no));
		}
		if (isChoice(node)) {
			if (node.operatorToken.kind === K.QuestionQuestionToken) { const [present, absent] = this.present(node.left, state); return join(present, this.value(node.right, absent)); }
			const [yes, no] = this.condition(node.left, state);
			return node.operatorToken.kind === K.BarBarToken ? join(yes, this.value(node.right, no)) : join(no, this.value(node.right, yes));
		}
		if (isWrite(node)) return this.assign(node, state);
		if (isStep(node)) return this.store(node.operand, this.value(node.operand, state), undefined);
		if (ts.isDeleteExpression(node)) {
			const target = bare(node.expression);
			state = this.operands(target, state);
			return this.matches(target) ? this.all : this.change(this.effects.into(target), state);
		}
		if (isAccess(node) || ts.isCallExpression(node)) { const [taken, skipped] = this.chain(node, state); return join(taken, skipped); }
		if (ts.isIdentifier(node) || node.kind === K.ThisKeyword) return this.matches(node) ? this.read(node, state) : state;
		if (ts.isShorthandPropertyAssignment(node)) return this.matches(node.name) ? this.read(node.name, state) : state;
		if (ts.isClassLike(node)) {
			const next = this.after(node, state);
			for (const member of node.members) if (isFunction(member)) this.#note(member, join(state, next));
			return next;
		}
		if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) return this.change(this.effects.program(), this.after(node, this.value(node.expression, state)));
		if (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name)) return this.value(node.initializer, state);
		ts.forEachChild(node, child => { state = this.value(child, state); });
		return this.after(node, state);
	}
	// The receiver and key of an access that is stored to.
	operands(target, state) {
		if (!isAccess(target)) return state;
		state = this.value(target.expression, state);
		return ts.isElementAccessExpression(target) ? this.value(target.argumentExpression, state) : state;
	}
	/** An access or call. The second state skipped the rest of an optional chain. */
	chain(node, state) {
		if (!state) return [state, null];
		const inner = node.expression, link = ts.isOptionalChain(node) && ts.isOptionalChain(inner) && (isAccess(inner) || ts.isCallExpression(inner));
		let skipped = null;
		if (link) [state, skipped] = this.chain(inner, state);
		else if (!node.questionDotToken) state = this.value(inner, state);
		if (node.questionDotToken) {
			const [present, absent] = link ? this.split(inner, state) : this.present(inner, state);
			state = present; skipped = join(skipped, absent);
		}
		if (ts.isElementAccessExpression(node)) state = this.value(node.argumentExpression, state);
		else if (ts.isCallExpression(node)) {
			for (const argument of node.arguments) state = this.value(argument, state);
			const body = ts.skipParentheses(inner);
			if (isFunction(body)) this.#note(body, state);
			this.thrown(state);
		}
		state = this.after(node, state);
		if (!ts.isCallExpression(node) && this.matches(node)) return [this.read(node, join(state, skipped)), null];
		return [state, skipped];
	}
	assign(node, state) {
		const target = bare(node.left), kind = node.operatorToken.kind;
		if (isPattern(target)) {
			state = this.after(node, this.value(node.right, state));
			const events = this.#events;
			// The receivers and keys of the targets are read as well.
			state = this.value(target, state);
			if (!state || !this.pattern(target)) return state;
			if (this.isView) return this.all;
			this.#stores++;
			// A getter or iterator of the source can run after the store.
			const later = events !== this.#events || this.check.affects(this.effects.reads(node, item => this.pattern(item)), this.reference);
			return !later && this.check.stores(target, node.right, this.reference) ? clean : this.all;
		}
		state = this.operands(target, state);
		const events = this.#events, own = this.matches(target);
		if (kind === K.EqualsToken) {
			state = this.value(node.right, state);
			if (own && this.isOpen) this.#note(target, state);
			return this.store(target, state, node.right, events);
		}
		if (own) state = this.read(target, state); else if (isAccess(target)) state = this.change(this.effects.of(target), state);
		const logical = logicalStores.get(kind);
		if (!logical) return this.store(target, this.value(node.right, state), undefined, events);
		const test = own ? { kind: testOf(logical) } : undefined, on = logical !== '||';
		const stored = this.store(target, this.value(node.right, this.refine(state, test, on)), node.right, events);
		return join(this.refine(state, test, !on), stored);
	}
	pattern(target) {
		target = bare(target);
		if (isPattern(target)) return targets(target).some(item => this.pattern(item));
		return isWrite(target) ? this.pattern(target.left) : this.matches(target) || this.isView && this.check.holds(this.check.reference(target), this.reference);
	}
	store(target, state, source, events = this.#events) {
		if (!state) return state;
		target = bare(target);
		if (!this.matches(target)) return this.isView && this.check.holds(this.check.reference(target), this.reference) ? this.all : this.change(this.effects.into(target), state);
		this.#stores++;
		if (this.unstable || !this.fixed && events !== this.#events) return this.change(this.effects.into(target), this.all);
		// The new value can itself have types that TypeScript does not know.
		state = this.isOpen ? this.#held(source) : source ? this.check.extras(source) : clean;
		if (state.size) this.thrown(state);
		return state;
	}

	// The declared types that the variable can have after a store.
	#held(source) {
		if (!source) return this.all;
		const { checker } = this, types = [...items(this.check.shown(source)), ...this.isView ? [] : this.check.extras(source)], isNumber = type => !!(type.flags & ts.TypeFlags.NumberLike) || !!this.check.sound.types.nativeKind(type);
		return new Set([...this.all].filter(own => types.some(type => isNumber(own) && isNumber(type) || fits(checker, type, own) || fits(checker, own, type))));
	}

	// Conditions. The two states follow a true and a false result.
	condition(node, state) {
		if (!state) return [null, null];
		if (ts.isParenthesizedExpression(node)) return this.condition(node.expression, state);
		if (isNot(node)) { const [yes, no] = this.condition(node.operand, state); return [no, yes]; }
		if (node.kind === K.TrueKeyword) return [state, null];
		if (node.kind === K.FalseKeyword) return [null, state];
		if (ts.isConditionalExpression(node)) {
			const [yes, no] = this.condition(node.condition, state), a = this.condition(node.whenTrue, yes), b = this.condition(node.whenFalse, no);
			return [join(a[0], b[0]), join(a[1], b[1])];
		}
		if (ts.isBinaryExpression(node)) {
			const kind = node.operatorToken.kind;
			if (kind === K.AmpersandAmpersandToken) { const [yes, no] = this.condition(node.left, state), right = this.condition(node.right, yes); return [right[0], join(no, right[1])]; }
			if (kind === K.BarBarToken) { const [yes, no] = this.condition(node.left, state), right = this.condition(node.right, no); return [join(yes, right[0]), right[1]]; }
			if (kind === K.QuestionQuestionToken) {
				const [present, absent] = this.present(node.left, state), right = this.condition(node.right, absent), test = this.test(node.left, { kind: 'truthy' });
				return [join(this.refine(present, test, true), right[0]), join(this.refine(present, test, false), right[1])];
			}
			if (kind === K.CommaToken) return this.condition(node.right, this.value(node.left, state));
			if (equality.has(kind)) return this.compare(node, node.left, node.right, state);
			if (kind === K.InstanceOfKeyword || kind === K.InKeyword) {
				state = this.value(node.right, this.value(node.left, state));
				const subject = kind === K.InKeyword ? node.right : node.left;
				const test = this.test(subject, kind === K.InKeyword ? ts.isStringLiteralLike(node.left) ? { kind: 'in', name: node.left.text } : undefined : this.check.instance(node.right));
				return [this.refine(state, test, true), this.refine(state, test, false)];
			}
		}
		// `const known = x !== undefined` still says it later when nothing assigns `x`.
		const { root, steps } = this.reference, earlier = (!steps.length || this.isView) && !this.check.sound.assignments.get(root)?.length && !this.matches(node) && this.check.earlier(node);
		if (earlier) return this.condition(earlier, state);
		const call = ts.isCallExpression(node) && this.check.predicate(node);
		state = this.value(node, state);
		const test = call && !call.asserts ? this.test(call.argument, call.test) : this.test(node, { kind: 'truthy' });
		return [this.refine(state, test, true), this.refine(state, test, false)];
	}
	compare(node, left, right, state) {
		const [positive, loose] = equality.get(node.operatorToken.kind);
		state = this.value(left, state);
		const events = this.#events;
		state = this.value(right, state);
		const first = events === this.#events && this.test(left, { kind: 'equal', loose, types: this.check.operand(right, this.isView) });
		const [yes, no] = first ? this.equal(left, right, loose, state) : this.equal(right, left, loose, state);
		return positive ? [yes, no] : [no, yes];
	}
	/** The states after the reference on one side was equal to the other value, and after it was not. */
	equal(node, other, loose, state) {
		const against = types => this.test(node, { kind: 'equal', loose, types }), test = state && against(this.check.operand(other, this.isView));
		let yes = this.refine(state, test, true), no = this.refine(state, test, false);
		if (!test || this.isView) return [yes, no];
		// TypeScript compares with the type that it shows for the other value. If
		// that is not all, an equal value can have one of the other types, and an
		// unequal value can still have the shown one.
		const extra = this.check.extras(other), shown = items(this.check.shown(other));
		if (extra.size) {
			yes = join(yes, this.refine(this.all, against([...extra]), true));
			if (shown.length === 1 && (isEmpty(shown[0]) || literalOf(this.checker, shown[0]) !== undefined)) no = join(no, this.refine(this.all, against(shown), true));
		}
		return [yes, no];
	}
	present(node, state) {
		state = this.value(node, state);
		return this.split(node, state);
	}
	split(node, state) {
		const test = this.test(node, { kind: 'empty' });
		return [this.refine(state, test, false), this.refine(state, test, true)];
	}
	/** What a condition on this expression says about the reference. */
	test(node, test) {
		if (!test || !node) return;
		node = unparen(node);
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === K.EqualsToken) node = unparen(node.left);
		if (this.matches(node)) return this.#current() ? test : undefined;
		if (ts.isTypeOfExpression(node) && this.matches(unparen(node.expression)))
			return this.#current() && test.kind === 'equal' && test.types?.length === 1 && test.types[0].isStringLiteral() ? { kind: 'typeof', name: test.types[0].value } : undefined;
		if (!isAccess(node) || !this.matches(unparen(node.expression)) || !this.#current()) return;
		const names = this.effects.names(node);
		return names?.length === 1 && !this.effects.hidden(node).length ? { kind: 'member', name: names[0], optional: !!node.questionDotToken, test } : undefined;
	}
	refine(state, test, result) {
		if (!state || !test || !state.size) return state;
		const next = new Set([...state].flatMap(type => this.check.apply(type, test, result, this.isView)));
		return next.size === state.size && covers(state, next) ? state : next;
	}

	// Statements. A state of null follows a jump.
	list(statements, state) { for (const statement of statements) state = this.statement(statement, state); return state; }
	statement(node, state) {
		if (!state) return null;
		if (ts.isBlock(node) || ts.isModuleBlock(node)) return this.list(node.statements, state);
		if (ts.isVariableStatement(node)) return this.declare(node.declarationList, state);
		if (ts.isExpressionStatement(node)) {
			const call = ts.isCallExpression(node.expression) && node.expression;
			state = this.value(node.expression, state);
			if (!call) return state;
			const asserted = this.check.predicate(call);
			if (asserted?.asserts) state = this.refine(state, this.test(asserted.argument, asserted.test), true);
			return this.checker.getTypeAtLocation(call).flags & ts.TypeFlags.Never ? null : state;
		}
		if (ts.isIfStatement(node)) {
			const [yes, no] = this.condition(node.expression, state);
			return join(this.statement(node.thenStatement, yes), node.elseStatement ? this.statement(node.elseStatement, no) : no);
		}
		if (ts.isIterationStatement(node, false)) return this.loop(node, state);
		if (ts.isSwitchStatement(node)) return this.choose(node, state);
		if (ts.isLabeledStatement(node)) { const jump = this.target(node); return join(this.statement(node.statement, state), this.leave(node, jump)); }
		if (ts.isTryStatement(node)) return this.attempt(node, state);
		if (ts.isReturnStatement(node)) return this.jump(undefined, this.#result(node.expression, state));
		if (ts.isThrowStatement(node)) { this.thrown(this.value(node.expression, state)); return null; }
		if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
			let target = ts.findAncestor(node.parent, parent => node.label ? ts.isLabeledStatement(parent) && parent.label.text === node.label.text :
				ts.isIterationStatement(parent, false) || ts.isBreakStatement(node) && ts.isSwitchStatement(parent));
			if (ts.isContinueStatement(node)) while (ts.isLabeledStatement(target)) target = target.statement;
			// A jump over a loop closes its iterator.
			for (let at = node.parent; at && at !== target; at = at.parent) if (ts.isForOfStatement(at)) state = this.after(at, state);
			return this.jump({ target, kind: ts.isContinueStatement(node) ? 'next' : 'exit' }, state);
		}
		if (ts.isClassDeclaration(node)) return this.after(node, state);
		if (isFunction(node) || ts.isEnumDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node) || ts.isEmptyStatement(node)) return state;
		if (ts.isExportAssignment(node)) return this.value(node.expression, state);
		ts.forEachChild(node, child => { state = ts.isStatement(child) ? this.statement(child, state) : this.value(child, state); });
		return this.after(node, state);
	}
	declare(list, state) {
		for (const declaration of list.declarations) {
			state = this.value(declaration.initializer, state);
			if (!ts.isIdentifier(declaration.name)) state = this.bind(declaration.name, state, declaration.initializer && this.check.reference(declaration.initializer));
			else if (state && this.pattern(declaration.name)) state = this.store(declaration.name, state, declaration.initializer);
		}
		return state;
	}
	// The names of a pattern read their fields in order.
	bind(pattern, state, source, initializer) {
		if (!state || ts.isIdentifier(pattern)) {
			if (this.isView) return state && this.pattern(pattern) ? this.all : state;
			return state && this.matches(pattern) ? this.store(pattern, state, initializer) : state;
		}
		state = this.after(pattern, state);
		for (const [index, element] of pattern.elements.entries()) {
			if (ts.isOmittedExpression(element)) continue;
			if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) state = this.value(element.propertyName.expression, state);
			const key = this.check.key(element, index);
			const field = source && key !== undefined && !element.dotDotDotToken ? { root: source.root, steps: [...source.steps, key] } : undefined;
			if (field && this.check.same(this.reference, field)) this.#note(element, this.unstable ? this.all : state);
			if (element.initializer) state = join(state, this.value(element.initializer, state));
			state = this.bind(element.name, state, field, element.initializer);
		}
		return state;
	}

	// Jumps.
	target(node) { const jump = { depth: this.#handlers.length, exit: null, next: null }; this.#jumps.set(node, jump); return jump; }
	leave(node, jump) { this.#jumps.delete(node); return jump.exit; }
	jump(to, state) {
		if (!state) return null;
		const jump = to && this.#jumps.get(to.target);
		// A finally block on the way runs first.
		for (let index = this.#handlers.length - 1; index >= (jump?.depth ?? 0); index--) if (this.#handlers[index].last) {
			const { pending } = this.#handlers[index], same = pending.find(item => item.to?.target === to?.target && item.to?.kind === to?.kind);
			if (same) same.state = join(same.state, state); else pending.push({ to, state });
			return null;
		}
		if (jump) jump[to.kind] = join(jump[to.kind], state);
		return null;
	}
	loop(node, state) {
		if (ts.isForStatement(node) && node.initializer) state = ts.isVariableDeclarationList(node.initializer) ? this.declare(node.initializer, state) : this.value(node.initializer, state);
		if (ts.isForOfStatement(node) || ts.isForInStatement(node)) state = this.value(node.expression, state);
		const jump = this.target(node);
		let head = state, exit = null;
		while (head) {
			let back;
			jump.exit = jump.next = null;
			if (ts.isDoStatement(node)) [back, exit] = this.condition(node.expression, join(this.statement(node.statement, head), jump.next));
			else if (ts.isWhileStatement(node) || ts.isForStatement(node)) {
				const test = ts.isForStatement(node) ? node.condition : node.expression, [yes, no] = test ? this.condition(test, head) : [head, null];
				exit = no;
				back = join(this.statement(node.statement, yes), jump.next);
				if (ts.isForStatement(node)) back = this.value(node.incrementor, back);
			} else {
				let next = exit = this.after(node, head);
				if (node.awaitModifier) next = exit = this.change(this.effects.program(), next);
				if (ts.isVariableDeclarationList(node.initializer)) next = this.bind(node.initializer.declarations[0].name, next);
				else next = this.pattern(node.initializer) ? this.all : this.value(node.initializer, next);
				back = join(this.statement(node.statement, next), jump.next);
			}
			if (covers(head, back)) break;
			head = join(head, back);
		}
		return join(exit, this.leave(node, jump));
	}
	choose(node, state) {
		const { clauses } = node.caseBlock, entries = [], open = node.expression.kind === K.TrueKeyword;
		state = this.value(node.expression, state);
		const events = this.#events, subject = node.expression;
		for (const clause of clauses) {
			if (ts.isDefaultClause(clause)) { entries.push(undefined); continue; }
			if (open) { const [yes, no] = this.condition(clause.expression, state); entries.push(yes); state = no; continue; }
			state = this.value(clause.expression, state);
			const [yes, no] = events === this.#events ? this.equal(subject, clause.expression, false, state) : [state, state];
			entries.push(yes); state = no;
		}
		const jump = this.target(node);
		let falls = null;
		for (const [index, clause] of clauses.entries()) falls = this.list(clause.statements, join(entries[index] === undefined ? state : entries[index], falls));
		return join(falls, clauses.some(ts.isDefaultClause) ? null : state, this.leave(node, jump));
	}
	attempt(node, state) {
		const last = node.finallyBlock && { last: true, thrown: null, pending: [] }, before = this.#stores;
		if (last) this.#handlers.push(last);
		let end;
		if (node.catchClause) {
			const handler = { thrown: state };
			this.#handlers.push(handler);
			end = this.statement(node.tryBlock, state);
			this.#handlers.pop();
			this.thrown(handler.thrown);
			end = join(end, this.statement(node.catchClause.block, handler.thrown));
		} else { this.thrown(state); end = this.statement(node.tryBlock, state); }
		if (last) this.#handlers.pop();
		// An error after a store leaves this statement. TypeScript does not show the stored type to the handler around it.
		if (before !== this.#stores) this.thrown(this.all);
		if (!last) return end;
		const stores = this.#stores, { pending } = last, abrupt = join(last.thrown, ...pending.map(item => item.state));
		if (abrupt) {
			const after = this.statement(node.finallyBlock, abrupt);
			if (last.thrown) this.thrown(after);
			// TypeScript lets a jump skip the stores of the finally block.
			for (const { to } of pending) this.jump(to, after && to && stores !== this.#stores ? this.all : after);
		}
		return this.statement(node.finallyBlock, end);
	}
}

const isVariable = node => !!node && (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node));
/** Finds the types that a variable takes from its values. */
class Variable {
	readers = new Map(); types = clean;
	constructor(check, symbol) { this.check = check; this.symbol = symbol; }
	answer() { return this.types; }
	run() {
		const { check, symbol } = this, types = check.sources(symbol).map(source => check.extras(source));
		if (check.misleads(symbol)) types.push(new Set(items(check.checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration))));
		this.types = join(this.types, ...types);
	}
}

/**
 * Whether the type that TypeScript shows for a read can be out of date. It
 * keeps the narrowing of a property, an element and a variable that a closure
 * writes across a call, although the call can change the value.
 */
export class NarrowingCheck {
	/** Values with types that TypeScript does not show, and for a variable the values that it takes them from. */
	retested = new Map();
	#flows = new Map(); #variables = new Map(); #references = new WeakMap(); #shown = new Map(); #read = new Map(); #others;
	#queue = new Set(); #unit; #comparisons = [];
	/** Whether the source check has already accepted the program. */
	isChecked = false;
	constructor(sound) { this.sound = sound; this.checker = sound.checker; this.effects = new Effects(sound); }
	/** The same check for another checker of the same program. What a call or store changes is already known. */
	through(checker) {
		const own = { checker: { value: checker } }, types = Object.create(this.sound.types, own);
		return Object.assign(new NarrowingCheck(Object.create(this.sound, { ...own, types: { value: types } })), { effects: this.effects, isChecked: true });
	}

	// A flow and a variable are units that ask each other for states. A unit
	// answers with what it has found so far. It runs again when an answer that it
	// used has grown. States only grow, so the last answers are the smallest ones
	// that agree with each other, also for variables that read each other.
	ask(unit, key) {
		const state = unit.answer(key) ?? clean;
		if (unit.settled) return state;
		if (!unit.readers.has(key)) unit.readers.set(key, new Map());
		unit.readers.get(key).set(this.#unit, state.size);
		if (!unit.ended && unit !== this.#unit) this.#queue.add(unit);
		return state;
	}
	#solve(question) {
		const query = { readers: new Map(), run: () => { query.result = question(); } }, units = new Set();
		this.#queue.add(query);
		for (const unit of this.#queue) {
			this.#queue.delete(unit); units.add(unit);
			this.#unit = unit;
			unit.run();
			unit.ended = true;
			for (const [key, readers] of unit.readers) for (const [reader, size] of readers) if (unit.answer(key).size !== size) { readers.delete(reader); this.#queue.add(reader); }
		}
		for (const unit of units) { unit.settled = true; unit.readers.clear(); }
		return query.result;
	}
	/** Remembers a comparison. It can narrow a variable by the type of the other side. */
	index(node) { if (isComparison(node) || ts.isSwitchStatement(node)) this.#comparisons.push(node); }

	// References. The path names fields and constant keys below a variable or `this`.
	reference(node) {
		if (this.#references.has(node)) return this.#references.get(node);
		let result;
		const at = unparen(node);
		if (ts.isIdentifier(at)) {
			const shorthand = ts.isShorthandPropertyAssignment(at.parent) && at.parent.name === at;
			const root = shorthand ? this.checker.getShorthandAssignmentValueSymbol(at.parent) : this.sound.types.symbol(at);
			result = root && { root, steps: [], names: new Set(), elements: false, unstable: false };
		} else if (at.kind === K.ThisKeyword) result = { root: 'this', steps: [], names: new Set(), elements: false, unstable: false };
		else if (isAccess(at)) {
			const owner = this.reference(at.expression), names = this.effects.names(at);
			const key = names?.length === 1 ? names[0] : this.#constant(at.argumentExpression);
			if (owner && key !== undefined) {
				// state.v of a namespace import is the variable itself.
				let member = this.sound.memberSymbol(at);
				if (member?.flags & ts.SymbolFlags.Alias) member = this.checker.getAliasedSymbol(member);
				if (member?.flags & ts.SymbolFlags.Variable && !owner.steps.length && owner.root.flags & ts.SymbolFlags.ValueModule) {
					result = { root: member, steps: [], names: new Set(), elements: false, unstable: false };
					this.#references.set(node, result);
					return result;
				}
				result = { root: owner.root, steps: [...owner.steps, key], names: new Set([...owner.names, ...names ?? []]), open: owner.open || !names || names.length > 1 };
				later(result, 'elements', () => owner.elements || this.effects.numericKey(at) || !names || !member || this.effects.builtin(member.declarations?.[0]));
				later(result, 'unstable', () => owner.unstable || !!this.effects.hidden(at).length);
			}
		}
		this.#references.set(node, result);
		return result;
	}
	// A key in a variable that nothing assigns again.
	#constant(node) {
		const key = node && unparen(node), symbol = key && ts.isIdentifier(key) ? this.sound.types.symbol(key) : undefined;
		return symbol && !this.sound.assignments.get(symbol)?.length ? symbol : undefined;
	}
	same(a, b) { return !!a && !!b && a.root === b.root && a.steps.length === b.steps.length && a.steps.every((step, index) => step === b.steps[index]); }
	/** Whether a reference names a part of what the other one names. */
	holds(a, b) { return !!a && !!b && a.root === b.root && a.steps.length < b.steps.length && a.steps.every((step, index) => step === b.steps[index]); }
	affects(stores, reference) {
		if (stores.symbols.has(reference.root)) return true;
		if (!reference.steps.length) return false;
		return stores.any || stores.elements && reference.elements || !!reference.open && stores.names.size > 0 || [...reference.names].some(name => stores.names.has(name));
	}
	/** Whether TypeScript's type includes this one. */
	covers(shown, type) {
		// TypeScript joins a record with a class that has the same members, as in `find() ?? { id: 1 }`.
		const isInstance = item => !!classOf(item) || !!(item.flags & (ts.TypeFlags.Intersection | ts.TypeFlags.Instantiable));
		if (!fits(this.checker, type, shown) && (items(type).some(isInstance) || !this.checker.isTypeAssignableTo(type, shown) || !this.isChecked && !this.#storesLike(type, shown))) return false;
		const kind = this.sound.types.nativeKind(type);
		return !kind || items(shown).some(item => (this.sound.types.nativeKind(item) ?? kind) === kind);
	}
	// Nothing converts the numbers of a record that TypeScript shows as an instance of a class.
	#storesLike(type, shown) {
		const { types } = this.sound, of = item => types.type(item), same = (a, b) => !types.assignable(a, b, new Set(['existing record']), '', false);
		return items(shown).some(part => this.checker.isTypeAssignableTo(type, part) && (!classOf(part) || part.getProperties().every(field => {
			const [a, b] = [type, part].map(owner => types.property(of(owner), field.name)?.value);
			return !a || !b || same(a, b) && (a.kind !== 'number' && a.kind !== 'native' || same(b, a));
		})));
	}
	/** The types of a state that TypeScript does not show. */
	beyond(shown, state) {
		const rest = [...state].filter(type => !this.covers(shown, type));
		return rest.length === state.size ? state : new Set(rest);
	}
	/** The type that TypeScript shows for a value. */
	shown(node) {
		if (!this.#shown.has(node)) this.#shown.set(node, this.checker.getTypeAtLocation(node));
		return this.#shown.get(node);
	}
	/** The types of a read without the tests before it. */
	declared(node) {
		if (!this.#read.has(node)) { const read = declaredRead(this.checker, node); this.#read.set(node, read.parts ?? (read.type ? items(fullType(this.checker, read)) : [])); }
		return this.#read.get(node);
	}
	#numeric(type) { return !!(type.flags & ts.TypeFlags.NumberLike) || !!this.sound.types.nativeKind(type); }

	// Tests.
	#kind(type) {
		const { flags } = type, F = ts.TypeFlags, native = this.sound.types.nativeKind(type);
		if (native) return ['u64', 'i64', 'usize', 'isize', 'int'].includes(native) ? undefined : 'number';
		return flags & (F.Undefined | F.Void) ? 'undefined' : flags & F.Null ? 'null' : flags & F.StringLike ? 'string' : flags & F.BooleanLike ? 'boolean' :
			flags & F.NumberLike ? 'number' : flags & F.BigIntLike ? 'bigint' : flags & F.ESSymbolLike ? 'symbol' : flags & (F.Object | F.NonPrimitive) ? 'object' : undefined;
	}
	/** The types that a type can still have after a test with this result. A view trusts that classes without a common instance differ. */
	apply(type, test, result, isView = false) {
		const { checker } = this, empty = isEmpty(type), literal = literalOf(checker, type), kind = this.#kind(type);
		switch (test.kind) {
			case 'empty': case 'truthy': return passes(checker, type, test.kind, result) ? [type] : [];
			case 'typeof': {
				const name = type.getCallSignatures().length ? 'function' : kind === 'null' ? 'object' : kind;
				return name === undefined || (name === test.name) === result ? [type] : [];
			}
			case 'equal': {
				const same = other => isEmpty(other) || empty ? isEmpty(other) && empty && (test.loose || this.#kind(other) === kind) : undefined;
				if (!test.types) return [type];
				if (!result) {
					if (test.types.length !== 1) return [type];
					const [other] = test.types;
					return same(other) || !empty && literal !== undefined && literal === literalOf(checker, other) ? [] : [type];
				}
				return [...new Set(test.types.flatMap(other => {
					const known = same(other);
					if (known !== undefined) return known ? [type] : [];
					const value = literalOf(checker, other), otherKind = this.#kind(other);
					if (literal !== undefined && value !== undefined && literal !== value || kind && otherKind && kind !== otherKind) return [];
					return fits(checker, other, type) ? [other] : isView && isApart(checker, type, other) ? [] : [type];
				}))];
			}
			case 'is': {
				if (!result) return fits(checker, type, test.type) && !(isView && test.isExact === false) ? [] : [type];
				return [...new Set(items(test.type).flatMap(other => fits(checker, type, other) ? [type] : fits(checker, other, type) ? [other] :
					kind && this.#kind(other) && kind !== this.#kind(other) || isView && isApart(checker, type, other) ? [] : isView && !classOf(type) ? [other] : [type]))];
			}
			case 'in': {
				if (kind && kind !== 'object') return [];
				const field = checker.getPropertyOfType(type, test.name);
				return !result && field && !isOptional(field) ? [] : [type];
			}
			case 'member': {
				if (empty) return test.optional && this.apply(checker.getUndefinedType(), test.test, result, isView).length ? [type] : [];
				const field = checker.getPropertyOfType(type, test.name);
				if (!field) return [type];
				const values = items(fullType(checker, { symbol: field, type: checker.getTypeOfSymbol(field) }));
				return values.some(value => this.apply(value, test.test, result, isView).length) ? [type] : [];
			}
		}
		return [type];
	}
	/** The types that the other side of a comparison can have. */
	operand(node, isView) {
		const at = unparen(node), declared = isAccess(at) || ts.isIdentifier(at) && at.text !== 'undefined' ? this.declared(at) : [];
		return [...new Set([...declared.length ? declared : items(this.shown(at)), ...isView ? [] : this.extras(at)])];
	}
	/** The expression that a constant took its value from. */
	earlier(node) {
		const declaration = ts.isIdentifier(node) ? this.reference(node)?.root.valueDeclaration : undefined;
		return declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const && declaration.end <= node.pos ? declaration.initializer : undefined;
	}
	instance(node) {
		const prototype = this.checker.getTypeAtLocation(node).getProperty('prototype'), name = unparen(node);
		// A variable can hold another class of this shape. Then a value that fails the test can still be of the shown class.
		const isExact = ts.isIdentifier(name) && !isVariable(this.sound.types.symbol(name)?.valueDeclaration);
		return prototype && { kind: 'is', type: this.checker.getTypeOfSymbolAtLocation(prototype, node), isExact };
	}
	predicate(call) {
		const signature = this.checker.getResolvedSignature(call), found = signature && this.checker.getTypePredicateOfSignature(signature);
		if (!found || found.parameterIndex === undefined) return;
		return { argument: call.arguments[found.parameterIndex], asserts: found.kind === ts.TypePredicateKind.AssertsIdentifier, test: found.type ? { kind: 'is', type: found.type } : { kind: 'truthy' } };
	}

	// States of single values. Only a unit asks for them.
	/** The types that a value can have although TypeScript does not show them. */
	extras(node) {
		const at = bare(node), { checker } = this, operator = choiceOf(at);
		let types = clean;
		if (operator) types = this.#chosen(at, operator);
		else if (ts.isConditionalExpression(at)) types = join(this.extras(at.whenTrue), this.extras(at.whenFalse));
		else if (isStore(at) || ts.isBinaryExpression(at) && at.operatorToken.kind === K.CommaToken) types = this.extras(at.right);
		else if (isNot(at)) {
			const extra = this.extras(at.operand);
			types = new Set([true, false].filter(result => [...extra].some(type => passes(checker, type, 'truthy', !result))).map(result => result ? checker.getTrueType() : checker.getFalseType()));
		} else if (isAccess(at) || ts.isIdentifier(at)) types = this.#unjoined(at, this.state(at));
		// A missing receiver ends an optional chain.
		for (let link = at; ts.isOptionalChain(link); link = link.expression)
			if (link.questionDotToken && [...this.extras(link.expression)].some(isEmpty)) types = join(types, new Set([checker.getUndefinedType()]));
		for (let outer = node; outer !== at; outer = outer.expression) if (ts.isNonNullExpression(outer)) types = new Set([...types].filter(type => !isEmpty(type)));
		if (!types.size) return types;
		// Numbers of any type convert. A literal number can still select a field.
		const shown = this.shown(node), number = items(shown).some(type => this.#numeric(type) && literalOf(checker, type) === undefined);
		return this.beyond(shown, number ? new Set([...types].filter(type => !this.#numeric(type))) : types);
	}
	#chosen(node, operator) {
		const { checker } = this, test = testOf(operator), left = this.extras(node.left), shown = items(this.shown(node.left));
		const side = (types, result) => types.filter(type => passes(checker, type, test, result)), types = side([...left], operator === '||');
		if (operator === '&&') types.push(...this.#zeros(node.left));
		if (side([...shown, ...left], operator !== '||').length) types.push(...items(this.shown(node.right)), ...this.extras(node.right));
		return new Set(types);
	}
	/** The numbers that fail a test although TypeScript does not know it: NaN, and zero of a machine type. */
	#zeros(node) {
		const kinds = items(this.shown(node)).filter(type => this.#numeric(type) && literalOf(this.checker, type) === undefined).map(type => this.sound.types.nativeKind(type));
		return [...kinds.some(Boolean) ? [0] : [], ...kinds.some(kind => !kind || /^f/.test(kind)) ? [NaN] : []].map(value => this.checker.getNumberLiteralType(value));
	}
	state(node) {
		const reference = this.reference(node), declared = this.declared(node);
		// TypeScript narrows no other reads, except for members of super.
		if (!reference) { let root = unparen(node); while (isAccess(root)) root = unparen(root.expression); return root.kind === K.SuperKeyword ? new Set(declared) : clean; }
		const { root, steps } = reference;
		if (!steps.length && (root === 'this' || !isVariable(root.valueDeclaration))) return clean;
		const lost = !steps.length && this.lost(root).size > 0;
		// Without other types TypeScript follows the variable of a single function itself.
		if (!lost && (!steps.length && this.local(root, functionOwner(node)) || declared.every(type => this.covers(this.shown(node), type)))) return clean;
		return this.ask(this.flow(node, reference, declared), node);
	}
	/** Whether only this function writes one of its variables. */
	local(symbol, owner) {
		const writes = this.sound.assignments.get(symbol) ?? [];
		return !writes.length || functionOwner(symbol.valueDeclaration) === owner && writes.every(write => functionOwner(write) === owner);
	}
	/** The types that a variable can hold in some place although TypeScript does not show them there. */
	lost(symbol) {
		if (!this.#variables.has(symbol)) this.#variables.set(symbol, new Variable(this, symbol));
		return this.ask(this.#variables.get(symbol));
	}
	/** The values that a variable can take. */
	sources(symbol) {
		const writes = this.sound.assignments.get(symbol) ?? [];
		return [symbol.valueDeclaration.initializer, ...writes.map(write => (isStore(write) || choiceOf(write)) && !isPattern(bare(write.left)) && write.right)].filter(Boolean);
	}
	/** Whether TypeScript can show a wrong type after a pattern, a comparison or an error. Only the flow finds out where. */
	misleads(symbol) {
		if ((this.sound.assignments.get(symbol) ?? []).some(write => isGuarded(write) || isStore(write) && isPattern(bare(write.left)) && this.#leaves(write.left, write.right).some(([target, source]) => this.reference(target)?.root === symbol && this.#mixed(source)))) return true;
		if (!this.#others) {
			this.#others = new Map();
			const pair = (node, other) => {
				const at = unparen(other);
				if (!isAccess(at) && !ts.isBinaryExpression(at) && !isNot(at) && !(ts.isIdentifier(at) && at.text !== 'undefined')) return;
				node = unparen(node);
				if (isStore(node)) node = unparen(node.left);
				while (isAccess(node)) node = unparen(node.expression);
				const { root } = this.reference(node) ?? {};
				if (root && root !== 'this') this.#others.set(root, [...this.#others.get(root) ?? [], other]);
			};
			for (const node of this.#comparisons) for (const other of isComparison(node) ? [node.right] : node.caseBlock.clauses.map(clause => clause.expression).filter(Boolean)) {
				const subject = node.left ?? node.expression;
				pair(subject, other); pair(other, subject);
			}
		}
		return (this.#others.get(symbol) ?? []).some(other => this.extras(other).size > 0);
	}
	// Whether a value inside a literal has types that TypeScript does not show.
	#mixed(node) { node = bare(node); return isPattern(node) ? targets(node).some(item => this.#mixed(item)) : this.extras(node).size > 0; }
	// The targets of a pattern. Each takes one value of a literal, or a part of the whole value.
	#leaves(target, source) {
		target = bare(target); source = bare(source);
		if (!isPattern(target)) return [[target, source]];
		const single = ts.isArrayLiteralExpression(target) && ts.isArrayLiteralExpression(source) && !source.elements.some(ts.isSpreadElement);
		return targets(target).flatMap((item, index) => this.#leaves(item, single && source.elements[index] || source));
	}
	/** Whether a pattern gives a reference exactly the type that TypeScript expects. */
	stores(target, source, reference) {
		const leaves = this.#leaves(target, source);
		if (leaves.some(([leaf]) => isWrite(leaf) || leaf.parent.objectAssignmentInitializer || ts.isSpreadElement(leaf.parent))) return false;
		const own = leaves.filter(([leaf]) => this.affects(this.effects.into(leaf), reference));
		return own.length === 1 && !this.#mixed(own[0][1]);
	}
	/** Whether a variable keeps its value after the code creates a function. */
	keeps(symbol, owner) {
		const { valueDeclaration: declaration } = symbol, home = functionOwner(declaration);
		// A loop can store again after it has created the function.
		return (this.sound.assignments.get(symbol) ?? []).every(write => functionOwner(write) === home && write.end <= owner.pos &&
			!ts.findAncestor(write, node => ts.isIterationStatement(node, false) && node.pos > declaration.pos && node.pos <= owner.pos && node.end >= owner.end));
	}
	#owner(node) {
		return ts.findAncestor(node, at => ts.isSourceFile(at) || isFunction(at) && !!at.body && !ts.isTypeNode(at) && (at.parameters.includes(this.#part(node, at)) || at.body === this.#part(node, at)) ||
			ts.isPropertyDeclaration(at) && at.initializer && at.initializer === this.#part(node, at) || ts.isClassStaticBlockDeclaration(at));
	}
	#part(node, owner) { let at = node; while (at.parent && at.parent !== owner) at = at.parent; return at; }
	flow(node, reference, declared, isOpen = false) {
		const owner = this.#owner(node), { root } = reference;
		if (!this.#flows.has(owner)) this.#flows.set(owner, new Map());
		const roots = this.#flows.get(owner), flows = roots.get(root) ?? [], size = new Set(declared).size;
		// The type of a member depends on the type of its receiver.
		let flow = flows.find(item => item.isOpen === isOpen && this.same(item.reference, reference) && item.declared.size === size && [...declared].every(type => item.declared.has(type)));
		if (!flow) roots.set(root, [...flows, flow = new Flow(this, owner, reference, declared, isOpen)]);
		return flow;
	}
	/** Whether the value can have a type outside of the one TypeScript shows. */
	outdated(node, narrowed) { return this.beyond(narrowed, this.#unjoined(node, this.#solve(() => this.state(node)))); }
	/**
	 * The types that a read can have if only tests and stores count, as for
	 * TypeScript. The tests tell classes apart by name. TypeScript can show less:
	 * where two ways meet, it drops a type that fits another one.
	 */
	view(node, { reference = this.reference(node), declared = this.declared(node), key = node } = {}) {
		if (!reference) return new Set(declared);
		const queue = this.#queue, unit = this.#unit;
		this.#queue = new Set();
		try { return this.#solve(() => this.ask(this.flow(node, reference, declared, 'view'), key)); }
		finally { this.#queue = queue; this.#unit = unit; }
	}
	/** The types that a read can have because a call, a store or an await behind a test has changed the value. */
	returning(node, { reference = this.reference(node), declared = this.declared(node), key = node } = {}) {
		return reference ? this.#solve(() => this.ask(this.flow(node, reference, declared), key)) : clean;
	}
	/** Whether something can change the value of a reference. */
	changes({ root, steps }) { return steps.length > 0 || !!this.sound.assignments.get(root)?.length; }
	/** The types of a parameter for which a function returns true. */
	passing(owner, { name }) { return this.view(name, { declared: items(this.shown(name)), key: owner }); }
	/** The types of a state without those that TypeScript shows as another type. Behind `if (i instanceof A) log();` every i of the shape of A is an A, so a call changes nothing there. */
	#unjoined(node, types, read, shown = this.shown(node)) {
		const isJoined = type => this.checker.isTypeAssignableTo(type, shown) && !fits(this.checker, type, shown);
		if (![...types].some(isJoined)) return types;
		const known = [...this.view(node, read)];
		return new Set([...types].filter(type => !isJoined(type) || !known.some(other => fits(this.checker, type, other))));
	}
	/** Whether tests before this read of a field prove the shown type for each part of the declared type. */
	isTested(node, declared) {
		const reference = this.reference(node);
		return !!reference && !this.beyond(this.shown(node), this.#solve(() => this.ask(this.flow(node, reference, items(declared), true), node))).size;
	}
	/** The parts of the declared type that a field can still have after the tests before this place. */
	possible(node, declared) {
		const reference = this.reference(node), parts = items(declared);
		return reference ? [...this.#solve(() => this.ask(this.flow(node, reference, parts, 'store'), node))] : [...parts];
	}
	/** The same types for a read of a variable without a declared type, and for the result of `&&`. */
	hidden(node) {
		if (choiceOf(node)) return choiceOf(node) === '&&' && this.#zeros(node.left).length ? this.#types(node) : clean;
		const symbol = this.reference(node)?.root, declaration = symbol?.valueDeclaration;
		return isVariable(declaration) && !declaration.type && this.#solve(() => this.lost(symbol)).size ? this.#types(node) : clean;
	}
	#types(node) { return this.#solve(() => this.extras(node)); }
	/** The types that a value can have although TypeScript does not show them. */
	hiddenTypes(node) { return [...this.#types(node)]; }
	/** The name of the field that an element of a pattern reads, if it is known. */
	key(element, index) {
		if (ts.isArrayBindingPattern(element.parent)) return String(index);
		const name = element.propertyName ?? element.name;
		if (!ts.isComputedPropertyName(name)) return name.text;
		const type = this.checker.getTypeAtLocation(name.expression);
		return type.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral) ? String(type.value) : undefined;
	}
	/** The field that a name in a pattern reads, as in `const { v } = this`, with its declared types. */
	patternRead(element) {
		const declaration = ts.walkUpBindingElementsAndPatterns(element), path = [];
		if (!ts.isVariableDeclaration(declaration) || !declaration.initializer || element.dotDotDotToken || !ts.isIdentifier(element.name)) return;
		for (let at = element; ts.isBindingElement(at); at = at.parent.parent) {
			if (at.dotDotDotToken) return;
			const key = this.key(at, at.parent.elements.indexOf(at));
			if (key === undefined) return;
			path.unshift(key);
		}
		const base = this.reference(declaration.initializer);
		if (!base) return;
		// Walk the declared types. TypeScript shows the narrowed one.
		let type = this.checker.getTypeAtLocation(declaration.initializer), field;
		for (const key of path) {
			field = type && this.checker.getPropertyOfType(this.checker.getNonNullableType(type), key);
			if (!field) return;
			type = fullType(this.checker, { symbol: field, type: this.checker.getTypeOfSymbol(field) });
		}
		const reference = Object.assign(Object.create(base), { steps: [...base.steps, ...path], names: new Set([...base.names, ...path]) });
		later(reference, 'elements', () => base.elements || path.some(key => /^\d+$/.test(key)));
		return { node: declaration, reference, declared: items(type), key: element };
	}
	/** Whether a name in a pattern takes the outdated type of a field. */
	outdatedPattern(element) {
		const read = this.patternRead(element);
		if (!read) return false;
		// A default replaces a missing value.
		const { node, reference, declared } = read, shown = this.shown(element.name), wrong = item => !(element.initializer && item.flags & ts.TypeFlags.Undefined) && !this.covers(shown, item);
		if (!declared.some(wrong)) return false;
		return [...this.#unjoined(node, this.#solve(() => this.ask(this.flow(node, reference, declared), element)), read, shown)].some(wrong);
	}
	/**
	 * Follows a value with types that TypeScript does not show to its use. A
	 * test works with every type, and a destination can accept them. Returns the
	 * types that have no place. Otherwise lowering has to use all types of the
	 * expressions on the way.
	 */
	settle(node, types) {
		const nodes = [];
		for (let at = node; types.size;) {
			nodes.push(at);
			const { parent } = at, place = choiceOf(parent) || isStore(parent) ? parent.right === at && bare(parent.left) : undefined;
			if (place && (logicalStores.has(parent.operatorToken.kind) || isStore(parent)) && (isPattern(place) || !this.#all(this.#target(place), types))) return types;
			const next = this.#around(at, parent, types);
			if (!next && !this.#accepts(at, parent, types)) return types;
			if (!next) { if (isVariable(parent)) nodes.push(parent.name); break; }
			at = next;
			types = this.#types(at);
		}
		for (const item of nodes) {
			const symbol = ts.isIdentifier(item) ? this.reference(item)?.root : undefined, declaration = symbol?.valueDeclaration;
			this.retested.set(item, isVariable(declaration) && !declaration.type ? this.sources(symbol) : []);
		}
		return clean;
	}
	/** The expression around a value that has the same value, its opposite or undefined. */
	#around(node, parent, types) {
		if (isAccess(parent) && parent.expression === node || ts.isCallExpression(parent) && parent.expression === node) {
			// A missing receiver ends the chain. Another one has to know the member.
			if (!parent.questionDotToken || !this.#knows(parent, node, new Set([...types].filter(type => !isEmpty(type))))) return;
			while (ts.isOptionalChain(parent.parent) && parent.parent.expression === parent) parent = parent.parent;
			return parent;
		}
		return ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isTypeAssertionExpression(parent) ||
			isNot(parent) || choiceOf(parent) || isStore(parent) && parent.right === node || ts.isConditionalExpression(parent) && parent.condition !== node ||
			ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.CommaToken && parent.right === node ? parent : undefined;
	}
	#all(target, types) { return !!target && !(target.flags & ts.TypeFlags.Any) && [...types].every(type => this.covers(target, type)); }
	#target(node) { const read = declaredRead(this.checker, node); return read.type && fullType(this.checker, read); }
	/** Whether the use of a value is right for these types as well. */
	#accepts(node, parent, types) {
		const { checker } = this, { kind } = parent.operatorToken ?? {};
		if (isCondition(node, parent) || isComparison(parent) || ts.isCaseClause(parent) || ts.isExpressionStatement(parent) || ts.isVoidExpression(parent) || ts.isForStatement(parent) || kind === K.CommaToken) return true;
		if (kind === K.InstanceOfKeyword) return parent.left === node;
		if (ts.isTypeOfExpression(parent)) { while (ts.isParenthesizedExpression(parent.parent)) parent = parent.parent; return !ts.isSwitchStatement(parent.parent) || !this.#skips(parent.parent, types); }
		if (ts.isSwitchStatement(parent)) return !this.#skips(parent, types);
		if (isVariable(parent)) return ts.isIdentifier(parent.name) && (parent.type ? this.#all(checker.getTypeFromTypeNode(parent.type), types) : !ts.isParameter(parent) || !ts.isParameterPropertyDeclaration(parent, parent.parent));
		if (ts.isPropertyDeclaration(parent)) return this.#all(this.#target(parent.name), types);
		if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent) || ts.isArrayLiteralExpression(parent)) return this.#holds(node, parent, types);
		if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return this.#selects(parent, types);
		if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) return this.#returns(node, types);
		if (ts.isYieldExpression(parent) || ts.isJsxExpression(parent)) return this.#all(checker.getContextualType(node), types);
		if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== node) return this.#all(checker.getContextualType(node), types) || this.#rest(node, parent, types) || this.#prints(node, parent, types);
		if (isAccess(parent)) return this.#knows(parent, node, types);
		// An operation needs values of the same kind. Text can hold a scalar of any kind.
		if (kind !== K.InKeyword && this.#same(node, types)) return ts.isBinaryExpression(parent) || ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent) || ts.isTemplateSpan(parent) || ts.isForOfStatement(parent);
		const plain = this.#plain(types);
		if (ts.isTemplateSpan(parent)) return plain && !ts.isTaggedTemplateExpression(parent.parent.parent);
		const other = parent.left === node ? parent.right : parent.left;
		return plain && (kind === K.PlusToken || kind === K.PlusEqualsToken) && [...items(this.shown(other)), ...this.#types(other)].every(type => type.flags & ts.TypeFlags.StringLike);
	}
	#plain(types) { return [...types].every(type => this.effects.plain(type)); }
	// Another literal of the same kind. TypeScript shows `never` after tests that no type passes.
	#same(node, types) {
		const shown = this.shown(node);
		return shown.flags & ts.TypeFlags.Never ? [...types].every(type => this.#numeric(type)) : this.#all(this.checker.getBaseTypeOfLiteralType(shown), types);
	}
	// TypeScript gives no contextual type for a rest parameter.
	#rest(node, call, types) {
		const { parameters = [] } = this.checker.getResolvedSignature(call) ?? {}, parameter = parameters.at(-1), index = call.arguments.indexOf(node);
		if (!parameter?.valueDeclaration?.dotDotDotToken || index < parameters.length - 1 || call.arguments.slice(0, index).some(ts.isSpreadElement)) return false;
		const list = this.checker.getTypeOfSymbolAtLocation(parameter, call);
		return !this.checker.isTupleType(list) && this.#all(this.#element(list, this.checker.getNumberLiteralType(0)), types);
	}
	// A generic parameter of the SDK takes the type of its argument. Then only the result can depend on it.
	#prints(node, call, types) {
		const { declaration } = this.checker.getResolvedSignature(call) ?? {}, index = call.arguments.indexOf(node);
		const parameter = declaration?.parameters[index] ?? declaration?.parameters.at(-1), accepted = parameter ? items(this.checker.getTypeAtLocation(parameter)) : [];
		const generic = accepted.find(type => type.flags & ts.TypeFlags.TypeParameter);
		if (!generic) return false;
		if (!this.effects.builtin(declaration)) return this.#free(generic, declaration) && [...types].every(type =>
			[...accepted.filter(item => item !== generic), generic.getConstraint()].some(item => item && this.covers(item, type)));
		if (declaration.type && this.effects.plain(this.checker.getTypeFromTypeNode(declaration.type))) return this.#plain(types);
		return this.#same(node, types) && [...types].every(type => this.#numeric(type));
	}
	// Whether a signature names a type parameter only once. Then no other type of the call depends on it.
	#free(generic, { parameters, type }) {
		let uses = 0;
		const count = node => { if (ts.isIdentifier(node) && ts.isTypeReferenceNode(node.parent) && this.checker.getTypeAtLocation(node) === generic) uses++; ts.forEachChild(node, count); };
		for (const node of [...parameters, type]) if (node) count(node);
		return uses === 1;
	}
	/** Whether a `switch` that TypeScript takes for complete has no clause for a type. */
	#skips({ expression, caseBlock: { clauses } }, types) {
		if (clauses.some(ts.isDefaultClause)) return false;
		const subject = unparen(expression), kind = ts.isTypeOfExpression(subject);
		const rest = list => clauses.reduce((left, { expression: at }) => left.flatMap(type => this.apply(type, kind ? { kind: 'typeof', name: at.text } : { kind: 'equal', types: [this.shown(at)] }, false)), list);
		return !rest(items(this.shown(kind ? subject.expression : subject))).length && rest([...types]).length > 0;
	}
	// The place of a value inside a new list or record.
	#holds(node, parent, types) {
		const { checker } = this, list = ts.isArrayLiteralExpression(parent), literal = list ? parent : parent.parent, at = list ? parent.elements.indexOf(node) : 0;
		if (isTarget(literal)) return true;
		// The numeric rules of a pattern know the shown type only.
		if (isUnpacked(literal) && !this.#same(node, types)) return false;
		const name = list ? String(at) : ts.isComputedPropertyName(parent.name) ? undefined : parent.name.text, spread = list && parent.elements.slice(0, at).some(ts.isSpreadElement);
		const place = type => {
			const symbol = name === undefined ? undefined : checker.getPropertyOfType(type, name);
			if (symbol) return spread ? undefined : fullType(checker, { symbol, type: checker.getTypeOfSymbol(symbol) });
			return this.#element(type, list ? checker.getNumberLiteralType(at) : checker.getStringType());
		};
		// Each member of a union can expect another type.
		const context = checker.getContextualType(literal), places = context ? items(context).filter(type => type.flags & ts.TypeFlags.Object).map(place) : [];
		return (places.length && !places.some(type => type?.flags & ts.TypeFlags.Any) ? places : [place(this.shown(literal))]).every(type => this.#all(type, types));
	}
	// Whether another key selects an element of the same type.
	#selects(node, types) {
		const { checker } = this, owner = presentType(checker, node.expression), keys = items(this.shown(node.argumentExpression));
		return !keys.some(key => checker.getPropertyOfType(owner, String(key.value))) && [...types].every(type => {
			const element = this.#element(owner, type);
			return !!element && keys.every(key => this.#element(owner, key) === element);
		});
	}
	#element(owner, key) { return this.checker.getIndexInfosOfType(owner).find(info => this.checker.isTypeAssignableTo(key, info.keyType))?.type; }
	#returns(node, types) {
		const { checker } = this, owner = functionOwner(node), context = checker.getContextualType(node);
		if (context && !(context.flags & ts.TypeFlags.Any)) return !!(context.flags & ts.TypeFlags.Void) || this.#all(context, types);
		const result = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(owner));
		return this.#all(ts.getCombinedModifierFlags(owner) & ts.ModifierFlags.Async ? checker.getAwaitedType(result) : result, types);
	}
	// A member works for every literal of a kind. A member of the base class works for every value.
	#knows(access, node, types) {
		if (!types.size) return true;
		if (!isAccess(access)) return false;
		if (this.#same(node, types)) return true;
		const names = this.effects.names(access), narrowed = this.shown(node), shown = names?.length === 1 && !isTarget(access) && this.checker.getPropertyOfType(narrowed, names[0]);
		return !!shown && [...types].every(type => {
			const field = !isEmpty(type) && type.isClass() && this.checker.isTypeAssignableTo(narrowed, type) && this.checker.getPropertyOfType(type, names[0]);
			return !!field && !isOptional(field) && this.covers(this.checker.getTypeOfSymbol(shown), this.checker.getTypeOfSymbol(field));
		});
	}
}
