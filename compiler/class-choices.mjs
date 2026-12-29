// SilicTS closed conditional receiver dispatch. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { callOp } from './opcodes.mjs';

// Limit analysis to one byte of possible ordinals. The generated-code
// budget is charged separately, after folding equivalent target rows.
export const MAX_RECEIVER_TABLES = 1 << 8;

const bare = node => ts.isParenthesizedExpression(node) ? bare(node.expression) : node;

// A receiver's original condition is evaluated exactly once. Carry the chosen
// arm in an ordinary typed local, never in a JS-visible property. The tag is
// local to this activation. An escape to another function cannot read it.
export function receiverOrigins(access, value, { origin, declaration, written, lexical, returned }) {
	const scope = ts.findAncestor(access, ts.isFunctionLike);
	let constructor = false;
	for (let depth = 0; depth <= 32; depth++) {
		value = bare(value);
		const argument = returned(value)?.argument;
		if (argument) { value = argument; continue; }
		if (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) ||
			ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value)) {
			value = value.expression;
			continue;
		}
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
			decl.getSourceFile() !== access.getSourceFile()) return;
		value = decl.initializer;
	}
	if (!ts.isConditionalExpression(value) || ts.findAncestor(value, ts.isFunctionLike) !== scope) return;
	const arms = [];
	function add(node) {
		if (arms.length >= MAX_RECEIVER_TABLES) return false;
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
	if (arms.every(Boolean) && new Set(arms).size > 1) return { selector: choice.selector, table: choice.arms, arms, key };
}

// A local let with a finite set of complete assignments can change its
// virtual target. Update a private selector after each successful store,
// never by re-evaluating the RHS or by changing the object's properties.
export function assignedReceiver(decl, writes, compiler, origin) {
	if (!writes?.length || writes.length >= MAX_RECEIVER_TABLES || !ts.isVariableDeclaration(decl) ||
		!ts.isIdentifier(decl.name) || !decl.initializer || !ts.isVariableDeclarationList(decl.parent) ||
		!(decl.parent.flags & ts.NodeFlags.Let) || !ts.isVariableStatement(decl.parent.parent) ||
		!ts.isBlock(decl.parent.parent.parent) ||
		compiler.asyncLanguage.captured.has(compiler.resolveSymbol(decl.name))) return;
	const owner = ts.findAncestor(decl, ts.isFunctionLike);
	if (!owner || owner.asteriskToken) return;
	const stores = new Map(), variants = [];
	function add(node, value) {
		const members = origin(value);
		if (!members) return false;
		// Equal inherited methods do not imply equal class identities.
		// Keep siblings distinct until orderRows has seen every observed
		// method, accessor and instanceof test, including private callees.
		let index = variants.indexOf(members);
		if (index < 0) index = variants.push(members) - 1;
		stores.set(node, index);
		return true;
	}
	if (!add(decl, decl.initializer)) return;
	for (const id of writes) {
		const assignment = id.parent;
		if (!ts.isIdentifier(id) || !ts.isBinaryExpression(assignment) || assignment.left !== id ||
			assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isExpressionStatement(assignment.parent) ||
			id.pos < decl.end || ts.findAncestor(id, ts.isFunctionLike) !== owner || !add(id, assignment.right)) return;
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
		const values = plan.required?.values ?? plan.values ?? plan.arms.map((_, i) => plan.arms.length === 2 ? i === 0 : i);
		const key = values.join(',');
		if (!slots.has(key)) slots.set(key, { register: fn.register(root), values });
		tags.set(source, slots.get(key).register);
	}
	// Boolean selectors can reuse the branch condition itself. Numeric
	// ordinals are attached to the selected leaf after construction.
	const booleans = [], ordinals = [];
	for (const slot of slots.values()) {
		if (slot.values.length === 2 && slot.values[0] !== slot.values[1] && typeof slot.values[0] === 'boolean') booleans.push(slot);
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

// The ordinal indexes a compile-time table. Balance its runs, not the
// number of concrete classes, and share a single call for each target.
// Every edge goes forward, including repeated non-adjacent implementations.
// `inputs` names the captured variables of a target and its own number of
// parameters. One without an entry takes exactly these arguments.
export function dispatchChoice(fn, node, tag, targets, receiver, args, thresholds, inputs) {
	const countOf = target => inputs?.get(target)?.count ?? args.length, prefixOf = target => inputs?.get(target)?.prefix ?? [];
	// A missing argument is undefined, and the target applies its default.
	const values = [...args];
	for (const target of targets) while (values.length < countOf(target)) values.push(fn.compiler.libraryLanguage.undefined(fn, node));
	// Receiver and arguments are already evaluated in source order. Lay
	// them out once, so all branches use the same snapshots. A method
	// that ignores this takes just the suffix containing its arguments.
	// Captured variables come first, so then each branch has its own window.
	const needsThis = targets.some(t => t.receivesThis), isShared = !targets.some(target => prefixOf(target).length);
	const base = isShared ? fn.argumentWindow(needsThis ? [receiver, ...values] : values, node) : 0;
	// Each window would keep its last arguments. Release them like those of an expanded body.
	if (!isShared && targets.some(target => target !== targets[0])) fn.expanded = true;
	return dispatchBranches(fn, node, tag, targets, thresholds, (target, result) => {
	if (fn.loops.length && target.constantResult !== undefined && !args.length) {
		// Replacing a call with one CONST never grows the branch.
		fn.emit(OP.CONST, result, fn.compiler.constant(target.constantResult, node), 0, node);
	} else {
		fn.calls.add(target.id);
		fn.callSites.push({ function: target.id, node });
		const own = [...prefixOf(target), ...target.receivesThis ? [receiver] : [], ...values.slice(0, countOf(target))], argc = own.length;
		const start = argc === 0 ? 0 : isShared ? base + Number(needsThis && !target.receivesThis) : fn.argumentWindow(own, node);
		fn.emit(callOp(target), result, target.id, (argc << 16) | start);
	}
	});
}

// Keep a single copy of each distinct target even if it occurs in several
// disjoint class ranges. Both calls and inlined scalar bodies use this tree.
export function dispatchBranches(fn, node, tag, targets, thresholds, emit) {
	const result = fn.register(node);
	const runs = [], last = new Map(), pending = new Map(), done = [];
	for (const [index, target] of targets.entries()) {
		if (target === targets[index - 1]) continue;
		last.set(target, runs.length);
		runs.push({ index, target });
	}
	function branch(begin, end) {
		if (begin + 1 === end) {
			const { target } = runs[begin];
			if (last.get(target) !== begin) {
				if (!pending.has(target)) pending.set(target, []);
				pending.get(target).push(fn.emit(OP.JUMP));
				return;
			}
			for (const jump of pending.get(target) ?? []) fn.patch(jump);
			emit(target, result);
			if (end !== runs.length) done.push(fn.emit(OP.JUMP));
			return;
		}
		const middle = (begin + end) >>> 1;
		let test = tag;
		if (thresholds || targets.length !== 2) {
			test = fn.register(node);
			fn.emit(OP.LT, test, tag, fn.loadConstant(thresholds?.[runs[middle].index] ?? runs[middle].index, node), node);
		}
		const other = fn.emit(OP.JUMP_FALSE, test);
		branch(begin, middle);
		fn.patch(other);
		branch(middle, end);
	}
	branch(0, runs.length);
	for (const jump of done) fn.patch(jump);
	return result;
}
