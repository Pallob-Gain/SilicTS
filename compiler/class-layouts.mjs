// SilicTS ordered constructor plans for native scalar fields. Project license not selected.
import ts from 'typescript';
import { fitsRecordBody } from './records.mjs';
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

// Derive slots from actual class declarations. A simple derived constructor
// contributes its own fields after the base prefix. No expression other than
// a compile-time literal may move across argument evaluation. Parameter
// properties precede ordinary fields in the observable enumeration order.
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
		for (const member of node.members) {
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
			const replaced = ts.isPrivateIdentifier(member.name) && member.initializer &&
				ts.isNumericLiteral(member.initializer) &&
				(compiler.machine ? inferredInt(member.name) && scalar(member.initializer) === 6 :
					scalar(member.initializer) === 11) &&
				expr && ts.isBinaryExpression(expr) && ts.isPropertyAccessExpression(expr.left) &&
				constructorFieldKey(checker, expr.left.name) === member;
			if (member.initializer && !replaced) {
				if (!literal(member.initializer) || !add(member.name, member.initializer)) return;
				continue;
			}
			if (member.questionToken && !expr) {
				if (!add(member.name)) return;
				continue;
			}
			const stmt = body[statement++];
			if (!stmt || !ts.isExpressionStatement(stmt) || !ts.isBinaryExpression(stmt.expression)) return;
			const { left, right, operatorToken } = stmt.expression;
			if (operatorToken.kind !== K.EqualsToken || !ts.isPropertyAccessExpression(left) ||
				left.expression.kind !== K.ThisKeyword ||
				constructorFieldKey(checker, left.name) !== constructorFieldKey(checker, member.name) ||
				!add(member.name, right)) return;
		}
		if (statement !== body.length || ctor && ctor.parameters.length !== params.length ||
			fields.length > 64) return;
		const required = ctor ? ctor.parameters.filter(p => !p.questionToken).length : base?.required ?? 0;
		const plan = { fields, params, required, privateFields: fields.some(field => typeof field.key !== 'string') };
		cache.set(node, plan);
		return plan;
	}

	return (node, projection = false, allowMissing = false) => {
		const args = node.arguments ?? [];
		if (args.length > 31 || args.some(ts.isSpreadElement)) return;
		const plan = describe(node.expression);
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
