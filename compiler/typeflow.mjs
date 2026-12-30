import { isProjectedCatchBinding } from './exception-types.mjs';
// SilicTS whole-program type flow, reachability and class-member pruning. Project license not selected.
//
// A context-insensitive, field-based value-flow analysis (VTA style). Every
// variable, parameter, return, named field and the shared element/unknown
// pool is a node holding a set of abstract values: class instances, class
// constructors, functions, async results, user objects, runtime objects and
// primitives. The sets and the reachable functions are solved together as
// one least fixpoint from the startup statements; package-table functions
// (widget events and bindings, native, timer, thread and static callbacks)
// are the function values those statements hand to the SDK, so they are
// reached through the unknown pool. Member reads, writes, calls and `in`
// tests mark class members live by kind: getters, setters, methods and field
// reads/writes are tracked separately. Anything the analysis cannot follow
// flows into the unknown pool, and anything read from an unknown place reads
// that pool, so the result over-approximates every execution.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { closedCalls } from './closed-calls.mjs';

const stringKeyType = type => type.kind === ts.SyntaxKind.StringKeyword ||
	ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal) ||
	ts.isUnionTypeNode(type) && type.types.every(stringKeyType);

// Member names the compiler or runtime reads without a source property
// access: iterator/generator protocols, ToPrimitive, promise and JSON hooks,
// well-known symbols and generated ref attachment. Instantiated classes keep
// these members and treat them as called by unknown code.
export const IMPLICIT_MEMBER_NAMES = Object.freeze(new Set(['next', 'return', 'throw', 'done', 'value', 'then', 'catch', 'finally',
	'toString', 'valueOf', 'toJSON', 'toLocaleString', 'length', 'constructor', '__attach', '__mounted',
	'@@iterator', '@@asyncIterator', '@@toPrimitive', '@@hasInstance', '@@toStringTag']));
// Object.prototype members a class instance inherits: a call reads the
// instance's own properties, so it counts as enumeration.
const OBJECT_PROTOTYPE_NAMES = new Set(['hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toString', 'valueOf', 'toLocaleString']);
// Object/Reflect built-ins that define properties with names and values the
// analysis does not see on their first argument, or replace its prototype.
const PROPERTY_WRITERS = new Set(['defineProperty', 'defineProperties', 'set']);
const PROTOTYPE_WRITERS = new Set(['setPrototypeOf']);
const MAX_ARGUMENTS = 32;

const KIND = Object.freeze({ INSTANCE: 'instance', CONSTRUCTOR: 'constructor', FUNCTION: 'function', PROMISE: 'promise',
	OBJECT: 'object', EXTERNAL: 'external', PRIMITIVE: 'primitive' });

const isStatic = node => ts.isClassStaticBlockDeclaration(node) || (node.modifiers?.some(item => item.kind === ts.SyntaxKind.StaticKeyword) ?? false);
const hasModifier = (node, kind) => node.modifiers?.some(item => item.kind === kind) ?? false;
const isAutoAccessor = node => ts.isPropertyDeclaration(node) && hasModifier(node, ts.SyntaxKind.AccessorKeyword);
const decoratorsOf = node => ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
const isFunctionLike = node => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) ||
	ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isConstructorDeclaration(node);
const unwrap = (node, keepNonNull = false) => {
	while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
		!keepNonNull && ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
	return node;
};
const numericName = name => typeof name === 'string' && name !== '' && String(Number(name)) === name;

class FlowNode {
	values = new Set();
	edges = new Set();
	watchers = [];
}

export function analyzeTypeFlow(host, options = {}) {
	return new TypeFlow(host, options).run();
}

class TypeFlow {
	constructor({ checker, graph, inertValues = new Set(), constantReads = new Map(), isConstant = () => false, truth = () => undefined, projectedMethod = () => undefined }, { prune = true } = {}) {
		// Declarations outside the compiled source files (libraries, SDK
		// declarations and natively implemented modules) are unknown code.
		this.checker = checker; this.graph = graph; this.sources = new Set(graph.files); this.projectedMethod = projectedMethod;
		this.prune = prune;
		this.inertValues = inertValues;
		this.constantReads = constantReads;
		this.isConstant = isConstant;
		this.truth = truth;
		this.selectedBranches = new Map();
		this.queue = [];
		this.interned = new Map();
		this.variables = new Map();
		this.fieldNodes = new Map();
		this.functions = new Map();
		this.classes = new Map();
		this.owners = new Map();
		this.sites = new Map();
		this.callSites = new Map();
		this.live = new Map();
		this.privateOwners = new Map();
		this.directFieldReads = new Set();
		this.literalLayouts = new Map();
		this.enumerations = new Set();
		this.namespaces = new Set();
		this.freshSites = new Map();
		this.prototypesChanged = false;
		this.namedReads = new Map();
		this.EXTERNAL = this.value(KIND.EXTERNAL); this.PRIMITIVE = this.value(KIND.PRIMITIVE);
		this.objects = new Map();
		// The unknown pool: values stored where the analysis cannot follow them
		// (elements, runtime containers, native and built-in calls) and every
		// value read back from such a place.
		this.unknown = this.node(); this.add(this.unknown, this.EXTERNAL);
		// Values class instances store under keys the analysis cannot name.
		this.dynamicFields = this.node();
		this.allFields = this.node();
		this.externalNode = this.constant(this.EXTERNAL);
		this.primitiveNode = this.constant(this.PRIMITIVE);
		this.watch(this.unknown, value => this.escaped(value));
	}
	// Values, nodes and propagation.
	value(kind, node = null) {
		let table = this.interned.get(kind);
		if (!table) this.interned.set(kind, table = new Map());
		let value = table.get(node);
		if (!value) table.set(node, value = Object.freeze({ kind, node }));
		return value;
	}
	node() { return new FlowNode(); }
	constant(value) { const node = this.node(); this.add(node, value); return node; }
	add(node, value) {
		if (node.values.has(value)) return;
		node.values.add(value); this.queue.push(node, value);
	}
	flow(from, to) {
		if (!from || !to || from === to || from.edges.has(to)) return;
		from.edges.add(to);
		for (const value of from.values) this.add(to, value);
	}
	watch(node, callback) {
		const seen = new Set();
		const watcher = value => { if (!seen.has(value)) { seen.add(value); callback(value); } };
		node.watchers.push(watcher);
		for (const value of [...node.values]) watcher(value);
	}
	join(...nodes) { const result = this.node(); for (const node of nodes) this.flow(node, result); return result; }
	escape(node) { this.flow(node, this.unknown); }
	solve() {
		while (this.queue.length) {
			const value = this.queue.pop(), node = this.queue.pop();
			for (const target of node.edges) this.add(target, value);
			for (const watcher of node.watchers) watcher(value);
		}
	}
	// Symbols, variables and fields.
	canonical(symbol) {
		if (!symbol) return;
		if (symbol.flags & ts.SymbolFlags.Alias) { try { symbol = this.checker.getAliasedSymbol(symbol); } catch { return symbol; } }
		return this.checker.getExportSymbolOfSymbol(symbol) ?? symbol;
	}
	symbolOf(node) {
		const shorthand = ts.isIdentifier(node) && node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node;
		return this.canonical(shorthand ? this.checker.getShorthandAssignmentValueSymbol(node.parent) : this.checker.getSymbolAtLocation(node));
	}
	external(declaration) {
		const source = declaration?.getSourceFile?.();
		return !source || !this.sources.has(source);
	}
	variable(nameOrSymbol) {
		const symbol = ts.isIdentifier?.(nameOrSymbol) || nameOrSymbol?.kind !== undefined ? this.symbolOf(nameOrSymbol) : nameOrSymbol;
		if (!symbol) return this.node();
		let node = this.variables.get(symbol);
		if (node) return node;
		this.variables.set(symbol, node = this.node());
		const declaration = symbol.declarations?.find(item => ts.isFunctionDeclaration(item) && item.body);
		if (declaration && !this.external(declaration)) this.add(node, this.value(KIND.FUNCTION, declaration));
		return node;
	}
	field(name) {
		let node = this.fieldNodes.get(name);
		if (node) return node;
		this.fieldNodes.set(name, node = this.node());
		this.flow(node, this.allFields);
		// Protocol fields are read by generated code and by the runtime.
		if (IMPLICIT_MEMBER_NAMES.has(name) || numericName(name)) this.escape(node);
		return node;
	}
	owner(node) {
		let record = this.owners.get(node);
		if (!record) this.owners.set(node, record = { node, calls: new Set(), effects: { reads: new Set(), writes: new Set(), dynamic: false, allocates: new Set(),
			unknownCalls: false, awaits: false, yields: false, throws: false } });
		return record;
	}
	// Functions.
	fnInfo(node) {
		let info = this.functions.get(node);
		if (info) return info;
		const parameters = node.parameters.filter(parameter => !(ts.isIdentifier(parameter.name) && parameter.name.text === 'this'));
		info = { node, parameters, params: parameters.map(parameter => ts.isIdentifier(parameter.name) ? this.variable(parameter.name) : this.node()),
			ret: this.node(), this: undefined, reached: false, cls: undefined, isStatic: false, escaped: false,
			restIndex: parameters.findIndex(parameter => parameter.dotDotDotToken),
			async: hasModifier(node, ts.SyntaxKind.AsyncKeyword), generator: !!node.asteriskToken };
		if (info.restIndex >= 0) this.add(info.params[info.restIndex], this.EXTERNAL);
		this.functions.set(node, info);
		return info;
	}
	thisOf(info) { return info.this ??= this.node(); }
	reach(info) {
		if (info.reached) return;
		info.reached = true;
		const node = info.node, ctx = { owner: node, fn: info, this: ts.isArrowFunction(node) ? info.lexical?.this ?? this.primitiveNode : this.thisOf(info),
			cls: ts.isArrowFunction(node) ? info.lexical?.cls : info.cls, static: ts.isArrowFunction(node) ? info.lexical?.static : info.isStatic };
		this.owner(node);
		if (ts.isFunctionExpression(node) && node.name) this.add(this.variable(node.name), this.value(KIND.FUNCTION, node));
		for (const [index, parameter] of info.parameters.entries()) {
			const target = info.params[index];
			if (parameter.initializer) this.flow(this.expression(parameter.initializer, ctx), target);
			if (!ts.isIdentifier(parameter.name)) this.bind(parameter.name, target, ctx);
		}
		if (!node.body) return;
		if (ts.isBlock(node.body)) {
			this.statement(node.body, ctx);
			if (this.mayComplete(node.body)) this.add(info.ret, this.PRIMITIVE);
		}
		else this.flow(this.expression(node.body, ctx), info.ret);
	}
	// Conservative normal-completion check: unsure paths include undefined.
	mayComplete(node) {
		if (!node) return true;
		if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) return false;
		if (ts.isBlock(node)) return node.statements.every(item => this.mayComplete(item));
		if (ts.isIfStatement(node)) return this.mayComplete(node.thenStatement) || this.mayComplete(node.elseStatement);
		if (ts.isTryStatement(node)) return this.mayComplete(node.finallyBlock) &&
			(this.mayComplete(node.tryBlock) || !!node.catchClause && this.mayComplete(node.catchClause.block));
		return true;
	}
	// Unknown callers: every parameter, receiver and result crosses the pool.
	escapeFunction(info) {
		if (info.escaped) return;
		info.escaped = true;
		this.reach(info);
		for (const param of info.params) this.flow(this.unknown, param);
		if (!ts.isArrowFunction(info.node)) this.flow(this.unknown, this.thisOf(info));
		this.escape(info.ret);
	}
	callFunction(info, args, receiver, result, site, ctx) {
		this.reach(info);
		this.recordCall(ctx, site, info.node);
		this.passArguments(args, info.params, info.restIndex);
		if (receiver && !ts.isArrowFunction(info.node)) this.flow(receiver, this.thisOf(info));
		if (!result) return;
		if (info.generator) { this.add(result, this.EXTERNAL); this.escape(info.ret); }
		else if (info.async) this.add(result, this.value(KIND.PROMISE, info.node));
		else this.flow(info.ret, result);
	}
	passArguments(args, params, restIndex = -1) {
		for (const [index, argument] of args.entries()) {
			if (argument.spread) {
				this.escape(argument.spread);
				for (const param of params.slice(Math.min(index, params.length))) this.flow(this.unknown, param);
				continue;
			}
			if (restIndex >= 0 && index >= restIndex) this.escape(argument);
			else if (index < params.length) this.flow(argument, params[index]);
			else this.escape(argument);
		}
		for (let index = args.length; index < params.length; index++)
			if (index !== restIndex) this.add(params[index], this.PRIMITIVE);
	}
	recordCall(ctx, site, target) {
		if (ctx?.owner) this.owner(ctx.owner).calls.add(target);
		if (!site) return;
		let record = this.callSites.get(site);
		if (!record) this.callSites.set(site, record = { functions: new Set(), unknown: false });
		if (target) record.functions.add(target); else record.unknown = true;
	}
	unknownCall(args, receiver, result, site, ctx) {
		for (const argument of args) this.escape(argument.spread ?? argument);
		if (receiver) this.escape(receiver);
		if (ctx?.owner) this.owner(ctx.owner).effects.unknownCalls = true;
		this.recordCall(ctx, site, undefined);
		if (!result) return;
		const fresh = site && this.freshResult(site);
		if (!fresh) { this.flow(this.unknown, result); return; }
		if (fresh.primitive) this.add(result, this.PRIMITIVE);
		if (fresh.object) this.add(result, this.EXTERNAL);
	}
	invoke(callee, receiver, args, result, site, ctx) {
		this.watch(callee, value => {
			if (value.kind === KIND.FUNCTION) this.callFunction(this.fnInfo(value.node), args, receiver, result, site, ctx);
			else if (value.kind !== KIND.CONSTRUCTOR) this.unknownCall(args, receiver, result, site, ctx);
		});
	}
	// A single call site can select an inherited method for one receiver
	// and an override for another. Joining the callees before passing this
	// would also run the inherited body on the overriding receiver.
	invokeNamed(receiver, name, args, result, site, ctx) {
		const invoke = target => {
			const callee = this.getProperty(target, name, this.node(), site.expression, ctx);
			this.invoke(callee, target, args, result, site, ctx);
		};
		// Bound work at wide sites. Once an open receiver or a ninth class
		// arrives, replay every previous and future receiver together.
		const shared = this.node();
		invoke(shared);
		let remaining = 8;
		this.watch(receiver, value => {
			if (remaining < 0) return;
			if (!remaining || (value.kind !== KIND.INSTANCE && value.kind !== KIND.CONSTRUCTOR)) {
				remaining = -1;
				this.flow(receiver, shared);
				return;
			}
			remaining--;
			invoke(this.lookupReceiver(this.classInfo(value.node), value.kind === KIND.CONSTRUCTOR, ctx, false));
		});
	}
	// Library and SDK declarations are trusted to return what they declare. A
	// result is a fresh built-in object or a primitive (never a value the call
	// was given) when no part of the uninstantiated return type can name an
	// argument or the receiver: type parameters, `this`, any/unknown/object,
	// mapped or indexed types, or the declaring type itself all read the pool.
	freshResult(site) {
		if (this.freshSites.has(site)) return this.freshSites.get(site);
		const result = this.declaredFresh(site);
		this.freshSites.set(site, result);
		return result;
	}
	declaredFresh(site) {
		if (!ts.isCallExpression(site) && !ts.isNewExpression(site) && !ts.isTaggedTemplateExpression(site)) return;
		const callee = unwrap(ts.isTaggedTemplateExpression(site) ? site.tag : site.expression);
		if (ts.isCallExpression(site) && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(unwrap(callee.expression)) && this.globalSymbol(unwrap(callee.expression))) {
			const owner = unwrap(callee.expression).text, name = callee.name.text, args = site.arguments;
			// Null-prototype records and reviver-free JSON data are new objects.
			if (owner === 'Object' && name === 'create' && args.length === 1 && unwrap(args[0]).kind === ts.SyntaxKind.NullKeyword) return { object: true };
			if (owner === 'JSON' && name === 'parse' && args.length === 1) return { object: true, primitive: true };
		}
		let signature;
		try { signature = this.checker.getResolvedSignature(site); } catch { return; }
		const declaration = signature?.declaration;
		if (!declaration || !this.external(declaration)) return;
		const generic = this.checker.getSignatureFromDeclaration(declaration);
		const type = generic && this.checker.getReturnTypeOfSignature(generic);
		if (!type) return;
		const container = declaration.parent && (ts.isInterfaceDeclaration(declaration.parent) || ts.isClassDeclaration(declaration.parent)) && declaration.parent.name
			? this.checker.getSymbolAtLocation(declaration.parent.name) : undefined;
		const fresh = { object: false, primitive: false };
		for (const part of type.isUnion() ? type.types : [type]) {
			if (this.primitive(part)) { fresh.primitive = true; continue; }
			if (!(part.flags & ts.TypeFlags.Object) || part.objectFlags & (ts.ObjectFlags.Mapped | ts.ObjectFlags.ReverseMapped)) return;
			const symbol = part.getSymbol();
			if (!symbol || symbol === container || ['__type', '__object', 'Object', 'Function'].includes(symbol.name) ||
				!symbol.declarations?.length || symbol.declarations.some(item => !this.external(item))) return;
			fresh.object = true;
		}
		return fresh;
	}
	primitive(type) {
		if (!type || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
		const flags = ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike |
			ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Never | ts.TypeFlags.EnumLike;
		return (type.isUnion() ? type.types : [type]).every(item => numericRepresentation(item).like || (item.flags & flags));
	}
	// Values crossing into unknown code.
	escaped(value) {
		if (value.kind === KIND.FUNCTION) this.escapeFunction(this.fnInfo(value.node));
		else if (value.kind === KIND.CONSTRUCTOR) {
			// Unknown code may construct the class, read its prototype and
			// hand the instance back.
			const cls = this.classInfo(value.node);
			this.instantiate(cls, [{ spread: this.unknown }], this.unknown, undefined);
		} else if (value.kind === KIND.INSTANCE) {
			// Unknown code may enumerate the fields or reach the constructor.
			const cls = this.classInfo(value.node);
			this.add(this.unknown, this.value(KIND.CONSTRUCTOR, value.node));
			if (!cls.ownEscaped) { cls.ownEscaped = true; for (const node of cls.own.values()) this.escape(node); }
		} else if (value.kind === KIND.OBJECT) {
			const state = this.objectState(value.node);
			if (state.escaped) return;
			state.escaped = true;
			for (const name of state.names) this.escape(this.field(name));
			this.escape(state.dynamic);
			for (const source of state.sources) this.add(this.unknown, source);
		} else if (value.kind === KIND.PROMISE) this.flow(this.fnInfo(value.node).ret, this.unknown);
	}
	// User objects (literals, plain-function instances, JSX props) are one
	// abstract value per allocation site. Named fields are shared by name;
	// each site keeps its own unknown-keyed values, names and copied sources.
	objectState(site) {
		let state = this.objects.get(site);
		if (!state) this.objects.set(site, state = { dynamic: this.node(), names: new Set(), sources: new Set(), escaped: false });
		return state;
	}
	objectValue(site) { this.objectState(site); return this.value(KIND.OBJECT, site); }
	objectName(state, name) {
		if (state.names.has(name)) return;
		state.names.add(name);
		if (state.escaped) this.escape(this.field(name));
	}
	// Spread and rest copy own enumerable properties into a new object.
	copyInto(site, source) {
		const state = this.objectState(site);
		this.watch(source, item => {
			if (item.kind === KIND.OBJECT) {
				if (item.node === site) return;
				const from = this.objectState(item.node);
				this.flow(from.dynamic, state.dynamic);
				for (const name of from.names) this.objectName(state, name);
				state.sources.add(item);
				if (state.escaped) this.add(this.unknown, item);
			} else if (item.kind === KIND.EXTERNAL || item.kind === KIND.PROMISE) this.flow(this.unknown, state.dynamic);
			else if (item.kind !== KIND.PRIMITIVE) this.add(this.unknown, item);
		});
	}
	// Classes.
	/** Equal private names of two classes are different members. A value of a script has no type, so only the place of the name counts. */
	privateName(name) {
		const isOwner = node => ts.isClassLike(node) && node.members.some(member => member.name && ts.isPrivateIdentifier(member.name) && member.name.text === name.text);
		const owner = ts.findAncestor(name, isOwner);
		if (!this.privateOwners.has(owner)) this.privateOwners.set(owner, this.privateOwners.size);
		return `${name.text}@${this.privateOwners.get(owner)}`;
	}
	memberName(name) {
		if (!name) return;
		if (ts.isPrivateIdentifier(name)) return this.privateName(name);
		if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
		if (ts.isNumericLiteral(name)) return String(Number(name.text));
		if (ts.isComputedPropertyName(name)) {
			const key = this.constantKey(name.expression);
			return key.names?.length === 1 ? key.names[0] : undefined;
		}
	}
	// Only source values prove computed keys. Declarations/assertions never
	// supply a value; unknown branches and initialization order stay conservative.
	writtenBindings() {
		if (this.keyWrites) return this.keyWrites;
		const written = this.keyWrites = new Set();
		const target = input => {
			const node = unwrap(input);
			if (!node) return;
			if (ts.isIdentifier(node)) { const symbol = this.symbolOf(node); if (symbol) written.add(symbol); return; }
			if (ts.isArrayLiteralExpression(node)) { for (const item of node.elements) target(item); return; }
			if (ts.isObjectLiteralExpression(node)) {
				for (const item of node.properties) {
					if (ts.isShorthandPropertyAssignment(item)) target(item.name);
					else if (ts.isPropertyAssignment(item)) target(item.initializer);
					else if (ts.isSpreadAssignment(item)) target(item.expression);
				}
				return;
			}
			if (ts.isSpreadElement(node)) target(node.expression);
			else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) target(node.left);
		};
		const visit = node => {
			if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
				node.operatorToken.kind >= ts.SyntaxKind.FirstCompoundAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastCompoundAssignment)) target(node.left);
			else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
				(node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) target(node.operand);
			else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) target(node.initializer);
			ts.forEachChild(node, visit);
		};
		for (const source of this.sources) visit(source);
		return written;
	}
	keyScope(node) {
		for (let current = node; current?.parent; current = current.parent) {
			if (isFunctionLike(current) || ts.isCaseClause(current) || ts.isDefaultClause(current) || ts.isCaseBlock(current)) return;
			if (ts.isBlock(current.parent) || ts.isSourceFile(current.parent)) return current.parent;
		}
	}
	sourceStringKeys(input, seen = new Set(), depth = 0, budget = { left: 256 }) {
		if (--budget.left < 0) return;
		const node = unwrap(input);
		if (!node || depth >= 16) return;
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
		if (ts.isConditionalExpression(node)) {
			const left = this.sourceStringKeys(node.whenTrue, seen, depth + 1, budget);
			const right = this.sourceStringKeys(node.whenFalse, seen, depth + 1, budget);
			if (!left || !right) return;
			const keys = [...new Set([...left, ...right])];
			return keys.length <= 8 ? keys : undefined;
		}
		if (!ts.isIdentifier(node)) return;
		const symbol = this.symbolOf(node);
		if (!symbol || seen.has(symbol) || this.writtenBindings().has(symbol)) return;
		const declarations = symbol.declarations ?? [];
		if (declarations.length !== 1) return;
		const declaration = declarations[0], list = declaration.parent;
		if (ts.isParameter(declaration)) {
			// Only follow private, fixed-arity helpers with every call known.
			// The annotation can restrict the proof, never supply its keys.
			// Binding aliases, recursive inputs or a single opaque argument
			// must retain all potential targets.
			const fn = declaration.parent;
			if (!ts.isFunctionDeclaration(fn) || !ts.isIdentifier(declaration.name) ||
				!ts.isSourceFile(fn.parent) || fn.modifiers?.some(m => m.kind !== ts.SyntaxKind.AsyncKeyword) || fn.typeParameters ||
				!declaration.type || !stringKeyType(declaration.type)) return;
			this.keyCallers ??= closedCalls(this.graph, id => this.symbolOf(id));
			const calls = this.keyCallers.get(fn);
			if (!calls?.length) return;
			const index = fn.parameters.indexOf(declaration);
			seen.add(symbol);
			const keys = new Set();
			for (const call of calls) {
				const values = this.sourceStringKeys(call.arguments[index], seen, depth + 1, budget);
				if (!values) { seen.delete(symbol); return; }
				for (const value of values) keys.add(value);
				if (keys.size > 8) { seen.delete(symbol); return; }
			}
			seen.delete(symbol);
			return [...keys];
		}
		if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) || !declaration.initializer ||
			this.external(declaration) || !ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) ||
			!ts.isVariableStatement(list.parent)) return;
		// Native numeric annotations can convert an initializer at storage.
		// Only unannotated/string declarations participate in this string proof.
		if (declaration.type && !stringKeyType(declaration.type)) return;
		// Same-block order proves initialization before this read. Captured,
		// imported and before-declaration aliases deliberately remain unknown.
		const scope = this.keyScope(node);
		if (!scope || scope !== this.keyScope(declaration) || declaration.end > node.getStart()) return;
		seen.add(symbol);
		const keys = this.sourceStringKeys(declaration.initializer, seen, depth + 1, budget);
		seen.delete(symbol);
		return keys;
	}
	constantKey(expression) {
		expression = unwrap(expression);
		if (!expression) return { dynamic: true };
		const names = this.sourceStringKeys(expression);
		if (names) return { names };
		if (ts.isNumericLiteral(expression)) return { names: [String(Number(expression.text))] };
		if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === 'Symbol') {
			if (this.globalSymbol(expression.expression)) return { names: [`@@${expression.name.text}`] };
		}
		return { dynamic: true };
	}
	classInfo(node) {
		let cls = this.classes.get(node);
		if (cls) return cls;
		cls = { node, defined: false, instanceReady: false, parents: new Set(), children: new Set(), builtinBase: false,
			instThis: this.node(), staticThis: this.node(), replacements: this.node(), instance: new Map(), statics: new Map(), dynamicMembers: [],
			ownNames: new Set(), own: new Map(), ownAll: false, args: [], superCalls: [], requests: [], escapedStatic: false,
			decorated: decoratorsOf(node).length > 0 || node.members.some(member => decoratorsOf(member).length > 0 ||
				(ts.isConstructorDeclaration(member) && member.parameters.some(parameter => decoratorsOf(parameter).length > 0))),
			constructor: node.members.find(member => ts.isConstructorDeclaration(member) && member.body) };
		for (const member of node.members) {
			if (ts.isConstructorDeclaration(member) || ts.isClassStaticBlockDeclaration(member) || ts.isSemicolonClassElement(member) || ts.isIndexSignatureDeclaration(member)) continue;
			const name = this.memberName(member.name);
			if (name === undefined) { cls.dynamicMembers.push(member); continue; }
			const table = isStatic(member) ? cls.statics : cls.instance;
			let entry = table.get(name);
			if (!entry) table.set(name, entry = { methods: [], getters: [], setters: [], fields: [], auto: [] });
			if (ts.isMethodDeclaration(member)) entry.methods.push(member);
			else if (ts.isGetAccessorDeclaration(member)) entry.getters.push(member);
			else if (ts.isSetAccessorDeclaration(member)) entry.setters.push(member);
			else if (isAutoAccessor(member)) entry.auto.push(member);
			else if (ts.isPropertyDeclaration(member)) entry.fields.push(member);
			if (ts.isPropertyDeclaration(member) && !isStatic(member) && !isAutoAccessor(member) && !hasModifier(member, ts.SyntaxKind.DeclareKeyword)) cls.ownNames.add(name);
		}
		for (const parameter of cls.constructor?.parameters ?? []) if (ts.isIdentifier(parameter.name) && parameter.modifiers?.some(item =>
			[ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.ReadonlyKeyword].includes(item.kind)))
			cls.ownNames.add(parameter.name.text);
		this.classes.set(node, cls);
		// Instances: once any instance of this class or a subclass exists the
		// instance side runs, and each instance class gets its declared fields.
		this.watch(cls.instThis, value => {
			if (value.kind !== KIND.INSTANCE) return;
			this.instanceSide(cls);
			const instance = this.classInfo(value.node);
			for (const name of cls.ownNames) this.activateOwn(instance, name);
		});
		return cls;
	}
	// A named call or accessor uses the class that resolved the lookup,
	// even when its definition is inherited. A later escape, unknown key or
	// indirect read must still widen the same method to the whole hierarchy.
	memberInfo(member, cls, receiver) {
		const info = this.fnInfo(member);
		if (!info.cls) { info.cls = cls; info.isStatic = isStatic(member); }
		this.flow(receiver ?? (info.isStatic ? cls.staticThis : cls.instThis), this.thisOf(info));
		return info;
	}
	definitionContext(node) {
		let current = node.parent;
		while (current && !isFunctionLike(current) && !ts.isSourceFile(current) && !ts.isClassLike(current)) current = current.parent;
		if (current && isFunctionLike(current)) {
			const info = this.fnInfo(current);
			const arrow = ts.isArrowFunction(current);
			return { owner: current, fn: info, this: arrow ? info.lexical?.this ?? this.primitiveNode : this.thisOf(info), cls: arrow ? info.lexical?.cls : info.cls, static: arrow ? info.lexical?.static : info.isStatic };
		}
		return { owner: current ?? node.getSourceFile(), fn: undefined, this: this.primitiveNode };
	}
	defineClass(node, outer = this.definitionContext(node)) {
		const cls = this.classInfo(node);
		if (cls.defined) return cls;
		cls.defined = true;
		const constructorValue = this.value(KIND.CONSTRUCTOR, node);
		this.add(cls.staticThis, constructorValue);
		if (node.name) this.add(this.variable(node.name), constructorValue);
		this.owner(node);
		const base = node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
		if (base) this.watch(this.expression(base, outer), value => {
			if (value.kind === KIND.CONSTRUCTOR) this.addParent(cls, this.classInfo(value.node));
			else if (value.kind !== KIND.PRIMITIVE) {
				// A built-in or unknown base constructs and inspects the instance.
				cls.builtinBase = true;
				this.flow(cls.instThis, this.unknown);
				for (const argument of this.arguments(cls)) this.escape(argument);
			}
		});
		const staticContext = { owner: node, fn: undefined, this: cls.staticThis, cls, static: true };
		for (const decorator of decoratorsOf(node)) this.escape(this.expression(decorator.expression, outer));
		for (const member of node.members) {
			for (const decorator of decoratorsOf(member)) this.escape(this.expression(decorator.expression, outer));
			if (member.name && ts.isComputedPropertyName(member.name)) this.expression(member.name.expression, outer);
		}
		for (const member of cls.dynamicMembers) this.markMember(member, 'any', cls);
		if (cls.decorated) {
			// Decorators receive the class, every member and accessor objects
			// that read and write any member, and may replace members, initial
			// values and the class itself: keep the whole class, let every read
			// see unknown values and let every stored value escape.
			this.escape(this.constant(constructorValue));
			cls.ownEscaped = true;
			for (const own of cls.own.values()) this.escape(own);
			this.makeOwnAll(cls, true);
			for (const member of node.members) {
				this.markMember(member, 'any', cls);
				const name = this.memberName(member.name);
				if (name !== undefined) { this.flow(this.unknown, this.field(name)); this.escape(this.field(name)); }
				if (isFunctionLike(member) && !ts.isConstructorDeclaration(member)) this.escapeFunction(this.memberInfo(member, cls));
			}
			if (decoratorsOf(node).length && node.name) this.flow(this.unknown, this.variable(node.name));
		}
		for (const member of node.members) {
			if (!isStatic(member)) continue;
			if (ts.isClassStaticBlockDeclaration(member)) { this.statement(member.body, staticContext); continue; }
			if (ts.isPropertyDeclaration(member) && !hasModifier(member, ts.SyntaxKind.DeclareKeyword)) {
				const value = member.initializer ? this.expression(member.initializer, staticContext) : this.primitiveNode, name = this.memberName(member.name);
				if (name !== undefined) this.flow(value, this.field(name));
				else this.flow(value, this.dynamicFields);
			}
		}
		this.implicitMembers(cls, true);
		return cls;
	}
	addParent(cls, parent) {
		if (cls.parents.has(parent)) return;
		cls.parents.add(parent); parent.children.add(cls);
		this.recordCall({ owner: cls.node }, undefined, parent.node);
		this.flow(cls.instThis, parent.instThis);
		this.flow(parent.replacements, cls.replacements);
		this.flow(parent.replacements, cls.instThis);
		this.flow(cls.staticThis, parent.staticThis);
		if (!cls.constructor) for (const [index, argument] of this.arguments(cls).entries()) this.flow(argument, this.argument(parent, index));
		for (const args of cls.superCalls) this.passSuper(parent, args);
		this.replay(cls);
	}
	replay(cls, seen = new Set()) {
		if (seen.has(cls)) return;
		seen.add(cls);
		for (const request of [...cls.requests]) request();
		for (const child of cls.children) this.replay(child, seen);
	}
	arguments(cls) {
		while (cls.args.length <= MAX_ARGUMENTS) cls.args.push(this.node());
		return cls.args;
	}
	argument(cls, index) { return this.arguments(cls)[Math.min(index, MAX_ARGUMENTS)]; }
	passSuper(parent, args) {
		for (const [index, argument] of args.entries()) {
			if (argument.spread) { this.escape(argument.spread); for (let rest = index; rest <= MAX_ARGUMENTS; rest++) this.flow(this.unknown, this.argument(parent, rest)); }
			else this.flow(argument, this.argument(parent, index));
		}
	}
	instantiate(cls, args, result, ctx) {
		const node = cls.node;
		if (!cls.defined) this.defineClass(node);
		const instance = this.value(KIND.INSTANCE, node);
		this.add(cls.instThis, instance);
		if (result) { this.add(result, instance); this.flow(cls.replacements, result); }
		if (ctx?.owner) this.owner(ctx.owner).effects.allocates.add(node);
		this.passSuper(cls, args);
	}
	instanceSide(cls) {
		if (cls.instanceReady) return;
		cls.instanceReady = true;
		const ctx = { owner: cls.node, fn: undefined, this: cls.instThis, cls, static: false };
		for (const member of cls.node.members) {
			if (isStatic(member) || !ts.isPropertyDeclaration(member) || hasModifier(member, ts.SyntaxKind.DeclareKeyword)) continue;
			const value = member.initializer ? this.expression(member.initializer, ctx) : this.primitiveNode, name = this.memberName(member.name);
			this.flow(value, name === undefined ? this.dynamicFields : this.field(name));
		}
		if (cls.constructor) {
			this.recordCall(ctx, undefined, cls.constructor);
			const info = this.memberInfo(cls.constructor, cls);
			// An explicit object return replaces the instance, including super().
			this.watch(info.ret, value => {
				if (value.kind !== KIND.PRIMITIVE) this.add(cls.replacements, value);
				if (value.kind === KIND.EXTERNAL) this.flow(this.unknown, cls.replacements);
			});
			this.reach(info);
			for (const [index, param] of info.params.entries()) {
				if (index === info.restIndex) { for (let rest = index; rest <= MAX_ARGUMENTS; rest++) this.escape(this.argument(cls, rest)); continue; }
				this.flow(this.argument(cls, index), param);
				const parameter = info.parameters[index];
				if (ts.isIdentifier(parameter.name) && cls.ownNames.has(parameter.name.text)) this.flow(param, this.field(parameter.name.text));
			}
			this.flow(this.argument(cls, MAX_ARGUMENTS), this.unknown);
		}
		this.implicitMembers(cls, false);
	}
	// Generated protocol reads: keep implicit names as if unknown code called them.
	implicitMembers(cls, statics) {
		for (const [name, entry] of statics ? cls.statics : cls.instance) {
			if (!IMPLICIT_MEMBER_NAMES.has(name)) continue;
			for (const member of [...entry.methods, ...entry.getters, ...entry.setters, ...entry.auto, ...entry.fields]) {
				const field = !statics && ts.isPropertyDeclaration(member) && !isAutoAccessor(member);
				this.markMember(member, field ? 'implicit' : 'any', cls);
				if (isFunctionLike(member)) this.escapeFunction(this.memberInfo(member, cls));
			}
		}
	}
	activateOwn(cls, name) {
		const own = this.own(cls, name);
		this.flow(this.field(name), own);
	}
	own(cls, name) {
		let node = cls.own.get(name);
		if (node) return node;
		cls.own.set(name, node = this.node());
		if (cls.ownAll) { this.flow(this.field(name), node); this.flow(this.dynamicFields, node); }
		if (cls.ownUnknown) this.flow(this.unknown, node);
		if (cls.ownEscaped) this.escape(node);
		return node;
	}
	// Writes with unknown keys may create any own property; unknown writers
	// (defineProperty and friends) may also store any escaped value.
	makeOwnAll(cls, unknown = false) {
		if (!cls.ownAll) {
			cls.ownAll = true;
			for (const [name, node] of cls.own) { this.flow(this.field(name), node); this.flow(this.dynamicFields, node); }
		}
		if (unknown && !cls.ownUnknown) {
			cls.ownUnknown = true;
			for (const node of cls.own.values()) this.flow(this.unknown, node);
		}
	}
	markMember(member, mode, cls) {
		let modes = this.live.get(member);
		if (!modes) this.live.set(member, modes = new Set());
		if (modes.has(mode)) return;
		modes.add(mode);
		// Named reads and writes reach their accessors with the lookup
		// receiver below. Reflective uses still require every receiver.
		if (cls && (mode === 'any' || mode === 'has') && (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)))
			this.reach(this.memberInfo(member, cls));
	}
	accessor(member, owner, receiver, ctx) {
		this.markMember(member, ts.isGetAccessorDeclaration(member) ? 'get' : 'set', owner);
		const info = this.memberInfo(member, owner, receiver);
		this.reach(info);
		this.recordCall(ctx, undefined, member);
		return info;
	}
	// Prototype lookup: visit the first class on each path that defines the
	// member, or report a miss. Requests replay when a parent appears later.
	lookup(cls, name, statics, found, missing, register = true) {
		const run = () => {
			const seen = new Set(), queue = [cls];
			let hit = false, builtin = false;
			while (queue.length) {
				const current = queue.shift();
				if (seen.has(current)) continue;
				seen.add(current);
				const entry = (statics ? current.statics : current.instance).get(name);
				if (entry && (entry.methods.length || entry.getters.length || entry.setters.length || entry.auto.length || (statics && entry.fields.length))) {
					found(current, entry); hit = true; continue;
				}
				if (current.builtinBase) builtin = true;
				queue.push(...current.parents);
			}
			if (!hit) missing?.(builtin);
		};
		if (register) for (const current of this.chain(cls)) current.requests.push(run);
		run();
	}
	chain(cls) {
		const seen = new Set(), queue = [cls];
		while (queue.length) { const current = queue.shift(); if (!seen.has(current)) { seen.add(current); queue.push(...current.parents); } }
		return seen;
	}
	markFields(cls, name, statics, mode, throughSuper = false) {
		// Keep the conservative live set for the solver. Distinguish a real
		// base read from one propagated up the chain from a subclass.
		const run = () => {
			for (const current of this.chain(cls)) {
				const fields = (statics ? current.statics : current.instance).get(name)?.fields ?? [];
				for (const member of fields) {
					if (mode === 'get' && (current === cls || throughSuper)) this.directFieldReads.add(member);
					this.markMember(member, mode, current);
				}
			}
		};
		for (const current of this.chain(cls)) current.requests.push(run);
		run();
	}
	// Property reads.
	// super changes the lookup start but passes the caller's actual this.
	// Cache a singleton per exact class, independent of later subclasses.
	lookupReceiver(cls, statics, ctx, startAtParents) {
		if (startAtParents) return ctx.this;
		if (statics) return cls.directStatic ??= this.constant(this.value(KIND.CONSTRUCTOR, cls.node));
		return cls.directInstance ??= this.constant(this.value(KIND.INSTANCE, cls.node));
	}
	directCallee(site) {
		return site?.parent && ts.isCallExpression(site.parent) && site.parent.expression === site &&
			(ts.isPropertyAccessExpression(site) || ts.isElementAccessExpression(site));
	}
	getProperty(receiver, name, result, site, ctx) {
		if (ctx?.owner) this.owner(ctx.owner).effects.reads.add(name);
		if (receiver !== this.unknown) this.namedRead(name, result);
		this.watch(receiver, value => this.getFrom(value, name, result, site, ctx));
		return result;
	}
	getFrom(value, name, result, site, ctx) {
		const direct = this.directCallee(site);
		switch (value.kind) {
		case KIND.INSTANCE:
			if (name === 'constructor') this.add(result, this.value(KIND.CONSTRUCTOR, value.node));
			return this.instanceGet(this.classInfo(value.node), name, result, ctx, false, direct);
		case KIND.CONSTRUCTOR:
			return this.staticGet(this.classInfo(value.node), name, result, ctx, false, direct);
		case KIND.FUNCTION:
			// Function.prototype.call/apply/bind read as values: the target may
			// later run with any receiver and arguments.
			if (['call', 'apply', 'bind'].includes(name)) { this.add(this.unknown, value); this.add(result, this.EXTERNAL); return; }
			if (name === 'prototype') { this.add(result, this.EXTERNAL); return; }
			this.flow(this.field(name), result); this.flow(this.unknown, result); return;
		case KIND.OBJECT: this.flow(this.field(name), result); this.flow(this.objectState(value.node).dynamic, result); return;
		case KIND.PRIMITIVE: this.add(result, this.EXTERNAL); return;
		default:
			if (value.kind === KIND.PROMISE) this.flow(this.fnInfo(value.node).ret, this.unknown);
			this.flow(this.field(name), result); this.flow(this.dynamicFields, result); this.flow(this.unknown, result);
		}
	}
	readMembers(owner, entry, result, ctx, receiver, direct) {
		for (const method of entry.methods) {
			this.markMember(method, 'get', owner);
			this.memberInfo(method, owner, direct ? receiver : undefined);
			this.add(result, this.value(KIND.FUNCTION, method));
		}
		for (const getter of entry.getters) this.flow(this.accessor(getter, owner, receiver, ctx).ret, result);
	}
	instanceGet(cls, name, result, ctx, startAtParents = false, direct = false) {
		if (!startAtParents) { this.flow(this.own(cls, name), result); this.markFields(cls, name, false, 'get'); }
		const receiver = this.lookupReceiver(cls, false, ctx, startAtParents);
		const visit = (current, entry) => {
			this.readMembers(current, entry, result, ctx, receiver, direct);
			for (const auto of entry.auto) { this.markMember(auto, 'get', current); this.flow(this.field(name), result); }
			if (current.decorated) this.flow(this.unknown, result);
		};
		const missing = builtin => {
			if (builtin || OBJECT_PROTOTYPE_NAMES.has(name)) {
				// A built-in member may read the instance's own properties; a
				// function or built-in base supplies values the analysis
				// sees only as unknown.
				this.flow(cls.instThis, this.unknown);
				this.getFrom(this.EXTERNAL, name, result);
			}
		};
		if (startAtParents) for (const parent of cls.parents) this.lookup(parent, name, false, visit, missing);
		else this.lookup(cls, name, false, visit, missing);
	}
	staticGet(cls, name, result, ctx, startAtParents = false, direct = false) {
		if (name === 'prototype' && !startAtParents) {
			// The prototype can create instances outside the analysis.
			this.instantiate(cls, [{ spread: this.unknown }], result, ctx);
			return;
		}
		this.markFields(cls, name, true, 'get', startAtParents);
		const receiver = this.lookupReceiver(cls, true, ctx, startAtParents);
		const visit = (current, entry) => {
			this.readMembers(current, entry, result, ctx, receiver, direct);
			// A read through a class with no own field observes the nearest
			// inherited static value even when its children all replace it.
			for (const member of entry.fields) this.directFieldReads.add(member);
			for (const member of [...entry.auto, ...entry.fields]) { this.markMember(member, 'get', current); this.flow(this.field(name), result); }
			if (current.decorated) this.flow(this.unknown, result);
		};
		const missing = () => {
			if (['call', 'apply', 'bind'].includes(name)) {
				// Without an own static member of that name this is Function.prototype.
				if (!startAtParents) { this.add(this.unknown, this.value(KIND.CONSTRUCTOR, cls.node)); this.add(result, this.EXTERNAL); }
				return;
			}
			this.flow(this.field(name), result);
			if (!['name', 'length'].includes(name)) this.add(result, this.EXTERNAL);
		};
		if (startAtParents) for (const parent of cls.parents) this.lookup(parent, name, true, visit, missing);
		else this.lookup(cls, name, true, visit, missing);
	}
	// Property writes.
	setProperty(receiver, name, value, site, ctx) {
		if (ctx?.owner) this.owner(ctx.owner).effects.writes.add(name);
		if (numericName(name)) this.escape(value);
		else this.flow(value, this.field(name));
		// A constructor can skip the store of a field that nothing reads.
		const late = site && !ts.isConstructorDeclaration(ts.findAncestor(site, ts.isFunctionLike) ?? site);
		this.watch(receiver, target => {
			if (target.kind === KIND.INSTANCE) {
				const cls = this.classInfo(target.node);
				this.instanceSet(cls, name, value, ctx);
				if (late) this.markFields(cls, name, false, 'late');
			} else if (target.kind === KIND.CONSTRUCTOR) this.staticSet(this.classInfo(target.node), name, value, ctx);
			else if (target.kind === KIND.OBJECT) this.objectName(this.objectState(target.node), name);
			else if (target.kind !== KIND.PRIMITIVE) this.escape(value);
		});
	}
	instanceSet(cls, name, value, ctx, startAtParents = false) {
		if (!startAtParents) this.markFields(cls, name, false, 'set');
		let accessor = false;
		const receiver = this.lookupReceiver(cls, false, ctx, startAtParents);
		const visit = (current, entry) => {
			for (const setter of entry.setters) { accessor = true; const info = this.accessor(setter, current, receiver, ctx); if (info.params[0]) this.flow(value, info.params[0]); }
			for (const auto of entry.auto) { accessor = true; this.markMember(auto, 'set', current); }
			if (current.decorated) this.escape(value);
			if (!entry.setters.length && !entry.auto.length && !startAtParents) this.activateOwn(cls, name);
		};
		const roots = startAtParents ? [...cls.parents] : [cls];
		for (const root of roots) this.lookup(root, name, false, visit, () => { if (!startAtParents) this.activateOwn(cls, name); });
		return accessor;
	}
	staticSet(cls, name, value, ctx, startAtParents = false) {
		if (!startAtParents) this.markFields(cls, name, true, 'set');
		const receiver = this.lookupReceiver(cls, true, ctx, startAtParents);
		const visit = (current, entry) => {
			for (const setter of entry.setters) { const info = this.accessor(setter, current, receiver, ctx); if (info.params[0]) this.flow(value, info.params[0]); }
			for (const member of [...entry.auto, ...entry.fields]) this.markMember(member, 'set', current);
			if (current.decorated) this.escape(value);
		};
		const roots = startAtParents ? [...cls.parents] : [cls];
		for (const root of roots) this.lookup(root, name, true, visit);
	}
	// `k in o`, `delete o.k` and reads/writes with unknown keys.
	hasProperty(receiver, names, ctx) {
		this.watch(receiver, target => {
			if (target.kind !== KIND.INSTANCE && target.kind !== KIND.CONSTRUCTOR) return;
			const cls = this.classInfo(target.node), statics = target.kind === KIND.CONSTRUCTOR;
			if (!names) { this.allMembers(cls, statics, undefined, undefined, ctx); return; }
			for (const name of names) {
				const run = () => { for (const current of this.chain(cls)) for (const member of this.entryMembers((statics ? current.statics : current.instance).get(name))) this.markMember(member, 'has', current); };
				for (const current of this.chain(cls)) current.requests.push(run);
				run();
			}
		});
	}
	entryMembers(entry) { return entry ? [...entry.methods, ...entry.getters, ...entry.setters, ...entry.auto, ...entry.fields] : []; }
	// Every member a key could name; numeric keys only reach numeric names.
	allMembers(cls, statics, result, value, ctx, numeric = false) {
		const run = () => {
			for (const current of this.chain(cls)) {
				const named = [...(statics ? current.statics : current.instance)].filter(([name]) => !numeric || numericName(name)).flatMap(([, entry]) => this.entryMembers(entry));
				for (const member of named.concat(current.dynamicMembers.filter(member => isStatic(member) === statics))) {
					this.markMember(member, 'any', current);
					if (!isFunctionLike(member)) continue;
					const info = this.memberInfo(member, current);
					if (result && ts.isMethodDeclaration(member)) this.add(result, this.value(KIND.FUNCTION, member));
					if (result && ts.isGetAccessorDeclaration(member)) this.flow(info.ret, result);
					if (value && ts.isSetAccessorDeclaration(member) && info.params[0]) this.flow(value, info.params[0]);
				}
			}
		};
		for (const current of this.chain(cls)) current.requests.push(run);
		run();
		if (!statics && !numeric) this.makeOwnAll(cls);
	}
	dynamicGet(receiver, result, numeric, ctx) {
		if (ctx?.owner) this.owner(ctx.owner).effects.dynamic = true;
		if (receiver !== this.unknown) this.namedRead(numeric ? '*' : '', result);
		this.flow(this.unknown, result); this.flow(this.dynamicFields, result);
		this.watch(receiver, value => {
			if (value.kind === KIND.INSTANCE || value.kind === KIND.CONSTRUCTOR) {
				this.allMembers(this.classInfo(value.node), value.kind === KIND.CONSTRUCTOR, result, undefined, ctx, numeric);
				if (!numeric) this.flow(this.allFields, result);
			} else if (!numeric && value.kind === KIND.OBJECT) { this.flow(this.allFields, result); this.flow(this.objectState(value.node).dynamic, result); }
			else if (!numeric && value.kind === KIND.FUNCTION) this.flow(this.allFields, result);
			else if (value.kind === KIND.PROMISE) this.flow(this.fnInfo(value.node).ret, this.unknown);
		});
		return result;
	}
	// Unknown-keyed writes: numeric keys are elements, read back from the
	// pool; other keys land in the target's unknown-keyed values.
	dynamicSet(receiver, value, numeric, ctx) {
		if (ctx?.owner) this.owner(ctx.owner).effects.dynamic = true;
		this.watch(receiver, target => {
			if (target.kind === KIND.PRIMITIVE) return;
			if (numeric || target.kind === KIND.EXTERNAL || target.kind === KIND.PROMISE || target.kind === KIND.FUNCTION) this.escape(value);
			if (target.kind === KIND.INSTANCE || target.kind === KIND.CONSTRUCTOR) {
				this.allMembers(this.classInfo(target.node), target.kind === KIND.CONSTRUCTOR, undefined, value, ctx, numeric);
				if (!numeric) this.flow(value, this.dynamicFields);
			} else if (target.kind === KIND.OBJECT && !numeric) this.flow(value, this.objectState(target.node).dynamic);
		});
	}
	// Only a Boolean value established by syntax is a build-time switch.
	// A const flag must have executed earlier in this very statement list.
	// Crossing into a function could instead observe its temporal dead zone.
	branchBoolean(input, statement, depth = 0) {
		if (depth >= 32) return;
		const known = this.truth(input);
		if (known !== undefined) return known;
		let negate = false;
		while (ts.isParenthesizedExpression(input) ||
			ts.isPrefixUnaryExpression(input) && input.operator === ts.SyntaxKind.ExclamationToken) {
			if (ts.isParenthesizedExpression(input)) input = input.expression;
			else { negate = !negate; input = input.operand; }
		}
		// Short-circuit in evaluation order. Even an absorbing right operand
		// cannot erase a read, call or throw on an unknown left path.
		if (ts.isBinaryExpression(input)) {
			const op = input.operatorToken.kind;
			if (op !== ts.SyntaxKind.AmpersandAmpersandToken && op !== ts.SyntaxKind.BarBarToken) return;
			const left = this.branchBoolean(input.left, statement, depth + 1);
			if (left === undefined) return;
			const shortCircuit = op === ts.SyntaxKind.AmpersandAmpersandToken ? !left : left;
			const value = shortCircuit ? left : this.branchBoolean(input.right, statement, depth + 1);
			return value === undefined ? undefined : value !== negate;
		}
		if (ts.isIdentifier(input)) {
			const declaration = this.symbolOf(input)?.valueDeclaration;
			if (!declaration || !this.inertValues.has(declaration) || !declaration.initializer ||
				!ts.isVariableStatement(declaration.parent.parent) ||
				declaration.parent.parent.parent !== statement.parent || declaration.end > statement.pos) return;
			input = declaration.initializer;
			while (ts.isParenthesizedExpression(input)) input = input.expression;
		}
		if (![ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(input.kind)) return;
		return (input.kind === ts.SyntaxKind.TrueKeyword) !== negate;
	}
	selectBranch(node) {
		const value = this.branchBoolean(node.expression, node);
		if (value !== undefined) return value ? node.thenStatement : node.elseStatement ?? null;
	}
	// Statements.
	statement(node, ctx) {
		if (!node) return;
		if (ts.isBlock(node)) { for (const statement of node.statements) this.statement(statement, ctx); return; }
		if (ts.isVariableStatement(node)) { this.declarations(node.declarationList, ctx); return; }
		if (ts.isExpressionStatement(node)) { this.expression(node.expression, ctx); return; }
		if (ts.isIfStatement(node)) {
			const selected = this.prune ? this.selectBranch(node) : undefined;
			if (selected !== undefined) {
				this.selectedBranches.set(node, selected);
				return this.statement(selected, ctx);
			}
			this.expression(node.expression, ctx);
			this.statement(node.thenStatement, ctx);
			this.statement(node.elseStatement, ctx);
			return;
		}
		if (ts.isReturnStatement(node)) { const value = node.expression ? this.expression(node.expression, ctx) : this.primitiveNode; if (ctx.fn) this.flow(value, ctx.fn.ret); return; }
		if (ts.isThrowStatement(node)) { this.escape(this.expression(node.expression, ctx)); if (ctx.owner) this.owner(ctx.owner).effects.throws = true; return; }
		if (ts.isTryStatement(node)) {
			this.statement(node.tryBlock, ctx);
			if (node.catchClause) {
				if (node.catchClause.variableDeclaration) this.bind(node.catchClause.variableDeclaration.name, this.unknown, ctx);
				this.statement(node.catchClause.block, ctx);
			}
			this.statement(node.finallyBlock, ctx);
			return;
		}
		if (ts.isForStatement(node)) {
			if (node.initializer) { if (ts.isVariableDeclarationList(node.initializer)) this.declarations(node.initializer, ctx); else this.expression(node.initializer, ctx); }
			if (node.condition) this.expression(node.condition, ctx);
			if (node.incrementor) this.expression(node.incrementor, ctx);
			this.statement(node.statement, ctx); return;
		}
		if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
			// Iteration reads elements, protocol results or enumerated keys.
			const source = this.expression(node.expression, ctx);
			if (ts.isForInStatement(node)) this.enumerations.add(source);
			this.escape(source);
			const element = ts.isForOfStatement(node) ? this.unknown : this.primitiveNode;
			if (ts.isForOfStatement(node) && node.awaitModifier && ctx.owner) this.owner(ctx.owner).effects.awaits = true;
			if (ts.isVariableDeclarationList(node.initializer)) for (const declaration of node.initializer.declarations) this.bind(declaration.name, element, ctx);
			else this.assign(node.initializer, element, ctx);
			this.statement(node.statement, ctx); return;
		}
		if (ts.isWhileStatement(node) || ts.isDoStatement(node)) { this.expression(node.expression, ctx); this.statement(node.statement, ctx); return; }
		if (ts.isSwitchStatement(node)) {
			this.expression(node.expression, ctx);
			for (const clause of node.caseBlock.clauses) { if (ts.isCaseClause(clause)) this.expression(clause.expression, ctx); for (const statement of clause.statements) this.statement(statement, ctx); }
			return;
		}
		if (ts.isLabeledStatement(node)) { this.statement(node.statement, ctx); return; }
		if (ts.isClassDeclaration(node)) { if (!hasModifier(node, ts.SyntaxKind.DeclareKeyword)) this.defineClass(node, ctx); return; }
		if (ts.isEnumDeclaration(node)) { for (const member of node.members) if (member.initializer) this.expression(member.initializer, ctx); return; }
		if (ts.isFunctionDeclaration(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExportAssignment(node) || ts.isInterfaceDeclaration(node) ||
			ts.isTypeAliasDeclaration(node) || ts.isEmptyStatement(node) || ts.isBreakOrContinueStatement(node) || ts.isDebuggerStatement(node) ||
			(ts.isModuleDeclaration(node) && hasModifier(node, ts.SyntaxKind.DeclareKeyword))) return;
		this.generic(node, ctx);
	}
	declarations(list, ctx) {
		for (const declaration of list.declarations) {
			if(isProjectedCatchBinding(declaration)){this.bind(declaration.name,this.unknown,ctx);continue;}
			if (!declaration.initializer) { this.bind(declaration.name, this.primitiveNode, ctx); continue; }
			this.bind(declaration.name, this.expression(declaration.initializer, ctx), ctx);
		}
	}
	// Unmodelled syntax: every operand escapes and the result is unknown.
	generic(node, ctx) {
		const visit = child => {
			if (ts.isExpression(child)) this.escape(this.expression(child, ctx));
			else if (ts.isStatement(child) || ts.isBlock(child)) this.statement(child, ctx);
			else ts.forEachChild(child, visit);
		};
		ts.forEachChild(node, visit);
		return this.unknown;
	}
	// Binding patterns and assignment targets.
	bind(name, value, ctx) {
		if (ts.isIdentifier(name)) { this.flow(value, this.variable(name)); return; }
		if (ts.isObjectBindingPattern(name)) {
			for (const element of name.elements) {
				let target;
				if (element.dotDotDotToken) target = this.rest(value, element);
				else {
					const key = element.propertyName ?? element.name;
					const constant = ts.isIdentifier(key) || ts.isStringLiteral(key) || ts.isNumericLiteral(key) ? { names: [this.memberName(key)] }
						: ts.isComputedPropertyName(key) ? this.constantKey(key.expression) : { dynamic: true };
					if (ts.isComputedPropertyName(key)) this.expression(key.expression, ctx);
					target = this.node();
					if (constant.names) for (const property of constant.names) numericName(property) ? this.dynamicGet(value, target, true, ctx) : this.getProperty(value, property, target, element, ctx);
					else this.dynamicGet(value, target, constant.numeric, ctx);
				}
				if (element.initializer) this.flow(this.expression(element.initializer, ctx), target);
				this.bind(element.name, target, ctx);
			}
			return;
		}
		if (ts.isArrayBindingPattern(name)) {
			this.escape(value);
			for (const element of name.elements) {
				if (ts.isOmittedExpression(element)) continue;
				const target = element.dotDotDotToken ? this.externalNode : this.join(this.unknown);
				if (element.initializer) this.flow(this.expression(element.initializer, ctx), target);
				this.bind(element.name, target, ctx);
			}
		}
	}
	rest(value, site) {
		const result = this.constant(this.objectValue(site));
		this.copyInto(site, value);
		return result;
	}
	assign(target, value, ctx) {
		target = unwrap(target);
		if (!target) return;
		if (ts.isIdentifier(target)) { this.flow(value, this.variable(target)); return; }
		if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) { this.reference(target, ctx).set(value); return; }
		if (ts.isArrayLiteralExpression(target)) {
			this.escape(value);
			for (const element of target.elements) {
				if (ts.isOmittedExpression(element)) continue;
				if (ts.isSpreadElement(element)) { this.assign(element.expression, this.externalNode, ctx); continue; }
				if (ts.isBinaryExpression(element) && element.operatorToken.kind === ts.SyntaxKind.EqualsToken)
					this.assign(element.left, this.join(this.unknown, this.expression(element.right, ctx)), ctx);
				else this.assign(element, this.unknown, ctx);
			}
			return;
		}
		if (ts.isObjectLiteralExpression(target)) {
			for (const property of target.properties) {
				if (ts.isSpreadAssignment(property)) { this.assign(property.expression, this.rest(value, property), ctx); continue; }
				const name = ts.isShorthandPropertyAssignment(property) ? property.name.text : this.memberName(property.name);
				const result = this.node();
				if (name === undefined) { if (property.name && ts.isComputedPropertyName(property.name)) this.expression(property.name.expression, ctx); this.dynamicGet(value, result, false, ctx); }
				else this.getProperty(value, name, result, property, ctx);
				if (ts.isShorthandPropertyAssignment(property)) {
					if (property.objectAssignmentInitializer) this.flow(this.expression(property.objectAssignmentInitializer, ctx), result);
					this.flow(result, this.variable(property.name));
				} else if (ts.isPropertyAssignment(property)) {
					let element = property.initializer;
					if (ts.isBinaryExpression(element) && element.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
						this.flow(this.expression(element.right, ctx), result); element = element.left;
					}
					this.assign(element, result, ctx);
				}
			}
			return;
		}
		this.escape(value);
	}
	// A property reference: reads and writes on one receiver.
	reference(node, ctx) {
		node = unwrap(node);
		const flow = this;
		if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword || ts.isElementAccessExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword) {
			const key = ts.isPropertyAccessExpression(node) ? { names: [node.name.text] } : this.constantKey(node.argumentExpression);
			if (ts.isElementAccessExpression(node)) this.expression(node.argumentExpression, ctx);
			return {
				get: () => this.superGet(key, ctx, this.directCallee(node)),
				set: value => this.superSet(key, value, ctx),
				receiver: ctx.this,
			};
		}
		if (ts.isPropertyAccessExpression(node) && ts.isPrivateIdentifier(node.name)) {
			const receiver = this.expression(node.expression, ctx), name = this.privateName(node.name);
			return {
				get: () => this.getProperty(receiver, name, this.node(), node, ctx),
				set: value => this.setProperty(receiver, name, value, node, ctx),
				receiver,
			};
		}
		const receiver = this.expression(node.expression, ctx);
		const key = ts.isPropertyAccessExpression(node) ? { names: [node.name.text] } : this.constantKey(node.argumentExpression);
		if (ts.isElementAccessExpression(node)) this.expression(node.argumentExpression, ctx);
		return {
			get() {
				const result = flow.node();
				if (key.names) for (const name of key.names) numericName(name) ? flow.dynamicGet(receiver, result, true, ctx) : flow.getProperty(receiver, name, result, node, ctx);
				else flow.dynamicGet(receiver, result, key.numeric, ctx);
				return result;
			},
			set(value) {
				if (key.names) for (const name of key.names) numericName(name) ? flow.dynamicSet(receiver, value, true, ctx) : flow.setProperty(receiver, name, value, node, ctx);
				else flow.dynamicSet(receiver, value, key.numeric, ctx);
			},
			receiver,
		};
	}
	superGet(key, ctx, direct) {
		const result = this.node(), cls = ctx.cls;
		if (!cls) return this.generic(ctx.owner, ctx);
		if (key.names) for (const name of key.names) {
			const request = () => ctx.static ? this.staticGet(cls, name, result, ctx, true, direct) : this.instanceGet(cls, name, result, ctx, true, direct);
			request();
			cls.requests.push(request);
		} else for (const parent of this.chain(cls)) if (parent !== cls) this.allMembers(parent, !!ctx.static, result, undefined, ctx);
		return result;
	}
	superSet(key, value, ctx) {
		const cls = ctx.cls;
		if (!cls) { this.escape(value); return; }
		if (!key.names) this.flow(value, this.dynamicFields);
		if (key.names) for (const name of key.names) {
			this.flow(value, this.field(name));
			if (ctx.static) this.staticSet(cls, name, value, ctx, true); else this.instanceSet(cls, name, value, ctx, true);
			if (!ctx.static) this.setProperty(ctx.this, name, value, undefined, ctx);
		} else for (const parent of this.chain(cls)) if (parent !== cls) this.allMembers(parent, !!ctx.static, undefined, value, ctx);
	}
	// Expressions.
	expression(node, ctx) {
		const result = this.evaluate(node, ctx) ?? this.unknown;
		this.sites.set(node, result);
		return result;
	}
	evaluate(node, ctx) {
		if (this.constantReads.has(node)) return this.primitiveNode;
		switch (node.kind) {
		case ts.SyntaxKind.Identifier: return this.identifier(node, ctx);
		case ts.SyntaxKind.ThisKeyword: return ctx.this ?? this.primitiveNode;
		case ts.SyntaxKind.SuperKeyword: return ctx.this ?? this.primitiveNode;
		case ts.SyntaxKind.NumericLiteral: case ts.SyntaxKind.StringLiteral: case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
		case ts.SyntaxKind.BigIntLiteral: case ts.SyntaxKind.TrueKeyword: case ts.SyntaxKind.FalseKeyword: case ts.SyntaxKind.NullKeyword:
		case ts.SyntaxKind.OmittedExpression:
			return this.primitiveNode;
		case ts.SyntaxKind.RegularExpressionLiteral: return this.externalNode;
		case ts.SyntaxKind.TemplateExpression:
			for (const span of node.templateSpans) this.expression(span.expression, ctx);
			return this.primitiveNode;
		case ts.SyntaxKind.TaggedTemplateExpression: {
			const result = this.node(), args = [this.externalNode];
			if (ts.isTemplateExpression(node.template)) for (const span of node.template.templateSpans) args.push(this.expression(span.expression, ctx));
			this.invoke(this.expression(node.tag, ctx), undefined, args, result, node, ctx);
			return result;
		}
		case ts.SyntaxKind.ArrayLiteralExpression:
			for (const element of node.elements) this.escape(this.expression(ts.isSpreadElement(element) ? element.expression : element, ctx));
			return this.externalNode;
		case ts.SyntaxKind.ObjectLiteralExpression: return this.objectLiteral(node, ctx);
		case ts.SyntaxKind.PropertyAccessExpression: return this.propertyAccess(node, ctx);
		case ts.SyntaxKind.ElementAccessExpression: return this.reference(node, ctx).get();
		case ts.SyntaxKind.CallExpression: return this.call(node, ctx);
		case ts.SyntaxKind.NewExpression: return this.construct(node, ctx);
		case ts.SyntaxKind.ParenthesizedExpression: case ts.SyntaxKind.AsExpression: case ts.SyntaxKind.TypeAssertionExpression:
		case ts.SyntaxKind.NonNullExpression: case ts.SyntaxKind.SatisfiesExpression: case ts.SyntaxKind.PartiallyEmittedExpression:
			return this.expression(node.expression, ctx);
		case ts.SyntaxKind.FunctionExpression: case ts.SyntaxKind.ArrowFunction: {
			const info = this.fnInfo(node);
			if (ts.isArrowFunction(node)) info.lexical ??= { this: ctx.this, cls: ctx.cls, static: ctx.static };
			return this.constant(this.value(KIND.FUNCTION, node));
		}
		case ts.SyntaxKind.ClassExpression: {
			this.defineClass(node, ctx);
			// A class decorator may return a replacement class.
			const value = this.constant(this.value(KIND.CONSTRUCTOR, node));
			return decoratorsOf(node).length ? this.join(value, this.unknown) : value;
		}
		case ts.SyntaxKind.ConditionalExpression:
			this.expression(node.condition, ctx);
			return this.join(this.expression(node.whenTrue, ctx), this.expression(node.whenFalse, ctx));
		case ts.SyntaxKind.BinaryExpression: return this.binary(node, ctx);
		case ts.SyntaxKind.PrefixUnaryExpression: case ts.SyntaxKind.PostfixUnaryExpression: {
			const operand = unwrap(node.operand);
			if (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) {
				if (ts.isPropertyAccessExpression(operand) || ts.isElementAccessExpression(operand)) { const ref = this.reference(operand, ctx); ref.get(); ref.set(this.primitiveNode); }
				else this.assign(operand, this.primitiveNode, ctx);
			} else this.expression(node.operand, ctx);
			return this.primitiveNode;
		}
		case ts.SyntaxKind.TypeOfExpression: case ts.SyntaxKind.VoidExpression:
			this.expression(node.expression, ctx); return this.primitiveNode;
		case ts.SyntaxKind.DeleteExpression: {
			const target = unwrap(node.expression);
			if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
				const key = ts.isPropertyAccessExpression(target) ? { names: [target.name.text] } : this.constantKey(target.argumentExpression);
				if (ts.isElementAccessExpression(target)) this.expression(target.argumentExpression, ctx);
				this.hasProperty(this.expression(target.expression, ctx), key.names, ctx);
			} else this.expression(node.expression, ctx);
			return this.primitiveNode;
		}
		case ts.SyntaxKind.AwaitExpression: {
			const result = this.node();
			if (ctx.owner) this.owner(ctx.owner).effects.awaits = true;
			this.awaitInto(this.expression(node.expression, ctx), result);
			return result;
		}
		case ts.SyntaxKind.YieldExpression:
			if (ctx.owner) this.owner(ctx.owner).effects.yields = true;
			if (node.expression) this.escape(this.expression(node.expression, ctx));
			return this.unknown;
		case ts.SyntaxKind.SpreadElement: this.escape(this.expression(node.expression, ctx)); return this.unknown;
		case ts.SyntaxKind.JsxElement: case ts.SyntaxKind.JsxSelfClosingElement: case ts.SyntaxKind.JsxFragment: return this.jsx(node, ctx);
		case ts.SyntaxKind.JsxExpression: return node.expression ? this.expression(node.expression, ctx) : this.primitiveNode;
		case ts.SyntaxKind.MetaProperty: return this.externalNode;
		default: return this.generic(node, ctx);
		}
	}
	identifier(node, ctx) {
		if (node.text === 'undefined' && this.globalSymbol(node)) return this.primitiveNode;
		if (node.text === 'arguments' && ctx.fn && this.globalSymbol(node)) {
			// The arguments object exposes every argument by index.
			for (const param of ctx.fn.params) this.escape(param);
			return this.externalNode;
		}
		return this.symbolValue(this.symbolOf(node), node);
	}
	symbolValue(symbol, node) {
		if (!symbol) return this.externalNode;
		if (symbol.flags & ts.SymbolFlags.EnumMember) return this.primitiveNode;
		const declarations = symbol.declarations ?? [];
		const declaration = symbol.valueDeclaration ?? declarations[0];
		if (!declaration) return this.externalNode;
		if (declarations.every(item => this.external(item))) return this.externalNode;
		if (ts.isSourceFile(declaration) || ts.isModuleDeclaration(declaration)) {
			// A module namespace object used as a value exposes every export.
			if (!this.namespaces.has(symbol)) {
				this.namespaces.add(symbol);
				for (const item of this.checker.getExportsOfModule(symbol)) {
					const target = this.canonical(item);
					if (target && target !== symbol && target.flags & ts.SymbolFlags.Value) this.escape(this.symbolValue(target, node));
				}
			}
			return this.externalNode;
		}
		if (ts.isEnumDeclaration(declaration)) return this.externalNode;
		const classDeclaration = declarations.find(item => ts.isClassDeclaration(item) || ts.isClassExpression(item));
		if (classDeclaration && !hasModifier(classDeclaration, ts.SyntaxKind.DeclareKeyword)) this.defineClass(classDeclaration);
		return this.variable(symbol);
	}
	propertyAccess(node, ctx) {
		// Module namespaces and enum members resolve statically.
		const memberSymbol = this.checker.getSymbolAtLocation(node.name);
		if (memberSymbol && memberSymbol.flags & ts.SymbolFlags.EnumMember) { this.expression(node.expression, ctx); return this.primitiveNode; }
		if (!ts.isPrivateIdentifier(node.name) && ts.isIdentifier(unwrap(node.expression))) {
			const owner = this.canonical(this.checker.getSymbolAtLocation(unwrap(node.expression)));
			if (owner?.declarations?.some(item => ts.isSourceFile(item) || ts.isModuleDeclaration(item))) return this.symbolValue(this.canonical(memberSymbol), node);
		}
		return this.reference(node, ctx).get();
	}
	awaitInto(value, result, seen = new Set()) {
		if (seen.has(value)) return;
		seen.add(value);
		this.watch(value, item => {
			if (item.kind === KIND.PROMISE) this.awaitInto(this.fnInfo(item.node).ret, result, seen);
			else if (item.kind === KIND.EXTERNAL) this.flow(this.unknown, result);
			else this.add(result, item);
		});
	}
	objectLiteral(node, ctx) {
		const value = this.objectValue(node), state = this.objectState(node), result = this.constant(value);
		for (const property of node.properties) {
			if (ts.isSpreadAssignment(property)) { this.copyInto(node, this.expression(property.expression, ctx)); continue; }
			if (ts.isShorthandPropertyAssignment(property)) {
				this.objectName(state, property.name.text);
				this.flow(this.identifier(property.name, ctx), this.field(property.name.text));
				continue;
			}
			const name = this.memberName(property.name);
			if (property.name && ts.isComputedPropertyName(property.name)) this.expression(property.name.expression, ctx);
			const target = name === undefined ? state.dynamic : numericName(name) ? this.unknown : this.field(name);
			if (name !== undefined && !numericName(name)) this.objectName(state, name);
			if (name === '__proto__' && ts.isPropertyAssignment(property)) { this.escape(this.expression(property.initializer, ctx)); this.changePrototypes(); continue; }
			if (ts.isPropertyAssignment(property)) { this.flow(this.expression(property.initializer, ctx), target); continue; }
			if (ts.isMethodDeclaration(property) || ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property)) {
				// Object-literal members are compiled with the literal and are
				// enumerable: treat them as called by unknown code.
				const info = this.fnInfo(property);
				this.add(this.thisOf(info), value);
				this.escapeFunction(info);
				if (ts.isMethodDeclaration(property)) this.add(target, this.value(KIND.FUNCTION, property));
				else if (ts.isGetAccessorDeclaration(property)) this.flow(info.ret, target);
				else if (info.params[0]) this.flow(target, info.params[0]);
			}
		}
		return result;
	}
	binary(node, ctx) {
		const operator = node.operatorToken.kind;
		if (operator === ts.SyntaxKind.EqualsToken) { const value = this.expression(node.right, ctx); this.assign(node.left, value, ctx); return value; }
		if (operator >= ts.SyntaxKind.FirstCompoundAssignment && operator <= ts.SyntaxKind.LastCompoundAssignment) {
			const logical = [ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken].includes(operator);
			const left = unwrap(node.left);
			const ref = ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left) ? this.reference(left, ctx) : undefined;
			const current = ref ? ref.get() : this.expression(node.left, ctx), right = this.expression(node.right, ctx);
			const value = logical ? this.join(current, right) : this.primitiveNode;
			if (ref) ref.set(value); else this.assign(left, value, ctx);
			return value;
		}
		if (operator === ts.SyntaxKind.CommaToken) { this.expression(node.left, ctx); return this.expression(node.right, ctx); }
		if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(operator))
			return this.join(this.expression(node.left, ctx), this.expression(node.right, ctx));
		if (operator === ts.SyntaxKind.InKeyword) {
			const receiver = this.expression(node.right, ctx);
			if (ts.isPrivateIdentifier(node.left)) this.hasProperty(receiver, [this.privateName(node.left)], ctx);
			else { const key = this.constantKey(node.left); this.expression(node.left, ctx); this.hasProperty(receiver, key.names, ctx); }
			return this.primitiveNode;
		}
		this.expression(node.left, ctx); this.expression(node.right, ctx);
		return this.primitiveNode;
	}
	call(node, ctx) {
		const callee = unwrap(node.expression), result = this.node();
		if (callee.kind === ts.SyntaxKind.ImportKeyword) { for (const argument of node.arguments) this.escape(this.expression(argument, ctx)); return this.externalNode; }
		if (callee.kind === ts.SyntaxKind.SuperKeyword) {
			const args = this.args(node.arguments, ctx), cls = ctx.cls;
			if (cls) { cls.superCalls.push(args); for (const parent of cls.parents) this.passSuper(parent, args); }
			else for (const argument of args) this.escape(argument.spread ?? argument);
			return ctx.this ?? this.primitiveNode;
		}
		// Follow the same SDK entry as code generation, including namespace
		// imports. Following its original symbol could retain unused drivers.
		const selected = this.graph.callTargets?.get(callee);
		if (selected) {
			this.invoke(this.symbolValue(this.symbolOf(selected.name), callee), undefined, this.args(node.arguments, ctx), result, node, ctx);
			return result;
		}
		const projected = ts.isPropertyAccessExpression(callee) ? this.projectedMethod(callee) : undefined;
		if (projected?.receiverProperty) {
			// The compiler projects the receiver's capability field straight
			// into a native call; the method itself never runs.
			const receiver = this.expression(callee.expression, ctx);
			this.getProperty(receiver, projected.receiverProperty, this.node(), callee, ctx);
			for (const argument of node.arguments) this.expression(argument, ctx);
			this.recordCall(ctx, node, undefined);
			return this.primitiveNode;
		}
		if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
			const method = ts.isPropertyAccessExpression(callee) && !ts.isPrivateIdentifier(callee.name) ? callee.name.text : undefined;
			const moduleMember = method && ts.isIdentifier(unwrap(callee.expression)) &&
				this.canonical(this.checker.getSymbolAtLocation(unwrap(callee.expression)))?.declarations?.some(item => ts.isSourceFile(item) || ts.isModuleDeclaration(item));
			if (moduleMember) {
				const args = this.args(node.arguments, ctx);
				this.invoke(this.propertyAccess(callee, ctx), undefined, args, result, node, ctx);
				return result;
			}
			const builtin = method && this.globalReceiver(callee.expression) ? method : undefined;
			if (builtin === 'assign' && unwrap(callee.expression).text === 'Object') return this.objectAssign(node, ctx);
			const ref = this.reference(callee, ctx);
			if (PROPERTY_WRITERS.has(builtin) || PROTOTYPE_WRITERS.has(builtin)) {
				const args = this.args(node.arguments, ctx);
				this.propertyWriter(args[0]?.spread ?? args[0], PROTOTYPE_WRITERS.has(builtin), ctx);
				this.invoke(ref.get(), ref.receiver, args, result, node, ctx);
				return result;
			}
			if (method === 'call' || method === 'apply' || method === 'bind') {
				const args = this.args(node.arguments, ctx), calleeValue = this.node();
				this.watch(ref.receiver, value => {
					if (value.kind === KIND.FUNCTION) this.functionMethod(method, value, args, result, node, ctx);
					else this.getFrom(value, method, calleeValue, callee, ctx);
				});
				this.invoke(calleeValue, ref.receiver, args, result, node, ctx);
				return result;
			}
			if (method && callee.expression.kind !== ts.SyntaxKind.SuperKeyword &&
				this.directCallee(callee) && ref.receiver !== this.unknown) {
				this.invokeNamed(ref.receiver, method, this.args(node.arguments, ctx), result, node, ctx);
				return result;
			}
			const calleeValue = ref.get();
			const args = this.args(node.arguments, ctx);
			this.invoke(calleeValue, ref.receiver, args, result, node, ctx);
			return result;
		}
		const calleeValue = this.expression(node.expression, ctx), args = this.args(node.arguments, ctx);
		this.invoke(calleeValue, undefined, args, result, node, ctx);
		return result;
	}
	args(list, ctx) { return [...list].map(argument => ts.isSpreadElement(argument) ? { spread: this.expression(argument.expression, ctx) } : this.expression(argument, ctx)); }
	globalReceiver(node) {
		node = unwrap(node);
		return ts.isIdentifier(node) && ['Object', 'Reflect'].includes(node.text) && this.globalSymbol(node);
	}
	propertyWriter(target, prototype, ctx) {
		if (prototype) this.changePrototypes();
		if (!target) return;
		this.watch(target, value => {
			if (value.kind === KIND.INSTANCE || value.kind === KIND.CONSTRUCTOR) {
				const cls = this.classInfo(value.node), statics = value.kind === KIND.CONSTRUCTOR;
				this.allMembers(cls, statics, this.node(), this.unknown, ctx);
				if (!statics) this.makeOwnAll(cls, true);
			} else if (value.kind === KIND.OBJECT) this.flow(this.unknown, this.objectState(value.node).dynamic);
		});
	}
	// A replaced prototype makes any object inherit escaped members: from then
	// on every named read also looks the name up on every escaped value.
	changePrototypes() {
		if (this.prototypesChanged) return;
		this.prototypesChanged = true;
		for (const [result, names] of this.namedReads) for (const name of names) this.inherited(name, result);
		this.namedReads.clear();
	}
	// Reads replay on escaped values once prototypes may have changed; a
	// dynamic key is named '*' (numeric) or '' (any name).
	namedRead(name, result) {
		if (this.prototypesChanged) { this.inherited(name, result); return; }
		let names = this.namedReads.get(result);
		if (!names) this.namedReads.set(result, names = new Set());
		names.add(name);
	}
	inherited(name, result) {
		if (name === '*' || name === '') this.dynamicGet(this.unknown, result, name === '*');
		else this.getProperty(this.unknown, name, result);
	}
	// A fresh literal has no hidden keys from aliases or spreads. Its values
	// have already flowed into their named fields while evaluating args().
	literalAssignKeys(args) {
		const names = new Set();
		for (const input of args.slice(1)) {
			const source = unwrap(input);
			if (!ts.isObjectLiteralExpression(source)) return;
			for (const property of source.properties) {
				if (!(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) ||
					!(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) return;
				const name = property.name.text;
				if (name === '__proto__' || numericName(name)) return;
				names.add(name);
			}
		}
		return names;
	}
	// An unknown computed setter could receive any of these values. Require
	// each base to have resolved already, without a replacement or mixin.
	namedAssignTarget(cls) {
		for (const owner of this.chain(cls)) {
			if (owner.decorated || owner.builtinBase || owner.dynamicMembers.length) return false;
			const base = owner.node.heritageClauses?.find(h => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
			if (base && (!ts.isIdentifier(base) || owner.parents.size !== 1 ||
				this.symbolOf(base)?.valueDeclaration !== [...owner.parents][0].node)) return false;
		}
		return true;
	}
	// Object.assign copies own enumerable properties of every source into
	// the target through ordinary [[Set]]: setters may run.
	objectAssign(node, ctx) {
		const args = this.args(node.arguments, ctx), target = args[0]?.spread ?? args[0] ?? this.externalNode;
		const names = !args[0]?.spread && this.literalAssignKeys(node.arguments);
		const sources = this.join(...args.slice(1).map(source => source.spread ?? source));
		if (args.slice(1).some(source => source.spread)) this.add(sources, this.EXTERNAL);
		this.watch(target, item => {
			if (item.kind === KIND.OBJECT) this.copyInto(item.node, sources);
			else if (item.kind === KIND.INSTANCE || item.kind === KIND.CONSTRUCTOR) {
				const cls = this.classInfo(item.node), statics = item.kind === KIND.CONSTRUCTOR;
				if (names && this.namedAssignTarget(cls)) {
					const receiver = this.constant(item);
					for (const name of names) this.setProperty(receiver, name, this.field(name), node, ctx);
					return;
				}
				this.allMembers(cls, statics, undefined, this.join(this.allFields, this.unknown), ctx);
				if (!statics) this.makeOwnAll(cls, true);
				this.watch(sources, source => { if (source.kind === KIND.OBJECT) this.flow(this.objectState(source.node).dynamic, this.dynamicFields); else if (source.kind !== KIND.PRIMITIVE) this.add(this.unknown, source); });
			} else if (item.kind !== KIND.PRIMITIVE) this.escape(sources);
		});
		this.recordCall(ctx, node, undefined);
		return target;
	}
	functionMethod(method, value, args, result, site, ctx) {
		const info = this.fnInfo(value.node), thisArgument = args[0]?.spread ?? args[0];
		if (thisArgument && !ts.isArrowFunction(info.node)) this.flow(thisArgument, this.thisOf(info));
		if (args.some(argument => argument.spread)) for (const param of info.params) this.flow(this.unknown, param);
		if (method === 'call') this.callFunction(info, args.slice(1), undefined, result, site, ctx);
		else if (method === 'apply') this.callFunction(info, [{ spread: args[1]?.spread ?? args[1] ?? this.externalNode }], undefined, result, site, ctx);
		else {
			// A bound function keeps its target; later calls pass arguments
			// that the analysis cannot position, so they arrive as unknown.
			this.reach(info);
			this.recordCall(ctx, undefined, info.node);
			for (const argument of args.slice(1)) this.escape(argument.spread ?? argument);
			for (const param of info.params) this.flow(this.unknown, param);
			this.add(result, value);
		}
	}
	construct(node, ctx) {
		const result = this.node(), callee = this.expression(node.expression, ctx), args = this.args(node.arguments ?? [], ctx);
		this.watch(callee, value => {
			if (value.kind === KIND.CONSTRUCTOR) {
				const cls = this.classInfo(value.node);
				this.instantiate(cls, args, result, ctx);
				// The class summary includes field initializers, its constructor and
				// inherited initialization; a constructor-only edge misses effects.
				this.recordCall(ctx, undefined, cls.node);
				this.recordCall(ctx, node, cls.constructor ?? cls.node);
			} else if (value.kind === KIND.FUNCTION) {
				const info = this.fnInfo(value.node);
				const object = this.objectValue(node);
				this.callFunction(info, args, this.constant(object), undefined, node, ctx);
				this.add(result, object); this.flow(info.ret, result);
			} else this.unknownCall(args, undefined, result, node, ctx);
		});
		return result;
	}
	jsx(node, ctx) {
		const elements = ts.isJsxElement(node) ? [node.openingElement] : ts.isJsxSelfClosingElement(node) ? [node] : [];
		for (const opening of elements) {
			const props = this.constant(this.objectValue(opening)), state = this.objectState(opening);
			for (const attribute of opening.attributes.properties) {
				const value = ts.isJsxSpreadAttribute(attribute) ? this.expression(attribute.expression, ctx)
					: !attribute.initializer ? this.primitiveNode
						: ts.isJsxExpression(attribute.initializer) ? (attribute.initializer.expression ? this.expression(attribute.initializer.expression, ctx) : this.primitiveNode)
							: ts.isStringLiteral(attribute.initializer) ? this.primitiveNode : this.expression(attribute.initializer, ctx);
				// Widgets and compile-time components receive every attribute.
				this.escape(value);
				if (ts.isJsxSpreadAttribute(attribute)) this.copyInto(opening, value);
				else if (ts.isIdentifier(attribute.name)) { this.objectName(state, attribute.name.text); this.flow(value, this.field(attribute.name.text)); }
			}
			const tag = opening.tagName;
			if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text) || ts.isPropertyAccessExpression(tag)) {
				const component = this.expression(tag, ctx);
				this.watch(component, value => {
					if (value.kind === KIND.FUNCTION) this.callFunction(this.fnInfo(value.node), [props], undefined, this.node(), opening, ctx);
				});
			}
		}
		const children = ts.isJsxElement(node) || ts.isJsxFragment(node) ? node.children : [];
		for (const child of children) {
			if (ts.isJsxText(child)) continue;
			this.escape(this.expression(child, ctx));
		}
		return this.externalNode;
	}
	// Roots and results.
	run() {
		for (const source of this.graph.files) {
			const ctx = { owner: source, fn: undefined, this: this.primitiveNode };
			this.owner(source);
			for (const statement of source.statements) {
				if (ts.isClassDeclaration(statement)) {
					// Effect-free definitions run only once something references them.
					if (!hasModifier(statement, ts.SyntaxKind.DeclareKeyword) && this.definitionHasEffects(statement)) this.defineClass(statement, ctx);
					continue;
				}
				this.statement(statement, ctx);
			}
		}
		this.solve();
		return this.results();
	}
	definitionHasEffects(node) {
		const cls = this.classInfo(node);
		if (cls.decorated) return true;
		const base = node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
		if (base && !this.pureExpression(base)) return true;
		for (const member of node.members) {
			if (ts.isClassStaticBlockDeclaration(member)) return true;
			if (member.name && ts.isComputedPropertyName(member.name) && !this.pureExpression(member.name.expression)) return true;
			if (isStatic(member) && ts.isPropertyDeclaration(member) && member.initializer && !this.pureExpression(member.initializer)) return true;
		}
		return false;
	}
	initializedClassRead(node) {
		let declaration = this.symbolOf(node)?.valueDeclaration;
		// SourceGraph rejects import cycles and evaluates dependencies first.
		if (!declaration || declaration.getSourceFile() !== node.getSourceFile()) return true;
		while (ts.isBindingElement(declaration)) declaration = declaration.parent.parent;
		const owner = ts.findAncestor(node, ts.isClassLike);
		if (declaration === owner) {
			// The inner class name exists for field initializers, but not for keys or extends.
			const member = ts.findAncestor(node, item => item.parent === owner);
			return ts.isPropertyDeclaration(member) && !!member.initializer && member.initializer.pos <= node.pos;
		}
		let scope = declaration.parent;
		if (ts.isVariableDeclaration(declaration)) {
			if (!ts.isVariableDeclarationList(scope) || !(scope.flags & ts.NodeFlags.BlockScoped)) return true;
			if (!ts.isVariableStatement(scope.parent)) return false;
			scope = scope.parent.parent;
		} else if (!ts.isClassDeclaration(declaration)) return true;
		if ((!ts.isBlock(scope) && !ts.isSourceFile(scope)) || declaration.end > node.pos) return false;
		// A hoisted function can be entered before a textually earlier declaration.
		// Start at the class because a computed method key runs at definition.
		for (let current = owner; current; current = current.parent) {
			if (current === scope) return true;
			if (ts.isFunctionDeclaration(current)) return false;
		}
		return false;
	}
	pureExpression(node) {
		// A non-null assertion is an observable check, even when
		// neither the initialized property nor the class has any reader.
		node = unwrap(node, true);
		if (!node || this.isConstant(node)) return true;
		if (ts.isLiteralExpression(node) || ts.isNoSubstitutionTemplateLiteral(node) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword, ts.SyntaxKind.ThisKeyword].includes(node.kind)) return true;
		if (ts.isIdentifier(node)) return this.initializedClassRead(node);
		if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return true;
		if (ts.isPrefixUnaryExpression(node)) return [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.ExclamationToken, ts.SyntaxKind.TildeToken].includes(node.operator) && ts.isLiteralExpression(unwrap(node.operand, true));
		if (ts.isArrayLiteralExpression(node)) return node.elements.every(element => !ts.isSpreadElement(element) && this.pureExpression(element));
		if (ts.isObjectLiteralExpression(node)) return node.properties.every(property =>
			(ts.isPropertyAssignment(property) && (!ts.isComputedPropertyName(property.name) || this.pureExpression(property.name.expression)) && this.pureExpression(property.initializer)) ||
			ts.isShorthandPropertyAssignment(property) && !property.objectAssignmentInitializer && this.initializedClassRead(property.name) ||
			((ts.isMethodDeclaration(property) || ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property)) && !ts.isComputedPropertyName(property.name)));
		if (ts.isPropertyAccessExpression(node)) {
			const symbol = this.checker.getSymbolAtLocation(node);
			if (symbol && symbol.flags & ts.SymbolFlags.EnumMember) return true;
			return ts.isIdentifier(node.expression) && node.expression.text === 'Symbol' && this.globalSymbol(node.expression);
		}
		if (ts.isTypeOfExpression(node)) return this.pureExpression(node.expression);
		return false;
	}
	globalSymbol(node) {
		const symbol = this.checker.getSymbolAtLocation(node);
		return !symbol?.declarations?.length || symbol.declarations.every(item => item.getSourceFile().isDeclarationFile);
	}
	results() {
		const unusedMembers = new Set(), definedClasses = new Set(), instantiated = new Set();
		// for-in visits even nonenumerable names before walking up the prototype
		// chain. Keep masks on derived classes without treating enumeration as
		// a method call or getter read. Parent links are complete after solving.
		for (const source of this.enumerations) for (const value of source.values) {
			if (value.kind !== KIND.INSTANCE && value.kind !== KIND.CONSTRUCTOR) continue;
			for (const cls of this.chain(this.classInfo(value.node))) {
				if (value.kind === KIND.CONSTRUCTOR) cls.enumeratedStatic = true;
				else cls.enumeratedInstance = true;
			}
		}
		for (const cls of this.classes.values()) {
			if (cls.defined) definedClasses.add(cls.node);
			if ([...cls.instThis.values].some(value => value.kind === KIND.INSTANCE)) instantiated.add(cls.node);
		}
		if (this.prune) for (const cls of this.classes.values()) {
			if (!cls.defined || cls.decorated) continue;
			for (const member of cls.node.members) if (this.deadMember(cls, member, instantiated)) unusedMembers.add(member);
		}
		this.preserveFieldOrder(unusedMembers);
		const sources = new Set(this.graph.files);
		const topClasses = new Set();
		for (const source of sources) for (const statement of source.statements)
			if (ts.isClassDeclaration(statement) && !hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) topClasses.add(statement);
		const unusedClasses = new Set();
		let unusedValues = new Set();
		if (this.prune) {
			// Classes the analysis never defined: the compiler still emits code
			// that names some of them (code that never runs), so keep a class
			// with every member removed when compiled code references it.
			const undefinedClasses = new Set();
			const collect = node => { if (ts.isClassLike(node) && !this.classes.get(node)?.defined) undefinedClasses.add(node); ts.forEachChild(node, collect); };
			for (const source of sources) collect(source);
			for (const node of undefinedClasses) if (!node.members.some(member => ts.isClassStaticBlockDeclaration(member)) && !this.classInfo(node).decorated)
				for (const member of node.members) if (!ts.isClassStaticBlockDeclaration(member) && !(isStatic(member) && ts.isPropertyDeclaration(member) && member.initializer && !this.pureExpression(member.initializer))) unusedMembers.add(member);
			// Compiled code addresses private names by member position: keep
			// every private member that code which is still emitted names.
			let referenced;
			for (;;) {
				const closure = this.compiledClasses(topClasses, unusedMembers, definedClasses);
				referenced = closure.referenced;
				unusedValues = closure.unusedValues;
				const retained = [...closure.privates].flatMap(name => this.checker.getSymbolAtLocation(name)?.declarations ?? []).filter(member => unusedMembers.has(member));
				if (!retained.length) break;
				for (const member of retained) unusedMembers.delete(member);
			}
			for (const node of topClasses) if (!definedClasses.has(node) && !referenced.has(node)) unusedClasses.add(node);
		}
		return this.report({ unusedValues, unusedMembers, unusedClasses, definedClasses, instantiated });
	}
	// Resolve each connected hierarchy once, after the solver has populated all
	// parent edges. A class in the middle can observe effects from either side.
	literalHierarchy(cls) {
		if (this.literalLayouts.has(cls)) return this.literalLayouts.get(cls);
		const family = new Set([cls]);
		const layouts = new Map();
		let roots = 0;
		for (const owner of family) {
			for (const parent of owner.parents) family.add(parent);
			for (const child of owner.children) family.add(child);
			const fields = this.literalLayout(owner);
			if (fields) layouts.set(owner, fields);
			if (!owner.parents.size) roots++;
		}
		// Each derived class has exactly one verified parent. A cycle or a
		// missing, aliased or untracked base invalidates the whole proof.
		const closed = roots === 1 && layouts.size === family.size;
		const separated = new Set();
		for (const owner of family) this.literalLayouts.set(owner, closed ? { ...layouts.get(owner), separated } : undefined);
		return this.literalLayouts.get(cls);
	}
	literalLayout(owner) {
		if (!ts.isClassDeclaration(owner.node) || !ts.isSourceFile(owner.node.parent) ||
			owner.decorated || owner.builtinBase || owner.ownEscaped || owner.enumeratedStatic || owner.enumeratedInstance) return;
		const base = owner.node.heritageClauses?.find(h => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
		if (base || owner.parents.size) {
			if (!base || !ts.isIdentifier(base) || owner.parents.size !== 1 ||
				this.symbolOf(base)?.valueDeclaration !== [...owner.parents][0].node) return;
		}
		const fields = { instance: [], statics: [] };
		for (const item of owner.node.members) {
			if (ts.isSemicolonClassElement(item)) continue;
			if (!item.name || !ts.isIdentifier(item.name)) return;
			if (ts.isMethodDeclaration(item)) continue;
			// Exclude constructors, blocks, computed keys, accessors,
			// declarations without storage and even seemingly pure reads.
			if (!ts.isPropertyDeclaration(item) || isAutoAccessor(item) || !item.initializer ||
				hasModifier(item, ts.SyntaxKind.DeclareKeyword) || hasModifier(item, ts.SyntaxKind.AbstractKeyword)) return;
			const value = item.initializer;
			if (!ts.isNumericLiteral(value) && !ts.isStringLiteralLike(value) &&
				![ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind)) return;
			(isStatic(item) ? fields.statics : fields.instance).push(item);
		}
		return fields;
	}
	// Follow every branch to its first replacement. An intermediate class
	// with no override may still be instantiated or read as a constructor.
	shadowedField(cls, member) {
		if (this.directFieldReads.has(member) || this.prototypesChanged || !cls.children.size ||
			!ts.isIdentifier(member.name) || ['name', 'prototype', '__proto__'].includes(member.name.text)) return false;
		const base = this.literalHierarchy(cls);
		if (!base) return false;
		const statics = isStatic(member), queue = [cls];
		let consecutive = base.instance.at(-1) === member;
		for (const owner of queue) {
			if (!owner.children.size || !statics &&
				[...owner.instThis.values].some(v => v.kind !== KIND.INSTANCE || v.node === owner.node)) return false;
			for (const child of owner.children) {
				const derived = this.literalLayouts.get(child);
				const fields = statics ? derived.statics : derived.instance;
				const index = fields.findIndex(field => field.name.text === member.name.text);
				if (index < 0) queue.push(child);
				if (index !== 0) consecutive = false;
			}
		}
		if (!statics && !consecutive) base.separated.add(member);
		return true;
	}
	// Instance keys are inserted on their first definition, even when the
	// last definition supplies their values. Check all proposed removals
	// together, since two fields can move as a group. One conflicting
	// branch cancels the extra removals throughout this closed hierarchy.
	preserveFieldOrder(unused) {
		for (const [owner, layout] of this.literalLayouts) {
			if (!layout?.separated.size ||
				![...owner.instThis.values].some(v => v.kind === KIND.INSTANCE && v.node === owner.node)) continue;
			const fields = [...this.chain(owner)].reverse().flatMap(cls => this.literalLayouts.get(cls).instance);
			const keys = new Set(fields.filter(field => !unused.has(field)).map(field => field.name.text));
			const order = [...new Set(fields.map(field => field.name.text))].filter(key => keys.has(key));
			if ([...keys].some((key, index) => key !== order[index])) {
				for (const field of layout.separated) unused.delete(field);
				layout.separated.clear();
			}
		}
	}
	deadMember(cls, member, instantiated) {
		if (ts.isClassStaticBlockDeclaration(member) || ts.isSemicolonClassElement(member) || ts.isIndexSignatureDeclaration(member)) return false;
		if (hasModifier(member, ts.SyntaxKind.DeclareKeyword) || hasModifier(member, ts.SyntaxKind.AbstractKeyword)) return false;
		const modes = this.live.get(member) ?? new Set(), any = modes.has('any') || modes.has('has');
		const constructed = instantiated.has(cls.node);
		if (ts.isConstructorDeclaration(member)) return !constructed;
		// Computed keys execute at class definition, even if no instance is
		// constructed and nobody subsequently reads this method or field.
		if (member.name && ts.isComputedPropertyName(member.name) && !this.pureExpression(member.name.expression)) return false;
		// Without instances, no instance member or initializer can run.
		if (!isStatic(member) && !constructed) return true;
		if ((isStatic(member) ? cls.enumeratedStatic : cls.enumeratedInstance) && (cls.parents.size || cls.builtinBase) &&
			!ts.isPrivateIdentifier(member.name) && (!ts.isPropertyDeclaration(member) || isAutoAccessor(member))) return false;
		if (ts.isMethodDeclaration(member)) return !member.body ? false : !any && !modes.has('get');
		if (ts.isGetAccessorDeclaration(member)) return !any && !modes.has('get');
		if (ts.isSetAccessorDeclaration(member)) return !any && !modes.has('set');
		if (!ts.isPropertyDeclaration(member)) return false;
		if (isAutoAccessor(member)) return !any && !modes.has('get') && !modes.has('set') && (!member.initializer || this.pureExpression(member.initializer));
		// Protocols can observe e.g. iterator.value, but only after the
		// complete construction of an unescaped, literal-only hierarchy.
		if (modes.has('implicit')) return !any && !modes.has('set') && this.shadowedField(cls, member);
		// Fields: unread, unenumerable and without initializer effects. A
		// removed field must not uncover an inherited accessor either.
		if (any || (modes.has('get') && (modes.has('set') || !this.shadowedField(cls, member)))) return false;
		if (member.initializer && !this.pureExpression(member.initializer)) return false;
		// Any other store would add the field again, as an ordinary property.
		if (modes.has('late')) return false;
		const name = this.memberName(member.name);
		if (name === undefined || IMPLICIT_MEMBER_NAMES.has(name)) return false;
		const statics = isStatic(member);
		for (const current of this.chain(cls)) {
			const entry = (statics ? current.statics : current.instance).get(name);
			if (entry && (entry.getters.length || entry.setters.length || entry.auto.length)) return false;
		}
		if (statics) return ![...this.unknown.values].some(value => value.kind === KIND.CONSTRUCTOR && this.chain(this.classInfo(value.node)).has(cls));
		if (ts.isPrivateIdentifier(member.name)) return true;
		return ![...cls.instThis.values].some(value => value.kind === KIND.INSTANCE && this.unknown.values.has(value));
	}
	// Syntactic closure of what the compiler emits: startup statements, then
	// every function declaration and class those reference, excluding
	// removed members. A class it names must stay declared.
	compiledClasses(topClasses, unusedMembers, definedClasses) {
		const referenced = new Set(), functions = new Set(), privates = new Set();
		const unusedValues = new Set(this.inertValues), pending = [];
		// Keep the root set shared. A class seen only inside a discarded closure
		// must not bring its constructor, captured cells or data back to life.
		const retain = declaration => {
			if (unusedValues.delete(declaration)) pending.push(declaration.initializer);
		};
		const visit = node => {
			if (!node || unusedMembers.has(node) || this.inertValues.has(node) || this.graph.namespaces.has(node)) return;
			if (this.selectedBranches.has(node)) return visit(this.selectedBranches.get(node));
			if (this.constantReads.has(node)) return;
			if (ts.isPrivateIdentifier(node) && !(ts.isClassElement(node.parent) && node.parent.name === node)) privates.add(node);
			// TypeScript classifies the evaluated base in "extends makeBase()"
			// as a type node. Only its type arguments are erased.
			if (ts.isExpressionWithTypeArguments(node)) return visit(node.expression);
			if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
				ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isFunctionDeclaration(node) || (ts.isClassDeclaration(node) && topClasses.has(node))) return;
			if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
				const declaration = this.graph.functionDeclaration(node);
				if (declaration && this.graph.functions.has(declaration) && !functions.has(declaration)) {
					functions.add(declaration);
					for (const parameter of declaration.parameters) pending.push(parameter);
					pending.push(declaration.body);
				}
				if (ts.isIdentifier(node)) {
					const symbol = this.symbolOf(node);
					for (const item of symbol?.declarations ?? []) {
						if (topClasses.has(item)) keep(item);
						else if (ts.isVariableDeclaration(item)) retain(item);
						else if (ts.isSourceFile(item) &&
							!(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && this.symbolOf(node.parent.name))) {
							// A namespace used as a value can expose any re-export.
							for (const value of unusedValues) retain(value);
						}
					}
				}
			}
			ts.forEachChild(node, visit);
		};
		const keep = node => {
			if (referenced.has(node)) return;
			referenced.add(node);
			ts.forEachChild(node, child => { pending.push(child); });
		};
		for (const node of topClasses) if (definedClasses.has(node)) keep(node);
		for (const source of this.graph.files) for (const statement of source.statements) visit(statement);
		while (pending.length) visit(pending.pop());
		return { referenced, privates, unusedValues };
	}
	report({ unusedValues, unusedMembers, unusedClasses, definedClasses, instantiated }) {
		const flow = this;
		const describe = node => {
			const result = { instances: new Set(), constructors: new Set(), functions: new Set(), kinds: new Set(),
				unknown: false, observed: !!node?.values.size, proofComplete: false };
			// This is a reachability summary, not authorization to erase runtime guards.
			// S1a must prove all alternatives, including undefined and boundary values.
			for (const value of node?.values ?? []) {
				result.kinds.add(value.kind);
				if (value.kind === KIND.INSTANCE) result.instances.add(value.node);
				else if (value.kind === KIND.CONSTRUCTOR) result.constructors.add(value.node);
				else if (value.kind === KIND.FUNCTION) result.functions.add(value.node);
				else if (value.kind === KIND.EXTERNAL) result.unknown = true;
			}
			return result;
		};
		const reachable = new Set([...this.functions.values()].filter(info => info.reached).map(info => info.node));
		const callGraph = new Map([...this.owners.values()].map(record => [record.node, new Set(record.calls)]));
		const summaries = new Map();
		const effects = node => {
			if (summaries.has(node)) return summaries.get(node);
			const own = this.owners.get(node)?.effects;
			const summary = { reads: new Set(), writes: new Set(), dynamic: false, allocates: new Set(), unknownCalls: false, awaits: false, yields: false, throws: false };
			summaries.set(node, summary);
			const pending = [node], seen = new Set();
			while (pending.length) {
				const current = pending.pop();
				if (seen.has(current)) continue;
				seen.add(current);
				const item = this.owners.get(current)?.effects;
				if (item) {
					for (const name of item.reads) summary.reads.add(name);
					for (const name of item.writes) summary.writes.add(name);
					for (const cls of item.allocates) summary.allocates.add(cls);
					summary.dynamic ||= item.dynamic; summary.unknownCalls ||= item.unknownCalls; summary.throws ||= item.throws;
					if (current === node) { summary.awaits = item.awaits; summary.yields = item.yields; }
				}
				for (const callee of callGraph.get(current) ?? []) pending.push(callee);
			}
			summary.direct = own ? { ...own, reads: new Set(own.reads), writes: new Set(own.writes), allocates: new Set(own.allocates) } : undefined;
			return summary;
		};
		return {
			unusedValues, unusedMembers, unusedClasses, definedClasses, instantiated, reachable, callGraph,
			selectedBranches: this.selectedBranches,
			liveMembers: new Map([...this.live].map(([member, modes]) => [member, new Set(modes)])),
			classesAt(node) { const site = flow.sites.get(node); return site ? describe(site) : undefined; },
			callTargets(node) { const record = flow.callSites.get(node); return record ? { functions: new Set(record.functions), unknown: record.unknown } : undefined; },
			effects,
			stats: { functions: reachable.size, classes: definedClasses.size, instantiated: instantiated.size, unusedClasses: unusedClasses.size, unusedMembers: unusedMembers.size },
		};
	}
}
