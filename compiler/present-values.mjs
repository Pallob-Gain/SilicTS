// SilicTS values that are always objects. Project license not selected.
import ts from 'typescript';
import { OP, writes } from './opcodes.mjs';

const REFERENCE = 13;
const classOf = type => type.getSymbol()?.declarations?.find(ts.isClassDeclaration);

/** Whether every value of the type is an instance of the class. Classes are nominal. */
export function isInstance(compiler, type, decl) {
	if (type.isUnion()) return type.types.every(part => isInstance(compiler, part, decl));
	if (classOf(type) === decl) return true;
	return type.isClassOrInterface() ? compiler.checker.getBaseTypes(type).some(base => isInstance(compiler, base, decl)) :
		!!type.target && type.target !== type && isInstance(compiler, type.target, decl);
}

/**
 * The reads of a reference field that no object can fail, each with the class
 * for which this holds, or null for all objects that can meet there. Such an
 * object has the field in a slot of its own. A test in the source can exclude
 * the others, but a load in front of the loop comes before the test. A value
 * that a read finds before it is there has no field either.
 */
export function commonFields(compiler, sites, { fields, constructors, layouts, keyOf }) {
	const common = new Map(), { checker } = compiler;
	for (const { accesses = [], instances = [], records = [], open, late, isMixed, literals, results, typed } of sites) {
		if (open || late || isMixed || literals || results || typed) continue;
		const objects = [...instances, ...records].map(node => new Map(layouts.get(node)?.recordLayout ?? constructors.get(node)));
		// The class of each object is known.
		const isNominal = !records.length && instances.every((node, i) => objects[i].size && ts.isIdentifier(node.expression) &&
			ts.isClassDeclaration(compiler.resolveSymbol(node.expression)?.valueDeclaration ?? node));
		for (const access of accesses) {
			if (fields.get(access)?.kind !== REFERENCE) continue;
			const others = instances.filter((_, i) => objects[i].get(keyOf(access)) !== REFERENCE);
			if (!others.length && records.every((_, i) => objects[instances.length + i].get(keyOf(access)) === REFERENCE)) common.set(access, null);
			else if (isNominal) {
				const type = checker.getNonNullableType(checker.getTypeAtLocation(access.expression));
				const decl = classOf(type.isTypeParameter() ? checker.getBaseConstraintOfType(type) ?? type : type);
				if (decl && others.every(node => !isInstance(compiler, checker.getTypeAtLocation(node), decl))) common.set(access, decl);
			}
		}
	}
	return common;
}

/** Whether every value of the type is a record or an instance of the program. */
function isRecord(compiler, type) {
	if (type.isUnionOrIntersection()) return type.types.every(part => isRecord(compiler, part));
	return (type.flags & ts.TypeFlags.Object) !== 0 && !type.getCallSignatures().length && !type.getConstructSignatures().length &&
		!!type.symbol?.declarations?.length && type.symbol.declarations.every(node => compiler.graph.files.includes(node.getSourceFile()));
}

/** The type of a variable or field that never holds null or undefined. Scripts do not follow the rules for types. */
function presentType(compiler, name) {
	compiler.hasScripts ??= compiler.graph?.files.some(file => file.flags & ts.NodeFlags.JavaScriptFile) ?? true;
	const symbol = compiler.hasScripts ? undefined : compiler.resolveSymbol(name);
	const type = symbol?.valueDeclaration && compiler.checker.getTypeOfSymbol(symbol);
	return type && isRecord(compiler, type) ? type : undefined;
}

/**
 * Remember that the instruction just emitted gives this variable a record or
 * an instance. Only the declared type can tell, because a type after a test
 * holds only behind that test.
 */
export function markVariable(compiler, fn, name) {
	const type = fn.instructions.at(-1)?.[0] === OP.MOVE && presentType(compiler, name);
	if (type) (compiler.presentValues ??= new WeakMap()).set(fn.instructions.at(-1), type);
}

/** The same for a variable that is the register of its value. Only the last write of the register gets the mark. */
export function markRegister(compiler, fn, name, register) {
	const type = presentType(compiler, name), write = type && fn.instructions.findLast(instruction => writes(instruction).includes(register));
	if (write) (compiler.presentValues ??= new WeakMap()).set(write, type);
}

/** The same for the receiver of a method of a class, for the whole function. */
export function markInstance(compiler, fn, decl) {
	fn.instanceType = compiler.checker.getDeclaredTypeOfSymbol(compiler.checker.getSymbolAtLocation(decl.name ?? decl) ?? decl.symbol);
}

/** The same for the result of a direct field load. A loop can load a field of `commonFields` in advance. */
export function markField(compiler, fn, node) {
	const load = fn.instructions.at(-1);
	if (load?.[0] !== OP.FIELD_GET || load[3] >>> 16 !== REFERENCE) return;
	const common = compiler.machineFields?.common?.get(node), type = presentType(compiler, node.name ?? node);
	if (common !== undefined) (compiler.commonLoads ??= new WeakMap()).set(load, common);
	if (type) (compiler.presentValues ??= new WeakMap()).set(load, type);
}
