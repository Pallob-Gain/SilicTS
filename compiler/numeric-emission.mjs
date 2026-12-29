// SilicTS UVM40 scalar lowering. Project license not selected.
import ts from 'typescript';
import { OP, REP } from './opcodes.mjs';
import { includesBigInt } from './bigint-comparisons.mjs';
import { closedCalls } from './closed-calls.mjs';
import { fixedStorage, MACHINE_OP as M, MACHINE_PACKAGE_VERSION } from './numeric-bytecode.mjs';
import { compare, convert, convertConstant, integerLayout, isFloat, machineType, resultType, singleLiteral, typedOperation } from './numeric-rules.mjs';
import { presentType } from './optional-types.mjs';
import { VALUE } from './library.mjs';

const scalars = ['f64', 'u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'f32'];
const arithmetic = new Map([
	['+', M.ADD], ['-', M.SUB], ['*', M.MUL], ['/', M.DIV], ['%', M.MOD], ['**', M.POW],
	['&', M.AND], ['|', M.OR], ['^', M.XOR], ['<<', M.SHL], ['>>', M.SHR], ['>>>', M.SHR],
]);
const modularOps = new Set(['+', '-', '*', '&', '|', '^', '<<']);
const floatMath = new Map([
	['floor', M.FLOOR], ['ceil', M.CEIL], ['trunc', M.TRUNC_FLOAT], ['round', M.ROUND], ['sign', M.SIGN],
]);
const realMath = new Map([
	['sin', M.SIN], ['cos', M.COS], ['tan', M.TAN], ['sqrt', M.SQRT], ['exp', M.EXP], ['log', M.LOG], ['pow', M.POW],
]);
const comparison = new Map([
	['==', M.EQ], ['===', M.EQ], ['!=', M.EQ], ['!==', M.EQ],
	['<', M.LT], ['>', M.LT], ['<=', M.LE], ['>=', M.LE],
]);
const conversions = new Map([['checked', M.CONVERT], ['wrap', M.WRAP], ['trunc', M.TRUNC],
	['saturate', M.SATURATE], ['tryFrom', M.FITS]]);

// JavaScript applies its own operators to a machine slot.
const scriptOps = new Map([['+', OP.ADD], ['-', OP.SUB], ['*', OP.MUL], ['/', OP.DIV], ['%', OP.MOD]]);
const scriptValueOps = new Map([['**', VALUE.POW], ['&', VALUE.AND], ['|', VALUE.OR], ['^', VALUE.XOR],
	['<<', VALUE.SHL], ['>>', VALUE.SHR], ['>>>', VALUE.USHR]]);

function requireMachine(fn) {
	if (fn.compiler.packageVersion !== MACHINE_PACKAGE_VERSION)
		throw new Error('Machine numeric lowering requires UVM40');
}

const absentMask = (1 << REP.NULL) | (1 << REP.UNDEFINED);
const numberMask = scalars.reduce((mask, _, kind) => mask | 1 << (kind ? REP.U8 + kind - 1 : REP.NUMBER), 0);
const nullish = type => type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined);
const scalarRep = kind => kind === 0 ? REP.NUMBER : REP.U8 + kind - 1;

// The report records the numeric member even for a union that also
// contains strings or objects. Such equality can require coercion hooks.
function numericShape(fn, node) {
	const checker = fn.compiler.checker, type = checker.getTypeAtLocation(node);
	const arms = type.isUnion() ? type.types : [type];
	if (arms.some(t => !nullish(t) && !checker.isTypeAssignableTo(t, checker.getNumberType()))) return 'other';
	if (arms.every(nullish)) return 'absent';
	return arms.some(nullish) ? 'optional' : 'numeric';
}

// Control-flow narrowing of an earlier property access is not a proof
// about a fresh getter invocation. Consult the declaration, even for a
// readonly interface property supplied by a class accessor.
function mixedTextRead(fn, operand) {
	const node = ts.skipParentheses(operand);
	if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
	const { checker } = fn.compiler, owner = presentType(checker, node.expression);
	const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
	const field = ts.isPropertyAccessExpression(node) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)
		? checker.getPropertyOfType(owner, key.text) : undefined;
	const type = field ? checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration ?? node.expression)
		: checker.getIndexTypeOfType(owner, ts.IndexKind.Number);
	return type?.isUnion() && type.types.some(t => t.flags & ts.TypeFlags.StringLike) &&
		type.types.some(t => checker.isTypeAssignableTo(t, checker.getNumberType()));
}

function booleanDefault(fn, node) {
	const { checker } = fn.compiler;
	const left = checker.getTypeAtLocation(node.left);
	if (!left.isUnion() || !left.types.some(nullish) ||
		!left.types.every(t => nullish(t) || t.flags & ts.TypeFlags.BooleanLike) ||
		!(checker.getTypeAtLocation(node.right).flags & ts.TypeFlags.BooleanLike)) return;
	const value = fn.expression(node.left), missing = fn.register(node), result = fn.register(node);
	fn.emit(OP.TAG_TEST, missing, value, absentMask, node.left);
	const present = fn.emit(OP.JUMP_FALSE, missing);
	const fallback = ts.skipParentheses(node.right);
	if (fallback.kind === ts.SyntaxKind.TrueKeyword || fallback.kind === ts.SyntaxKind.FalseKeyword)
		fn.emit(OP.CONST, result, fn.compiler.constant(fallback.kind === ts.SyntaxKind.TrueKeyword, fallback), 0, fallback);
	else fn.emit(OP.MOVE, result, fn.expression(node.right));
	const done = fn.emit(OP.JUMP);
	fn.patch(present);
	fn.emit(OP.UNBOX, result, value, REP.BOOL, node.left);
	fn.patch(done);
	return result;
}

// A caller may prove a parameter always absent. Even an unreachable
// numeric arm must supply an independently verifiable typed input.
function presentValue(fn, node, value, kind) {
	const dest = fn.register(node);
	fn.compiler.machine.check(fn, dest, value, scalarRep(kind), node);
	return dest;
}

function emit(fn, node, kind, op, left, right = 0, dest = fn.register(node)) {
	fn.emit(OP.PRIMITIVE, dest, left, (kind | op << 8 | right << 16) >>> 0, node);
	return dest;
}

function load(fn, node, kind, value) {
	// The Number constant table accepts only finite values.
	if (!kind && !Number.isFinite(value))
		return emit(fn, node, kind, M.CONVERT, fn.loadConstant(String(value), node));
	return fn.loadConstant(literal(kind, value), node);
}

function literal(kind, value) {
	if (!kind) return value;
	let bits;
	if (kind === 9) {
		const bytes = Buffer.alloc(4);
		bytes.writeFloatLE(value);
		bits = bytes.readUInt32LE();
	} else bits = BigInt.asUintN(Number(scalars[kind].slice(1)), value);
	return { primitive: kind, bits: String(bits) };
}

function scriptLiteral(node) {
	if (ts.isNumericLiteral(node)) return Number(node.text);
	if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand))
		return -Number(node.operand.text);
}

// Fold only side-effect-free literal operands. Stop at the target limit
// instead of building an arbitrarily large integer for an invalid string.
function parsedLiteral(text, kind, radix) {
	text = text.trim();
	if (!kind || kind === 9) {
		if (/^[+-]?nan$/i.test(text)) return NaN;
		if (/^[+-]?inf(?:inity)?$/i.test(text)) return text.startsWith('-') ? -Infinity : Infinity;
		if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return;
		return kind === 9 ? singleLiteral(text) : Number(text);
	}
	const negative = text.startsWith('-');
	if (negative || text.startsWith('+')) text = text.slice(1);
	if (radix === undefined) {
		radix = ({ '0x': 16, '0b': 2, '0o': 8 })[text.slice(0, 2).toLowerCase()] ?? 10;
		if (radix !== 10) text = text.slice(2);
	}
	if (!text.length || radix < 2 || radix > 36) return;
	const { lo, hi } = integerLayout(Number(scalars[kind].slice(1)), kind % 2 === 0);
	const maximum = negative ? -lo : hi;
	let x = 0n;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		const lower = code | 32;
		const digit = code >= 48 && code <= 57 ? code - 48 : lower >= 97 && lower <= 122 ? lower - 87 : 36;
		if (digit >= radix) return;
		x = x * BigInt(radix) + BigInt(digit);
		if (x > maximum) return;
	}
	return negative ? -x : x;
}

export class NumericEmission {
	constructor(report, pointer = 32) {
		this.report = report;
		this.pointer = pointer;
		this.foldedAttempts = new WeakMap();
		this.scriptStored = new WeakMap();
	}
	kind(type) { return scalars.indexOf(machineType(type, this.pointer)); }

	// Board configuration has already been validated. Use the same
	// representation as the SDK getter, including when read in a module.
	configuration(fn, node, value) {
		const type = this.report.kinds.get(node);
		if (typeof value !== 'number' || !type) return fn.loadConstant(value, node);
		return load(fn, node, this.kind(type), isFloat(type) ? value : BigInt(value));
	}

	/** The constant value of an enum member in the type of its enum. */
	enumMember(fn, node, member) {
		const { kind, value } = this.typed.member(member);
		return load(fn, node, this.kind(kind), value);
	}

	/** The number that this expression always has, also through constants with a written type. */
	constant(node) { return this.report.constant(node) ?? this.typed?.constant(node); }

	/** The number that an operand of this type always has, in the type that its user needs. */
	known(node, from, to = from) {
		const constant = this.report.constant(node);
		if (constant) return convert(convertConstant(constant, from, this.pointer), to, this.pointer);
		const known = this.typed?.converted(node);
		if (!known || this.kind(known.kind) !== this.kind(from)) return;
		const result = convert(known, to, this.pointer);
		return this.isLoadable(result) ? result : undefined;
	}

	// A scalar state has no startup expression. Apply the same checked
	// conversion as an ordinary source literal when encoding its initial slot.
	stateLiteral(node) {
		const to = this.report.conversions.get(node)?.to ?? this.report.kinds.get(node);
		const known = to && this.known(node, to);
		if (known) return literal(this.kind(to), known.value);
	}

	/**
	 * Check a number of this machine type. In a program with `report.shares`, a
	 * script and a typed module can store the same 5 in two types, so a number
	 * of another type converts. A lost fraction stops the program.
	 */
	check(fn, result, value, rep, node) {
		const type = this.report.shares ? fixedStorage.get(rep) : undefined;
		if (!type) return fn.emit(OP.UNBOX, result, value, rep, node);
		const raw = this.accept(fn, node, value, type);
		return fn.emit(OP.UNBOX, result, raw, rep, node);
	}

	/** Give a number of any storage this one. Another value stays as it is. */
	accept(fn, node, value, type, result = fn.register(node)) {
		const kind = this.kind(type), other = fn.register(node);
		if (result !== value) fn.emit(OP.MOVE, result, value);
		fn.emit(OP.TAG_TEST, other, value, numberMask & ~(1 << scalarRep(kind)), node);
		const own = fn.emit(OP.JUMP_FALSE, other);
		emit(fn, node, kind, M.CONVERT, value, 0, result);
		fn.patch(own);
		return result;
	}

	/** Give the value of a direct field this type. The layout names the type of its number. */
	acceptField(fn, node, value, type, kind) {
		if (kind > 12) return this.accept(fn, node, value, type);
		return kind === 12 || (kind === 10 ? 0 : kind) === this.kind(type) ? value : emit(fn, node, this.kind(type), M.CONVERT, value);
	}

	// Record argument slots before destructuring or captures can move them.
	// An optional argument is checked only on its supplied edge. A nullable
	// union, dynamic initializer or spread remains an ordinary JS binding.
	parameterChecks(fn, parameters) {
		for (const { parameter, register } of parameters) {
			const kind = !fn.recordSignature && this.report.either.get(parameter);
			if (kind) this.accept(fn, parameter, register, kind, register);
		}
		if (fn.generator || fn.recordSignature || parameters.some(({ parameter: p }) =>
			p.dotDotDotToken || !ts.isIdentifier(p.name) || this.report.either.has(p))) return;
		const { checker } = fn.compiler;
		const required = [], isShared = this.report.shares;
		let prefix = true;
		for (const { parameter: p, register } of parameters) {
			if (p.questionToken) { prefix = false; continue; }
			const type = p.type ? checker.getTypeFromTypeNode(p.type) : checker.getTypeAtLocation(p.name);
			const scalar = this.report.bindings.get(p);
			const numeric = scalar && checker.isTypeAssignableTo(type, checker.getNumberType());
			const rep = numeric ? scalarRep(this.kind(scalar)) : type === checker.getBooleanType() ? REP.BOOL : undefined;
			if (!p.initializer) {
				if (rep !== undefined && (!isShared || rep === REP.BOOL) && p.type && !fn.compiler.asyncLanguage.captured.has(fn.compiler.resolveSymbol(p.name)))
					required.push({ register, rep, node: p });
				continue;
			}
			const init = ts.skipParentheses(p.initializer);
			const known = numeric && this.known(p.initializer, scalar);
			let value;
			if (known) value = literal(this.kind(scalar), known.value);
			else if (rep === REP.BOOL && (init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword)) {
				value = init.kind === ts.SyntaxKind.TrueKeyword;
			}
			if (value === undefined || typeof value === 'number' && !Number.isFinite(value)) { prefix = false; continue; }
			(fn.scalarDefaults ??= new Map()).set(p, { value, rep });
		}
		if (prefix && required.length) fn.scalarInputs = required;
	}

	// Bind checked arguments before any other prologue work. Each binding is a
	// plain copy, which allocateRegisters can replace by the exact check.
	bindInputs(fn, declaration) {
		const bound = new Set();
		if (fn.fixedRegisters || this.report.callbacks.has(declaration)) return bound;
		for (const { register, node } of fn.scalarInputs ?? []) {
			fn.compiler.libraryLanguage.bindPattern(fn, node.name, register, false, node);
			bound.add(node);
		}
		return bound;
	}

	// Place a constant default in the argument window only for a closed,
	// synchronous function. A callback, spread, conditional undefined or
	// effectful initializer keeps the ordinary callee-side binding semantics.
	directDefault(compiler, parameter) {
		if (!parameter.initializer || !ts.isFunctionDeclaration(parameter.parent)) return false;
		if (!this.literalDefaults) {
			this.literalDefaults = new Set();
			const { checker, graph } = compiler;
			const callers = closedCalls(graph, id => compiler.resolveSymbol(id), undefined, undefined, true);
			for (const [decl, calls] of callers) {
				if (!calls.length || decl.typeParameters || compiler.asyncLanguage.namedValues.has(decl) ||
					!decl.parameters.some(p => p.initializer) ||
					calls.some(call => graph.functionDeclaration(call.expression) !== decl)) continue;
				for (const [i, p] of decl.parameters.entries()) {
					if (!p.initializer || !p.type || !this.report.bindings.has(p) ||
						!checker.isTypeAssignableTo(checker.getTypeFromTypeNode(p.type), checker.getNumberType())) continue;
					const known = this.known(p.initializer, this.report.bindings.get(p));
					if (!known || !this.isLoadable(known)) continue;
					if (calls.every(call => i >= call.arguments.length ||
						checker.isTypeAssignableTo(checker.getTypeAtLocation(call.arguments[i]), checker.getNumberType())))
						this.literalDefaults.add(p);
				}
			}
		}
		return this.literalDefaults.has(parameter);
	}

	// Required f64 inputs can lose their verifier tag at closure invocation
	// or nested array destructuring. Narrow once before the loop, only for
	// a closed private function whose actual arguments are all exact f64.
	// An annotation, an indirect call or an arbitrary array read is not proof.
	loopInput(c, declaration, parameter, captured) {
		if (this.report.shares || !ts.isFunctionDeclaration(declaration) || this.report.bindings.get(parameter) !== 'f64') return false;
		if (!this.loopArguments) this.loopArguments = this.proveLoopInputs(c);
		const source = this.loopArguments.get(parameter);
		return source === 'row' || captured && source === 'exact';
	}

	proveLoopInputs(c) {
		const inputs = new Map(), aliases = new Map();
		const callers = closedCalls(c.graph, id => c.resolveSymbol(id), (id, decl) => {
			if (!ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isArrayLiteralExpression(decl.initializer)) return;
			aliases.set(decl, aliases.has(decl) ? undefined : id);
		});
		const literal = node => {
			const kind = this.report.kinds.get(node), edge = this.report.conversions.get(node);
			return !edge?.mode && (edge?.to ?? kind) === 'f64' && !!this.constant(node);
		};
		const source = node => {
			const kind = this.report.kinds.get(node), edge = this.report.conversions.get(node);
			if (edge?.mode || (edge?.to ?? kind) && (edge?.to ?? kind) !== 'f64') return;
			if (literal(node)) return 'exact';
			if (kind && kind !== 'f64' && edge?.to === 'f64' && !edge.writeBack &&
				c.checker.isTypeAssignableTo(c.checker.getTypeAtLocation(node), c.checker.getNumberType())) return 'exact';
			if (!ts.isIdentifier(node)) return;
			const item = c.resolveSymbol(node)?.valueDeclaration;
			if (!item) return;
			const column = ts.isBindingElement(item) && ts.isArrayBindingPattern(item.parent)
				? item.parent.elements.indexOf(item) : -1;
			const decl = column < 0 ? item : item.parent.parent;
			if (!ts.isVariableDeclaration(decl) || !(decl.parent.flags & ts.NodeFlags.Const)) return;
			const loop = decl.parent.parent;
			if (!ts.isForOfStatement(loop) || loop.awaitModifier) return;
			if (column >= 0 && (item.initializer || item.dotDotDotToken || !ts.isIdentifier(item.name))) return;
			let rows = loop.expression;
			if (ts.isIdentifier(rows)) {
				const binding = c.resolveSymbol(rows)?.valueDeclaration;
				if (!binding || aliases.get(binding) !== rows || !(binding.parent.flags & ts.NodeFlags.Const) ||
					!ts.isVariableStatement(binding.parent.parent) || binding.parent.parent.modifiers?.length) return;
				rows = binding.initializer;
			}
			if (!ts.isArrayLiteralExpression(rows) || !rows.elements.length) return;
			for (const entry of rows.elements) {
				if (column < 0) {
					if (!literal(entry)) return;
				} else if (!ts.isArrayLiteralExpression(entry) || entry.elements.length <= column ||
					entry.elements.some(ts.isSpreadElement) || !literal(entry.elements[column])) return;
			}
			return 'row';
		};
		const loop = n => !ts.isFunctionLike(n) && (ts.isForStatement(n) || ts.isWhileStatement(n) ||
			ts.isDoStatement(n) || ts.forEachChild(n, loop));
		for (const [fn, calls] of callers) {
			if (!fn.body || !calls.length || fn.typeParameters || c.asyncLanguage.namedValues.has(fn) ||
				!loop(fn.body) || calls.some(call => c.graph.functionDeclaration(call.expression) !== fn)) continue;
			for (const [index, p] of fn.parameters.entries()) {
				if (this.report.bindings.get(p) !== 'f64' ||
					!c.checker.isTypeAssignableTo(c.checker.getTypeAtLocation(p), c.checker.getNumberType())) continue;
				const sources = calls.map(call => source(call.arguments[index]));
				if (sources.every(Boolean)) inputs.set(p, sources.includes('row') ? 'row' : 'exact');
			}
		}
		return inputs;
	}

	// BufferLanguage resolves the actual builtin and evaluates its receiver,
	// offset and optional byte order first. A numeric return type by itself
	// must never turn an arbitrary property access into a binary view load.
	viewRead(fn, node, receiver, index, littleEndian) {
		requireMachine(fn);
		const storage = this.kind(this.report.kinds.get(node)) || 10;
		return littleEndian === undefined
			? fn.callValues(OP.BUFFER_OP, 57 + storage, [receiver, index], node)
			: fn.callValues(OP.BUFFER_OP, 67 + storage, [receiver, index, littleEndian], node);
	}

	integerIndex(node) {
		const type = this.report.conversions.get(node)?.to ?? this.report.kinds.get(node);
		return type && !isFloat(type) ? type : undefined;
	}

	// The length is never negative, so the wrapped index only has to be less.
	insideLength(fn, node, index, length) {
		const from = this.integerIndex(node);
		if (!from) return fn.fail(node, 'An optional index requires an integer');
		const wide = machineType(from, this.pointer).endsWith('64') ? 'u64' : 'u32';
		return emit(fn, node, this.kind(wide), M.MIXED_LT, this.coerce(fn, node, index, from, wide), length);
	}

	// The program has to make a binary64 NaN or infinity from its text, so a
	// constant keeps the variable that already holds it.
	literalOf({ kind, value }) { return literal(this.kind(kind), value); }
	isLoadable({ kind, value }) { return this.kind(kind) !== 0 || Number.isFinite(value); }

	coerce(fn, node, value, from, to, mode) {
		const kind = this.kind(to);
		if (from && this.kind(from) === kind) return value;
		const op = mode ? conversions.get(mode) : isFloat(to) ? M.CONVERT : isFloat(from) ? M.SATURATE : M.WRAP;
		if (op === undefined || (!mode && !from)) throw new Error('Missing machine conversion decision');
		if (op !== M.FITS) return emit(fn, node, kind, op, value);
		// Test the original register; never re-evaluate the argument on success.
		const fits = emit(fn, node, kind, M.FITS, value);
		const missing = fn.emit(OP.JUMP_FALSE, fits);
		const result = emit(fn, node, kind, M.CONVERT, value);
		const end = fn.emit(OP.JUMP);
		fn.patch(missing);
		fn.emit(OP.MOVE, result, fn.compiler.libraryLanguage.undefined(fn, node));
		fn.patch(end);
		return result;
	}

	parse(fn, node, type) {
		const kind = this.kind(type);
		const [text, radix] = node.arguments;
		if (ts.isStringLiteralLike(text) && /^[\x00-\x7f]*$/.test(text.text) &&
			(!radix || ts.isNumericLiteral(radix) && Number.isSafeInteger(Number(radix.text)) && Number(radix.text) <= 2147483647)) {
			const value = parsedLiteral(text.text, kind, radix && Number(radix.text));
			this.foldedAttempts.set(node, value === undefined ? 'absent' : 'numeric');
			return value === undefined ? fn.compiler.libraryLanguage.undefined(fn, node) : load(fn, node, kind, value);
		}
		const args = [fn.expression(text)];
		if (radix) args.push(fn.expression(radix, 6));
		return fn.compiler.libraryLanguage.op(fn, 225 + (kind || 10), args, node, false);
	}

	explicit(fn, node, arg, to, mode) {
		// A valid decimal string has the same once-rounded f32 value as
		// its literal spelling. Leave invalid inputs to the runtime error path.
		if (to === 'f32' && ts.isStringLiteral(arg) && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(arg.text.trim()))
			return fn.loadConstant(fn.compiler.primitiveLanguage.constantValue(arg, 9), node);
		const constant = this.report.constant(arg);
		if (constant) {
			if (isFloat(to)) return load(fn, node, this.kind(to), convertConstant(constant, to, this.pointer).value);
			let folded;
			try { folded = convert(constant, to, this.pointer, mode); }
			catch (error) {
				if (!(error instanceof RangeError)) throw error;
				// Even an always-failing checked conversion traps at the call,
				// only on a taken path. Never first wrap it to the destination.
				if (typeof constant.value === 'bigint')
					return emit(fn, node, this.kind(to), M.CONVERT, fn.loadConstant(String(constant.value), arg));
				return emit(fn, node, this.kind(to), conversions.get(mode), load(fn, arg, 0, constant.value));
			}
			if (mode === 'tryFrom') this.foldedAttempts.set(node, folded ? 'numeric' : 'absent');
			return folded ? load(fn, node, this.kind(to), folded.value) : fn.compiler.libraryLanguage.undefined(fn, node);
		}
		// The kind of x: f64 | bigint names only the number type of x.
		const from = includesBigInt(fn.compiler.checker.getTypeAtLocation(arg)) ? undefined : this.report.kinds.get(arg);
		return this.coerce(fn, node, fn.expression(arg), from, to, mode);
	}

	equality(fn, node, op, left, right) {
		let armA = numericShape(fn, node.left), armB = numericShape(fn, node.right);
		if (armA === 'other' || armB === 'other') return;
		const a = fn.expression(node.left), b = fn.expression(node.right);
		armA = this.foldedAttempts.get(ts.skipParentheses(node.left)) ?? armA;
		armB = this.foldedAttempts.get(ts.skipParentheses(node.right)) ?? armB;
		const optionalA = armA === 'optional', optionalB = armB === 'optional';
		const selector = left === right ? M.EQ : M.MIXED_EQ;
		if (armA === 'numeric' && armB === 'numeric') return emit(fn, node, left, selector, a, b);

		const result = fn.register(node);
		const absent = other => {
			if (op === '===' || op === '!==') fn.emit(OP.EQ, result, a, b, node);
			else fn.emit(OP.TAG_TEST, result, other, absentMask, node);
			return result;
		};
		if (armA === 'absent') return absent(b);
		if (armB === 'absent') return absent(a);
		// Two values of one stored type are equal when their tags and payloads are.
		// One comparison is faster than a test of each tag. A comparison with
		// a Number would let native code expect a Number on both sides.
		if (left === right && left !== 'f64' && (op === '===' || op === '!==' || !(optionalA && optionalB))) {
			fn.emit(OP.EQ, result, a, b, node);
			return result;
		}

		let done;
		if (optionalA && optionalB) {
			// When both can be absent, strict equality distinguishes the two
			// tags. Loose equality accepts either tag on the right.
			fn.emit(OP.TAG_TEST, result, a, absentMask, node);
			const present = fn.emit(OP.JUMP_FALSE, result);
			absent(b);
			done = fn.emit(OP.JUMP);
			fn.patch(present);
		}
		// The other operand is now present. A failed tag test already
		// holds the correct false result and skips the numeric instruction.
		fn.emit(OP.TAG_TEST, result, optionalB ? b : a, 1 << scalarRep(optionalB ? right : left), node);
		const missing = fn.emit(OP.JUMP_FALSE, result);
		const lhs = optionalA ? presentValue(fn, node.left, a, left) : a;
		const rhs = optionalB ? presentValue(fn, node.right, b, right) : b;
		emit(fn, node, left, selector, lhs, rhs, result);
		fn.patch(missing);
		if (done !== undefined) fn.patch(done);
		return result;
	}

	// A case label compares with the switch value like ===. That value is
	// evaluated once, before the first label. Return undefined when either
	// side can hold something other than a number.
	caseTest(fn, source, value, label) {
		const type = node => this.report.conversions.get(node)?.to ?? this.report.kinds.get(node);
		const left = type(source), right = type(label);
		const numeric = node => numericShape(fn, node) === 'numeric' && !mixedTextRead(fn, node);
		if (!left || !right || source.flags & ts.NodeFlags.JavaScriptFile || !numeric(source) || !numeric(label)) return;
		const kind = this.kind(left), known = this.known(label, right);
		if (known) {
			// Give the literal the representation of the switch value when
			// that keeps its exact value. Otherwise compare both kinds.
			const original = known.value;
			const own = convert({ kind: right, value: original }, left, this.pointer).value;
			if (compare('===', own, original))
				return emit(fn, label, kind, M.EQ, value, load(fn, label, kind, own));
		}
		return emit(fn, label, kind, kind === this.kind(right) ? M.EQ : M.MIXED_EQ, value, fn.expression(label));
	}

	// For n < 2.5 use n < 3. Work in the actual integer domain, without
	// rounding a 64-bit limit through Number. Keep the evaluation of n
	// even when its entire range is on one side of the constant.
	integerBound(fn, node, op, left, right) {
		const swapped = isFloat(left);
		if (swapped === isFloat(right)) return;
		const arg = swapped ? node.right : node.left, real = swapped ? node.left : node.right;
		const known = this.known(real, swapped ? left : right);
		if (numericShape(fn, arg) !== 'numeric') return;
		if (!known) {
			// A floating induction variable compared with an integer literal
			// needs no mixed comparator when the literal round-trips exactly.
			// First respect the original integer width, including wrapping.
			const original = this.known(arg, swapped ? right : left);
			if (!original || numericShape(fn, real) !== 'numeric') return;
			const width = swapped ? left : right;
			const bound = convert(original, width, this.pointer).value;
			if (!Number.isInteger(bound) || BigInt(bound) !== original.value) return;
			const value = fn.expression(real), kind = this.kind(width);
			const limit = load(fn, arg, kind, bound);
			const valueFirst = swapped !== (op === '>' || op === '>=');
			return emit(fn, node, kind, comparison.get(op), valueFirst ? value : limit, valueFirst ? limit : value);
		}
		const { value } = known;
		const type = machineType(swapped ? right : left, this.pointer);
		const { lo, hi } = integerLayout(Number(type.slice(1)), type[0] === 'i');
		const reg = fn.expression(arg);
		if (swapped) op = ({ '<': '>', '<=': '>=', '>': '<', '>=': '<=' })[op] ?? op;
		const selector = comparison.get(op);
		// The caller inverts inequality after comparing for equality.
		if (selector === M.EQ && !Number.isInteger(value)) return fn.loadConstant(false, node);
		if (Number.isNaN(value) || value < lo || value > hi)
			return fn.loadConstant(selector === M.EQ ? false : compare(op, lo, value), node);
		const bound = op === '<' || op === '>=' ? Math.ceil(value) : Math.floor(value);
		const kind = this.kind(type), limit = load(fn, real, kind, BigInt(bound));
		const reverse = op === '>' || op === '>=';
		return emit(fn, node, kind, selector, reverse ? limit : reg, reverse ? reg : limit);
	}

	// A final wrap observes only the low bits. For these operations, first
	// reducing both inputs modulo 2^32 leaves those bits unchanged. Division,
	// right shifts, checked casts and comparisons still need the high bits.
	lowWord(fn, input, boundary) {
		if (!boundary?.to || boundary.mode !== undefined || isFloat(boundary.to)) return;
		const node = ts.skipParentheses(input);
		if (!ts.isBinaryExpression(node) || (node !== input && this.report.conversions.has(node))) return;
		const operation = this.report.operations.get(node);
		if (!operation || !modularOps.has(operation.op)) return;
		const { op, left, right, result } = operation;
		const wide = machineType(result, this.pointer);
		if (wide !== 'i64' && wide !== 'u64') return;
		const to = machineType(boundary.to, this.pointer);
		if (to === 'i64' || to === 'u64') return;
		// An enclosing conversion can replace the writeBack annotation.
		// The lvalue of "const byte: u8 = wide += delta" must stay wide.
		const compound = ts.tokenToString(node.operatorToken.kind) === op + '=';
		if (compound && machineType(left, this.pointer) !== to) return;
		if (op === '<<') {
			// A 32-bit shift masks off bit 5 of the count. Never discard it
			// unless the original 64-bit shift would see the same count.
			const count = this.constant(node.right)?.value;
			if (typeof count !== 'bigint' || (count & 63n) >= 32n) return;
		}
		if (op === '+' && (mixedTextRead(fn, node.left) || mixedTextRead(fn, node.right))) return;
		const lane = to === 'i32' || to === 'u32' ? to :
			[left, right].some(t => machineType(t, this.pointer) === 'u32') ? 'u32' : 'i32';
		const value = this.binary(fn, node, { ...operation, result: lane }, true);
		return compound ? value : this.coerce(fn, input, value, lane, to);
	}

	operand(fn, arg, from, to) {
		// Respect the operand's own rounding first, including when the
		// final operation uses another width. Emit just the target bits.
		const known = this.known(arg, from, to);
		if (known) return load(fn, arg, this.kind(to), known.value);
		return this.coerce(fn, arg, fn.expression(arg), from, to);
	}

	binary(fn, node, { op, left, right, result }, reduced = false) {
		const comparisonOp = comparison.get(op);
		const bound = comparisonOp !== undefined ? this.integerBound(fn, node, op, left, right) : undefined;
		if (comparisonOp === M.EQ) {
			const test = bound ?? this.equality(fn, node, op, this.kind(left), this.kind(right));
			if (test === undefined || (op !== '!=' && op !== '!==')) return test;
			const inverse = fn.register(node);
			fn.emit(OP.NOT, inverse, test, 0, node);
			return inverse;
		}
		if (comparisonOp !== undefined) {
			if (bound !== undefined) return bound;
			const a = fn.expression(node.left), b = fn.expression(node.right);
			// Reverse register operands, never source evaluation. Avoid a
			// lossy common conversion, even when an operand is binary64.
			const reverse = op === '>' || op === '>=';
			const selector = this.kind(left) === this.kind(right) ? comparisonOp : comparisonOp + M.MIXED_EQ - M.EQ;
			return emit(fn, node, this.kind(reverse ? right : left), selector, reverse ? b : a, reverse ? a : b);
		}
		if (op === '+' && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			const a = mixedTextRead(fn, node.left), b = mixedTextRead(fn, node.right);
			if (a || b) return this.mixedAdd(fn, node, left, right, result, a, b);
		}
		const compound = ts.tokenToString(node.operatorToken.kind) === op + '=';
		const ref = compound && fn.compiler.primitiveLanguage.reference(fn, node.left);
		const operand = (arg, from) => this.operand(fn, arg, from, result);
		const lhs = ref ? this.coerce(fn, node.left, ref.get(), left, result) : operand(node.left, left);
		const selector = arithmetic.get(op);
		// Keep a variable shift count at its original width.
		const rhs = !reduced && (selector === M.SHL || selector === M.SHR)
			? fn.expression(node.right) : operand(node.right, right);
		const output = emit(fn, node, this.kind(result), selector, lhs, rhs);
		if (!ref) return output;
		if (ref.clamped) return ref.set(output);
		const stored = this.coerce(fn, node, output, result, left);
		ref.set(stored);
		return stored;
	}

	// Evaluate each operand just once, in order. ADD handles binary64 and
	// strings directly. Other widths need distinct paths so a text result
	// can format the original value, including all bits of a u64, while
	// arithmetic keeps its normal promotion and wrapping rules.
	mixedAdd(fn, node, left, right, result, textLeft, textRight) {
		const dest = fn.register(node);
		// Integers up to 32 bits have identical numeric and textual values
		// as binary64. Convert that side only when it cannot itself be text.
		const exact = (type, mixed) => !this.kind(type) || (!mixed && this.kind(type) <= 6);
		if (!this.kind(result) && exact(left, textLeft) && exact(right, textRight)) {
			const a = this.operand(fn, node.left, left, result);
			const b = this.operand(fn, node.right, right, result);
			fn.emit(OP.ADD, dest, a, b, node);
			return dest;
		}
		const a = fn.expression(node.left), b = fn.expression(node.right);
		const strings = [];
		for (const [mixed, value] of [[textLeft, a], [textRight, b]]) {
			if (!mixed) continue;
			const text = fn.register(node);
			fn.emit(OP.TAG_TEST, text, value, 1 << REP.STRING, node);
			const next = fn.emit(OP.JUMP_FALSE, text);
			strings.push(fn.emit(OP.JUMP));
			fn.patch(next);
		}
		const x = this.coerce(fn, node.left, a, left, result);
		const y = this.coerce(fn, node.right, b, right, result);
		emit(fn, node, this.kind(result), M.ADD, x, y, dest);
		const done = fn.emit(OP.JUMP);
		for (const branch of strings) fn.patch(branch);
		const lhs = fn.register(node), rhs = fn.register(node);
		fn.emit(OP.TEXT, lhs, a, 0, node.left);
		fn.emit(OP.TEXT, rhs, b, 0, node.right);
		fn.emit(OP.ADD, dest, lhs, rhs, node);
		fn.patch(done);
		return dest;
	}

	update(fn, node, kind) {
		const ref = fn.compiler.primitiveLanguage.reference(fn, node.operand);
		const old = ref.get(), inc = node.operator === ts.SyntaxKind.PlusPlusToken;
		const result = resultType(inc ? '+' : '-', kind, 'i32', this.pointer);
		const lhs = this.coerce(fn, node, old, kind, result);
		const one = load(fn, node, this.kind(result), isFloat(result) ? 1 : 1n);
		const value = emit(fn, node, this.kind(result), inc ? M.ADD : M.SUB, lhs, one);
		const stored = ref.clamped ? ref.set(value) : this.coerce(fn, node, value, result, kind);
		if (!ref.clamped) ref.set(stored);
		return ts.isPostfixUnaryExpression(node) ? old : stored;
	}

	// The target is read once, before the operand, and the expression keeps
	// the binary64 result that the store can round.
	scriptUpdate(fn, node, { to, clamp, modular }) {
		const step = !ts.isBinaryExpression(node);
		const ref = fn.compiler.primitiveLanguage.reference(fn, step ? node.operand : node.left);
		const old = this.coerce(fn, node, ref.get(), to, 'f64');
		const right = step ? fn.loadConstant(1, node) : fn.expression(node.right);
		const op = ts.tokenToString(step ? node.operator : node.operatorToken.kind).slice(0, step ? 1 : -1);
		let value;
		if (scriptOps.has(op)) {
			value = fn.register(node);
			fn.emit(scriptOps.get(op), value, old, right, node);
		} else value = fn.compiler.libraryLanguage.op(fn, scriptValueOps.get(op), [old, right], node, false);
		ref.set(clamp ? value : this.coerce(fn, node, value, 'f64', to, modular && 'wrap'));
		return ts.isPostfixUnaryExpression(node) ? old : value;
	}

	extremum(fn, node, result, op) {
		if (!node.arguments.length) return fn.fail(node, 'Math.min and Math.max require at least one argument');
		const type = machineType(result, this.pointer);
		const signed = type[0] === 'u' && 'i' + type.slice(1);
		let best, signedBest;
		// Conversion to a common float is monotone, even when two large
		// integers round to the same value. Native min/max retain NaN and
		// signed-zero semantics. Signed-to-unsigned wrapping is not monotone.
		for (const arg of node.arguments) {
			const from = this.report.kinds.get(arg), constant = this.report.constant(arg);
			if (!from || ts.isSpreadElement(arg)) return fn.fail(arg, 'Expected a scalar Math argument');
			const separate = signed && (constant ? constant.value < 0n : machineType(from, this.pointer)[0] === 'i');
			const lane = separate ? signed : type, kind = this.kind(lane);
			// A constant already has the contextual type in the checker.
			// Read its original value before any unsigned wrap can occur.
			const known = constant ? convertConstant(constant, lane, this.pointer) : this.known(arg, from, lane);
			const next = known ? load(fn, arg, kind, known.value)
				: this.coerce(fn, arg, fn.expression(arg), from, lane);
			const previous = separate ? signedBest : best;
			const selected = previous === undefined ? next : emit(fn, node, kind, op, previous, next);
			if (separate) signedBest = selected;
			else best = selected;
		}
		if (signedBest === undefined) return best;
		if (best === undefined) return this.coerce(fn, node, signedBest, signed, type);
		// One exact comparison after both reductions. Wrapping an earlier
		// minimum would break e.g. Math.min(-1, u64Value, 5).
		const useSigned = op === M.MIN ? emit(fn, node, this.kind(signed), M.MIXED_LT, signedBest, best)
			: emit(fn, node, this.kind(type), M.MIXED_LT, best, signedBest);
		const output = fn.register(node);
		fn.emit(OP.MOVE, output, best);
		const done = fn.emit(OP.JUMP_FALSE, useSigned);
		fn.emit(OP.MOVE, output, this.coerce(fn, node, signedBest, signed, type));
		fn.patch(done);
		return output;
	}

	integerMath(fn, node, { op, left, right }) {
		const [a, b] = node.arguments;
		if (['floor', 'ceil', 'round', 'trunc'].includes(op)) return fn.expression(a);
		if (op === 'imul') {
			const lhs = this.coerce(fn, a, fn.expression(a), left, 'i32');
			const rhs = this.coerce(fn, b, fn.expression(b), right, 'i32');
			return emit(fn, node, this.kind('i32'), M.MUL, lhs, rhs);
		}
		if (op === 'clz32') {
			const value = this.coerce(fn, a, fn.expression(a), left, 'u32');
			return fn.callValues(OP.VALUE_OP, 111, [value], node);
		}
		if (op === 'sign') {
			// Clamp at the original width before narrowing the result to int.
			const kind = this.kind(left);
			let value = emit(fn, node, kind, M.MIN, fn.expression(a), load(fn, node, kind, 1n));
			if (scalars[kind][0] === 'i')
				value = emit(fn, node, kind, M.MAX, value, load(fn, node, kind, -1n));
			return this.coerce(fn, node, value, left, 'i32');
		}
	}

	// Test the original value. A narrowing conversion can turn 256 into
	// zero, and a nullable left operand must stay nullable until selected.
	choice(fn, node, kind, op) {
		const { left, right } = node;
		const from = this.report.kinds.get(left);
		if (!from) return;
		const literal = this.report.constant(left);
		if (literal) {
			const original = literal.family === 'floating'
				? convertConstant(literal, kind === 'f64' ? 'f64' : 'f32', this.pointer).value : literal.value;
			const takeLeft = op === '??' || (op === '||' ? !!original : !original);
			return fn.expression(takeLeft ? left : right);
		}
		const known = this.typed?.number(left);
		if (known && this.isLoadable(known)) {
			if (op !== '??' && !known.value === (op === '||')) return fn.expression(right);
			return load(fn, left, this.kind(kind), convert(known, kind, this.pointer).value);
		}
		// A closed numeric list has no holes. A constant of the same width
		// can be supplied to the checked pop without evaluating an effect
		// from the otherwise skipped arm.
		const pop = ts.skipParentheses(left);
		if (op === '??' && this.kind(from) === this.kind(kind) &&
			fn.compiler.libraryLanguage.machineLists?.listPops.get(pop) === this.kind(kind) &&
			ts.isNumericLiteral(ts.skipParentheses(right))) {
			const fallback = this.stateLiteral(right);
			const target = this.report.conversions.get(right)?.to ?? this.report.kinds.get(right);
			if (target && this.kind(target) === this.kind(kind) && fallback !== undefined &&
				(typeof fallback !== 'number' || Number.isFinite(fallback))) {
				const receiver = fn.expression(pop.expression.expression);
				return fn.compiler.libraryLanguage.op(fn, 213, [receiver, fn.loadConstant(fallback, right)], node, true);
			}
		}
		const value = this.value(fn, left, from) ?? fn.expression(left, 0, true);
		const shape = this.foldedAttempts.get(ts.skipParentheses(left)) ?? numericShape(fn, left);
		if (shape === 'absent') return op === '&&' ? value : fn.expression(right);
		if (op === '??' && shape === 'numeric') return this.coerce(fn, left, value, from, kind);

		// Preserve a single private producer/test/default span for AOT. Only a
		// literal of the same destination width can bypass the two MOVEs. The
		// interpreter still checks the actual tag on the selected present arm.
		if (op === '??' && shape === 'optional' && this.kind(from) === this.kind(kind) &&
			ts.isNumericLiteral(ts.skipParentheses(right))) {
			const [op, dst, selector] = fn.instructions.at(-1) ?? [];
			const fallback = this.stateLiteral(right);
			const resultType = this.report.conversions.get(right)?.to ?? this.report.kinds.get(right);
			if (op === OP.VALUE_OP && dst === value && (selector === 161 || selector >= 226 && selector <= 235) &&
				fallback !== undefined && (typeof fallback !== 'number' || Number.isFinite(fallback)) &&
				resultType && this.kind(resultType) === this.kind(kind)) {
				const missing = fn.register(node), result = fn.register(node);
				fn.emit(OP.TAG_TEST, missing, value, absentMask, left);
				const present = fn.emit(OP.JUMP_FALSE, missing);
				fn.emit(OP.CONST, result, fn.compiler.constant(fallback, right), 0, right);
				const done = fn.emit(OP.JUMP);
				fn.patch(present);
				this.check(fn, result, value, scalarRep(this.kind(from)), left);
				fn.patch(done);
				return result;
			}
		}

		let condition, leftFirst;
		if (op === '??') {
			condition = fn.register(node);
			fn.emit(OP.TAG_TEST, condition, value, absentMask, left);
			leftFirst = false;
		} else if (shape === 'numeric' && !isFloat(from)) {
			// NaN is not true either, so a floating value needs the general test.
			const k = this.kind(from), zero = load(fn, left, k, 0n);
			condition = emit(fn, left, k, M.EQ, value, zero);
			leftFirst = op === '&&';
		} else {
			condition = fn.compiler.libraryLanguage.truthy(fn, value, left);
			leftFirst = op === '||';
		}
		const result = fn.register(node);
		const arm = takeLeft => {
			if (!takeLeft) return fn.expression(right);
			if (shape === 'optional' && op !== '&&') {
				const present = presentValue(fn, left, value, this.kind(from));
				return this.coerce(fn, left, present, from, kind);
			}
			return this.convertMember(fn, left, value, from, kind, shape);
		};
		const branch = fn.emit(OP.JUMP_FALSE, condition);
		fn.emit(OP.MOVE, result, arm(leftFirst));
		const done = fn.emit(OP.JUMP);
		fn.patch(branch);
		fn.emit(OP.MOVE, result, arm(!leftFirst));
		fn.patch(done);
		return result;
	}

	value(fn, node, kind) {
		const given = this.report.either.get(node);
		if (given) return this.accept(fn, node, fn.expression(node, 0, true), given);
		const update = this.report.scriptUpdates.get(node);
		if (update) return this.scriptUpdate(fn, node, update);
		if (this.report.scriptValues.has(node)) {
			fn.expression(node, 0, true);
			return this.scriptStored.get(node.right);
		}
		const constant = kind && this.report.constant(node);
		if (constant) return load(fn, node, this.kind(kind), convertConstant(constant, kind, this.pointer).value);
		const operation = this.report.operations.get(node);
		if (operation) {
			const { op, left, result } = operation;
			if (ts.isBinaryExpression(node) && (comparison.has(op) || arithmetic.has(op)))
				return this.binary(fn, node, operation);
			if (ts.isPrefixUnaryExpression(node)) {
				const operand = this.coerce(fn, node, fn.expression(node.operand), left, result);
				return op === '+' ? operand : emit(fn, node, this.kind(result), op === '-' ? M.NEG : M.NOT, operand);
			}
			if (ts.isCallExpression(node)) {
				if (node.arguments.length !== (op === 'imul' || op === 'pow' ? 2 : 1)) return fn.fail(node, 'Invalid Math argument count');
				const real = realMath.get(op);
				if (real !== undefined) {
					// Keep transcendental operations out of the build machine's
					// Math library. Only the inputs are eligible for conversion.
					const input = (arg, from) => this.operand(fn, arg, from, result);
					const a = input(node.arguments[0], left);
					const b = real === M.POW ? input(node.arguments[1], operation.right) : 0;
					return emit(fn, node, this.kind(result), real, a, b);
				}
				if (op === 'abs') return emit(fn, node, this.kind(result), M.ABS, fn.expression(node.arguments[0]));
				if (!isFloat(left)) return this.integerMath(fn, node, operation);
				const selector = floatMath.get(op);
				if (selector !== undefined) {
					const arg = node.arguments[0], input = this.known(arg, left);
					if (input) return load(fn, node, this.kind(result), typedOperation(op, input, undefined, this.pointer).value);
					return emit(fn, node, this.kind(result), selector, fn.expression(arg));
				}
			}
		}
		// A comparison has a boolean result, but its operands still have
		// machine kinds. Never erase its parentheses before dispatching it.
		if (ts.isParenthesizedExpression(node)) return fn.expression(node.expression);
		if (!kind) {
			if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
				return booleanDefault(fn, node);
			return;
		}
		if (ts.isBinaryExpression(node)) {
			const op = ts.tokenToString(node.operatorToken.kind);
			if (op === '??' || op === '&&' || op === '||') return this.choice(fn, node, kind, op);
		}
		// Variadic extrema are joined expressions in the source report.
		if (ts.isCallExpression(node)) {
			const callee = ts.skipParentheses(node.expression);
			if (ts.isPropertyAccessExpression(callee) && ['min', 'max'].includes(callee.name.text)) {
				const math = fn.compiler.builtins.value('Math');
				if (math && fn.compiler.checker.getSymbolAtLocation(ts.skipParentheses(callee.expression)) === math)
					return this.extremum(fn, node, kind, callee.name.text === 'min' ? M.MIN : M.MAX);
			}
		}
		if (ts.isConditionalExpression(node)) {
			const result = fn.register(node), only = this.typed?.choice(node);
			if (only) {
				fn.emit(OP.MOVE, result, fn.expression(only));
				return result;
			}
			const branch = fn.emit(OP.JUMP_FALSE, fn.condition(node.condition));
			fn.emit(OP.MOVE, result, fn.expression(node.whenTrue));
			const done = fn.emit(OP.JUMP);
			fn.patch(branch);
			fn.emit(OP.MOVE, result, fn.expression(node.whenFalse));
			fn.patch(done);
			return result;
		}
		if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
			(node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
			// A union's numeric arm gives its conversion width, not proof that
			// this read is a machine number. Let BigIntLanguage handle mixed
			// updates and narrowed bigint reads, keeping numeric narrows native.
			if (includesBigInt(fn.compiler.checker.getTypeAtLocation(node.operand))) return;
			return this.update(fn, node, kind);
		}
		if (ts.isCallExpression(node)) {
			// The checker proves the receiver as well as the declaration,
			// including when text or BigInt operands have no numeric kind.
			const mode = this.report.casts.get(node);
			if (mode === 'parse') return this.parse(fn, node, kind);
			if (mode && node.arguments.length === 1) return this.explicit(fn, node, node.arguments[0], kind, mode);
		}
	}

	// Called from the expression dispatcher. The caller handles an unclaimed
	// expression normally. skipPrimitive bypasses this hook only for the
	// current value, leaving nested expressions and their conversions intact.
	expression(fn, node) {
		requireMachine(fn);
		const kind = this.report.kinds.get(node);
		const boundary = this.report.conversions.get(node);

		const known = kind && !this.report.constant(node) ? this.typed?.converted(node) : undefined;
		if (known && this.isLoadable(known)) {
			const result = load(fn, node, this.kind(known.kind), known.value);
			fn.moduleLiteralLoad = fn.instructions.at(-1);
			return result;
		}
		const reduced = this.lowWord(fn, node, boundary);
		if (reduced !== undefined) return reduced;
		const value = this.value(fn, node, kind);
		if (boundary?.mode === 'clamp' && this.report.scriptValues.has(node.parent)) {
			const source = value ?? fn.expression(node, 0, true);
			this.scriptStored.set(node, source);
			return source;
		}
		if (!kind || !boundary || boundary.writeBack || boundary.mode === 'search' ||
			boundary.mode === 'copy' || boundary.mode === 'clamp' || conversions.has(boundary.mode) || this.kind(kind) === this.kind(boundary.to))
			return value;
		// Math.min/max must choose a winner before converting it.
		if (boundary.mode === 'common' && ts.isCallExpression(node.parent)) return value;
		const mode = boundary.modular ? 'wrap' : boundary.exact ? 'checked' : undefined;
		const kept = this.report.scriptValues.has(node.parent);
		const literal = value === undefined && node.flags & ts.NodeFlags.JavaScriptFile ? scriptLiteral(node) : undefined;
		const constant = literal !== undefined && !kept &&
			convert({ kind: 'f64', value: literal }, boundary.to, this.pointer, boundary.exact || boundary.key ? 'tryFrom' : mode);
		if (constant) return load(fn, node, this.kind(boundary.to), constant.value);
		const source = value ?? fn.expression(node, 0, true);
		const shape = this.foldedAttempts.get(ts.skipParentheses(node)) ?? (boundary.optional ? 'optional' : numericShape(fn, node));
		if (kept) this.scriptStored.set(node, source);
		if (boundary.key) return this.lookupKey(fn, node, source, kind, boundary.to);
		return this.convertMember(fn, node, source, kind, boundary.to, shape, mode);
	}

	// A number that the key type cannot hold equals no key of the container.
	// Look it up unchanged. The runtime compares the kinds of both keys.
	lookupKey(fn, node, source, kind, to) {
		const numeric = fn.register(node), result = fn.register(node);
		fn.emit(OP.MOVE, result, source);
		fn.emit(OP.TAG_TEST, numeric, source, 1 << scalarRep(this.kind(kind)), node);
		const other = fn.emit(OP.JUMP_FALSE, numeric);
		const typed = presentValue(fn, node, source, this.kind(kind));
		const misfit = fn.emit(OP.JUMP_FALSE, emit(fn, node, this.kind(to), M.FITS, typed));
		fn.emit(OP.MOVE, result, emit(fn, node, this.kind(to), M.CONVERT, typed));
		fn.patch(misfit);
		fn.patch(other);
		return result;
	}

	convertMember(fn, node, source, kind, to, shape, mode) {
		if (shape === 'absent' || this.kind(kind) === this.kind(to)) return source;
		if (!isFloat(kind) || isFloat(to)) mode = undefined;
		if (shape === 'numeric') return this.coerce(fn, node, source, kind, to, mode);
		// A union conversion applies only to the numeric member.
		const numeric = fn.register(node), result = fn.register(node);
		fn.emit(OP.TAG_TEST, numeric, source, 1 << scalarRep(this.kind(kind)), node);
		const skip = fn.emit(OP.JUMP_FALSE, numeric);
		const typed = presentValue(fn, node, source, this.kind(kind));
		fn.emit(OP.MOVE, result, this.coerce(fn, node, typed, kind, to, mode));
		const done = fn.emit(OP.JUMP);
		fn.patch(skip);
		fn.emit(OP.MOVE, result, source);
		fn.patch(done);
		return result;
	}
}
