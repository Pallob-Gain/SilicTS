// SilicTS constructors that run on a finished object. Project license not selected.
import ts from 'typescript';
import { instanceSlots, isCopied, literal } from './class-layouts.mjs';
import { memberKey } from './private-names.mjs';
import { constructorFieldKey } from './private-slots.mjs';
import { fitsRecordBody } from './records.mjs';

const K = ts.SyntaxKind;
const has = (node, kind) => !!node.modifiers?.some(modifier => modifier.kind === kind);
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
const inner = node => { while (isWrapper(node)) node = node.expression; return node; };
const isThis = node => inner(node).kind === K.ThisKeyword;
const isAccess = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
/** Whether this is a member of the object itself. */
const isOwn = node => isAccess(node) && isThis(node.expression);
const isSuperCall = node => ts.isCallExpression(node) && node.expression.kind === K.SuperKeyword;
const isLogical = kind => kind === K.AmpersandAmpersandToken || kind === K.BarBarToken || kind === K.QuestionQuestionToken;
const isLogicalStore = kind => kind === K.AmpersandAmpersandEqualsToken || kind === K.BarBarEqualsToken || kind === K.QuestionQuestionEqualsToken;
const isStore = kind => kind >= K.FirstAssignment && kind <= K.LastAssignment;
const isUpdate = node => (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
	(node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken);
const isPattern = node => ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node);
const isField = member => ts.isPropertyDeclaration(member) && !has(member, K.StaticKeyword);
/** Whether the code uses the `this` or `super` around it. */
const usesThis = node => node.kind === K.ThisKeyword || node.kind === K.SuperKeyword ||
	!!ts.forEachChild(node, child => (!ts.isFunctionLike(child) || ts.isArrowFunction(child)) && !ts.isClassLike(child) && usesThis(child));

/** The expression that a constructor or function returns, if any. */
const returnsValue = node => ts.isReturnStatement(node) ? !!node.expression :
	!ts.isFunctionLike(node) && !ts.isClassLike(node) && !!ts.forEachChild(node, returnsValue);

/**
 * The classes whose constructors do more than compute fields. Their
 * construction creates the object with all fields. The rest of the constructor
 * is a function that gets this object, like a method.
 *
 * No code may see the first content of a machine field. A walk through the
 * constructor in the order of its execution finds the fields that get a value
 * on every way before anything can read them. Any other field has a managed
 * slot that starts as undefined, like the property of an ordinary object. A
 * written type proves nothing here.
 */
export class ConstructorRuns {
	#plans = new Map();
	#overridden = new Map();

	constructor(compiler, { records, classUses, families, kindOf, scalar, validKey, keyOf }) {
		Object.assign(this, { compiler, records, classUses, families, kindOf, scalar, validKey, keyOf });
	}

	/** The plan of a class with those of its base classes, or undefined. */
	of(node) {
		if (this.#plans.has(node)) return this.#plans.get(node);
		this.#plans.set(node, undefined);
		const plan = this.#create(node);
		this.#plans.set(node, plan);
		return plan;
	}

	#create(node) {
		const { compiler, records } = this, record = records.get(node), ctor = record?.constructor;
		if (!ts.isClassDeclaration(node) || !ts.isSourceFile(node.parent) || node.flags & ts.NodeFlags.JavaScriptFile || !record?.plain || isCopied(compiler, node) ||
			instanceSlots(record).length || ctor && (!ctor.body || ctor.parameters.some(({ name }) => name.text === 'this')) ||
			record.members.some(member => ts.isConstructorDeclaration(member) && member !== ctor) ||
			(this.classUses.get(node) ?? []).some(use => ts.isAssignmentTarget(use))) return;
		const parent = record.base && ts.isIdentifier(record.base) ? compiler.resolveSymbol(record.base)?.valueDeclaration : undefined;
		const base = parent && this.of(parent);
		if (record.base && !base) return;
		const members = record.members.filter(isField), properties = compiler.classes.parameterPropertyList(record);
		if (members.some(member => has(member, K.AccessorKeyword) || has(member, K.DeclareKeyword) || has(member, K.AbstractKeyword)) ||
			ctor && returnsValue(ctor.body) || [...members, ...ctor ? [ctor] : []].some(item => this.#isStrange(item))) return;
		const body = ctor?.body.statements ?? [], start = base && ctor ? body.findIndex(item => ts.isExpressionStatement(item) && isSuperCall(item.expression)) : -1;
		// Code in front of super() has no object yet, and a direct call takes no list of arguments.
		if (base && ctor && start < 0 || body.some((item, i) => i !== start && this.#callsSuper(item)) ||
			start >= 0 && body[start].expression.arguments.some(ts.isSpreadElement)) return;
		const fields = base ? base.fields.map(field => ({ ...field })) : [], keys = new Map(fields.map(field => [field.key, field]));
		for (const item of [...properties, ...members]) {
			const key = constructorFieldKey(compiler.checker, item.name);
			if (typeof key !== 'string' || !this.validKey(key)) return;
			const kind = this.kindOf(compiler.checker.getTypeAtLocation(item.name), item.name) || 13, known = keys.get(key);
			// A field of the base class keeps its place and its type.
			if (known) { if (known.declared !== kind) return; continue; }
			const field = { key, declared: kind, kind, declaration: item };
			fields.push(field); keys.set(key, field);
		}
		if (!fields.length || fields.length > 64) return;
		const walk = new Walk(this, node, new Set(keys.keys()));
		if (!walk.run({ base, ctor, members, properties, body, start })) return;
		for (const field of fields) if (walk.unsafe.has(field.key)) Object.assign(field, { kind: 13, isLate: true });
		for (const member of members) {
			const field = keys.get(this.key(member)), { initializer } = member;
			if (!initializer) continue;
			// Both the slot and the store take the number as it is.
			if (field.kind !== 13 && this.scalar(initializer) !== field.kind) return;
			// Nothing can tell that this value is there from the start.
			if (field.declaration === member && literal(initializer) && !walk.unsafe.has(field.key)) field.initial = initializer;
		}
		for (const property of properties) {
			const { kind } = keys.get(this.key(property));
			if (kind !== 13 && this.scalar(property.name) !== kind) return;
		}
		if (!fitsRecordBody(fields.map(({ key, kind }) => [key, kind]), 0)) return;
		const stores = members.filter(member => member.initializer && keys.get(this.key(member)).initial !== member.initializer);
		return { node, record, constructor: ctor, base, fields, keys, stores, properties, escapes: walk.escapes, key: member => this.key(member),
			// Without code of its own a class runs the one of its base.
			isOwn: !!ctor || stores.length > 0, parameters: ctor?.parameters ?? base?.parameters ?? [] };
	}

	key(member) { return constructorFieldKey(this.compiler.checker, member.name); }

	/** The class whose function a construction of this one calls, or undefined if all fields are there from the start. */
	static owner(plan) {
		while (plan && !plan.isOwn) plan = plan.base;
		return plan;
	}

	/** The content of a field before its first store. */
	static empty(kind) { return kind === 13 ? undefined : kind === 12 ? false : kind >= 10 ? 0 : { primitive: kind, bits: '0' }; }

	// These forms ask for the constructor call itself or for the hidden values of a class.
	#isStrange(node) {
		return ts.isMetaProperty(node) || ts.isClassLike(node) || ts.isIdentifier(node) && node.text === 'arguments' || ts.isPrivateIdentifier(node) && !memberKey(node) ||
			node.kind === K.SuperKeyword && !(isSuperCall(node.parent) && node.parent.expression === node) ||
			!ts.isTypeNode(node) && !!ts.forEachChild(node, child => this.#isStrange(child));
	}
	#callsSuper(node) { return isSuperCall(node) || !!ts.forEachChild(node, child => this.#callsSuper(child)); }

	/** Whether a class below this one can have another member with this name. */
	isOverridden(node, name) {
		if (!this.families?.derived) return true;
		if (!this.#overridden.has(node)) {
			const below = new Set(this.families.derived.get(node));
			for (const item of below) for (const other of this.families.derived.get(item) ?? []) below.add(other);
			this.#overridden.set(node, new Set([...below].flatMap(({ members }) => members.flatMap(({ name }) => !name ? [] : ts.isPrivateIdentifier(name) ? memberKey(name) ?? [] :
				ts.isComputedPropertyName(name) ? '' : name.text))));
		}
		const names = this.#overridden.get(node);
		// The empty name stands for a computed one.
		return names.has('') || names.has(name);
	}
}

// A state is the set of fields that have a value, or undefined behind a throw,
// a return and a jump. It may lack a field, but never has one too many.
const both = (left, right) => left && right ? new Set([...left].filter(key => right.has(key))) : left ?? right;
const added = (state, ...keys) => state && new Set([...state, ...keys]);

/** One walk through the construction of an object of a class. */
class Walk {
	/** The fields that code can read before their first store, or that some way never stores. */
	unsafe = new Set();
	/** Whether unknown code can get the object before the constructor of this class ends. */
	escapes = false;
	// The fields with a function that can use the object, and the functions that go nowhere else.
	#functions = new Set();
	#kept = new Set();
	#active = new Set();
	#known = new Map();
	#exits = [];

	constructor(plans, node, keys) { Object.assign(this, { plans, node, keys }); }

	/** Returns false if the code in front of super() uses the object or can leave. */
	run({ base, ctor, members, properties, body, start }) {
		for (let plan = { node: this.node, base }; plan; plan = plan.base) this.#findFunctions(plan.node);
		let state = new Set();
		const visit = nodes => { for (const node of nodes) state = this.#visit(node, state); };
		if (base) {
			const before = ctor ? [...ctor.parameters, ...body.slice(0, start), ...body[start].expression.arguments] : [];
			if (before.some(usesThis)) return false;
			visit(before);
			if (this.#exits.length || !state) return false;
			state = new Set(base.fields.map(({ key }) => key));
			// Code of the base class can reach the fields of this one.
			if (base.escapes) this.#escape(state);
		}
		for (const member of members) if (member.initializer) {
			visit([member.initializer]);
			state = added(state, this.plans.key(member));
		}
		if (!base) visit(ctor?.parameters ?? []);
		state = added(state, ...properties.map(property => this.plans.key(property)));
		visit(body.slice(start + 1));
		state = this.#exits.reduce(both, state);
		if (state) for (const key of this.keys) if (!state.has(key)) this.unsafe.add(key);
		return true;
	}

	#escape(state) {
		this.escapes = true;
		for (const key of this.keys) if (!state.has(key)) this.unsafe.add(key);
		return state;
	}

	// A function in a field of the object can use it as soon as something reads that field.
	#findFunctions(node) {
		const fields = ts.isArrowFunction(node) && usesThis(node) && this.#fieldsWith(node);
		if (fields) {
			this.#kept.add(node);
			fields.forEach(key => this.#functions.add(key));
		}
		ts.forEachChild(node, child => this.#findFunctions(child));
	}
	// The fields that get this value, or undefined if it also goes elsewhere. In
	// this.a = this.b = value the inner store hands the value on.
	#fieldsWith(value) {
		const { plans, keys } = this, fields = [], add = key => keys.has(key) && fields.push(key);
		for (let node = value.parent; ; value = node, node = node.parent) {
			if (isWrapper(node)) continue;
			if (ts.isExpressionStatement(node)) return fields;
			if (isField(node)) return add(plans.key(node)) ? fields : undefined;
			const isStored = ts.isBinaryExpression(node) && node.operatorToken.kind === K.EqualsToken && node.right === value && isOwn(inner(node.left));
			if (!isStored || !add(plans.keyOf(inner(node.left)))) return;
		}
	}

	// The reads of an expression or statement in the order of the execution.
	// Code that may not run adds nothing to the state behind it.
	#visit(node, state) {
		if (!state || !node || ts.isTypeNode(node)) return state;
		const maybe = item => { this.#visit(item, state); return state; };
		const all = (nodes, from = state) => { for (const item of nodes) from = this.#visit(item, from); return from; };
		if (node.kind === K.ThisKeyword || node.kind === K.SuperKeyword) return this.#escape(state);
		if (ts.isFunctionLike(node)) return ts.isArrowFunction(node) && usesThis(node) && !this.#kept.has(node) ? this.#escape(state) : this.#visit(node.name, state);
		if (isOwn(node)) return this.#read(node, ts.isElementAccessExpression(node) ? this.#visit(node.argumentExpression, state) : state);
		if (ts.isBinaryExpression(node)) return this.#binary(node, state);
		if (isUpdate(node)) return this.#change(node.operand, this.#visit(node.operand, state));
		if (ts.isConditionalExpression(node)) {
			state = this.#visit(node.condition, state);
			return both(this.#visit(node.whenTrue, state), this.#visit(node.whenFalse, state));
		}
		if (ts.isCallExpression(node)) return this.#call(node, state);
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			state = this.#visit(node.expression, state);
			return ts.isOptionalChain(node) ? maybe(node.argumentExpression) : this.#visit(node.argumentExpression, state);
		}
		if (ts.isParameter(node) || ts.isBindingElement(node)) { maybe(node.initializer); return this.#visit(node.name, all([node.propertyName])); }
		if (ts.isVariableDeclaration(node)) return this.#visit(node.name, this.#visit(node.initializer, state));
		if (ts.isReturnStatement(node)) { this.#exits.push(this.#visit(node.expression, state)); return; }
		if (ts.isThrowStatement(node)) { this.#visit(node.expression, state); return; }
		if (ts.isBreakOrContinueStatement(node)) return;
		if (ts.isIfStatement(node)) {
			state = this.#visit(node.expression, state);
			return both(this.#visit(node.thenStatement, state), node.elseStatement ? this.#visit(node.elseStatement, state) : state);
		}
		if (ts.isForStatement(node)) {
			state = all([node.initializer, node.condition]);
			maybe(node.statement);
			return maybe(node.incrementor);
		}
		if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
			state = this.#visit(node.expression, state);
			if (ts.isVariableDeclarationList(node.initializer)) maybe(node.initializer);
			else this.#store(node.initializer, state);
			return maybe(node.statement);
		}
		if (ts.isWhileStatement(node)) { state = this.#visit(node.expression, state); return maybe(node.statement); }
		if (ts.isDoStatement(node)) { maybe(node.statement); return maybe(node.expression); }
		if (ts.isSwitchStatement(node)) {
			state = this.#visit(node.expression, state);
			for (const clause of node.caseBlock.clauses) { maybe(clause.expression); all(clause.statements); }
			return state;
		}
		if (ts.isLabeledStatement(node)) return maybe(node.statement);
		if (ts.isTryStatement(node)) {
			const ended = this.#visit(node.tryBlock, state), caught = node.catchClause && all([node.catchClause.variableDeclaration, node.catchClause.block]);
			const end = node.catchClause ? both(ended, caught) : ended, last = node.finallyBlock ? this.#visit(node.finallyBlock, state) : state;
			return end && last && added(end, ...last);
		}
		let next = state;
		ts.forEachChild(node, child => { next = this.#visit(child, next); });
		return next;
	}

	#binary(node, state) {
		const { left, right, operatorToken: { kind } } = node, target = inner(left);
		if (kind === K.EqualsToken) {
			// A pattern gets its value first.
			if (isPattern(target)) return this.#store(target, this.#visit(right, state));
			if (!isOwn(target)) return this.#visit(right, this.#visit(target, state));
			return this.#store(target, this.#visit(right, state));
		}
		state = this.#visit(left, state);
		const end = this.#visit(right, state);
		if (isLogical(kind)) return state;
		if (isLogicalStore(kind)) { this.#change(target, end); return state; }
		return isStore(kind) ? this.#change(target, end) : end;
	}

	// The store of a compound assignment, ++ or --, whose target is already read.
	#change(target, state) { return isOwn(inner(target)) ? this.#store(target, state) : state; }

	// A store into a target or a pattern, whose value is already there. A setter runs.
	#store(node, state) {
		if (!state) return;
		node = inner(node);
		if (isOwn(node)) {
			const key = this.plans.keyOf(node);
			return this.keys.has(key) ? added(state, key) : this.#follow(node, ts.isSetAccessorDeclaration, state);
		}
		if (ts.isSpreadElement(node)) return this.#store(node.expression, state);
		// A default may not run.
		if (ts.isBinaryExpression(node)) { this.#visit(node.right, state); return this.#store(node.left, state); }
		if (!isPattern(node)) return this.#visit(node, state);
		for (const item of node.elements ?? node.properties) {
			if (ts.isShorthandPropertyAssignment(item)) this.#visit(item.objectAssignmentInitializer, state);
			else if (ts.isPropertyAssignment(item)) state = this.#store(item.initializer, this.#visit(item.name, state));
			else state = this.#store(ts.isSpreadAssignment(item) ? item.expression : item, state);
		}
		return state;
	}

	#read(node, state) {
		if (!state) return;
		const key = this.plans.keyOf(node);
		if (!this.keys.has(key)) return this.#follow(node, ts.isGetAccessorDeclaration, state);
		if (!state.has(key)) this.unsafe.add(key);
		return this.#functions.has(key) ? this.#escape(state) : state;
	}

	#call(node, state) {
		const callee = inner(node.expression), isMember = isOwn(callee), field = isMember && this.keys.has(this.plans.keyOf(callee));
		if (!isMember || field || ts.isOptionalChain(node)) state = this.#visit(callee, state);
		for (const argument of node.arguments) {
			const next = this.#visit(argument, state);
			// The arguments behind ?. may not run.
			if (!ts.isOptionalChain(node)) state = next;
		}
		if (!state || !isMember) return state;
		// The function in a field gets the object as its this.
		return field ? this.#escape(state) : this.#follow(callee, ts.isMethodDeclaration, state);
	}

	// Walks through a method or accessor of the object, if no other class can have another one.
	#follow(access, isKind, state) {
		const { compiler } = this.plans, name = ts.isPropertyAccessExpression(access) ? access.name : access.argumentExpression;
		const found = compiler.checker.getSymbolAtLocation(name)?.declarations?.filter(isKind) ?? [], [member] = found.filter(item => item.body);
		// A script can override a member that is only written as private.
		if (!member || member.asteriskToken || has(member, K.AsyncKeyword) || !ts.isClassLike(member.parent) ||
			!ts.isPrivateIdentifier(member.name) && this.plans.isOverridden(ts.findAncestor(access, ts.isClassLike), this.plans.keyOf(access))) return this.#escape(state);
		// The walk through this member began with fewer fields, so it has found each read.
		if (this.#active.has(member)) return state;
		if (!this.#known.has(member)) this.#known.set(member, new Map());
		const results = this.#known.get(member), start = [...state].sort().join('\n');
		if (results.has(start)) return results.get(start);
		const exits = this.#exits;
		this.#exits = [];
		this.#active.add(member);
		let end = state;
		for (const item of [...member.parameters, member.body]) end = this.#visit(item, end);
		end = this.#exits.reduce(both, end);
		this.#active.delete(member);
		this.#exits = exits;
		results.set(start, end);
		return end;
	}
}
