// SilicTS generic class inference for the numeric source checker. Project license not selected.
import ts from 'typescript';
import { commonType } from './numeric-rules.mjs';

// Only anonymous data literals can be re-created structurally. Never
// manufacture a replacement for a class, alias, method or index signature.
// Keys come from TS symbols, so quote rather than interpret them as code.
export function projectedArgument(type, widths, tools) {
	const { checker, pointer, annotated } = tools;
	let used = 0;
	function project(t, path) {
		if (!t || path.length > 32 || t.aliasSymbol && !annotated(t)) return;
		const numeric = annotated(t);
		if (numeric || t.flags & ts.TypeFlags.NumberLiteral) {
			const matches = widths.get(JSON.stringify(path));
			if (matches) used++;
			return matches ? commonType(matches, { pointer }) : numeric;
		}
		if (t.flags === ts.TypeFlags.String) return 'string';
		if (t.flags === ts.TypeFlags.Boolean) return 'boolean';
		if (checker.isArrayType(t)) {
			const item = project(checker.getTypeArguments(t)[0], [...path, '*']);
			if (item) return item + '[]';
		} else if (checker.isTupleType(t)) {
			if (t.target.elementFlags.some(flag => flag !== ts.ElementFlags.Required)) return;
			const items = checker.getTypeArguments(t).map((item, i) => project(item, [...path, i]));
			if (items.every(Boolean)) return (t.target.readonly ? 'readonly ' : '') + '[' + items.join(',') + ']';
		} else if (t.symbol?.flags & ts.SymbolFlags.ObjectLiteral && !t.getCallSignatures().length &&
			!t.getConstructSignatures().length && !checker.getIndexInfosOfType(t).length) {
			const properties = [];
			for (const field of t.getProperties()) {
				if (!(field.flags & ts.SymbolFlags.Property) || field.flags & ts.SymbolFlags.Optional ||
					field.name.startsWith('__@')) return;
				const value = project(checker.getTypeOfSymbol(field), [...path, field.name]);
				if (!value) return;
				properties.push(JSON.stringify(field.name) + ':' + value);
			}
			return '{' + properties.join(';') + '}';
		}
	}
	const result = project(type, []);
	if (used === widths.size) return result;
}

// Reuse TS's substitution of a resolved constructor through every alias,
// member, callback and return type. The separate checker owns its inference
// cache. Its type arguments are bound in a private module, outside any
// shadowing application scope. Nothing is written into the original checker.
function specialize(program, projections) {
	const options = program.getCompilerOptions();
	const host = ts.createCompilerHost(options);
	const path = program.getCurrentDirectory().replaceAll('\\', '/') + '/__silicts_numeric_projections.d.ts';
	if (program.getSourceFile(path)) return;
	const source = [...projections.values()].map(({ argumentsText }, i) =>
		'export type Site' + i + ' = [' + argumentsText + '];').join('\n');
	const types = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
	if (types.parseDiagnostics.length || types.statements.length !== projections.size) return;
	// Reuse the original in-memory module graph, including virtual modules.
	host.getSourceFile = file => file === path ? types : program.getSourceFile(file);
	host.fileExists = file => !!host.getSourceFile(file);
	host.resolveModuleNameLiterals = imports => imports.map(item => program.getResolvedModuleFromModuleSpecifier(item));
	const shadow = ts.createProgram([...program.getRootFileNames(), path], options, host);
	if (shadow.getSourceFile(path) !== types) return;
	const checker = shadow.getTypeChecker();
	const originals = new Map();
	try {
		// Scope the syntax projection strictly to signature resolution. The
		// caller sees the same syntax nodes, source locations and symbols.
		let i = 0;
		for (const node of projections.keys()) {
			originals.set(node, node.typeArguments);
			node.typeArguments = types.statements[i++].type.elements;
		}
		for (const [node, { declaration }] of projections) {
			if (checker.getResolvedSignature(node)?.declaration !== declaration) return;
		}
	} finally {
		for (const [node, original] of originals) node.typeArguments = original;
	}
	return checker;
}

export function withNumericConstructors(program, check) {
	const projections = new Map();
	let pending = new Map();
	const original = check(program.getTypeChecker(), pending);
	if (!pending.size) return original;
	let result = original;
	// Each round discovers a new site, e.g. new Box(previous.read()).
	// Never accept a circular assumption or a change of overload.
	while (pending.size) {
		for (const [node, projection] of pending) {
			if (projections.has(node)) return original;
			projections.set(node, projection);
		}
		const checker = specialize(program, projections);
		if (!checker) return original;
		pending = new Map();
		result = check(checker, pending);
	}
	return result;
}
