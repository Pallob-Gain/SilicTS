// SilicTS closed scalar field proofs for UVM38. Project license not selected.
import ts from 'typescript';
import { reserveLayout } from './records.mjs';
import { projectClasses } from './scalar-classes.mjs';
import { numberCallback } from './number-map.mjs';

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
	if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) return node.name.text;
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}
const validKey = key => key && key !== '__proto__' && key.isWellFormed() && Buffer.byteLength(key, 'utf8') <= 4096;

// LibraryLanguage.chain reads the entire unparenthesized receiver path using
// the property table. In p.x?.toString() only the outer step has a ?. token.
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
function dataClass(node) {
	return ts.isClassDeclaration(node) && node.name && !node.heritageClauses?.length &&
		!node.modifiers?.length && node.members.every(member =>
			ts.isConstructorDeclaration(member) || ts.isSemicolonClassElement(member) ||
			ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name) && !member.initializer &&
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

// Account for every runtime reference to the class itself, in addition to
// the alias proof for each instance. A single escape keeps all prototypes.
function eraseDataClasses(compiler, uses, constructors, closed) {
	const erased = new Set(), layouts = new Map();
	if (compiler.prune !== false) for (const file of compiler.graph.files) {
		for (const statement of file.statements) {
			if (!inert(statement)) break;
			if (!dataClass(statement)) continue;
			const symbol = compiler.resolveSymbol(statement.name);
			if (symbol?.declarations?.length !== 1) continue;
			const refs = uses.get(statement);
			if (!refs?.length || !refs.every(id => id.getSourceFile() === file && ts.isNewExpression(id.parent) &&
				id.parent.expression === id && constructors.has(id.parent) && closed.has(id.parent))) continue;
			// Reserve before dropping the binding. The optional layout budget
			// may be exhausted by other allocations before a deferred function.
			const layout = reserveLayout(compiler, constructors.get(refs[0].parent));
			if (!layout) continue;
			erased.add(statement);
			for (const id of refs) layouts.set(id.parent, layout);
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
		const type = checker.getTypeAtLocation(node);
		if ((kind === NUMBER && type.flags === ts.TypeFlags.Number) ||
			(kind === BOOL && type === checker.getBooleanType())) return { key, kind };
	};
	if (!ts.isBinaryExpression(expression)) {
		const field = read(expression);
		return field && { decl, left: field };
	}
	const op = expression.operatorToken.kind;
	if (op !== K.PlusToken && op !== K.MinusToken && op !== K.AsteriskToken) return;
	const left = read(inner(expression.left)), right = read(inner(expression.right));
	if (left?.kind === NUMBER && right?.kind === NUMBER) return { decl, left, right, op };
}

// A layout is only an allocation hint. FIELD_GET/SET additionally require a
// closed family of concrete allocations, stable data descriptors and exact
// values on every write. Never derive that proof from a structural annotation.
export function typedHeapSites(compiler, classes) {
	const { checker, primitiveLanguage: primitive } = compiler;
	const fields = new Map(), constructors = new Map(), uses = new Map(), roots = [], allocations = [];
	const classUses = new Map(), closed = new Set(), literalCallbacks = [];
	function kindOf(type) {
		return primitive.typeKind(type) || (type.flags & ts.TypeFlags.NumberLike ? NUMBER :
			type.flags & ts.TypeFlags.BooleanLike ? BOOL : 0);
	}
	function copiesFor(node) {
		if (!ts.isIdentifier(node.expression) || !node.arguments?.length || node.arguments.length > 31 ||
			node.arguments.some(ts.isSpreadElement)) return;
		const declaration = compiler.resolveSymbol(node.expression)?.valueDeclaration;
		if (!declaration || !ts.isClassDeclaration(declaration) || !ts.isSourceFile(declaration.parent)) return;
		const record = classes.records.get(declaration);
		const copies = record && classes.initialFieldCopies(record);
		if (!copies || copies.length !== node.arguments.length || copies.length !== record.constructor.parameters.length) return;
		const layout = [];
		for (const [index, copy] of copies.entries()) {
			const param = record.constructor.parameters[index], key = copy.left.name.text;
			const kind = kindOf(checker.getTypeAtLocation(copy.left));
			if (!kind || !validKey(key) || param.questionToken || param.name.text !== copy.right.text) return;
			// A native copy in the constructor converts its input. Do not
			// bypass that conversion (or its trap) on an opaque argument.
			if (kind < NUMBER && scalar(node.arguments[index]) !== kind) return;
			layout.push([key, kind]);
		}
		constructors.set(node, layout);
	}
	function visit(node) {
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
			if (decl && binding(decl) && decl.name !== node) {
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
	function shape(node) {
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
			for (const [index, [key, kind]] of constructors.get(node).entries())
				own.set(key, scalar(node.arguments[index]) === kind ? kind : 0);
		}
		if (own.size) return own;
	}
	function stableWrite(target, kind, depth = 0) {
		const parent = target.parent;
		if (update(parent)) return kind !== BOOL;
		// In an assignment pattern, x = fallback gets its actual value from
		// the destructured source. A numeric fallback alone proves nothing.
		if (!ts.isBinaryExpression(parent) || parent.left !== target || ts.isAssignmentTarget(parent)) return false;
		const op = parent.operatorToken.kind;
		return (op === K.EqualsToken || kind !== BOOL && [K.PlusEqualsToken, K.MinusEqualsToken,
			K.AsteriskEqualsToken, K.SlashEqualsToken, K.PercentEqualsToken].includes(op)) &&
			scalar(parent.right, depth + 1) === kind;
	}
	// A sealed body has no prototype or dynamic property table. Every alias
	// must use exact scalar field operations, even on optional reads.
	const sealed = new Set(), localRecords = new Map(), projections = new Map(), counts = new Map();
	function prove(root) {
		const own = shape(inner(root.initializer));
		if (!own) return;
		const pending = [root], seen = new Set(), sites = [], instances = [inner(root.initializer)];
		const projected = [], localReads = [];
		// A local record can contain references without becoming a heap
		// layout. Keep the original reference in its own rooted register,
		// only for a plain literal with no replacement of that slot.
		const literal = instances[0], refs = new Map();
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
		let observesPrototype = false;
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
					const other = shape(inner(access.right));
					if (!other || other.size !== own.size) return;
					for (const [key, kind] of own) if (other.get(key) !== kind) return;
					continue;
				}
				if (ts.isBinaryExpression(access)) {
					const op = access.operatorToken.kind;
					if (op === K.InstanceOfKeyword) observesPrototype = true;
					if (op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken || op === K.InstanceOfKeyword) continue;
				}
				if (ts.isCallExpression(access)) {
					const plan = projection(compiler, access, target, own);
					if (!plan || (counts.get(plan.decl) ?? 0) + projected.length >= 2) return;
					projected.push([access, plan]);
					continue;
				}
				const key = keyOf(access);
				if (!key || access.expression !== target || !own.has(key)) return;
				const property = outer(access), parent = property.parent;
				if (asserted(parent) ||
					ts.isDeleteExpression(parent) || ts.isCallExpression(parent) && parent.expression === property ||
					ts.isTaggedTemplateExpression(parent) && parent.tag === property) return;
				const kind = own.get(key);
				if (!kind) {
					const ref = refs.get(key);
					if (ref && !chainRead(access) && !ts.isAssignmentTarget(property)) {
						const type = checker.getTypeAtLocation(target), field = checker.getPropertyOfType(type, key);
						if (!type.isUnion() && compiler.libraryLanguage.object(type) && !compiler.libraryLanguage.array(type) &&
							field && !(field.flags & ts.SymbolFlags.Optional)) {
							const actual = checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration ?? access);
							if (actual.flags & (ref === 'text' ? ts.TypeFlags.StringLike : ts.TypeFlags.Object))
								localReads.push([access, { key }]);
						}
					}
					continue;
				}
				if (ts.isAssignmentTarget(property) && !stableWrite(property, kind)) return;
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
		for (const [access, field] of sites) fields.set(access, field);
		for (const [call, plan] of projected) {
			projections.set(call, plan);
			counts.set(plan.decl, (counts.get(plan.decl) ?? 0) + 1);
		}
		// Scalar replacement of a small block-local record. Each occurrence
		// must be one of the proved field accesses in this function. Counts
		// exclude identity tests, aliases, constructor escapes and captures.
		// Stay out of catch/finally and resumable scopes. A duplicated
		// finalizer or a resumed function can have a different local frame.
		const references = uses.get(compiler.resolveSymbol(root.name)) ?? [];
		const localSites = localReads.length ? [...sites, ...localReads] : sites;
		// All recorded reads and writes must be accounted for. Never add
		// reference slots to the scalar-only heap fallback.
		if ((exact || localReads.length && [...own].every(([key, kind]) => kind || refs.has(key))) &&
			!observesPrototype && instances.length === 1 && pending.length === 1 &&
			own.size <= 8 && references.length && references.length === localSites.length + projected.length &&
			root.parent.flags & ts.NodeFlags.Const && ts.isVariableStatement(root.parent.parent) &&
			ts.isBlock(root.parent.parent.parent)) {
			const owner = ts.findAncestor(root, ts.isFunctionLike);
			if (owner && !owner.asteriskToken && !owner.modifiers?.some(m => m.kind === K.AsyncKeyword) &&
				!ts.findAncestor(root, ts.isTryStatement) &&
				projected.every(([call]) => call.pos >= root.end && ts.findAncestor(call, ts.isFunctionLike) === owner &&
					!ts.findAncestor(call, ts.isTryStatement)) &&
				localSites.every(([access]) => access.pos >= root.end && ts.isIdentifier(access.expression) &&
					ts.findAncestor(access, ts.isFunctionLike) === owner && !ts.findAncestor(access, ts.isTryStatement)))
				localRecords.set(root, { node: instances[0], keys: [...own.keys()], sites: localSites, projected });
		}
		if (!observesPrototype) for (const node of instances) {
			if (constructors.has(node)) closed.add(node);
			if (exact) sealed.add(node);
		}
	}
	for (const node of allocations) copiesFor(node);
	for (const root of roots) prove(root);
	// Only unobservable storage may lose Array's holes and named properties.
	// All aliases must retain the same plain number element type. A cast,
	// opaque callback, spread, export or use by a reflective API cancels the whole
	// allocation. Check scalar provenance independently of the declaration.
	const lists = new Set(), listLoops = new Set(), listMaps = new Set(), listReductions = new Set(), listPops = new Set(), listPushes = new Set();
	const numberProducer = node => scalar(node) === NUMBER;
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
					if (!(index.flags & ts.TypeFlags.NumberLike) && !primitive.typeKind(index)) return;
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
	const heap = { constructors, fields, sealed, localRecords, fieldCalls: projections, lists, listLoops, listMaps, listReductions, listPops, listPushes, numberProducer,
		...eraseDataClasses(compiler, classUses, constructors, closed) };
	heap.projections = projectClasses(compiler, heap, {
		classUses, uses, scalar, kindOf, stableWrite, inert, keyOf, chainRead, outer,
	});
	return heap;
}
