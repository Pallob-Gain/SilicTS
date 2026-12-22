// SilicTS source facts about optional chains. Project license not selected.
import ts from 'typescript';

export const isAccess = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

/** The type a node has for its user. TypeScript rejects a nullable receiver
 * without `?.`, so every step of an optional chain sees a present receiver.
 * The receiver itself can still be null or undefined when it is evaluated. */
export function presentType(checker, node) {
	const type = checker.getTypeAtLocation(node);
	return isChainReceiver(node) ? checker.getNonNullableType(type) : type;
}

export function isChainReceiver(node) {
	while (node.parent && ts.isParenthesizedExpression(node.parent)) node = node.parent;
	return !!node.parent && ts.isOptionalChain(node.parent) && node.parent.expression === node;
}

/** (obj?.run)!() and (obj?.run)?.() still call run on obj. TypeScript ends the
 * first chain there, so continue it. Return undefined for the chain's root. */
export function chainStep(node) {
	if (ts.isOptionalChain(node)) return node;
	if (ts.isParenthesizedExpression(node)) return chainStep(node.expression);
	return ts.isNonNullExpression(node) && chainStep(node.expression) ? node : undefined;
}

/** An index or index-signature read written with `?.` may miss. It stays
 * undefined unless the next step needs the element. Then it is checked. */
export function optionalRead(node) {
	if (!node.questionDotToken) return false;
	const { parent } = node;
	return !((isAccess(parent) || ts.isCallExpression(parent)) && parent.expression === node) || !!parent.questionDotToken;
}
