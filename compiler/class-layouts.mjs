// SilicTS ordered constructor plans for native scalar fields. Project license not selected.
import ts from 'typescript';
import { fitsRecordBody, machineReadKind } from './records.mjs';
import { constructorFieldKey, privateDataField } from './private-slots.mjs';

const K = ts.SyntaxKind;
const has = (node, kind) => node.modifiers?.some(modifier => modifier.kind === kind);
// A nullable pointer still takes one traced slot. Numeric unions can
// require a width conversion and are not interchangeable with this case.
export function referenceField(type) {
	const parts = type.isUnion() ? type.types : [type];
	return parts.some(t => t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Object)) &&
		parts.every(t => t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Object | ts.TypeFlags.Null | ts.TypeFlags.Undefined));
}
const literal = node => ts.isNumericLiteral(node) || ts.isStringLiteralLike(node) || node.kind === K.NullKeyword ||
	node.kind === K.TrueKeyword || node.kind === K.FalseKeyword ||
	ts.isPrefixUnaryExpression(node) && (node.operator === K.MinusToken || node.operator === K.PlusToken) &&
	ts.isNumericLiteral(node.operand);

const UNARY = new Set([K.MinusToken, K.PlusToken, K.TildeToken, K.ExclamationToken]);
const BINARY = new Set([K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken, K.AmpersandToken, K.BarToken,
	K.CaretToken, K.LessThanLessThanToken, K.GreaterThanGreaterThanToken, K.GreaterThanGreaterThanGreaterThanToken, K.LessThanToken,
	K.LessThanEqualsToken, K.GreaterThanToken, K.GreaterThanEqualsToken, K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken]);
const BUFFERS = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array'];
// A fresh container. Creating one runs no application code and reads
// nothing, so it can follow the evaluation of the arguments. Every
// construction still creates its own.
function freshOwner(compiler, node, length = size => ts.isNumericLiteral(size) && Number.isInteger(Number(size.text)) &&
	Number(size.text) <= 65535, item = literal) {
	if (ts.isArrayLiteralExpression(node)) return node.elements.every(item);
	if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression)) return false;
	const args = node.arguments ?? [], global = name => compiler.builtins.isGlobal(node.expression, name);
	if (!args.length) return global('Map') || global('Set');
	return args.length === 1 && !node.typeArguments && length(args[0]) && BUFFERS.some(global);
}
/**
 * The evaluation order of the inputs of a construction. The arguments of the
 * call come first. An allocation in a field initializer can fail, so it must
 * not precede the effects of an argument. An input that the constructor
 * computes reads parameters, which hold the arguments during the iteration.
 */
export function* inputOrder(fn, inputs) {
	if (inputs.parameters) {
		const values = inputs.args.map(arg => fn.expression(arg));
		fn.scopes.push(new Map(inputs.parameters.map((symbol, i) => [symbol, { register: values[i], mutable: false }])));
		try { yield* inputs.order; } finally { fn.scopes.pop(); }
		return;
	}
	const fresh = i => inputs[i] && !literal(inputs[i]) && ts.isPropertyDeclaration(inputs[i].parent) && inputs[i].parent.initializer === inputs[i];
	const order = [...inputs.keys()];
	yield* order.filter(i => !fresh(i));
	yield* order.filter(fresh);
}
/** Evaluate the inputs of a construction once and return them in field order. */
export function inputValues(fn, inputs, evaluate) {
	const values = new Array(inputs.length);
	for (const i of inputOrder(fn, inputs)) values[i] = evaluate(inputs[i]);
	return values;
}

// Derive slots from actual class declarations. A simple derived constructor
// contributes its own fields after the base prefix. No expression other than
// a compile-time literal or a fresh empty container may move across argument
// evaluation. Parameter properties precede ordinary fields in the observable enumeration order.
export function constructorPlans(compiler, classes, classUses, kindOf, scalar, validKey) {
	const { checker } = compiler;
	// TypeScript widens an inferred #field to number. The numeric pass records
	// its concrete width on the declaration, not on the private identifier.
	const inferredInt = name => ts.isPrivateIdentifier(name) &&
		compiler.machine?.report.bindings.get(name.parent) === 'i32';
	const cache = new Map();
	function describe(id) {
		if (!ts.isIdentifier(id)) return;
		const symbol = compiler.resolveSymbol(id), node = symbol?.valueDeclaration;
		if (!node || symbol.declarations?.length !== 1 || !ts.isClassDeclaration(node) ||
			!ts.isSourceFile(node.parent)) return;
		if (cache.has(node)) return cache.get(node);
		cache.set(node, undefined);
		const record = classes.records.get(node);
		if (!record?.plain) return;
		for (const slot of record.slots.keys()) {
			if (slot === 'base') continue;
			const match = /^brand(\d+)$/.exec(slot);
			const member = match && record.members[Number(match[1])];
			if (!member || !privateDataField(member)) return;
		}
		for (let use of classUses.get(node) ?? []) {
			while (ts.isParenthesizedExpression(use.parent) || ts.isAsExpression(use.parent) ||
				ts.isTypeAssertionExpression(use.parent) || ts.isNonNullExpression(use.parent) ||
				ts.isSatisfiesExpression(use.parent)) use = use.parent;
			if (ts.isAssignmentTarget(use)) return;
		}
		const base = record.base && describe(record.base);
		if (record.base && !base) return;
		const fields = base ? base.fields.slice() : [];
		const keys = new Set(fields.map(f => f.key));
		const params = base ? base.params.slice() : [];
		const ctor = record.constructor;
		const add = (name, expression) => {
			const key = constructorFieldKey(checker, name);
			if (!key || typeof key === 'string' && !validKey(key) || keys.has(key)) return false;
			const type = checker.getTypeAtLocation(name);
			// A copied string or object is an ordinary managed Value. Keep it
			// outside the scalar words and retain the caller's exact identity.
			const kind = kindOf(type, name) || (inferredInt(name) ? 6 : 0) || (referenceField(type) ? 13 : 0);
			if (!kind) return false;
			const field = { key, kind };
			if (!expression) {
				// An uninitialized optional declaration is still an own
				// enumerable field. Do not turn a missing key into a scalar.
				if (kind !== 13) return false;
			} else if (literal(expression)) {
				if (ts.isStringLiteralLike(expression) || expression.kind === K.NullKeyword ? kind !== 13 : scalar(expression) !== kind) return false;
				field.initializer = expression;
			} else if (freshOwner(compiler, expression)) {
				if (kind !== 13) return false;
				field.initializer = expression;
			} else {
				const parameter = ctor?.parameters[params.length];
				if (!parameter || !ts.isIdentifier(expression) ||
					checker.getSymbolAtLocation(expression) !== checker.getSymbolAtLocation(parameter.name) ||
					(checker.getTypeAtLocation(parameter.name) !== type &&
						!(inferredInt(name) && kind === 6 && scalar(parameter.name) === 6 && scalar(expression) === 6))) return false;
				field.arg = params.length;
				params.push(type);
			}
			fields.push(field);
			keys.add(key);
			return true;
		};
		const body = ctor?.body?.statements ?? [];
		let statement = 0;
		if (ctor) {
			if (!ctor.body || ctor.parameters.some(p => !ts.isIdentifier(p.name) || p.initializer ||
				p.questionToken && !referenceField(checker.getTypeAtLocation(p.name)) ||
				p.dotDotDotToken || p.modifiers?.some(ts.isDecorator))) return;
			if (base) {
				const first = body[statement++];
				if (!first || !ts.isExpressionStatement(first) || !ts.isCallExpression(first.expression) ||
					first.expression.expression.kind !== K.SuperKeyword) return;
				const args = first.expression.arguments;
				if (args.length !== params.length || args.some((arg, i) => {
					const parameter = ctor.parameters[i];
					return !parameter || !ts.isIdentifier(arg) ||
						checker.getSymbolAtLocation(arg) !== checker.getSymbolAtLocation(parameter.name) ||
						checker.getTypeAtLocation(parameter.name) !== params[i];
				})) return;
			}
			for (const parameter of classes.parameterPropertyList(record))
				if (!add(parameter.name, parameter.name)) return;
		}
		// Layout and constructor emission must see the same retained fields.
		for (const member of record.members) {
			if (member.modifiers?.some(ts.isDecorator)) return;
			if (ts.isConstructorDeclaration(member)) {
				if (member !== ctor) return;
				continue;
			}
			if (!ts.isPropertyDeclaration(member) || has(member, K.StaticKeyword)) continue;
			if (has(member, K.AccessorKeyword) || has(member, K.DeclareKeyword) ||
				has(member, K.AbstractKeyword) || !constructorFieldKey(checker, member.name)) return;
			// A private numeric literal followed by an unconditional copy
			// has no observer between the two writes. A nonliteral initializer
			// can run arbitrary code, including a private brand check.
			const next = body[statement];
			const expr = next && ts.isExpressionStatement(next) && next.expression;
			const assignsMember = expr && ts.isBinaryExpression(expr) && expr.operatorToken.kind === K.EqualsToken &&
				ts.isPropertyAccessExpression(expr.left) && expr.left.expression.kind === K.ThisKeyword &&
				constructorFieldKey(checker, expr.left.name) === constructorFieldKey(checker, member.name);
			const replaced = ts.isPrivateIdentifier(member.name) && member.initializer &&
				ts.isNumericLiteral(member.initializer) &&
				(compiler.machine ? inferredInt(member.name) && scalar(member.initializer) === 6 :
					scalar(member.initializer) === 11) &&
				assignsMember;
			if (member.initializer && !replaced) {
				if (!literal(member.initializer) && !freshOwner(compiler, member.initializer) || !add(member.name, member.initializer)) return;
				continue;
			}
			// Leave the next statement for the next field when this optional root is absent.
			if (member.questionToken && !assignsMember) {
				if (!add(member.name)) return;
				continue;
			}
			if (!assignsMember || !add(member.name, expr.right)) return;
			statement++;
		}
		if (statement !== body.length || ctor && ctor.parameters.length !== params.length ||
			fields.length > 64) return;
		const required = ctor ? ctor.parameters.filter(p => !p.questionToken).length : base?.required ?? 0;
		const plan = { fields, params, required, privateFields: fields.some(field => typeof field.key !== 'string') };
		cache.set(node, plan);
		return plan;
	}

	/**
	 * A constructor which only computes its fields from its parameters. Its
	 * expressions read nothing else, call no application code and never see
	 * the object, so they can run at the construction in their own order.
	 */
	const general = new Map();
	function computes(id) {
		const node = ts.isIdentifier(id) ? compiler.resolveSymbol(id)?.valueDeclaration : undefined;
		if (!node || !ts.isClassDeclaration(node) || !ts.isSourceFile(node.parent)) return;
		if (general.has(node)) return general.get(node);
		general.set(node, undefined);
		const record = classes.records.get(node), ctor = record?.constructor;
		if (!record?.plain || record.base || !ctor?.body || record.slots.size || ctor.parameters.some(p => !ts.isIdentifier(p.name) ||
			p.initializer || p.questionToken || p.dotDotDotToken || p.name.text === 'this')) return;
		for (let use of classUses.get(node) ?? []) if (ts.isAssignmentTarget(use)) return;
		const parameters = ctor.parameters.map(p => compiler.resolveSymbol(p.name)), { report } = compiler.machine;
		const parameter = expr => ts.isIdentifier(expr) && parameters.includes(compiler.resolveSymbol(expr));
		function pure(expr) {
			if (ts.isParenthesizedExpression(expr)) return pure(expr.expression);
			if (ts.isConditionalExpression(expr)) return pure(expr.condition) && pure(expr.whenTrue) && pure(expr.whenFalse);
			if (ts.isPrefixUnaryExpression(expr)) return UNARY.has(expr.operator) && pure(expr.operand);
			if (ts.isBinaryExpression(expr)) return BINARY.has(expr.operatorToken.kind) && pure(expr.left) && pure(expr.right);
			// A numeric conversion or a function of Math.
			if (ts.isCallExpression(expr)) return !ts.isOptionalChain(expr) && (report.casts.has(expr) || report.operations.has(expr)) &&
				expr.arguments.every(pure);
			return parameter(expr) ? !!machineReadKind(compiler, expr) : literal(expr) && !ts.isStringLiteralLike(expr) && expr.kind !== K.NullKeyword;
		}
		const fields = [], order = [], keys = new Map();
		const add = (name, expression) => {
			const key = constructorFieldKey(checker, name), type = checker.getTypeAtLocation(name);
			if (typeof key !== 'string' || !validKey(key) || keys.has(key)) return false;
			const kind = kindOf(type, name) || (referenceField(type) ? 13 : 0);
			keys.set(key, fields.length);
			fields.push({ key, kind, type, expression });
			return !!kind && (!expression || accepts(fields.at(-1), expression));
		};
		function accepts({ kind, type }, expr) {
			if (kind !== 13) return pure(expr) && scalar(expr) === kind;
			return ts.isStringLiteralLike(expr) || expr.kind === K.NullKeyword || freshOwner(compiler, expr, pure, item => literal(item) || pure(item)) ||
				parameter(expr) && checker.getTypeAtLocation(expr) === type;
		}
		for (const property of classes.parameterPropertyList(record)) {
			if (!add(property.name, property.name)) return;
			order.push(fields.length - 1);
		}
		for (const member of record.members) {
			if (member.modifiers?.some(ts.isDecorator) || ts.isConstructorDeclaration(member) && member !== ctor) return;
			if (!ts.isPropertyDeclaration(member) || has(member, K.StaticKeyword)) continue;
			if (has(member, K.AccessorKeyword) || has(member, K.DeclareKeyword) || has(member, K.AbstractKeyword) ||
				member.initializer && !literal(member.initializer) && !freshOwner(compiler, member.initializer) ||
				!add(member.name, member.initializer)) return;
			if (member.initializer) order.push(fields.length - 1);
		}
		for (const statement of ctor.body.statements) {
			const store = ts.isExpressionStatement(statement) && statement.expression;
			if (!store || !ts.isBinaryExpression(store) || store.operatorToken.kind !== K.EqualsToken ||
				!ts.isPropertyAccessExpression(store.left) || store.left.expression.kind !== K.ThisKeyword) return;
			const index = keys.get(constructorFieldKey(checker, store.left.name)), field = fields[index];
			if (!field) {
				// Type flow omits a field that nothing reads. A store to any
				// other name has an effect, for example through a setter.
				const declaration = checker.getSymbolAtLocation(store.left.name)?.valueDeclaration;
				if (!declaration || !ts.isPropertyDeclaration(declaration) || declaration.parent !== node ||
					has(declaration, K.AccessorKeyword) || !compiler.unusedClassMembers.has(declaration) ||
					!parameter(store.right) && !literal(store.right)) return;
				continue;
			}
			// The first value of a field that the body replaces has no reader.
			if (field.assigned || field.expression && !literal(field.expression) || !accepts(field, store.right)) return;
			if (field.expression) order.splice(order.indexOf(index), 1);
			field.assigned = true;
			field.expression = store.right;
			order.push(index);
		}
		if (!fields.length || fields.length > 64 || order.length !== fields.length) return;
		const plan = { fields, order, parameters, kinds: ctor.parameters.map(p => {
			const type = checker.getTypeAtLocation(p.name);
			return { type, kind: kindOf(type, p.name) };
		}) };
		general.set(node, plan);
		return plan;
	}
	function computed(node, args) {
		const plan = computes(node.expression);
		if (!plan || args.length !== plan.parameters.length ||
			args.some((arg, i) => plan.kinds[i].kind && scalar(arg) !== plan.kinds[i].kind)) return;
		const fields = plan.fields.map(({ key, kind }) => [key, kind]);
		const inputs = Object.assign(plan.fields.map(field => field.expression), { args, parameters: plan.parameters, order: plan.order });
		if (fitsRecordBody(fields, 0)) return { fields, inputs };
	}

	return (node, projection = false, allowMissing = false, compute = false) => {
		const args = node.arguments ?? [];
		if (args.length > 31 || args.some(ts.isSpreadElement)) return;
		const plan = describe(node.expression);
		if (!plan && compute) return computed(node, args);
		if (!plan || plan.params.length < args.length || plan.required > args.length ||
			plan.privateFields && !projection) return;
		// A stateless class has no layout to encode but can be a proven
		// receiver when all its methods reduce to scalar operations.
		if (!plan.fields.length) return projection ? { fields: [], inputs: [] } : undefined;
		const fields = [], inputs = [];
		for (const { key, kind, arg, initializer } of plan.fields) {
			const value = initializer ?? (arg === undefined ? undefined : args[arg]);
			if (!value && (!allowMissing || kind !== 13)) return;
			// Fixed-width assignments convert at their boundary. Never skip
			// a conversion or its failure on the basis of an annotation.
			if (kind < 11 && scalar(value) !== kind) return;
			fields.push([key, kind]);
			inputs.push(value);
		}
		if (fitsRecordBody(fields, compiler.machine ? 0 : 1)) return { fields, inputs, privateFields: plan.privateFields };
	};
}
