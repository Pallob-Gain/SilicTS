// SilicTS source-level cycle advisories. Project license not selected.
import ts from 'typescript';
import path from 'node:path';

// A declaration graph helps authors locate possible strong back-edges. It
// cannot certify acyclicity. Only the host verifier can remove collection.
export function referenceCycleWarnings(compiler, sdkDirectory) {
	const { checker, graph, typeFlow } = compiler;
	const owners = new Map(), warnings = [];
	const local = node => {
		const file = node.getSourceFile();
		return !file.isDeclarationFile && path.relative(sdkDirectory, file.fileName).startsWith('..' + path.sep);
	};
	function owner(symbol) {
		const declaration = symbol?.declarations?.find(node => ts.isInterfaceDeclaration(node) ||
			ts.isClassDeclaration(node) || ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type));
		if (!declaration || !local(declaration) || typeFlow.unusedClasses.has(declaration)) return;
		if (!owners.has(symbol)) owners.set(symbol, { name: symbol.name, declaration, edges: [] });
		return owners.get(symbol);
	}

	// Look through nullable, tuple and standard collection wrappers only.
	// A user generic's type parameters need not be stored in its instances.
	function targets(type, found = new Set(), seen = new Set()) {
		if (!type || seen.has(type)) return found;
		seen.add(type);
		if (type.isUnionOrIntersection()) {
			for (const part of type.types) targets(part, found, seen);
		} else if (type.flags & ts.TypeFlags.Object) {
			const decl = owner(type.aliasSymbol) ?? owner(type.symbol);
			if (decl) found.add(decl);
			else if (checker.isArrayType(type) || checker.isTupleType(type) ||
				(type.objectFlags & ts.ObjectFlags.Reference && type.symbol?.declarations?.some(d => d.getSourceFile().isDeclarationFile)
					&& ['Set', 'ReadonlySet', 'Map', 'ReadonlyMap', 'Promise'].includes(type.symbol.name))) {
				for (const inner of checker.getTypeArguments(type)) targets(inner, found, seen);
			}
		}
		return found;
	}
	function scan(node) {
		if (typeFlow.unusedMembers.has(node) || typeFlow.unusedClasses.has(node) || ts.isTypeNode(node)) return;
		if (ts.isClassDeclaration(node) && node.name && typeFlow.instantiated.has(node)) owner(checker.getSymbolAtLocation(node.name));
		if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isObjectLiteralExpression(node)) {
			if (ts.isObjectLiteralExpression(node)) {
				const context = checker.getContextualType(node);
				if (context) targets(context);
			} else if (node.type) targets(checker.getTypeAtLocation(node.type));
		}
		ts.forEachChild(node, scan);
	}
	for (const file of graph.files) if (local(file)) scan(file);

	// Appending a newly discovered owner to the Map extends this worklist.
	for (const item of owners.values()) {
		const decl = item.declaration;
		const members = ts.isTypeAliasDeclaration(decl) ? decl.type.members : decl.members;
		for (const field of members) {
			if (!ts.isPropertySignature(field) && !ts.isPropertyDeclaration(field)) continue;
			if (ts.isComputedPropertyName(field.name) || typeFlow.unusedMembers.has(field) ||
				field.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword)) continue;
			const label = item.name + '.' + field.name.getText();
			for (const to of targets(checker.getTypeAtLocation(field))) item.edges.push({ label, to, field });
			// A stored arrow can keep its receiver alive without a recursive
			// type annotation. Nested ordinary functions have a different this.
			if (field.initializer && ts.isArrowFunction(field.initializer)) {
				function captures(node) {
					if (node.kind === ts.SyntaxKind.ThisKeyword) return true;
					if (ts.isFunctionLike(node) && !ts.isArrowFunction(node) || ts.isClassLike(node) || ts.isTypeNode(node)) return;
					return ts.forEachChild(node, captures);
				}
				if (captures(field.initializer)) item.edges.push({ label: label + ' (captures this)', to: item, field });
			}
		}
	}

	// Find a shortest path back to each distinct owner. Retain just one
	// predecessor per vertex, including for mutually recursive unions.
	for (const root of owners.values()) {
		for (const edge of root.edges) {
			const queue = [edge.to], via = new Map([[edge.to, null]]);
			for (let i = 0; i < queue.length && !via.has(root); ++i) {
				const at = queue[i];
				for (const step of at.edges) if (!via.has(step.to)) {
					via.set(step.to, { at, label: step.label });
					queue.push(step.to);
				}
			}
			if (!via.has(root)) continue;
			const labels = [root.name];
			for (let link = via.get(root); link; link = via.get(link.at)) labels.push(link.label);
			const file = edge.field.getSourceFile();
			const pos = file.getLineAndCharacterOfPosition(edge.field.name.getStart());
			warnings.push({ code: 'SILICTS_CYCLE', file: file.fileName, line: pos.line + 1, column: pos.character + 1,
				message: 'Possible strong reference cycle through ' + [edge.label, ...labels.reverse()].join(' -> ') +
					'. Clear the back-reference when it is no longer needed or store an ID.' });
		}
	}
	return warnings;
}
