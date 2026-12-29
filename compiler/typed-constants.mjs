// SilicTS constants with a written type. Project license not selected.
import ts from 'typescript';
import { compare, convert, convertConstant, holds, isFloat, literal, machineType, typedOperation } from './numeric-rules.mjs';
import { moduleReference } from './module-literals.mjs';

const arithmetic = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>']);
const comparisons = new Set(['===', '!==', '==', '!=', '<', '>', '<=', '>=']);
const prefixes = new Set(['+', '-', '~']);
const roundings = new Set(['floor', 'ceil', 'trunc', 'round', 'abs']);
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
// These conversions belong to the operation around the value.
const outside = new Set(['search', 'copy', 'clamp', 'checked', 'wrap', 'trunc', 'saturate', 'tryFrom', 'parse']);

/**
 * The numbers of `const P: u8 = 200` and of the expressions that only read such
 * constants. A source constant keeps an exact value of any size until it gets a
 * type (`report.constant`). A number here has been rounded or wrapped at each
 * step, as the program would do it at run time. The recorded kinds and
 * conversions decide each step, never the written type alone. The result is
 * undefined wherever the program could stop or needs its own math functions.
 * A layout also reads the size of the display, a prop or a record. `given`
 * returns the number or boolean of such a read.
 */
export class TypedConstants {
	#numbers = new Map();
	#declarations = new Map();
	#given;
	constructor(compiler, given = () => undefined) {
		this.compiler = compiler;
		this.#given = given;
	}
	get #machine() { return this.compiler.machine; }
	#same(a, b) { return machineType(a, this.#machine.pointer) === machineType(b, this.#machine.pointer); }

	/** The value of an expression before the conversion of its place, as `{ kind, value }`. */
	number(node) {
		const cached = this.#numbers.get(node);
		if (cached !== undefined) return cached ?? undefined;
		// A constant that needs itself has no value.
		this.#numbers.set(node, null);
		const { report } = this.#machine, kind = report.kinds.get(node);
		if (!kind || node.flags & ts.NodeFlags.JavaScriptFile || report.either.has(node)) return;
		const found = this.#try(() => this.#read(node, kind));
		if (!found || !this.#same(found.kind, kind)) return;
		const known = { kind, value: found.value };
		this.#numbers.set(node, known);
		return known;
	}
	/** The value that the place of an expression gets. */
	converted(node) {
		const known = this.number(node), boundary = this.#machine.report.conversions.get(node);
		if (!known || !boundary || boundary.writeBack || outside.has(boundary.mode) || this.#same(known.kind, boundary.to) ||
			boundary.mode === 'common' && ts.isCallExpression(node.parent)) return known;
		if (boundary.key) return;
		const mode = !isFloat(known.kind) || isFloat(boundary.to) ? undefined : boundary.modular ? 'wrap' : boundary.exact ? 'checked' : undefined;
		return this.#try(() => convert(known, boundary.to, this.#machine.pointer, mode));
	}
	/** The value of a number in the form of a source constant. Its conversion to the type of the expression changes nothing. */
	constant(node) {
		const known = this.number(node);
		return known && (isFloat(known.kind) ? { family: 'floating', value: known.value } : literal(String(known.value)));
	}
	/** The number that a `const` always holds. */
	declaration(node) {
		const cached = this.#declarations.get(node);
		if (cached !== undefined) return cached ?? undefined;
		this.#declarations.set(node, null);
		if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer || node.flags & ts.NodeFlags.JavaScriptFile ||
			!ts.isVariableDeclarationList(node.parent) || !(node.parent.flags & ts.NodeFlags.Const) || node.parent.flags & ts.NodeFlags.Using ||
			this.compiler.resolveSymbol(node.name)?.declarations?.length !== 1) return;
		return this.#hold(node, node.name, node.initializer);
	}
	/** The number of an enum member with an initializer that only reads constants. */
	member(node) {
		const cached = this.#declarations.get(node);
		if (cached !== undefined) return cached ?? undefined;
		this.#declarations.set(node, null);
		const { report, pointer } = this.#machine, kind = report.kinds.get(node), constant = kind && this.#try(() => report.constant(node));
		if (constant) {
			const known = convertConstant(constant, kind, pointer);
			this.#declarations.set(node, known);
			return known;
		}
		return node.initializer && this.#hold(node, node, node.initializer);
	}
	#hold(declaration, name, initializer) {
		const kind = this.#machine.report.kinds.get(name), known = kind && this.converted(initializer);
		if (!known || !this.#same(known.kind, kind)) return;
		const held = { kind, value: known.value };
		this.#declarations.set(declaration, held);
		return held;
	}
	// A failed conversion or a division by zero has to stop the program where
	// it runs.
	#try(evaluate) {
		try { return evaluate(); } catch (error) {
			if (error instanceof RangeError) return;
			throw error;
		}
	}
	#read(node, kind) {
		const { report, pointer } = this.#machine, constant = report.constant(node);
		if (constant) return convertConstant(constant, kind, pointer);
		if (isWrapper(node)) return this.converted(node.expression);
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			// A name can show the null or text of its declaration.
			const { checker } = this.compiler;
			if (!checker.isTypeAssignableTo(checker.getTypeAtLocation(node), checker.getNumberType())) return;
			const member = this.compiler.enumLanguage?.directMember(node);
			if (member) return this.member(member);
			const field = this.compiler.statics?.member(node);
			if (field) return this.converted(field.initializer);
			const declaration = moduleReference(this.compiler, node)?.valueDeclaration;
			return declaration && this.declaration(declaration) || this.#outer(node, kind);
		}
		if (ts.isConditionalExpression(node)) {
			const choice = this.choice(node);
			return choice && this.converted(choice);
		}
		const operation = report.operations.get(node);
		if (operation) return this.#operation(node, operation);
		const mode = ts.isCallExpression(node) && node.arguments.length === 1 && report.casts.get(node);
		if (!mode) return this.#outer(node, kind);
		if (mode === 'parse' || mode === 'tryFrom') return;
		const [argument] = node.arguments, exact = report.constant(argument);
		return exact ? isFloat(kind) ? convertConstant(exact, kind, pointer) : convert(exact, kind, pointer, mode) :
			this.#convertKnown(this.converted(argument), kind, mode);
	}
	#outer(node, kind) {
		const value = this.#given(node), { pointer } = this.#machine;
		if (typeof value !== 'number') return;
		if (isFloat(kind)) return convert({ kind: 'f64', value }, kind, pointer);
		return Number.isSafeInteger(value) && holds(kind, { value }, pointer) ? { kind, value: BigInt(value) } : undefined;
	}
	#convertKnown(known, kind, mode) {
		return known && convert(known, kind, this.#machine.pointer, mode);
	}
	// The operand of a calculation in the type that the operation expects.
	#operand(node, kind) {
		const { report, pointer } = this.#machine, constant = report.constant(node);
		if (constant) return convertConstant(constant, kind, pointer);
		const known = this.converted(node);
		return known && this.#same(known.kind, kind) ? known : undefined;
	}
	#operation(node, { op, left, right }) {
		const { pointer } = this.#machine;
		if (ts.isBinaryExpression(node) && ts.tokenToString(node.operatorToken.kind) === op && arithmetic.has(op)) {
			const a = this.#operand(node.left, left);
			const b = a && (op.length > 1 ? this.converted(node.right) : this.#operand(node.right, right));
			return b && typedOperation(op, a, b, pointer);
		}
		const isPrefix = ts.isPrefixUnaryExpression(node) && prefixes.has(op);
		if (!isPrefix && !(ts.isCallExpression(node) && node.arguments.length === 1 && roundings.has(op))) return;
		const a = this.#operand(isPrefix ? node.operand : node.arguments[0], left);
		return a && typedOperation(op, a, undefined, pointer);
	}
	/** The part of `a ? b : c` that always runs, if a constant decides it. */
	choice(node) {
		const isTrue = this.truth(node.condition);
		return isTrue === undefined ? undefined : isTrue ? node.whenTrue : node.whenFalse;
	}
	/** The result of a condition that only reads constants. */
	truth(node) {
		while (ts.isParenthesizedExpression(node)) node = node.expression;
		if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
		if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
		if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
			const isTrue = this.truth(node.operand);
			return isTrue === undefined ? undefined : !isTrue;
		}
		const { statics } = this.compiler, origin = statics?.origin(node);
		if (origin) return this.truth(origin);
		if (ts.isBinaryExpression(node)) {
			const type = node.operatorToken.kind;
			if (type === ts.SyntaxKind.AmpersandAmpersandToken || type === ts.SyntaxKind.BarBarToken) {
				const left = this.truth(node.left);
				return left === undefined || left === (type === ts.SyntaxKind.BarBarToken) ? left : this.truth(node.right);
			}
			if (statics && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(type) && !this.#machine.report.operations.has(node)) {
				const left = statics.text(node.left), right = left === undefined ? undefined : statics.text(node.right);
				return right === undefined ? undefined : (left === right) === (type === ts.SyntaxKind.EqualsEqualsEqualsToken);
			}
		}
		const operation = this.#machine.report.operations.get(node);
		if (!operation) {
			const value = this.#given(node);
			return typeof value === 'boolean' ? value : undefined;
		}
		if (!comparisons.has(operation.op) || !ts.isBinaryExpression(node) || node.flags & ts.NodeFlags.JavaScriptFile) return;
		return this.#try(() => {
			const a = this.#operand(node.left, operation.left), b = a && this.#operand(node.right, operation.right);
			return b && compare(operation.op, a.value, b.value);
		});
	}
}
