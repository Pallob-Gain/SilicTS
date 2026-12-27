// SilicTS flow of the functions that read a this of their own. Project license not selected.
import ts from 'typescript';

const Kind = ts.SyntaxKind;
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node);
const unwrap = node => { while (isWrapper(node)) node = node.expression; return node; };
const textOf = node => node && (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) ? node.text : undefined;
const parts = type => type.isUnion() ? type.types : [type];
// this.v = 2, this.v++ and [this.v] = l change the field.
const isChange = node => { while (isWrapper(node.parent)) node = node.parent; return ts.isAssignmentTarget(node) || ts.isDeleteExpression(node.parent); };
// { v: 1 } has another type in const a, but it still belongs to the same literal.
const hostOf = type => type.symbol ?? type;
const isKey = node => ts.isStringLiteralLike(node) || ts.isNumericLiteral(node);
// Inside of a generic function a T, a T['show'] or a NonNullable<T> can be a function.
const openTypes = ts.TypeFlags.TypeParameter | ts.TypeFlags.IndexedAccess | ts.TypeFlags.Conditional | ts.TypeFlags.Substitution | ts.TypeFlags.Any;
const isVariable = type => !!(type.flags & openTypes) || type.isIntersection() && type.types.some(isVariable);
// These say nothing about the values of a field.
const isUnknown = value => value.kind === 'union' ? value.items.some(isUnknown) : ['parameter', 'unresolved', 'pending', 'any', 'unknown'].includes(value.kind);
const logicalStores = new Set([Kind.QuestionQuestionEqualsToken, Kind.BarBarEqualsToken, Kind.AmpersandAmpersandEqualsToken]);
// Nothing keeps the function that these test, call or drop.
const isUsedHere = parent => [ts.isExpressionStatement, ts.isIfStatement, ts.isIterationStatement, ts.isPrefixUnaryExpression, ts.isTypeOfExpression, ts.isVoidExpression, ts.isSwitchStatement, ts.isCaseClause, ts.isPropertyAccessExpression, ts.isElementAccessExpression, ts.isTemplateSpan, ts.isBinaryExpression].some(test => test(parent, false));

/**
 * const b = { level: 2, describe: a.describe } gives b a function that reads its
 * level with the type that the field has in a. This class follows each such
 * function through the names of the program. A property counts by its name
 * alone. A list, a Map, a Promise or an unknown call can hand it to every place
 * of a fitting type that gets its value from there (isOpen, #elsewhere).
 */
export class SharedFunctions {
	#all;
	#index;
	#open;
	#edges;
	#copies = new Map();
	#used = new Map();
	constructor(types) { this.types = types; this.checker = types.checker; }
	/** The functions that this expression can hand on. */
	at(node) { return this.#functions().filter(fn => fn.nodes.has(node) || fn.isOpen && this.#elsewhere().nodes.has(node) && this.#accepts(this.checker.getTypeAtLocation(node), fn)); }
	/** The function that this expression always is, as in const { show } = own; show. A generic function runs again with another T, but not in between. */
	only(node, level = 0) {
		node = unwrap(node);
		if (level > 8) return;
		if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return { node };
		if (ts.isPropertyAccessExpression(node)) return this.#field(node.expression, node.name.text, level);
		const declaration = ts.isIdentifier(node) && this.types.symbol(node)?.valueDeclaration;
		if (!declaration) return;
		if (ts.isFunctionDeclaration(declaration)) return declaration.body && { node: declaration };
		if (ts.isVariableDeclaration(declaration)) return this.#constant(declaration) && this.only(declaration.initializer, level + 1);
		if (ts.isBindingElement(declaration) && !declaration.initializer && !declaration.dotDotDotToken && ts.isObjectBindingPattern(declaration.parent) && ts.isVariableDeclaration(declaration.parent.parent) && this.#constant(declaration.parent.parent)) return this.#field(declaration.parent.parent.initializer, textOf(declaration.propertyName ?? declaration.name), level);
	}
	#constant(node) { return !!node.initializer && !!(ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const); }
	// The function that a new record gets for this field and keeps.
	#field(record, name, level) {
		record = unwrap(record);
		for (let i = 0; i < 8 && ts.isIdentifier(record); i++) {
			const declaration = this.types.symbol(record)?.valueDeclaration;
			if (!declaration || !ts.isVariableDeclaration(declaration) || !this.#constant(declaration)) return;
			record = unwrap(declaration.initializer);
		}
		if (name === undefined || !ts.isObjectLiteralExpression(record) || this.types.newValues.stores.any(name)) return;
		const items = record.properties.filter(item => ts.isSpreadAssignment(item) || textOf(item.name) === undefined || textOf(item.name) === name), last = items.at(-1);
		if (last && textOf(last.name) === name) return ts.isMethodDeclaration(last) ? { node: last } : ts.isPropertyAssignment(last) ? this.only(last.initializer, level + 1) : ts.isShorthandPropertyAssignment(last) ? this.only(last.name, level + 1) : undefined;
	}
	/** The functions that { ...node } can copy. The literal sets the fields in `later` again. */
	inside(node, later) { return this.#functions().filter(fn => this.#holds(node, fn, later)); }
	/** The field that the function of f.call(record) reads with another type than the record has. */
	received(call) {
		const callee = unwrap(call.expression), [record] = call.arguments;
		if (!record || ts.isSpreadElement(record) || !ts.isPropertyAccessExpression(callee) || !['call', 'apply'].includes(callee.name.text)) return;
		const own = this.only(callee.expression), functions = own ? [this.of(own.node)].filter(Boolean) : this.at(callee.expression);
		if (!functions.length) return;
		const source = unwrap(callee.expression), given = this.types.expression(record);
		const slotOf = (type, name) => { const field = type.kind === 'object' && this.types.property(type, name); return field ? this.#optional(field) : { kind: 'undefined' }; };
		const fits = (type, target) => !!target && !this.types.assignable(type, target, new Set(['existing record']));
		// a.show.call(b) is safe for each b that has the types of a.
		if (given.kind !== 'object') return;
		// Only the class itself has a #reading. The f.call(this) of a decorator gets the class that the method belongs to.
		const misfits = functions.map(fn => own || fn.nodes.has(callee.expression) ? this.match(fn, (name, field) => {
			const { type } = field, slot = slotOf(given, name);
			return name.startsWith('#') || !type || this.accepts(field, slot) || ts.isPropertyAccessExpression(source) && fits(slot, slotOf(this.types.expression(source.expression), name));
		}, { isOnly: !!own }).misfit : undefined);
		return misfits.every(Boolean) ? misfits[0] : undefined;
	}
	#optional(field) { return field.optional ? this.types.union([field.value, { kind: 'undefined' }]) : field.value; }
	/** Whether a function can use a field that stores the values of this type. Its this.v = null needs a place for the null. */
	accepts({ type, values = [] }, slot) {
		const isNumber = part => part.kind === 'number' || part.kind === 'native', arms = value => value.kind === 'union' ? value.items : [value];
		return this.canRead(slot, type) && values.every(node => {
			const others = arms(this.types.expression(node)).filter(part => !isNumber(part));
			return !others.length || this.canRead(this.types.union(others), slot);
		});
	}
	/** Whether a function that reads a field as this type can read each value of the other one. An unknown type proves nothing. */
	canRead(from, type) {
		if (isUnknown(from) || isUnknown(type) || from.type && this.#isOpenType(from.type)) return true;
		const arms = value => value.kind === 'union' ? value.items : [value], isNumber = part => part.kind === 'number' || part.kind === 'native';
		// The function reads the storage of a number. It can also find another text or enumeration member than its type shows.
		const plain = value => {
			const numbers = arms(value).filter(isNumber), others = arms(value).filter(part => !isNumber(part)).map(part => ['string', 'boolean'].includes(part.kind) ? { kind: part.kind } : part);
			const open = numbers.filter(part => part.kind === 'number' && part.literal !== undefined), storage = open.length && (this.types.literalStorage(value) ?? open.find(part => part.storage)?.storage);
			return { names: open.length && !storage ? undefined : new Set(numbers.map(part => part.kind === 'native' ? part.name : open.includes(part) ? storage : 'f64')), others };
		};
		const [given, known] = [from, type].map(plain);
		if (given.names && known.names && [...given.names].some(name => !known.names.has(name))) return false;
		return given.others.every(part => !this.types.assignable(part, known.others.length ? this.types.union(known.others) : { kind: 'never' }, new Set(['existing record'])));
	}
	/** What the program does with this function, if it reads its this. */
	of(node) { return this.#functions().find(fn => fn.node === node); }
	/** Whether another record can get this function. */
	isShared(fn) { return fn.isShared ||= fn.isOpen || this.#indexed().copies.some(node => this.#holds(node, fn)); }
	/**
	 * Compare a function with the fields of a record. The this of a function can be one of several records, and
	 * the test has to accept each field that it reads in one of them. A type is missing if nobody knows it.
	 * The result names these fields, or one that does not fit.
	 */
	match(fn, test, { isOnly = false, names } = {}) {
		let best;
		for (const { owner, fields, isOpen } of this.#views(fn)) {
			const found = isOpen && names ? [...names].map(name => [name, { isChanged: true }]) : [...fields.keys()].map(name => [name, this.#known(fn, owner, name, isOnly)]);
			const wrong = found.filter(([name, field]) => !field.isFree && !test(name, field));
			if (!wrong.length) return { fields: found.filter(([, field]) => !field.isFree) };
			// The kind of { kind: 'b', text: 5 } names the record that it should be.
			const cost = wrong.reduce((sum, [, { type }]) => sum + (type?.literal !== undefined ? 8 : 1), 0);
			if (!best || cost < best.cost) best = { cost, misfit: wrong[0][0] };
		}
		return best;
	}
	// What the function knows of a field. Each call of show<T>(this: Box<T>) has a T of its own.
	#known(fn, owner, name, isOnly) {
		const view = this.#views(fn).find(view => view.owner === owner), key = isOnly ? 'only' : 'known', known = view[key] ??= new Map();
		if (known.has(name)) return known.get(name);
		const symbol = this.checker.getPropertyOfType(owner, name), field = symbol && this.types.property(this.types.type(owner), name), isOwn = parameter => !!parameter.symbol?.declarations?.some(item => item.parent === fn.node);
		const type = symbol && this.checker.getTypeOfSymbol(symbol), result = { isChanged: view.fields.get(name) && !field?.readonly, values: view.values.get(name) };
		if (type && this.#isOpenType(type, isOwn)) result.isFree = true;
		// The T of a function around this one is another type in its next call.
		else if (field && (isOnly || !this.#isOpenType(type))) result.type = this.#optional(field);
		known.set(name, result);
		return result;
	}
	// The records that the this of a function can be, with the fields that it reads there. Each field tells whether the function can change it.
	#views(fn) {
		if (fn.views) return fn.views;
		const views = new Map();
		for (const node of fn.places) {
			const { parent } = node, isMember = ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) && parent.expression === node && isKey(parent.argumentExpression);
			// const { w } = this reads one field.
			const pattern = ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name) && parent.name.elements.every(item => !item.dotDotDotToken && textOf(item.propertyName ?? item.name) !== undefined) && parent.name.elements;
			for (const owner of parts(this.checker.getTypeAtLocation(node))) {
				if (!views.has(owner)) views.set(owner, { owner, fields: new Map(), values: new Map(), isOpen: false });
				const view = views.get(owner), add = (name, isChanged) => view.fields.set(name, view.fields.get(name) || isChanged);
				if (isMember) {
					const name = ts.isPropertyAccessExpression(parent) ? parent.name.text : parent.argumentExpression.text, store = parent.parent;
					add(name, isChange(parent));
					if (ts.isBinaryExpression(store) && store.left === parent && store.operatorToken.kind === Kind.EqualsToken) view.values.set(name, [...view.values.get(name) ?? [], store.right]);
				}
				else if (pattern) pattern.forEach(item => add(textOf(item.propertyName ?? item.name), false));
				// self() { return this; } can read and change each field, also one that a dictionary does not name.
				else if (!(owner.flags & ts.TypeFlags.Object) || this.checker.getIndexInfosOfType(owner).length) view.isOpen = true;
				else for (const field of owner.getProperties()) add(field.name, true);
			}
		}
		return fn.views = [...views.values()];
	}
	#holds(node, fn, later) {
		return this.checker.getNonNullableType(this.checker.getTypeAtLocation(node)).getProperties().some(field => {
			if (later?.has(field.name) || !fn.names.has(field.name) && !(fn.isOpen && this.#elsewhere().names.has(field.name))) return false;
			// const other = { show: () => 1 } never gets another function.
			const own = this.#field(node, field.name, 0);
			if (own) return own.node === fn.node;
			if (!this.#suits(node, fn)) return false;
			const type = this.checker.getTypeOfSymbol(field);
			return fn.names.has(field.name) ? this.#isCode(type) : this.#accepts(type, fn);
		});
	}
	// Every record that gets a function has the types that the function knows. A record with a level: string never holds one that reads an i32.
	#suits(record, fn) {
		if (!fn.places) return true;
		const shown = this.checker.getNonNullableType(this.checker.getTypeAtLocation(record)), answers = fn.suits ??= new Map();
		if (answers.has(shown)) return answers.get(shown);
		// Two records or lists count as equal here. A comparison of their fields would walk through each chain of records, and so would their description.
		const isRecord = (owner, name) => { const symbol = this.checker.getPropertyOfType(owner, name); return !!symbol && parts(this.checker.getTypeOfSymbol(symbol)).some(part => part.flags & ts.TypeFlags.Object); };
		const known = new Set(['existing record']), arms = type => type.kind === 'union' ? type.items : [type], isPlain = type => arms(type).every(part => ['native', 'number', 'string', 'boolean', 'null', 'undefined'].includes(part.kind));
		const isSuited = arms(this.types.type(shown)).some(part => part.kind !== 'object' || !part.type || fn.isOpen || this.#views(fn).some(({ owner, fields }) => {
			if (part.type === owner) return true;
			const names = [...fields.keys()], missing = names.filter(name => !this.checker.getPropertyOfType(part.type, name));
			return names.every(name => {
				if (missing.includes(name) || [part.type, owner].every(item => isRecord(item, name))) return true;
				const field = this.types.property(part, name), { type } = this.#known(fn, owner, name, false);
				return !field || !type || !isPlain(field.value) && !isPlain(type) || [[field.value, type], [type, field.value]].some(([a, b]) => !this.types.assignable(a, b, known));
				// A { onClick } holds the function of a { open: 1, onClick } only if the program stores one there.
			}) && (!missing.length || fn.hosts.isAll || this.#becomes(fn.hosts, part.type));
		}));
		answers.set(shown, isSuited);
		return isSuited;
	}
	// Whether some place of the program gives one of these records the other type, as const h: Handler = menu does.
	#becomes(hosts, to, isSame) {
		const edges = this.#conversions(), seen = new Set(hosts);
		for (const type of seen) {
			if (type === hostOf(to)) return true;
			edges.get(type)?.forEach(item => seen.add(item));
			if (!isSame) this.#copies.get(type)?.forEach(item => seen.add(item));
		}
		return false;
	}
	/**
	 * Whether the program can call this function of the record. The text of { text: lamp.text }
	 * waits for a record with a level, and #follow finds each copy of it. A record whose level
	 * has another type hides the function from #follow, so it may not be copied either.
	 */
	calls(record, name, isIncomplete) {
		const { members, computed, copies } = this.#indexed(), typeOf = node => parts(this.checker.getNonNullableType(this.checker.getTypeAtLocation(node))), hosts = typeOf(record).map(hostOf);
		const isCopied = node => { while (isWrapper(node.parent)) node = node.parent; return isIncomplete && ts.isPropertyAssignment(node.parent) && node.parent.initializer === node; };
		const isIndex = node => ts.isElementAccessExpression(node) && !!(this.checker.getTypeAtLocation(node.argumentExpression).flags & ts.TypeFlags.NumberLike);
		const isCall = node => {
			const holder = ts.isBindingElement(node) ? node.parent : node.expression;
			// ({ show } = lamp) has no type of its own.
			return !ts.isSetAccessorDeclaration(node) && !isCopied(node) && !isIndex(node) && (!holder || typeOf(holder).some(part => isVariable(part) || this.#becomes(hosts, part, true)));
		};
		return computed.some(isCall) || !!members.get(name)?.some(isCall) || !isIncomplete && copies.some(node => typeOf(node).some(part => isVariable(part) || !!this.checker.getPropertyOfType(part, name) && this.#becomes(hosts, part, true)));
	}
	#conversions() {
		if (this.#edges) return this.#edges;
		const edges = this.#edges = new Map(), { checker } = this, typeOf = node => checker.getTypeAtLocation(node);
		const link = (from, to, level = 0) => {
			if (from === to || level > 8) return;
			for (const a of parts(checker.getNonNullableType(from))) for (const b of parts(checker.getNonNullableType(to))) {
				const [left, right] = [a, b].map(hostOf);
				if (a === b || ![a, b].every(item => item.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) continue;
				const known = edges.get(left) ?? new Set(), isKnown = known.has(b);
				edges.set(left, known.add(right).add(b));
				if (isKnown) continue;
				const [given, taken] = [a, b].map(item => item.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(item) : []);
				const [call, place] = [a, b].map(item => item.getCallSignatures()[0]);
				if (given.length && given.length === taken.length) given.forEach((item, i) => link(item, taken[i], level + 1));
				// An Iterable<Handler> takes a list, a tuple or a Set. The Map of an Iterable<[string, Handler]> gives its keys and values.
				else if (given.length && taken.length) {
					const pair = given.length === 2 && checker.isTupleType(taken[0]) ? checker.getTypeArguments(taken[0]) : [];
					given.forEach((item, i) => link(item, pair[i] ?? taken[0], level + 1));
				}
				// menus.map(toButton) gives each record of menus to the parameter of toButton.
				else if (call && place) {
					link(call.getReturnType(), place.getReturnType(), level + 1);
					call.parameters.forEach((item, i) => place.parameters[i] && link(checker.getTypeOfSymbol(place.parameters[i]), checker.getTypeOfSymbol(item), level + 1));
				}
				else if (!call) for (const field of b.getProperties()) {
					const own = checker.getPropertyOfType(a, field.name);
					if (own && !field.declarations?.some(item => item.getSourceFile().isDeclarationFile)) link(checker.getTypeOfSymbol(own), checker.getTypeOfSymbol(field), level + 1);
				}
			}
		};
		// The copy is another record. It only has the same functions.
		const copy = (from, to) => { for (const a of parts(checker.getNonNullableType(from))) for (const b of parts(checker.getNonNullableType(to))) this.#copies.set(hostOf(a), (this.#copies.get(hostOf(a)) ?? new Set()).add(hostOf(b)).add(b)); };
		const itemOf = type => type.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type)[0] : undefined;
		const visit = node => {
			const place = ts.isExpressionNode(node) && checker.getContextualType(node);
			if (place) link(typeOf(node), place);
			// [a, { ...a, v: 2 }], b ? a : c and a ?? c show one type for all their records.
			if (ts.isArrayLiteralExpression(node)) {
				const list = typeOf(node), types = list.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(list) : [], isTuple = checker.isTupleType(list);
				node.elements.forEach((item, i) => { const to = types[isTuple ? i : 0]; if (to && !ts.isOmittedExpression(item)) link(ts.isSpreadElement(item) ? itemOf(typeOf(item.expression)) ?? to : typeOf(item), to); });
			} else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach(item => link(typeOf(item), typeOf(node)));
			else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind)) [node.left, node.right].forEach(item => link(typeOf(item), typeOf(node)));
			// if (b) return a; return { ...a, v: 2 };
			const fn = ts.isReturnStatement(node) && node.expression ? ts.findAncestor(node, ts.isFunctionLike) : ts.isArrowFunction(node) && !ts.isBlock(node.body) ? node : undefined;
			if (fn && !fn.type && !fn.asteriskToken) {
				const result = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn)), own = typeOf(node.expression ?? node.body);
				link(own, result);
				link(own, checker.getPromisedTypeOfPromise(result) ?? result);
			}
			// TypeScript shows no type of the place for the arguments of push(...items).
			if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments?.length) {
				const { parameters = [] } = checker.getResolvedSignature(node) ?? {}, last = parameters.at(-1), all = last?.valueDeclaration?.dotDotDotToken && checker.getTypeOfSymbolAtLocation(last, node);
				if (all) node.arguments.slice(parameters.length - 1).forEach(item => link(ts.isSpreadElement(item) ? typeOf(item.expression) : typeOf(item), ts.isSpreadElement(item) ? all : itemOf(all) ?? all));
			}
			// { ...menu } and const { size, ...rest } = menu copy the functions into another record.
			if (ts.isSpreadAssignment(node)) copy(typeOf(node.expression), typeOf(node.parent));
			else if (ts.isBindingElement(node) && node.dotDotDotToken && ts.isObjectBindingPattern(node.parent)) copy(typeOf(node.parent), typeOf(node.name));
			else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'assign') node.arguments.slice(1).forEach(item => copy(typeOf(item), typeOf(node.arguments[0])));
			// for (h of menus)
			else if (ts.isForOfStatement(node) && !ts.isVariableDeclarationList(node.initializer)) parts(typeOf(node.expression)).map(itemOf).forEach(item => item && link(item, typeOf(node.initializer)));
			ts.forEachChild(node, visit);
		};
		this.types.files.filter(file => !file.isDeclarationFile).forEach(visit);
		return edges;
	}
	#functions() {
		if (this.#all) return this.#all;
		const all = this.#all = [], find = node => {
			if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent)) && node.body) {
				const places = this.#thisReads(node.body);
				if (places.length) all.push({ node, places, nodes: new Set(), names: new Set(), hosts: new Set(), isOpen: false, isShared: false });
			}
			ts.forEachChild(node, find);
		};
		this.types.files.filter(file => !file.isDeclarationFile).forEach(find);
		for (const fn of all) this.#follow(fn);
		return all;
	}
	// The places of all functions that come out of a list, a Map, a Promise or an unknown call.
	#elsewhere() {
		if (this.#open) return this.#open;
		const open = this.#open = { nodes: new Set(), names: new Set() }, sources = [], isCode = node => this.#isCode(this.checker.getTypeAtLocation(node));
		const isOutside = declaration => !declaration || declaration.getSourceFile().isDeclarationFile;
		const isItem = node => ts.isBindingElement(node) ? !ts.isObjectBindingPattern(node.parent) || !!node.dotDotDotToken || !this.checker.getPropertyOfType(this.checker.getNonNullableType(this.checker.getTypeAtLocation(node.parent)), textOf(node.propertyName ?? node.name) ?? '') :
			ts.isVariableDeclaration(node) ? ts.isForOfStatement(node.parent.parent) : ts.isParameter(node) && this.#getsMore(node);
		const isOutsideName = node => isOutside(this.types.symbol(node)?.declarations?.[0]);
		const isSource = node => ts.isCallExpression(node) ? !this.#isFollowed(node) : ts.isElementAccessExpression(node) ? !ts.isStringLiteralLike(node.argumentExpression) :
			ts.isPropertyAccessExpression(node) ? isOutsideName(node.name) : ts.isIdentifier(node) ? ts.isExpressionNode(node) && isOutsideName(node) :
			ts.isAwaitExpression(node) || ts.isYieldExpression(node) || ts.isTaggedTemplateExpression(node);
		// o[key] = f can write each field of the record o. A list and a dictionary have no fields of their own.
		const writesAll = node => ts.isComputedPropertyName(node) ? ts.isPropertyAssignment(node.parent) && isCode(node.parent.initializer) && !(this.checker.getTypeAtLocation(node.expression).flags & (ts.TypeFlags.String | ts.TypeFlags.Number)) :
			ts.isElementAccessExpression(node) && ts.isAssignmentTarget(node) && !isKey(node.argumentExpression) && isCode(node) && !parts(this.checker.getNonNullableType(this.checker.getTypeAtLocation(node.expression))).every(part => this.checker.getIndexInfosOfType(part).length);
		// [f] = list and for (f of list) store into a name or a field. ({ f } = record) reads a field of that name.
		const targets = node => ts.isArrayLiteralExpression(node) && ts.isAssignmentTarget(node) ? node.elements.map(item => ts.isSpreadElement(item) ? item.expression : item) :
			ts.isForOfStatement(node) && !ts.isVariableDeclarationList(node.initializer) ? [node.initializer] :
			ts.isObjectLiteralExpression(node) && ts.isAssignmentTarget(node) ? node.properties.filter(item => !item.name || !this.checker.getPropertyOfType(this.checker.getNonNullableType(this.checker.getTypeAtLocation(node)), textOf(item.name) ?? '')).map(item => item.expression ?? item.initializer ?? item.name) : [];
		const visit = node => {
			for (const item of targets(node)) {
				const target = unwrap(ts.isBinaryExpression(item) ? item.left : item);
				if (!ts.isArrayLiteralExpression(target) && !ts.isObjectLiteralExpression(target) && isCode(target)) sources.push({ target });
			}
			if (ts.isBindingElement(node) || ts.isVariableDeclaration(node) || ts.isParameter(node) ? ts.isIdentifier(node.name) && isItem(node) && isCode(node.name) : isSource(node) && isCode(node)) sources.push(node);
			if (writesAll(node)) open.isAll = true;
			ts.forEachChild(node, visit);
		};
		this.types.files.filter(file => !file.isDeclarationFile).forEach(visit);
		if (open.isAll) open.nodes = open.names = { has: () => true };
		else this.#follow(open, sources);
		return open;
	}
	// #follow() knows the results of a named function.
	#isFollowed(call) {
		const callee = unwrap(call.expression), owner = ts.isIdentifier(callee) && this.types.symbol(callee)?.valueDeclaration;
		const fn = owner && (ts.isFunctionDeclaration(owner) ? owner.name && owner : ts.isVariableDeclaration(owner) && this.#constant(owner) && unwrap(owner.initializer));
		return !!fn && ts.isFunctionLike(fn) && !!fn.body && !fn.asteriskToken && !(ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Async);
	}
	// Whether #follow() misses an argument of this parameter, because some use of its function is not a plain call.
	#getsMore(node) {
		const fn = node.parent, isClass = ts.isConstructorDeclaration(fn) && ts.isClassDeclaration(fn.parent);
		if (ts.isSetAccessorDeclaration(fn)) return textOf(fn.name) === undefined;
		if (node.dotDotDotToken) return true;
		let at = fn;
		while (isWrapper(at.parent)) at = at.parent;
		const owner = isClass ? fn.parent : ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(at.parent) && this.#constant(at.parent) ? at.parent : undefined, symbol = owner?.name && ts.isIdentifier(owner.name) && this.types.symbol(owner.name);
		return !symbol || !this.#isOnlyCalled(symbol, isClass);
	}
	#isOnlyCalled(symbol, isClass, level = 0) {
		return level < 16 && this.#uses(symbol).every(use => {
			while (isWrapper(use.parent)) use = use.parent;
			const { parent } = use;
			if (isClass && ts.isExpressionWithTypeArguments(parent)) {
				const inner = parent.parent.parent, own = ts.isClassLike(inner) && inner.members.find(item => ts.isConstructorDeclaration(item) && item.body);
				// class B extends A { constructor(...args) { super(...args); } } calls the constructor of A here.
				const isPlain = node => (!ts.isCallExpression(node) || node.expression.kind !== Kind.SuperKeyword || this.#isKnownCall(node) && !node.arguments.some(ts.isSpreadElement)) && !ts.forEachChild(node, item => !isPlain(item));
				if (own) return isPlain(own.body);
				return ts.isInterfaceDeclaration(inner) || ts.isClassDeclaration(inner) && !!inner.name && this.#isOnlyCalled(this.types.symbol(inner.name), true, level + 1);
			}
			if (isClass && (ts.isPropertyAccessExpression(parent) || ts.isBinaryExpression(parent) && parent.operatorToken.kind === Kind.InstanceOfKeyword)) return true;
			return (isClass ? ts.isNewExpression(parent) : ts.isCallExpression(parent)) && parent.expression === use && this.#isKnownCall(parent) && !parent.arguments?.some(ts.isSpreadElement);
		});
	}
	#isKnownCall(call) {
		const { declaration } = this.checker.getResolvedSignature(call) ?? {}, callee = unwrap(call.expression), own = this.types.symbol(callee)?.valueDeclaration;
		return !!declaration?.body && (callee.kind === Kind.SuperKeyword || (ts.isNewExpression(call) ? !!own && ts.isClassDeclaration(own) : this.types.isOnlyBody(declaration, callee))) &&
			!(ts.isInJSFile(declaration) && /\barguments\b/.test(declaration.getText()));
	}
	// Every place that reads or writes a name, also after import { a as b } and as the lib.b or lib.default of a module.
	#uses(symbol) {
		if (this.#used.has(symbol)) return this.#used.get(symbol);
		const { names, imports } = this.#indexed(), texts = new Set([symbol.name, 'default', ...imports.filter(node => this.types.symbol(node) === symbol).map(node => node.text)]);
		const uses = [...texts].flatMap(text => names.get(text) ?? []).filter(node => {
			const { parent } = node;
			return !(parent.name === node && !ts.isPropertyAccessExpression(parent) && !ts.isShorthandPropertyAssignment(parent) || parent.propertyName === node || ts.isPartOfTypeNode(node) || ts.isTypeQueryNode(parent)) && this.types.symbol(node) === symbol;
		});
		this.#used.set(symbol, uses);
		return uses;
	}
	#thisReads(body) {
		const found = [], read = node => {
			// The method of a literal in the body has a this of its own.
			if (ts.isMethodDeclaration(node) || ts.isAccessor(node)) return read(node.name);
			if (node.kind === Kind.ThisKeyword) found.push(node);
			if (!ts.isFunctionDeclaration(node) && !ts.isFunctionExpression(node) && !ts.isClassLike(node)) ts.forEachChild(node, read);
		};
		read(body);
		return found;
	}
	// The T of a generic function is another type in each call.
	#isOpenType(type, isOpen = () => true, seen = new Set()) {
		if (seen.has(type)) return false;
		seen.add(type);
		const { flags } = type, inner = item => !!item && this.#isOpenType(item, isOpen, seen);
		if (flags & ts.TypeFlags.TypeParameter) return isOpen(type);
		if (flags & (ts.TypeFlags.Index | ts.TypeFlags.IndexedAccess | ts.TypeFlags.Conditional | ts.TypeFlags.Substitution)) return isOpen(type);
		if (type.isUnionOrIntersection()) return type.types.some(inner);
		if (!(flags & ts.TypeFlags.Object)) return false;
		return !!type.aliasTypeArguments?.some(inner) || !!(type.objectFlags & ts.ObjectFlags.Reference) && this.checker.getTypeArguments(type).some(inner) ||
			type.getCallSignatures().some(item => inner(item.getReturnType()) || item.parameters.some(part => inner(this.checker.getTypeOfSymbol(part)))) ||
			!!(type.objectFlags & (ts.ObjectFlags.Anonymous | ts.ObjectFlags.Mapped)) && type.getProperties().some(item => inner(this.checker.getTypeOfSymbol(item)));
	}
	#isCode(type) { return parts(this.checker.getNonNullableType(type)).some(part => part.getCallSignatures().length > 0 || isVariable(part)); }
	// A list of texts never delivers a function that returns a number, and a caller never leaves out an argument.
	#accepts(type, { node }) {
		const kindOf = result => result.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined) ? 'void' :
			[['text', ts.TypeFlags.StringLike], ['test', ts.TypeFlags.BooleanLike], ['number', ts.TypeFlags.NumberLike]].find(([, flags]) => parts(result).every(part => part.flags & flags || part.isIntersection() && part.types.some(item => item.flags & flags)))?.[0];
		const needed = ts.isInJSFile(node) ? 0 : node.parameters.filter(item => !item.questionToken && !item.initializer && !item.dotDotDotToken && textOf(item.name) !== 'this').length;
		const own = kindOf(this.checker.getSignatureFromDeclaration(node).getReturnType()), all = parts(this.checker.getNonNullableType(type));
		return all.some(isVariable) || all.flatMap(part => part.getCallSignatures()).some(item => {
			const kind = kindOf(item.getReturnType());
			return (item.parameters.length >= needed || item.declaration?.parameters.some(part => part.dotDotDotToken)) && (kind === 'void' || !kind || !own || kind === own);
		});
	}
	// The places of the program that can read a name.
	#indexed() {
		if (this.#index) return this.#index;
		const index = this.#index = { names: new Map(), members: new Map(), computed: [], imports: [], copies: [] };
		const add = (map, key, node) => map.has(key) ? map.get(key).push(node) : map.set(key, [node]);
		const visit = node => {
			if (ts.isIdentifier(node)) add(index.names, node.text, node);
			if (ts.isPropertyAccessExpression(node)) add(index.members, node.name.text, node);
			else if (ts.isElementAccessExpression(node)) textOf(node.argumentExpression) === undefined || ts.isIdentifier(node.argumentExpression) ? index.computed.push(node) : add(index.members, textOf(node.argumentExpression), node);
			else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
				if (node.dotDotDotToken) index.copies.push(node.name);
				else textOf(node.propertyName ?? node.name) === undefined ? index.computed.push(node) : add(index.members, textOf(node.propertyName ?? node.name), node);
			}
			else if (ts.isSetAccessorDeclaration(node) && textOf(node.name) !== undefined) add(index.members, textOf(node.name), node);
			else if (ts.isSpreadAssignment(node)) index.copies.push(node.expression);
			else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isAssignmentTarget(node.parent)) textOf(node.name) === undefined ? index.computed.push(node) : add(index.members, textOf(node.name), node);
			else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'assign') index.copies.push(...node.arguments.slice(1));
			else if ((ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isExportSpecifier(node)) && node.name) index.imports.push(node.name);
			ts.forEachChild(node, visit);
		};
		this.types.files.filter(file => !file.isDeclarationFile).forEach(visit);
		return index;
	}
	#follow(fn, sources) {
		const holders = new Set(), symbolOf = node => this.types.symbol(node), open = () => { fn.isOpen = true; };
		const holder = symbol => {
			if (!symbol) return open();
			if (holders.has(symbol)) return;
			holders.add(symbol);
			for (const node of this.#uses(symbol)) read(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node);
		};
		// x ??= y reads its target as well.
		const read = node => {
			let at = node;
			while (isWrapper(at.parent)) at = at.parent;
			if (ts.isAssignmentTarget(node)) { if (ts.isBinaryExpression(at.parent) && logicalStores.has(at.parent.operatorToken.kind)) value(at.parent); }
			else value(node);
		};
		// After a test for null TypeScript shows no function in a variable or field.
		const typed = (node, next) => {
			const symbol = !this.#isCode(this.checker.getTypeAtLocation(node)) && this.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : ts.isElementAccessExpression(node) ? node.argumentExpression : node);
			if (symbol === false || symbol && this.#isCode(this.checker.getTypeOfSymbol(symbol))) next();
		};
		const member = node => {
			const record = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node.expression : ts.isBindingElement(node) ? node.parent : undefined;
			if (record && !this.#suits(record, fn)) return;
			if (ts.isBindingElement(node)) { if (ts.isIdentifier(node.name)) typed(node.name, () => holder(symbolOf(node.name))); }
			else if (ts.isShorthandPropertyAssignment(node)) typed(node.name, () => holder(symbolOf(node.name)));
			else if (ts.isPropertyAssignment(node)) store(node.initializer);
			else if (ts.isSetAccessorDeclaration(node)) node.parameters.forEach(declared);
			else typed(node, () => read(node));
		};
		// Records of these types hold the function under this name.
		const name = (text, record) => {
			if (text === undefined) return open();
			const { members, computed } = this.#indexed(), isFirst = !fn.names.size, isKnown = fn.names.has(text), before = fn.hosts?.size;
			if (fn.hosts) record ? parts(this.checker.getNonNullableType(this.checker.getTypeAtLocation(record))).forEach(type => fn.hosts.add(hostOf(type))) : fn.hosts.isAll = true;
			if (isKnown && before === fn.hosts?.size) return;
			fn.names.add(text);
			fn.suits?.clear();
			members.get(text)?.forEach(member);
			if (isFirst) computed.forEach(member);
		};
		const store = target => {
			target = unwrap(target);
			if (ts.isBinaryExpression(target)) return store(target.left);
			if (ts.isIdentifier(target)) return holder(symbolOf(target));
			fn.isShared = true;
			if (ts.isPropertyAccessExpression(target)) return name(target.name.text, target.expression);
			// l[0] = f gives the function to each reader of the list.
			const isList = type => parts(this.checker.getNonNullableType(type)).some(part => this.checker.getIndexInfosOfType(part).length > 0);
			if (ts.isElementAccessExpression(target) && isKey(target.argumentExpression) && !isList(this.checker.getTypeAtLocation(target.expression))) return name(target.argumentExpression.text, target.expression);
			open();
		};
		const argument = (call, node) => {
			const position = call.arguments.indexOf(node);
			if (!this.#isKnownCall(call) || call.arguments.slice(0, position).some(ts.isSpreadElement)) return open();
			const formal = this.checker.getResolvedSignature(call).declaration.parameters.filter(item => textOf(item.name) !== 'this')[position];
			if (formal?.dotDotDotToken) return open();
			if (formal) declared(formal);
		};
		const declared = node => {
			// constructor(private show: () => string) makes a field as well.
			if (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent)) fn.isShared = true, name(textOf(node.name)), this.checker.getSymbolsOfParameterPropertyDeclaration(node, node.name.text).forEach(holder);
			else if (ts.isIdentifier(node.name)) holder(symbolOf(node.name));
		};
		const calls = nodes => nodes.forEach(node => {
			while (isWrapper(node.parent)) node = node.parent;
			ts.isCallExpression(node.parent) && node.parent.expression === node ? value(node.parent) : open();
		});
		const result = inner => {
			if (ts.isGetAccessorDeclaration(inner)) return name(textOf(inner.name));
			if (inner.asteriskToken || ts.getCombinedModifierFlags(inner) & ts.ModifierFlags.Async) return open();
			let at = inner;
			while (isWrapper(at.parent)) at = at.parent;
			const owner = ts.isFunctionDeclaration(inner) ? inner : ts.isVariableDeclaration(at.parent) && at.parent.parent.flags & ts.NodeFlags.Const ? at.parent : undefined, symbol = owner?.name && ts.isIdentifier(owner.name) && symbolOf(owner.name);
			if (!symbol) return open();
			calls(this.#uses(symbol));
		};
		const value = node => {
			if (fn.nodes.has(node)) return;
			fn.nodes.add(node);
			const { parent } = node;
			if (isWrapper(parent)) return value(parent);
			if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
				if (parent.initializer !== node) return;
				if (unwrap(node) !== fn.node || ts.isPropertyDeclaration(parent)) fn.isShared = true;
				return name(textOf(parent.name), ts.isPropertyAssignment(parent) ? parent.parent : undefined);
			}
			if (ts.isShorthandPropertyAssignment(parent)) {
				if (parent.objectAssignmentInitializer === node) return holder(symbolOf(parent.name));
				fn.isShared = true;
				return name(parent.name.text, parent.parent);
			}
			if (ts.isVariableDeclaration(parent) || ts.isBindingElement(parent) || ts.isParameter(parent)) return parent.initializer === node ? declared(parent) : undefined;
			if (ts.isConditionalExpression(parent)) return parent.condition === node ? undefined : value(parent);
			if (ts.isBinaryExpression(parent)) {
				const { kind } = parent.operatorToken, isRight = parent.right === node;
				if (isRight && (kind === Kind.EqualsToken || logicalStores.has(kind))) return store(parent.left), value(parent);
				if ([Kind.BarBarToken, Kind.QuestionQuestionToken].includes(kind) || isRight && [Kind.AmpersandAmpersandToken, Kind.CommaToken].includes(kind)) return value(parent);
				return;
			}
			if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return parent.expression === node ? undefined : argument(parent, node);
			if (ts.isReturnStatement(parent)) return result(ts.findAncestor(parent, ts.isFunctionLike));
			if (ts.isArrowFunction(parent)) return result(parent);
			if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) return fn.isShared = true, name(textOf(parent.parent.name));
			if (!isUsedHere(parent)) open();
		};
		if (sources) sources.forEach(node => node.target ? store(node.target) : ts.isBindingElement(node) || ts.isVariableDeclaration(node) || ts.isParameter(node) ? declared(node) : value(node));
		else if (ts.isMethodDeclaration(fn.node)) name(textOf(fn.node.name), fn.node.parent);
		else if (ts.isFunctionDeclaration(fn.node)) fn.node.name ? holder(symbolOf(fn.node.name)) : open();
		else value(fn.node);
	}
}
