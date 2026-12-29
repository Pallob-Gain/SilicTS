// SilicTS per-function flow analysis for source diagnostics only. Project license not selected.
// Facts do not leave the source checker. In particular no range is emitted to a package.
import ts from 'typescript';
import { constantType, convertConstant, defaultType, extremumFact, isFloat, numericTypes, refineInteger,
	ringLeaf, ringOperation, storageType, transfer, typeFact } from './numeric-rules.mjs';
import { cast, comparison, contains, equal, hull, join, layout, min, max,
	refine, singleton, thresholds, widen, width } from './numeric-facts.mjs';
import { numericDiagnostics } from './numeric-warnings.mjs';
import { presentType } from './optional-types.mjs';
import { includesBigInt } from './bigint-comparisons.mjs';

const arithmetic = new Set(['+', '-', '*', '/', '%', '<<', '>>', '>>>', '|', '&', '^', '**']);
const comparisons = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '===': '===', '!=': '!=', '!==': '!==' };
const math = new Set(['min', 'max', 'floor', 'ceil', 'round', 'trunc', 'abs', 'sign', 'sqrt',
	'log', 'exp', 'sin', 'cos', 'tan', 'pow', 'imul', 'clz32']);
const rounded = new Set(['floor', 'ceil', 'trunc', 'round']);
const numeric = k => k === 'int' || k === 'uint' || numericTypes.includes(k);
const unparen = n => ts.skipParentheses(n);
const unary = n => ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n);
const token = n => ts.tokenToString(n.operatorToken?.kind ?? n.operator);
const increment = n => unary(n) && (token(n) === '++' || token(n) === '--');
function replace(state, other) {
	state.clear();
	if (other) for (const [k, v] of other) state.set(k, v);
}

// A property signature in the type system alone cannot exclude an accessor
// of an implementing class. Check the entry graph, including imported code.
export function numericAccessorNames(program) {
	const unsafe = new Set();
	function add(key) {
		if (key && ts.isComputedPropertyName(key)) key = key.expression;
		if (key && (ts.isIdentifier(key) && !ts.isComputedPropertyName(key.parent) && !ts.isCallExpression(key.parent)
			|| ts.isStringLiteralLike(key) || ts.isNumericLiteral(key))) unsafe.add(key.text);
		else unsafe.add('*');
	}
	function visit(node) {
		if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) add(node.name);
		if (ts.isCallExpression(node)) {
			const target = unparen(node.expression);
			if (ts.isPropertyAccessExpression(target) && target.name.text === 'defineProperty') add(node.arguments[1]);
			if (ts.isPropertyAccessExpression(target) && target.name.text === 'defineProperties') unsafe.add('*');
			if (ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) &&
				['defineProperty', 'defineProperties'].includes(target.argumentExpression.text)) unsafe.add('*');
		}
		ts.forEachChild(node, visit);
	}
	for (const source of program.getSourceFiles()) visit(source);
	return unsafe;
}

function scopes(source, symbol) {
	const owners = new Map(), captured = new Set(), writes = new Set();
	const bodies = [source], constants = new Map();
	const protectedBlocks = [], modified = new Map();
	function mark(target) {
		target = unparen(target);
		if (ts.isIdentifier(target)) {
			const id = symbol(target);
			writes.add(id);
			for (const block of protectedBlocks) block.add(id);
		} else if (ts.isArrayLiteralExpression(target)) target.elements.forEach(mark);
		else if (ts.isObjectLiteralExpression(target)) target.properties.forEach(mark);
		else if (ts.isBinaryExpression(target)) mark(target.left);
		else if (ts.isPropertyAssignment(target)) mark(target.initializer);
		else if (ts.isShorthandPropertyAssignment(target)) mark(target.name);
		else if (ts.isSpreadElement(target) || ts.isSpreadAssignment(target)) mark(target.expression);
	}
	function walk(node, owner) {
		if (ts.isFunctionLike(node) && node.body) {
			owner = node;
			bodies.push(node);
		}
		if (ts.isIdentifier(node)) {
			const id = symbol(node);
			if (id && owners.has(id) && owners.get(id) !== owner) captured.add(id);
			if (id) owners.set(id, owner);
		}
		if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind)) mark(node.left);
		if (increment(node)) mark(node.operand);
		if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
			!ts.isVariableDeclarationList(node.initializer)) mark(node.initializer);
		if (ts.isNumericLiteral(node)) {
			const value = node.getText().replaceAll('_', '');
			if (/^(?:\d+|0[xbo][0-9a-f]+)$/i.test(value) && value.length <= 80) {
				if (!constants.has(owner)) constants.set(owner, []);
				constants.get(owner).push(BigInt(value));
			}
		}
		const protectedBlock = ts.isBlock(node) && (ts.isCatchClause(node.parent) ||
			ts.isTryStatement(node.parent) && node.parent.tryBlock === node);
		if (protectedBlock) {
			modified.set(node, new Set());
			protectedBlocks.push(modified.get(node));
		}
		ts.forEachChild(node, child => walk(child, owner));
		if (protectedBlock) protectedBlocks.pop();
	}
	walk(source, source);
	return { captured, writes, bodies, constants, modified };
}

function container(node, checker, builtins) {
	if (!builtins) return;
	const type = checker.getTypeAtLocation(node);
	if (type.flags & ts.TypeFlags.StringLike) return 'string';
	if (builtins.isType(type, 'Array') || builtins.isType(type, 'ReadonlyArray')) return 'array';
	const intrinsic = builtins.intrinsics.get(type.getSymbol());
	if (intrinsic?.kind !== 'native-type') return;
	const name = intrinsic.representation;
	if (name === 'Map' || name === 'Set') return 'collection';
	if (name === 'ArrayBuffer' || name === 'DataView') return 'storage';
	if (name === 'Buffer' || name.endsWith('Array')) return 'array';
}

function trustedSize(node, checker, builtins) {
	if (!ts.isPropertyAccessExpression(node) || !['length', 'size', 'byteLength'].includes(node.name.text)) return false;
	return !!container(node.expression, checker, builtins);
}

// The numeric return type after a successful UTC access excludes invalid
// dates. Do not apply these ranges to older floating APIs which return NaN.
const calendar = new Map([
	['getUTCFullYear', [-271821n, 275760n]], ['getUTCMonth', [0n, 11n]],
	['getUTCDate', [1n, 31n]], ['getUTCDay', [0n, 6n]], ['getUTCHours', [0n, 23n]],
	['getUTCMinutes', [0n, 59n]], ['getUTCSeconds', [0n, 59n]],
	['getUTCMilliseconds', [0n, 999n]], ['getTimezoneOffset', [0n, 0n]],
]);

export function analyzeNumericRanges(sourceFile, options) {
	const { checker, builtins, kindOf, constant = () => undefined, pointer = 32, program,
		accessorNames = program ? numericAccessorNames(program) : new Set(['*']) } = options;
	const conversions = new Map(options.conversions);
	const facts = new Map(), operations = new Map(), proofs = new Map(), origins = new Map();
	const recorded = { facts, operations, proofs, origins };
	const symbol = node => ts.isShorthandPropertyAssignment(node.parent)
		? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
	const { captured, writes, bodies, constants, modified } = scopes(sourceFile, symbol);
	const places = new Map(), roots = new Map(), immutable = new Map();
	const kinds = new Map();
	let owner, limits, flow = true, visits;
	function kind(node) {
		if (!kinds.has(node)) {
			const raw = kindOf(node);
			kinds.set(node, numeric(raw) ? storageType(raw) : undefined);
		}
		return kinds.get(node);
	}
	// Read literal types from their source spelling. TypeScript rounds
	// large integer literals to binary64 in its own type representation.
	const literalBounds = new Map();
	function literalFact(type, k) {
		if (!type) return;
		if (!literalBounds.has(k)) literalBounds.set(k, new Map());
		const cache = literalBounds.get(k);
		if (cache.has(type)) return cache.get(type);
		cache.set(type, undefined);
		let value;
		if (ts.isLiteralTypeNode(type)) {
			const c = constant(type);
			if (c) value = singleton(convertConstant(c, k, pointer));
		} else if (ts.isParenthesizedTypeNode(type)) value = literalFact(type.type, k);
		else if (ts.isUnionTypeNode(type)) {
			for (const part of type.types) {
				const next = literalFact(part, k);
				if (!next) return;
				value = value ? hull(value, next) : next;
			}
		} else if (ts.isTypeReferenceNode(type)) {
			let target = symbol(type.typeName);
			if (target?.flags & ts.SymbolFlags.Alias) target = checker.getAliasedSymbol(target);
			const decl = target?.declarations?.[0];
			if (decl && ts.isTypeAliasDeclaration(decl)) value = literalFact(decl.type, k);
		}
		cache.set(type, value);
		return value;
	}
	function full(node) {
		const k = kind(node);
		if (!k) return;
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			const declared = symbol(ts.isIdentifier(node) ? node : node.name)?.valueDeclaration;
			const literals = literalFact(declared?.type, k);
			if (literals) return literals;
		}
		const base = typeFact(k, pointer);
		if (!isFloat(k) && trustedSize(node, checker, builtins)) return { ...base, lo: 0n, hi: min(base.hi, 1048576n) };
		if (!isFloat(k) && builtins && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			const method = node.expression;
			const range = calendar.get(method.name.text);
			if (range && builtins.isType(presentType(checker, method.expression), 'Date') &&
				range[0] >= base.lo && range[1] <= base.hi) return { ...base, lo: range[0], hi: range[1] };
		}
		return base;
	}
	function data(node) {
		if (trustedSize(node, checker, builtins)) return true;
		const declarations = symbol(node.name)?.declarations;
		if (!declarations?.length || !declarations.every(d => ts.isPropertyDeclaration(d)
			|| ts.isPropertySignature(d) || ts.isPropertyAssignment(d) || ts.isParameter(d))) return false;
		return ts.isPrivateIdentifier(node.name) || !accessorNames.has('*') && !accessorNames.has(node.name.text);
	}
	function place(node) {
		if (!flow) return;
		node = unparen(node);
		if (places.has(node)) return places.get(node);
		const names = [];
		let current = node;
		while (ts.isPropertyAccessExpression(current)) {
			if (names.length >= 2 || !data(current) || current.questionDotToken) return;
			names.unshift(current.name.text);
			current = unparen(current.expression);
		}
		const root = current.kind === ts.SyntaxKind.ThisKeyword ? owner : ts.isIdentifier(current) && symbol(current);
		if (!root || writes.has(root) && (owner === sourceFile || captured.has(root))) return;
		if (!roots.has(root)) roots.set(root, new Map());
		const group = roots.get(root), key = JSON.stringify(names);
		if (!group.has(key)) group.set(key, { root, names });
		const result = group.get(key);
		places.set(node, result);
		return result;
	}
	function invalidate(env, name) {
		for (const loc of env.keys()) if (loc.names.length && (!name || loc.names.includes(name))) env.delete(loc);
	}
	function indexed(node) {
		const key = facts.get(node.argumentExpression);
		return key && !isFloat(key.kind) && container(node.expression, checker, builtins) === 'array';
	}
	function write(env, target, value, source) {
		target = unparen(target);
		const loc = place(target);
		if (ts.isIdentifier(target)) {
			const root = symbol(target);
			for (const key of env.keys()) if (key.root === root) env.delete(key);
		} else if (ts.isPropertyAccessExpression(target)) invalidate(env, data(target) ? target.name.text : undefined);
		else if (ts.isElementAccessExpression(target)) invalidate(env, indexed(target) ? 'length' : undefined);
		else env.clear(); // Destructuring or an unmodelled write.
		// A property receiver is evaluated before its right-hand side. In
		// p.a = (p = other, 0), the write targets the old p, not other.
		// Retain only local stores and let a subsequent guard establish
		// fresh facts for a property.
		if (loc && value && !loc.names.length) {
			const decl = loc.root.valueDeclaration;
			if (source && decl && !decl.type && !ts.getJSDocType(decl)) {
				const origin = origins.get(source) ?? unparen(source);
				if (operations.get(origin)?.op === '/') value = { ...value, origin };
			}
			env.set(loc, value);
			return value;
		}
	}
	function remember(node, value, proof) {
		if (!value) return;
		facts.set(node, value);
		if (!isFloat(value.kind)) proofs.set(node, proof ?? ringLeaf(value.lo, value.hi));
		return value;
	}
	function resolveCall(node) {
		if (!builtins || !ts.isCallExpression(node)) return;
		const callee = unparen(node.expression);
		const member = ts.isPropertyAccessExpression(callee);
		const base = member ? unparen(callee.expression) : callee;
		if (!ts.isIdentifier(base) || !builtins.isGlobal(base, base.text)) return;
		const method = member && callee.name.text;
		if (base.text === 'Math' && math.has(method)) return { math: method };
		if (numeric(base.text) && (!member || ['wrap', 'saturate', 'trunc', 'tryFrom'].includes(method)))
			return { to: storageType(base.text), mode: method || 'checked' };
		if (['isFinite', 'isNaN'].includes(method || base.text) && (!member || base.text === 'Number'))
			return { guard: method || base.text };
	}
	function writeBack(node, left, right, op, a, b, target) {
		if (!b || !['+', '-', '*', '<<', '&', '|', '^'].includes(op) || isFloat(a.kind) || isFloat(b.kind)) return;
		let store = node;
		while (ts.isParenthesizedExpression(store.parent)) store = store.parent;
		const parent = store.parent;
		const dest = target ? left : ts.isBinaryExpression(parent) && token(parent) === '=' && parent.left;
		if (!dest || !ts.isIdentifier(unparen(dest))) return;
		const id = symbol(unparen(dest));
		const same = expr => expr && ts.isIdentifier(unparen(expr)) && symbol(unparen(expr)) === id;
		const other = same(left) ? b : same(right) ? a : undefined;
		const kindOfDest = kind(unparen(dest));
		if (!other || !kindOfDest || isFloat(kindOfDest) || width(kindOfDest, pointer) >= 32) return;
		const inferred = !!id?.valueDeclaration && !id.valueDeclaration.type && !ts.getJSDocType(id.valueDeclaration);
		return { writeBack: contains(typeFact(kindOfDest, pointer), other), inferred };
	}
	function operation(node, op, left, right, a, b, target) {
		if (!a || right && !b) return;
		// The facts of x: f64 | bigint cover only its number type.
		if ([left, right].some(item => item && includesBigInt(checker.getTypeAtLocation(item)))) {
			if (target) write(target.env, left);
			return;
		}
		const l = constant(left), r = right && constant(right);
		const asConstant = (c, other) => singleton(convertConstant(c,
			constantType(c, other, { pointer, op, destination: kind(node) }), pointer));
		if (l && b && !r) a = asConstant(l, b.kind);
		if (r && !l) b = asConstant(r, a.kind);
		if (comparisons[op]) {
			operations.set(node, { op, left, right, a, b, comparison: true });
			return;
		}
		const c = constant(node);
		const supplied = kind(node) ?? (c && defaultType(c));
		const result = c && supplied ? singleton(convertConstant(c, supplied, pointer))
			: transfer({ op, a, b, pointer, floatDefault: supplied });
		const update = writeBack(node, left, right, op, a, b, target);
		operations.set(node, { op, left, right, a, b, result, write: !!target,
			writeBack: update?.writeBack ?? false, inferred: update?.inferred });
		const proof = isFloat(result.kind) ? undefined : c?.ring ?? ringOperation(op,
			proofs.get(left), right ? proofs.get(right) : b && ringLeaf(b.lo, b.hi), width(result.kind, pointer));
		if (proof) proofs.set(node, proof);
		if (!target) return remember(node, result, proof);
		if (!options.conversions?.has(node)) conversions.set(node, { to: a.kind, ...update });
		const stored = cast(result, a.kind, pointer);
		write(target.env, left, stored);
		return ts.isPostfixUnaryExpression(node) ? a : stored;
	}
	function call(node, env) {
		const id = resolveCall(node);
		if (!id) evaluate(node.expression, env);
		const args = node.arguments.map(x => evaluate(x, env));
		if (!id) {
			const callee = unparen(node.expression);
			if (args[0] && ts.isIdentifier(callee) && builtins?.isGlobal(callee, 'String'))
				operations.set(node, { op: 'text', left: node.arguments[0] });
			invalidate(env);
			return;
		}
		const [a, b] = args;
		if ((id.math === 'min' || id.math === 'max') && args.length > 2 && args.every(Boolean) && kind(node)) {
			const target = kind(node);
			const inputs = args.map((fact, i) => {
				const c = constant(node.arguments[i]);
				if (!c) return fact;
				const k = constantType(c, target, { op: id.math, pointer, destination: target });
				return singleton(convertConstant(c, k, pointer));
			});
			const result = extremumFact(id.math, inputs, target, pointer);
			operations.set(node, { op: id.math, result, operands: inputs.map((fact, i) => [fact, node.arguments[i]]) });
			return result;
		}
		if (id.math && a && args.length <= 2) {
			if (['pow', 'imul'].includes(id.math) && !b) return;
			return operation(node, id.math, node.arguments[0], node.arguments[1], a, b);
		}
		if (id.to && a && args.length === 1) {
			if (!conversions.has(node.arguments[0])) conversions.set(node.arguments[0], id);
			if (id.mode !== 'tryFrom') return cast(a, id.to, pointer, id.mode);
		}
	}
	function alternative(node, env) {
		const [yes, no] = branch(node.condition, env);
		const vals = [];
		for (const [expr, state] of [[node.whenTrue, yes], [node.whenFalse, no]]) {
			if (!state) continue;
			const fact = evaluate(expr, state);
			vals.push(cast(fact, kind(node), pointer));
		}
		replace(env, join(yes, no));
		return vals.length === 1 ? vals[0] : hull(...vals);
	}
	function expr(node, env) {
		if (ts.isParenthesizedExpression(node)) {
			const a = evaluate(node.expression, env);
			if (a) origins.set(node, origins.get(node.expression) ?? node.expression);
			return remember(node, a, proofs.get(node.expression));
		}
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			if (ts.isPropertyAccessExpression(node)) {
				evaluate(node.expression, env);
				if (!data(node)) invalidate(env);
			}
			const key = place(node);
			if (!key) return;
			const value = env.get(key) ?? (!key.names.length && !writes.has(key.root) ? immutable.get(key.root) : undefined);
			if (!value?.origin) return value;
			// Origin belongs to this read, not the declaration. A later store
			// or a join with an unrelated value ends this proof.
			const { origin, ...fact } = value;
			origins.set(node, origin);
			return fact;
		}
		if (ts.isBinaryExpression(node)) {
			const op = token(node);
			if (op === '&&' || op === '||') {
				const [yes, no] = branch(node, env);
				replace(env, join(yes, no));
				return;
			}
			const a = evaluate(node.left, env);
			if (op === '??' || op === '??=' || op === '||=' || op === '&&=') {
				// The left side always runs. The right side can run or be
				// skipped, including a conditional store to the left place.
				const skipped = new Map(env);
				const b = evaluate(node.right, env);
				if (op !== '??') write(env, node.left, cast(b, kind(node.left), pointer), node.right);
				replace(env, join(skipped, env));
				const result = kind(node);
				if (result) return hull(cast(a, result, pointer), cast(b, result, pointer));
				return;
			}
			const b = evaluate(node.right, env);
			if (op === '=') {
				const stored = cast(b, kind(node.left), pointer);
				write(env, node.left, stored, node.right);
				return stored;
			}
			if (ts.isAssignmentOperator(node.operatorToken.kind)) {
				if (!a || !b) { write(env, node.left); return; }
				return operation(node, op.slice(0, -1), node.left, node.right, a, b, { env });
			}
			if (op === ',') return b;
			if (op === '+' && (!a || !b) || !comparisons[op] && !arithmetic.has(op)) {
				invalidate(env);
				if (op === '+' && (a || b) && checker.getTypeAtLocation(node).flags & ts.TypeFlags.StringLike)
					operations.set(node, { op: 'text', left: a ? node.left : node.right });
			}
			if (comparisons[op] || arithmetic.has(op)) return operation(node, op, node.left, node.right, a, b);
			return;
		}
		if (unary(node)) {
			const a = evaluate(node.operand, env), op = token(node);
			if (increment(node)) {
				if (!a) { write(env, node.operand); return; }
				return operation(node, op[0], node.operand, undefined, a, singleton({ kind: 'i32', value: 1n }), { env });
			}
			if (['+', '-', '~'].includes(op)) return operation(node, op, node.operand, undefined, a);
			return;
		}
		if (ts.isConditionalExpression(node)) return alternative(node, env);
		if (ts.isCallExpression(node)) return call(node, env);
		if (ts.isFunctionLike(node)) return;
		if (ts.isTemplateSpan(node) || ts.isJsxExpression(node) && node.expression) {
			const a = evaluate(node.expression, env);
			if (a) operations.set(node, { op: 'text', left: node.expression });
			invalidate(env);
			return;
		}
		if (ts.isDeleteExpression(node)) {
			evaluate(node.expression, env);
			write(env, node.expression);
			return;
		}
		ts.forEachChild(node, child => { if (!ts.isTypeNode(child)) evaluate(child, env); });
		if (ts.isAwaitExpression(node) || ts.isYieldExpression(node) || ts.isNewExpression(node)
			|| ts.isTaggedTemplateExpression(node) || ts.isElementAccessExpression(node) && !indexed(node)
			|| ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) invalidate(env);
	}
	function evaluate(node, env) {
		if (!node || ts.isTypeNode(node)) return;
		// A loop back edge may invalidate any fact derived on the first visit.
		facts.delete(node);
		proofs.delete(node);
		operations.delete(node);
		origins.delete(node);
		const value = expr(node, env);
		// An optional chain may skip argument or index evaluation completely.
		if (ts.isOptionalChain(node)) env.clear();
		if (value) return remember(node, value, proofs.get(node));
		const c = constant(node);
		const k = c && (kind(node) ?? defaultType(c));
		return remember(node, k ? singleton(convertConstant(c, k, pointer)) : full(node), c?.ring);
	}
	function narrow(node, a, op, b, truth, env) {
		node = unparen(node);
		const key = place(node);
		if (key) {
			const limited = refine(a, op, b, truth);
			if (!limited) return false;
			const origin = env.get(key)?.origin;
			env.set(key, origin ? { ...limited, origin } : limited);
			return true;
		}
		const proof = operations.get(node);
		if (!proof || proof.write || !['-', '+', 'abs'].includes(proof.op)) return true;
		const input = place(proof.left);
		if (!input || proof.b && (proof.b.lo !== proof.b.hi || !constant(proof.right))) return true;
		const bounded = refine(a, op, b, truth);
		if (!bounded) return false;
		const original = proof.a;
		if (isFloat(a.kind)) {
			if (proof.b || !isFloat(original.kind) || proof.op === '+') return true;
			const lo = max(original.lo, -bounded.hi);
			const hi = min(original.hi, proof.op === '-' ? -bounded.lo : bounded.hi);
			if (lo <= hi) env.set(input, { ...original, lo, hi, mayNaN: bounded.mayNaN });
			return true;
		}
		// An exact inverse is safe only if the forward operation cannot
		// wrap. refineInteger proves that before intersecting either bound.
		const form = proof.b ? proof.op : proof.op === '-' ? 'neg' : proof.op === '+' ? 'x' : 'abs';
		const context = layout(a.kind, pointer);
		if (proof.b && !contains(context, proof.b)) return true;
		let fact = refineInteger(original, context, form, proof.b?.lo, '>=', bounded.lo);
		if (fact) fact = refineInteger(fact, context, form, proof.b?.lo, '<=', bounded.hi);
		if (fact) env.set(input, fact);
		return !!fact;
	}
	function guard(node, env, truth) {
		const compare = operations.get(node);
		if (compare?.comparison) {
			const { left, right, a, b, op } = compare;
			if (comparison(op, a, b) === !truth) return;
			// A call or store on the right could have replaced the value of
			// the left operand between its evaluation and the branch.
			if ((constant(right) || place(right)) && !narrow(left, a, op, b, truth, env)) return;
			if (!narrow(right, b, comparisons[op], a, truth, env)) return;
			if (op.includes('=') && op.length >= 2 && !['>=', '<='].includes(op) && truth !== op.startsWith('!')) {
				for (const [x, y] of [[left, right], [right, left]]) {
					const info = operations.get(unparen(x));
					const key = place(y);
					if (rounded.has(info?.op) && key && place(info.left) === key && isFloat(info.a.kind))
						env.set(key, { ...env.get(key) ?? info.a, mayNaN: false, integral: true });
				}
			}
		} else if (ts.isCallExpression(node) && node.arguments.length === 1) {
			const test = resolveCall(node)?.guard;
			const arg = node.arguments[0], a = facts.get(arg), key = place(arg);
			if (key && a && isFloat(a.kind) && (test === 'isNaN' && !truth || test === 'isFinite' && truth)) {
				const bound = test === 'isFinite' ? Number.MAX_VALUE : Infinity;
				env.set(key, { ...a, mayNaN: false, lo: max(a.lo, -bound), hi: min(a.hi, bound) });
			}
		} else if (ts.isBinaryExpression(node) && ['===', '!=='].includes(token(node)) && truth === (token(node) === '!==')) {
			const left = unparen(node.left), right = unparen(node.right);
			const [x, y] = ts.isCallExpression(left) ? [left, right] : [right, left];
			if (ts.isCallExpression(x) && x.arguments.length === 1 && resolveCall(x)?.mode === 'tryFrom'
				&& ts.isIdentifier(y) && builtins.isGlobal(y, 'undefined')) {
				const arg = x.arguments[0], a = facts.get(arg), key = place(arg);
				const k = typeFact(resolveCall(x).to, pointer);
				if (key && a && !isFloat(k.kind)) {
					const lo = refine(a, '>=', k, true);
					const limited = lo && refine(lo, '<=', k, true);
					if (limited) env.set(key, isFloat(a.kind) ? { ...limited, integral: true } : limited);
				}
			}
		} else {
			const a = facts.get(node), key = place(node);
			if (a && key && (truth || !a.mayNaN)) {
				const fact = refine(a, '!=', { lo: 0n, hi: 0n }, truth);
				if (!fact) return;
				env.set(key, truth && isFloat(a.kind) ? { ...fact, mayNaN: false } : fact);
			}
		}
		return env;
	}
	function branch(node, env) {
		if (!env) return [];
		node = unparen(node);
		if (ts.isPrefixUnaryExpression(node) && token(node) === '!') {
			const [yes, no] = branch(node.operand, env);
			return [no, yes];
		}
		if (ts.isBinaryExpression(node) && ['&&', '||'].includes(token(node))) {
			const [yes, no] = branch(node.left, env);
			if (token(node) === '&&') {
				const [a, b] = branch(node.right, yes);
				return [a, join(no, b)];
			}
			const [a, b] = branch(node.right, no);
			return [join(yes, a), b];
		}
		evaluate(node, env);
		if (!flow) return [new Map(), new Map()];
		return [guard(node, new Map(env), true), guard(node, env, false)];
	}
	// const { x = 0.5 } = row can lose a fraction like const x = 0.5. The default can run or be skipped.
	// A getter or iterator that the pattern calls can change fields, but no variable that has a place here.
	function pattern(name, env) {
		if (ts.isIdentifier(name)) return write(env, name);
		for (const element of name.elements) if (ts.isBindingElement(element)) {
			invalidate(env);
			if (element.initializer) {
				const skipped = new Map(env);
				evaluate(element.initializer, env);
				replace(env, join(skipped, env));
			}
			pattern(element.name, env);
		}
		invalidate(env);
	}
	function declare(list, env) {
		for (const decl of list.declarations) {
			const fact = evaluate(decl.initializer, env);
			if (!ts.isIdentifier(decl.name)) {
				pattern(decl.name, env);
				continue;
			}
			const value = cast(fact, kind(decl.name), pointer);
			const stored = write(env, decl.name, value, decl.initializer);
			if (stored) {
				const id = symbol(decl.name);
				if (!writes.has(id) && (owner === sourceFile || captured.has(id))) immutable.set(id, stored);
			}
		}
	}
	function statements(nodes, env, edges) {
		for (const node of nodes) {
			env = statement(node, env, edges);
			if (!env) break;
		}
		return env;
	}
	// The states that leave a statement by a jump: to the end or the next
	// step of the closest loop or switch, or of the statement with a label.
	function jumps(outer) {
		return { breaks: [], continues: [], labels: new Map(outer && [...outer.labels.keys()].map(name => [name, { breaks: [], continues: [] }])) };
	}
	function pass(from, to, state = env => env) {
		for (const name of ['breaks', 'continues']) for (const env of from[name]) {
			const next = state(env);
			if (next) to[name].push(next);
		}
	}
	function loop(node, entry, outer) {
		const labels = [];
		for (let at = node.parent; ts.isLabeledStatement(at); at = at.parent) labels.push(at.label.text);
		const iterate = ts.isForOfStatement(node) || ts.isForInStatement(node);
		const nativeStep = ts.isForOfStatement(node) && !node.awaitModifier &&
			['array', 'string', 'collection'].includes(container(node.expression, checker, builtins));
		const post = ts.isDoStatement(node);
		const test = ts.isForStatement(node) ? node.condition : node.expression;
		if (iterate) evaluate(node.expression, entry);
		else if (ts.isForStatement(node) && node.initializer) {
			if (ts.isVariableDeclarationList(node.initializer)) declare(node.initializer, entry);
			else evaluate(node.initializer, entry);
		}
		function visit(head) {
			const edges = jumps(outer);
			for (const name of labels) edges.labels.set(name, edges);
			let back = new Map(head), exit;
			if (iterate) {
				if (!nativeStep) invalidate(back);
				exit = new Map(back);
				if (ts.isVariableDeclarationList(node.initializer)) declare(node.initializer, back);
				else write(back, node.initializer);
			} else if (!post && test) [back, exit] = branch(test, back);
			back = join(back && statement(node.statement, back, edges), ...edges.continues);
			if (back && ts.isForStatement(node)) evaluate(node.incrementor, back);
			if (post) [back, exit] = branch(test, back);
			return { back, exit: join(exit, ...edges.breaks), edges };
		}
		// Only the last visit has the final ranges.
		function leave({ exit, edges }) {
			for (const [name, target] of outer.labels) if (!labels.includes(name)) pass(edges.labels.get(name), target);
			return exit;
		}
		if (!flow) { visit(entry); return new Map(); }
		let head = entry;
		for (let i = 1; ; i++) {
			const { back } = visit(head);
			const next = join(entry, back);
			if (equal(head, next)) break;
			head = i >= 3 ? widen(head, next, limits) : next;
			if (i > 64) head = new Map();
			if (i > 65) return leave(visit(new Map()));
		}
		for (let n = 0; n < 2; n++) head = join(entry, visit(head).back);
		return leave(visit(head));
	}
	function selection(node, env, edges) {
		const key = evaluate(node.expression, env);
		const exits = [], local = { ...edges, breaks: exits };
		let fallthrough, unmatched = env;
		const cases = node.caseBlock.clauses;
		const simple = cases.every(item => !item.expression || constant(item.expression));
		if (!simple) env.clear();
		let hasDefault = false;
		const seen = new Set();
		for (const item of cases) {
			let match = new Map(unmatched ?? env);
			if (item.expression) {
				const value = evaluate(item.expression, match);
				if (simple && key && value && unmatched) {
					const c = constant(item.expression);
					const bound = singleton(convertConstant(c, constantType(c, key.kind, { pointer, op: '===' }), pointer));
					const name = String(bound.lo);
					if (seen.has(name)) operations.set(item.expression, { repeated: true });
					seen.add(name);
					if (!narrow(node.expression, key, '===', bound, true, match)) match = undefined;
					narrow(node.expression, unmatched.get(place(node.expression)) ?? key, '===', bound, false, unmatched);
				}
			} else hasDefault = true;
			fallthrough = statements(item.statements, join(match, fallthrough), local);
		}
		return join(...exits, fallthrough, !hasDefault && unmatched);
	}
	const exhausted = Symbol('range analysis budget');
	function statement(node, env, edges) {
		if (!env) return;
		if (flow && !ts.isLabeledStatement(node) && ++visits > 4096) throw exhausted;
		if (ts.isBlock(node) || ts.isSourceFile(node)) return statements(node.statements, env, edges);
		if (ts.isVariableStatement(node)) declare(node.declarationList, env);
		else if (ts.isExpressionStatement(node)) {
			evaluate(node.expression, env);
			if (ts.isCallExpression(node.expression) &&
				checker.getTypeAtLocation(node.expression).flags & ts.TypeFlags.Never) return;
		} else if (ts.isIfStatement(node)) {
			const [yes, no] = branch(node.expression, env);
			return join(statement(node.thenStatement, yes, edges), node.elseStatement ? statement(node.elseStatement, no, edges) : no);
		} else if (ts.isIterationStatement(node, false)) return loop(node, env, edges);
		else if (ts.isSwitchStatement(node)) return selection(node, env, edges);
		else if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
			evaluate(node.expression, env);
			return;
		} else if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
			const target = node.label ? edges.labels.get(node.label.text) : edges;
			target?.[ts.isBreakStatement(node) ? 'breaks' : 'continues'].push(env);
			return;
		} else if (ts.isTryStatement(node)) {
			const out = jumps(edges);
			// A throw may occur inside any expression. A return or loop exit
			// also visits finally. Keep only untouched locals from try entry.
			const safe = new Map(env);
			function forget(block) {
				const changed = modified.get(block);
				for (const key of safe.keys()) if (key.names.length || changed.has(key.root)) safe.delete(key);
			}
			forget(node.tryBlock);
			const normal = statement(node.tryBlock, env, out);
			const caught = node.catchClause && statement(node.catchClause.block, new Map(safe), out);
			if (node.catchClause) forget(node.catchClause.block);
			const cleanup = node.finallyBlock && statement(node.finallyBlock, safe, edges);
			const after = state => node.finallyBlock ? cleanup && new Map(cleanup) : state;
			pass(out, edges, after);
			for (const [name, target] of edges.labels) pass(out.labels.get(name), target, after);
			return node.finallyBlock ? (normal || caught) && cleanup : join(normal, caught);
		} else if (ts.isLabeledStatement(node)) {
			const own = { breaks: [], continues: [] };
			const after = statement(node.statement, env, { ...edges, labels: new Map(edges.labels).set(node.label.text, own) });
			return join(after, ...own.breaks);
		}
		else if (!ts.isFunctionLike(node)) evaluate(node, env);
		return env;
	}
	for (owner of bodies) {
		limits = thresholds(constants.get(owner) ?? [], pointer);
		visits = 0;
		flow = true;
		const body = owner === sourceFile ? sourceFile : owner.body;
		function visit() {
			const env = new Map();
			if (owner.parameters) for (const parameter of owner.parameters) {
				evaluate(parameter.initializer, new Map());
				pattern(parameter.name, new Map());
			}
			if (ts.isSourceFile(body) || ts.isBlock(body)) statement(body, env, jumps());
			else evaluate(body, env);
		}
		try { visit(); }
		catch (error) {
			if (error !== exhausted) throw error;
			// Large functions may only use type facts.
			flow = false;
			visit();
		}
	}
	const diagnostics = numericDiagnostics(sourceFile, { ...options, conversions, constant }, recorded);
	return { facts, diagnostics };
}
