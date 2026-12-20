// SilicTS typed JSON root-field selection. Project license not selected.
import ts from 'typescript';
import { constantText } from './module-literals.mjs';
import { jsonUses, privateJsonPaths } from './json-consumers.mjs';

export function typedParse(compiler, call) {
	return ts.isCallExpression(call) && !call.questionDotToken && call.typeArguments?.length === 1 &&
		call.arguments.length === 1 && !ts.isSpreadElement(call.arguments[0]) &&
		ts.isPropertyAccessExpression(call.expression) && !call.expression.questionDotToken &&
		call.expression.name.text === 'parse' && compiler.builtins.isGlobal(call.expression.expression, 'JSON');
}

function outer(node) {
	while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
	return node;
}

function replacement(node) {
	return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
		ts.isIdentifier(node.left) && ts.isExpressionStatement(node.parent);
}

// Preserve numeric element accesses as real indexed reads. Only a
// canonical literal in range can request a narrower element descriptor.
export function collectionElement(node, key) {
	if (!/^(0|[1-9][0-9]{0,2})$/.test(key) || Number(key) >= 256) return;
	return node.ids ? node.ids[Number(key)] : node.id;
}

function literalKey(compiler, access) {
	if (ts.isPropertyAccessExpression(access) && ts.isIdentifier(access.name)) return access.name.text;
	if (ts.isElementAccessExpression(access) &&
		(ts.isStringLiteralLike(access.argumentExpression) || ts.isNumericLiteral(access.argumentExpression)))
		return access.argumentExpression.text;
	// Reuse the same proof as ordinary expression lowering. TypeScript's
	// literal type alone does not prove that evaluating a key is inert.
	if (ts.isElementAccessExpression(access)) return constantText(compiler, access.argumentExpression);
}

// A literal name continues a proven path. A computed key, a method
// receiver or a consumed object requires the entire value at that point.
function memberRead(compiler, value) {
	const base = outer(value), access = base.parent;
	if (access.expression !== base) return;
	const key = literalKey(compiler, access);
	if (key === undefined) return;

	let field = access, complete = true;
	const path = [{ key, access }];
	for (;;) {
		const target = outer(field), use = target.parent;
		if (ts.isAssignmentTarget(target) || ts.isDeleteExpression(use) ||
			ts.isAsExpression(use) || ts.isTypeAssertionExpression(use) ||
			ts.isNonNullExpression(use) || ts.isSatisfiesExpression(use)) return;
		if (field === access && (ts.isCallExpression(use) && use.expression === target ||
			ts.isTaggedTemplateExpression(use) && use.tag === target)) return;
		if (use.expression !== target || !(ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)))
			break;
		field = use;
		if (!complete) continue;
		const name = literalKey(compiler, field);
		if (name === undefined || path.length >= 16) complete = false;
		else path.push({ key: name, access: field });
	}
	return { key, access, direct: field === access && !ts.isOptionalChain(access), path,
		plain: complete && path.every(part => !ts.isOptionalChain(part.access)) };
}

function local(compiler, decl, binding = decl) {
	if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(binding.name) ||
		!ts.isVariableDeclarationList(decl.parent) || !ts.isVariableStatement(decl.parent.parent) ||
		!ts.isBlock(decl.parent.parent.parent)) return;
	const symbol = compiler.resolveSymbol(binding.name);
	if (symbol?.valueDeclaration === binding && symbol.declarations?.length === 1 &&
		!compiler.asyncLanguage.captured.has(symbol)) return symbol;
}

// This proof only limits materialization. The decoder must still validate
// every key and value against the complete schema, in original input order.
export function jsonProjection(compiler, call, nodes, isCollection = () => false, isLeaf = () => false, root = {}) {
	const fields = root.open ? [] : root.fields ?? nodes?.at(-1)?.fields;
	if (!fields || !typedParse(compiler, call)) return;
	const known = new Set(fields.map(field => field.key)), needed = new Set(), sites = [], dataSites = [];
	const paths = [];
	const read = value => memberRead(compiler, value);
	function select({ key, access, direct, path = [{ key, access }], plain = false }) {
		if (!root.open && !known.has(key)) return false;
		// Numeric expressions can change spelling when lowered at a
		// narrower width. Keep the complete dictionary in that case.
		if (root.open && access && ts.isElementAccessExpression(access)
			&& ts.isNumericLiteral(access.argumentExpression)) return false;
		needed.add(key);
		paths.push({ path, plain });
		if (access) dataSites.push(access);
		if (direct) sites.push(access);
		else scalar = false;
		return true;
	}
	// Only one required, initializer-free binding per level can bypass
	// its object. Multiple and defaulted bindings still run on records.
	function selectPattern(pattern, prefix = [], single = true) {
		single &&= pattern.elements.length === 1;
		if (!pattern.elements.length) return false;
		for (const item of pattern.elements) {
			const key = item.propertyName ?? item.name;
			if (item.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return false;
			const direct = single && ts.isIdentifier(item.name) && !item.initializer;
			const path = [...prefix, { key: key.text, access: item }];
			if (!item.initializer && ts.isObjectBindingPattern(item.name) && path.length < 16) {
				if (!selectPattern(item.name, path, single)) return false;
			} else if (!select({ ...path[0], direct: direct && path.length === 1, path, plain: direct })) return false;
		}
		return true;
	}
	// A single named binding may itself be an immutable alias of a
	// required child. Track its actual BindingElement for scalar elision.
	function boundAlias(decl, prefix = []) {
		if (decl.type || !(decl.parent.flags & ts.NodeFlags.Const)) return;
		let name = decl.name;
		const path = prefix.slice();
		while (ts.isObjectBindingPattern(name) && name.elements.length === 1 && path.length < 16) {
			const item = name.elements[0], key = item.propertyName ?? item.name;
			if (item.initializer || item.dotDotDotToken ||
				!(ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return;
			path.push({ key: key.text, access: item });
			name = item.name;
			if (ts.isIdentifier(name) && aliasable(path)) {
				const symbol = local(compiler, decl, item);
				if (symbol) return { symbol, path };
			}
		}
	}
	function result() {
		if (root.open) return needed.size ? needed : undefined;
		needed.dataSites = dataSites;
		if (scalar && needed.size === 1) needed.sites = sites;
		if (root.fields || paths.some(({ path }) => {
			if (path.length <= 1) return false;
			const child = nodes[fields.find(f => f.key === path[0].key).id];
			return child?.fields || child?.ids || child?.id !== undefined || isCollection(child);
		})) {
			needed.paths = paths;
			needed.immutable = !root.fields && immutable && !transferred;
		}
		if (needed.size && (needed.sites || needed.paths || needed.size < known.size)) return needed;
	}

	function leaf(path) {
		let node = nodes.at(-1);
		for (const part of path) {
			const { key } = part;
			if (isLeaf(node)) return key === 'length' && part === path.at(-1);
			if (isCollection(node)) {
				if (key === 'length') return part === path.at(-1);
				node = nodes[collectionElement(node, key)];
			} else node = nodes[node.fields?.find(field => field.key === key)?.id];
			if (!node) return false;
		}
		return isLeaf(node);
	}
	function pass(value, prefix) {
		const parent = outer(value).parent;
		if (!ts.isCallExpression(parent) && !ts.isReturnStatement(parent)) return false;
		const paths = privateJsonPaths(compiler, value, prefix, { read, outer, local, leaf, aliasable });
		if (!paths) return false;
		// A private consumer still receives an object. Even its sole
		// required scalar key must stay in the projected record.
		transferred = true;
		for (const path of paths) select({ ...path[0], path, direct: false });
		return true;
	}
	function sameBindingType(decl, value) {
		return !decl.type || compiler.checker.getTypeFromTypeNode(decl.type) === compiler.checker.getTypeAtLocation(value);
	}
	let scalar = true, immutable = true, transferred = false;
	const expr = outer(call), parent = expr.parent;
	if (ts.isExpressionStatement(parent)) return needed;
	const pattern = ts.isVariableDeclaration(parent) && parent.initializer === expr && ts.isObjectBindingPattern(parent.name);
	const bound = pattern && boundAlias(parent);
	if (pattern && !bound) return selectPattern(parent.name) ? result() : undefined;
	if (pass(expr, [])) return result();
	const immediate = read(call);
	// A parse can initialize the first alias at any required child,
	// e.g. const head = JSON.parse<Packet>(s).header. Keep the whole
	// child if the binding escapes or the path has an optional access.
	let decl, prefix = [];
	if (bound) {
		decl = parent;
		prefix = bound.path;
	} else if (immediate) {
		const target = outer(immediate.path.at(-1).access);
		const next = target.parent;
		if (immediate.plain && aliasable(immediate.path) && pass(target, immediate.path)) return result();
		if (!immediate.plain || immediate.path.length >= 16 || !ts.isVariableDeclaration(next) ||
			next.initializer !== target || !sameBindingType(next, target) || !(next.parent.flags & ts.NodeFlags.Const) ||
			!local(compiler, next) || !aliasable(immediate.path))
			return select(immediate) ? result() : undefined;
		decl = next;
		prefix = immediate.path;
	} else {
		const context = call.parent;
		if (ts.isVariableDeclaration(context) && context.initializer === call) decl = context;
		else if (replacement(context) && context.right === call) decl = compiler.resolveSymbol(context.left)?.valueDeclaration;
		if (!decl?.initializer || !typedParse(compiler, decl.initializer)) return;
	}
	const symbol = bound?.symbol ?? local(compiler, decl);
	if (!symbol || !(decl.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) return;
	const block = decl.parent.parent.parent;
	const owner = node => ts.findAncestor(node, part => ts.isFunctionLike(part) || ts.isClassLike(part));
	const fn = owner(block);
	if (!fn || !ts.isFunctionLike(fn) || owner(call) !== fn) return;
	scalar = immutable = !!(decl.parent.flags & ts.NodeFlags.Const);
	const schemaType = parse => compiler.checker.getTypeFromTypeNode(parse.typeArguments[0]);

	const uses = jsonUses(compiler, block);
	// A const binding of a required object field can continue a path.
	// Keep the original access nodes so a scalar parse can replace every
	// intermediate read, including those in separate declarations.
	function aliasable(path) {
		let node = nodes.at(-1);
		for (const { key } of path) {
			if (isCollection(node)) {
				node = nodes[collectionElement(node, key)];
			} else {
				const field = node.fields?.find(f => f.key === key);
				if (!field || field.optional) return false;
				node = nodes[field.id];
			}
			if (!node?.fields && node?.id === undefined && !isCollection(node)) return false;
		}
		return true;
	}
	const family = new Map([[symbol, prefix]]);
	for (const [binding, prefix] of family) {
		const source = ts.isBindingElement(binding.valueDeclaration)
			? ts.findAncestor(binding.valueDeclaration, ts.isVariableDeclaration) : binding.valueDeclaration;
		// An escape of a child needs its complete subtree. The parent can
		// still omit unrelated siblings. Even a dead alias may emit a GET.
		const keepOwner = () => prefix.length && select({ ...prefix[0], path: prefix, direct: false });
		if (!uses.has(binding)) keepOwner();
		for (const id of uses.get(binding) ?? []) {
			if (id.pos < source.end || owner(id) !== fn) {
				if (keepOwner()) break;
				return;
			}
			const use = id.parent;
			if (ts.isVariableDeclaration(use) && use.initializer === id && ts.isObjectBindingPattern(use.name)) {
				const child = immutable && boundAlias(use, prefix);
				if (child && !family.has(child.symbol)) {
					family.set(child.symbol, child.path);
					continue;
				}
				if (!selectPattern(use.name, prefix)) {
					if (keepOwner()) break;
					return;
				}
				continue;
			}
			if (ts.isVariableDeclaration(use) && use.initializer === id && (source.parent.flags & ts.NodeFlags.Const)) {
				const alias = local(compiler, use);
				if (!alias || !(use.parent.flags & ts.NodeFlags.Const) || family.has(alias)) {
					if (keepOwner()) break;
					return;
				}
				family.set(alias, prefix);
				continue;
			}
			// Require one concrete schema across reassignments. Identical
			// structural types can still order their fields differently.
			if (replacement(use) && use.left === id && (source.parent.flags & ts.NodeFlags.Let) &&
				typedParse(compiler, use.right) && schemaType(use.right) === schemaType(decl.initializer)) continue;
			if (immutable && pass(id, prefix)) continue;
			const member = read(id);
			if (!member || prefix.length + member.path.length > 16) {
				if (keepOwner()) break;
				return;
			}
			const path = prefix.concat(member.path);
			if (immutable && member.plain && path.length < 16) {
				const target = outer(path.at(-1).access), next = target.parent;
				if (aliasable(path) && pass(target, path)) continue;
				if (ts.isVariableDeclaration(next) && next.initializer === target &&
					sameBindingType(next, target) && (next.parent.flags & ts.NodeFlags.Const) && aliasable(path)) {
					const alias = local(compiler, next);
					if (alias && !family.has(alias)) {
						family.set(alias, path);
						continue;
					}
				}
			}
			if (!select({ ...path[0], path, direct: !prefix.length && member.direct, plain: member.plain })) return;
		}
	}
	return result();
}
