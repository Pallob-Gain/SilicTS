// SilicTS ordinary values and source-library lowering. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { recordLayout, machineFieldKind, sameLiteralRecord } from './records.mjs';
import { bindReceiver } from './scalar-dispatch.mjs';
import { inputOrder, inputValue, inputValues } from './class-layouts.mjs';
import { bindCarried } from './carried-classes.mjs';
import { jsonSchema, literalJsonRecord, projectJsonSchema, requestSchema } from './json-schema.mjs';
import { typedParse } from './json-projection.mjs';
import { OP } from './bytecode.mjs';
import { REP } from './types.mjs';

import { callFieldMethod, copyField } from './native-records.mjs';

import { TypeTests } from './type-tests.mjs';
import { EqualityLanguage } from './equality.mjs';
import { BigIntLanguage } from './bigint.mjs';
import { RegExpLanguage } from './regexp.mjs';
import { patternMember } from './pattern-members.mjs';
import { memberKey } from './private-names.mjs';
import { sequenceAt, sequenceReference } from './sequence-at.mjs';
import { machineListSites } from './typed-heap.mjs';
import { emitNumberCallback, listCounter } from './number-map.mjs';
import { emitArrayCallback } from './array-callbacks.mjs';
import { noteCallback } from './callback-targets.mjs';
import { lowerChain } from './optional-chains.mjs';
import { optionalRead } from './optional-types.mjs';
import { markField, markVariable } from './present-values.mjs';

export const VALUE = Object.freeze({ OBJECT: 0, GET: 1, SET: 2, HAS: 3, KEYS: 4,
	ARRAY: 5, PUSH: 6, POP: 7, SHIFT: 8, UNSHIFT: 9, SLICE: 10, SPLICE: 11,
	INDEX_OF: 12, INCLUDES: 13, LAST_INDEX_OF: 225, JOIN: 14, REVERSE: 15, CONCAT: 16, ASSIGN: 17,
	GETTER: 18, SETTER: 19, ACCESSOR: 20, GET_PROTO: 21, SET_PROTO: 22, IS_PROTOTYPE: 23,
	DEFINE: 24, DELETE: 25, TRUTHY: 32, NULLISH: 33, TYPEOF: 34, NUMBER: 35, STRING: 36,
	AND: 37, OR: 38, XOR: 39, NOT: 40, SHL: 41, SHR: 42, USHR: 43, POW: 44,
	NUMBER_LIST: 212, NUMBER_POP_OR: 213, CLASS_TAG: 218, PRIMITIVE_LIST: 219,
	TEXT_BYTES: 236, TEXT_NEXT: 237 });

// Name and type lookup can see through every assertion. Runtime evaluation
// must stop at each checked non-null assertion in a typed package.
export function unwrapValue(node, preserveNonNull = false) {
	while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
		ts.isTypeAssertionExpression(node) || (!preserveNonNull && ts.isNonNullExpression(node)) || ts.isSatisfiesExpression(node))) node = node.expression;
	return node;
}

export class LibraryLanguage {
	constructor(compiler) { this.compiler = compiler; this.accessHelpers = new Map(); this.arrayHelpers = new Map(); this.equality = new EqualityLanguage(this); this.typeTests = new TypeTests(compiler, unwrapValue); this.bigint = new BigIntLanguage(compiler); this.regexp = new RegExpLanguage(compiler);
		if (compiler.machine) this.machineLists = machineListSites(compiler);
	}
	// compiler/default-exports.mjs makes a constant of every exported value.
	// What remains is another name of a declaration.
	exportAssignment(fn, node) {
		if(node.isExportEquals)fn.fail(node,'CommonJS export assignments are unsupported');
	}
	use(fn, node, mutable = true) {
		if (mutable && fn.pure) fn.fail(node, 'Reactive bindings cannot access mutable objects, arrays, or indirect library calls');
		if (mutable) fn.effectful = true;
	}
	op(fn, operation, values, node, mutable = operation < 32) {
		this.use(fn, node, mutable);
		if (values.length > 32) fn.fail(node, 'Library operations support at most 32 arguments');
		if (operation === VALUE.NULLISH) {
			const result = fn.register(node);
			fn.emit(OP.TAG_TEST, result, values[0], (1 << REP.NULL) | (1 << REP.UNDEFINED), node);
			return result;
		}
		return fn.callValues(OP.VALUE_OP, operation, values, node);
	}
	undefined(fn, node) { this.use(fn, node, false); return fn.loadConstant(undefined, node); }
	global(node, name) { return this.compiler.asyncLanguage.global(unwrapValue(node), name); }
	array(type) { type=this.compiler.checker.getNonNullableType(type);return this.compiler.checker.isArrayType(type) || this.compiler.checker.isTupleType(type) || ['RegExpExecArray', 'RegExpMatchArray'].some(name => this.compiler.builtins.isType(type, name)); }
	string(type) { type=this.compiler.checker.getNonNullableType(type);return (type.isUnion() ? type.types : [type]).every(item => !!(item.flags & ts.TypeFlags.StringLike)); }
	object(type) {
		if (type.isUnion()) return type.types.some(item => this.object(item));
		// Narrowing unknown with an in-guard produces object & Record<K, unknown>.
		// Every constituent must remain an ordinary object; branded scalars and
		// native carriers must keep their specialized lowering.
		if (type.isIntersection()) return type.types.every(item =>
			!!(item.flags & ts.TypeFlags.NonPrimitive) || this.object(item));
		if (type.flags & ts.TypeFlags.TypeParameter) {
			const base = this.compiler.checker.getBaseConstraintOfType(type);
			return !!base && base !== type && this.object(base);
		}
		if(this.compiler.classes?.decoratorType?.(type))return true;
		if(this.compiler.collectionLanguage?.isResult(type)||this.compiler.collectionLanguage?.kind(type)==='protocol')return true;
		if((this.compiler.collectionLanguage?.kind(type) && this.compiler.collectionLanguage.kind(type) !== 'protocol') || this.regexp?.isType(type))return false;
		if(type.flags & ts.TypeFlags.Any) return true;
		if (!(type.flags & ts.TypeFlags.Object)) return false;
		if (this.compiler.isNativeHandleType(type) || this.compiler.isSerialBufferType(type) || this.compiler.isErrorType(type) ||
			this.compiler.bufferLanguage.isType(type) || this.compiler.asyncLanguage.isDate(type) || this.compiler.asyncLanguage.isPromise(type)) return false;
		const symbol = type.getSymbol();
		if (type.aliasSymbol === this.compiler.builtins.type('Record') &&
			symbol?.declarations?.length && symbol.declarations.every(item =>
				ts.isMappedTypeNode(item) && this.compiler.builtins.isStandardSource(item.getSourceFile()))) return true;
		if(['PromiseFulfilledResult','PromiseRejectedResult'].some(name=>this.compiler.builtins.isType(type,name)))return true;
		return this.array(type) || !symbol?.declarations?.every(item => item.getSourceFile().isDeclarationFile);
	}
	aggregateError(type) {return this.compiler.builtins.isType(type,'AggregateError');}
	type(type) { return this.regexp?.isType(type) || this.object(type) || this.aggregateError(type) || !!this.compiler.collectionLanguage?.kind(type) || !!(type.flags & ts.TypeFlags.TypeParameter); }
	checkAssertion(node) {
		for(let current=node;current&&(ts.isParenthesizedExpression(current)||ts.isAsExpression(current)||ts.isTypeAssertionExpression(current)||ts.isNonNullExpression(current)||ts.isSatisfiesExpression(current));current=current.expression){
			if(!ts.isAsExpression(current)&&!ts.isTypeAssertionExpression(current))continue;
			const target=this.compiler.checker.getTypeAtLocation(current),source=this.compiler.checker.getTypeAtLocation(current.expression);
			if(this.compiler.isNativeHandleType(target)&&!this.compiler.isNativeHandleType(source,this.compiler.sdk.nativeTypes.get(target.getSymbol())))
				this.compiler.fail(current,'Type assertions cannot forge an opaque SDK native handle');
		}
	}
	checkArguments(node) {
		const checker=this.compiler.checker,signature=checker.getResolvedSignature(node);
		if(!signature)return;
		for(let index=0;index<node.arguments.length;index++){
			const argument=node.arguments[index];if(ts.isSpreadElement(argument))continue;
			const actual=checker.getTypeAtLocation(argument),parameter=signature.parameters[index];
			if(!parameter||(!this.compiler.isNativeHandleType(actual)&&!this.compiler.bufferLanguage.isBinary(actual)))continue;
			const expected=checker.getTypeOfSymbolAtLocation(parameter,node);
			if(this.object(expected)&&!this.compiler.isNativeHandleType(expected))this.compiler.fail(argument,'Opaque SDK native handles and binary buffers cannot be used as ordinary object interfaces');
		}
	}
	truthy(fn, value, node) { return this.op(fn, VALUE.TRUTHY, [value], node, false); }
	key(fn, name, node = name) {
		if (ts.isComputedPropertyName(name)) return fn.expression(name.expression);
		if (memberKey(name) !== undefined || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return fn.loadConstant(memberKey(name) ?? name.text, node);
		fn.fail(node, 'Object properties require a public literal or computed key');
	}
	// A shared helper keeps getter/setter dispatch out of the caller's register
	// budget and gives accessor calls ordinary exception and AOT call edges.
	accessHelper(set, node) {
		if (this.accessHelpers.has(set)) return this.accessHelpers.get(set);
		const compiler = this.compiler, fn = compiler.makeFunction(set ? '__set_property' : '__get_property');
		this.accessHelpers.set(set, fn);
		// The AOT recognizes this exact helper (aot/src/property.rs), registers included.
		fn.fixedRegisters = true;
		const object = fn.register(node), key = fn.register(node), value = set ? fn.register(node) : undefined;
		compiler.callables.push({ fn: fn.id, arity: set ? 3 : 2 });
		const accessor = this.op(fn, set ? VALUE.SETTER : VALUE.GETTER, [object, key], node);
		const absent = fn.register(node); fn.emit(OP.EQ, absent, accessor, this.undefined(fn, node));
		const invoke = fn.emit(OP.JUMP_FALSE, absent);
		fn.emit(OP.RETURN, this.op(fn, set ? VALUE.SET : VALUE.GET, [object, key, ...(set ? [value] : [])], node));
		fn.patch(invoke);
		const result = fn.callValues(OP.INVOKE_METHOD, accessor, [object, ...(set ? [value] : [])], node);
		fn.emit(OP.RETURN, set ? value : result);
		return fn;
	}
	get(fn, object, key, node) {
		this.use(fn, node);
		const helper = this.accessHelper(false, node); fn.calls.add(helper.id);
		return fn.callValues(OP.CALL, helper.id, [object, key], node);
	}
	set(fn, object, key, value, node) {
		this.use(fn, node);
		const helper = this.accessHelper(true, node); fn.calls.add(helper.id);
		return fn.callValues(OP.CALL, helper.id, [object, key, value], node);
	}
	// A required index signature promises a value even for a dynamic key.
	// Keep optional properties, known fields, and index signatures permitting
	// undefined on their usual path. Use the declaration, not a flow narrowing.
	requiredIndex(node, type) {
		if (optionalRead(node)) return false;
		const checker = this.compiler.checker;
		const arg = ts.isElementAccessExpression(node) ? node.argumentExpression : undefined;
		const name = arg ? (ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg) ? arg.text : undefined) : node.name.text;
		if (name !== undefined && checker.getPropertyOfType(type, name)) return false;
		const key = arg && checker.getTypeAtLocation(arg);
		const byNumber = key && numericRepresentation(key).like;
		const element = (byNumber && checker.getIndexTypeOfType(type, ts.IndexKind.Number)) ||
			checker.getIndexTypeOfType(type, ts.IndexKind.String);
		return !!element && !checker.isTypeAssignableTo(checker.getUndefinedType(), element);
	}
	literalInputs(fn, node) {
		return node.properties.map(field => ts.isShorthandPropertyAssignment(field)
			? this.shorthand(fn, field) : fn.expression(field.initializer));
	}
	struct(fn, node, layout, prototype, values) {
		this.use(fn, node);
		return fn.callValues(OP.STRUCT_NEW, this.compiler.constant(layout, node), [prototype, ...values], node);
	}
	// Bind one register per field. Scalar operations can stay native and
	// reference fields retain the original rooted value without a container.
	promoteRecord(fn, declaration) {
		if (fn.promotedAliases?.has(declaration)) return true;
		const heap = this.compiler.machineFields ?? this.compiler.typedHeap, receiver = heap?.scalarReceivers?.get(declaration);
		const plan = receiver ?? heap?.localRecords?.get(declaration);
		if (!plan || fn.fixedRegisters || fn.generator || fn.local(declaration.name) ||
			this.compiler.asyncLanguage.captured.has(this.compiler.resolveSymbol(declaration.name))) return false;
		if (receiver) return bindReceiver(fn, declaration, receiver);
		(fn.localRecords ??= []).push({ declaration, plan });
		if (plan.replacements) return bindCarried(fn, heap, declaration, plan);
		const { node, keys, sites } = plan;
		// Only erased, copy-only constructors have no prototype work,
		// side effects or class-initialization check left at the new site.
		let slots;
		if (plan.sources) {
			this.checkArguments(node);
			const args = node.arguments.map(arg => {
				this.compiler.assertRuntimeValue(arg);
				return fn.expression(arg);
			});
			slots = new Map();
			for (const [i, { value, index, tag }] of plan.sources.entries()) {
				const slot = fn.register(value);
				copyField(fn, slot, index === undefined ? fn.expression(value) : args[index], tag, value);
				slots.set(keys[i], slot);
			}
		} else {
			if (!ts.isObjectLiteralExpression(node) && !heap.layouts.has(node)) return false;
			slots = this.recordValues(fn, node, keys);
		}
		fn.recordSlots ??= new Map();
		for (const [access, field] of sites) fn.recordSlots.set(access, slots.get(field.key));
		for (const [call, projection] of plan.projected)
			fn.recordSlots.set(projection?.signature ? call.arguments[0] : call, slots);
		// Only skip alias declarations after the root really was promoted.
		// A failed layout reservation must leave the original object live.
		for (const alias of plan.aliases) (fn.promotedAliases ??= new Set()).add(alias);
		return true;
	}
	recordValues(fn, node, keys) {
		const heap = this.compiler.machineFields ?? this.compiler.typedHeap;
		const literal = ts.isObjectLiteralExpression(node);
		const slots = new Map(), inputs = literal ? node.properties : heap.inputs.get(node) ?? node.arguments;
		for (const index of literal ? keys.keys() : inputOrder(fn, inputs)) {
			const key = keys[index], field = inputs[index];
			const value = literal && ts.isShorthandPropertyAssignment(field)
				? this.shorthand(fn, field) : literal ? fn.expression(field.initializer) : inputValue(fn, field, node);
			const slot = fn.register(field ?? node);
			fn.emit(OP.MOVE, slot, value, 0, field ?? node);
			slots.set(key, slot);
		}
		return slots;
	}
	cacheFields(fn, object, { param, layout, keys, sites, forwarded }) {
		const slots = new Map();
		fn.recordSlots ??= new Map();
		for (const key of keys) {
			const descriptor = (layout.get(key) << 16) | this.compiler.constant(key, param);
			const slot = fn.register(param);
			fn.emit(OP.FIELD_GET, slot, object, descriptor, param);
			// FIELD_GET checks the exact kind before the loop. A read-only
			// cache has no later writer that could invalidate that proof.
			if (!sites.some(r => r.key === key && r.write))
				(fn.readOnlyFieldSlots ??= new Set()).add(slot);
			slots.set(key, slot);
			for (const r of sites) if (r.key === key) {
				fn.recordSlots.set(r.use, slot);
				if (r.write) (fn.writeThrough ??= new Map()).set(r.use, { object, descriptor });
			}
		}
		for (const arg of forwarded) (fn.cachedArguments ??= new Map()).set(arg, slots);
	}
	recordArguments(fn, node, signature) {
		// Snapshot every receiver before evaluating the next argument. Read
		// fields only after all argument side effects, as at function entry.
		const args = node.arguments.map((arg, i) => {
			if (!signature.params.has(i)) return fn.expression(arg);
			const slots = fn.recordSlots?.get(arg);
			if (slots) return slots;
			const heap = this.compiler.machineFields ?? this.compiler.typedHeap;
			if (!fn.fixedRegisters && heap?.sealed.has(arg)) {
				if (ts.isObjectLiteralExpression(arg))
					return this.recordValues(fn, arg, arg.properties.map(field => field.name.text));
				if (heap.layouts.has(arg))
					return this.recordValues(fn, arg, heap.constructors.get(arg).map(([key]) => key));
			}
			return fn.expression(arg);
		});
		for (const [index, fields] of signature.params) {
			const receiver = args[index];
			for (const { key, kind, index: position } of fields) {
				if (receiver instanceof Map) args[position] = receiver.get(key);
				else {
					const result = fn.register(node);
					fn.emit(OP.FIELD_GET, result, receiver, (kind << 16) | this.compiler.constant(key, node), node);
					args[position] = result;
				}
			}
		}
		return args;
	}
	inlineFieldCall(fn, node, plan) {
		const slots = plan.literalKeys ? this.recordValues(fn, node.arguments[0], plan.literalKeys) : fn.recordSlots?.get(node);
		// Read the receiver once, including a possible TDZ check on a cell.
		const object = slots ? undefined : fn.expression(plan.receiver ?? node.arguments[0]);
		// Evaluate every argument once before any field read. In particular,
		// a later argument can mutate one of the record's fields.
		const args = ts.isCallExpression(node) ? node.arguments.map((arg, i) =>
			i || plan.receiver ? fn.expression(arg) : object) : [];
		const read = ({ key, kind, arg, literal }) => {
			if (arg !== undefined) return args[arg];
			if (literal !== undefined) return fn.loadConstant(literal, node);
			const result = fn.register(node);
			if (slots) copyField(fn, result, slots.get(key), this.compiler.machine ? kind : undefined, node);
			else fn.emit(OP.FIELD_GET, result, object, (kind << 16) | this.compiler.constant(key, node), node);
			return result;
		};
		if (plan.sharedMethod) return callFieldMethod(fn, node, plan, args, read);
		if (plan.result) {
			const previous = fn.expressionValues, values = new Map(previous);
			const loaded = new Map();
			for (const [expr, index] of plan.args) values.set(expr, args[index]);
			for (const [expr, field] of plan.reads) {
				if (!loaded.has(field.key)) loaded.set(field.key, read(field));
				values.set(expr, loaded.get(field.key));
			}
			fn.expressionValues = values;
			// Compound arithmetic uses the ordinary emitter and its width
			// conversions against a private snapshot of the original field.
			const previousSlots = fn.recordSlots;
			if (plan.store?.compound)
				fn.recordSlots = new Map([[plan.result.left, loaded.get(plan.store.key)]]);
			try {
				const result = fn.expression(plan.result);
				if (plan.store) {
					const { key, kind } = plan.store;
					// Keep an addressable slot in the caller. A retained
					// receiver still commits the original checked store.
					if (slots) copyField(fn, slots.get(key), result, kind, node);
					else fn.emit(OP.FIELD_SET, result, object, (kind << 16) | this.compiler.constant(key, node), node);
				}
				return result;
			} finally {
				fn.recordSlots = previousSlots;
				fn.expressionValues = previous;
			}
		}
		const left = read(plan.left);
		if (!plan.right) return left;
		const right = read(plan.right), result = fn.register(node);
		const op = plan.op === ts.SyntaxKind.PlusToken ? OP.ADD : plan.op === ts.SyntaxKind.MinusToken ? OP.SUB : OP.MUL;
		fn.emit(op, result, left, right, node);
		return result;
	}
	fieldReference(fn, node) {
		const slot = fn.recordSlots?.get(node);
		if (slot !== undefined) {
			const kind = this.compiler.machineFields?.fields.get(node)?.kind;
			const move = (to, from) => copyField(fn, to, from, kind, node);
			return {
				// Snapshot before evaluating a RHS that may itself write the field.
				get: () => {
					const copy = fn.register(node);
					if (fn.readOnlyFieldSlots?.has(slot)) fn.emit(OP.MOVE, copy, slot, 0, node);
					else move(copy, slot);
					return copy;
				},
				set: value => {
					const store = fn.writeThrough?.get(node);
					if (store) fn.emit(OP.FIELD_SET, value, store.object, store.descriptor, node);
					move(slot, value);
				},
			};
		}
		const field = this.compiler.typedHeap?.fields.get(node) ?? this.compiler.machineFields?.fields.get(node);
		if (!field || fn.fixedRegisters) return;
		this.use(fn, node);
		// A mutable binding still needs a snapshot before the RHS runs.
		const receiver = node.expression;
		const local = ts.isIdentifier(receiver) && fn.plainRead(receiver) && fn.local(receiver);
		const object = local && local.mutable === false && !local.cell ? local.register : fn.expression(receiver);
		const descriptor = (field.kind << 16) | this.compiler.constant(field.key, node);
		return {
			// The receiver of a call of the field.
			object,
			get: () => {
				const result = fn.register(node);
				fn.emit(OP.FIELD_GET, result, object, descriptor, node);
				markField(this.compiler, fn, node);
				// A field without a machine type can still show one here, as the T of Box<i32>
				// or as a field that holds another kind of value in other records.
				if (field.kind === 13) fn.checkScalarRead(node, result, this.compiler.checker.getTypeAtLocation(receiver));
				return result;
			},
			set: value => fn.emit(OP.FIELD_SET, value, object, descriptor, node),
		};
	}
	/** Read the direct field of a pattern slot, or return undefined. */
	slotField(fn, node, object) {
		const field = fn.fixedRegisters ? undefined : this.compiler.machineFields?.slots?.get(node);
		if (!field) return;
		this.use(fn, node);
		const result = fn.register(node);
		fn.emit(OP.FIELD_GET, result, object, (field.kind << 16) | this.compiler.constant(field.key, node), node);
		markField(this.compiler, fn, node);
		const { machine } = this.compiler, given = machine?.report.either.get(node);
		return given ? machine.acceptField(fn, node, result, given, field.kind) : result;
	}
	readMember(fn, node, type, object, key) {
		// Projected roots have no accessors and their identity cannot escape.
		// A nested object is still checked independently by its own read.
		const value = fn.jsonDataSites?.has(node) ? this.op(fn, VALUE.GET, [object, key], node) :
			this.get(fn, object, key, node);
		if (this.requiredIndex(node, type)) {
			const missing = fn.register(node);
			fn.emit(OP.EQ, missing, value, this.undefined(fn, node));
			const present = fn.emit(OP.JUMP_FALSE, missing);
			fn.emit(OP.PANIC, 3);
			fn.patch(present);
		} else fn.checkScalarRead(node, value, type);
		return value;
	}
	reference(fn, input) {
		const node = unwrapValue(input);
		const regexp = this.regexp.reference(fn, node); if (regexp !== undefined) return regexp;
		if ((!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) || node.questionDotToken) return;
		if (fn.stateId(node) !== undefined || this.compiler.components?.prop(node, fn.componentContext)) return;
		if (!this.object(this.compiler.checker.getTypeAtLocation(node.expression))&&!(ts.isElementAccessExpression(node)&&!!(this.compiler.checker.getTypeAtLocation(node.argumentExpression).flags&ts.TypeFlags.ESSymbolLike))) return;
		const sequence = sequenceReference(this, fn, node, this.compiler.checker.getTypeAtLocation(node.expression));
		if (sequence) return sequence;
		const field = this.fieldReference(fn, node);
		if (field) return field;
		const object = fn.expression(node.expression), key = ts.isPropertyAccessExpression(node) ? this.key(fn, node.name) : fn.expression(node.argumentExpression);
		// The d.length-- of a list or record reads d.length like any other expression.
		const get = () => { this.checkMember(fn, node); return this.readMember(fn, node, this.compiler.checker.getTypeAtLocation(node.expression), object, key); };
		return { get, set: value => this.set(fn, object, key, value, node), object, key };
	}
	property(fn, node) {
		const regexp = this.regexp.property(fn, node); if (regexp !== undefined) return regexp;
		if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
		if(this.compiler.graph.isNamespaceMember(node)) return;
		if(ts.isPropertyAccessExpression(node)&&this.global(node.expression,'Math')) {
			const constants={E:Math.E,LN2:Math.LN2,LN10:Math.LN10,LOG2E:Math.LOG2E,LOG10E:Math.LOG10E,PI:Math.PI,SQRT1_2:Math.SQRT1_2,SQRT2:Math.SQRT2};
			if(Object.hasOwn(constants,node.name.text)) return fn.loadConstant(constants[node.name.text],node);
		}
		const namespace=this.compiler.graph.resolve(this.compiler.checker.getSymbolAtLocation(node.expression));
		if(namespace?.declarations?.some(ts.isSourceFile)) {
			const symbol=this.compiler.graph.resolve(this.compiler.checker.getSymbolAtLocation(node)),local=fn.localSymbol(symbol);
			if(local){const result=fn.register(node);fn.emit(local.cell?OP.CELL_GET:OP.MOVE,result,local.register);return result;}
			return;
		}
		const type = this.compiler.checker.getTypeAtLocation(node.expression);
		if(this.aggregateError(type)){
			if(!ts.isPropertyAccessExpression(node)||!['name','message','errors'].includes(node.name.text))fn.fail(node,'AggregateError supports read-only name, message, and errors properties');
			return this.op(fn,VALUE.GET,[fn.expression(node.expression),fn.loadConstant(node.name.text,node)],node);
		}
		const sequence = sequenceReference(this, fn, node, type);
		if (sequence) return sequence.get();
		if (this.string(type)) {
			const value = fn.expression(node.expression);
			if (ts.isPropertyAccessExpression(node) && node.name.text === 'length') return this.op(fn, 64, [value], node, false);
			if (ts.isElementAccessExpression(node)) return this.op(fn, VALUE.GET, [value, fn.expression(node.argumentExpression)], node);
			return;
		}
		if (!this.object(type)) return;
		const heap = this.compiler.machineFields;
		const plan = !fn.fixedRegisters && heap?.immediateReads.get(node);
		if (plan && !fn.expressionValues?.has(plan.site) && !fn.expressionValues?.has(node.expression)) {
			this.use(fn, node);
			// Preserve argument and property effects, including throws from
			// unused siblings. Only the selected reference needs a root here.
			const { site, index, shape } = plan;
			const inputs = ts.isObjectLiteralExpression(site) ? this.literalInputs(fn, site) :
				inputValues(fn, heap.inputs.get(site), site);
			let result;
			for (const [i, value] of inputs.entries()) {
				const tag = shape[i][1];
				if (tag === 13 && i !== index) continue;
				const slot = fn.register(site);
				copyField(fn, slot, value, tag, site);
				if (i === index) {
					result = slot;
					// The read check belongs to this move, before any sibling copy.
					if (tag === 13) fn.checkScalarRead(node, slot, type);
				}
			}
			return result;
		}
		const field = this.fieldReference(fn, node);
		if (field) return field.get();
		const object = fn.expression(node.expression);
		// An immediate parse registers its member while evaluating the base.
		// Named const aliases carry the very same scalar in their local slot.
		if (fn.jsonScalarSites?.has(node)) return object;
		return this.readMember(fn, node, type, object, ts.isPropertyAccessExpression(node) ? this.key(fn, node.name) : fn.expression(node.argumentExpression));
	}
	expression(fn, node) {
		const bigint = this.bigint.expression(fn, node); if (bigint !== undefined) return bigint;
		const regexp = this.regexp.construct(fn, node); if (regexp !== undefined) return regexp;
		if (ts.isObjectLiteralExpression(node)) {
			if (this.compiler.collectionLanguage?.protocol.inlineSources.has(node)) return this.undefined(fn, node);
			const proven = this.compiler.machineFields?.layouts.get(node);
			const whole = proven && node.properties.length <= 64 && !fn.fixedRegisters;
			// Small escaping records can initialize their whole property
			// table in one operation. Only whole-owner proofs permit sealing.
			const small = this.compiler.machine && !fn.fixedRegisters && node.properties.length <= 8;
			const layout = proven ?? recordLayout(this.compiler, node, whole || small);
			if (layout && (whole || small)) {
				const sealed = whole && this.compiler.machineFields.sealed.has(node) && !layout.recordLayout.some(([, kind]) => kind === 13);
				const prototype = fn.loadConstant(sealed ? undefined : null, node);
				const orders = proven && this.compiler.machineFields.orders, order = orders?.get(node);
				// The construction without direct fields can do with fewer registers.
				if (orders?.has(node) && layout.recordLayout.length > Math.min(8, node.properties.length)) (fn.wideLiterals ??= new Set()).add(node);
				const inputs = this.literalInputs(fn, node), missing = order?.includes(-1) ? this.undefined(fn, node) : undefined;
				return this.struct(fn, node, layout, prototype, order ? order.map(index => index < 0 ? missing : inputs[index]) : inputs);
			}
			const value = this.op(fn, layout ? 208 : VALUE.OBJECT, [fn.loadConstant(layout ?? null, node)], node);
			// A wide generic literal can exhaust the frame with one separate
			// SET window per field. The new object is the last register, so
			// extend it with two reusable slots. Keys and initializers still
			// finish in source order before each store.
			const slots = !fn.fixedRegisters && node.properties.length > 31 &&
				[fn.register(node), fn.register(node)];
			for (const field of node.properties) {
				if (ts.isSpreadAssignment(field)) { this.copyObject(fn,value,fn.expression(field.expression),field,true); continue; }
				if (ts.isMethodDeclaration(field) || ts.isGetAccessorDeclaration(field) || ts.isSetAccessorDeclaration(field)) {
					if (!this.compiler.classes?.objectMember) fn.fail(field, 'Object methods and accessors require class lowering support');
					this.compiler.classes.objectMember(fn, value, field); continue;
				}
				const key = this.key(fn, field.name);
				const expression = ts.isPropertyAssignment(field) ? field.initializer : ts.isShorthandPropertyAssignment(field) ? field.name : undefined;
				if (!expression) fn.fail(field, 'Unsupported object member');
				const member = ts.isShorthandPropertyAssignment(field) ? this.shorthand(fn, field) : fn.expression(expression);
				if (slots) {
					fn.emit(OP.MOVE, slots[0], key, 0, field);
					fn.emit(OP.MOVE, slots[1], member, 0, field);
					fn.emit(OP.VALUE_OP, fn.register(field), VALUE.SET, (3 << 16) | value, field);
				} else this.op(fn, VALUE.SET, [value, key, member], field);
			}
			return value;
		}
		if (ts.isArrayLiteralExpression(node)) {
			const kind = this.machineLists?.lists.get(node);
			const selector = kind ? VALUE.PRIMITIVE_LIST : kind === 0 || this.compiler.typedHeap?.lists.has(node) ? VALUE.NUMBER_LIST : VALUE.ARRAY;
			const values = kind ? [fn.loadConstant({ primitive: kind, bits: '0' }, node)] : [];
			const value = this.op(fn, selector, values, node, true);
			for (const element of node.elements) {
				if (ts.isSpreadElement(element)) {
					this.copyArray(fn, value, element); continue;
				}
				if (kind !== undefined) {
					const item = fn.expression(element);
					fn.emit(OP.SEQ_OP, fn.register(element), value, 0x10000 + item + 1, element);
				} else if(ts.isOmittedExpression(element)) {
					const length=this.get(fn,value,fn.loadConstant('length',element),element),next=fn.register(element);fn.emit(OP.ADD,next,length,fn.loadConstant(1,element));this.set(fn,value,fn.loadConstant('length',element),next,element);
				}else this.op(fn, VALUE.PUSH, [value,fn.expression(element)], element);
			}
			return value;
		}
		if (ts.isTypeOfExpression(node)) return this.op(fn, VALUE.TYPEOF, [fn.expression(node.expression)], node, false);
		if (ts.isVoidExpression(node)) { fn.expression(node.expression); return this.undefined(fn, node); }
		if (ts.isDeleteExpression(node)) {
			const ref = this.reference(fn, node.expression); if (!ref) fn.fail(node, 'delete requires an ordinary object property');
			return this.op(fn, VALUE.DELETE, [ref.object, ref.key], node);
		}
		if (ts.isIdentifier(node) && this.global(node, 'undefined')) return this.undefined(fn, node);
		if (ts.isIdentifier(node) && (this.global(node, 'NaN') || this.global(node, 'Infinity'))) {
			const zero = fn.loadConstant(0, node), numerator = node.text === 'NaN' ? zero : fn.loadConstant(1, node), result = fn.register(node);
			fn.emit(OP.DIV, result, numerator, zero); return result;
		}
	}
	shorthand(fn, field) {
		// The shorthand value symbol can have a different storage width
		// than its contextual property. Apply the same conversion as x: x.
		if (this.compiler.machine?.report.kinds.has(field.name)) return fn.expression(field.name);
		const functionValue=this.compiler.asyncLanguage?.readNamedValue(fn,field.name);if(functionValue!==undefined)return functionValue;
		const symbol = this.compiler.checker.getShorthandAssignmentValueSymbol(field), local = fn.localSymbol(symbol);
		if (local) { const result = fn.register(field); fn.emit(local.cell ? OP.CELL_GET : OP.MOVE, result, local.register); return fn.checkMissing(field.name, result); }
		const target = this.compiler.graph.resolve(symbol)?.valueDeclaration;
		if (target?.name) return fn.checkMissing(field.name, fn.expression(target.name));
		fn.fail(field, 'Cannot resolve shorthand property');
	}
	copied(fn, node, item, copy, proven) {
		const machine = this.compiler.machine, kind = machine.kind(copy.from);
		if (kind === machine.kind(copy.to)) return item;
		if (copy.mixed) return machine.convertMember(fn, node, item, copy.from, copy.to, 'optional', copy.modular && 'wrap');
		if (!proven) {
			const raw = fn.register(node);
			machine.check(fn, raw, item, kind ? REP.U8 + kind - 1 : REP.NUMBER, node);
			item = raw;
		}
		return machine.coerce(fn, node, item, copy.from, copy.to, copy.modular && 'wrap');
	}
	// Drive numeric copies with a native i32 index. A view read already
	// proves the element width. General arrays still check dynamic slots.
	eachNumber(fn, node, source, view, copy, put, prepare) {
		const buffers = this.compiler.bufferLanguage;
		const length = view ? buffers.op(fn, 3, [source], node) : fn.register(node);
		if (!view) fn.emit(OP.SEQ_OP, length, source, 0, node);
		prepare?.(length);
		const counter = listCounter(fn, node, 6);
		const start = fn.instructions.length, more = fn.register(node);
		counter.test(more, length);
		const end = fn.emit(OP.JUMP_FALSE, more);
		if (view) {
			const kind = this.compiler.machine.kind(copy.from) || 10;
			put(buffers.op(fn, 57 + kind, [source, counter.index], node), true, counter.index);
		} else {
			const item = fn.register(node);
			fn.emit(OP.SEQ_AT, item, source, counter.index, node);
			put(item, false, counter.index);
		}
		counter.advance();
		fn.emit(OP.JUMP, 0, 0, start);
		fn.patch(end);
	}
	copyArray(fn, destination, node) {
		const type = this.compiler.checker.getTypeAtLocation(node.expression);
		const collections = this.compiler.collectionLanguage;
		const protocols = collections.protocol.protocols && !collections.protocol.isBuiltin(node, type);
		const machine = this.compiler.machine, copy = machine?.report.conversions.get(node);
		const numeric = copy?.mode === 'copy';
		const put = (item, proven = false) => {
			if (numeric) item = this.copied(fn, node, item, copy, proven);
			this.op(fn, VALUE.PUSH, [destination, item], node);
		};
		// Short literal spreads cannot escape. Emit their elements in order,
		// without allocating a second array or a dynamic iteration loop.
		const literal = ts.skipParentheses(node.expression);
		if (numeric && !protocols && ts.isArrayLiteralExpression(literal) && literal.elements.length <= 8 &&
			literal.elements.every(item => !ts.isOmittedExpression(item) && !ts.isSpreadElement(item))) {
			for (const item of literal.elements) put(fn.expression(item));
			return destination;
		}
		const source = fn.expression(node.expression);
		const view = numeric && this.compiler.bufferLanguage.kind(type) !== undefined;
		if (numeric && !protocols && (view || this.array(type))) {
			this.eachNumber(fn, node, source, view, copy, put);
			return destination;
		}
		if(!this.array(type)||protocols) {
			if (!collections?.iterable(type) && !protocols) fn.fail(node, type.isUnion()
				? `A spread reads one type of iterable, not several (${this.typeText(type)}). Narrow the value first` : 'Spread requires an iterable');
			const record=protocols?collections.protocol.prepare(fn,source,node):{iterator:collections.iterator(fn,source,0,node),builtin:true};
			collections.protocol.iterate(fn,record,node,value=>put(value));
			return destination;
		}
		const index = fn.loadConstant(0, node), length = this.get(fn, source, fn.loadConstant('length', node), node), one = fn.loadConstant(1, node);
		const start = fn.instructions.length, condition = fn.register(node); fn.emit(OP.LT, condition, index, length);
		const end = fn.emit(OP.JUMP_FALSE, condition);
		this.op(fn, VALUE.PUSH, [destination, this.get(fn, source, index, node)], node);
		fn.emit(OP.ADD, index, index, one); fn.emit(OP.JUMP, 0, 0, start); fn.patch(end);
		return destination;
	}
	copyObject(fn,destination,source,node,define=false,excluded) {
		const rest=excluded!==undefined,name=rest?'rest_object':define?'spread_object':'assign_object';let helper=this.arrayHelpers.get(name);
		if(!helper) {
			helper=this.compiler.makeFunction(`__${name}`);this.arrayHelpers.set(name,helper);
			const target=helper.register(node),input=helper.register(node),omitted=rest?helper.register(node):undefined;this.compiler.callables.push({fn:helper.id,arity:rest?3:2});
			const nullish=this.op(helper,VALUE.NULLISH,[input],node,false),present=helper.emit(OP.JUMP_FALSE,nullish);helper.emit(OP.RETURN,target);helper.patch(present);
			const kind=this.op(helper,VALUE.TYPEOF,[input],node,false),supported=[];
			for(const name of ['object','function','string']){const matches=helper.register(node);helper.emit(OP.EQ,matches,kind,helper.loadConstant(name,node));const next=helper.emit(OP.JUMP_FALSE,matches);supported.push(helper.emit(OP.JUMP));helper.patch(next);}
			helper.emit(OP.RETURN,target);for(const jump of supported)helper.patch(jump);
			let keys=this.op(helper,VALUE.KEYS,[input],node);
			if(this.compiler.collectionLanguage?.protocol?.protocols) {
				const symbols=this.op(helper,223,[input],node);
				keys=this.op(helper,VALUE.CONCAT,[keys,symbols],node);
			}
			// KEYS and CONCAT both produce fresh arrays. Only their length is
			// known here. Reads of the original object's values stay dynamic.
			const length = this.get(helper, keys, helper.loadConstant('length', node), node);
			helper.recordScalarRead(length, REP.NUMBER);
			const index = helper.loadConstant(0, node), one = helper.loadConstant(1, node);
			const begin=helper.instructions.length,condition=helper.register(node);helper.emit(OP.LT,condition,index,length);const end=helper.emit(OP.JUMP_FALSE,condition);
			const key=this.get(helper,keys,index,node),exists=this.op(helper,48,[input,key],node),skip=helper.emit(OP.JUMP_FALSE,exists);
			let exclude;
			if(rest){const included=this.op(helper,VALUE.INCLUDES,[omitted,key,helper.loadConstant(0,node)],node),copy=helper.emit(OP.JUMP_FALSE,included);exclude=helper.emit(OP.JUMP);helper.patch(copy);}
			const value=this.get(helper,input,key,node);
			if(define){const yes=helper.loadConstant(true,node);this.op(helper,VALUE.DEFINE,[target,key,value,yes,yes,yes],node);}else this.set(helper,target,key,value,node);
			if(exclude!==undefined)helper.patch(exclude);helper.patch(skip);helper.emit(OP.ADD,index,index,one);helper.emit(OP.JUMP,0,0,begin);helper.patch(end);helper.emit(OP.RETURN,target);
		}
		fn.calls.add(helper.id);this.use(fn,node);return fn.callValues(OP.CALL,helper.id,[destination,source,...(rest?[excluded]:[])],node);
	}
	binary(fn, node) {
		const k = ts.SyntaxKind, kind = node.operatorToken.kind;
		const tested = this.typeTests.comparison(node);
		if (tested) {
			this.use(fn, node, false);
			const value = fn.expression(tested.value), result = fn.register(node);
			fn.emit(OP.TAG_TEST, result, value, tested.mask, node);
			return result;
		}
		const equality = this.equality.binary(fn, node); if (equality !== undefined) return equality;
		if(kind===k.EqualsToken&&this.assignmentPattern(node.left)) {
			if (!this.compiler.machine) this.checkAssignmentPattern(node.left,this.compiler.checker.getTypeAtLocation(node.right));
			const value=fn.expression(node.right);this.assignPattern(fn,node.left,value,this.compiler.checker.getTypeAtLocation(node.right));return value;
		}
		if(kind===k.InstanceOfKeyword&&this.global(node.right,'AggregateError')){
			const value=fn.expression(node.left),result=fn.register(node);fn.emit(OP.IS_ERROR,result,value);
			const done=fn.emit(OP.JUMP_FALSE,result),name=fn.register(node);fn.emit(OP.ERROR_NAME,name,value);fn.emit(OP.EQ,result,name,fn.loadConstant('AggregateError',node));fn.patch(done);return result;
		}
		if([k.AmpersandAmpersandToken,k.BarBarToken].includes(kind)&&[node.left,node.right].every(item=>{
			const type=this.compiler.checker.getTypeAtLocation(item);return(type.isUnion()?type.types:[type]).every(part=>part.flags&ts.TypeFlags.BooleanLike);
		}))return;
		if (kind === k.QuestionQuestionToken || kind === k.AmpersandAmpersandToken || kind === k.BarBarToken) {
			// A literal fallback is effect free. The closed list proof rules
			// out holes and non-numeric entries, including through aliases.
			if (kind === k.QuestionQuestionToken && this.compiler.typedHeap?.listPops?.has(node.left)
				&& ts.isNumericLiteral(node.right)) {
				const receiver = fn.expression(node.left.expression.expression);
				return this.op(fn, VALUE.NUMBER_POP_OR, [receiver, fn.expression(node.right)], node, true);
			}
			const left = fn.expression(node.left), result = fn.register(node);
			fn.emit(OP.MOVE, result, left);
			const condition = kind === k.QuestionQuestionToken ? this.op(fn, VALUE.NULLISH, [left], node, false) : this.truthy(fn, left, node);
			if (kind === k.AmpersandAmpersandToken) { const end = fn.emit(OP.JUMP_FALSE, condition); fn.emit(OP.MOVE, result, fn.expression(node.right)); fn.patch(end); }
			else { const rhs = fn.emit(OP.JUMP_FALSE, condition); if (kind === k.QuestionQuestionToken) { fn.emit(OP.MOVE, result, fn.expression(node.right)); fn.patch(rhs); } else { const end = fn.emit(OP.JUMP); fn.patch(rhs); fn.emit(OP.MOVE, result, fn.expression(node.right)); fn.patch(end); } }
			return result;
		}
		if (kind === k.InKeyword) {const key=fn.expression(node.left),object=fn.expression(node.right);return this.op(fn,VALUE.HAS,[object,key],node);}
		const operations = new Map([[k.AmpersandToken, VALUE.AND], [k.BarToken, VALUE.OR], [k.CaretToken, VALUE.XOR],
			[k.LessThanLessThanToken, VALUE.SHL], [k.GreaterThanGreaterThanToken, VALUE.SHR], [k.GreaterThanGreaterThanGreaterThanToken, VALUE.USHR], [k.AsteriskAsteriskToken, VALUE.POW]]);
		const compounds = new Map([[k.AmpersandEqualsToken, VALUE.AND], [k.BarEqualsToken, VALUE.OR], [k.CaretEqualsToken, VALUE.XOR],
			[k.LessThanLessThanEqualsToken, VALUE.SHL], [k.GreaterThanGreaterThanEqualsToken, VALUE.SHR], [k.GreaterThanGreaterThanGreaterThanEqualsToken, VALUE.USHR], [k.AsteriskAsteriskEqualsToken, VALUE.POW]]);
		const arithmetic = new Map([[k.PlusEqualsToken, OP.ADD], [k.MinusEqualsToken, OP.SUB], [k.AsteriskEqualsToken, OP.MUL], [k.SlashEqualsToken, OP.DIV], [k.PercentEqualsToken, OP.MOD]]);
		if (operations.has(kind)) return this.op(fn, operations.get(kind), [fn.expression(node.left), fn.expression(node.right)], node, false);
		const assignment = kind === k.EqualsToken || compounds.has(kind) || arithmetic.has(kind) || [k.QuestionQuestionEqualsToken,k.AmpersandAmpersandEqualsToken,k.BarBarEqualsToken].includes(kind);
		if (!assignment) return;
		const ref = this.compiler.classes?.reference?.(fn, node.left) ?? this.reference(fn, node.left);
		if (!ref && !compounds.has(kind) && ![k.QuestionQuestionEqualsToken,k.AmpersandAmpersandEqualsToken,k.BarBarEqualsToken].includes(kind)) return;
		const target = unwrapValue(node.left);
		const get = () => fn.checkPresent(node.left, ref ? ref.get() : fn.readTarget(target));
		const set = ref ? ref.set : value => fn.writeTarget(target, value);
		if ([k.QuestionQuestionEqualsToken,k.AmpersandAmpersandEqualsToken,k.BarBarEqualsToken].includes(kind)) {
			const old = get(), result = fn.register(node); fn.emit(OP.MOVE, result, old);
			let condition = kind === k.QuestionQuestionEqualsToken ? this.op(fn, VALUE.NULLISH,[old],node,false) : this.truthy(fn,old,node);
			if (kind === k.BarBarEqualsToken) { const invert=fn.register(node); fn.emit(OP.NOT,invert,condition); condition=invert; }
			const end=fn.emit(OP.JUMP_FALSE,condition), value=fn.expression(node.right); set(value); fn.emit(OP.MOVE,result,value); fn.patch(end); return result;
		}
		const old = kind === k.EqualsToken ? undefined : get(), right = fn.expression(node.right);
		let result = right;
		if (compounds.has(kind)) result = this.op(fn, compounds.get(kind), [old, right], node, false);
		else if (arithmetic.has(kind)) {
			const concat = kind === k.PlusEqualsToken && (this.compiler.checker.getTypeAtLocation(node.left).flags & ts.TypeFlags.StringLike);
			result = fn.register(node);
			fn.emit(arithmetic.get(kind), result, old, concat ? fn.concatOperand(node.right, right) : right);
		}
		set(result); return result;
	}
	update(fn, node) {
		const ref = this.compiler.classes?.reference?.(fn,node.operand) ?? this.reference(fn,node.operand); if (!ref) return;
		const old=fn.checkPresent(node.operand, ref.get()), value=fn.register(node), one=fn.loadConstant(1,node);
		fn.emit(node.operator===ts.SyntaxKind.PlusPlusToken?OP.ADD:OP.SUB,value,old,one); ref.set(value);
		return ts.isPostfixUnaryExpression(node)?old:value;
	}
	arguments(fn, arguments_, declaration, node) {
		const parameters = declaration?.parameters ? [...declaration.parameters].filter(item => item.name?.text !== 'this') : undefined;
		const args=[];
		for (const argument of arguments_) {
			if (ts.isSpreadElement(argument)) {
				const source=unwrapValue(argument.expression);
				if (!ts.isArrayLiteralExpression(source) || source.elements.some(ts.isSpreadElement)) fn.fail(argument,'Dynamic spread calls require the array-call path');
				for(const element of source.elements) args.push(fn.expression(element));
			} else args.push(fn.expression(argument));
		}
		if (!parameters) return args;
		const rest=parameters.findIndex(item=>item.dotDotDotToken);
		if(rest>=0) {
			while(args.length<rest) args.push(this.undefined(fn,node));
			const tail=args.splice(rest); args.push(this.op(fn,VALUE.ARRAY,tail,node));
		} else {
			while (args.length < parameters.length) {
				const p = parameters[args.length];
				args.push(this.compiler.machine?.directDefault(this.compiler, p)
					? fn.expression(p.initializer) : this.undefined(fn, node));
			}
			if(args.length>parameters.length) fn.fail(node,'Too many arguments for the source function');
		}
		return args;
	}
	argumentsArray(fn, arguments_, node) {
		const value=this.op(fn,VALUE.ARRAY,[],node);
		for(const argument of arguments_) {
			if(ts.isSpreadElement(argument))this.copyArray(fn,value,argument);
			else this.op(fn,VALUE.PUSH,[value,fn.expression(argument)],argument);
		}
		return value;
	}
	invoke(fn, callback, arguments_, node, receiver) {
		// Normal and optional method chains converge here, after checking
		// the receiver and before evaluating (literal-only) schema options.
		if (receiver !== undefined && ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'json') {
			const declaration = this.compiler.checker.getResolvedSignature(node)?.declaration;
			const contract = declaration?.name && this.compiler.builtins.intrinsics.get(this.compiler.resolveSymbol(declaration.name));
			if (contract?.kind === 'http-json') {
				const schema = requestSchema(this.compiler, node, contract.declaration);
				return fn.callValues(OP.INVOKE_METHOD, callback, [receiver, fn.loadConstant(schema, node)], node);
			}
		}
		if(arguments_.some(ts.isSpreadElement)) {
			const array=this.argumentsArray(fn,arguments_,node);
			if(receiver!==undefined)return fn.callValues(OP.INVOKE_METHOD_ARRAY,callback,[receiver,array],node);
			const result=fn.register(node);fn.emit(OP.INVOKE_ARRAY,result,callback,array);return result;
		}
		const args=arguments_.map(argument=>fn.expression(argument));
		const result=fn.callValues(receiver===undefined?OP.INVOKE:OP.INVOKE_METHOD,callback,receiver===undefined?args:[receiver,...args],node);
		noteCallback(this.compiler, fn, node);
		return result;
	}
	bindParameters(fn, parameters, values) {
		for(let index=0;index<parameters.length;index++) {
			const parameter=parameters[index];
			let value=values[index]??this.undefined(fn,parameter);
			if(parameter.initializer)value=this.defaultValue(fn,value,parameter.initializer,parameter);
			this.bindPattern(fn,parameter.name,value,false,parameter);
		}
	}
	listPush(fn, object, value, node) {
		if (!this.machineLists?.lists.has(node) && !this.machineLists?.listPushes.has(node) &&
			!this.compiler.typedHeap?.listPushes?.has(node)) return this.op(fn, VALUE.PUSH, [object, value], node);
		this.use(fn, node);
		const result = fn.register(node);
		fn.emit(OP.SEQ_OP, result, object, 0x10000 + value + 1, node);
		return result;
	}
	/** The array that map or filter fills. A filter appends to an empty one. */
	callbackResult(fn, name, length, node) {
		const kind = this.machineLists?.lists.get(node);
		const compact = kind !== undefined || this.compiler.typedHeap?.lists.has(node);
		const size = compact && name === 'filter' ? fn.loadConstant({ primitive: 6, bits: '0' }, node) : length;
		const result = kind ? this.op(fn, VALUE.PRIMITIVE_LIST, [fn.loadConstant({ primitive: kind, bits: '0' }, node), size], node, true) :
			compact ? this.op(fn, VALUE.NUMBER_LIST, [size], node, true) : this.op(fn, VALUE.ARRAY, [], node);
		if (!compact && name === 'map') this.op(fn, VALUE.SET, [result, fn.loadConstant('length', node), length], node);
		return result;
	}
	arrayCallback(fn, name, object, args, node) {
		if (name === 'reduce' && (this.machineLists?.listReductions.has(node) || this.compiler.typedHeap?.listReductions.has(node))) {
			this.use(fn, node);
			// Snapshot after evaluating the initial value. Never overwrite its
			// source register, even when it names a mutable local.
			const seed = args[1] && fn.expression(args[1]), result = fn.register(node), length = fn.register(node);
			if (seed !== undefined) fn.emit(OP.MOVE, result, seed);
			fn.emit(OP.SEQ_OP, length, object, 0);
			return emitNumberCallback(fn, object, node, length, result, this.machineLists?.listReductions.get(node));
		}
		const predicate = this.machineLists?.listPredicates.get(node);
		if (predicate !== undefined && name !== 'filter') {
			this.use(fn, node);
			const length = fn.register(node);
			fn.emit(OP.SEQ_OP, length, object, 0);
			const initial = name === 'find' ? undefined : name === 'findIndex' ? { primitive: 6, bits: '4294967295' } : name === 'every';
			return emitNumberCallback(fn, object, node, length, fn.loadConstant(initial, node), predicate);
		}
		if (predicate !== undefined || name === 'map' && (this.machineLists?.listMaps.has(node) || this.compiler.typedHeap?.listMaps.has(node))) {
			const length = fn.register(node);
			fn.emit(OP.SEQ_OP, length, object, 0);
			return emitNumberCallback(fn, object, node, length, this.callbackResult(fn, name, length, node),
				predicate ?? this.machineLists?.listMaps.get(node));
		}
		const body = args[0] && ts.skipParentheses(args[0]);
		const inline = body && this.compiler.asyncLanguage.inlineCall(body) === node;
		if (inline || this.machineLists?.listCalls.has(node))
			return emitArrayCallback(this, fn, name, object, node, inline ? body : undefined,
				{ dense: this.machineLists?.dense.has(node), steady: this.machineLists?.steady.has(node) });
		if(args.length<1||args.length>2||args.some(ts.isSpreadElement))fn.fail(node,`Array.${name} requires a callback and an optional second argument`);
		const callback=fn.expression(args[0]),extra=args[1]?fn.expression(args[1]):this.undefined(fn,node);
		// JavaScript folds a list of machine numbers in binary64.
		const element=this.compiler.machine?.report.scriptCalls.get(node),key=element?`${name}_${element}`:name;
		let helper=this.arrayHelpers.get(key);
		if(!helper) {
			helper=this.compiler.makeFunction(`__array_${key}`);this.arrayHelpers.set(key,helper);
			const array=helper.register(node),operation=helper.register(node),context=helper.register(node),provided=helper.register(node);
			this.compiler.callables.push({fn:helper.id,arity:4});
			const machine = this.compiler.machine;
			const length = machine ? helper.register(node) : this.get(helper, array, helper.loadConstant('length', node), node);
			if (machine) helper.emit(OP.SEQ_OP, length, array, 0, node);
			const counter = listCounter(helper, node, machine ? 6 : undefined), index = counter.index;
			const reduce=name==='reduce',seen=helper.register(node);helper.emit(OP.MOVE,seen,provided);
			const result=reduce?helper.register(node):name==='map'||name==='filter'?this.op(helper,VALUE.ARRAY,[],node):this.undefined(helper,node);
			if(reduce)helper.emit(OP.MOVE,result,context);
			if(name==='map')this.set(helper,result,helper.loadConstant('length',node),length,node);
			const start=helper.instructions.length,condition=helper.register(node);counter.test(condition, length);const end=helper.emit(OP.JUMP_FALSE,condition);
			let skip;
			if(!['find','findIndex'].includes(name))skip=helper.emit(OP.JUMP_FALSE,this.op(helper,VALUE.HAS,[array,index],node));
			const value=this.get(helper,array,index,node);
			if(reduce) {
				const first=helper.emit(OP.JUMP_FALSE,seen);
				const next=helper.callValues(OP.INVOKE,operation,[result,value,index,array],node);helper.emit(OP.MOVE,result,next);const advance=helper.emit(OP.JUMP);
				helper.patch(first);helper.emit(OP.MOVE,result,element?this.copied(helper,node,value,{from:element,to:'f64'}):value);helper.emit(OP.CONST,seen,this.compiler.constant(true));helper.patch(advance);
			} else {
				const returned=helper.callValues(OP.INVOKE_METHOD,operation,[context,value,index,array],node);
				if(name==='map')this.set(helper,result,index,returned,node);
				else if(name==='filter'){const omit=helper.emit(OP.JUMP_FALSE,this.truthy(helper,returned,node));this.op(helper,VALUE.PUSH,[result,value],node);helper.patch(omit);}
				else if(name!=='forEach') {
					const truth=this.truthy(helper,returned,node);
					if(name==='every'){const failed=helper.emit(OP.JUMP_FALSE,truth),advance=helper.emit(OP.JUMP);helper.patch(failed);helper.emit(OP.RETURN,helper.loadConstant(false,node));helper.patch(advance);}
					else {const next=helper.emit(OP.JUMP_FALSE,truth);helper.emit(OP.RETURN,name==='some'?helper.loadConstant(true,node):name==='findIndex'?index:value);helper.patch(next);}
				}
			}
			if(skip!==undefined)helper.patch(skip);
			counter.advance();helper.emit(OP.JUMP,0,0,start);helper.patch(end);
			if(reduce){const missing=helper.emit(OP.JUMP_FALSE,seen);helper.emit(OP.RETURN,result);helper.patch(missing);const error=helper.register(node);helper.emit(OP.NEW_ERROR,error,helper.loadConstant('Reduce of empty array with no initial value',node));helper.emit(OP.THROW,error);}
			else helper.emit(OP.RETURN,name==='every'?helper.loadConstant(true,node):name==='some'?helper.loadConstant(false,node):name==='findIndex'?helper.loadConstant(machine ? { primitive: 6, bits: '4294967295' } : -1,node):result);
		}
		fn.calls.add(helper.id);this.use(fn,node);
		return fn.callValues(OP.CALL,helper.id,[object,callback,extra,fn.loadConstant(args.length>1,node)],node);
	}
	bindPattern(fn, name, value, constant, node = name) {
		if (ts.isIdentifier(name)) {
			if (!(ts.isVariableDeclaration(node) && !node.initializer)) value = this.compiler.primitiveLanguage.boundary(fn, name, value);
			const existing=fn.local(name), captured=this.compiler.asyncLanguage.captured.has(this.compiler.parameterSymbol(name)??this.compiler.checker.getSymbolAtLocation(name));
            if(existing?.patternPrebound){fn.emit(existing.cell?OP.CELL_SET:OP.MOVE,existing.register,value);existing.patternPrebound=false;return;}
			if(existing?.cell) { fn.emit(OP.CELL_SET,existing.register,value); return; }
			const register=fn.register(node); fn.emit(captured?OP.CELL:OP.MOVE,register,value);markVariable(this.compiler,fn,name);
			fn.bind(name,{register,cell:captured,mutable:!constant}); return;
		}
		if(!ts.isObjectBindingPattern(name)&&!ts.isArrayBindingPattern(name)) fn.fail(name,'Unsupported binding pattern');
		const { protocol } = this.compiler.collectionLanguage;
		if (ts.isArrayBindingPattern(name) && protocol.protocols && !protocol.isBuiltin(name, this.compiler.checker.getTypeAtLocation(name))) {
            const predeclare=pattern=>{if(ts.isIdentifier(pattern)){if(fn.local(pattern)?.patternPrebound)return;const captured=this.compiler.asyncLanguage.captured.has(this.compiler.checker.getSymbolAtLocation(pattern)),initial=this.undefined(fn,pattern),register=fn.register(pattern);fn.emit(captured?OP.CELL:OP.MOVE,register,initial);fn.bind(pattern,{register,cell:captured,mutable:!constant,patternPrebound:true});}else for(const item of pattern.elements)if(!ts.isOmittedExpression(item))predeclare(item.name);};predeclare(name);
			this.compiler.collectionLanguage.protocol.destructure(fn,value,name,(next,rest)=>{for(const item of name.elements){if(ts.isOmittedExpression(item)){next(item,false);continue;}let member=item.dotDotDotToken?rest(item):next(item);if(item.initializer)member=this.defaultValue(fn,member,item.initializer,item,this.compiler.primitiveLanguage.kind(item.name));this.bindPattern(fn,item.name,member,constant,item);}});return;
		}
		const object=ts.isObjectBindingPattern(name);
		// A scalar projection has already validated the whole input and
		// returned the required value. Bind it without a second lookup.
		if (object && fn.jsonScalarSites?.has(name.elements[0])) {
			const item = name.elements[0];
			return this.bindPattern(fn, item.name, value, constant, item);
		}
		const projected = object && fn.jsonDataSites?.has(name.elements[0]);
		if (object && !projected) this.requireObject(fn, value, name);
		// Indexed reads and slice preserve the fast path for arrays and tuples.
		// Other built-ins must consume one iterator, including elisions and rest.
		// In particular a string iterator advances by Unicode code point.
		const collections=this.compiler.collectionLanguage;
		// A default or a nested pattern may grow the source after the first
		// exhausted read. The iterator remembers that it is already done.
		const needsCursor = !object && name.elements.some((item, i) => i + 1 < name.elements.length &&
			!ts.isOmittedExpression(item) && (!ts.isIdentifier(item.name) ||
				item.initializer && !ts.isLiteralExpression(item.initializer)));
		const iterator=!object&&(needsCursor||!this.array(this.compiler.checker.getTypeAtLocation(name)))
			? collections.iterator(fn,value,0,name) : undefined;
		const excluded=object&&name.elements.some(item=>item.dotDotDotToken)?this.op(fn,VALUE.ARRAY,[],name):undefined;
		for(let index=0;index<name.elements.length;index++) {
			const item=name.elements[index];
			if(ts.isOmittedExpression(item)) {
				if(iterator!==undefined)collections.advanceValue(fn,iterator,item);
				continue;
			}
			let member;
			if(iterator!==undefined) {
				member=item.dotDotDotToken ? this.collectIteratorRest(fn,iterator,item)
					: collections.advanceValue(fn,iterator,item);
			} else if(item.dotDotDotToken) {
				if(object)member=this.copyObject(fn,this.op(fn,VALUE.OBJECT,[fn.loadConstant(null,item)],item),value,item,true,excluded);
				else member=this.op(fn,VALUE.SLICE,[value,fn.loadConstant(index,item),this.undefined(fn,item)],item);
			} else {
				const field=item.propertyName??item.name;
				let key=!object?fn.loadConstant(index,item):ts.isComputedPropertyName(field)?this.key(fn,field,item):undefined;
				const named=()=>key??=this.key(fn,field,item);
				if(excluded!==undefined)this.op(fn,VALUE.PUSH,[excluded,this.op(fn,this.compiler.collectionLanguage.protocol.protocols?224:VALUE.STRING,[named()],item,false)],item);
				member = projected ? this.op(fn, VALUE.GET, [value, named()], item)
					: object ? patternMember(this, fn, name, field, value, named, item) : this.get(fn, value, key, item);
			}
			if(item.initializer) member=this.defaultValue(fn,member,item.initializer,item,this.compiler.primitiveLanguage.kind(item.name));
			this.bindPattern(fn,item.name,member,constant,item);
		}
	}
	collectIteratorRest(fn,iterator,item) {
		const result=this.op(fn,VALUE.ARRAY,[],item);
		this.compiler.collectionLanguage.iterate(fn,iterator,item,entry=>this.op(fn,VALUE.PUSH,[result,entry],item));
		return result;
	}
	requireObject(fn,value,node) {
		if (!fn.fixedRegisters && this.compiler.machineFields?.presentPatterns?.has(node)) return;
		const nullish=this.op(fn,VALUE.NULLISH,[value],node,false),valid=fn.emit(OP.JUMP_FALSE,nullish);
		// Use the ordinary fatal operand check; do not invent a catchable error.
		this.op(fn,VALUE.GET,[value,fn.loadConstant('',node)],node);fn.patch(valid);
	}
	assignmentPattern(node) {node=unwrapValue(node);return ts.isObjectLiteralExpression(node)||ts.isArrayLiteralExpression(node);}
	checkAssignmentPattern(input,sourceType) {
		if(!sourceType)return;
		const checker=this.compiler.checker,primitive=this.compiler.primitiveLanguage;let node=unwrapValue(input);
		if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.EqualsToken)node=unwrapValue(node.left);
		if(ts.isObjectLiteralExpression(node)) {
			for(const property of node.properties)if(!ts.isSpreadAssignment(property)) {
				let name=property.name;if(ts.isComputedPropertyName(name))name=unwrapValue(name.expression);
				const key=ts.isIdentifier(property.name)||ts.isStringLiteralLike(name)||ts.isNumericLiteral(name)?name.text:undefined;
				const symbol=key===undefined?undefined:checker.getPropertyOfType(sourceType,key);
				const type=symbol?checker.getTypeOfSymbolAtLocation(symbol,node):checker.getIndexTypeOfType(sourceType,ts.IndexKind.String);
				this.checkAssignmentPattern(ts.isShorthandPropertyAssignment(property)?property.name:property.initializer,type);
			}
		}else if(ts.isArrayLiteralExpression(node)) {
			const kind=this.compiler.collectionLanguage.kind(sourceType),arguments_=sourceType.typeArguments;
			const element=checker.getIndexTypeOfType(sourceType,ts.IndexKind.Number)??(['set','iterator','iterable'].includes(kind)?arguments_?.[0]:undefined);
			for(let index=0;index<node.elements.length;index++){
				const item=node.elements[index];if(ts.isOmittedExpression(item)||ts.isSpreadElement(item))continue;
				const symbol=checker.getPropertyOfType(sourceType,String(index));
				this.checkAssignmentPattern(item,symbol?checker.getTypeOfSymbolAtLocation(symbol,node):element);
			}
		}else if(primitive.typeKind(sourceType)&&!primitive.kind(node)&&numericRepresentation(checker.getTypeAtLocation(node)).like)
			this.compiler.fail(node,'Use Number(value) explicitly when destructuring a native primitive into ordinary number');
	}
	assignmentElement(fn,input,read,initializer,type) {
		let target=unwrapValue(input);
		if(ts.isBinaryExpression(target)&&target.operatorToken.kind===ts.SyntaxKind.EqualsToken){initializer=target.right;target=unwrapValue(target.left);}
		const nested=this.assignmentPattern(target),reference=nested?undefined:this.compiler.primitiveLanguage.reference(fn,target);
		let value=read();
		const machine = this.compiler.machine, store = machine?.report.patternStores?.get(target);
		if (store && !store.clamp) {
			// Convert the value already read, never the container or the
			// reference expression. The default has its own conversion.
			const present = () => {
				const mode = store.modular && 'wrap';
				if (store.mixed) return machine.convertMember(fn, target, value, store.from, store.to, 'mixed', mode);
				const kind = machine.kind(store.from), typed = fn.register(target);
				machine.check(fn, typed, value, kind ? REP.U8 + kind - 1 : REP.NUMBER, target);
				return machine.coerce(fn, target, typed, store.from, store.to, mode);
			};
			if (initializer) {
				const result = fn.register(input), missing = fn.register(input);
				fn.emit(OP.TAG_TEST, missing, value, 1 << REP.UNDEFINED, input);
				const supplied = fn.emit(OP.JUMP_FALSE, missing, 0, 0, input);
				fn.emit(OP.MOVE, result, fn.expression(initializer), 0, initializer);
				const done = fn.emit(OP.JUMP, 0, 0, 0, input);
				fn.patch(supplied);
				fn.emit(OP.MOVE, result, present(), 0, input);
				fn.patch(done);
				value = result;
			} else value = present();
		} else if(initializer)value=this.defaultValue(fn,value,initializer,input,this.compiler.primitiveLanguage.kind(target));
		if(nested)this.assignPattern(fn,target,value,type);
		else reference.set(this.compiler.primitiveLanguage.boundary(fn,target,value));
	}
	// The value that for (x of iterable) assigns to x. A Map gives a pair.
	iterated(iterable, awaited) {
		const { checker, builtins } = this.compiler, type = checker.getNonNullableType(checker.getTypeAtLocation(iterable));
		if (['Map', 'ReadonlyMap'].some(name => builtins.isType(type, name))) return checker.getTypeArguments(type);
		const item = checker.getIndexTypeOfType(type, ts.IndexKind.Number) ??
			(type.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type)[0] : undefined);
		return awaited && item ? checker.getAwaitedType(item) : item;
	}
	// type is the source type of the pattern or the types of a Map entry.
	assignPattern(fn,input,value,type) {
		const pattern=unwrapValue(input),checker=this.compiler.checker,source=type&&!Array.isArray(type)?checker.getNonNullableType(type):undefined;
		const memberOf=name=>{const field=source&&checker.getPropertyOfType(source,name);return field&&checker.getTypeOfSymbolAtLocation(field,pattern);};
		const element=index=>Array.isArray(type)?type[index]:memberOf(String(index))??(source&&this.string(source)?source:source&&(checker.getIndexTypeOfType(source,ts.IndexKind.Number)??
			(source.objectFlags&ts.ObjectFlags.Reference?checker.getTypeArguments(source)[0]:undefined)));
		if(ts.isObjectLiteralExpression(pattern)) {
			this.requireObject(fn,value,pattern);
			const excluded=pattern.properties.some(ts.isSpreadAssignment)?this.op(fn,VALUE.ARRAY,[],pattern):undefined;
			for(const property of pattern.properties) {
				if(ts.isSpreadAssignment(property)) {
					this.assignmentElement(fn,property.expression,()=>this.copyObject(fn,this.op(fn,VALUE.OBJECT,[fn.loadConstant(null,property)],property),value,property,true,excluded));
					continue;
				}
				if(!ts.isPropertyAssignment(property)&&!ts.isShorthandPropertyAssignment(property))fn.fail(property,'Destructuring assignments require properties or a final rest target');
				let key=ts.isComputedPropertyName(property.name)?this.key(fn,property.name):undefined;
				const named=()=>key??=this.key(fn,property.name);
				if(excluded!==undefined)this.op(fn,VALUE.PUSH,[excluded,this.op(fn,this.compiler.collectionLanguage.protocol.protocols?224:VALUE.STRING,[named()],property,false)],property);
				this.assignmentElement(fn,ts.isShorthandPropertyAssignment(property)?property.name:property.initializer,()=>patternMember(this,fn,pattern,property.name,value,named,property),property.objectAssignmentInitializer,
					ts.isComputedPropertyName(property.name)?undefined:memberOf(property.name.text)??(source&&checker.getIndexTypeOfType(source,ts.IndexKind.String)));
			}
			return;
		}
		const { protocol } = this.compiler.collectionLanguage;
		if (ts.isArrayLiteralExpression(pattern) && protocol.protocols && !(source && protocol.isBuiltin(pattern, source))) {
			this.compiler.collectionLanguage.protocol.destructure(fn,value,pattern,(next,rest)=>{for(const item of pattern.elements){if(ts.isOmittedExpression(item)){next(item,false);continue;}if(ts.isSpreadElement(item))this.assignmentElement(fn,item.expression,()=>rest(item));else this.assignmentElement(fn,item,()=>next(item),undefined,element(pattern.elements.indexOf(item)));}});return;
		}
		if(ts.isArrayLiteralExpression(pattern)) {
			const collections=this.compiler.collectionLanguage,iterator=collections.iterator(fn,value,0,pattern);
			for(const item of pattern.elements) {
				if(ts.isOmittedExpression(item)){collections.advanceValue(fn,iterator,item);continue;}
				if(ts.isSpreadElement(item)) {
					this.assignmentElement(fn,item.expression,()=>this.collectIteratorRest(fn,iterator,item));
				}else this.assignmentElement(fn,item,()=>collections.advanceValue(fn,iterator,item),undefined,element(pattern.elements.indexOf(item)));
			}
			return;
		}
		fn.fail(pattern,'Unsupported destructuring assignment target');
	}
	defaultValue(fn, value, initializer, node, primitiveKind=0) {
		const fallback = fn.scalarDefaults?.get(node);
		if (fallback) {
			const result = fn.register(node), missing = fn.register(node);
			fn.emit(OP.TAG_TEST, missing, value, 1 << REP.UNDEFINED, node);
			const present = fn.emit(OP.JUMP_FALSE, missing, 0, 0, node);
			fn.emit(OP.CONST, result, this.compiler.constant(fallback.value, initializer), 0, initializer);
			const done = fn.emit(OP.JUMP, 0, 0, 0, node);
			fn.patch(present);
			this.compiler.machine.check(fn, result, value, fallback.rep, node);
			fn.patch(done);
			return result;
		}
		const result=fn.register(node); fn.emit(OP.MOVE,result,value);
		const missing=fn.register(node); fn.emit(OP.EQ,missing,value,this.undefined(fn,node));
		const done=fn.emit(OP.JUMP_FALSE,missing); fn.emit(OP.MOVE,result,fn.expression(initializer,primitiveKind)); fn.patch(done); return result;
	}
	literalJson(fn, node, nodes) {
		if (fn.fixedRegisters || fn.pure) return;
		const plan = literalJsonRecord(this.compiler, node, nodes);
		if (!plan) return;
		// Preserve a captured const's initialization check, even in a
		// hoisted function called before its module declaration executes.
		if (!ts.isStringLiteralLike(node.arguments[0])) fn.expression(node.arguments[0]);
		if (ts.isVariableDeclaration(node.parent) && node.parent.initializer === node)
			(fn.literalPlans ??= new Map()).set(node, plan);
		const build = () => {
			const prototype = fn.loadConstant(null, node);
			const fields = plan.values.map(value => fn.loadConstant(value, node));
			return this.struct(fn, node, plan.layout, prototype, fields);
		};
		const owner = (this.compiler.machineFields ?? this.compiler.typedHeap)?.repeatedOwners.get(node);
		if (!owner || fn.generator) return build();
		const local = fn.local(node.parent.left);
		if (!local?.mutable || local.cell || local.register === undefined ||
			!owner.keys.every(key => plan.layout.recordLayout.some(([name]) => name === key))) return build();
		// A private, read-only owner has no observable allocation identity.
		// Reuse an identical initializer or materialize on the first executed
		// assignment. Never move the allocation before a possibly empty loop.
		if (owner.init.kind === ts.SyntaxKind.NullKeyword) {
			const empty = fn.register(node);
			fn.emit(OP.TAG_TEST, empty, local.register, 1 << REP.NULL, node);
			const done = fn.emit(OP.JUMP_FALSE, empty);
			fn.emit(OP.MOVE, local.register, build());
			fn.patch(done);
		} else if (!sameLiteralRecord(fn.literalPlans?.get(owner.init), plan)) return build();
		return local.register;
	}
	// A private leaf decoder is a single checked operation. Reuse the evaluated
	// string register in a hot caller, keeping all validation at the parse site.
	inlineJsonScalar(fn, callee, declaration, args, call) {
		if (!fn.loops.length || fn.fixedRegisters || fn.pure ||
			callee.receivesThis || callee.async || callee.generator || (callee.inlineSites ?? 0) >= 2 ||
			!ts.isFunctionDeclaration(declaration) || declaration.modifiers?.length || declaration.typeParameters ||
			!declaration.body || declaration.parameters.length !== 1 || args.length !== 1) return;
		const [param] = declaration.parameters, statements = declaration.body.statements;
		const stmt = statements.at(-1);
		if (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken || param.questionToken ||
			!stmt || !ts.isReturnStatement(stmt) || !stmt.expression || statements.length > 5) return;
		// Follow a straight chain of immutable aliases back to one parse.
		// Require every intervening statement to be part of the same path.
		const base = expression => {
			while (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
				if (ts.isOptionalChain(expression) ||
					(ts.isElementAccessExpression(expression) && !ts.isStringLiteral(expression.argumentExpression))) return;
				expression = expression.expression;
			}
			return expression;
		};
		let parse = base(stmt.expression);
		if (!parse || parse === stmt.expression) return;
		for (let i = statements.length - 2; i >= 0; i--) {
			const s = statements[i];
			if (!ts.isIdentifier(parse) || !ts.isVariableStatement(s) || s.modifiers?.length ||
				!(s.declarationList.flags & ts.NodeFlags.Const) || s.declarationList.declarations.length !== 1) return;
			const d = s.declarationList.declarations[0];
			if (!ts.isIdentifier(d.name) || d.type || !d.initializer ||
				this.compiler.resolveSymbol(parse)?.valueDeclaration !== d) return;
			parse = base(d.initializer);
			if (!parse) return;
		}
		if (!typedParse(this.compiler, parse) || !ts.isIdentifier(parse.arguments[0]) ||
			this.compiler.resolveSymbol(parse.arguments[0])?.valueDeclaration !== param) return;
		const checker = this.compiler.checker, leaf = checker.getTypeAtLocation(stmt.expression);
		const numeric = machineFieldKind(this.compiler, stmt.expression, false);
		if (checker.getTypeAtLocation(param.name).flags !== ts.TypeFlags.String ||
			(!numeric && !(leaf.flags & (ts.TypeFlags.String | ts.TypeFlags.Boolean))) ||
			(numeric && (numeric !== machineFieldKind(this.compiler, stmt.expression) ||
				numeric !== machineFieldKind(this.compiler, call, false))) ||
			checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(declaration)) !== leaf) return;
		const plan = projectJsonSchema(this.compiler, parse, jsonSchema(this.compiler, parse, false));
		if (!plan?.sites?.includes(stmt.expression)) return;
		callee.inlineSites = (callee.inlineSites ?? 0) + 1;
		const caller = fn.sourceNode;
		fn.sourceNode = parse;
		try {
			return this.emitJsonPlan(fn, parse, false, args[0], plan);
		} finally {
			fn.sourceNode = caller;
		}
	}
	typedJson(fn, node, resultForm) {
		// Only the verified SDK body receives the caller's schema in the
		// options slot. Never interpret an application option value as a schema.
		const owner = resultForm && ts.findAncestor(node, ts.isFunctionLike);
		if (owner && ts.isMethodDeclaration(owner) && owner.name.text === 'json' &&
			this.compiler.builtins.intrinsics.get(this.compiler.resolveSymbol(owner.name))?.declaration === owner) {
			const input = fn.expression(node.arguments[0]);
			return this.op(fn, 210, [input, fn.expression(node.arguments[1])], node, true);
		}
		const full = jsonSchema(this.compiler, node, resultForm);
		let plan = full;
		if (!resultForm && !fn.fixedRegisters && !fn.pure) {
			const direct = this.literalJson(fn, node, full.nodes);
			if (direct !== undefined) return direct;
			plan = projectJsonSchema(this.compiler, node, full) ?? full;
		}
		return this.emitJsonPlan(fn, node, resultForm, fn.expression(node.arguments[0]), plan);
	}
	emitJsonPlan(fn, node, resultForm, text, plan) {
		const value = this.op(fn, resultForm ? 210 : 209, [text, fn.loadConstant(plan.schema, node)], node, true);
		if (plan.sites) fn.recordJsonScalar(plan.sites);
		if (plan.dataSites) {
			fn.jsonDataSites ??= new Set();
			for (const site of plan.dataSites) fn.jsonDataSites.add(site);
		}
		if (!resultForm && plan.kind !== undefined) {
			// The decoder operation has a dynamic result. Check its scalar
			// representation once for every subsequent alias and use.
			const dest = fn.register(node);
			const rep = plan.kind === 'boolean' ? REP.BOOL : plan.kind ? REP.U8 + plan.kind - 1 : REP.NUMBER;
			fn.emit(OP.UNBOX, dest, value, rep, node);
			return dest;
		}
		return value;
	}
	call(fn, node) {
		const bigint = this.bigint.call(fn, node); if (bigint !== undefined) return bigint;
		const regexp = this.regexp.call(fn, node); if (regexp !== undefined) return regexp;
		const regexpString = this.regexp.stringCall(fn, node); if (regexpString !== undefined) return regexpString;
		const expression=unwrapValue(node.expression), args=[...node.arguments];
		if (this.compiler.builtins.intrinsics.get(this.compiler.resolveSymbol(expression))?.kind === 'json-decode')
			return this.typedJson(fn, node, true);
		if(this.compiler.graph.isNamespaceMember(expression))return;
		if(ts.isPropertyAccessExpression(expression)&&this.compiler.graph.resolve(this.compiler.checker.getSymbolAtLocation(expression.expression))?.declarations?.some(ts.isSourceFile))return;
		if (ts.isNonNullExpression(unwrapValue(node.expression, true))) {
			// Read and check the callee before evaluating arguments, retaining
			// the original receiver for a method call, including computed keys.
			const ref = this.reference(fn, expression);
			if (ref) return this.invoke(fn, fn.checkPresent(node.expression, ref.get()), args, node, ref.object);
			if (ts.isOptionalChain(expression)) return lowerChain(this, fn, node);
			if ((ts.isIdentifier(expression) && fn.local(expression)) ||
				(!ts.isIdentifier(expression) && !ts.isPropertyAccessExpression(expression))) {
				this.use(fn, node);
				return this.invoke(fn, fn.expression(node.expression), args, node);
			}
		}
		const values=(min,max,defaults=[])=>{
			if(args.length<min||args.length>max||args.some(ts.isSpreadElement)) fn.fail(node,`Operation expects ${min}..${max} non-spread arguments`);
			const result=args.map(arg=>fn.expression(arg));
			while(result.length<max) result.push(defaults[result.length]===undefined?this.undefined(fn,node):fn.loadConstant(defaults[result.length],node));
			return result;
		};
		if(ts.isIdentifier(expression)) {
			const globals={String:[VALUE.STRING,0,1],Number:[VALUE.NUMBER,0,1],Boolean:[VALUE.TRUTHY,0,1],parseInt:[114,1,2],parseFloat:[115,1,1],isFinite:[112,1,1],isNaN:[113,1,1]};
			for(const [name,[op,min,max]] of Object.entries(globals)) if(this.global(expression,name) ||
				(name === 'Number' && this.compiler.numerics === 'machine' && this.global(expression, 'f64'))) {
				const defaults=name==='String'?['']:name==='Number'?[0]:[];
				const input=values(min,max,defaults);
				if(name==='isFinite'||name==='isNaN')input[0]=this.op(fn,VALUE.NUMBER,[input[0]],node,false);
				return this.op(fn,op,input,node,false);
			}
		}
		if(ts.isElementAccessExpression(expression)&&this.compiler.asyncLanguage.isCallable(this.compiler.checker.getTypeAtLocation(expression))){
			const reference=this.reference(fn,expression);
			return reference?this.invoke(fn,reference.get(),args,node,reference.object):this.invoke(fn,fn.expression(expression),args,node);
		}
		if(!ts.isPropertyAccessExpression(expression)) return;
		const receiver=expression.expression,name=expression.name.text,type=this.compiler.checker.getTypeAtLocation(receiver);
		if(this.compiler.asyncLanguage.isCallable(type)&&['call','apply'].includes(name)) {
			this.use(fn,node);
			const callback=fn.expression(receiver),thisArg=args.length?fn.expression(args[0]):this.undefined(fn,node);
			if(name==='call')return this.invoke(fn,callback,args.slice(1),node,thisArg);
			if(args.length>2)fn.fail(node,'Function.apply expects a receiver and one argument array');
			const array=args[1]?fn.expression(args[1]):this.op(fn,VALUE.ARRAY,[],node);
			return fn.callValues(OP.INVOKE_METHOD_ARRAY,callback,[thisArg,array],node);
		}
		if(this.global(receiver,'Math')) {
			const unary={abs:96,floor:97,ceil:98,round:99,trunc:100,sqrt:103,sign:104,sin:105,cos:106,tan:107,log:108,exp:109,clz32:111};
			if(name in unary) return this.op(fn,unary[name],values(1,1),node,false);
			if(name==='min'||name==='max') return this.op(fn,name==='min'?101:102,args.map(arg=>fn.expression(arg)),node,false);
			if(name==='pow'||name==='imul') return this.op(fn,name==='pow'?VALUE.POW:110,values(2,2),node,false);
			fn.fail(node,`Math.${name} is not implemented`);
		}
		if(this.global(receiver,'Number')&&['isFinite','isNaN','parseInt','parseFloat'].includes(name)) return this.op(fn,{isFinite:112,isNaN:113,parseInt:114,parseFloat:115}[name],values(1,name==='parseInt'?2:1),node,false);
		if(this.global(receiver,'String')&&name==='fromCharCode') return this.op(fn,79,args.map(arg=>fn.expression(arg)),node,false);
		if (this.global(receiver, 'JSON') && name === 'parse' && node.typeArguments?.length)
			return this.typedJson(fn, node, false);
		if (this.global(receiver, 'JSON') && name === 'parse')
			return this.literalJson(fn, node) ?? this.op(fn, 129, values(1, 1), node);
		if (this.global(receiver, 'JSON') && name === 'stringify') return this.op(fn, 128, values(1, 1), node);
		if(this.global(receiver,'Object')) {
			const operations={keys:[VALUE.KEYS,1,1],getPrototypeOf:[VALUE.GET_PROTO,1,1],setPrototypeOf:[VALUE.SET_PROTO,2,2],create:[132,1,1],hasOwn:[48,2,2]};
			if(name==='assign') {if(!args.length)fn.fail(node,'Object.assign requires a target');const all=args.map(arg=>fn.expression(arg));for(const source of all.slice(1))this.copyObject(fn,all[0],source,node);return all[0];}
			if(operations[name]) {const [op,min,max]=operations[name]; return this.op(fn,op,values(min,max),node);}
		}
		if(this.global(receiver,'Array')&&name==='isArray')return this.op(fn,47,values(1,1),node,false);
		if(this.string(type)) {
			if(name==='at')return sequenceAt(this,fn,fn.expression(receiver),args,node,'string');
			const operations={charAt:[65,0,1,[0]],charCodeAt:[66,0,1,[0]],slice:[67,0,2,[0]],substring:[68,0,2,[0]],indexOf:[69,1,2,[undefined,0]],includes:[70,1,2,[undefined,0]],startsWith:[71,1,2,[undefined,0]],endsWith:[72,1,2],trim:[73,0,0],toLowerCase:[74,0,0],toUpperCase:[75,0,0],split:[76,0,2],replace:[77,2,2],repeat:[78,1,1]};
			if(!operations[name]) return;
			const [op,min,max,defaults]=operations[name], object=fn.expression(receiver);
			return this.op(fn,op,[object,...values(min,max,defaults)],node,op===76);
		}
		if(this.array(type)) {
			const object=fn.expression(receiver);
			if(name==='at')return sequenceAt(this,fn,object,args,node,'array');
			if (this.compiler.machine && name === 'lastIndexOf') {
				// An omitted index starts at the end. Explicit undefined starts at zero.
				return this.op(fn, VALUE.LAST_INDEX_OF, [object, ...values(1, args.length === 1 ? 1 : 2)], node);
			}
			if(['map','filter','reduce','forEach','some','every','find','findIndex'].includes(name))return this.arrayCallback(fn,name,object,args,node);
			const operations={pop:[VALUE.POP,0,0],shift:[VALUE.SHIFT,0,0],slice:[VALUE.SLICE,0,2,[0]],indexOf:[VALUE.INDEX_OF,1,2,[undefined,0]],includes:[VALUE.INCLUDES,1,2,[undefined,0]],join:[VALUE.JOIN,0,1,[',']],reverse:[VALUE.REVERSE,0,0]};
			if(operations[name]) {const [op,min,max,defaults]=operations[name];return this.op(fn,op,[object,...values(min,max,defaults)],node);}
			if (name === 'push' && args.length === 1 && !ts.isSpreadElement(args[0]))
				return this.listPush(fn, object, fn.expression(args[0]), node);
			if(['push','unshift','concat'].includes(name)) return this.op(fn,{push:VALUE.PUSH,unshift:VALUE.UNSHIFT,concat:VALUE.CONCAT}[name],[object,...args.map(arg=>fn.expression(arg))],node);
			if(name==='splice') {if(!args.length) return this.op(fn,VALUE.ARRAY,[],node); 
				// Without a count every element from the start on goes. An explicit undefined counts as zero.
				return this.op(fn,VALUE.SPLICE,[object,...values(1,Math.max(2,args.length),[undefined,65536])],node);}
			fn.fail(node,`Array.${name} is not implemented`);
		}
		if(this.object(type)&&this.compiler.asyncLanguage.isCallable(this.compiler.checker.getTypeAtLocation(expression))) {
			this.checkMethodOwner(fn, expression);
			const field = this.fieldReference(fn, expression);
			if (field?.object !== undefined) return this.invoke(fn, field.get(), args, node, field.object);
			const object=fn.expression(receiver);
			return this.invoke(fn,this.get(fn,object,this.key(fn,expression.name),node),args,node,object);
		}
	}
	// Built-in methods are operations, not properties. A call that reads its
	// method from the value needs an ordinary object in every case.
	checkMethodOwner(fn, access) {
		const type = this.receiverType(access);
		if ((type.isUnion() ? type.types : [type]).some(item => !this.object(item) || this.array(item))) this.failMixed(fn, access, this.typeText(type));
	}
	receiverType(access) {
		const { checker } = this.compiler, type = checker.getNonNullableType(checker.getTypeAtLocation(access.expression));
		return checker.getNonNullableType(checker.getBaseConstraintOfType(type) ?? type);
	}
	typeText(type) { return this.compiler.checker.typeToString(type).replace(/\bnumber\b/g, 'f64'); }
	failMixed(fn, access, text, name = access.name?.text ?? 'An index') {
		fn.fail(access, `${name} is a built-in operation for some types of this value (${text}). Narrow the value first, for example with typeof, Array.isArray or instanceof`);
	}
	// The type whose own operations read the members of this value.
	builtinKind(type) {
		const { collectionLanguage: collections, bufferLanguage: buffers, checker } = this.compiler;
		return this.string(type) ? 'string' : this.array(type) ? 'array' :
			type.flags & ts.TypeFlags.BooleanLike ? 'boolean' : checker.isTypeAssignableTo(type, checker.getNumberType()) ? 'number' :
			collections?.kind(type) ?? (buffers?.isType(type) ? 'buffer' + buffers.kind(type) : undefined);
	}
	// The length of a string or list is an int that the operation creates. A
	// record can store its length with another type.
	mixesLength(node, name, kinds) {
		return name === 'length' && kinds.has(undefined) && !(node.flags & ts.NodeFlags.JavaScriptFile);
	}
	// A string and an array share their length and index reads. Every other
	// member of a built-in type is an operation of that one type.
	checkMember(fn, node) {
		const access = ts.isCallExpression(node) ? unwrapValue(node.expression) : node;
		const named = ts.isPropertyAccessExpression(access);
		if (!named && !ts.isElementAccessExpression(access)) return;
		const type = this.receiverType(access), { checker } = this.compiler;
		const kinds = new Set((type.isUnion() ? type.types : [type]).map(item => this.builtinKind(item)));
		const shared = [...kinds].every(kind => kind === undefined || kind === 'string' || kind === 'array');
		if (kinds.size > 1 && (!shared || named && this.mixesLength(access, access.name.text, kinds))) this.failMixed(fn, access, this.typeText(type));
		if (named || !checker.isTypeAssignableTo(checker.getTypeAtLocation(access.argumentExpression), checker.getStringType()) ||
			!(shared ? ts.isCallExpression(node) && [...kinds].some(Boolean) : kinds.size)) return;
		const key = checker.getTypeAtLocation(access.argumentExpression), name = key.isStringLiteral() ? key.value : 'name';
		fn.fail(access, `A member of a built-in type needs its name after a dot, for example value.${name}`);
	}
}
