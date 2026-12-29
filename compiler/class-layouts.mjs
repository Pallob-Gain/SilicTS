// SilicTS ordered constructor plans for native scalar fields. Project license not selected.
import ts from 'typescript';
import { fitsRecordBody, machineReadKind } from './records.mjs';
import { constructorFieldKey, privateDataField } from './private-slots.mjs';
import { runsConstructor } from './crowded-records.mjs';
import { isConstantRead } from './module-literals.mjs';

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
function freshOwner(compiler, node, length = size => {
	const value = Number(compiler.machine.constant(size)?.value);
	return Number.isInteger(value) && value >= 0 && value <= 65535;
}, item = part => literal(part) || isConstantRead(compiler, part)) {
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
		const bind = (symbols, registers) => new Map(symbols.map((symbol, i) => [symbol, { register: registers[i], mutable: false }]));
		fn.scopes.push(bind(inputs.parameters, values));
		try {
			// The arguments of super() come before every field.
			for (const { parameters, args } of inputs.supers) {
				const passed = bind(parameters, args.map(arg => fn.expression(arg)));
				for (const [symbol, slot] of passed) fn.scopes.at(-1).set(symbol, slot);
			}
			yield* inputs.order;
		} finally { fn.scopes.pop(); }
		return;
	}
	const fresh = i => inputs[i] && !literal(inputs[i]) && !isConstantRead(fn.compiler, inputs[i]) && ts.isPropertyDeclaration(inputs[i].parent) && inputs[i].parent.initializer === inputs[i];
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

/**
 * The constructions that a field initializer or a constructor adds to a
 * planned `new`. They run in the function of that `new`, which has to capture
 * their classes.
 */
export function innerConstructions(compiler, node) {
	const inputs = ts.isNewExpression(node) && compiler.machineFields?.inputs.get(node);
	return inputs && inputs.constructions || [];
}

// The hidden slots that a construction uses. A private static member belongs to the class.
const slotMember = (record, slot) => record.members[Number(/\d+$/.exec(slot)[0])];
const instanceSlots = record => [...record.slots.keys()].filter(slot => slot !== 'base' && !has(slotMember(record, slot), K.StaticKeyword));

// Derive slots from actual class declarations. A simple derived constructor
// contributes its own fields after the base prefix. No expression other than
// a compile-time literal or a fresh empty container may move across argument
// evaluation. Parameter properties precede ordinary fields in the observable enumeration order.
export function constructorPlans(compiler, classes, classUses, kindOf, scalar, validKey) {
	const { checker } = compiler;
	// TypeScript widens an inferred #field to number. The numeric pass records
	// its concrete width on the declaration, not on the private identifier.
	const constant = node => literal(node) || isConstantRead(compiler, node);
	const inferredInt = name => ts.isPrivateIdentifier(name) &&
		compiler.machine?.report.bindings.get(name.parent) === 'i32';
	// Two written function or record types are two type objects. A managed
	// value needs no conversion between them. A number may need one, so its
	// types have to be the same object.
	const copies = (from, to) => from === to ||
		referenceField(from) && referenceField(to) && checker.isTypeAssignableTo(from, to);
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
		if (!instanceSlots(record).every(slot => slot.startsWith('brand') && privateDataField(slotMember(record, slot)))) return;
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
			const field = { key, kind, isPrivate: ts.isPrivateIdentifier(name) };
			if (!expression) {
				// An uninitialized optional declaration is still an own
				// enumerable field. Do not turn a missing key into a scalar.
				if (kind !== 13) return false;
			} else if (constant(expression)) {
				if ((scalar(expression) || 13) !== kind) return false;
				field.initializer = expression;
			} else if (freshOwner(compiler, expression)) {
				if (kind !== 13) return false;
				field.initializer = expression;
			} else {
				const parameter = ctor?.parameters[params.length];
				if (!parameter || !ts.isIdentifier(expression) ||
					checker.getSymbolAtLocation(expression) !== checker.getSymbolAtLocation(parameter.name) ||
					(!copies(checker.getTypeAtLocation(parameter.name), type) &&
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
						!copies(checker.getTypeAtLocation(parameter.name), params[i]);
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
				if (!constant(member.initializer) && !freshOwner(compiler, member.initializer) || !add(member.name, member.initializer)) return;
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
		const plan = { fields, params, required, privateFields: fields.some(field => field.isPrivate) };
		cache.set(node, plan);
		return plan;
	}

	/**
	 * Constructors which only compute their fields from their parameters. The
	 * expressions read nothing else, call no application code and never see
	 * the object, so they can run at the construction in their own order.
	 * `supers` lists the arguments that each class passes to its base class.
	 */
	const general = new Map(), pending = new Set();
	function computes(id) {
		const node = ts.isIdentifier(id) ? compiler.resolveSymbol(id)?.valueDeclaration : undefined;
		if (!node || general.has(node)) return general.get(node);
		pending.add(node);
		const plan = computePlan(node);
		pending.delete(node);
		general.set(node, plan);
		return plan;
	}
	function computePlan(node) {
		if (!ts.isClassDeclaration(node) || !ts.isSourceFile(node.parent)) return;
		const record = classes.records.get(node), ctor = record?.constructor;
		if (!record?.plain || instanceSlots(record).length || ctor && (!ctor.body || ctor.parameters.some(p => !ts.isIdentifier(p.name) ||
			p.initializer || p.questionToken || p.dotDotDotToken || p.name.text === 'this'))) return;
		for (let use of classUses.get(node) ?? []) if (ts.isAssignmentTarget(use)) return;
		const base = record.base && computes(record.base);
		if (record.base && !base) return;
		// Without a constructor of its own a class passes its arguments on.
		const parameters = ctor ? ctor.parameters.map(p => compiler.resolveSymbol(p.name)) : base?.parameters ?? [], { report } = compiler.machine;
		const parameter = expr => ts.isIdentifier(expr) && parameters.includes(compiler.resolveSymbol(expr));
		function pure(expr) {
			if (ts.isParenthesizedExpression(expr)) return pure(expr.expression);
			if (ts.isConditionalExpression(expr)) return pure(expr.condition) && pure(expr.whenTrue) && pure(expr.whenFalse);
			if (ts.isPrefixUnaryExpression(expr)) return UNARY.has(expr.operator) && pure(expr.operand);
			if (ts.isBinaryExpression(expr)) return BINARY.has(expr.operatorToken.kind) && pure(expr.left) && pure(expr.right);
			// A numeric conversion or a function of Math.
			if (ts.isCallExpression(expr)) return !ts.isOptionalChain(expr) && (report.casts.has(expr) || report.operations.has(expr)) &&
				expr.arguments.every(pure);
			return parameter(expr) ? !!machineReadKind(compiler, expr) : constant(expr) && !!scalar(expr);
		}
		const fields = base ? base.fields.map(field => ({ ...field })) : [], order = base ? base.order.slice() : [];
		const keys = new Map(fields.map(({ key }, index) => [key, index])), body = ctor?.body.statements ?? [];
		const first = base && ctor && body[0], supers = base ? base.supers.slice() : [];
		const constructions = base ? base.constructions.slice() : [];
		let added = 0;
		if (first) {
			const call = ts.isExpressionStatement(first) && first.expression;
			if (!call || !ts.isCallExpression(call) || call.expression.kind !== K.SuperKeyword ||
				call.arguments.length !== base.kinds.length ||
				!call.arguments.every((arg, i) => accepts(base.kinds[i].kind ? base.kinds[i] : { kind: 13, type: base.kinds[i].type }, arg))) return;
			supers.unshift({ parameters: base.parameters, args: call.arguments });
		} else if (base && ctor) return;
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
			return constant(expr) && !scalar(expr) || freshOwner(compiler, expr, pure, item => constant(item) || pure(item)) ||
				parameter(expr) && copies(checker.getTypeAtLocation(expr), type) || constructs(expr);
		}
		// Another instance is created at the same point as by the constructor.
		// Only its own constructor can have effects, and it cannot see this one.
		function constructs(expr) {
			if (constructions.includes(expr)) return true;
			if (!ts.isNewExpression(expr) || !ts.isIdentifier(expr.expression)) return false;
			const decl = compiler.resolveSymbol(expr.expression)?.valueDeclaration;
			if (!decl || !ts.isClassDeclaration(decl) || !ts.isSourceFile(decl.parent) || !classes.records.get(decl)?.plain ||
				!(expr.arguments ?? []).every(arg => constant(arg) || pure(arg) || parameter(arg)) ||
				(classUses.get(decl) ?? []).some(use => ts.isAssignmentTarget(use))) return false;
			// A class that creates itself again would never end here.
			if (pending.has(decl)) return false;
			const inner = computes(expr.expression);
			if ((added += inner ? inner.size : 1) > 64) return false;
			constructions.push(expr, ...inner?.constructions ?? []);
			return true;
		}
		for (const property of classes.parameterPropertyList(record)) {
			if (!add(property.name, property.name)) return;
			order.push(fields.length - 1);
		}
		for (const member of record.members) {
			if (member.modifiers?.some(ts.isDecorator) || ts.isConstructorDeclaration(member) && member !== ctor) return;
			if (!ts.isPropertyDeclaration(member) || has(member, K.StaticKeyword)) continue;
			if (has(member, K.AccessorKeyword) || has(member, K.DeclareKeyword) || has(member, K.AbstractKeyword) ||
				member.initializer && !constant(member.initializer) && !freshOwner(compiler, member.initializer) && !constructs(member.initializer) ||
				!add(member.name, member.initializer)) return;
			if (member.initializer) order.push(fields.length - 1);
		}
		for (const statement of body) {
			if (statement === first) continue;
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
					!parameter(store.right) && !constant(store.right)) return;
				continue;
			}
			// The first value of a field that the body replaces has no reader.
			if (field.assigned || field.expression && !constant(field.expression) || !accepts(field, store.right)) return;
			if (field.expression) order.splice(order.indexOf(index), 1);
			field.assigned = true;
			field.expression = store.right;
			order.push(index);
		}
		if (!fields.length || fields.length > 64 || order.length !== fields.length) return;
		// Inside its own body a class has another binding than outside.
		if (constructions.some(({ expression }) => {
			const decl = compiler.resolveSymbol(expression).valueDeclaration;
			return (classUses.get(node) ?? []).some(use => ts.findAncestor(use, parent => parent === decl));
		})) return;
		return { fields, order, parameters, supers, constructions, size: (base?.size ?? 0) + added + fields.length, kinds: ctor ? ctor.parameters.map(p => {
			const type = checker.getTypeAtLocation(p.name);
			return { type, kind: kindOf(type, p.name) };
		}) : base?.kinds ?? [] };
	}
	/**
	 * A function captures the classes of the constructions that its planned
	 * `new` adds, and those of the functions that it calls. Without room for
	 * them the constructors run instead. The count includes every outer
	 * variable, also one that needs no capture in the end.
	 */
	let crowded;
	function findCrowded() {
		const units = new Map(), stack = [];
		function enter(node, visit) {
			const unit = { node, outer: new Set(), added: new Set(), calls: new Set(), sites: [] };
			units.set(node, unit);
			stack.push(unit);
			visit();
			stack.pop();
		}
		const note = (symbol, set) => {
			const decl = symbol.valueDeclaration;
			for (const unit of stack) if (!ts.findAncestor(decl, parent => parent === unit.node)) unit[set].add(symbol);
		};
		function visit(node) {
			if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
			if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
				const called = compiler.graph.functionDeclaration(node), symbol = !called && ts.isIdentifier(node) && compiler.resolveSymbol(node);
				const decl = symbol && symbol.valueDeclaration;
				if (called?.body) for (const unit of stack) unit.calls.add(called);
				else if (decl && !decl.getSourceFile().isDeclarationFile) note(symbol, 'outer');
			}
			if (ts.isNewExpression(node)) {
				const inner = computes(node.expression)?.constructions ?? [];
				for (const { expression } of inner) note(compiler.resolveSymbol(expression), 'added');
				if (inner.length) for (const unit of stack) unit.sites.push(node);
			}
			if (ts.isClassLike(node)) {
				// A constructor and its field initializers form one function.
				const own = member => ts.isConstructorDeclaration(member) || ts.isPropertyDeclaration(member) && !has(member, K.StaticKeyword);
				ts.forEachChild(node, child => { if (!own(child)) visit(child); });
				return enter(node, () => node.members.filter(own).forEach(member => ts.forEachChild(member, visit)));
			}
			if (ts.isFunctionLike(node) && node.body) return enter(node, () => ts.forEachChild(node, visit));
			ts.forEachChild(node, visit);
		}
		for (const file of compiler.graph.files) visit(file);
		crowded = new Set();
		for (const unit of units.values()) {
			const reached = new Set([unit]);
			for (const { calls } of reached) for (const call of calls) if (units.has(call)) reached.add(units.get(call));
			const outer = new Set(), added = new Set();
			for (const other of reached) {
				other.outer.forEach(symbol => outer.add(symbol));
				other.added.forEach(symbol => added.add(symbol));
			}
			// Keep room for the receiver and the class environment.
			const own = (ts.isClassLike(unit.node) ? unit.node.members.find(member => ts.isConstructorDeclaration(member) && member.body) : unit.node)?.parameters.length ?? 0;
			if (added.size && new Set([...outer, ...added]).size + own > 29)
				for (const { sites } of reached) sites.forEach(site => crowded.add(site));
		}
	}
	function computed(node, args) {
		const plan = computes(node.expression);
		if (plan?.constructions.length) {
			if (!crowded) findCrowded();
			if (crowded.has(node)) return;
		}
		if (!plan || args.length !== plan.parameters.length ||
			args.some((arg, i) => plan.kinds[i].kind && scalar(arg) !== plan.kinds[i].kind)) return;
		const fields = plan.fields.map(({ key, kind }) => [key, kind]);
		const inputs = Object.assign(plan.fields.map(field => field.expression), { args, parameters: plan.parameters, order: plan.order, supers: plan.supers,
			constructions: plan.constructions });
		if (fitsRecordBody(fields, 0)) return { fields, inputs };
	}

	return (node, projection = false, allowMissing = false, compute = false) => {
		const args = node.arguments ?? [];
		if (args.length > 31 || args.some(ts.isSpreadElement)) return;
		if (!projection && ts.isIdentifier(node.expression)) {
			const declaration = compiler.resolveSymbol(node.expression)?.valueDeclaration;
			if (declaration && runsConstructor(compiler, declaration)) return;
		}
		const plan = describe(node.expression);
		if (!plan && compute) return computed(node, args);
		if (!plan || plan.params.length < args.length || plan.required > args.length ||
			!projection && plan.fields.some(({ key }) => typeof key !== 'string')) return;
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
