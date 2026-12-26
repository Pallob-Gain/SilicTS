// SilicTS proof that a list or record has no other name yet. Project license not selected.
import ts from 'typescript';
import { FieldStores } from './field-stores.mjs';
import { isProjected } from './numeric-constructors.mjs';
import { isScriptRead } from './script-numbers.mjs';

const unwrap = node => { while (node && ts.isParenthesizedExpression(node) && !isScriptRead(node)) node = node.expression; return node; };
const arms = value => value.kind === 'union' ? value.items : [value];
const isAssignment = ({ operatorToken: { kind } }) => kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
const isAbsent = item => item.kind === 'null' || item.kind === 'undefined';
const present = value => arms(value).filter(item => !isAbsent(item));
const isList = item => item.kind === 'array' || item.kind === 'tuple';
// These hand each element to the callback alone. Their result does not hold it.
const visitors = new Set(['forEach', 'map', 'some', 'every', 'findIndex']);
// These give back no other name of the list that they read or change.
const readers = new Set([...visitors, 'join', 'includes', 'indexOf', 'lastIndexOf', 'at', 'slice', 'concat', 'filter', 'find', 'reduce', 'push', 'pop', 'shift', 'unshift']);

/**
 * A place that can store more than a value holds, such as (i32 | null)[] for
 * [1, 2], accepts only a value that no other name reaches. A repaired name would
 * otherwise read the null as an i32. This class follows an expression to the
 * literals and constructors that make its value.
 */
export class NewValues {
	constructor(types) { this.types = types; this.checker = types.checker; this.stores = new FieldStores(types); }
	#find(place, levels) {
		// levels: how much of the value is new. keys: the names in its records, by level.
		// hides: a written type on the way can leave out one of these names.
		// at: the path from the place to the expression, and how many containers around the value lie between them (outer).
		// names: how many names are on the way. read: what another name of a new part still reads, with the path to a field and its type there.
		const made = { place, keys: new Map(), deepest: -1, steps: 0, names: 0, hides: false, read: [], at: { path: [], outer: 0 } };
		made.levels = Math.min(levels(made), made.deepest + 1);
		return made;
	}
	/** What this expression makes for a place of the given type. */
	expression(node, place) {
		let at = node;
		while (ts.isParenthesizedExpression(at.parent)) at = at.parent;
		// const u = last = { v: 5 } gives the record a second name.
		const isNamed = ts.isBinaryExpression(at.parent) && at.parent.right === at && isAssignment(at.parent) && !ts.isExpressionStatement(at.parent.parent);
		return this.#find(place, made => isNamed ? 0 : this.#levels(node, made, 0));
	}
	/** What each call of this function makes. */
	result(fn, place) { return this.#find(place, made => this.#results(fn, made, 0, { fn })); }
	/** What each element of this list holds. */
	element(list) { return this.#find(undefined, made => this.#levels(list, made, -1) - 1); }
	/** Whether a value fits its place, or why not. find() says how much of the value is new. */
	placed(value, place, find, path = '', state = new Set(), isShown = true) {
		if (isShown) value = this.types.compared(value, place);
		const fits = item => this.types.assignable(item, place, new Set(state), path), issue = fits(value);
		if (!issue) return;
		const made = find();
		return made.levels ? fits(this.renewed(value, made)) ?? (this.#keeps(place, made) ? undefined : issue) : issue;
	}
	/** The value with its new parts marked. */
	renewed(value, made) {
		const names = new Map(), isRecord = item => item.kind === 'object' && !item.nativeOrigin && !item.classType;
		const inner = item => item.items ?? (['Set', 'Map'].includes(item.nativeOrigin) ? item.args : []);
		const keysOf = item => new Set([...item.type?.getProperties().map(property => property.name) ?? [], ...item.fields?.keys() ?? []]);
		const visit = (item, depth) => {
			if (depth > made.deepest || depth >= made.levels) return;
			if (item.kind === 'union') return item.items.forEach(part => visit(part, depth));
			if (this.types.isPromise(item)) return item.args.forEach(part => visit(part, depth));
			for (const part of inner(item)) visit(part, depth + 1);
			if (!isRecord(item)) return;
			const own = keysOf(item), others = names.get(depth);
			names.set(depth, !others ? own : made.hides ? new Set([...own].filter(name => others.has(name))) : new Set([...own, ...others]));
			for (const name of own) {
				const field = depth < made.deepest && this.types.property(item, name);
				if (field) visit(field.value, depth + 1);
			}
		};
		visit(value, 0);
		// A declared type or a spread can hide a key of the literal.
		const isExact = depth => made.keys.has(depth) && [...made.keys.get(depth)].every(name => names.get(depth)?.has(name));
		const mark = (item, depth) => {
			if (depth > made.deepest || depth >= made.levels) return item;
			if (item.kind === 'union') return { ...item, items: item.items.map(part => mark(part, depth)) };
			if (this.types.isPromise(item)) return { ...item, args: item.args.map(part => mark(part, depth)) };
			const next = part => mark(part, depth + 1), result = { ...item, isNew: true };
			if (item.items) result.items = item.items.map(next);
			if (['Set', 'Map'].includes(item.nativeOrigin)) result.args = item.args.map(next);
			if (!isRecord(item)) return result;
			if (isExact(depth)) result.isExact = true;
			const fields = item.fields ?? (depth < made.deepest && depth + 1 < made.levels ? new Map([...keysOf(item)].map(name => [name, this.types.property(item, name)]).filter(([, field]) => field)) : undefined);
			if (fields) result.fields = new Map([...fields].map(([name, field]) => [name, { ...field, value: next(field.value) }]));
			return result;
		};
		return mark(value, 0);
	}
	/** Whether another name of the record still finds what its type promises. */
	#keeps(place, { read }) {
		const fits = (a, b) => !this.types.assignable(a, b, new Set(['existing record'])), isRecord = part => part.kind === 'object' && !part.nativeOrigin && !this.types.isPromise(part);
		return read.every(({ at, path, type, isLength, isOpen, isPlace }) => {
			const places = present(this.#spot(place, at));
			if (!path.length && isLength) return true;
			if (places.some(part => !isRecord(part) && (isOpen || part.kind !== 'array' || typeof path[0] !== 'number') || part.type && isRecord(part) && this.checker.getIndexInfosOfType(part.type).length)) return false;
			// The other place stores its own values into the same field.
			if (isPlace) return this.#names(type).every(name => places.every(part => {
				const [field, own] = [type, part].map(item => this.types.property(item, name)), items = own ? arms(this.#optional(field)).filter(item => this.stores.holds(name, item)) : [];
				return !items.length || fits(this.types.union(items), this.#optional(own));
			}));
			// Nobody knows the type of this other name. It must not find a value in a field that it does not show.
			if (isOpen) return places.every(part => this.#names(part).every(name => arms(type).every(item => this.types.property(item, name)) || !this.stores.any(name)));
			// A place without the x of its size can store a size without x.
			let items = places.filter(part => this.#inside(part, path[0])), isKept = true, all, stored;
			if (!items.length) return true;
			for (const name of path) {
				const found = present({ kind: 'union', items }).map(part => this.#inside(part, name)), isNamed = typeof name === 'string', isFirst = isKept;
				all = arms(this.types.union([...found.filter(Boolean).map(item => item.value), ...!found.length || found.some(item => !item || item.optional) ? [{ kind: 'undefined' }] : []]));
				// A field keeps the value of its literal as long as nothing stores another one.
				items = isFirst && isNamed ? all.filter(item => !isAbsent(item) || this.stores.holds(name, item)) : all;
				stored = isFirst && isNamed ? items.filter(item => this.stores.holds(name, item)) : items;
				isKept &&= isNamed && !this.stores.holds(name, { kind: 'object' });
			}
			if (isLength) return items.every(isList);
			if (this.#isPlain(type) || arms(type).every(item => item.type?.getCallSignatures().length)) return !stored.length || fits(this.types.union(stored), type);
			// A place with another optional field inside of the field would add it for this name too.
			return !!items.length && fits(this.types.union(items), type) && fits(this.types.alias(type), this.types.union(all));
		});
	}
	/** The part of a place at this path. */
	#spot(place, path) { return path.reduce((item, key) => this.types.union(present(item).map(part => this.#inside(part, key)?.value ?? { kind: 'undefined' })), place); }
	// One element or field of the values that a type describes.
	#inside(part, key) {
		if (isList(part)) { const value = typeof key === 'number' && this.types.element(part, key); return value ? { value } : undefined; }
		if (['Set', 'Map'].includes(part.nativeOrigin)) return part.args[Number(part.nativeOrigin === 'Map' && key === 1)] && { value: part.args[Number(part.nativeOrigin === 'Map' && key === 1)] };
		if (typeof key === 'string') return this.types.property(part, key);
		// new Map() takes any Iterable of pairs.
		const value = part.symbol?.name === 'Iterable' && this.types.trustedIntrinsics.has(part.symbol) && this.types.element(part);
		return value ? { value } : undefined;
	}
	#optional(field) { return field.optional ? this.types.union([field.value, { kind: 'undefined' }]) : field.value; }
	#names(item) { return [...new Set([...item.type?.getProperties().map(field => field.name) ?? [], ...item.fields?.keys() ?? []])]; }
	/** Follow an element of the current expression. */
	#under(made, key, follow, outer = 0) {
		const before = made.at;
		made.at = before && { path: before.outer || outer ? before.path : [...before.path, key], outer: Math.max(0, before.outer - 1) + outer };
		try { return follow(); }
		finally { made.at = before; }
	}
	// An existing list or record that has the type of its place needs no proof.
	#isFitting(node, made, isSpread) {
		if (!made.place || !made.at || made.at.outer || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) return false;
		const [value, place] = [this.types.expression(node), this.#spot(made.place, made.at.path)].map(item => isSpread ? this.types.element(item) : item);
		return !!value && !!place && !this.types.assignable(value, place, new Set(['existing record']));
	}
	#isPlain(type) { return type.kind === 'union' ? type.items.every(item => this.#isPlain(item)) : this.types.isScalar(type); }
	#levels(node, made, depth, frame) {
		node = unwrap(node);
		// The T of a generic function can be a list that somebody else holds.
		const described = this.types.type(this.checker.getTypeAtLocation(node));
		if (this.#isPlain(described)) return Infinity;
		if (++made.steps > 5000) return 0;
		const follow = (item, at = depth) => this.#levels(item, made, at, frame);
		// The expression makes a list or record with these parts.
		const make = (...parts) => { made.deepest = Math.max(made.deepest, depth); return 1 + Math.min(...parts); };
		if (ts.isArrayLiteralExpression(node))
			return make(...node.elements.map((item, i) => ts.isSpreadElement(item) ? this.#isFitting(item.expression, made, true) ? Infinity : Math.max(0, this.#copied(item.expression, made, depth, frame)) :
				this.#under(made, i, () => this.#isFitting(item, made) ? Infinity : follow(item, depth + 1))));
		if (ts.isObjectLiteralExpression(node)) {
			// A copied method and a setter can read or store a field of the record.
			const isOther = part => ts.isMethodSignature(part) || ts.isSetAccessorDeclaration(part) || (ts.isMethodDeclaration(part) || ts.isAccessor(part)) && part.parent !== node;
			if (this.checker.getTypeAtLocation(node).getProperties().some(item => item.declarations?.some(isOther)) || !this.#readsThis(node, made)) return 0;
			const keys = made.keys.get(depth) ?? new Set();
			made.keys.set(depth, keys);
			return make(...node.properties.map(item => {
				const key = item.name && !ts.isComputedPropertyName(item.name) ? item.name.text : undefined, part = ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) && item.name;
				keys.add(key);
				if (ts.isMethodDeclaration(item) || ts.isGetAccessorDeclaration(item)) return Infinity;
				return part ? this.#under(made, key, () => this.#isFitting(part, made) ? Infinity : follow(part, depth + 1)) : 0;
			}));
		}
		const choices = ts.isConditionalExpression(node) ? [node.whenTrue, node.whenFalse] :
			ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind) ? [node.left, node.right] : [];
		if (choices.length) return Math.min(...choices.map(item => this.#isFitting(item, made) ? Infinity : follow(item)));
		if (ts.isAsExpression(node) && !isProjected(node.type)) made.hides = true;
		if (ts.isAwaitExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return follow(node.expression);
		if (ts.isIdentifier(node)) return this.#name(node, made, depth, frame);
		if (ts.isPropertyAccessExpression(node)) {
			const getter = this.types.symbol(node.name)?.declarations?.find(ts.isGetAccessorDeclaration);
			if (getter) return getter.body && this.types.isOnlyBody(getter, node) ? this.#results(getter, made, depth, { fn: getter, parent: frame }) : 0;
			return this.#part(node.expression, [node.name.text], made, depth, frame);
		}
		if (ts.isElementAccessExpression(node)) {
			const key = unwrap(node.argumentExpression);
			return this.#part(node.expression, [ts.isNumericLiteral(key) ? Number(key.text) : ts.isStringLiteral(key) ? key.text : undefined], made, depth, frame);
		}
		// run<{ a: i32 }>(() => ({ a: 1, w: 7 })) hides the w as well.
		if (node.typeArguments) made.hides = true;
		if (ts.isNewExpression(node)) {
			// new Map([['a', [level]]]) copies the values out of its list of pairs.
			const { nativeOrigin } = described, pairs = Number(nativeOrigin === 'Map');
			if (!['Set', 'Map'].includes(nativeOrigin)) return 0;
			if (!node.arguments?.length) return make(Infinity);
			const before = made.at;
			if (pairs && before) made.at = { ...before, outer: before.outer + 1 };
			const levels = follow(node.arguments[0], depth - pairs) - pairs;
			made.at = before;
			return Math.max(make(0), levels);
		}
		return ts.isCallExpression(node) ? this.#call(node, made, depth, frame) : 0;
	}
	// The elements that a new list takes from another one. A number or text in the copy has no second name.
	#copied(list, made, depth, frame) {
		const lists = present(this.types.type(this.checker.getTypeAtLocation(list)));
		if (lists.length && lists.every(item => { const element = isList(item) && this.types.element(item); return element && this.#isPlain(element); })) return Infinity;
		return this.#levels(list, made, depth, frame) - 1;
	}
	// One element or field of a value. A path starts outside.
	#part(source, path, made, depth, frame) {
		source = unwrap(source);
		if (!path.length) return this.#levels(source, made, depth, frame);
		const [key, ...rest] = path, isSpread = item => ts.isSpreadElement(item) || ts.isSpreadAssignment(item);
		if (typeof key === 'number' && ts.isArrayLiteralExpression(source) && source.elements[key] && !source.elements.some(isSpread))
			return this.#part(source.elements[key], rest, made, depth, frame);
		if (typeof key === 'string' && ts.isObjectLiteralExpression(source) && !source.properties.some(isSpread)) {
			const item = source.properties.findLast(property => property.name && !ts.isComputedPropertyName(property.name) && property.name.text === key);
			if (item && ts.isPropertyAssignment(item)) return this.#part(item.initializer, rest, made, depth, frame);
			if (item && ts.isShorthandPropertyAssignment(item)) return this.#part(item.name, rest, made, depth, frame);
		}
		const { kind, nativeOrigin } = this.types.type(this.checker.getTypeAtLocation(source));
		if (typeof key === 'number' && !['array', 'tuple'].includes(kind)) return 0;
		// A Map gives pairs, but its values lie one level below the Map.
		const isPair = nativeOrigin === 'Map', skipped = path.length - Number(isPair);
		if (!skipped) return 0;
		const before = made.at;
		made.at = before && { ...before, outer: before.outer + skipped };
		const levels = this.#levels(source, made, depth - skipped, frame);
		made.at = before;
		return Math.max(0, levels - skipped);
	}
	#name(node, made, depth, frame) {
		const holder = this.types.symbol(node)?.valueDeclaration, path = [];
		let root = holder;
		for (; root && ts.isBindingElement(root); root = root.parent.parent) {
			if (root.dotDotDotToken || root.initializer) return 0;
			const isList = ts.isArrayBindingPattern(root.parent), keyOf = item => item.propertyName ?? item.name, key = keyOf(root), isPlain = item => ts.isIdentifier(item) || ts.isStringLiteral(item);
			// { a, a: b } gives one value two names.
			if (!isList && !root.parent.elements.every(item => item === root || item.dotDotDotToken || isPlain(keyOf(item)) && keyOf(item).text !== key.text)) return 0;
			if (!isList && !isPlain(key)) return 0;
			path.unshift(isList ? root.parent.elements.indexOf(root) : key.text);
		}
		let source, outer = frame;
		if (root && ts.isParameter(root)) {
			if (frame && root.parent !== frame.fn || root.dotDotDotToken || root.initializer) return 0;
			outer = frame?.parent;
			if (root.type && !isProjected(root.type)) made.hides = true;
			source = frame?.args?.get(root);
			if (!source) { source = this.#visited(root); path.unshift(undefined); }
		} else if (root && ts.isVariableDeclaration(root) && (!root.type || isProjected(root.type)) && root.parent.flags & ts.NodeFlags.Const) {
			// Each call returns the same constant if it belongs to the code around the function.
			if (root.parent.parent.modifiers?.length || frame && ts.findAncestor(root, ts.isFunctionLike) !== frame.fn) return 0;
			const loop = root.parent.parent;
			source = root.initializer;
			if (!source && ts.isForOfStatement(loop) && !loop.awaitModifier) { source = loop.expression; path.unshift(undefined); }
		}
		if (!source) return 0;
		const others = this.#otherUses(node, holder), { length } = made.read;
		made.names++;
		// Another round of a loop or another call can find the same record in rows or box.r.
		let isNew;
		const isFresh = () => {
			const probe = { ...made, place: undefined, keys: new Map(), read: [], names: 0 };
			if (isNew === undefined) this.#part(source, [...path], probe, depth, outer);
			return isNew ??= !probe.names;
		};
		if (others.length && (!others.every(use => this.#isHarmless(use, made, !frame && this.#isEarlier(use, node, holder) && isFresh(), node, holder)))) {
			// Nothing of this value is new, so its other names do not matter.
			made.read.length = length;
			return 0;
		}
		return this.#part(source, path, made, depth, outer);
	}
	// The new list whose elements this parameter of a callback receives.
	#visited(parameter) {
		const fn = parameter.parent, call = fn.parent;
		if (!ts.isCallExpression(call) || call.arguments[0] !== fn || fn.parameters[0] !== parameter || fn.parameters.length > 2 || fn.parameters.some(item => item.dotDotDotToken)) return;
		return visitors.has(this.listMethod(call)) ? call.expression.expression : undefined;
	}
	#otherUses(use, holder) {
		const symbol = this.types.symbol(use), { text } = use, found = [], visit = node => {
			if (!ts.isIdentifier(node)) return ts.forEachChild(node, visit);
			if (node.text === text && node !== use && node !== holder.name &&
				(ts.isExportSpecifier(node.parent) || (ts.isShorthandPropertyAssignment(node.parent) ? this.checker.getShorthandAssignmentValueSymbol(node.parent) : this.types.symbol(node)) === symbol)) found.push(node);
		};
		visit(holder.getSourceFile());
		return found;
	}
	// Whether a use always runs before the expression gets its place, and never again for the same value.
	#isEarlier(use, node, holder) {
		const owner = item => ts.findAncestor(item.parent, at => ts.isSourceFile(at) || ts.isFunctionLike(at) || ts.isPropertyDeclaration(at) || ts.isClassStaticBlockDeclaration(at));
		const within = at => at.pos <= holder.pos && holder.end <= at.end && !(ts.isForStatement(at) && holder.end <= at.initializer?.end);
		// const { size = r.n } = add(r) and [l[r.n]] = [add(r)] read the target after the call. A label of a switch runs before the code above it.
		const common = ts.findAncestor(use, at => at.pos <= node.pos && node.end <= at.end);
		if (ts.isVariableDeclaration(common) || ts.isForOfStatement(common) || ts.isParameter(common) || ts.isBindingElement(common) || ts.isCaseBlock(common) ||
			ts.isBinaryExpression(common) && isAssignment(common) && [ts.SyntaxKind.ArrayLiteralExpression, ts.SyntaxKind.ObjectLiteralExpression].includes(unwrap(common.left).kind)) return false;
		return use.end <= node.pos && owner(use) === owner(node) && owner(holder) === owner(node) && !ts.findAncestor(node, at => at === owner(node) ? 'quit' : ts.isIterationStatement(at, false) && at.pos <= use.pos && !within(at));
	}
	// Another use of a new record can read fields that the place does not change,
	// or give the record to a place that adds no other field.
	#isHarmless(use, made, isEarlier, node, holder) {
		if (!made.place || !made.at) return false;
		let { parent } = use;
		for (; ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent); parent = parent.parent) use = parent;
		if (this.#isAsked(use, parent)) return true;
		const { checker } = this, { path: at, outer } = made.at, exact = node => this.types.expression(node), typeAt = node => this.types.type(checker.getTypeAtLocation(node)), isPlain = node => this.#isPlain(typeAt(node));
		const add = item => !!made.read.push({ at, path: [], ...item }), reads = (path, type) => add({ path, type }), records = present(typeAt(use)), isStored = item => ts.isBinaryExpression(item.parent) && item.parent.left === item && item.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
		if (records.every(isList)) {
			if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'length') return !isStored(parent) && !ts.isPostfixUnaryExpression(parent.parent) && add({ isLength: true });
			// The place has not got the list yet, and nothing of the list is another list or record.
			if (!outer && isEarlier && records.every(item => item.kind === 'array' && this.#isPlain(this.types.element(item)))) {
				if (ts.isElementAccessExpression(parent) && parent.expression === use || ts.isSpreadElement(parent)) return true;
				if (ts.isForOfStatement(parent) && parent.expression === use) return parent.end <= node.pos;
				if (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent) && parent.parent.expression === parent && readers.has(this.listMethod(parent.parent)))
					return parent.parent.arguments.every(item => !typeAt(item).type?.getCallSignatures().length || this.functionOf(item)?.parameters.length < (parent.name.text === 'reduce' ? 4 : 3) && !this.functionOf(item).parameters.some(item => item.dotDotDotToken));
			}
		}
		if (outer) return false;
		const isRecord = item => item.kind === 'object' && !item.nativeOrigin && !item.classType && !this.types.isPromise(item) && !item.type?.getCallSignatures().length;
		const whole = checker.getTypeAtLocation(holder.name), isNarrowed = checker.getTypeAtLocation(use) !== whole, all = present(this.types.type(whole));
		const typesOf = (parts, name) => parts.map(record => { const field = this.types.property(record, name); return this.types.union([...field ? [field.value] : [], ...!field || field.optional ? [{ kind: 'undefined' }] : []]); });
		const isMixed = (parts, name) => typesOf(parts, name).some((type, i, [first]) => this.types.assignable(type, first) || this.types.assignable(first, type));
		// if (r.kind === 'a') tells TypeScript the type of r.v. Then each record has to keep the fields that tell it.
		const tie = name => new Set(whole.isUnion() ? whole.types.flatMap(item => item.getProperties().map(field => field.name)) : []).forEach(other => {
			if (other !== name && isMixed(all, other)) typesOf(all, other).forEach(type => reads([other], type));
		});
		// Another name with this type can read each field.
		const shows = type => {
			const parts = present(type), isOther = item => !isRecord(item) || item.type && checker.getIndexInfosOfType(item.type).length;
			if (parts.length && parts.every(item => item.kind === 'array')) return parts.every(item => reads([0], this.types.element(item)));
			if (parts.some(isOther)) return false;
			return [...new Set(parts.flatMap(item => this.#names(item)))].every(name => isMixed(parts, name) ? typesOf(parts, name).every(type => reads([name], type)) : reads([name], this.types.union(typesOf(parts, name))));
		};
		if (records.every(isRecord) && ts.isPropertyAccessExpression(parent)) {
			const path = [parent.name.text];
			// The size.w of a record reads nothing else of its size.
			let at = parent;
			for (; ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at && !at.parent.questionDotToken && arms(typeAt(at)).every(isRecord); at = at.parent) path.push(at.parent.name.text);
			const isLength = ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at && at.parent.name.text === 'length' && arms(typeAt(at)).every(isList);
			if (isEarlier && (isPlain(at) || isLength)) return true;
			if (isLength) return add({ path, isLength });
			// The test of a field shows one record of a union. A test after the change still finds the right one.
			const declared = path.reduce((type, name) => { const member = type && checker.getPropertyOfType(type, name); return member && checker.getTypeOfSymbol(member); }, whole);
			// TypeScript shows only number for the 0 of a { hits: 0, run }.
			const own = path.reduce((item, name) => item && this.types.property(item, name)?.value, exact(use)), numbers = own && arms(own).filter(item => item.kind === 'native');
			const stored = type => numbers?.length ? this.types.union(arms(type).flatMap(item => item.kind === 'number' && item.literal === undefined ? numbers : [item])) : type;
			// A store reads nothing. The place accepts each value that the record can hold.
			if (isStored(at) && path.length === 1 && declared) return arms(this.types.type(declared)).every(item => !['number', 'native'].includes(item.kind)) || reads(path, stored(this.types.type(declared)));
			if (declared && this.types.narrowing?.isTested(at, declared)) return reads(path, stored(this.types.type(declared)));
			if (isNarrowed) tie(path[0]);
			return reads(path, stored(typeAt(at)));
		}
		if (records.every(isRecord) && ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
			const { elements } = parent.name;
			if (elements.some(item => item.dotDotDotToken || !ts.isIdentifier(item.propertyName ?? item.name))) return false;
			const names = elements.filter(item => !(isEarlier && ts.isIdentifier(item.name) && isPlain(item.name))).map(item => (item.propertyName ?? item.name).text), parts = present(exact(use));
			// A test of the kind in const { kind, v } = r shows TypeScript the type of v as well.
			const isTied = names.filter(name => isMixed(records, name)).length > 1;
			if (isNarrowed && names.length) tie();
			return names.every(name => isTied ? typesOf(records, name).every(type => reads([name], type)) : reads([name], this.types.union(typesOf(parts.every(item => this.types.property(item, name)) ? parts : records, name))));
		}
		// A copy that was made before has its own fields.
		if (ts.isSpreadAssignment(parent)) return isEarlier && checker.getTypeAtLocation(use).getProperties().every(item => this.#isPlain(this.types.type(checker.getTypeOfSymbol(item)))) || shows(exact(use));
		if (ts.isExportSpecifier(use.parent) || ts.isExportAssignment(parent)) return false;
		const owner = ts.findAncestor(parent, ts.isFunctionLike), isResult = ts.isReturnStatement(parent) || ts.isArrowFunction(parent) && parent.body === use;
		// JSON.stringify(r) reads what the record holds.
		if (ts.isCallExpression(parent) && this.#isText(parent)) return true;
		// The body of a function without a written type shows the record itself. A search for the result comes back to this name.
		const written = owner?.type && !isProjected(owner.type) && owner.type;
		if (isResult && !written && !checker.getContextualType(use)) return !!owner && !owner.asteriskToken && (!isNarrowed || (tie(), true)) && shows(exact(use));
		const known = isResult && written ? checker.getAwaitedType(checker.getTypeFromTypeNode(written)) : checker.getContextualType(use), isArgument = (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(use);
		const isTyped = isArgument || isResult || ts.isYieldExpression(parent) || ts.isVariableDeclaration(parent) && !!parent.type && !isProjected(parent.type) ||
			ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === use && ts.isExpressionStatement(parent.parent);
		const type = known && !(known.flags & ts.TypeFlags.Any) ? checker.getNonNullableType(known) : isArgument && this.#rest(use, parent);
		if (!type) return !isTyped && (!isNarrowed || (tie(), true)) && shows(exact(use)) && add({ type: exact(use), isOpen: true });
		if (type.flags & ts.TypeFlags.TypeParameter) return false;
		// The result of a satisfies or of an assignment inside of an expression still has the type of the record.
		if (!isTyped && !shows(exact(use))) return false;
		if (present(this.#spot(made.place, at)).some(item => item.type === type)) return true;
		if (isNarrowed) tie();
		if (!isTyped) add({ type: exact(use), isOpen: true });
		return shows(this.types.type(type)) && present(this.types.type(type)).every(item => add({ type: item, isPlace: true }));
	}
	// These compare or test the reference and read nothing of the value.
	#isAsked(use, parent) {
		const { SyntaxKind: Kind } = ts;
		if (ts.isBinaryExpression(parent)) return [Kind.EqualsEqualsEqualsToken, Kind.ExclamationEqualsEqualsToken, Kind.EqualsEqualsToken, Kind.ExclamationEqualsToken].includes(parent.operatorToken.kind);
		return ts.isPrefixUnaryExpression(parent) || ts.isTypeOfExpression(parent) || ts.isExpressionStatement(parent) || ts.isConditionalExpression(parent) && parent.condition === use ||
			(ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === use || ts.isForStatement(parent) && parent.condition === use;
	}
	#isText({ expression }) {
		return ts.isPropertyAccessExpression(expression) && expression.name.text === 'stringify' && ts.isIdentifier(expression.expression) && expression.expression.text === 'JSON' && this.types.trustedIntrinsics.has(this.types.symbol(expression.expression));
	}
	// What the methods of a literal read through this.
	#readsThis(literal, made) {
		const found = [], visit = node => {
			if (node.kind === ts.SyntaxKind.ThisKeyword) return void found.push(node);
			if (!ts.isFunctionDeclaration(node) && !ts.isFunctionExpression(node) && !ts.isClassLike(node) && !ts.isObjectLiteralExpression(node)) ts.forEachChild(node, visit);
		};
		for (const item of literal.properties) {
			const fn = ts.isPropertyAssignment(item) ? unwrap(item.initializer) : item;
			if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isFunctionExpression(fn)) ts.forEachChild(fn, visit);
		}
		return found.every(({ parent }) => made.place && made.at && !made.at.outer && ts.isPropertyAccessExpression(parent) && !!made.read.push({ at: made.at.path, path: [parent.name.text], type: this.types.expression(parent) }));
	}
	// TypeScript shows no type of the place for the arguments of push(...items).
	#rest(argument, call) {
		const { parameters = [] } = this.checker.getResolvedSignature(call) ?? {}, last = parameters.at(-1), index = call.arguments.indexOf(argument);
		if (!last?.valueDeclaration?.dotDotDotToken || index < parameters.length - 1 || call.arguments.slice(0, index).some(ts.isSpreadElement)) return;
		const { kind, items } = this.types.type(this.checker.getTypeOfSymbolAtLocation(last, call));
		return kind === 'array' ? items[0].type : undefined;
	}
	// The parameters that receive the arguments of a call.
	#parameters(fn) { return fn.parameters.filter(item => !ts.isIdentifier(item.name) || item.name.text !== 'this'); }
	/** The name of the built-in list method that this expression calls. */
	listMethod(node) {
		const { declaration } = this.checker.getResolvedSignature(node) ?? {}, owner = declaration?.parent?.name;
		return !declaration?.body && ts.isPropertyAccessExpression(node.expression) && ['Array', 'ReadonlyArray'].includes(owner?.text) &&
			this.types.trustedIntrinsics.has(this.types.symbol(owner)) ? declaration.name.text : undefined;
	}
	#call(node, made, depth, frame) {
		const callee = unwrap(node.expression), { declaration } = this.checker.getResolvedSignature(node) ?? {};
		const own = ts.isIdentifier(callee) && frame?.args?.get(this.types.symbol(callee)?.valueDeclaration);
		if (own) made.hides = true;
		// run(() => [1]) calls the function of its argument.
		const isCalled = use => ts.isCallExpression(use.parent) && use.parent.expression === use;
		const fn = own ? this.#otherUses(callee, this.types.symbol(callee).valueDeclaration).every(isCalled) && this.functionOf(own) :
			declaration?.body && this.types.isOnlyBody(declaration, callee) && declaration;
		if (fn) {
			const args = new Map(), last = node.arguments.findIndex(ts.isSpreadElement), parameters = this.#parameters(fn);
			for (const [i, item] of node.arguments.entries()) if ((last < 0 || i < last) && parameters[i]) args.set(parameters[i], item);
			return this.#results(fn, made, depth, { fn, args, parent: frame });
		}
		const method = this.listMethod(node);
		if (!method) return 0;
		const list = node.expression.expression, follow = (item, at = depth) => this.#levels(item, made, at, frame);
		const make = inner => { made.deepest = Math.max(made.deepest, depth); return 1 + Math.max(0, inner); };
		if (method === 'map') {
			const callback = this.functionOf(node.arguments[0]);
			return make(callback ? this.#under(made, 0, () => this.#results(callback, made, depth + 1, { fn: callback, parent: frame })) : 0);
		}
		if (method === 'slice' || method === 'filter' && this.readsOnly(node.arguments[0])) return make(this.#copied(list, made, depth, frame));
		if (method === 'concat') return make(Math.min(...[list, ...node.arguments].map(item =>
			this.types.type(this.checker.getTypeAtLocation(item)).items ? this.#copied(item, made, depth, frame) : this.#under(made, 0, () => follow(item, depth + 1)))));
		if (method === 'filter') return make(0);
		if (method === 'reverse' || method === 'values') return follow(list);
		if (method === 'entries') {
			const before = made.at;
			made.at = undefined;
			const levels = follow(list, depth + 1);
			made.at = before;
			return make(1 + Math.max(0, levels - 1));
		}
		return ['at', 'pop', 'shift'].includes(method) || method === 'find' && this.readsOnly(node.arguments[0]) ? this.#part(list, [undefined], made, depth, frame) : 0;
	}
	#results(fn, made, depth, frame) {
		if (!fn?.body || fn.asteriskToken) return 0;
		for (let at = frame.parent; at; at = at.parent) if (at.fn === fn) return 0;
		if (fn.type && !isProjected(fn.type)) made.hides = true;
		if (!ts.isBlock(fn.body)) return this.#levels(fn.body, made, depth, frame);
		let levels = Infinity;
		const visit = item => {
			if (ts.isReturnStatement(item)) { if (item.expression) levels = Math.min(levels, this.#levels(item.expression, made, depth, frame)); }
			else if (!ts.isFunctionLike(item)) ts.forEachChild(item, visit);
		};
		visit(fn.body);
		return levels;
	}
	/** The function that this expression names or creates. */
	functionOf(node) {
		node = unwrap(node);
		if (!node || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
		const holder = ts.isIdentifier(node) && this.types.symbol(node)?.valueDeclaration;
		if (!holder) return;
		if (ts.isFunctionDeclaration(holder)) return holder.body ? holder : undefined;
		const value = ts.isVariableDeclaration(holder) && holder.parent.flags & ts.NodeFlags.Const && unwrap(holder.initializer);
		return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : undefined;
	}
	/** Whether this callback only reads scalar fields of the element that it receives. */
	readsOnly(callback) {
		const fn = this.functionOf(callback);
		return !!fn && this.#parameters(fn).length < 3 && this.#readsParameter(fn, 0);
	}
	#readsParameter(fn, index, seen = new Set()) {
		const parameter = this.#parameters(fn)[index];
		if (!fn.body || seen.has(parameter)) return false;
		if (!parameter) return ts.isArrowFunction(fn);
		seen.add(parameter);
		const isScalar = type => type.kind === 'union' ? type.items.every(isScalar) : this.types.isScalar(type), typeAt = node => this.types.type(this.checker.getTypeAtLocation(node));
		if (parameter.dotDotDotToken) return false;
		if (!ts.isIdentifier(parameter.name)) {
			const isPlain = pattern => pattern.elements.every(item => ts.isOmittedExpression(item) || !item.dotDotDotToken && (ts.isIdentifier(item.name) ? isScalar(typeAt(item.name)) : isPlain(item.name)));
			return isPlain(parameter.name);
		}
		if (isScalar(typeAt(parameter.name))) return true;
		return this.#otherUses(parameter.name, parameter).every(use => {
			let { parent } = use, node = use;
			for (; (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node || ts.isNonNullExpression(parent) || ts.isParenthesizedExpression(parent); parent = parent.parent) {
				node = parent;
				if (isScalar(typeAt(node))) break;
			}
			({ parent } = node);
			if (node === use && ts.isCallExpression(parent) && parent.arguments.includes(use) && !parent.arguments.some(ts.isSpreadElement)) {
				const callee = this.functionOf(parent.expression);
				return !!callee && this.#readsParameter(callee, parent.arguments.indexOf(use), seen);
			}
			const isStored = ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
				ts.isPrefixUnaryExpression(parent) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator) || ts.isPostfixUnaryExpression(parent) || ts.isDeleteExpression(parent);
			return node !== use && isScalar(typeAt(node)) && !isStored;
		});
	}
}
