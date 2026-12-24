// SilicTS validity of TypeScript's flow narrowing. Project license not selected.
import ts from 'typescript';
import { bare, Effects, isAccess, isFunction, isStep, isTarget, isWrite, items } from './effects.mjs';
import { presentType } from './optional-types.mjs';

const K = ts.SyntaxKind;
const unparen = node => { while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression; return node; };
const functionOwner = node => ts.findAncestor(node.parent, isFunction);
const isChoice = node => ts.isBinaryExpression(node) && [K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken].includes(node.operatorToken.kind);
const isNot = node => ts.isPrefixUnaryExpression(node) && node.operator === K.ExclamationToken;
const equality = new Map([[K.EqualsEqualsEqualsToken, [true, false]], [K.ExclamationEqualsEqualsToken, [false, false]], [K.EqualsEqualsToken, [true, true]], [K.ExclamationEqualsToken, [false, true]]]);
const isComparison = node => ts.isBinaryExpression(node) && equality.has(node.operatorToken.kind);
const isCondition = (node, parent) => (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === node ||
	(ts.isForStatement(parent) || ts.isConditionalExpression(parent)) && parent.condition === node;
const emptyFlags = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const isEmpty = type => !!(type.flags & emptyFlags);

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
	if (fields.length && fields.every(Boolean)) return { parts: fields.flatMap(field => items(fullType(checker, { symbol: field, type: checker.getTypeOfSymbolAtLocation(field, node) }))) };
	// The index of an SDK list has a machine type of its own.
	const signatures = checker.getIndexInfosOfType(owner), text = info => !!(info.keyType.flags & ts.TypeFlags.String);
	const signature = key && checker.isTypeAssignableTo(key, number) && signatures.find(info => !text(info)) || signatures.find(text);
	return { symbol, declaration, type: signature?.type ?? (declaration && checker.getTypeOfSymbolAtLocation(symbol, declaration)) };
}
const isOptional = symbol => !!(symbol?.flags & ts.SymbolFlags.Optional);
const fullType = (checker, { symbol, type }) => isOptional(symbol) ? checker.getNullableType(type, ts.TypeFlags.Undefined) : type;
/** The type that a guard found by `retest` has to test. */
export const guardType = (checker, node) => fullType(checker, declaredRead(checker, node));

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
 */
class Flow {
	states = new Map();
	#events = 0; #seen = {}; #jumps = new Map(); #handlers = [];
	constructor(check, owner, reference, all) {
		this.check = check; this.checker = check.checker; this.effects = check.effects;
		this.owner = owner; this.reference = reference; this.all = new Set(all);
		// Moving parts of the path can switch to another object during a store.
		this.fixed = reference.steps.length < 2 && !check.sound.assignments.get(reference.root)?.length;
		this.unstable = reference.unstable;
	}
	run() {
		const { owner } = this;
		// The caller may have tested the value before an inline call.
		let outer = owner;
		while (ts.isParenthesizedExpression(outer.parent ?? outer)) outer = outer.parent;
		const inline = !!outer.parent && ts.isCallExpression(outer.parent) && outer.parent.expression === outer || ts.isClassStaticBlockDeclaration(owner);
		let state = inline ? this.all : clean;
		if (ts.isSourceFile(owner)) this.list(owner.statements, state);
		else if (ts.isPropertyDeclaration(owner)) this.value(owner.initializer, state);
		else if (ts.isClassStaticBlockDeclaration(owner)) this.statement(owner.body, state);
		else {
			for (const parameter of owner.parameters) {
				if (parameter.initializer) state = join(state, this.value(parameter.initializer, state));
				state = this.bind(parameter.name, state);
			}
			if (ts.isBlock(owner.body)) this.statement(owner.body, state); else this.value(owner.body, state);
		}
	}
	matches(node) { return this.check.same(this.reference, this.check.reference(node)); }

	// Events.
	thrown(state) { const handler = this.#handlers.at(-1); if (handler) handler.thrown = join(handler.thrown, state); }
	change(stores, state) {
		if (!state || !this.check.affects(stores, this.reference)) return state;
		this.#events++;
		this.thrown(this.all);
		return this.all;
	}
	after(node, state) { return state && this.change(this.effects.of(node), state); }
	read(node, state) {
		if (!state) return state;
		if (this.unstable) state = this.all;
		this.states.set(node, join(this.states.get(node), state));
		this.#seen = { node, events: this.#events };
		// TypeScript knows every type that it shows here. The target of `&&=` shows the declared type.
		if (isWrite(node.parent) && node.parent.left === node) return state;
		const shown = this.checker.getTypeAtLocation(node), rest = [...state].filter(type => !this.check.covers(shown, type));
		return rest.length === state.size ? state : new Set(rest);
	}
	// The value of the reference that was read last is still its value.
	#current(node) { return this.#seen.events === this.#events && !this.unstable; }

	// Expressions. Each method returns the state after the evaluation.
	value(node, state) {
		if (!node || !state) return state;
		if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) return this.value(node.expression, state);
		if (isFunction(node)) return ts.isComputedPropertyName(node.name ?? node) ? this.value(node.name.expression, state) : state;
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
		if (ts.isClassLike(node)) return this.after(node, state);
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
			this.thrown(state);
		}
		state = this.after(node, state);
		if (!ts.isCallExpression(node) && this.matches(node)) return [this.read(node, join(state, skipped)), null];
		return [state, skipped];
	}
	assign(node, state) {
		const target = bare(node.left), kind = node.operatorToken.kind;
		if (ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target)) {
			// The receivers and keys of the targets are read as well.
			state = this.value(target, this.after(node, this.value(node.right, state)));
			return state && this.pattern(target) ? this.all : state;
		}
		state = this.operands(target, state);
		const events = this.#events, own = this.matches(target);
		if (kind === K.EqualsToken) return this.store(target, this.value(node.right, state), node.right, events);
		if (own) state = this.read(target, state); else if (isAccess(target)) state = this.change(this.effects.of(target), state);
		const logical = { [K.AmpersandAmpersandEqualsToken]: 'truthy', [K.BarBarEqualsToken]: 'truthy', [K.QuestionQuestionEqualsToken]: 'empty' }[kind];
		if (!logical) return this.store(target, this.value(node.right, state), undefined, events);
		const test = own ? { kind: logical } : undefined, on = kind !== K.BarBarEqualsToken;
		const stored = this.store(target, this.value(node.right, this.refine(state, test, on)), node.right, events);
		return join(this.refine(state, test, !on), stored);
	}
	pattern(target) {
		target = bare(target);
		if (ts.isArrayLiteralExpression(target)) return target.elements.some(item => this.pattern(ts.isSpreadElement(item) ? item.expression : item));
		if (ts.isObjectLiteralExpression(target)) return target.properties.some(item => this.pattern(item.initializer ?? item.expression ?? item.name));
		return isWrite(target) ? this.pattern(target.left) : this.matches(target);
	}
	store(target, state, source, events = this.#events) {
		if (!state) return state;
		target = bare(target);
		if (!this.matches(target)) return this.change(this.effects.into(target), state);
		if (this.unstable || !this.fixed && events !== this.#events) return this.change(this.effects.into(target), this.all);
		// The new value can itself have types that TypeScript does not know.
		const extra = source && this.check.valueExtras(source);
		if (!extra?.size) return clean;
		state = extra === this.check.every ? this.all : extra;
		this.thrown(state);
		return state;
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
		const call = ts.isCallExpression(node) && this.check.predicate(node);
		state = this.value(node, state);
		const test = call && !call.asserts ? this.test(call.argument, call.test) : this.test(node, { kind: 'truthy' });
		return [this.refine(state, test, true), this.refine(state, test, false)];
	}
	compare(node, left, right, state) {
		const [positive, loose] = equality.get(node.operatorToken.kind);
		state = this.value(left, state);
		let test = this.test(left, { kind: 'equal', loose, types: this.check.operand(right) });
		const events = this.#events;
		state = this.value(right, state);
		if (events !== this.#events) test = undefined;
		test ??= this.test(right, { kind: 'equal', loose, types: this.check.operand(left) });
		const yes = this.refine(state, test, true), no = this.refine(state, test, false);
		return positive ? [yes, no] : [no, yes];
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
		const next = new Set([...state].flatMap(type => this.check.apply(type, test, result)));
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
		if (ts.isReturnStatement(node)) return this.jump(undefined, this.value(node.expression, state));
		if (ts.isThrowStatement(node)) { this.thrown(this.value(node.expression, state)); return null; }
		if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
			let target = ts.findAncestor(node.parent, parent => node.label ? ts.isLabeledStatement(parent) && parent.label.text === node.label.text :
				ts.isIterationStatement(parent, false) || ts.isBreakStatement(node) && ts.isSwitchStatement(parent));
			if (ts.isContinueStatement(node)) while (ts.isLabeledStatement(target)) target = target.statement;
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
			else if (state && this.matches(declaration.name)) state = declaration.initializer ? this.store(declaration.name, state, declaration.initializer) : clean;
		}
		return state;
	}
	// The names of a pattern read their fields in order.
	bind(pattern, state, source) {
		if (!state || ts.isIdentifier(pattern)) return state && this.matches(pattern) ? clean : state;
		state = this.after(pattern, state);
		for (const [index, element] of pattern.elements.entries()) {
			if (ts.isOmittedExpression(element)) continue;
			if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) state = this.value(element.propertyName.expression, state);
			const key = this.check.key(element, index);
			const field = source && key !== undefined && !element.dotDotDotToken ? { ...source, steps: [...source.steps, key] } : undefined;
			if (field && this.check.same(this.reference, field)) this.states.set(element, join(this.states.get(element), this.unstable ? this.all : state));
			if (element.initializer) state = join(state, this.value(element.initializer, state));
			state = this.bind(element.name, state, field);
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
			const test = events === this.#events && this.test(subject, { kind: 'equal', loose: false, types: this.check.operand(clause.expression) });
			entries.push(this.refine(state, test, true));
			state = this.refine(state, test, false);
		}
		const jump = this.target(node);
		let falls = null;
		for (const [index, clause] of clauses.entries()) falls = this.list(clause.statements, join(entries[index] === undefined ? state : entries[index], falls));
		return join(falls, clauses.some(ts.isDefaultClause) ? null : state, this.leave(node, jump));
	}
	attempt(node, state) {
		const last = node.finallyBlock && { last: true, thrown: null, pending: [] };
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
		if (!last) return end;
		this.#handlers.pop();
		const { pending } = last, abrupt = join(last.thrown, ...pending.map(item => item.state));
		if (abrupt) {
			const after = this.statement(node.finallyBlock, abrupt);
			if (last.thrown) this.thrown(after);
			for (const { to } of pending) this.jump(to, after);
		}
		return this.statement(node.finallyBlock, end);
	}
}

/**
 * Whether the type that TypeScript shows for a read can be out of date. It
 * keeps the narrowing of a property, an element and a variable that a closure
 * writes across a call, although the call can change the value.
 */
export class NarrowingCheck {
	/** Guards that test a value again. Each names the read whose narrowing is out of date. */
	retested = new Map();
	/** Marks a value that can hold every declared type. */
	every = new Set([undefined]);
	#flows = new Map(); #references = new WeakMap(); #sources = new Map(); #active = new Set(); #running = []; #open = 0;
	constructor(sound) { this.sound = sound; this.checker = sound.checker; this.effects = new Effects(sound); }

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
				const member = this.sound.memberSymbol(at), element = this.effects.numericKey(at) || !names || !member || this.effects.builtin(member.declarations?.[0]);
				result = { root: owner.root, steps: [...owner.steps, key], names: new Set([...owner.names, ...names ?? []]), elements: owner.elements || element,
					open: owner.open || !names || names.length > 1, unstable: owner.unstable || !!this.effects.hidden(at).length };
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
	affects(stores, reference) {
		if (stores.symbols.has(reference.root)) return true;
		if (!reference.steps.length) return false;
		return stores.any || stores.elements && reference.elements || !!reference.open && stores.names.size > 0 || [...reference.names].some(name => stores.names.has(name));
	}
	/** Whether TypeScript's type includes this one. */
	covers(shown, type) {
		if (!this.checker.isTypeAssignableTo(type, shown)) return false;
		const kind = this.sound.types.nativeKind(type);
		return !kind || items(shown).some(item => (this.sound.types.nativeKind(item) ?? kind) === kind);
	}

	// Tests.
	#kind(type) {
		const { flags } = type, F = ts.TypeFlags, native = this.sound.types.nativeKind(type);
		if (native) return ['u64', 'i64', 'usize', 'isize', 'int'].includes(native) ? undefined : 'number';
		return flags & (F.Undefined | F.Void) ? 'undefined' : flags & F.Null ? 'null' : flags & F.StringLike ? 'string' : flags & F.BooleanLike ? 'boolean' :
			flags & F.NumberLike ? 'number' : flags & F.BigIntLike ? 'bigint' : flags & F.ESSymbolLike ? 'symbol' : flags & (F.Object | F.NonPrimitive) ? 'object' : undefined;
	}
	#literal(type) {
		const F = ts.TypeFlags;
		return type.flags & (F.StringLiteral | F.NumberLiteral) ? type.value : type.flags & F.BooleanLiteral ? this.checker.typeToString(type) === 'true' : undefined;
	}
	/** The types that a type can still have after a test with this result. */
	apply(type, test, result) {
		const { checker } = this, empty = isEmpty(type), literal = this.#literal(type), kind = this.#kind(type);
		switch (test.kind) {
			case 'empty': return empty === result ? [type] : [];
			case 'truthy':
				if (empty) return result ? [] : [type];
				return literal !== undefined ? !!literal === result ? [type] : [] : kind === 'object' && !result ? [] : [type];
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
					return same(other) || !empty && literal !== undefined && literal === this.#literal(other) ? [] : [type];
				}
				return [...new Set(test.types.flatMap(other => {
					const known = same(other);
					if (known !== undefined) return known ? [type] : [];
					const value = this.#literal(other), otherKind = this.#kind(other);
					if (literal !== undefined && value !== undefined && literal !== value || kind && otherKind && kind !== otherKind) return [];
					return checker.isTypeAssignableTo(other, type) ? [other] : [type];
				}))];
			}
			case 'is': {
				if (!result) return checker.isTypeAssignableTo(type, test.type) ? [] : [type];
				return [...new Set(items(test.type).flatMap(other => checker.isTypeAssignableTo(type, other) ? [type] : checker.isTypeAssignableTo(other, type) ? [other] :
					kind && this.#kind(other) && kind !== this.#kind(other) ? [] : [type]))];
			}
			case 'in': {
				if (kind && kind !== 'object') return [];
				const field = checker.getPropertyOfType(type, test.name);
				return !result && field && !isOptional(field) ? [] : [type];
			}
			case 'member': {
				if (empty) return test.optional && this.apply(checker.getUndefinedType(), test.test, result).length ? [type] : [];
				const field = checker.getPropertyOfType(type, test.name);
				if (!field) return [type];
				const values = items(fullType(checker, { symbol: field, type: checker.getTypeOfSymbol(field) }));
				return values.some(value => this.apply(value, test.test, result).length) ? [type] : [];
			}
		}
		return [type];
	}
	/** The types that the other side of a comparison can have. */
	operand(node) {
		const at = unparen(node), read = isAccess(at) || ts.isIdentifier(at) && at.text !== 'undefined' ? declaredRead(this.checker, at) : {};
		return read.parts ?? items(read.type ? fullType(this.checker, read) : this.checker.getTypeAtLocation(at));
	}
	instance(node) {
		const prototype = this.checker.getTypeAtLocation(node).getProperty('prototype');
		return prototype && { kind: 'is', type: this.checker.getTypeOfSymbolAtLocation(prototype, node) };
	}
	predicate(call) {
		const signature = this.checker.getResolvedSignature(call), found = signature && this.checker.getTypePredicateOfSignature(signature);
		if (!found || found.parameterIndex === undefined) return;
		return { argument: call.arguments[found.parameterIndex], asserts: found.kind === ts.TypePredicateKind.AssertsIdentifier, test: found.type ? { kind: 'is', type: found.type } : { kind: 'truthy' } };
	}

	// States of single reads.
	/** The types that a value can have although TypeScript does not show them. */
	valueExtras(node) {
		const at = bare(node), extras = (...list) => list.includes(this.every) ? this.every : join(...list) ?? clean;
		if (ts.isConditionalExpression(at)) return extras(this.valueExtras(at.whenTrue), this.valueExtras(at.whenFalse));
		if (isChoice(at)) {
			// The left side is the result only if it passes the test.
			const operator = at.operatorToken.kind, test = { kind: operator === K.QuestionQuestionToken ? 'empty' : 'truthy' }, left = this.valueExtras(at.left);
			return extras(left === this.every ? left : new Set([...left].flatMap(type => this.apply(type, test, operator === K.BarBarToken))), this.valueExtras(at.right));
		}
		if (ts.isBinaryExpression(at) && (isWrite(at) || at.operatorToken.kind === K.CommaToken)) return this.valueExtras(at.right);
		if (ts.isObjectLiteralExpression(at) || ts.isArrayLiteralExpression(at)) {
			const parts = ts.isArrayLiteralExpression(at) ? at.elements : at.properties.map(item => item.initializer ?? (ts.isShorthandPropertyAssignment(item) ? item.name : undefined));
			return parts.some(part => part && !ts.isSpreadElement(part) && this.valueExtras(part).size) ? this.every : clean;
		}
		if (!isAccess(at) && !ts.isIdentifier(at)) return clean;
		const state = this.state(at), shown = this.checker.getTypeAtLocation(at);
		return state === this.every ? state : new Set([...state].filter(type => !this.covers(shown, type)));
	}
	// Whether a variable needs its flow at all.
	#stable(symbol, node) {
		const writes = this.sound.assignments.get(symbol) ?? [], { valueDeclaration: declaration } = symbol, owner = functionOwner(node);
		if (writes.length && (functionOwner(declaration) !== owner || writes.some(write => functionOwner(write) !== owner))) return false;
		if (this.#sources.has(symbol)) return !this.#sources.get(symbol);
		if (this.#active.has(symbol)) { this.#active.add('cycle'); return true; }
		this.#active.add(symbol);
		const sources = [ts.isVariableDeclaration(declaration) && declaration.initializer, ...writes.map(write => isWrite(write) && write.right)].filter(Boolean);
		const open = this.#open, extra = sources.some(source => this.valueExtras(source).size);
		this.#active.delete(symbol);
		// A cycle leaves the answer open unless this variable began the search.
		if (open === this.#open && (extra || !this.#active.has('cycle') || this.#active.size === 1)) this.#sources.set(symbol, extra);
		if (this.#active.size === 1) this.#active.delete('cycle');
		return !extra;
	}
	#declared(node) { const read = declaredRead(this.checker, node); return read.parts ?? (read.type ? items(fullType(this.checker, read)) : []); }
	#owner(node) {
		return ts.findAncestor(node, at => ts.isSourceFile(at) || isFunction(at) && !!at.body && !ts.isTypeNode(at) && (at.parameters.includes(this.#part(node, at)) || at.body === this.#part(node, at)) ||
			ts.isPropertyDeclaration(at) && at.initializer && at.initializer === this.#part(node, at) || ts.isClassStaticBlockDeclaration(at));
	}
	#part(node, owner) { let at = node; while (at.parent && at.parent !== owner) at = at.parent; return at; }
	flow(node, reference, declared) {
		const owner = this.#owner(node);
		if (!this.#flows.has(owner)) this.#flows.set(owner, []);
		const flows = this.#flows.get(owner);
		// The type of a member depends on the type of its receiver.
		let flow = flows.find(item => this.same(item.reference, reference) && item.all.size === new Set(declared).size && declared.every(type => item.all.has(type)));
		if (flow) return flow;
		// A stored value can read the variable itself: name = name ?? other.
		const open = this.#open;
		flow = new Flow(this, owner, reference, declared);
		flows.push(flow); this.#running.push(flow);
		flow.run();
		this.#running.pop();
		// It read a flow that had not ended. Ask again after that one. Long
		// chains of such variables keep the wider answer.
		if (open !== this.#open && this.#running.length && this.#running.length < 4) flows.splice(flows.indexOf(flow), 1);
		return flow;
	}
	state(node) {
		const reference = this.reference(node);
		// TypeScript narrows no other reads, except for members of super.
		if (!reference) { let root = unparen(node); while (isAccess(root)) root = unparen(root.expression); return root.kind === K.SuperKeyword ? this.every : clean; }
		if (!reference.steps.length) {
			if (reference.root === 'this' || !reference.root.valueDeclaration) return clean;
			const { valueDeclaration: declaration } = reference.root;
			if (!ts.isVariableDeclaration(declaration) && !ts.isParameter(declaration) && !ts.isBindingElement(declaration) || this.#stable(reference.root, node)) return clean;
		}
		const flow = this.flow(node, reference, this.#declared(node));
		// Only the running flow itself sees every later change of its states.
		if (this.#running.includes(flow) && (flow !== this.#running.at(-1) || this.#active.size)) { this.#open++; return this.every; }
		return flow.states.get(node) ?? this.every;
	}
	/** Whether the value can have a type outside of the one TypeScript shows. */
	outdated(node, read, narrowed) {
		const state = this.state(node);
		return state === this.every || [...state].some(type => !this.covers(narrowed, type));
	}
	/** The name of the field that an element of a pattern reads, if it is known. */
	key(element, index) {
		if (ts.isArrayBindingPattern(element.parent)) return String(index);
		const name = element.propertyName ?? element.name;
		if (!ts.isComputedPropertyName(name)) return name.text;
		const type = this.checker.getTypeAtLocation(name.expression);
		return type.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral) ? String(type.value) : undefined;
	}
	/** Whether a name in a pattern takes the outdated type of a field. */
	outdatedPattern(element) {
		const declaration = ts.walkUpBindingElementsAndPatterns(element), path = [];
		if (!ts.isVariableDeclaration(declaration) || !declaration.initializer || element.dotDotDotToken || element.initializer || !ts.isIdentifier(element.name)) return false;
		for (let at = element; ts.isBindingElement(at); at = at.parent.parent) {
			if (at.dotDotDotToken) return false;
			const key = this.key(at, at.parent.elements.indexOf(at));
			if (key === undefined) return false;
			path.unshift(key);
		}
		const base = this.reference(declaration.initializer);
		if (!base) return false;
		// Walk the declared types. TypeScript shows the narrowed one.
		let type = this.checker.getTypeAtLocation(declaration.initializer), field;
		for (const key of path) {
			field = type && this.checker.getPropertyOfType(this.checker.getNonNullableType(type), key);
			if (!field) return false;
			type = fullType(this.checker, { symbol: field, type: this.checker.getTypeOfSymbol(field) });
		}
		const shown = this.checker.getTypeAtLocation(element.name);
		if (items(type).every(item => this.covers(shown, item))) return false;
		const reference = { ...base, steps: [...base.steps, ...path], names: new Set([...base.names, ...path]), elements: base.elements || path.some(key => /^\d+$/.test(key)) };
		const state = this.flow(declaration, reference, items(type)).states.get(element);
		return !state || [...state].some(item => !this.covers(shown, item));
	}
	/**
	 * A guard reads the value again, so its test is right with the declared
	 * type. The result can still show the lost part: `flag && other` is then
	 * undefined where TypeScript promises a Boolean. Only a condition hides it.
	 */
	retest(node, read, narrowed) {
		const { checker } = this;
		if (read.parts) return false;
		const declared = fullType(checker, read), nodes = [node];
		let at = node, parent = at.parent, value = true;
		while (ts.isParenthesizedExpression(parent) || ts.isTypeOfExpression(parent) || isNot(parent)) {
			if (!ts.isParenthesizedExpression(parent)) value = false;
			else if (value) nodes.push(parent);
			at = parent; parent = at.parent;
		}
		// A test gives a Boolean or selects a branch.
		const tests = !value || isCondition(at, parent) || isComparison(parent) || ts.isSwitchStatement(parent) && parent.expression === at;
		if (!tests) {
			if (this.#inherited(at, node, narrowed)) return this.#record(nodes, node);
			if (!isChoice(parent)) return false;
			const left = parent.left === at, choice = parent, own = nodes.length;
			while (isChoice(parent) || ts.isParenthesizedExpression(parent)) {
				nodes.push(parent);
				at = parent; parent = at.parent;
			}
			if (!isCondition(at, parent) && !isNot(parent)) {
				if (!left || choice.operatorToken.kind === K.AmpersandAmpersandToken) return false;
				nodes.length = own;
				const present = checker.getNonNullableType(declared), result = checker.getTypeAtLocation(choice);
				const numeric = type => items(type).every(item => item.flags & ts.TypeFlags.NumberLike || this.sound.types.nativeKind(item));
				if (!(numeric(present) && numeric(result)) && !checker.isTypeAssignableTo(present, checker.getBaseTypeOfLiteralType(result))) return false;
			}
		}
		return this.#record(nodes, node);
	}
	#record(nodes, node) { for (const item of nodes) this.retested.set(item, node); return true; }
	// A member of the base class works for every value.
	#inherited(at, node, narrowed) {
		const access = at.parent;
		if (!isAccess(access) || access.expression !== at || isTarget(access) || ts.isOptionalChain(access)) return false;
		const names = this.effects.names(access), state = this.state(node);
		if (state === this.every || names?.length !== 1) return false;
		const shown = this.checker.getPropertyOfType(narrowed, names[0]);
		return !!shown && [...state].every(type => {
			if (this.covers(narrowed, type)) return true;
			const field = !isEmpty(type) && type.isClass() && this.checker.isTypeAssignableTo(narrowed, type) && this.checker.getPropertyOfType(type, names[0]);
			return !!field && !isOptional(field) && this.covers(this.checker.getTypeOfSymbol(shown), this.checker.getTypeOfSymbol(field));
		});
	}
}
