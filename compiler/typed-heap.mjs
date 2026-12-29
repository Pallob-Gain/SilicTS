// SilicTS closed scalar field proofs. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { compiledNode } from './reachability.mjs';
import { machineFieldKind, machineReadKind, recordFields, recordLayout, reserveLayout } from './records.mjs';
import { argumentLayouts } from './argument-layouts.mjs';
import { machineFamilies } from './record-families.mjs';
import { temporarySites } from './temporary-records.mjs';
import { promoteMachineGroup, machineFieldHelper, machineFieldMethods, machineRecordGroups, machineRecordFactories } from './native-records.mjs';
import { memberKey } from './private-names.mjs';
import { privateDataField } from './private-slots.mjs';
import { scalarReceivers } from './scalar-dispatch.mjs';
import { projectClasses } from './scalar-classes.mjs';
import { constructorPlans } from './class-layouts.mjs';
import { commonFields } from './present-values.mjs';
import { carriedClasses, nextFieldKind } from './carried-classes.mjs';
import { retainedArguments } from './machine-retained.mjs';
import { retainedClasses } from './retained-classes.mjs';
import { machineModuleOwners, moduleFactoryLiteral, moduleOwner, shareConstViews, stableModuleViews, planModuleViews, fixedFieldSources } from './module-owners.mjs';
import { declaredClassMembers, directMethodSites } from './direct-methods.mjs';
import { numberCallback } from './number-map.mjs';
import { containerFlow, patternSlots } from './container-flow.mjs';
import { instanceFields } from './instance-fields.mjs';
import { ConstructorRuns } from './constructor-runs.mjs';
import { returnedValues } from './array-callbacks.mjs';
import { LocalRecords } from './crowded-records.mjs';

const K = ts.SyntaxKind;
const NUMBER = 11, BOOL = 12;
const update = node => (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) &&
	(node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken);
const asserted = node => ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node);
const wrapped = node => ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node);
function outer(node) {
	while (wrapped(node.parent)) node = node.parent;
	return node;
}
function inner(node) {
	while (wrapped(node)) node = node.expression;
	return node;
}
function binding(node) {
	return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
		ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const));
}
function keyOf(node) {
	if (ts.isPropertyAccessExpression(node)) return memberKey(node.name);
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}
const validKey = key => key && key !== '__proto__' && key.isWellFormed() && Buffer.byteLength(key, 'utf8') <= 4096;

// o.f in o.f(v), o.f!(v) and o.f?.(v).
function isCallee(node) {
	while (wrapped(node.parent) || ts.isNonNullExpression(node.parent)) node = node.parent;
	return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

// Keep the entire unparenthesized receiver path of a chain on the property
// table. In p.x?.slice(1) only the outer step has a ?. token.
function chainRead(node) {
	for (;;) {
		if (ts.isOptionalChain(node)) return true;
		const parent = node.parent;
		if (parent.expression !== node || !(ts.isPropertyAccessExpression(parent) ||
			ts.isElementAccessExpression(parent) || ts.isCallExpression(parent))) return false;
		node = parent;
	}
}

// A module-level data class can disappear only if startup cannot reach an
// allocation while the binding is still in its temporal dead zone. A call
// before the declaration can enter a hoisted function that constructs it.
function dataClass(node, getters = false) {
	return ts.isClassDeclaration(node) && node.name &&
		!node.heritageClauses?.some(c => c.token !== K.ImplementsKeyword) &&
		!node.modifiers?.length && node.members.every(member =>
			ts.isConstructorDeclaration(member) || ts.isSemicolonClassElement(member) ||
			(ts.isMethodDeclaration(member) || getters && ts.isGetAccessorDeclaration(member)) &&
				ts.isIdentifier(member.name) && !member.modifiers?.length &&
				!!member.body && !member.asteriskToken ||
			ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name) &&
			!member.questionToken && !member.modifiers?.some(m => m.kind !== K.ReadonlyKeyword && m.kind !== K.PublicKeyword));
}
function inert(node) {
	if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isInterfaceDeclaration(node) ||
		ts.isTypeAliasDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isEmptyStatement(node)) return true;
	if (dataClass(node)) return true;
	return ts.isVariableStatement(node) && node.declarationList.declarations.every(d => {
		if (!binding(d) || !d.initializer) return false;
		const value = inner(d.initializer);
		return ts.isNumericLiteral(value) || ts.isStringLiteralLike(value) ||
			[K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(value.kind);
	});
}

// A discarded static declaration must independently have no definition
// effects before the whole class can disappear. Keep computed keys,
// decorators, conversions, accessor storage and even simple binding reads.
function inertStatic(compiler, member) {
	if (!compiler.unusedClassMembers.has(member) || !member.name || !ts.isIdentifier(member.name) ||
		['name', 'prototype', '__proto__'].includes(member.name.text)) return false;
	if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) ||
		ts.isSetAccessorDeclaration(member)) return true;
	if (!ts.isPropertyDeclaration(member) || member.modifiers?.some(m => m.kind === K.AccessorKeyword) ||
		compiler.primitiveLanguage.kind(member.name)) return false;
	const value = member.initializer;
	return !value || ts.isNumericLiteral(value) || ts.isStringLiteralLike(value) ||
		[K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(value.kind);
}

function brandLayouts(compiler, constructors, closed, sealed, brands, plans) {
	// Receiver-table budgeting runs later. Even a planned selector can
	// still fall back to observing the class ID. Take the preorder IDs
	// from the proof itself and validate every possible allocation.
	const classIds = new Map();
	for (const table of [compiler.classGuards, compiler.methodChoices])
		for (const plan of table?.values() ?? [])
			for (const row of plan.rows ?? plan.byId?.rows ?? []) classIds.set(row.record.node, row.id);
	return function markBranded(instances, origins) {
		const ids = [];
		for (const node of instances) {
			const layout = constructors.get(node) ?? plans?.get(node)?.fields;
			if (!layout || !ts.isNewExpression(node) || !ts.isIdentifier(node.expression)) return;
			// Only unboxed fields need exact scalar producers. A traced
			// field keeps its Value and its existing collector registration.
			if (origins && layout.some(([key, kind]) => kind !== 13 && origins.get(node).get(key) !== kind)) return;
			const id = classIds.get(compiler.resolveSymbol(node.expression)?.valueDeclaration);
			if (!id || id > 0xffff) return;
			ids.push([node, id, layout]);
		}
		for (const [node, id, layout] of ids) {
			closed.add(node);
			if (!layout.some(([, kind]) => kind === 13)) sealed.add(node);
			brands.set(node, id);
		}
		return true;
	};
}

// Account for every runtime reference to the class itself, in addition to
// the alias proof for each instance. A single escape keeps all prototypes.
function eraseDataClasses(compiler, uses, constructors, closed, classes, brands, projected) {
	const erased = new Set(), layouts = new Map();
	if (compiler.prune !== false) for (const file of compiler.graph.files) {
		const families = new Map(), needsOrder = new Set();
		let prefix = true;
		for (const statement of file.statements) {
			if (compiler.unusedClasses.has(statement)) continue;
			if (!ts.isClassDeclaration(statement)) {
				if (!inert(statement)) prefix = false;
				continue;
			}
			// Class initialization itself must be inert. An extends edge
			// may only read an earlier, already initialized local binding.
			const record = classes.records.get(statement);
			if (!statement.name || statement.modifiers?.length || !record?.plain ||
				compiler.resolveSymbol(statement.name)?.declarations?.length !== 1 ||
				statement.members.some(m => ts.isClassStaticBlockDeclaration(m) ||
					m.name && !memberKey(m.name) && !privateDataField(m) || m.modifiers?.some(mod =>
						mod.kind === K.StaticKeyword && !inertStatic(compiler, m) || ts.isDecorator(mod)))) {
				prefix = false;
				continue;
			}
			const family = record.base ? ts.isIdentifier(record.base) &&
				families.get(compiler.resolveSymbol(record.base)?.valueDeclaration) : [];
			if (!family) {
				prefix = false;
				continue;
			}
			if (!prefix) needsOrder.add(statement);
			family.push(statement);
			families.set(statement, family);
		}
		// Drop the prototype chain as a unit. Folded and numeric class
		// tests evaluate their receivers without using a constructor.
		family: for (const group of new Set(families.values())) {
			const bases = new Set(group.map(node => classes.records.get(node).base));
			const sites = [];
			for (const statement of group) {
				for (const id of uses.get(statement) ?? []) {
					if (bases.has(id)) continue;
					const site = id.parent;
					if (ts.isBinaryExpression(site) && site.right === id &&
						compiler.classGuards?.has(site)) continue;
					if (id.getSourceFile() !== file || !ts.isNewExpression(site) || site.expression !== id ||
						!projected.has(site) && (!constructors.has(site) || !closed.has(site))) continue family;
					// After any earlier effects, prove order through the entire
					// private call chain. A textually later helper can run early.
					if (needsOrder.has(statement) && !compiler.classInitialized?.(site, statement)) continue family;
					sites.push(site);
				}
			}
			if (!sites.length) continue;
			// Reserve every layout before removing any class. Deferred
			// functions can otherwise hit the descriptor budget later.
			const materialized = sites.filter(site => !projected.has(site));
			const reserved = materialized.map(site => reserveLayout(compiler, constructors.get(site), undefined, brands.get(site)));
			if (!reserved.every(Boolean)) continue;
			for (const statement of group) erased.add(statement);
			for (const [i, site] of materialized.entries()) layouts.set(site, reserved[i]);
		}
	}
	return { erased, layouts };
}

// A one-argument data projection can be replaced at a closed call site.
// Its parameter annotation is only a cross-check. The caller has to prove
// each own property, its writers and every alias of the concrete receiver.
function projection(compiler, call, argument, own) {
	if (!ts.isCallExpression(call) || chainRead(call) || call.typeArguments ||
		!ts.isIdentifier(call.expression) || call.arguments.length !== 1 || call.arguments[0] !== argument) return;
	const decl = compiler.graph.functionDeclaration(call.expression);
	if (!decl || !compiler.graph.functions.has(decl) || !ts.isSourceFile(decl.parent) ||
		decl.modifiers?.length || decl.asteriskToken || decl.typeParameters || decl.parameters.length !== 1 ||
		!decl.body || decl.body.statements.length !== 1 ||
		compiler.resolveSymbol(call.expression)?.declarations?.length !== 1) return;
	const param = decl.parameters[0], statement = decl.body.statements[0];
	if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken || param.questionToken ||
		!ts.isReturnStatement(statement) || !statement.expression) return;
	const expression = inner(statement.expression), checker = compiler.checker;
	const parameter = compiler.resolveSymbol(param.name);
	const read = node => {
		const key = keyOf(node), kind = own.get(key);
		if (!kind || node.questionDotToken || !ts.isIdentifier(node.expression) ||
			compiler.resolveSymbol(node.expression) !== parameter) return;
		if (compiler.machine)
			return machineFieldKind(compiler, node, false) === kind ? { key, kind } : undefined;
		const type = checker.getTypeAtLocation(node);
		if ((kind === NUMBER && numericRepresentation(type).exact) ||
			(kind === BOOL && type === checker.getBooleanType())) return { key, kind };
	};
	if (compiler.machine) {
		const field = read(expression);
		if (!field || machineFieldKind(compiler, statement.expression) !== field.kind ||
			machineFieldKind(compiler, call, false) !== field.kind) return;
		return { decl, result: statement.expression, reads: new Map([[expression, field]]), args: new Map() };
	}
	if (!ts.isBinaryExpression(expression)) {
		const field = read(expression);
		return field && { decl, left: field };
	}
	const op = expression.operatorToken.kind;
	if (op !== K.PlusToken && op !== K.MinusToken && op !== K.AsteriskToken) return;
	const left = read(inner(expression.left)), right = read(inner(expression.right));
	if (left?.kind === NUMBER && right?.kind === NUMBER) return { decl, left, right, op };
}

// Inline a single numeric expression only after proving all fields from the
// actual receiver, the exact method body and every alias and write. Reads
// happen after evaluating the arguments, including any argument side effects.
function methodProjection(compiler, call, method, receiver, own, scalar) {
	if (!method || chainRead(call) || call.typeArguments || method.typeParameters || method.asteriskToken ||
		method.modifiers?.some(m => m.kind === K.AsyncKeyword) || method.body?.statements.length !== 1 ||
		method.parameters.length !== call.arguments.length || method.parameters.length > 2) return;
	const checker = compiler.checker;
	const params = new Map();
	for (const [index, param] of method.parameters.entries()) {
		if (!ts.isIdentifier(param.name) || param.name.text === 'this' || param.initializer ||
			param.questionToken || param.dotDotDotToken || ts.isSpreadElement(call.arguments[index]) ||
			!numericRepresentation(checker.getTypeAtLocation(param.name)).exact ||
			scalar(call.arguments[index]) !== NUMBER) return;
		params.set(compiler.resolveSymbol(param.name), index);
	}
	const stmt = method.body.statements[0], sig = checker.getSignatureFromDeclaration(method);
	if (!sig || !numericRepresentation(checker.getReturnTypeOfSignature(sig)).exact ||
		!ts.isReturnStatement(stmt) || !stmt.expression) return;
	const expression = inner(stmt.expression);
	if (!ts.isBinaryExpression(expression)) return;
	const op = expression.operatorToken.kind;
	if (![K.PlusToken, K.MinusToken, K.AsteriskToken].includes(op)) return;
	function operand(raw) {
		const node = inner(raw);
		if (ts.isNumericLiteral(node) && scalar(node) === NUMBER) return { literal: Number(node.text) };
		if (ts.isIdentifier(node)) {
			const arg = params.get(compiler.resolveSymbol(node));
			if (arg !== undefined) return { arg };
		}
		const key = keyOf(node);
		if (key && node.expression.kind === K.ThisKeyword && !node.questionDotToken && own.get(key) === NUMBER &&
			numericRepresentation(checker.getTypeAtLocation(node)).exact) return { key, kind: NUMBER };
	}
	const left = operand(expression.left), right = operand(expression.right);
	if (left && right && (left.key || right.key)) return { decl: method, receiver, left, right, op };
}

// UVM40 dense arrays carry one element kind outside the backing words.
// A list can cross functions, fields and closures. Every place that can hold
// it must agree on the kind and use only operations that also read compact
// storage. One other use keeps ordinary storage for the whole set. A declared
// element type alone cannot authorize an escaped or sparse array.
export function machineListSites(compiler) {
	const { checker, machine, primitiveLanguage } = compiler, { kinds, conversions, operations, casts } = machine.report;
	const lists = new Map(), listLoops = new Map(), listPushes = new Set(), listPops = new Map(), reads = new Map();
	const listMaps = new Map(), listReductions = new Map(), cursorLoops = new Map(), listPredicates = new Map();
	const listCalls = new Set(), dense = new Set(), steady = new Set();
	const result = { lists, listLoops, reads, listPushes, listPops, listMaps, listReductions, listPredicates, cursorLoops, listCalls,
		dense, steady };
	const flow = result.flow = containerFlow(compiler);
	if (!flow) return result;

	const elementType = node => checker.getTypeArguments(checker.getNonNullableType(checker.getTypeAtLocation(node)))[0];
	// The kind of one element, undefined for a type that leaves it open
	// (a type parameter or an inferred number) and -1 for any other element.
	function typedKind(node) {
		const element = elementType(node);
		const storage = primitiveLanguage.typeKind(element);
		if (storage) return storage === 10 ? 0 : storage;
		return element.flags & (ts.TypeFlags.Number | ts.TypeFlags.TypeParameter | ts.TypeFlags.Never) ? undefined : -1;
	}
	function output(node) {
		const kind = kinds.get(node), boundary = conversions.get(node);
		if (!kind || !checker.isTypeAssignableTo(checker.getTypeAtLocation(node), checker.getNumberType())) return;
		if (boundary?.mode === 'copy' || boundary?.mode === 'search') return;
		const stored = machine.kind(boundary?.to ?? kind);
		if (stored >= 0) return stored;
	}
	const only = found => found.size === 1 ? [...found][0] : undefined;
	/** The kind that every declared type of a site agrees on. */
	function declared(site) {
		const found = new Set((site.typed ?? []).map(typedKind));
		found.delete(undefined);
		return found.size ? only(found) ?? -1 : undefined;
	}
	function numeric(call, kind) {
		const name = call.expression.name.text, reduce = name === 'reduce', map = name === 'map';
		// JavaScript stores the binary64 result of this callback as the view does.
		if (kind === undefined || name === 'forEach' || machine.report.scriptCalls.has(call) ||
			!filled.has(flow.value(call.expression.expression))) return;
		const node = reduce ? kinds.get(call) : undefined, own = map ? typedKind(call) : undefined;
		const target = reduce ? node && machine.kind(node) : map ? own ?? 0 : kind;
		if (target === undefined || target < 0) return;
		// For an inferred map, TypeScript may erase a branded arithmetic
		// result into number[]. Use the actual emitted callback conversion.
		const plan = { kind, target, output, infer: map && !call.typeArguments && target === 0 };
		if (!numberCallback(compiler, call, undefined, plan)) return;
		(reduce ? listReductions : map ? listMaps : listPredicates).set(call, kind);
		return plan.target;
	}
	// Nothing in the program can remove an element.
	const fixed = site => !site.open && !site.shrinks && !site.accesses;
	/** An expression that runs no other function and changes nothing. */
	function quiet(node) {
		if (ts.isIdentifier(node) || ts.isLiteralExpression(node)) return true;
		if (ts.isParenthesizedExpression(node)) return quiet(node.expression);
		if (ts.isPrefixUnaryExpression(node)) return node.operator !== ts.SyntaxKind.PlusPlusToken &&
			node.operator !== ts.SyntaxKind.MinusMinusToken && quiet(node.operand);
		if (ts.isConditionalExpression(node)) return quiet(node.condition) && quiet(node.whenTrue) && quiet(node.whenFalse);
		if (ts.isBinaryExpression(node)) return node.operatorToken.kind < ts.SyntaxKind.FirstAssignment &&
			flow.scalar(node.left) && flow.scalar(node.right) && quiet(node.left) && quiet(node.right);
		if (ts.isCallExpression(node)) return casts.has(node) && node.arguments.every(quiet);
		return (ts.isElementAccessExpression(node) ? quiet(node.argumentExpression) :
			ts.isPropertyAccessExpression(node) && node.name.text === 'length') && flow.array(node.expression) && quiet(node.expression);
	}
	// Only a map leaves holes, for elements that its callback removed or that
	// its source did not have. The source checker rejects every other origin.
	const filled = new Set([...flow.sites].filter(site => !site.open));
	function fills(call) {
		const name = call.expression.name.text, source = flow.value(call.expression.expression);
		if (name === 'filter') return true;
		return filled.has(source) && (name !== 'map' || fixed(source) ||
			ts.isArrowFunction(call.arguments[0]) && quiet(call.arguments[0].body));
	}
	for (let size; size !== filled.size;) {
		size = filled.size;
		for (const site of filled) if (![...site.results ?? [], ...site.slices ?? []].every(fills)) filled.delete(site);
	}
	/** The kind of the elements that map or filter stores in any list. */
	function stored(call) {
		const source = flow.value(call.expression.expression), kind = element(source), known = numeric(call, kind);
		if (known !== undefined || call.expression.name.text === 'filter') return known ?? kind;
		// A map that skips a removed element leaves a hole in its result.
		const body = ts.skipParentheses(call.arguments[0]);
		if (!fixed(source) || !filled.has(source) || machine.report.scriptCalls.has(call) ||
			compiler.asyncLanguage.inlineCall(body) !== call) return;
		return only(new Set(returnedValues(body)?.map(output)));
	}

	// A mapped list takes its kind from the callback, which needs the kind
	// of its source. Sources come first. A result can also reach its own
	// source, as with a helper that filters what it returned before. The
	// other producers then set the kind, and the callback must keep it. A
	// longer cycle keeps ordinary storage.
	const elements = new Map(), active = new Set();
	function element(site) {
		if (elements.has(site)) return elements.get(site);
		if (active.has(site)) return;
		active.add(site);
		const found = new Set([declared(site)]);
		found.delete(undefined);
		for (const node of site.stores ?? []) {
			const copy = ts.isSpreadElement(node) && conversions.get(node);
			found.add((copy ? copy.mode === 'copy' ? machine.kind(copy.to) : undefined : output(node)) ?? -1);
		}
		for (const node of site.updates ?? []) {
			const left = operations.get(node)?.left;
			found.add((ts.isBinaryExpression(node) ? left && machine.kind(left) : output(node)) ?? -1);
		}
		const own = [];
		for (const call of site.results ?? []) {
			if (flow.value(call.expression.expression) === site) own.push(call);
			else found.add(stored(call) ?? -1);
		}
		// Without a producer the type of the list decides. TypeScript shows
		// number for f64 and for an inferred width, so ask the number rules.
		if (!found.size) for (const node of site.typed ?? []) {
			if (elementType(node).flags & ts.TypeFlags.Number) found.add(machine.kind(machine.report.elementWidth(node)));
		}
		if (!found.size && site.typed?.length) found.add(site.open ? -1 : 0);
		active.delete(site);
		const kind = only(found);
		elements.set(site, kind >= 0 ? kind : undefined);
		if (kind >= 0 && !own.every(call => stored(call) === kind)) {
			for (const call of own) for (const plans of [listMaps, listPredicates]) plans.delete(call);
			elements.set(site, undefined);
		}
		return elements.get(site);
	}
	const compact = new Map();
	for (const site of flow.sites) {
		if (filled.has(site)) for (const call of site.calls ?? []) {
			dense.add(call);
			if (fixed(site)) steady.add(call);
		}
		const kind = site.calls || site.literals || site.results ? element(site) : undefined;
		if (kind === undefined) continue;
		// The callback reads each element with an exact check, so it runs
		// in the caller for any storage of the receiver.
		for (const call of site.calls ?? []) if (!listMaps.has(call) && !listPredicates.has(call)) numeric(call, kind);
		if (!site.open && !site.general && !site.accesses && !site.patterns && !site.records && !site.instances &&
			!!(site.literals || site.results) && (site.reads ?? []).every(access => {
			const read = kinds.get(access);
			return read ? machine.kind(read) === kind : output(access.argumentExpression) !== undefined;
		}) && (site.copies ?? []).every(node => machine.kind(conversions.get(node).from) === kind)) compact.set(site, kind);
	}
	// Only a loop in the caller fills a compact list. Any other callback of
	// an ordinary receiver runs in a library function, whose result is ordinary.
	const inCaller = call => listMaps.has(call) || listPredicates.has(call) || compact.has(flow.value(call.expression.expression)) ||
		compiler.asyncLanguage.inlineCall(ts.skipParentheses(call.arguments[0])) === call;
	for (let size; size !== compact.size;) {
		size = compact.size;
		for (const site of compact.keys()) if (!(site.results ?? []).every(inCaller)) compact.delete(site);
	}
	for (const [site, kind] of compact) {
		for (const node of [...site.literals ?? [], ...site.results ?? []]) lists.set(node, kind);
		for (const call of site.calls ?? []) listCalls.add(call);
		for (const loop of site.loops ?? []) listLoops.set(loop, kind);
		for (const access of site.reads ?? []) if (kinds.has(access)) reads.set(access, kind);
		for (const push of site.pushes ?? []) listPushes.add(push);
		for (const pop of site.pops ?? []) listPops.set(pop, kind);
		for (const call of site.cursors ?? []) cursorLoops.set(call.parent,
			{ kind, key: call.expression.name.text, receiver: call.expression.expression });
	}
	return result;
}

function copiedScalarCaptures(compiler, uses, scalar) {
	// A captured const is a value when every closure is created after its
	// initializer in the same activation. Hoisted declarations, deeper
	// captures, class environments and TDZ reads keep the shared cell.
	// Only copy exact scalar producers into escaping closures. The separate
	// module proof may also forward a non-escaping instance reference.
	const copiedCaptures = new Set(), { callers } = compiler.asyncLanguage.directCalls;
	for (const symbol of compiler.asyncLanguage.captured) {
		const decl = symbol.valueDeclaration, reads = uses.get(symbol);
		if (!decl || !binding(decl) || !(decl.parent.flags & ts.NodeFlags.Const) ||
			!decl.initializer || !reads?.length || !scalar(decl.name)) continue;
		const statement = decl.parent.parent, block = statement.parent;
		if (!ts.isVariableStatement(statement) || !ts.isBlock(block)) continue;
		const owner = ts.findAncestor(block, ts.isFunctionLike);
		if (!owner || ts.isClassElement(owner)) continue;
		// The direct call of a constant function reads its variables as well.
		const passed = new Set();
		const isCopy = read => {
			if (read.pos < statement.end) return false;
			let nested = false;
			for (let node = read.parent; node; node = node.parent) {
				if (node === block) return true;
				if (ts.isClassLike(node)) return false;
				if (!ts.isFunctionLike(node)) continue;
				if (nested || node.pos < statement.end ||
					!(ts.isArrowFunction(node) || ts.isFunctionExpression(node))) return false;
				nested = true;
				for (const call of callers.get(node) ?? []) if (!passed.has(call)) {
					passed.add(call);
					if (!isCopy(call)) return false;
				}
			}
			return false;
		};
		if (reads.every(read => !ts.isAssignmentTarget(outer(read)) && isCopy(read))) copiedCaptures.add(symbol);
	}
	return copiedCaptures;
}

// UVM40 records use the actual numeric conversions recorded for this
// program. A structural annotation by itself does not prove the backing
// object, the absence of accessors, or the width stored by a later write.
export function machineRecordSites(compiler, classes) {
	const { machine } = compiler;
	const localRecords = new LocalRecords(compiler), fieldCalls = new Map(), signatures = new Map(), candidates = [];
	const fields = new Map(), layouts = new Map(), constructors = new Map(), inputs = new Map(), unrun = new Set();
	// The constructions that run a constructor on an object with all fields, the
	// classes of these objects and the stores without a reader (constructor-runs.mjs).
	const starts = new Map(), running = new Map(), discarded = new Set();
	const uses = new Map(), classUses = new Map(), roots = new Map(), allocations = [], temporaries = [];
	function visit(node) {
		node = compiledNode(compiler, node);
		if (!node) return;
		if (ts.isNewExpression(node)) allocations.push(node);
		if (ts.isObjectLiteralExpression(node) && node.properties.length <= 8 && keyOf(outer(node).parent))
			temporaries.push(node);
		if (binding(node) && node.initializer) {
			candidates.push(node);
			const value = inner(node.initializer);
			if (ts.isObjectLiteralExpression(value)) roots.set(value, [node]);
			if (ts.isNewExpression(value) && ts.isIdentifier(value.expression)) {
				const owner = compiler.resolveSymbol(value.expression)?.valueDeclaration;
				if (owner && ts.isClassDeclaration(owner)) {
					if (!roots.has(owner)) roots.set(owner, []);
					roots.get(owner).push(node);
				}
			}
		}
		if (ts.isIdentifier(node)) {
			const symbol = compiler.resolveSymbol(node), decl = symbol?.valueDeclaration;
			if (decl && decl.name !== node && !ts.isTypeReferenceNode(node.parent)) {
				if (ts.isClassDeclaration(decl)) {
					if (!classUses.has(decl)) classUses.set(decl, []);
					classUses.get(decl).push(node);
				} else if (binding(decl) || ts.isParameter(decl) || ts.isFunctionDeclaration(decl)) {
					if (!uses.has(symbol)) uses.set(symbol, []);
					uses.get(symbol).push(node);
				}
			}
		}
		ts.forEachChild(node, visit);
	}
	for (const file of compiler.graph.files) visit(file);

	const scalar = node => machineFieldKind(compiler, node);
	const copiedCaptures = copiedScalarCaptures(compiler, uses, scalar);
	const kindOf = (type, name) => compiler.primitiveLanguage.typeKind(type) ||
		machineFieldKind(compiler, name, false);
	const planFor = constructorPlans(compiler, classes, classUses, kindOf, scalar, validKey);
	// First collect array origins. Individual objects stay live, so every
	// producer, alias, write and consumer must agree before using typed
	// member formulas or erasing a whole class family.
	let retained;
	const plans = new Map(), closed = new Set(), sealed = new Set(), brands = new Map();
	const modules = machineModuleOwners(compiler, uses, copiedCaptures, { inner, outer, chainRead, closed, sealed });
	const fieldMethods = new Map(), managedFields = new Map();
	if (allocations.length && candidates.some(d => ts.isArrayLiteralExpression(inner(d.initializer)))) {
		const shapes = new Map();
		for (const node of allocations) {
			const plan = planFor(node);
			if (!plan) continue;
			plans.set(node, plan);
			shapes.set(node, plan.fields);
		}
		const stableWrite = (target, kind, _depth, source) => {
			if (!checkField(inner(target), keyOf(inner(target)), kind)) return false;
			if (update(target.parent)) return true;
			return ts.isBinaryExpression(target.parent) && target.parent.left === target &&
				!ts.isAssignmentTarget(target.parent) && source(target.parent.right) === kind;
		};
		if (shapes.size) retained = retainedClasses(compiler, candidates, {
			inner, outer, asserted, keyOf, chainRead, uses, fields, closed, sealed, stableWrite,
			kindOf: (type, node) => compiler.primitiveLanguage.typeKind(type) ||
				(node && machineFieldKind(compiler, node, false)) || 0,
			constructors: shapes, shape: node => new Map(shapes.get(node)),
		});
	}
	// Resolve calls independently of the stronger record allocation proof.
	// A receiver that escapes can still have a closed implementation set.
	const methodSites = directMethodSites(compiler, classes.records,
		key => ts.isNumericLiteral(key) || (machineFieldKind(compiler, key, false) || 13) <= 10, retained?.receivers, classes.families);
	const exported = node => node.modifiers?.some(m => m.kind === K.ExportKeyword || m.kind === K.DefaultKeyword);
	const specifier = node => ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isExportSpecifier(node);
	// Every import of an exported class resolves to its declaration, so its
	// uses are complete. Only a namespace object can carry it without a name.
	const namespaced = new Set();
	for (const file of compiler.graph.files) for (const statement of file.statements) {
		const clause = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings :
			ts.isExportDeclaration(statement) ? statement.exportClause : undefined;
		if (!clause || !ts.isNamespaceImport(clause) && !ts.isNamespaceExport(clause)) continue;
		const { checker } = compiler, module = checker.getSymbolAtLocation(statement.moduleSpecifier);
		for (const symbol of module ? checker.getExportsOfModule(module) : [])
			namespaced.add((symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration);
	}

	// A method body is shared by every caller. Specialize its this.x only
	// when the entire inheritance chain leads to one proven group of owners.
	// Other constructors, prototype references, derived classes or escaped
	// receivers must keep the regular lookup and setter semantics.
	function methods(id, allocations) {
		const decl = compiler.resolveSymbol(id)?.valueDeclaration, record = classes.records.get(decl);
		if (!record?.plain || namespaced.has(decl) || decl.members.some(member =>
			ts.isClassStaticBlockDeclaration(member) || member.modifiers?.some(m => m.kind === K.StaticKeyword))) return;
		for (const use of classUses.get(decl) ?? []) {
			const parent = use.parent;
			if (use !== id && !specifier(parent) && !(parent.expression === use && allocations?.has(parent)) && !(ts.isBinaryExpression(parent) && parent.right === use &&
				parent.operatorToken.kind === K.InstanceOfKeyword)) return;
		}
		const base = record.base && methods(record.base);
		if (record.base && !base) return;
		return declaredClassMembers(decl, base);
	}

	/**
	 * Whether this access can use the field in its place. The function of o.f(v)
	 * gets o as its this. Only a proof that follows each this asks with
	 * `called`, and only a managed field can hold a function. That proof has
	 * every value of the receiver, so a step of an optional chain reads the
	 * field as well. The chain has tested its receiver before. An o.f! checks
	 * the value after the read.
	 */
	function checkField(access, key, kind, called = false) {
		if (called && kind === 13 && isCallee(access)) return true;
		if (!kind || !called && chainRead(access)) return false;
		const prop = outer(access), parent = prop.parent, write = ts.isAssignmentTarget(prop);
		if (asserted(parent) && !(called && !write && ts.isNonNullExpression(parent)) || ts.isDeleteExpression(parent) ||
			ts.isCallExpression(parent) && parent.expression === prop) return false;
		if (kind !== 13 && (write ? machineFieldKind(compiler, access, false) : machineReadKind(compiler, access)) !== kind) return false;
		if (write) {
			if (ts.isBinaryExpression(parent) && parent.left === prop && parent.operatorToken.kind === K.EqualsToken) {
				if (kind !== 13 && scalar(parent.right) !== kind) return false;
			} else if (kind === 13) {
				// A managed field holds what the ordinary operation returns.
				return update(parent) || ts.isBinaryExpression(parent) && parent.left === prop;
			} else {
				// An enclosing expression can replace the result conversion.
				// The machine store still targets the original lvalue width.
				const left = machine.report.operations.get(parent)?.left;
				if (update(parent)) {
					if (machineFieldKind(compiler, parent, false) !== kind) return false;
				} else if (!ts.isBinaryExpression(parent) || parent.left !== prop || !left ||
					(machine.kind(left) || 10) !== kind) return false;
			}
		}
		return true;
	}

	function prove(group, factory) {
		const literal = factory ?? inner(group[0].initializer);
		const plans = new Map();
		let shape;
		if (ts.isNewExpression(literal)) {
			// Each invocation can have distinct argument conversions. Every
			// site must satisfy the same constructor plan independently.
			for (const decl of group) {
				const site = inner(decl.initializer), plan = planFor(site, false, false, true);
				if (!plan) return;
				plans.set(site, plan);
				shape = plan.fields;
			}
		} else {
			shape = recordFields(compiler, literal, true, true);
			if (!shape) return;
			if (!factory) for (const decl of group.slice(1)) {
				const next = recordFields(compiler, inner(decl.initializer), true, true);
				if (!next || next.length !== shape.length ||
					next.some(([key, kind], i) => key !== shape[i][0] || kind !== shape[i][1])) return;
			}
		}
		if (!shape) return;
		const own = new Map(shape), sites = new Map(), seen = new Set(), params = new Set();
		const queue = group.slice();
		function field(access, target = sites) {
			const key = keyOf(access), kind = own.get(key);
			if (!checkField(access, key, kind)) return false;
			target.set(access, { key, kind });
			return true;
		}
		const members = plans.size ? methods(literal.expression, plans)?.members : undefined;
		const calls = new Map(), checked = new Set();
		let replaced = false, observesPrototype = false, observesIdentity = false;
		const replacements = [];
		// A base may serve other concrete classes, including a sibling that
		// escapes. A proven direct call can still project its pure expression
		// at this site. Never publish these receiver-specific facts to the
		// shared method, whose other invocations may have a different layout.
		const localMethodReads = new Map();
		function method(access, nested = false) {
			const slot = members ? members.get(keyOf(access)) : plans.size &&
				!compiler.receiverWrappers?.has(access) && methodSites.get(access);
			if (!slot || chainRead(access) || ts.isDeleteExpression(access.parent)) return false;
			const call = ts.isCallExpression(access.parent) && access.parent.expression === access;
			if (slot.method ? !call : call || !slot.get || (ts.isAssignmentTarget(outer(access)) && !slot.set)) return false;
			// A returned, passed or aliased this could mutate arbitrary fields
			// through its new view. Nested functions have their own receivers.
			function unsafe(node) {
				// A method of this class can call another one on the same object.
				if (node.kind === K.ThisKeyword && members && methodSites.has(node.parent) && !own.has(keyOf(node.parent)))
					return !method(node.parent, true);
				if (node.kind === K.ThisKeyword) return node.parent.expression !== node ||
					!field(node.parent, members ? sites : localMethodReads);
				return node.kind === K.SuperKeyword || ts.isFunctionLike(node) || ts.isClassLike(node) ||
					ts.forEachChild(node, unsafe);
			}
			for (const member of Object.values(slot)) {
				if (checked.has(member)) continue;
				checked.add(member);
				if (member.asteriskToken || member.modifiers?.some(m => m.kind === K.AsyncKeyword) ||
					member.parameters.some(param => !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) ||
					unsafe(member.body)) return false;
			}
			// The body of the method is shared, so its own calls stay calls.
			if (!nested) calls.set(access, slot);
			return true;
		}
		// Every use must be an own data property, an identity test or a
		// closed alias. Include parameters only for direct private helpers
		// whose entire caller set supplies this same proven owner.
		for (const alias of queue) {
			const symbol = compiler.resolveSymbol(alias.name);
			if (!symbol || symbol.valueDeclaration !== alias) return;
			if (seen.has(symbol)) continue;
			seen.add(symbol);
			if (binding(alias) && exported(alias.parent.parent)) return;
			for (const use of uses.get(symbol) ?? []) {
				const target = outer(use), site = target.parent;
				if (binding(site) && site.initializer === target) {
					queue.push(site);
				} else if (ts.isBinaryExpression(site) && site.left === target && site.operatorToken.kind === K.EqualsToken &&
					ts.isExpressionStatement(site.parent) && !factory) {
					// Rebinding needs a fresh object of the same shape. Check
					// field order and converted widths at every assignment.
					const next = inner(site.right);
					if (ts.isNewExpression(literal)) {
						if (!ts.isNewExpression(next) || !ts.isIdentifier(next.expression) ||
							compiler.resolveSymbol(next.expression) !== compiler.resolveSymbol(literal.expression)) return;
						const plan = planFor(next);
						if (!plan || plan.fields.length !== shape.length ||
							plan.fields.some(([key, kind], i) => key !== shape[i][0] || kind !== shape[i][1])) return;
						plans.set(next, plan);
					} else {
						if (!ts.isObjectLiteralExpression(next)) return;
						const fields = recordFields(compiler, next, true, true);
						if (!fields || fields.length !== shape.length ||
							fields.some(([key, kind], i) => key !== shape[i][0] || kind !== shape[i][1])) return;
						replacements.push(next);
					}
					replaced = true;
				} else if (ts.isBinaryExpression(site) && (site.operatorToken.kind === K.EqualsEqualsEqualsToken ||
					site.operatorToken.kind === K.ExclamationEqualsEqualsToken)) {
					// Strict equality observes identity without exposing any field.
					// The whole-owner promotion check will retain the allocation.
					observesIdentity = true;
				} else if (ts.isBinaryExpression(site) && site.left === target && site.operatorToken.kind === K.InstanceOfKeyword) {
					// A folded test observes the receiver expression but never
					// reads its prototype. A nonconstant guard still needs its tag.
					observesPrototype ||= compiler.classGuards?.get(site)?.value === undefined;
					continue;
				} else if (ts.isCallExpression(site) && ts.isIdentifier(site.expression) &&
					site.arguments.includes(target) && !chainRead(site)) {
					const fn = compiler.resolveSymbol(site.expression)?.valueDeclaration;
					if (!fn || !ts.isFunctionDeclaration(fn) || !fn.name || !ts.isSourceFile(fn.parent) ||
						!compiler.graph.functions.has(fn) || exported(fn) || fn.parameters[0]?.name.text === 'this') return;
					const param = fn.parameters[site.arguments.indexOf(target)];
					if (!param || !ts.isIdentifier(param.name) || param.dotDotDotToken || param.initializer || param.questionToken) return;
					queue.push(param);
					params.add(param);
				} else if (site.expression !== target || !(own.has(keyOf(site)) ? field(site) : method(site))) return;
			}
		}
		const helpersByParam = new Map();
		for (const param of params) {
			const fn = param.parent, index = fn.parameters.indexOf(param);
			const literals = new Map();
			for (const use of uses.get(compiler.resolveSymbol(fn.name)) ?? []) {
				const call = use.parent;
				if (!ts.isCallExpression(call) || call.expression !== use || call.arguments.some(ts.isSpreadElement) ||
					!call.arguments[index]) return;
				const arg = inner(call.arguments[index]);
				if (ts.isIdentifier(arg) && seen.has(compiler.resolveSymbol(arg))) continue;
				// A second call may supply the whole record inline. Require a
				// fresh producer with the exact same scalar fields, and only
				// admit it when every call inlines a pure expression below.
				if (!factory || index !== 0 || arg !== call.arguments[0] || !ts.isObjectLiteralExpression(arg) ||
					compiler.collectionLanguage?.protocol.inlineSources.has(arg)) return;
				const literal = recordFields(compiler, arg, false);
				if (!literal || literal.length !== own.size || literal.some(([key, kind]) => own.get(key) !== kind)) return;
				literals.set(call, literal.map(([key]) => key));
			}
			const helper = machineFieldHelper(compiler, param, sites, uses, literals);
			if (literals.size && (!helper || helper.plan.signature)) return;
			if (helper) helpersByParam.set(param, { helper, literals });
		}
		if (!sites.size && !calls.size && !observesIdentity) return;
		if (replaced && (calls.size || params.size || observesPrototype || shape.some(([, kind]) => kind === 13))) return;
		const methodPlans = machineFieldMethods(compiler, calls,
			localMethodReads.size ? new Map([...sites, ...localMethodReads]) : sites);
		if (!members && methodPlans.size !== calls.size) return;
		const layout = reserveLayout(compiler, shape);
		if (!layout) return;
		for (const [access, slot] of calls) methodSites.set(access, slot);
		for (const [site, plan] of plans) {
			constructors.set(site, plan.fields);
			inputs.set(site, plan.inputs);
		}
		if (replaced) {
			// A previous identity may remain observable through an alias.
			// The fresh literal writes above all proved exactly this shape.
			for (const site of replacements) layouts.set(site, layout);
			for (const site of plans.keys()) { closed.add(site); sealed.add(site); }
			if (own.size <= 8) for (const root of group)
				carriedClasses(compiler, root, queue, [...sites], localRecords, uses, { inner, outer });
			for (const root of group) modules.stableRoot(root, group, queue, sites, localRecords);
			// Keep checking independent roots of the same class. Promotion
			// accounts for all aliases and rejects any rebinding of that root.
		}
		const projected = [], helpers = new Set();
		const localSites = new Map(sites);
		for (const [param, { helper, literals }] of helpersByParam) {
			helpers.add(param);
			for (const read of helper.plan.reads.keys()) localSites.delete(read);
			if (helper.plan.signature) signatures.set(helper.plan.decl, helper.plan.signature);
			for (const call of helper.calls) {
				if (literals.has(call)) {
					fieldCalls.set(call, { ...helper.plan, literalKeys: literals.get(call) });
					continue;
				}
				if (!helper.plan.signature) fieldCalls.set(call, helper.plan);
				projected.push([call, helper.plan]);
			}
		}
		for (const [site, plan] of methodPlans) {
			for (const read of plan.reads.keys()) localSites.delete(read);
			fieldCalls.set(site, plan);
			projected.push([site, plan]);
		}
		if (factory) layouts.set(factory, layout);
		else if (!plans.size) for (const decl of group) layouts.set(inner(decl.initializer), layout);
		if (!calls.size && !params.size && !observesPrototype && !factory &&
			shape.every(([, kind]) => kind !== 13)) {
			// Every alias is accounted for. Equality and capture still
			// require a real owner, but neither exposes its property table.
			for (const decl of group) {
				const site = inner(decl.initializer);
				if (plans.has(site)) closed.add(site);
				sealed.add(site);
			}
			for (const site of replacements) sealed.add(site);
		}
		if (calls.size === methodPlans.size) {
			// A derived data constructor also has an ordered copy plan.
			// If preceding statements can call a hoisted function before the
			// declaration, require a full, initialized private caller chain.
			const type = plans.size && compiler.resolveSymbol(literal.expression)?.valueDeclaration;
			if (!plans.size || type && group.every(decl => decl.getSourceFile() === type.getSourceFile()) &&
				(dataClass(type, true) && type.parent.statements.every(stmt => stmt.pos >= type.pos || inert(stmt)) ||
					group.every(decl => compiler.classInitialized?.(inner(decl.initializer), type)))) {
				for (const [owner, local] of promoteMachineGroup(compiler, group, shape,
					queue.filter(decl => !helpers.has(decl)), localSites, uses, projected, factory)) {
					if (!factory) layouts.set(local.node, layout);
					localRecords.set(owner, local);
				}
			}
		}
		if (!replaced && !calls.size && !params.size && !observesPrototype)
			modules.plan(group, queue, sites, shape, factory);
		for (const [access, desc] of sites) fields.set(access, desc);
	}
	for (const group of machineRecordGroups(compiler, roots, uses)) prove(group);
	// A factory with side effects can still produce a unique module owner.
	// Keep the call intact and share only its independently verified result.
	const moduleFactories = new Set();
	for (const decl of candidates) {
		const call = inner(decl.initializer);
		if (!ts.isCallExpression(call)) continue;
		const literal = moduleFactoryLiteral(compiler, decl, call, uses, inner);
		if (!literal) continue;
		moduleFactories.add(literal);
		prove([decl], literal);
	}
	for (const [group, factory] of machineRecordFactories(compiler, uses))
		if (!moduleFactories.has(factory)) prove(group, factory);
	// Escapes invalidate whole-owner assumptions but cannot change how a
	// plain copy-only constructor initializes the record. Keep its real
	// prototype and use ordinary property operations for unproved accesses.
	for (const node of allocations) {
		if (constructors.has(node)) continue;
		const plan = planFor(node);
		if (plan && (plan.fields.length <= 8 || plan.fields.some(([, kind]) => kind === 13))) {
			constructors.set(node, plan.fields);
			inputs.set(node, plan.inputs);
		}
	}
	machineFamilies(compiler, {
		classes, constructors, classUses, fields, uses, binding, inner, outer, keyOf, chainRead, field: checkField,
	});
	const markBranded = brandLayouts(compiler, constructors, closed, sealed, brands, plans);
	if (retained) {
		retained.finish({
			methodSites, fieldMethods, managedFields, scalar: retainedArguments(compiler, uses),
			shareOwner: modules.share,
			reserveRoots: nodes => [...nodes].every(node => reserveLayout(compiler, plans.get(node).fields)),
			markBranded,
		});
		for (const node of closed) {
			// A record with an effect in its arguments already has its own plan.
			const plan = plans.get(node);
			if (!plan) continue;
			constructors.set(node, plan.fields);
			inputs.set(node, plan.inputs);
		}
		// The managed slot belongs to the same fully checked set of
		// constructors as the unboxed fields. Keep its traced representation.
		for (const [site, { key }] of managedFields) fields.set(site, { key, kind: 13 });
	}
	const replaced = new Set();
	for (const { node, replacements } of localRecords.values()) {
		// A carried binding needs the layout even if its local copies
		// disappear. In particular its seed may be a shared module object.
		if (!replacements && ts.isNewExpression(node)) replaced.add(node);
	}
	// Reading a field of a fresh copy-only instance cannot expose its owner.
	// Dropping that owner also needs the family's prototype and TDZ proof.
	const immediateReads = new Map();
	for (const node of allocations) {
		const target = outer(node), access = target.parent, key = keyOf(access);
		if (!key || access.expression !== target || ts.isAssignmentTarget(outer(access))) continue;
		const plan = planFor(node), kind = plan?.fields.find(([name]) => name === key)?.[1];
		if (!kind || !checkField(access, key, kind) || !reserveLayout(compiler, plan.fields)) continue;
		constructors.set(node, plan.fields);
		inputs.set(node, plan.inputs);
		fields.set(access, { key, kind });
		closed.add(node);
		if (!plan.fields.some(([, k]) => k === 13)) sealed.add(node);
	}
	// Walk the whole private alias component for relays, returned owners
	// and multiple parameters. Widths come from converted producers and
	// original lvalues, never from a structural annotation alone.
	const projected = argumentLayouts(compiler, {
		uses, fields, managedFields, sealed, constructors, closed, localRecords, projections: fieldCalls,
		binding, inner, outer, keyOf, chainRead, asserted, scalar, markBranded, methodSites,
		kindOf: (type, node) => node && machineFieldKind(compiler, node, false) || compiler.primitiveLanguage.typeKind(type),
		shape(node) {
			let shape;
			if (ts.isNewExpression(node)) {
				const plan = planFor(node);
				if (!plan) return;
				plans.set(node, plan);
				shape = plan.fields;
			} else if (ts.isObjectLiteralExpression(node) && !compiler.collectionLanguage?.protocol.inlineSources.has(node)) {
				shape = recordFields(compiler, node, true, true);
			}
			if (shape) return new Map(shape);
		},
		machineSlots: {
			checkField,
			publish(origins) {
				const reserved = [...origins].map(([node, own]) => [node, reserveLayout(compiler, [...own])]);
				if (reserved.some(([, layout]) => !layout)) return false;
				for (const [node, layout] of reserved) {
					if (ts.isObjectLiteralExpression(node)) layouts.set(node, layout);
					else {
						const plan = plans.get(node);
						constructors.set(node, plan.fields);
						inputs.set(node, plan.inputs);
					}
				}
				return true;
			},
		},
	});
	for (const [site, plan] of projected.fieldMethods) fieldMethods.set(site, plan);
	for (const [fn, signature] of projected.signatures) if (!signatures.has(fn)) signatures.set(fn, signature);
	// A helper that also receives an opaque object must retain its general
	// calling convention. A fresh literal consumed exactly once can still
	// use its own checked field at this site. Never publish a new signature
	// or make any assumption about the helper's remaining callers.
	const projectedCounts = new Map();
	for (const { decl } of fieldCalls.values()) projectedCounts.set(decl, (projectedCounts.get(decl) ?? 0) + 1);
	for (const [literal, [root]] of roots) {
		if (!ts.isObjectLiteralExpression(literal) || layouts.has(literal) || localRecords.has(root) ||
			!(root.parent.flags & ts.NodeFlags.Const) || exported(root.parent.parent) ||
			compiler.collectionLanguage?.protocol.inlineSources.has(literal)) continue;
		const symbol = compiler.resolveSymbol(root.name), refs = uses.get(symbol);
		if (symbol?.declarations?.length !== 1 || refs?.length !== 1) continue;
		const [arg] = refs, call = arg.parent;
		if (!ts.isCallExpression(call) || fieldCalls.has(call) || compiler.methodForwarders?.has(call)) continue;
		const shape = recordFields(compiler, literal, false);
		const plan = shape && projection(compiler, call, arg, new Map(shape));
		if (!plan || signatures.has(plan.decl) || compiler.asyncLanguage.namedValues.has(plan.decl)) continue;
		const count = projectedCounts.get(plan.decl) ?? 0;
		if (count >= 2) continue;
		const layout = reserveLayout(compiler, shape);
		if (!layout) continue;
		projectedCounts.set(plan.decl, count + 1);
		layouts.set(literal, layout);
		fieldCalls.set(call, plan);
	}
	// A local receiver can disappear only when the whole method family uses
	// verified machine operands and promoteRecord will bind it in this frame.
	const eligible = candidates.filter(root => {
		const block = root.parent.parent.parent;
		if (!ts.isBlock(block) || !(root.parent.flags & ts.NodeFlags.BlockScoped)) return false;
		// A local in a nested block (including a loop body) is initialized
		// afresh on every entry. The alias proof independently rejects any
		// reference that can survive this activation or precede the binding.
		const fn = ts.findAncestor(block, n => ts.isFunctionLike(n) || ts.isClassLike(n));
		return fn && (ts.isFunctionDeclaration(fn) && ts.isSourceFile(fn.parent) &&
			compiler.graph.functions.has(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) ||
			ts.isMethodDeclaration(fn));
	});
	const receivers = scalarReceivers(compiler, { localRecords, methodSites }, eligible, uses, {
		scalar, privateScalar: projected.privateScalar, chainRead, planFor, outer, asserted,
		kindOf: (type, node) => node && machineFieldKind(compiler, node, false) || compiler.primitiveLanguage.typeKind(type),
	});
	for (const plan of receivers.values()) for (const node of plan.stores.values()) replaced.add(node);
	const { erased, layouts: erasedLayouts } = eraseDataClasses(compiler, classUses,
		constructors, closed, classes, brands, replaced);
	function immediate(site, shape) {
		const target = outer(site), access = target.parent, key = keyOf(access);
		if (!shape || shape.length > 8 || !key || access.expression !== target ||
			ts.isAssignmentTarget(outer(access))) return;
		const index = shape.findIndex(([name]) => name === key);
		if (index < 0 || !checkField(access, key, shape[index][1])) return;
		// Managed slots preserve identity via ordinary moves. Scalar fields
		// must have exact producers, including conversions at the boundary.
		const args = inputs.get(site);
		if (args && !shape.every(([, tag], i) => tag === 13 || scalar(args[i]) === tag)) return;
		immediateReads.set(access, { site, index, shape });
	}
	for (const [site, layout] of erasedLayouts) {
		layouts.set(site, layout);
		immediate(site, constructors.get(site));
	}
	for (const site of temporaries) {
		if (compiler.collectionLanguage?.protocol.inlineSources.has(site)) continue;
		immediate(site, recordFields(compiler, site, true, true));
	}
	// The slots of object patterns that read a direct field.
	const slots = new Map();
	// Records that several literals make and that lists, fields and helpers
	// hold. Every place that can hold one is in its site, so each access
	// names a data property of the one common shape.
	for (const site of compiler.libraryLanguage.machineLists.flow?.sites ?? []) {
		const literals = site.records, accesses = site.accesses ?? [];
		if (!literals || site.open || site.instances || site.literals || site.results || site.typed ||
			accesses.some(access => fields.has(access) || immediateReads.has(access)) ||
			literals.some(node => layouts.has(node) || compiler.collectionLanguage?.protocol.inlineSources.has(node) ||
				roots.get(node)?.some(decl => localRecords.has(decl)))) continue;
		const shapes = literals.map(node => recordFields(compiler, node, true, true));
		if (!shapes[0] || shapes.some(shape => shape?.length !== shapes[0].length ||
			shape.some(([key, kind], i) => key !== shapes[0][i][0] || kind !== shapes[0][i][1]))) continue;
		const own = new Map(shapes[0]), direct = accesses.filter(access => checkField(access, keyOf(access), own.get(keyOf(access)), true));
		// A store of another kind changes the layout of the object.
		if (accesses.some(access => ts.isAssignmentTarget(outer(access)) && !direct.includes(access))) continue;
		const layout = reserveLayout(compiler, shapes[0]);
		if (!layout) continue;
		for (const node of literals) layouts.set(node, layout);
		for (const access of direct) fields.set(access, { key: keyOf(access), kind: own.get(keyOf(access)) });
		const taken = (site.patterns ?? []).flatMap(patternSlots);
		if (!site.isMixed) for (const [slot, key] of taken) if (own.has(key)) slots.set(slot, { key, kind: own.get(key) });
		if (!site.general && direct.length === accesses.length && taken.every(([slot]) => slots.has(slot)) && shapes[0].every(([, kind]) => kind !== 13))
			for (const node of literals) sealed.add(node);
	}
	const { flow } = compiler.libraryLanguage.machineLists;
	if (flow) instanceFields(compiler, flow.sites, { classes, planFor, checkField, fields, slots, constructors, inputs, methodSites, erased, unrun, starts, running, discarded,
		runs: new ConstructorRuns(compiler, { records: classes.records, classUses, families: classes.families, kindOf, scalar, validKey, keyOf }),
		reserve: shape => reserveLayout(compiler, shape), keyOf, outer, unwrap: flow.unwrap, uses });
	// The record of these patterns cannot be missing, so nothing tests it first.
	const present = new Set();
	if (!compiler.graph.files.some(file => file.flags & ts.NodeFlags.JavaScriptFile)) for (const site of flow?.sites ?? [])
		if (!site.open && !site.late && !site.isMixed) for (const pattern of site.patterns ?? [])
			if (slots.has(patternSlots(pattern)[0]?.[0])) present.add(pattern);
	shareConstViews(compiler, candidates, uses, chainRead, outer, modules.share);
	const heap = { signatures, immediateReads, ...modules.bindings };
	planModuleViews(compiler, heap, uses, heap.moduleViews);
	const projections = projectClasses(compiler, { fields, layouts, sealed, erased }, {
		classUses, uses, scalar, inert, keyOf, chainRead, outer,
		kindOf: (_type, access) => machineFieldKind(compiler, access, false),
		exactCopy: (node, kind) => scalar(node) === kind && machineFieldKind(compiler, node, false) === kind,
		stableWrite: (target, kind) => checkField(inner(target), keyOf(inner(target)), kind),
	});
	// Missing optional roots are explicit undefined values. Keep this
	// fallback separate from projections whose inputs must all be AST nodes.
	const defaultedConstructor = site => planFor(site, false, true);
	// A field that starts as undefined is no slot that always holds an object.
	const shapes = new Map([...starts].map(([node, plan]) => [node, plan.fields.map(({ key, kind, isLate }) => [key, isLate ? undefined : kind])]));
	const common = commonFields(compiler, flow?.sites ?? [], { fields, slots, constructors: new Map([...constructors, ...shapes]), layouts, keyOf });
	return { fields, slots, presentPatterns: present, common, constructors, inputs, layouts, unrun, starts, running, discarded, methodSites, localRecords, fieldCalls, erased, copiedCaptures, projections,
		defaultedConstructor,
		...heap,
		sealed, fieldMethods, scalarReceivers: receivers, caches: projected.caches, repeatedOwners: repeatedOwners(compiler, uses),
		retainedLoops: retained?.loops, taggedItems: retained?.tagged,
		temporarySites: temporarySites(compiler, candidates, uses) };
}

// A layout is only an allocation hint. FIELD_GET/SET additionally require a
// closed family of concrete allocations, stable data descriptors and exact
// values on every write. Never derive that proof from a structural annotation.
export function typedHeapSites(compiler, classes) {
	const { checker, primitiveLanguage: primitive } = compiler;
	const fields = new Map(), constructors = new Map(), uses = new Map(), roots = [], allocations = [];
	const classUses = new Map(), closed = new Set(), literalCallbacks = [];
	function kindOf(type) {
		return primitive.typeKind(type) || (numericRepresentation(type).like ? NUMBER :
			type.flags & ts.TypeFlags.BooleanLike ? BOOL : 0);
	}
	const inputs = new Map(), moduleFields = new Map(), sharedInstances = new Map();
	function visit(node) {
		node = compiledNode(compiler, node);
		if (!node) return;
		if (ts.isNewExpression(node)) allocations.push(node);
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
			(node.expression.name.text === 'map' || node.expression.name.text === 'reduce') &&
			ts.isArrayLiteralExpression(node.expression.expression)) literalCallbacks.push(node);
		if (binding(node) && node.initializer && !ts.isIdentifier(inner(node.initializer))) roots.push(node);
		if (ts.isIdentifier(node)) {
			// resolveSymbol follows the value side of shorthand properties too.
			const symbol = compiler.resolveSymbol(node);
			const decl = symbol?.valueDeclaration;
			if (decl && ts.isClassDeclaration(decl) && decl.name !== node && !ts.isTypeReferenceNode(node.parent)) {
				if (!classUses.has(decl)) classUses.set(decl, []);
				classUses.get(decl).push(node);
			}
			if (decl && decl.name !== node && (binding(decl) || ts.isParameter(decl) ||
				ts.isFunctionDeclaration(decl) && compiler.graph.functions.has(decl))) {
				if (!uses.has(symbol)) uses.set(symbol, []);
				uses.get(symbol).push(node);
			}
		}
		ts.forEachChild(node, visit);
	}
	for (const file of compiler.graph.files) visit(file);

	// Trace values, including loop counters, back to concrete scalar producers.
	// An assignment through a destructuring target, a parameter or a call with
	// only an annotated result does not provide that evidence.
	const scalars = new Map();
	function scalar(expr, depth = 0) {
		if (depth > 64) return 0;
		const node = inner(expr);
		if (ts.isNumericLiteral(node)) return primitive.context(node) || NUMBER;
		if (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) return BOOL;
		if (ts.isCallExpression(node)) {
			const symbol = checker.getSymbolAtLocation(node.expression);
			return primitive.trusted(symbol) ? primitive.nameKind(symbol.name) : 0;
		}
		if (ts.isPrefixUnaryExpression(node)) {
			if (node.operator === K.ExclamationToken) return BOOL;
			if (node.operator === K.MinusToken || node.operator === K.PlusToken) {
				const kind = scalar(node.operand, depth + 1);
				return kind === NUMBER ? primitive.context(node) || NUMBER : kind;
			}
		}
		if (!ts.isIdentifier(node)) return 0;
		const symbol = compiler.resolveSymbol(node), decl = symbol?.valueDeclaration;
		if (!decl || !binding(decl) || !decl.initializer) return 0;
		if (scalars.has(symbol)) return scalars.get(symbol);
		scalars.set(symbol, 0);
		const kind = scalar(decl.initializer, depth + 1);
		if (!kind || kind !== kindOf(checker.getTypeAtLocation(decl.name))) return 0;
		for (const use of uses.get(symbol) ?? []) {
			const target = outer(use);
			// A widened assertion may be the actual assignment target.
			if (asserted(target.parent) || ts.isAssignmentTarget(target) && !stableWrite(target, kind, depth)) return 0;
		}
		scalars.set(symbol, kind);
		return kind;
	}
	function shape(node, receiver, previous) {
		const own = new Map();
		if (ts.isObjectLiteralExpression(node)) {
			for (const field of node.properties) {
				if (!(ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) ||
					!(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) return;
				const key = field.name.text;
				if (!validKey(key) || own.has(key)) return;
				own.set(key, scalar(ts.isPropertyAssignment(field) ? field.initializer : field.name));
			}
		} else if (constructors.has(node)) {
			for (const [index, [key, kind]] of constructors.get(node).entries()) {
				const value = inputs.get(node)[index];
				const actual = receiver ? nextFieldKind(compiler, value, receiver, previous, { scalar, inner, keyOf }) : scalar(value);
				own.set(key, actual === kind ? kind : 0);
			}
		}
		if (own.size) return own;
	}
	function stableWrite(target, kind, depth = 0, source = scalar) {
		const parent = target.parent;
		if (update(parent)) return kind !== BOOL;
		// In an assignment pattern, x = fallback gets its actual value from
		// the destructured source. A numeric fallback alone proves nothing.
		if (!ts.isBinaryExpression(parent) || parent.left !== target || ts.isAssignmentTarget(parent)) return false;
		const op = parent.operatorToken.kind;
		return (op === K.EqualsToken || kind !== BOOL && [K.PlusEqualsToken, K.MinusEqualsToken,
			K.AsteriskEqualsToken, K.SlashEqualsToken, K.PercentEqualsToken].includes(op)) &&
			source(parent.right, depth + 1) === kind;
	}
	// A sealed body has no prototype or dynamic property table. Every alias
	// must use exact scalar field operations, even on optional reads.
	const sealed = new Set(), localRecords = new LocalRecords(compiler), projections = new Map(), counts = new Map();
	function prove(root) {
		const init = inner(root.initializer);
		const factory = ts.isCallExpression(init) && moduleFactoryLiteral(compiler, root, init, uses, inner);
		const own = shape(factory || init);
		if (!own) return;
		const pending = [root], seen = new Set(), sites = [], instances = [factory || init];
		const projected = [], localReads = [];
		// A local record can contain references without becoming a heap
		// layout. Keep the original reference in its own rooted register,
		// only for a plain literal with no replacement of that slot.
		const literal = instances[0], refs = new Map();
		// Managed class fields have a known own data descriptor but no
		// scalar proof. Keep normal access here. A full alias proof may later
		// select a rooted field operation once every layout is reserved.
		const managed = new Set(), managedSites = [];
		for (const [key, kind] of constructors.get(literal) ?? []) if (kind === 13) managed.add(key);
		if (ts.isObjectLiteralExpression(literal) && own.size <= 8) {
			for (const field of literal.properties) {
				if (own.get(field.name.text) || !ts.isPropertyAssignment(field)) continue;
				const value = inner(field.initializer);
				if (ts.isStringLiteralLike(value)) refs.set(field.name.text, 'text');
				else if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) ||
					ts.isNewExpression(value) && compiler.bufferLanguage?.isType(checker.getTypeAtLocation(value)))
					refs.set(field.name.text, 'object');
			}
		}
		// A private module owner can keep references to existing values,
		// including shorthand fields. A managed slot always holds the
		// original Value, even if it came from a call or an alias.
		const rootSymbol = compiler.resolveSymbol(root.name);
		const shared = own.size <= 64 && root.parent.flags & ts.NodeFlags.Const &&
			ts.isVariableStatement(root.parent.parent) && ts.isSourceFile(root.parent.parent.parent) &&
			(compiler.asyncLanguage.captured.has(rootSymbol) || uses.get(rootSymbol)?.some(read => {
				const alias = outer(read).parent;
				return binding(alias) && ts.isSourceFile(alias.parent.parent.parent);
			}));
		if (factory && !shared) return;
		const managedType = type => type.flags & (ts.TypeFlags.Object | ts.TypeFlags.StringLike) ||
			factory && (type.isUnion() ? type.types.every(managedType) : type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined));
		const checked = new Set(), dependents = factory && new Map();
		if (shared) for (const [key, kind] of constructors.get(literal) ?? []) {
			if (kind !== 13 && !own.get(key)) checked.add(key);
		}
		if (shared && ts.isObjectLiteralExpression(literal)) for (const field of literal.properties) {
			const key = field.name.text;
			if (own.get(key)) continue;
			const value = ts.isPropertyAssignment(field) ? field.initializer : field.name;
			const type = checker.getTypeAtLocation(value);
			if (kindOf(type)) checked.add(key);
			else if (managedType(type)) managed.add(key);
		}
		let observesPrototype = false, closedTests = true;
		let exact = [...own.values()].every(Boolean);
		for (const decl of pending) {
			if (ts.isVariableStatement(decl.parent.parent) &&
				decl.parent.parent.modifiers?.some(m => m.kind === K.ExportKeyword)) return;
			const symbol = compiler.resolveSymbol(decl.name);
			if (symbol?.declarations?.length !== 1 || seen.has(symbol)) return;
			seen.add(symbol);
			for (const use of uses.get(symbol) ?? []) {
				const target = outer(use), access = target.parent;
				if (binding(access) && access.initializer === target) {
					pending.push(access);
					continue;
				}
				// A reassigned local may be a different instance on each pass.
				// Require another fresh allocation with the same own fields.
				if (ts.isBinaryExpression(access) && access.left === target && access.operatorToken.kind === K.EqualsToken &&
					ts.isExpressionStatement(access.parent)) {
					instances.push(inner(access.right));
					const other = shape(inner(access.right), symbol, own);
					if (!other || other.size !== own.size) return;
					for (const [key, kind] of own) if (other.get(key) !== kind) return;
					continue;
				}
				if (ts.isBinaryExpression(access)) {
					const op = access.operatorToken.kind;
					if (op === K.InstanceOfKeyword && compiler.classGuards?.get(access)?.value === undefined) {
						observesPrototype = true;
						if (access.left !== target || !compiler.classGuards?.has(access)) closedTests = false;
					}
					if (op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken || op === K.InstanceOfKeyword) continue;
				}
				if (ts.isCallExpression(access)) {
					const plan = projection(compiler, access, target, own);
					if (!plan || (counts.get(plan.decl) ?? 0) + projected.length >= 2) return;
					projected.push([access, plan]);
					continue;
				}
				const key = keyOf(access);
				if (!key || access.expression !== target) return;
				if (!own.has(key)) {
					const method = methodSites.get(access)?.method, call = access.parent;
					if (!method || !ts.isCallExpression(call) || call.expression !== access ||
						(counts.get(method) ?? 0) + projected.length >= 2) return;
					const plan = methodProjection(compiler, call, method, target, own, scalar);
					if (!plan) return;
					projected.push([call, plan]);
					continue;
				}
				const property = outer(access), parent = property.parent;
				if (asserted(parent) ||
					ts.isDeleteExpression(parent) || ts.isCallExpression(parent) && parent.expression === property ||
					ts.isTaggedTemplateExpression(parent) && parent.tag === property) return;
				const kind = own.get(key);
				if (!kind) {
					const managedField = managed.has(key) || checked.has(key);
					const ref = refs.get(key);
					if ((managedField || ref && !ts.isAssignmentTarget(property)) && !chainRead(access)) {
						const type = checker.getTypeAtLocation(target), field = checker.getPropertyOfType(type, key);
						if (!type.isUnion() && compiler.libraryLanguage.object(type) && !compiler.libraryLanguage.array(type) &&
							field && !(field.flags & ts.SymbolFlags.Optional)) {
							const actual = checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration ?? access);
							if (managedField) {
								if (checked.has(key) ? kindOf(actual) : !kindOf(actual) && managedType(actual))
									managedSites.push([access, { key }]);
							} else if (actual.flags & (ref === 'text' ? ts.TypeFlags.StringLike : ts.TypeFlags.Object))
								localReads.push([access, { key }]);
						}
					}
					continue;
				}
				if (ts.isAssignmentTarget(property) && !stableWrite(property, kind)) {
					const sources = factory && fixedFieldSources(compiler, property, kind, rootSymbol, own);
					if (sources) {
						for (const from of sources) {
							if (from === key) continue;
							if (!dependents.has(from)) dependents.set(from, new Set());
							dependents.get(from).add(key);
						}
					} else {
						// A parameter or call may supply only an annotation.
						if (!shared || !ts.isBinaryExpression(parent) || parent.left !== property ||
							ts.isAssignmentTarget(parent)) return;
						checked.add(key);
						exact = false;
					}
				}
				const type = checker.getTypeAtLocation(target), field = checker.getPropertyOfType(type, key);
				if (chainRead(access) || type.isUnion() || !field || field.flags & ts.SymbolFlags.Optional ||
					!compiler.libraryLanguage.object(type) || compiler.libraryLanguage.array(type) ||
					kindOf(checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration ?? access)) !== kind) {
					exact = false;
					continue;
				}
				sites.push([access, { key, kind }]);
			}
		}
		if (!checked.size && instances.length === 1 && managedSites.length) {
			const origins = new Map([[literal, own]]);
			for (const [, field] of managedSites) field.origins = origins;
		}
		if (checked.size) {
			if (instances.length !== 1 || projected.length || observesPrototype) return;
			// Every callback can revisit earlier reads. Follow copies after
			// gathering all writes, including later nonlocal writes. Set
			// iteration visits newly added keys once, even through cycles.
			if (dependents) for (const from of checked)
				for (const to of dependents.get(from) ?? []) checked.add(to);
			let remaining = 0;
			for (const site of sites) {
				const [access, { key }] = site;
				if (checked.has(key)) managedSites.push([access, { key }]);
				else sites[remaining++] = site;
			}
			sites.length = remaining;
		}
		if (factory) {
			// A return site belongs to the factory, not the startup frame.
			// Never promote it unless all calls and all result uses are closed.
			if (instances.length !== 1 || projected.length || observesPrototype ||
				![...own].every(([key, kind]) => kind || managed.has(key) || checked.has(key))) return;
			const directSites = [...sites, ...managedSites];
			const owner = moduleOwner(compiler, root, pending, directSites, uses,
				{ inner, outer, chainRead, importers: true });
			if (!owner) return;
			for (const [access, field] of sites) fields.set(access, field);
			if (exact) sealed.add(factory);
			sharedInstances.set(root, { node: factory, pending, directSites, managedSites, mixedClass: !exact, owner });
			return;
		}
		for (const [access, field] of sites) fields.set(access, field);
		for (const [call, plan] of projected) {
			projections.set(call, plan);
			counts.set(plan.decl, (counts.get(plan.decl) ?? 0) + 1);
		}
		if (exact && !observesPrototype && instances.length > 1 && own.size <= 8)
			carriedClasses(compiler, root, pending, sites, localRecords, uses, { inner, outer });
		// A block-local record can share its field slots with aliases in
		// this activation. Count the reference that initializes each alias
		// and reject identity tests, constructor escapes and rebinding.
		// A `try` changes nothing. An error leaves the registers alone, a
		// store writes its field last and a finalizer is emitted once.
		const references = uses.get(compiler.resolveSymbol(root.name)) ?? [];
		// Scalar replacement requires a single activation. Shared instances
		// retain an actual layout and pass their reference to proven consumers.
		// A mixed constructor can use ordinary rooted registers as long
		// as every actual use is accounted for. The managed fields stay
		// in their original slots, even when a later assignment replaces one.
		const mixedClass = (managed.size || checked.size) &&
			[...own].every(([key, kind]) => kind || managed.has(key) || checked.has(key));
		const directSites = mixedClass ? [...sites, ...managedSites] : sites;
		const hasWrites = directSites.some(([site]) => ts.isAssignmentTarget(outer(site)));
		if ((exact || mixedClass) && !observesPrototype && instances.length === 1 &&
			directSites.length && root.parent.flags & ts.NodeFlags.Const &&
			ts.isVariableStatement(root.parent.parent) && ts.isSourceFile(root.parent.parent.parent)) {
			if (shared && pending.some(decl => compiler.asyncLanguage.captured.has(compiler.resolveSymbol(decl.name)))) {
				sharedInstances.set(root, { node: literal, pending, directSites, managedSites, mixedClass });
			} else if (own.size <= 8 && hasWrites && pending.length === 1 &&
				references.length === directSites.length &&
				directSites.every(([access]) => access.getSourceFile() === root.getSourceFile() && access.pos >= root.end &&
				ts.isIdentifier(access.expression) && !ts.findAncestor(access, parent =>
					ts.isFunctionLike(parent) || ts.isClassLike(parent))))
				moduleFields.set(root, { node: instances[0], keys: [...own.keys()], sites: directSites });
		}
		const localSites = localReads.length ? [...directSites, ...localReads] : directSites;
		// All recorded reads and writes must be accounted for. Never add
		// reference slots to the scalar-only heap fallback.
		if ((exact || mixedClass || localReads.length && [...own].every(([key, kind]) => kind || refs.has(key))) &&
			!observesPrototype && instances.length === 1 && own.size <= 8 && references.length &&
			ts.isVariableStatement(root.parent.parent) && ts.isBlock(root.parent.parent.parent)) {
			const owner = ts.findAncestor(root, ts.isFunctionLike);
			const local = node => ts.findAncestor(node, parent => ts.isFunctionLike(parent) || ts.isClassLike(parent)) === owner;
			let count = 0;
			// Each link was discovered only through an initializer that reads
			// the previous binding. A let is eligible only without rebinding.
			// Prove initialization order separately for each alias, including
			// declarations sharing a statement or inside a nested loop.
			const stable = decl => {
				const symbol = compiler.resolveSymbol(decl.name);
				const reads = uses.get(symbol) ?? [];
				count += reads.length;
				return ts.isVariableStatement(decl.parent.parent) && ts.isBlock(decl.parent.parent.parent) &&
					local(decl) && !compiler.asyncLanguage.captured.has(symbol) &&
					reads.every(read => read.pos >= decl.end && !ts.isAssignmentTarget(outer(read)) && local(read));
			};
			if (owner && !owner.asteriskToken &&
				pending.every(stable) && count === localSites.length + projected.length + pending.length - 1 &&
				localSites.every(([access]) => ts.isIdentifier(access.expression)))
				localRecords.set(root, { node: instances[0], keys: [...own.keys()], sites: localSites, projected,
					aliases: pending.slice(1) });
		}
		if (observesPrototype && closedTests && exact) markBranded(instances);
		if (!observesPrototype) for (const node of instances) {
			if (constructors.has(node)) closed.add(node);
			if (exact) sealed.add(node);
		}
	}
	const planFor = constructorPlans(compiler, classes, classUses, kindOf, scalar, validKey);
	for (const node of allocations) {
		const plan = planFor(node);
		if (!plan) continue;
		constructors.set(node, plan.fields);
		inputs.set(node, plan.inputs);
	}
	const copiedCaptures = copiedScalarCaptures(compiler, uses, scalar);
	const numberProducer = node => scalar(node) === NUMBER;
	// A proven primitive index also has a numeric property spelling. Keep
	// this proof separate from dense lists, which require actual Numbers.
	const numericKeyProducer = node => {
		const kind = scalar(node);
		return kind > 0 && kind <= NUMBER;
	};
	const retained = constructors.size && retainedClasses(compiler, roots, {
		constructors, inner, outer, asserted, keyOf, chainRead, kindOf, stableWrite, shape, uses, fields, closed, sealed,
	});
	const methodSites = directMethodSites(compiler, classes.records, numericKeyProducer, retained?.receivers, classes.families);
	const brands = new Map(), markBranded = brandLayouts(compiler, constructors, closed, sealed, brands);
	for (const root of roots) prove(root);
	const managedFields = new Map(), moduleReceivers = new Map(), sharedRecords = new Set();
	const { signatures, caches, fieldMethods, privateScalar } = argumentLayouts(compiler, {
		uses, fields, managedFields, sharedRecords, sealed, constructors, closed, markBranded, localRecords, projections, methodSites, binding, inner, outer,
		keyOf, shape, scalar, kindOf, chainRead, asserted, stableWrite, inputs,
		constructorFor: producer => constructorPlans(compiler, classes, classUses, kindOf, producer, validKey),
	});
	function shareOwner(symbol, direct) {
		copiedCaptures.add(symbol);
		for (const fn of direct) {
			if (!moduleReceivers.has(fn)) moduleReceivers.set(fn, new Set());
			moduleReceivers.get(fn).add(symbol);
		}
	}
	if (retained) retained.finish({ managedFields, shareOwner, methodSites, fieldMethods, markBranded, scalar: privateScalar });
	// Only unobservable storage may lose Array's holes and named properties.
	// All aliases must retain the same plain number element type. A cast,
	// opaque callback, spread, export or use by a reflective API cancels the whole
	// allocation. Check scalar provenance independently of the declaration.
	const lists = new Set(), listLoops = new Set(), listMaps = new Set(), listReductions = new Set(), listPops = new Set(), listPushes = new Set();
	function registerCallback(call) {
		if (call.expression.name.text === 'reduce') {
			listReductions.add(call);
			return;
		}
		listMaps.add(call);
		// An immediately consumed map result cannot escape or acquire holes.
		const access = outer(call).parent;
		if (ts.isPropertyAccessExpression(access) && access.name.text === 'reduce' && !chainRead(access) &&
			ts.isCallExpression(access.parent) && access.parent.expression === access &&
			numberCallback(compiler, access.parent, numberProducer)) {
			lists.add(call);
			listReductions.add(access.parent);
		}
	}
	function denseLiteral(node) {
		return ts.isArrayLiteralExpression(node) && node.elements.every(item => scalar(item) === NUMBER);
	}
	function proveNumberList(root) {
		const literal = inner(root.initializer);
		if (!listMaps.has(literal) && !denseLiteral(literal)) return;
		const aliases = [root], seen = new Set(), loops = [], callbacks = [], pops = [], pushes = [];
		// A nested push of the same list also produces an ordinary Number.
		// Delay membership checking until the complete alias set is known.
		const required = new Set();
		function numeric(value, depth = 0) {
			if (depth > 16) return false;
			const node = inner(value);
			if (scalar(node) === NUMBER) return true;
			if (ts.isCallExpression(node) && !ts.isOptionalChain(node) &&
				ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'push' &&
				ts.isIdentifier(node.expression.expression)) {
				required.add(compiler.resolveSymbol(node.expression.expression));
				return true;
			}
			return ts.isBinaryExpression(node) &&
				[K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken].includes(node.operatorToken.kind) &&
				!primitive.kind(node) && !primitive.context(node) &&
				numeric(node.left, depth + 1) && numeric(node.right, depth + 1);
		}
		for (const declaration of aliases) {
			if (!(declaration.parent.flags & ts.NodeFlags.Const) ||
				declaration.parent.parent.modifiers?.some(m => m.kind === K.ExportKeyword)) return;
			const type = checker.getTypeAtLocation(declaration.name);
			if (!checker.isArrayType(type) || kindOf(checker.getIndexTypeOfType(type, ts.IndexKind.Number)) !== NUMBER) return;
			const symbol = compiler.resolveSymbol(declaration.name);
			if (symbol?.declarations?.length !== 1 || seen.has(symbol)) return;
			seen.add(symbol);
			for (const use of uses.get(symbol) ?? []) {
				const target = outer(use), access = target.parent;
				if (binding(access) && access.initializer === target) {
					aliases.push(access);
					continue;
				}
				if (ts.isForOfStatement(access) && !access.awaitModifier && access.expression === target) {
					loops.push(access);
					continue;
				}
				if (access.expression !== target || chainRead(access) ||
					!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return;
				const key = keyOf(access), prop = outer(access), parent = prop.parent;
				if (asserted(parent) || ts.isDeleteExpression(parent)) return;
				if (key === 'map' || key === 'reduce') {
					if (!ts.isPropertyAccessExpression(access) || !ts.isCallExpression(parent) || parent.expression !== access ||
						!numberCallback(compiler, parent, numberProducer)) return;
					callbacks.push(parent);
					continue;
				}
				if (key === 'push' || key === 'pop' || key === 'at') {
					if (!ts.isPropertyAccessExpression(access) || !ts.isCallExpression(parent) || parent.expression !== access ||
						parent.arguments.some(ts.isSpreadElement)) return;
					if (key === 'push' && parent.arguments.some(arg => !numeric(arg))) return;
					if (key === 'pop' && !parent.arguments.length && !ts.isOptionalChain(parent)) pops.push(parent);
					if (key === 'push' && parent.arguments.length === 1 && !ts.isOptionalChain(parent)) pushes.push(parent);
					continue;
				}
				if (key !== 'length') {
					if (!ts.isElementAccessExpression(access)) return;
					const index = checker.getTypeAtLocation(access.argumentExpression);
					if (!numericRepresentation(index).like && !primitive.typeKind(index)) return;
				}
				if (ts.isAssignmentTarget(prop) && !(ts.isBinaryExpression(parent) && parent.left === prop &&
					parent.operatorToken.kind === K.EqualsToken && !ts.isAssignmentTarget(parent) && scalar(parent.right) === NUMBER)) return;
			}
		}
		for (const symbol of required) if (!seen.has(symbol)) return;
		lists.add(literal);
		for (const loop of loops) listLoops.add(loop);
		for (const call of pops) listPops.add(call);
		for (const call of pushes) listPushes.add(call);
		for (const call of callbacks) registerCallback(call);
	}
	for (const call of literalCallbacks) {
		const literal = call.expression.expression;
		if (!chainRead(call.expression) && denseLiteral(literal) && numberCallback(compiler, call, numberProducer)) {
			lists.add(literal);
			registerCallback(call);
		}
	}
	for (const root of roots) proveNumberList(root);
	// Include fully projected locals in family liveness. Only an ordinary
	// uncaptured local in a top-level synchronous function is guaranteed to
	// use promoteRecord. Other owners may need the original class binding.
	const receivers = scalarReceivers(compiler, { localRecords, methodSites }, roots, uses,
		{ scalar, privateScalar, kindOf, chainRead, planFor, outer, asserted });
	const projected = new Set();
	for (const [root, plan] of receivers) {
		const block = root.parent.parent.parent;
		if (!ts.isFunctionDeclaration(block.parent) || block !== block.parent.body ||
			!ts.isSourceFile(block.parent.parent) || !compiler.graph.functions.has(block.parent) ||
			!(root.parent.flags & ts.NodeFlags.BlockScoped)) continue;
		for (const node of plan.stores.values()) projected.add(node);
	}
	const heap = { retainedLoops: retained?.loops, taggedItems: retained?.tagged,
		scalarReceivers: receivers, signatures, caches, fieldMethods, constructors, inputs, methodSites, fields, sealed, copiedCaptures, localRecords, moduleFields, fieldCalls: projections, lists, listLoops, listMaps, listReductions, listPops, listPushes, numberProducer,
		...eraseDataClasses(compiler, classUses, constructors, closed, classes, brands, projected) };
	heap.temporarySites = temporarySites(compiler, roots, uses);
	heap.repeatedOwners = repeatedOwners(compiler, uses);
	heap.moduleReceivers = moduleReceivers;
	heap.sharedRecords = sharedRecords;
	heap.literalOwners = [];
	heap.moduleAliases = new Map();
	heap.managedFields = managedFields;
	const views = new Map();
	for (const [root, { node, pending, directSites, managedSites, mixedClass, owner: proven }] of sharedInstances) {
		if (!sealed.has(node) && !mixedClass) continue;
		const owner = proven ?? moduleOwner(compiler, root, pending, directSites, uses, { inner, outer, chainRead });
		if (!owner) continue;
		if (ts.isObjectLiteralExpression(node)) {
			sharedRecords.add(node);
			if (proven && pending.length === 1)
				stableModuleViews(compiler, root, node, directSites, outer, views);
			if (mixedClass && node === root.initializer && pending.slice(1).every(decl =>
				(decl.parent.flags & ts.NodeFlags.Const) && ts.isIdentifier(decl.initializer)))
				heap.literalOwners.push({ root, pending, sites: directSites });
		}
		// A class may keep its prototype for other instances. Reserve this
		// constructor's ordinary layout without erasing the class binding.
		else if (!heap.layouts.has(node) && !reserveLayout(compiler, constructors.get(node))) continue;
		const symbol = compiler.resolveSymbol(root.name);
		for (const [site, field] of managedSites) heap.managedFields.set(site, field);
		shareOwner(symbol, owner.direct);
		for (const alias of pending.slice(1))
			heap.moduleAliases.set(alias, compiler.resolveSymbol(inner(alias.initializer)));
		for (const local of owner.copied) {
			if (ts.isSourceFile(local.valueDeclaration.parent.parent.parent)) shareOwner(local, owner.direct);
			else copiedCaptures.add(local);
		}
	}
	// A scalar mismatch, even in an unread field, can force the entire
	// object into ordinary storage. Prove the complete descriptor at every
	// allocation before selecting a traced slot anywhere in the alias group.
	// Reserve retained constructors without erasing their prototype reads.
	function rootedKeys(origins) {
		let common;
		for (const [node, own] of origins) {
			if (compiler.collectionLanguage?.protocol.inlineSources.has(node)) return;
			const layout = ts.isObjectLiteralExpression(node) ? recordLayout(compiler, node, true, sharedRecords)
				: heap.layouts.get(node) ?? (constructors.has(node) && reserveLayout(compiler, constructors.get(node)));
			if (!layout) return;
			const keys = new Set();
			for (const [key, kind] of layout.recordLayout) {
				if (kind === 13) {
					if (!common || common.has(key)) keys.add(key);
				} else if (own.get(key) !== kind) return;
			}
			if (!keys.size) return;
			common = keys;
		}
		return common;
	}
	const rooted = new Map();
	for (const field of managedFields.values()) {
		const { origins } = field;
		if (!origins) continue;
		if (!rooted.has(origins)) rooted.set(origins, rootedKeys(origins));
		field.rooted = rooted.get(origins)?.has(field.key);
		delete field.origins;
	}
	shareConstViews(compiler, roots, uses, chainRead, outer, shareOwner);
	planModuleViews(compiler, heap, uses, views);
	heap.projections = projectClasses(compiler, heap, {
		classUses, uses, scalar, kindOf, stableWrite, inert, keyOf, chainRead, outer,
	});
	return heap;
}

// A repeated assignment may preserve its current owner only when no read
// can expose the object itself. The initializer and RHS must separately
// prove identical flat data. Never reason from the declared interface.
function repeatedOwners(compiler, uses) {
	const candidates = new Map();
	for (const [symbol, refs] of uses) {
		const decl = symbol.valueDeclaration;
		if (!binding(decl) || !(decl.parent.flags & ts.NodeFlags.Let) || !decl.initializer ||
			(!ts.isCallExpression(decl.initializer) && decl.initializer.kind !== K.NullKeyword) ||
			!ts.isVariableStatement(decl.parent.parent) || !ts.isBlock(decl.parent.parent.parent) ||
			compiler.asyncLanguage.captured.has(symbol) || symbol.declarations?.length !== 1) continue;
		const scope = decl.parent.parent.parent, fn = ts.findAncestor(scope, ts.isFunctionLike);
		if (!fn) continue;
		let rhs;
		const keys = new Set();
		function safe(id) {
			if (id.pos < decl.end || ts.findAncestor(id, ts.isFunctionLike) !== fn) return false;
			const use = id.parent;
			if (ts.isBinaryExpression(use)) {
				const op = use.operatorToken.kind;
				if (op === K.InKeyword) return use.right === id && ts.isStringLiteralLike(use.left);
				if (op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken)
					return (use.left === id ? use.right : use.left).kind === K.NullKeyword;
				if (rhs || use.left !== id || op !== K.EqualsToken || !ts.isExpressionStatement(use.parent) ||
					!ts.isCallExpression(use.right)) return false;
				const parent = ts.findAncestor(use, n => n === scope || ts.isIterationStatement(n));
				if (!parent || parent === scope) return false;
				rhs = use.right;
				return true;
			}
			if (ts.isTypeOfExpression(use)) return true;
			const key = keyOf(use);
			if (!key || use.expression !== id || ts.isOptionalChain(use)) return false;
			const field = outer(use);
			if (ts.isAssignmentTarget(field) || asserted(field.parent) || ts.isDeleteExpression(field.parent) ||
				(ts.isCallExpression(field.parent) && field.parent.expression === field) ||
				(ts.isTaggedTemplateExpression(field.parent) && field.parent.tag === field)) return false;
			keys.add(key);
			return true;
		}
		if (refs.every(safe) && rhs) candidates.set(rhs, { init: decl.initializer, keys: [...keys] });
	}
	return candidates;
}
