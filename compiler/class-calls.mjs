// SilicTS calls that follow from the class of their receiver. Project license not selected.
import ts from 'typescript';
import { isSingle } from './direct-calls.mjs';
import { declaredClassMembers } from './direct-methods.mjs';
import { joinedClasses } from './joined-classes.mjs';
import { inner, outer } from './object-calls.mjs';
import { compiledNode } from './reachability.mjs';

const K = ts.SyntaxKind;
const isAbstract = node => !!node.modifiers?.some(modifier => modifier.kind === K.AbstractKeyword);

/**
 * Finds the calls and accessors of an instance that always run the same function,
 * whatever object the variable, field or list holds. A class is nominal in a
 * typed module: the source check lets only instances of the class and of the
 * classes that extend it into such a place, and nothing replaces a declared
 * method. So the method is known if all of these classes share it. A script can
 * give an object any type, so a program with one keeps the general calls.
 * `narrowing` knows the classes that TypeScript hides after an outdated test,
 * and `joinedClasses` those whose type can also stand for another value.
 */
export function classCalls(compiler, records, narrowing, taken) {
	const { checker, graph } = compiler, sites = new Map();
	if (!records.size || !narrowing || graph.files.some(file => file.flags & ts.NodeFlags.JavaScriptFile)) return sites;
	const declarationOf = node => node && ts.isIdentifier(node) ? compiler.resolveSymbol(node)?.valueDeclaration : undefined;
	const families = new Map(), derived = new Map(), isJoined = joinedClasses(compiler);
	for (const { node, base } of records.values()) {
		if (!base) continue;
		const parent = declarationOf(base);
		// Any class can stand behind this base.
		if (!parent || !ts.isClassLike(parent)) return sites;
		derived.set(parent, [...derived.get(parent) ?? [], node]);
	}
	// The members of a class with the inherited ones, or undefined.
	function membersOf(node) {
		if (families.has(node)) return families.get(node);
		families.set(node, undefined);
		const record = records.get(node), base = record?.base && membersOf(declarationOf(record.base));
		if (record?.plain && !(record.base && !base)) families.set(node, declaredClassMembers(node, base));
		return families.get(node);
	}
	const classOf = type => {
		if (type.flags & ts.TypeFlags.TypeParameter && type.isThisType) type = checker.getBaseConstraintOfType(type) ?? type;
		const target = type.objectFlags & ts.ObjectFlags.Reference ? type.target : type, symbol = type.getSymbol();
		return target.objectFlags & ts.ObjectFlags.Class && symbol.declarations.length === 1 ? symbol.valueDeclaration : undefined;
	};
	// The one member that each of these classes and of the classes below them has.
	function slotOf(types, name) {
		const open = types.map(classOf), seen = new Set();
		let found;
		while (open.length) {
			const node = open.pop();
			if (!node) return;
			if (seen.has(node)) continue;
			seen.add(node);
			open.push(...derived.get(node) ?? []);
			const slot = membersOf(node)?.members.get(name);
			if (isAbstract(node) ? !membersOf(node) : !slot || found && slot !== found) return;
			if (!isAbstract(node)) found = slot;
		}
		return found && !types.some(type => isJoined(classOf(type))) ? found : undefined;
	}
	const isEmpty = type => !!(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void));
	const partsOf = type => type.isUnion() ? type.types : [type];
	const visit = node => {
		if (!(node = compiledNode(compiler, node))) return;
		if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) && node.expression.kind !== K.SuperKeyword && !taken(node)) {
			const target = outer(node), { parent } = target, receiver = inner(node.expression);
			const isCall = ts.isCallExpression(parent) && parent.expression === node && !parent.questionDotToken, isStore = ts.isAssignmentTarget(target);
			const types = partsOf(checker.getTypeAtLocation(receiver)).filter(type => !isEmpty(type));
			const slot = types.length && types.every(classOf) ? slotOf(types, node.name.text) : undefined;
			const fits = slot && isSingle((slot.method ?? slot.get ?? slot.set).parent) && (slot.method ? isCall :
				!isCall && (isStore ? slot.set && (slot.get || ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.EqualsToken) : slot.get));
			if (fits) {
				const hidden = narrowing.hiddenTypes(receiver).filter(type => !isEmpty(type));
				if (!hidden.length || slotOf(hidden, node.name.text) === slot) sites.set(node, slot);
			}
		}
		ts.forEachChild(node, visit);
	};
	for (const file of graph.files) visit(file);
	return sites;
}
