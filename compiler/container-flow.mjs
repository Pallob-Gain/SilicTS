// SilicTS whole-program container flow. Project license not selected.
import ts from 'typescript';
import { compiledNode } from './reachability.mjs';
import { callbackMethods } from './array-callbacks.mjs';
import { isProjectedCatchBinding } from './exception-types.mjs';

const K = ts.SyntaxKind;
const scalarFlags = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike |
	ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never;
const equality = new Set([K.EqualsEqualsToken, K.ExclamationEqualsToken,
	K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken]);
const logical = new Set([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
const logicalAssignment = new Set([K.AmpersandAmpersandEqualsToken, K.BarBarEqualsToken, K.QuestionQuestionEqualsToken]);
const searches = new Set(['indexOf', 'lastIndexOf', 'includes']);
const cursors = new Set(['keys', 'values', 'entries']);
const mapMethods = new Set(['get', 'set', 'has', 'delete', 'clear', 'forEach']);
const setMethods = new Set(['add', 'has', 'delete', 'clear', 'forEach']);
// Facts that a site collects: producers first, then uses.
const lists = ['literals', 'results', 'records', 'instances', 'stores', 'typed', 'loops', 'reads', 'pushes', 'pops',
	'calls', 'cursors', 'copies', 'updates', 'accesses', 'patterns', 'shrinks', 'slices', 'classObjects'];
// Their own parent decides what these do with the expression inside.
const passive = new Set([K.PropertyAssignment, K.ShorthandPropertyAssignment, K.SpreadAssignment, K.SpreadElement, K.Parameter,
	K.BindingElement, K.PropertyDeclaration, K.ExpressionWithTypeArguments, K.LabeledStatement, K.ExpressionStatement,
	K.IfStatement, K.WhileStatement, K.DoStatement, K.ForStatement, K.ConditionalExpression, K.VoidExpression, K.TypeOfExpression,
	K.AwaitExpression, K.ExportAssignment, K.ExportSpecifier]);

const wrapper = node => ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node) || ts.isAsExpression(node) ||
	ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node);
function unwrap(node) {
	while (wrapper(node)) node = node.expression;
	return node;
}
function outermost(node) {
	while (wrapper(node.parent)) node = node.parent;
	return node;
}
const isStatic = node => !!node.modifiers?.some(m => m.kind === K.StaticKeyword);
const decorated = node => !!node.modifiers?.some(ts.isDecorator);
const literalName = name => ts.isIdentifier(name) || ts.isPrivateIdentifier(name) ||
	ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined;
/** The slots of an object pattern that a literal name selects, with their keys. */
export const patternSlots = pattern => (pattern.elements ?? pattern.properties).flatMap(slot => {
	const key = slot.dotDotDotToken || ts.isSpreadAssignment(slot) ? undefined : literalName(slot.propertyName ?? slot.name);
	return key === undefined ? [] : [[slot, key]];
});

/** Whether a child of a site is a value inside of a record or list, not the parameter or result of a function. */
const isHeld = key => key.startsWith('.') || key === '[]';

/**
 * One Site stands for every value that some set of expressions can hold.
 * Each assignment, argument, result and field store joins two sites, so a
 * site also holds everything that a value of it can be stored to or read
 * from. The analysis ignores order, contexts and the instances of a class.
 * The slots of a tuple are members, with their numbers as names.
 * A promise shares the site of the value that it delivers. An await,
 * a handler and the methods in promiseMethod hand it on. Every other use of the
 * promise itself opens both.
 *
 * `open`: code outside this analysis can hold the value or supply another
 * one. Everything reachable from it is open too.
 * `general`: some use needs an ordinary Array or a property table.
 * `stored`: a Map or a Set can hold the value, so a list is an ordinary one.
 * `keyed`: the program computes a key of the value, so all its members are one.
 * `late`: a read can find undefined although no type says so.
 * `visible`: something lists the keys of the value or tests for one, so their
 * order and a missing key count. Nothing can change the value that way.
 * `isMixed`: a function, a class or a collection of its own is among the
 * values. No other list of producers names one. `hasOthers` leaves out the
 * functions, which a test of the type tells from an object. `isBuiltin` leaves
 * out the tuples. `isForeign`: the runtime makes one of the functions.
 * `classObjects`, `hasTuple`: an ordinary read finds members in these as well.
 */
class Site {
	find() {
		let root = this;
		while (root.link) root = root.link;
		for (let site = this; site !== root;) {
			const next = site.link;
			site.link = root;
			site = next;
		}
		return root;
	}
	add(list, item) { ((this.find())[list] ??= []).push(item); }
	child(key) {
		const site = this.find();
		if (site.keyed && key[0] === '.') key = '.*';
		site.children ??= new Map();
		let child = site.children.get(key);
		if (!child) {
			site.children.set(key, child = new Site());
			child.open = site.open;
			if (site.listed && isHeld(key)) child.setVisible(true);
		}
		return child;
	}
	get element() { return this.child('[]'); }
	get result() { return this.child('()'); }
	/** The records that a function can get as its own this. */
	get receiver() { return this.child('(this'); }
	argument(index) { return this.child(`(${index}`); }
	member(name) { return this.child(`.${name}`); }
	/** The program computes a key, which can name each member. So all members are one place, and it can lack a value. */
	setKeyed() {
		const site = this.find();
		if (!site.keyed) for (const pair of site.mergeMembers()) join(...pair);
		const item = this.member('*');
		item.setLate();
		return item;
	}
	/** The members that have to join the common one. It must stay the same, because a record can be its own member. */
	mergeMembers() {
		const own = [...this.children ?? []].filter(([key]) => key[0] === '.' && key !== '.*');
		for (const [key] of own) this.children.delete(key);
		this.keyed = true;
		const item = this.member('*');
		return own.map(([, child]) => [item, child]);
	}
	setGeneral() { this.find().general = true; }
	setLate() { this.find().late = true; }
	/** `isDeep`: also for every value inside of this one. */
	setVisible(isDeep = false) {
		const pending = [this];
		for (const item of pending) {
			const site = item.find();
			site.visible = site.general = true;
			if (!isDeep || site.listed) continue;
			site.listed = true;
			for (const [key, child] of site.children ?? []) if (isHeld(key)) pending.push(child);
		}
	}
	/** The keys or the values of a Map. A Set only has keys. */
	collected(name) {
		const child = this.child(`<${name}`);
		child.find().stored = true;
		return child;
	}
	setOpen() {
		const pending = [this];
		for (const item of pending) {
			const site = item.find();
			if (site.open && site.spread) continue;
			site.open = site.spread = true;
			pending.push(...site.children?.values() ?? []);
		}
	}
}

function join(first, second) {
	const pending = [[first, second]];
	for (const [left, right] of pending) {
		let a = left.find(), b = right.find();
		if (a === b) continue;
		if ((a.children?.size ?? 0) < (b.children?.size ?? 0)) [a, b] = [b, a];
		const open = a.open || b.open, listed = a.listed || b.listed, keyed = !!a.keyed !== !!b.keyed;
		b.link = a;
		a.general ||= b.general;
		a.stored ||= b.stored;
		a.late ||= b.late;
		a.visible ||= b.visible;
		a.isMixed ||= b.isMixed;
		a.hasOthers ||= b.hasOthers;
		a.isBuiltin ||= b.isBuiltin;
		a.isForeign ||= b.isForeign;
		a.hasTuple ||= b.hasTuple;
		for (const name of lists) if (b[name]) a[name] = a[name] ? a[name].concat(b[name]) : b[name];
		for (const [key, child] of b.children ?? []) {
			const own = (a.children ??= new Map()).get(key);
			if (own) pending.push([own, child]);
			else a.children.set(key, child);
		}
		b.children = undefined;
		if (keyed) pending.push(...a.mergeMembers());
		if (open) {
			a.spread = false;
			a.setOpen();
		}
		if (listed) {
			a.listed = false;
			a.setVisible(true);
		}
	}
}

/**
 * Join every place that can hold the same array, record or function across
 * the whole program. The result is undefined if some reachable code cannot
 * be followed. Types only decide which values are scalars and which member
 * names belong to application code. An assertion never adds a fact.
 */
export function containerFlow(compiler) {
	const { checker, graph } = compiler;
	const values = new Map(), names = new Map(), functions = new Map(), classes = new Map(), roots = new Set(), calls = [], pairs = new Set();
	let failed = false;

	const typeOf = node => checker.getTypeAtLocation(node);
	const scalarType = type => type.isUnion() ? type.types.every(scalarType) :
		!!(type.flags & scalarFlags) || !!compiler.primitiveLanguage.typeKind(type);
	const isEmpty = type => type.isUnion() ? type.types.some(isEmpty) : !!(type.flags & ts.TypeFlags.Object) && !checker.getPropertiesOfType(type).length &&
		!type.getCallSignatures().length && !type.getConstructSignatures().length && !checker.getIndexInfosOfType(type).length;
	// Any other key, such as a name or Symbol.iterator, can select a method.
	const indexType = type => type.isUnion() ? type.types.every(indexType) :
		!!(type.flags & ts.TypeFlags.NumberLike) || !!compiler.primitiveLanguage.typeKind(type);
	const nameType = type => type.isUnion() ? type.types.every(nameType) : !!(type.flags & ts.TypeFlags.StringLike) || indexType(type);
	const arrayType = type => {
		type = checker.getNonNullableType(type);
		return checker.isArrayType(type) ? type : undefined;
	};
	const isTuple = type => checker.isTupleType(checker.getNonNullableType(type));
	const external = decl => decl.getSourceFile().isDeclarationFile;
	const collection = node => {
		const type = checker.getNonNullableType(typeOf(node)), is = name => compiler.builtins.isType(type, name);
		return is('Map') || is('ReadonlyMap') ? 'map' : is('Set') || is('ReadonlySet') ? 'set' : undefined;
	};
	/** The name of the method that a call runs on a Map or a Set, if it is one of these. */
	function collectionMethod(call) {
		const access = ts.isCallExpression(call) && unwrap(call.expression);
		if (!access || !ts.isPropertyAccessExpression(access)) return;
		const kind = collection(access.expression);
		return kind && (kind === 'map' ? mapMethods : setMethods).has(access.name.text) ? access.name.text : undefined;
	}
	function fresh() {
		const site = new Site();
		roots.add(site);
		return site;
	}
	/** Tables and tuples. The last loop opens each one that can also be a list. */
	const tables = [];
	function mixed({ isFunction = false, isSlotted = false } = {}) {
		const site = fresh();
		site.isMixed = true;
		site.hasOthers = !isFunction;
		site.isBuiltin = !isSlotted;
		site.hasTuple = isSlotted;
		// A tuple is an ordinary array, also if the program names none of its slots.
		if (isSlotted) tables.push(site);
		return site;
	}
	/** Whether a literal lists the slots of a tuple one by one. */
	const isSlots = node => isTuple(typeOf(node)) && node.elements.every(item => !ts.isSpreadElement(item) && !ts.isOmittedExpression(item));
	/** One slot of a tuple. */
	function slot(site, index) {
		tables.push(site);
		return site.member(index);
	}
	/** The common member of a table, for a key that the source does not show. */
	function keyed(site) {
		tables.push(site);
		return site.setKeyed();
	}
	function keyedMember(node) {
		if (moduleName(node.expression)) return;
		const type = checker.getNonNullableType(typeOf(node.expression)), key = ts.isPropertyAccessExpression(node) ? node.name : unwrap(node.argumentExpression);
		const isTable = ts.isPropertyAccessExpression(node) || ts.isStringLiteralLike(key) ? type.getStringIndexType() && !checker.getPropertyOfType(type, key.text) :
			!arrayType(type) && nameType(typeOf(key));
		const site = isTable && value(node.expression);
		return site ? keyed(site) : undefined;
	}
	/** The slot that an access with a constant index names. */
	function tupleSlot(node) {
		const key = ts.isElementAccessExpression(node) && unwrap(node.argumentExpression), type = key && ts.isNumericLiteral(key) && typeOf(node.expression);
		return type && isTuple(type) && checker.getPropertyOfType(checker.getNonNullableType(type), key.text) ? slot(value(node.expression), key.text) : undefined;
	}
	function opened() {
		const site = fresh();
		site.setOpen();
		return site;
	}
	const open = node => { value(node)?.setOpen(); };
	const general = node => { value(node)?.setGeneral(); };

	function functionSite(decl) {
		let site = functions.get(decl);
		if (!site) functions.set(decl, site = mixed({ isFunction: true }));
		return site;
	}
	const implementation = symbol => symbol.declarations.find(d => ts.isFunctionLike(d) && d.body);
	/** The constructor function object. Its prototype child is the instance. */
	function classSite(decl) {
		let site = classes.get(decl);
		if (site) return site;
		classes.set(decl, site = mixed());
		site.add('classObjects', decl);
		const heritage = decl.heritageClauses?.find(c => c.token === K.ExtendsKeyword)?.types[0];
		if (heritage) {
			const base = baseClass(decl);
			if (base) {
				join(site.member('prototype'), classSite(base).member('prototype'));
				join(site.child('base'), classSite(base));
				if (!constructorOf(decl)) join(site.child('new'), classSite(base).child('new'));
			} else {
				open(heritage.expression);
				site.setOpen();
			}
		}
		return site;
	}
	function baseClass(decl) {
		const heritage = decl.heritageClauses?.find(c => c.token === K.ExtendsKeyword)?.types[0];
		if (!heritage || !ts.isIdentifier(heritage.expression) && !ts.isPropertyAccessExpression(heritage.expression)) return;
		const base = compiler.resolveSymbol(heritage.expression)?.valueDeclaration;
		if (base && ts.isClassDeclaration(base) && !external(base)) return base;
	}
	const constructorOf = decl => decl.members.find(m => ts.isConstructorDeclaration(m) && m.body);

	function nameSite(symbol) {
		const decl = symbol?.valueDeclaration;
		if (!decl || external(decl)) return opened();
		if (ts.isSourceFile(decl) || ts.isModuleDeclaration(decl)) {
			failed = true;
			return opened();
		}
		if (ts.isFunctionDeclaration(decl)) {
			const body = implementation(symbol);
			return body ? functionSite(body) : opened();
		}
		if (ts.isClassLike(decl)) return classSite(decl);
		let site = names.get(symbol);
		if (!site) {
			// A caught value comes from any throw, also from one of the runtime.
			const known = (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl)) &&
				symbol.declarations.length === 1 && !ts.isCatchClause(decl.parent) && !isProjectedCatchBinding(decl);
			names.set(symbol, site = known ? fresh() : opened());
			if (known) typed(site, decl.name);
		}
		return site;
	}
	function thisSite(node) {
		for (let at = node.parent; at; at = at.parent) {
			if (ts.isArrowFunction(at)) continue;
			if (ts.isClassLike(at)) return classSite(at).member('prototype');
			if (ts.isClassStaticBlockDeclaration(at)) return classSite(at.parent);
			if (ts.isPropertyDeclaration(at) && isStatic(at)) return classSite(at.parent);
			if (ts.isFunctionLike(at)) {
				if (ts.isClassLike(at.parent)) return isStatic(at) ? classSite(at.parent) : classSite(at.parent).member('prototype');
				if (ts.isObjectLiteralExpression(at.parent)) return value(at.parent);
				return ts.isFunctionExpression(at) || ts.isFunctionDeclaration(at) ? functionSite(at).receiver : opened();
			}
		}
		return opened();
	}
	// Record what the checker says about the elements at each place.
	function typed(site, node, type = typeOf(node)) {
		if (arrayType(type)) site.add('typed', node);
		return site;
	}

	const moduleName = node => graph.resolve(checker.getSymbolAtLocation(node))?.declarations?.some(ts.isSourceFile);
	/** The member that a property access names, or undefined outside the program. */
	function member(node, key) {
		const symbol = graph.resolve(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression)) ??
			checker.getPropertyOfType(checker.getNonNullableType(typeOf(node.expression)), key);
		const decls = symbol?.declarations;
		// A key of Record<'low' | 'high', T> has no declaration.
		if (!decls?.length) return symbol && checker.getNonNullableType(typeOf(node.expression)).objectFlags & ts.ObjectFlags.Mapped ? value(node.expression)?.member(key) : undefined;
		if (decls.some(external)) return;
		const decl = decls[0];
		if (ts.isClassLike(decl.parent) && isStatic(decl)) return classSite(decl.parent).member(key);
		if (moduleName(node.expression)) return nameSite(symbol);
		return value(node.expression)?.member(key);
	}

	/** The site of an expression, or undefined for a scalar type. */
	function value(input) {
		if (values.has(input)) return values.get(input);
		let site;
		if (!scalarType(typeOf(input))) {
			site = wrapper(input) ? value(input.expression) ?? opened() : evaluate(input);
			typed(site, input);
			// TypeScript joins a text and an E of `interface E {}` to E.
			if (!ts.isObjectLiteralExpression(input)) compiler.machine.report.hidesText ||= isEmpty(typeOf(input));
		}
		values.set(input, site);
		return site;
	}
	function evaluate(node) {
		if (ts.isIdentifier(node)) return nameSite(compiler.resolveSymbol(node));
		if (node.kind === K.ThisKeyword || node.kind === K.SuperKeyword) return thisSite(node);
		if (ts.isPropertyAccessExpression(node)) return member(node, node.name.text) ?? keyedMember(node) ?? opened();
		if (ts.isElementAccessExpression(node)) {
			if (arrayType(typeOf(node.expression))) return value(node.expression).element;
			const key = unwrap(node.argumentExpression);
			return tupleSlot(node) ?? (ts.isStringLiteralLike(key) && member(node, key.text) || keyedMember(node) || opened());
		}
		if (ts.isObjectLiteralExpression(node)) {
			const site = fresh();
			site.add('records', node);
			return site;
		}
		if (ts.isArrayLiteralExpression(node)) {
			if (!arrayType(typeOf(node))) return isSlots(node) ? mixed({ isSlotted: true }) : opened();
			const site = fresh();
			site.add('literals', node);
			return site;
		}
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return functionSite(node);
		if (ts.isClassExpression(node)) {
			const site = classSite(node);
			site.setOpen();
			return site;
		}
		if (ts.isNewExpression(node)) {
			if (isCollection(node)) return mixed();
			if (isPromise(node)) return fresh();
			const target = value(node.expression) ?? opened();
			const site = target.member('prototype');
			site.add('instances', node);
			return site;
		}
		if (ts.isCallExpression(node)) {
			const method = arrayMethod(node);
			if (method) return methodResult(node, method);
			if (promiseMethod(node)) return isTuple(delivered(node)) ? mixed({ isSlotted: true }) : fresh();
			const stored = collectionMethod(node);
			if (stored) {
				const source = value(unwrap(node.expression).expression);
				return stored === 'get' ? source.collected('value') : source;
			}
			if (node.expression.kind === K.SuperKeyword || node.expression.kind === K.ImportKeyword) return opened();
			return (value(node.expression) ?? opened()).result;
		}
		if (ts.isConditionalExpression(node)) return either(node.whenTrue, node.whenFalse);
		if (ts.isAwaitExpression(node)) return value(node.expression) ?? opened();
		if (ts.isBinaryExpression(node)) {
			const op = node.operatorToken.kind;
			if (logical.has(op) || logicalAssignment.has(op)) return either(node.left, node.right);
			if (op === K.EqualsToken || op === K.CommaToken) return value(node.right) ?? opened();
		}
		return opened();
	}
	function either(first, second) {
		const a = value(first), b = value(second);
		if (a && b) join(a, b);
		return a ?? b ?? opened();
	}
	function arrayMethod(call) {
		const access = unwrap(call.expression);
		if (!ts.isPropertyAccessExpression(access) || !arrayType(typeOf(access.expression))) return;
		return access.name.text;
	}
	/** Element flow of one array method. Unlisted methods open the receiver. */
	function methodResult(call, name) {
		const site = fresh(), source = value(unwrap(call.expression).expression);
		if (name === 'map') {
			site.add('results', call);
			const mapped = value(call.arguments[0])?.result;
			if (mapped) join(site.element, mapped);
		} else if (name === 'filter') {
			site.add('results', call);
			join(site.element, source.element);
		} else if (name === 'slice' || name === 'splice') {
			site.setGeneral();
			site.add('slices', call);
			join(site.element, source.element);
		} else if (['sort', 'reverse', 'fill'].includes(name)) return source;
		else if (['pop', 'shift', 'at', 'find'].includes(name)) return source.element;
		else if (name === 'reduce') {
			const callback = value(call.arguments[0]);
			if (callback) join(site, callback.result);
			const seed = call.arguments[1] ? value(call.arguments[1]) : source.element;
			if (seed) join(site, seed);
		} else site.setOpen();
		return site;
	}
	function visitMethod(call, name) {
		const access = unwrap(call.expression), source = value(access.expression), args = call.arguments;
		const plain = access === call.expression && !ts.isOptionalChain(call) && !args.some(ts.isSpreadElement);
		if (name === 'push' || name === 'unshift') {
			for (const arg of args) {
				if (ts.isSpreadElement(arg)) spread(source, arg);
				else store(source, arg);
			}
			if (!plain || name !== 'push') source.setGeneral();
			else if (args.length === 1) source.add('pushes', call);
		} else if (callbackMethods.has(name) || name === 'sort') {
			const callback = args[0] && value(args[0]), reduce = name === 'reduce' ? 1 : 0;
			if (callback) {
				join(callback.argument(reduce), source.element);
				if (name === 'sort') join(callback.argument(1), source.element);
				else join(callback.argument(reduce + 2), source);
				if (reduce) join(callback.argument(0), value(call) ?? opened());
			}
			// The second argument of the others is their this value.
			if (!reduce && args[1]) open(args[1]);
			if (!plain || name === 'sort') source.setGeneral();
			else source.add('calls', call);
		} else if (name === 'pop' || name === 'at' || searches.has(name)) {
			if (name === 'pop') source.add('shrinks', call);
			if (!plain) source.setGeneral();
			else if (name === 'pop' && !args.length) source.add('pops', call);
		} else if (name === 'join') {
			// The text of an element can come from a method of its own.
			source.element.setOpen();
			source.setGeneral();
		} else if (cursors.has(name)) {
			// Other cursors keep the array itself. Their items are not followed.
			if (!isReadAtOnce(call)) source.element.setOpen();
			if (!plain || args.length) source.setGeneral();
			else if (ts.isForOfStatement(call.parent) && !call.parent.awaitModifier && call.parent.expression === call)
				source.add('cursors', call);
		} else {
			source.setGeneral();
			if (name === 'splice' || name === 'shift') source.add('shrinks', call);
			if (name === 'splice' || name === 'fill') {
				for (const arg of name === 'fill' ? args.slice(0, 1) : args.slice(2)) store(source, arg);
			} else if (!['slice', 'shift', 'reverse'].includes(name)) {
				source.setOpen();
				for (const arg of args) open(ts.isSpreadElement(arg) ? arg.expression : arg);
			}
		}
		value(call);
	}
	function store(site, node) {
		site.add('stores', node);
		const item = value(node);
		if (item) join(site.element, item);
	}
	// Numeric elements copy into the target. Other arrays share elements.
	function spread(site, node) {
		const item = items(node.expression), source = item ? undefined : value(node.expression);
		site.add('stores', node);
		if (item) {
			site.setGeneral();
			return join(site.element, item);
		}
		if (!source) return;
		if (arrayType(typeOf(node.expression))) {
			join(site.element, source.element);
			if (compiler.machine.report.conversions.get(node)?.mode === 'copy') return source.add('copies', node);
			source.setGeneral();
		} else if (isTuple(typeOf(node.expression))) {
			join(site.element, keyed(source));
			site.setGeneral();
		} else {
			source.setOpen();
			site.setOpen();
		}
	}
	/** Take the slot of an object pattern from its record. A table can lack the key. */
	function patternSlot(site, type, key) {
		const child = site.member(key);
		if (!type || !checker.getPropertyOfType(checker.getNonNullableType(type), key)) child.setLate();
		return child;
	}
	/**
	 * Follow each value of an assignment pattern into its variable, like
	 * `bind`. Every other target opens the value. `type` is the type of the
	 * source.
	 */
	function assignPattern(node, site, type) {
		node = unwrap(node);
		if (ts.isObjectLiteralExpression(node)) {
			site?.add('patterns', node);
			for (const property of node.properties) {
				const key = ts.isSpreadAssignment(property) ? undefined : literalName(property.name);
				const field = key !== undefined && type && checker.getPropertyOfType(checker.getNonNullableType(type), key);
				let child;
				if (key === undefined || type && arrayType(type)) site?.setOpen();
				else if (site) child = patternSlot(site, type, key);
				// ({ row = { x: 7 } } = options) stores the new record in row.
				if (property.objectAssignmentInitializer) assignDefault(child, property.objectAssignmentInitializer);
				assignPattern(ts.isPropertyAssignment(property) ? property.initializer : ts.isSpreadAssignment(property) ? property.expression : property.name,
					child, field ? checker.getTypeOfSymbolAtLocation(field, node) : undefined);
			}
		} else if (ts.isArrayLiteralExpression(node)) {
			site?.setOpen();
			for (const item of node.elements) if (!ts.isOmittedExpression(item)) assignPattern(ts.isSpreadElement(item) ? item.expression : item);
		} else if (ts.isBinaryExpression(node)) {
			assignDefault(site, node.right);
			assignPattern(node.left, site, type);
		} else if (site && ts.isIdentifier(node)) {
			const target = value(node);
			target ? join(target, site) : site.setGeneral();
		} else {
			site?.setOpen();
			open(node);
			if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) open(node.expression);
		}
	}
	function assignDefault(site, node) {
		const initial = value(node);
		if (initial) site ? join(site, initial) : initial.setOpen();
	}
	function bind(name, site) {
		if (ts.isIdentifier(name)) {
			if (!scalarType(typeOf(name))) join(nameSite(compiler.resolveSymbol(name)), site ?? opened());
			return;
		}
		const type = typeOf(name), isList = ts.isArrayBindingPattern(name), array = isList && arrayType(type), tuple = isList && isTuple(type);
		if (ts.isObjectBindingPattern(name)) site?.add('patterns', name);
		else site?.setGeneral();
		for (const [index, item] of name.elements.entries()) {
			if (ts.isOmittedExpression(item)) continue;
			const key = item.propertyName ?? item.name, text = tuple ? String(index) : literalName(key);
			let child;
			if (!site || item.dotDotDotToken || !array && !tuple && (isList || arrayType(type) || text === undefined)) site?.setOpen();
			else child = array ? site.element : tuple ? slot(site, text) : site.member(text);
			// A list can be too short, and a table can lack the key.
			if (array || text === undefined || !checker.getPropertyOfType(type, text)) child?.setLate();
			if (item.initializer) {
				const initial = value(item.initializer);
				if (initial) child ? join(child, initial) : initial.setOpen();
			}
			bind(item.name, child);
		}
	}
	function visitFunction(node) {
		const site = functionSite(node), { body } = node;
		if (node.asteriskToken) site.result.setOpen();
		if (decorated(node) || node.parameters.some(decorated)) site.setOpen();
		if (node.parameters.some(p => p.name.text === 'this')) site.setOpen();
		for (const [index, param] of node.parameters.entries()) {
			const input = site.argument(index);
			if (param.dotDotDotToken) site.setOpen();
			if (param.initializer) {
				const initial = value(param.initializer);
				if (initial) join(input, initial);
			}
			bind(param.name, input);
			if (ts.isParameterPropertyDeclaration(param, node)) {
				const field = classSite(node.parent).member('prototype').member(param.name.text);
				join(field, input);
			}
		}
		if (body && !ts.isBlock(body)) {
			const result = value(body);
			if (result) join(site.result, result);
		}
	}
	function visitMember(owner, node) {
		// `owner` is a record or an instance. A static member belongs to
		// the constructor function object.
		const key = node.name && literalName(node.name);
		if (key === undefined && ts.isPropertyAssignment(node) && nameType(typeOf(node.name.expression))) {
			const input = value(node.initializer), item = keyed(owner);
			if (input) join(item, input);
			return;
		}
		if (key === undefined) {
			owner.setOpen();
			if (node.initializer) open(node.initializer);
			if (ts.isFunctionLike(node)) functionSite(node).setOpen();
			return;
		}
		const field = owner.member(key);
		if (ts.isMethodDeclaration(node)) {
			owner.setGeneral();
			if (node.body) join(field, functionSite(node));
		} else if (ts.isGetAccessorDeclaration(node)) {
			owner.setGeneral();
			join(field, functionSite(node).result);
		} else if (ts.isSetAccessorDeclaration(node)) {
			owner.setGeneral();
			join(field, functionSite(node).argument(0));
		} else {
			const input = ts.isShorthandPropertyAssignment(node) ? shorthand(node) : node.initializer && value(node.initializer);
			if (input) join(field, input);
		}
	}
	function shorthand(node) {
		return scalarType(typeOf(node.name)) ? undefined : nameSite(compiler.resolveSymbol(node.name));
	}
	function visitClass(node) {
		const site = classSite(node), instance = site.member('prototype');
		const make = constructorOf(node);
		if (make) join(site.child('new'), functionSite(make));
		if (decorated(node)) site.setOpen();
		// A worker gets a copy of an SDK class that it names, with its static
		// fields. That copy holds ordinary objects and arrays only.
		const carried = compiler.callbackContracts?.carries(node);
		for (const item of node.members) {
			if (ts.isConstructorDeclaration(item) || ts.isSemicolonClassElement(item) || ts.isClassStaticBlockDeclaration(item)) continue;
			if (decorated(item)) site.setOpen();
			visitMember(isStatic(item) ? site : instance, item);
			// Another initializer can call a method that reads the field too early.
			if (isStatic(item) && ts.isPropertyDeclaration(item) && literalName(item.name) !== undefined && !scalarType(typeOf(item.name)))
				site.member(literalName(item.name)).setLate();
			if (carried && isStatic(item) && ts.isPropertyDeclaration(item) && item.initializer) open(item.initializer);
		}
	}
	/** A built-in call that only reads its arguments: with their values, only their keys, or nothing of them. */
	function reader(call) {
		const access = ts.isCallExpression(call) && unwrap(call.expression);
		if (!access || !ts.isPropertyAccessExpression(access) || call.arguments.some(ts.isSpreadElement)) return;
		const is = name => compiler.builtins.isGlobal(unwrap(access.expression), name), name = access.name.text;
		if (is('JSON') && name === 'stringify') return 'values';
		if (is('Object') && (name === 'keys' || name === 'hasOwn')) return 'keys';
		// A log line shows [object Object] for each object.
		if (is('console') && (name === 'log' || name === 'error')) return 'none';
	}
	/** Whether `new Map` or `new Set` makes the object from nothing or from a source that seed follows. */
	function isCollection(node) {
		const kind = ts.isNewExpression(node) && ts.isIdentifier(node.expression) && collection(node), [seed, ...others] = node.arguments ?? [];
		return !!kind && compiler.builtins.isGlobal(node.expression, kind === 'map' ? 'Map' : 'Set') && !others.length &&
			(!seed || seed.kind === K.NullKeyword || !ts.isSpreadElement(seed) && (!!arrayType(typeOf(seed)) || !!items(seed)));
	}
	/** The new Map or Set holds the same values as its source. */
	function visitSeed(node, seed) {
		const site = value(node), array = arrayType(typeOf(seed)), source = array ? value(seed) : undefined;
		if (compiler.machine.report.conversions.get(seed)?.mode === 'copy') return source?.add('copies', seed);
		source?.setGeneral();
		const item = array ? source.element : items(seed);
		if (!item) return;
		if (collection(node) === 'set') return join(site.collected('key'), item);
		join(site.collected('key'), slot(item, '0'));
		join(site.collected('value'), slot(item, '1'));
	}
	const isPromise = node => ts.isNewExpression(node) && compiler.builtins.isGlobal(unwrap(node.expression), 'Promise') && node.arguments?.length === 1 && !ts.isSpreadElement(node.arguments[0]);
	/** The type of the value that a new Promise delivers. */
	const delivered = node => checker.getTypeArguments(checker.getNonNullableType(typeOf(node)))[0] ?? typeOf(node);
	/** The name of the method that a call runs on a Promise or on its class, if it hands on the delivered values. */
	function promiseMethod(call) {
		const access = ts.isCallExpression(call) && unwrap(call.expression);
		if (!access || !ts.isPropertyAccessExpression(access) || ts.isOptionalChain(call) || call.arguments.some(ts.isSpreadElement)) return;
		const name = access.name.text;
		return compiler.builtins.isGlobal(unwrap(access.expression), 'Promise') ? name === 'resolve' || isJoined(call, name) ? name : undefined :
			['then', 'catch', 'finally'].includes(name) && compiler.builtins.isType(checker.getNonNullableType(typeOf(access.expression)), 'Promise') ? name : undefined;
	}
	/** Whether the elements of a list of Promises are arrays, records or functions. */
	function isJoined(call, name) {
		if (!['all', 'race', 'any'].includes(name) || call.arguments.length !== 1) return false;
		const array = arrayType(typeOf(call.arguments[0]));
		return array ? !scalarType(checker.getAwaitedType(checker.getTypeArguments(array)[0]) ?? array) : isTuple(typeOf(call.arguments[0]));
	}
	/** A Promise shares the site of the value that it delivers, so each step joins two sites. */
	function visitPromise(node) {
		const site = value(node), args = node.arguments, inputs = args.map(arg => value(arg));
		const give = input => { if (input) join(site, input); };
		if (ts.isNewExpression(node)) {
			// The runtime makes both functions. The code can keep them and call them later.
			const settle = mixed({ isFunction: true });
			settle.isForeign = true;
			join(settle.argument(0), site);
			join(inputs[0].argument(0), settle);
			return inputs[0].argument(1).setOpen();
		}
		const name = unwrap(node.expression).name.text;
		if (name === 'resolve') return give(inputs[0]);
		if (['all', 'race', 'any'].includes(name)) {
			const array = arrayType(typeOf(args[0]));
			inputs[0].setGeneral();
			if (name !== 'all') return give(array ? inputs[0].element : keyed(inputs[0]));
			site.setGeneral();
			if (array) return join(site.element, inputs[0].element);
			for (const index of checker.getTypeArguments(checker.getNonNullableType(typeOf(args[0]))).keys()) join(slot(site, String(index)), slot(inputs[0], String(index)));
			return;
		}
		const source = value(unwrap(unwrap(node.expression).expression)), [done, failed] = name === 'then' ? inputs : [undefined, name === 'catch' ? inputs[0] : undefined];
		if (done) {
			join(done.argument(0), source);
			give(done.result);
		}
		// A missing handler hands on the value.
		if (!done || checker.getNonNullableType(typeOf(args[0])) !== typeOf(args[0])) give(source);
		if (failed) {
			failed.argument(0).setOpen();
			give(failed.result);
		}
	}
	function visitCall(node) {
		const args = node.arguments ?? [];
		if (isPromise(node) || promiseMethod(node)) return visitPromise(node);
		if (isCollection(node)) return args.length ? visitSeed(node, args[0]) : void value(node);
		const method = ts.isCallExpression(node) && arrayMethod(node);
		if (method) return visitMethod(node, method);
		const part = reader(node);
		if (part) {
			value(node);
			if (part !== 'none') for (const arg of args) value(arg)?.setVisible(part === 'values');
			return;
		}
		const stored = collectionMethod(node);
		if (stored) return visitCollection(node, stored);
		let target;
		if (node.expression.kind === K.SuperKeyword) {
			const owner = ts.findAncestor(node, ts.isClassLike), base = owner && baseClass(owner);
			target = base ? classSite(base).child('new') : opened();
		} else {
			target = value(node.expression) ?? opened();
			const access = unwrap(node.expression), isMember = ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access);
			if (ts.isNewExpression(node)) target = target.child('new');
			else if (isMember) calls.push([target, access.expression]);
		}
		value(node);
		for (const [index, arg] of args.entries()) {
			if (ts.isSpreadElement(arg)) {
				const source = value(arg.expression);
				if (compiler.machine.report.conversions.get(arg)?.mode === 'copy') source?.add('copies', arg);
				else source?.setOpen();
				target.setOpen();
				continue;
			}
			const input = value(arg);
			if (!input) continue;
			// A built-in numeric copy reads the elements and keeps nothing.
			if (!index && compiler.machine.report.conversions.get(arg)?.mode === 'copy') input.add('copies', arg);
			else join(target.argument(index), input);
		}
	}
	/** A Map or a Set keeps what `set` and `add` receive. Lookups only compare. */
	function visitCollection(call, name) {
		const source = value(unwrap(call.expression).expression), args = call.arguments;
		value(call);
		if (args.some(ts.isSpreadElement)) {
			source.setOpen();
			for (const arg of args) open(ts.isSpreadElement(arg) ? arg.expression : arg);
		} else if (name === 'set' || name === 'add') {
			for (const [index, arg] of args.entries()) {
				const input = value(arg);
				if (input) join(source.collected(index ? 'value' : 'key'), input);
			}
		} else if (name === 'forEach') {
			const callback = args[0] && value(args[0]), map = collection(unwrap(call.expression).expression) === 'map';
			if (callback) {
				join(callback.argument(0), source.collected(map ? 'value' : 'key'));
				join(callback.argument(1), source.collected('key'));
				join(callback.argument(2), source);
			}
			if (args[1]) open(args[1]);
		}
	}
	/** Whether a loop, a list or a new Map or Set reads all items of a cursor at once. */
	function isReadAtOnce(call) {
		const input = outermost(call), place = input.parent;
		return ts.isForOfStatement(place) ? place.expression === input && !place.awaitModifier :
			ts.isSpreadElement(place) ? ts.isArrayLiteralExpression(place.parent) && !!arrayType(typeOf(place.parent)) :
			ts.isNewExpression(place) && place.expression !== input && isCollection(place);
	}
	/** An item of a Map, a Set or a cursor, also of a list. An entry is a tuple. */
	function items(node) {
		const input = unwrap(node), call = ts.isCallExpression(input) && unwrap(input.expression);
		const isCursor = call && ts.isPropertyAccessExpression(call) && !input.arguments.length && cursors.has(call.name.text) && !ts.isOptionalChain(input);
		const source = isCursor ? call.expression : input, kind = collection(source), isList = isCursor && !!arrayType(typeOf(source));
		if (!kind && !isList) return;
		const site = value(source), part = isCursor ? call.name.text : kind === 'map' ? 'entries' : 'values';
		const key = isList ? fresh() : site.collected('key'), item = isList ? site.element : kind === 'map' ? site.collected('value') : key;
		if (part !== 'entries') return part === 'keys' ? key : item;
		const entry = mixed({ isSlotted: true });
		join(slot(entry, '0'), key);
		join(slot(entry, '1'), item);
		return entry;
	}
	function visitAccess(node) {
		if (moduleName(node.expression)) return;
		const receiver = value(node.expression);
		if (!receiver) return;
		const target = outermost(node), parent = target.parent, chain = ts.isOptionalChain(node);
		if (ts.isDeleteExpression(parent)) return arrayType(typeOf(node.expression)) ? receiver.setOpen() : void keyed(receiver);
		if (collection(node.expression) && ts.isPropertyAccessExpression(node)) {
			if (node.name.text === 'size' && !ts.isAssignmentTarget(target) || ts.isCallExpression(parent) &&
				unwrap(parent.expression) === node && (collectionMethod(parent) ||
					!chain && !parent.arguments.length && cursors.has(node.name.text) && isReadAtOnce(parent))) return;
			return receiver.setOpen();
		}
		if (arrayType(typeOf(node.expression))) {
			if (ts.isPropertyAccessExpression(node)) {
				if (node.name.text === 'length') {
					if (chain) receiver.setGeneral();
					if (ts.isAssignmentTarget(target)) receiver.add('shrinks', node);
				} else if (!ts.isCallExpression(parent) || unwrap(parent.expression) !== node) receiver.setOpen();
				return;
			}
			if (!indexType(typeOf(node.argumentExpression))) return receiver.setOpen();
			if (chain) receiver.setGeneral();
			receiver.add('reads', node);
			return;
		}
		if (isTuple(typeOf(node.expression)) && ts.isPropertyAccessExpression(node) && node.name.text === 'length' && !ts.isAssignmentTarget(target)) return;
		if (tupleSlot(node) || ts.isCallExpression(parent) && unwrap(parent.expression) === node && promiseMethod(parent)) return;
		const key = ts.isPropertyAccessExpression(node) ? node.name.text :
			ts.isStringLiteralLike(unwrap(node.argumentExpression)) ? unwrap(node.argumentExpression).text : undefined;
		if (key === undefined || !member(node, key)) return keyedMember(node) ? undefined : receiver.setOpen();
		if (!ts.isPropertyAccessExpression(node)) receiver.setGeneral();
		receiver.add('accesses', node);
	}
	function visitBinary(node) {
		const op = node.operatorToken.kind, { left, right } = node;
		if (op === K.EqualsToken) {
			const target = unwrap(left);
			if (ts.isObjectLiteralExpression(target)) return assignPattern(target, value(right), typeOf(right));
			if (ts.isArrayLiteralExpression(target)) {
				if (swap(node, target.elements, unwrap(right).elements)) return;
				open(right);
				return assignPattern(target);
			}
			assign(target, right);
		} else if (logicalAssignment.has(op)) {
			value(node);
			assign(unwrap(left), right);
		} else if (op === K.InstanceOfKeyword) {
			general(left);
			if (!ts.isIdentifier(unwrap(right))) open(right);
		} else if (!logical.has(op) && op !== K.CommaToken && !equality.has(op)) {
			if (!ts.isPrivateIdentifier(left)) open(left);
			if (op === K.InKeyword && !ts.isPrivateIdentifier(left)) value(right)?.setVisible();
			else open(right);
			const target = unwrap(left);
			if (ts.isAssignmentTarget(left) && ts.isElementAccessExpression(target)) value(target.expression)?.add('updates', node);
		}
	}
	/** [a, list[0]] = [list[0], a] hands each value to one place. No name keeps the list between them. */
	function swap(node, targets, sources) {
		if (!ts.isExpressionStatement(outermost(node).parent) || !Array.isArray(sources) || sources.length < targets.length ||
			[...targets, ...sources].some(item => ts.isSpreadElement(item) || ts.isOmittedExpression(item)) ||
			!targets.every(item => ts.isIdentifier(item) || ts.isElementAccessExpression(item) && arrayType(typeOf(item.expression)) && !scalarType(typeOf(item)))) return false;
		for (const [index, source] of sources.entries()) targets[index] ? assign(targets[index], source) : open(source);
		pairs.add(targets[0]?.parent).add(sources[0]?.parent);
		return true;
	}
	function assign(target, right) {
		const from = value(right);
		if (ts.isElementAccessExpression(target) && arrayType(typeOf(target.expression))) {
			value(target.expression)?.add('stores', right);
		}
		const to = value(target);
		if (to && from) join(to, from);
		else if (to || from) (to ?? from).setGeneral();
	}
	function visitLoop(node) {
		let item = ts.isForOfStatement(node) && !node.awaitModifier ? items(node.expression) : undefined;
		const source = item ? undefined : value(node.expression), array = arrayType(typeOf(node.expression));
		if (ts.isForInStatement(node)) source?.setVisible();
		else if (array && !node.awaitModifier) {
			item = source.element;
			source.add('loops', node);
		} else if (isTuple(typeOf(node.expression)) && !node.awaitModifier) item = keyed(source);
		else {
			// The items of a cursor come from an array that is open already.
			source?.setOpen();
		}
		if (ts.isVariableDeclarationList(node.initializer)) {
			for (const decl of node.initializer.declarations) bind(decl.name, item);
		} else {
			assignPattern(node.initializer, item, array && checker.getTypeArguments(array)[0]);
		}
	}
	// An expression in a place that is not listed here leaves the analysis.
	function visit(node) {
		node = compiledNode(compiler, node);
		if (!node || failed) return;
		if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node) || ts.isInterfaceDeclaration(node) ||
			ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
		if (ts.isVariableDeclaration(node)) {
			if (node.initializer) {
				let site = value(node.initializer);
				// A scalar, such as null, supplies no other value.
				if (!site && ts.isIdentifier(node.name)) (site = fresh()).setGeneral();
				bind(node.name, site);
			}
			else if (ts.isIdentifier(node.name)) {
				const site = value(node.name), type = typeOf(node.name), owner = node.parent.parent;
				// TypeScript does not see that a function reads the variable before the first store.
				if (!ts.isForInStatement(owner) && !ts.isForOfStatement(owner) && !(type.isUnion() ? type.types : [type]).some(({ flags }) => flags & ts.TypeFlags.Undefined) &&
					compiler.asyncLanguage.captured.has(compiler.resolveSymbol(node.name))) site?.setLate();
			}
		} else if (ts.isFunctionLike(node)) visitFunction(node);
		else if (ts.isClassLike(node)) visitClass(node);
		else if (ts.isObjectLiteralExpression(node)) {
			const site = value(node);
			for (const item of node.properties) {
				if (ts.isSpreadAssignment(item)) {
					const source = value(item.expression);
					source?.setGeneral();
					site.setGeneral();
					if (source) join(site, source);
				} else visitMember(site, item);
			}
		} else if (pairs.has(node)) {
			// swap() has followed the elements.
		} else if (ts.isArrayLiteralExpression(node)) {
			const site = value(node), array = arrayType(typeOf(node));
			for (const [index, item] of node.elements.entries()) {
				if (ts.isOmittedExpression(item)) site.setGeneral();
				else if (!array && !isSlots(node)) open(ts.isSpreadElement(item) ? item.expression : item);
				else if (!array) {
					const input = value(item);
					if (input) join(slot(site, String(index)), input);
				}
				else if (ts.isSpreadElement(item)) spread(site, item);
				else store(site, item);
			}
		} else if (ts.isCallExpression(node) || ts.isNewExpression(node)) visitCall(node);
		else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			visitAccess(node);
			if (ts.isPropertyAccessExpression(node)) return visit(node.expression);
		} else if (ts.isBinaryExpression(node)) visitBinary(node);
		else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
			if (node.operator !== K.ExclamationToken) open(node.operand);
			const target = unwrap(node.operand);
			if ((node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken) &&
				ts.isElementAccessExpression(target)) value(target.expression)?.add('updates', node);
		} else if (ts.isReturnStatement(node)) {
			const owner = ts.findAncestor(node, ts.isFunctionLike), result = node.expression && value(node.expression);
			if (result) join(functionSite(owner).result, result);
		} else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) visitLoop(node);
		else if (ts.isIdentifier(node)) {
			if (node.text === 'arguments' && !compiler.resolveSymbol(node)?.valueDeclaration)
				functionSite(ts.findAncestor(node, n => ts.isFunctionLike(n) && !ts.isArrowFunction(n)) ?? node).setOpen();
		} else if (!passive.has(node.kind) && !wrapper(node))
			ts.forEachChild(node, child => { if (ts.isExpression(child) && !ts.isDeclarationName(child)) open(child); });
		ts.forEachChild(node, visit);
	}
	for (const file of graph.files) visit(file);
	if (failed) return;
	// { pos, get: function () { return this.pos; } } reads the record of the call, also in a copy of the function.
	// A function that leaves the program can run on the record of each unknown call.
	for (let isDone = false; !isDone;) {
		isDone = true;
		// A list that meets a tuple or a table can store into each of its members.
		// The members of a class have more uses than the program shows here.
		const owners = [...classes.values()].map(site => site.member('prototype')).filter(site => site.find().keyed);
		for (const site of [...tables, ...owners]) {
			const { open, literals, results, typed, children, instances, isBuiltin, keyed } = site.find();
			if (!open && (literals || results || typed || children?.has('[]') || keyed && (instances || isBuiltin || owners.includes(site)))) site.setOpen(), isDone = false;
		}
		const isLost = [...functions.values()].some(site => site.find().open && site.find().children?.has('(this'));
		for (const [target, node] of calls) {
			const receiver = target.find().children?.get('(this');
			if (!receiver) {
				const record = isLost && target.find().open && !moduleName(node) ? value(node) : undefined;
				if (record && !record.find().open) record.setOpen(), isDone = false;
				continue;
			}
			// The names of import * as name are no record.
			const record = moduleName(node) ? undefined : value(node);
			if (!record) receiver.setOpen();
			else if (receiver.find() !== record.find()) {
				join(receiver, record);
				isDone = false;
			}
		}
	}
	const sites = new Set();
	const pending = [...roots];
	for (const root of pending) {
		const site = root.find();
		if (sites.has(site)) continue;
		sites.add(site);
		pending.push(...site.children?.values() ?? []);
	}
	const known = new Set([...functions.values()].map(site => site.find()).filter(site => !site.open && !site.isForeign));
	// A list in a Map or a Set is an ordinary one. Its records keep their proof.
	for (const site of sites) if (site.stored && (site.literals || site.results || site.typed)) site.general = true;
	// Its values keep their proof, but the table itself has no known fields.
	for (const site of sites) if (site.keyed) site.open = true;
	const members = new Map();
	for (const [decl, own] of functions) {
		if (!members.has(own.find())) members.set(own.find(), []);
		members.get(own.find()).push(decl);
	}
	/**
	 * The functions of the program that a value can be, and whether it can also
	 * be one that no expression here shows.
	 */
	const targets = node => {
		const site = values.get(node)?.find();
		return site && { functions: members.get(site) ?? [], open: !known.has(site) };
	};
	return { sites, targets, value: node => values.get(node)?.find(), unwrap, outermost,
		scalar: node => scalarType(typeOf(node)), array: node => !!arrayType(typeOf(node)) };
}
