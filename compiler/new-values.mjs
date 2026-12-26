// SilicTS proof that a list or record has no other name yet. Project license not selected.
import ts from 'typescript';
import { isProjected } from './numeric-constructors.mjs';
import { isScriptRead } from './script-numbers.mjs';

const unwrap = node => { while (node && ts.isParenthesizedExpression(node) && !isScriptRead(node)) node = node.expression; return node; };
const arms = value => value.kind === 'union' ? value.items : [value];
const isAbsent = item => item.kind === 'null' || item.kind === 'undefined';
// These hand each element to the callback alone. Their result does not hold it.
const visitors = new Set(['forEach', 'map', 'some', 'every', 'findIndex']);

/**
 * A place that can store more than a value holds, such as (i32 | null)[] for
 * [1, 2], accepts only a value that no other name reaches. A repaired name would
 * otherwise read the null as an i32. This class follows an expression to the
 * literals and constructors that make its value.
 */
export class NewValues {
	constructor(types) { this.types = types; this.checker = types.checker; }
	#find(place, levels) {
		// levels: how much of the value is new. keys: the names in its records, by level.
		// read and added: what another name of the whole record still reads or can add.
		const made = { place, keys: new Map(), deepest: -1, steps: 0, read: new Set(), added: new Set() };
		made.levels = Math.min(levels(made), made.deepest + 1);
		return made;
	}
	/** What this expression makes for a place of the given type. */
	expression(node, place) { return this.#find(place, made => this.#levels(node, made, 0)); }
	/** What each call of this function makes. */
	result(fn, place) { return this.#find(place, made => this.#results(fn, made, 0, { fn })); }
	/** What each element of this list holds. */
	element(list) { return this.#find(undefined, made => this.#levels(list, made, -1) - 1); }
	/** Whether a value fits its place, or why not. find() says how much of the value is new. */
	placed(value, place, find, path = '', state = new Set()) {
		const fits = item => this.types.assignable(item, place, new Set(state), path), issue = fits(value);
		if (!issue) return;
		const made = find();
		return made.levels ? fits(this.renewed(value, made)) ?? (this.#keeps(value, place, made) ? undefined : issue) : issue;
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
			const known = names.get(depth) ?? new Set();
			names.set(depth, known);
			for (const name of keysOf(item)) {
				known.add(name);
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
	#keeps(value, place, made) {
		if (!made.read.size && !made.added.size) return true;
		const records = item => arms(item).filter(part => !isAbsent(part)), places = records(place);
		if (places.some(part => part.kind !== 'object' || part.type && this.checker.getIndexInfosOfType(part.type).length)) return false;
		if ([...made.added].some(name => places.some(part => this.types.property(part, name)))) return false;
		const field = (parts, name) => {
			const found = parts.map(part => this.types.property(part, name));
			return found.some(Boolean) && this.types.union([...found.filter(Boolean).map(item => item.value), ...found.some(item => !item || item.optional) ? [{ kind: 'undefined' }] : []]);
		};
		const from = records(value), changed = [];
		for (const name of made.read) {
			const stored = field(places.filter(part => this.types.property(part, name)), name), read = field(from, name);
			if (!stored) continue;
			const fits = target => target && !this.types.assignable(stored, target, new Set(['existing record']));
			if (!fits(read)) return false;
			if (!from.every(part => fits(field([part], name)))) changed.push(name);
		}
		// A test of one such field tells TypeScript the type of the other one.
		return changed.length < 2;
	}
	#levels(node, made, depth, frame) {
		node = unwrap(node);
		// The T of a generic function can be a list that somebody else holds.
		const isScalar = type => type.kind === 'union' ? type.items.every(isScalar) : this.types.isScalar(type);
		const described = this.types.type(this.checker.getTypeAtLocation(node));
		if (isScalar(described)) return Infinity;
		if (++made.steps > 5000) return 0;
		const follow = (item, at = depth) => this.#levels(item, made, at, frame), least = nodes => Math.min(...nodes.map(item => follow(item)));
		// The expression makes a list or record with these parts.
		const make = (...parts) => { made.deepest = Math.max(made.deepest, depth); return 1 + Math.min(...parts); };
		if (ts.isArrayLiteralExpression(node))
			return make(...node.elements.map(item => ts.isSpreadElement(item) ? Math.max(0, follow(item.expression) - 1) : follow(item, depth + 1)));
		if (ts.isObjectLiteralExpression(node)) {
			// A method or getter reads the fields of its record through this.
			const isBound = item => item.declarations?.some(part => ts.isMethodDeclaration(part) || ts.isAccessor(part) || ts.isMethodSignature(part)) ||
				item.valueDeclaration && ts.isPropertyAssignment(item.valueDeclaration) && ts.isFunctionExpression(unwrap(item.valueDeclaration.initializer));
			if (this.checker.getTypeAtLocation(node).getProperties().some(isBound)) return 0;
			const keys = made.keys.get(depth) ?? new Set();
			made.keys.set(depth, keys);
			return make(...node.properties.map(item => {
				keys.add(item.name && !ts.isComputedPropertyName(item.name) ? item.name.text : undefined);
				return ts.isPropertyAssignment(item) ? follow(item.initializer, depth + 1) : ts.isShorthandPropertyAssignment(item) ? follow(item.name, depth + 1) : 0;
			}));
		}
		if (ts.isConditionalExpression(node)) return least([node.whenTrue, node.whenFalse]);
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
		if (ts.isNewExpression(node)) {
			// new Map([['a', [level]]]) copies the values out of its list of pairs.
			const { nativeOrigin } = described, pairs = Number(nativeOrigin === 'Map');
			if (!['Set', 'Map'].includes(nativeOrigin)) return 0;
			return node.arguments?.length ? Math.max(make(0), follow(node.arguments[0], depth - pairs) - pairs) : make(Infinity);
		}
		return ts.isCallExpression(node) ? this.#call(node, made, depth, frame) : 0;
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
		return skipped ? Math.max(0, this.#levels(source, made, depth - skipped, frame) - skipped) : 0;
	}
	#name(node, made, depth, frame) {
		const holder = this.types.symbol(node)?.valueDeclaration, path = [];
		let root = holder;
		for (; root && ts.isBindingElement(root); root = root.parent.parent) {
			if (root.dotDotDotToken || root.initializer) return 0;
			const key = root.propertyName ?? root.name, isList = ts.isArrayBindingPattern(root.parent);
			if (!isList && !ts.isIdentifier(key) && !ts.isStringLiteral(key)) return 0;
			path.unshift(isList ? root.parent.elements.indexOf(root) : key.text);
		}
		let source, outer = frame;
		if (root && ts.isParameter(root)) {
			if (frame && root.parent !== frame.fn || root.dotDotDotToken || root.initializer) return 0;
			outer = frame?.parent;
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
		const others = this.#otherUses(node, holder);
		if (others.length && (depth || !others.every(use => this.#isHarmless(use, made)))) return 0;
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
	// Another use of a new record can read fields that the place does not change,
	// or give the record to a place that adds no other field.
	#isHarmless(use, made) {
		let { parent } = use;
		for (; ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent); parent = parent.parent) use = parent;
		const parts = this.types.type(this.checker.getTypeAtLocation(use));
		if (ts.isPropertyAccessExpression(parent)) {
			const isList = arms(parts).some(part => part.items || part.nativeOrigin);
			if (arms(parts).some(part => part.classType) || isList && !['length', 'size'].includes(parent.name.text)) return false;
			made.read.add(parent.name.text);
			return true;
		}
		if (arms(parts).some(part => part.kind !== 'object' || part.nativeOrigin || part.classType)) return false;
		if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name) && parent.name.elements.every(item => !item.dotDotDotToken && (item.propertyName ? ts.isIdentifier(item.propertyName) : ts.isIdentifier(item.name)))) {
			for (const item of parent.name.elements) made.read.add((item.propertyName ?? item.name).text);
			return true;
		}
		const type = this.checker.getContextualType(use);
		if (!type || !made.place) return false;
		if (type === made.place.type) return true;
		const place = this.types.type(type);
		if (place.kind !== 'object' || place.nativeOrigin || type.flags & ts.TypeFlags.TypeParameter || type.getCallSignatures().length || this.checker.getIndexInfosOfType(type).length) return false;
		for (const property of type.getProperties()) made[property.flags & ts.SymbolFlags.Optional ? 'added' : 'read'].add(property.name);
		return true;
	}
	/** The name of the built-in list method that this expression calls. */
	listMethod(node) {
		const { declaration } = this.checker.getResolvedSignature(node) ?? {}, owner = declaration?.parent?.name;
		return !declaration?.body && ts.isPropertyAccessExpression(node.expression) && ['Array', 'ReadonlyArray'].includes(owner?.text) &&
			this.types.trustedIntrinsics.has(this.types.symbol(owner)) ? declaration.name.text : undefined;
	}
	#call(node, made, depth, frame) {
		const callee = unwrap(node.expression), { declaration } = this.checker.getResolvedSignature(node) ?? {};
		const own = ts.isIdentifier(callee) && frame?.args?.get(this.types.symbol(callee)?.valueDeclaration);
		// run(() => [1]) calls the function of its argument.
		const isCalled = use => ts.isCallExpression(use.parent) && use.parent.expression === use;
		const fn = own ? this.#otherUses(callee, this.types.symbol(callee).valueDeclaration).every(isCalled) && this.functionOf(own) :
			declaration?.body && this.types.isOnlyBody(declaration, callee) && declaration;
		if (fn) {
			const args = new Map(), last = node.arguments.findIndex(ts.isSpreadElement);
			for (const [i, item] of node.arguments.entries()) if ((last < 0 || i < last) && fn.parameters[i]) args.set(fn.parameters[i], item);
			return this.#results(fn, made, depth, { fn, args, parent: frame });
		}
		const method = this.listMethod(node);
		if (!method) return 0;
		const list = node.expression.expression, follow = (item, at = depth) => this.#levels(item, made, at, frame);
		const make = inner => { made.deepest = Math.max(made.deepest, depth); return 1 + Math.max(0, inner); };
		if (method === 'map') {
			const callback = this.functionOf(node.arguments[0]);
			return make(callback ? this.#results(callback, made, depth + 1, { fn: callback, parent: frame }) : 0);
		}
		if (method === 'slice' || method === 'filter' && this.readsOnly(node.arguments[0])) return make(follow(list) - 1);
		if (method === 'concat') return make(Math.min(...[list, ...node.arguments].map(item =>
			this.types.type(this.checker.getTypeAtLocation(item)).items ? follow(item) - 1 : follow(item, depth + 1))));
		if (method === 'filter') return make(0);
		if (method === 'reverse' || method === 'values') return follow(list);
		if (method === 'entries') return make(1 + Math.max(0, follow(list, depth + 1) - 1));
		return ['at', 'pop', 'shift'].includes(method) || method === 'find' && this.readsOnly(node.arguments[0]) ? this.#part(list, [undefined], made, depth, frame) : 0;
	}
	#results(fn, made, depth, frame) {
		if (!fn?.body || fn.asteriskToken) return 0;
		for (let at = frame.parent; at; at = at.parent) if (at.fn === fn) return 0;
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
		return !!fn && fn.parameters.length < 3 && this.#readsParameter(fn, 0);
	}
	#readsParameter(fn, index, seen = new Set()) {
		const parameter = fn.parameters[index];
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
