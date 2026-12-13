// SilicTS exact-instance method analysis. Project license not selected.
import ts from 'typescript';
import { assignedReceiver, receiverChoice, receiverOrigins, MAX_RECEIVER_TABLES } from './class-choices.mjs';

const has = (node, kind) => node.modifiers?.some(m => m.kind === kind);
const decorated = node => ts.canHaveDecorators(node) && ts.getDecorators(node)?.length;
// Check closedInputs.written before following either kind of lexical binding.
// A let never assigned after its initializer has the same stable receiver.
const lexical = node => ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) &&
	!!(node.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let));

// A constructor can substitute an unrelated object, including when called by
// super(). Returns inside nested functions do not affect its result.
function substitutesObject(node) {
	if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
	return ts.isReturnStatement(node) && !!node.expression || ts.forEachChild(node, substitutesObject);
}

// A receiver annotation does not identify an implementation. Track the
// actual arguments only for private module helpers whose every reference is
// a direct call. Callback use (including object shorthand) opens the set.
function closedInputs(compiler) {
	const callers = new Map(), written = new Set(), stores = new Map();
	for (const fn of compiler.graph.functions) {
		if (fn.name && ts.isSourceFile(fn.parent) && !fn.modifiers?.length && !fn.asteriskToken &&
			fn.parameters.length && fn.parameters.every(p => ts.isIdentifier(p.name) && p.name.text !== 'this' &&
				!p.initializer && !p.questionToken && !p.dotDotDotToken) &&
			compiler.resolveSymbol(fn.name)?.declarations?.length === 1) callers.set(fn, []);
	}
	function visit(node) {
		if (ts.isIdentifier(node)) {
			const decl = compiler.resolveSymbol(node)?.valueDeclaration;
			if (decl && decl.name !== node) {
				const calls = callers.get(decl);
				if (calls) {
					const call = node.parent;
					if (!ts.isCallExpression(call) || call.expression !== node || ts.isOptionalChain(call) ||
						call.arguments.length !== decl.parameters.length || call.arguments.some(ts.isSpreadElement))
						callers.delete(decl);
					else calls.push(call);
				}
				if (ts.isParameter(decl) || ts.isVariableDeclaration(decl) || ts.isClassDeclaration(decl)) {
					let target = node;
					while (wrapper(target.parent)) target = target.parent;
					if (ts.isAssignmentTarget(target)) {
						written.add(decl);
						if (ts.isVariableDeclaration(decl)) {
							if (!stores.has(decl)) stores.set(decl, []);
							stores.get(decl).push(target);
						}
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	}
	for (const file of compiler.graph.files) visit(file);
	return { callers, written, stores };
}

const wrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
	ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);

// Strict checking seals declared methods. It does not make a Base annotation
// an exact class, or a callable data field immutable. Derive the actual target
// from construction, never from an asserted type or a method signature.
export function directMethodSites(compiler, records, numberProducer) {
	const sites = new Map(), layouts = new Map(), origins = new Map();
	if (!records.size) return sites;
	const inputs = closedInputs(compiler);
	// Keep a bounded set of concrete layouts alongside the unconditional
	// member intersection. Never approximate an open or oversized set by
	// dropping alternatives: an omitted subclass might override the method.
	const choices = new Map();
	function common(left, right) {
		if (!left || !right) return;
		if (left === right) return left;
		const shared = new Map([...left].filter(([key, member]) => right.get(key) === member));
		const a = choices.get(left), b = choices.get(right);
		if (a && b) {
			const both = new Set([...a, ...b]);
			if (both.size <= MAX_RECEIVER_TABLES) choices.set(shared, [...both]);
		}
		return shared;
	}

	function declaration(id) {
		if (!ts.isIdentifier(id)) return;
		const symbol = compiler.resolveSymbol(id);
		if (symbol?.declarations?.length === 1) return symbol.valueDeclaration;
	}
	function layout(node) {
		if (!node || !records.has(node) || inputs.written.has(node)) return;
		if (layouts.has(node)) return layouts.get(node);
		layouts.set(node, undefined);
		const record = records.get(node);
		if (!record.plain || !ts.isClassDeclaration(node) || !ts.isSourceFile(node.parent)) return;
		const base = record.base && layout(declaration(record.base));
		if (record.base && !base) return;
		const members = new Map(base?.members), blocked = new Set(base?.blocked);
		const own = new Set();
		for (const member of node.members) {
			// Inspect the original declaration, including members pruned by type flow.
			if (decorated(member)) return;
			if (ts.isConstructorDeclaration(member)) {
				if (!member.body || substitutesObject(member.body)) return;
				for (const param of member.parameters) {
					if (!ts.isParameterPropertyDeclaration(param, member)) continue;
					if (!ts.isIdentifier(param.name)) return;
					blocked.add(param.name.text);
				}
				continue;
			}
			if (ts.isSemicolonClassElement(member) || ts.isClassStaticBlockDeclaration(member) ||
				has(member, ts.SyntaxKind.StaticKeyword)) continue;
			if (!member.name || ts.isComputedPropertyName(member.name)) return;
			if (ts.isPrivateIdentifier(member.name)) continue;
			const key = member.name.text;
			if (!key || key === '__proto__' || key === 'constructor') return;
			if (ts.isMethodDeclaration(member) && member.body && !own.has(key)) {
				members.set(key, { method: member });
			} else if ((ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) && member.body) {
				// The first own accessor shadows the whole inherited descriptor.
				// Only the complementary half on this same prototype is retained.
				const prior = own.has(key) ? members.get(key) : undefined;
				const slot = ts.isGetAccessorDeclaration(member) ? 'get' : 'set';
				if (prior?.method || prior?.[slot]) blocked.add(key);
				else members.set(key, { ...prior, [slot]: member });
			} else blocked.add(key);
			own.add(key);
		}
		// Own fields (including ones installed by a base constructor) take
		// precedence over every prototype method or accessor.
		for (const key of blocked) members.delete(key);
		const result = { members, blocked, base };
		choices.set(members, [result]);
		layouts.set(node, result);
		return result;
	}

	// Keep construction evidence distinct from instance evidence: C.read
	// is static, while (new C()).read may be inherited. Mark a site unknown
	// before descent so a recursive call edge cannot prove itself.
	const constructors = new Map();
	function origin(value, constructor = false, depth = 0) {
		if (depth > 64) return;
		const cache = constructor ? constructors : origins;
		if (cache.has(value)) return cache.get(value);
		cache.set(value, undefined);
		const trace = expr => origin(expr, constructor, depth + 1);
		let members;
		if (!constructor && ts.isNewExpression(value)) {
			members = origin(value.expression, true, depth + 1);
		} else if (ts.isIdentifier(value)) {
			const binding = declaration(value);
			if (!binding || inputs.written.has(binding)) return;
			if (constructor && ts.isClassDeclaration(binding)) members = layout(binding)?.members;
			else if (lexical(binding) && ts.isIdentifier(binding.name) && binding.initializer)
				members = trace(binding.initializer);
			else if (ts.isParameter(binding)) {
				const calls = inputs.callers.get(binding.parent);
				if (!calls?.length) return;
				const index = binding.parent.parameters.indexOf(binding);
				members = trace(calls[0].arguments[index]);
				for (let i = 1; members && (members.size || choices.has(members)) && i < calls.length; i++)
					members = common(members, trace(calls[i].arguments[index]));
			}
		} else if (wrapper(value)) members = trace(value.expression);
		else if (ts.isConditionalExpression(value)) members = common(trace(value.whenTrue), trace(value.whenFalse));
		cache.set(value, members);
		return members;
	}

	// Reuse an existing branch. No extra type test is emitted and an
	// annotation alone (including a narrowed Base) is never an exact target.
	function guarded(receiver, name, members) {
		const binding = declaration(receiver);
		if (!binding || inputs.written.has(binding) ||
			!(ts.isParameter(binding) || lexical(binding))) return;
		let variants = choices.get(members);
		for (let child = receiver, parent = child.parent; parent; child = parent, parent = parent.parent) {
			if (ts.isFunctionLike(parent) || ts.isClassLike(parent)) break;
			if (!ts.isIfStatement(parent) && !ts.isConditionalExpression(parent)) continue;
			const test = parent.expression ?? parent.condition;
			if (test === child || !ts.isBinaryExpression(test)) continue;
			const yes = (parent.thenStatement ?? parent.whenTrue) === child;
			const left = declaration(test.left), op = test.operatorToken.kind;
			if (op === (yes ? ts.SyntaxKind.EqualsEqualsEqualsToken : ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
				// The other operand must itself have a proven object origin.
				const peer = left === binding ? test.right : declaration(test.right) === binding ? test.left : undefined;
				const slot = peer && origin(peer)?.get(name);
				if (slot) return slot;
			} else if (variants && op === ts.SyntaxKind.InstanceOfKeyword && left === binding) {
				const target = layout(declaration(test.right));
				if (!target) continue;
				variants = variants.filter(variant => {
					for (let current = variant; current; current = current.base) if (current === target) return yes;
					return !yes;
				});
				const slot = variants[0]?.members.get(name);
				if (slot && variants.every(v => v.members.get(name) === slot)) return slot;
			}
		}
	}

	// A private helper has a closed set of actual argument expressions.
	// One tiny hidden selector can serve every virtual use of the same
	// parameter. Its identity comes from concrete producers at the caller,
	// independent of the parameter type or a narrowing inside the helper.
	const parameters = new Map(), encodings = new Map();
	function parameterChoice(access, key) {
		let selector = declaration(access.expression);
		// An unwritten alias in this activation preserves the original selector.
		// A second activation cannot use the caller's local tag.
		const owner = ts.findAncestor(access, ts.isFunctionLike);
		for (let depth = 0; depth < 32 && selector && ts.isVariableDeclaration(selector); depth++) {
			if (!lexical(selector) ||
				!selector.initializer || !ts.isIdentifier(selector.name) || inputs.written.has(selector) ||
				selector.end > access.pos || ts.findAncestor(selector, ts.isFunctionLike) !== owner) return;
			selector = declaration(selector.initializer);
		}
		if (!selector || !ts.isParameter(selector) || inputs.written.has(selector)) return;
		const fn = selector.parent, calls = inputs.callers.get(fn);
		if (!calls?.length || fn.parameters.length >= 32 || owner !== fn) return;
		if (!parameters.has(selector)) {
			parameters.set(selector, undefined);
			// Number actual layouts once per parameter. Calls may provide
			// different subsets, repeat a layout or reverse their arm order.
			// Each source branch stores the final ordinal directly, so there
			// is no second lookup or condition evaluation at the call site.
			const index = fn.parameters.indexOf(selector), tag = new Map(), table = [];
			const ordinal = members => {
				const found = table.indexOf(members);
				return found < 0 ? table.push(members) - 1 : found;
			};
			for (const call of calls) {
				const arg = call.arguments[index], members = origin(arg);
				if (!members) return;
				const source = choices.get(members)?.length > 1 && receiverOrigins(call, arg, choiceFacts);
				tag.set(call, source
					? { selector: source.selector, indices: source.arms.map(ordinal) }
					: ordinal(members));
				if (table.length > MAX_RECEIVER_TABLES) return;
			}
			if (table.length < 2) return;
			// Two alternatives use a single JUMP_FALSE, where true is arm 0.
			const encode = n => table.length === 2 ? n === 0 : n;
			for (const [call, source] of tag) {
				if (typeof source === 'number') {
					tag.set(call, encode(source));
					continue;
				}
				const values = source.indices.map(encode), key = values.join(',');
				const maps = encodings.get(source.selector) ?? new Map();
				if (!maps.has(key)) {
					// Bound hidden registers for a receiver reused by many
					// helpers with incompatible numbering.
					if (maps.size >= 4) return;
					maps.set(key, { selector: source.selector, values });
					encodings.set(source.selector, maps);
				}
				tag.set(call, maps.get(key));
			}
			parameters.set(selector, { table, tag });
		}
		const plan = parameters.get(selector);
		if (!plan) return;
		const arms = plan.table.map(members => members.get(key));
		if (arms.every(Boolean) && new Set(arms).size > 1)
			return { selector, arms, key, tag: plan.tag };
	}

	// A lexical super call starts on the home class's base prototype even
	// when a further subclass overrides the same method. Never substitute
	// the derived receiver's lookup or treat static super as an instance.
	function superMethods(value) {
		let owner = value.parent;
		while (owner && !ts.isFunctionLike(owner) && !ts.isClassLike(owner)) owner = owner.parent;
		if (!owner || has(owner, ts.SyntaxKind.StaticKeyword) ||
			!(ts.isMethodDeclaration(owner) || ts.isGetAccessorDeclaration(owner) || ts.isSetAccessorDeclaration(owner))) return;
		const record = records.get(owner.parent);
		if (!record?.base || !layout(record.node)) return;
		return layout(declaration(record.base))?.members;
	}

	// A type-erased view can hide a method behind a data field. Independently
	// exclude keys written via such views until the heap has sealed layouts.
	// Numeric indices on arrays cannot overwrite ordinary member names.
	const written = new Set(), branches = new Map();
	const choiceFacts = { origin, declaration, written: inputs.written, lexical };
	const assignments = new Map();
	function assignedChoice(access, key) {
		const selector = declaration(access.expression);
		if (!selector || !inputs.stores.has(selector) || selector.end > access.pos) return;
		if (!assignments.has(selector)) assignments.set(selector,
			assignedReceiver(selector, inputs.stores.get(selector), compiler, origin));
		const plan = assignments.get(selector);
		if (!plan || ts.findAncestor(access, ts.isFunctionLike) !== plan.owner) return;
		const arms = plan.variants.map(members => members.get(key));
		if (!arms.every(Boolean)) return;
		// Different constructors can inherit one implementation. Keep
		// evaluating the actual mutable receiver but avoid a selector entirely.
		if (arms.every(slot => slot === arms[0])) return { common: arms[0] };
		// Validate every store first. Larger sets can still share a single
		// inherited body, but never generate a partial or unbounded selector.
		if (arms.length > MAX_RECEIVER_TABLES) return;
		return { choice: { selector, arms, key, stores: plan.stores } };
	}
	let arbitraryKeys = false, numericKeys = false;
	function writeKey(key) {
		// A selector's declared literal type can disagree with its value
		// after a write through an asserted view. Require a real producer.
		if (ts.isStringLiteralLike(key)) written.add(key.text);
		else if (numberProducer(key)) numericKeys = true;
		else arbitraryKeys = true;
	}
	function visit(node) {
		if (arbitraryKeys) return;
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			let target = node;
			while (wrapper(target.parent)) target = target.parent;
			const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
			const name = ts.isPropertyAccessExpression(node) && ts.isIdentifier(key) ||
				ts.isElementAccessExpression(node) && ts.isStringLiteralLike(key) ? key.text : undefined;
			const base = node.expression.kind === ts.SyntaxKind.SuperKeyword;
			const members = name && !ts.isOptionalChain(node) && (base ? superMethods(node.expression) : origin(node.expression));
			const assigned = !members && name && !base && !ts.isOptionalChain(node) && assignedChoice(node, name);
			const member = name && !ts.isOptionalChain(node) &&
				(members?.get(name) ?? assigned?.common ?? (!base && guarded(node.expression, name, members)));
			// A proven setter call cannot install an own field. All writes
			// through unknown views still invalidate the key for everyone.
			const assigning = ts.isAssignmentTarget(target);
			const call = node.parent;
			const choice = !member && name && !base && !ts.isOptionalChain(node) && !ts.isDeleteExpression(target.parent) &&
				(members ? receiverChoice(node, node.expression, name, choiceFacts) ?? parameterChoice(node, name)
					: assigned?.choice);
			const accessors = choice && choice.arms.every(s => s.get && (!assigning || s.set));
			if (accessors || choice && ts.isCallExpression(call) && call.expression === node &&
				!ts.isOptionalChain(call) && !call.arguments.some(ts.isSpreadElement) &&
				choice.arms.every(s => s.method?.parameters.length === call.arguments.length))
				branches.set(node, choice);
			if (ts.isDeleteExpression(target.parent) || assigning && !member?.set && !accessors) {
				if (ts.isPropertyAccessExpression(node)) written.add(node.name.text);
				else writeKey(node.argumentExpression);
			}
			if (member?.method) {
				if (ts.isCallExpression(call) && call.expression === node && !ts.isOptionalChain(call)) sites.set(node, member);
			} else if (member && (!base || member.get && (!assigning || member.set))) {
				// A missing half of a super descriptor must fall back to
				// the base prototype rather than ordinary receiver lookup.
				sites.set(node, member);
			}
			// Even an apparently fresh spread may copy keys absent from its
			// structural type. Include aliases of the builtin itself.
			const kind = compiler.builtins.intrinsics.get(compiler.resolveSymbol(key))?.kind;
			if (kind === 'object-assign' || kind === 'prototype-mutation') arbitraryKeys = true;
		}
		ts.forEachChild(node, visit);
	}
	for (const file of compiler.graph.files) visit(file);
	if (arbitraryKeys || written.has('prototype') || written.has('__proto__')) return new Map();
	for (const [access, slot] of sites) {
		const name = (slot.method ?? slot.get ?? slot.set).name.text;
		if (written.has(name) || numericKeys && String(Number(name)) === name) sites.delete(access);
	}
	for (const [access, { key }] of branches) {
		if (written.has(key) || numericKeys && String(Number(key)) === key) branches.delete(access);
	}
	compiler.methodChoices = branches;

	// Resolve a pure forwarding adapter separately at each caller. When a
	// private helper receives distinct interface implementations at different
	// sites, its common member set is empty. Each individual caller may still
	// have *one* concrete target. Do not clone the body or add type tests.
	const forwarders = new Map();
	for (const [fn, calls] of inputs.callers) {
		if (!calls.length || !fn.body || fn.typeParameters?.length || fn.body.statements.length !== 1) continue;
		const [ret] = fn.body.statements;
		if (!ts.isReturnStatement(ret) || !ret.expression || !ts.isCallExpression(ret.expression)) continue;
		const call = ret.expression, access = call.expression;
		if (ts.isOptionalChain(call) || !ts.isPropertyAccessExpression(access) || ts.isOptionalChain(access) ||
			!ts.isIdentifier(access.name) || call.typeArguments?.length || sites.has(access) ||
			written.has(access.name.text) || call.arguments.length + 1 !== fn.parameters.length ||
			declaration(access.expression) !== fn.parameters[0] ||
			!call.arguments.every((arg, i) => declaration(arg) === fn.parameters[i + 1])) continue;
		// Suppressing the intermediate call cannot suppress a primitive
		// conversion or a distinct return contract.
		const checker = compiler.checker;
		const returns = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn));
		if (returns !== checker.getTypeAtLocation(call)) continue;
		const plans = [];
		for (const site of calls) {
			const slot = origin(site.arguments[0])?.get(access.name.text);
			const method = slot?.method;
			const choice = !method && receiverChoice(site, site.arguments[0], access.name.text, choiceFacts);
			const methods = choice ? choice.arms.map(s => s.method) : [method];
			if (methods.some(m => !m || m.typeParameters?.length || m.parameters.length !== call.arguments.length ||
				m.parameters.some((p, i) => p.initializer || p.questionToken || p.dotDotDotToken ||
					!ts.isIdentifier(p.name) || checker.getTypeAtLocation(p.name) !== checker.getTypeAtLocation(fn.parameters[i + 1].name)))) break;
			plans.push({ site, method, choice, methods });
		}
		if (plans.length !== calls.length || new Set(plans.flatMap(p => p.methods)).size > MAX_RECEIVER_TABLES) continue;
		for (const { site, method, choice } of plans) forwarders.set(site, { method, choice, call, fn });
	}
	compiler.methodForwarders = forwarders;
	return sites;
}
