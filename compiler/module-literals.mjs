// SilicTS module constants. Project license not selected.
import ts from 'typescript';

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
	if (!compiler.moduleLiterals?.size && !compiler.modulePropertyReads?.size) return false;
	const seen = new Set();
	function read(child, depth) {
		if (depth > 64 || compiler.modulePropertyReads?.get(child)?.primitive) return true;
		const symbol = moduleReference(compiler, child);
		if (symbol) {
			if (compiler.moduleLiterals.has(symbol)) return true;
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
	if (compiler.packageVersion !== 38 || !compiler.prune) return candidates;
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

// Accept only inert own fields. An annotation (including readonly) alone
// cannot prove immutability or exclude a getter, spread or prototype change.
function dataFields(compiler, init) {
	if (ts.isAsExpression(init) && ts.isTypeReferenceNode(init.type) &&
		ts.isIdentifier(init.type.typeName) && init.type.typeName.text === 'const') init = unparen(init.expression);
	if (!ts.isObjectLiteralExpression(init) || !init.properties.length || init.properties.length > 31) return;
	const fields = new Map(), primitive = compiler.primitiveLanguage;
	for (const field of init.properties) {
		if (!ts.isPropertyAssignment(field) || !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) return;
		const key = field.name.text, expr = unparen(field.initializer);
		if (key === '__proto__' || fields.has(key) || !key.isWellFormed() || Buffer.byteLength(key) > 4096) return;
		let value;
		if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && !expr.questionDotToken &&
			!expr.typeArguments && expr.arguments.length === 1 && !ts.isSpreadElement(expr.arguments[0])) {
			const symbol = compiler.checker.getSymbolAtLocation(expr.expression);
			const kind = primitive.trusted(symbol) && primitive.nameKind(symbol.name);
			if (!kind || (primitive.context(field.initializer) || kind) !== kind) return;
			value = primitive.constantValue(expr.arguments[0], kind);
			if (!value) return;
		} else {
			// Contextual native widths require the normal conversion/diagnostic path.
			if (primitive.context(field.initializer)) return;
			if (ts.isPrefixUnaryExpression(expr) && numeric(expr))
				value = Number(unparen(expr.operand).text) * (expr.operator === K.MinusToken ? -1 : 1);
			else if (ts.isNumericLiteral(expr) || ts.isStringLiteralLike(expr) ||
				[K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(expr.kind)) value = compiler.literal(expr);
			else return;
			if ((typeof value === 'number' && !Number.isFinite(value)) ||
				(typeof value === 'string' && (!value.isWellFormed() || Buffer.byteLength(value) > 65536))) return;
		}
		fields.set(key, value);
	}
	return fields;
}

function foldableRead(access) {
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

// Work by binding and exact AST read site, never by property symbol alone:
// shadowed objects and multiple objects of one interface have distinct data.
// Reject the entire object on escape, even in a function never called.
function closedReads(compiler, candidates) {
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
			const access = base.parent;
			let key;
			if (access.expression === base && !ts.isOptionalChain(access)) {
				if (ts.isPropertyAccessExpression(access)) key = access.name.text;
				else if (ts.isElementAccessExpression(access) && ts.isStringLiteral(access.argumentExpression))
					key = access.argumentExpression.text;
			}
			if (!item.fields.has(key) || !foldableRead(access)) candidates.delete(symbol);
			else item.reads.push([access, item.fields.get(key)]);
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
	for (const [symbol, decl] of compiler.graph.constants) {
		if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) ||
			!decl.initializer || !machine.report.kinds.has(decl.name) || !machine.report.constant(decl)) continue;
		const value = machine.stateLiteral(decl.initializer);
		if (value !== undefined && (typeof value !== 'number' || Number.isFinite(value))) values.set(symbol, value);
	}
	return { values, objects: new Set(), reads: new Map() };
}

export function moduleLiterals(compiler) {
	if (compiler.machine) return machineLiterals(compiler);
	const values = new Map(), candidates = new Map(), primitive = compiler.primitiveLanguage;
	function collect(decl) {
		if (!ts.isIdentifier(decl.name) || !decl.initializer) return false;
		const name = compiler.resolveSymbol(decl.name), init = unparen(decl.initializer);
		if (name?.declarations?.length !== 1 || compiler.graph.constants.get(name) !== decl) return false;
		const fields = dataFields(compiler, init);
		if (fields) {
			candidates.set(name, { decl, fields, reads: [] });
			return true;
		}
		const kind = primitive.kind(decl.name);
		if (!kind) return numeric(init) || ts.isStringLiteralLike(init) ||
			[K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(init.kind);
		let value;
		if (numeric(init)) value = primitive.constantValue(init, kind);
		else if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && !init.questionDotToken &&
			!init.typeArguments && init.arguments.length === 1 && !ts.isSpreadElement(init.arguments[0])) {
			const symbol = compiler.checker.getSymbolAtLocation(init.expression);
			if (!primitive.trusted(symbol) || primitive.nameKind(symbol.name) !== kind) return false;
			value = primitive.constantValue(init.arguments[0], kind);
		} else value = values.get(moduleReference(compiler, init));
		if (value?.primitive !== kind) return false;
		values.set(name, value);
		return true;
	}
	for (const file of compiler.graph.files) {
		for (const statement of file.statements) {
			if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) || ts.isEmptyStatement(statement) ||
				ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isFunctionDeclaration(statement)) continue;
			if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const) ||
				!statement.declarationList.declarations.every(collect)) break;
		}
	}
	const { objects, reads } = closedReads(compiler, candidates);
	// Unlike the inert prefix, these bindings may follow arbitrary effects.
	// moduleOwner has proved initialization order for every alias, including
	// uses reached through hoisted functions. Only erase literal data when
	// every consumer is a direct read and no field can change.
	for (const { root, pending, sites } of compiler.typedHeap?.literalOwners ?? []) {
		const fields = dataFields(compiler, root.initializer);
		if (!fields || !sites.every(([access, field]) => fields.has(field.key) && foldableRead(access))) continue;
		for (const decl of pending) objects.add(compiler.resolveSymbol(decl.name));
		for (const [access, field] of sites) reads.set(access, fields.get(field.key));
	}
	return { values, objects, reads };
}
