// SilicTS scalar class slots and transparent accessors. Project license not selected.
import ts from 'typescript';
import { memberKey } from './private-names.mjs';
import { reserveLayout } from './records.mjs';

const K = ts.SyntaxKind;
const allowed = node => !node.modifiers?.some(m => ![K.PublicKeyword, K.PrivateKeyword, K.ReadonlyKeyword].includes(m.kind));
const selfField = expr => expr && ts.isPropertyAccessExpression(expr) && !expr.questionDotToken &&
	expr.expression.kind === K.ThisKeyword ? expr.name.text : undefined;
const constant = node => node && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
	ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & ts.NodeFlags.Const) &&
	!node.parent.parent.modifiers?.length;
const plain = param => ts.isIdentifier(param.name) && !param.initializer && !param.questionToken &&
	!param.dotDotDotToken && !param.modifiers?.length;

// Only a single, unconditional copy can disappear. Read the original class,
// including unreferenced members, before deciding that definition has no effects.
function descriptor(node, checker, kindOf, exactCopy) {
	if (!ts.isClassDeclaration(node) || !node.name || node.heritageClauses?.length ||
		node.typeParameters?.length || node.modifiers?.length) return;
	const own = new Map(), members = new Map();
	let ctor, hidden = false;
	for (const member of node.members) {
		if (ts.isSemicolonClassElement(member)) continue;
		if (!allowed(member)) return;
		if (ts.isConstructorDeclaration(member)) {
			if (ctor) return;
			ctor = member;
			continue;
		}
		if (!member.name || member.questionToken) return;
		const name = member.name.text;
		if (!name || name === '__proto__' || name === 'constructor' || own.has(name)) return;
		if (ts.isPropertyDeclaration(member)) {
			if (!(ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) ||
				member.initializer || members.has(name)) return;
			const type = checker.getTypeAtLocation(member.name);
			const kind = kindOf(type, member.name);
			if (!kind && !exactCopy) return;
			hidden ||= ts.isPrivateIdentifier(member.name);
			own.set(name, { kind, type, key: memberKey(member.name) });
			continue;
		}
		if (!ts.isIdentifier(member.name) || member.typeParameters || member.asteriskToken ||
			member.body?.statements.length !== 1) return;
		const statement = member.body.statements[0], previous = members.get(name);
		if (ts.isSetAccessorDeclaration(member)) {
			if (previous?.set || previous?.method || member.parameters.length !== 1 ||
				!plain(member.parameters[0]) || !ts.isExpressionStatement(statement)) return;
			const expr = statement.expression;
			if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== K.EqualsToken ||
				!ts.isIdentifier(expr.right) || expr.right.text !== member.parameters[0].name.text) return;
			const key = selfField(expr.left);
			if (!key || previous && previous.key !== key) return;
			members.set(name, { ...previous, key, set: member.parameters[0] });
		} else {
			const method = ts.isMethodDeclaration(member);
			if ((!method && !ts.isGetAccessorDeclaration(member)) || member.parameters.length ||
				previous?.get || (method && previous) || !ts.isReturnStatement(statement)) return;
			const key = selfField(statement.expression);
			if (!key || previous && previous.key !== key) return;
			members.set(name, { ...previous, key, method, get: member });
		}
	}
	if (!hidden && !members.size || !own.size || own.size > 31 || !ctor?.body ||
		ctor.parameters.length !== own.size || ctor.body.statements.length !== own.size) return;
	for (const { key, set, get } of members.values()) {
		const field = own.get(key);
		if (!field || !get || set && checker.getTypeAtLocation(set) !== field.type) return;
		const signature = checker.getSignatureFromDeclaration(get);
		if (!signature || checker.getReturnTypeOfSignature(signature) !== field.type) return;
	}
	const layout = [];
	for (const [key, field] of own) {
		const i = layout.length, param = ctor.parameters[i], stmt = ctor.body.statements[i];
		if (!plain(param) || checker.getTypeAtLocation(param) !== field.type || !ts.isExpressionStatement(stmt)) return;
		const expr = stmt.expression;
		if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== K.EqualsToken ||
			selfField(expr.left) !== key || !ts.isIdentifier(expr.right) || expr.right.text !== param.name.text) return;
		if (exactCopy) {
			const kind = kindOf(field.type, expr.left);
			if (!kind || !exactCopy(param.name, kind) || !exactCopy(expr.right, kind)) return;
			field.kind = kind;
		}
		// Only public identifiers are allowed above, so a decimal ordinal
		// cannot alias a public key. Never publish a lexical private name.
		field.key ??= String(i);
		layout.push([field.key, field.kind]);
	}
	if (exactCopy) for (const { key, set, get } of members.values()) {
		const { kind } = own.get(key);
		if (!exactCopy(get.body.statements[0].expression, kind)) return;
		if (set) {
			const assignment = set.parent.body.statements[0].expression;
			if (!exactCopy(set.name, kind) || !exactCopy(assignment.right, kind) ||
				kindOf(own.get(key).type, assignment.left) !== kind) return;
		}
	}
	return { layout, members, own };
}

// This proof is deliberately all-or-nothing per class. No reference may reach
// unexamined code, a dynamic receiver, a prototype or an observable method value.
export function projectClasses(compiler, heap, facts) {
	const { checker } = compiler;
	const { classUses, uses, scalar, kindOf, stableWrite, inert, keyOf, chainRead, outer } = facts;
	const methods = new Set(), instances = new Set();
	function prove(node, { layout, members, own }) {
		const refs = classUses.get(node), pending = [], seen = new Set(), allocations = [];
		const fields = [], checks = new Set();
		if (heap.erased.has(node) || !refs?.length ||
			compiler.resolveSymbol(node.name)?.declarations?.length !== 1) return;
		for (const id of refs) {
			const use = id.parent;
			if (id.getSourceFile() !== node.getSourceFile()) return;
			if (ts.isBinaryExpression(use) && use.operatorToken.kind === K.InstanceOfKeyword && use.right === id) continue;
			if (!ts.isNewExpression(use) || use.expression !== id || use.arguments?.length !== layout.length ||
				use.arguments.some((arg, i) => scalar(arg) !== layout[i][1])) return;
			const root = outer(use).parent;
			if (!constant(root) || root.initializer !== outer(use)) return;
			pending.push(root);
			allocations.push(use);
		}
		if (!allocations.length) return;
		for (const decl of pending) {
			const symbol = compiler.resolveSymbol(decl.name);
			if (symbol?.declarations?.length !== 1 || seen.has(symbol)) return;
			seen.add(symbol);
			for (const id of uses.get(symbol) ?? []) {
				const target = outer(id), access = target.parent;
				if (constant(access) && access.initializer === target) {
					pending.push(access);
					continue;
				}
				if (ts.isBinaryExpression(access) && access.left === target &&
					access.operatorToken.kind === K.InstanceOfKeyword && ts.isIdentifier(access.right) &&
					compiler.resolveSymbol(access.right)?.valueDeclaration === node) {
					checks.add(access);
					continue;
				}
				const name = keyOf(access);
				if (!name || name.startsWith('#') || access.expression !== target || chainRead(access)) return;
				const slot = members.get(name), key = slot?.key ?? name;
				const field = own.get(key), prop = outer(access), parent = prop.parent;
				const type = checker.getTypeAtLocation(target);
				if (!field || type.isUnion() || !compiler.libraryLanguage.object(type) ||
					compiler.libraryLanguage.array(type) || ts.isDeleteExpression(parent) ||
					ts.isTaggedTemplateExpression(parent) || ts.isAsExpression(parent) ||
					ts.isTypeAssertionExpression(parent) || ts.isNonNullExpression(parent)) return;
				if (slot?.method) {
					if (!ts.isCallExpression(parent) || parent.expression !== access || parent.arguments.length ||
						parent.typeArguments || parent.questionDotToken || kindOf(checker.getTypeAtLocation(parent), parent) !== field.kind) return;
				} else if (kindOf(checker.getTypeAtLocation(access), access) !== field.kind ||
					ts.isCallExpression(parent) && parent.expression === prop ||
					ts.isAssignmentTarget(prop) && ((slot && !slot.set) || !stableWrite(prop, field.kind))) return;
				fields.push([access, { key: field.key, kind: field.kind }, slot?.method]);
			}
		}
		if (refs.some(id => ts.isBinaryExpression(id.parent) && !checks.has(id.parent))) return;
		const reserved = reserveLayout(compiler, layout);
		if (!reserved) return;
		for (const [access, field, method] of fields) {
			heap.fields.set(access, field);
			if (method) methods.add(access);
		}
		for (const check of checks) instances.add(check);
		for (const expr of allocations) {
			heap.layouts.set(expr, reserved);
			heap.sealed.add(expr);
		}
		heap.erased.add(node);
	}
	if (compiler.prune !== false) for (const file of compiler.graph.files) {
		for (const node of file.statements) {
			const model = descriptor(node, checker, kindOf, facts.exactCopy);
			if (model) prove(node, model);
			else if (!inert(node)) break;
		}
	}
	return { methods, instances };
}
