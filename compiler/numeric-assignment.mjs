// SilicTS machine-numeric assignment analysis (S3.2 and A.3). Project license not selected.
import ts from 'typescript';
import { numericSeeds } from './numeric-overloads.mjs';
import { indexedType, isInferredField, slotSource } from './pattern-members.mjs';
import { commonType, constantType, resultType, defaultType, isFloat, machineType, promote, storageType, typeFact } from './numeric-rules.mjs';

const ladder = ['i32', 'u32', 'i64', 'u64'];
const shifts = new Set(['<<', '>>', '>>>']);
const binary = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', ...shifts]);
const unary = new Set(['+', '-', '~']);
const bits = new Set(['&', '|', '^', ...shifts]);

function reject(node, message, code = 98016) {
	throw Object.assign(new RangeError(message), { node, code });
}

function operand(node) {
	while (ts.isParenthesizedExpression(node) ||
		(ts.isPrefixUnaryExpression(node) && unary.has(ts.tokenToString(node.operator)))) node = node.expression ?? node.operand;
	return node;
}

// The caller resolves the operand's identity, including member aliases. A
// shift count is never a width constraint on a binding used as the count.
export function bitOperands(node) {
	if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.TildeToken) return [operand(node.operand)];
	if (!ts.isBinaryExpression(node)) return [];
	const op = ts.tokenToString(node.operatorToken.kind)?.replace(/=$/, '');
	if (!bits.has(op)) return [];
	return shifts.has(op) ? [operand(node.left)] : [operand(node.left), operand(node.right)];
}

// Keep maximal independent subexpressions whole. In x = x + f(x), the
// result of the call participates, not the argument's type. The same
// distinction applies to a non-self-referencing subtree containing >>>.
export function numericWrite(value, compound, readsBinding) {
	const leaves = [];
	let unsigned = compound === '>>>';
	function visit(node) {
		while (ts.isParenthesizedExpression(node)) node = node.expression;
		if (readsBinding(node)) return true;
		const start = leaves.length;
		let self = false;
		if (ts.isPrefixUnaryExpression(node) && unary.has(ts.tokenToString(node.operator))) {
			self = visit(node.operand);
		} else if (ts.isConditionalExpression(node)) {
			const a = visit(node.whenTrue), b = visit(node.whenFalse);
			self = a || b;
		} else if (ts.isBinaryExpression(node)) {
			const op = ts.tokenToString(node.operatorToken.kind);
			if (binary.has(op)) {
				const a = visit(node.left), b = !shifts.has(op) && visit(node.right);
				self = a || b;
				unsigned ||= a && op === '>>>';
			}
		}
		if (!self) {
			leaves.length = start;
			leaves.push(node);
		}
		return self;
	}
	const self = value && !shifts.has(compound) && visit(value);
	return { self: !!compound || !!self, unsigned, leaves };
}

// Filter writes at collection time by declaration identity and source file.
// The same input form serves variables, fields and reduce accumulators.
// read(binding) is the previous pass's kind. 'open' is a floating binding
// awaiting its first typed floating input. Never guess from a TS-widened type.
export function inferAssignedKinds(bindings, { constant, typeOf, integralByForm = () => false }) {
	const facts = new Map();
	function range(type, pointer) {
		const machine = machineType(type, pointer);
		if (!facts.has(machine)) facts.set(machine, typeFact(machine));
		return facts.get(machine);
	}

	function solve(pointer) {
		const kinds = new Map();
		for (const [key, { initial }] of bindings) {
			// Dependent writes must see a kind capable of holding the seed.
			// Starting a cycle of unsigned masks at i32 invents negative values.
			const seed = initial.family === 'floating' ? 'open' : ladder.find(t => {
				const { lo, hi } = range(t, pointer);
				return lo <= initial.value && initial.value <= hi;
			});
			if (!seed) reject(key, 'No machine integer width holds the initializer', 98018);
			kinds.set(key, seed);
		}
		const read = key => kinds.get(key);
		function infer(key, { initial, writes, bitwise }) {
			const floating = initial.family === 'floating';
			let floatKind = 'open', unsigned = false, floor = 0, wide = false;
			let min = initial.value, max = initial.value;
			const pointers = new Set();
			function include(value, fit) {
				wide ||= value < -2147483648n || value > 4294967295n;
				if (!fit) return;
				if (value < min) min = value;
				if (value > max) max = value;
			}
			if (!floating) include(initial.value, true);
			for (const write of writes) {
				unsigned ||= write.unsigned;
				for (const node of write.leaves) {
					const c = write.projected ? undefined : constant(node);
					if (c) {
						if (floating) continue;
						if (c.family === 'floating' && !Number.isInteger(c.value))
							reject(node, 'A fractional or non-finite constant requires an explicit numeric type');
						include(BigInt(c.value), !write.self);
						if (write.self && c.family !== 'floating') {
							const t = defaultType(c);
							if (!t) reject(node, 'No default integer width for this operand', 98018);
							floor = Math.max(floor, ladder.indexOf(t));
						}
						continue;
					}
					const kind = write.projected ?? typeOf(node, read, pointer);
					if (!kind) reject(node, 'A write has no resolved numeric type. Declare the type of the variable');
					if (kind !== 'open') storageType(kind);
					if (floating) {
						if (kind === 'f64' || (kind === 'f32' && floatKind === 'open')) floatKind = kind;
						continue;
					}
					if (kind === 'open' || isFloat(kind)) {
						if (!write.projected && integralByForm(node, read, pointer)) continue;
						reject(node, 'An integer initializer and a floating write require an explicit type such as int, f32 or f64');
					}
					const type = storageType(kind);
					const m = machineType(type, pointer);
					if (type.endsWith('size')) pointers.add(type);
					wide ||= m.endsWith('64');
					if (write.self) {
						floor = Math.max(floor, ladder.indexOf(promote(m)));
					} else {
						const { lo, hi } = range(type, pointer);
						include(lo, true);
						include(hi, true);
					}
				}
			}
			if (floating) return floatKind;
			const kind = ladder.find((t, index) => {
				if (index < floor || unsigned && t[0] !== 'u' || bitwise && !wide && index >= 2) return false;
				const { lo, hi } = range(t, pointer);
				return lo <= min && max <= hi;
			});
			if (!kind) reject(key, 'No integer width satisfies the writes and bit operations. Declare the intended width');
			for (const t of pointers) if (machineType(t, pointer) === kind) return t;
			return kind;
		}

		// A provisional type can be temporarily impossible, e.g. a >>> path
		// that later obtains a wide leaf. Recheck failures after dependencies
		// move. Publish a whole round together to avoid source-order bias.
		const closed = new Set();
		let previous;
		for (let pass = 0; pass <= 8 * bindings.size + 2; pass++) {
			const updates = new Map(), failed = new Set();
			let failure;
			for (const [key, binding] of bindings) {
				if (closed.has(key)) continue;
				try {
					const kind = infer(key, binding);
					if (kind !== kinds.get(key)) updates.set(key, kind);
				} catch (error) {
					if (error.code !== 98016) throw error;
					failed.add(key);
					if (!failure) {
						if (error.node !== key) error.conflict = error.node;
						error.node = key;
						failure = error;
					}
				}
			}
			if (!updates.size) {
				for (const [key, kind] of kinds) if (kind === 'open' && !failed.has(key)) {
					closed.add(key);
					updates.set(key, defaultType(bindings.get(key).initial));
				}
				if (!updates.size) {
					if (failure) throw failure;
					return kinds;
				}
			}
			// i32 and u32 ranges overlap without containing one another.
			// A cycle of plain assignments can alternate its provisional
			// widths. Try the upper ranks together, then re-prove every
			// equation. Never freeze an acyclic user's intermediate width.
			if (previous && [...kinds].every(([key, t]) => previous.get(key) === (updates.get(key) ?? t))) {
				for (const [key, next] of updates) {
					const current = kinds.get(key);
					if (ladder.indexOf(current) > ladder.indexOf(next) && ladder.includes(next))
						updates.set(key, current);
				}
				previous = undefined;
			} else previous = new Map(kinds);
			for (const [key, kind] of updates) kinds.set(key, kind);
		}
		reject(bindings.keys().next().value, 'Numeric assignment inference did not converge. Declare a type');
	}

	const narrow = solve(32), wide = solve(64);
	for (const [key, kind] of narrow) if (kind !== wide.get(key))
		reject(key, 'Inferred type depends on pointer width (' + kind + ' or ' + wide.get(key) + '). Declare a type');
	return narrow;
}

// The source projection is intentionally incomplete. Only trusted native
// identities or a proof from the operands can supply a machine type here.
const rounded = new Set(['floor', 'ceil', 'round', 'trunc']);
const unaryMath = new Set([...rounded, 'abs', 'sign', 'sqrt', 'sin', 'cos', 'tan', 'log', 'exp']);

// Both assignment inference and unannotated default parameters use §3.2.
// The caller resolves Math by symbol identity and supplies its own kind map.
export function integralExpression(node, constant, method, kind) {
	while (ts.isParenthesizedExpression(node)) node = node.expression;
	if (rounded.has(method(node))) return true;
	if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken)
		return integralExpression(node.operand, constant, method, kind);
	if (!ts.isConditionalExpression(node)) return false;
	return [node.whenTrue, node.whenFalse].every(arm => {
		const c = constant(arm);
		if (c) return c.family !== 'floating' || Number.isInteger(c.value);
		const t = kind(arm);
		return t && t !== 'open' && (!isFloat(t) || integralExpression(arm, constant, method, kind));
	});
}

// S3.1 rule 8. A nested declaration contributes to its own result only.
// Both the provisional assignment solver and the final expression pass
// must consider the same set of returns.
export function numericReturns(body) {
	if (!ts.isBlock(body)) return [body];
	const arms = [];
	function collect(node) {
		if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
		if (ts.isReturnStatement(node)) {
			if (node.expression) arms.push(node.expression);
		} else ts.forEachChild(node, collect);
	}
	collect(body);
	return arms;
}

// TS may establish that a result is numeric, never its machine width.
function numericResult(type, types) {
	return !!(type.flags & ts.TypeFlags.NumberLike) || !!types.nativeKind(type) ||
		type.isUnion() && type.types.every(t => numericResult(t, types));
}

// Unlabelled TS number results cannot authorize a native calculation.
function expressionRules(validator, options) {
	const { checker, types } = validator;
	const math = options.builtins?.value('Math');
	const unparen = expr => {
		while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
		return expr;
	};
	function method(expr) {
		if (!math || !ts.isCallExpression(expr)) return;
		const member = unparen(expr.expression);
		if (ts.isPropertyAccessExpression(member) && types.symbol(unparen(member.expression)) === math)
			return member.name.text;
	}
	const returnSites = new WeakMap();
	function typeOf(node, read, pointer) {
		const active = new Set();
		// Re-evaluate kinds for every solver round and pointer width. Memoize
		// only within one projection, including the in-progress sentinel,
		// so recursive calls cannot bootstrap a kind from a partial result.
		const calls = new Map();
		let depth = 0;
		function reactionParameter(decl) {
			const handler = decl.parent;
			if (decl.type || decl.initializer || handler.parameters[0] !== decl ||
				!ts.isCallExpression(handler.parent) || handler.parent.arguments[0] !== handler) return;
			const then = handler.parent, signature = checker.getResolvedSignature(then)?.declaration;
			if (!ts.isPropertyAccessExpression(then.expression) || then.expression.name.text !== 'then' ||
				!signature || !ts.isInterfaceDeclaration(signature.parent) ||
				!types.intrinsic(signature.parent.name, 'promise')) return;
			let source = unparen(then.expression.expression);
			const seen = new Set();
			while (ts.isIdentifier(source)) {
				const alias = types.symbol(source)?.valueDeclaration;
				if (!alias || !ts.isVariableDeclaration(alias) || alias.type || !alias.initializer ||
					!(alias.parent.flags & ts.NodeFlags.Const) || seen.has(alias)) return;
				seen.add(alias);
				source = unparen(alias.initializer);
			}
			if (!ts.isCallExpression(source) || source.typeArguments || source.arguments.length !== 1 ||
				!types.intrinsic(source.expression, 'promise-resolve')) return;
			const value = infer(source.arguments[0]);
			return value && (typeof value === 'string' ? value : constantType(value));
		}
		// The numbers that a constructor stores in a field without a type.
		function constructorWrites(decl) {
			const found = (validator.assignments.get(decl.symbol) ?? []).filter(write => ts.isBinaryExpression(write) && write.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isPropertyAccessExpression(write.left) && ts.isConstructorDeclaration(ts.findAncestor(write, ts.isFunctionLike) ?? write) && ts.findAncestor(write, ts.isFunctionLike).parent === decl.parent &&
				numericResult(checker.getTypeAtLocation(write.right), types)).map(write => write.right);
			return found.length ? found : undefined;
		}
		function inferredCall(expr, decl = checker.getResolvedSignature(expr)?.declaration, isAwaited = false) {
			if (!decl?.body || decl.type || decl.asteriskToken || isAwaited !== !!decl.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))
				return;
			if (!numericResult(checker.getTypeAtLocation(expr), types)) return;
			if (decl.flags & ts.NodeFlags.JavaScriptFile) return 'f64';
			if (calls.has(decl)) return calls.get(decl);
			if (depth >= 128) return;
			calls.set(decl, undefined);
			if (!returnSites.has(decl)) returnSites.set(decl, numericReturns(decl.body));
			depth++;
			const kind = joined(returnSites.get(decl).map(infer));
			depth--;
			if (kind) calls.set(decl, kind);
			return kind;
		}
		function joined(variants) {
			if (!variants.length || variants.includes(undefined)) return;
			const defaults = variants.map(t => typeof t === 'string' ? t : constantType(t));
			return defaults.includes('open')
				? defaults.includes('f64') ? 'f64' : defaults.includes('f32') ? 'f32' : 'open'
				: commonType(defaults, { pointer });
		}
		// TypeScript shows number for the U of sum += app(count, x => x * 2). The callback names its type.
		function genericCall(expr) {
			const signature = ts.isCallExpression(expr) && !expr.typeArguments ? checker.getResolvedSignature(expr) : undefined, decl = signature?.declaration;
			if (!decl?.typeParameters || !decl.type || ts.isInJSFile(decl) || ts.isInJSFile(expr) || options.builtins?.isOwnedSource(decl.getSourceFile())) return;
			const result = checker.getTypeFromTypeNode(decl.type), shown = signature.getReturnType();
			if (!(result.flags & ts.TypeFlags.TypeParameter) || !numericResult(shown, types) || types.nativeKind(shown)) return;
			const formals = decl.parameters.filter(item => !ts.isIdentifier(item.name) || item.name.text !== 'this'), values = [], missing = ts.TypeFlags.Null | ts.TypeFlags.Undefined;
			// A callback only receives the T of its parameters.
			const delivers = node => ts.isTypeReferenceNode(node) && checker.getTypeFromTypeNode(node) === result ||
				!!ts.forEachChild(node, child => !ts.isParameter(child) && delivers(child));
			for (const [i, arg] of expr.arguments.entries()) {
				const formal = formals[Math.min(i, formals.length - 1)];
				if (!formal?.type || ts.isSpreadElement(arg)) return;
				if (!delivers(formal.type)) continue;
				const written = checker.getTypeFromTypeNode(formal.type), list = formal.dotDotDotToken ? checker.getTypeArguments(written)[0] : written;
				const [type, ...others] = (list?.isUnion() ? list.types : [list]).filter(part => part && !(part.flags & missing));
				if (!type || others.length) return;
				const calls = type.getCallSignatures(), fn = unparen(arg);
				if (type === result) {
					if (!(checker.getTypeAtLocation(arg).flags & missing)) values.push(infer(arg));
				} else if (calls.length === 1 && calls[0].getReturnType() === result) {
					if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.type || fn.asteriskToken || fn.modifiers?.some(item => item.kind === ts.SyntaxKind.AsyncKeyword)) return;
					values.push(...numericReturns(fn.body).map(infer));
				} else {
					// An existing list names the type of its numbers.
					const shown = checker.getTypeAtLocation(arg), kind = checker.isArrayType(type) && checker.getTypeArguments(type)[0] === result && checker.isArrayType(shown) && types.nativeKind(checker.getTypeArguments(shown)[0]);
					if (!kind) return;
					values.push(kind);
				}
			}
			return joined(values);
		}
		function pair(op, left, right) {
			if (left === undefined || right === undefined) return;
			if (left === 'open' || right === 'open') {
				const other = left === 'open' ? right : left;
				return isFloat(other) ? other : 'open';
			}
			if (op === '?:' || op === '??') return commonType([left, right], { pointer, op });
			const a = typeof left === 'string' ? left : constantType(left, typeof right === 'string' ? right : undefined, { pointer, op });
			const b = typeof right === 'string' ? right : constantType(right, a, { pointer, op });
			return resultType(op, a, b, pointer);
		}
		function infer(expr) {
			expr = unparen(expr);
			if (active.has(expr)) return;
			active.add(expr);
			try {
				const value = options.constant(expr);
				if (value) return value;
				// The Math declarations are editor projections. A TS-widened
				// arithmetic argument there could turn an integer recurrence
				// into f64. Use the same operands and kind rules as the final pass.
				const name = method(expr);
				if (name === 'imul' || name === 'clz32') return 'i32';
				if ((name === 'min' || name === 'max') && expr.arguments.length) {
					const args = expr.arguments.map(infer);
					if (args.includes(undefined)) return;
					if (args.includes('open')) return args.includes('f64') ? 'f64' : args.includes('f32') ? 'f32' : 'open';
					return commonType(args, { pointer, op: name });
				}
				if (expr.arguments?.length === 1 && unaryMath.has(name)) {
					const arg = infer(expr.arguments[0]);
					if (arg === undefined || arg === 'open') return arg;
					return resultType(name, typeof arg === 'string' ? arg : constantType(arg), undefined, pointer);
				}
				if (name === 'pow' && expr.arguments.length === 2)
					return pair(name, infer(expr.arguments[0]), infer(expr.arguments[1]));
				// Awaiting an ordinary scalar preserves its representation.
				// Only unwrap the canonical resolve overload without a supplied
				// type argument. A local lookalike has its own signature.
				if (ts.isAwaitExpression(expr)) {
					const operand = unparen(expr.expression);
					if (ts.isCallExpression(operand) && !operand.typeArguments && operand.arguments.length === 1 &&
						types.intrinsic(operand.expression, 'promise-resolve') &&
						numericResult(checker.getTypeAtLocation(operand.arguments[0]), types))
						return infer(operand.arguments[0]);
					if (numericResult(checker.getTypeAtLocation(operand), types)) return infer(operand);
					// The await delivers what the async function returns.
					const result = ts.isCallExpression(operand) && inferredCall(expr, checker.getResolvedSignature(operand)?.declaration, true);
					if (result) return result;
				}
				// A nullable native slot (e.g. pop or Map.get) contributes
				// its actual width when present. Join the fallback by the same
				// rules as expression emission, never guessing from TS number.
				if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
					const slot = checker.getNonNullableType(checker.getTypeAtLocation(expr.left));
					const width = types.nativeKind(slot) ?? options.removedIntegerWidth?.(unparen(expr.left)) ?? options.literalKind?.(slot);
					if (width && infer(expr.left) === width) return pair('??', width, infer(expr.right));
				}
				const direct = read(expr) ?? genericCall(expr) ?? options.typeOf?.(expr, read, pointer)
					?? types.nativeKind(checker.getTypeAtLocation(expr));
				if (direct) return direct;
				if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
					const symbol = ts.isShorthandPropertyAssignment(expr.parent) ? checker.getShorthandAssignmentValueSymbol(expr.parent) : types.symbol(expr);
					const getter = symbol?.declarations?.find(ts.isGetAccessorDeclaration);
					if (getter && (ts.isPropertyAccessExpression(expr) || expr.parent === getter)) {
						// A getter contributes its return value, just like a zero-argument
						// method. Reuse the same recursion guard and numeric join.
						return getter.type ? (checker.getTypeAtLocation(expr).flags === ts.TypeFlags.Number ? 'f64' : undefined) :
							inferredCall(expr, getter);
					}
					const decl = symbol?.valueDeclaration;
					// const [a, b] = [1, count] stores the default type of 1 and the type of count.
					const source = decl && ts.isIdentifier(expr) && slotSource(checker, decl);
					if (source) {
						const kind = infer(source);
						return kind && (typeof kind === 'string' ? kind : constantType(kind));
					}
					// The name of a field stands for its value here.
					const written = decl && ts.isPropertyDeclaration(decl) && !decl.type && !decl.initializer && constructorWrites(decl);
					if (written) {
						const parts = written.map(infer);
						if (parts.every(Boolean) && !parts.includes('open')) return commonType(parts.map(part => typeof part === 'string' ? part : constantType(part)), { pointer });
						return;
					}
					if (decl?.name === expr && ts.isPropertyDeclaration(decl) && decl.initializer) {
						const kind = infer(decl.initializer);
						return kind && (typeof kind === 'string' ? kind : constantType(kind));
					}
					if (decl && ts.isParameter(decl) && !decl.type && !decl.initializer)
						return reactionParameter(decl);
					if (decl?.initializer && !decl.type && !ts.getJSDocType(decl) && decl.getSourceFile() === expr.getSourceFile()) {
						// Defaults have a fixed kind. An initializer that is no
						// constant also fixes its binding. Later writes convert.
						if (ts.isParameter(decl)) {
							const initial = options.constant(decl.initializer);
							if (initial) return constantType(initial);
						}
						if (ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent)
							&& (decl.parent.flags & ts.NodeFlags.Const || !options.constant(decl.initializer)))
							return infer(decl.initializer);
					}
				}
				if (ts.isCallExpression(expr)) return inferredCall(expr);
				if (ts.isPrefixUnaryExpression(expr)) {
					const op = ts.tokenToString(expr.operator);
					if (!unary.has(op)) return;
					const input = infer(expr.operand);
					if (typeof input !== 'string' || input === 'open') return input;
					return resultType(op, input, undefined, pointer);
				}
				const branch = ts.isConditionalExpression(expr);
				const op = branch ? '?:' : ts.isBinaryExpression(expr) && ts.tokenToString(expr.operatorToken.kind);
				if (!branch && !binary.has(op)) return;
				const left = infer(branch ? expr.whenTrue : expr.left);
				const right = infer(branch ? expr.whenFalse : expr.right);
				return pair(op, left, right);
			} finally {
				active.delete(expr);
			}
		}
		const result = infer(node);
		return typeof result === 'string' ? result : undefined;
	}
	function integralByForm(node, read, pointer) {
		return integralExpression(node, options.constant, method, arm => typeOf(arm, read, pointer));
	}
	return { typeOf, integralByForm };
}

// Do not borrow the previous dialect's arithmetic-kind heuristic for
// storage. A widened container needs its own N1 proof. Assertions cannot
// supply that proof, even through an alias.
function storageProjection({ checker, types }, expr) {
	const seen = new Set();
	for (;;) {
		// A projected literal states the storage that its own values gave it.
		while (!expr.projected && (ts.isParenthesizedExpression(expr) || ts.isSatisfiesExpression(expr) ||
			ts.isAsExpression(expr) || ts.isTypeAssertionExpression(expr))) expr = expr.expression;
		if (!ts.isIdentifier(expr)) break;
		const decl = types.symbol(expr)?.valueDeclaration;
		if (!decl || !ts.isVariableDeclaration(decl) || decl.type || ts.getJSDocType(decl) ||
			!decl.initializer || seen.has(decl) || !(decl.parent.flags & ts.NodeFlags.Const)) break;
		seen.add(decl);
		expr = decl.initializer;
	}
	return types.type(checker.getTypeAtLocation(expr));
}

// Resolve one assignment pattern without evaluating its source. Keep literal
// expressions for the same constant, self-reference and pointer-width rules
// as ordinary writes. Otherwise only a proven member or iterator kind is
// admissible. A widened TypeScript number carries no evidence of width.
function projectAssignments(validator, write, keyOf) {
	const { types } = validator;
	const result = new Map();
	function unparen(node) {
		while (node && ts.isParenthesizedExpression(node)) node = node.expression;
		return node;
	}
	function nameOf(node) {
		if (node && (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node))) return node.text;
	}
	function child(expr, source, array, key, node) {
		if (key === undefined || (!expr && !source)) return {};
		expr = unparen(expr);
		// ({ 0: value } = list) reads an element like [value] = list.
		if (!array && /^\d+$/.test(key) && (expr ? !!indexedType(validator.checker, validator.checker.getTypeAtLocation(expr), key, node) :
			['array', 'tuple'].includes(source.kind))) [array, key] = [true, +key];
		if (expr && array && ts.isArrayLiteralExpression(expr)) {
			if (expr.elements.slice(0, key + 1).some(ts.isSpreadElement)) return {};
			const item = expr.elements[key];
			return item && !ts.isOmittedExpression(item) ? { expr: item } : { source: { kind: 'undefined' } };
		}
		if (expr && !array && ts.isObjectLiteralExpression(expr) &&
			expr.properties.every(p => nameOf(p.name) !== undefined && (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)))) {
			const item = expr.properties.findLast(p => nameOf(p.name) === key);
			if (!item) return { source: { kind: 'undefined' } };
			if (ts.isShorthandPropertyAssignment(item)) {
				const decl = validator.checker.getShorthandAssignmentValueSymbol(item)?.valueDeclaration;
				if (decl && ts.isVariableDeclaration(decl) && !decl.type && !ts.getJSDocType(decl) &&
					decl.initializer && decl.parent.flags & ts.NodeFlags.Const && decl.getSourceFile() === expr.getSourceFile())
					return { expr: decl.initializer };
			}
			return { expr: item.initializer ?? item.name };
		}
		const field = expr && !array && validator.checker.getPropertyOfType(validator.checker.getTypeAtLocation(expr), key)?.valueDeclaration;
		if (field && isInferredField(field)) return { expr: field.name };
		let value = source ?? storageProjection(validator, expr);
		// TypeScript has already required a source that is present here.
		if (value.kind === 'union') value = types.union(value.items.filter(item => !['null', 'undefined'].includes(item.kind)));
		return { source: array ? types.element(value, key) : types.property(value, key, node)?.value };
	}
	function walk(target, { expr, source }, fallback) {
		target = unparen(target);
		if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
			fallback = target.right;
			target = unparen(target.left);
		}
		const array = ts.isArrayLiteralExpression(target);
		if (array || ts.isObjectLiteralExpression(target)) {
			// A default for an entire subpattern can change every child.
			// Leave it unresolved until the checker can join the source shapes.
			const children = array ? target.elements : target.properties;
			for (const [index, element] of children.entries()) {
				if (ts.isOmittedExpression(element)) continue;
				if (ts.isSpreadElement(element) || ts.isSpreadAssignment(element)) {
					walk(element.expression, {});
					continue;
				}
				const item = array ? element : ts.isShorthandPropertyAssignment(element) ? element.name : element.initializer;
				if (!item) continue;
				const key = array ? index : nameOf(element.name);
				walk(item, fallback ? {} : child(expr, source, array, key, element), element.objectAssignmentInitializer);
			}
			return;
		}
		const key = keyOf(target);
		if (!key) return;
		if (!result.has(key)) result.set(key, []);
		const writes = result.get(key);
		const ordinary = value => writes.push(numericWrite(value, '', node => keyOf(node) === key));
		if (fallback) {
			ordinary(fallback);
			if (expr) {
				const value = storageProjection(validator, expr);
				if (value.kind === 'undefined') return;
				if (value.kind === 'union' && value.items.some(item => item.kind === 'undefined')) {
					source = value;
					expr = undefined;
				}
			}
		}
		if (expr) return ordinary(expr);
		for (const part of source?.kind === 'union' ? source.items : [source]) {
			if (fallback && part?.kind === 'undefined') continue;
			if (part?.kind !== 'native') writes.push(undefined);
			else writes.push({ self: false, unsigned: false, leaves: [target], projected: part.name });
		}
	}
	if (ts.isForOfStatement(write)) {
		const iterable = unparen(write.expression);
		if (!write.awaitModifier && ts.isArrayLiteralExpression(iterable) && iterable.elements.length === 1 &&
			!ts.isSpreadElement(iterable.elements[0]) && !ts.isOmittedExpression(iterable.elements[0])) {
			walk(write.initializer, { expr: iterable.elements[0] });
		} else {
			walk(write.initializer, { source: types.iterationElement(storageProjection(validator, iterable), !!write.awaitModifier) });
		}
	} else if (ts.isBinaryExpression(write) && write.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
		walk(write.left, { expr: write.right });
	}
	return result;
}

// S3.1 rule 9. A callback parameter represents the binding for a
// constant-seeded type argument. The SDK reduce overload additionally
// requires a verified numeric receiver and trusted declaration identity.
function indexReductions(validator, options, groups, files, keyOf, aliases, projections) {
	const result = new Map();
	if (!options.builtins) return result;
	const { checker, types } = validator;
	function collectReturns(callback, param, writes) {
		function add(node) {
			writes.push(numericWrite(node, '', value => keyOf(value) === param));
		}
		function returns(node) {
			if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
			if (ts.isReturnStatement(node)) {
				if (node.expression) add(node.expression);
				return;
			}
			ts.forEachChild(node, returns);
		}
		if (ts.isBlock(callback.body)) returns(callback.body);
		else add(callback.body);
	}
	function register(call) {
		if (options.seeds) for (const item of numericSeeds(call, { ...options, checker })) {
			const { sources, callbacks, params } = item;
			// A result-only callback has no parameter. Its seed is a
			// private solver key, discarded before publishing bindings.
			const key = params[0] ?? sources[0];
			for (const param of params) aliases.set(param, key);
			const writes = sources.slice(1).map(node => numericWrite(node, '', () => false));
			for (const callback of callbacks) collectReturns(callback, key, writes);
			if (!writes.length) continue;
			groups.set(key, { initial: options.constant(sources[0]), writes, bitwise: false });
			files.add(call.getSourceFile());
			if (item.result) result.set(call, key);
			projections.push({ ...item, call, key });
		}

		if (call.arguments.length !== 2 || call.typeArguments || call.questionDotToken ||
			!ts.isPropertyAccessExpression(call.expression) || call.expression.questionDotToken ||
			call.expression.name.text !== 'reduce') return;
		const [callback, seed] = call.arguments;
		if ((!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) ||
			callback.type || callback.typeParameters || callback.asteriskToken ||
			callback.modifiers?.some(item => item.kind === ts.SyntaxKind.AsyncKeyword)) return;
		const param = callback.parameters[0];
		if (!param || !ts.isIdentifier(param.name) || param.type || param.initializer ||
			param.dotDotDotToken || ts.getJSDocType(param)) return;
		const decl = checker.getResolvedSignature(call)?.declaration;
		if (!decl || !ts.isMethodSignature(decl) || decl.name.getText() !== 'reduce' ||
			decl.typeParameters?.length !== 1 || decl.parameters.length !== 2 ||
			!options.builtins.isOwnedSource(decl.getSourceFile())) return;
		const receiver = storageProjection(validator, call.expression.expression);
		const element = receiver.nativeOrigin === 'PackedArray' ? receiver.args[0] :
			receiver.nativeOrigin || ['tuple', 'array'].includes(receiver.kind) ? types.element(receiver) : undefined;
		// f64 has the checker's number shape. Accept it only with a
		// verified Float64Array or PackedArray storage declaration.
		if (element?.kind !== 'native' && !options.enumWidth?.(element?.type)) {
			if (element?.kind !== 'number' || !['Float64Array', 'PackedArray'].includes(receiver.nativeOrigin)) return;
			const current = callback.parameters[1];
			if (current && ts.isIdentifier(current.name) && !current.type && !current.initializer &&
				!current.dotDotDotToken && !ts.getJSDocType(current)) options.contexts?.set(current, 'f64');
		}
		const initial = options.constant(seed);
		if (!initial || options.enumWidth?.(checker.getTypeAtLocation(param))) return;
		const writes = [];
		collectReturns(callback, param, writes);
		if (!writes.length) return;
		groups.set(param, { initial, writes, bitwise: false });
		files.add(call.getSourceFile());
		result.set(call, param);
	}
	function visit(node) {
		if (ts.isCallExpression(node)) register(node);
		ts.forEachChild(node, visit);
	}
	for (const file of validator.files) {
		if (!file.isDeclarationFile && !(file.flags & ts.NodeFlags.JavaScriptFile)) visit(file);
	}
	return result;
}

// Front end for S3.1 rule 4. Use the sound checker's complete write index,
// including assignments inside closures. The expression checker owns leaf
// types and recognition of trusted Math calls. It must never substitute
// TypeScript's widened number for an unresolved expression.
export function inferConstantBindings(validator, declarations, options) {
	const groups = new Map(), files = new Set(), projections = new Map();
	const { types, assignments } = validator;
	const aliases = new Map(), callbacks = [];
	let reductions;
	function keyOf(node) {
		const key = declaration(node);
		return aliases.get(key) ?? key;
	}
	function declaration(node) {
		if (ts.isCallExpression(node)) return reductions?.get(node);
		if (ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node)
			return validator.checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration;
		if (ts.isElementAccessExpression(node)) return validator.memberSymbol(node)?.valueDeclaration;
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) return types.symbol(node)?.valueDeclaration;
	}
	for (const d of declarations) {
		if ((!d.initializer && !options.inferUninitialized) || d.type || ts.getJSDocType(d) || !ts.isIdentifier(d.name) && !ts.isPrivateIdentifier(d.name)) continue;
		if (d.flags & ts.NodeFlags.JavaScriptFile || d.getSourceFile().isDeclarationFile) continue;
		// The list gives for (let v of levels) its type, not a later write.
		if (ts.isVariableDeclaration(d) && ts.isForOfStatement(d.parent.parent)) continue;
		if (!ts.isPropertyDeclaration(d) &&
			!(ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent)
				&& !(d.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Using)))) continue;
		// The enum itself is the type of let mode = Mode.Idle.
		if (options.enumWidth?.(validator.checker.getTypeAtLocation(d.name))) continue;
		// So is the 0.1 of a static readonly STEP = 0.1.
		if (d.initializer && options.isFixedPlace?.(d.initializer)) continue;
		const initial = options.constant(d.initializer) ?? firstConstant(d);
		if (!initial && (d.initializer || !ts.isVariableDeclaration(d))) continue;
		files.add(d.getSourceFile());
		groups.set(d, { initial, writes: [], bitwise: false });
	}
	// class A { n; constructor() { this.n = 0; } } starts the field with a
	// constant, like class A { n = 0; }, if the constructor stores no other number.
	function firstConstant(d) {
		if (d.initializer || !ts.isPropertyDeclaration(d)) return;
		const stored = (assignments.get(d.symbol) ?? []).filter(write => ts.isBinaryExpression(write) && write.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isPropertyAccessExpression(write.left)).filter(write => {
			const owner = ts.findAncestor(write, ts.isFunctionLike);
			return owner && ts.isConstructorDeclaration(owner) && owner.parent === d.parent;
		}).map(write => options.constant(write.right));
		return stored.length && stored.every(Boolean) ? stored.find(value => value.family === 'floating') ?? stored[0] : undefined;
	}
	reductions = indexReductions(validator, options, groups, files, keyOf, aliases, callbacks);
	function markWidths(node) {
		for (const value of bitOperands(node)) {
			const d = keyOf(value);
			if (groups.has(d) && node.getSourceFile() === d.getSourceFile()) groups.get(d).bitwise = true;
		}
		ts.forEachChild(node, markWidths);
	}
	for (const file of files) markWidths(file);
	for (const [symbol, writes] of assignments) {
		const key = aliases.get(symbol.valueDeclaration) ?? symbol.valueDeclaration;
		const group = groups.get(key);
		if (!group) continue;
		for (const write of new Set(writes)) {
			if (write.getSourceFile() !== key.getSourceFile()) continue;
			if (ts.isPostfixUnaryExpression(write) || ts.isPrefixUnaryExpression(write)) continue;
			if (ts.isBinaryExpression(write) && !ts.isArrayLiteralExpression(write.left) &&
				!ts.isObjectLiteralExpression(write.left)) {
				const op = ts.tokenToString(write.operatorToken.kind).slice(0, -1);
				if (op === '' || binary.has(op)) {
					group.writes.push(numericWrite(write.right, op, node => keyOf(node) === key));
					continue;
				}
			}
			// A destructuring or loop target takes the projected member,
			// never the kind of the complete right-hand expression.
			if (!projections.has(write)) projections.set(write, projectAssignments(validator, write, keyOf));
			const projected = projections.get(write).get(key);
			if (!projected?.length || projected.includes(undefined)) {
				if (group.initial) reject(key, 'Cannot determine the projected assignment. Declare an explicit numeric type');
				group.unresolved = true;
				continue;
			}
			group.writes.push(...projected);
		}
	}
	const rules = expressionRules(validator, options);
	// S3.1 rule 5. Classify independent writes by their whole RHS. A
	// widened TS number on a + b does not tell us its machine family.
	// Follow dependencies until stable, independent of declaration order.
	// An integer write starts the ladder. The ordinary solver below
	// checks every write for 98016, including integral-by-form exceptions,
	// and determines the exact widths for both pointer sizes.
	const pending = [...groups].filter(([, group]) => !group.initial);
	function familyOf(expr) {
		const seed = groups.get(keyOf(expr))?.initial;
		if (seed) return seed.family === 'floating' ? defaultType(seed) : 'i32';
	}
	let changed;
	do {
		changed = false;
		for (const [, group] of pending) {
			if (group.initial?.family === 'decimal') continue;
			for (const write of group.writes) {
				if (write.self) continue;
				const node = write.leaves[0];
				const c = write.projected ? undefined : options.constant(node);
				const t = c ? undefined : write.projected ?? rules.typeOf(node, familyOf, 32);
				if (!c && !t) continue;
				const floating = c ? c.family === 'floating' : isFloat(t);
				if (floating && group.initial) continue;
				group.initial = floating ? { family: 'floating', value: 0 } : { family: 'decimal', value: 0n };
				changed = true;
				if (!floating) break;
			}
		}
	} while (changed);
	for (const [key, group] of pending) {
		if (!group.initial) {
			// The write index also contains strings, objects and other
			// nonnumeric bindings. Only an unresolved numeric RHS needs 98016.
			if (group.writes.some(write => !write.self && write.leaves.some(node =>
				numericResult(validator.checker.getTypeAtLocation(node), types))))
				reject(key, 'A numeric write has no resolved machine type. Declare an explicit numeric type');
			groups.delete(key);
		} else if (group.unresolved) reject(key, 'Cannot determine the projected assignment. Declare an explicit numeric type');
	}
	const resolved = inferAssignedKinds(groups, {
		constant: options.constant,
		typeOf: (node, read, pointer) => rules.typeOf(node, expr => read(keyOf(expr)), pointer),
		integralByForm: (node, read, pointer) => rules.integralByForm(node, expr => read(keyOf(expr)), pointer),
	});
	for (const { key, type, call, callbacks: functions, params } of callbacks) {
		const kind = resolved.get(key);
		if (!params.length) resolved.delete(key);
		for (const param of params) resolved.set(param, kind);
		for (const callback of functions) options.contexts.set(callback, kind);
		if (!options.seeds.has(call)) options.seeds.set(call, new Map());
		options.seeds.get(call).set(type, kind);
	}
	return resolved;
}
