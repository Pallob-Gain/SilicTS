// SilicTS scalar replacement of loop-carried class instances. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { inputOrder } from './class-layouts.mjs';

const K = ts.SyntaxKind;
const arithmetic = new Set([K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken]);

// The first instance supplies independently proven field kinds. An assignment
// can derive the next instance from the previous one, including swapping two
// fields. Check each transition against those same facts, never a TS annotation.
export function nextFieldKind(compiler, expr, receiver, previous, { scalar, inner, keyOf }, depth = 0) {
	const kind = scalar(expr);
	if (kind || depth > 32) return kind;
	const node = inner(expr), key = keyOf(node);
	if (key && !node.questionDotToken && ts.isIdentifier(node.expression) &&
		compiler.resolveSymbol(node.expression) === receiver) return previous.get(key);
	if (ts.isBinaryExpression(node) && arithmetic.has(node.operatorToken.kind) &&
		!compiler.primitiveLanguage.kind(node) && !compiler.primitiveLanguage.context(node)) {
		const facts = { scalar, inner, keyOf };
		if (nextFieldKind(compiler, node.left, receiver, previous, facts, depth+1) === 11 &&
			nextFieldKind(compiler, node.right, receiver, previous, facts, depth+1) === 11) return 11;
	}
}

// The surrounding whole-family proof has already checked every alias, field
// type and assignment. Reject a use that observes the local object's identity,
// stores the old instance, changes the constructor, or crosses a suspension.
export function carriedClasses(compiler, root, declarations, sites, fields, uses, { inner, outer }) {
	const first = inner(root.initializer);
	if (!ts.isNewExpression(first) || !ts.isIdentifier(first.expression)) return;
	const constructor = compiler.resolveSymbol(first.expression);
	const ownerSymbol = compiler.resolveSymbol(root.name);
	const writes = new Set(sites.filter(([access]) => ts.isAssignmentTarget(outer(access))).map(([, field]) => field.key));
	const byAccess = new Map(sites);
	for (const decl of declarations) {
		if (!(decl.parent.flags & ts.NodeFlags.Let) || !ts.isVariableStatement(decl.parent.parent) ||
			!ts.isBlock(decl.parent.parent.parent)) continue;
		const shared = decl !== root, initial = inner(decl.initializer);
		if (shared && (!(root.parent.flags & ts.NodeFlags.Const) || !ts.isIdentifier(initial) ||
			compiler.resolveSymbol(initial) !== ownerSymbol)) continue;
		const owner = ts.findAncestor(decl, ts.isFunctionLike);
		if (!owner || owner.asteriskToken || owner.modifiers?.some(m => m.kind === K.AsyncKeyword) ||
			ts.findAncestor(decl, ts.isTryStatement)) continue;
		const symbol = compiler.resolveSymbol(decl.name);
		const refs = uses.get(symbol);
		if (!refs?.length || compiler.asyncLanguage.captured.has(symbol)) continue;
		const keys = new Map(), reads = [], replacements = new Map();
		const proven = refs.every(ref => {
			if (ref.pos < decl.end || ts.findAncestor(ref, ts.isFunctionLike) !== owner ||
				ts.findAncestor(ref, ts.isTryStatement)) return false;
			const parent = ref.parent;
			const field = byAccess.get(parent);
			if (field && parent.expression === ref) {
				// A snapshot of a shared source is valid only if no member
				// of its alias family can write a key that we observe.
				if (shared && writes.has(field.key)) return false;
				keys.set(field.key, field.kind);
				reads.push([parent, field]);
				return true;
			}
			if (!ts.isBinaryExpression(parent) || parent.left !== ref || parent.operatorToken.kind !== K.EqualsToken ||
				!ts.isExpressionStatement(parent.parent)) return false;
			const next = inner(parent.right);
			if (!ts.isNewExpression(next) || !ts.isIdentifier(next.expression) ||
				compiler.resolveSymbol(next.expression) !== constructor) return false;
			replacements.set(parent, next);
			return true;
		});
		if (proven && keys.size && replacements.size)
			fields.set(decl, { node: first, shared, keys, sites: reads, replacements });
	}
}

function storeFields(fn, heap, slots, node) {
	const values = [];
	const inputs = heap.inputs.get(node);
	for (const index of inputOrder(fn, inputs)) {
		const [key] = heap.constructors.get(node)[index], field = inputs[index], slot = slots.get(key);
		// Unobserved arguments can still throw, mutate shared state or
		// perform conversions. Elide only plain constants and local reads.
		if (slot === undefined && (ts.isNumericLiteral(field) || field.kind === K.TrueKeyword ||
			field.kind === K.FalseKeyword || ts.isIdentifier(field) && fn.local(field)?.cell === false)) continue;
		const value = fn.expression(field);
		if (slot !== undefined) values.push({ slot, value, field });
	}
	// Keep the previous values live until the entire RHS has completed.
	for (const { slot, value, field } of values) fn.emit(OP.MOVE, slot, value, 0, field);
}

export function bindCarried(fn, heap, declaration, plan) {
	const { node, shared, keys, sites, replacements } = plan;
	if (!heap.layouts.has(node) || [...replacements.values()].some(next => !heap.layouts.has(next))) return false;
	const slots = new Map([...keys.keys()].map(key => [key, fn.register(declaration)]));
	if (shared) {
		// Read the initial binding once, at its original site. This also
		// preserves TDZ failures when the function is called during startup.
		const object = fn.expression(declaration.initializer);
		for (const [key, kind] of keys) fn.emit(OP.FIELD_GET, slots.get(key), object,
			(kind << 16) | fn.compiler.constant(key, declaration), declaration);
	} else storeFields(fn, heap, slots, node);
	fn.recordSlots ??= new Map();
	for (const [access, field] of sites) fn.recordSlots.set(access, slots.get(field.key));
	fn.recordAssignments ??= new Map();
	for (const [assignment, next] of replacements)
		fn.recordAssignments.set(assignment, () => storeFields(fn, heap, slots, next));
	return true;
}
