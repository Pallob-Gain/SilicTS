// SilicTS direct fields of records from object literals. Project license not selected.
import ts from 'typescript';
import { patternSlots } from './container-flow.mjs';
import { literalKey } from './crowded-records.mjs';
import { fitsRecordBody, recordFields } from './records.mjs';

const K = ts.SyntaxKind, REFERENCE = 13;
// The most fields that a record gets because another record of the site has them. Each one takes memory.
const ADDED_FIELDS = 4, MAX_FIELDS = 64;

const isWrite = access => ts.isAssignmentTarget(access);
const STORES = new Set([K.EqualsToken, K.QuestionQuestionEqualsToken, K.BarBarEqualsToken, K.AmpersandAmpersandEqualsToken]);
/** Whether the access can store a number without a number in the field before. `r.n += 1` reads it first. */
const isPlainStore = access => isWrite(access) && !(ts.isPrefixUnaryExpression(access.parent) || ts.isPostfixUnaryExpression(access.parent) ||
	ts.isBinaryExpression(access.parent) && access.parent.left === access && !STORES.has(access.parent.operatorToken.kind));
const isKey = key => !!key && key.isWellFormed() && key !== '__proto__';
/**
 * Whether the type of the receiver or pattern leaves out each class object, tuple and
 * text that can meet the records. An ordinary read finds a member in these,
 * and a direct one stops the program. Each value has all required members of
 * every type that shows it.
 */
function showsRecord(compiler, site, receiver) {
	const { checker } = compiler, owners = (site.classObjects ?? []).map(decl => {
		const type = checker.getTypeOfSymbolAtLocation(compiler.resolveSymbol(decl.name), decl);
		return name => !!checker.getPropertyOfType(type, name);
	});
	if (site.hasTuple) owners.push(name => name in [] || /^\d+$/.test(name));
	if (compiler.machine.report.hidesText) owners.push(name => name in String.prototype);
	const isOther = type => type.isUnion() ? type.types.some(isOther) : owners.some(owns =>
		checker.getPropertiesOfType(checker.getApparentType(type)).every(member => member.flags & ts.SymbolFlags.Optional || owns(member.name)));
	return !owners.length || !isOther(checker.getNonNullableType(checker.getTypeAtLocation(receiver)));
}
/**
 * Whether `a?.n` reads an optional field. Its type does not tell whether the
 * a or the n is missing, so this read finds undefined in a record without n.
 */
function isOptionalRead(checker, access, key) {
	const field = ts.isOptionalChain(access) && checker.getPropertyOfType(checker.getNonNullableType(checker.getTypeAtLocation(access.expression)), key);
	return !!field && (field.flags & ts.SymbolFlags.Optional) !== 0;
}
const isScript = node => (node.flags & ts.NodeFlags.JavaScriptFile) !== 0;

/**
 * Give the records of object literals direct fields wherever lists, fields and
 * helpers hold them. One site of the container flow has every literal whose
 * record can meet there, and nothing else can add a value to a closed site.
 *
 * The literals can differ. A field that holds a number in one record and null
 * in another one gets a slot for any value. If nothing lists the keys of the
 * records (`visible`), all of them have the same order, and a missing key is a
 * slot with undefined. Otherwise each record keeps its own keys and order. An
 * access finds its field by name, so it only needs one in every record.
 *
 * A field that some records lack can also be a number. A read of a number
 * stops the program if the field is missing, with and without a direct
 * access. Such a field needs no slot in the other records.
 *
 * An empty literal, as in `(options: Options = {})`, is a record that lacks
 * every field.
 *
 * `orders` gets each literal of a site. Its value tells for each field of the
 * layout which property of the literal it holds, or -1 for a missing one. It
 * is undefined if the layout has exactly the properties. `loose` gets the
 * fields of a literal that have a slot for any value but hold no reference.
 */
export function literalRecords(compiler, sites, { fields, slots: patternReads, loose, layouts, orders, sealed, isTaken, checkField: check, checkSlot, reserve, keyOf, outer }) {
	for (const site of sites) {
		const { records, accesses = [] } = site;
		if (!records || site.open || site.instances || site.literals || site.results || site.typed || isTaken(records, accesses) ||
			records.some(node => compiler.closedHelpers?.has(literalKey(node)))) continue;
		const shapes = records.map(node => node.properties.length ? recordFields(compiler, node, true, true) : []);
		if (!shapes.every(Boolean)) continue;
		const uses = new Map(), keys = new Map();
		for (const access of accesses) uses.set(keyOf(access), [...uses.get(keyOf(access)) ?? [], access]);
		if ([...uses].some(([key, found]) => !isKey(key) && found.some(access => isWrite(outer(access))))) continue;
		for (const [key, kind] of shapes.flat()) keys.set(key, [...keys.get(key) ?? [], kind]);
		// A store can add a key that no literal has.
		for (const [key, found] of uses) if (!keys.has(key) && found.some(access => isWrite(outer(access)))) keys.set(key, []);
		if (!keys.size) continue;
		const others = new Set(accesses.filter(access => !showsRecord(compiler, site, access.expression)));
		const checkField = (access, ...field) => !others.has(access) && check(access, ...field);
		const kinds = new Map(), direct = new Map(), wanted = [], missing = new Set(), scripts = records.some(isScript) || accesses.some(isScript);
		for (const [key, found] of keys) {
			const all = uses.get(key) ?? [], fits = kind => all.filter(access => checkField(access, key, kind, true));
			let kind = found.length && found.every(kind => kind === found[0]) ? found[0] : REFERENCE;
			if (kind !== REFERENCE && all.some(access => isWrite(outer(access)) && !checkField(access, key, kind, true))) kind = REFERENCE;
			if (found.length < shapes.length) {
				missing.add(key);
				if (kind !== REFERENCE && (scripts || fits(kind).length < all.length ||
					all.some(access => isPlainStore(outer(access)) || isOptionalRead(compiler.checker, access, key)))) kind = REFERENCE;
				if (kind === REFERENCE && all.length) wanted.push([key, all]);
			}
			kinds.set(key, kind);
			direct.set(key, fits(kind));
		}
		// The most used ones first.
		const extra = shapes.map(() => 0), slots = new Set();
		if (!site.visible) for (const [key, all] of wanted.sort(([, left], [, right]) => right.length - left.length)) {
			const without = [...shapes.keys()].filter(i => !shapes[i].some(([own]) => own === key));
			if (without.some(i => extra[i] === ADDED_FIELDS || shapes[i].length + extra[i] === MAX_FIELDS)) continue;
			for (const i of without) extra[i]++;
			slots.add(key);
			missing.delete(key);
		}
		// A store of another key gives a record a table without slots for
		// references. The numbers in it stay direct.
		const isStable = [...missing].every(key => kinds.get(key) !== REFERENCE || !uses.get(key)?.some(access => isWrite(outer(access))));
		for (const key of keys.keys()) if (kinds.get(key) === REFERENCE && (missing.has(key) || !isStable)) direct.delete(key);
		const order = [...keys.keys()], plans = shapes.map(shape => {
			const own = shape.map(([key]) => key), names = site.visible ? own : order.filter(key => own.includes(key) || slots.has(key));
			return { shape: names.map(key => [key, kinds.get(key)]), order: names.every((key, i) => key === own[i]) ? undefined : names.map(key => own.indexOf(key)) };
		});
		if (!plans.every(({ shape }) => !shape.length || fitsRecordBody(shape, 0))) continue;
		const reserved = plans.map(({ shape }) => !shape.length || reserve(shape));
		if (!reserved.every(Boolean)) continue;
		for (const [i, node] of records.entries()) {
			// An empty literal without a slot stays an ordinary object.
			if (!plans[i].shape.length) continue;
			layouts.set(node, reserved[i]);
			orders.set(node, plans[i].order);
		}
		for (const [i, node] of records.entries()) {
			const own = new Map(shapes[i]);
			loose.set(node, new Set(plans[i].shape.flatMap(([key, kind]) => kind === REFERENCE && own.get(key) !== REFERENCE ? [key] : [])));
		}
		const isMixed = (key, kind) => kind === REFERENCE && (slots.has(key) || keys.get(key).some(kind => kind !== REFERENCE));
		// A pattern can have a default for a missing key, so each record needs the field.
		const taken = (site.patterns ?? []).flatMap(patternSlots);
		if (!site.isMixed) for (const [slot, key] of taken) {
			const kind = kinds.get(key);
			if (kind && !missing.has(key) && (kind !== REFERENCE || isStable) && checkSlot(slot, kind) &&
				showsRecord(compiler, site, slot.parent)) patternReads.set(slot, { key, kind, isMixed: isMixed(key, kind) });
		}
		let count = 0;
		for (const [key, found] of direct) for (const access of found) {
			const kind = kinds.get(key);
			fields.set(access, { key, kind, isMixed: isMixed(key, kind) });
			count++;
		}
		if (!site.general && !missing.size && count === accesses.length && taken.every(([slot]) => patternReads.has(slot)) && [...kinds.values()].every(kind => kind !== REFERENCE))
			for (const node of records) sealed.add(node);
	}
}
