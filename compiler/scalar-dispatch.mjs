// SilicTS scalar replacement for closed method families.
// Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { machineFieldKind } from './records.mjs';
import { refusedRecord } from './crowded-records.mjs';
import { constructorFieldKey, receiverReferences } from './private-slots.mjs';

const K = ts.SyntaxKind, NUMBER = 11;
const arithmetic = new Map([[K.PlusToken, OP.ADD], [K.MinusToken, OP.SUB], [K.AsteriskToken, OP.MUL]]);

// Translate a tiny method to a tree of exact argument, own field and literal
// reads. No receiver may escape. In particular, getters on the RHS, captures,
// coercion and calls through another method must keep the ordinary call path.
function formula(compiler, method, args, fields, scalar, kindOf, allowStore = false) {
	if (!method || method.asteriskToken || method.modifiers?.some(m => m.kind === K.AsyncKeyword) ||
		method.typeParameters || !method.body || method.body.statements.length > (allowStore ? 2 : 1) ||
		method.parameters.length !== args.length || args.length > 3) return;
	const { checker, primitiveLanguage } = compiler;
	const [statement, last] = method.body.statements, signature = checker.getSignatureFromDeclaration(method);
	if (!signature || !statement || !ts.isReturnStatement(statement) && !ts.isExpressionStatement(statement)) return;
	const expression = statement.expression;
	if (!expression) return;
	const setter = ts.isSetAccessorDeclaration(method);
	// Setters return void. Their sole input must agree with the site,
	// the physical destination and each operand before eliding the call.
	const kind = setter && method.parameters.length === 1
		? kindOf(checker.getTypeAtLocation(method.parameters[0].name), method.parameters[0].name)
		: kindOf(checker.getReturnTypeOfSignature(signature), expression);
	if (!kind || kind > NUMBER) return;
	// Every operand, intermediate and stored result must agree. For a narrow
	// compound store or ++/--, only the low bits of +, - or * survive the
	// mandatory wrap. Computing those directly at the field width is exact.
	const actual = node => compiler.machine ? machineFieldKind(compiler, node, false) :
		primitiveLanguage.kind(node) || NUMBER;
	if (compiler.machine && (kind > 10 || actual(expression) !== kind)) return;
	const parameters = new Map();
	for (const [arg, param] of method.parameters.entries()) {
		if (!ts.isIdentifier(param.name) || param.name.text === 'this' || param.dotDotDotToken ||
			param.initializer || param.questionToken || ts.isSpreadElement(args[arg]) ||
			kindOf(checker.getTypeAtLocation(param.name), param.name) !== kind || scalar(args[arg]) !== kind) return;
		parameters.set(compiler.resolveSymbol(param.name), arg);
	}
	let operations = 0;
	function read(node) {
		if (ts.isParenthesizedExpression(node)) return read(node.expression);
		if (ts.isIdentifier(node)) {
			const arg = parameters.get(compiler.resolveSymbol(node));
			if (arg !== undefined) return { arg };
		} else if (ts.isNumericLiteral(node)) {
			// A fixed-width literal must carry the same conversion at its original site.
			const source = scalar(node);
			// The usual arithmetic conversion of an i32 literal to f64 is exact.
			if (source !== kind && !(compiler.machine && kind === 10 && source === 6)) return;
			let literal = compiler.machine ? compiler.machine.stateLiteral(node) :
				kind === NUMBER ? Number(node.text) : primitiveLanguage.constantValue(node, kind);
			if (compiler.machine && kind === 10 && source === 6 && literal?.primitive === 6)
				literal = Number(BigInt.asIntN(32, BigInt(literal.bits)));
			if (literal !== undefined && (typeof literal !== 'number' || Number.isFinite(literal))) return { literal };
		} else if (ts.isPropertyAccessExpression(node) && node.expression.kind === K.ThisKeyword &&
			!node.questionDotToken) {
			const name = constructorFieldKey(checker, node.name);
			const field = fields.findIndex(([key, type]) => key === name && type === kind);
			if (field >= 0 && kindOf(checker.getTypeAtLocation(node), node) === kind) return { field };
		} else if (ts.isBinaryExpression(node) && ++operations <= 4) {
			const op = arithmetic.get(node.operatorToken.kind);
			if (!op || actual(node) !== kind) return;
			const left = read(node.left), right = read(node.right);
			if (left && right) return { op, left, right };
		}
	}
	if (ts.isReturnStatement(statement) && !last && !setter) {
		const tree = read(expression);
		if (tree) return { kind, tree };
	}
	// Only a proven own numeric slot can be written directly. A setter
	// returns its caller's RHS. A mutating method must return the exact
	// value just written, so no second access or conversion is observable.
	if (!allowStore) return;
	let target, tree;
	if (ts.isBinaryExpression(expression)) {
		target = expression.left;
		const op = new Map([[K.PlusEqualsToken, OP.ADD], [K.MinusEqualsToken, OP.SUB],
			[K.AsteriskEqualsToken, OP.MUL]]).get(expression.operatorToken.kind);
		const right = read(expression.right);
		if (!right) return;
		if (expression.operatorToken.kind === K.EqualsToken) tree = right;
		else if (op) {
			const left = read(target);
			if (left) tree = { op, left, right };
		}
	} else if ((ts.isPrefixUnaryExpression(expression) || ts.isPostfixUnaryExpression(expression)) &&
		[K.PlusPlusToken, K.MinusMinusToken].includes(expression.operator)) {
		if (ts.isPostfixUnaryExpression(expression) && ts.isReturnStatement(statement)) return;
		target = expression.operand;
		const left = read(target);
		if (left) tree = { op: expression.operator === K.PlusPlusToken ? OP.ADD : OP.SUB,
			left, right: { literal: kind === NUMBER || compiler.machine && kind === 10 ? 1 : primitiveLanguage.one(kind) } };
	}
	if (!tree || !target) return;
	const slot = read(target)?.field;
	if (slot === undefined) return;
	if (setter) {
		if (!ts.isExpressionStatement(statement) || last) return;
	} else if (ts.isExpressionStatement(statement)) {
		if (!last || !ts.isReturnStatement(last) || !last.expression || read(last.expression)?.field !== slot) return;
	} else if (last) return;
	return { kind, tree, store: fields[slot] };
}

// A private consumer can accept the operands of a statically resolved
// method or getter instead of the object. Require the same physical fields
// at every allocation, independent of offsets in derived layouts.
export function memberOperands(compiler, site, member, origins, scalar, kindOf) {
	const setter = ts.isSetAccessorDeclaration(member);
	const args = setter ? [site.parent.right] : ts.isCallExpression(site) ? site.arguments : [];
	const fields = [...origins.values().next().value];
	const result = formula(compiler, member, args, fields, scalar, kindOf, true);
	if (!result || result.kind !== kindOf(compiler.checker.getTypeAtLocation(site), site)) return;
	if (ts.isCallExpression(site)) {
		const sig = compiler.checker.getResolvedSignature(site);
		if (!sig || sig.parameters.length !== args.length || sig.parameters.some(p =>
			kindOf(compiler.checker.getTypeOfSymbolAtLocation(p, site), p.valueDeclaration?.name) !== result.kind)) return;
	}
	const lanes = [], tree = combine([result.tree], result.kind, lanes);
	if (!tree || !lanes.length && !result.store) return;
	if (result.store && [...origins.values()].some(own => own.get(result.store[0]) !== result.kind)) return;
	const keys = lanes.map(([lane]) => fields[lane.field]);
	for (const [key, kind] of keys) for (const own of origins.values()) if (own.get(key) !== kind) return;
	return { site, tree, kind: result.kind, args, keys, store: result.store, setter };
}

// Share operands and arithmetic across overrides with compatible trees.
// Select it at construction, including replacements in a loop. Preserve
// floating-point grouping, and use -0 for an absent trailing addition so
// even an input of -0 retains its sign.
function combine(rows, kind, lanes) {
	const initial = lanes.length;
	let alternatives = 0;
	function slot(items) {
		let index = lanes.findIndex(lane => lane.every((v, i) =>
			v.field === items[i].field && Object.is(v.literal, items[i].literal)));
		if (index < 0) index = lanes.push(items) - 1;
		return index;
	}
	function merge(items) {
		const [first] = items;
		if (first.op !== undefined) {
			if (items.some(item => item.op === undefined)) return;
			const left = merge(items.map(item => item.left)), right = merge(items.map(item => item.right));
			if (!left || !right) return;
			const ops = [...new Set(items.map(item => item.op))];
			if (ops.length === 1) return { op: first.op, left, right };
			// Factor out both operands and choose only the differing operation.
			// At most two native branches per site, even for sixteen classes.
			alternatives += ops.length - 1;
			if (alternatives > 2) return;
			const tests = ops.slice(0, -1).map(op => slot(items.map(item => ({ literal: item.op === op }))));
			return { ops, tests, left, right };
		}
		if (first.arg !== undefined) return items.every(item => item.arg === first.arg) ? first : undefined;
		if (items.some(item => item.op !== undefined || item.arg !== undefined)) return;
		if (first.literal !== undefined && items.every(item => Object.is(item.literal, first.literal))) return first;
		return { slot: slot(items) };
	}
	const merged = merge(rows);
	if (merged || ![5, 6, 10, NUMBER].includes(kind)) return merged;
	const trailing = row => row.op === OP.ADD && row.right.literal !== undefined;
	lanes.length = initial;
	alternatives = 0;
	if (rows.some(trailing) && !rows.every(trailing)) {
		const zero = kind === 5 || kind === 6 ? { primitive: kind, bits: '0' } : -0;
		const added = merge(rows.map(row => trailing(row) ? row : { op: OP.ADD, left: row, right: { literal: zero } }));
		if (added) return added;
		lanes.length = initial;
		alternatives = 0;
	}
	// A plain getter can share its operand with a scaled or offset getter.
	// Select the unmodified value on the plain arm. A literal is the only
	// extra operand we may evaluate on a path that does not use it.
	const sample = rows.find(row => row.op !== undefined);
	if (!sample || !rows.some(row => row.op === undefined) ||
		rows.some(row => row.op !== undefined && row.right.literal === undefined)) return;
	return merge(rows.map(row => row.op !== undefined ? row : { op: OP.MOVE, left: row, right: sample.right }));
}

function prove(compiler, heap, root, uses, { scalar, privateScalar, kindOf, chainRead, planFor, outer, asserted }) {
	const owner = ts.findAncestor(root, ts.isFunctionLike);
	if (!owner || owner.asteriskToken ||
		!ts.isVariableStatement(root.parent.parent) || !ts.isBlock(root.parent.parent.parent) ||
		heap.localRecords.has(root) || refusedRecord(compiler, root)) return;
	const stores = new Map(), sites = [], guards = [];
	const conditional = ts.isConditionalExpression(root.initializer);
	function collect(node) {
		if (ts.isConditionalExpression(node)) return collect(node.whenTrue) && collect(node.whenFalse);
		if (!ts.isNewExpression(node) || stores.size === 16) return false;
		stores.set(node, node);
		return true;
	}
	if (conditional) {
		if (!collect(root.initializer)) return;
	} else stores.set(root, root.initializer);
	const refs = receiverReferences(compiler, root, uses, owner);
	if (!refs) return;
	for (const id of refs.ids) {
		const access = id.parent;
		if (ts.isBinaryExpression(access) && access.left === id && access.operatorToken.kind === K.EqualsToken &&
			ts.isExpressionStatement(access.parent) && ts.isNewExpression(access.right)) {
			if (conditional) return;
			stores.set(id, access.right);
			continue;
		}
		if (ts.isBinaryExpression(access) && access.left === id &&
			access.operatorToken.kind === K.InstanceOfKeyword) {
			const guard = compiler.classGuards?.get(access);
			if (!guard || (guard.value === undefined && !guard.rows)) return;
			guards.push([access, guard]);
			continue;
		}
		const target = outer(access);
		if (!ts.isPropertyAccessExpression(access) || access.expression !== id || !ts.isIdentifier(access.name) ||
			chainRead(access) || asserted(target.parent) || ts.isDeleteExpression(target.parent)) return;
		const setter = ts.isAssignmentTarget(target);
		if (setter && (access !== target || !ts.isBinaryExpression(target.parent) || target.parent.left !== target ||
			target.parent.operatorToken.kind !== K.EqualsToken || !ts.isExpressionStatement(target.parent.parent))) return;
		const choice = compiler.methodChoices?.get(access), direct = heap.methodSites.get(access);
		if (choice) {
			if (conditional ? choice.selector !== root.initializer || choice.arms.length !== stores.size
				: choice.selector !== root || !choice.stores) return;
		}
		const call = access.parent;
		const method = ts.isCallExpression(call) && call.expression === access;
		if (method && (call.typeArguments || ts.isOptionalChain(call))) return;
		sites.push({ access, choice, direct, method, setter });
	}
	if ((!sites.length && !guards.length) || sites.length > 4 || stores.size > 17) return;
	// A fixed layout also qualifies if we independently prove that this
	// local has no observable identity. Recheck all arms and producers.
	// Only constructors already proved to copy their arguments in order.
	// Check actual scalar producers at every store, including derived classes.
	const layouts = new Map();
	for (const node of stores.values()) {
		const layout = planFor(node, true);
		if (!layout || layout.fields.length > 8 || refs.aliases.length && !layout.privateFields) return;
		// A private slot has no materialized fallback inside this function.
		// Follow parameters back to every caller before accepting their kind.
		const inputKind = layout.privateFields ? privateScalar : scalar;
		if (layout.fields.some(([, kind], i) => kind > NUMBER || inputKind(layout.inputs[i]) !== kind)) return;
		layouts.set(node, layout);
	}
	const lanes = [], reads = new Map(), written = new Set();
	for (const { access, choice, direct, method, setter } of sites) {
		const site = method ? access.parent : access;
		const args = setter ? [access.parent.right] : method ? site.arguments : [];
		// An interface can expose the same property or method under a
		// different numeric contract. Keep its original boundary checks.
		const { checker } = compiler;
		const kind = kindOf(checker.getTypeAtLocation(site), site);
		if (!kind) return;
		if (method) {
			const signature = checker.getResolvedSignature(site);
			if (!signature || signature.parameters.length !== args.length ||
				signature.parameters.some(param => kindOf(checker.getTypeOfSymbolAtLocation(param, site), param.valueDeclaration?.name) !== kind)) return;
		}
		const rows = [], updates = [];
		for (const [store, node] of stores) {
			const { fields, privateFields } = layouts.get(node);
			if (!direct && !choice) {
				// An additional own-field read must agree with the concrete
				// storage in every variant. Never bypass an accessor.
				const field = fields.findIndex(([name, type]) => name === access.name.text && type === kind);
				if (method || setter || field < 0) return;
				rows.push({ field });
				continue;
			}
			const tag = conditional ? rows.length : choice?.stores.get(store);
			const member = direct ?? choice.arms[typeof tag === 'boolean' ? (tag ? 0 : 1) : tag];
			const body = method ? member?.method : setter ? member?.set : member?.get;
			const result = formula(compiler, body, args, fields, privateFields ? privateScalar : scalar, kindOf, true);
			if (!result || kind !== result.kind) return;
			if (result.store) updates.push({ field: fields.indexOf(result.store) });
			rows.push(result.tree);
		}
		const tree = combine(rows, kind, lanes);
		if (!tree || updates.length && updates.length !== rows.length) return;
		const destination = updates.length ? combine(updates, kind, lanes)?.slot : undefined;
		if (updates.length) {
			if (destination === undefined) return;
			written.add(destination);
		}
		if (lanes.length > 6) return;
		reads.set(site, { tree, kind, args, destination, setter });
	}
	// Two slots may project the same field on just one arm. Keep them
	// coherent on that arm only, reusing the selection made at construction.
	// Limit extra branches and registers just like the arithmetic selectors.
	const overlaps = new Map();
	let branches = 0;
	for (const slot of written) {
		const copies = [];
		for (const [other, lane] of lanes.entries()) {
			if (other === slot) continue;
			const same = lane.map((row, i) => ({ literal: row.field === lanes[slot][i].field }));
			if (!same.some(row => row.literal)) continue;
			const test = combine(same, NUMBER, lanes)?.slot;
			if (test === undefined || lanes.length > 6 || ++branches > 2) return;
			copies.push({ other, test });
		}
		overlaps.set(slot, copies);
	}
	for (const read of reads.values()) read.copies = overlaps.get(read.destination);
	if (sites.length > 2 && !written.size && !sites.some(s => !s.choice && !s.direct)) return;
	// A local whose only other observable use is instanceof needs no
	// object. Materialize the exact answer alongside the chosen operands
	// at initialization and every store. Matching lanes are shared with
	// arithmetic selectors, including the case of two equal method bodies.
	for (const [site, guard] of guards) {
		if (guard.value !== undefined) {
			reads.set(site, { tree: { literal: guard.value }, args: [] });
			continue;
		}
		const answers = [];
		for (const node of stores.values()) {
			if (!ts.isIdentifier(node.expression)) return;
			const declaration = compiler.resolveSymbol(node.expression)?.valueDeclaration;
			const row = guard.rows.find(row => row.record.node === declaration);
			if (!row) return;
			answers.push({ literal: row.id >= guard.low && row.id <= guard.high });
		}
		const tree = combine(answers, NUMBER, lanes);
		if (!tree || lanes.length > 6) return;
		reads.set(site, { tree, args: [] });
	}
	return { lanes, stores, reads, layouts, aliases: refs.aliases };
}

export function scalarReceivers(compiler, heap, roots, uses, facts) {
	const plans = new Map();
	for (const root of roots) {
		if (!ts.isNewExpression(root.initializer) && !ts.isConditionalExpression(root.initializer)) continue;
		const plan = prove(compiler, heap, root, uses, facts);
		if (plan) plans.set(root, plan);
	}
	return plans;
}

export function bindReceiver(fn, root, plan) {
	const slots = plan.lanes.map(() => fn.register(root));
	(fn.localRecords ??= []).push({ declaration: root, plan: { keys: slots, sites: [...plan.reads.keys()].map(site => [site]) } });
	const store = (node, index) => {
		// Resolve the class binding at the original new expression (including
		// its TDZ). No slot is overwritten before all inputs finish evaluating.
		const declaration = fn.compiler.resolveSymbol(node.expression)?.valueDeclaration;
		if (!(fn.compiler.machineFields ?? fn.compiler.typedHeap).erased.has(declaration)) fn.expression(node.expression);
		const inputs = plan.layouts.get(node).inputs.map(value => fn.expression(value));
		for (const [i, lane] of plan.lanes.entries()) {
			const { field, literal } = lane[index];
			if (field !== undefined) fn.emit(OP.MOVE, slots[i], inputs[field], 0, node);
			else fn.emit(OP.CONST, slots[i], fn.compiler.constant(literal, node), 0, node);
		}
	};
	let index = 0;
	function initialize(node) {
		if (!ts.isConditionalExpression(node)) return store(node, index++);
		// Follow the original branch tree. Never evaluate an unused arm or
		// reread an earlier condition after a nested selector changes it.
		const other = fn.emit(OP.JUMP_FALSE, fn.condition(node.condition));
		initialize(node.whenTrue);
		const done = fn.emit(OP.JUMP);
		fn.patch(other);
		initialize(node.whenFalse);
		fn.patch(done);
	}
	initialize(root.initializer);
	if (!ts.isConditionalExpression(root.initializer)) {
		for (const [target, node] of plan.stores) {
			if (target === root) continue;
			const i = index++;
			(fn.recordAssignments ??= new Map()).set(target.parent, () => store(node, i));
		}
	}
	for (const alias of plan.aliases) (fn.promotedAliases ??= new Set()).add(alias);
	for (const [site, read] of plan.reads)
		(fn.scalarMethods ??= new Map()).set(site, { ...read, slots });
	return true;
}

export function emitReceiver(fn, site, { tree, kind, args, slots, destination, copies }, values = args.map(arg => fn.expression(arg))) {
	function emit(node) {
		if (node.literal !== undefined) return fn.loadConstant(node.literal, site);
		if (node.arg !== undefined) return values[node.arg];
		if (node.slot !== undefined) {
			const copy = fn.register(site);
			fn.emit(OP.MOVE, copy, slots[node.slot], 0, site);
			return copy;
		}
		const left = emit(node.left), right = emit(node.right);
		function calculate(operation) {
			if (operation === OP.MOVE) return left;
			if (kind !== NUMBER) {
				const op = operation === OP.ADD ? 1 : operation === OP.SUB ? 2 : 3;
				return fn.compiler.primitiveLanguage.op(fn, fn.compiler.machine && kind === 10 ? 0 : kind, op, left, right, site);
			}
			const register = fn.register(site);
			fn.emit(operation, register, left, right, site);
			return register;
		}
		if (!node.ops) return calculate(node.op);
		const result = fn.register(site), done = [];
		for (const [i, operation] of node.ops.entries()) {
			const more = i < node.tests.length;
			const next = more && fn.emit(OP.JUMP_FALSE, slots[node.tests[i]], 0, 0, site);
			fn.emit(OP.MOVE, result, calculate(operation), 0, site);
			if (more) {
				done.push(fn.emit(OP.JUMP));
				fn.patch(next);
			}
		}
		for (const jump of done) fn.patch(jump);
		return result;
	}
	const value = emit(tree);
	if (destination !== undefined) {
		fn.emit(OP.MOVE, slots[destination], value, 0, site);
		for (const { test, other } of copies) {
			const skip = fn.emit(OP.JUMP_FALSE, slots[test]);
			fn.emit(OP.MOVE, slots[other], value, 0, site);
			fn.patch(skip);
		}
	}
	return value;
}
