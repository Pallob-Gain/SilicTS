// SilicTS closed conditional receiver dispatch. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

const bare = node => ts.isParenthesizedExpression(node) ? bare(node.expression) : node;

// A receiver's original condition is evaluated exactly once. Carry the chosen
// arm in an ordinary typed local, never in a JS-visible property. The tag is
// local to this activation. An escape to another function cannot read it.
export function receiverOrigins(access, value, { origin, declaration, written, lexical }) {
	const scope = ts.findAncestor(access, ts.isFunctionLike);
	let constructor = false;
	for (let depth = 0; depth <= 32; depth++) {
		value = bare(value);
		if (!constructor && ts.isNewExpression(value)) {
			value = value.expression;
			constructor = true;
			continue;
		}
		if (ts.isConditionalExpression(value)) break;
		const decl = declaration(value);
		if (!decl || !lexical(decl) || written.has(decl) ||
			!ts.isIdentifier(decl.name) || !decl.initializer || decl.end > access.pos ||
			!ts.isVariableStatement(decl.parent.parent) ||
			ts.findAncestor(decl, ts.isFunctionLike) !== scope ||
			decl.getSourceFile() !== access.getSourceFile() || ts.findAncestor(decl, ts.isTryStatement)) return;
		value = decl.initializer;
	}
	if (!ts.isConditionalExpression(value) || ts.findAncestor(value, ts.isFunctionLike) !== scope) return;
	const arms = [];
	function add(node) {
		if (arms.length >= 8) return false;
		const inner = bare(node);
		if (ts.isConditionalExpression(inner)) return add(inner.whenTrue) && add(inner.whenFalse);
		const members = origin(node, constructor);
		if (!members) return false;
		arms.push(members);
		return true;
	}
	if (add(value) && new Set(arms).size > 1) return { selector: value, arms };
}

export function receiverChoice(access, value, key, facts) {
	const choice = receiverOrigins(access, value, facts);
	if (!choice) return;
	const arms = choice.arms.map(members => members.get(key));
	if (arms.every(Boolean) && new Set(arms).size > 1) return { selector: choice.selector, arms, key };
}

// A local let with a finite set of complete assignments can change its
// virtual target. Update a private selector after each successful store,
// never by re-evaluating the RHS or by changing the object's properties.
export function assignedReceiver(decl, writes, compiler, origin) {
	if (!writes?.length || writes.length > 16 || !ts.isVariableDeclaration(decl) ||
		!ts.isIdentifier(decl.name) || !decl.initializer || !ts.isVariableDeclarationList(decl.parent) ||
		!(decl.parent.flags & ts.NodeFlags.Let) || !ts.isVariableStatement(decl.parent.parent) ||
		!ts.isBlock(decl.parent.parent.parent) || ts.findAncestor(decl, ts.isTryStatement) ||
		compiler.asyncLanguage.captured.has(compiler.resolveSymbol(decl.name))) return;
	const owner = ts.findAncestor(decl, ts.isFunctionLike);
	if (!owner || owner.asteriskToken || owner.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return;
	const stores = new Map(), variants = [];
	function add(node, value) {
		const members = origin(value);
		if (!members) return false;
		// One tag serves every access on this local. Group siblings by
		// their entire visible member table, never just the first method
		// called. An independent getter or setter can distinguish them.
		// The receiver itself is still evaluated and stored each time.
		let index = variants.findIndex(row => row === members || row.size === members.size &&
			[...row].every(([key, slot]) => members.get(key) === slot));
		if (index < 0) index = variants.push(members) - 1;
		stores.set(node, index);
		return true;
	}
	if (!add(decl, decl.initializer)) return;
	for (const id of writes) {
		const assignment = id.parent;
		if (!ts.isIdentifier(id) || !ts.isBinaryExpression(assignment) || assignment.left !== id ||
			assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isExpressionStatement(assignment.parent) ||
			id.pos < decl.end || ts.findAncestor(id, ts.isFunctionLike) !== owner ||
			ts.findAncestor(id, ts.isTryStatement) || !add(id, assignment.right)) return;
	}
	if (variants.length === 2) for (const [node, index] of stores) stores.set(node, index === 0);
	return { owner, stores, variants };
}

// Emit the original receiver expression, also keeping the selected arm
// available across argument evaluation, writes and later calls on the alias.
export function emitReceiverChoice(fn, root, plans) {
	const result = fn.register(root), slots = new Map(), tags = new Map();
	for (const plan of plans) {
		// A direct method and a parameter can share an ordinal slot if
		// their tables agree. Otherwise both follow the same branch.
		const source = plan.required ?? root;
		if (tags.has(source)) continue;
		const values = plan.required?.values ?? plan.arms.map((_, i) => plan.arms.length === 2 ? i === 0 : i);
		const key = values.join(',');
		if (!slots.has(key)) slots.set(key, { register: fn.register(root), values });
		tags.set(source, slots.get(key).register);
	}
	// Boolean selectors can reuse the branch condition itself. Numeric
	// ordinals are attached to the selected leaf after construction.
	const booleans = [], ordinals = [];
	for (const slot of slots.values()) {
		if (slot.values.length === 2 && typeof slot.values[0] === 'boolean') booleans.push(slot);
		else ordinals.push(slot);
	}
	let next = 0;
	function emit(node) {
		const inner = bare(node);
		if (!ts.isConditionalExpression(inner)) {
			fn.emit(OP.MOVE, result, fn.expression(node), 0, node);
			for (const { register, values } of ordinals)
				fn.emit(OP.CONST, register, fn.compiler.constant(values[next], node), 0, node);
			next++;
			return;
		}
		const test = fn.condition(inner.condition);
		for (const { register, values } of booleans)
			fn.emit(values[0] ? OP.MOVE : OP.NOT, register, test, 0, inner.condition);
		const other = fn.emit(OP.JUMP_FALSE, test);
		emit(inner.whenTrue);
		const done = fn.emit(OP.JUMP);
		fn.patch(other); emit(inner.whenFalse); fn.patch(done);
	}
	emit(root);
	for (const [source, register] of tags) (fn.receiverTags ??= new Map()).set(source, register);
	return result;
}

// Keep each callee as a single native body. A balanced tree needs at most
// three scalar comparisons for eight implementations. Shared subtrees whose
// leaves inherit one implementation collapse to a single direct call.
export function dispatchChoice(fn, node, tag, targets, receiver, args) {
	const result = fn.register(node);
	function branch(begin, end) {
		const target = targets[begin];
		let split = begin + 1;
		while (split < end && targets[split] === target) split++;
		if (split === end) {
			fn.calls.add(target.id);
			fn.callSites.push({ function: target.id, node });
			const value = fn.callValues(OP.CALL, target.id, target.receivesThis ? [receiver, ...args] : args, node);
			fn.emit(OP.MOVE, result, value, 0, node);
			return;
		}
		// Two contiguous targets require one comparison, even if the
		// inherited group spans the midpoint of the balanced tree.
		const middle = targets.slice(split, end).every(t => t === targets[split])
			? split : (begin + end) >>> 1;
		let test = tag;
		if (targets.length !== 2) {
			test = fn.register(node);
			fn.emit(OP.LT, test, tag, fn.loadConstant(middle, node), node);
		}
		const other = fn.emit(OP.JUMP_FALSE, test);
		branch(begin, middle);
		const done = fn.emit(OP.JUMP);
		fn.patch(other); branch(middle, end); fn.patch(done);
	}
	branch(0, targets.length);
	return result;
}
