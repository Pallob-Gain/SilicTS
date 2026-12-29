// SilicTS classes that a place can hold. Project license not selected.
import ts from 'typescript';
import { MAX_RECEIVER_TABLES } from './class-choices.mjs';
import { classesKey } from './crowded-records.mjs';

const isAssertion = node => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
	ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
const partsOf = type => type.isUnion() ? type.types : [type];
const EMPTY = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;

/**
 * Finds the class of every object that an expression can hold. The container
 * flow follows objects through parameters, fields, lists, collections and
 * results. A closed site lists each construction whose object can get there.
 * `layout` knows the members of a class with a fixed set of them, and
 * `common` finds the ones that two classes share.
 *
 * TypeScript joins types by their members, so a list of { pet: new Cat() } and
 * { pet: new Dog() } can show a Cat for each pet. The type of the receiver leaves
 * out only a class that no such type can hide (`families`). An interface leaves
 * out none. `this` is an object of its own class for sure.
 *
 * The flow leaves out text, numbers and empty values. A type with text or a
 * number, or an interface that a text fits, proves nothing. A hidden null stays
 * possible, so a test of the class must check the value first.
 *
 * A call for each class needs more code and registers than a general call. A
 * function or program that exceeds a limit compiles again without these sets.
 */
export function classSets(compiler, layout, declaration, common, families) {
	const { checker } = compiler, flow = compiler.libraryLanguage.machineLists?.flow, { narrowing } = compiler.sourceFacts;
	const hasScripts = compiler.graph.files.some(file => file.flags & ts.NodeFlags.JavaScriptFile);
	const scalars = [checker.getStringType(), checker.getNumberType(), checker.getBooleanType(), checker.getBigIntType(), checker.getESSymbolType()];
	const objects = new Map(), sites = new Map(), lower = new Map(), followed = compiler.followedClasses = new Set();

	// Whether text and numbers do not fit this type.
	function isObject(type) {
		if (!objects.has(type)) objects.set(type, partsOf(type.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(type) ?? type : type).every(part =>
			part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) && !part.getSymbol()?.declarations?.some(decl => decl.getSourceFile().isDeclarationFile) &&
				!scalars.some(scalar => checker.isTypeAssignableTo(scalar, part))));
		return objects.get(type);
	}
	// The types of the value if it is an object.
	function typesOf(node) {
		while (isAssertion(node)) node = node.expression;
		// TypeScript does not show every type of a value that something changes after a test.
		const types = [...partsOf(checker.getTypeAtLocation(node)), ...narrowing?.hiddenTypes(node) ?? []].filter(type => !(type.flags & EMPTY));
		return types.length && types.every(isObject) ? types : undefined;
	}
	function rowsOf(site) {
		if (!sites.has(site)) {
			const rows = new Map(site.instances.map(node => [layout(declaration(node.expression)), declaration(node.expression)]));
			sites.set(site, { rows: rows.has(undefined) ? undefined : [...rows], sets: new Map() });
		}
		return sites.get(site);
	}
	// The class of an instance type.
	function classOf(type) {
		const target = type.objectFlags & ts.ObjectFlags.Reference ? type.target : type, symbol = type.getSymbol();
		return target.objectFlags & ts.ObjectFlags.Class && symbol.declarations.length === 1 ? symbol.valueDeclaration : undefined;
	}
	// The class whose member uses this `this` or `super`.
	function classAround(value) {
		if (value.kind !== ts.SyntaxKind.ThisKeyword && value.kind !== ts.SyntaxKind.SuperKeyword) return;
		const holder = ts.findAncestor(value, node => ts.isClassLike(node) || ts.isFunctionLike(node) && !ts.isArrowFunction(node));
		return [holder, holder?.parent].find(node => node && ts.isClassLike(node));
	}
	const isBelow = (row, base) => !!row && (row === base || isBelow(row.base, base));
	// The class and all classes that extend it.
	function below(node) {
		if (!lower.has(node)) {
			const all = new Set([node]);
			for (const item of all) for (const next of families.derived.get(item) ?? []) all.add(next);
			lower.set(node, all);
		}
		return lower.get(node);
	}

	/** The members that all objects share which `value` can hold, or undefined for an unknown class. */
	return function held(value) {
		if (compiler.followClasses === false) return;
		// Code can also run inside of the functions around its own one.
		const keys = [];
		for (let node = value; node; node = node.parent) if (ts.isFunctionLike(node)) keys.push(classesKey(node));
		if (!keys.length) keys.push(classesKey());
		if (keys.some(key => compiler.closedHelpers?.has(key))) return;
		const site = flow?.value(value);
		if (!site?.instances || site.open || site.isMixed || site.records || site.literals || site.results || site.typed) return;
		const owner = classAround(value), types = owner ? [] : typesOf(value);
		// A script can call a method on any object.
		if (owner ? hasScripts : !types) return;
		const { rows, sets } = rowsOf(site), own = owner && layout(owner);
		if (!rows || owner && !own) return;
		const shown = families?.derived && !hasScripts ? types.map(classOf) : [];
		const found = own ? rows.filter(([row]) => isBelow(row, own)) : shown.length && shown.every(node => node) ?
			rows.filter(([, node]) => shown.some(item => below(item).has(node) || families.looksLike(node, item))) : rows;
		const key = found.map(item => rows.indexOf(item)).join();
		if (!sets.has(key)) sets.set(key, found.length && found.length <= MAX_RECEIVER_TABLES ? found.map(([row]) => row.members).reduce(common) : undefined);
		const members = sets.get(key);
		if (members) for (const key of keys) followed.add(key);
		return members;
	};
}
