// SilicTS proof that a list or record has no other name yet. Project license not selected.
import ts from 'typescript';
import { chosenMember, contextualType } from './contextual-types.mjs';
import { isAdded } from './numeric-constructors.mjs';
import { FieldStores } from './field-stores.mjs';
import { SharedFunctions } from './shared-functions.mjs';
import { isProjected } from './numeric-constructors.mjs';
import { isScriptRead } from './script-numbers.mjs';

const outer = node => { while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isAsExpression(node.parent) || ts.isSatisfiesExpression(node.parent)) node = node.parent; return node; };
const unwrap = node => { while (node && ts.isParenthesizedExpression(node) && !isScriptRead(node)) node = node.expression; return node; };
const arms = value => value.kind === 'union' ? value.items : [value];
const isAssignment = ({ operatorToken: { kind } }) => kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
const parts = type => type.isUnion() ? type.types : [type];
const keyOf = item => item.name && (ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name) || ts.isNumericLiteral(item.name)) ? item.name.text : undefined;
const isAbsent = item => item.kind === 'null' || item.kind === 'undefined';
const present = value => arms(value).filter(item => !isAbsent(item));
const isList = item => item.kind === 'array' || item.kind === 'tuple';
const isRecord = item => item.kind === 'object' && !item.nativeOrigin && !item.classType;
// These hand each element to the callback alone. Their result does not hold it. The fold of a reduce comes first.
const visitors = new Map([['forEach', 0], ['map', 0], ['some', 0], ['every', 0], ['findIndex', 0], ['reduce', 1]]);
// These give back no other name of the list that they read or change.
const readers = new Set([...visitors.keys(), 'join', 'includes', 'indexOf', 'lastIndexOf', 'at', 'slice', 'concat', 'filter', 'find', 'push', 'pop', 'shift', 'unshift']);

/**
 * A place that can store more than a value holds, such as (i32 | null)[] for
 * [1, 2], accepts only a value that no other name reaches. A repaired name would
 * otherwise read the null as an i32. This class follows an expression to the
 * literals and constructors that make its value.
 */
export class NewValues {
	constructor(types) { this.types = types; this.checker = types.checker; this.stores = new FieldStores(types); this.shared = new SharedFunctions(types); }
	#find(place, levels, outer = 0) {
		// levels: how much of the value is new. keys: the names in each of its records, with the path and level of the record.
		// hides: a written type on the way can leave out one of these names.
		// at: the path from the place to the expression, and how many containers around the value lie between them (outer).
		// Each of the places has to accept the expression. isCopy: only the elements of this list go to the place.
		// names: how many names are on the way. read: what another name of a new part still reads, with the path to a field and its type there.
		const made = { place, keys: [], deepest: -1, steps: 0, names: 0, hides: false, read: [], at: { path: [], outer, places: place && [place] } };
		made.levels = Math.min(levels(made), made.deepest + 1);
		return made;
	}
	/** What this expression makes for a place of the given type. A store that runs again must find a new value each time (within). */
	expression(node, place, within) {
		let at = node;
		while (ts.isParenthesizedExpression(at.parent)) at = at.parent;
		// const u = last = { v: 5 } gives the record a second name.
		const isNamed = ts.isBinaryExpression(at.parent) && at.parent.right === at && isAssignment(at.parent) && !this.#isDropped(at.parent) && !this.#isSame(this.checker.getContextualType(at.parent), place);
		return this.#find(place, made => { made.within = within; return isNamed ? 0 : this.#levels(node, made, 0); });
	}
	/** What each call of this function makes. */
	result(fn, place) { return this.#find(place, made => this.#results(fn, made, 0, { fn })); }
	/** What each element of this list holds. */
	element(list) { return this.#find(undefined, made => this.#levels(list, made, -1) - 1, 1); }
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
		const names = new Map();
		// Each element of a list or Set can come from every element of a literal.
		const step = (item, i) => item.kind === 'array' || item.nativeOrigin === 'Set' ? '*' : i;
		const inner = item => item.items ?? (['Set', 'Map'].includes(item.nativeOrigin) ? item.args : []);
		const keysOf = item => new Set([...item.type?.getProperties().map(property => property.name) ?? [], ...item.fields?.keys() ?? []]);
		const visit = (item, depth, path) => {
			if (depth > made.deepest || depth >= made.levels) return;
			if (item.kind === 'union') return item.items.forEach(part => visit(part, depth, path));
			if (this.types.isPromise(item)) return item.args.forEach(part => visit(part, depth, path));
			inner(item).forEach((part, i) => visit(part, depth + 1, [...path, step(item, i)]));
			if (!isRecord(item)) return;
			const own = keysOf(item), place = path.join(), others = names.get(place);
			names.set(place, !others ? own : made.hides ? new Set([...own].filter(name => others.has(name))) : new Set([...own, ...others]));
			for (const name of own) {
				const field = depth < made.deepest && this.types.property(item, name);
				if (field) visit(field.value, depth + 1, [...path, name]);
			}
		};
		visit(value, 0, []);
		// A declared type or a spread can hide a key of the literal.
		const isExact = (depth, path) => {
			const found = made.keys.filter(item => item.depth === depth && (!item.path || item.path.length === path.length && item.path.every((key, i) => path[i] === '*' || path[i] === key)));
			return !!found.length && found.every(item => [...item.names].every(name => names.get(path.join())?.has(name)));
		};
		const mark = (item, depth, path) => {
			if (depth > made.deepest || depth >= made.levels) return item;
			if (item.kind === 'union') return { ...item, items: item.items.map(part => mark(part, depth, path)) };
			if (this.types.isPromise(item)) return { ...item, args: item.args.map(part => mark(part, depth, path)) };
			const next = (part, key) => mark(part, depth + 1, [...path, key]), result = { ...item, isNew: true };
			if (item.items) result.items = item.items.map((part, i) => next(part, step(item, i)));
			if (['Set', 'Map'].includes(item.nativeOrigin)) result.args = item.args.map((part, i) => next(part, step(item, i)));
			if (!isRecord(item)) return result;
			if (isExact(depth, path)) result.isExact = true;
			const fields = item.fields ?? (depth < made.deepest && depth + 1 < made.levels ? new Map([...keysOf(item)].map(name => [name, this.types.property(item, name)]).filter(([, field]) => field)) : undefined);
			if (fields) result.fields = new Map([...fields].map(([name, field]) => [name, { ...field, value: next(field.value, name) }]));
			return result;
		};
		return mark(value, 0, []);
	}
	/** Whether another name of the record still finds what its type promises. */
	#keeps(place, { read }) {
		const fits = (a, b) => this.#isKept(a, b), isRecord = part => part.kind === 'object' && !part.nativeOrigin && !this.types.isPromise(part);
		return read.every(({ at, path, type, tested, isLength, isOpen, isPlace, isStore, isTest, isHiding, isExact, isChanged }) => {
			const places = present(this.#spot(place, at));
			if (isExact) return places.every(part => {
				const field = this.#inside(part, path[0]), slot = field && this.#optional(field);
				return !slot || (field.readonly || fits(slot, type)) && (isChanged === false || fits(type, slot));
			});
			if (!path.length && isLength) return true;
			// e[0]++ gives the place another number.
			if (isStore && !places.every(part => { const slot = this.#inside(part, path[0]); return !!slot && fits(this.types.alias(type), slot.value); })) return false;
			if (places.some(part => !isRecord(part) && (isOpen || !isList(part) && !['Set', 'Map'].includes(part.nativeOrigin) || typeof path[0] !== 'number') || part.type && isRecord(part) && this.checker.getIndexInfosOfType(part.type).length)) return false;
			// The other place stores its own values into the same field.
			if (isPlace) return this.#names(type).every(name => places.every(part => {
				const [field, own] = [type, part].map(item => this.types.property(item, name)), items = own ? arms(this.#optional(field)).filter(item => this.stores.holds(name, item)) : [];
				return !items.length || fits(this.types.union(items), this.#optional(own));
			}));
			// This field got a value with other fields than its type shows. The place must not show one of them.
			if (isHiding) return places.every(part => { const field = this.#inside(part, path[0]); return !field || this.#showsOnly(present(field.value), present(type)); });
			// Nobody knows the type of this other name. It must not find a value in a field that it does not show.
			if (isOpen) return places.every(part => this.#names(part).every(name => arms(type).every(item => this.types.property(item, name)) || !this.stores.any(name)));
			// A place without the x of its size can store a size without x.
			let items = places.filter(part => this.#inside(part, path[0])), isKept = true, all, stored;
			if (!items.length) return true;
			for (const [i, name] of path.entries()) {
				items = items.filter(item => !tested?.has(i + item.kind));
				// The other name can store or delete any key of a dictionary.
				if (i && items.some(item => this.#isDictionary(item))) return false;
				// A stored null has no r.p.x, and the length of a stored text is not the field of a record.
				if (i && (items.some(isAbsent) || typeof name === 'string' && !items.every(isRecord))) return false;
				const found = present({ kind: 'union', items }).map(part => this.#inside(part, name)), isNamed = typeof name === 'string', isFirst = isKept;
				all = arms(this.types.union([...found.filter(Boolean).map(item => item.value), ...!found.length || found.some(item => !item || item.optional) ? [{ kind: 'undefined' }] : []]));
				// A field keeps the value of its literal as long as nothing stores another one.
				items = isFirst && isNamed ? all.filter(item => !isAbsent(item) || this.stores.holds(name, item)) : all;
				stored = isFirst && isNamed ? items.filter(item => this.stores.holds(name, item)) : items;
				isKept &&= isNamed && !this.stores.holds(name, { kind: 'object' });
			}
			if (isLength) return items.every(item => isList(item) || tested?.has(path.length + item.kind));
			// r.v !== null finds a missing value and reads nothing of a record.
			if (isTest) return items.every(item => isAbsent(item) ? arms(type).some(part => part.kind === item.kind) : !this.#isPlain(item));
			if (this.#isPlain(type) || arms(type).every(item => item.type?.getCallSignatures().length)) return !stored.length || fits(this.types.union(stored), type);
			// A place with another optional field inside of the field would add it for this name too.
			if (items.length && fits(this.types.union(items), type) && fits(this.types.alias(type), this.types.union(all))) return true;
			const records = items.filter(item => !isAbsent(item));
			return isKept && !!records.length && items.every(item => !isAbsent(item) || arms(type).some(part => part.kind === item.kind)) && this.#keepsFields(records, present(type));
		});
	}
	// How many lists and records a value of this type has inside of each other.
	#depth(type, level = 0) {
		return Math.max(...present(type).map(item => {
			if (this.#isPlain(item)) return 0;
			const parts = isList(item) ? item.items : !isRecord(item) || this.types.isPromise(item) || item.type?.getCallSignatures().length ? undefined : [...this.#names(item)].map(name => this.types.property(item, name)?.value);
			return level > 5 || !parts?.every(Boolean) ? Infinity : 1 + Math.max(0, ...parts.map(part => this.#depth(part, level + 1)));
		}), 0);
	}
	#isKept(a, b) { return !this.types.assignable(a, b, new Set(['existing record'])); }
	// Nothing puts another record into this field, but the program can store into the fields of the record.
	#keepsFields(items, parts, level = 0) {
		const all = [...items, ...parts], isValue = item => this.#isPlain(item) || !!item.type?.getCallSignatures().length;
		if (level > 5 || !items.length || !parts.length || !all.every(item => isRecord(item) && !this.types.isPromise(item) && !this.#isDictionary(item) && !item.type?.getCallSignatures().length)) return false;
		return [...new Set(all.flatMap(item => this.#names(item)))].every(name => {
			const shown = parts.map(part => this.types.property(part, name)), own = items.map(item => this.types.property(item, name)).filter(Boolean).flatMap(field => arms(this.#optional(field)));
			if (!shown.every(Boolean)) return !this.stores.any(name);
			const types = shown.map(field => this.#optional(field)), stored = own.filter(item => this.stores.holds(name, item));
			if (stored.length && !types.every(type => this.#isKept(this.types.union(stored), type))) return false;
			const [inner, others] = [own, types.flatMap(arms)].map(list => list.filter(item => !isValue(item)));
			if (!inner.length || !others.length) return true;
			const [a, b] = [inner, others].map(list => this.types.union(list));
			return this.#isKept(a, b) && this.#isKept(this.types.alias(b), a) || !stored.some(item => !isValue(item)) && this.#keepsFields(inner, others, level + 1);
		});
	}
	#showsOnly(items, others, level = 0) {
		return level < 6 && items.every(item => {
			if (this.#isPlain(item) || item.type?.getCallSignatures().length) return true;
			const inner = part => isList(part) ? this.types.element(part) : undefined;
			if (isList(item)) return others.every(inner) && this.#showsOnly(present(inner(item)), others.flatMap(part => present(inner(part))), level + 1);
			if (!isRecord(item) || this.types.isPromise(item) || this.#isDictionary(item)) return others.every(part => this.#isKept(item, part) && this.#isKept(part, item));
			return this.#names(item).every(name => {
				const fields = others.map(part => isRecord(part) && this.types.property(part, name));
				return fields.every(Boolean) && this.#showsOnly(present(this.types.property(item, name).value), fields.flatMap(field => present(field.value)), level + 1);
			});
		});
	}
	/** The part of a place at this path. */
	#spot(place, path) { return path.reduce((item, key) => this.#settled(this.types.union(present(item).map(part => this.#inside(part, key)?.value ?? { kind: 'undefined' }))), this.#settled(place)); }
	// A Promise delivers its value and is no other name for it.
	#settled(item) { return arms(item).some(part => this.types.isPromise(part)) ? this.types.union(arms(item).flatMap(part => this.types.isPromise(part) ? arms(part.args[0]) : [part])) : item; }
	#isSame(type, place) {
		if (!type || !place || type.flags & ts.TypeFlags.Any) return false;
		const [own, other] = [this.types.type(type), this.types.alias(place)].map(item => this.types.union(present(this.#settled(item))));
		return [[own, other], [other, own]].every(([a, b]) => !this.types.assignable(a, b, new Set(['existing record'])));
	}
	// Nothing uses the value of this expression, or the program only tests it.
	#isDropped(node) {
		let { parent } = node, use = node;
		for (; ts.isParenthesizedExpression(parent); parent = parent.parent) use = parent;
		return this.#isAsked(use, parent) || ts.isVoidExpression(parent) || ts.isForStatement(parent) && parent.statement !== use ||
			ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.CommaToken && (parent.left === use || this.#isDropped(parent)) ||
			ts.isBinaryExpression(parent) && parent.right === use && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind) && this.#isDropped(parent) ||
			ts.isConditionalExpression(parent) && this.#isDropped(parent) || ts.isArrowFunction(parent) && !!(this.checker.getContextualType(use)?.flags & ts.TypeFlags.Void);
	}
	// One element or field of the values that a type describes.
	#inside(part, key) {
		if (isList(part)) { const value = typeof key === 'number' && this.types.element(part, key); return value ? { value } : undefined; }
		if (['Set', 'Map'].includes(part.nativeOrigin)) return part.args[Number(part.nativeOrigin === 'Map' && key === 1)] && { value: part.args[Number(part.nativeOrigin === 'Map' && key === 1)] };
		const field = typeof key === 'string' && this.types.property(part, key);
		if (field) return field;
		// Every field of a Record<string, Row> is a Row.
		if (this.#isDictionary(part)) return { value: this.types.union(this.checker.getIndexInfosOfType(part.type).map(item => this.types.type(item.type, part.substitutions))) };
		if (typeof key === 'string') return;
		// new Map() takes any Iterable of pairs.
		const value = part.symbol?.name === 'Iterable' && this.types.trustedIntrinsics.has(part.symbol) && this.types.element(part);
		return value ? { value } : undefined;
	}
	#isDictionary(item) { return isRecord(item) && !!item.type && this.checker.getIndexInfosOfType(item.type).length > 0; }
	// { ['a']: x } has the known name a.
	#keyOf({ name }) {
		if (!name || !ts.isComputedPropertyName(name)) return name?.text;
		const type = this.checker.getTypeAtLocation(name.expression);
		return type.isStringLiteral() || type.isNumberLiteral() ? String(type.value) : undefined;
	}
	#optional(field) { return field.optional ? this.types.union([field.value, { kind: 'undefined' }]) : field.value; }
	#names(item) { return [...new Set([...item.type?.getProperties().map(field => field.name) ?? [], ...item.fields?.keys() ?? []])]; }
	/** Follow an element of the current expression. */
	#under(made, key, follow) {
		const before = made.at;
		made.at = before && (before.outer ? { path: before.path, outer: before.outer - 1, places: before.places } :
			{ path: [...before.path, key], outer: 0, places: before.places?.flatMap(place => present(this.#settled(place)).map(part => this.#inside(part, key)?.value ?? { kind: 'undefined' })) });
		try { return follow(); }
		finally { made.at = before; }
	}
	// An existing list or record that has the type of its place needs no proof.
	#isFitting(node, made, { isSpread, isPresent } = {}) {
		if (!made.at?.places || made.at.outer || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) return false;
		// The left side of a ?? b and a tested value give no null.
		const shown = this.checker.getTypeAtLocation(node), value = this.#settled(this.types.alias(this.types.expression(node)));
		return this.#fits(isPresent || this.checker.getNonNullableType(shown) === shown ? this.types.union(present(value)) : value, made, isSpread);
	}
	// A record with the kind 'b' has to fit only the type of that kind.
	#fits(value, made, isSpread) {
		const inner = item => isSpread ? this.types.element(item) : item;
		return !made.at.outer && !!inner(value) && !!made.at.places?.length && made.at.places.every(item => { const place = inner(this.#settled(item)); return !!place && !this.types.assignable(inner(value), place, new Set(['existing record'])); });
	}
	#isPlain(type) { return type.kind === 'union' ? type.items.every(item => this.#isPlain(item)) : this.types.isScalar(type); }
	#levels(node, made, depth, frame) {
		// The type in a comment of a script can hide a field as well.
		for (let at = node; ts.isParenthesizedExpression(at); at = at.expression) if (ts.isInJSFile(at) && ts.getJSDocTypeTag(at)) made.hides = true;
		node = unwrap(node);
		// The T of a generic function can be a list that somebody else holds.
		const described = this.types.type(this.checker.getTypeAtLocation(node));
		if (this.#isPlain(described)) return Infinity;
		if (++made.steps > 5000) return 0;
		const follow = (item, at = depth) => this.#levels(item, made, at, frame);
		// s.a = s.b = { v: 1 } gives both names the same type.
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) return this.#isSame(this.checker.getTypeAtLocation(node.left), made.place) && made.at && !made.at.outer && !made.at.path.length ? follow(node.right) : 0;
		if (!(ts.isAsExpression(node) && isProjected(node.type)) && this.#isFitting(node, made)) return Infinity;
		// The expression makes a list or record with these parts.
		const make = (...parts) => { made.deepest = Math.max(made.deepest, depth); return 1 + Math.min(...parts); };
		if (ts.isArrayLiteralExpression(node)) {
			let position = 0;
			return make(...node.elements.map(item => {
				if (!ts.isSpreadElement(item)) return this.#under(made, position++, () => follow(item, depth + 1));
				const tuple = this.types.type(this.checker.getTypeAtLocation(item.expression));
				position += tuple.kind === 'tuple' ? tuple.items.length : 1;
				return this.#isFitting(item.expression, made, { isSpread: true }) ? Infinity : Math.max(0, this.#copied(item.expression, made, depth, frame));
			}));
		}
		if (ts.isObjectLiteralExpression(node)) {
			// A copied method and a setter can read or store a field of the record.
			const isOther = part => ts.isSetAccessorDeclaration(part) || (ts.isMethodDeclaration(part) || ts.isAccessor(part)) && part.parent !== node;
			if (this.checker.getTypeAtLocation(node).getProperties().some(item => item.declarations?.some(isOther)) || !this.#readsThis(node, made)) return 0;
			const keys = new Set(), keyOf = item => this.#keyOf(item), partOf = item => ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) && item.name;
			if (!made.at?.outer) made.keys.push({ path: made.at?.path, depth, names: keys });
			const before = made.at;
			if (before?.places && !before.outer) {
				const all = before.places.flatMap(place => present(this.#settled(place))), scalars = node.properties.filter(item => keyOf(item) !== undefined && partOf(item) && this.#isPlain(this.types.type(this.checker.getTypeAtLocation(partOf(item)))));
				const fitting = all.filter(place => scalars.every(item => { const field = this.types.property(place, keyOf(item)); return !field || !this.types.assignable(this.types.expression(partOf(item)), this.#optional(field)); }));
				made.at = { ...before, places: fitting.length ? fitting : all };
			}
			const levels = make(...node.properties.map(item => {
				const key = keyOf(item), part = partOf(item);
				keys.add(key);
				if (ts.isMethodDeclaration(item) || ts.isGetAccessorDeclaration(item)) return Infinity;
				// Nobody knows which field of the place gets the value of { [name]: x }.
				const isUnknown = key === undefined && !!before?.places && !before.outer && !before.places.flatMap(place => present(this.#settled(place))).every(place => this.#isDictionary(place));
				return part && !isUnknown ? this.#under(made, key, () => follow(part, depth + 1)) : 0;
			}));
			made.at = before;
			return levels;
		}
		const choices = ts.isConditionalExpression(node) ? [node.whenTrue, node.whenFalse] :
			ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind) ? [node.left, node.right] : [];
		if (choices.length) return Math.min(...choices.map(item => item === node.left && this.#isFitting(item, made, { isPresent: true }) ? Infinity : follow(item)));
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
		const before = made.at;
		made.at = before && { ...before, isCopy: true };
		const levels = this.#levels(list, made, depth, frame) - 1;
		made.at = before;
		return levels;
	}
	// One element or field of a value. A path starts outside.
	#part(source, path, made, depth, frame) {
		source = unwrap(source);
		if (!path.length) return this.#levels(source, made, depth, frame);
		const [key, ...rest] = path, isSpread = item => ts.isSpreadElement(item) || ts.isSpreadAssignment(item);
		if (typeof key === 'number' && ts.isArrayLiteralExpression(source) && source.elements[key] && !source.elements.some(isSpread))
			return this.#part(source.elements[key], rest, made, depth, frame);
		if (typeof key === 'string' && ts.isObjectLiteralExpression(source) && !source.properties.some(item => isSpread(item) || this.#keyOf(item) === undefined)) {
			const item = source.properties.findLast(property => this.#keyOf(property) === key);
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
		const holder = this.types.symbol(node)?.valueDeclaration, path = [], defaults = [];
		// Each module that imports the value can give it another name.
		if (!holder || holder.getSourceFile() !== node.getSourceFile()) return 0;
		let root = holder;
		for (; root && ts.isBindingElement(root); root = root.parent.parent) {
			if (root.dotDotDotToken) return 0;
			// { x = [1] } takes the value from two places.
			if (root.initializer) defaults.push({ source: root.initializer, path: [...path] });
			const isList = ts.isArrayBindingPattern(root.parent), keyOf = item => item.propertyName ?? item.name, key = keyOf(root), isPlain = item => ts.isIdentifier(item) || ts.isStringLiteral(item);
			// { a, a: b } gives one value two names.
			if (!isList && !root.parent.elements.every(item => item === root || item.dotDotDotToken || isPlain(keyOf(item)) && keyOf(item).text !== key.text)) return 0;
			if (!isList && !isPlain(key)) return 0;
			path.unshift(isList ? root.parent.elements.indexOf(root) : key.text);
		}
		let source, outer = frame, { within } = made;
		// A constant of the code around the function or loop of a store is the same value each time.
		const isAround = at => (ts.isIterationStatement(at, false) || ts.isFunctionLike(at)) && !(at.pos <= root.pos && root.end <= at.end && !(ts.isForStatement(at) && root.end <= at.initializer?.end));
		if (!frame && within && root && ts.findAncestor(within, isAround)) return 0;
		const keys = [...path], isWritten = item => ts.isInJSFile(item) ? ts.getEffectiveTypeAnnotationNode(item) : item.type && !isProjected(item.type);
		const uses = this.#otherUses(node, holder), targets = uses.filter(use => ts.isAssignmentTarget(use)), others = uses.filter(use => !targets.includes(use)), { length } = made.read;
		if (root && ts.isParameter(root)) {
			if (frame && root.parent !== frame.fn || root.dotDotDotToken || root.initializer || targets.length || ts.isAssignmentTarget(node)) return 0;
			outer = frame?.parent;
			if (isWritten(root)) made.hides = true;
			source = frame?.args?.get(root);
			if (!source) {
				const visited = this.#visited(root);
				if (visited?.isElement) path.unshift(undefined);
				source = visited?.source;
				within &&= root.parent.parent;
			}
		} else if (root && ts.isVariableDeclaration(root) && (!root.type || isProjected(root.type) || this.#isPlainTuple(root.name))) {
			// Each call returns the same constant if it belongs to the code around the function.
			if (root.parent.parent.modifiers?.length || frame && ts.findAncestor(root, ts.isFunctionLike) !== frame.fn) return 0;
			const loop = root.parent.parent;
			if (isWritten(root)) made.hides = true;
			source = root.initializer;
			if (!source && ts.isForOfStatement(loop) && !loop.awaitModifier) { source = loop.expression; path.unshift(undefined); within = loop.parent; }
			// for (let r = l.shift(); r; r = l.shift()) names a new value each time.
			for (const target of targets) {
				const { parent } = target;
				if (holder !== root || !ts.isBinaryExpression(parent) || parent.left !== target || parent.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !this.#isDropped(parent)) return 0;
				defaults.push({ source: parent.right, path: [] });
			}
			source ??= targets.length ? defaults.pop().source : undefined;
		}
		// The pattern of a parameter { x = [1] }: { x?: i32[] } can also find a value that fits the place.
		const isHeld = () => {
			if (!defaults.length || root === holder || !made.at) return false;
			const held = present(keys.reduce((item, key) => this.types.union(present(item).map(part => this.#inside(part, key)).flatMap(field => field ? arms(this.#optional(field)) : [{ kind: 'undefined' }])), this.types.type(this.checker.getTypeAtLocation(root.name))));
			return !!held.length && this.#fits(this.types.union(held), made);
		};
		const given = [...isHeld() ? [] : [{ source, path, frame: outer }], ...defaults.map(item => ({ ...item, frame }))];
		if (given.some(item => !item.source)) return 0;
		made.names++;
		// Another round of a loop or another call can find the same record in rows or box.r.
		let isNew;
		const isFresh = () => {
			const probe = { ...made, place: undefined, at: made.at && { ...made.at, places: undefined }, keys: [], read: [], names: 0 };
			if (isNew === undefined && given.length === 1) this.#part(given[0].source, [...given[0].path], probe, depth, given[0].frame);
			return isNew ??= !probe.names && given.length === 1;
		};
		if (others.length && (!others.every(use => this.#isHarmless(use, made, !frame && this.#isEarlier(use, node, holder) && isFresh(), node, holder)))) {
			// Nothing of this value is new, so its other names do not matter.
			made.read.length = length;
			return 0;
		}
		const before = made.within;
		made.within = before && within;
		const levels = Math.min(...given.map(item => this.#part(item.source, item.path, made, depth, item.frame)));
		made.within = before;
		return levels;
	}
	// ['a', 1] makes a tuple only if a type names it. Nothing but numbers, texts and the like is in it.
	#isPlainTuple(name) { return present(this.types.type(this.checker.getTypeAtLocation(name))).every(item => item.kind === 'tuple' && item.items.every(part => this.#isPlain(part))); }
	// The new list whose elements this parameter of a callback receives, or the Promise that delivers its value.
	#visited(parameter) {
		const fn = parameter.parent, call = fn.parent, index = fn.parameters.indexOf(parameter);
		if (!ts.isCallExpression(call) || call.arguments[0] !== fn || fn.parameters.some(item => item.dotDotDotToken)) return;
		if (this.#promiseMethod(call) === 'then') return index ? undefined : { source: call.expression.expression };
		const method = this.listMethod(call), first = visitors.get(method);
		return first !== index || fn.parameters.length > first + 2 || method === 'reduce' && call.arguments.length < 2 ? undefined : { source: call.expression.expression, isElement: true };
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
		if (!common || ts.isVariableDeclaration(common) || ts.isForOfStatement(common) || ts.isParameter(common) || ts.isBindingElement(common) || ts.isCaseBlock(common) ||
			ts.isBinaryExpression(common) && isAssignment(common) && [ts.SyntaxKind.ArrayLiteralExpression, ts.SyntaxKind.ObjectLiteralExpression].includes(unwrap(common.left).kind)) return false;
		return use.end <= node.pos && owner(use) === owner(node) && owner(holder) === owner(node) && !ts.findAncestor(node, at => at === owner(node) ? 'quit' : ts.isIterationStatement(at, false) && at.pos <= use.pos && !within(at));
	}
	// Another use of a new record can read fields that the place does not change,
	// or give the record to a place that adds no other field.
	#isHarmless(use, made, isEarlier, node, holder) {
		if (!made.place || !made.at) return false;
		let { parent } = use;
		for (; ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent); parent = parent.parent) use = parent;
		if (this.#isAsked(use, parent) || this.#isTaken(use) && this.#isTaken(node)) return true;
		const { checker } = this, { path: spot, outer, isCopy } = made.at, typeAt = node => this.types.type(checker.getTypeAtLocation(node)), isPlain = node => this.#isPlain(typeAt(node));
		// The place never changes a list that it got a copy of, but it holds the same records.
		const at = isCopy ? [...spot, 0] : spot, own = item => isCopy ? this.types.union(present(item).flatMap(list => arms(this.types.element(list) ?? { kind: 'undefined' })).filter(part => !this.#isPlain(part))) : item, exact = node => own(this.types.expression(node));
		const add = item => !!made.read.push({ at, path: [], ...item }), reads = (path, type) => add({ path, type }), records = present(typeAt(use)), isStored = item => ts.isBinaryExpression(item.parent) && item.parent.left === item && item.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
		if (isCopy && !records.every(item => item.kind === 'array')) return false;
		if (records.every(isList)) {
			if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'length') return isCopy || !isStored(parent) && !ts.isPostfixUnaryExpression(parent.parent) && add({ isLength: true });
			// The place has not got the list yet, and nothing of the list is another list or record.
			if (!outer && isEarlier && records.every(item => item.kind === 'array' && this.#isPlain(this.types.element(item)))) {
				if (ts.isElementAccessExpression(parent) && parent.expression === use) return arms(typeAt(parent.argumentExpression)).every(item => ['number', 'native'].includes(item.kind));
				if (ts.isSpreadElement(parent)) return true;
				if (ts.isForOfStatement(parent) && parent.expression === use) return parent.end <= node.pos;
				if (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent) && parent.parent.expression === parent && readers.has(this.listMethod(parent.parent)))
					return parent.parent.arguments.every(item => !typeAt(item).type?.getCallSignatures().length || this.functionOf(item)?.parameters.length < (parent.name.text === 'reduce' ? 4 : 3) && !this.functionOf(item).parameters.some(item => item.dotDotDotToken));
			}
		}
		if (outer) return false;
		if (!isCopy && records.every(isList)) {
			// e[1] and const [a, b] = e of a new [1, 'a'] read these elements and nothing else.
			const isTuple = records.some(item => item.kind === 'tuple'), readsAt = (index, item, isStore) => (index !== undefined || !isTuple) && add({ path: [isTuple ? index : 0], type: this.types.expression(item), isStore });
			if (ts.isElementAccessExpression(parent) && parent.expression === use && !ts.isDeleteExpression(parent.parent)) {
				const key = unwrap(parent.argumentExpression);
				if (arms(typeAt(key)).every(item => ['number', 'native'].includes(item.kind))) return readsAt(ts.isNumericLiteral(key) ? Number(key.text) : undefined, parent, ts.isAssignmentTarget(parent));
			}
			if (ts.isVariableDeclaration(parent) && ts.isArrayBindingPattern(parent.name) && parent.name.elements.every(item => ts.isOmittedExpression(item) || !item.dotDotDotToken && !item.initializer && ts.isIdentifier(item.name)))
				return parent.name.elements.every((item, i) => ts.isOmittedExpression(item) || readsAt(i, item.name));
		}
		if (records.every(item => ['Set', 'Map'].includes(item.nativeOrigin)) && ts.isPropertyAccessExpression(parent)) {
			if (['size', 'has', 'delete', 'clear'].includes(parent.name.text)) return true;
			if (parent.name.text === 'get' && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) return reads([1], this.types.expression(parent.parent));
		}
		const isPart = item => isRecord(item) && !this.types.isPromise(item) && !item.type?.getCallSignatures().length;
		const whole = checker.getTypeAtLocation(holder.name), isNarrowed = checker.getTypeAtLocation(use) !== whole, all = present(this.types.type(whole));
		const typesOf = (parts, name) => parts.map(record => { const field = this.types.property(record, name); return this.types.union([...field ? [field.value] : [], ...!field || field.optional ? [{ kind: 'undefined' }] : []]); });
		const isMixed = (parts, name) => typesOf(parts, name).some((type, i, [first]) => this.types.assignable(type, first) || this.types.assignable(first, type));
		// if (r.kind === 'a') tells TypeScript the type of r.v. Then each record has to keep the fields that tell it.
		const tie = name => new Set(whole.isUnion() ? whole.types.flatMap(item => item.getProperties().map(field => field.name)) : []).forEach(other => {
			if (other !== name && isMixed(all, other)) typesOf(all, other).forEach(type => reads([other], type));
		});
		// Another name with this type can read each field.
		const shows = type => {
			const parts = present(type), isOther = item => !isPart(item) || item.type && checker.getIndexInfosOfType(item.type).length;
			if (parts.length && parts.every(item => item.kind === 'array')) return parts.every(item => reads([0], this.types.element(item)));
			if (parts.some(isOther)) return false;
			return [...new Set(parts.flatMap(item => this.#names(item)))].every(name => isMixed(parts, name) ? typesOf(parts, name).every(type => reads([name], type)) : reads([name], this.types.union(typesOf(parts, name))));
		};
		if (records.every(isPart) && ts.isPropertyAccessExpression(parent)) {
			// The size.w of a record reads nothing else of its size.
			let at = parent;
			const chain = [at];
			for (; ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at && !at.parent.questionDotToken && arms(typeAt(at)).every(item => isPart(item) && !this.#isDictionary(item)); at = at.parent) chain.push(at.parent);
			const isLength = ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at && at.parent.name.text === 'length' && arms(typeAt(at)).every(isList);
			if (isEarlier && (isPlain(at) || isLength)) return true;
			// tested: which null a test excludes on the way, as in if (r.size !== null) r.size.w.
			// picked: a test such as r.size.kind === 'a' shows one record of a union there. Its other fields
			// could belong to another one, so the place has to store the type of the whole r.size.
			const path = [], tested = new Set(), proves = (node, type) => !!type && !!this.types.narrowing?.isTested(node, type);
			const fieldOf = (type, name) => { const member = type && checker.getPropertyOfType(checker.getNonNullableType(type), name); return member && checker.getTypeOfSymbol(member); };
			// isTied: only a test of another field, such as r.kind, has shown the type of this one.
			let declared = whole, picked, isWhole = false, isTested = false, isTied = false;
			for (const node of chain) {
				const shown = checker.getTypeAtLocation(node), name = node.name.text, before = declared;
				isTested = proves(node, declared = fieldOf(before, name));
				if (picked && (!isTested || isLength && node === at)) {
					if (!picked.isTested && !isNarrowed) return false;
					isTied ||= !picked.isTested;
					add(picked.read);
					isWhole = true;
					isTested = proves(node, declared = fieldOf(picked.shown, name));
				}
				picked = undefined;
				path.push(name);
				if (isWhole) {
					if (!isTested) return false;
					declared = shown;
				} else if (node !== at || isLength) {
					if (!declared) return false;
					for (const part of declared.isUnion() ? declared.types : []) if (part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) {
						if (proves(node, part)) tested.add(path.length + (part.flags & ts.TypeFlags.Null ? 'null' : 'undefined'));
						else if (isNarrowed) isTied = true;
						else return false;
					}
					if (node !== at && checker.getNonNullableType(declared) !== shown) picked = { shown, isTested, read: { path: [...path], tested: new Set(tested), type: this.types.type(declared) } };
				}
			}
			if (isNarrowed && (isTied || isLength && !isTested)) tie(path[0]);
			if (isWhole) return true;
			if (isLength) return add({ path, tested, isLength });
			// JSON.stringify(r.s) reads what the record holds.
			if (path.length === 1 && ts.isCallExpression(at.parent) && at.parent.arguments.includes(at) && this.#isText(at.parent)) return true;
			if (declared && this.#isAsked(at, at.parent) && present(this.types.type(declared)).every(item => !this.#isPlain(item))) return add({ path, tested, type: this.types.type(declared), isTest: true });
			// The test of a field shows one record of a union. A test after the change still finds the right one.
			// TypeScript shows only number for the 0 of a { hits: 0, run }.
			const held = path.reduce((item, name) => item && this.types.property(item, name)?.value, exact(use)), numbers = held && arms(held).filter(item => item.kind === 'native');
			const stored = type => numbers?.length ? this.types.union(arms(type).flatMap(item => item.kind === 'number' && item.literal === undefined ? numbers : [item])) : type;
			// A store reads nothing. The place accepts each value that the record can hold. A list or record that somebody else holds needs the same type.
			if (isStored(at) && path.length === 1 && declared) {
				const type = this.types.type(declared);
				if (this.#isPlain(type)) return arms(type).every(item => !['number', 'native'].includes(item.kind)) || reads(path, stored(type));
				const value = this.expression(at.parent.right, undefined, at.parent);
				if (value.levels < this.#depth(type)) return reads(path, stored(type));
				// w.s = big and w.s = { ...big } can hand on a field that the type of w.s does not show.
				return value.keys.every(({ path, names }) => path && present(this.#spot(type, path)).some(part => [...names].every(name => name !== undefined && this.types.property(part, name)))) || add({ path, type, isHiding: true });
			}
			// A comparison of r.kind reads a text of any arm.
			const kindsOf = type => [...new Set(arms(type).map(item => item.kind === 'native' ? 'number' : item.kind))].sort().join();
			if (declared && this.#isAsked(at, at.parent) && kindsOf(this.types.type(declared)) === kindsOf(typeAt(at))) return add({ path, tested, type: stored(this.types.type(declared)) });
			if (isTested) return add({ path, tested, type: stored(this.types.type(declared)) });
			if (isNarrowed && !isTied) tie(path[0]);
			return add({ path, tested, type: stored(typeAt(at)) });
		}
		if (records.every(isPart) && ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
			const { elements } = parent.name;
			if (elements.some(item => item.dotDotDotToken || !ts.isIdentifier(item.propertyName ?? item.name))) return false;
			const names = elements.filter(item => !(isEarlier && ts.isIdentifier(item.name) && isPlain(item.name))).map(item => (item.propertyName ?? item.name).text), parts = present(exact(use));
			// A test of the kind in const { kind, v } = r shows TypeScript the type of v as well.
			const isTied = names.filter(name => isMixed(records, name)).length > 1;
			if (isNarrowed && names.length) tie();
			return names.every(name => isTied ? typesOf(records, name).every(type => reads([name], type)) : reads([name], this.types.union(typesOf(parts.every(item => this.types.property(item, name)) ? parts : records, name))));
		}
		// A copy that was made before has its own fields.
		if (ts.isSpreadAssignment(parent)) return isEarlier && checker.getTypeAtLocation(use).getProperties().every(item => this.#isPlain(this.types.type(checker.getTypeOfSymbol(item)))) || shows(exact(use)) && add({ type: exact(use), isOpen: true });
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
		// { k: 'b', s: r } has to give r the type that each fitting part of the place names.
		if (made.at.places?.length && made.at.places.every(place => present(this.#settled(place)).some(item => item.type === type))) return true;
		if (isNarrowed) tie();
		if (!isTyped) add({ type: exact(use), isOpen: true });
		const shown = own(this.types.type(type));
		return shows(shown) && present(shown).every(item => add({ type: item, isPlace: true }));
	}
	// Two calls of rows.shift() never give the same element.
	#isTaken(list) {
		let { parent } = list;
		for (; ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent); parent = parent.parent) list = parent;
		return ts.isPropertyAccessExpression(parent) && parent.expression === list && ts.isCallExpression(parent.parent) && parent.parent.expression === parent && ['pop', 'shift'].includes(this.listMethod(parent.parent));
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
	/** Whether { ...b } or { f: b.f } can copy a function that reads its this from a record with other types. */
	borrowsThis(literal) { return !this.#borrowed(literal); }
	// The field that such a function reads with another type, for the error.
	lentFields = new WeakMap();
	/** The new records for which no function of the program fits. */
	misfits = new WeakSet();
	// What the new record stores in a field without its place. An unknown type has no answer.
	#ownSlot(literal, name, items = literal.properties) {
		const slotOf = type => { const field = this.types.property(type, name); return field && this.#optional(field); };
		const isIt = item => ts.isSpreadAssignment(item) ? this.checker.getPropertyOfType(this.checker.getTypeAtLocation(item.expression), name) : keyOf(item) === name || item.name && keyOf(item) === undefined;
		const at = items.findLastIndex(isIt), item = items[at];
		if (!item) return;
		if (ts.isSpreadAssignment(item)) {
			// { ...timer, ...{ ms: 250 } } keeps the label of timer, also if the second record could have one.
			const type = this.types.expression(item.expression), field = this.types.property(type, name), others = items.slice(0, at);
			if (!field?.optional || !others.some(isIt)) return slotOf(type);
			const before = this.#ownSlot(literal, name, others);
			return before && this.types.union([before, ...arms(field.value).filter(part => part.kind !== 'undefined')]);
		}
		if (keyOf(item) !== name) return;
		// { ...base, step() { return 2; } } has a method of its own.
		if (!ts.isPropertyAssignment(item) && !ts.isShorthandPropertyAssignment(item)) return slotOf(this.types.type(this.checker.getTypeAtLocation(literal)));
		// The y of { ...base, y } has the type of const y = i * 2. TypeScript shows i32 | 9 for the i32 of a v ?? 9.
		const shown = ts.isShorthandPropertyAssignment(item) && this.checker.getShorthandAssignmentValueSymbol(item)?.valueDeclaration, source = unwrap(ts.isPropertyAssignment(item) ? item.initializer : item.name);
		const { bindings, kinds } = this.types.machine ?? {}, value = this.types.expression(source), width = bindings?.get(item) ?? bindings?.get(shown) ?? kinds?.get(source);
		if (value.fields && ts.isObjectLiteralExpression(source)) return { ...value, fields: new Map([...value.fields].map(([key, field]) => [key, { ...field, value: this.#ownSlot(source, key) ?? field.value }])) };
		if (!width || width === 'f64') return value;
		return this.types.union(arms(value).map(part => ['number', 'native', 'unresolved'].includes(part.kind) ? this.types.stored(part, width) : part));
	}
	// The fields that a copied function finds through the this of the new record, with the types that it
	// knows. There is no answer if one of the functions can know another type than the record stores.
	#borrowed(literal) {
		const found = [], copies = literal.properties.map((item, i, all) => {
			// { ...a, show: () => 'q' } drops the function of a.
			if (ts.isSpreadAssignment(item)) {
				const later = new Set(all.slice(i + 1).flatMap(other => ts.isSpreadAssignment(other) ? this.checker.getTypeAtLocation(other.expression).getProperties().filter(field => !(field.flags & ts.SymbolFlags.Optional)).map(field => field.name) : keyOf(other) ?? []));
				// The copy gets every one of these functions.
				const own = this.checker.getTypeAtLocation(item.expression).getProperties().map(field => field.name), fields = () => own.filter(name => !later.has(name)).map(name => ({ name, functions: this.shared.inside(item.expression, new Set([...later, ...own.filter(other => other !== name)])) }));
				return { functions: this.shared.inside(item.expression, later), source: item.expression, fields, reaches: (fn, name) => fn.names.has(name) };
			}
			const value = ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) ? item.name : undefined, made = value && unwrap(value);
			if (!value || ts.isFunctionExpression(made) || ts.isArrowFunction(made)) return { functions: [] };
			const own = this.shared.only(value), functions = own ? [own.node].flatMap(node => this.shared.of(node) ?? []) : this.shared.at(value), fields = () => [{ name: keyOf(item), functions }];
			return own ? { functions, isOnly: true, fields } : { functions, source: ts.isPropertyAccessExpression(made) ? made.expression : undefined, fields, reaches: fn => fn.nodes.has(value) };
		}).filter(({ functions }) => functions.length);
		if (!copies.length) return found;
		// The constant kind of { kind: 'c', area: c.area } picks its type of a union. A new record is no Promise.
		const isPromise = part => this.types.isPromise(this.types.type(part)) || part.symbol?.name === 'PromiseLike';
		const target = contextualType(this.checker, literal), all = target ? parts(target).filter(part => !isPromise(part)) : [];
		const chosen = all.length > 1 ? parts(chosenMember(this.checker, this.checker.getNonNullableType(target), literal)).filter(part => !isPromise(part)) : all, places = chosen.filter(part => part.isIntersection() || part.flags & ts.TypeFlags.Object);
		const names = new Set([this.checker.getTypeAtLocation(literal), ...places].flatMap(type => type.getProperties().map(item => item.name)));
		// A copy of a B in the place of a B gives the function the types that it knows. The result of
		// a callback for map() shows only the type of the literal, and its place comes later.
		const named = type => type.isIntersection() ? type.types.every(named) : !!type.symbol?.declarations?.some(node => !ts.isObjectLiteralExpression(node) && !(ts.isTypeLiteralNode(node) && isAdded(node)));
		const isWritten = places.length === 1 && named(places[0]), isOther = !isWritten && places.some(named);
		const fits = (from, to) => !this.types.assignable(from, to, new Set(['existing record'])), slots = new Map();
		const slotOf = (type, name) => { const field = this.types.property(type, name); return field && this.#optional(field); };
		// The v: i32 | null of the place holds no null if neither this record nor a store of the program puts one there.
		const presentIn = (name, value) => {
			const isAbsent = part => ['null', 'undefined'].includes(part.kind), own = isWritten && value && arms(value).some(isAbsent) && this.#ownSlot(literal, name);
			return own ? this.types.union(arms(value).filter(part => !isAbsent(part) || arms(own).some(item => item.kind === part.kind || !this.#isPlain(item)) || this.stores.holds(name, part))) : value;
		};
		const slot = name => { if (!slots.has(name)) slots.set(name, isWritten ? slotOf(this.types.type(places[0]), name) : this.#ownSlot(literal, name)); return slots.get(name); }, stored = new Map();
		const storedIn = name => { if (!stored.has(name)) stored.set(name, presentIn(name, slot(name))); return stored.get(name); };
		// A record that shows the type of the place holds no function that knows another one.
		const shownBy = (source, name) => present(this.types.expression(source)).map(part => part.kind === 'object' && !this.types.property(part, name)?.readonly && slotOf(part, name));
		// The function certainly reads this.name, and the new record has no such field.
		const isMissing = (name, { type }, isOnly) => isOnly && !!type && !arms(type).some(part => part.kind === 'undefined');
		// Without a written place the record has the types of its own values, and a later place needs the types that the function knows.
		const fitting = (fn, source, isOnly) => {
			let isShown = false;
			const found = this.shared.match(fn, (name, field) => {
				if (!names.has(name)) return !isMissing(name, field, isOnly);
				const own = slot(name), { type, isChanged } = field;
				if (!own || isOther) return false;
				if (type && [own, storedIn(name)].some(own => fits(own, type) && (!isWritten || !isChanged || fits(type, own)))) return true;
				const shown = source ? shownBy(source, name) : [];
				return isShown = shown.length > 0 && shown.every(type => type && fits(own, type) && (!isWritten || fits(type, own)));
			}, { isOnly, names });
			return { ...found, isShown };
		};
		// Two records of other parts of the program can have a get as well. If one of these functions fits, it is the likely one.
		// A function out of a list, or a field of an unknown type, proves nothing about this record.
		// const traits = { text: lamp.text } only keeps the function for other records.
		const wrongIn = ({ isOnly, reaches, fields }) => {
			for (const { name: key, functions } of fields()) {
				const wrong = functions.map(fn => isOnly || reaches(fn, key) ? this.shared.match(fn, (name, field) => {
					if (!names.has(name)) return !isMissing(name, field, isOnly);
					const own = slot(name);
					return !own || !field.type || this.shared.accepts(field, own) || this.shared.accepts(field, storedIn(name));
				}, { isOnly, names }).misfit : undefined);
				if (wrong.length && wrong.every(Boolean) && this.shared.calls(literal, key, !names.has(wrong[0]))) return wrong[0];
			}
		};
		for (const copy of copies) for (const fn of copy.functions) {
			const { source, isOnly } = copy, { fields, isShown } = fitting(fn, source, isOnly);
			// const r1 = { v: 2.5, run } can hold a function that knows only an i32 as long as nothing calls it there.
			if (fields && !(isShown && wrongIn(copy))) {
				for (const [name, { type, isChanged }] of fields) if (names.has(name)) {
					const own = slot(name), isKnown = type && (fits(own, type) || fits(storedIn(name), type));
					found.push(...(isKnown ? [[name, type, isChanged]] : isWritten ? [[name, own, true]] : shownBy(source, name).map(type => [name, type, true])));
				}
				continue;
			}
			const wrong = wrongIn(copy);
			if (wrong) this.lentFields.set(literal, wrong), this.misfits.add(literal);
			return;
		}
		return found;
	}
	// What the methods and the copied functions of a literal read through this.
	#readsThis(literal, made) {
		const found = [], visit = node => {
			if (node.kind === ts.SyntaxKind.ThisKeyword) return void found.push(node);
			// The method of a literal in the body has a this of its own, but { a: this.x } reads the outer one.
			if (ts.isMethodDeclaration(node) || ts.isAccessor(node)) return visit(node.name);
			if (!ts.isFunctionDeclaration(node) && !ts.isFunctionExpression(node) && !ts.isClassLike(node)) ts.forEachChild(node, visit);
		};
		const lent = this.#borrowed(literal);
		if (!lent) return false;
		const lentTypes = [...lent];
		for (const item of literal.properties) {
			const fn = ts.isPropertyAssignment(item) ? unwrap(item.initializer) : item;
			if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isFunctionExpression(fn)) ts.forEachChild(fn, visit);
			// Another record can get this function later. So the function has to know each type that the place can store.
			const own = (ts.isFunctionExpression(fn) || ts.isMethodDeclaration(fn)) && this.shared.of(fn);
			if (own && this.shared.isShared(own)) {
				const { fields } = this.shared.match(own, (name, { type }) => { const slot = type && this.#ownSlot(literal, name); return !!type && (!slot || this.shared.canRead(slot, type)); }, { names: literal.properties.map(keyOf) });
				if (!fields) return false;
				for (const [name, { type, isChanged }] of fields) lentTypes.push([name, type, isChanged]);
			}
		}
		const reads = (name, type, isExact, isChanged) => made.place && made.at && !made.at.outer && !!made.read.push({ at: made.at.path, path: [name], type, isExact, isChanged });
		return lentTypes.every(([name, type, isChanged]) => reads(name, type, true, !!isChanged)) && found.every(({ parent }) => ts.isPropertyAccessExpression(parent) && reads(parent.name.text, this.types.expression(parent)));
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
	listMethod(node) { return this.#methodOf(node, ['Array', 'ReadonlyArray']); }
	#promiseMethod(node) { return this.#methodOf(node, ['Promise', 'PromiseConstructor']); }
	#methodOf(node, owners) {
		const { declaration } = this.checker.getResolvedSignature(node) ?? {}, owner = declaration?.parent?.name;
		return !declaration?.body && ts.isPropertyAccessExpression(node.expression) && owners.includes(owner?.text) &&
			this.types.trustedIntrinsics.has(this.types.symbol(owner)) ? declaration.name.text : undefined;
	}
	#call(node, made, depth, frame) {
		const callee = unwrap(node.expression), { declaration } = this.checker.getResolvedSignature(node) ?? {};
		const own = ts.isIdentifier(callee) && frame?.args?.get(this.types.symbol(callee)?.valueDeclaration);
		if (own) made.hides = true;
		// run(() => [1]) calls the function of its argument.
		const isCalled = use => ts.isCallExpression(use.parent) && use.parent.expression === use;
		const fn = own ? this.#otherUses(callee, this.types.symbol(callee).valueDeclaration).every(isCalled) && this.functionOf(own) :
			declaration?.body && declaration, others = own ? [] : fn && this.types.otherBodies(fn, callee);
		// Behind the shown class can be another one. Then each of the methods has to make a new value.
		// A method can read a list that another one has returned before, so only a new argument counts there.
		const hasNames = item => ts.isIdentifier(item) ? item.parent.name !== item : item.kind === ts.SyntaxKind.ThisKeyword || !!ts.forEachChild(item, hasNames);
		const isFollowed = item => !others.length || (ts.isArrayLiteralExpression(unwrap(item)) || ts.isObjectLiteralExpression(unwrap(item))) && !hasNames(item);
		if (fn && others) return Math.min(...[fn, ...others].map(fn => {
			const args = new Map(), last = node.arguments.findIndex(ts.isSpreadElement), parameters = this.#parameters(fn);
			for (const [i, item] of node.arguments.entries()) if ((last < 0 || i < last) && parameters[i] && isFollowed(item)) args.set(parameters[i], item);
			return this.#results(fn, made, depth, { fn, args, parent: frame });
		}));
		const method = this.listMethod(node), promised = method ? undefined : this.#promiseMethod(node);
		if (promised) {
			const source = () => this.#levels(node.expression.expression, made, depth, frame), [first, second] = node.arguments, isGiven = item => item && !(ts.isIdentifier(item) && item.text === 'undefined');
			const handled = item => { const fn = this.functionOf(item); return fn ? this.#results(fn, made, depth, { fn, parent: frame }) : 0; };
			if (promised === 'resolve') return first ? this.#levels(first, made, depth, frame) : Infinity;
			if (promised === 'finally') return source();
			if (promised === 'catch') return Math.min(source(), isGiven(first) ? handled(first) : Infinity);
			return promised === 'then' ? Math.min(isGiven(first) ? handled(first) : source(), isGiven(second) ? handled(second) : Infinity) : 0;
		}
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
		if (ts.isInJSFile(fn) ? ts.getEffectiveReturnTypeNode(fn) : fn.type && !isProjected(fn.type)) made.hides = true;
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
