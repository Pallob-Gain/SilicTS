// SilicTS generic class inference for the numeric source checker. Project license not selected.
import ts from 'typescript';
import { commonType, isFloat, underlyingType } from './numeric-rules.mjs';
import { isScriptRead } from './script-numbers.mjs';

// Integer constants of one slot need the first type that holds them all. The
// slot of an existing container keeps its type. New literals take that type,
// but a fraction never becomes an integer. It keeps its own type, and the check
// of the existing container reports the difference.
export function joinWidths(items, pointer) {
	const held = items.flatMap(item => item.held ?? []);
	if (held.length && (held.some(isFloat) || !items.some(isFraction))) items = held;
	else items = items.map(item => item.held ?? item);
	return items.every(item => typeof item !== 'string' && item.family !== 'floating') ? underlyingType(items) : commonType(items, { pointer });
}

export const isFraction = item => typeof item === 'string' ? isFloat(item) : item?.family === 'floating';

// Only anonymous data literals can be re-created structurally. Never
// manufacture a replacement for a class, alias, method or index signature.
// Keys come from TS symbols, so quote rather than interpret them as code.
// A named type keeps its identity: the text refers to it by a placeholder
// that specialize resolves in the scope of the declaration.
export function projectedArgument(type, widths, tools) {
	const { checker, pointer, annotated, names } = tools;
	const used = new Set();
	let isGiven = false;
	// The types that a value can have at a path, in new and in existing records.
	const places = new Map();
	function placesAt(path) {
		const at = JSON.stringify(path);
		if (!places.has(at)) places.set(at, objects(path.length ? placesAt(path.slice(0, -1)).flatMap(t => inside(t, path.at(-1))) : [type]));
		return places.get(at);
	}
	const objects = list => list.flatMap(t => t.isUnion() ? t.types : t).filter(t => t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection));
	function inside(t, key) {
		if (checker.isArrayType(t)) return key === '*' ? checker.getTypeArguments(t)[0] : [];
		if (checker.isTupleType(t)) return checker.getTypeArguments(t)[key] ?? [];
		const field = checker.getPropertyOfType(t, key);
		return field ? checker.getTypeOfSymbol(field) : [];
	}
	// An i32 in a dictionary cannot hold the 0.5 of a new record beside it. Both keep their types.
	const holdsAll = (t, below, depth) => below.every(([key, items]) => {
		const kinds = JSON.parse(key).slice(depth).reduce((types, name) => objects(types).flatMap(item => inside(item, name)), [t]).map(item => annotated(checker.getNonNullableType(item)));
		return !items.some(isFraction) || kinds.every(kind => !kind || isFloat(kind));
	});
	// In on ? row : { m: 5 } and on ? row : {}, the new record takes the type that row: Row names for m. Its default does the same.
	// The written type of a field names its storage. A new { m: 5 } has no written type.
	function givenField(path, key, own) {
		const at = JSON.stringify([...path, key]).slice(0, -1), below = [...widths].filter(([item]) => item.startsWith(at) && [',', ']'].includes(item[at.length]));
		if (!below.length || below.some(([, items]) => items.some(item => item.held))) return;
		const isWritten = item => item.declarations?.every(decl => ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl) || ts.isParameter(decl) || ts.isAccessor(decl));
		const [field, ...others] = placesAt(path).flatMap(t => {
			const item = checker.getPropertyOfType(t, key);
			if (item) return tools.missing && isWritten(item) ? checker.getTypeOfSymbol(item) : [];
			// The new { m: 3 } in on ? table : { m: 3 } stores the f32 of table: Record<string, f32>.
			const entry = checker.getIndexInfosOfType(t).find(info => info.keyType.flags & ts.TypeFlags.String);
			return entry && (entry.declaration || t.objectFlags & ts.ObjectFlags.Mapped) && (!own || checker.isTypeAssignableTo(own, entry.type)) && holdsAll(entry.type, below, path.length + 1) ? entry.type : [];
		});
		if (!field) return;
		// The {} in on ? row : { inner: {} } lacks a field of row.inner, so each of its fields finds its own type.
		if (own && placesAt([...path, key]).some(isRecord) && !checker.isTypeAssignableTo(own, field)) return;
		const before = isGiven;
		isGiven = true;
		try {
			const text = project(field, [...path, key]);
			// A { m: f32 } | { m: i64 } names no single type for the new record.
			if (!text || others.some(other => project(other, [...path, key]) !== text)) return '';
			for (const [item] of below) used.add(item);
			return text;
		} finally { isGiven = before; }
	}
	function named(t, path) {
		const symbol = t.aliasSymbol ?? t.symbol;
		const decl = symbol?.declarations?.find(d => d.name && ts.isIdentifier(d.name) && (ts.isClassLike(d) || ts.isInterfaceDeclaration(d) ||
			ts.isTypeAliasDeclaration(d) || ts.isJSDocTypedefTag(d) || ts.isEnumDeclaration(d) || ts.isTypeParameterDeclaration(d)));
		if (!decl || !names || !t.aliasSymbol && t.flags & ts.TypeFlags.Object && !(t.objectFlags & (ts.ObjectFlags.ClassOrInterface | ts.ObjectFlags.Reference))) return;
		const args = t.aliasSymbol ? t.aliasTypeArguments ?? [] : t.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t) : [];
		const count = decl.typeParameters?.length ?? 0;
		if (args.length < count || args.length > count + 1) return;
		const items = all(args.slice(0, count), (item, i) => project(item, [...path, 'type' + i]));
		if (!items) return;
		const name = '__Named' + names.size;
		names.set(name, decl);
		return name + (count ? '<' + items.join(',') + '>' : '');
	}
	// E and E.A keep their identity too. A union lists the members of E.
	function enumeration(members, path) {
		const key = JSON.stringify(path), parts = new Set();
		if (widths.has(key)) used.add(key);
		for (const member of members) {
			const whole = checker.getBaseTypeOfLiteralType(member), item = member.symbol?.valueDeclaration;
			const decl = whole.symbol?.declarations?.find(ts.isEnumDeclaration) ?? (item && ts.isEnumMember(item) ? item.parent : undefined);
			if (!decl || !names) return;
			const name = [...names].find(([, other]) => other === decl)?.[0] ?? '__Named' + names.size;
			names.set(name, decl);
			const all = (whole.isUnion() ? whole.types : [whole]).every(part => part === member || members.includes(part));
			parts.add(all || !ts.isEnumMember(item) || !ts.isIdentifier(item.name) ? name : name + '.' + item.name.text);
		}
		return parts.size > 1 ? '(' + [...parts].join('|') + ')' : [...parts][0];
	}
	const isValue = t => t.flags === ts.TypeFlags.NumberLiteral;
	// [5, 6] as const satisfies readonly f64[] stores no int in its slots, and
	// [level] stores the 0.5 | 5 of level after a test has shown a 5.
	function literals(members, path) {
		const key = JSON.stringify(path), items = isGiven ? undefined : widths.get(key);
		if (items) used.add(key);
		// A constant alone takes the type that is shown. The u8 of u8[] | (0.5 | 5)[] belongs to another arm.
		// The 7.0 of Thread.spawn(() => ({ real: 7.0 })) shows a 7 there and is stored as an f32.
		const width = items?.some(item => typeof item === 'string' || isFraction(item)) && joinWidths(items, pointer);
		// The 0.7 of load() ?? { m: 0.7 } is stored like the 0.1 | 0.7 of the script function load.
		const isShared = width === 'f32' && tools.literalWidth(members) === 'f64' && items.every(item => typeof item !== 'string' && !item.held);
		const values = width && !isShared && (tools.isDeclared(key) || width !== tools.literalWidth(members)) ? tools.declared(key, width) : members.map(t => t.value);
		return !values ? width : values.length > 1 ? '(' + values.join('|') + ')' : String(values[0]);
	}
	const isRecord = t => !!(t.symbol?.flags & (ts.SymbolFlags.ObjectLiteral | ts.SymbolFlags.TypeLiteral)) && !t.getCallSignatures().length &&
		!t.getConstructSignatures().length && !checker.getIndexInfosOfType(t).length;
	// A type that names itself without an alias has no text. The first part without a text ends the
	// walk, because { kind: 'a'; next?: S } | { kind: 'b'; next?: S } would double it at every level.
	const open = new Set();
	const all = (list, read) => {
		const items = [];
		for (const [i, item] of list.entries()) {
			const text = read(item, i);
			if (!text) return;
			items.push(text);
		}
		return items;
	};
	function project(t, path, apart = false) {
		if (!t || path.length > 32 || open.has(t)) return;
		if (!(t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Union))) return projected(t, path, apart);
		open.add(t);
		try { return projected(t, path, apart); } finally { open.delete(t); }
	}
	// The arms { kind: 'a', v: int } | { kind: 'b', v: f64 } have their own slots.
	function projected(t, path, apart) {
		const members = (t.isUnion() ? t.types : [t]).filter(item => item.flags & ts.TypeFlags.EnumLike && annotated(item));
		if (members.length && (!t.isUnion() || members.length === t.types.length)) return enumeration(members, path);
		if (t.aliasSymbol && !(t.isUnion() ? checker.isTypeAssignableTo(t, checker.getNumberType()) : annotated(t))) return named(t, path);
		// A union can hold one width beside other values. Project each arm.
		const numeric = checker.isTypeAssignableTo(t, checker.getNumberType()) && annotated(t);
		if (!numeric && isValue(t) && (isGiven || tools.literalWidth)) return literals([t], path);
		if (numeric || t.flags & ts.TypeFlags.NumberLiteral && !tools.exact) {
			const key = JSON.stringify(path), matches = isGiven ? undefined : widths.get(key);
			if (matches) used.add(key);
			if (apart && numeric && numeric !== 'f64' && matches?.some(item => item.held === numeric)) return numeric;
			const width = matches ? joinWidths(matches, pointer) : numeric;
			// A 0.5 | 5 in its own storage keeps its values.
			return numeric && width === numeric && t.isUnion() && t.types.every(isValue) ? '(' + t.types.map(item => item.value).join('|') + ')' : width;
		}
		if (t.flags & ts.TypeFlags.String) return 'string';
		if (t.flags & ts.TypeFlags.Boolean) return 'boolean';
		for (const [flag, text] of [[ts.TypeFlags.Undefined, 'undefined'], [ts.TypeFlags.Null, 'null'], [ts.TypeFlags.Void, 'void'], [ts.TypeFlags.BigInt, 'bigint']])
			if (t.flags & flag) return text;
		if (t.isStringLiteral()) return JSON.stringify(t.value);
		if (t.flags & ts.TypeFlags.BooleanLiteral) return checker.typeToString(t);
		if (t.isUnion() && !(t.flags & ts.TypeFlags.EnumLike)) {
			// TS normalizes the records of one literal into a union. They
			// still share the slots of that literal.
			const values = isGiven || tools.literalWidth ? t.types.filter(isValue) : [];
			const arms = t.types.filter(item => !members.includes(item) && !values.includes(item)), isApart = apart || arms.filter(isRecord).length > 1;
			const items = all(arms, item => project(item, path, !!(item.flags & ts.TypeFlags.Object) && isApart));
			// No union can hold an f64 and an f32. A later round knows the type of both numbers.
			if (!items || new Set(items.filter((_, i) => annotated(arms[i]))).size > 1) return;
			if (members.length) items.push(enumeration(members, path));
			if (values.length) items.push(literals(values, path));
			return items.every(Boolean) ? '(' + [...new Set(items)].join('|') + ')' : undefined;
		}
		if (checker.isArrayType(t)) {
			const item = project(checker.getTypeArguments(t)[0], [...path, '*'], apart);
			if (item) return t.symbol?.name === 'ReadonlyArray' ? '(readonly ' + item + '[])' : item + '[]';
		} else if (checker.isTupleType(t)) {
			if (t.target.elementFlags.some(flag => flag !== ts.ElementFlags.Required) || tools.missing?.(path)?.some(([key]) => key >= t.target.elementFlags.length)) return;
			const items = all(checker.getTypeArguments(t), (item, i) => project(item, [...path, i], apart));
			if (items) return t.target.readonly ? '(readonly [' + items.join(',') + '])' : '[' + items.join(',') + ']';
		} else if (isRecord(t)) {
			const properties = [];
			for (const field of t.getProperties()) {
				if (!(field.flags & ts.SymbolFlags.Property) || field.name.startsWith('__@')) return;
				// const { o = 'a' } = on ? { o: 'b' } : {} shows only the 'b' of the record.
				const [, other, isText] = tools.missing?.(path)?.find(([key]) => key === field.name) ?? [], at = [...path, field.name];
				const own = checker.getTypeOfSymbol(field), shown = isText && !(other.flags & ts.TypeFlags.Literal) ? checker.getBaseTypeOfLiteralType(own) : own;
				const given = isGiven ? undefined : givenField(path, field.name, own);
				const items = given ? [given] : all(other && !checker.isTypeAssignableTo(other, shown) ? [shown, other] : [shown], item => project(item, at, apart));
				if (!items || given === '') return;
				const value = items.length > 1 ? '(' + items.join('|') + ')' : items[0];
				// A mapped type such as Readonly<T> decides for itself.
				const flags = field.links?.checkFlags ?? field.checkFlags ?? 0;
				const readonly = flags & (ts.CheckFlags.Mapped | ts.CheckFlags.Readonly) ? flags & ts.CheckFlags.Readonly :
					field.valueDeclaration && ts.getCombinedModifierFlags(field.valueDeclaration) & ts.ModifierFlags.Readonly;
				properties.push((readonly ? 'readonly ' : '') + JSON.stringify(field.name) + (field.flags & ts.SymbolFlags.Optional ? '?:' : ':') + value);
			}
			for (const [key, type] of !isGiven && tools.missing?.(path) || []) if (!checker.getPropertyOfType(t, key)) {
				const value = givenField(path, key) ?? project(type, [...path, key], apart);
				if (!value) return;
				properties.push(JSON.stringify(key) + '?:' + value);
			}
			return '{' + properties.join(';') + '}';
		}
		return named(t, path);
	}
	const result = project(type, []);
	if (used.size === widths.size) return result;
}

// T of an int | string holds one width beside values of other types.
export function isMixed(type, checker) {
	if (!type?.isUnion()) return false;
	const count = type.types.filter(item => checker.isTypeAssignableTo(item, checker.getNumberType())).length;
	return count > 0 && count < type.types.length;
}

// TypeScript shows number for f64 and for every width that it has widened.
export const isWidened = type => type.flags === ts.TypeFlags.Number;

// The value in parentheses. Those around a JavaScript read give its number,
// not its slot. A JSDoc cast declares the slots of its value.
export function openValue(node) {
	while (ts.isParenthesizedExpression(node) && !(isScriptRead(node) ? !ts.isArrayLiteralExpression(node.expression) : ts.isJSDocTypeAssertion(node))) node = node.expression;
	return node;
}

// The widths of the numbers in a fresh literal, by their path. An aliased
// container keeps the exact slots of its own type. It is listed in sources.
// follows(item) is true for a container whose own type is still open, and false
// for a value that says nothing yet.
export function freshWidths(value, widths, tools, path = []) {
	const { checker, term, annotated, sources, follows } = tools, given = value;
	value = openValue(value);
	while (ts.isAsExpression(value) && ts.isConstTypeReference(value.type) || ts.isNonNullExpression(value)) value = openValue(value.expression);
	// [1, 2] satisfies f64[] and the target of list = [1, 2] name the slots of the literal.
	const written = item => freshWidths(item, widths, tools.written ? { ...tools, term: item => tools.written(item) ?? term(item) } : tools, path);
	if (ts.isSatisfiesExpression(value) && tools.written) return written(value.expression);
	const next = (item, key) => freshWidths(item, widths, tools, key === undefined ? path : [...path, key]);
	const add = (path, width) => {
		const key = JSON.stringify(path);
		if (width) widths.set(key, [...widths.get(key) ?? [], width]);
	};
	const seen = new Set();
	// The elements of a spread are copied. Every deeper container is shared,
	// and its type is fixed unless the literal decides it (`open`).
	function slots(type, path, copied = false, open = false, source = undefined) {
		type = checker.getNonNullableType(type);
		const kind = source && tools.fieldKind?.(source);
		// The number[] of const base = { l: [1], run } does not name the i32 of its elements.
		if (!kind && tools.unknown && type.flags & ts.TypeFlags.Number) return tools.unknown(JSON.stringify(path));
		const width = kind || annotated(type);
		if (width) return add(path, copied || open ? width : { held: width });
		// { ...row } copies the number of a v: 0.5 | 2.5. The field of a script record holds an f64. The record in [row] keeps its type.
		const own = source && copied && holdsFixed(type) && (tools.isScript?.(source) ? 'f64' : tools.shownKind?.(type));
		if (own) {
			add(path, own);
			if (isPlain(type)) return;
		}
		// interface Path { start: f64 } names the f64 beside the new { start: 3 }.
		const isNamed = tools.unknown && !type.isUnion() && (type.aliasSymbol || type.symbol?.flags & ts.SymbolFlags.Interface) && !type.symbol?.declarations?.some(item => item.getSourceFile().isDeclarationFile);
		if (isNamed && !tools.unfolds()) return tools.unknown(JSON.stringify(path));
		if (seen.has(type) || path.length > 32 || type.aliasSymbol && !isNamed) return;
		seen.add(type);
		if (type.isUnion()) for (const item of type.types) slots(item, path, copied, open);
		else if (checker.isArrayType(type)) slots(checker.getTypeArguments(type)[0], [...path, '*'], false, open);
		else if (checker.isTupleType(type)) checker.getTypeArguments(type).forEach((item, i) => slots(item, [...path, i], false, open));
		else if (isNamed || type.symbol?.flags & (ts.SymbolFlags.ObjectLiteral | ts.SymbolFlags.TypeLiteral))
			for (const field of type.getProperties()) slots(checker.getTypeOfSymbol(field), [...path, field.name], false, open, field);
		seen.delete(type);
	}
	if (ts.isConditionalExpression(value)) {
		// new Set([typeof x === 'string' ? x : 0.5]) stores the f64 of x, although only the 0.5 shows a number.
		const shown = tools.whole && checker.getTypeAtLocation(value), kind = shown?.isUnion() && !shown.types.some(part => part.flags & ts.TypeFlags.Object) &&
			shown.types.some(part => part.flags & ts.TypeFlags.NumberLike) && term(value);
		if (typeof kind === 'string') {
			add(path, kind);
			return true;
		}
		return next(value.whenTrue) && next(value.whenFalse);
	}
	const choice = ts.isBinaryExpression(value) && ts.tokenToString(value.operatorToken.kind);
	if (['??', '||', '&&', '=', '??=', '||=', '&&='].includes(choice) &&
		!checker.isTypeAssignableTo(checker.getNonNullableType(checker.getTypeAtLocation(value)), checker.getNumberType()))
		return (['&&', '=', '&&='].includes(choice) || next(value.left)) && (choice.endsWith('=') ? written : next)(value.right);
	if (ts.isObjectLiteralExpression(value)) return value.properties.every((field, i) => {
		if (ts.isSpreadAssignment(field)) {
			if (!sources) return false;
			sources.push(field.expression);
			if (follows?.(field.expression) === false) return true;
			const later = new Set(value.properties.slice(i + 1).map(item => item.name?.text));
			for (const item of checker.getTypeAtLocation(field.expression).getProperties())
				if (!later.has(item.name)) slots(checker.getTypeOfSymbol(item), [...path, item.name], !tools.leaf, follows?.(field.expression), item);
				else tools.replaced?.(field, item, JSON.stringify([...path, item.name]));
			return value.properties.slice(i + 1).every(item => !ts.isSpreadAssignment(item));
		}
		// A method stores no number.
		if (tools.leaf && (ts.isMethodDeclaration(field) || ts.isAccessor(field))) return true;
		return (ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) &&
			(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name) || ts.isNumericLiteral(field.name)) && next(field.initializer ?? field.name, field.name.text);
	});
	if (ts.isArrayLiteralExpression(value)) {
		const shown = checker.getTypeAtLocation(value), tuple = [shown, checker.getContextualType(value)].some(type => type && checker.isTupleType(type));
		// [...levels, 9] and [...levels, n] show a number, [...levels, ...modes] still shows the numbers of both lists.
		const own = checker.isArrayType(shown) && checker.getTypeArguments(shown)[0], hides = own && (own.isUnion() ? own.types : [own]).some(part => isWidened(part) || annotated(part) && !(part.flags & ts.TypeFlags.EnumLike));
		// [...rates, level()] shows 0.5 | 1 | 'auto', which names the storage of every element. After a test of x: 0.5 | 5, [x] shows only a 5.
		const isCopy = value.elements.some(ts.isSpreadElement);
		// [duty, level] is an f32[], also where level is one of the decimals that this program stores as f64.
		if (own && !tuple && (own.isUnion() ? own.types : [own]).every(part => annotated(part) || isPlain(part)) && tools.isRounded?.(value)) {
			sources?.push(...value.elements.filter(ts.isSpreadElement).map(item => item.expression));
			add([...path, '*'], 'f32');
			return true;
		}
		const isNamed = (type, item) => own && !tuple && !hides && isPlain(own) && holdsFixed(checker.getNonNullableType(type)) && (isCopy || tools.isOnly && term(item) === tools.shownKind(own));
		return value.elements.every((item, i) => {
			if (ts.isOmittedExpression(item) || !ts.isSpreadElement(item) && isNamed(checker.getTypeAtLocation(item), item)) return true;
			if (!ts.isSpreadElement(item)) return next(item, tuple ? i : '*');
			if (!sources || tuple) return false;
			const type = checker.getNonNullableType(checker.getTypeAtLocation(item.expression));
			sources.push(item.expression);
			if (!checker.isArrayType(type)) return false;
			if (follows?.(item.expression) === false) return true;
			const [element] = checker.getTypeArguments(type);
			if (isNamed(element)) return true;
			const width = (isWidened(element) || hides && holdsFixed(element)) && tools.arrayElement?.(item.expression);
			if (width) add([...path, '*'], width);
			if (!width || !isPlain(element)) slots(element, [...path, '*'], true, follows?.(item.expression));
			return true;
		});
	}
	const type = checker.getNonNullableType(checker.getTypeAtLocation(value));
	if (tools.absent && checker.getTypeAtLocation(value).flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) tools.absent(JSON.stringify(path));
	const followed = follows?.(value);
	if (followed === false) return true;
	// After a test for bigint, x: f64 | bigint gives no number type to a literal beside it.
	if (checker.isTypeAssignableTo(type, checker.getNumberType())) {
		const width = (path.length || tools.mixed) && term(value);
		if (width) add(path, width), tools.leaf?.(JSON.stringify(path), given);
		if (typeof width === 'string') tools.numbers?.push({ node: given, key: JSON.stringify(path), width });
		tools.note?.(JSON.stringify(path), value);
	}
	else if (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Union)) {
		sources?.push(value);
		// The 0.5 | 2.5 | 'a' of a call shows no machine type for its number.
		const number = (path.length || tools.mixed) && holdsFixed(type) && term(value);
		if (number) {
			add(path, number);
			if (isPlain(type)) return true;
		}
		const width = checker.isArrayType(type) && isWidened(checker.getTypeArguments(type)[0]) && tools.arrayElement?.(value);
		if (width) add([...path, '*'], followed ? width : { held: width });
		else slots(type, path, false, followed);
	}
	return true;
}

const holdsFixed = type => (type.isUnion() ? type.types : [type]).some(part => part.flags & ts.TypeFlags.NumberLiteral);
const isPlain = type => !(type.isUnion() ? type.types : [type]).some(part => part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection));

/** Whether a type annotation comes from inference and not from the source. */
export const isProjected = type => projectedTypes.has(type);
const projectedTypes = new WeakSet();
/** Whether inference wrote this part of a type, also in the type arguments of a call. */
export const isAdded = node => addedFiles.has(node.getSourceFile());
const addedFiles = new WeakSet();
/** Whether a type annotation only names values that a test has hidden. The initializer decides what the variable holds. */
export const namesHidden = type => shownTypes.has(type);
const shownTypes = new WeakSet();

// Reuse TS's substitution of a resolved constructor through every alias,
// member, callback and return type. The separate checker owns its inference
// cache. Its type arguments are bound in a private module, outside any
// shadowing application scope. Nothing is written into the original checker.
// The sites in failed cannot take their projected types.
function specialize(program, projections, failed) {
	const options = program.getCompilerOptions();
	const host = ts.createCompilerHost(options);
	let path = program.getCurrentDirectory().replaceAll('\\', '/') + '/__silicts_numeric_projections.d.ts';
	while (program.getSourceFile(path)) path = path.replace('.d.ts', '_.d.ts');
	// TypeScript gives equal types in an alias different identities.
	const source = [...projections.values()].map(({ argumentsText }, i) =>
		'export const Site' + i + ': [' + argumentsText + '];').join('\n');
	const types = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true), nodes = [...projections.keys()];
	addedFiles.add(types);
	for (const { start } of types.parseDiagnostics) failed.add(nodes[types.getLineAndCharacterOfPosition(start).line]);
	if (failed.size) return;
	// Reuse the original in-memory module graph, including virtual modules.
	host.getSourceFile = file => file === path ? types : program.getSourceFile(file);
	host.fileExists = file => !!host.getSourceFile(file);
	host.resolveModuleNameLiterals = imports => imports.map(item => program.getResolvedModuleFromModuleSpecifier(item));
	const sites = types.statements.map(item => item.declarationList.declarations[0].type);
	const shadow = ts.createProgram([...program.getRootFileNames(), path], options, host);
	const checker = shadow.getTypeChecker();
	// The binder has set all parents. Move each placeholder into the scope
	// that declares its type.
	[...projections.values()].forEach(({ names }, i) => (function visit(node) {
		const holder = ts.isTypeReferenceNode(node) && (ts.isQualifiedName(node.typeName) ? node.typeName : node);
		const key = holder === node ? 'typeName' : 'left', decl = holder && names?.get(holder[key].text);
		if (decl) {
			holder[key] = ts.setTextRange(ts.factory.createIdentifier(decl.name.text), holder[key]);
			holder[key].parent = ts.isEnumDeclaration(decl) ? decl.parent : decl;
		}
		ts.forEachChild(node, visit);
	})(sites[i]));
	const originals = new Map();
	// These declarations keep their exact type until the caller releases it.
	[...projections].forEach(([node, projection], i) => {
		if (projection.declaration) return;
		const type = sites[i].elements[0];
		projectedTypes.add(type);
		if (projection.isShown) shownTypes.add(type);
		if (projection.undeclared) projection.undo = assertType(node, type);
		else node.type = type;
	});
	try {
		// Scope the syntax projection strictly to signature resolution. The
		// caller sees the same syntax nodes, source locations and symbols.
		[...projections].forEach(([node, { declaration }], i) => {
			if (!declaration) return;
			originals.set(node, node.typeArguments);
			node.typeArguments = sites[i].elements;
		});
		for (const node of originals.keys()) {
			if (checker.getResolvedSignature(node)?.declaration !== projections.get(node).declaration) failed.add(node);
		}
	} finally {
		for (const [node, original] of originals) node.typeArguments = original;
	}
	return checker;
}

// Read a literal that no declaration holds, as in for (const x of [...]),
// like literal as T. The returned function removes the assertion again.
function assertType(node, type) {
	const { parent } = node;
	// The arguments of a call and the elements of a list are arrays.
	const holder = Object.keys(parent).filter(name => name !== 'parent').map(name => parent[name])
		.find(item => Array.isArray(item) && item.includes(node)) ?? parent;
	const key = Object.keys(holder).find(name => name !== 'parent' && holder[name] === node);
	const assertion = ts.setTextRange(ts.factory.createAsExpression(node, type), node);
	Object.assign(assertion, { parent, flags: node.flags, projected: true });
	Object.assign(node, { parent: assertion });
	holder[key] = assertion;
	return () => {
		holder[key] = node;
		node.parent = parent;
	};
}

// The types of a chain such as v.map(...).map(...) settle one link in each
// round. The limit ends a chain whose types would grow in every round.
const ROUNDS = 64;
const RETRIES = 4;

export function withNumericConstructors(program, check) {
	const projections = new Map(), failed = new Set();
	const isSettled = (node, { argumentsText, names }) => {
		const previous = projections.get(node);
		return failed.has(node) || previous?.argumentsText === argumentsText &&
			[...names ?? []].every(([name, decl]) => previous.names?.get(name) === decl);
	};
	const rounds = { isSettled, projections, hasProjection: node => projections.has(node) };
	let hasThreads = false;
	const discover = checker => {
		const pending = new Map(), result = check(checker, pending, rounds);
		for (const [node, projection] of pending) if (isSettled(node, projection)) pending.delete(node);
		hasThreads ||= [...pending.values()].some(projection => projection.isThread);
		return { result, pending };
	};
	const restore = () => {
		for (const [node, projection] of projections) {
			if (projection.undeclared) projection.undo?.();
			else if (!projection.declaration) node.type = undefined;
			projection.undo = undefined;
		}
	};
	let { result, pending } = discover(program.getTypeChecker());
	// const lamp = { level: now.level } can take an i32 before now has its type. Such a value gets its type again.
	const retries = new Map(), dropped = new Map(), outdated = () => pending.size ? [] : (result.outdated ?? []).filter(node => (retries.get(node) ?? 0) < RETRIES);
	// Each round finds new sites, e.g. new Box(previous.read()), or the exact
	// type of a site whose input had no projection in the round before.
	for (let round = 0, again = outdated(); pending.size || again.length; round++, again = outdated()) {
		if (round === ROUNDS) {
			// The program has an error now. The links behind this one would
			// need a round each and add only more errors.
			for (const node of pending.keys()) failed.add(node);
			break;
		}
		restore();
		for (const node of again) {
			dropped.set(node, projections.get(node).argumentsText);
			projections.delete(node);
			retries.set(node, (retries.get(node) ?? 0) + 1);
		}
		for (const [node, projection] of pending) {
			// A call that finds the same type again keeps it.
			if (projection.declaration && dropped.get(node) === projection.argumentsText) retries.set(node, RETRIES);
			projections.set(node, projection);
		}
		// Never accept a circular assumption or a change of overload. The other
		// sites keep their types.
		let checker;
		do {
			for (const node of failed) projections.delete(node);
			const { size } = failed;
			checker = specialize(program, projections, failed);
			if (failed.size > size) restore();
			else break;
		} while (true);
		({ result, pending } = discover(checker));
		// The storage checks read the same exact types and annotations.
		// Lowering sees the original declarations again.
		Object.assign(result, { checker, release: restore });
	}
	for (const node of failed) {
		const file = node.getSourceFile(), start = node.getStart(file);
		result.diagnostics.push({ file, start, length: node.getEnd() - start, category: ts.DiagnosticCategory.Error, code: 98019, source: 'silicts',
			messageText: 'The numeric types of this ' + (ts.isCallExpression(node) || ts.isNewExpression(node) ? 'call cannot be inferred. Specify its type arguments.'
				: 'value cannot be inferred. Declare its type.') });
	}
	if (hasThreads) result.exactThreads = true;
	return result;
}
