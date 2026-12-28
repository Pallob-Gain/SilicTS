// SilicTS lexical private fields in closed local receivers. Project license not selected.
import ts from 'typescript';
import { memberKey } from './private-names.mjs';

const K = ts.SyntaxKind;
export const privateDataField = member => ts.isPropertyDeclaration(member) &&
	ts.isPrivateIdentifier(member.name) && !member.modifiers?.some(mod =>
		mod.kind === K.StaticKeyword || mod.kind === K.AccessorKeyword || ts.isDecorator(mod));

// A derived class may declare the exact same spelling as its base.
// Keep declaration identity until the local projection converts the field
// to a register index. Only a name with a key of its own (private-names.mjs)
// can stand in a string descriptor.
export function constructorFieldKey(checker, name) {
	const key = memberKey(name);
	if (key !== undefined || !ts.isPrivateIdentifier(name)) return key;
	const symbol = checker.getSymbolAtLocation(name);
	const decl = symbol?.valueDeclaration;
	if (symbol?.declarations?.length === 1 && decl && privateDataField(decl)) return decl;
}

// Only follow const-to-const aliases in the same activation and lexical
// block. The caller must prove every remaining reference is a projected
// operation before omitting any binding, including the original owner.
export function receiverReferences(compiler, root, uses, owner) {
	const declarations = [root], ids = [];
	for (const decl of declarations) {
		const symbol = compiler.resolveSymbol(decl.name);
		if (symbol?.declarations?.length !== 1 || compiler.asyncLanguage.captured.has(symbol)) return;
		for (const id of uses.get(symbol) ?? []) {
			if (id.pos < decl.end || ts.findAncestor(id, ts.isFunctionLike) !== owner) return;
			const alias = id.parent;
			if (ts.isVariableDeclaration(alias) && alias.initializer === id) {
				if (declarations.length >= 8 || !ts.isIdentifier(alias.name) ||
					!(root.parent.flags & ts.NodeFlags.Const) || !ts.isVariableDeclarationList(alias.parent) ||
					!(alias.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(alias.parent.parent) ||
					alias.parent.parent.parent !== root.parent.parent.parent) return;
				declarations.push(alias);
			} else ids.push(id);
		}
	}
	return { ids, aliases: declarations.slice(1) };
}
