// SilicTS numeric type arguments for an already resolved call. Project license not selected.
import ts from 'typescript';
import { isBigInt } from './bigint-comparisons.mjs';
import { nameOf } from './literal-types.mjs';
import { numericReturns } from './numeric-assignment.mjs';
import { freshWidths, isFraction, isMixed, openValue, projectedArgument } from './numeric-constructors.mjs';
import { commonType, constantType, holds, isFloat } from './numeric-rules.mjs';

function constraintPosition(node) {
	while (ts.isParenthesizedTypeNode(node.parent) || ts.isUnionTypeNode(node.parent)) node = node.parent;
	return ts.isTypeParameterDeclaration(node.parent) && node.parent.constraint === node ||
		ts.isConditionalTypeNode(node.parent) && node.parent.extendsType === node;
}

// A constraint describes alternatives for one instantiation. It is not
// permission to store several machine representations in one slot.
function constraint(parameter, kind, at, { checker, annotated, report }) {
	if (!parameter.constraint || !kind) return;
	const bound = checker.getTypeFromTypeNode(parameter.constraint);
	const allowed = new Set((bound.isUnion() ? bound.types : [bound]).map(annotated).filter(Boolean));
	if (allowed.size && !allowed.has(kind)) {
		report(at, 98019, "Numeric type '" + kind + "' does not satisfy " + parameter.getText() + '. Choose a matching type argument.');
		return false;
	}
}

// TS's projected primitive brands are mutually assignable. Forwarding
// T to U must satisfy U for every numeric alternative T can carry.
function typeConstraint(parameter, type, at, tools) {
	if (!parameter?.constraint || !type) return;
	if (type.flags & ts.TypeFlags.TypeParameter) {
		const bound = tools.checker.getBaseConstraintOfType(type);
		if (!bound) return;
		for (const part of bound.isUnion() ? bound.types : [bound])
			if (constraint(parameter, tools.annotated(part), at, tools) === false) break;
	} else constraint(parameter, tools.annotated(type), at, tools);
}

export function checkNumericConstraint(node, tools) {
	const { checker, annotated, builtins, symbolOf, report } = tools;
	if (ts.isTypeParameterDeclaration(node) && node.default)
		typeConstraint(node, checker.getTypeFromTypeNode(node.default), node.default, tools);
	if (ts.isNewExpression(node)) {
		const instance = checker.getTypeAtLocation(node);
		const parameters = instance.symbol?.declarations?.find(ts.isClassLike)?.typeParameters;
		if (parameters?.some(p => p.constraint))
			for (const [i, type] of checker.getTypeArguments(instance).entries())
				typeConstraint(parameters[i], type, node.typeArguments?.[i] ?? node, tools);
	}
	if (ts.isUnionTypeNode(node) && !constraintPosition(node)) {
		const members = new Set(node.types.map(t => annotated(checker.getTypeFromTypeNode(t))).filter(Boolean));
		if (members.size > 1) report(node, 98021, 'A union cannot contain multiple machine number types.');
	}
	if (!ts.isTypeReferenceNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
	const name = symbolOf(node.typeName ?? node.expression);
	if (!name) return;
	if (name === builtins?.type('NativeNumeric') && !constraintPosition(node))
		report(node, 98021, 'NativeNumeric is a generic constraint. Choose one machine type for storage.');
	if (!node.typeArguments) return;
	const parameters = name.declarations?.find(d => d.typeParameters?.length)?.typeParameters;
	for (const [i, arg] of node.typeArguments.entries()) {
		const param = parameters?.[i];
		if (param) typeConstraint(param, checker.getTypeFromTypeNode(arg), arg, tools);
	}
}

// Branded primitives are subtypes of the editor's number. Broad types
// (including unconstrained parameters) can also admit a numeric value.
export function admitsNumber(type, checker) {
	if (type.flags & ts.TypeFlags.TypeParameter) {
		if (type.isThisType) return false;
		type = checker.getBaseConstraintOfType(type);
		if (!type) return true;
	}
	const number = checker.getNumberType();
	return (type.isUnion() ? type.types : [type]).some(t =>
		checker.isTypeAssignableTo(number, t) || checker.isTypeAssignableTo(t, number));
}

function nonNull(type) {
	if (!type?.isUnion()) return type;
	const members = type.types.filter(t => !(t.flags & ts.TypeFlags.Nullable));
	return members.length === 1 ? members[0] : type;
}

// Unlike a by-value function argument, an inferred constructor type
// becomes part of the instance and every alias of it. If TS erased an
// expression to number, a local conversion cannot repair that layout.
// Keep the original diagnostic until the entire instance is specialized.
function checkConstructorStorage(node, signature, tools) {
	const { checker, term, symbolOf, indexType, report } = tools;
	const decl = signature.declaration;
	if (node.typeArguments?.length) return;
	// A derived class can inherit a constructor whose type parameters are
	// permuted, repeated or partly fixed. Read the uninstantiated signature
	// on the actual callee rather than the base declaration's parameter list.
	const template = checker.getTypeAtLocation(node.expression).getConstructSignatures()
		.find(candidate => candidate.declaration === decl);
	const parameters = template?.typeParameters;
	if (!parameters?.length) return;
	const slots = new Set(parameters);
	const byValue = new Map(), fixed = new Map(), erased = [], constants = new Map();
	// new Cell(0) of a Cell<T extends i32 | string> shows the type 0, but the Cell can store any i32.
	function widens(value) {
		value = ts.skipParentheses(value);
		if (ts.isConditionalExpression(value)) return widens(value.whenTrue) && widens(value.whenFalse);
		const own = ts.isIdentifier(value) && symbolOf(value)?.valueDeclaration;
		if (own) return ts.isVariableDeclaration(own) && !own.type && !!(own.parent.flags & ts.NodeFlags.Const) && !!own.initializer && widens(own.initializer);
		return ts.isNumericLiteral(value) || ts.isPrefixUnaryExpression(value) && ts.isNumericLiteral(value.operand);
	}
	const instance = checker.getTypeAtLocation(node);
	// A contextual type inferred solely from the arguments of an enclosing
	// generic call may itself contain the widened number. Only a written
	// annotation can supply the context for this first inference pass.
	const contextual = node.parent.type && node.parent.initializer === node && checker.getContextualType(node);
	const context = contextual?.target && contextual.target === instance.target ? checker.getTypeArguments(contextual) : [];
	// A conditional wrapper such as SharedData<T> must project the
	// unchanged T on the scalar arm for every numeric type.
	function scalarSlot(type) {
		if (slots.has(type)) return type;
		if (!(type?.flags & ts.TypeFlags.Conditional)) return;
		const parameter = type.checkType, { node, checkType } = type.root;
		if (!slots.has(parameter) || !ts.isTypeReferenceNode(node.trueType) ||
			symbolOf(node.trueType.typeName) !== checkType.symbol ||
			!checker.isTypeAssignableTo(checker.getNumberType(), type.extendsType)) return;
		return parameter;
	}
	const isPlain = type => type.flags === ts.TypeFlags.Number || !!(type.flags & ts.TypeFlags.NumberLiteral);
	const joins = type => type.isUnion() && type.types.some(item => tools.annotated(item)) &&
		type.types.every(item => !(item.flags & ts.TypeFlags.EnumLike) && (isPlain(item) || tools.annotated(item)));
	const seen = new Set();
	function depends(type) {
		return slots.has(type) || type?.isUnion() && type.types.some(depends) ||
			!!(type?.flags & ts.TypeFlags.Conditional && type.aliasTypeArguments?.some(t => slots.has(t)));
	}
	function check(arg, formal, projected, inherited = false, slot, path = []) {
		if (!projected || seen.has(arg)) return;
		seen.add(arg);
		formal = nonNull(formal);
		projected = nonNull(projected);
		// Conditional aliases may project a scalar directly or transform
		// the same leaf through a record, tuple or readonly array.
		const generic = inherited || depends(formal);
		if (!slot) {
			slot = scalarSlot(formal);
			path = [];
		}
		const ref = ts.isShorthandPropertyAssignment(arg.parent) ? checker.getShorthandAssignmentValueSymbol(arg.parent) : symbolOf(arg);
		// new Cell(count ?? 2) shows number | i32.
		const widened = isPlain(projected) || joins(projected);
		if (widened || slot && tools.annotated(projected)) {
			if (!generic) return;
			const value = ref?.valueDeclaration && ts.isVariableDeclaration(ref.valueDeclaration)
				? tools.binding(ref.valueDeclaration) : term(arg);
			const width = value && (typeof value === 'string' ? value : constantType(value));
			if (slot && width) {
				if (!byValue.has(slot)) byValue.set(slot, new Map());
				const leaves = byValue.get(slot), key = JSON.stringify(path);
				if (!leaves.has(key)) leaves.set(key, []);
				leaves.get(key).push(width);
				if (!path.length) constants.set(slot, constants.get(slot) !== false && widens(arg));
			}
			if (widened && width && width !== 'f64') erased.push({ arg, width, slot });
			return;
		}
		const expr = ts.skipParentheses(arg);
		if (ts.isIdentifier(expr)) {
			const binding = (arg === expr ? ref : symbolOf(expr))?.valueDeclaration;
			if (binding && ts.isVariableDeclaration(binding) && binding.initializer && !binding.type)
				check(binding.initializer, formal, projected, generic, slot, path);
		} else if (ts.isArrayLiteralExpression(expr)) {
			const element = (type, i) => !type ? undefined : checker.isTupleType(type)
				? checker.getTypeArguments(type)[i] : indexType(type);
			for (const [i, item] of expr.elements.entries()) {
				if (ts.isSpreadElement(item)) check(item.expression, formal, projected, generic, slot, path);
				else check(item, element(formal, i), element(projected, i), generic, slot,
					[...path, checker.isTupleType(projected) ? i : '*']);
			}
		} else if (ts.isObjectLiteralExpression(expr)) {
			for (const field of expr.properties) {
				if (ts.isSpreadAssignment(field)) {
					check(field.expression, formal, projected, generic, slot, path);
					continue;
				}
				if (!ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field)) continue;
				const key = field.name.text ?? symbolOf(field.name)?.name;
				const type = t => t && (key && checker.getTypeOfPropertyOfType(t, key) ||
					checker.getIndexTypeOfType(t, ts.IndexKind.String) || indexType(t));
				check(field.initializer ?? field.name, type(formal), type(projected), generic, slot, [...path, key]);
			}
		}
	}
	for (const [i, arg] of (node.arguments ?? []).entries()) {
		const j = Math.min(i, decl.parameters.length - 1);
		const p = decl.parameters[j], bound = signature.parameters[j];
		if (!p?.type || !bound || !template.parameters[j]) continue;
		const formal = checker.getTypeOfSymbol(template.parameters[j]);
		const projected = checker.getTypeOfSymbol(bound);
		if (!p.dotDotDotToken && checker.isArrayType(formal)) {
			const element = indexType(formal);
			if (slots.has(element)) {
				// const s: Stack<f32> = new Stack([1, 2]) makes a list of the written type.
				const list = ts.skipParentheses(arg), isOpen = ts.isArrayLiteralExpression(list) && !list.elements.some(ts.isSpreadElement) && tools.annotated(context[parameters.indexOf(element)]);
				const width = !isOpen && tools.arrayElement(arg, true);
				if (width) fixed.set(element, width);
			}
		}
		if (p.dotDotDotToken && !ts.isSpreadElement(arg)) check(arg, indexType(formal), indexType(projected));
		else check(ts.isSpreadElement(arg) ? arg.expression : arg, formal, projected);
	}
	const instances = checker.getTypeArguments(instance), names = new Map();
	if ((byValue.size || fixed.size) && ts.isConstructorDeclaration(decl) && instances.length === parameters.length) {
		const replacements = [...slots].map((slot, i) => {
			const [joined, ...others] = joins(instances[i]) ? new Set(byValue.get(slot)?.get('[]')) : [];
			const type = context[i] ?? instances[i], width = fixed.get(slot) ?? tools.annotated(context[i]) ?? (others.length ? undefined : joined);
			const named = tools.enumWidth(type) && (!width || width === tools.enumWidth(type));
			const isOpen = !named && constants.get(slot) && (instances[i].isUnion() ? instances[i].types : [instances[i]]).every(item => item.flags === ts.TypeFlags.NumberLiteral);
			return !named && width || argumentText(named ? type : isOpen ? checker.getNumberType() : instances[i], byValue.get(slot) ?? new Map(), names, tools);
		});
		if (replacements.every(Boolean)) {
			if (replacements.some((kind, i) => joins(instances[i]) || kind !== argumentText(instances[i], new Map(), new Map(), tools)))
				tools.constructorProjections.set(node, { declaration: decl, argumentsText: replacements.join(','), names });
			else if (erased.every(item => item.slot)) return;
		}
	}
	for (const { arg, width } of erased) report(arg, 98019,
		"Constructor inference would store '" + width + "' as 'f64'. Specify the constructor type argument.");
}

// Keep TypeScript's overload, arity and all nonnumeric substitutions. Its
// projection makes machine scalars freely assignable, so §3.1.9 must solve
// numeric substitutions independently, even if TS picked a wider T.
// The 9 of f(...pair, 9) is the third argument.
export function argumentPosition(args, index, checker) {
	return args.slice(0, index).reduce((sum, item) => {
		const type = ts.isSpreadElement(item) && nonNull(checker.getTypeAtLocation(item.expression));
		return sum + (type && checker.isTupleType(type) ? checker.getTypeArguments(type).length : 1);
	}, 0);
}

export function resolveNumericSignature(node, signature, tools) {
	const { checker, annotated, builtins, term, arrayElement, indexType, pointer, report, enumWidth } = tools;
	const decl = signature.declaration;
	const args = node.arguments ?? [];
	const result = { destinations: new Map(), storage: new Map() };
	if (!decl) return result;
	const owned = builtins?.isOwnedSource(decl.getSourceFile());
	const holder = owned && decl.parent?.name?.text;
	const callee = ts.skipParentheses(node.expression);
	const member = ts.isPropertyAccessExpression(callee) && callee;
	// Typed array constructors and set create a value copy. Do not unify
	// their element type with the source as we would for shared storage.
	if (args[0] && holder && /^(?:Uint(?:8|8Clamped|16|32)|Int(?:8|16|32)|Float(?:32|64)|Packed)Array(?:Constructor)?$/.test(holder)
		&& (ts.isNewExpression(node) || member && (member.name.text === 'set' || member.name.text === 'from'))) {
		const source = ts.skipParentheses(args[0]);
		const to = arrayElement(ts.isNewExpression(node) || member.name.text === 'from' ? node : member.expression);
		// A literal initializes the destination directly, without building a
		// temporary array whose common kind could round a wide integer.
		const from = ts.isArrayLiteralExpression(source) ? to : arrayElement(source);
		if (from && to) {
			result.copy = { mode: 'copy', from, to, ...(holder.startsWith('Uint8Clamped') && { clamped: true }) };
			return result;
		}
	}
	if (ts.isNewExpression(node)) checkConstructorStorage(node, signature, tools);
	if (!decl.typeParameters?.length) return result;
	const slots = new Map(), exact = new Map(), inferred = checker.getTypeArgumentsForResolvedSignature(signature);
	// A script calls listOf(level()) of a typed module, which makes an i32[] for a level of 1 | 5.
	const makes = !owned && ts.isInJSFile(node) && !ts.isInJSFile(decl) && checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(decl));
	// memo<K, V>(get: (key: K) => V) only hands on the numbers of a script function, which are f64.
	const holdsParameter = (type, own, seen = new Set()) => {
		if (type === own) return true;
		if (!type || seen.has(type) || type.getCallSignatures?.().length) return false;
		seen.add(type);
		if (type.isUnionOrIntersection()) return type.types.some(part => holdsParameter(part, own, seen));
		if (!(type.flags & ts.TypeFlags.Object)) return false;
		const args = type.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type) : [];
		return args.some(arg => holdsParameter(arg, own, seen)) || !builtins?.isOwnedSource(type.symbol?.declarations?.[0]?.getSourceFile()) &&
			type.getProperties().some(field => holdsParameter(checker.getTypeOfSymbolAtLocation(field, node), own, seen));
	};
	// The list of join<T>(a: T[], b: T[]) decides the storage itself.
	const receives = own => decl.parameters.some(p => { const type = checker.getTypeAtLocation(p); return type === own || type.isUnion() && type.types.includes(own); });
	for (const [i, param] of decl.typeParameters.entries()) {
		const explicit = node.typeArguments?.[i];
		const fixed = explicit && (annotated(checker.getTypeFromTypeNode(explicit)) ?? tools.literalKind(checker.getTypeFromTypeNode(explicit)));
		// T of an int | Item[] is that union, not the width of its number.
		const own = checker.getTypeAtLocation(param.name), stored = makes && !explicit && inferred?.[i] && !annotated(inferred[i]) && !(makes.isUnion() ? makes.types : [makes]).includes(own) && holdsParameter(makes, own) && receives(own) ? tools.literalKind(inferred[i]) : undefined;
		slots.set(own, { param, index: i, explicit, fixed: fixed ?? stored, values: [], contextual: [], mixed: isMixed(inferred?.[i], checker) });
	}
	// E.g. the scalar arm of Child<N>. TS widens i32 + 1 and u64 + 1
	// to number even when only one arm can consume the numeric value.
	// Keep TS selection for ambiguous or nonnumeric union arguments.
	function valueSlot(formal, actual) {
		if (slots.has(formal)) return slots.get(formal);
		const rest = (actual.isUnion() ? actual.types : [actual]).filter(item => !checker.isTypeAssignableTo(item, checker.getNumberType()));
		// { shown ? count + 1 : null } gives null to another arm.
		if (!formal?.isUnion() || rest.length && (!isMixed(actual, checker) ||
			!rest.every(type => formal.types.some(arm => !slots.has(arm) && checker.isTypeAssignableTo(type, arm))))) return;
		const candidates = formal.types.filter(t => admitsNumber(t, checker));
		if (candidates.length === 1) return slots.get(candidates[0]);
	}
	// The add of a constant, a parameter, an object or a class. A written type names the kind that the function returns.
	const resultKind = (known, [called, ...others]) => {
		const decl = known ?? called?.declaration, shown = !known && called && !others.length && nonNull(called.getReturnType());
		if (!decl || !known && !shown) return;
		return known || decl.body && !decl.type ? tools.scriptResult(decl) : annotated(shown);
	};
	const isNewList = item => { const value = ts.skipParentheses(item); return ts.isArrayLiteralExpression(value) && value.elements.every(part => !ts.isSpreadElement(part)); };
	function fix(slot, kind, arg, template) {
		if (!kind) return;
		const value = ts.skipParentheses(arg);
		// The resolved TS signature can contain the by-value operand's
		// width even when shared storage fixes T. Keep concrete fields
		// checked against the original signature, including nested ones.
		if (!ts.isArrayLiteralExpression(value) && !ts.isObjectLiteralExpression(value))
			result.storage.set(arg, template);
		if (slot.fixed && slot.fixed !== kind)
			report(arg, 98019, 'A generic container cannot change its numeric storage type.');
		slot.fixed ??= kind;
	}
	// Match a type parameter in shared storage by declaration identity.
	// For array aliases use the inferred element width, not TS number[].
	function container(formal, actual, arg, template, seen) {
		const top = !seen.size;
		if (!formal || !actual) return;
		const slot = slots.get(formal);
		// A number inside a new literal can still have any width.
		if (slot && isStructure(arg) && actual === checker.getNumberType()) return;
		// put(m, 'a', 5) stores the 5 like the 0.5 of a Map<string, 0.5 | 5>.
		if (slot) {
			const own = annotated(actual);
			// The T of all(stores) is the 1 | 5 of a Store<1 | 5>[]. Its name for the program is not i32.
			slot.isShown = !own && slot.isShown !== false;
			return fix(slot, own ?? (ts.isInJSFile(arg) ? undefined : tools.literalKind(actual)), arg, template);
		}
		if (!(formal.flags & ts.TypeFlags.Object) || !(actual.flags & ts.TypeFlags.Object) || seen.has(formal)) return;
		seen.add(formal);
		const element = indexType(formal);
		if (top && slots.has(element) && builtins?.isType(indexType(actual) ?? actual, 'Promise')) return void seen.delete(formal);
		if (top && slots.has(element)) {
			const target = slots.get(element), width = arrayElement(arg, !target.explicit);
			// merge([level()], [1, 5]) in a script makes both new lists, so they can store the same numbers.
			const isJoined = ts.isInJSFile(arg) && target.fixed && width && target.fixed !== width && !target.explicit && isNewList(arg) && (target.lists ?? []).every(isNewList);
			(target.lists ??= []).push(arg);
			const shown = !ts.isArrayLiteralExpression(ts.skipParentheses(arg)) && indexType(actual);
			target.isShown = !!shown && !annotated(shown) && tools.literalKind(shown) === width && target.isShown !== false;
			if (isJoined) target.fixed = 'f64';
			else fix(target, width, arg, template);
		}
		else if (element) container(element, indexType(actual), arg, template, seen);
		if (formal.target && actual.target && (formal.target === actual.target ||
			checker.isTupleType(formal) && checker.isTupleType(actual) && formal.target.readonly && formal.target.minLength === actual.target.fixedLength && formal.target.fixedLength === actual.target.fixedLength ||
			['Map', 'Set'].some(name => builtins?.isType(formal, 'Readonly' + name) && builtins.isType(actual, name)))) {
			const projected = checker.getTypeArguments(actual);
			for (const [i, part] of checker.getTypeArguments(formal).entries()) {
				if (top && part === element) continue;
				container(part, projected[i], arg, template, seen);
			}
		} else if (!element && !formal.target) {
			for (const field of formal.getProperties()) {
				const other = actual.getProperty(field.name);
				if (!other || other === field) continue;
				// The level() of a new { v: level() } converts to the T that another argument decides.
				if (top && isStructure(arg) && slots.has(nonNull(checker.getTypeOfSymbolAtLocation(field, arg))) && !annotated(nonNull(checker.getTypeOfSymbolAtLocation(other, arg)))) continue;
				container(checker.getTypeOfSymbolAtLocation(field, arg),
					checker.getTypeOfSymbolAtLocation(other, arg), arg, template, seen);
			}
		}
		seen.delete(formal);
	}
	const parameters = decl.parameters.filter(p => !ts.isIdentifier(p.name) || p.name.text !== 'this');
	const resolve = owned && holder === 'PromiseConstructor' && decl.name?.text === 'resolve';
	// new Map([[key, value]]) takes K and V from the written destination,
	// or from the fresh entries like any other by-value argument.
	if (owned && holder === 'MapConstructor' && !node.typeArguments && args.length) {
		const target = writtenCollection(node, 'Map', tools), shown = checker.getTypeArguments(checker.getTypeAtLocation(node));
		for (const [i, [paramType, slot]] of [...slots].entries()) {
			const written = target && annotated(checker.getTypeArguments(target)[i]);
			if (written) slot.fixed = written;
			else if (!target && checker.isTypeAssignableTo(shown[i], checker.getNumberType())) {
				const widths = tools.entryWidths(args[0], i);
				slot.named = !!enumWidth(shown[i]);
				if (widths.length && widths.every(Boolean)) exact.set(paramType, enumWidth(shown[i]) ?? commonType(widths, { pointer }));
			} else if (!target && slot.mixed) slot.width = tools.mixedWidth(args[0], ['*', i]);
		}
	}

	// number or number | i32, which hide the machine type.
	const shows = item => (item = nonNull(item)).flags === ts.TypeFlags.Number || item.isUnion() && item.types.some(part => part.flags === ts.TypeFlags.Number);
	const promiseSlot = item => builtins?.isType(item, 'Promise') ? slots.get(checker.getTypeArguments(item)[0]) : undefined;
	for (const [i, arg] of args.entries()) {
		const p = parameters[Math.min(i, parameters.length - 1)];
		if (!p?.type) continue;
		let type = nonNull(checker.getTypeFromTypeNode(p.type));
		if (p.dotDotDotToken) type = indexType(type);
		if (!type) continue;
		const actual = checker.getTypeAtLocation(arg);
		const direct = valueSlot(type, actual);
		// Promise.resolve(T | Promise<T>) takes the value directly or
		// shares an existing promise. Only the first form can convert.
		if (resolve && i === 0) {
			const slot = slots.values().next().value;
			if (builtins.isType(actual, 'Promise')) fix(slot,
				tools.projectedMember(arg, 'awaited') ?? annotated(checker.getTypeArguments(actual)[0]), arg, type);
			else slot.values.push(arg);
		} else if (direct) direct.values.push(arg);
		// TypeScript shows Promise<number> for the i32 of load().then(x => x + 1).
		else if (!owned && promiseSlot(type) && builtins.isType(actual, 'Promise') && shows(checker.getTypeArguments(actual)[0]) && tools.awaited(arg))
			fix(promiseSlot(type), tools.awaited(arg), arg, type);
		else {
			const fn = ts.skipParentheses(arg);
			const passes = !owned && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && !fn.type && type.getCallSignatures().length === 1 && promiseSlot(nonNull(type.getCallSignatures()[0].getReturnType()));
			if (passes) {
				const given = checker.getSignatureFromDeclaration(fn).getReturnType();
				if (builtins.isType(given, 'Promise') && shows(checker.getTypeArguments(given)[0])) fix(passes, tools.returns(fn), arg, type);
			}
			if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
				const callbacks = type.getCallSignatures();
				if (callbacks.length === 1) {
					const callback = callbacks[0];
					if (!fn.type) {
						const returned = nonNull(callback.getReturnType());
						const outputType = nonNull(checker.getSignatureFromDeclaration(fn).getReturnType());
						// An async body may return a number while T is Promise<number>.
						const output = checker.isTypeAssignableTo(outputType, checker.getNumberType()) &&
							valueSlot(returned, outputType);
						if (output) output.contextual.push(fn);
					}
					for (const [j, parameter] of fn.parameters.entries()) {
						const source = callback.parameters[j];
						const slot = source && slots.get(checker.getTypeOfSymbolAtLocation(source, fn));
						if (!parameter.type) slot?.contextual.push(parameter);
						// l.reduce((a: i64, x) => a + x, 0) writes the type of the sum.
						else if (owned && slot) slot.given = annotated(checker.getTypeFromTypeNode(parameter.type));
					}
					const slot = owned && fn.type && slots.get(nonNull(callback.getReturnType()));
					if (slot) slot.given ??= annotated(checker.getTypeFromTypeNode(fn.type));
				}
			}
			// The f64 of l.reduce(add, 0) comes from add, because the sum would lose its fraction in the i32 of the 0.
			else if (owned) {
				const callbacks = type.getCallSignatures(), slot = callbacks.length === 1 && slots.get(nonNull(callbacks[0].getReturnType()));
				if (slot) slot.given = resultKind(tools.functionOf(fn), nonNull(actual).getCallSignatures());
			}
			container(type, actual, arg, type, new Set());
		}
	}
	const template = resultTemplate(checker, decl), returned = template && nonNull(template);
	function bind(paramType, slot, kind) {
		constraint(slot.param, kind, slot.explicit ?? node, tools);
		for (const arg of slot.values) result.destinations.set(arg, kind);
		for (const declaration of slot.contextual) {
			tools.contexts.set(declaration, kind);
			// Only a constant such as the 0 of reduce(..., 0) chose this width.
			if (!slot.explicit && !slot.fixed && !isFloat(kind) && ts.isFunctionLike(declaration) && slot.values.length &&
				slot.values.every(value => !ts.isSpreadElement(value) && typeof term(value) === 'object')) tools.seeded.add(declaration);
		}
		if (paramType === returned) result.kind = kind;
		slot.named = !slot.explicit && enumWidth(inferred?.[slot.index]) === kind;
		if (slot.mixed) slot.width = kind;
		else exact.set(paramType, kind);
		if (resolve && (!slot.explicit || annotated(checker.getTypeFromTypeNode(slot.explicit))) || !owned && returned && promiseSlot(returned) === slot) result.awaited = kind;
		if (owned && ts.isFunctionDeclaration(decl) && decl.name?.text === 'state') result.state = kind;
	}
	const pending = [];
	for (const [paramType, slot] of slots) {
		// After a test for bigint, x: i32 | bigint gives T no number type. The Promise of id(load()) is no number either.
		const { fixed, explicit } = slot, values = slot.values.filter(value => !isBigInt(checker.getTypeAtLocation(value)) && !builtins?.isType(checker.getTypeAtLocation(value), 'Promise'));
		if (slot.param.constraint && !fixed) {
			for (const value of explicit ? [explicit] : values) {
				const type = checker.getTypeAtLocation(value);
				if (type.flags & ts.TypeFlags.TypeParameter) typeConstraint(slot.param, type, value, tools);
			}
		}
		let kind = fixed ?? tools.seeds.get(node)?.get(paramType);
		// const box: Box<f64> = wrap(1) converts the value for its new container.
		const written = !kind && !explicit && values.length && (!owned || resolve) && returned !== paramType && writtenParameter(paramType, node, tools);
		const width = written && annotated(written);
		// A fraction never becomes an integer inside a new container.
		if (width && (isFloat(width) || !values.some(value => isFraction(term(value))))) kind = width;
		if (!kind && !explicit && resolve) kind = widthBeside(node, decl, values, tools);
		const suits = value => typeof value === 'object' ? isFloat(slot.given) || holds(slot.given, value, pointer) : !!value && commonType([slot.given, value], { pointer }) === slot.given;
		if (!kind && !explicit && slot.given && values.length && values.map(term).every(suits)) kind = slot.given;
		if (!kind && !explicit) {
			// ready ? wrap(1) : wrap(0.5) creates one of two containers of one type.
			const peers = returned === paramType || owned && !resolve ? [] : otherArms(node, tools).filter(arm => ts.isCallExpression(arm) && !arm.typeArguments &&
				checker.getResolvedSignature(arm)?.declaration === decl).flatMap(arm => values.map(value => arm.arguments[args.indexOf(value)])).filter(Boolean);
			const operands = [...values, ...peers].map(x => ts.isSpreadElement(x) ? arrayElement(x.expression) : term(x)).filter(Boolean);
			if (operands.length) kind = enumWidth(inferred?.[slot.index]) ?? commonType(operands.map(t => typeof t === 'string' ? t : constantType(t)), { pointer });
		}
		if (kind) bind(paramType, slot, kind);
		else if (!explicit) pending.push([paramType, slot]);
	}
	// Callback-only output inference needs all input widths first, even
	// for a signature listing the result type parameter before the inputs.
	for (const [paramType, slot] of pending) {
		const outputs = slot.contextual.filter(ts.isFunctionLike).map(tools.returns).filter(Boolean);
		if (outputs.length) bind(paramType, slot, commonType(outputs, { pointer }));
	}
	if (node.typeArguments) return result;
	const structure = projectStructure(node, signature, slots, exact, tools);
	result.structured = structure?.structured;
	const stored = owned && holder === 'MapConstructor' || resolve;
	if (stored || !owned && !(decl.flags & ts.NodeFlags.JavaScriptFile)) {
		projectResult(node, signature, slots, exact, tools, structure?.projected);
		result.exact = [...slots].map(([paramType, slot]) => exact.get(paramType) ?? (slot.width === 'f64' ? 'f64' : undefined));
	}
	return result;
}

export function writtenCollection(node, name, tools) {
	return collectionOf(writtenContext(node, tools), name, tools, node);
}

function collectionOf(context, name, tools, node) {
	const found = context && (context.isUnion() ? context.types : [context]).filter(type =>
		[name, 'Readonly' + name].some(item => tools.builtins?.isType(type, item)));
	// new Set(['c']) fits only one part of Set<Mode> | Set<string>.
	return node && found?.length > 1 && found.find(type => tools.checker.isTypeAssignableTo(tools.checker.getTypeAtLocation(node), type)) || found?.[0];
}

// The other values of ready ? request : Promise.resolve(2).
function otherArms(node, { alternatives }) {
	let top = node;
	for (let at = node; ; at = at.parent) {
		const { parent } = at;
		const chosen = ts.isConditionalExpression(parent) ? parent.condition !== at : isChoice(parent, at);
		if (chosen) top = parent;
		else if (!ts.isParenthesizedExpression(parent)) return top === node ? [] : alternatives(top).filter(arm => arm !== node);
	}
}

// ready ? readTemp() : Promise.resolve(0) delivers two values of one type.
function widthBeside(node, declaration, values, tools) {
	const constants = values.map(value => ts.isSpreadElement(value) ? undefined : tools.term(value));
	if (!constants.length || constants.some(value => typeof value !== 'object')) return;
	const [kind, ...others] = otherArms(node, tools).filter(arm => !(ts.isCallExpression(arm) && tools.checker.getResolvedSignature(arm)?.declaration === declaration))
		.map(tools.awaited).filter(Boolean);
	return kind && others.every(item => item === kind) && constants.every(value => isFloat(kind) || holds(kind, value, tools.pointer)) ? kind : undefined;
}

// A new container takes the type that the source wrote for its place or for
// a value beside it.
function writtenContext(node, tools) {
	return placeContext(node, tools) ?? writtenBeside(node, tools);
}

// Whether a written type names the numbers of a value. This can be the type of
// the list, record or collection that the program reads the value from.
function isWritten(value, tools, seen = new Set()) {
	const { checker } = tools, reads = source => isWritten(source, tools, seen);
	const isDeclared = decl => {
		if (decl.type || seen.has(decl)) return !!decl.type;
		seen.add(decl);
		if (ts.isBindingElement(decl)) return !decl.initializer && isDeclared(decl.parent.parent);
		if (ts.isShorthandPropertyAssignment(decl)) decl = checker.getShorthandAssignmentValueSymbol(decl)?.valueDeclaration ?? decl;
		if (decl.type) return true;
		const loop = ts.isVariableDeclaration(decl) && ts.isForOfStatement(decl.parent.parent) && decl.parent.parent;
		return loop ? reads(loop.expression) : decl.initializer ? reads(decl.initializer) : ts.isParameter(decl) && receivesElement(decl);
	};
	// The x of list.map(x => ...) is an element of the list.
	const receivesElement = ({ parent: fn, name }) => {
		const call = fn.parent, method = ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression;
		const declaration = method && checker.getResolvedSignature(call)?.declaration, type = declaration?.parameters?.[call.arguments.indexOf(fn)]?.type;
		const slot = type && ts.isFunctionTypeNode(type) && type.parameters.filter(item => item.name.text !== 'this')[fn.parameters.findIndex(item => item.name === name)]?.type;
		// reduce<U> gives its first parameter the type of another value.
		return !!slot && ts.isTypeReferenceNode(slot) && !declaration.typeParameters?.some(item => item.name.text === slot.typeName.text) && reads(method.expression);
	};
	value = ts.skipOuterExpressions(value, ts.OuterExpressionKinds.Parentheses | ts.OuterExpressionKinds.NonNullAssertions);
	if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
		if (value.typeArguments) return true;
		const { type, typeParameters } = checker.getResolvedSignature(value)?.declaration ?? {}, { expression } = value;
		return !!type && !typeParameters && (ts.isIdentifier(expression) || ts.isPropertyAccessExpression(expression) && reads(expression.expression));
	}
	if (ts.isElementAccessExpression(value)) return reads(value.expression);
	const decl = tools.symbolOf(value)?.valueDeclaration;
	return !!decl && isDeclared(decl);
}

// The values beside a new container are the other arms of ready ? a : b, the
// other elements of [a, b] and the other results of a function. The path of
// { totals: new Map() } leads to the same slot in each of them.
function writtenBeside(node, tools) {
	const { checker, alternatives } = tools;
	function find(value, path) {
		if (ts.isSpreadElement(value)) return find(value.expression, ['*', ...path]);
		for (const arm of alternatives(value)) {
			let found;
			if (path.length && isStructure(arm)) {
				const [key, ...rest] = path;
				const slot = ts.isArrayLiteralExpression(arm) ? !arm.elements.some(ts.isSpreadElement) && arm.elements[key] :
					arm.properties.find(item => ts.isPropertyAssignment(item) && nameOf(checker, item.name) === key)?.initializer;
				found = slot && find(slot, rest);
			} else if (arm !== node && isWritten(arm, tools)) found = slotAt(checker.getTypeAtLocation(arm), JSON.stringify(path), checker);
			if (found) return found;
		}
	}
	let path = [];
	for (let at = node, { parent } = at; ; at = parent, { parent } = at) {
		let values = [], last = false, key;
		if (ts.isConditionalExpression(parent) && parent.condition !== at) values = [parent.whenTrue, parent.whenFalse];
		else if (isChoice(parent, at)) values = parent.right === at && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [] : [parent.left, parent.right];
		else if (ts.isArrayLiteralExpression(parent)) {
			if (!checker.isTupleType(checker.getTypeAtLocation(parent))) values = parent.elements;
			key = parent.elements.indexOf(at);
		} else if (ts.isPropertyAssignment(parent)) {
			if ((key = nameOf(checker, parent.name)) === undefined) return;
		}
		// const { totals = new Map([['a', 1]]) } = options has a written slot.
		else if (ts.isBindingElement(parent)) {
			const key = ts.isObjectBindingPattern(parent.parent) ? nameOf(checker, parent.propertyName ?? parent.name) : undefined;
			const slot = key !== undefined && checker.getPropertyOfType(nonNull(checker.getTypeAtLocation(parent.parent)), key);
			return slot?.valueDeclaration?.type && slotAt(checker.getTypeOfSymbol(slot), JSON.stringify(path), checker);
		}
		else if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
			values = numericReturns(ts.findAncestor(parent, ts.isFunctionLike).body);
			last = true;
		} else if (!ts.isParenthesizedExpression(parent) && !ts.isNonNullExpression(parent) && !ts.isObjectLiteralExpression(parent)) return;
		for (const value of values) {
			const found = value !== at && find(value, path);
			if (found) return found;
		}
		if (last) return;
		if (key !== undefined) path = [key, ...path];
	}
}

// Whether a ?? b, a || b or a && b can give this operand as its value.
function isChoice(node, operand) {
	const { BarBarToken, QuestionQuestionToken, AmpersandAmpersandToken } = ts.SyntaxKind, op = ts.isBinaryExpression(node) && node.operatorToken.kind;
	return op === BarBarToken || op === QuestionQuestionToken || op === AmpersandAmpersandToken && node.right === operand;
}

// The contextual type of a new collection, if the source wrote it. The
// context of a generic call can come from the collection itself.
function placeContext(node, tools) {
	const { checker, contextOf } = tools;
	const type = contextOf(node), path = [];
	if (!type) return;
	for (;;) {
		const { parent } = node;
		if (ts.isArrayLiteralExpression(parent)) path.unshift(parent.elements.indexOf(node));
		else if (ts.isPropertyAssignment(parent)) path.unshift(parent.name.text);
		if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isArrayLiteralExpression(parent) ||
			ts.isObjectLiteralExpression(parent) || ts.isPropertyAssignment(parent) || ts.isConditionalExpression(parent) && parent.condition !== node ||
			isChoice(parent, node)) node = parent;
		else if (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isParameter(parent) ||
			ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) return parent.type && !ts.isConstTypeReference(parent.type) ? type : undefined;
		else if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
			const fn = ts.findAncestor(parent, ts.isFunctionLike);
			if (!fn?.type) return;
			// TypeScript shows T | PromiseLike<T> for the result of an async
			// function. The source wrote T.
			const promised = !path.length && fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) && type.isUnion() &&
				checker.getTypeFromTypeNode(fn.type);
			return promised && tools.builtins?.isType(promised, 'Promise') ? checker.getTypeArguments(promised)[0] : type;
		}
		else if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
			if (parent.typeArguments) return type;
			// Walk outwards once. Nested calls would repeat a second walk at every level.
			const written = writtenContext(parent, tools);
			return ts.isNewExpression(parent) && ['Map', 'Set'].some(name => collectionOf(written, name, tools)) ? type :
				writtenArgument(parent, node, type, path, written, tools);
		}
		else return ts.isBinaryExpression(parent) && parent.right === node ? type : undefined;
	}
}

// The type of a part of an argument, if the source wrote it. T of new Box(item)
// and wrap(item) comes from the argument, unless const box: Box<f64> declares
// the result.
function writtenArgument(call, arg, type, path, written, tools) {
	const { checker } = tools, { declaration } = checker.getResolvedSignature(call) ?? {};
	if (!declaration) return type;
	const template = ts.isNewExpression(call) ? checker.getTypeAtLocation(call.expression).getConstructSignatures().find(item => item.declaration === declaration) :
		checker.getSignatureFromDeclaration(declaration);
	if (!template?.typeParameters) return type;
	const parts = type => (type &&= nonNull(type))?.isUnion() ? type.types : [type], isPromise = type => tools.builtins?.isType(type, 'Promise');
	// An argument of (...values: T[]) is one T. An argument of (...values: T)
	// is only a part of T, so it says nothing about the others.
	const formsOf = value => {
		const last = template.parameters.length - 1, at = Math.min(call.arguments.indexOf(value), last);
		const slot = template.parameters[at], type = slot && checker.getTypeOfSymbolAtLocation(slot, call);
		if (at < last || !slot?.valueDeclaration?.dotDotDotToken) return parts(type);
		return checker.isArrayType(type) ? parts(checker.getTypeArguments(type)[0]) : [];
	};
	const match = (item, forms, actual) => forms.map(form => matchParameter(item, form, actual ?? form, call, checker)).find(Boolean);
	const forms = formsOf(arg);
	if (!forms.length) return;
	const used = template.typeParameters.filter(item => !forms[0] || match(item, forms));
	if (!used.length) return type;
	const [result] = parts(template.getReturnType());
	const given = used.map(item => {
		// return Promise.resolve(value) in an async function has the value's type.
		const found = written && parts(written).map(type => match(item, [isPromise(result) && !isPromise(type) ? checker.getTypeArguments(result)[0] : result], type)).find(Boolean);
		// two(list, new Set([5])) takes T from a declared list.
		return found ?? call.arguments.filter(other => other !== arg && !ts.isSpreadElement(other) && isWritten(other, tools))
			.map(other => match(item, formsOf(other), nonNull(checker.getTypeAtLocation(other)))).find(Boolean);
	});
	if (!given.every(Boolean)) return;
	const whole = used.findIndex(item => forms.includes(item));
	return whole < 0 ? type : path.reduce((type, key) => type && slotAt(type, JSON.stringify([key]), checker), given[whole]);
}

// The part of actual that stands where formal names the type parameter.
function matchParameter(parameter, formal, actual, node, checker, seen = new Set()) {
	const match = (formal, actual) => matchParameter(parameter, formal, actual, node, checker, seen);
	if (formal === parameter) return actual;
	if (formal && actual && formal.flags & ts.TypeFlags.Conditional) return match(formal.checkType, actual);
	if (!formal || !actual || seen.has(formal) || !(formal.flags & actual.flags & ts.TypeFlags.Object)) return;
	seen.add(formal);
	const [f, a] = [formal, actual].map(type => type.getCallSignatures()[0]?.parameters ?? []);
	for (const [i, item] of f.entries()) {
		const found = a[i] && match(...[item, a[i]].map(symbol => checker.getTypeOfSymbolAtLocation(symbol, node)));
		if (found) return found;
	}
	if (formal.target && (formal.target === actual.target || checker.isArrayType(formal) && checker.isArrayType(actual))) {
		const types = checker.getTypeArguments(actual);
		for (const [i, item] of checker.getTypeArguments(formal).entries()) {
			const found = match(item, types[i]);
			if (found) return found;
		}
	} else if (!formal.target) for (const field of formal.getProperties()) {
		const other = actual.getProperty(field.name);
		const found = other && match(...[field, other].map(symbol => checker.getTypeOfSymbolAtLocation(symbol, node)));
		if (found) return found;
	}
}

const isStructure = arg => {
	const value = ts.skipParentheses(arg);
	return ts.isArrayLiteralExpression(value) || ts.isObjectLiteralExpression(value);
};

// The values that a ? b : c, a ?? b and a || b can have.
function armsOf(value) {
	value = openValue(value);
	while (ts.isNonNullExpression(value)) value = openValue(value.expression);
	const arms = ts.isConditionalExpression(value) ? [value.whenTrue, value.whenFalse] :
		ts.isBinaryExpression(value) && ['??', '||'].includes(ts.tokenToString(value.operatorToken.kind)) ? [value.left, value.right] : undefined;
	return arms ? arms.flatMap(armsOf) : [value];
}

// const row: [int, f64] = keep([1, 0.5]) writes the type of the new literal.
function writtenInput(parameter, formals, node, tools) {
	const { checker } = tools, { declaration } = checker.getResolvedSignature(node);
	const inputs = (node.arguments ?? []).filter((_, i) => {
		const type = formals[Math.min(i, formals.length - 1)]?.type;
		const formal = type && nonNull(checker.getTypeFromTypeNode(type));
		return formal && (formal.isUnion() ? formal.types : [formal]).includes(parameter);
	});
	if (!declaration.type || !inputs.length || !inputs.every(isStructure)) return;
	return writtenParameter(parameter, node, tools);
}

function writtenParameter(parameter, node, tools) {
	const { checker } = tools, { declaration } = checker.getResolvedSignature(node);
	const written = declaration.type && !declaration.typeParameters?.every((_, i) => node.typeArguments?.[i]) && writtenContext(node, tools);
	if (!written) return;
	const isPromise = type => tools.builtins?.isType(type, 'Promise');
	const context = nonNull(written), formal = nonNull(checker.getTypeFromTypeNode(declaration.type));
	if (formal === parameter) return isPromise(nonNull(checker.getTypeAtLocation(node))) ||
		context.isUnion() && context.types.some(isPromise) ? undefined : context;
	for (const type of context.isUnion() ? context.types : [context]) {
		// return Promise.resolve(value) in an async function has the value's type.
		const found = matchParameter(parameter, isPromise(formal) && !isPromise(type) ? checker.getTypeArguments(formal)[0] : formal, type, node, checker);
		if (found) return found;
	}
}

// The declared or inferred result of a function, with its type parameters.
export function resultTemplate(checker, decl) {
	if (decl.type) return checker.getTypeFromTypeNode(decl.type);
	return ts.isFunctionLike(decl) && decl.body && !ts.isConstructorDeclaration(decl) ? checker.getSignatureFromDeclaration(decl).getReturnType() : undefined;
}

// The declaration that list[0].items starts from.
function rootOf(value, { symbolOf }) {
	for (value = ts.skipParentheses(value); ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value) || ts.isNonNullExpression(value);)
		value = ts.skipParentheses(value.expression);
	let decl = ts.isIdentifier(value) ? symbolOf(value)?.valueDeclaration : undefined;
	while (decl && ts.isBindingElement(decl)) decl = decl.parent.parent;
	return decl;
}

// The type that an existing function or container already gives T. For
// render(Page, { count: 3 }) TypeScript prefers the literal and its number.
function sharedInput(parameter, formals, node, checker) {
	for (const [i, arg] of (node.arguments ?? []).entries()) {
		const value = ts.skipParentheses(arg), type = formals[Math.min(i, formals.length - 1)]?.type;
		if (!type || ts.isSpreadElement(arg) || armsOf(arg).some(isStructure) ||
			ts.isArrowFunction(value) || ts.isFunctionExpression(value)) continue;
		const formal = nonNull(checker.getTypeFromTypeNode(type));
		const found = formal !== parameter && matchParameter(parameter, formal, checker.getTypeAtLocation(arg), node, checker);
		if (found) return found;
	}
}

// The widths of the new values in both({ x: count }, { x: 0.5 }) or in
// dict({ list: [1, 2] }), whose parameters name T or a container of T. A
// written destination of the result and the constraint of T fix the type of
// these values.
function literalInput(parameter, parameters, node, widths, tools) {
	const { checker, listTerm: term, annotated } = tools, rows = [];
	let existing, shared = false;
	function collect(value, formal, open) {
		formal &&= nonNull(formal);
		// A spread gives some values of the list, so a number next to it proves nothing.
		if (formal === parameter) return (!open || isStructure(value)) && rows.push(openValue(value));
		if (!formal || !(formal.flags & ts.TypeFlags.Object)) return;
		const arms = armsOf(value);
		value = arms[0];
		if (arms.length > 1) return arms.forEach(arm => {
			const type = checker.getNonNullableType(checker.getTypeAtLocation(arm));
			if (type.flags & ts.TypeFlags.Never) return;
			collect(arm, formal);
			if (isStructure(arm)) return;
			// first(on ? rows : [{ v: 5 }]) copies the existing rows.
			shared = true;
			existing ??= matchParameter(parameter, formal, type, node, checker);
		});
		if (ts.isArrayLiteralExpression(value) && (checker.isArrayType(formal) || tools.builtins?.isType(formal, 'Iterable')))
			for (const item of value.elements) if (!ts.isSpreadElement(item))
				collect(item, checker.getTypeArguments(formal)[0], value.elements.some(ts.isSpreadElement));
		if (ts.isArrayLiteralExpression(value) && checker.isTupleType(formal) && !value.elements.some(ts.isSpreadElement))
			for (const [i, item] of value.elements.entries()) collect(item, checker.getTypeArguments(formal)[i]);
		if (ts.isObjectLiteralExpression(value)) for (const field of value.properties) {
			const slot = field.name && ts.isPropertyAssignment(field) && formal.getProperty(field.name.text);
			if (slot) collect(field.initializer, checker.getTypeOfSymbol(slot));
		}
	}
	for (const [i, arg] of (node.arguments ?? []).entries()) {
		const last = parameters.at(-1), rest = last?.dotDotDotToken && i >= parameters.length - 1;
		const { type } = rest ? last : parameters[i] ?? {}, formal = type && checker.getTypeFromTypeNode(type);
		if (formal && !ts.isSpreadElement(arg)) collect(arg, rest ? checker.isArrayType(formal) ? checker.getTypeArguments(formal)[0] : undefined : formal);
	}
	if (shared || !rows.length) return existing;
	const written = rows.every(row => isStructure(row) === isStructure(rows[0])) && writtenParameter(parameter, node, tools);
	if (written) return written;
	if (!rows.every(row => freshWidths(row, widths, { checker, term, annotated, mixed: true, whole: true }))) return void widths.clear();
	for (const path of widths.keys()) {
		const slot = slotAt(checker.getBaseConstraintOfType(parameter), path, checker);
		if (slot && annotated(slot)) widths.set(path, [annotated(slot)]);
	}
}

// The type at the path of a number in freshWidths.
function slotAt(type, path, checker) {
	return JSON.parse(path).reduce((type, key) => {
		type &&= checker.getNonNullableType(type);
		if (!type || type.isUnion()) return;
		if (key === '*' || typeof key === 'number') return checker.isTupleType(type) || checker.isArrayType(type)
			? checker.getTypeArguments(type)[key === '*' || checker.isArrayType(type) ? 0 : key] : undefined;
		const field = type.getProperty(key);
		return field && checker.getTypeOfSymbol(field);
	}, type);
}

// run([level], ...) keeps the values of a 0.5 | 5 in T, unless T stores them as
// another type. All arms of 5[] | 0.5[] then name that type.
export function argumentText(type, widths, names, { checker, annotated, pointer, joinedLiterals }) {
	const stored = new Set(), tools = { checker, annotated, pointer, names, literalWidth: joinedLiterals, isDeclared: key => stored.has(key), declared: key => void stored.add(key) };
	const text = projectedArgument(type, widths, tools);
	return stored.size ? projectedArgument(type, widths, tools) : text;
}

// A callback can return a fresh record or tuple as T. Its fields keep the
// widths of their values, but TypeScript shows a computed one as number.
function projectStructure(node, signature, slots, exact, tools) {
	const { checker, annotated, arrayElement, pointer, term, constructorProjections, hasProjection, reaches } = tools;
	const { declaration } = signature, inferred = checker.getTypeArgumentsForResolvedSignature(signature);
	if (!inferred || !constructorProjections) return;
	const parameters = declaration.parameters.filter(p => !ts.isIdentifier(p.name) || p.name.text !== 'this');
	const names = new Map(), replacements = [];
	let changed = false, structured = false;
	for (const [i, [parameter, slot]] of [...slots].entries()) {
		const widths = new Map(), own = new Set();
		// reduce((all, x) => [...all, x], [1]) reads T while it creates T. The
		// first round takes T from the other values, and each later round joins
		// the numbers that the callback stores in that type.
		const reads = value => own.size > 0 && reaches([value], item => own.has(item));
		const follows = value => !reads(value) ? undefined : hasProjection(node) && own.has(rootOf(value, tools));
		for (const [j, arg] of (node.arguments ?? []).entries()) {
			const fn = ts.skipParentheses(arg), type = parameters[Math.min(j, parameters.length - 1)]?.type;
			if (!type || fn.type || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.asteriskToken ||
				fn.flags & ts.NodeFlags.JavaScriptFile) continue;
			const [callback, ...others] = nonNull(checker.getTypeFromTypeNode(type)).getCallSignatures();
			if (!callback || others.length) continue;
			const output = nonNull(callback.getReturnType());
			if (!(output.isUnionOrIntersection() ? output.types : [output]).includes(parameter)) continue;
			// The numbers of an async callback are inside Promise<...>.
			const path = fn.modifiers?.some(item => item.kind === ts.SyntaxKind.AsyncKeyword) ? ['type0'] : [];
			const mixed = isMixed(inferred[i], checker);
			for (const [k, item] of fn.parameters.entries()) {
				const source = !item.type && callback.parameters[k];
				if (source && checker.getTypeOfSymbolAtLocation(source, fn) === parameter) own.add(item);
			}
			for (const value of numericReturns(fn.body)) freshWidths(value, widths, { checker, term, annotated, arrayElement, sources: [], follows, mixed }, path);
		}
		structured ||= widths.size > 0;
		// { value: count + 1 } | string keeps int in the numeric arm.
		if (slot.width && !widths.size) widths.set('[]', [slot.width]);
		const shown = argumentText(inferred[i], new Map(), new Map(), tools);
		// The other arguments of the call give T too. An existing container or
		// a written type fixes it, and a new literal joins its numbers.
		const shared = !exact.has(parameter) && sharedInput(parameter, parameters, node, checker);
		const same = shared && checker.isTypeAssignableTo(inferred[i], shared) && (checker.isTypeAssignableTo(shared, inferred[i]) ||
			node.arguments.some(arg => ts.isObjectLiteralExpression(ts.skipParentheses(arg)) && checker.getTypeAtLocation(arg).symbol === inferred[i].symbol));
		const open = !shared && !exact.has(parameter);
		// The receiver of f.apply(null, [1, { x: 2 }]) already gives the types of the list.
		const written = open && (writtenInput(parameter, parameters, node, tools) ||
			parameters.length === declaration.parameters.length && literalInput(parameter, parameters, node, widths, tools));
		const fixed = written || same && shared;
		if (fixed && [...widths].every(([path, items]) => {
			const slot = slotAt(fixed, path, checker), width = slot && annotated(slot);
			return !width || isFloat(width) || !items.some(isFraction);
		})) widths.clear();
		const text = argumentText(written || (same ? shared : inferred[i]), widths, names, tools);
		if (!text) return;
		changed ||= (written || same || widths.size > 0) && text !== shown;
		replacements.push(!slot.named && exact.get(parameter) || text);
	}
	if (changed) constructorProjections.set(node, { declaration, argumentsText: replacements.join(','), names });
	return { structured, projected: { replacements, names } };
}

// A result such as T[] or { value: T } stores the inferred width of T.
// TypeScript shows number there. Resolve the call again with that width.
function projectResult(node, signature, slots, exact, { checker, annotated, pointer, report, constructorProjections, literalKind, builtins, indexType }, projected) {
	const { declaration } = signature;
	const template = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(declaration));
	const seen = new Set();
	const mentions = (type, parameter) => type === parameter || !seen.has(type) && !!seen.add(type) &&
		(type.isUnionOrIntersection() ? type.types : [
			...type.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type) : [], ...type.aliasTypeArguments ?? [],
			...type.flags & ts.TypeFlags.Conditional ? [type.checkType] : [],
			...type.objectFlags & ts.ObjectFlags.Anonymous ? type.getProperties().map(field => checker.getTypeOfSymbol(field)) : [],
			// { get: () => value } returns T later, and { on: use => use(value) } passes it.
			...type.getCallSignatures().flatMap(item => [item.getReturnType(), ...item.parameters.map(field => checker.getTypeOfSymbol(field))]),
		]).some(item => mentions(item, parameter));
	// The a of fold(list, (a, v) => a + v, 0) shows number for the i32 of the 0.
	const formals = declaration.parameters.filter(p => !ts.isIdentifier(p.name) || p.name.text !== 'this'), isOwned = builtins?.isOwnedSource(declaration.getSourceFile());
	const calls = isOwned || ts.isInJSFile(node) ? [] : (node.arguments ?? []).flatMap((arg, i) => {
		const fn = ts.skipParentheses(arg), formal = formals[Math.min(i, formals.length - 1)], type = formal?.type && nonNull(checker.getTypeFromTypeNode(formal.type));
		if (!type || !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return [];
		const [call, ...others] = (formal.dotDotDotToken ? indexType(type) : type)?.getCallSignatures() ?? [];
		return call && !others.length ? [{ fn, call }] : [];
	});
	const isHandedOn = parameter => calls.some(({ fn, call }) => call.getReturnType() !== parameter && mentions(call.getReturnType(), parameter) ||
		call.parameters.some((item, i) => fn.parameters[i] && !fn.parameters[i].type && mentions(checker.getTypeOfSymbol(item), parameter)));
	const inferred = checker.getTypeArgumentsForResolvedSignature(signature), names = projected?.names ?? new Map();
	const erased = [...exact].find(([parameter, kind]) => {
		seen.clear();
		const shown = inferred?.[declaration.typeParameters.findIndex(p => checker.getTypeAtLocation(p.name) === parameter)];
		// Nothing can store another number in Promise.resolve(v), so it keeps the 1 | 3 of v.
		// The list of listOf(level()) keeps the 1 | 5 in a script.
		if (shown && (builtins?.isType(template, 'Promise') || slots.get(parameter)?.isShown || ts.isInJSFile(node) && !ts.isInJSFile(declaration)) && !annotated(shown) && literalKind(shown) === kind) return false;
		return shown && annotated(shown) !== kind && (kind !== 'f64' || annotated(shown)) && (nonNull(template) !== parameter && mentions(template, parameter) || (seen.clear(), isHandedOn(parameter)));
	});
	if (!erased) return;
	const replacements = projected?.replacements ?? [...slots].map(([parameter, slot], i) => !slot.named && exact.get(parameter) ||
		projectedArgument(inferred[i], new Map(), { checker, annotated, pointer, names }));
	if (replacements.every(Boolean)) constructorProjections?.set(node, { declaration, argumentsText: replacements.join(','), names });
	else report(node, 98019, "The result of this call needs '" + erased[1] + "'. Specify the type arguments of the call.");
}

// A callback result of the same T as a constant seed is a write (§3.1.9).
// Match the declared type parameters before TS instantiates T as number.
// Any other shared input fixing T must take priority over this rule.
export function numericSeeds(node, { checker, builtins, constant, enumWidth }) {
	if (node.typeArguments || node.questionDotToken || !node.arguments.some(arg =>
		ts.isArrowFunction(ts.skipParentheses(arg)) || ts.isFunctionExpression(ts.skipParentheses(arg)))) return [];
	const decl = checker.getResolvedSignature(node)?.declaration;
	if (!decl?.typeParameters?.length || builtins?.isOwnedSource(decl.getSourceFile())) return [];
	const parameters = decl.parameters.filter(p => !ts.isIdentifier(p.name) || p.name.text !== 'this');
	const groups = [];
	for (const parameter of decl.typeParameters) {
		const type = checker.getTypeAtLocation(parameter.name);
		const sources = [], callbacks = [], params = [];
		if (enumWidth?.(checker.getTypeArgumentsForResolvedSignature(checker.getResolvedSignature(node))?.[decl.typeParameters.indexOf(parameter)])) continue;
		function mentions(node) {
			if (ts.isTypeReferenceNode(node) && checker.getTypeFromTypeNode(node) === type) return true;
			return ts.forEachChild(node, mentions);
		}
		const accepts = node.arguments.every((arg, i) => {
			const formal = parameters[Math.min(i, parameters.length - 1)];
			if (!formal?.type) return true;
			let target = nonNull(checker.getTypeFromTypeNode(formal.type));
			if (formal.dotDotDotToken && checker.isArrayType(target)) target = checker.getTypeArguments(target)[0];
			if (target === type) {
				const seed = constant(arg);
				if (!seed) return false;
				sources.push(arg);
				return true;
			}
			const fn = ts.skipParentheses(arg);
			const signatures = target.getCallSignatures();
			if (signatures.length !== 1 || nonNull(signatures[0].getReturnType()) !== type) return !mentions(formal.type);
			if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.type || fn.typeParameters || fn.asteriskToken ||
				fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return false;
			for (const [j, p] of fn.parameters.entries()) {
				const source = signatures[0].parameters[j];
				if (!source || checker.getTypeOfSymbolAtLocation(source, fn) !== type) continue;
				if (p.type || p.dotDotDotToken || p.initializer || !ts.isIdentifier(p.name) || ts.getJSDocType(p)) return false;
				params.push(p);
			}
			callbacks.push(fn);
			return true;
		});
		if (accepts && sources.length && callbacks.length)
			groups.push({ type, sources, callbacks, params, result: decl.type && checker.getTypeFromTypeNode(decl.type) === type });
	}
	return groups;
}
