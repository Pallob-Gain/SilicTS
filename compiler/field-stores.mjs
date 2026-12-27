// SilicTS search for the values that a program stores into existing records. Project license not selected.
import ts from 'typescript';

const unwrap = node => { while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression; return node; };
const arms = value => value.kind === 'union' ? value.items : [value];
const scalars = new Map([['native', 'number'], ['void', 'undefined'], ...['number', 'string', 'boolean', 'bigint', 'null', 'undefined'].map(kind => [kind, kind])]);
const kindOf = item => scalars.get(item.kind) ?? (['array', 'tuple'].includes(item.kind) ? 'object' : item.kind !== 'object' ? 'any' : item.type?.getCallSignatures().length ? 'function' : 'object');

/**
 * A field keeps the value of its literal until the program stores another one.
 * This class lists the kinds of values that all stores of the program put into
 * a field of a name. A store into a class instance does not reach a record.
 */
export class FieldStores {
	#found;
	constructor(types) { this.types = types; this.checker = types.checker; }
	/** Whether a store can put this value into a field of an existing record. */
	holds(name, item) { return this.#has(name, kindOf(item)); }
	/** Whether anything stores into this field. */
	any(name) { return this.#kinds(name).size > 0 || this.#kinds().size > 0; }
	#has(name, kind) { return [this.#kinds(name), this.#kinds()].some(kinds => kinds.has('any') || kinds.has(kind)); }
	#kinds(name) {
		if (!this.#found) {
			this.#found = new Map();
			for (const file of this.types.files) if (!file.isDeclarationFile) this.#visit(file);
		}
		return this.#found.get(name) ?? new Set();
	}
	#add(name, value) {
		const kinds = this.#found.get(name) ?? new Set();
		this.#found.set(name, kinds);
		for (const item of arms(value)) kinds.add(kindOf(item));
	}
	#typeAt(node) { return this.types.type(this.checker.getTypeAtLocation(node)); }
	// A call can put a null into x after if (x !== null). TypeScript does not show it in r.v = x.
	#valueOf(node) { return this.types.union([this.#typeAt(node), ...this.types.narrowing?.hiddenTypes(node).map(type => this.types.type(type)) ?? []]); }
	#visit(node) {
		if (ts.isBinaryExpression(node)) {
			const { kind } = node.operatorToken, { SyntaxKind: Kind } = ts;
			if (kind >= Kind.FirstAssignment && kind <= Kind.LastAssignment)
				this.#store(node.left, [Kind.EqualsToken, Kind.BarBarEqualsToken, Kind.AmpersandAmpersandEqualsToken, Kind.QuestionQuestionEqualsToken].includes(kind) ? node.right : node);
		} else if (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) this.#store(node.operand);
		else if (ts.isDeleteExpression(node)) this.#place(unwrap(node.expression), { kind: 'undefined' });
		else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) this.#store(node.initializer);
		else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'assign') for (const source of node.arguments.slice(1)) this.#copy(source);
		ts.forEachChild(node, item => this.#visit(item));
	}
	// A pattern gives each target a value of the type that the target declares.
	#store(target, value) {
		target = unwrap(target);
		if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) return this.#store(target.left);
		if (ts.isSpreadElement(target)) return this.#store(target.expression);
		if (ts.isArrayLiteralExpression(target)) return target.elements.forEach(item => this.#store(item));
		if (ts.isObjectLiteralExpression(target)) return target.properties.forEach(item => {
			if (ts.isPropertyAssignment(item)) this.#store(item.initializer);
			else if (ts.isSpreadAssignment(item)) this.#store(item.expression);
		});
		this.#place(target, () => value ? this.#valueOf(value) : this.#typeAt(target));
	}
	#place(target, value) {
		if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return;
		// Nothing but a record can be the record of a literal. The number of an element names no field.
		const isOther = item => ['array', 'tuple'].includes(item.kind) || item.nativeOrigin || item.classType || item.type && this.checker.getIndexInfosOfType(item.type).length > 0;
		// The this of a class is a type parameter.
		const own = item => item.kind === 'parameter' && item.type?.isThisType ? this.types.type(this.checker.getBaseConstraintOfType(item.type)) : item;
		if (arms(this.#typeAt(target.expression)).map(own).every(isOther)) return;
		if (typeof value === 'function') value = value();
		if (ts.isPropertyAccessExpression(target)) return this.#add(target.name.text, value);
		const keys = arms(this.#typeAt(target.argumentExpression));
		for (const name of keys.every(item => item.literal !== undefined) ? keys.map(item => String(item.literal)) : [undefined]) this.#add(name, value);
	}
	// Object.assign stores each field of its sources.
	#copy(source) {
		if (ts.isObjectLiteralExpression(source)) for (const item of source.properties) if (item.name && (item.initializer || ts.isShorthandPropertyAssignment(item))) this.#add(ts.isComputedPropertyName(item.name) ? undefined : item.name.text, this.#valueOf(item.initializer ?? item.name));
		const type = !ts.isSpreadElement(source) && this.checker.getTypeAtLocation(source);
		for (const item of type ? type.isUnion() ? type.types : [type] : [undefined]) {
			if (!item || !(item.flags & ts.TypeFlags.Object) || this.checker.getIndexInfosOfType(item).length) this.#add(undefined, { kind: 'any' });
			else for (const field of item.getProperties()) this.#add(field.name, this.types.type(this.checker.getTypeOfSymbol(field)));
		}
	}
}
