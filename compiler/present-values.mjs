// SilicTS values that are always objects. Project license not selected.
import ts from 'typescript';
import { patternSlots } from './container-flow.mjs';
import { machineResult } from './numeric-bytecode.mjs';
import { OP, REP, writes } from './opcodes.mjs';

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
export function commonFields(compiler, sites, { fields, slots, constructors, layouts, loose, keyOf }) {
	const common = new Map(), { checker } = compiler;
	for (const { accesses = [], patterns = [], instances = [], records = [], open, late, isMixed, literals, results, typed } of sites) {
		if (open || late || isMixed || literals || results || typed) continue;
		const objects = [...instances, ...records].map(node => new Map((layouts.get(node)?.recordLayout ?? constructors.get(node))?.filter(([key]) => !loose.get(node)?.has(key))));
		// The class of each object is known.
		const isNominal = !records.length && instances.every((node, i) => objects[i].size && ts.isIdentifier(node.expression) &&
			ts.isClassDeclaration(compiler.resolveSymbol(node.expression)?.valueDeclaration ?? node));
		const reads = [...accesses.map(access => [access, access.expression, fields.get(access)?.kind, keyOf(access)]),
			...patterns.flatMap(pattern => patternSlots(pattern).map(([slot, key]) => [slot, pattern, slots.get(slot)?.kind, key]))];
		for (const [access, receiver, kind, key] of reads) {
			if (kind !== REFERENCE) continue;
			const others = instances.filter((_, i) => objects[i].get(key) !== REFERENCE);
			if (!others.length && records.every((_, i) => objects[instances.length + i].get(key) === REFERENCE)) common.set(access, null);
			else if (isNominal) {
				const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
				const decl = classOf(type.isTypeParameter() ? checker.getBaseConstraintOfType(type) ?? type : type);
				if (decl && others.every(node => !isInstance(compiler, checker.getTypeAtLocation(node), decl))) common.set(access, decl);
			}
		}
	}
	return common;
}

/** Whether every value of a type is an object or a function. */
const isObject = type => type.isUnionOrIntersection() ? type.types.every(isObject) : (type.flags & ts.TypeFlags.Object) !== 0;

/**
 * Whether the value that was just read cannot be missing, so `value!` needs no
 * check of its own. The read of a number checks the type of its result, and the
 * read of an element stops for a missing one. An element that is there can
 * still be undefined. So its list has to be one that only this program fills,
 * with values that no type and no early read shows as undefined.
 */
export function checksItself(fn, node, value) {
	const { compiler } = fn, last = fn.instructions.at(-1), read = fn.scalarReads?.at(-1);
	// Another path can bring its own value to this place.
	if (last?.[1] !== value || fn.joinedAt === fn.instructions.length) return false;
	if (last[0] === OP.UNBOX) return last[3] !== REP.DYN;
	if (last[0] === OP.FIELD_GET) return last[3] >>> 16 !== REFERENCE;
	if (machineResult(last) !== undefined) return true;
	if (read?.op === last && read.value === value) {
		fn.emit(OP.UNBOX, value, value, read.rep, node);
		return true;
	}
	const access = ts.skipParentheses(node.expression), { flow } = compiler.libraryLanguage?.machineLists ?? {};
	if (last[0] !== OP.SEQ_GET || !flow || hasScripts(compiler) || !ts.isElementAccessExpression(access) || !flow.array(access.expression)) return false;
	const list = flow.value(access.expression), element = list?.children?.get('[]')?.find();
	return !!element && !list.open && !element.open && !element.late && isObject(compiler.checker.getTypeArguments(
		compiler.checker.getNonNullableType(compiler.checker.getTypeAtLocation(access.expression)))[0]);
}

/** Whether every value of the type is a record or an instance of the program. */
function isRecord(compiler, type) {
	if (type.isUnionOrIntersection()) return type.types.every(part => isRecord(compiler, part));
	return (type.flags & ts.TypeFlags.Object) !== 0 && !type.getCallSignatures().length && !type.getConstructSignatures().length &&
		!!type.symbol?.declarations?.length && type.symbol.declarations.every(node => compiler.graph.files.includes(node.getSourceFile()));
}

/** Whether the program has a script. Scripts do not follow the rules for types. */
const hasScripts = compiler => compiler.hasScripts ??= compiler.graph?.files.some(file => file.flags & ts.NodeFlags.JavaScriptFile) ?? true;

/** The type of a variable or field that never holds null or undefined. */
function presentType(compiler, name) {
	const symbol = hasScripts(compiler) ? undefined : compiler.resolveSymbol(name);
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
	// The variable of a pattern can get a default, so its type tells nothing about the field.
	const common = compiler.machineFields?.common?.get(node), type = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? presentType(compiler, node.name ?? node) : undefined;
	if (common !== undefined) (compiler.commonLoads ??= new WeakMap()).set(load, common);
	if (type) (compiler.presentValues ??= new WeakMap()).set(load, type);
}
