// SilicTS module constants. Project license not selected.
import ts from 'typescript';
import { convert, machineType } from './numeric-rules.mjs';

const K = ts.SyntaxKind;
function unparen(node) {
	while (ts.isParenthesizedExpression(node)) node = node.expression;
	return node;
}

// Resolve imported names by binding identity. Only an actual module namespace
// may be read as a dotted name here. Never evaluate or skip an object getter.
export function moduleReference(compiler, node) {
	if (ts.isIdentifier(node)) return compiler.resolveSymbol(node);
	if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.expression) &&
		compiler.checker.getSymbolAtLocation(node.expression)?.declarations?.some(ts.isNamespaceImport))
		return compiler.resolveSymbol(node);
}

// Static resource arithmetic uses JS numbers. Ordinary expressions involving
// a native literal must retain width, rounding and wrapping at each step.
export function readsModuleLiteral(compiler, node) {
	const seen = new Set();
	function read(child, depth) {
		if (depth > 64 || compiler.modulePropertyReads?.get(child)?.primitive) return true;
		const member = compiler.enumLanguage?.constantValue(child);
		if (member) return typeof member.value !== 'string';
		const symbol = moduleReference(compiler, child);
		if (symbol) {
			const literal = compiler.moduleLiterals?.get(symbol);
			if (literal !== undefined && literal !== null && typeof literal !== 'boolean') return typeof literal !== 'string';
			// A boolean or number alias may itself come from a comparison
			// evaluated at startup. Follow the same references as staticValue.
			const decl = compiler.graph.constants.get(symbol);
			if (!decl || seen.has(symbol)) return false;
			seen.add(symbol);
			return read(decl.initializer, depth + 1);
		}
		return ts.forEachChild(child, next => read(next, depth + 1));
	}
	return read(node, 0);
}

// Candidates for the same reachability pass that follows compiled classes.
// Retain reads (including possible TDZ faults), checked conversions, spread,
// computed keys, resource acquisition and applications of user code.
export function inertModuleValues(compiler) {
	const candidates = new Set();
	if (!compiler.prune) return candidates;
	function inert(node) {
		node = unparen(node);
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
		if (ts.isNumericLiteral(node) || ts.isStringLiteralLike(node) ||
			[K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(node.kind)) return true;
		if (ts.isArrayLiteralExpression(node)) return node.elements.every(inert);
		return ts.isObjectLiteralExpression(node) && node.properties.every(p =>
			ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) &&
			p.name.text !== '__proto__' && inert(p.initializer));
	}
	// A block-local closure has no effects until it is called. Include its
	// declaration in the same reachability traversal as module data, so a
	// discarded callback chain cannot keep imports or captured tables alive.
	// Only plain function expressions are inert here. Never move a read or
	// omit an initializer that may execute application code.
	const visit = node => {
		if (ts.isVariableStatement(node) && ts.isBlock(node.parent) &&
			node.declarationList.flags & ts.NodeFlags.Const) {
			for (const decl of node.declarationList.declarations) {
				if (!ts.isIdentifier(decl.name) || !decl.initializer || decl.type) continue;
				const init = unparen(decl.initializer);
				if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) &&
					compiler.resolveSymbol(decl.name)?.declarations?.length === 1) candidates.add(decl);
			}
		}
		ts.forEachChild(node, visit);
	};
	for (const source of compiler.graph.files) visit(source);
	for (const decl of compiler.graph.constants.values()) {
		if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer &&
			ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const) &&
			!compiler.primitiveLanguage.kind(decl.name) && inert(decl.initializer)) candidates.add(decl);
	}
	return candidates;
}

function numeric(node) {
	return ts.isNumericLiteral(node) || ts.isPrefixUnaryExpression(node) &&
		(node.operator === K.PlusToken || node.operator === K.MinusToken) && ts.isNumericLiteral(unparen(node.operand));
}

export function foldableRead(access) {
	// LibraryLanguage.chain starts at the base receiver even when the first
	// optional step comes later (obj.x?.y or obj['x'].method?.()). It never
	// evaluates that prefix as a standalone read. Arguments and computed
	// keys, in contrast, still go through the regular expression compiler.
	for (let step = access; step.parent.expression === step; step = step.parent) {
		const parent = step.parent;
		if (ts.isOptionalChain(parent)) return false;
		if (!(ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) ||
			ts.isCallExpression(parent) || ts.isNonNullExpression(parent))) break;
	}
	let target = access;
	while (ts.isParenthesizedExpression(target.parent) || ts.isAsExpression(target.parent) ||
		ts.isTypeAssertionExpression(target.parent) || ts.isNonNullExpression(target.parent) ||
		ts.isSatisfiesExpression(target.parent)) target = target.parent;
	return !ts.isAssignmentTarget(target) && !ts.isDeleteExpression(target.parent);
}

function exactRead(compiler, access, value) {
	if (value === undefined || value instanceof Map || !foldableRead(access)) return false;
	const stored = value?.primitive ?? (typeof value === 'number' ? 0 : undefined);
	const type = compiler.machine.report.kinds.get(access);
	return stored === undefined || type && compiler.machine.kind(type) === stored;
}

// Work by binding and exact AST read site, never by property symbol alone:
// shadowed objects and multiple objects of one interface have distinct data.
// Reject the entire object on escape, even in a function never called.
function closedReads(compiler, candidates, initialized, literals) {
	const reads = new Map(), objects = new Set();
	if (!candidates.size) return { objects, reads };
	function visit(node) {
		if (!candidates.size || ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
		if (ts.isIdentifier(node)) {
			const symbol = compiler.resolveSymbol(node), parent = node.parent;
			// An escaping namespace (including a computed selector) could
			// expose any exported object without a reference to its name.
			if (symbol?.declarations?.some(ts.isSourceFile) &&
				!(ts.isPropertyAccessExpression(parent) && parent.expression === node && !parent.questionDotToken)) {
				candidates.clear();
				return;
			}
			const item = candidates.get(symbol);
			if (!item || node === item.decl.name) return;
			const base = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
			// Only a direct module namespace can be elided. A structurally
			// matching receiver may run a call or getter before the read.
			if (base !== node && moduleReference(compiler, base) !== symbol) {
				candidates.delete(symbol);
				return;
			}
			let access = base, value = item.fields;
			while (value instanceof Map) {
				const next = access.parent;
				let key;
				if (next.expression === access && !ts.isOptionalChain(next)) {
					if (ts.isPropertyAccessExpression(next)) key = next.name.text;
					else if (ts.isElementAccessExpression(next)) {
						const index = next.argumentExpression;
						if (ts.isStringLiteral(index)) key = index.text;
						else if (ts.isNumericLiteral(index) && Number.isSafeInteger(Number(index.text))) key = String(Number(index.text));
						else {
							// An initialized scalar binding has no getter and cannot change
							// between startup and a later use. Never guess a computed key.
							const ref = moduleReference(compiler, unparen(index)), number = Number(compiler.machine.constant(index)?.value);
							if (Number.isSafeInteger(number)) key = String(number);
							else if (initialized.has(ref) && typeof literals.get(ref) === 'string') key = literals.get(ref);
						}
					}
				}
				if (!value.has(key)) { candidates.delete(symbol); return; }
				access = next;
				value = value.get(key);
			}
			if (!exactRead(compiler, access, value)) candidates.delete(symbol);
			else item.reads.push([access, value]);
			return;
		}
		ts.forEachChild(node, visit);
	}
	for (const source of compiler.graph.files) visit(source);
	for (const [symbol, item] of candidates) {
		if (!item.reads.length) continue;
		objects.add(symbol);
		for (const [node, value] of item.reads) reads.set(node, value);
	}
	return { objects, reads };
}

// Each dependency initializes before its importers. Within a file, stop at
// the first possible call, class evaluation, assertion or other effect: it
// might invoke a hoisted function before a later binding is initialized.
// Keep exact bits separate from static resource configuration (JS numbers).
// The machine expression pass already emits these unannotated const reads
// as immediate values, even inside a closure. Eliminate the redundant cell
// only when that same resolver proves the declaration is a pure constant.
// Never re-evaluate a cast, configuration query, mutable property or call.
function machineLiterals(compiler) {
	const values = new Map(), { machine } = compiler;
	const add = (symbol, decl) => {
		if (!ts.isIdentifier(decl.name) ||
			!decl.initializer || !machine.report.kinds.has(decl.name) || !machine.report.constant(decl) && !machine.typed.declaration(decl)) return;
		const value = machine.stateLiteral(decl.initializer);
		if (value !== undefined && (typeof value !== 'number' || Number.isFinite(value))) values.set(symbol, value);
	};
	for (const [symbol, decl] of compiler.graph.constants) if (ts.isVariableDeclaration(decl)) add(symbol, decl);
	// A constant of a function needs no variable either, and no closure captures it.
	const visit = node => {
		if (ts.isVariableStatement(node) && !ts.isSourceFile(node.parent) && node.declarationList.flags & ts.NodeFlags.Const)
			for (const decl of node.declarationList.declarations) add(compiler.resolveSymbol(decl.name), decl);
		ts.forEachChild(node, visit);
	};
	for (const source of compiler.graph.files) visit(source);
	return values;
}

// Module data that never escapes does not need mutable startup storage.
// Only the checked intrinsic is eligible. A failed conversion must execute
// at its original PC, so prove the value fits before dropping the call.
function checkedLiteral(machine, call) {
	const { report, pointer } = machine;
	if (call.arguments.length !== 1 || report.casts.get(call) !== 'checked') return;
	const type = report.kinds.get(call), arg = unparen(call.arguments[0]);
	if (!type || machine.kind(report.conversions.get(call)?.to ?? type) !== machine.kind(type)) return;
	const kind = machine.kind(type);
	if (kind === 0 || kind === 9) {
		if (!numeric(arg)) return;
		const value = machine.stateLiteral(call.arguments[0]);
		if (value?.primitive === kind || (!kind && Number.isFinite(value))) return value;
		return;
	}
	// Decimal text can carry all 64 bits. Accept only canonical short
	// integers here and let the runtime handle every other spelling.
	const input = numeric(arg) ? report.constant(arg) :
		ts.isStringLiteral(arg) && /^-?(?:0|[1-9]\d{0,19})$/.test(arg.text) ? { value: BigInt(arg.text) } : undefined;
	const exact = input && convert(input, type, pointer, 'tryFrom');
	if (exact) return { primitive: kind, bits: String(BigInt.asUintN(Number(machineType(type, pointer).slice(1)), exact.value)) };
}

// Walk the actual literal, keeping a separate map for every nested object.
// Only constant paths are substituted. A computed key, assignment, alias,
// getter or use of object identity keeps the entire original root.
function staticData(compiler, node, depth = 0) {
	if (depth > 16) return;
	const value = unparen(node);
	if (ts.isAsExpression(value) && ts.isTypeReferenceNode(value.type) &&
		ts.isIdentifier(value.type.typeName) && value.type.typeName.text === 'const')
		return staticData(compiler, value.expression, depth + 1);
	if (ts.isStringLiteralLike(value)) {
		compiler.checkStringLiteral(value.text, value);
		return value.text;
	}
	if (value.kind === K.TrueKeyword || value.kind === K.FalseKeyword) return value.kind === K.TrueKeyword;
	if (value.kind === K.NullKeyword) return null;
	if (compiler.machine.constant(value)) {
		const literal = compiler.machine.stateLiteral(node);
		return typeof literal === 'number' && !Number.isFinite(literal) ? undefined : literal;
	}
	if (ts.isCallExpression(value)) return checkedLiteral(compiler.machine, value);
	const text = compiler.enumLanguage?.constantValue(value)?.value;
	if (typeof text === 'string') return text;
	const fields = new Map();
	if (ts.isArrayLiteralExpression(value)) {
		if (value.elements.length > 256) return;
		fields.set('length', { primitive: 6, bits: String(value.elements.length) });
		for (const [i, expr] of value.elements.entries()) {
			const leaf = staticData(compiler, expr, depth + 1);
			if (leaf === undefined) return;
			fields.set(String(i), leaf);
		}
	} else if (ts.isObjectLiteralExpression(value)) {
		if (value.properties.length > 31) return;
		for (const field of value.properties) {
			if (!ts.isPropertyAssignment(field) || !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) return;
			const key = field.name.text;
			if (key === '__proto__' || fields.has(key) || !key.isWellFormed() || Buffer.byteLength(key) > 4096) return;
			const leaf = staticData(compiler, field.initializer, depth + 1);
			if (leaf === undefined) return;
			fields.set(key, leaf);
		}
	} else return;
	return fields;
}

// Fold only text itself. Converting a numeric literal with the host's
// formatter could disagree with the target's selected width. A computed
// expression exceeding the runtime cap must still fail at its original ADD.
export function constantText(compiler, node, values = compiler.moduleLiterals, depth = 0) {
	if (depth > 32 || !values) return;
	node = unparen(node);
	if (ts.isStringLiteralLike(node)) {
		compiler.checkStringLiteral(node.text, node);
		return node.text;
	}
	const read = child => constantText(compiler, child, values, depth + 1);
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === K.PlusToken) {
		const left = read(node.left);
		if (left === undefined) return;
		const right = read(node.right);
		if (right !== undefined && Buffer.byteLength(left) + Buffer.byteLength(right) <= 65536) return left + right;
	} else if (ts.isTemplateExpression(node)) {
		let result = node.head.text, length = Buffer.byteLength(result);
		compiler.checkStringLiteral(result, node.head);
		for (const { expression, literal } of node.templateSpans) {
			const part = read(expression);
			if (part === undefined) return;
			compiler.checkStringLiteral(literal.text, literal);
			length += Buffer.byteLength(part) + Buffer.byteLength(literal.text);
			if (length > 65536) return;
			result += part + literal.text;
		}
		return result;
	} else {
		const literal = compiler.enumLanguage?.constantValue(node)?.value ?? values.get(moduleReference(compiler, node));
		if (typeof literal === 'string') return literal;
	}
}

/** Whether every function can load the value of an expression without a variable. */
export function isConstantRead(compiler, node) {
	const { machine } = compiler, kind = machine.report.kinds.get(node);
	if (kind) {
		const known = machine.report.constant(node) ? machine.known(node, kind) : machine.typed.converted(node);
		return !!known && machine.isLoadable(known);
	}
	const literal = compiler.moduleLiterals?.get(moduleReference(compiler, unparen(node)));
	return !!compiler.enumLanguage.constantValue(node) || literal === null || ['string', 'boolean'].includes(typeof literal);
}

/** The scalar constants of the program, and the tables that can hold other ones. */
export function moduleConstants(compiler) {
	const values = machineLiterals(compiler);
	const candidates = new Map(), initialized = new Set();
	const collect = decl => {
		if (!ts.isIdentifier(decl.name) || !decl.initializer) return false;
		const name = compiler.resolveSymbol(decl.name);
		if (name?.declarations?.length !== 1 || compiler.graph.constants.get(name) !== decl) return false;
		// An annotated binding is a typed value, never an untyped constant.
		// Forward its exact representation only after initialization and
		// only across an alias with the same physical kind.
		const source = moduleReference(compiler, unparen(decl.initializer));
		let data = values.get(name) ?? (initialized.has(source) ? values.get(source) : staticData(compiler, decl.initializer));
		if (data === undefined) data = constantText(compiler, decl.initializer, values);
		if (data === undefined) return false;
		if (data instanceof Map) candidates.set(name, { decl, fields: data, reads: [] });
		else if (data === null || typeof data === 'string' || typeof data === 'boolean') {
			values.set(name, data);
			initialized.add(name);
		} else if (data?.primitive || typeof data === 'number') {
			const type = compiler.machine.report.kinds.get(decl.name);
			if (type && compiler.machine.kind(type) === (data?.primitive ?? 0)) {
				values.set(name, data);
				initialized.add(name);
			}
		}
		return true;
	};
	// A call before the declaration can invoke a hoisted consumer. Stop at
	// the first non-literal initialization in each dependency.
	for (const file of compiler.graph.files) {
		for (const statement of file.statements) {
			if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) || ts.isEmptyStatement(statement) ||
				ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isFunctionDeclaration(statement) ||
				ts.isEnumDeclaration(statement) && !compiler.enumLanguage.hasObject(statement)) continue;
			if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const) ||
				!statement.declarationList.declarations.every(collect)) break;
		}
	}
	return { values, candidates, initialized };
}

export function moduleTables(compiler, { values, candidates, initialized }) {
	const { objects, reads } = closedReads(compiler, candidates, initialized, values);
	// Later module objects can still be removed when every consumer is
	// proved to run after initialization. Elide the whole immutable chain
	// together, or keep the original owner and all its aliases.
	for (const { node, pending, reads: sites } of compiler.machineFields?.literalOwners ?? []) {
		const data = staticData(compiler, node);
		if (!(data instanceof Map) || !sites.every(([site, field]) => exactRead(compiler, site, data.get(field.key)))) continue;
		for (const decl of pending) objects.add(compiler.resolveSymbol(decl.name));
		for (const [site, field] of sites) reads.set(site, data.get(field.key));
	}
	return { objects, reads };
}
