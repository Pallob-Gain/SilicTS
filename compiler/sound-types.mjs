// SilicTS compile-time effective types and sound assignability. Project license not selected.
import ts from 'typescript';
import { defaultFirmwareCore } from '../hardware/cores.mjs';
import { contextualType, recordPlace, targetType } from './contextual-types.mjs';
import { numericRepresentation } from './numeric-representation.mjs';
import { PrimitiveLanguage } from './primitives.mjs';
import { isProjected, namesHidden } from './numeric-constructors.mjs';
import { NewValues } from './new-values.mjs';
import { InferredUnions } from './inferred-unions.mjs';
import { fixedMember, mayWriteMethod } from './sound-methods.mjs';
import { isList, readsLength } from './length-keys.mjs';
import { isChainReceiver } from './optional-types.mjs';
import { isScriptRead } from './script-numbers.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const nativeNames = new Set(['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'f32', 'f64', 'usize', 'isize']);
const arithmetic = new Set([ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
	ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.BarToken,
	ts.SyntaxKind.CaretToken, ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken]);
// The initializer or body says what such a declaration holds.
// A JavaScript declaration has its type in a comment.
const writtenType = declaration => declaration.type ?? (ts.isInJSFile(declaration) ? ts.isFunctionLike(declaration) ? ts.getJSDocReturnType(declaration) : ts.getJSDocType(declaration) : undefined);
const isUntyped = declaration => !writtenType(declaration) || namesHidden(writtenType(declaration));
// The machine type of a described number. An f64 is a plain TypeScript number.
const storageOf = part => part.kind === 'native' ? part.name : 'f64';
// The enumeration of Mode.Fast names its storage, also where TypeScript shows only the member.
const isEnumerated = part => !!part.enumeration || !!(part.type?.flags & ts.TypeFlags.EnumLike);
// The value of on ? 0 : 2 or on ? 2 : null, whose storage only the numeric pass knows.
const isPlainNumber = value => (parts => parts.some(part => part.kind === 'number') &&
	parts.every(part => part.kind === 'number' ? !isEnumerated(part) : part.kind === 'null' || part.kind === 'undefined'))(value.kind === 'union' ? value.items : [value]);
const readonly = declaration => declaration?.modifiers?.some(item => item.kind === ts.SyntaxKind.ReadonlyKeyword) ?? false;
/** The T of an Awaited<T> that TypeScript cannot resolve, also of the inner part of an Awaited<Promise<T>>. */
export const awaitedOperand = (type, isOwn) => {
	const node = type.flags & ts.TypeFlags.Conditional && type.root?.node, owner = node && (ts.isConditionalTypeNode(node.parent) ? node.parent.parent : node.parent);
	return owner && ts.isTypeAliasDeclaration(owner) && owner.name.text === 'Awaited' && isOwn(owner.symbol) ? type.checkType : undefined;
};
const unwrap = node => { while (node && ts.isParenthesizedExpression(node) && !isScriptRead(node)) node = node.expression; return node; };
const stores = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);
const scalars = new Set(['native', 'number', 'string', 'boolean', 'bigint', 'symbol', 'null', 'undefined', 'void', 'never']);
// Whether a function type such as (x: T) => x is S tests its value for this S.
const namesTested = (type, name) => ts.isTypePredicateNode(type) ? !!type.type && ts.isTypeReferenceNode(type.type) && type.type.typeName.getText() === name : !!ts.forEachChild(type, item => namesTested(item, name));
const normalPath = path => resolve(path).replace(/\\/g, '/').toLowerCase();

export const DISJOINT = 'native numeric kinds are disjoint: ';

export class SoundTypes {
	constructor(checker, options = {}) {
		this.checker = checker;
		this.machine = options.machineReport;
		const pointer = options.pointer ?? this.machine?.pointer ?? defaultFirmwareCore.numeric.pointerBits;
		this.literalLanguage = new PrimitiveLanguage({ checker, pointer, sdk: true, fail: (_node, message) => { throw new Error(message); } });
		this.primitiveFile = normalPath(options.primitiveFile ?? fileURLToPath(new URL('../sdk/primitives.d.ts', import.meta.url)));
		this.trustedIntrinsics = options.trustedIntrinsics ?? new Map();
		this.workerContracts = new WeakMap(); this.newRecords = new WeakMap();
		this.newValues = new NewValues(this);
		this.inferred = new InferredUnions(this);
		this.promised = new Map(); this.delivered = new Set();
		this.typeCache = new Map(); this.boundTypeCache = new WeakMap(); this.typeDepth = 0; this.expressionCache = new Map(); this.inProgress = new Set();
	}
	isScalar(value) {
		return scalars.has(value.kind);
	}
	symbol(node) {
		if(!node)return undefined;
		let result = ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent) &&
			node.parent.name === node ? this.checker.getShorthandAssignmentValueSymbol(node.parent) :
			this.checker.getSymbolAtLocation(node);
		if (result?.flags & ts.SymbolFlags.Alias) result = this.checker.getAliasedSymbol(result);
		return result;
	}
	intrinsic(nodeOrSymbol, kind) {
		const symbol = nodeOrSymbol?.escapedName !== undefined ? nodeOrSymbol : this.symbol(nodeOrSymbol);
		let entry = this.trustedIntrinsics.get(symbol);
		if(!entry && symbol?.declarations?.length) { const entries=symbol.declarations.map(declaration=>declaration.name && this.trustedIntrinsics.get(this.symbol(declaration.name))); if(entries.every(item=>item && item.kind===entries[0].kind && item.representation===entries[0].representation)) entry=entries[0]; }
		return kind ? entry?.kind === kind : entry;
	}
	isPrimitiveSymbol(symbol) {
		return symbol?.declarations?.some(node => normalPath(node.getSourceFile().fileName) === this.primitiveFile) ?? false;
	}
	nativeLiteral(node, name) {
		let expression = unwrap(node);
		if (ts.isPrefixUnaryExpression(expression) && [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(expression.operator)) expression = unwrap(expression.operand);
		if (!ts.isNumericLiteral(expression)) return false;
		try { return this.literalLanguage.constantValue(node, this.literalLanguage.nameKind(name)) !== undefined; } catch { return false; }
	}
	nativeKind(type) {
		if (this.isPrimitiveSymbol(type?.aliasSymbol) && nativeNames.has(type.aliasSymbol.name)) return type.aliasSymbol.name;
		if (type?.isIntersection()) {
			for (const property of type.getProperties()) {
				if (!this.isPrimitiveSymbol(property) || !property.name.includes('__silictsNumericKind')) continue;
				const brand = this.checker.getTypeOfSymbolAtLocation(property, property.valueDeclaration ?? property.declarations[0]);
				const alternatives = (brand.isUnion() ? brand.types : [brand]).filter(item => !(item.flags & ts.TypeFlags.Undefined));
				if (alternatives.length === 1 && nativeNames.has(alternatives[0].value)) return alternatives[0].value;
			}
		}
	}
	// The Awaited<T> of a call such as later(rows), whose T is not a Promise, is that T. Promise.race() of a Promise<T>[] shows the inner part of Awaited<Promise<T>>.
	#isAwaited(type) { return !!awaitedOperand(type, symbol => this.intrinsic(symbol, 'declaration')); }
	// A function with a Promise<T> as a parameter gets a T from it. No Promise delivers another Promise, so no call may give one to this T.
	#isDelivered({ aliasSymbol, checkType: type }) {
		if (this.#isAwaited(type)) return this.#isDelivered(type);
		const owner = type.flags & ts.TypeFlags.TypeParameter && type.symbol?.declarations?.length === 1 && type.symbol.declarations[0].parent;
		if (!owner || ts.isInferTypeNode(owner) || ts.isMappedTypeNode(owner)) return false;
		if (!this.promised.has(type)) {
			const names = node => ts.isTypeReferenceNode(node) && node.typeArguments?.length === 1 && this.intrinsic(node.typeName, 'promise') && this.checker.getTypeFromTypeNode(node.typeArguments[0]) === type ||
				// The result of async get(): Promise<T> says nothing about the T that it awaits.
				!!ts.forEachChild(node, child => !(child === node.type && node.body && ts.isFunctionLike(node)) && names(child));
			this.promised.set(type, names(owner));
		}
		if (!aliasSymbol) this.promised.set(type, true);
		if (this.promised.get(type)) this.delivered.add(type);
		return this.promised.get(type);
	}
	#isKnown(value) {
		if (value.kind === 'union') return value.items.every(item => this.#isKnown(item));
		return !['parameter', 'unresolved', 'pending', 'any', 'unknown'].includes(value.kind) && !value.parts && (!this.isPromise(value) || !!value.args[0] && this.#isKnown(value.args[0]) && !this.isPromise(value.args[0]));
	}
	type(type, substitutions = new Map()) {
		if (this.typeDepth >= 32) return { kind: 'unresolved', type };
		this.typeDepth++;
		try {
		if (!type) return { kind: 'unknown' };
		if (substitutions.has(type)) return substitutions.get(type);
		// The checker can leave a conditional alias on an uninstantiated
		// method even when we know its receiver's exact numeric argument.
		// Prove T extends U ? T : ... only for an unchanged, concrete T.
		// Never substitute a widened number or a structurally forged view.
		if (type.flags & ts.TypeFlags.Conditional) {
			const actual = substitutions.get(type.checkType);
			// The generated SDK's __silictsNumericValue<T> preserves every
			// concrete branded scalar. A converted literal may have its
			// machine kind but no corresponding branded TypeScript node.
			if (this.machine && actual?.kind === 'native' && nativeNames.has(actual.name) &&
				type.aliasSymbol?.name === '__silictsNumericValue' && this.intrinsic(type.aliasSymbol, 'declaration') &&
				type.aliasTypeArguments?.length === 1 && type.aliasTypeArguments[0] === type.checkType) return this.storing(actual); // state(0) can store any i32.
			const { checkType, node } = type.root;
			if ((actual?.kind === 'native' || actual?.nativeOrigin === 'PackedArray' && actual.args?.[0]?.kind === 'native')
				&& actual.type && actual === this.type(actual.type)
				&& (checkType.flags & ts.TypeFlags.TypeParameter) && checkType.symbol
				&& ts.isTypeReferenceNode(node.trueType) && !node.trueType.typeArguments
				&& this.symbol(node.trueType.typeName) === checkType.symbol
				&& this.checker.isTypeAssignableTo(actual.type, type.extendsType)) return actual;
		}
		// NoInfer<T> affects inference only. TypeScript represents it as a
		// substitution with the top constraint. Retain T's exact contract.
		if ((type.flags & ts.TypeFlags.Substitution) && (type.constraint?.flags & ts.TypeFlags.Unknown))
			return this.type(type.baseType, substitutions);
		let cache = this.typeCache;
		if (substitutions.size) { cache = this.boundTypeCache.get(substitutions); if (!cache) this.boundTypeCache.set(substitutions, cache = new Map()); }
		if (cache.has(type)) return cache.get(type);
		const result = { kind: 'pending', type };
		cache.set(type, result);
		const flags = type.flags, native = this.nativeKind(type);
		if (native) Object.assign(result, { kind: 'native', name: native });
		else if (flags & ts.TypeFlags.Any) result.kind = 'any';
		else if (flags & ts.TypeFlags.Unknown) result.kind = 'unknown';
		else if (flags & ts.TypeFlags.Never) result.kind = 'never';
		else if (flags & ts.TypeFlags.Void) result.kind = 'void';
		else if (flags & ts.TypeFlags.Undefined) result.kind = 'undefined';
		else if (flags & ts.TypeFlags.Null) result.kind = 'null';
		else if (numericRepresentation(type).like) Object.assign(result, { kind: 'number', literal: type.value });
		else if (flags & ts.TypeFlags.StringLike) Object.assign(result, { kind: 'string', literal: type.value });
		else if (flags & ts.TypeFlags.BooleanLike) Object.assign(result, { kind: 'boolean', literal: ['true','false'].includes(type.intrinsicName)?type.intrinsicName:undefined });
		else if (flags & ts.TypeFlags.BigIntLike) result.kind = 'bigint';
		else if (flags & ts.TypeFlags.ESSymbolLike) result.kind = 'symbol';
		else if (type.isUnion()) Object.assign(result, { kind: 'union', items: type.types.map(item => this.type(item, substitutions)) });
		else if (flags & ts.TypeFlags.IndexedAccess) {
			const object=this.type(type.objectType,substitutions),index=this.type(type.indexType,substitutions),resolved=this.indexedType(object,index);
			Object.assign(result,resolved ?? {kind:'unresolved',symbol:type.aliasSymbol,args:(type.aliasTypeArguments ?? []).map(item=>this.type(item,substitutions)),indexed:true,object,index});
		}
		else if (this.#isAwaited(type) && this.#isKnown(this.type(type.checkType, substitutions))) {
			const settled = this.promiseValue(this.type(type.checkType, substitutions));
			cache.set(type, settled);
			return settled;
		}
		else if (this.#isAwaited(type) && this.#isDelivered(type)) {
			const settled = this.type(type.checkType, substitutions);
			cache.set(type, settled);
			return settled;
		}
		else if (flags & ts.TypeFlags.Conditional) Object.assign(result, {kind:'unresolved', symbol:type.aliasSymbol, args:(type.aliasTypeArguments ?? []).map(item => this.type(item, substitutions)), indexed: !!(flags & ts.TypeFlags.IndexedAccess), object: type.objectType && this.type(type.objectType, substitutions), index: type.indexType && this.type(type.indexType, substitutions)});
		else if (flags & ts.TypeFlags.TypeParameter) Object.assign(result, { kind: 'parameter', constraint: this.type(this.checker.getBaseConstraintOfType(type), substitutions) });
		else if (this.checker.isArrayType(type) || this.checker.isTupleType(type)) {
			const args = this.checker.getTypeArguments(type);
			Object.assign(result, { kind: this.checker.isTupleType(type) ? 'tuple' : 'array',
				items: args.map(item => this.type(item, substitutions)), substitutions,
				readonly: !!type.target?.readonly || type.symbol?.name === 'ReadonlyArray', rest: type.target?.elementFlags?.some(flag => flag & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic)) ?? false });
		} else {
			const target = type.target ?? type;
			Object.assign(result, { kind: 'object', symbol: target.symbol ?? type.symbol,
				classType: !!(type.objectFlags & ts.ObjectFlags.Class) || !!(target.objectFlags & ts.ObjectFlags.Class),
				args: type.objectFlags & ts.ObjectFlags.Reference ? this.checker.getTypeArguments(type).map(item => this.type(item, substitutions)) : [],
				substitutions });
			const native = this.trustedIntrinsics.get(result.symbol);
			if (native?.kind === 'native-type') result.nativeOrigin = native.representation;
			if (type.isIntersection()) { result.parts = type.types.map(item => this.type(item, substitutions)); const origins = [...new Set(result.parts.map(item => item.nativeOrigin).filter(Boolean))]; if (origins.length === 1) result.nativeOrigin = origins[0]; }
		}
		return result;
		} finally { this.typeDepth--; }
	}
	indexedType(object,index) {
		if(index.kind==='union'){const items=index.items.map(item=>this.indexedType(object,item));return items.every(Boolean)?this.union(items):undefined;}
		if(object.kind==='union'){const items=object.items.map(item=>this.indexedType(item,index));return items.every(Boolean)?this.union(items):undefined;}
		if(['array','tuple'].includes(object.kind)&&(index.kind==='number'||(this.machine && index.kind==='native' && index.name==='i32')))return this.element(object,index.literal);
		if(object.kind==='object'&&['string','number'].includes(index.kind)&&index.literal!==undefined)return this.property(object,String(index.literal))?.value;
	}
	// A number in a machine type, with the only values that it can have. Without members it can have any value.
	storing({ members: before, ...part }, members) {
		return members?.every(value => !Number.isInteger(value) || Number.isSafeInteger(value)) ? { ...part, members } : part;
	}
	// TypeScript knows the values of a number, and the numeric pass knows its
	// storage. The i32 that TypeScript shows as 1 | 3 has the members 1 and 3,
	// also as an element, a field or a type argument.
	showing(value, shown, seen = new Map()) {
		if (!this.machine || !value || !shown || value === shown) return value;
		if (seen.has(value)) return seen.get(value);
		const arms = item => item.kind === 'union' ? item.items : [item], isNumber = part => part.kind === 'number' || part.kind === 'native';
		const isPlain = part => !isEnumerated(part);
		// The f64 of a converted E.B has the value of that member.
		const every = arms(shown).filter(isNumber), plain = every.filter(isPlain), numbers = plain.length ? plain : every;
		// A type that is already described names its values as the members of its storage.
		const named = numbers.map(part => part.kind === 'native' ? part.members : part.literal === undefined ? undefined : [part.literal]);
		const members = named.every(Boolean) ? [...new Set(named.flat())] : undefined;
		if (value.kind === 'union') {
			seen.set(value, value);
			const items = value.items.map(item => {
				if (isNumber(item)) return this.showing(item, shown, seen);
				const others = arms(shown).filter(part => part.kind === item.kind && part.symbol === item.symbol);
				return others.length === 1 ? this.showing(item, others[0], seen) : item;
			});
			return items.some((item, i) => item !== value.items[i]) ? this.union(items) : value;
		}
		if (value.kind === 'native' || value.kind === 'number' && value.literal === undefined) {
			// The x of modes.filter(m => m !== Mode.Low).map(x => [x, 1] as const) stays a value of this enum.
			const [enumeration, ...others] = plain.length ? [] : new Set(every.map(part => (value.kind === 'native' && isPlain(value) ? this.stored(part, value.name) : part).enumeration));
			if (enumeration && !others.length) return { kind: 'native', name: value.name, enumeration };
			if (!isPlain(value) || !numbers.length || !members && !value.members || value.members?.length === members?.length && members.every(part => value.members.includes(part))) return value;
			return this.storing(value, members);
		}
		if (shown.kind === 'union') {
			const others = shown.items.filter(part => part.kind === value.kind);
			if (others.length !== 1) return value;
			[shown] = others;
		}
		seen.set(value, value);
		const inside = {};
		const list = (items, find) => {
			const next = items.map((item, i) => this.showing(item, find(i), seen));
			return next.some((item, i) => item !== items[i]) ? next : undefined;
		};
		if (value.kind === 'array' && ['array', 'tuple'].includes(shown.kind)) inside.items = list(value.items, () => this.element(shown));
		else if (value.kind === 'tuple' && shown.kind === 'tuple' && !shown.rest) inside.items = list(value.items, i => shown.items[i]);
		else if (value.kind === 'object') {
			if (value.args?.length && value.symbol === shown.symbol && value.args.length === shown.args?.length) inside.args = list(value.args, i => shown.args[i]);
			if (value.fields && shown.type) {
				const names = [...value.fields.keys()], fields = list(names.map(name => value.fields.get(name).value), i => {
					const type = this.checker.getTypeOfPropertyOfType(shown.type, names[i]);
					return type && this.type(type, shown.substitutions);
				});
				if (fields) inside.fields = new Map(names.map((name, i) => [name, { ...value.fields.get(name), value: fields[i] }]));
			}
		}
		for (const key of Object.keys(inside)) if (!inside[key]) delete inside[key];
		return Object.keys(inside).length ? { ...value, ...inside } : value;
	}
	union(items) {
		const flattened = items.flatMap(item => item.kind === 'union' ? item.items : [item]);
		const scalar = (a, b) => a === b || a.kind === b.kind && ['native', 'number', 'string', 'undefined', 'null'].includes(a.kind) && a.name === b.name && a.literal === b.literal &&
			a.enumeration === b.enumeration;
		// Two reads of one Promise describe the same value, so ready ? p : p does not double its description.
		// type Tree = Map<string, Tree> describes itself, so a pair inside of its own comparison counts as equal.
		const keys = item => Object.keys(item).filter(key => key !== 'args' && item[key] !== undefined), open = new Map();
		const inside = (a, b, compare) => {
			const others = open.get(a) ?? new Set();
			if (others.has(b)) return true;
			open.set(a, others.add(b));
			const result = compare();
			others.delete(b);
			return result;
		};
		const same = (a, b) => scalar(a, b) || a.kind === 'object' && b.kind === 'object' && a.args?.length && a.args.length === b.args?.length && a.type === b.type &&
			keys(a).length === keys(b).length && keys(a).every(key => a[key] === b[key]) && inside(a, b, () => a.args.every((arg, i) => same(arg, b.args[i]) || arg.kind === 'union' && b.args[i].kind === 'union' && arg.items.length === b.args[i].items.length && arg.items.every((item, j) => scalar(item, b.args[i].items[j]))));
		const unique = [];
		for (const item of flattened) {
			const at = unique.findIndex(previous => same(previous, item)), found = unique[at];
			if (!found) unique.push(item);
			else if (found.members && found !== item) unique[at] = this.storing(found, item.members && [...new Set([...found.members, ...item.members])]);
		}
		return unique.length === 1 ? unique[0] : { kind: 'union', items: unique };
	}
	receiverDeclaration(declaration) {
		if(!declaration || ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration)) return declaration;
		return this.checker.getTypeAtLocation(declaration).getCallSignatures().map(signature=>signature.declaration).find(item=>item && (ts.isMethodDeclaration(item)||ts.isMethodSignature(item))) ?? declaration;
	}
	needsReceiver(declaration) {
		declaration=this.receiverDeclaration(declaration);
		if (!declaration || !ts.isMethodDeclaration(declaration) && !ts.isMethodSignature(declaration)) return false;
		if (!declaration.body) return true;
		let used = false; const visit = node => { if (node.kind === ts.SyntaxKind.ThisKeyword) used = true; ts.forEachChild(node, visit); }; visit(declaration.body); return used;
	}
	// The type arguments that an instance gives to the class of a member.
	// An initializer such as new Map<int, T>() names the class parameter.
	ownerBindings(description, declaration) {
		const seen = new Set();
		// An interface can extend several others, and one without type parameters has no target.
		const search = (type, bindings) => {
			const target = type?.target ?? (type?.isClassOrInterface() ? type : undefined);
			if (!target || seen.has(target)) return;
			seen.add(target);
			const own = new Map(bindings), args = type.target ? this.checker.getTypeArguments(type) : [];
			for (const [i, parameter] of (target.typeParameters ?? []).entries())
				if (args[i]) own.set(parameter, this.type(args[i], bindings));
			if (type.symbol === declaration.parent?.symbol || type.symbol?.declarations?.includes(declaration.parent)) return own;
			for (const base of target.isClassOrInterface() ? this.checker.getBaseTypes(target) : []) { const found = search(base, own); if (found) return found; }
		};
		return search(description.type, description.substitutions ?? new Map()) ?? description.substitutions ?? new Map();
	}
	property(description, name, at) {
		if (!description || name === undefined) return;
		if (description.fields?.has(name)) return description.fields.get(name);
		if (description.kind === 'union') {
			const fields = description.items.map(item => this.property(item, name, at));
			if (fields.some(item => !item)) return;
			return { value: this.union(fields.map(item => item.value)), readonly: fields.every(item => item.readonly), optional: fields.some(item => item.optional) };
		}
		const symbol = description.type && (this.checker.getPropertyOfType(description.type, name) ?? description.type.getProperties().find(property => property.name === name));
		if (!symbol) return;
		if (name === 'length' && this.checker.isTupleType(this.checker.getBaseConstraintOfType(description.type) ?? description.type)) {
			// The length is an int with a value that TypeScript already knows.
			const { literal } = this.type(this.checker.getTypeOfPropertyOfType(description.type, name));
			return { value: this.storing({ kind: 'native', name: 'i32' }, literal === undefined ? undefined : [literal]), readonly: true, symbol };
		}
		const declarations = symbol.declarations ?? [], declaration = symbol.valueDeclaration ?? declarations[0] ?? at;
		const getter = declarations.find(ts.isGetAccessorDeclaration), setter = declarations.find(ts.isSetAccessorDeclaration);
		const shown = this.type(this.checker.getTypeOfPropertyOfType(description.type,name) ?? this.checker.getTypeOfSymbolAtLocation(symbol,at ?? declaration),description.substitutions);
		let value = shown;
		// An inherited method names the T of its own class.
		if (declaration && ts.isMethodDeclaration(declaration) && isUntyped(declaration) && description.type?.symbol !== declaration.parent.symbol && value.kind === 'object')
			value = { ...value, substitutions: this.ownerBindings(description, declaration) };
		// The n of stateObject({ n: 1 }) is a State. TypeScript names the 1 as its declaration.
		const isOther = (symbol.links?.checkFlags ?? symbol.checkFlags) & ts.CheckFlags.Mapped && !['number', 'native'].includes(value.kind);
		if (getter && isUntyped(getter)) { const inferred = this.returns(getter, description.substitutions); if (inferred && this.containsNative(inferred)) value = this.alias(inferred); }
		else if (declaration && !declaration.type && declaration.initializer && !isOther) {
			// The declared field storage survives TS widening of a numeric
			// initializer. This includes private fields and auto-accessors.
			const width = ts.isPropertyDeclaration(declaration) && this.machine?.bindings.get(declaration);
			if (width && width !== 'f64' && value.kind === 'number') value = this.stored(value, width);
			else {
				const inferred = this.expression(declaration.initializer, this.ownerBindings(description, declaration));
				if (this.containsNative(inferred)) value = this.alias(ts.isPropertyDeclaration(declaration) ? this.opened(inferred, shown) : inferred);
			}
		} else if (declaration && !declaration.type && ts.isPropertyDeclaration(declaration)) {
			// The constructor gives this field its type.
			const width = this.machine?.bindings.get(declaration), parts = value.kind === 'union' ? value.items : [value];
			if (width && width !== 'f64') value = this.union(parts.map(part => part.kind === 'number' ? this.stored(part, width) : part));
		}
		// A script stores each number of a record as an f64, also the 1 of { on: 0 | 1 }, but a Mode.On in the type of that enum.
		// TypeScript widens the comment on a field of a literal to number, except where it reads the field itself.
		const isNoted = declaration && ts.isPropertyAssignment(declaration) && !!ts.getJSDocType(declaration);
		const isLiteral = declaration && ts.isInJSFile(declaration) && (ts.isPropertyAssignment(declaration) || ts.isShorthandPropertyAssignment(declaration));
		if (this.machine && declaration && ts.isInJSFile(declaration) && (ts.isPropertySignature(declaration) || ts.isJSDocPropertyTag(declaration) || isLiteral)) {
			const parts = value.kind === 'union' ? value.items : [value], isFixed = part => part.kind === 'number' && part.literal !== undefined && !isEnumerated(part);
			const show = literal => ({ kind: 'number', literal, storage: 'f64', isScripted: true });
			if (parts.some(part => isFixed(part) || isLiteral && part.members)) value = this.union(parts.flatMap(part => isNoted && isFixed(part) ? { kind: 'number' } :
				isFixed(part) ? show(part.literal) : isLiteral && part.members && !part.enumeration ? part.members.map(show) : part));
		}
		// const level: 0.5 | 5 = 5 is an f32, also in the field of { level }, whose type is 5.
		// A record with a function has no written machine types, so TypeScript shows only number for the 0 of a { hits: 0, run }.
		if (declaration && (ts.isPropertyAssignment(declaration) || ts.isShorthandPropertyAssignment(declaration)) && isPlainNumber(value)) {
			const source = ts.isPropertyAssignment(declaration) ? declaration.initializer : this.checker.getShorthandAssignmentValueSymbol(declaration)?.valueDeclaration;
			// The record in rows.map(i => ({ n: i * 2, run })) stores the f64 that TypeScript shows for its slot.
			const step = source && this.machine?.conversions?.get(ts.isPropertyAssignment(declaration) ? source : declaration.name), converted = step && !step.mode && !step.writeBack ? step.to : undefined;
			const storage = source && (converted ?? this.machine?.kinds.get(source) ?? this.machine?.bindings.get(source));
			const keeps = part => part.kind !== 'number' || !storage ? part : part.literal !== undefined ? { ...part, storage } : storage !== 'f64' && !ts.isInJSFile(declaration) ? this.stored(part, storage) : part;
			value = value.kind === 'union' ? this.union(value.items.map(keeps)) : keeps(value);
		}
		// Nothing can have replaced the method of a new record.
		if (description.fresh && declaration && ts.isMethodDeclaration(declaration) && ts.isObjectLiteralExpression(declaration.parent)) value = { ...value, isOnly: true };
		return { value: this.showing(value, shown),
			readonly: getter ? !setter : declarations.some(readonly) || !!((symbol.links?.checkFlags ?? symbol.checkFlags) & ts.CheckFlags.Readonly), getter: !!getter,
			write: setter?.parameters[0] ? this.type(this.checker.getTypeAtLocation(setter.parameters[0]), description.substitutions) : undefined,
			optional: !!(symbol.flags & ts.SymbolFlags.Optional), symbol, declaration };
	}
	element(description, index) {
		// The compiler SDK uses [] | [TNext] when callers may omit the
		// next() argument. An actual argument still has exactly TNext.
		if (this.machine && description.kind === 'unresolved' && description.symbol?.name === 'IteratorArguments' &&
			this.intrinsic(description.symbol, 'declaration') && description.args?.length === 1)
			return description.args[0];
		if (description.kind === 'array') return description.items[0] ?? { kind: 'unknown' };
		if (description.kind === 'tuple') return index !== undefined ? description.items[index] ?? { kind: 'undefined' } : this.union(description.items);
		if (description.kind === 'union') return this.union(description.items.map(item => this.element(item, index)));
		const type = description.type && this.checker.getIndexTypeOfType(description.type, ts.IndexKind.Number);
		if(!type){const yielded=this.iterationElement(description);if(yielded)return index===undefined?yielded:this.union([yielded,{kind:'undefined'}]);}
		return this.type(type, description.substitutions);
	}
	// A spread creates fresh storage. Project only the numeric items that
	// receive a checked copy conversion, never an existing array alias.
	spreadItem(node, item) {
		const copy = this.machine?.conversions?.get(node);
		if (copy?.mode !== 'copy') return item;
		if (item.kind === 'union') return this.union(item.items.map(t => this.spreadItem(node, t)));
		if (item.kind !== 'number' && item.kind !== 'native') return item;
		return this.showing(this.stored(item, copy.to), item);
	}
	// What a union of number literals stores.
	literalStorage(value) {
		const numbers = (value?.kind === 'union' ? value.items : value ? [value] : []).filter(part => part.kind === 'number' || part.kind === 'native');
		if (!numbers.length || numbers.some(part => (part.literal ?? part.members) === undefined || part.enumeration)) return;
		// TypeScript shows string | 9 for the f64 of a result, so its values do not name the storage.
		const [name, ...others] = new Set(numbers.map(part => part.kind === 'native' ? part.name : part.storage));
		return others.length ? undefined : name ?? this.machine?.literalKind?.(value.type);
	}
	// TypeScript has compared the level of { level: script() } with a place for 1 | 5. After that the number rules
	// wrote the storage of that field into the program, which does not name these values.
	compared(value, place, isScript = false) {
		const parts = item => item.kind === 'union' ? item.items : [item], isNumber = item => item.kind === 'number' || item.kind === 'native';
		const fixed = parts(place).filter(item => isNumber(item) && (item.literal ?? item.members) !== undefined && !isEnumerated(item));
		// In a script both hold an f64: rows.map(r => r.id).forEach(show) with a show for 1 | 5.
		const storage = fixed.length && (isScript ? 'f64' : this.literalStorage(place));
		if (!storage) return value;
		// Each reader converts the number of a new Map([['low', script()]]).
		const holds = item => storageOf(item) === storage || !!this.machine?.shares && storageOf(item) === 'f64';
		const show = item => isNumber(item) && (item.literal ?? item.members) === undefined && !isEnumerated(item) && holds(item) ? this.union(fixed) : item;
		// A new union has no type of its own, which names the storage of its values.
		return value.kind === 'union' ? value.items.some(item => show(item) !== item) ? this.union(value.items.map(show)) : value : show(value);
	}
	#fitted(value, place) {
		const parts = item => item.kind === 'union' ? item.items : [item], plain = parts(place).filter(part => part.kind === 'native' && !part.members && !part.enumeration);
		if (plain.length !== 1) return value;
		const fits = part => part.kind === 'number' && [part.literal ?? part.members].flat().every(item => item !== undefined && (plain[0].name === 'f32' ? Math.fround(item) === item : false));
		return parts(value).some(fits) ? this.union(parts(value).map(part => fits(part) ? this.stored(part, plain[0].name) : part)) : value;
	}
	// has(2) of a Set<1 | 3> only compares. It can ask for every number in the same storage.
	asked(value) {
		const name = this.literalStorage(value);
		return name ? this.union((value.kind === 'union' ? value.items : [value]).map(item => item.kind === 'number' || item.kind === 'native' ? this.stored({ ...item, enumeration: undefined }, name) : item)) : value;
	}
	// A number in storage of the given machine type. The value of an enum
	// still belongs to that enum, whose name TypeScript keeps.
	stored(part, name) {
		if (name === 'f64') return { kind: 'number' };
		const enumeration = part.enumeration ?? (this.machine?.enumWidth?.(part.type) === name ? this.checker.getBaseTypeOfLiteralType(part.type) : undefined);
		return { kind: 'native', name, ...enumeration && { enumeration } };
	}
	// The element or the length that list[key] reads. TypeScript shows u8 | i32 for a number that has one type.
	withNumber(value, name) {
		return this.union([...(value.kind === 'union' ? value.items : [value]).filter(part => part.kind !== 'number' && part.kind !== 'native'), this.stored({}, name)]);
	}
	// open lists the types around this one. type Tree = Map<string, Tree> names itself.
	infer(pattern, actual, bindings, open = new Set()) {
		if (!pattern || open.has(pattern) || open.size > 32) return;
		if (pattern.flags & ts.TypeFlags.TypeParameter) {
			// The function can give the new list of keep([1]) several names.
			const before = bindings.get(pattern), given = actual;
			if (this.machine) actual = this.made(actual);
			// add(rows, { id: 1 }) makes a Row if rows holds them, in any order of the arguments.
			const takes = (place, record) => this.machine && place && record?.fresh && !place.fresh && record.kind === 'object' && !this.assignable(record, place);
			if (takes(before, given)) return;
			const joined = before && !takes(given, this.newRecords.get(before)) ? this.union([before, actual]) : actual;
			if (!before && given.fresh) this.newRecords.set(joined, given);
			bindings.set(pattern, joined); return;
		}
		open = new Set([...open, pattern]);
		if(pattern.isUnion()){const candidates=pattern.types.filter(item=>!(item.flags & (ts.TypeFlags.Undefined|ts.TypeFlags.Null)));if(candidates.length===1)this.infer(candidates[0],actual,bindings, open);return;}
		const calls = pattern.getCallSignatures?.() ?? [];
		if (calls.length && actual.type?.getCallSignatures().length) {
			const actualSignature = actual.type.getCallSignatures()[0], declaration = actualSignature.declaration;
			const shown = this.type(this.checker.getReturnTypeOfSignature(actualSignature));
			const result = this.resultOf(declaration, shown, bindings), returned = actual.isOnly ? result : this.alias(result);
			const expected=calls[0];
			if(expected.thisParameter && actualSignature.thisParameter) this.infer(this.checker.getTypeOfSymbolAtLocation(expected.thisParameter,expected.thisParameter.valueDeclaration),this.type(this.checker.getTypeOfSymbolAtLocation(actualSignature.thisParameter,actualSignature.thisParameter.valueDeclaration)),bindings, open);
			const rest=expected.parameters.find(item=>item.valueDeclaration?.dotDotDotToken);
			if(rest && expected.parameters.length===1) this.infer(this.checker.getTypeOfSymbolAtLocation(rest,rest.valueDeclaration),{kind:'tuple',items:actualSignature.parameters.map(item=>this.type(this.checker.getTypeOfSymbolAtLocation(item,item.valueDeclaration)))},bindings, open);
			this.infer(this.checker.getReturnTypeOfSignature(expected), returned, bindings, open); return;
		}
		if (this.checker.isArrayType(pattern) || this.checker.isTupleType(pattern)) {
			const params = this.checker.getTypeArguments(pattern);
			params.forEach((param, index) => this.infer(param, this.element(actual, this.checker.isTupleType(pattern) ? index : undefined), bindings, open));
		} else if (pattern.objectFlags & ts.ObjectFlags.Reference) {
			const args = this.checker.getTypeArguments(pattern);
			args.forEach((arg, index) => { if (actual.args?.[index]) this.infer(arg, actual.args[index], bindings, open); });
		}
	}
	// Sound checking also runs against the original TS program, where
	// the Set constructor's contextual element may still be widened.
	setElement(node) {
		const projected = this.machine?.inferredSets?.get(node);
		if (!projected) return;
		if (projected.slots) return this.element(this.expression(node.arguments[0]));
		const [element] = this.checker.getTypeArguments(this.checker.getTypeAtLocation(node));
		if (projected.declared) return this.type(element);
		const value = { kind: 'native', name: projected.name };
		if (!projected.promise) return this.showing(value, this.type(element));
		const promise = this.type(element);
		if (this.isPromise(promise)) return { ...promise, args: [value] };
	}
	callBindings(node, outer = new Map(), seen = new Set()) {
		const result = this.inferredBindings(node, outer, seen);
		// The numeric pass resolved these type arguments with exact widths.
		const exact = this.machine?.exactCalls?.get(node);
		if (exact) {
			const signature = this.checker.getResolvedSignature(node), shown = this.checker.getTypeArgumentsForResolvedSignature(signature);
			for (const [index, name] of exact.entries()) {
				const parameter = this.checker.getTypeAtLocation(signature.declaration.typeParameters[index]);
				// The type of a Store<1 | 3> already names the storage.
				if (name && name !== 'f64' && this.literalStorage(result.get(parameter)) === name) continue;
				// w(4, p) of a Promise<i32> stores any i32, although TypeScript shows 4 for its T.
				const own = result.get(parameter);
				if (own?.kind === 'native' && own.name === name && !own.members && !own.enumeration && this.parts(shown?.[index]).some(part => part.flags & ts.TypeFlags.NumberLiteral)) continue;
				if (name && name !== 'f64') result.set(parameter, this.showing(this.stored({ type: shown?.[index], enumeration: result.get(parameter)?.enumeration }, name), shown?.[index] ? this.type(shown[index]) : undefined));
				else if (name && this.parts(shown?.[index]).some(part => this.nativeKind(part)))
					result.set(parameter, this.union(this.parts(shown[index]).map(part => this.nativeKind(part) || part.flags & ts.TypeFlags.NumberLike ? { kind: 'number' } : this.type(part, outer))));
				else if (!result.has(parameter) && shown?.[index]) result.set(parameter, this.type(shown[index], outer));
			}
		}
		// put(map, 'a', { ok: true }) stores any boolean if the map holds { ok: boolean }.
		const signature = this.machine && this.checker.getResolvedSignature(node), shown = signature && this.checker.getTypeArgumentsForResolvedSignature(signature);
		// The T of new Settings({ volume: 0.5 }, 0) belongs to the class and stores more than this 0.
		const made = signature?.declaration, declared = made?.typeParameters ?? (made && ts.isConstructorDeclaration(made) ? made.parent.typeParameters : undefined);
		const isKnown = (declared ?? []).some(item => result.has(this.checker.getTypeAtLocation(item)));
		for (const [index, item] of (shown ? declared ?? [] : []).entries()) {
			const parameter = this.checker.getTypeAtLocation(item), value = result.get(parameter);
			// An empty list takes the T of const s: Stack<i32> = new Stack([]).
			const isEmpty = value?.kind === 'never' && shown[index] && !(shown[index].flags & (ts.TypeFlags.AnyOrUnknown | ts.TypeFlags.Never));
			if (value && shown[index]) result.set(parameter, isEmpty ? this.type(shown[index], outer) : this.opened(value, this.type(shown[index], outer)));
			// Only the test in list.filter(x => x !== null) names the S of its result, and only the
			// type of a names the A of new Store(0, (s, a: Action) => s).
			else if (shown[index] && !(shown[index].flags & (ts.TypeFlags.AnyOrUnknown | ts.TypeFlags.TypeParameter | ts.TypeFlags.Never)) && (isKnown || made.parameters.some(item => item.type && namesTested(item.type, parameter.symbol.name))))
				result.set(parameter, this.type(shown[index], outer));
		}
		// The S of const set = store({ on: false }) is known before set(s => ({ on: true })) runs.
		const owner = signature?.declaration?.parent, isOwner = owner && (ts.isClassLike(owner) || ts.isInterfaceDeclaration(owner));
		const own = new Set([...signature?.declaration?.typeParameters ?? [], ...isOwner && owner.typeParameters || []].map(item => this.checker.getTypeAtLocation(item)));
		const known = [...result.keys()].filter(key => !own.has(key) && !outer?.has(key)), names = new Map();
		if (signature && known.length) for (const [index, item] of signature.declaration.parameters.entries())
			if (signature.parameters[index] && (!item.dotDotDotToken || signature.parameters[index].valueDeclaration === item)) this.infer(this.checker.getTypeAtLocation(item), this.type(this.checker.getTypeOfSymbolAtLocation(signature.parameters[index], node)), names);
		// The A of a returned (l: A[]) => void belongs to the call that made this function. An i32[] argument does not change it.
		for (const key of known) if (names.has(key)) result.set(key, this.#isExactType(names.get(key)) ? names.get(key) : this.opened(result.get(key), names.get(key)));
		// The parameters and the result of a returned (r: { v: A }) => B name it as well.
		if (this.machine && signature?.declaration && ts.isFunctionLike(signature.declaration) && !ts.isJSDocSignature(signature.declaration) && !isOwner) {
			const made = this.checker.getSignatureFromDeclaration(signature.declaration), given = new Map(), guessed = new Map();
			if (made) this.#instances(made, signature, given, guessed);
			for (const [key, types] of new Map([...guessed, ...given])) if (!own.has(key) && !result.has(key)) { const value = this.union(types.map(type => this.type(type, outer))); if (this.#isExactType(value)) result.set(key, value); }
		}
		return result;
	}
	// The types of each type parameter in shown, which TypeScript has made from pattern.
	// The T of an x?: T can hold an undefined itself. guessed keeps such a T until another place names it.
	#instances(pattern, shown, found, guessed, open = new Set()) {
		if (!pattern || !shown || pattern === shown || open.has(pattern)) return;
		open = new Set([...open, pattern]);
		const each = (a, b) => { if (a?.length && a.length === b?.length) for (const [i, item] of a.entries()) this.#instances(item, b[i], found, guessed, open); };
		if (pattern.parameters) {
			const typesOf = signature => [...signature.parameters.map(item => this.checker.getTypeOfSymbol(item)), this.checker.getReturnTypeOfSignature(signature)];
			return each(typesOf(pattern), typesOf(shown));
		}
		if (pattern.flags & ts.TypeFlags.TypeParameter) return void (found.has(pattern) || found.set(pattern, [shown]));
		if (pattern.aliasTypeArguments && pattern.aliasSymbol === shown.aliasSymbol) return each(pattern.aliasTypeArguments, shown.aliasTypeArguments);
		const parts = type => (type.isUnion() ? type.types : [type]).filter(item => !(item.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
		if (pattern.isUnion()) {
			const own = parts(pattern), others = parts(shown);
			if (own.length === 1 && own[0].flags & ts.TypeFlags.TypeParameter) {
				const isEmpty = part => part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null), empty = this.parts(shown).filter(part => isEmpty(part) && !pattern.types.some(other => other.flags & part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
				return void (guessed.has(own[0]) || guessed.set(own[0], [this.checker.getNonNullableType(shown), ...empty]));
			}
			if (own.length === 1) return this.#instances(own[0], others.length === 1 ? others[0] : undefined, found, guessed, open);
			for (const item of own) { const same = others.filter(other => item.symbol && other.symbol === item.symbol); if (same.length === 1) this.#instances(item, same[0], found, guessed, open); }
			return;
		}
		if (!pattern.symbol && !this.checker.isTupleType(pattern) || pattern.symbol !== shown.symbol) return;
		if (pattern.objectFlags & ts.ObjectFlags.Reference) return each(this.checker.getTypeArguments(pattern), this.checker.getTypeArguments(shown));
		each(pattern.getCallSignatures(), shown.getCallSignatures());
		each(pattern.getProperties().map(item => this.checker.getTypeOfSymbol(item)), shown.getProperties().map(item => this.checker.getTypeOfSymbol(item)));
	}
	// An existing never[] has other names, so it stays a never[].
	#isNewEmpty(node) {
		node = unwrap(node);
		if (ts.isArrayLiteralExpression(node)) return node.elements.every(item => !ts.isSpreadElement(item) && this.#isNewEmpty(item));
		if (ts.isObjectLiteralExpression(node)) return node.properties.every(item => ts.isPropertyAssignment(item) && this.#isNewEmpty(item.initializer));
		if (ts.isConditionalExpression(node)) return this.#isNewEmpty(node.whenTrue) && this.#isNewEmpty(node.whenFalse);
		const type = this.checker.getTypeAtLocation(node), isBuiltIn = item => !!(item.target ?? item).isClassOrInterface?.() && !!item.symbol?.declarations?.every(at => at.getSourceFile().isDeclarationFile);
		// () => [] makes a list for each call. A body of statements can return an existing one.
		if (ts.isArrowFunction(node) && !ts.isBlock(node.body) && this.#isNewEmpty(node.body)) return true;
		// A list in a field, an index, a parameter or a result has another name. Only a function that never returns shows a never without one.
		const seen = new Set(), holds = item => {
			if (!item || seen.has(item)) return false;
			if (item.flags & ts.TypeFlags.Never || seen.size > 1000) return true;
			seen.add(item);
			if (item.isUnionOrIntersection()) return item.types.some(holds);
			if (!(item.flags & ts.TypeFlags.Object)) return false;
			if (item.objectFlags & ts.ObjectFlags.Reference && this.checker.getTypeArguments(item).some(holds)) return true;
			if (this.checker.isArrayType(item) || this.checker.isTupleType(item) || isBuiltIn(item)) return false;
			const returns = item.getCallSignatures().map(signature => this.checker.getReturnTypeOfSignature(signature)).filter(result => !(result.flags & ts.TypeFlags.Never));
			return [...returns, ...item.getCallSignatures().flatMap(signature => signature.parameters).concat(item.getProperties()).map(part => this.checker.getTypeOfSymbol(part)),
				...this.checker.getIndexInfosOfType(item).map(info => info.type)].some(holds);
		};
		// The fields of a new instance are new, except where the class itself names a never[].
		if (ts.isNewExpression(node)) return (node.arguments ?? []).every(item => this.#isNewEmpty(item)) && (isBuiltIn(type) || !holds(type.target ?? type));
		return !holds(type);
	}
	// TypeScript shows only number for some machine types.
	#isExactType(value, seen = new Set()) {
		if (seen.has(value)) return true;
		seen.add(value);
		if (['number', 'any', 'unknown', 'never', 'unresolved', 'parameter', 'pending'].includes(value.kind)) return false;
		const fields = value.kind === 'object' && !value.nativeOrigin && !value.classType && !value.type?.getCallSignatures().length ? value.type?.getProperties().map(({ name }) => this.property(value, name)?.value) ?? [] : [];
		return [...value.items ?? [], ...value.args ?? [], ...fields].every(item => !!item && this.#isExactType(item, seen));
	}
	// The value with each text, boolean and fixed number as wide as TypeScript shows it.
	// isBeside(test) tells whether a value beside this one in the same list passes the test.
	opened(value, shown, seen = new Set(), isBeside = () => false) {
		if (value === shown || seen.has(value) || !shown) return value;
		const arms = item => item.kind === 'union' ? item.items : [item];
		if (value.kind === 'union') return { ...this.union(value.items.map(item => this.opened(item, shown, seen, test => value.items.some(part => part !== item && test(part)) || isBeside(test)))), ...value.type && { type: value.type } };
		if (['string', 'boolean'].includes(value.kind) && value.literal !== undefined) {
			// A new { mode: 'run' } can also hold the 'idle' that TypeScript shows for its field.
			const same = arms(shown).filter(item => item.kind === value.kind);
			return same.find(item => item.literal === undefined) ?? (same.some(item => item.literal === value.literal) ? this.union(same) : value);
		}
		if (['string', 'boolean'].includes(value.kind)) return value;
		if (value.kind === 'native') return value.members ? this.showing(value, shown) : value;
		if (value.kind === 'number' && value.type?.flags & ts.TypeFlags.EnumLiteral) {
			const base = item => item.type && this.checker.getBaseTypeOfLiteralType(item.type), members = arms(shown).filter(item => base(item) === base(value));
			return members.length ? this.union(members) : value;
		}
		// Another name of the value still shows the fixed parts of a value that is not new.
		if (!value.isExact && !value.fresh) return value;
		let others = arms(shown).filter(item => item.kind === value.kind);
		if (others.length > 1) others = others.filter(item => !this.assignable({ ...value, fresh: true }, item)).slice(0, 1);
		if (!others.length) return value;
		seen = new Set([...seen, value]);
		// The new { top: x } of a callback can also hold the null of its start value { top: null as i32 | null },
		// and that start value can also hold an i32. A null has no storage.
		const isAbsent = item => item.kind === 'null' || item.kind === 'undefined';
		// The f64 of a field such as v: f64 | null. Any other number can be one of TypeScript, which hides its type.
		const namesNumber = node => !!node && (ts.isUnionTypeNode(node) ? node.types.some(namesNumber) : ts.isParenthesizedTypeNode(node) ? namesNumber(node.type) : ts.isTypeReferenceNode(node) && node.typeName.getText() === 'f64');
		const slot = (own, type, read, place) => {
			const besideSlot = test => isBeside(value => arms(value).some(part => { const found = read(part); return !!found && test(found); }));
			// The [] as i32[] of a start value holds nothing yet. In [[1], []] TypeScript shows a number for the i32 of the other list.
			if (type && type.kind !== 'any' && arms(own).every(item => item.kind === 'never')) {
				let other;
				besideSlot(found => { if (arms(found).some(item => item.kind !== 'never')) other = found; return !!other; });
				return other ? this.opened(other, type, seen) : type;
			}
			const result = this.opened(own, type, seen, besideSlot);
			if (!type) return result;
			const has = arms(result), all = arms(type);
			const others = has.every(isAbsent) && (!all.some(item => item.kind === 'number') || namesNumber(place?.valueDeclaration?.type)) ? all : all.filter(isAbsent);
			return others.some(item => !has.some(part => part.kind === item.kind)) ? this.union([result, ...others]) : result;
		};
		if (value.kind === 'array') return { ...value, items: [slot(this.element(value), this.element(others[0]), part => part.kind === 'array' && this.element(part))] };
		// The new [['a', 1]] as [string, i32][] can also hold ['b', 2].
		if (value.kind === 'tuple') return value.rest || others[0].rest || value.items.length !== others[0].items.length ? value :
			{ ...value, items: value.items.map((item, i) => slot(item, others[0].items[i], part => part.kind === 'tuple' && part.items[i])) };
		if (value.kind !== 'object' || !value.fields || value.nativeOrigin) return value;
		// The field of a new record can store each function that TypeScript shows for it, also in place of a method.
		const isFunction = item => item?.kind === 'object' && !item.nativeOrigin && !item.classType && item.type?.getCallSignatures().length > 0;
		const isWider = (own, other) => isFunction(own?.value) && isFunction(other?.value) && own.value.type !== other.value.type && !fixedMember(other.symbol) && !this.assignable(own.value, other.value);
		const fields = new Map([...value.fields].map(([name, field]) => {
			const other = this.property(others[0], name);
			const optional = field.optional || other?.optional;
			return [name, isWider(field, other) ? other : { ...field, ...(optional ? { optional } : {}), value: slot(field.value, other?.value, part => part.kind === 'object' && this.property(part, name)?.value, other?.symbol) }];
		}));
		// The new { id: 1 } as Todo can also get the optional field that it leaves out. In [{ id: 1, hot: true }, { id: 2 }]
		// TypeScript shows hot?: undefined for the second record.
		if (![...fields.values()].some(field => field.copied)) for (const { name } of others[0].type?.getProperties() ?? []) {
			const other = !fields.has(name) && this.property(others[0], name);
			if (other?.optional || other && isWider(this.property(value, name), other)) fields.set(name, other);
		}
		return { ...value, fields };
	}
	// read().catch(() => NaN) stores an f64, but TypeScript infers the f32 of NaN.
	widensResult(node) {
		const exact = this.machine?.exactCalls?.get(node);
		if (!exact?.includes('f64')) return false;
		const shown = this.checker.getTypeArgumentsForResolvedSignature(this.checker.getResolvedSignature(node));
		return exact.some((name, index) => name === 'f64' && this.parts(shown?.[index]).some(part => this.nativeKind(part)));
	}
	parts(type) {
		return type?.isUnion() ? type.types : type ? [type] : [];
	}
	inferredBindings(node, outer, seen) {
		const declaration = this.checker.getResolvedSignature(node)?.declaration, result = new Map(outer), stored = new Map();
		if (!declaration) return result;
		const setKind = this.setElement(node);
		if (setKind && declaration.typeParameters?.length === 1) {
			result.set(this.checker.getTypeAtLocation(declaration.typeParameters[0]), setKind);
			return result;
		}
		const parameters=declaration.parameters.filter(item=>!(ts.isIdentifier(item.name) && item.name.text==='this'));
		const thisParameter=declaration.parameters.find(item=>ts.isIdentifier(item.name) && item.name.text==='this');
		if(thisParameter && ts.isPropertyAccessExpression(node.expression)) this.infer(this.checker.getTypeAtLocation(thisParameter),this.expression(node.expression.expression,outer,seen),result);
		for (let index=0;index<(node.typeArguments?.length ?? 0);index++) { const parameter=declaration.typeParameters?.[index]; if(parameter) result.set(this.checker.getTypeAtLocation(parameter), this.type(this.checker.getTypeFromTypeNode(node.typeArguments[index]),outer)); }
		if (ts.isPropertyAccessExpression(node.expression)) {
			const receiver = this.expression(node.expression.expression, outer, seen), parameters = declaration.parent?.typeParameters ?? [];
			const isList = item => item.kind === 'union' ? item.items.every(isList) : ['array', 'tuple'].includes(item.kind);
			// The T of an inherited method belongs to the base class.
			const own = receiver.kind === 'parameter' && receiver.constraint || receiver;
			const isOwned = ts.isClassLike(declaration.parent) || ts.isInterfaceDeclaration(declaration.parent) && !declaration.getSourceFile().isDeclarationFile;
			const inherited = parameters.length && isOwned && (own.type?.target ?? own.type)?.isClassOrInterface() && own.type.symbol !== this.checker.getTypeAtLocation(declaration.parent).symbol ? this.ownerBindings(own, declaration) : undefined;
			parameters.forEach((parameter, index) => { const value = isList(receiver) ? this[['filter', 'find', 'map', 'slice'].includes(declaration.name?.text) ? 'made' : 'alias'](this.element(receiver)) : inherited ? inherited.get(this.checker.getTypeAtLocation(parameter)) : receiver.args?.[index]; if (!value) return; const key = this.checker.getTypeAtLocation(parameter); result.set(key, value); if (this.machine && value.kind !== 'any') stored.set(key, value); });
		}
		for (let index = 0; index < Math.min(node.arguments?.length ?? 0, parameters.length); index++) {
			const parameter = parameters[index];
			if (!node.typeArguments?.length) {
				if(parameter.dotDotDotToken){const items=[];let rest=false;for(const argument of node.arguments.slice(index)){if(ts.isSpreadElement(argument)){const value=this.expression(argument.expression,outer,seen);if(value.kind==='tuple'&&!value.rest)items.push(...value.items);else{items.push(this.element(value));rest=true;}}else items.push(this.expression(argument,outer,seen));}this.infer(this.checker.getTypeAtLocation(parameter),{kind:rest?'array':'tuple',items:rest?[this.union(items)]:items},result);break;}
				let actual = this.expression(node.arguments[index],outer,seen);
				// Promise.resolve<T>(T | Promise<T>) has two generic arms.
				// The intrinsic forwards an existing promise or wraps exactly
				// the converted scalar. Never infer this from a user method.
				if (this.machine && !index && this.intrinsic(node.expression, 'promise-resolve') &&
					declaration.typeParameters?.length === 1) {
					const scalar = this.isPromise(actual) ? actual.args[0] : actual;
					if (scalar?.kind === 'native') {
						result.set(this.checker.getTypeAtLocation(declaration.typeParameters[0]), scalar);
						continue;
					}
				}
				// Only the SDK's Promise methods unwrap TResult | Promise<TResult>.
				// TypeScript loses machine widths while instantiating the callback
				// signature. Derive the result from its checked body instead.
				const reaction = this.machine && ts.isInterfaceDeclaration(declaration.parent) &&
					this.intrinsic(declaration.parent.name, 'promise') &&
					['then', 'catch'].includes(declaration.name?.text);
				const callback = reaction && actual.type?.getCallSignatures();
				const output = declaration.typeParameters?.[index];
				if (output && callback?.length === 1) {
					const signature = callback[0], fn = signature.declaration;
					const own = this.type(this.checker.getReturnTypeOfSignature(signature), result), found = this.resultOf(fn, own, new Map(result), new Set(seen));
					const value = actual.isOnly ? found : this.alias(found);
					if (value) {
						result.set(this.checker.getTypeAtLocation(output), this.promiseValue(value));
						continue;
					}
				}
				// Explicit undefined triggers the default and supplies no generic value evidence.
				if (parameter.initializer) {
					if (actual.kind === 'undefined') continue;
					if (actual.kind === 'union') actual = this.union(actual.items.filter(item => item.kind !== 'undefined'));
				}
				this.infer(this.checker.getTypeAtLocation(parameter),actual,result);
			}
		}
		if (this.machine && ts.isInterfaceDeclaration(declaration.parent) && this.intrinsic(declaration.parent.name, 'promise')) {
			for (const parameter of declaration.typeParameters ?? []) {
				const key = this.checker.getTypeAtLocation(parameter);
				if (!result.has(key) && parameter.default)
					result.set(key, this.type(this.checker.getTypeFromTypeNode(parameter.default), result));
			}
		}
		// list.push(value) stores the number type of the list. The type of the
		// argument cannot widen it. A constant such as 5 has no other storage.
		for (const [key, value] of stored) {
			const given = result.get(key), items = given.kind === 'union' ? given.items : [given];
			if (!items.every(item => item === value || item.kind === 'number' && item.literal !== undefined)) result.set(key, value);
		}
		return result;
	}
	returns(declaration, bindings = new Map(), seen = new Set(), isExact = false) {
		if (!declaration?.body || seen.has(declaration)) return undefined;
		seen.add(declaration);
		const signature = this.machine && this.checker.getSignatureFromDeclaration(declaration), type = signature && this.type(this.checker.getReturnTypeOfSignature(signature), bindings);
		const shown = type && (this.isAsync(declaration) ? this.promiseValue(type) : type);
		const showing = value => {
			const result = isExact ? value : this.opened(this.made(value), shown);
			return shown ? this.showing(result, shown) : result;
		};
		if (!ts.isBlock(declaration.body)) return showing(this.expression(declaration.body, bindings, seen));
		const result = [];
		const visit = node => {
			if (ts.isFunctionLike(node) && node !== declaration) return;
			if (ts.isReturnStatement(node)) result.push(node.expression ? this.expression(node.expression, bindings, seen) : { kind: 'undefined' });
			else ts.forEachChild(node, visit);
		};
		visit(declaration.body);
		return result.length ? showing(this.union(result)) : { kind: shown?.kind === 'never' ? 'never' : 'undefined' };
	}
	// What a function returns if the source declares no result. Inference can have
	// written the number types into the program. The body still says which keys exist.
	resultOf(declaration, shown, bindings, seen) {
		if (!declaration?.body || declaration.asteriskToken || writtenType(declaration) && !isProjected(writtenType(declaration))) return shown;
		let found = this.returns(declaration, bindings, seen);
		if (!found) return shown;
		if (this.isAsync(declaration) && this.isPromise(shown)) found = { ...shown, args: [this.promiseValue(found)] };
		return isUntyped(declaration) ? found : this.shaped(shown, found);
	}
	// The type of a value with the exact keys that its expression shows.
	shaped(value, found) {
		const arms = item => item.kind === 'union' ? item.items : [item], parts = arms(found).filter(item => item.kind === value.kind);
		if (value.kind === 'union') return { ...value, items: value.items.map(item => this.shaped(item, found)) };
		if (!parts.length) return value;
		if (value.kind === 'array' || value.kind === 'tuple') return { ...value, items: value.items.map((item, i) => this.shaped(item, this.union(parts.map(part => this.element(part, value.kind === 'tuple' ? i : undefined))))) };
		if (value.kind !== 'object') return value;
		if (this.isPromise(value) && value.args[0]) return { ...value, args: [this.shaped(value.args[0], this.union(parts.map(part => part.args?.[0] ?? { kind: 'unknown' })))] };
		if (!parts.every(part => part.isExact && part.fields)) return value;
		const fields = new Map();
		for (const name of parts[0].fields.keys()) {
			const field = this.property(value, name), others = parts.map(part => part.fields.get(name)?.value);
			if (field) fields.set(name, others.every(Boolean) ? { ...field, value: this.shaped(field.value, this.union(others)) } : field);
		}
		return { ...value, isExact: true, fields };
	}
	// Project only widened numeric fields onto an existing exact checker
	// shape. Preserve all other fields, modifiers and intersection members.
	workerFields(target, actual) {
		if (target.kind !== 'object' || !actual.fields || !actual.isExact) return;
		const fields = new Map();
		for (const [name, field] of actual.fields) {
			if (field.value.kind !== 'native') continue;
			const slot = this.property(target, name);
			if (slot?.value.type === this.checker.getNumberType() && !slot.getter && !slot.write && !slot.optional)
				fields.set(name, { ...slot, value: field.value });
		}
		if (!fields.size) return;
		const parts = target.parts?.map(part => this.workerFields(part, actual) ?? part);
		return { ...target, fields, parts };
	}
	// Thread.spawn infers T from the entry body. TS widens inferred integer
	// results in T & ThreadReturn<T> to number, even inside Promise<T>.
	// Only recover a proven width at this canonical, unannotated boundary.
	inferredWorker(owner) {
		if (!this.machine || !owner || owner.type || !owner.body || owner.asteriskToken ||
			!(ts.isArrowFunction(owner) || ts.isFunctionExpression(owner))) return;
		if (this.workerContracts.has(owner)) return this.workerContracts.get(owner);
		this.workerContracts.set(owner, undefined);
		const call = owner.parent;
		if (!ts.isCallExpression(call) || call.arguments[0] !== owner || call.typeArguments?.length ||
			this.checker.getContextualType(call)) return;
		const transfer = this.machine.projected?.get(call)?.worker;
		if (!transfer || !this.intrinsic(call.expression, 'thread-spawn')) return;
		const signature = this.checker.getContextualType(owner)?.getCallSignatures()[0];
		if (!signature) return;
		const target = this.type(this.checker.getReturnTypeOfSignature(signature));
		const declared = this.type(this.checker.getReturnTypeOfSignature(this.checker.getSignatureFromDeclaration(owner)));
		if (!target.parts?.includes(declared)) return;
		const actual = this.returns(owner);
		let value, result;
		if (this.isAsync(owner) && this.isPromise(declared) && declared.args[0]?.type === this.checker.getNumberType() &&
			actual?.kind === 'native' && actual.name === transfer.width) {
			// A genuine Promise of a machine scalar also satisfies the
			// ThreadReturn promise-like constraint without a conversion.
			value = actual;
			result = { ...declared, args: [value] };
		} else if (!this.isAsync(owner) && actual?.kind === 'object' && actual.isExact && actual.fields && transfer.fields &&
			[...actual.fields].every(([name, field]) => field.value.kind !== 'native' ||
				this.property(declared, name)?.value.type !== this.checker.getNumberType() || transfer.fields.get(name) === field.value.name)) {
			value = result = this.workerFields(target, actual);
		}
		if (result) {
			const proof = { target, value, result, actual };
			this.workerContracts.set(owner, proof);
			return proof;
		}
	}
	expression(node, bindings = new Map(), seen = new Set(), read = false) {
		const boundary = this.machine?.conversions?.get(node);
		if (!read && boundary && !boundary.mode && !boundary.writeBack) {
			const source = this.type(this.checker.getTypeAtLocation(node), bindings);
			const stored = part => part.kind === 'number' || part.kind === 'native' ? this.showing(this.stored(part, boundary.to), part) : part;
			if (source.kind === 'number' || source.kind === 'native') return stored(source);
			if (source.kind === 'union' && source.items.some(item => this.isPromise(item))) {
				// Only the number of ready ? 5 : load().catch(() => 9) converts. The Promise delivers what its callbacks return.
				const actual = this.expression(node, bindings, seen, true), items = actual.kind === 'union' ? actual.items : [actual];
				return this.union([...source.items.filter(item => !this.isPromise(item)).map(stored), ...items.filter(item => this.isPromise(item))]);
			}
			if (source.kind === 'union') return this.union(source.items.map(stored));
		}
		node = unwrap(node);
		if (!node) return { kind: 'undefined' };
		// Without a cast the converted read keeps the type of its operand.
		if (isScriptRead(node)) return node.jsDoc || !(node.flags & ts.NodeFlags.JavaScriptFile) ? this.type(this.checker.getTypeAtLocation(node), bindings) : this.expression(node.expression, bindings, seen);
		if (!bindings.size && this.expressionCache.has(node)) return this.expressionCache.get(node);
		const checked = this.type(this.checker.getTypeAtLocation(node), bindings);
		if (this.inProgress.has(node)) return checked;
		this.inProgress.add(node);
		let result = checked;
		const contextual = contextualType(this.checker, node), contextKind = this.nativeKind(contextual);
		if (contextKind && this.nativeLiteral(node, contextKind)) result = this.type(contextual, bindings);
		else if(ts.isYieldExpression(node)&&node.asteriskToken&&node.expression){let owner=node.parent;while(owner&&!ts.isFunctionLike(owner))owner=owner.parent;result=this.iterationCompletion(this.expression(node.expression,bindings,seen),this.isAsync(owner));}
		else if (ts.isIdentifier(node)) {
			const declaration = this.symbol(node)?.valueDeclaration;
			const callbackSource = this.machine?.callbackReceivers?.get(declaration);
			if (callbackSource && !seen.has(declaration)) {
				// A callback's last argument aliases the receiver. Keep its
				// inferred storage width for indexed writes and nested calls.
				result = this.alias(this.expression(callbackSource, bindings, new Set([...seen, declaration])));
			} else if (declaration && ts.isBindingElement(declaration)) {
				result = this.narrowEffective(this.alias(this.opened(this.bindingValue(declaration, bindings, seen) ?? checked, checked)), checked);
			} else if (declaration && ts.isVariableDeclaration(declaration) && ts.isForOfStatement(declaration.parent.parent)) {
				result = this.narrowEffective(this.alias(this.iterationElement(this.expression(declaration.parent.parent.expression, bindings, seen),!!declaration.parent.parent.awaitModifier) ?? checked), checked);
			} else if (declaration && (checked.kind === 'array' ? isUntyped(declaration) : !declaration.type) && declaration.initializer && !seen.has(declaration)) {
				const inferred = this.expression(declaration.initializer, bindings, new Set([...seen, declaration]));
				// const v = await p names the T of a Promise<T> as Awaited<T>. A Promise never delivers another Promise.
				const isDelivered = inferred.kind === 'parameter' && checked.kind === 'unresolved' && checked.type && this.#isAwaited(checked.type) && checked.type.checkType === inferred.type;
				result = isDelivered ? inferred : this.containsNative(inferred) ? this.narrowEffective(this.alias(this.opened(inferred, checked)), checked) : checked;
			}
		} else if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
			// Assertions never establish a representation. The validator separately checks the cast.
			// The new { on: true } as { on: boolean } can store both values.
			result = this.expression(node.expression, bindings, seen);
			if (this.machine) result = this.opened(result, checked);
		} else if (ts.isNonNullExpression(node)) {
			const inner = this.expression(node.expression, bindings, seen);
			result = inner.kind === 'union' ? this.union(inner.items.filter(item => !['null', 'undefined'].includes(item.kind))) : inner;
		} else if (ts.isSatisfiesExpression(node)) result = this.expression(node.expression, bindings, seen);
		else if (ts.isObjectLiteralExpression(node)) {
			const fields = new Map();
			let isHidden = false;
			for (const property of node.properties) {
				if (ts.isSpreadAssignment(property)) {
					const source = this.expression(property.expression, bindings, seen);
					// { ...some } also copies the fields that the type of some leaves out.
					isHidden ||= (source.kind === 'union' ? source.items : [source]).some(item => item.kind === 'object' && !item.fresh && !item.isExact);
					for (const symbol of source.type?.getProperties() ?? []) {
						const field = this.property(source, symbol.name, property);
						if (field) fields.set(symbol.name, { ...field, copied: true });
					}
					for (const [name, field] of source.fields ?? []) fields.set(name, { ...field, copied: true });
				} else if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
					// The name of [Mode.Low] is known as well.
					const name = ts.isComputedPropertyName(property.name) ? checked.type?.getProperties().find(item => item.valueDeclaration === property && !item.name.startsWith('__@'))?.name : property.name.text;
					if (name !== undefined) {
						const source = ts.isPropertyAssignment(property) ? property.initializer : property.name;
						let value = this.expression(source, bindings, seen);
						// A plain inferred field retains the machine width of the initial
						// store even after TS widens its type through an object alias.
						// The n of [1].map(k => ({ ...lamp, n: 2 })) is a place that this 2 has made.
						if (this.machine && isPlainNumber(value) && (!contextual || !ts.isInJSFile(node) && this.checker.getPropertyOfType(recordPlace(this.checker, contextual), name)?.valueDeclaration === property)) {
							// Nothing may read the 0 of { hits: 0, run }. It is an i32 too, but the 0 of { hits: 0 } as const is always 0.
							const shown = checked.type && this.checker.getTypeOfPropertyOfType(checked.type, name);
							const step = this.machine.conversions?.get(source), converted = step && !step.mode && !step.writeBack ? step.to : undefined;
							const width = this.machine.bindings.get(property) ?? (shown && this.checker.getNonNullableType(shown).flags & ts.TypeFlags.Number ? converted ?? this.machine.kinds.get(source) : undefined);
							// The 0 and the 2 of { z: on ? 0 : 2, run } share one field.
							if (width && width !== 'f64') value = this.union((value.kind === 'union' ? value.items : [value]).map(part => part.kind === 'number' ? { kind: 'native', name: width } : part));
						}
						fields.set(name, { value, readonly: false, optional: false });
					}
				}
			}
			// The this of a copied function still has the types of its first record.
			result = { ...checked, fields, fresh: ts.isInJSFile(node) || !this.newValues.borrowsThis(node), lent: this.newValues.lentFields.get(node), ...isHidden && { isHidden } }; if (checked.nativeOrigin) result.nativeOrigin = null;
		} else if (ts.isArrayLiteralExpression(node)) {
			const items = node.elements.map(item => ts.isSpreadElement(item)
				? this.spreadItem(item, this.element(this.expression(item.expression, bindings, seen)))
				: this.expression(item, bindings, seen));
			// TypeScript has no context for a literal in an SDK rest argument.
			const target = checked.kind === 'array' && this.checker.getContextualType(node)?.flags & ts.TypeFlags.Any && this.type(contextual, bindings);
			const shape = target?.kind === 'tuple' && !target.rest && target.items.length === items.length && !node.elements.some(ts.isSpreadElement) ? target : checked;
			result = { ...shape, kind: shape.kind === 'tuple' ? 'tuple' : 'array', items: shape.kind === 'tuple' ? items : [this.union(items)], fresh: true };
		} else if (ts.isPropertyAccessExpression(node)) {
			const property = this.made(this.property(this.expression(node.expression, bindings, seen), node.name.text, node)?.value);
			result = property && this.containsNative(property) ? this.narrowEffective(property, checked) : checked;
		} else if (ts.isElementAccessExpression(node)) {
			const object = this.expression(node.expression, bindings, seen);
			// A store through 0 | 'length' takes the type of the elements.
			if (['array', 'tuple'].includes(object.kind) && !ts.isAssignmentTarget(node) && readsLength(this.checker, this.checker.getTypeAtLocation(node.expression), this.checker.getTypeAtLocation(node.argumentExpression))) {
				const width = this.machine?.lengthReads?.get(node);
				if (width) result = this.narrowEffective(this.withNumber(this.made(this.element(object)), width), checked);
			} else if (['array', 'tuple'].includes(object.kind)) {
				const element = this.made(this.element(object, ts.isNumericLiteral(node.argumentExpression) ? Number(node.argumentExpression.text) : undefined));
				// A test of a[0] narrows it like a field.
				result = element?.kind === 'union' && this.containsNative(element) ? this.narrowEffective(element, checked) : element;
			}
			else if (ts.isStringLiteral(node.argumentExpression)) result = this.made(this.property(object, node.argumentExpression.text, node)?.value) ?? checked;
		} else if (this.storesLiteral(node, bindings, seen)) {
			// The target of list = [1, 2] fixed the storage of the new list.
			const items = item => item.kind === 'union' ? item.items : [item], empty = item => ['null', 'undefined'].includes(item.kind);
			const target = items(this.expression(node.left, bindings, seen)).filter(item => !empty(item));
			result = this.narrowEffective(this.union([...target.length ? target : items(this.type(targetType(this.checker, node.left), bindings)).filter(item => !empty(item)),
				...items(this.expression(node.right, bindings, seen)).filter(empty)]), checked);
		} else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) result=this.expression(node.right,bindings,seen);
		else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken,ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
			const left=this.expression(node.left,bindings,seen), parts=left.kind==='union'?left.items:[left];
			const truthy=node.operatorToken.kind===ts.SyntaxKind.BarBarToken;
			const selected=parts.filter(item => node.operatorToken.kind===ts.SyntaxKind.QuestionQuestionToken ? !['null','undefined'].includes(item.kind) : this.canBeTruthy(item,truthy))
				.map(item => item.kind==='boolean' && item.literal===undefined && node.operatorToken.kind!==ts.SyntaxKind.QuestionQuestionToken ? this.type(truthy ? this.checker.getTrueType() : this.checker.getFalseType()) : item);
			result=this.union([...selected,this.expression(node.right,bindings,seen)]);
		} else if (ts.isBinaryExpression(node) && arithmetic.has(node.operatorToken.kind) && checked.kind !== 'string') {
			const left = this.expression(node.left, bindings, seen), right = this.expression(node.right, bindings, seen);
			// Use the same promoted result as the emitter. In particular an
			// integer operand can participate in a floating operation.
			const promoted = this.machine?.operations?.get(node)?.result;
			if (promoted && promoted !== 'bool')
				result = promoted === 'f64' ? { kind: 'number' } : { kind: 'native', name: promoted };
			else result = left.kind === 'native' ? left : right.kind === 'native' ? right : checked;
		} else if (ts.isPrefixUnaryExpression(node) && node.operator !== ts.SyntaxKind.ExclamationToken || ts.isPostfixUnaryExpression(node)) {
			const operand = this.expression(node.operand, bindings, seen); result = operand.kind === 'native' ? operand : checked;
		} else if (ts.isConditionalExpression(node)) result = this.union([this.expression(node.whenTrue, bindings, seen), this.expression(node.whenFalse, bindings, seen)]);
		else if (ts.isAwaitExpression(node)) {
			const promise = this.expression(node.expression, bindings, seen);
			result = this.isPromise(promise) ? promise.args[0] ?? checked :
				promise.kind === 'native' ? promise : checked;
		} else if (ts.isYieldExpression(node) && !node.asteriskToken) result = this.union([checked, { kind: 'undefined' }]);
		else if (ts.isNewExpression(node) && this.machine?.inferredSets?.has(node)) {
			const element = this.setElement(node);
			result = element ? { ...checked, args: [element] } : checked;
		} else if (ts.isNewExpression(node) && this.machine?.exactCalls?.has(node)) {
			const exact = this.machine.exactCalls.get(node);
			result = { ...checked, args: checked.args.map((arg, index) => exact[index] && exact[index] !== 'f64' ? this.showing(this.stored(arg, exact[index]), arg) : arg) };
		} else if (ts.isCallExpression(node)) {
			const signature = this.checker.getResolvedSignature(node), declaration = signature?.declaration, intrinsic = this.intrinsic(node.expression);
			if (intrinsic?.kind === 'object-assign') { const target=this.expression(node.arguments[0],bindings,seen),fields=new Map();for(const argument of node.arguments){const value=this.expression(argument,bindings,seen);for(const symbol of value.type?.getProperties() ?? []){const field=this.property(value,symbol.name,argument);if(field)fields.set(symbol.name,field);}for(const [name,field]of value.fields ?? [])fields.set(name,field);}result={...checked,fields,nativeOrigin:target.nativeOrigin ?? null,fresh:target.fresh}; }
			else if (intrinsic?.kind === 'number-conversion') result = { ...checked, kind: 'number' };
			else if (intrinsic?.kind === 'promise-resolve' && node.arguments[0]) {
				// Promise.resolve<Lamp>({ level: 1 }) delivers a Lamp, whose level can also store a null.
				const input = node.typeArguments?.length ? this.type(this.checker.getTypeFromTypeNode(node.typeArguments[0]), bindings) : this.expression(node.arguments[0], bindings, seen);
				result = { ...checked, args: [this.isPromise(input) ? input.args[0] : input] };
			}
			// The fixed-length SDK state tuple is expanded by TypeScript. Its
			// length argument is not a representation of the element type.
			else if (intrinsic?.kind === 'declaration' && declaration?.name?.text === 'stateTuple' &&
				checked.kind === 'tuple' && node.arguments.length === 2) result = checked;
			else if (intrinsic?.kind === 'numeric-conversion') result = { ...checked, kind: 'native', name: intrinsic.name };
			else if (declaration && !seen.has(declaration)) {
				const inferred = this.callBindings(node, bindings, seen);
				const returnType = !isUntyped(declaration) && this.checker.getTypeFromTypeNode(writtenType(declaration));
				if (returnType) {
					const effective = this.type(returnType, inferred);
					// Resolved signatures handle conditional/mapped types; explicit generic references use our effective kinds.
					// The { [P in keyof T]: Awaited<T[P]> } of Promise.all() is a list only after TypeScript has resolved it.
					const [mapped, list] = this.isPromise(effective) && this.isPromise(checked) ? [effective.args[0], checked.args[0]] : [effective, checked];
					const isResolved = mapped?.type?.objectFlags & ts.ObjectFlags.Mapped && ['array', 'tuple'].includes(list?.kind);
					if (!isResolved && (this.needsEffective(effective) || [...inferred.values()].some(value=>this.needsEffective(value))))
						result = this.readonlyTupleContract(effective, checked);
					if (this.machine && this.isOnlyBody(declaration, unwrap(node.expression))) result = this.resultOf(declaration, result, inferred, seen);
				} else if (declaration.asteriskToken) {
					const yielded = [];
					const visit = child => {
						if (ts.isFunctionLike(child) && child !== declaration) return;
						if (ts.isYieldExpression(child)) { const value = child.expression ? this.expression(child.expression, inferred, seen) : {kind:'undefined'}; yielded.push(child.asteriskToken ? this.iterableElement(value) ?? {kind:'unknown'} : value); }
						ts.forEachChild(child, visit);
					};
					visit(declaration.body);
					result = yielded.some(value=>this.needsEffective(value)) ? { ...checked, args: [this.union(yielded), ...checked.args.slice(1)] } : checked;
				} else {
					const returned = this.returns(declaration, inferred, seen);
					if (returned) result = this.isAsync(declaration) && this.isPromise(checked) ? { ...checked, args: [this.promiseValue(returned)] } : returned;
					// Another function of this type can return a record with more keys.
					if (!this.isOnlyBody(declaration, unwrap(node.expression))) result = this.alias(result);
				}
			}
			// A callback that keeps or changes the record is another name of the result.
			if (this.machine && ['filter', 'find'].includes(this.newValues.listMethod(node)) && !this.newValues.readsOnly(node.arguments[0])) result = this.alias(result);
			if (intrinsic?.kind === 'thread-spawn') {
				const worker = this.inferredWorker(node.arguments[0]);
				if (worker) result = { ...checked, args: [worker.value], worker };
			} else if (intrinsic?.kind === 'thread-join' && ts.isPropertyAccessExpression(node.expression) && this.isPromise(checked)) {
				const { worker } = this.expression(node.expression.expression, bindings, seen);
				if (worker) {
					const frozen = worker.value.kind === 'native' ? worker.value : this.workerFields(checked.args[0], worker.actual);
					if (frozen) result = { ...checked, args: [frozen] };
				}
			}
			// The Awaited<T> of spawn() and the Frozen<T> of join() are the text or machine number that TypeScript shows for them.
			if (['thread-spawn', 'thread-join'].includes(intrinsic?.kind) && result.args?.[0]?.kind === 'unresolved' &&
				['native', 'string', 'boolean'].includes(checked.args?.[0]?.kind)) result = checked;
		}
		// TypeScript shows a Stack<never> for the new Stack([]) of a Stack<i32>. The empty list holds nothing yet.
		if (this.machine && ts.isNewExpression(node) && !node.typeArguments && result.args?.some(item => item.kind === 'never')) {
			const place = (node.arguments ?? []).every(item => this.#isNewEmpty(item)) && this.parts(this.checker.getContextualType(node)).map(part => this.type(part, bindings)).find(part => part.symbol && part.symbol === result.symbol && part.args?.length === result.args.length);
			if (place && result.args.every((item, i) => item.kind === 'never' || !this.assignable(item, place.args[i]) && !this.assignable(place.args[i], item))) result = place;
		}
		// The numeric pass knows which canonical promise producer ran and
		// the actual representation after each implicit conversion.
		const settled = this.machine?.projected?.get(node)?.awaited;
		if (settled && this.isPromise(result)) {
			// Only the numbers of E | undefined take the type that the callbacks store. TypeScript shows never for a handler without a result.
			const shown = result.args[0] ?? {}, leaves = item => item.kind === 'union' ? item.items.flatMap(leaves) : item.kind === 'never' ? [] : [item];
			const isNumber = item => item.kind === 'number' || item.kind === 'native', items = leaves(shown);
			const own = item => this.storing(this.stored(item, settled), item.literal === undefined ? item.members : [item.literal]);
			result = { ...result, args: [items.some(isNumber) ? this.union(items.map(item => isNumber(item) ? own(item) : item)) : own(shown)] };
		}
		// A step of an optional chain only runs on a present receiver.
		if (result.kind === 'union' && isChainReceiver(node))
			result = this.union(result.items.filter(item => !['null', 'undefined'].includes(item.kind)));
		// An assertion proves no value. TypeScript widens the literal in rows.push({ mode: 2 }), but its parts keep their values.
		if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node) && !(contextual && this.isRestLiteral(node))) {
			// The elements of [{ on: true }, { on: false }] have one type, and each new record can store its values.
			if (this.machine && ts.isArrayLiteralExpression(node)) result = this.opened(result, checked);
			result = this.showing(result, checked);
		}
		// Another function in a variable, field or list can return a record with more keys.
		const body = result.kind === 'object' && result.type?.getCallSignatures()[0]?.declaration;
		if (body?.body && this.isOnlyBody(body, unwrap(node))) result = { ...result, isOnly: true };
		this.inProgress.delete(node);
		if (!bindings.size) this.expressionCache.set(node, result);
		return result;
	}
	constraintView(value,seen=new Map()) {
		if(seen.has(value))return seen.get(value);const result={...value,fresh:false};seen.set(value,result);
		const checked=value.type&&this.type(value.type,value.substitutions);
		if(value.items)result.items=value.items.map((item,index)=>this.constraintView(!this.needsEffective(item)&&checked?.items?checked.items[index]??item:item,seen));
		if(value.fields)result.fields=new Map([...value.fields].map(([name,field])=>{const actual=checked&&this.property(checked,name),effective=this.needsEffective(field.value)?field.value:actual?.value??field.value;return [name,{...field,readonly:actual?.readonly??field.readonly,value:this.constraintView(effective,seen)}];}));
		return result;
	}
	alias(value, seen = new Map(), change = { fresh: false, isExact: undefined }) {
		if (seen.has(value)) return seen.get(value);
		const isChanged = value.fresh || value.isExact && !change.isExact, result = isChanged ? { ...value, ...change, ...value.isHidden && { isExact: undefined } } : { ...value }, next = item => this.alias(item, seen, change);
		seen.set(value, result);
		// The name of a new { name: 'a' } can take any text as soon as another name reaches the record.
		// The code of a script's { code: 200 } can take any number.
		const slot = value.fresh && value.type && (value.fields ? name => this.property(this.type(value.type, value.substitutions), name)?.value :
			value.kind === 'array' ? () => this.element(this.type(value.type, value.substitutions)) : undefined);
		const widened = (item, name) => {
			const shown = slot && ['string', 'boolean', 'number'].includes(item.kind) && item.literal !== undefined && slot(name);
			return shown && shown.kind === item.kind && shown.literal === undefined ? shown : item;
		};
		for (const list of ['items', 'args']) if (value[list]) result[list] = value[list].map(item => next(widened(item)));
		if (value.fields) result.fields = new Map([...value.fields].map(([name, field]) => [name, { ...field, value: next(widened(field.value, name)) }]));
		if (isChanged || ['items', 'args'].some(list => value[list]?.some((item, i) => item !== result[list][i])) || value.fields && [...value.fields].some(([name, field]) => field.value !== result.fields.get(name).value)) return result;
		seen.set(value, value);
		return value;
	}
	// A new list or record that leaves its expression. Its numbers are stored and it can
	// have several names, but its keys stay exactly known.
	made(value) {
		return value && this.alias(value, new Map(), { fresh: false, isExact: true });
	}
	// Whether this new list or record is part of a rest argument. TypeScript has no context for it.
	isRestLiteral(node) {
		if (!ts.isObjectLiteralExpression(node) && !ts.isArrayLiteralExpression(node)) return false;
		for (let parent = node.parent; ; node = parent, parent = node.parent) {
			if (ts.isCallExpression(parent)) return parent.arguments.includes(node) && !!(this.checker.getContextualType(node)?.flags & ts.TypeFlags.Any);
			if (!(ts.isObjectLiteralExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isPropertyAssignment(parent) || ts.isParenthesizedExpression(parent) ||
				ts.isConditionalExpression(parent) && parent.condition !== node)) return false;
		}
	}
	// Whether this name always runs this body. A variable, field or parameter can
	// hold another function of the same type, and a subclass can override a method.
	// A decorator can put another function in the place of a method.
	isOnlyBody(body, callee) { return this.otherBodies(body, callee)?.length === 0; }
	/** The functions that can also run where a call or read names this one, or undefined if they are not known. */
	otherBodies(body, callee) {
		if (!this.#isNamed(body, callee)) return;
		if (callee === body || !ts.isClassLike(body.parent) || ts.isPrivateIdentifier(body.name) || !ts.isPropertyAccessExpression(callee) || this.#isInstance(callee.expression)) return [];
		const { effects } = this.narrowing;
		return effects.returning(callee.expression, body.name.text).length ? undefined : effects.hiddenBodies(body);
	}
	#isNamed(body, callee) {
		if (callee === body) return true;
		if ([body, body.parent].some(item => item?.modifiers?.some(ts.isDecorator))) return false;
		const symbol = this.symbol(ts.isPropertyAccessExpression(callee) ? callee.name : callee), holder = symbol?.valueDeclaration;
		if (ts.isFunctionDeclaration(body)) return holder === body;
		// const o = { make() { return [1]; } } keeps its method if no store of the program names it.
		const literal = ts.isPropertyAssignment(body.parent) || ts.isParenthesizedExpression(body.parent) ? ts.findAncestor(body, ts.isObjectLiteralExpression) : body.parent;
		if (literal && ts.isObjectLiteralExpression(literal) && ts.isPropertyAccessExpression(callee)) {
			const own = ts.isPropertyAssignment(holder ?? body) ? unwrap(holder.initializer) : holder;
			return own === body && !this.newValues.stores.any(callee.name.text) && this.#isLiteral(callee.expression, holder.parent);
		}
		if (!ts.isClassLike(body.parent)) return !!holder && ts.isVariableDeclaration(holder) && !!(holder.parent.flags & ts.NodeFlags.Const) && !!holder.initializer && unwrap(holder.initializer) === body;
		if (!body.name || ts.isPrivateIdentifier(body.name)) return !!body.name;
		// The name of override ['ids']() is known as well. Any other computed name can be every name.
		const nameOf = ({ name }) => {
			const type = name && ts.isComputedPropertyName(name) && this.checker.getTypeAtLocation(name.expression);
			return !type ? name?.text : type.isStringLiteral() ? type.value : type.flags & ts.TypeFlags.ESSymbolLike ? undefined : '*';
		};
		this.overrides ??= new Set(this.files.filter(file => !file.isDeclarationFile).flatMap(file => {
			const names = [], visit = node => {
				if (ts.isClassLike(node) && node.heritageClauses?.some(item => item.token === ts.SyntaxKind.ExtendsKeyword)) names.push(...node.members.map(nameOf));
				ts.forEachChild(node, visit);
			};
			visit(file);
			return names;
		}));
		return holder === body && ts.isIdentifier(body.name) && !this.overrides.has(body.name.text) && !this.overrides.has('*');
	}
	// Whether this value is a class or an instance for sure. TypeScript can show other values as an instance as well.
	#isInstance(node) {
		node = unwrap(node);
		if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword || ts.isNewExpression(node)) return true;
		const holder = ts.isIdentifier(node) ? this.symbol(node)?.valueDeclaration : undefined;
		return !!holder && (ts.isClassLike(holder) || ts.isVariableDeclaration(holder) && !!(holder.parent.flags & ts.NodeFlags.Const) && !!holder.initializer && this.#isInstance(holder.initializer));
	}
	// Whether this name, or the o.q of a const o = { q: {} }, always stands for this literal.
	#isLiteral(node, literal) {
		node = unwrap(node);
		const holder = this.symbol(ts.isPropertyAccessExpression(node) ? node.name : node)?.valueDeclaration;
		if (!holder?.initializer || unwrap(holder.initializer) !== literal) return false;
		if (ts.isVariableDeclaration(holder)) return !!(holder.parent.flags & ts.NodeFlags.Const);
		return ts.isPropertyAssignment(holder) && ts.isPropertyAccessExpression(node) && !this.newValues.stores.any(node.name.text) && this.#isLiteral(node.expression, holder.parent);
	}
	canBeTruthy(value, truthy) {
		if(['null','undefined','void'].includes(value.kind)) return !truthy;
		if(value.kind==='boolean' && value.literal!==undefined) return (value.literal==='true')===truthy;
		if(['number','string'].includes(value.kind) && value.literal!==undefined) return !!value.literal===truthy;
		if(['object','array','tuple','symbol'].includes(value.kind)) return truthy;
		return true;
	}
	narrowEffective(value, checked) {
		// The r of typeof r === 'number' ? r : String(r) has no value left.
		if (checked.kind === 'never') return checked;
		if (value.kind !== 'union' || !checked.type) return value;
		// The SDK next() union carries generic placeholders plus our concrete
		// substitutions. Compare its discriminant after a done check, without
		// asking TypeScript to assign the unsubstituted T to a concrete tuple.
		const iteratorArm = t => this.trustedIntrinsics.has(t.symbol) &&
			(t.symbol.name === 'IteratorYieldResult' || t.symbol.name === 'IteratorReturnResult');
		if (this.machine && iteratorArm(checked) && value.items.every(iteratorArm)) {
			const sameArm = value.items.filter(t => t.symbol === checked.symbol);
			if (sameArm.length) return this.union(sameArm);
		}
		const number = item => this.checker.isTypeAssignableTo(item, this.checker.getNumberType());
		const items = value.items.filter(item => item.type ? this.checker.isTypeAssignableTo(item.type, checked.type) :
			item.kind === 'native' ? (checked.type.isUnion() ? checked.type.types : [checked.type]).some(number) : !(item.kind === 'undefined' && checked.kind !== 'undefined' && checked.kind !== 'union'));
		return items.length ? this.union(items) : value;
	}
	bindingValue(binding, bindings, seen) {
		const pattern = binding.parent, owner = pattern.parent;
		const loop = ts.isVariableDeclaration(owner) && ts.isForOfStatement(owner.parent.parent) && owner.parent.parent;
		let source = ts.isBindingElement(owner) ? this.bindingValue(owner, bindings, seen) : owner.initializer ? this.expression(owner.initializer, bindings, seen) :
			loop && this.machine && this.iterationElement(this.expression(loop.expression, bindings, seen), !!loop.awaitModifier) || this.type(this.checker.getTypeAtLocation(owner), bindings);
		if (!source) return;
		// An exhausted outer iterator yields undefined. Destructuring
		// that as a nested array throws before the inner bindings exist.
		// Keep any outer default and the tuple members' own nullability.
		if (ts.isBindingElement(owner) && ts.isArrayBindingPattern(pattern) && source.kind === 'union') {
			const present = source.items.filter(item => item.kind !== 'undefined' && item.kind !== 'null');
			if (present.length) source = this.union(present);
		}
		if(binding.dotDotDotToken && ts.isObjectBindingPattern(pattern)){const omitted=new Set(pattern.elements.filter(item=>item!==binding).map(item=>(item.propertyName ?? item.name).text)),fields=new Map();for(const symbol of source.type?.getProperties() ?? []){if(!omitted.has(symbol.name)){const field=this.property(source,symbol.name,binding);if(field)fields.set(symbol.name,field);}}for(const[name,field]of source.fields ?? [])if(!omitted.has(name))fields.set(name,field);return {...this.type(this.checker.getTypeAtLocation(binding.name),bindings),fields,fresh:true,nativeOrigin:null};}
		if (binding.dotDotDotToken) {
			// The rest of a list pattern is a new list.
			const rest = this.type(this.checker.getTypeAtLocation(binding.name), bindings), first = pattern.elements.indexOf(binding);
			if (rest.kind === 'array') return { ...rest, items: [source.kind === 'tuple' ? this.union(source.items.slice(first)) : this.element(source)], fresh: true, nativeOrigin: null };
			return rest.kind === 'tuple' && source.kind === 'tuple' ? { ...rest, items: source.items.slice(first), fresh: true, nativeOrigin: null } : rest;
		}
		let value = ts.isArrayBindingPattern(pattern) ? this.element(source, pattern.elements.indexOf(binding)) : this.property(source, (binding.propertyName ?? binding.name).text, binding)?.value;
		if (binding.initializer && value) value = this.union([...(value.kind === 'union' ? value.items : [value]).filter(item => item.kind !== 'undefined'), this.expression(binding.initializer, bindings, seen)]);
		if (value && this.containsNative(value)) return value;
		const shown = this.type(this.checker.getTypeAtLocation(binding.name), bindings), width = this.machine?.lengthReads?.get(binding);
		return width ? this.withNumber(shown, width) : shown;
	}
	iterableElement(value) {
		if (value.kind === 'array' || value.kind === 'tuple') return this.element(value);
		if (value.kind === 'union') return this.union(value.items.map(item => this.iterableElement(item) ?? {kind:'unknown'}));
		if (this.trustedIntrinsics.has(value.symbol) && ['Generator','Iterable','IterableIterator','IteratorObject','ArrayIterator','Set','ReadonlySet','SetIterator'].includes(value.symbol?.name)) return value.args[0];
	}


	protocolIterator(value, asynchronous=false) {
		const find=name=>value.type?.getProperties().find(property=>property.declarations?.some(declaration=>{
			const expression=declaration.name && ts.isComputedPropertyName(declaration.name)?declaration.name.expression:undefined,symbol=expression && this.symbol(expression);
			return symbol?.name===name && this.intrinsic(symbol) && symbol.declarations?.every(item=>item.parent?.name?.text==='SymbolConstructor');
		}));
		const asyncMethod=asynchronous && find('asyncIterator'),method=asyncMethod || find('iterator');
		const call=method && this.property(value,method.name)?.value.type?.getCallSignatures()[0];
		return call ? {value:this.type(this.checker.getReturnTypeOfSignature(call),value.substitutions),asynchronous:!!asyncMethod,methodName:method.name}:undefined;
	}
	protocolCall(iterator,name,args,required=false) {
		const field=this.property(iterator,name);
		if(!field)return required?'iterator '+name+' method is missing':undefined;
		const alternatives=field.value.kind==='union'?field.value.items:[field.value];
		for(const method of alternatives){
			if(['undefined','null'].includes(method.kind)){if(required)return 'iterator '+name+' may be missing';continue;}
			const signatures=method.type?.getCallSignatures() ?? [];
			const accepts=signature=>{
				if(signature.thisParameter){const parameter=signature.thisParameter;if(this.assignable(iterator,this.type(this.checker.getTypeOfSymbolAtLocation(parameter,parameter.valueDeclaration ?? parameter.declarations?.[0]))))return false;}
				for(let index=0;index<signature.parameters.length;index++){
					const parameter=signature.parameters[index],declaration=parameter.valueDeclaration ?? parameter.declarations?.[0],type=this.type(this.checker.getTypeOfSymbolAtLocation(parameter,declaration),iterator.substitutions);
					if(declaration?.dotDotDotToken){
						const tails=type.kind==='union'?type.items:[type],values=args.slice(index);
						return tails.some(tail=>{if(tail.kind==='tuple'){if(tail.rest || values.length!==tail.items.length)return false;return values.every((value,at)=>!this.assignable(value,tail.items[at]));}return tail.kind==='array' && values.every(value=>!this.assignable(value,this.element(tail)));});
					}
					if(index>=args.length){if(!declaration?.questionToken&&!declaration?.initializer)return false;continue;}
					const expected=declaration?.initializer?this.union([type,{kind:'undefined'}]):type;
					if(this.assignable(args[index],expected))return false;
				}
				return true;
			};
			if(!signatures.some(accepts))return 'iterator '+name+' cannot accept the arguments supplied by the iteration protocol';
		}
	}

	protocolResults(iterator,name) {
		const field=this.property(iterator,name),values=field?.value.kind==='union'?field.value.items:field?[field.value]:[],results=[];
		for(const value of values)for(const signature of value.type?.getCallSignatures() ?? []){
			const declaration=signature.declaration,checked=this.type(this.checker.getReturnTypeOfSignature(signature),iterator.substitutions);
			// TypeScript shows a boolean for the true of return() { return { done: true, value: undefined }; }.
			const inferred=declaration?.body&&isUntyped(declaration)&&!declaration.asteriskToken?this.returns(declaration,iterator.substitutions,undefined,true):undefined;
			results.push(inferred?(this.isAsync(declaration)&&this.isPromise(checked)?{...checked,args:[this.promiseValue(inferred)]}:inferred):checked);
		}
		return results;
	}
	protocolValues(results,asynchronous,completed=false) {
		const values=[];
		for(let result of results){
			if(asynchronous)result=this.promiseValue(result);
			for(const item of result.kind==='union'?result.items:[result]){
				const done=this.property(item,'done')?.value;
				if(completed?(!done || done.kind==='undefined' || done.kind==='boolean'&&done.literal==='false'):(done?.kind==='boolean'&&done.literal==='true'))continue;
				const field=this.property(item,'value'),checked=item.type && this.property(this.type(item.type,item.substitutions),'value');
				values.push(field?(this.needsEffective(field.value)?this.constraintView(field.value):checked?.value ?? field.value):{kind:'unknown'});
			}
		}
		return values.length?this.union(values):{kind:'never'};
	}
	iteratorOutputIssue(iterator,asynchronous) {
		const next=this.protocolResults(iterator,'next');if(!next.length)return 'iterator next result requires a concrete protocol result';
		if(asynchronous===undefined)asynchronous=next.some(result=>this.isPromise(result));
		const yielded=this.protocolValues(next,asynchronous);
		if(this.unknownValue(yielded))return 'iterator next result requires a concrete yield value';
		for(const method of ['return','throw']){
			const results=this.protocolResults(iterator,method);if(!results.length)continue;
			const value=this.protocolValues(results,asynchronous),issue=this.assignable(value,yielded);
			if(issue)return 'iterator '+method+' may yield an incompatible value: '+issue;
		}
	}
	iteratorCloseIssue(value) {
		if(!this.property(value,'next')?.value.type?.getCallSignatures().length)return;
		const symbol=[...this.trustedIntrinsics.keys()].find(item=>item.name==='Error'&&item.declarations?.some(ts.isInterfaceDeclaration));
		return this.protocolCall(value,'return',[]) ?? this.protocolCall(value,'throw',[symbol?this.type(this.checker.getDeclaredTypeOfSymbol(symbol)):{kind:'unknown'}]) ?? this.iteratorOutputIssue(value);
	}

	iterationCompletion(value,asynchronous=false) {
		if(value.kind==='union')return this.union(value.items.map(item=>this.iterationCompletion(item,asynchronous)));
		const protocol=this.protocolIterator(value,asynchronous);if(!protocol)return {kind:'unknown'};
		const results=['next','return','throw'].flatMap(name=>this.protocolResults(protocol.value,name));
		const completed=this.protocolValues(results,protocol.asynchronous,true);return asynchronous&&!protocol.asynchronous?this.promiseValue(completed):completed;
	}

	iterationElement(value, asynchronous=false) {
		if(value.kind==='union')return this.union(value.items.map(item=>this.iterationElement(item,asynchronous) ?? {kind:'unknown'}));
		const known=this.iterableElement(value),protocol=this.protocolIterator(value,asynchronous);
		if(known&&!protocol?.asynchronous)return asynchronous?this.promiseValue(known):known;
		if(!protocol)return;
		const yielded=this.protocolValues(this.protocolResults(protocol.value,'next'),protocol.asynchronous);
		return asynchronous&&!protocol.asynchronous?this.promiseValue(yielded):yielded;
	}

	parameterContract(node, original, parameter, bindings) {
		const checked = () => this.type(this.checker.getTypeOfSymbolAtLocation(parameter, node));
		// The A of a P<A> = (a: A[]) => void belongs to the type of the function and not to this call.
		const owner = original?.parent;
		if (owner && (ts.isFunctionTypeNode(owner) || ts.isCallSignatureDeclaration(owner)) && !owner.typeParameters) return checked();
		if (!original || !this.widensResult(node) && ![...bindings.values()].some(value => this.needsEffective(value))) return checked();
		// A declared primitive T is already exact in the SDK constructor.
		// Preserve the checker's instantiated resolver overloads, including
		// the conditional [] vs [value] rest tuple.
		if (this.machine && ts.isNewExpression(node) && node.typeArguments?.length === 1 &&
			this.intrinsic(node.expression, 'promise') &&
			this.nativeKind(this.checker.getTypeFromTypeNode(node.typeArguments[0]))) return checked();
		const target = this.type(this.checker.getTypeAtLocation(original), bindings);
		return target.kind === 'unresolved' ? this.readonlyTupleContract(target, checked()) : target;
	}

	// SharedData<T> and Frozen<T> can map a fixed scalar tuple, an array
	// of these tuples or an array of scalars to a readonly view. Require the
	// original checker type and identity of every scalar in that view. Coercions,
	// variadic tuples, unions and widened fields keep the original checks.
	readonlyTupleContract(target, resolved) {
		if (!this.machine || target.kind !== 'unresolved' || !(target.type?.flags & ts.TypeFlags.Conditional) ||
			target.args?.length !== 1) return target;
		const input = target.args[0];
		if (!input.type || input !== this.type(input.type)) return target;
		const array = input.kind === 'array';
		if (array && (resolved.kind !== 'array' || !resolved.readonly)) return target;
		const tuple = array ? input.items[0] : input;
		const view = array ? resolved.items[0] : resolved;
		if (array && tuple?.kind === 'native' && tuple === view) return resolved;
		if (tuple?.kind !== 'tuple' || tuple.rest || !tuple.items.length ||
			view?.kind !== 'tuple' || view.rest || !view.readonly || view.items.length !== tuple.items.length) return target;
		return tuple.items.every((item, i) =>
			['native', 'string', 'boolean'].includes(item.kind) && item === view.items[i]) ? resolved : target;
	}

	needsEffective(value, seen=new Set()) {
		if(!value||seen.has(value))return false;seen.add(value);
		return value.kind==='native'||value.storage!==undefined||value.nativeOrigin===null||[...(value.items??[]),...(value.args??[]),...[...(value.fields?.values()??[])].map(field=>field.value)].some(item=>this.needsEffective(item,seen));
	}
	storesLiteral(node, bindings, seen) {
		if (!this.machine || !ts.isBinaryExpression(node) || !stores.has(node.operatorToken.kind) || ts.isArrayLiteralExpression(node.left) ||
			ts.isObjectLiteralExpression(node.left)) return false;
		const value = this.expression(node.right, bindings, seen);
		return (value.kind === 'union' ? value.items : [value]).some(item => item.fresh);
	}
	containsNative(value, seen = new Set()) {
		if (!value || seen.has(value)) return false; seen.add(value);
		return Object.hasOwn(value, 'nativeOrigin') || value.kind === 'native' || [...(value.items ?? []), ...(value.args ?? []), ...[...(value.fields?.values() ?? [])].map(field => field.value)].some(item => this.containsNative(item, seen));
	}
	promiseValue(description) {
		if (description.kind === 'union') return this.union(description.items.map(item=>this.promiseValue(item)));
		return this.isPromise(description) ? description.args[0] ?? {kind:'unknown'} : description;
	}
	isAsync(declaration) { return declaration?.modifiers?.some(item=>item.kind===ts.SyntaxKind.AsyncKeyword) ?? false; }
	isPromise(description) {
		return description.kind === 'object' && this.trustedIntrinsics.get(description.symbol)?.kind === 'promise';
	}

	unknownValue(description, seen=new Set(), path='', open=new Map()) {
		if(!description || seen.has(description))return;seen.add(description);
		if(description.kind==='unknown')return path || 'value';
		// Type variables and unresolved conditional analysis remain symbolic until
		// a use instantiates them; they do not establish a catch-all value type.
		if(description.kind==='parameter' || description.kind==='unresolved')return;
		const inner=(value,label)=>this.unknownValue(value,seen,path+label,open);
		for(const [index,item]of (description.items ?? description.args ?? []).entries()){const issue=inner(item,'type argument '+(index+1)+': ');if(issue)return issue;}
		if(description.kind!=='object')return;
		if(description.nativeOrigin || this.isPromise(description))return;
		// A method of Box<T> can return Box<U> or Box<Box<T>>. Every such type has the
		// same members, and its arguments were checked above.
		const depth=open.get(description.symbol) ?? 0;
		if((description.args?.length || description.substitutions?.size || description.type?.aliasTypeArguments) && depth>=3){
			// The arguments of an alias such as D<T[]> are not among the args.
			for(const item of description.type?.aliasTypeArguments ?? []){const issue=inner(this.type(item,description.substitutions),'type argument: ');if(issue)return issue;}
			return;
		}
		open.set(description.symbol,depth+1);
		try{
			for(const signature of [...(description.type?.getCallSignatures() ?? []),...(description.type?.getConstructSignatures() ?? [])]){
				for(const parameter of signature.parameters){const type=this.type(this.checker.getTypeOfSymbolAtLocation(parameter,parameter.valueDeclaration ?? parameter.declarations?.[0]),description.substitutions);const issue=inner(type,'parameter '+parameter.name+': ');if(issue)return issue;}
				const issue=inner(this.type(this.checker.getReturnTypeOfSignature(signature),description.substitutions),'return: ');if(issue)return issue;
			}
			for(const index of description.type ? this.checker.getIndexInfosOfType(description.type):[]){const issue=inner(this.type(index.type,description.substitutions),'index value: ');if(issue)return issue;}
			for(const name of new Set([...(description.type?.getProperties().map(property=>property.name) ?? []),...(description.fields?.keys() ?? [])])){
				const field=this.property(description,name);if(!field)continue;
				const issue=inner(field.value,name+': ');if(issue)return issue;
			}
		}finally{open.set(description.symbol,depth);}
	}
	label(description) {
		if (description.enumeration) return this.checker.typeToString(description.enumeration);
		if (description.members || description.kind === 'native') return description.members?.join(' | ') ?? description.name;
		if (description.kind === 'number' && !description.type && description.literal !== undefined) return String(description.literal);
		if (description.kind === 'union') return description.items.map(item => this.label(item)).join(' | ');
		if (description.kind === 'array' && !description.type) return description.items.map(item => item.kind === 'union' ? '(' + this.label(item) + ')[]' : this.label(item) + '[]')[0];
		const text = description.type ? this.checker.typeToString(description.type) : description.kind;
		// The machine types are branded numbers. Print the names that a source writes.
		return this.machine ? text.replace(/\{ readonly \[__silictsNumericKind_(\w+)\]\?: "\1"; \}/g, 'a type mapped from $1').replace(/\bnumber\b/g, 'f64') : text;
	}
	/** Returns undefined for a valid assignment, otherwise an actionable reason. */
	assignable(source, target, state = new Set(), path = '', fresh = source.fresh ?? false) {
		// A mutable slot compares both ways. Without this record, each level of a nested list would double the work.
		if (!source.items && !source.fields || !target.items && !target.fields) return this.#compared(source, target, state, path, fresh);
		if (!this.#proven.has(source)) this.#proven.set(source, new WeakMap());
		const known = this.#proven.get(source), key = [fresh, state.size > 0, state.has('existing record'), state.has('existing list')].join();
		if (known.get(target)?.has(key)) return;
		const assumed = this.#assumed, issue = this.#compared(source, target, state, path, fresh);
		// A result inside of a recursive type can depend on a comparison that is still open.
		if (issue === undefined && assumed === this.#assumed) known.set(target, (known.get(target) ?? new Set()).add(key));
		return issue;
	}
	#proven = new WeakMap();
	#assumed = 0;
	#isScript = false;
	/** Compare the values of a script by their TypeScript types, without the storage of a fixed number. */
	inScript(run) {
		const proven = this.#proven;
		this.#proven = new WeakMap();
		this.#isScript = true;
		try { return run(); }
		finally { this.#isScript = false; this.#proven = proven; }
	}
	// The 1 | 5 of a list can be shown as a number, an i32 with these members or two literals.
	#valuesOnly(value, other) {
		const parts = item => item.kind === 'union' ? item.items : [item], isNumber = part => (part.kind === 'native' || part.kind === 'number') && !part.enumeration;
		const isFixed = part => isNumber(part) && (part.literal ?? part.members) !== undefined;
		const literals = part => part.members ? part.members.map(literal => ({ kind: 'number', literal })) : [part.isScripted || part.storage ? { kind: 'number', literal: part.literal } : part];
		const fixed = parts(other).filter(isFixed).flatMap(literals);
		return this.union(parts(value).flatMap(part => isFixed(part) ? literals(part) : this.#isScript && fixed.length && isNumber(part) ? fixed : [part]));
	}
	#compared(source, target, state, path, fresh) {
		const isMixed = value => (value.kind === 'union' ? value.items : [value]).some(part => part.isScripted || part.kind === 'number' && part.members);
		// Each reader converts the 5 of a 1 | 5 that a script and a typed module store in two types.
		if (source !== target && (this.#isScript || this.machine?.shares && (isMixed(source) || isMixed(target))))
			return this.member(this.#valuesOnly(source, target), this.#valuesOnly(target, source), state, path, fresh);
		// Nothing converts a number inside of a value that exists. The i32 of a 5 is no member of 0.5 | 5, which holds an f32.
		if (state.size && !fresh && source !== target) {
			const from = this.literalStorage(source), to = this.literalStorage(target), other = to && (value => value.kind === 'union' ? value.items : [value])(source).find(part => part.kind === 'native' && part.members && part.name !== to);
			if (other) return path + DISJOINT + other.name + ' cannot become ' + to + '; declare the same type for both values';
			const isScripted = value => (value.kind === 'union' ? value.items : [value]).some(part => part.isScripted);
			if (from && to && from !== to) return path + DISJOINT + from + ' cannot become ' + to + (isScripted(source) !== isScripted(target)
				? '; a record of a JavaScript file stores its numbers as f64, so copy the fields into a new { ... }' : '; declare the same type for both values');
			// A place that only reads an f32 accepts the f32 of a 0.5 | 5. A mutable place fails the reverse comparison.
			const parts = value => value.kind === 'union' ? value.items : [value], isMember = part => part.kind === 'number' && part.literal !== undefined && !part.enumeration;
			// { ...row } copies the i32 of a v: 1 | 3, although TypeScript accepts it for a v: f64.
			const isPlace = part => part.kind === 'native' || part.kind === 'number' && part.literal === undefined, place = state.has('copied field') && from && !to && parts(target).some(isPlace) && !parts(target).some(part => isPlace(part) && storageOf(part) === from) && parts(target).find(isPlace);
			if (place) return path + DISJOINT + from + ' cannot become ' + storageOf(place) + '; write the field, for example v: row.v';
			if (from && from !== 'f64' && parts(target).some(part => part.kind === 'native' && part.name === from && !part.enumeration) && parts(source).some(isMember))
				source = this.union(parts(source).map(part => isMember(part) ? this.storing(this.stored(part, from), [part.literal]) : part));
		}
		return this.member(source, target, state, path, fresh);
	}
	member(source, target, state, path, fresh) {
		const issue = this.#member(source, target, state, path, fresh);
		if (issue === undefined && !fresh && source !== target) this.inferred.link(source, target);
		return issue;
	}
	#member(source, target, state, path, fresh) {
		if (state.size > 32) return path + 'recursive type relation exceeds the bounded proof limit; simplify the declared type';
		if (source === target) return undefined;
		if (source.kind === 'any' || target.kind === 'any') return path + 'any is forbidden; use a concrete type or an explicit union';
		if (target.kind === 'unknown' || source.kind === 'never') return;
		if (source.kind === 'union') {
			for (const part of source.items) { const issue = this.member(part, target, new Set(state), path, part.fresh ?? fresh); if (issue) return issue; }
			return;
		}
		// Each value of an i32 with the members 1 and 3 needs its place in 1 | 2 | 3.
		if (source.members?.every(value => (target.items ?? [target]).some(part => part.kind === 'number' && part.literal === value ||
			part.members?.includes(value) && storageOf(part) === storageOf(source) && !part.enumeration))) return;
		if (target.kind === 'union') {
			// T constrained to a numeric union can select a different arm for each
			// instantiation. Prove every possible source arm against the full
			// target before falling back to parameter identity (T | undefined).
			if (source.kind === 'parameter' && source.constraint?.kind === 'union' &&
				source.constraint.items.every(item => item.kind === 'native' || item.kind === 'number') &&
				!this.assignable(source.constraint, target, new Set(state), path, fresh)) return;
			if(source.kind==='boolean'&&source.literal===undefined)return this.assignable({kind:'boolean',literal:'true'},target,new Set(state),path,fresh) ?? this.assignable({kind:'boolean',literal:'false'},target,new Set(state),path,fresh);
			const issues = target.items.map(part => this.member(source, part, new Set(state), path, fresh));
			if (issues.some(issue => issue === undefined)) return;
			if (source.kind === 'array' || source.kind === 'tuple' || ['Set', 'Map'].includes(source.nativeOrigin)) {
				const iterable = target.items.findIndex(item => item.symbol?.name === 'Iterable' && this.trustedIntrinsics.has(item.symbol));
				if (iterable >= 0) return issues[iterable];
			}
			// Optional callbacks include null and undefined as alternatives.
			// Report the mismatched signature instead of the first empty arm.
			if (source.type?.getCallSignatures().length) {
				const fn = target.items.findIndex(item => item.type?.getCallSignatures().length);
				if (fn >= 0) return issues[fn];
			}
			// A record that does not fit T | undefined names its field and not the undefined. The kind of a { kind: 's', t: 2.5 } names its record.
			const isRecord = item => item.kind === 'object' && !item.nativeOrigin, value = (item, name) => this.property(item, name)?.value;
			const isOther = item => item.type?.getProperties().some(({ name }) => { const own = value(item, name); return ['string', 'boolean'].includes(own?.kind) && own.literal !== undefined && value(source, name)?.literal !== own.literal; });
			const record = source.kind === 'object' ? target.items.findIndex(item => isRecord(item) && !isOther(item)) : -1;
			return issues[record >= 0 ? record : Math.max(0, source.kind === 'object' ? target.items.findIndex(isRecord) : -1)];
		}
		if (source.kind === 'unknown') return path + 'unknown is forbidden; provide a concrete type or an explicit union';
		if (source.kind === 'native' || target.kind === 'native') {
			// Every value of an enum is a value of its machine type, but not conversely.
			const [from, to] = [source, target].map(part => part.kind === 'native' ? part : this.stored(part, this.machine?.enumWidth?.(part.type) ?? 'f64'));
			if (from.kind === to.kind && from.name === to.name && (!to.enumeration || from.enumeration === to.enumeration))
				return target.members ? path + this.label(source) + ' is not assignable to ' + this.label(target) : undefined;
			const name = part => part.members ? part.name : this.label(part);
			return path + DISJOINT + name(source) + ' cannot become ' + name(target) + '; use an explicit numeric conversion';
		}
		if (source.kind === 'void' || target.kind === 'void') {
			if (source.kind === target.kind || target.kind === 'void' && source.kind === 'undefined') return;
			return path + 'void is only a discarded call result';
		}
		if (target.nativeOrigin && source.nativeOrigin !== target.nativeOrigin) return path + 'a genuine ' + target.nativeOrigin + ' value is required; structural objects and copied properties do not provide native storage';
		if (target.parts?.length) {
			for(const part of target.parts) { const issue=this.assignable(source,part,new Set(state),path,fresh); if(issue)return issue; } return;
		}
		if (source.parts?.length && source.parts.some(part => !this.assignable(part,target,new Set(state),path,fresh))) return;
		if (source.kind === 'unresolved' || target.kind === 'unresolved') {
			if (source.kind === 'unresolved' && target.kind === 'unresolved') {
				if (source.symbol && source.symbol === target.symbol && source.args.length === target.args.length && source.args.length) {
					const issues=source.args.map((arg,index)=>this.assignable(arg,target.args[index],new Set(state),path+'symbolic argument: ') ?? this.assignable(target.args[index],arg,new Set(state),path+'symbolic argument: '));
					if(issues.every(issue=>issue===undefined)) return;
				}
				if(source.indexed && target.indexed && !this.assignable(source.object,target.object,new Set(state)) && !this.assignable(target.object,source.object,new Set(state)) && !this.assignable(source.index,target.index,new Set(state)) && !this.assignable(target.index,source.index,new Set(state))) return;
				if(source.type===target.type && !source.args.length && !target.args.length) return;
			}
			return path + 'conditional/indexed generic types require a complete representation proof';
		}
		if (source.kind === 'parameter' || target.kind === 'parameter') {
			if (source.type === target.type) return;
			// The inherited add() { return this; } gives an instance of the derived class.
			if (source.type?.isThisType && target.type?.isThisType) return this.assignable(source.constraint, target.constraint, state, path, fresh);
			if (source.kind === 'parameter') return this.assignable(source.constraint, target, state, path, fresh);
			return path + 'a generic type parameter needs an explicit sound constraint';
		}
		// A new record proves nothing for the shared record of the same type that it holds.
		const pair = source.type?.id + '/' + target.type?.id;
		if (source.type && target.type && !source.fields && !source.fresh) {
			if (!source.isNew && state.has(pair)) return void this.#assumed++;
			state.add(source.isNew ? 'new ' + pair : pair);
		}
		if (source.fields && !fresh) state.add('existing record');
		const isCollection = this.machine && ['Set', 'Map'].includes(source.nativeOrigin);
		if ((isCollection || ['array','tuple'].includes(source.kind)) && target.kind==='object' && target.symbol?.name==='Iterable' && this.trustedIntrinsics.has(target.symbol)) {
			const issue=this.assignable(isCollection ? this.iterationElement(source) : this.element(source),target.args[0] ?? {kind:'unknown'},new Set(state).add('existing list'),path+'iterable element: ');
			const completion=target.args[1], hidden=completion?.symbol?.name==='IteratorCompletionUnobserved' && this.trustedIntrinsics.has(completion.symbol);
			return issue ?? this.assignable(target.args[2] ?? {kind:'undefined'},{kind:'undefined'},new Set(state),path+'iterator input: ') ?? (hidden?undefined:this.assignable({kind:'undefined'},completion ?? {kind:'undefined'},new Set(state),path+'iterator completion: '));
		}
		if (['array','tuple'].includes(source.kind) && target.kind==='object' && !target.nativeOrigin) {
			const indices=target.type ? this.checker.getIndexInfosOfType(target.type) : [], index=indices.find(item=>numericRepresentation(item.keyType).exact || (this.machine && this.nativeKind(item.keyType)==='i32'));
			const properties=target.type?.getProperties() ?? [];
			if(!target.classType && !indices.length && !properties.length && !target.type?.getCallSignatures().length && !target.type?.getConstructSignatures().length)return;
			if(index?.isReadonly && indices.length===1 && properties.every(item=>item.name==='length' && this.property(target,item.name)?.readonly) && !target.type.getCallSignatures().length && !target.type.getConstructSignatures().length) return this.assignable(this.element(source),this.type(index.type,target.substitutions),new Set(state),path+'readonly array-like element: ');
		}
		if (['array', 'tuple'].includes(source.kind) || ['array', 'tuple'].includes(target.kind)) {
			if (source.rest || target.rest) return path + 'variadic tuple assignments require a complete element proof; use a fixed tuple or array';
			if (!['array', 'tuple'].includes(source.kind) || !['array', 'tuple'].includes(target.kind)) return path + 'array shape does not match';
			if (source.readonly && !target.readonly) return path + 'readonly arrays cannot become mutable';
			const count = target.kind === 'tuple' ? target.items.length : source.kind === 'tuple' ? source.items.length : 1;
			if (target.kind === 'tuple' && source.kind !== 'tuple') return path + 'an array does not prove tuple length';
			for (let index = 0; index < count; index++) {
				const a = source.kind === 'tuple' ? source.items[index] : source.items[0], b = target.kind === 'tuple' ? target.items[index] : target.items[0];
				if (!a || !b) return path + 'tuple length does not match';
				const issue = this.assignable(a, b, new Set(state), path + 'element: ', a.fresh ?? false);
				if (issue) return issue;
				if (!target.readonly && !fresh && !source.isNew) {
					const reverse = this.assignable(b, a, new Set(state), path + 'mutable element is invariant: ');
					if (reverse) return this.storesOthers(a, b) ? path + 'mutable element is invariant: ' + this.storesOthers(a, b) + 'Declare the list as ' + this.label({ kind: 'array', items: [b] }) + ', or this place as readonly ' + this.label({ kind: 'array', items: [b] }) + ' if it only reads' : reverse;
				}
			}
			return;
		}
		const operation = this.operation(source, target);
		if (operation) return path + operation;
		if (source.kind !== 'object' || target.kind !== 'object') {
			if (source.type && target.type && this.checker.isTypeAssignableTo(source.type, target.type)) {
				// A type without members, such as {}, accepts a text.
				if (source.kind === 'string' && target.kind === 'object' && this.machine) this.machine.hidesText = true;
				return;
			}
			if (source.kind === target.kind && (target.literal === undefined || source.literal === target.literal)) return;
			return path + this.label(source) + ' is not assignable to ' + this.label(target);
		}
		if (this.isPromise(target)) {
			if (!this.isPromise(source)) return path + 'only genuine Promise values can use a Promise type; custom thenables are unsupported';
			let value = source.args[0] ?? {kind:'unknown'};
			const place = target.args[0] ?? {kind:'unknown'}, parts = item => item.kind === 'union' ? item.items : [item];
			// Nothing writes to a Promise, and a script converts what it awaits.
			if (this.#isScript && parts(place).some(part => part.kind === 'number') && !parts(place).some(part => part.kind === 'native'))
				value = this.union(parts(value).map(part => part.kind === 'native' && !part.enumeration ? { kind: 'number' } : part));
			return this.assignable(value, place, new Set(state), path + 'Promise value: ');
		}
		if (target.classType && (!source.classType || !this.derivesFrom(source.type, target.symbol))) return path + 'class types are nominal; construct the declared class or narrow with instanceof';
		if(['ArrayIterator','MapIterator','SetIterator','StringIterator'].includes(target.nativeOrigin) && source.nativeOrigin===target.nativeOrigin)return this.assignable(source.args[0] ?? {kind:'unknown'},target.args[0] ?? {kind:'unknown'},new Set(state),path+'iterator value: ');
		if(target.nativeOrigin==='Map' && target.symbol?.name==='ReadonlyMap' && source.nativeOrigin==='Map' && source.args.length===2 && target.args.length===2) return this.assignable(source.args[0],target.args[0],new Set(state),path+'readonly map key: ') ?? this.assignable(target.args[0],this.asked(source.args[0]),new Set(state),path+'readonly map key is invariant: ') ?? this.assignable(source.args[1],target.args[1],new Set(state),path+'readonly map value: ');
		if(target.nativeOrigin==='Set' && target.symbol?.name==='ReadonlySet' && source.nativeOrigin==='Set' && source.args.length===1 && target.args.length===1)return this.assignable(source.args[0],target.args[0],new Set(state),path+'readonly set element: ') ?? this.assignable(target.args[0],this.asked(source.args[0]),new Set(state),path+'readonly set input is invariant: ');
		if (source.symbol === target.symbol && source.args.length && target.args.length) {
			// The SDK iterator results only expose T through readonly value. A Map's
			// [K,V] can therefore be read as readonly [K,V] by an iterable consumer.
			// Keep checking the actual properties and do not trust user lookalikes.
			const readonlyResult = this.trustedIntrinsics.has(target.symbol) &&
				['IteratorYieldResult', 'IteratorReturnResult'].includes(target.symbol.name);
			// Conservative invariance also covers Map, Set, Signal, Shared and native generic handles.
			for (let index = 0; index < target.args.length; index++) {
				const lost = this.assignable(source.args[index], target.args[index], new Set(state), path + 'type argument: ');
				if (lost) return lost;
				const at = path + 'generic type argument is invariant: ', reverse = !readonlyResult && !source.isNew && this.assignable(target.args[index], source.args[index], new Set(state), at);
				if (reverse) return this.storesOthers(source.args[index], target.args[index]) ? at + this.storesOthers(source.args[index], target.args[index]) + 'Declare the value with the type argument ' + this.label(target.args[index]) : reverse;
			}
		}
		if(source.symbol===target.symbol && source.nativeOrigin && source.nativeOrigin===target.nativeOrigin && source.args.length===target.args.length)return;
		if (this.property(target, 'next')?.value.type?.getCallSignatures().length) {
			// A scalar next() method cannot satisfy IteratorResult. Keep the
			// normal signature checks below. Actual protocol consumers also
			// check the result and close channels at the iteration site.
			const results = this.protocolResults(target, 'next');
			if (!results.length || !results.every(result =>
				['native', 'number', 'string', 'boolean', 'bigint'].includes(result.kind))) {
				const issue = this.iteratorCloseIssue(source);
				if (issue) return path + issue;
			}
		}
		const sourceCalls = source.type?.getCallSignatures() ?? [], targetCalls = target.type?.getCallSignatures() ?? [];
		for (const targetCall of targetCalls) {
			let cause;
			if (!sourceCalls.some(sourceCall => !(cause = this.signature(sourceCall, targetCall, source, target, new Set(state)))))
				return path + 'function parameters/return are incompatible or optional parameters were dropped' +
					(sourceCalls.length === 1 && cause ? ' (' + cause + ')' : '');
		}
		const sourceConstructs = source.type?.getConstructSignatures() ?? [], targetConstructs = target.type?.getConstructSignatures() ?? [];
		for (const targetCall of targetConstructs) {
			if (!sourceConstructs.some(sourceCall => !this.signature(sourceCall, targetCall, source, target, new Set(state)))) return path + 'constructor signatures are incompatible';
		}
		for (const targetIndex of target.type ? this.checker.getIndexInfosOfType(target.type) : []) {
			if (!targetIndex.isReadonly && mayWriteMethod(this.checker, source.type, targetIndex.keyType))
				return path + 'a mutable index signature could replace a declared method';
			const sourceIndex = source.type && this.checker.getIndexInfosOfType(source.type).find(info => this.checker.isTypeAssignableTo(targetIndex.keyType, info.keyType));
			if (!sourceIndex) {
				if(!fresh && !source.isExact || !source.fields) return path+'implicit index signatures are forbidden; declare an explicit index signature or construct a fresh dictionary';
				const expected=this.type(targetIndex.type,target.substitutions);
				for(const fieldName of new Set([...(source.type?.getProperties().map(item=>item.name) ?? []),...source.fields.keys()])) {const field=this.property(source,fieldName);if(!field) return path+'dictionary field requires a complete own-property proof';if(field.getter || this.needsReceiver(field.declaration))return path+'dictionary construction requires own data properties without receiver-bound methods';const issue=this.assignable(field.value,expected,new Set(state),path+'dictionary '+fieldName+': ',field.value.fresh ?? false);if(issue)return issue;}
				continue;
			}
			if (sourceIndex.isReadonly && !targetIndex.isReadonly) return path + 'readonly index signatures cannot become mutable';
			const a = this.type(sourceIndex.type, source.substitutions), b = this.type(targetIndex.type, target.substitutions);
			const issue = this.assignable(a, b, new Set(state), path + 'index: ') ??
				(!targetIndex.isReadonly ? this.assignable(b, a, new Set(state), path + 'mutable index is invariant: ') : undefined);
			if (issue) return issue;
		}
		// A member that class B extends A<string> only inherits is the member of A<string>.
		const isBase = !!target.classType && !source.fields && !target.fields && !source.substitutions?.size && !target.substitutions?.size && this.hasBase(source.type, target.type);
		for (const property of target.type?.getProperties() ?? []) {
			if (property.name.startsWith('__@') && target.classType) continue;
			if (isBase && this.checker.getPropertyOfType(source.type, property.name)?.valueDeclaration === property.valueDeclaration && property.valueDeclaration) continue;
			const b = this.property(target, property.name), a = this.property(source, property.name);
			if (!b) return path + 'property ' + property.name + ' requires a resolvable declared type';
			if (!a) {
				if (!b.optional) return path + 'missing property ' + property.name;
				// A structural view can hide additional members. Introducing a new
				// writable slot through that view could overwrite a hidden method.
				if (!fresh && !source.isExact && !b.readonly && !fixedMember(property))
					return path + property.name + ': a new writable optional field could hide a declared method; declare the field on the source type or construct a fresh object';
				continue;
			}
			if (a.optional && !b.optional) return path + 'optional property ' + property.name + ' cannot become required';
			if (a.readonly && !b.readonly) return path + 'readonly property ' + property.name + ' cannot become mutable';
			// An array length may only shrink. A match result is a list, and a { length: int } can take any length.
			if (property.name === 'length' && !b.readonly && source.type && isList(this.checker, source.type) && !isList(this.checker, target.type) && this.newValues.stores.any('length'))
				return path + 'this program stores into the length of a record, and an array length may only shrink. Declare the field as readonly length';
			// The spread { ...record } copies the numbers as they are.
			const issue = this.assignable(a.value, b.value, new Set(a.copied ? [...state, 'copied field'] : state), path + property.name + ': ', a.value.fresh ?? false);
			if (issue) return issue;
			const method = fixedMember(property);
			if (!method && !b.readonly && fixedMember(a.symbol))
				return path + property.name + ': a declared method cannot be exposed as a writable field; use a method signature or a readonly property';
			if (!method && this.needsReceiver(a.declaration) && !this.needsReceiver(b.declaration) && b.value.type?.getCallSignatures().length) return path + property.name + ': a receiver-bound method cannot become a freely extractable function property';
			if (a.write && !b.readonly) {
				const issue = this.assignable(b.write ?? b.value, a.write, new Set(state), path + property.name + ' setter: ');
				if (issue) return issue;
			}
			if (!b.readonly && !method && !fresh && !source.isNew) {
				const reverse = this.assignable(b.value, a.value, new Set(state), path + property.name + ' is mutable and invariant: ');
				if (reverse && source.lent !== undefined) return path + source.lent + ' is mutable and invariant: a function of another record reads this.' + source.lent + ' with another type. Write the function in this record, or give the field the same type in both records';
				if (reverse) return this.storesOthers(a.value, b.value) ? path + property.name + ' is mutable and invariant: ' + this.storesOthers(a.value, b.value) + 'Declare the field as ' + this.label(b.value) + ', or this place as readonly if it only reads' : reverse;
			}
		}
		return;
	}
	// A list of 1 | 3 passed to an i32[] could receive a 9.
	storesOthers(value, place) {
		const numbers = item => (item?.kind === 'union' ? item.items : item ? [item] : []).filter(part => part.kind === 'native' || part.kind === 'number');
		const [slot, ...others] = numbers(place);
		return slot?.kind === 'native' && !others.length && !slot.enumeration && !slot.members && this.literalStorage(value) === slot.name &&
			'this place can store any ' + slot.name + ', but the value holds only ' + this.label(this.union(numbers(value))) + '. ';
	}
	// A string, a Map and other built-in values have no stored fields. Code that
	// has only the record type { size: int } would read one.
	operation(source, target) {
		if (target.kind !== 'object' || target.nativeOrigin || target.classType || this.trustedIntrinsics.has(target.symbol)) return;
		const origin = source.nativeOrigin ?? (source.kind === 'native' ? source.name : ['string', 'number', 'boolean'].includes(source.kind) ? source.kind : undefined);
		if (!origin || /(?:Iterator|Generator)$/.test(origin)) return;
		const member = target.type?.getProperties().find(item => !item.name.startsWith('__@') && this.property(source, item.name) &&
			(origin !== 'RegExp' || fixedMember(item)));
		if (member) return member.name + ' is a built-in operation of ' + origin.replace(/^sdk:/, '') + ', not a field that a record type can read. Declare the built-in type, or pass a record that holds the value';
	}
	// TypeScript widens numeric defaults to number. Use the same inferred
	// storage for direct callers and function-value compatibility checks.
	parameterType(type, parameter) {
		const receiver = this.machine?.callbackReceivers?.get(parameter);
		if (receiver) {
			const list = this.expression(receiver);
			// A callback sees a tuple as a list of the union of its slots.
			return list.kind === 'tuple' ? { kind: 'array', items: [this.element(list)], readonly: true } : list;
		}
		if (this.machine && parameter && !parameter.type &&
			(parameter.initializer || this.machine.callbacks?.has(parameter.parent))) {
			const kind = this.machine.bindings.get(parameter);
			if (kind && kind !== 'f64') {
				const stored = part => part.kind === 'number' ? this.stored(part, kind) : part;
				type = type.kind === 'union' ? this.union(type.items.map(stored)) : stored(type);
			}
		}
		return parameter?.initializer ? this.union([type, { kind: 'undefined' }]) : type;
	}
	signature(source, target, sourceObject, targetObject, state) {
		const sourceBindings = new Map(sourceObject.substitutions), targetBindings = new Map(targetObject.substitutions);
		const sourceGenerics = source.typeParameters ?? [], targetGenerics = target.typeParameters ?? [];
		if (sourceGenerics.length !== targetGenerics.length) return 'generic signatures require matching type parameter proofs';
		for (let index = 0; index < sourceGenerics.length; index++) {
			const a = sourceGenerics[index], b = targetGenerics[index];
			const issue = this.assignable(this.type(this.checker.getBaseConstraintOfType(b), targetBindings), this.type(this.checker.getBaseConstraintOfType(a), sourceBindings), new Set(state));
			if (issue) return issue;
			targetBindings.set(b, this.type(a, sourceBindings));
		}
		if (source.thisParameter) {
			if (!target.thisParameter) return 'a receiver requirement cannot be removed';
			const a = source.thisParameter, b = target.thisParameter;
			const issue = this.assignable(
				this.type(this.checker.getTypeOfSymbolAtLocation(b, b.valueDeclaration ?? b.declarations[0]), targetBindings),
				this.type(this.checker.getTypeOfSymbolAtLocation(a, a.valueDeclaration ?? a.declarations[0]), sourceBindings),
				new Set(state));
			if (issue) return issue;
		}
		const retained=(parameter,bindings)=>{ if(parameter.name==='this')return false;const declaration=parameter.valueDeclaration ?? parameter.declarations?.[0];if(!declaration?.dotDotDotToken)return true;const type=this.type(this.checker.getTypeOfSymbolAtLocation(parameter,declaration),bindings);return !(type.kind==='tuple' && !type.items.length); };
		const sourceParameters = source.parameters.filter(parameter => retained(parameter,sourceBindings));
		const targetParameters = target.parameters.filter(parameter => retained(parameter,targetBindings));
		// JS permits extra call arguments. An optional/default parameter hidden by an
		// assignment would later reinterpret such arguments, so it may not disappear.
		for (let index = targetParameters.length; index < sourceParameters.length; index++) {
			const declaration = sourceParameters[index].valueDeclaration ?? sourceParameters[index].declarations?.[0];
			if (declaration?.questionToken || declaration?.initializer || declaration?.dotDotDotToken) return 'optional/default/rest parameter cannot be dropped';
			return 'required parameter cannot be dropped';
		}
		for (let index = 0; index < Math.min(sourceParameters.length, targetParameters.length); index++) {
			const a = sourceParameters[index], b = targetParameters[index];
			// The place gives the v of list.map(v => v / 2) its type.
			if (this.#isScript && a.valueDeclaration && ts.isInJSFile(a.valueDeclaration) && !ts.getJSDocType(a.valueDeclaration) && ts.isArrowFunction(a.valueDeclaration.parent)) continue;
			let sourceType = this.type(this.checker.getTypeOfSymbolAtLocation(a, a.valueDeclaration ?? a.declarations[0]), sourceBindings);
			sourceType = this.parameterType(sourceType, a.valueDeclaration);
			let targetType = this.type(this.checker.getTypeOfSymbolAtLocation(b, b.valueDeclaration ?? b.declarations[0]), targetBindings);
			if (this.machine && b.valueDeclaration?.initializer) targetType = this.parameterType(targetType, b.valueDeclaration);
			// [1, 2] as const passes 1 | 2 in the width of its slots.
			const width = this.machine?.callbacks?.has(a.valueDeclaration?.parent) && this.machine.bindings.get(a.valueDeclaration);
			if (width && width !== 'f64') targetType = this.union((targetType.kind === 'union' ? targetType.items : [targetType])
				.map(part => part.kind === 'number' && part.literal !== undefined ? this.stored(part, width) : part));
			if (a.valueDeclaration && ts.isInJSFile(a.valueDeclaration)) targetType = this.compared(targetType, sourceType, true);
			// (m: f32) => void converts the f64 of a script's 0.5 | 5 at its entry.
			else if (this.machine?.shares && b.valueDeclaration && ts.isInJSFile(b.valueDeclaration)) targetType = this.#fitted(targetType, sourceType);
			const issue = this.assignable(targetType, sourceType, new Set(state), 'contravariant parameter: ');
			if (issue) return issue;
		}
		let returnSource = this.type(this.checker.getReturnTypeOfSignature(source), sourceBindings);
		returnSource = this.resultOf(source.declaration, returnSource, sourceBindings);
		// Only the expression itself can show which function this is.
		if (!sourceObject.isOnly) returnSource = this.alias(returnSource);
		let returnTarget = this.type(this.checker.getReturnTypeOfSignature(target), targetBindings);
		const worker = this.inferredWorker(source.declaration);
		if (worker && worker.target.type === returnTarget.type) returnTarget = worker.result;
		// TS widens an unannotated method's integer arithmetic to number.
		// Compare the actual inferred machine width on both sides, including
		// an inherited declaration checked against itself. Explicit f64 and
		// method signatures without implementations keep their declared ABI.
		const declared = target.declaration;
		if (this.machine && returnTarget.kind === 'number' && !declared?.type && declared?.body && !declared.asteriskToken) {
			const inferred = this.returns(declared, targetBindings);
			if (inferred?.kind === 'native') returnTarget = inferred;
		}
		if (returnTarget.kind === 'void') return; // call sites must discard this result
		if (source.declaration?.body && ts.isInJSFile(source.declaration)) returnSource = this.compared(returnSource, returnTarget, true);
		return this.newValues.placed(returnSource, returnTarget, () => sourceObject.isOnly ? this.newValues.result(source.declaration, returnTarget) : { levels: 0 }, 'return: ', state);
	}
	hasBase(type, base) {
		// The base in a class heading also has an argument for its this type.
		const own = item => this.checker.getTypeArguments(item).slice(0, item.target.typeParameters?.length ?? 0);
		const same = item => item === base || !!item.target && item.target === base.target && own(item).every((argument, i) => argument === own(base)[i]);
		return (type?.getBaseTypes?.() ?? []).some(item => same(item) || this.hasBase(item, base));
	}
	derivesFrom(type, symbol, seen = new Set()) {
		if (!type || seen.has(type)) return false;
		seen.add(type);
		if (type.symbol === symbol || type.target?.symbol === symbol) return true;
		return (type.getBaseTypes?.() ?? []).some(base => this.derivesFrom(base, symbol, seen));
	}
}
