// SilicTS classes that a place can hold. Project license not selected.
import ts from 'typescript';
import { MAX_RECEIVER_TABLES } from './class-choices.mjs';
import { classesKey } from './crowded-records.mjs';

const isAssertion = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
const partsOf = type => type.isUnion() ? type.types : [type];
const isEmpty = type => !!(type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void));

/**
 * Finds the class of every object that an expression can hold. The container
 * flow follows objects through parameters, fields, lists, collections and
 * results. A closed site lists each construction whose object can get there.
 * `layout` knows the members of a class with a fixed set of them, and
 * `common` finds the ones that two classes share.
 *
 * The flow leaves out text, numbers and empty values. A type decides about
 * these: an interface that a text fits, or a type with null, proves nothing.
 * Classes are nominal in a typed module, so the class of the receiver also
 * leaves out the unrelated classes of a site. An interface leaves out none.
 *
 * A call for each class needs more code and registers than a general call. A
 * function or program that exceeds a limit compiles again without these sets.
 */
export function classSets(compiler, layout, declaration, common) {
	const { checker } = compiler, flow = compiler.libraryLanguage.machineLists?.flow, { narrowing } = compiler.sourceFacts;
	const hasScripts = compiler.graph.files.some(file => file.flags & ts.NodeFlags.JavaScriptFile);
	const scalars = [checker.getStringType(), checker.getNumberType(), checker.getBooleanType(), checker.getBigIntType(), checker.getESSymbolType()];
	const objects = new Map(), sites = new Map(), followed = compiler.followedClasses = new Set();

	const constraint = type => type.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(type) : type;
	function classOf(type) {
		if (type.flags & ts.TypeFlags.TypeParameter && type.isThisType) type = constraint(type) ?? type;
		const target = type.objectFlags & ts.ObjectFlags.Reference ? type.target : type, symbol = type.getSymbol();
		return target.objectFlags & ts.ObjectFlags.Class && symbol.declarations.length === 1 ? symbol.valueDeclaration : undefined;
	}
	// Whether only an object of the program fits this type.
	function isObject(type) {
		if (!objects.has(type)) objects.set(type, !!classOf(type) && !hasScripts || partsOf(constraint(type) ?? type).every(part =>
			part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) && !part.getSymbol()?.declarations?.some(decl => decl.getSourceFile().isDeclarationFile) &&
				!scalars.some(scalar => checker.isTypeAssignableTo(scalar, part))));
		return objects.get(type);
	}
	/** The types of a value, with the ones that TypeScript does not show. */
	function typesOf(node) {
		let isPresent = false;
		for (; isAssertion(node); node = node.expression) isPresent ||= ts.isNonNullExpression(node);
		const types = [...partsOf(checker.getTypeAtLocation(node)), ...narrowing?.hiddenTypes(node) ?? []];
		return { isPresent: isPresent || !types.some(isEmpty), types: types.filter(type => !isEmpty(type)) };
	}
	function rowsOf(site) {
		if (!sites.has(site)) {
			const rows = new Set(site.instances.map(node => layout(declaration(node.expression))));
			sites.set(site, { rows: rows.has(undefined) ? undefined : [...rows], sets: new Map() });
		}
		return sites.get(site);
	}
	const isBelow = (row, base) => !!row && (row === base || isBelow(row.base, base));

	/** The members that all objects share which `value` can hold, or undefined for an unknown class. */
	function held(value) {
		if (compiler.followClasses === false) return;
		// Code can also run inside of the functions around its own one.
		const keys = [];
		for (let node = value; node; node = node.parent) if (ts.isFunctionLike(node)) keys.push(classesKey(node));
		if (!keys.length) keys.push(classesKey());
		if (keys.some(key => compiler.closedHelpers?.has(key))) return;
		const site = flow?.value(value);
		if (!site?.instances || site.open || site.isMixed || site.records || site.literals || site.results || site.typed) return;
		// A script can call a method on any object.
		if (hasScripts && (value.kind === ts.SyntaxKind.ThisKeyword || value.kind === ts.SyntaxKind.SuperKeyword)) return;
		const { types } = typesOf(value);
		if (!types.length || !types.every(isObject)) return;
		const { rows, sets } = rowsOf(site);
		if (!rows) return;
		const classes = hasScripts ? [] : [...new Set(types.map(type => layout(classOf(type))))];
		const isFiltered = classes.length && classes.every(Boolean);
		const key = !isFiltered ? 'all' : classes.length === 1 ? classes[0] : undefined;
		let members = key && sets.get(key);
		if (!key || !sets.has(key)) {
			const found = isFiltered ? rows.filter(row => classes.some(base => isBelow(row, base))) : rows;
			members = found.length && found.length <= MAX_RECEIVER_TABLES ? found.map(row => row.members).reduce(common) : undefined;
			if (key) sets.set(key, members);
		}
		if (members) for (const key of keys) followed.add(key);
		return members;
	}
	/** Whether this value is never empty. A declared name has the site of its reads. */
	function isPresent(node, read = node) {
		const site = flow?.value(read);
		return !!site && !site.open && !site.isLate && !hasScripts && !!narrowing && typesOf(node).isPresent;
	}
	return { held, isPresent };
}
