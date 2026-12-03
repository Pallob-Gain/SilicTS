// uVM static module analysis. A project license has not yet been selected.
import path from 'node:path';
import ts from 'typescript';
import { WIDGET_DEFINITIONS } from '../sdk/widgets/bindings.mjs';

const sdkExports = new Map([
	['@uvm/widgets', new Set(Object.keys(WIDGET_DEFINITIONS))],
	['@uvm/core', new Set(['state', 'log'])],
	['@uvm/ui', new Set(['View', 'Text', 'Button', 'Image', 'Progress', 'Slider', 'state', 'render'])],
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
	fontImports = new Map();
	functions = new Set();
	classes = new Set();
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
				if (!statement.body && statement.name) continue; // Type-only overload signatures.
				if ((!statement.name&&!statement.modifiers?.some(item=>item.kind===ts.SyntaxKind.DefaultKeyword)) || !statement.body || statement.asteriskToken ||
					statement.modifiers?.some(modifier => ![ts.SyntaxKind.ExportKeyword, ts.SyntaxKind.DefaultKeyword, ts.SyntaxKind.AsyncKeyword].includes(modifier.kind)))
					this.fail(statement, 'Source functions must have a name and body; generators are unsupported');
				if (statement.parameters.length > 32) this.fail(statement, 'Source functions support at most 32 parameters');
				for (const parameter of statement.parameters) {
					if (parameter.modifiers?.length) this.fail(parameter, 'Function parameter modifiers are unsupported');
				}
				this.functions.add(statement);
			} else if (ts.isClassDeclaration(statement)) {
				if (!statement.name) this.fail(statement, 'Class declarations require a name');
				this.classes.add(statement);
			} else if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
				// Types never execute and do not grant runtime capabilities.
			} else if (ts.isExportDeclaration(statement)) {
				this.reexport(statement);
			} else if (ts.isVariableStatement(statement)) {
				if (statement.modifiers?.some(modifier => modifier.kind !== ts.SyntaxKind.ExportKeyword)) this.fail(statement, 'Unsupported source variable modifier');
				for (const declaration of statement.declarationList.declarations) {
					if (ts.isIdentifier(declaration.name) && declaration.initializer && statement.declarationList.flags & ts.NodeFlags.Const)
						this.constants.set(this.checker.getSymbolAtLocation(declaration.name), declaration);
					if (declaration.initializer && this.isFunctionNamespace(declaration.initializer)) this.namespaces.add(declaration);
				}
			}
		}
		this.visiting.delete(source); this.visited.add(source); this.files.push(source);
	}
	finalize() {
		// Nested declarations retain lexical identities, but participate in the
		// same reachability and callback analysis as module functions.
		const functions=node=>{if(ts.isFunctionDeclaration(node)&&node.body)this.functions.add(node);ts.forEachChild(node,functions);};
		for(const source of this.files)functions(source);
		// Retain the compact static function-table path only when all references
		// are direct member calls. A table used as a value is an ordinary object.
		const bySymbol=new Map([...this.namespaces].map(declaration=>[this.checker.getSymbolAtLocation(declaration.name),declaration]));
		const runtime=new Set();
		const visit=node=>{
			if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node))return;
			if(ts.isIdentifier(node)) {
				const declaration=bySymbol.get(this.resolve(this.checker.getSymbolAtLocation(node)));
				if(declaration&&node!==declaration.name) {
					const parent=node.parent,call=parent?.parent;
					const direct=ts.isPropertyAccessExpression(parent)&&parent.expression===node&&!parent.questionDotToken&&ts.isCallExpression(call)&&call.expression===parent&&!call.questionDotToken;
					if(!direct)runtime.add(declaration);
				}
			}
			ts.forEachChild(node,visit);
		};
		for(const source of this.files)visit(source);
		for(const declaration of runtime) {
			const trusted=declaration.initializer.properties.some(property=>{
				const value=ts.isShorthandPropertyAssignment(property)?this.checker.getShorthandAssignmentValueSymbol(property):this.checker.getSymbolAtLocation(property.initializer);
				return this.resolve(value)?.declarations?.some(item=>item.getSourceFile().isDeclarationFile);
			});
			if(!trusted)this.namespaces.delete(declaration);
		}
	}
	import(statement) {
		const clause = statement.importClause;
		if (clause?.isTypeOnly || (clause?.namedBindings && ts.isNamedImports(clause.namedBindings) &&
			clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(item => item.isTypeOnly))) return;
		if (ts.isStringLiteral(statement.moduleSpecifier) && /\.(png|ttf)$/.test(statement.moduleSpecifier.text)) {
			const module = statement.moduleSpecifier.text;
			const font = module.endsWith('.ttf');
			if ((!module.startsWith('./') && !module.startsWith('../')) || !clause?.name || clause.isTypeOnly || clause.namedBindings || statement.attributes)
				this.fail(statement, `${font ? 'TTF fonts' : 'PNG assets'} require a relative default import, such as import ${font ? 'font from "./font.ttf"' : 'logo from "./logo.png"'}`);
			// Keep the local binding: wildcard ambient modules share one aliased
			// default-export symbol across otherwise distinct PNG imports.
			(font ? this.fontImports : this.assetImports).set(this.checker.getSymbolAtLocation(clause.name), {
				file: path.resolve(path.dirname(statement.getSourceFile().fileName), module), node: statement,
			});
			return;
		}
		if (!ts.isStringLiteral(statement.moduleSpecifier) || statement.attributes)
			this.fail(statement, 'Imports require a static module specifier without attributes');
		const module = canonicalSdkModule(statement.moduleSpecifier.text);
		const exports = this.sourceModules.has(module) ? undefined : sdkExports.get(module);
		if (exports) {
			if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) this.fail(statement, 'Intrinsic SDK APIs require named imports');
			for (const item of clause.namedBindings.elements) {
				const name = (item.propertyName ?? item.name).text;
				if (item.isTypeOnly) continue;
				if (clause.isTypeOnly || item.isTypeOnly || !exports.has(name)) this.fail(item, `Unsupported ${module} import ${name}`);
				this.apiSymbols.set(this.checker.getSymbolAtLocation(item.name), { module, name });
			}
			return;
		}
		const symbol = this.checker.getSymbolAtLocation(statement.moduleSpecifier);
		const source = symbol?.declarations?.find(ts.isSourceFile);
		if (source && this.nativeSources.has(path.resolve(source.fileName))) return;
		if (!source || source.isDeclarationFile || !['.ts', '.tsx', '.js', '.jsx', '.mjs'].includes(path.extname(source.fileName).toLowerCase()))
			this.fail(statement, 'Runtime imports must resolve to supported TypeScript or JavaScript implementation source');
		for (const item of clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : []) {
			if (item.isTypeOnly) continue;
			const target = this.checker.getAliasedSymbol(this.checker.getSymbolAtLocation(item.name));
			if (!target?.declarations?.some(declaration => ts.isFunctionDeclaration(declaration) || ts.isVariableDeclaration(declaration) || ts.isClassDeclaration(declaration) || ts.isEnumDeclaration(declaration)))
				this.fail(item, 'Imports must name an executable source declaration');
		}
		this.visit(source);
	}
	reexport(statement) {
		if (statement.isTypeOnly || (statement.exportClause && ts.isNamedExports(statement.exportClause) &&
			statement.exportClause.elements.length > 0 && statement.exportClause.elements.every(item => item.isTypeOnly))) return;
		if (statement.attributes) this.fail(statement, 'Export attributes are unsupported');
		if (!statement.moduleSpecifier) return;
		if (!ts.isStringLiteral(statement.moduleSpecifier)) this.fail(statement, 'Re-exports require a static module name');
		const module = statement.moduleSpecifier.text;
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
		if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return;
		if(ts.isPropertyAccessExpression(node)&&!this.isNamespaceMember(node)&&!this.resolve(this.checker.getSymbolAtLocation(node.expression))?.declarations?.some(ts.isSourceFile))return;
		let symbol = this.resolve(this.checker.getSymbolAtLocation(node));
		const property = symbol?.valueDeclaration;
		if (property && ts.isShorthandPropertyAssignment(property))
			symbol = this.resolve(this.checker.getShorthandAssignmentValueSymbol(property));
		else if (property && ts.isPropertyAssignment(property) && ts.isIdentifier(property.initializer))
			symbol = this.resolve(this.checker.getSymbolAtLocation(property.initializer));
		return symbol?.declarations?.find(item => ts.isFunctionDeclaration(item) && item.body) ?? symbol?.declarations?.find(item=>ts.isFunctionDeclaration(item)&&item.getSourceFile().isDeclarationFile);
	}
	isNamespaceMember(node) {
		if (!ts.isPropertyAccessExpression(node) || node.questionDotToken || !ts.isIdentifier(node.expression)) return false;
		const declaration = this.resolve(this.checker.getSymbolAtLocation(node.expression))?.valueDeclaration;
		return this.namespaces.has(declaration);
	}
	resolve(symbol) { return symbol?.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol; }
	unusedPureClassMembers(descriptors) {
		const available = new Set(descriptors.filter(item => item.pruneStaticMembers).map(item => `${path.resolve(item.source)}:${item.export}`));
		const candidates = new Map([...this.classes].filter(node => available.has(`${path.resolve(node.getSourceFile().fileName)}:${node.name.text}`))
			.map(node => [this.checker.getSymbolAtLocation(node.name), { node, escaped: false, members: new Set() }]));
		const visit = node => {
			if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
			if (ts.isIdentifier(node)) {
				const candidate = candidates.get(this.resolve(this.checker.getSymbolAtLocation(node)));
				if (candidate && node !== candidate.node.name) {
					const parent = node.parent;
					if (ts.isPropertyAccessExpression(parent) && parent.expression === node && !parent.questionDotToken)
						candidate.members.add(parent.name.text);
					else candidate.escaped = true;
				}
			}
			ts.forEachChild(node, visit);
		};
		for (const source of this.files) visit(source);
		const unused = new Set();
		for (const candidate of candidates.values()) if (!candidate.escaped) {
			for (const member of candidate.node.members) if (ts.isMethodDeclaration(member) && member.modifiers?.some(item => item.kind === ts.SyntaxKind.StaticKeyword)
				&& ts.isIdentifier(member.name) && !candidate.members.has(member.name.text)) unused.add(member);
		}
		return unused;
	}
	unusedPureClasses(descriptors, unusedMembers = new Set()) {
		// Only SDK-owned descriptors may opt into this removal. Ordinary source
		// classes retain module initialization, including decorators/static effects.
		const available = new Set(descriptors.map(item => `${path.resolve(item.source)}:${item.export}`));
		const candidates = new Set([...this.classes].filter(node => available.has(`${path.resolve(node.getSourceFile().fileName)}:${node.name.text}`)));
		const reached = new Set(), visited = new Set();
		const visit = node => {
			if (!node || unusedMembers.has(node) || ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
				ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
			if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
				const declaration = this.resolve(this.checker.getSymbolAtLocation(node))?.valueDeclaration;
				if (declaration && !visited.has(declaration) && (this.functions.has(declaration) || candidates.has(declaration))) {
					visited.add(declaration);
					if (candidates.has(declaration)) reached.add(declaration);
					visit(declaration);
				}
			}
			ts.forEachChild(node, visit);
		};
		for (const source of this.files) for (const statement of source.statements) {
			if (ts.isFunctionDeclaration(statement) || candidates.has(statement)) continue;
			visit(statement);
		}
		return new Set([...candidates].filter(node => !reached.has(node)));
	}
}
