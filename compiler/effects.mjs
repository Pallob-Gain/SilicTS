// SilicTS summaries of what an expression can change. Project license not selected.
import path from 'node:path';
import ts from 'typescript';
import { Lookalikes } from './joined-classes.mjs';
import { presentType } from './optional-types.mjs';

const K = ts.SyntaxKind;
export const isFunction = node => ts.isFunctionLike(node) && !ts.isCallSignatureDeclaration(node) && !ts.isConstructSignatureDeclaration(node);
export const isAccess = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
export const isWrite = node => ts.isBinaryExpression(node) && node.operatorToken.kind >= K.FirstAssignment && node.operatorToken.kind <= K.LastAssignment;
export const isStep = node => (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [K.PlusPlusToken, K.MinusMinusToken].includes(node.operator);
export const items = type => type.isUnion() ? type.types : [type];
/** The expression below parentheses, assertions and `!`. */
export function bare(node) {
	while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
	return node;
}
const has = (node, kind) => !!ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some(item => item.kind === kind);
const decorated = node => ts.canHaveDecorators(node) && !!ts.getDecorators(node)?.length;
// A method of a class of the program.
const isMethod = node => ts.isMethodDeclaration(node) && ts.isClassLike(node.parent) && !node.getSourceFile().isDeclarationFile;
const isLiteralFunction = node => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const plainFlags = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike |
	ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never;

// Members of built-in types that change no list, Map, Set or buffer.
const readers = new Set(['at', 'lastIndexOf', 'slice', 'concat', 'indexOf', 'includes', 'join', 'map', 'filter', 'forEach', 'some', 'every', 'find',
	'findIndex', 'reduce', 'keys', 'values', 'entries', 'get', 'has', 'toString', 'toLocaleString', 'stringify', 'parse', 'log', 'error', 'isArray',
	'then', 'catch', 'finally', 'resolve', 'reject', 'all', 'race', 'any', 'allSettled', 'next']);
const converters = new Set(['join', 'toString', 'toLocaleString', 'stringify', 'log', 'error']);
const conversions = new Set(['toString', 'toLocaleString', 'valueOf', 'toJSON']);
const iterators = new Set(['Iterable', 'IterableIterator', 'Iterator', 'IteratorObject', 'IterableCursor', 'Generator',
	'AsyncIterable', 'AsyncIterableIterator', 'AsyncIterator', 'AsyncIterableCursor', 'AsyncGenerator']);

// Every value with the right fields is a result of an iterator, also one with getters.
const results = new Set(['IteratorYieldResult', 'IteratorReturnResult']);

/** What code can store: named fields, variables, elements, or fields of any name. */
class Stores {
	names = new Set(); symbols = new Set(); elements = false; any = false;
	add(other) {
		for (const name of other.names) this.names.add(name);
		for (const symbol of other.symbols) this.symbols.add(symbol);
		this.elements ||= other.elements; this.any ||= other.any;
	}
}
const nothing = new Stores();
// Stores of one node, the functions it calls, and whether it can call others.
class Step {
	stores = new Stores(); calls = new Set(); open = false;
	clear() { this.stores = new Stores(); this.calls.clear(); this.open = false; }
	join(other) { this.stores.add(other.stores); this.open ||= other.open; for (const call of other.calls) this.calls.add(call); }
	get empty() { return !this.open && !this.calls.size && !this.stores.any && !this.stores.elements && !this.stores.names.size && !this.stores.symbols.size; }
}
const idle = new Step();
const acts = node => ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node) || ts.isDecorator(node) || isAccess(node) ||
	ts.isBinaryExpression(node) || isStep(node) || ts.isDeleteExpression(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isSpreadElement(node) ||
	ts.isYieldExpression(node) || ts.isSpreadAssignment(node) || ts.isBindingPattern(node) || ts.isTemplateExpression(node) || ts.isClassLike(node);

/**
 * Finds what a call, a getter, a constructor or an iterator can change. A call
 * without a known target can reach every function of the program, so it counts
 * as all of their stores. Fields are told apart by name, never by object.
 */
export class Effects {
	#steps = new Map(); #units = new Map(); #totals = new Map(); #owners = new Map(); #program; #members;
	constructor(sound) { this.sound = sound; this.checker = sound.checker; this.lookalikes = Lookalikes.inSource(sound); }
	/** The same names, but no call, store or accessor changes anything. */
	get still() {
		const none = { value: () => nothing };
		return Object.create(this, { of: none, into: none, reads: none, program: none, hidden: { value: () => [] } });
	}

	plain(type) { return items(type).every(item => item.flags & plainFlags || this.sound.types.nativeKind(item)); }
	#symbol(node) { return this.sound.types.symbol(node); }
	// Declared by the SDK itself. A declaration beside a JavaScript module is application code.
	builtin(declaration) {
		const file = declaration?.getSourceFile(), { primitiveFile } = this.sound.options;
		return !!file?.isDeclarationFile && !!primitiveFile && !path.relative(path.dirname(primitiveFile), file.fileName).startsWith('..');
	}
	/** Whether stepping through a value runs no application code. */
	iterable(type) {
		return items(type).every(item => {
			if (this.plain(item) || ['array', 'tuple'].includes(this.sound.types.type(item).kind)) return true;
			const symbol = item.getSymbol();
			return !!symbol && !iterators.has(symbol.name) && this.builtin(symbol.valueDeclaration ?? symbol.declarations?.[0]);
		});
	}
	// The name of a member, or * when only the program knows it, as for a symbol.
	#memberName(name) {
		if (!ts.isComputedPropertyName(name)) return name.text;
		const key = this.checker.getTypeAtLocation(name.expression);
		return key.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral) ? String(key.value) : '*';
	}
	// Functions and accessors of the program by member name.
	members() {
		if (this.#members) return this.#members;
		const accessors = new Map(), methods = new Map(), fields = new Map(), stored = new Set(), literals = [], classes = new Set(), put = (map, name, node) => map.has(name) ? map.get(name).push(node) : map.set(name, [node]);
		const visit = node => {
			if (ts.isClassLike(node)) classes.add(this.checker.getTypeAtLocation(node).getSymbol());
			else if (ts.isObjectLiteralExpression(node) && !isTarget(node)) literals.push(node);
			if (node.name && (ts.isClassElement(node) || ts.isObjectLiteralElement(node))) {
				const text = this.#memberName(node.name);
				if (ts.isAccessor(node) || ts.isPropertyDeclaration(node) && (decorated(node) || has(node, K.AccessorKeyword))) put(accessors, text, node);
				else if (ts.isMethodDeclaration(node) || conversions.has(text)) put(methods, text, node);
				if (!ts.isMethodDeclaration(node)) put(fields, text, node);
			} else if (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent)) put(fields, node.name.text, node);
			else if (isAccess(node) && (isTarget(node) || isWrite(node.parent) && node.parent.left === node)) for (const name of this.names(node) ?? [this.numericKey(node) ? '0' : '*']) stored.add(name);
			ts.forEachChild(node, visit);
		};
		for (const file of this.sound.program.getSourceFiles()) if (!file.isDeclarationFile) visit(file);
		return this.#members = { accessors, methods, fields, stored, literals, classes };
	}
	/** Whether an assignment can give a member of this name another value. Any number can be the key of an element. */
	#isStored(name) {
		const { stored } = this.members();
		return stored.has(name) || stored.has('*') || stored.has('0') && String(Number(name)) === name;
	}
	/** The accessors that a read or store of this member can run. */
	accessors(receiver, name, symbol) {
		const all = this.members().accessors, named = [...all.get(name) ?? [], ...all.get('*') ?? []];
		if (!named.length) return [];
		const declarations = symbol?.declarations ?? [];
		if (declarations.length && declarations.every(item => this.builtin(item) && !results.has(item.parent.name?.text))) return [];
		// A field of a class stays a field in every subclass. An interface can take it from the class.
		const field = item => (ts.isPropertyDeclaration(item) && !has(item, K.AbstractKeyword) && !has(item, K.AccessorKeyword) && !decorated(item)) ||
			ts.isParameter(item) || ts.isMethodDeclaration(item);
		const receivers = items(receiver).map(type => this.checker.getBaseConstraintOfType(type) ?? type);
		// Classes are nominal, so one class of an intersection is enough when it has the field.
		const holds = type => type.isIntersection() ? type.types.some(part => holds(part) && this.checker.getPropertyOfType(part, name)?.declarations?.every(field)) : type.getSymbol()?.flags & ts.SymbolFlags.Class;
		if (declarations.length && declarations.every(field) && receivers.every(holds)) {
			const shown = this.#shownClasses(receiver);
			return shown.length ? named.filter(item => shown.some(node => this.lookalikes.looksLike(item.parent, node, has(item, K.StaticKeyword)))) : [];
		}
		return named.filter(item => {
			if (declarations.includes(item)) return true;
			// The type of a generic owner names a parameter that no reader knows, but the names of its members still tell.
			const inside = ts.findAncestor(item, node => node.typeParameters?.length);
			const fits = (a, b, generic) => generic ? b.getProperties().every(member => member.flags & ts.SymbolFlags.Optional || this.checker.getPropertyOfType(a, member.name)) : this.checker.isTypeAssignableTo(a, b);
			return this.#carriers(item).some(owner => receivers.some(type => { const generic = inside || owner.typeParameters?.length; return fits(owner, type, generic) || fits(type, owner, generic); }));
		});
	}
	// The classes in a type that TypeScript can also show for another value. The type of `this` always names the right one.
	#shownClasses(type) {
		return items(type).filter(item => !(item.flags & ts.TypeFlags.TypeParameter && item.isThisType) || this.lookalikes.lends())
			.flatMap(item => { const base = this.checker.getBaseConstraintOfType(item) ?? item; return base.isIntersection() ? base.types : [base]; })
			.map(item => item.getSymbol()?.valueDeclaration).filter(node => node && ts.isClassLike(node) && !node.getSourceFile().isDeclarationFile);
	}
	/**
	 * The functions of records and other classes that a call of this method can
	 * run, because they have the same members, or undefined if one is not known.
	 */
	hiddenBodies(method) {
		const { methods, fields, literals } = this.members(), name = this.#memberName(method.name), shown = method.parent, found = [];
		const isHere = (node, isStatic) => node !== shown && this.lookalikes.looksLike(node, shown, isStatic);
		if (this.lookalikes.builtins(shown, name)?.length !== 0) return;
		for (const item of new Set([...methods.get(name) ?? [], ...fields.get(name) ?? [], ...fields.get('*') ?? []])) {
			if (!isHere(this.#ownerOf(item), has(item, K.StaticKeyword))) continue;
			const value = ts.isMethodDeclaration(item) ? item : item.initializer && bare(item.initializer);
			if (!value || value !== item && (!isLiteralFunction(value) || this.#isStored(name))) return;
			// The classes that extend an abstract one have methods of their own.
			if (value.body) found.push(value);
		}
		// The member of { ...other } is not known.
		return literals.some(literal => !literal.properties.some(item => item.name && this.#memberName(item.name) === name) && isHere(literal)) ? undefined : found;
	}
	#ownerOf(member) { return ts.isParameter(member) ? member.parent.parent : member.parent; }
	// A record, a value of the SDK or a field of another class can hold the function that a class shows as its method.
	#runHidden(step, callee, name, call) {
		const { methods, fields, literals } = this.members(), shown = this.#shownClasses(presentType(this.checker, callee.expression)), returning = this.returning(callee.expression, name);
		if (!shown.length && !returning.length) return;
		const isHere = (node, isStatic) => shown.some(own => own !== node && this.lookalikes.looksLike(node, own, isStatic)) || returning.some(type => this.lookalikes.belongs(node, type, isStatic));
		for (const item of [...methods.get(name) ?? [], ...fields.get(name) ?? [], ...fields.get('*') ?? []]) {
			const owner = this.#ownerOf(item), value = item.initializer && bare(item.initializer);
			// The methods of all classes with this name already count.
			if (ts.isMethodDeclaration(item) && ts.isClassLike(owner) || !isHere(owner, has(item, K.StaticKeyword))) continue;
			this.#run(step, value && isLiteralFunction(value) && !this.#isStored(name) ? value : item);
			// The function that a getter returns is not known.
			step.open ||= ts.isAccessor(item);
		}
		for (const literal of literals) step.open ||= !literal.properties.some(item => item.name && this.#memberName(item.name) === name) && isHere(literal);
		for (const builtins of [...shown.map(own => this.lookalikes.builtins(own, name)), returning.flatMap(type => this.checker.getPropertyOfType(type, name)?.declarations ?? []).filter(item => this.builtin(item))])
			if (builtins) for (const item of builtins) this.#builtin(step, call, item); else step.open = true;
	}
	// The types of the values that have an accessor: the class itself for a static one. A subclass can have more members.
	#carriers(accessor) {
		const known = this.#owners.get(accessor);
		if (known) return known;
		const type = this.checker.getTypeAtLocation(accessor.parent), symbol = type.getSymbol(), fixed = has(accessor, K.StaticKeyword);
		const classes = ts.isClassLike(accessor.parent) && symbol ? [symbol, ...[...this.members().classes].filter(item => this.#extends(item, symbol))] : [];
		const result = classes.length ? classes.map(item => fixed ? this.checker.getTypeOfSymbol(item) : this.checker.getDeclaredTypeOfSymbol(item)) :
			// A new literal must not have other fields than its type. The same literal in a variable can have them.
			[type, ...type.members ? [this.checker.createAnonymousType(symbol, type.members, [], [], [])] : []];
		this.#owners.set(accessor, result);
		return result;
	}
	#extends(symbol, base) {
		return !!symbol && (this.checker.getDeclaredTypeOfSymbol(symbol).getBaseTypes() ?? []).some(type => type.getSymbol() === base || this.#extends(type.getSymbol(), base));
	}
	/** The names of a member read, or undefined when the key is only known at run time. */
	names(node) {
		if (ts.isPropertyAccessExpression(node)) return [node.name.text];
		const keys = items(this.checker.getTypeAtLocation(node.argumentExpression));
		return keys.every(key => key.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)) ? keys.map(key => String(key.value)) : undefined;
	}
	numericKey(node) {
		return ts.isElementAccessExpression(node) && items(this.checker.getTypeAtLocation(node.argumentExpression)).every(key => key.flags & ts.TypeFlags.NumberLike || this.sound.types.nativeKind(key));
	}
	// A list, a tuple, a text and a typed array hold data under their numeric keys.
	#hasElements(type) {
		if (this.plain(type) || ['array', 'tuple'].includes(this.sound.types.type(type).kind)) return true;
		const symbol = type.getSymbol();
		return !!symbol && this.builtin(symbol.valueDeclaration ?? symbol.declarations?.[0]);
	}
	/** The accessors behind an access expression. */
	hidden(node) {
		const { accessors } = this.members(), numeric = this.numericKey(node);
		if (!accessors.size) return [];
		const names = this.names(node), receiver = presentType(this.checker, node.expression);
		if (numeric && items(receiver).every(item => this.#hasElements(item))) return [];
		if (names) return names.flatMap(name => [...this.accessors(receiver, name, this.checker.getPropertyOfType(receiver, name) ?? this.sound.memberSymbol(node)),
			...this.returning(node.expression, name).flatMap(type => this.accessors(type, name, this.checker.getPropertyOfType(type, name)))]);
		// device[i] can run `get 0()`, but never a getter with another kind of name.
		if (numeric) return [...accessors.keys()].filter(name => name === '*' || String(Number(name)) === name)
			.flatMap(name => this.accessors(receiver, name, this.checker.getPropertyOfType(receiver, name)));
		// The keys of a record are data. A class or a structural type can hide a getter.
		return this.checker.getIndexInfosOfType(receiver).length ? [] : [...this.members().accessors.keys()].flatMap(name => this.accessors(receiver, name, this.checker.getPropertyOfType(receiver, name)));
	}
	/**
	 * The types with this member that a test excludes here although a call or
	 * store behind it can bring them back. The source check refuses the read for
	 * a type without the member.
	 */
	returning(node, name) {
		node = bare(node);
		if (!isAccess(node) && !(ts.isIdentifier(node) && this.sound.assignments.get(this.#symbol(node))?.length)) return [];
		const shown = items(this.checker.getTypeAtLocation(node)), types = this.sound.narrowing.declared(node).filter(type => !this.plain(type) && !shown.includes(type) && this.checker.getPropertyOfType(type, name));
		return types.length && !this.#isFresh(node) ? types : [];
	}
	// Whether nothing has run since `v instanceof A` in `if (v instanceof A) v.go();`.
	#isFresh(node) {
		const { narrowing } = this.sound, reference = narrowing.reference(node);
		const isQuiet = at => {
			const { open, calls, stores } = this.step(at);
			return !open && !calls.size && !narrowing.affects(stores, reference) && !ts.isAwaitExpression(at) && !ts.isYieldExpression(at) && !ts.forEachChild(at, child => !isQuiet(child));
		};
		const isTest = at => ts.isParenthesizedExpression(at) ? isTest(at.expression) : ts.isBinaryExpression(at) &&
			(at.operatorToken.kind === K.AmpersandAmpersandToken ? isTest(at.left) || isTest(at.right) : at.operatorToken.kind === K.InstanceOfKeyword && narrowing.same(reference, narrowing.reference(at.left)));
		for (let at = node; reference && at.parent && !isFunction(at.parent) && !ts.isIterationStatement(at.parent, false); at = at.parent) {
			const { parent } = at;
			if (ts.forEachChild(parent, child => child.pos < at.pos && !isQuiet(child))) return false;
			if ((ts.isIfStatement(parent) && parent.thenStatement === at || ts.isConditionalExpression(parent) && parent.whenTrue === at) && isTest(parent.expression ?? parent.condition) ||
				ts.isBinaryExpression(parent) && parent.right === at && parent.operatorToken.kind === K.AmpersandAmpersandToken && isTest(parent.left)) return true;
		}
		return false;
	}
	/** Every property of a value is read, as in `{ ...value }`. */
	#readAll(step, type) {
		for (const item of items(type)) for (const property of this.members().accessors.size ? item.getProperties() : [])
			for (const accessor of this.accessors(item, property.name, property)) this.#run(step, accessor);
	}
	// A decorator can replace an accessor, and a field can hold any function.
	#run(step, declaration) {
		if (declaration.body && !decorated(declaration)) step.calls.add(declaration);
		else if (declaration.body || !ts.isMethodDeclaration(declaration) && !(ts.isAccessor(declaration) && has(declaration, K.AbstractKeyword))) step.open = true;
	}
	#convert(step, type) {
		if (this.plain(type)) return;
		const { methods } = this.members();
		for (const name of conversions) for (const method of methods.get(name) ?? []) this.#run(step, method);
		// `[Symbol.toPrimitive]` has a computed name.
		if (methods.has('*')) for (const method of methods.get('*')) this.#run(step, method);
	}
	/** The body behind an expression that is a function, or undefined. */
	target(node) {
		node = bare(node);
		if (isLiteralFunction(node)) return node;
		// state.reset of a namespace import is the function itself.
		const space = ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && this.#symbol(node.expression)?.flags & ts.SymbolFlags.ValueModule;
		if (!ts.isIdentifier(node) && !space) return;
		const symbol = this.#symbol(space ? node.name : node), declaration = symbol?.valueDeclaration;
		if (!declaration || this.sound.assignments.get(symbol)?.length) return;
		if (ts.isFunctionDeclaration(declaration)) return symbol.declarations.find(item => ts.isFunctionDeclaration(item) && item.body);
		const initializer = ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer && bare(declaration.initializer);
		return initializer && isLiteralFunction(initializer) ? initializer : undefined;
	}
	#class(node) {
		const symbol = ts.isIdentifier(node = bare(node)) ? this.#symbol(node) : undefined, declaration = symbol?.valueDeclaration;
		return declaration && (ts.isClassDeclaration(declaration) || this.builtin(declaration)) ? declaration : undefined;
	}
	#construct(step, node) {
		const type = this.#class(node);
		if (!type) step.open = true;
		else if (ts.isClassDeclaration(type) && !type.getSourceFile().isDeclarationFile) step.calls.add(type);
	}
	#callbacks(step, nodes) {
		for (const argument of nodes) {
			const node = ts.isSpreadElement(argument) ? argument.expression : argument, type = this.checker.getTypeAtLocation(node), body = this.target(node);
			if (body) step.calls.add(body);
			else if (items(type).some(item => item.getCallSignatures().length)) step.open = true;
			// A built-in that takes a sequence steps through it.
			if (!this.plain(type) && !this.iterable(type) && items(type).some(item => item.getProperties().some(property => /^__@(asyncI|i)terator/.test(property.name)))) step.open = true;
			if (ts.isSpreadElement(argument) && !this.iterable(type)) step.open = true;
		}
	}
	#builtin(step, call, declaration) {
		const owner = declaration.parent, access = isAccess(bare(call.expression)) && bare(call.expression), name = declaration.name?.text ?? access?.name?.text ?? '';
		const receiver = access && presentType(this.checker, access.expression), args = call.arguments ?? [];
		this.#callbacks(step, args);
		if (receiver && this.plain(receiver)) return;
		// call and apply run the function that they belong to.
		if (receiver && ['call', 'apply'].includes(name) && receiver.getCallSignatures().length) {
			const body = this.target(access.expression), inner = bare(access.expression), methods = body ? [body] : isAccess(inner) && this.#methods(inner);
			if (methods) for (const method of methods) this.#run(step, method); else step.open = true;
		}
		const type = ts.isInterfaceDeclaration(owner) ? owner.name.text : '';
		if (iterators.has(type) && !(receiver && this.iterable(receiver))) step.open = true;
		if (type === 'ObjectConstructor') {
			for (const arg of args) this.#readAll(step, this.checker.getTypeAtLocation(arg));
			if (!['keys', 'values', 'entries', 'freeze', 'is', 'hasOwn', 'create'].includes(name)) step.stores.any = step.stores.elements = true;
		} else if (converters.has(name) || type === 'StringConstructor' || type === 'ErrorConstructor') {
			for (const arg of args) { this.#convert(step, this.checker.getTypeAtLocation(arg)); if (name === 'stringify') this.#serialize(step, arg); }
			// The text of a list comes from its elements.
			for (const info of receiver ? this.checker.getIndexInfosOfType(receiver) : []) this.#convert(step, info.type);
		} else if (!readers.has(name) && !['Math', 'Number', 'NumberConstructor', 'BooleanConstructor'].includes(type) && !ts.isNewExpression(call) &&
			(receiver || args.some(arg => { const type = this.checker.getTypeAtLocation(arg); return !this.plain(type) && !type.getCallSignatures().length; }))) step.stores.elements = true;
	}
	// JSON text reads every field. A fresh literal shows its own.
	#serialize(step, node) {
		node = bare(node);
		if (ts.isObjectLiteralExpression(node) && node.properties.every(item => ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item))) {
			for (const item of node.properties) this.#serialize(step, item.initializer ?? item.name);
		} else if (!this.plain(this.checker.getTypeAtLocation(node)))
			for (const list of this.members().accessors.values()) for (const accessor of list) this.#run(step, accessor);
	}
	/** The methods that a member of a class can name, or undefined. An override has the same name. */
	#methods(access) {
		const receiver = presentType(this.checker, access.expression), names = this.names(access), result = [];
		for (const name of names ?? []) for (const type of items(receiver)) {
			const found = this.checker.getPropertyOfType(type, name)?.declarations ?? [], methods = (this.members().methods.get(name) ?? []).filter(method => ts.isClassLike(method.parent));
			if (!found.length || !found.every(isMethod) || !methods.some(method => method.body)) return;
			result.push(...methods);
		}
		return result.length ? result : undefined;
	}
	// A field can hold a method of a class and later another function of the same type.
	#isMember(access) {
		const names = this.names(access), receiver = presentType(this.checker, access.expression);
		return !names || items(receiver).every(type => names.every(name => this.checker.getPropertyOfType(this.checker.getBaseConstraintOfType(type) ?? type, name)?.declarations?.every(isMethod)));
	}
	#call(step, call) {
		if (call.expression.kind === K.SuperKeyword) {
			const base = ts.findAncestor(call, ts.isClassLike)?.heritageClauses?.find(clause => clause.token === K.ExtendsKeyword)?.types[0];
			return base ? this.#construct(step, base.expression) : undefined;
		}
		const body = this.target(call.expression);
		if (body) return void step.calls.add(body);
		const declaration = this.checker.getResolvedSignature(call)?.declaration, callee = bare(call.expression);
		if (declaration && isAccess(callee)) {
			// Every member of a union can supply the method.
			const receiver = presentType(this.checker, callee.expression), receivers = items(receiver), names = this.names(callee);
			// The key can also name one of several methods, or a symbol.
			const methods = names?.length > 1 ? this.#methods(callee) : undefined;
			if (methods) { for (const method of methods) this.#run(step, method); for (const name of names) this.#runHidden(step, callee, name, call); return; }
			const symbol = !names && this.checker.getTypeAtLocation(callee.argumentExpression).flags & ts.TypeFlags.UniqueESSymbol;
			if (!this.plain(receiver) && (names?.length !== 1 && !symbol || receivers.length > 1 && (symbol || receivers.some(type => {
				const found = this.checker.getPropertyOfType(type, names[0])?.declarations ?? [];
				return !found.length || !(found.every(isMethod) || found.every(item => this.builtin(item)));
			})))) step.open = true;
		}
		if (declaration && isAccess(callee) && isMethod(declaration) && this.#isMember(callee)) {
			// An override has the same name.
			const named = this.members().methods.get(this.#memberName(declaration.name)) ?? [];
			for (const method of named) if (ts.isClassLike(method.parent)) this.#run(step, method);
			this.#runHidden(step, callee, this.#memberName(declaration.name), call);
			if (!named.some(method => method.body)) step.open = true;
			return;
		}
		if (!declaration || !this.builtin(declaration)) step.open = true;
		else this.#builtin(step, call, declaration);
	}
	/** The stores of one assignment target. */
	store(step, target, fresh = false) {
		target = bare(target);
		if (ts.isIdentifier(target)) { const symbol = this.#symbol(target); if (symbol) step.stores.symbols.add(symbol); }
		else if (isAccess(target)) {
			for (const accessor of this.hidden(target)) this.#run(step, accessor);
			if (fresh && target.expression.kind === K.ThisKeyword && ts.isPropertyAccessExpression(target)) return;
			const names = this.names(target);
			if (this.numericKey(target)) step.stores.elements = true;
			else if (names) for (const name of names) step.stores.names.add(name);
			else step.stores.any = step.stores.elements = true;
		} else if (ts.isArrayLiteralExpression(target)) {
			for (const element of target.elements) this.store(step, ts.isSpreadElement(element) ? element.expression : element, fresh);
		} else if (ts.isObjectLiteralExpression(target)) for (const property of target.properties)
			this.store(step, ts.isSpreadAssignment(property) ? property.expression : property.initializer ?? property.name, fresh);
		else if (isWrite(target)) this.store(step, target.left, fresh);
	}
	/** What evaluating a node does after its operands. */
	step(node, fresh = false) {
		if (!acts(node)) return idle;
		const known = fresh ? undefined : this.#steps.get(node);
		if (known) return known;
		const step = new Step();
		if (ts.isCallExpression(node)) this.#call(step, node);
		else if (ts.isNewExpression(node)) {
			this.#construct(step, node.expression);
			const type = this.#class(node.expression);
			if (type?.getSourceFile().isDeclarationFile) this.#callbacks(step, node.arguments ?? []);
		} else if (ts.isTaggedTemplateExpression(node) || ts.isDecorator(node)) step.open = true;
		else if (isAccess(node)) { if (!isTarget(node)) for (const accessor of this.hidden(node)) this.#run(step, accessor); }
		else if (isWrite(node)) {
			if (node.operatorToken.kind !== K.EqualsToken && isAccess(bare(node.left))) for (const accessor of this.hidden(bare(node.left))) this.#run(step, accessor);
			this.store(step, node.left, fresh);
			if (ts.isObjectLiteralExpression(bare(node.left)) || ts.isArrayLiteralExpression(bare(node.left))) this.#pattern(step, bare(node.left), this.checker.getTypeAtLocation(node.right), undefined, node.right);
		} else if (isStep(node)) this.store(step, node.operand, fresh);
		else if (ts.isDeleteExpression(node)) this.store(step, node.expression);
		else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
			const type = this.checker.getTypeAtLocation(node.expression);
			if (ts.isForOfStatement(node) && (node.awaitModifier || !this.iterable(type))) step.open = true;
			if (!ts.isVariableDeclarationList(node.initializer)) { this.store(step, node.initializer, fresh); step.open ||= !isAccess(bare(node.initializer)) && !ts.isIdentifier(bare(node.initializer)); }
		} else if (ts.isSpreadElement(node) || ts.isYieldExpression(node) && node.asteriskToken) { if (!this.iterable(this.checker.getTypeAtLocation(node.expression))) step.open = true; }
		else if (ts.isSpreadAssignment(node)) this.#readAll(step, this.checker.getTypeAtLocation(node.expression));
		else if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) this.#pattern(step, node, this.checker.getTypeAtLocation(node));
		else if (ts.isTemplateExpression(node)) for (const span of node.templateSpans) this.#convert(step, this.checker.getTypeAtLocation(span.expression));
		else if (ts.isBinaryExpression(node) && node.operatorToken.kind === K.PlusToken) for (const side of [node.left, node.right]) this.#convert(step, this.checker.getTypeAtLocation(side));
		else if (ts.isClassLike(node)) this.#classBody(step, node);
		const result = step.empty ? idle : step;
		if (!fresh) this.#steps.set(node, result);
		return result;
	}
	// A generator that is called here or that a class declares has a known body.
	#iterate(step, type, value) {
		if (this.iterable(type)) return;
		value &&= bare(value);
		const body = value && ts.isCallExpression(value) && this.target(value.expression);
		if (body?.asteriskToken) return void step.calls.add(body);
		const found = items(type).map(item => item.getProperties().find(member => /^__@iterator/.test(member.name))?.declarations ?? []);
		const own = (this.members().methods.get('*') ?? []).filter(method => ts.isClassLike(method.parent));
		if (found.every(list => list.length && list.every(isMethod)) && !this.#shownClasses(type).some(shown => this.lookalikes.hidesOthers(shown)) && own.every(method => method.asteriskToken && method.body)) for (const method of own) this.#run(step, method);
		else step.open = true;
	}
	#pattern(step, pattern, type, stored, value) {
		if (ts.isArrayBindingPattern(pattern) || ts.isArrayLiteralExpression(pattern)) {
			this.#iterate(step, type, value);
			if (ts.isArrayLiteralExpression(pattern)) pattern.elements.forEach((element, at) =>
				ts.isSpreadElement(element) ? this.#inner(step, element.expression, undefined, stored) : this.#inner(step, element, this.#held(type, String(at), element, true), stored));
			// The iterator takes the next step or closes after a store.
			this.#iterate(step, type, value);
			return;
		}
		for (const element of pattern.elements ?? pattern.properties) {
			const name = element.propertyName ?? element.name;
			const known = name && !ts.isComputedPropertyName(name) ? name.text : undefined;
			if (known === undefined) this.#readAll(step, type);
			else for (const accessor of this.accessors(type, known, this.checker.getPropertyOfType(this.checker.getNonNullableType(type), known))) this.#run(step, accessor);
			if (stored?.(element.initializer ?? element.expression ?? name)) step.clear();
			if (ts.isPropertyAssignment(element)) this.#inner(step, element.initializer, this.#held(type, known, element), stored);
		}
	}
	// An assignment pattern is one step, so a pattern inside it belongs to that step.
	#inner(step, target, types, stored) {
		target = bare(target);
		if (isWrite(target)) {
			types &&= [...types, this.checker.getTypeAtLocation(target.right)];
			target = bare(target.left);
		}
		if (!ts.isObjectLiteralExpression(target) && !ts.isArrayLiteralExpression(target)) return;
		if (!types) { step.open = true; return; }
		if (stored?.(target)) step.clear();
		for (const type of types) { const part = new Step(); this.#pattern(part, target, type, stored); step.join(part); }
	}
	// The types of a named value, of the values of a record or list, or of what a built-in sequence gives. Undefined when one is not known.
	#held(type, name, node, steps = false) {
		const result = [];
		for (const item of items(this.checker.getNonNullableType(type))) {
			const property = name === undefined ? undefined : this.checker.getPropertyOfType(item, name), number = name !== undefined && String(Number(name)) === name;
			const values = this.checker.getIndexInfosOfType(item), index = number && values.find(info => !(info.keyType.flags & ts.TypeFlags.String)) || values.find(info => info.keyType.flags & ts.TypeFlags.String);
			const iterator = steps && item.getProperties().find(member => /^__@iterator/.test(member.name));
			const given = iterator && this.checker.getTypeOfSymbolAtLocation(iterator, node).getCallSignatures()[0]?.getReturnType();
			const found = property ? this.checker.getTypeOfSymbolAtLocation(property, node) : index?.type ?? (given && this.checker.getTypeArguments(given)[0]);
			if (!found) return;
			result.push(found);
		}
		return result;
	}
	// Defining a class runs its static part and its decorators.
	#classBody(step, node) {
		if (decorated(node) || node.members.some(member => decorated(member) || member.parameters?.some(decorated))) step.open = true;
		for (const member of node.members) if (ts.isClassStaticBlockDeclaration(member) || ts.isPropertyDeclaration(member) && has(member, K.StaticKeyword) && member.initializer) step.calls.add(member);
		for (const clause of node.heritageClauses ?? []) if (clause.token === K.ExtendsKeyword && !ts.isIdentifier(bare(clause.types[0].expression))) step.open = true;
	}
	// The steps in the body of a function, a class instance or an initializer.
	#unit(root) {
		if (this.#units.has(root)) return this.#units.get(root);
		const unit = new Step(), fresh = ts.isConstructorDeclaration(root);
		const visit = node => {
			if (isFunction(node) && node !== root) return;
			if (ts.isTypeNode(node)) return;
			const step = this.step(node, fresh && (isWrite(node) || isStep(node)));
			unit.stores.add(step.stores); unit.open ||= step.open;
			for (const call of step.calls) unit.calls.add(call);
			if (!ts.isClassLike(node)) ts.forEachChild(node, visit);
		};
		if (ts.isClassDeclaration(root)) {
			// A decorator can replace the class, change the first value of a field or add an initializer.
			if (decorated(root) || root.members.some(member => decorated(member) || member.parameters?.some(decorated))) unit.open = true;
			for (const member of root.members) if (ts.isConstructorDeclaration(member) && member.body || ts.isPropertyDeclaration(member) && !has(member, K.StaticKeyword) && member.initializer) unit.calls.add(member);
			const base = root.heritageClauses?.find(clause => clause.token === K.ExtendsKeyword)?.types[0];
			if (base) this.#construct(unit, base.expression);
		} else if (ts.isPropertyDeclaration(root)) visit(root.initializer);
		else if (ts.isClassStaticBlockDeclaration(root)) visit(root.body);
		else { for (const parameter of root.parameters) visit(parameter); visit(root.body); }
		this.#units.set(root, unit);
		return unit;
	}
	/** Every store of the program. */
	program() {
		if (this.#program) return this.#program;
		const all = new Stores();
		const visit = node => {
			if (ts.isTypeNode(node)) return;
			all.add(this.step(node).stores);
			ts.forEachChild(node, visit);
		};
		for (const file of this.sound.program.getSourceFiles()) {
			if (!file.isDeclarationFile) visit(file);
			// A JavaScript module behind its own declarations is not visible here.
			else if (this.sound.options.primitiveFile && path.relative(path.dirname(this.sound.options.primitiveFile), file.fileName).startsWith('..')) all.any = all.elements = true;
		}
		return this.#program = all;
	}
	#total(first) {
		if (first.empty) return nothing;
		if (first.open) return this.program();
		const total = new Stores(), seen = new Set(first.calls);
		total.add(first.stores);
		for (const call of seen) {
			const unit = this.#unit(call);
			if (unit.open) return this.program();
			total.add(unit.stores);
			for (const next of unit.calls) seen.add(next);
		}
		return total;
	}
	/** All stores that a node can lead to after its operands. */
	of(node) {
		if (!this.#totals.has(node)) this.#totals.set(node, this.#total(this.step(node)));
		return this.#totals.get(node);
	}
	/** What reading the values of an assignment pattern can change after the last store into a target that `stored` selects. */
	reads(node, stored) {
		const step = new Step();
		this.#pattern(step, bare(node.left), this.checker.getTypeAtLocation(node.right), stored, node.right);
		return this.#total(step);
	}
	/** All stores that an assignment to this target can lead to. */
	into(target) {
		const step = new Step();
		this.store(step, target);
		return this.#total(step);
	}
}

/** Whether an access is stored to and not read. */
export function isTarget(node) {
	let at = node, { parent } = at;
	while (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)) { at = parent; ({ parent } = at); }
	if (isWrite(parent)) return parent.left === at && parent.operatorToken.kind === K.EqualsToken;
	if (ts.isDeleteExpression(parent)) return true;
	if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return parent.initializer === at;
	const pattern = ts.isPropertyAssignment(parent) && parent.initializer === at ? parent.parent : ts.isSpreadAssignment(parent) ? parent.parent : ts.isSpreadElement(parent) ? parent.parent : ts.isArrayLiteralExpression(parent) ? parent : undefined;
	return !!pattern && isTarget(pattern);
}
