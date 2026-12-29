// SilicTS relations between the classes of a program. Project license not selected.
import ts from 'typescript';
import { Joins, Lookalikes } from './joined-classes.mjs';
import { compiledNode } from './reachability.mjs';

const K = ts.SyntaxKind;
const isWrapper = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node);
const leaves = node => ts.isBlock(node) ? !!node.statements.length && leaves(node.statements.at(-1)) :
	ts.isReturnStatement(node) || ts.isThrowStatement(node) || ts.isBreakOrContinueStatement(node);

/**
 * The class that an expression always names: the class itself, a constant with
 * it, or a member of a module. A parameter, a variable, a choice, the result of
 * a call and the field of a record can name another class. An assertion or a
 * written type proves nothing, so only the value counts.
 */
export function namedClass(compiler, expression, seen = new Set()) {
	while (expression && isWrapper(expression)) expression = expression.expression;
	if (!expression) return;
	if (ts.isClassExpression(expression)) return expression;
	if (!ts.isIdentifier(expression) && !(ts.isPropertyAccessExpression(expression) && !expression.questionDotToken)) return;
	const symbol = compiler.resolveSymbol(expression), declaration = symbol?.declarations?.length === 1 ? symbol.valueDeclaration : undefined;
	if (!declaration || seen.has(declaration)) return;
	if (ts.isClassLike(declaration)) return declaration;
	seen.add(declaration);
	return ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && ts.isVariableDeclarationList(declaration.parent) &&
		declaration.parent.flags & ts.NodeFlags.Const ? namedClass(compiler, declaration.initializer, seen) : undefined;
}

/** Tells which classes extend another one, and which receivers are an instance of a class for sure. */
export class ClassFamilies extends Lookalikes {
	/** The classes that extend each class directly, or undefined if any class can stand behind the base of one. */
	derived = new Map();

	constructor(compiler, records) {
		// The source check knows which tests and calls change the type of a value.
		super(compiler.graph.files, files => compiler.sourceFacts.narrowing ? new Joins(compiler.sourceFacts.narrowing.through(compiler.checker), files, node => compiledNode(compiler, node)) : { isOpen: true });
		this.compiler = compiler;
		for (const { node, base } of records.values()) {
			if (!base || ts.isIdentifier(base) && compiler.builtins.isGlobal(base, base.text)) continue;
			const parent = namedClass(compiler, base);
			if (!parent) { this.derived = undefined; return; }
			// A constant can have a wider type than its class. A place with the shown base then takes this class as well.
			const shown = compiler.checker.getBaseTypes(compiler.checker.getDeclaredTypeOfSymbol(compiler.checker.getTypeAtLocation(node).getSymbol()))
				.map(type => type.getSymbol()?.valueDeclaration);
			for (const item of new Set([parent, ...shown.filter(item => item && ts.isClassLike(item))])) {
				if (!this.derived.has(item)) this.derived.set(item, []);
				this.derived.get(item).push(node);
			}
		}
	}

	/**
	 * Whether the value is an instance of the class `shown`, whatever TypeScript
	 * joined before: `this` in a method of the class, or a name that nothing
	 * assigns again behind a test such as `pet instanceof Cat`.
	 */
	isProven(value, shown) {
		while (isWrapper(value)) value = value.expression;
		if (value.kind === K.ThisKeyword) {
			const holder = ts.findAncestor(value, node => ts.isFunctionLike(node) && !ts.isArrowFunction(node) || ts.isClassLike(node));
			return (holder === shown || holder?.parent === shown) && !this.lends();
		}
		if (!ts.isIdentifier(value) || !this.compiler.controlFlowLanguage.boundOnce(value)) return false;
		const symbol = this.compiler.resolveSymbol(value);
		// Whether the value has the class if the test gives this answer.
		const proves = (test, answer) => {
			while (isWrapper(test)) test = test.expression;
			if (ts.isPrefixUnaryExpression(test)) return test.operator === K.ExclamationToken && proves(test.operand, !answer);
			if (!ts.isBinaryExpression(test)) return false;
			if (test.operatorToken.kind === (answer ? K.AmpersandAmpersandToken : K.BarBarToken)) return proves(test.left, answer) || proves(test.right, answer);
			return answer && test.operatorToken.kind === K.InstanceOfKeyword && ts.isIdentifier(test.left) &&
				this.compiler.resolveSymbol(test.left) === symbol && namedClass(this.compiler, test.right) === shown;
		};
		for (let node = value; node.parent; node = node.parent) {
			const { parent } = node, operator = ts.isBinaryExpression(parent) && parent.right === node ? parent.operatorToken.kind : undefined;
			if (ts.isIfStatement(parent) && parent.expression !== node && proves(parent.expression, parent.thenStatement === node) ||
				ts.isConditionalExpression(parent) && parent.condition !== node && proves(parent.condition, parent.whenTrue === node) ||
				operator === K.AmpersandAmpersandToken && proves(parent.left, true) || operator === K.BarBarToken && proves(parent.left, false)) return true;
			// The code behind `if (!(pet instanceof Cat)) return;`. A declared function can run before it.
			if ((ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isCaseOrDefaultClause(parent)) && !ts.isFunctionDeclaration(node) &&
				parent.statements.slice(0, Math.max(0, parent.statements.indexOf(node)))
					.some(item => ts.isIfStatement(item) && leaves(item.thenStatement) && proves(item.expression, false))) return true;
		}
		return false;
	}
}
