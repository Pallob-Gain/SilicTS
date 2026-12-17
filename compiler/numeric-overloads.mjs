// SilicTS numeric type arguments for an already resolved call. Project license not selected.
import ts from 'typescript';
import { projectedArgument } from './numeric-constructors.mjs';
import { commonType, constantType } from './numeric-rules.mjs';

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
	const byValue = new Map(), fixed = new Map(), erased = [];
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
		const widened = projected.flags === ts.TypeFlags.Number || !!(projected.flags & ts.TypeFlags.NumberLiteral);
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
		const formal = checker.getTypeOfSymbolAtLocation(template.parameters[j], arg);
		const projected = checker.getTypeOfSymbolAtLocation(bound, arg);
		if (!p.dotDotDotToken && checker.isArrayType(formal)) {
			const element = indexType(formal);
			if (slots.has(element)) {
				const width = tools.arrayElement(arg, true);
				if (width) fixed.set(element, width);
			}
		}
		if (p.dotDotDotToken && !ts.isSpreadElement(arg)) check(arg, indexType(formal), indexType(projected));
		else check(ts.isSpreadElement(arg) ? arg.expression : arg, formal, projected);
	}
	const instances = checker.getTypeArguments(instance);
	if ((byValue.size || fixed.size) && ts.isConstructorDeclaration(decl) && instances.length === parameters.length) {
		const replacements = [...slots].map((slot, i) => fixed.get(slot) ?? tools.annotated(context[i]) ??
			projectedArgument(instances[i], byValue.get(slot) ?? new Map(), tools));
		if (replacements.every(Boolean)) {
			if (replacements.some((kind, i) => kind !== projectedArgument(instances[i], new Map(), tools)))
				tools.constructorProjections.set(node, { declaration: decl, argumentsText: replacements.join(',') });
			else if (erased.every(item => item.slot)) return;
		}
	}
	for (const { arg, width } of erased) report(arg, 98019,
		"Constructor inference would store '" + width + "' as 'f64'. Specify the constructor type argument.");
}

// Keep TypeScript's overload, arity and all nonnumeric substitutions. Its
// projection makes machine scalars freely assignable, so §3.1.9 must solve
// numeric substitutions independently, even if TS picked a wider T.
export function resolveNumericSignature(node, signature, tools) {
	const { checker, annotated, builtins, term, arrayElement, indexType, pointer, report } = tools;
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
	const slots = new Map();
	for (const [i, param] of decl.typeParameters.entries()) {
		const explicit = node.typeArguments?.[i];
		const fixed = explicit && annotated(checker.getTypeFromTypeNode(explicit));
		slots.set(checker.getTypeAtLocation(param.name), { param, explicit, fixed, values: [], contextual: [] });
	}
	// E.g. the scalar arm of Child<N>. TS widens i32 + 1 and u64 + 1
	// to number even when only one arm can consume the numeric value.
	// Keep TS selection for ambiguous or nonnumeric union arguments.
	function valueSlot(formal, actual) {
		if (slots.has(formal)) return slots.get(formal);
		if (!formal?.isUnion() || !checker.isTypeAssignableTo(actual, checker.getNumberType())) return;
		const candidates = formal.types.filter(t => admitsNumber(t, checker));
		if (candidates.length === 1) return slots.get(candidates[0]);
	}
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
		if (slot) return fix(slot, annotated(actual), arg, template);
		if (!(formal.flags & ts.TypeFlags.Object) || !(actual.flags & ts.TypeFlags.Object) || seen.has(formal)) return;
		seen.add(formal);
		const element = indexType(formal);
		if (top && slots.has(element)) {
			const target = slots.get(element);
			fix(target, arrayElement(arg, !target.explicit), arg, template);
		}
		else if (element) container(element, indexType(actual), arg, template, seen);
		if (formal.target && actual.target && (formal.target === actual.target ||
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
				container(checker.getTypeOfSymbolAtLocation(field, arg),
					checker.getTypeOfSymbolAtLocation(other, arg), arg, template, seen);
			}
		}
		seen.delete(formal);
	}
	const parameters = decl.parameters.filter(p => !ts.isIdentifier(p.name) || p.name.text !== 'this');
	const resolve = owned && holder === 'PromiseConstructor' && decl.name?.text === 'resolve';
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
		else {
			const fn = ts.skipParentheses(arg);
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
						if (!parameter.type && source)
							slots.get(checker.getTypeOfSymbolAtLocation(source, fn))?.contextual.push(parameter);
					}
				}
			}
			container(type, actual, arg, type, new Set());
		}
	}
	const returned = decl.type && nonNull(checker.getTypeFromTypeNode(decl.type));
	function bind(paramType, slot, kind) {
		constraint(slot.param, kind, slot.explicit ?? node, tools);
		for (const arg of slot.values) result.destinations.set(arg, kind);
		for (const declaration of slot.contextual) tools.contexts.set(declaration, kind);
		if (paramType === returned) result.kind = kind;
		if (resolve) result.awaited = kind;
		if (owned && ts.isFunctionDeclaration(decl) && decl.name?.text === 'state') result.state = kind;
	}
	const pending = [];
	for (const [paramType, slot] of slots) {
		const { fixed, explicit, values } = slot;
		if (slot.param.constraint && !fixed) {
			for (const value of explicit ? [explicit] : values) {
				const type = checker.getTypeAtLocation(value);
				if (type.flags & ts.TypeFlags.TypeParameter) typeConstraint(slot.param, type, value, tools);
			}
		}
		let kind = fixed ?? tools.seeds.get(node)?.get(paramType);
		if (!kind && !explicit) {
			const operands = values.map(x => ts.isSpreadElement(x) ? arrayElement(x.expression) : term(x)).filter(Boolean);
			if (operands.length) kind = commonType(operands.map(t => typeof t === 'string' ? t : constantType(t)), { pointer });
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
	return result;
}

// A callback result of the same T as a constant seed is a write (§3.1.9).
// Match the declared type parameters before TS instantiates T as number.
// Any other shared input fixing T must take priority over this rule.
export function numericSeeds(node, { checker, builtins, constant }) {
	if (node.typeArguments || node.questionDotToken || !node.arguments.some(arg =>
		ts.isArrowFunction(ts.skipParentheses(arg)) || ts.isFunctionExpression(ts.skipParentheses(arg)))) return [];
	const decl = checker.getResolvedSignature(node)?.declaration;
	if (!decl?.typeParameters?.length || builtins?.isOwnedSource(decl.getSourceFile())) return [];
	const parameters = decl.parameters.filter(p => !ts.isIdentifier(p.name) || p.name.text !== 'this');
	const groups = [];
	for (const parameter of decl.typeParameters) {
		const type = checker.getTypeAtLocation(parameter.name);
		const sources = [], callbacks = [], params = [];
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
