// SilicTS trusted callback ownership contracts. Project license not yet selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { unwrapValue } from './library.mjs';

function contains(parent, node) {
	for (let current = node; current; current = current.parent) if (current === parent) return true;
	return false;
}

export class CallbackContracts {
	constructor(compiler, descriptors) {
		this.compiler = compiler;
		this.contracts = new Map();
		for (const descriptor of descriptors) {
			const source = compiler.program.getSourceFile(descriptor.source);
			const declaration = source?.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === descriptor.type);
			const method = declaration?.members.find(node => ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === descriptor.member);
			if (!method) continue;
			const transferable = new Set(source.statements.filter(node => ts.isClassDeclaration(node) && descriptor.transferableTypes.includes(node.name?.text)));
			this.contracts.set(method, { ...descriptor, transferable });
		}
	}
	/** Whether a worker can capture the constructor of this class. */
	carries(node) {
		return [...this.contracts.values()].some(contract => contract.transferable.has(node));
	}
	validate(node) {
		const contract = this.contracts.get(this.compiler.checker.getResolvedSignature(node)?.declaration);
		if (!contract) return;
		const value = node.arguments[contract.parameter];
		if (!value) return; // TypeScript reports the missing argument first.
		const callback = this.callback(value);
		if (!callback) this.compiler.fail(value, 'An isolated thread entry must be an identifiable named function or arrow function');
		this.captures(callback, contract);
	}
	callback(node, seen = new Set()) {
		node = unwrapValue(node);
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
		const symbol = this.compiler.resolveSymbol(node), declaration = symbol?.valueDeclaration;
		if (!declaration || seen.has(declaration)) return;
		if (ts.isFunctionDeclaration(declaration) && declaration.body) return declaration;
		if (ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isVariableDeclarationList(declaration.parent)
			&& (declaration.parent.flags & ts.NodeFlags.Const)) {
			const next = new Set(seen); next.add(declaration);
			return this.callback(declaration.initializer, next);
		}
	}
	captures(root, contract) {
		const compiler = this.compiler, visited = new Set([root]);
		const scalarFlags = ts.TypeFlags.BooleanLike | ts.TypeFlags.StringLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined;
		// The code of a function includes the defaults of its parameters.
		const enter = fn => { fn.parameters.forEach(visit); visit(fn.body); };
		// The name after a dot is a field, but lib.count is a variable of that module.
		const isVariable = node => {
			const { parent } = node;
			if (!ts.isPropertyAccessExpression(parent) || parent.name !== node) return true;
			const declaration = compiler.asyncLanguage.directCalls.isModule(parent.expression) && compiler.resolveSymbol(node)?.valueDeclaration;
			return !!declaration && ts.isVariableDeclaration(declaration);
		};
		const visit = node => {
			if (ts.isTypeNode(node)) return;
			// Static function namespaces lower to direct calls, without reading or
			// transferring their object. Follow the same resolution gate as userCall
			// and nativeCall; ordinary/dynamic members still need capture validation.
			if (ts.isPropertyAccessExpression(node) && ts.isCallExpression(node.parent)
				&& node.parent.expression === node && !node.parent.questionDotToken) {
				const target = compiler.graph.functionDeclaration(node);
				if (target) {
					if (target.body && !visited.has(target)) { visited.add(target); enter(target); }
					return;
				}
			}
			if (node.kind === ts.SyntaxKind.ThisKeyword && ts.isArrowFunction(root)) {
				let localReceiver = false;
				for (let parent = node.parent; parent && parent !== root; parent = parent.parent) {
					if (ts.isFunctionExpression(parent) || ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)
						|| ts.isConstructorDeclaration(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) { localReceiver = true; break; }
				}
				if (!localReceiver) compiler.fail(node, 'An isolated thread cannot capture this; capture an explicit shared handle instead');
			}
			if (ts.isIdentifier(node) && isVariable(node)) {
				const symbol = compiler.resolveSymbol(node), declaration = symbol?.valueDeclaration;
				if (declaration && ![...visited].some(scope => contains(scope, declaration)) && !declaration.getSourceFile().isDeclarationFile) {
					if (ts.isFunctionDeclaration(declaration)) {
						if (!visited.has(declaration)) { visited.add(declaration); enter(declaration); }
					} else if (ts.isClassDeclaration(declaration)) {
						if (!contract.transferable.has(declaration)) compiler.fail(node, 'An isolated thread cannot capture an ordinary class constructor');
					} else if (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration) || ts.isBindingElement(declaration)) {
						// Imported static hardware handles are capabilities too, but they
						// remain with their original hardware owner and cannot be copied.
						const type = compiler.checker.getTypeAtLocation(node);
						const shared = type.getSymbol()?.declarations?.some(item => contract.transferable.has(item));
						if (!shared) {
							const callable = this.callback(node);
							if (callable) {
								if (!visited.has(callable)) { visited.add(callable); enter(callable); }
							} else {
								const immutable = ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent)
									&& !!(declaration.parent.flags & ts.NodeFlags.Const);
								const scalar = (type.isUnion() ? type.types : [type]).every(item => numericRepresentation(item).like || (item.flags & scalarFlags) || compiler.primitiveLanguage.typeKind(item));
								if (!immutable || !scalar) compiler.fail(node, 'An isolated thread may capture const scalars or explicit Shared/Mutex/Signal/Notify/SignalQueue handles; ordinary mutable variables and objects are not shared');
							}
						}
					}
				}
			}
			ts.forEachChild(node, visit);
		};
		enter(root);
	}
}
