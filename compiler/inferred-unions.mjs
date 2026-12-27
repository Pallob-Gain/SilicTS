// SilicTS proof for stores into records whose union type comes from object literals. Project license not selected.
import ts from 'typescript';
import { isAdded } from './numeric-constructors.mjs';

const arms = type => type.isUnion() ? type.types : [type];
const unwrap = node => { while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression; return node; };
const outer = node => { while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isAsExpression(node.parent) || ts.isSatisfiesExpression(node.parent)) node = node.parent; return node; };
// The number rules write the types of some literals into the program.
const literalOf = type => {
	const symbol = type?.symbol, node = ['__object', '__type'].includes(symbol?.escapedName) && symbol.declarations?.length === 1 && symbol.declarations[0];
	return node && (ts.isObjectLiteralExpression(node) || ts.isTypeLiteralNode(node) && isAdded(node)) ? symbol : undefined;
};
// The program reaches such a value through a name or a place, and each part of it is an expression of its own.
const isNew = node => ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isConditionalExpression(node);

/**
 * const rows = [{ v: 1 }, { v: null }] gives each record the type { v: i32 } | { v: null },
 * although the program wrote no such type. rows[0].v = null is correct if no name
 * knows this record as a { v: i32 } alone. This class looks for such a name.
 */
export class InferredUnions {
	#links = new Map(); #stores = []; #found; #shown = new Map(); #open = [];
	constructor(types) { this.types = types; this.checker = types.checker; }
	/** Whether the program wrote no type for this record. */
	isInferred(item) { return item.kind === 'object' && !!literalOf(item.type); }
	/** Remembers the other type under which an existing record is known. */
	link(source, target) {
		if (source.kind !== 'object' || target.kind !== 'object' || source.type?.symbol === target.type?.symbol) return;
		for (const [own, other] of [[source, target], [target, source]]) {
			const literal = literalOf(own.type);
			if (literal) this.#links.set(literal, (this.#links.get(literal) ?? new Set()).add(other));
		}
	}
	/** A store that is correct if no name shows one of these records alone. The answer needs all links. */
	later(store) { this.#stores.push(store); }
	/** Reports each store that another name can see. */
	settle(report) { for (const store of this.#stores) if (this.#isSeen(store)) report(store); }
	#isSeen({ records, owner, key, accepts, taking, differs }) {
		const isCovered = item => { const field = key === undefined ? undefined : this.types.property(item, key); return !!field && accepts(item); };
		const field = key !== undefined && this.checker.getPropertyOfType(owner, key), declared = field && this.checker.getTypeOfSymbol(field);
		// The names of a list that a call or a pattern made show other symbols than its literals.
		const shown = arms(owner).filter(type => literalOf(type)), of = isTaking => shown.filter(type => isCovered(this.types.type(type)) === isTaking).map(literalOf);
		const literals = new Set([...records.map(record => literalOf(record.type)), ...of(false)]);
		for (const literal of literals) {
			for (const other of this.#links.get(literal) ?? []) {
				const symbol = literalOf(other.type);
				if (symbol) literals.add(symbol);
				else if (!isCovered(other) && (key === undefined || !!this.types.property(other, key))) return true;
			}
			for (const [group, nodes] of this.#uses(literal)) {
				if (group && arms(group).some(type => type.flags & ts.TypeFlags.Object && isCovered(this.types.type(type)))) continue;
				if (nodes.some(node => !this.#isHarmless(node, key, declared))) return true;
			}
		}
		if (!differs) return false;
		// The new null of an { e: 'bad', n: null } makes a test of e show it as an { e: null, n: i32 }.
		const takers = new Set([...taking.map(record => literalOf(record.type)), ...of(true)]);
		for (const literal of takers) {
			for (const other of this.#links.get(literal) ?? []) if (literalOf(other.type)) takers.add(literalOf(other.type));
			for (const [group, nodes] of this.#uses(literal)) {
				if (group && arms(group).some(type => literals.has(literalOf(type)))) continue;
				const isSafe = (name, access) => {
					const field = differs(name) && this.checker.getPropertyOfType(owner, name);
					return !differs(name) || !!field && !!this.types.narrowing?.isTested(access, this.checker.getTypeOfSymbol(field));
				};
				if (nodes.some(node => !this.#isHarmless(node, key, declared, isSafe))) return true;
			}
		}
		return false;
	}
	// isSafe tells for a record that takes the value which fields keep their types.
	#isHarmless(node, key, declared, isSafe) {
		if (isNew(unwrap(node))) return true;
		const access = outer(node).parent;
		if (!(ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) || unwrap(access.expression) !== unwrap(node)) return false;
		// The length of a list says nothing about its records. The type of any other member names them again.
		if (!literalOf(this.checker.getNonNullableType(this.checker.getTypeAtLocation(node)))) return true;
		const argument = ts.isElementAccessExpression(access) && this.checker.getTypeAtLocation(access.argumentExpression);
		const name = !argument ? access.name.text : argument.isStringLiteral() || argument.isNumberLiteral() ? String(argument.value) : undefined;
		if (name === undefined || key === undefined) return false;
		if (isSafe) return name === key || isSafe(name, access);
		if (name !== key) return true;
		const place = outer(access), { parent } = place;
		if (ts.isBinaryExpression(parent) && parent.left === place && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return true;
		return !!declared && !!this.types.narrowing?.isTested(access, declared);
	}
	// The unions, or nothing for a type of its own, in which the program shows the record of a literal.
	#uses(literal) {
		if (!this.#found) {
			this.#found = new Map();
			const visit = node => {
				if (ts.isTypeNode(node)) return;
				if (ts.isExpression(node) && !(ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) this.#add(node);
				ts.forEachChild(node, visit);
			};
			for (const file of this.types.files) if (!file.isDeclarationFile) visit(file);
		}
		return this.#found.get(literal) ?? new Map();
	}
	#add(node) {
		for (const [literal, groups] of this.#records(this.checker.getTypeAtLocation(node))) {
			const uses = this.#found.get(literal) ?? new Map();
			this.#found.set(literal, uses);
			for (const group of groups) uses.set(group, [...uses.get(group) ?? [], node]);
		}
	}
	// A type can hold the record in a list, a field, a Promise or a function as well.
	#records(type) {
		const known = this.#shown.get(type);
		if (known) return known;
		const result = new Map(), add = (literal, group) => result.set(literal, (result.get(literal) ?? new Set()).add(group));
		this.#shown.set(type, result);
		const inner = part => { for (const [literal, groups] of this.#records(part)) for (const group of groups) add(literal, group); };
		if (type.isUnionOrIntersection()) {
			const literals = type.isUnion() ? type.types.filter(literalOf) : [];
			for (const part of type.types) if (literals.includes(part)) add(literalOf(part), type); else inner(part);
			// rows[1].p shows the p of every record of the list.
			for (const name of new Set(literals.flatMap(part => part.getProperties().map(field => field.name)))) {
				const fields = literals.map(part => this.checker.getPropertyOfType(part, name)).filter(Boolean).map(field => this.checker.getTypeOfSymbol(field));
				if (fields.length === literals.length) inner(this.checker.getUnionType(fields)); else fields.forEach(inner);
			}
			for (const part of literals) for (const info of this.checker.getIndexInfosOfType(part)) inner(info.type);
		} else if (type.flags & ts.TypeFlags.Object) {
			// type D<T> = { next: D<T[]> } has no end. Its second level shows nothing new.
			const isOpen = this.#open.filter(symbol => symbol === type.symbol).length > 1;
			if (isOpen && !(type.objectFlags & ts.ObjectFlags.Reference)) return result;
			this.#open.push(type.symbol);
			const literal = literalOf(type);
			if (literal) add(literal, undefined);
			if (type.objectFlags & ts.ObjectFlags.Reference) this.checker.getTypeArguments(type).forEach(inner);
			else if (type.objectFlags & ts.ObjectFlags.Anonymous) this.#fields(type, inner);
			for (const signature of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
				if (type.objectFlags & ts.ObjectFlags.Reference) break;
				inner(signature.getReturnType());
				for (const parameter of signature.getParameters()) inner(this.checker.getTypeOfSymbol(parameter));
			}
			this.#open.pop();
		}
		return result;
	}
	#fields(type, inner) {
		for (const field of type.getProperties()) inner(this.checker.getTypeOfSymbol(field));
		for (const info of this.checker.getIndexInfosOfType(type)) inner(info.type);
	}
}
