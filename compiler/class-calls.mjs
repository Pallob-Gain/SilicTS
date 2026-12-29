// SilicTS calls that follow from the class of their receiver. Project license not selected.
import ts from 'typescript';
import { namedClass } from './class-families.mjs';
import { isSingle } from './direct-calls.mjs';
import { declaredClassMembers } from './direct-methods.mjs';
import { inner, outer } from './object-calls.mjs';
import { memberKey } from './private-names.mjs';
import { compiledNode } from './reachability.mjs';

const K = ts.SyntaxKind;
const isAbstract = node => !!node.modifiers?.some(modifier => modifier.kind === K.AbstractKeyword);

/**
 * Finds the calls and accessors of an instance that always run the same function,
 * whatever object the variable, field or list holds. The source check lets only
 * instances of a class and of the classes that extend it into a place with its
 * type, and nothing replaces a declared method. So the method is known if all
 * of these classes share it. `related` knows what TypeScript hides behind a
 * class when it joins types. A script can give an object any type, so a program
 * with one keeps the general calls.
 * `narrowing` knows the classes that TypeScript hides after an outdated test.
 */
export function classCalls(compiler, records, related, narrowing, taken) {
	const { checker, graph, typeFlow } = compiler, { derived } = related, sites = new Map();
	if (!records.size || !derived || !narrowing || graph.files.some(file => file.flags & ts.NodeFlags.JavaScriptFile)) return sites;
	const families = new Map();
	// The members of a class with the inherited ones, or undefined.
	function membersOf(node) {
		if (families.has(node)) return families.get(node);
		families.set(node, undefined);
		const record = records.get(node), base = record?.base && membersOf(namedClass(compiler, record.base));
		if (record?.plain && !(record.base && !base)) families.set(node, declaredClassMembers(node, base));
		return families.get(node);
	}
	const classOf = type => {
		if (type.flags & ts.TypeFlags.TypeParameter && type.isThisType) type = checker.getBaseConstraintOfType(type) ?? type;
		const target = type.objectFlags & ts.ObjectFlags.Reference ? type.target : type, symbol = type.getSymbol();
		return target.objectFlags & ts.ObjectFlags.Class && symbol.declarations.length === 1 ? symbol.valueDeclaration : undefined;
	};
	// The one member that each of these classes and of the classes below them has.
	// Another class or a record can stand behind the shown one. The flow of the
	// values tells which of them can arrive here.
	function slotOf(types, name, receiver) {
		const open = types.map(classOf), seen = new Set(), shown = [...open], flow = typeFlow.classesAt(receiver);
		if (!flow) return;
		const hidden = shown.filter(type => type && !(shown.length === 1 && related.isProven(receiver, type)));
		// Undefined and null are primitive values as well, but no type hides them.
		const isPrimitive = type => !!(type.flags & ts.TypeFlags.Primitive);
		if ([...flow.kinds].some(kind => kind !== 'instance' && hidden.some(shown => related.hidesOthers(shown, type => isPrimitive(type) === (kind === 'primitive'))))) return;
		for (const node of flow.instances) if (hidden.some(type => related.looksLike(node, type))) open.push(node);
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
		return found;
	}
	const isEmpty = type => !!(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void));
	const partsOf = type => type.isUnion() ? type.types : [type];
	const visit = node => {
		if (!(node = compiledNode(compiler, node))) return;
		if (ts.isPropertyAccessExpression(node) && memberKey(node.name) && node.expression.kind !== K.SuperKeyword && !taken(node)) {
			const target = outer(node), { parent } = target, receiver = inner(node.expression);
			const isCall = ts.isCallExpression(parent) && parent.expression === node && !parent.questionDotToken, isStore = ts.isAssignmentTarget(target);
			const types = partsOf(checker.getTypeAtLocation(receiver)).filter(type => !isEmpty(type));
			const key = memberKey(node.name), slot = types.length && types.every(classOf) ? slotOf(types, key, receiver) : undefined;
			const fits = slot && isSingle((slot.method ?? slot.get ?? slot.set).parent) && (slot.method ? isCall :
				!isCall && (isStore ? slot.set && (slot.get || ts.isBinaryExpression(parent) && parent.operatorToken.kind === K.EqualsToken) : slot.get));
			if (fits) {
				const hidden = narrowing.hiddenTypes(receiver).filter(type => !isEmpty(type));
				if (!hidden.length || slotOf(hidden, key, receiver) === slot) sites.set(node, slot);
			}
		}
		ts.forEachChild(node, visit);
	};
	for (const file of graph.files) visit(file);
	return sites;
}
