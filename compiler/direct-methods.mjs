// SilicTS exact-instance method analysis. Project license not selected.
import ts from 'typescript';
import { compiledNode } from './reachability.mjs';
import { closedCalls } from './closed-calls.mjs';
import { namedClass } from './class-families.mjs';
import { assignedReceiver, receiverChoice, MAX_RECEIVER_TABLES } from './class-choices.mjs';
import { parameterChoices, reserveClassDispatch } from './receiver-tables.mjs';
import { classTags } from './class-tags.mjs';
import { classSets } from './class-sets.mjs';
import { ownMethods } from './own-methods.mjs';
import { memberKey } from './private-names.mjs';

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

function closedInputs(compiler) {
	const written = new Set(), stores = new Map();
	const callers = closedCalls(compiler.graph, node => compiler.resolveSymbol(node), (node, decl) => {
		if (!ts.isParameter(decl) && !ts.isVariableDeclaration(decl) && !ts.isClassDeclaration(decl)) return;
		let target = node;
		while (wrapper(target.parent)) target = target.parent;
		if (!ts.isAssignmentTarget(target)) return;
		written.add(decl);
		if (ts.isVariableDeclaration(decl)) {
			if (!stores.has(decl)) stores.set(decl, []);
			stores.get(decl).push(target);
		}
	}, node => compiledNode(compiler, node));
	return { callers, written, stores };
}

const wrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
	ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);

// Prove all normal exits of a small private factory. The call and all
// effects stay in place. An exceptional path never supplies a receiver.
// A possible fallthrough, bare return or finally block opens the set.
export function factoryExits(body) {
	const values = [];
	let remaining = 64;
	function statements(list, current) {
		for (const statement of list) {
			const fallsThrough = walk(statement, current);
			if (!fallsThrough) return fallsThrough;
		}
		return true;
	}
	function walk(node, current) {
		if (--remaining < 0) return;
		if (ts.isBlock(node)) return statements(node.statements, current);
		if (ts.isSwitchStatement(node)) {
			// Every clause is a possible entry. Only the last clause can
			// fall off the end, but any local break can leave the switch.
			const context = { exits: false, outer: current };
			let hasDefault = false, fallsThrough = true;
			for (const clause of node.caseBlock.clauses) {
				if (--remaining < 0) return;
				hasDefault ||= ts.isDefaultClause(clause);
				fallsThrough = statements(clause.statements, context);
				if (fallsThrough === undefined) return;
			}
			return !hasDefault || context.exits || fallsThrough;
		}
		if (ts.isLabeledStatement(node)) {
			const context = { exits: false, label: node.label.text, outer: current };
			const fallsThrough = walk(node.statement, context);
			return fallsThrough === false ? context.exits : fallsThrough;
		}
		if (ts.isBreakStatement(node)) {
			let target = current;
			while (target && target.label !== node.label?.text) target = target.outer;
			if (!target) return;
			target.exits = true;
			return false;
		}
		if (ts.isReturnStatement(node)) {
			if (!node.expression) return;
			let value = node.expression;
			while (wrapper(value)) value = value.expression;
			values.push(value);
			return false;
		}
		if (ts.isThrowStatement(node)) return false;
		if (ts.isIfStatement(node)) {
			const yes = walk(node.thenStatement, current), no = node.elseStatement ? walk(node.elseStatement, current) : true;
			if (yes !== undefined && no !== undefined) return yes || no;
		}
		if (ts.isVariableStatement(node) || ts.isExpressionStatement(node) || ts.isEmptyStatement(node)) return true;
	}
	if (walk(body) === false && values.length) return values;
}

const slotKey = slot => { const { name } = slot.method ?? slot.get ?? slot.set; return memberKey(name) ?? name.text; };

// The receiver proof differs by package format. Both formats must
// nevertheless observe the same shadowing and accessor semantics.
export function declaredClassMembers(node, base) {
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
		// An abstract member declares a type. The object never has it.
		if (has(member, ts.SyntaxKind.AbstractKeyword)) continue;
		if (!member.name || ts.isComputedPropertyName(member.name)) return;
		const key = memberKey(member.name) ?? (ts.isPrivateIdentifier(member.name) ? undefined : member.name.text);
		// A private name with a brand shadows nothing.
		if (key === undefined) continue;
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
	return { members, blocked, base };
}

// Strict checking seals declared methods. It does not make a Base annotation
// an exact class, or a callable data field immutable. Derive the actual target
// from construction, never from an asserted type or a method signature.
export function directMethodSites(compiler, records, numericKeyProducer, retained, families) {
	const sites = new Map(), layouts = new Map();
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
	// A synchronous identity helper returns an argument snapshot, even if
	// subsequent arguments mutate the original local. Keep the call and all
	// effects. Only its class provenance and branch selector pass through.
	// A factory's own expression may prove a common target, never a selector
	// belonging to a different activation.
	const exits = new Map();
	const suspends = fn => !!fn && !!has(fn, ts.SyntaxKind.AsyncKeyword);
	function returned(call, awaiting = false) {
		if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return;
		const fn = declaration(call.expression);
		// The call of an async function is a Promise, only its await a result.
		if (!inputs.callers.has(fn) || fn.typeParameters || !fn.body || suspends(fn) !== awaiting) return;
		if (!exits.has(fn)) exits.set(fn, factoryExits(fn.body));
		const values = exits.get(fn);
		if (!values) return;
		const sources = values.map(value => {
			const param = declaration(value);
			if (param && ts.isParameter(param) && param.parent === fn && !inputs.written.has(param))
				return call.arguments[fn.parameters.indexOf(param)];
			return value;
		});
		if (sources.every(source => source === sources[0]) && call.arguments.includes(sources[0]))
			return { argument: sources[0] };
		return { sources };
	}
	function layout(node) {
		if (!node || !records.has(node) || inputs.written.has(node)) return;
		if (layouts.has(node)) return layouts.get(node);
		layouts.set(node, undefined);
		const record = records.get(node);
		if (!record.plain || !ts.isClassDeclaration(node) || !ts.isSourceFile(node.parent)) return;
		const base = record.base && layout(namedClass(compiler, record.base));
		if (record.base && !base) return;
		const result = declaredClassMembers(node, base);
		if (!result) return;
		const { members } = result;
		choices.set(members, [result]);
		layouts.set(node, result);
		return result;
	}

	// Keep construction evidence distinct from instance evidence: C.read
	// is static, while (new C()).read may be inherited. Mark a site unknown
	// before descent so a recursive call edge cannot prove itself.
	const newFacts = () => ({ origins: new Map(), constructors: new Map(), delivered: new Map(), assignments: new Map() });
	const held = classSets(compiler, layout, declaration, common, families);
	// A trace back to the constructions also proves that the value exists.
	// The container flow finds the classes in any other place, but it leaves
	// out null. `isTraced` keeps such facts out of a proof.
	let facts = newFacts(), isTraced = false;
	const strictFacts = newFacts();
	function isObject(value) {
		const previous = facts;
		facts = strictFacts;
		isTraced = true;
		try { return !!origin(value); } finally {
			facts = previous;
			isTraced = false;
		}
	}
	// What an await delivers. A Promise can wait in a stable local, and an
	// async function passes on what its own returns deliver. A value that is
	// no Promise stands for itself.
	function awaited(value, depth) {
		if (depth > 64) return;
		while (wrapper(value)) value = value.expression;
		const { delivered } = facts;
		if (delivered.has(value)) return delivered.get(value);
		delivered.set(value, undefined);
		const trace = expr => awaited(expr, depth + 1);
		const all = values => {
			let members = trace(values[0]);
			for (let i = 1; members && i < values.length; i++) members = common(members, trace(values[i]));
			return members;
		};
		const binding = declaration(value), result = returned(value, true);
		let members;
		if (result) members = all(result.argument ? [result.argument] : result.sources);
		else if (ts.isConditionalExpression(value)) members = all([value.whenTrue, value.whenFalse]);
		else if (binding && lexical(binding) && ts.isIdentifier(binding.name) && binding.initializer &&
			!inputs.written.has(binding)) members = trace(binding.initializer);
		else members = origin(value, false, depth + 1);
		delivered.set(value, members);
		return members;
	}
	function origin(value, constructor = false, depth = 0) {
		if (depth > 64) return;
		const cache = constructor ? facts.constructors : facts.origins;
		if (cache.has(value)) return cache.get(value);
		cache.set(value, undefined);
		const members = traced(value, constructor, depth) ??
			(constructor || isTraced ? undefined : held(value));
		cache.set(value, members);
		return members;
	}
	function traced(value, constructor, depth) {
		const { origins } = facts;
		const trace = expr => origin(expr, constructor, depth + 1);
		let members;
		const elements = !constructor && retained?.get(value);
		if (elements) {
			// The checked load can return any stored sibling. Merge actual
			// constructor layouts once for all indexes and iteration bindings.
			if (!origins.has(elements)) {
				let group = trace(elements[0]);
				for (let i = 1; group && i < elements.length; i++) group = common(group, trace(elements[i]));
				origins.set(elements, group);
			}
			members = origins.get(elements);
		} else if (!constructor && ts.isNewExpression(value)) {
			members = origin(value.expression, true, depth + 1);
		} else if (ts.isIdentifier(value)) {
			const binding = declaration(value);
			if (!binding) return;
			if (inputs.written.has(binding)) {
				// A local with a complete set of direct stores can supply the
				// union of actual receiver classes, never a constructor identity.
				if (!constructor) members = assignedPlan(value, value, depth)?.members;
			} else if (constructor && ts.isClassDeclaration(binding)) members = layout(binding)?.members;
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
		} else if (ts.isCallExpression(value)) {
			const result = returned(value);
			if (result?.argument) members = trace(result.argument);
			else if (result) {
				members = trace(result.sources[0]);
				for (let i = 1; members && i < result.sources.length; i++)
					members = common(members, trace(result.sources[i]));
			}
		} else if (wrapper(value)) members = trace(value.expression);
		else if (ts.isAwaitExpression(value)) members = constructor ? undefined : awaited(value.expression, depth + 1);
		else if (ts.isConditionalExpression(value)) members = common(trace(value.whenTrue), trace(value.whenFalse));
		return members;
	}

	const guardIndex = new WeakMap();
	function precedingGuard(block, statement) {
		if (!guardIndex.has(block)) {
			const before = new Map();
			let prior;
			function exits(node) {
				if (node && ts.isBlock(node)) node = node.statements.at(-1);
				return !!node && (ts.isReturnStatement(node) || ts.isThrowStatement(node));
			}
			for (const item of block.statements) {
				if (prior) before.set(item, prior);
				if (!ts.isIfStatement(item)) continue;
				const yes = exits(item.thenStatement), no = exits(item.elseStatement);
				if (yes !== no) prior = { test: item.expression, yes: no, prior };
			}
			guardIndex.set(block, before);
		}
		return guardIndex.get(block).get(statement);
	}

	// Reuse an existing branch. No extra type test is emitted and an
	// annotation alone (including a narrowed Base) is never an exact target.
	function guarded(receiver, name, members) {
		const binding = declaration(receiver);
		if (!binding || inputs.written.has(binding) ||
			!(ts.isParameter(binding) || lexical(binding))) return;
		let variants = choices.get(members);
		function narrow(test, yes) {
			while (wrapper(test) || ts.isPrefixUnaryExpression(test) && test.operator === ts.SyntaxKind.ExclamationToken) {
				if (ts.isPrefixUnaryExpression(test)) { yes = !yes; test = test.operand; }
				else test = test.expression;
			}
			if (!ts.isBinaryExpression(test)) return;
			const left = declaration(test.left), op = test.operatorToken.kind;
			if (op === (yes ? ts.SyntaxKind.EqualsEqualsEqualsToken : ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
				// The other operand must itself have a proven object origin.
				const peer = left === binding ? test.right : declaration(test.right) === binding ? test.left : undefined;
				const slot = peer && origin(peer)?.get(name);
				if (slot) return slot;
			} else if (variants && op === ts.SyntaxKind.InstanceOfKeyword && left === binding) {
				const target = layout(declaration(test.right));
				if (!target) return;
				variants = variants.filter(variant => {
					for (let current = variant; current; current = current.base) if (current === target) return yes;
					return !yes;
				});
				const slot = variants[0]?.members.get(name);
				if (slot && variants.every(v => v.members.get(name) === slot)) return slot;
			}
		}
		for (let child = receiver, parent = child.parent; parent; child = parent, parent = parent.parent) {
			if (ts.isFunctionLike(parent) || ts.isClassLike(parent)) break;
			if (ts.isBlock(parent)) {
				// A guard that returned or threw cannot reach this sibling.
				// Only use tests from the same block and activation.
				for (let guard = precedingGuard(parent, child), limit = 32; guard && limit--; guard = guard.prior) {
					const slot = narrow(guard.test, guard.yes);
					if (slot) return slot;
				}
			} else if (ts.isIfStatement(parent) || ts.isConditionalExpression(parent)) {
				const test = parent.expression ?? parent.condition;
				if (child === test) continue;
				const slot = narrow(test, (parent.thenStatement ?? parent.whenTrue) === child);
				if (slot) return slot;
			} else if (ts.isBinaryExpression(parent) && parent.right === child) {
				const op = parent.operatorToken.kind;
				if (op !== ts.SyntaxKind.AmpersandAmpersandToken && op !== ts.SyntaxKind.BarBarToken) continue;
				const slot = narrow(parent.left, op === ts.SyntaxKind.AmpersandAmpersandToken);
				if (slot) return slot;
			}
		}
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
		return layout(namedClass(compiler, record.base))?.members;
	}

	// A type-erased view can hide a method behind a data field. Independently
	// exclude keys written via such views until the heap has sealed layouts.
	// Numeric indices on arrays cannot overwrite ordinary member names.
	const written = new Set(), branches = new Map(), chained = new Map();
	const isUnused = member => !!member && !!compiler.unusedClassMembers?.has(member);
	const choiceFacts = { origin, declaration, written: inputs.written, lexical, returned, assignedPlan, isObject, isUnused };
	const parameterChoice = parameterChoices(compiler, inputs, choiceFacts, assignedPlan);
	const tags = classTags(records, layout, choices, choiceFacts, inputs, parameterChoice);
	function assignedPlan(access, value, depth = 0) {
		const selector = declaration(value);
		if (!selector || !inputs.stores.has(selector) || selector.end > access.pos) return;
		const { assignments } = facts;
		if (!assignments.has(selector)) {
			// An assignment can depend on another local or its own earlier
			// value. Reject cycles instead of proving a partial set of writes.
			assignments.set(selector, undefined);
			const plan = assignedReceiver(selector, inputs.stores.get(selector), compiler,
				expr => origin(expr, false, depth + 1));
			if (plan) {
				plan.members = plan.variants.reduce(common);
				assignments.set(selector, plan);
			}
		}
		const plan = assignments.get(selector);
		if (!plan || ts.findAncestor(access, ts.isFunctionLike) !== plan.owner) return;
		return { selector, table: plan.variants, stores: plan.stores, members: plan.members };
	}
	function assignedChoice(access, key) {
		const plan = assignedPlan(access, access.expression);
		if (!plan) return;
		const arms = plan.table.map(members => members.get(key));
		if (!arms.every(Boolean)) return;
		// Different constructors can inherit one implementation. Keep
		// evaluating the actual mutable receiver but avoid a selector entirely.
		if (arms.every(slot => slot === arms[0])) return { common: arms[0] };
		// Validate every store first. Larger sets can still share a single
		// inherited body, but never generate a partial or unbounded selector.
		if (arms.length > MAX_RECEIVER_TABLES) return;
		return { choice: { ...plan, arms, key } };
	}
	// Writes to proven plain literals cannot replace an instance method or
	// descriptor just because an unrelated record has the same property name.
	// Never rely on the structural type. A single nonliteral input, a cycle,
	// a reassigned binding or an open call edge invalidates this proof.
	const literals = new Map();
	function plainLiteral(expr, depth = 0) {
		if (!expr || depth > 32) return false;
		if (literals.has(expr)) return literals.get(expr);
		literals.set(expr, false);
		const trace = value => plainLiteral(value, depth + 1);
		let ok = false;
		if (ts.isObjectLiteralExpression(expr)) {
			ok = expr.properties.every(p => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
				ts.isIdentifier(p.name) && p.name.text !== '__proto__');
		} else if (ts.isIdentifier(expr)) {
			const decl = declaration(expr);
			if (!decl || inputs.written.has(decl)) return false;
			if (lexical(decl) && ts.isIdentifier(decl.name)) ok = trace(decl.initializer);
			else if (ts.isParameter(decl) && ts.isIdentifier(decl.name) && !decl.initializer && !decl.dotDotDotToken) {
				const calls = inputs.callers.get(decl.parent);
				const i = decl.parent.parameters.indexOf(decl);
				ok = !!calls?.length && i >= 0 && calls.every(call => trace(call.arguments[i]));
			}
		} else if (wrapper(expr)) ok = trace(expr.expression);
		else if (ts.isConditionalExpression(expr)) ok = trace(expr.whenTrue) && trace(expr.whenFalse);
		literals.set(expr, ok);
		return ok;
	}
	const ownMember = ownMethods(compiler, records, layout, numericKeyProducer);
	let arbitraryKeys = false, numericKeys = false;
	function writeKey(key) {
		// A selector's declared literal type can disagree with its value
		// after a write through an asserted view. Require a real producer.
		if (ts.isStringLiteralLike(key)) written.add(key.text);
		else if (numericKeyProducer(key)) numericKeys = true;
		else arbitraryKeys = true;
	}
	// A read runs a getter or takes a method. Every other access runs a setter.
	const slotsOf = access => {
		while (wrapper(access.parent)) access = access.parent;
		return ts.isAssignmentTarget(access) ? ['set'] : ['get', 'method'];
	};
	function choose(node, name, members, assigned, slots = slotsOf(node)) {
		// Propagate a selector only through a closed local or a fully known
		// private call graph. Open receivers use their immutable class ID.
		return assigned?.choice ?? (members ? receiverChoice(node, node.expression, name, choiceFacts) : undefined)
			?? parameterChoice(node, name) ?? tags.virtual(members, name, slots);
	}
	function collectGuards(node) {
		node = compiledNode(compiler, node);
		if (!node) return;
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword)
			tags.guard(node);
		ts.forEachChild(node, collectGuards);
	}
	for (const file of compiler.graph.files) collectGuards(file);
	tags.resolve(compiler);
	function visit(node) {
		if (arbitraryKeys) return;
		node = compiledNode(compiler, node);
		if (!node) return;
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			let target = node;
			while (wrapper(target.parent)) target = target.parent;
			const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
			const name = ts.isPropertyAccessExpression(node) ? memberKey(key) : ts.isStringLiteralLike(key) ? key.text : undefined;
			const base = node.expression.kind === ts.SyntaxKind.SuperKeyword, isChain = ts.isOptionalChain(node);
			const members = name && (base ? superMethods(node.expression) : origin(node.expression));
			const assigned = name && !base && !isChain && !members?.has(name) && assignedChoice(node, name);
			const member = name && (members?.get(name) ?? tags.shared(members, name, slotsOf(node)) ??
				(isChain ? undefined : ownMember(node) ?? assigned?.common ?? (!base && guarded(node.expression, name, members))));
			// A proven setter call cannot install an own field. All writes
			// through unknown views still invalidate the key for everyone.
			const assigning = ts.isAssignmentTarget(target);
			const call = node.parent;
			// In x?.run(a) the chain tests x first. The class of the object
			// decides, because no selector describes an absent one.
			const choice = !member && name && !base && !ts.isDeleteExpression(target.parent) &&
				(isChain ? tags.virtual(members, name, slotsOf(node)) : choose(node, name, members, assigned));
			const store = assigning && ts.isBinaryExpression(target.parent) && target.parent.left === target &&
				target.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
			const accessors = choice && choice.arms.every(s => store ? s.set : s.get && (!assigning || s.set));
			const isCalled = ts.isCallExpression(call) && call.expression === node && !call.questionDotToken;
			if (accessors || choice && isCalled && !call.arguments.some(ts.isSpreadElement) &&
				choice.arms.every(s => acceptsArguments(s.method, call.arguments.length)))
				branches.set(node, choice);
			if (ts.isDeleteExpression(target.parent) || assigning && !member?.set && !accessors) {
				if (ts.isPropertyAccessExpression(node)) {
					if (name === 'prototype' || name === '__proto__' || !plainLiteral(node.expression))
						written.add(name ?? key.text);
				} else writeKey(node.argumentExpression);
			}
			if (isChain) {
				if (member && (member.method ? isCalled : member.get && !isCalled)) chained.set(node, member);
			} else if (member?.method) {
				if (isCalled) sites.set(node, member);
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
	if (arbitraryKeys || written.has('prototype') || written.has('__proto__')) {
		compiler.classGuards = undefined;
		return new Map();
	}
	// Exact u64/i64 keys and the MCU's decimal float formatting can
	// differ from String(Number(name)). Conservatively reject every
	// numeric spelling, including the three non-finite spellings.
	const mayWrite = name => written.has(name) ||
		numericKeys && (name === 'NaN' || !Number.isNaN(Number(name)));
	for (const known of [sites, chained]) for (const [access, slot] of known) {
		if (mayWrite(slotKey(slot))) known.delete(access);
	}
	const budgets = new Map();
	for (const [access, choice] of branches) {
		if (mayWrite(choice.key) || !reserveClassDispatch(budgets, choice)) branches.delete(access);
	}
	compiler.classGuards = tags.guards;
	// Resolve this.inner(...) on the actual class set, not the class
	// declaring the wrapper. A lexical super call can have a more-derived
	// receiver than its lookup base and must keep its original binding.
	const expanded = new Map(), wrappers = new Map();
	for (const [access, slot] of sites) {
		if (!slot.method || access.expression.kind === ts.SyntaxKind.SuperKeyword) continue;
		const members = origin(access.expression);
		if (members?.get(slotKey(slot)) !== slot) continue;
		const chain = forwardedThisChain(compiler, slot.method, access.parent, members, mayWrite);
		if (!chain) continue;
		const { next, wrappers: path } = chain;
		const shared = members.get(next.key);
		if (shared) {
			if (next.accepts(shared)) {
				wrappers.set(access, slot.method);
				sites.set(access, shared);
			}
			continue;
		}
		// One direct target costs no extra branch. For a polymorphic slot,
		// limit expansion across the whole wrapper, including ID-based trees
		// which do not go through the local selector budget.
		if (path.some(method => expanded.get(method)?.sites >= 2)) continue;
		const choice = choose(access, next.key, members, assignedChoice(access, next.key));
		if (!choice || !choice.arms.every(next.accepts)) continue;
		// Budget the emitted calls across sites. A five-way interface and a
		// two-way interface fit within the budget of two four-way sites.
		const calls = new Set(choice.arms).size;
		if (path.some(method => (expanded.get(method)?.calls ?? 0) + calls > 8)) continue;
		if (choice.thresholds && choice.arms.filter((arm, i, all) => arm !== all[i - 1]).length > 8) continue;
		if (!reserveClassDispatch(budgets, choice)) continue;
		for (const method of path) {
			const used = expanded.get(method) ?? { sites: 0, calls: 0 };
			expanded.set(method, { sites: used.sites + 1, calls: used.calls + calls });
		}
		wrappers.set(access, slot.method);
		sites.delete(access);
		branches.set(access, choice);
	}
	compiler.receiverWrappers = wrappers;
	compiler.methodChoices = branches;
	compiler.chainedMembers = chained;
	// A private parameter normally carries a caller-selected ordinal.
	// Keep an independent ID plan for tiny field operations in case the
	// final argument window or dispatch budget cannot carry that ordinal.
	for (const [access, choice] of branches) {
		if (choice.sources)
			choice.byId = tags.virtual(origin(access.expression), choice.key, slotsOf(access));
	}
	tags.publish(compiler, branches);

	// Resolve a pure forwarding adapter separately at each caller. When a
	// private helper receives distinct interface implementations at different
	// sites, its common member set is empty. Each individual caller may still
	// have *one* concrete target. Do not clone the body or add type tests.
	const forwarders = new Map();
	for (const [fn, calls] of inputs.callers) {
		// The Promise of an async adapter takes turns of its own.
		if (!calls.length || !fn.body || fn.typeParameters?.length || suspends(fn)) continue;
		// Both edges of a side-effect-free class guard sometimes forward the
		// same virtual slot. Select that slot directly in the caller's loop.
		const guarded = sameGuardedSlot(compiler, fn, tags.guards, declaration);
		if (!guarded && fn.body.statements.length !== 1) continue;
		const ret = guarded ?? fn.body.statements[0];
		if (!ts.isReturnStatement(ret) || !ret.expression || !ts.isCallExpression(ret.expression)) continue;
		const call = ret.expression, access = call.expression;
		if (ts.isOptionalChain(call) || !ts.isPropertyAccessExpression(access) || ts.isOptionalChain(access) ||
			!ts.isIdentifier(access.name) || call.typeArguments?.length || !guarded && sites.has(access) ||
			mayWrite(access.name.text) || call.arguments.length + 1 !== fn.parameters.length ||
			declaration(access.expression) !== fn.parameters[0] ||
			!call.arguments.every((arg, i) => declaration(arg) === fn.parameters[i + 1])) continue;
		// Suppressing the intermediate call cannot suppress a primitive
		// conversion or a distinct return contract.
		const checker = compiler.checker;
		const returns = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(fn));
		if (returns !== checker.getTypeAtLocation(call) || !transparentForward(compiler, call)) continue;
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
		for (const { site, method, choice } of plans)
			forwarders.set(site, { method, choice, call, fn, hotOnly: !!guarded });
	}
	compiler.methodForwarders = forwarders;
	return sites;
}

// A direct call passes undefined for each argument that the caller leaves
// out. It drops an argument that the implementation does not declare.
function acceptsArguments(method, count) {
	return !!method && method.parameters.every((p, i) => !p.dotDotDotToken && p.name.text !== 'this' &&
		(i < count || !!p.questionToken || !!p.initializer));
}

// Each step must agree across the entire receiver set. At the first
// split, dispatch that slot, even when one branch forwards another call.
// No wrapper bodies are cloned. Charge a split to every skipped wrapper.
function forwardedThisChain(compiler, method, site, members, mayWrite) {
	const wrappers = [];
	let next;
	while (wrappers.length < 8) {
		const step = forwardedThisSlot(compiler, method, site);
		if (!step || mayWrite(step.key)) break;
		const shared = members.get(step.key);
		if (shared && !step.accepts(shared)) break;
		wrappers.push(method);
		next = step;
		if (!shared) break;
		method = shared.method;
		if (wrappers.includes(method)) return;
	}
	if (next) return { next, wrappers };
}

// A source-level forwarding call can still convert its arguments or
// result. Such a conversion belongs to the wrapper even when TypeScript
// reports identical widened types for the two ends of the call.
function transparentForward(compiler, call) {
	const { conversions, kinds } = compiler.machine.report;
	return [call, ...call.arguments].every(value => {
		const rule = conversions.get(value);
		return !rule || !rule.mode && kinds.get(value) === rule.to;
	});
}

// An inherited wrapper may still invoke an override on its actual receiver.
// Only redirect an exact pass-through. Keep the original definition for
// indirect calls, including borrowed methods with an unrelated receiver.
function forwardedThisSlot(compiler, outer, site) {
	const plain = method => method && !method.asteriskToken && !method.typeParameters &&
		!method.parent.typeParameters && !has(method, ts.SyntaxKind.AsyncKeyword) &&
		method.parameters.length === site.arguments.length && method.parameters.every(p =>
			ts.isIdentifier(p.name) && p.name.text !== 'this' && !p.initializer && !p.dotDotDotToken && !p.questionToken);
	if (!plain(outer) || outer.body.statements.length !== 1 || site.typeArguments ||
		site.arguments.some(ts.isSpreadElement)) return;
	const [stmt] = outer.body.statements;
	if (!ts.isReturnStatement(stmt) || !stmt.expression || !ts.isCallExpression(stmt.expression)) return;
	const call = stmt.expression, access = call.expression;
	if (ts.isOptionalChain(call) || call.typeArguments || !ts.isPropertyAccessExpression(access) ||
		ts.isOptionalChain(access) || access.expression.kind !== ts.SyntaxKind.ThisKeyword ||
		!ts.isIdentifier(access.name) || access.name.text === outer.name.text ||
		call.arguments.length !== outer.parameters.length || call.arguments.some((arg, i) =>
			!ts.isIdentifier(arg) || compiler.resolveSymbol(arg)?.valueDeclaration !== outer.parameters[i])) return;

	const { checker } = compiler;
	const returns = method => checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(method));
	const result = returns(outer);
	// An inferred method return can be widened by TS while an interface
	// names its real width. Both sides must agree before bypassing it.
	const { kinds } = compiler.machine.report;
	const sameWidth = kinds.has(call) && kinds.get(call) === kinds.get(site);
	if (result !== checker.getTypeAtLocation(call) || (!sameWidth && result !== checker.getTypeAtLocation(site)) ||
		!transparentForward(compiler, call)) return;
	const parameters = outer.parameters.map(p => checker.getTypeAtLocation(p.name));
	const accepts = slot => plain(slot?.method) && returns(slot.method) === result &&
		slot.method.parameters.every((p, i) => checker.getTypeAtLocation(p.name) === parameters[i]);
	return { key: access.name.text, accepts };
}

function sameGuardedSlot(compiler, fn, guards, declaration) {
	const [first, next] = fn.body.statements;
	if (!fn.parameters.length || !first || !ts.isIfStatement(first) ||
		fn.body.statements.length !== (first.elseStatement ? 1 : 2)) return;
	let test = first.expression;
	while (ts.isParenthesizedExpression(test) || ts.isPrefixUnaryExpression(test) &&
		test.operator === ts.SyntaxKind.ExclamationToken)
		test = ts.isParenthesizedExpression(test) ? test.expression : test.operand;
	if (!guards.has(test) || !ts.isIdentifier(test.left) || declaration(test.left) !== fn.parameters[0]) return;
	const single = n => ts.isBlock(n) && n.statements.length === 1 ? n.statements[0] : n;
	const a = single(first.thenStatement), b = single(first.elseStatement ?? next);
	if (![a, b].every(ret => ts.isReturnStatement(ret) && ret.expression && ts.isCallExpression(ret.expression) &&
		!ret.expression.typeArguments && !ts.isOptionalChain(ret.expression) && transparentForward(compiler, ret.expression) &&
		ts.isPropertyAccessExpression(ret.expression.expression) && !ts.isOptionalChain(ret.expression.expression) &&
		ts.isIdentifier(ret.expression.expression.name) &&
		declaration(ret.expression.expression.expression) === fn.parameters[0] &&
		ret.expression.arguments.length + 1 === fn.parameters.length &&
		ret.expression.arguments.every((arg, i) => declaration(arg) === fn.parameters[i + 1]))) return;
	if (a.expression.expression.name.text === b.expression.expression.name.text) return a;
}
