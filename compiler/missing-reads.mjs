// SilicTS reads that can miss although their type has no undefined. Project license not selected.
import ts from 'typescript';
import { chainStep, isAccess, optionalRead } from './optional-types.mjs';

const k = ts.SyntaxKind;
const equality = new Set([k.EqualsEqualsEqualsToken, k.ExclamationEqualsEqualsToken, k.EqualsEqualsToken, k.ExclamationEqualsToken]);
const assignments = new Set([k.EqualsToken, k.QuestionQuestionEqualsToken, k.BarBarEqualsToken, k.AmpersandAmpersandEqualsToken]);

// A declared property is present or has undefined in its type. An index is
// only as good as its value.
function declaredMember(checker, node) {
	if (ts.isPropertyAccessExpression(node)) {
		const declarations = checker.getSymbolAtLocation(node.name)?.declarations;
		return !!declarations && !declarations.some(ts.isIndexSignatureDeclaration);
	}
	const owner = checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
	const key = checker.getTypeAtLocation(node.argumentExpression);
	return (key.isUnion() ? key.types : [key]).every(item => item.flags & ts.TypeFlags.ESSymbolLike ||
		(item.isStringLiteral() || item.isNumberLiteral()) && checker.getPropertyOfType(owner, String(item.value)));
}

// An assertion covers every earlier step.
function mayMiss(checker, node) {
	for (let step = node; step && !ts.isNonNullExpression(step); step = chainStep(step.expression))
		if (isAccess(step) && optionalRead(step) && !declaredMember(checker, step)) return true;
	return false;
}

const continues = node => ts.isOptionalChain(node.parent) && node.parent.expression === node;

/** xs?.[i] has the plain element type when xs itself is never absent, and
 * TypeScript narrows an annotated variable to that type. Follow each such
 * value to its uses. A test, a discarded value and a conversion to text accept
 * undefined, and so does a destination whose type has it.
 * - values: nodes that may be undefined. The compiler adds it to their type.
 * - checked: later reads of a variable that need the element. They trap.
 * - leaks: chains that would put undefined into a slot of another type. */
export function findMissingReads(program, checker, logs) {
	const values = new Set(), checked = new Set(), leaks = new Set(), variables = new Set(), queue = [];
	const absent = checker.getUndefinedType();
	const admits = type => !!type && checker.isTypeAssignableTo(absent, type);
	const hides = node => !admits(checker.getTypeAtLocation(node));
	const script = node => !!(node.flags & ts.NodeFlags.JavaScriptFile);

	function read(node) {
		const { parent } = node;
		if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return checker.getShorthandAssignmentValueSymbol(parent);
		return checker.getSymbolAtLocation(node);
	}
	// TypeScript keeps the narrowed type only within the declaring file.
	function hold(name) {
		const symbol = checker.getSymbolAtLocation(name);
		if (!symbol || variables.has(symbol)) return;
		variables.add(symbol);
		const visit = node => {
			if (ts.isIdentifier(node) && node.text === name.text && (ts.isExpressionNode(node) || ts.isShorthandPropertyAssignment(node.parent)) &&
				!(ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === k.EqualsToken && node.parent.left === node) &&
				read(node) === symbol && hides(node)) queue.push(node);
			ts.forEachChild(node, visit);
		};
		visit(name.getSourceFile());
	}
	// The contextual type of a rest argument always has undefined.
	function parameter(call, argument) {
		const index = call.arguments?.indexOf(argument) ?? -1, signature = checker.getResolvedSignature(call);
		if (index >= 0 && signature && !call.arguments.slice(0, index).some(ts.isSpreadElement)) return checker.getParameterType(signature, index);
	}
	// Return whether every use accepts undefined, and the nodes it passes.
	function follow(node, passed) {
		for (let use = node;;) {
			passed.push(use);
			const { parent } = use;
			if (ts.isParenthesizedExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isAwaitExpression(parent) ||
				ts.isConditionalExpression(parent) && parent.condition !== use) {
				use = parent;
				continue;
			}
			if ((isAccess(parent) || ts.isCallExpression(parent)) && parent.expression === use) {
				if (!parent.questionDotToken) return false;
				use = parent;
				while (continues(use)) use = use.parent;
				continue;
			}
			if (ts.isNonNullExpression(parent) || ts.isExpressionStatement(parent) || ts.isTypeOfExpression(parent) || ts.isVoidExpression(parent) ||
				ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent) || ts.isForStatement(parent) ||
				ts.isConditionalExpression(parent) || ts.isSwitchStatement(parent) || ts.isCaseClause(parent) || ts.isTemplateSpan(parent) ||
				ts.isPrefixUnaryExpression(parent) && parent.operator === k.ExclamationToken) return true;
			if (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) return admits(checker.getTypeAtLocation(parent));
			if (ts.isBinaryExpression(parent)) {
				const op = parent.operatorToken.kind, left = parent.left === use;
				if (equality.has(op) || left && [k.QuestionQuestionToken, k.BarBarToken, k.CommaToken, k.InstanceOfKeyword].includes(op)) return true;
				if ([k.PlusToken, k.PlusEqualsToken].includes(op)) return !!(checker.getTypeAtLocation(parent).flags & ts.TypeFlags.StringLike);
				if (!left && assignments.has(op)) {
					if (!admits(checker.getContextualType(use))) return false;
					if (ts.isIdentifier(parent.left)) hold(parent.left);
				} else if (![k.QuestionQuestionToken, k.BarBarToken, k.AmpersandAmpersandToken, k.CommaToken].includes(op)) return false;
				// The result can be the same missing value.
				use = parent;
				continue;
			}
			if (ts.isVariableDeclaration(parent) || ts.isParameter(parent)) {
				if (!ts.isIdentifier(parent.name)) return false;
				// A JavaScript library cannot annotate its own locals.
				const type = checker.getContextualType(use);
				if (type ? !admits(type) : !script(parent)) return false;
				hold(parent.name);
				return true;
			}
			if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return logs(parent) || admits(parameter(parent, use));
			return (ts.isReturnStatement(parent) || ts.isArrowFunction(parent) ||
				ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) ||
				ts.isArrayLiteralExpression(parent) || ts.isJsxExpression(parent) || ts.isYieldExpression(parent) && !parent.asteriskToken) &&
				admits(checker.getContextualType(use));
		}
	}
	const chains = node => {
		if (ts.isOptionalChain(node) && !continues(node) && mayMiss(checker, node) && hides(node)) queue.push(node);
		ts.forEachChild(node, chains);
	};
	for (const file of program.getSourceFiles())
		if (!file.isDeclarationFile && file.text.includes('?.')) chains(file);
	while (queue.length) {
		const node = queue.pop(), passed = [];
		if (follow(node, passed)) for (const item of passed) values.add(item);
		else if (ts.isIdentifier(node)) checked.add(node);
		else for (const item of passed) leaks.add(item);
	}
	return { values, checked, leaks };
}
