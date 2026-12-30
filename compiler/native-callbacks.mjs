// SilicTS synchronous native callback contracts. Project license not selected.
import ts from 'typescript';

// The imported declaration's identity survives a renamed import and a
// namespace access. The manifest decides the ABI, never a type assertion.
export function nativeCallbackContracts(program, bindings) {
	let contracts;
	for (const binding of bindings ?? []) {
		if (!binding.callback) continue;
		const file = program.getSourceFile(binding.source);
		if (!file) continue;
		for (const declaration of file.statements) {
			if (!ts.isFunctionDeclaration(declaration) || declaration.name?.text !== binding.export) continue;
			(contracts ??= new Map()).set(declaration, binding);
		}
	}
	return contracts;
}

// A TS void signature can erase a Promise (and numeric conversions can
// insert adapters). Follow the immutable value to its actual implementation.
function implementation(node, types, report) {
	const seen = new Set();
	while (node) {
		if (report?.adapters.has(node)) return;
		node = ts.skipOuterExpressions(node);
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
		const symbol = types.symbol(node);
		if (symbol?.declarations?.length !== 1 || seen.has(symbol)) return;
		seen.add(symbol);
		const declaration = symbol.valueDeclaration;
		if (declaration && ts.isFunctionDeclaration(declaration)) return declaration;
		if (!declaration || !ts.isVariableDeclaration(declaration) || !(declaration.parent.flags & ts.NodeFlags.Const)) return;
		node = declaration.initializer;
	}
}

export function callbackMatches(node, result, { types, checker, options }) {
	const report = options.machineReport, fn = implementation(node, types, report);
	if (!fn?.body || fn.typeParameters?.length || fn.asteriskToken || fn.parameters.length !== 1 ||
		fn.modifiers?.some(item => item.kind === ts.SyntaxKind.AsyncKeyword)) return false;
	const [parameter] = fn.parameters;
	if (!ts.isIdentifier(parameter.name) || parameter.name.text === 'this' || parameter.questionToken || parameter.dotDotDotToken || parameter.initializer ||
		report?.bindings.get(parameter) !== 'i32') return false;
	const signature = checker.getSignatureFromDeclaration(fn), output = signature.getReturnType();
	if (result === 'void') return !!(output.flags & ts.TypeFlags.Void);
	if (fn.type) return types.nativeKind(output) === 'i32';
	if (!checker.isTypeAssignableTo(output, checker.getNumberType())) return false;
	const exact = value => report.kinds.get(value) === 'i32' && (report.conversions.get(value)?.to ?? 'i32') === 'i32';
	if (!ts.isBlock(fn.body)) return exact(fn.body);
	let returned = false;
	const mismatched = statement => {
		if (ts.isFunctionLike(statement)) return false;
		if (!ts.isReturnStatement(statement)) return ts.forEachChild(statement, mismatched);
		returned = true;
		return !statement.expression || !exact(statement.expression);
	};
	return !mismatched(fn.body) && returned;
}
