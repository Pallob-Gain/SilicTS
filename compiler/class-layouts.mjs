// SilicTS ordered constructor plans for native scalar fields. Project license not selected.
import ts from 'typescript';
import { fitsRecordBody, machineReadKind } from './records.mjs';
import { constructorFieldKey, privateDataField } from './private-slots.mjs';
import { runsConstructor } from './crowded-records.mjs';
import { isConstantRead } from './module-literals.mjs';
import { memberKey } from './private-names.mjs';

const K = ts.SyntaxKind;
const has = (node, kind) => node.modifiers?.some(modifier => modifier.kind === kind);
// A nullable pointer still takes one traced slot. Numeric unions can
// require a width conversion and are not interchangeable with this case.
export function referenceField(type) {
	const parts = type.isUnion() ? type.types : [type];
	return parts.some(t => t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Object)) &&
		parts.every(t => t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Object | ts.TypeFlags.Null | ts.TypeFlags.Undefined));
}
export const literal = node => ts.isNumericLiteral(node) || ts.isStringLiteralLike(node) || node.kind === K.NullKeyword ||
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
// The arguments of new or super() become the parameters of the constructor.
function passArguments(fn, { parameters, args }) {
	const values = args.map(arg => fn.expression(arg)), scope = fn.scopes.at(-1);
	for (const [i, { symbol, declaration }] of parameters.entries())
		scope.set(symbol, { register: values[i] ?? (declaration.initializer ? undefined : fn.compiler.libraryLanguage.undefined(fn, declaration)), mutable: false });
}
function passDefaults(fn, parameters) {
	const { libraryLanguage } = fn.compiler, scope = fn.scopes.at(-1);
	for (const { symbol, kind, declaration } of parameters) {
		const { register } = scope.get(symbol), { initializer } = declaration;
		// An argument of a machine type is never undefined.
		if (!initializer || kind && register !== undefined) continue;
		scope.set(symbol, { mutable: false, register: register === undefined ? fn.expression(initializer) :
			libraryLanguage.defaultValue(fn, register, initializer, declaration) });
	}
}

/**
 * The evaluation order of the inputs of a construction. The arguments of the
 * call come first. An allocation in a field initializer can fail, so it must
 * not precede the effects of an argument. An input that the constructor
 * computes reads parameters, which hold the arguments during the iteration.
 */
export function* inputOrder(fn, inputs) {
	if (inputs.steps) {
		fn.scopes.push(new Map());
		try {
			passArguments(fn, inputs);
			for (const step of inputs.steps) {
				if (typeof step === 'number') yield step;
				else if (step.args) passArguments(fn, step);
				else if (step.effect) fn.expression(step.effect);
				else passDefaults(fn, step.defaults);
			}
		} finally { fn.scopes.pop(); }
		return;
	}
	const fresh = i => inputs[i] && !literal(inputs[i]) && !isConstantRead(fn.compiler, inputs[i]) && ts.isPropertyDeclaration(inputs[i].parent) && inputs[i].parent.initializer === inputs[i];
	const order = [...inputs.keys()];
	yield* order.filter(i => !fresh(i));
	yield* order.filter(fresh);
}
// How many nodes of the source all constructions of a class can copy.
const COPIES = 400;
const size = node => { let count = 1; ts.forEachChild(node, child => { count += size(child); }); return count; };

/** The value of one input. A field that the constructor leaves alone is undefined. */
export const inputValue = (fn, input, node) => input ? fn.expression(input) : fn.compiler.libraryLanguage.undefined(fn, node);
/** Evaluate the inputs of a construction once and return them in field order. */
export function inputValues(fn, inputs, node) {
	const values = new Array(inputs.length);
	for (const i of inputOrder(fn, inputs)) values[i] = inputValue(fn, inputs[i], node);
	return values;
}

/**
 * The expressions of a constructor that a planned `new` evaluates. They run
 * in the function of that `new`, which has to capture their variables.
 */
export function plannedCode(compiler, node) {
	const inputs = ts.isNewExpression(node) && compiler.machineFields?.inputs.get(node);
	return inputs && inputs.code || [];
}
/** The symbols of the classes that such an expression names. */
export function namedClasses(compiler, node, found = []) {
	if (ts.isTypeNode(node)) return found;
	const symbol = ts.isIdentifier(node) && compiler.resolveSymbol(node), decl = symbol && symbol.valueDeclaration;
	if (decl && ts.isClassDeclaration(decl) && !decl.getSourceFile().isDeclarationFile) found.push(symbol);
	ts.forEachChild(node, child => { namedClasses(compiler, child, found); });
	return found;
}

// The hidden slots that a construction uses. A private static member belongs to the class.
const slotMember = (record, slot) => record.members[Number(/\d+$/.exec(slot)[0])];
export const instanceSlots = record => [...record.slots.keys()].filter(slot => slot !== 'base' && !has(slotMember(record, slot), K.StaticKeyword));

/** Whether a worker can get a copy of an object of this class. The copy has ordinary properties. */
export const isCopied = (compiler, node) => !!compiler.callbackContracts?.carries(node);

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
			!ts.isSourceFile(node.parent) || isCopied(compiler, node)) return;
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
	 * Constructors which only set their fields. None of their expressions reads
	 * the object or creates a function, so all of them can run at the
	 * construction in the order of the constructor. A step is the index of a
	 * field, a call of super(), the defaults of the parameters or a value that
	 * no field keeps.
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
	// Every argument has the kind of its parameter. A missing one has a default or is undefined.
	const matches = (parameters, args, isKind) => args.length <= parameters.length && !args.some(ts.isSpreadElement) && parameters.every(({ kind, declaration }, i) =>
		i < args.length ? isKind(args[i], kind) : declaration.initializer || declaration.questionToken);
	const isParameter = expr => ts.isIdentifier(expr) && !!compiler.resolveSymbol(expr)?.declarations?.some(ts.isParameter);
	function computePlan(node) {
		if (!ts.isClassDeclaration(node) || !ts.isSourceFile(node.parent) || isCopied(compiler, node)) return;
		const record = classes.records.get(node), ctor = record?.constructor, isScript = !!(node.flags & ts.NodeFlags.JavaScriptFile);
		if (!record?.plain || instanceSlots(record).length || ctor && (!ctor.body || ctor.parameters.some(p => !ts.isIdentifier(p.name) ||
			p.dotDotDotToken || p.name.text === 'this' || isScript && (p.initializer || p.questionToken)))) return;
		for (let use of classUses.get(node) ?? []) if (ts.isAssignmentTarget(use)) return;
		const base = record.base && computes(record.base);
		if (record.base && !base) return;
		// Without a constructor of its own a class passes its arguments on.
		const parameters = ctor ? ctor.parameters.map(declaration => {
			const type = checker.getTypeAtLocation(declaration.name);
			return { symbol: compiler.resolveSymbol(declaration.name), declaration, kind: kindOf(type, declaration.name) };
		}) : base?.parameters ?? [];
		const fields = base ? base.fields.map(field => ({ ...field })) : [], keys = new Map(fields.map(({ key }, index) => [key, index]));
		const code = base ? base.code.slice() : [], named = new Set(base?.named), chain = new Set([node, ...base?.chain ?? []]);
		const steps = [], body = ctor?.body.statements ?? [], first = base && ctor && body[0];
		let added = 0, copied = base?.copied ?? 0;
		// The numbers of a script follow other rules. Its expressions are arithmetic on numbers of a machine type.
		function pure(expr) {
			if (ts.isParenthesizedExpression(expr)) return pure(expr.expression);
			if (ts.isConditionalExpression(expr)) return pure(expr.condition) && pure(expr.whenTrue) && pure(expr.whenFalse);
			if (ts.isPrefixUnaryExpression(expr)) return UNARY.has(expr.operator) && pure(expr.operand);
			if (ts.isBinaryExpression(expr)) return BINARY.has(expr.operatorToken.kind) && pure(expr.left) && pure(expr.right);
			// A numeric conversion or a function of Math.
			if (ts.isCallExpression(expr)) return !ts.isOptionalChain(expr) && (compiler.machine.report.casts.has(expr) || compiler.machine.report.operations.has(expr)) &&
				expr.arguments.every(pure);
			return isParameter(expr) ? !!machineReadKind(compiler, expr) : constant(expr) && !!scalar(expr);
		}
		const isPlain = (expr, kind) => kind !== 13 ? pure(expr) : constant(expr) && !scalar(expr) ||
			freshOwner(compiler, expr, pure, item => constant(item) || pure(item)) || isParameter(expr) && referenceField(checker.getTypeAtLocation(expr)) ||
			ts.isNewExpression(expr) && (expr.arguments ?? []).every(arg => constant(arg) || pure(arg) || isParameter(arg)) && moves(expr);
		// Whether something in the expression belongs to the constructor.
		const isBound = child => {
			if (ts.isTypeNode(child)) return false;
			if (child.kind === K.ThisKeyword || child.kind === K.SuperKeyword || ts.isMetaProperty(child) || ts.isFunctionLike(child) || ts.isClassLike(child)) return true;
			// Only code of the class can use a private member that keeps its brand.
			if (ts.isPrivateIdentifier(child) && !memberKey(child)) return true;
			if (ts.isIdentifier(child) && (child.text === 'arguments' || ts.isAssignmentTarget(child) && isParameter(child))) return true;
			return ts.isNewExpression(child) && !constructs(child) || !!ts.forEachChild(child, isBound);
		};
		function moves(expr) {
			if (isBound(expr)) return false;
			if (constant(expr) || isParameter(expr)) return true;
			code.push(expr);
			if (!pure(expr) && !ts.isNewExpression(expr)) copied += size(expr);
			for (const symbol of namedClasses(compiler, expr)) named.add(symbol.valueDeclaration);
			return true;
		}
		// Another instance is created at the same point as by the constructor.
		function constructs(expr) {
			const decl = ts.isIdentifier(expr.expression) ? compiler.resolveSymbol(expr.expression)?.valueDeclaration : undefined;
			if (!decl || decl.getSourceFile().isDeclarationFile) return !!decl;
			if (!ts.isClassDeclaration(decl) || !ts.isSourceFile(decl.parent) || !classes.records.get(decl)?.plain ||
				(classUses.get(decl) ?? []).some(use => ts.isAssignmentTarget(use))) return false;
			// A class that creates itself again would never end here.
			if (pending.has(decl)) return false;
			const inner = computes(expr.expression);
			if ((added += inner ? inner.size : 1) > 64) return false;
			code.push(...inner?.code ?? []);
			copied += inner?.copied ?? 0;
			for (const decl of inner?.named ?? []) named.add(decl);
			return true;
		}
		const accepts = (expr, kind) => (isScript ? isPlain(expr, kind || 13) : moves(expr)) && (!kind || kind === 13 || scalar(expr) === kind);
		if (ctor?.parameters.some(({ initializer }) => initializer)) {
			if (!parameters.every(({ kind, declaration }) => !declaration.initializer || accepts(declaration.initializer, kind))) return;
			steps.push({ defaults: parameters });
		}
		if (first) {
			const call = ts.isExpressionStatement(first) && first.expression;
			if (!call || !ts.isCallExpression(call) || call.expression.kind !== K.SuperKeyword || !matches(base.parameters, call.arguments, accepts)) return;
			steps.push({ parameters: base.parameters, args: call.arguments });
		} else if (base && ctor) return;
		if (base) steps.push(...base.steps);
		// Nothing reads the first value of a field that gets another one, but its effects remain.
		function replace(index, expression) {
			const field = fields[index], first = steps.indexOf(index);
			if (!accepts(expression, field.kind)) return false;
			if (first >= 0) {
				// An uninitialized field inherited from the base has an
				// undefined slot, but no expression to evaluate for effects.
				if (!field.expression || constant(field.expression) || isParameter(field.expression)) steps.splice(first, 1);
				else steps[first] = { effect: field.expression };
			}
			field.expression = expression;
			steps.push(index);
			return true;
		}
		const add = (name, expression, isLater = false) => {
			const key = constructorFieldKey(checker, name), type = checker.getTypeAtLocation(name);
			if (typeof key !== 'string' || !validKey(key)) return false;
			// A field without a machine type keeps the whole value.
			const kind = kindOf(type, name) || (!isScript || referenceField(type) ? 13 : 0), known = keys.get(key);
			// A field of the base class keeps its place.
			if (known !== undefined) return !isLater && !!expression && fields[known].kind === kind && replace(known, expression);
			keys.set(key, fields.length);
			fields.push({ key, kind, expression });
			if (!kind || expression && !accepts(expression, kind)) return false;
			if (expression && !isLater) steps.push(fields.length - 1);
			return true;
		};
		// Parameter properties are the first keys of the object, but get their values after the initializers.
		const properties = classes.parameterPropertyList(record);
		for (const property of properties) if (!add(property.name, property.name, true)) return;
		for (const member of record.members) {
			if (member.modifiers?.some(ts.isDecorator) || ts.isConstructorDeclaration(member) && member !== ctor) return;
			if (!ts.isPropertyDeclaration(member) || has(member, K.StaticKeyword)) continue;
			if (has(member, K.AccessorKeyword) || has(member, K.DeclareKeyword) || has(member, K.AbstractKeyword) || !add(member.name, member.initializer)) return;
		}
		// The parameters of a derived class get their values before super(), those of a base class after its initializers.
		if (!base && steps[0]?.defaults) steps.push(steps.shift());
		for (const property of properties) steps.push(keys.get(constructorFieldKey(checker, property.name)));
		for (const statement of body) {
			if (statement === first) continue;
			const store = ts.isExpressionStatement(statement) && statement.expression;
			if (!store || !ts.isBinaryExpression(store) || store.operatorToken.kind !== K.EqualsToken ||
				!ts.isPropertyAccessExpression(store.left) || store.left.expression.kind !== K.ThisKeyword) return;
			const index = keys.get(constructorFieldKey(checker, store.left.name));
			if (index === undefined) {
				// Type flow omits a field that nothing reads. A store to any
				// other name has an effect, for example through a setter.
				const declaration = checker.getSymbolAtLocation(store.left.name)?.valueDeclaration;
				if (!declaration || !ts.isPropertyDeclaration(declaration) || declaration.parent !== node ||
					has(declaration, K.AccessorKeyword) || !compiler.unusedClassMembers.has(declaration) || !accepts(store.right, 13)) return;
				if (!constant(store.right) && !isParameter(store.right)) steps.push({ effect: store.right });
			} else if (!replace(index, store.right)) return;
		}
		if (!fields.length || fields.length > 64) return;
		// Each construction gets a copy of these expressions.
		const constructions = (classUses.get(node) ?? []).filter(use => ts.isNewExpression(use.parent)).length;
		if (constructions > 1 && constructions * copied > COPIES) return;
		// Any other field is undefined. Only a managed slot can hold that.
		for (const [index, field] of fields.entries()) {
			if (steps.includes(index)) continue;
			if (isScript) return;
			field.kind = 13;
			steps.push(index);
		}
		// Inside its own body a class has another binding than outside.
		if ([...named].some(decl => !chain.has(decl) && (classUses.get(node) ?? []).some(use => ts.findAncestor(use, parent => parent === decl)))) return;
		return { fields, steps, parameters, code, copied, named, chain, size: (base?.size ?? 0) + added + fields.length };
	}
	/**
	 * A function captures the variables of the expressions that its planned
	 * `new` evaluates, and those of the functions that it calls. Without room for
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
		let set = 'outer';
		const note = symbol => {
			const decl = symbol.valueDeclaration;
			for (const unit of stack) if (!ts.findAncestor(decl, parent => parent === unit.node)) unit[set].add(symbol);
		};
		function visit(node) {
			if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
			if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
				const called = compiler.graph.functionDeclaration(node), symbol = !called && ts.isIdentifier(node) && compiler.resolveSymbol(node);
				const decl = symbol && symbol.valueDeclaration;
				if (called?.body) for (const unit of stack) unit.calls.add(called);
				// The parameters of a planned constructor are registers.
				else if (decl && !decl.getSourceFile().isDeclarationFile && !(set === 'added' && ts.isParameter(decl))) note(symbol);
			}
			if (ts.isNewExpression(node) && set === 'outer') {
				const code = computes(node.expression)?.code ?? [];
				if (code.length) for (const unit of stack) unit.sites.push(node);
				set = 'added';
				code.forEach(visit);
				set = 'outer';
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
		if (plan?.code.length) {
			if (!crowded) findCrowded();
			if (crowded.has(node)) return;
		}
		if (!plan || !matches(plan.parameters, args, (arg, kind) => !kind || scalar(arg) === kind)) return;
		const fields = plan.fields.map(({ key, kind }) => [key, kind]), { parameters, steps, code } = plan;
		const inputs = Object.assign(plan.fields.map(field => field.expression), { args, parameters, steps, code });
		if (fitsRecordBody(fields, 0)) return { fields, inputs };
	}

	const planned = (node, projection, allowMissing) => {
		const args = node.arguments ?? [], plan = describe(node.expression);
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
	return (node, projection = false, allowMissing = false, compute = false) => {
		const args = node.arguments ?? [];
		if (args.length > 31 || args.some(ts.isSpreadElement)) return;
		if (!projection && ts.isIdentifier(node.expression)) {
			const declaration = compiler.resolveSymbol(node.expression)?.valueDeclaration;
			if (declaration && runsConstructor(compiler, declaration)) return;
		}
		return planned(node, projection, allowMissing) ?? (compute ? computed(node, args) : undefined);
	};
}
