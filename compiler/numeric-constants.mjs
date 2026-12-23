// SilicTS source constants for N1. Project license not selected.
import ts from 'typescript';
import { compare, constantOperation, literal, underlyingType } from './numeric-rules.mjs';

const comparisons = new Set(['<', '<=', '>', '>=', '==', '!=', '===', '!==']);
function diagnostic(node, error) {
	if (error.code && !error.node) error.node = node;
	throw error;
}

const unwrap = node => {
	while (ts.isParenthesizedExpression(node)) node = node.expression;
	return node;
};

// Bind once per checker. Only createBuiltinRegistry's declaration identities
// authorize standard constants. Without that registry, globals do not fold.
// The returned function accepts expressions, declarations and literal types.
// It yields an unconverted constant or undefined. Numeric diagnostics retain
// the AST node of the operation, even across imports and nested expressions.
export function createNumericConstantResolver(checker, { builtins, onWarning } = {}) {
	const cache = new WeakMap(), previous = new WeakMap(), aliases = new WeakMap();
	const math = builtins?.value('Math');
	const globals = new Map();
	for (const name of ['NaN', 'Infinity']) {
		const symbol = builtins?.value(name);
		if (symbol) globals.set(symbol, name);
	}

	function symbolAt(node) {
		if (!node) return undefined;
		let symbol = checker.getSymbolAtLocation(node);
		if (!(symbol?.flags & ts.SymbolFlags.Alias)) return symbol;
		// Resolve each link so a type-only re-export cannot become a value.
		const chain = [];
		while (symbol?.flags & ts.SymbolFlags.Alias) {
			if (aliases.has(symbol)) {
				symbol = aliases.get(symbol);
				break;
			}
			aliases.set(symbol, undefined);
			chain.push(symbol);
			symbol = symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)
				? undefined : checker.getImmediateAliasedSymbol(symbol);
		}
		for (const link of chain) aliases.set(link, symbol);
		return symbol;
	}

	// Every receiver along the path must itself be a namespace, enum or
	// the trusted Math object. An expression returning typeof Enum can have
	// side effects even when the final property resolves to an enum member.
	function reference(node) {
		node = unwrap(node);
		if (ts.isIdentifier(node)) return symbolAt(node);
		if (node.questionDotToken) return undefined;
		let base, member;
		if (ts.isQualifiedName(node)) {
			base = node.left;
			member = node.right;
		} else if (ts.isPropertyAccessExpression(node)) {
			base = node.expression;
			member = node.name;
		} else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
			base = node.expression;
			member = node.argumentExpression;
		} else return undefined;
		const receiver = reference(base);
		if (!receiver || (receiver !== math && !(receiver.flags & ts.SymbolFlags.Namespace))) return undefined;
		return symbolAt(member);
	}

	function binding(node, script = false) {
		const symbol = reference(node);
		if (!symbol) return undefined;
		const global = globals.get(symbol);
		if (global) return literal(global);
		const declaration = symbol.valueDeclaration;
		if (!declaration || script && !ts.isPropertySignature(declaration)) return undefined;
		if (ts.isVariableDeclaration(declaration) || ts.isEnumMember(declaration)) return read(declaration);
		if (math && ts.isPropertySignature(declaration) && builtins.isStandardSource(declaration.getSourceFile())
			&& symbolAt(declaration.parent.name) === math) return literal('Math.' + symbol.name);
		return undefined;
	}

	function operation(node, op, a, b) {
		const result = constantOperation(op, a, b);
		if (result?.warning) onWarning?.(node, result.warning);
		return result;
	}

	function enumMember(member) {
		if (member.initializer) return resolve(member.initializer);
		const parent = member.parent, flags = ts.getCombinedModifierFlags(parent);
		if ((parent.getSourceFile().isDeclarationFile || (flags & ts.ModifierFlags.Ambient))
			&& !(flags & ts.ModifierFlags.Const)) return undefined;
		// Walk an auto-numbered run iteratively. Referencing the last member
		// first must not cost quadratic work or one stack frame per member.
		if (!previous.has(member)) {
			let last;
			for (const current of parent.members) {
				previous.set(current, last);
				last = current;
			}
		}
		const run = [member];
		let prior = previous.get(member);
		while (prior && !prior.initializer && !cache.has(prior)) {
			run.push(prior);
			prior = previous.get(prior);
		}
		let result = prior ? resolve(prior) : undefined;
		if (prior && !result) {
			for (const item of run) cache.set(item, undefined);
			return undefined;
		}
		const one = literal('1');
		for (let i = run.length - 1; i >= 0; i--) {
			try {
				result = result ? operation(run[i], '+', result, one) : literal('0');
			} catch (error) {
				diagnostic(run[i], error);
			}
			cache.set(run[i], result);
		}
		return result;
	}

	// Booleans can decide a conditional, but never become numeric operands.
	function truth(value) {
		return typeof value === 'boolean' ? value : Boolean(value.value);
	}

	function evaluate(node) {
		if (ts.isNumericLiteral(node)) return literal(node.getText());
		if (ts.isLiteralTypeNode(node)) return read(node.literal);
		if (ts.isParenthesizedExpression(node)) return read(node.expression);
		if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
		if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
		if (ts.isIdentifier(node) || ts.isQualifiedName(node)
			|| ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return binding(node);
		if (ts.isVariableDeclaration(node)) {
			if (!node.initializer || node.type || ts.getJSDocType(node) || !ts.isIdentifier(node.name)
				|| !ts.isVariableDeclarationList(node.parent) || !(node.parent.flags & ts.NodeFlags.Const)
				|| (node.parent.flags & ts.NodeFlags.Using)) return undefined;
			return read(node.initializer);
		}
		if (ts.isEnumMember(node)) return enumMember(node);
		if (ts.isPrefixUnaryExpression(node)) {
			const op = ts.tokenToString(node.operator);
			if (op === '!') {
				const operand = read(node.operand);
				return operand === undefined ? undefined : !truth(operand);
			}
			if (op !== '-' && op !== '+' && op !== '~') return undefined;
			// A sign on a literal belongs to its text. Preserve one rounding
			// for contextual f32, including negative zero and subnormals.
			if (op !== '~' && ts.isNumericLiteral(node.operand)) return literal(op + node.operand.getText());
			const a = resolve(node.operand);
			return a && operation(node, op, a);
		}
		if (ts.isBinaryExpression(node)) {
			const op = ts.tokenToString(node.operatorToken.kind);
			const a = resolve(node.left);
			if (!a) return undefined;
			const b = resolve(node.right);
			if (!b) return undefined;
			if (comparisons.has(op)) return compare(op, a.value, b.value);
			return operation(node, op, a, b);
		}
		if (ts.isConditionalExpression(node)) {
			const condition = read(node.condition);
			if (condition === undefined) return undefined;
			const a = read(node.whenTrue), b = read(node.whenFalse);
			if (a !== undefined && b !== undefined && typeof a === typeof b) return truth(condition) ? a : b;
		}
		return undefined;
	}

	function read(node) {
		// Plain JavaScript always uses ECMAScript arithmetic, even through
		// an import into TypeScript. Its values are typed f64 (§19). Only
		// the standard constants resolve there, for example Math.PI.
		if (!node || node.pos < 0) return undefined;
		if (node.flags & ts.NodeFlags.JavaScriptFile)
			return ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) ? binding(node, true) : undefined;
		if (cache.has(node)) return cache.get(node);
		// Recursive const and enum references do not establish a value.
		cache.set(node, undefined);
		try {
			const value = evaluate(node);
			cache.set(node, value);
			return value;
		} catch (error) {
			cache.delete(node);
			diagnostic(node, error);
		}
	}

	function resolve(node) {
		const result = read(node);
		return typeof result === 'boolean' ? undefined : result;
	}

	// Pass the declarations of a numeric enum (including merged parts) or
	// members of a numeric literal union. Computed enum members convert to
	// the group's kind. A nonconstant union member needs the type checker.
	resolve.underlyingType = nodes => {
		const constants = [];
		for (const node of nodes) {
			const value = resolve(node);
			if (value) {
				constants.push(value);
				continue;
			}
			if (!ts.isEnumMember(node) || !node.initializer) return undefined;
			// Use the checker only to distinguish a runtime numeric expression
			// from a string enum or missing type. Its numeric values are lossy.
			const type = checker.getTypeAtLocation(node.initializer);
			if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)
				|| !checker.isTypeAssignableTo(type, checker.getNumberType())) return undefined;
		}
		try {
			return nodes.length ? underlyingType(constants) : undefined;
		} catch (error) {
			diagnostic(nodes[0].parent, error);
		}
	};
	return resolve;
}
