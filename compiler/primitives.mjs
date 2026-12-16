// SilicTS global fixed-width arithmetic lowering. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { OP } from './bytecode.mjs';
import { singleLiteral } from './numeric-rules.mjs';

const names = ['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'f32', 'f64'];
const binaryOps = new Map([
	[ts.SyntaxKind.PlusToken, 1], [ts.SyntaxKind.MinusToken, 2], [ts.SyntaxKind.AsteriskToken, 3],
	[ts.SyntaxKind.SlashToken, 4], [ts.SyntaxKind.PercentToken, 5], [ts.SyntaxKind.AmpersandToken, 7],
	[ts.SyntaxKind.BarToken, 8], [ts.SyntaxKind.CaretToken, 9], [ts.SyntaxKind.LessThanLessThanToken, 10],
	[ts.SyntaxKind.GreaterThanGreaterThanToken, 11], [ts.SyntaxKind.EqualsEqualsEqualsToken, 12],
	[ts.SyntaxKind.ExclamationEqualsEqualsToken, 12], [ts.SyntaxKind.LessThanToken, 13],
	[ts.SyntaxKind.GreaterThanToken, 13], [ts.SyntaxKind.LessThanEqualsToken, 14], [ts.SyntaxKind.GreaterThanEqualsToken, 14],
]);
const compoundOps = new Map([
	[ts.SyntaxKind.PlusEqualsToken, 1], [ts.SyntaxKind.MinusEqualsToken, 2], [ts.SyntaxKind.AsteriskEqualsToken, 3],
	[ts.SyntaxKind.SlashEqualsToken, 4], [ts.SyntaxKind.PercentEqualsToken, 5], [ts.SyntaxKind.AmpersandEqualsToken, 7],
	[ts.SyntaxKind.BarEqualsToken, 8], [ts.SyntaxKind.CaretEqualsToken, 9],
	[ts.SyntaxKind.LessThanLessThanEqualsToken, 10], [ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, 11],
]);

function unparen(node) { while (ts.isParenthesizedExpression(node)) node = node.expression; return node; }
export function isPrimitiveConstant(value) { return value !== null && typeof value === 'object' && Number.isInteger(value.primitive) && typeof value.bits === 'string'; }

export class PrimitiveLanguage {
	constructor(compiler) { this.compiler = compiler; }
	trusted(symbol) { return this.compiler.builtins.isPrimitiveSymbol(symbol); }
	nameKind(name) {
		if (this.compiler.machine && (name === 'usize' || name === 'isize')) return this.compiler.machine.kind(name);
		if (name === 'usize') return this.compiler.profile?.chip?.id === 'esp32s3' || this.compiler.target !== 'desktop' ? 5 : 7;
		if (name === 'isize') return this.compiler.profile?.chip?.id === 'esp32s3' || this.compiler.target !== 'desktop' ? 6 : 8;
		return names.indexOf(name) + 1;
	}
	typeKind(type) {
		if (!type) return 0;
		if (this.trusted(type.aliasSymbol)) return this.nameKind(type.aliasSymbol.name);
		if (type.isUnion?.()) {
			const kinds = type.types.map(item => this.typeKind(item));
			return kinds.length && kinds.every(kind => kind && kind === kinds[0]) ? kinds[0] : 0;
		}
		if (type.isIntersection?.()) {
			for (const item of type.types) { const kind = this.typeKind(item); if (kind) return kind; }
			// Awaited<T> and instantiated generic methods may retain the trusted
			// brand property while dropping TypeScript's cosmetic aliasSymbol.
			if (type.types.some(item => numericRepresentation(item).like)) {
				for (const property of type.getProperties()) {
					if (!this.trusted(property)) continue;
					const declaration = property.valueDeclaration ?? property.declarations[0];
					const brand = this.compiler.checker.getTypeOfSymbolAtLocation(property, declaration);
					const parts = (brand.isUnion() ? brand.types : [brand]).filter(item => !(item.flags & ts.TypeFlags.Undefined));
					if (parts.length === 1 && (parts[0].flags & ts.TypeFlags.StringLiteral)) return this.nameKind(parts[0].value);
				}
			}
		}
		return 0;
	}
	functionReturn(fn, declaration) {
		if (this.compiler.machine) return;
		if (!declaration?.parameters || !declaration.body || declaration.asteriskToken) return;
		const signature = this.compiler.checker.getSignatureFromDeclaration(declaration);
		if (!signature) return;
		let type = this.compiler.checker.getReturnTypeOfSignature(signature);
		type = this.compiler.checker.getPromisedTypeOfPromise(type) ?? type;
		fn.primitiveReturnKind = this.typeKind(type) || (!declaration.type ? this.inferredReturn(declaration) : 0);
		fn.primitiveReturnNode = declaration;
		fn.primitiveNumberReturn = !!declaration.type && !fn.primitiveReturnKind && numericRepresentation(type).like;
	}
	inferredReturn(declaration, seen = new Set()) {
		if (!declaration?.body || seen.has(declaration)) return 0;
		seen.add(declaration);
		if (!ts.isBlock(declaration.body)) return this.kind(declaration.body, seen);
		const kinds = [];
		const visit = node => {
			if (ts.isFunctionLike(node) && node !== declaration) return;
			if (ts.isReturnStatement(node)) { kinds.push(node.expression ? this.kind(node.expression, new Set(seen)) : 0); return; }
			ts.forEachChild(node, visit);
		};
		visit(declaration.body);
		return kinds.length && kinds.every(kind => kind && kind === kinds[0]) ? kinds[0] : 0;
	}
	checkNumberBoundary(target, source) {
		if (this.compiler.machine) return;
		if (!this.kind(source) || this.kind(target)) return;
		const type = this.compiler.checker.getTypeAtLocation(target);
		if (!this.typeKind(type) && numericRepresentation(type).like)
			this.compiler.fail(source, 'Use Number(value) explicitly when assigning a native primitive to ordinary number');
	}
	checkCall(node) {
		const signature = this.compiler.checker.getResolvedSignature(node), declaration = signature?.declaration;
		if (!declaration || declaration.getSourceFile().isDeclarationFile) return;
		for (let index = 0; index < node.arguments.length; index++) {
			const parameter = signature.parameters[index];
			if (!parameter || !this.kind(node.arguments[index])) continue;
			const type = this.compiler.checker.getTypeOfSymbolAtLocation(parameter, node);
			if (!this.typeKind(type) && numericRepresentation(type).like)
				this.compiler.fail(node.arguments[index], 'Use Number(value) explicitly for an ordinary number function parameter');
		}
	}
	context(node) {
		try { return this.typeKind(this.compiler.checker.getContextualType(node)); } catch { return 0; }
	}
	/** True when the expression is a string or a union that includes a string (for example a ternary of literals). */
	stringLike(node) {
		const type = this.compiler.checker.getTypeAtLocation(node);
		return type.isUnion() ? type.types.some(member => member.flags & ts.TypeFlags.StringLike) : !!(type.flags & ts.TypeFlags.StringLike);
	}
	kind(node, seen = new Set()) {
		const machine = this.compiler.machine;
		if (machine) {
			const type = machine.report.kinds.get(node);
			return type ? machine.kind(type) : 0;
		}
		if (!node || seen.has(node)) return 0;
		seen.add(node); node = unparen(node);
		const own = this.typeKind(this.compiler.checker.getTypeAtLocation(node));
		if (own) return own;
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			let symbol = this.compiler.checker.getSymbolAtLocation(node);
			if (symbol?.flags & ts.SymbolFlags.Alias) symbol = this.compiler.checker.getAliasedSymbol(symbol);
			const declaration = symbol?.valueDeclaration;
			if (declaration && !declaration.type && declaration.initializer) return this.kind(declaration.initializer, seen);
			if (declaration && ts.isGetAccessorDeclaration(declaration) && !declaration.type) return this.inferredReturn(declaration, seen);
		}
		if (ts.isCallExpression(node)) {
			const declaration = this.compiler.checker.getResolvedSignature(node)?.declaration;
			if (declaration && !declaration.type) return this.inferredReturn(declaration, seen);
		}
		if (ts.isBinaryExpression(node) && (binaryOps.get(node.operatorToken.kind) ?? 99) < 12) {
			// String concatenation is not primitive arithmetic: a primitive operand must not type the whole concatenation.
			if (node.operatorToken.kind === ts.SyntaxKind.PlusToken && [node.left, node.right].some(value => this.stringLike(value))) return 0;
			return this.kind(node.left, seen) || this.kind(node.right, seen);
		}
		if (ts.isPrefixUnaryExpression(node) && node.operator !== ts.SyntaxKind.ExclamationToken || ts.isPostfixUnaryExpression(node)) return this.kind(node.operand, seen);
		if (ts.isConditionalExpression(node)) return this.kind(node.whenTrue, seen) || this.kind(node.whenFalse, seen);
		return 0;
	}
	use(node) {
		if (!this.compiler.sdk) this.compiler.fail(node, 'Native primitive types require a main.ts/tsx bootstrap entry');
		this.compiler.minimumVersion = Math.max(this.compiler.minimumVersion, 24);
	}
	op(fn, kind, op, left, right = 0, node) {
		this.use(node); const result = fn.register(node);
		fn.emit(OP.PRIMITIVE, result, left, (kind | (op << 8) | (right << 16)) >>> 0); return result;
	}
	one(kind) {
		return { primitive: kind, bits: kind === 9 ? '1065353216' : kind === 10 ? '4607182418800017408' : '1' };
	}
	convert(fn, value, kind, node) {
		if (!kind) return value;
		// FIELD_GET already returns a fresh register with this exact width.
		const read = fn.instructions.at(-1);
		if (read?.[0] === OP.FIELD_GET && read[1] === value && (read[3] >>> 16) === kind) return value;
		// Only the exact fresh definition can cross a matching boundary
		// unchanged. A reused register or alternate branch is not evidence.
		if (read && read === fn.moduleLiteralLoad && read[1] === value &&
			this.compiler.constants[read[2]]?.primitive === kind) return value;
		return this.op(fn, kind, 0, value, 0, node);
	}
	constant(fn, node, kind) {
		const value = this.constantValue(node, kind);
		if (value !== undefined) return fn.loadConstant(value, node);
	}
	constantValue(node, kind) {
		let source = unparen(node), negative = false;
		if (ts.isPrefixUnaryExpression(source) && [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(source.operator)) {
			negative = source.operator === ts.SyntaxKind.MinusToken; source = unparen(source.operand);
		}
		if (!ts.isNumericLiteral(source) && !ts.isStringLiteral(source)) return;
		// TypeScript normalizes NumericLiteral.text through binary64. Preserve the
		// original token so a typed 64-bit literal does not lose low bits first.
		const text = ts.isNumericLiteral(source) ? source.getText().replace(/_/g, '') : source.text.trim(); let bits;
		if (kind <= 8) {
			let value;
			try {
				if (ts.isStringLiteral(source)) {
					const match = /^([+-]?)(0x[\da-f]+|0b[01]+|0o[0-7]+|\d+)$/i.exec(text);
					if (!match) throw new Error('integer string required');
					value = BigInt(match[2]) * (match[1] === '-' ? -1n : 1n);
				} else if (/^(?:0[xob][\da-f]+|\d+)$/i.test(text)) value = BigInt(text);
				else {
					const match = /^(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
					if (!match) throw new Error('integer required');
					const digits = (match[1] || '0') + (match[2] || ''), exponent = Number(match[3] || 0) - (match[2]?.length || 0);
					if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) throw new Error('integer is out of range');
					value = BigInt(digits);
					if (exponent < 0) { const divisor = 10n ** BigInt(-exponent); if (value % divisor) throw new Error('integer required'); value /= divisor; }
					else value *= 10n ** BigInt(exponent);
				}
				if (negative) value = -value;
				const width = [8, 8, 16, 16, 32, 32, 64, 64][kind - 1], signed = kind % 2 === 0;
				const minimum = signed ? -(1n << BigInt(width - 1)) : 0n;
				const maximum = (1n << BigInt(signed ? width - 1 : width)) - 1n;
				if (value < minimum || value > maximum) throw new Error('integer is out of range');
				bits = BigInt.asUintN(width, value).toString();
			} catch (error) { this.compiler.fail(node, `Invalid ${names[kind - 1]} literal: ${error.message}`); }
		} else {
			if (ts.isStringLiteral(source) && !/^[+-]?(?:inf(?:inity)?|nan|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)$/i.test(text))
				this.compiler.fail(node, 'Invalid primitive floating string');
			// Round bare literals and numeric strings once at the requested
			// precision. A nested f64(...) remains a separate conversion.
			const special = /^[+-]?inf(?:inity)?$/i.test(text) ? (text.startsWith('-') ? -Infinity : Infinity) :
				/^[+-]?nan$/i.test(text) ? NaN : kind === 9 ? singleLiteral(text) : Number(text);
			const value = special * (negative ? -1 : 1), bytes = Buffer.alloc(8);
			if (kind === 9) { bytes.writeFloatLE(value); bits = BigInt(bytes.readUInt32LE()).toString(); }
			else { bytes.writeDoubleLE(value); bits = bytes.readBigUInt64LE().toString(); }
		}
		this.use(node); return { primitive: kind, bits };
	}
	agree(node, expected, left, right = 0) {
		if (left && right && left !== right) this.compiler.fail(node, 'Arithmetic between different native primitive types requires an explicit conversion');
		const kind = left || right || expected;
		if (expected && kind && kind !== expected) this.compiler.fail(node, 'Assigning a different native primitive type requires an explicit conversion');
		return kind;
	}
	reference(fn, node) {
		node = unparen(node);
		if (this.compiler.packageVersion >= 38 && ts.isNonNullExpression(node)) {
			const ref = this.reference(fn, node.expression);
			return { get: () => fn.checkPresent(node, ref.get()), set: ref.set, clamped: ref.clamped };
		}
		const binary = this.compiler.bufferLanguage?.reference(fn, node);
		if (binary) return {
			clamped: binary.viewKind === 2,
			get: () => this.compiler.bufferLanguage.indexRead(fn, binary, node),
			set: value => this.compiler.bufferLanguage.indexWrite(fn, binary, value, node),
		};
		const ref = this.compiler.classes?.reference?.(fn, node) ?? this.compiler.libraryLanguage?.reference(fn, node);
		return ref ?? { get: () => fn.readTarget(node), set: value => fn.writeTarget(node, value) };
	}
	expression(fn, input, expected = 0) {
		const node = unparen(input), checker = this.compiler.checker;
		if (ts.isCallExpression(node)) {
			const symbol = checker.getSymbolAtLocation(node.expression);
			const constructor = this.trusted(symbol) && this.nameKind(symbol.name);
			if (constructor && !(symbol.name === 'f64' && this.compiler.numerics === 'machine')) {
				if (node.arguments.length !== 1 || node.typeArguments?.length || ts.isSpreadElement(node.arguments[0])) fn.fail(node, 'Native numeric conversion requires one value');
				const value = this.constant(fn, node.arguments[0], constructor) ?? this.convert(fn, fn.expression(node.arguments[0]), constructor, node);
				if (expected && expected !== constructor) fn.fail(node, 'Assigning a different native primitive type requires an explicit conversion');
				return value;
			}
		}
		if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
			const targetType = checker.getTypeFromTypeNode(node.type), asserted = this.typeKind(targetType);
			if (asserted && this.kind(node.expression) !== asserted) fn.fail(node, 'Type assertions do not convert native numbers; use the global numeric constructor');
			if (!asserted && numericRepresentation(targetType).like && this.kind(node.expression)) fn.fail(node, 'Use Number(value) explicitly to convert a native primitive to ordinary number');
		}
		expected ||= this.context(node);
		const own = this.kind(node), kind = this.agree(node, expected, own);
		if (ts.isBinaryExpression(node)) {
			const token = node.operatorToken.kind, leftKind = this.kind(node.left), rightKind = this.kind(node.right);
			if (token === ts.SyntaxKind.EqualsToken) this.checkNumberBoundary(node.left, node.right);
			if (token === ts.SyntaxKind.PlusToken && [node.left, node.right].some(value => this.stringLike(value))) return;
			const operation = binaryOps.get(token), compound = compoundOps.get(token);
			if (operation >= 12 && (leftKind || rightKind)) {
				const bigint = this.compiler.libraryLanguage?.bigint.nativeComparison(fn, node, leftKind, rightKind, operation);
				if (bigint !== undefined) return bigint;
			}
			if (token === ts.SyntaxKind.EqualsToken && leftKind) {
				const ref = this.reference(fn, node.left), value = fn.expression(node.right, leftKind); ref.set(value); return value;
			}
			if ((operation !== undefined || compound !== undefined) && (kind || leftKind || rightKind)) {
				const comparison = operation >= 12, target = this.agree(node, comparison ? 0 : expected, leftKind, rightKind) || kind;
				const op = operation ?? compound;
				if (target >= 9 && op >= 7 && op <= 11) fn.fail(node, 'Bitwise operations require an integer primitive');
				const ref = compound !== undefined ? this.reference(fn, node.left) : undefined;
				const left = ref ? this.convert(fn, ref.get(), target, node.left) : fn.expression(node.left, target);
				const right = fn.expression(node.right, target);
				const reverse = token === ts.SyntaxKind.GreaterThanToken || token === ts.SyntaxKind.GreaterThanEqualsToken;
				let value = this.op(fn, target, op, reverse ? right : left, reverse ? left : right, node);
				if (ref) ref.set(value);
				if (token === ts.SyntaxKind.ExclamationEqualsEqualsToken) { const inverse = fn.register(node); fn.emit(OP.NOT, inverse, value); value = inverse; }
				return value;
			}
			if ((leftKind || rightKind) && [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken, ts.SyntaxKind.AsteriskAsteriskToken, ts.SyntaxKind.AsteriskAsteriskEqualsToken].includes(token))
				fn.fail(node, 'This operator is unsupported for native primitives; use an explicit ordinary Number conversion');
		}
		if (!kind) return;
		const constant = this.constant(fn, node, kind); if (constant !== undefined) return constant;
		if (ts.isConditionalExpression(node)) {
			const condition = fn.condition(node.condition), result = fn.register(node), branch = fn.emit(OP.JUMP_FALSE, condition);
			fn.emit(OP.MOVE, result, fn.expression(node.whenTrue, kind)); const end = fn.emit(OP.JUMP); fn.patch(branch);
			fn.emit(OP.MOVE, result, fn.expression(node.whenFalse, kind)); fn.patch(end); return result;
		}
		if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
			if ([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) {
				const ref = this.reference(fn, node.operand), old = this.convert(fn, ref.get(), kind, node.operand);
				const one = fn.loadConstant(this.one(kind), node);
				const value = this.op(fn, kind, node.operator === ts.SyntaxKind.PlusPlusToken ? 1 : 2, old, one, node);
				ref.set(value); return ts.isPostfixUnaryExpression(node) ? old : value;
			}
			if (node.operator === ts.SyntaxKind.PlusToken) return fn.expression(node.operand, kind);
			if (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.TildeToken) {
				if (node.operator === ts.SyntaxKind.TildeToken && kind >= 9) fn.fail(node, 'Bitwise operations require an integer primitive');
				return this.op(fn, kind, node.operator === ts.SyntaxKind.MinusToken ? 6 : 15, fn.expression(node.operand, kind), 0, node);
			}
		}
		// Packed element reads already carry their verified primitive kind. Keep
		// the established binary-view null result for out-of-range direct reads.
		if (ts.isElementAccessExpression(node) && this.compiler.bufferLanguage?.kind(checker.getTypeAtLocation(node.expression)) === 12)
			return fn.expression(node, 0, true);
		return this.convert(fn, fn.expression(node, 0, true), kind, node);
	}
	boundary(fn, node, value) { return this.compiler.machine ? value : this.convert(fn, value, this.kind(node), node); }
	stateValue(call) {
		const initial = this.compiler.machine?.stateLiteral(call.arguments[0]);
		if (initial !== undefined) {
			if (typeof initial === 'number' && !Number.isFinite(initial))
				this.compiler.fail(call.arguments[0], 'An f64 state initializer must be finite');
			return initial;
		}
		const kind = call.typeArguments?.length === 1 ? this.typeKind(this.compiler.checker.getTypeFromTypeNode(call.typeArguments[0])) : 0;
		let value = unparen(call.arguments[0]);
		if (!kind) {
			if (call.typeArguments?.length || this.kind(value)) this.compiler.fail(call, 'Native numeric state requires an explicit state<u32>(literal) type argument (or another primitive type)');
			return this.compiler.literal(value);
		}
		if (ts.isCallExpression(value)) {
			const symbol = this.compiler.checker.getSymbolAtLocation(value.expression);
			if (this.trusted(symbol) && this.nameKind(symbol.name) === kind && value.arguments.length === 1) value = value.arguments[0];
		}
		const result = this.constantValue(value, kind);
		if (result === undefined) this.compiler.fail(value, 'Native numeric state requires a literal initializer');
		return result;
	}
}
