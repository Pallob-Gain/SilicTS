// SilicTS exact-instance method analysis. Project license not selected.
import ts from 'typescript';

const has = (node, kind) => node.modifiers?.some(m => m.kind === kind);
const decorated = node => ts.canHaveDecorators(node) && ts.getDecorators(node)?.length;

// A constructor can substitute an unrelated object, including when called by
// super(). Returns inside nested functions do not affect its result.
function substitutesObject(node) {
	if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
	return ts.isReturnStatement(node) && !!node.expression || ts.forEachChild(node, substitutesObject);
}

// Strict checking seals declared methods. It does not make a Base annotation
// an exact class, or a callable data field immutable. Derive the actual target
// from construction, never from an asserted type or a method signature.
export function directMethodSites(compiler, records) {
	const sites = new Map(), layouts = new Map(), origins = new Map();
	if (!records.size) return sites;

	function declaration(id) {
		if (!ts.isIdentifier(id)) return;
		const symbol = compiler.resolveSymbol(id);
		if (symbol?.declarations?.length === 1) return symbol.valueDeclaration;
	}
	function layout(node) {
		if (!node || !records.has(node)) return;
		if (layouts.has(node)) return layouts.get(node);
		layouts.set(node, undefined);
		const record = records.get(node);
		if (!record.plain || !ts.isClassDeclaration(node) || !ts.isSourceFile(node.parent)) return;
		const base = record.base && layout(declaration(record.base));
		if (record.base && !base) return;
		const methods = new Map(base?.methods), blocked = new Set(base?.blocked);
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
			if (ts.isMethodDeclaration(member) && member.body && !own.has(key)) methods.set(key, member);
			else blocked.add(key);
			own.add(key);
		}
		// Own fields (including ones installed by a base constructor) take
		// precedence over every prototype method. Accessors must run normally.
		for (const key of blocked) methods.delete(key);
		const result = { methods, blocked };
		layouts.set(node, result);
		return result;
	}

	function origin(value) {
		if (origins.has(value)) return origins.get(value);
		origins.set(value, undefined);
		let methods;
		if (ts.isNewExpression(value)) {
			methods = layout(declaration(value.expression))?.methods;
		} else if (ts.isIdentifier(value)) {
			const binding = declaration(value);
			if (binding && ts.isVariableDeclaration(binding) && ts.isIdentifier(binding.name) &&
				ts.isVariableDeclarationList(binding.parent) && (binding.parent.flags & ts.NodeFlags.Const) &&
				binding.initializer) methods = origin(binding.initializer);
		} else if (ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value) ||
			ts.isAsExpression(value) || ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value)) {
			methods = origin(value.expression);
		} else if (ts.isConditionalExpression(value)) {
			const left = origin(value.whenTrue), right = origin(value.whenFalse);
			if (left && right) methods = new Map([...left].filter(([key, method]) => right.get(key) === method));
		}
		origins.set(value, methods);
		return methods;
	}

	// A type-erased view can hide a method behind a data field. Independently
	// exclude keys written via such views until the heap has sealed layouts.
	// Numeric indices on arrays cannot overwrite ordinary member names.
	const written = new Set();
	let arbitraryKeys = false, numericKeys = false;
	function writeKey(type) {
		if (type.isUnion()) return type.types.forEach(writeKey);
		if (type.isStringLiteral() || type.isNumberLiteral()) written.add(String(type.value));
		else if (type.flags & ts.TypeFlags.NumberLike) numericKeys = true;
		else if (!(type.flags & ts.TypeFlags.ESSymbolLike)) arbitraryKeys = true;
	}
	function visit(node) {
		if (arbitraryKeys) return;
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			let target = node;
			while (ts.isParenthesizedExpression(target.parent) || ts.isAsExpression(target.parent) ||
				ts.isTypeAssertionExpression(target.parent) || ts.isNonNullExpression(target.parent) ||
				ts.isSatisfiesExpression(target.parent)) target = target.parent;
			if (ts.isAssignmentTarget(target) || ts.isDeleteExpression(target.parent)) {
				if (ts.isPropertyAccessExpression(node)) written.add(node.name.text);
				else writeKey(compiler.checker.getTypeAtLocation(node.argumentExpression));
			}
			// Even an apparently fresh spread may copy keys absent from its
			// structural type. Include aliases of the builtin itself.
			const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
			if (compiler.builtins.intrinsics.get(compiler.resolveSymbol(key))?.kind === 'object-assign')
				arbitraryKeys = true;
		}
		if (ts.isCallExpression(node) && !ts.isOptionalChain(node)) {
			const access = node.expression;
			const key = ts.isPropertyAccessExpression(access) && ts.isIdentifier(access.name) ? access.name.text :
				ts.isElementAccessExpression(access) && ts.isStringLiteral(access.argumentExpression) ?
					access.argumentExpression.text : undefined;
			if (key && !ts.isOptionalChain(access)) {
				const method = origin(access.expression)?.get(key);
				if (method) sites.set(node, method);
			}
		}
		ts.forEachChild(node, visit);
	}
	for (const file of compiler.graph.files) visit(file);
	if (arbitraryKeys || written.has('prototype') || written.has('__proto__')) return new Map();
	for (const [call, method] of sites) {
		const name = method.name.text;
		if (written.has(name) || numericKeys && String(Number(name)) === name) sites.delete(call);
	}
	return sites;
}
