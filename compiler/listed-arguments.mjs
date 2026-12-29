// SilicTS arguments from a new list. Project license not selected.
import ts from 'typescript';

const F = ts.factory, K = ts.SyntaxKind;
const isConstant = node => ts.isAsExpression(node) && ts.isConstTypeReference(node.type);
// The values that "as const" changes. All others keep their type in a constant list, and TypeScript allows no assertion there.
const literals = new Set([K.StringLiteral, K.NoSubstitutionTemplateLiteral, K.TemplateExpression, K.NumericLiteral, K.BigIntLiteral, K.TrueKeyword, K.FalseKeyword, K.ArrayLiteralExpression, K.ObjectLiteralExpression]);
const isLiteral = node => literals.has(node.kind) || ts.isPrefixUnaryExpression(node) && node.operator === K.MinusToken && (ts.isNumericLiteral(node.operand) || ts.isBigIntLiteral(node.operand));

/** The values of [a, b] or [a, b] as const, or undefined for each other expression. */
function listedValues(node) {
	let type;
	for (; ts.isParenthesizedExpression(node) || isConstant(node); node = node.expression) {
		// The /** @type {[number, string]} */ ([5, 'x']) of a script names the types itself.
		if (ts.getJSDocType(node)) return;
		if (isConstant(node)) type = node.type;
	}
	// A call cannot spread each value that a list can, for example not a Set.
	if (!ts.isArrayLiteralExpression(node) || node.elements.some(item => ts.isOmittedExpression(item) || ts.isSpreadElement(item))) return;
	return node.elements.map(item => type && isLiteral(ts.skipParentheses(item)) ? constant(item, type) : item);
}
// 'x' as const, at the place of 'x'. Each assertion needs a type node of its own.
function constant(value, place) {
	const name = F.createIdentifier('const'), type = F.createTypeReferenceNode(name), node = F.createAsExpression(value, type);
	for (const [item, parent, range] of [[name, type, place.typeName], [type, node, place], [node, undefined, value]]) {
		item.flags &= ~ts.NodeFlags.Synthesized;
		item.parent = parent;
		ts.setTextRange(item, range);
	}
	value.parent = node;
	return node;
}

// f(...[a, b]) calls f(a, b).
function flatten(node) {
	ts.forEachChild(node, flatten);
	if (!ts.isCallExpression(node) && !ts.isNewExpression(node) || !node.arguments?.some(ts.isSpreadElement)) return;
	const values = node.arguments.flatMap(item => ts.isSpreadElement(item) && listedValues(item.expression) || [item]);
	if (values.length === node.arguments.length && values.every((item, i) => item === node.arguments[i])) return;
	for (const item of values) item.parent = node;
	node.arguments = ts.setTextRange(F.createNodeArray(values), node.arguments);
}

/** Every argument of a call has a place of its own, also in f(...[text, count]). The list exists only for the call, so the host
 * leaves it out of the syntax tree. */
export function installListedArguments(host) {
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (...args) => {
		const source = getSourceFile(...args);
		if (source && !source.isDeclarationFile && /\.\.\.\s*[[(/]/.test(source.text)) flatten(source);
		return source;
	};
	return host;
}
