// SilicTS numeric type arguments for an already resolved call. Project license not selected.
import ts from 'typescript';
import { commonType, constantType } from './numeric-rules.mjs';

function constraintPosition(node) {
	while (ts.isParenthesizedTypeNode(node.parent) || ts.isUnionTypeNode(node.parent)) node = node.parent;
	return ts.isTypeParameterDeclaration(node.parent) && node.parent.constraint === node;
}

// A constraint describes alternatives for one instantiation. It is not
// permission to store several machine representations in one slot.
function constraint(parameter, kind, at, { checker, annotated, report }) {
	if (!parameter.constraint || !kind) return;
	const bound = checker.getTypeFromTypeNode(parameter.constraint);
	const allowed = new Set((bound.isUnion() ? bound.types : [bound]).map(annotated).filter(Boolean));
	if (allowed.size && !allowed.has(kind)) report(at, 98019,
		"Numeric type '" + kind + "' does not satisfy " + parameter.getText() + '. Choose a matching type argument.');
}

export function checkNumericConstraint(node, tools) {
	const { checker, annotated, builtins, symbolOf, report } = tools;
	if (ts.isTypeParameterDeclaration(node) && node.default)
		constraint(node, annotated(checker.getTypeFromTypeNode(node.default)), node.default, tools);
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
		if (param) constraint(param, annotated(checker.getTypeFromTypeNode(arg)), arg, tools);
	}
}

function nonNull(type) {
	if (!type?.isUnion()) return type;
	const members = type.types.filter(t => !(t.flags & ts.TypeFlags.Nullable));
	return members.length === 1 ? members[0] : type;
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
		&& (ts.isNewExpression(node) || member && member.name.text === 'set')) {
		const from = arrayElement(args[0]), to = arrayElement(ts.isNewExpression(node) ? node : member.expression);
		if (from && to) {
			result.copy = { mode: 'copy', from, to };
			return result;
		}
	}
	if (!decl.typeParameters?.length) return result;
	const slots = new Map();
	for (const [i, param] of decl.typeParameters.entries()) {
		const explicit = node.typeArguments?.[i];
		const fixed = explicit && annotated(checker.getTypeFromTypeNode(explicit));
		slots.set(checker.getTypeAtLocation(param.name), { param, explicit, fixed, values: [], contextual: [] });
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
		// Promise.resolve(T | Promise<T>) takes the value directly or
		// shares an existing promise. Only the first form can convert.
		if (resolve && i === 0) {
			const slot = slots.values().next().value;
			if (builtins.isType(actual, 'Promise')) fix(slot,
				tools.projectedMember(arg, 'awaited') ?? annotated(checker.getTypeArguments(actual)[0]), arg, type);
			else slot.values.push(arg);
		} else if (slots.has(type)) slots.get(type).values.push(arg);
		else {
			const fn = ts.skipParentheses(arg);
			if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
				const callbacks = type.getCallSignatures();
				if (callbacks.length === 1) {
					const callback = callbacks[0];
					if (!fn.type) slots.get(nonNull(callback.getReturnType()))?.contextual.push(fn);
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
	for (const [paramType, slot] of slots) {
		const { fixed, explicit, values, param } = slot;
		let kind = fixed ?? tools.seeds.get(node)?.get(paramType);
		if (!kind && !explicit) {
			const operands = values.map(x => ts.isSpreadElement(x) ? arrayElement(x.expression) : term(x)).filter(Boolean);
			if (operands.length) kind = commonType(operands.map(t => typeof t === 'string' ? t : constantType(t)), { pointer });
		}
		if (!kind) continue;
		constraint(param, kind, explicit ?? node, tools);
		for (const arg of values) result.destinations.set(arg, kind);
		for (const declaration of slot.contextual) tools.contexts.set(declaration, kind);
		if (paramType === returned) result.kind = kind;
		if (resolve) result.awaited = kind;
		if (owned && ts.isFunctionDeclaration(decl) && decl.name?.text === 'state') result.state = kind;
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
