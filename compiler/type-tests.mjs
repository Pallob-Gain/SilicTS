// SilicTS tests of a value by its type name. Project license not selected.
import ts from 'typescript';
import { REP } from './types.mjs';

/*
 * typeof v === 'string' needs no text, because the tag of v answers it. The
 * name can also stand in a variable that nothing changes, in const kind =
 * typeof v or in the labels of switch (typeof v). A name that can change
 * keeps the comparison of two texts.
 */

// Only names with an exact set of wire tags have a mask. All machine numbers
// report 'number'. Bit zero groups the other kinds.
const masks = new Map([
	['number', (1 << REP.NUMBER) | (0x8000 - (1 << REP.U8))],
	['boolean', 1 << REP.BOOL], ['string', 1 << REP.STRING], ['undefined', 1 << REP.UNDEFINED],
]);
const ALL = 0x7fff;

export class TypeTests {
	#changed = new WeakMap();
	#asking = new WeakMap();
	constructor(compiler, unwrap) { this.compiler = compiler; this.unwrap = node => unwrap(node, true); }

	// A typeof comparison as the value that it asks and the tags that answer
	// with true. Undefined means that the texts decide.
	comparison(node) {
		const k = ts.SyntaxKind, kind = node.operatorToken.kind;
		const equal = kind === k.EqualsEqualsEqualsToken || kind === k.EqualsEqualsToken;
		if (!equal && kind !== k.ExclamationEqualsEqualsToken && kind !== k.ExclamationEqualsToken) return;
		for (const [side, other] of [[node.left, node.right], [node.right, node.left]]) {
			const value = this.subject(side), mask = value && this.mask(other);
			if (mask) return { value, mask: equal ? mask : mask ^ ALL };
		}
	}
	mask(node) { return masks.get(this.#name(node)); }
	// The value of switch (typeof v) and the tags of its labels. A label
	// without a mask, such as 'object', compares the text.
	choice(node, cases) {
		const value = this.subject(node.expression);
		if (!value || !cases.every(item => this.#name(item.expression) !== undefined)) return;
		const labels = cases.map(item => this.mask(item.expression));
		return labels.some(Boolean) ? { value, labels } : undefined;
	}
	// The v of typeof v, also behind const kind = typeof v.
	subject(node) {
		node = this.unwrap(node);
		if (ts.isTypeOfExpression(node)) return node.expression;
		if (!ts.isIdentifier(node)) return;
		const source = this.#initializer(node, ts.isTypeOfExpression), value = source && this.unwrap(source.expression);
		// v must still hold what typeof has seen.
		if (!value || !ts.isIdentifier(value)) return;
		const decl = this.#declaration(value);
		return decl && (ts.isParameter(decl) || ts.isVariableDeclaration(decl)) && owner(decl) === owner(node) && !this.#isChanged(decl) ? source.expression : undefined;
	}
	// Whether every read of const kind = typeof v or t = 'string' is such a
	// test. Then the variable needs no code.
	isOnlyAsked(decl) {
		const source = decl.initializer && this.unwrap(decl.initializer), scope = owner(decl);
		if (!source || !ts.isIdentifier(decl.name) || !ts.isStringLiteralLike(source) && !ts.isTypeOfExpression(source) || !this.#asks(scope) || decl.parent.parent.modifiers?.length) return false;
		let asked = false;
		const { text } = decl.name, isRead = node => {
			if (!ts.isIdentifier(node) || node === decl.name || node.text !== text) return ts.forEachChild(node, isRead);
			if (ts.isShorthandPropertyAssignment(node.parent) || ts.isExportSpecifier(node.parent)) return true;
			if (this.#declaration(node) !== decl && this.compiler.resolveSymbol(node) !== this.compiler.resolveSymbol(decl.name)) return false;
			asked = true;
			while (this.unwrap(node.parent) !== node.parent) node = node.parent;
			const { parent } = node, choice = ts.isSwitchStatement(parent) ? parent : ts.isCaseClause(parent) ? parent.parent.parent : undefined;
			if (!choice) return !ts.isBinaryExpression(parent) || !this.comparison(parent);
			const cases = choice.caseBlock.clauses.filter(ts.isCaseClause), tests = this.choice(choice, cases);
			return !tests || parent !== choice && !tests.labels[cases.indexOf(parent)];
		};
		return !ts.forEachChild(scope, isRead) && asked;
	}
	#asks(scope) {
		if (!this.#asking.has(scope)) {
			const visit = node => ts.isTypeOfExpression(node) || ts.forEachChild(node, visit);
			this.#asking.set(scope, !!visit(scope));
		}
		return this.#asking.get(scope);
	}
	#name(node) {
		node = this.unwrap(node);
		if (ts.isStringLiteralLike(node)) return node.text;
		if (!ts.isIdentifier(node)) return;
		return this.#initializer(node, ts.isStringLiteralLike)?.text;
	}
	#declaration(node) {
		const symbol = this.compiler.resolveSymbol(node);
		return symbol?.declarations?.length === 1 ? symbol.valueDeclaration : undefined;
	}
	// What a variable of this function holds from its declaration to its end.
	// Another function can run before the variable has its value.
	#initializer(node, fits) {
		const decl = this.#declaration(node), text = decl && ts.isVariableDeclaration(decl) && decl.initializer && this.unwrap(decl.initializer);
		if (!text || !fits(text) || !ts.isIdentifier(decl.name) || !ts.isVariableDeclarationList(decl.parent) ||
			!(decl.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) return;
		// switch (x) { case 1: const t = 'string'; break; case 2: t } reads t without a value.
		if (ts.isCaseOrDefaultClause(decl.parent.parent.parent ?? decl)) return;
		const top = decl.parent.flags & ts.NodeFlags.Const && ts.isStringLiteralLike(text) && this.compiler.probeStatic?.(node);
		if (!top && (decl.getSourceFile() !== node.getSourceFile() || owner(decl) !== owner(node) || node.pos < decl.end)) return;
		return this.#isChanged(decl) ? undefined : text;
	}
	#isChanged(decl) {
		if (decl.parent.flags & ts.NodeFlags.Const && ts.isVariableDeclaration(decl)) return false;
		if (!ts.isIdentifier(decl.name)) return true;
		if (this.#changed.has(decl)) return this.#changed.get(decl);
		const { text } = decl.name, scope = owner(decl);
		const visit = node => ts.isIdentifier(node) && node.text === text && isStored(node) && this.#declaration(node) === decl || ts.forEachChild(node, visit);
		const changed = !!visit(scope);
		this.#changed.set(decl, changed);
		return changed;
	}
}
const owner = node => ts.findAncestor(node.parent, at => ts.isFunctionLike(at) || ts.isSourceFile(at) || ts.isClassStaticBlockDeclaration(at) || ts.isPropertyDeclaration(at));
// v = 1, v++, [v] = list, ({ v } = record) and for (v of list)
function isStored(node) {
	while (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isSatisfiesExpression(node.parent)) node = node.parent;
	return ts.isAssignmentTarget(node);
}
