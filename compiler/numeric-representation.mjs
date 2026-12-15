// SilicTS binary64 representation checks. Project license not selected.
import path from 'node:path';
import ts from 'typescript';

// A literal (including a numeric enum member) is a Number value, but cannot
// replace a writable, unconstrained Number slot. Preserve that distinction.
const binary64 = Object.freeze({ exact: true, like: true });
const literal = Object.freeze({ exact: false, like: true });
const other = Object.freeze({ exact: false, like: false });
export function numericRepresentation(type) {
	if (type.flags === ts.TypeFlags.Number) return binary64;
	return type.flags & ts.TypeFlags.NumberLike ? literal : other;
}

// Some fast paths deliberately require a direct annotation, not a structural
// type or a user alias. Only the projected SDK declaration qualifies as f64.
export function isNumberAnnotation(compiler, node) {
	if (node?.kind === ts.SyntaxKind.NumberKeyword) return true;
	if (!node || compiler.numerics !== 'machine' || !ts.isTypeReferenceNode(node)) return false;
	const symbol = compiler.checker.getSymbolAtLocation(node.typeName);
	return !!symbol && symbol === compiler.builtins.type('f64');
}

// N1 development switch only. Project the declaration before binding so the
// type checker, generic instantiations and lowering all see one binary64 type.
// Keep the original text for diagnostics and trusted-source verification.
export function installMachineDeclarations(host, sdk) {
	const primitives = path.resolve(sdk, 'primitives.d.ts');
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (...args) => {
		const source = getSourceFile(...args);
		if (!source || path.resolve(source.fileName) !== primitives) return source;
		const alias = source.statements.find(node => ts.isTypeAliasDeclaration(node) && node.name.text === 'f64');
		if (!alias || !ts.isIntersectionTypeNode(alias.type) || alias.type.types[0].kind !== ts.SyntaxKind.NumberKeyword)
			throw new Error('Expected the trusted f64 primitive declaration');
		alias.type = alias.type.types[0];
		alias.type.parent = alias;
		return source;
	};
}
