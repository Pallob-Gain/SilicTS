// uVM static module analysis. A project license has not yet been selected.
import path from 'node:path';
import ts from 'typescript';

const sdkExports = new Map([
	['@uvm/core', new Set(['state', 'log'])],
	['@uvm/ui', new Set(['View', 'Text', 'Button', 'Image', 'Progress', 'state', 'render'])],
	['@uvm/target', new Set(['target'])],
	['@uvm/buffer', new Set(['Buffer'])],
]);

// Keep intrinsic API identities stable when either public import scope is used.
export function canonicalSdkModule(name) {
	const candidate = name.replace(/^@silicts\//, '@uvm/');
	return sdkExports.has(candidate) ? candidate : name;
}

export class SourceGraph {
	apiSymbols = new Map();
	assetImports = new Map();
	functions = new Set();
	namespaces = new Set();
	constants = new Map();
	files = [];
	visited = new Set();
	visiting = new Set();
	constructor(checker, fail, { sourceModules = new Set(), nativeSources = new Set() } = {}) {
		this.checker = checker; this.fail = fail;
		this.sourceModules = sourceModules; this.nativeSources = nativeSources;
	}
	visit(source, entry = false) {
		if (this.visiting.has(source)) this.fail(source, 'Circular entry/component imports are unsupported');
		if (this.visited.has(source)) return;
		this.visiting.add(source);
		for (const statement of source.statements) {
			if (ts.isImportDeclaration(statement)) this.import(statement);
			else if (ts.isFunctionDeclaration(statement)) {
				if (!statement.name || !statement.body || statement.typeParameters?.length ||
					statement.asteriskToken || statement.modifiers?.some(modifier => ![ts.SyntaxKind.ExportKeyword, ts.SyntaxKind.AsyncKeyword].includes(modifier.kind)))
					this.fail(statement, 'Source functions must be named functions with a body and without generic parameters');
				if (statement.parameters.length > 32) this.fail(statement, 'Source functions support at most 32 parameters');
				for (const parameter of statement.parameters) {
					if (!ts.isIdentifier(parameter.name) || parameter.dotDotDotToken || parameter.initializer || parameter.questionToken || parameter.modifiers?.length)
						this.fail(parameter, 'Function parameters must be simple required names without defaults, rest or destructuring');
				}
				this.functions.add(statement);
			} else if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
				// Types never execute and do not grant runtime capabilities.
			} else if (ts.isExportDeclaration(statement)) {
				this.reexport(statement);
			} else if (ts.isVariableStatement(statement)) {
				if (!entry && (!(statement.declarationList.flags & ts.NodeFlags.Const) ||
					statement.modifiers?.some(modifier => modifier.kind !== ts.SyntaxKind.ExportKeyword)))
					this.fail(statement, 'Imported modules support only const configuration and component declarations');
				for (const declaration of statement.declarationList.declarations) {
					if (!ts.isIdentifier(declaration.name) || !declaration.initializer)
						this.fail(declaration, 'Declarations require a simple name and initializer');
					if (statement.declarationList.flags & ts.NodeFlags.Const)
						this.constants.set(this.checker.getSymbolAtLocation(declaration.name), declaration);
					if (this.isFunctionNamespace(declaration.initializer)) this.namespaces.add(declaration);
				}
			} else if (!entry) this.fail(statement, 'Imported modules cannot execute top-level statements or side effects');
		}
		this.visiting.delete(source); this.visited.add(source); this.files.push(source);
	}
	import(statement) {
		const clause = statement.importClause;
		if (clause?.isTypeOnly || (clause?.namedBindings && ts.isNamedImports(clause.namedBindings) &&
			clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(item => item.isTypeOnly))) return;
		if (ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.endsWith('.png')) {
			const module = statement.moduleSpecifier.text;
			if ((!module.startsWith('./') && !module.startsWith('../')) || !clause?.name || clause.isTypeOnly || clause.namedBindings || statement.attributes)
				this.fail(statement, 'PNG assets require a relative default import, such as import logo from "./logo.png"');
			// Keep the local binding: wildcard ambient modules share one aliased
			// default-export symbol across otherwise distinct PNG imports.
			this.assetImports.set(this.checker.getSymbolAtLocation(clause.name), {
				file: path.resolve(path.dirname(statement.getSourceFile().fileName), module), node: statement,
			});
			return;
		}
		if (!ts.isStringLiteral(statement.moduleSpecifier) || !clause || clause.name ||
			!clause.namedBindings || !ts.isNamedImports(clause.namedBindings) || statement.attributes)
			this.fail(statement, 'Only static named imports from supported SDK or local source modules are supported');
		const module = canonicalSdkModule(statement.moduleSpecifier.text);
		const exports = this.sourceModules.has(module) ? undefined : sdkExports.get(module);
		if (exports) {
			for (const item of clause.namedBindings.elements) {
				const name = (item.propertyName ?? item.name).text;
				if (item.isTypeOnly) continue;
				if (clause.isTypeOnly || item.isTypeOnly || !exports.has(name)) this.fail(item, `Unsupported ${module} import ${name}`);
				this.apiSymbols.set(this.checker.getSymbolAtLocation(item.name), { module, name });
			}
			return;
		}
		if (!module.startsWith('./') && !module.startsWith('../') && !this.sourceModules.has(module)) this.fail(statement, `Unsupported module ${module}`);
		const symbol = this.checker.getSymbolAtLocation(statement.moduleSpecifier);
		const source = symbol?.declarations?.find(ts.isSourceFile);
		if (source && this.nativeSources.has(path.resolve(source.fileName))) return;
		if (!source || source.isDeclarationFile || !['.ts', '.tsx'].includes(path.extname(source.fileName).toLowerCase()))
			this.fail(statement, 'Local runtime imports must resolve to TypeScript source files');
		for (const item of clause.namedBindings.elements) {
			if (item.isTypeOnly) continue;
			const target = this.checker.getAliasedSymbol(this.checker.getSymbolAtLocation(item.name));
			if (!target?.declarations?.some(declaration => ts.isFunctionDeclaration(declaration) || ts.isVariableDeclaration(declaration)))
				this.fail(item, 'Local imports must name a source function or static configuration constant');
		}
		this.visit(source);
	}
	reexport(statement) {
		if (statement.isTypeOnly || (statement.exportClause && ts.isNamedExports(statement.exportClause) &&
			statement.exportClause.elements.length > 0 && statement.exportClause.elements.every(item => item.isTypeOnly))) return;
		if (!statement.exportClause || !ts.isNamedExports(statement.exportClause) || statement.attributes)
			this.fail(statement, 'Only named source re-exports are supported');
		if (!statement.moduleSpecifier) return;
		if (!ts.isStringLiteral(statement.moduleSpecifier)) this.fail(statement, 'Re-exports require a static module name');
		const module = statement.moduleSpecifier.text;
		if (!module.startsWith('./') && !module.startsWith('../') && !this.sourceModules.has(module))
			this.fail(statement, 'Re-exports must resolve to source modules');
		const symbol = this.checker.getSymbolAtLocation(statement.moduleSpecifier);
		const source = symbol?.declarations?.find(ts.isSourceFile);
		if (source && this.nativeSources.has(path.resolve(source.fileName))) return;
		if (!source || source.isDeclarationFile) this.fail(statement, 'Re-exports must resolve to TypeScript source');
		this.visit(source);
	}
	isFunctionNamespace(node) {
		return ts.isObjectLiteralExpression(node) && node.properties.length > 0 && node.properties.every(property => {
			if (!property.name || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))) return false;
			const symbol = ts.isShorthandPropertyAssignment(property)
				? this.checker.getShorthandAssignmentValueSymbol(property)
				: ts.isPropertyAssignment(property) && ts.isIdentifier(property.initializer)
					? this.checker.getSymbolAtLocation(property.initializer) : undefined;
			return this.resolve(symbol)?.declarations?.some(ts.isFunctionDeclaration);
		});
	}
	functionDeclaration(node) {
		if (!ts.isIdentifier(node) && !this.isNamespaceMember(node)) return;
		let symbol = this.resolve(this.checker.getSymbolAtLocation(node));
		const property = symbol?.valueDeclaration;
		if (property && ts.isShorthandPropertyAssignment(property))
			symbol = this.resolve(this.checker.getShorthandAssignmentValueSymbol(property));
		else if (property && ts.isPropertyAssignment(property) && ts.isIdentifier(property.initializer))
			symbol = this.resolve(this.checker.getSymbolAtLocation(property.initializer));
		return symbol?.declarations?.find(ts.isFunctionDeclaration);
	}
	isNamespaceMember(node) {
		if (!ts.isPropertyAccessExpression(node) || node.questionDotToken || !ts.isIdentifier(node.expression)) return false;
		const declaration = this.resolve(this.checker.getSymbolAtLocation(node.expression))?.valueDeclaration;
		return this.namespaces.has(declaration);
	}
	resolve(symbol) { return symbol?.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol; }
}
