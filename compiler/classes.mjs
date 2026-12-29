// SilicTS class and modern decorator lowering. Project license not selected.
import ts from 'typescript';
import { compiledNode } from './reachability.mjs';
import { OP } from './bytecode.mjs';
import { callOp, REP } from './opcodes.mjs';
import { inputOrder, inputValue, inputValues, namedClasses, plannedCode } from './class-layouts.mjs';
import { ConstructorRuns } from './constructor-runs.mjs';
import { VALUE, unwrapValue } from './library.mjs';
import { emitReceiverChoice, dispatchChoice, dispatchBranches } from './class-choices.mjs';
import { prepareReceiverTables } from './receiver-tables.mjs';
import { classTest } from './class-tags.mjs';
import { emitReceiver } from './scalar-dispatch.mjs';
import { selectorArms } from './field-dispatch.mjs';
import { machineRecordSites } from './typed-heap.mjs';
import { machineFieldKind, reserveLayout } from './records.mjs';
import { noteLayout, refusedRecord, runConstructor } from './crowded-records.mjs';
import { helperKey } from './module-owners.mjs';
import { callKey, CALL_SLOTS, isSingle } from './direct-calls.mjs';
import { classCalls } from './class-calls.mjs';
import { ClassFamilies } from './class-families.mjs';
import { objectCalls } from './object-calls.mjs';
import { markInstance } from './present-values.mjs';
import { brandedSlot, memberKey, privateKeys } from './private-names.mjs';

const isStatic = node => ts.isClassStaticBlockDeclaration(node) || (node.modifiers?.some(item => item.kind === ts.SyntaxKind.StaticKeyword) ?? false);
const decorators = node => ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
const nameText = node => node && (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) ? node.text : undefined;
const isAutoAccessor = node => node.modifiers?.some(item => item.kind === ts.SyntaxKind.AccessorKeyword) ?? false;
const inside = (node, parent) => { for (let current = node; current; current = current.parent) if (current === parent) return true; return false; };
const omitted = member => ts.isConstructorDeclaration(member) || ts.isSemicolonClassElement(member) || ts.isClassStaticBlockDeclaration(member) ||
	(member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword || modifier.kind === ts.SyntaxKind.AbstractKeyword) ?? false);
const dataField = member => ts.isPropertyDeclaration(member) && !isAutoAccessor(member);
/** An expression that runs no code of the program and reads no variable. */
const isConstant = node => ts.isNumericLiteral(node) || ts.isStringLiteralLike(node) || node.kind === ts.SyntaxKind.NullKeyword ||
	node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || ts.isPrefixUnaryExpression(node) && isConstant(node.operand) ||
	ts.isArrayLiteralExpression(node) && node.elements.every(isConstant) ||
	ts.isObjectLiteralExpression(node) && node.properties.every(property => ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name) && isConstant(property.initializer));
/** A private name without a property of its own (private-names.mjs). */
const isBranded = name => ts.isPrivateIdentifier(name) && !memberKey(name);
const privateGroup = member => `${isStatic(member)}:${member.name.text}`;
// Whether a subtree reads a class's hidden values: the brand of a private name or super.
const usesHidden = (node, directSuper) => {
	let found = false;
	const visit = child => {
		if (found) return;
		if (isBranded(child) || child.kind === ts.SyntaxKind.SuperKeyword && !directSuper(child)) found = true;
		else ts.forEachChild(child, visit);
	};
	visit(node); return found;
};

// Only omit an unobservable receiver. Scan the entire subtree, including
// defaults and nested arrows, and keep explicit receiver contracts.
function usesReceiver(node) {
	return node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword ||
		isBranded(node) || ts.forEachChild(node, usesReceiver);
}

const isSingleSymbol = symbol => isSingle(symbol?.valueDeclaration);

export class ClassLanguage {
	constructor(compiler) { this.compiler = compiler; this.records = new Map(); this.sequence = 0; }
	get lib() { return this.compiler.libraryLanguage; }
	temporaries(fn, emit) {
		const first = fn.registers;
		emit();
		fn.classRegisterHighWater = Math.max(fn.classRegisterHighWater ?? 0, fn.registers);
		fn.registers = first;
	}
	finish(fn, addReturn = true) {
		fn.finish(addReturn);
		fn.registers = Math.max(fn.registers, fn.classRegisterHighWater ?? 0);
	}
	op(fn, operation, values, node) { return this.lib.op(fn, operation, values, node); }
	get(fn, object, key, node) { return this.lib.get(fn, object, typeof key === 'string' ? fn.loadConstant(key, node) : key, node); }
	set(fn, object, key, value, node) { return this.lib.set(fn, object, typeof key === 'string' ? fn.loadConstant(key, node) : key, value, node); }
	undef(fn, node) { return this.lib.undefined(fn, node); }
	define(fn, object, key, value, node, enumerable = true) {
		return this.op(fn, VALUE.DEFINE, [object, typeof key === 'string' ? fn.loadConstant(key, node) : key, value,
			fn.loadConstant(true, node), fn.loadConstant(enumerable, node), fn.loadConstant(true, node)], node);
	}
	prepare() {
		privateKeys(this.compiler, this.lib.machineLists?.flow);
		// Class bodies form lexical environments even before they are linked.
		for (const source of this.compiler.graph.files) {
			const visit = node => {
				node = compiledNode(this.compiler, node);
				if (!node) return;
				if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
					this.record(node);
					const capture = child => {
						child = compiledNode(this.compiler, child);
						if (!child) return;
						if (ts.isExpressionWithTypeArguments(child)) return capture(child.expression);
						if (ts.isTypeNode(child) || ts.isInterfaceDeclaration(child) || ts.isTypeAliasDeclaration(child) ||
							ts.isHeritageClause(child) && child.token === ts.SyntaxKind.ImplementsKeyword) return;
						if (ts.isIdentifier(child)) {
							const symbol = this.compiler.resolveSymbol(child), declaration = symbol?.valueDeclaration;
							// A field initializer runs in the constructor. The class that
							// it names can follow this one in the source.
							if (declaration && !inside(declaration, node) && (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration) || ts.isBindingElement(declaration) ||
								ts.isClassDeclaration(declaration) && declaration.pos > node.pos && declaration.getSourceFile() === source &&
								!ts.findAncestor(child, parent => ts.isFunctionLike(parent) || ts.isClassLike(parent))?.body))
								this.compiler.asyncLanguage.captured.add(symbol);
						}
						ts.forEachChild(child, capture);
					};
					// The definition is a function too. It reads the base class, the
					// decorators and the computed names.
					ts.forEachChild(node, capture);
				}
				ts.forEachChild(node, visit);
			};
			visit(source);
		}
		if (this.compiler.machine) {
			this.families = new ClassFamilies(this.compiler, this.records);
			this.compiler.machineFields = machineRecordSites(this.compiler, this);
			// A planned construction in a function names these there too.
			for (const node of this.compiler.machineFields.inputs.keys())
				if (!ts.isSourceFile(this.compiler.asyncLanguage.owner(node)))
					for (const code of plannedCode(this.compiler, node))
						for (const symbol of namedClasses(this.compiler, code)) this.compiler.asyncLanguage.captured.add(symbol);
			for (const decl of this.compiler.machineFields.erased)
				this.compiler.asyncLanguage.captured.delete(this.compiler.resolveSymbol(decl.name));
			this.directSites = this.compiler.machineFields.methodSites;
			this.directOwners = new Set([...this.directSites.values()].map(slot => (slot.method ?? slot.get ?? slot.set).parent));
			for (const wrapper of this.compiler.receiverWrappers?.values() ?? []) this.directOwners.add(wrapper.parent);
			this.selectors = new Map();
			this.receiverStores = new Map();
			prepareReceiverTables(this.compiler);
			const registerSources = tags => {
				// The caller can evaluate a local alias before the callee is
				// compiled. Preserve its actual branch until argument binding.
				for (const source of tags.values()) {
					if (typeof source !== 'object' || source.relay) continue;
					const list = this.selectors.get(source.selector) ?? [];
					if (!list.some(plan => plan.required === source)) list.push({ required: source });
					this.selectors.set(source.selector, list);
				}
			};
			for (const [selector, tags] of this.compiler.receiverRelays) {
				if (ts.isParameter(selector)) registerSources(tags);
				else for (const [node, tag] of tags) this.receiverStores.set(node, { selector, tag });
			}
			const register = choice => {
				if (choice.disabled) return;
				if (choice.thresholds) {
					for (const slot of choice.arms) this.directOwners.add((slot.method ?? slot.get ?? slot.set).parent);
					return;
				}
				const plans = this.selectors.get(choice.selector) ?? [];
				plans.push(choice);
				this.selectors.set(choice.selector, plans);
				if (choice.stores) for (const [node, tag] of choice.stores)
					this.receiverStores.set(node, { selector: choice.selector, tag });
				if (choice.tag) registerSources(choice.tag);
				if (typeof choice.key === 'function') return;
				for (const slot of choice.arms)
					this.directOwners.add((slot.method ?? slot.get ?? slot.set).parent);
			};
			for (const choice of this.compiler.methodChoices?.values() ?? []) register(choice);
			for (const { choice } of this.compiler.classGuards?.values() ?? []) if (choice) register(choice);
			for (const { method, choice } of this.compiler.methodForwarders?.values() ?? []) {
				if (choice) register(choice);
				else this.directOwners.add(method.parent);
			}
			this.directTargets = new Map();
			this.objectSites = objectCalls(this.compiler, this.records, this.families);
			// The code before the ?. of these tests the receiver.
			for (const [node, slot] of this.compiler.chainedMembers ?? []) if (!this.objectSites.has(node)) this.objectSites.set(node, slot);
			const isDirect = node => this.directSites.has(node) || this.objectSites.has(node) || this.compiler.methodChoices?.has(node) || this.compiler.receiverWrappers?.has(node);
			for (const [node, slot] of classCalls(this.compiler, this.records, this.families, this.compiler.sourceFacts.narrowing, isDirect)) this.objectSites.set(node, slot);
			for (const { method, get, set } of this.objectSites.values()) {
				const owner = (method ?? get ?? set)?.parent;
				if (owner && ts.isClassLike(owner)) this.directOwners.add(owner);
			}
		}
	}
	/** The member that this access always reaches. */
	directSlot(node) { return this.directSites?.get(node) ?? this.objectSites?.get(node) ?? brandedSlot(this.compiler.checker, node); }
	record(node) {
		if (this.records.has(node)) return this.records.get(node);
		for (const member of node.members) if (ts.isIndexSignatureDeclaration(member))
			this.compiler.fail(member, 'Class index signatures are unsupported; use an explicitly typed dictionary for indexed storage');
		const record = { node, id: this.sequence++, name: node.name?.text ?? 'AnonymousClass', token: Symbol('class environment'),
			members: [...node.members].filter(member => !this.compiler.unusedClassMembers?.has(member)) };
		record.constructor = record.members.find(ts.isConstructorDeclaration);
		record.base = node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
		// Without decorators every initializer queue is provably empty, so the
		// class is defined directly (plainDefinition) instead of through the
		// decorator-capable environment object.
		record.plain = !decorators(node).length && !record.members.some(member => decorators(member).length);
		if (record.plain) this.layout(record);
		this.records.set(node, record); return record;
	}
	// An implicit derived constructor that only forwards (receiver, args)
	// can use the actual base initializer. The class and prototype stay
	// distinct. Resolve the base once at definition, as for ordinary extends.
	canShareInitializer(record) {
		if (!this.compiler.prune ||
			!record.base || !ts.isIdentifier(record.base) || record.constructor ||
			!record.members.every(m => ts.isSemicolonClassElement(m) ||
				ts.isMethodDeclaration(m) && ts.isIdentifier(m.name))) return false;
		const base = this.compiler.resolveSymbol(record.base)?.valueDeclaration;
		const { instantiated } = this.compiler.typeFlow;
		return base && ts.isClassDeclaration(base) && !decorators(base).length &&
			instantiated.has(base) && instantiated.has(record.node);
	}
	/**
	 * Slots of a plain class's hidden array, in the order plainDefinition pushes
	 * them: the base class, private brands and auto-accessor storage, then private
	 * method/accessor values and computed field keys in member order. A class
	 * with no slots has no hidden array and its members capture nothing for it.
	 */
	layout(record) {
		const slots = new Map(), add = name => slots.set(name, slots.size);
		record.privateGroups = new Map();
		record.inheritsInitializer = this.canShareInitializer(record);
		if (record.base && (!record.inheritsInitializer ||
			record.members.some(member => usesHidden(member, () => false)))) add('base');
		for (const [index, member] of record.members.entries()) {
			member.silictsPrivateFirst = undefined;
			if (!member.name || (!isBranded(member.name) && !isAutoAccessor(member))) continue;
			const group = ts.isPrivateIdentifier(member.name) ? privateGroup(member) : `auto:${index}`;
			const first = record.privateGroups.get(group) ?? index; record.privateGroups.set(group, first); member.silictsPrivateFirst = first;
			if (first === index) add(`brand${index}`);
			if (ts.isPrivateIdentifier(member.name) && isAutoAccessor(member)) add(`backing${index}`);
		}
		for (const [index, member] of record.members.entries()) {
			if (omitted(member)) continue;
			if (ts.isPrivateIdentifier(member.name) && !dataField(member) && member.silictsPrivateFirst === index) add(`privateValue${index}`);
			if (dataField(member) && ts.isComputedPropertyName(member.name)) add(`key${index}`);
		}
		record.slots = slots;
		record.table = slots.size > 0;
	}
	/** Whether a callable in a class body captures the class environment. */
	needsEnvironment(record, node, captured) {
		// A direct super call uses the current receiver and a known function
		// ID. Keep the hidden table for any other use, including spread calls
		// and a base method whose captured variables are not at hand.
		const isPassed = keyword => target => !target?.captureSymbols?.length ||
			!!captured && ts.findAncestor(keyword, ts.isFunctionLike) === node && target.captureSymbols.every(symbol => captured.has(symbol));
		return !record.plain || (record.table && usesHidden(node, keyword => {
			const call = keyword.parent.parent, accessor = this.directAccessor(keyword.parent);
			if (accessor) return [accessor.getter, accessor.setter].every(isPassed(keyword));
			const direct = ts.isCallExpression(call) && call.expression === keyword.parent && this.directMethod(call);
			return !!direct && isPassed(keyword)(direct.target);
		}));
	}
	/** Whether a call can run this member without its object. */
	isCallable(member) {
		if (member.asteriskToken) return false;
		if (ts.isArrowFunction(member) || ts.isFunctionExpression(member)) return !this.compiler.numericAdapters?.nodes.has(member);
		const owner = member.parent, isOnly = ts.isClassLike(owner) ? this.record(owner).plain : ts.isObjectLiteralExpression(owner) && isSingle(owner);
		return isOnly && !member.parameters.some(parameter => parameter.name.text === 'this');
	}
	/**
	 * The captured variables of a direct target as the leading arguments of
	 * its call, or undefined if this function cannot name one of them.
	 */
	capturePrefix(fn, target, member, node) {
		const prefix = [], { parent } = member;
		for (const symbol of target.captureSymbols) {
			// A public method of another definition of this class has a table of its own.
			if (symbol === this.records.get(parent)?.token && !ts.isPrivateIdentifier(member.name) && !isSingle(parent)) return;
			const local = fn.localSymbol(this.compiler.captures.rename(symbol, member, node));
			if (!local?.cell) return;
			prefix.push(local.register);
		}
		if (prefix.length) (fn.directHelpers ??= new Set()).add(helperKey(member));
		return prefix;
	}
	// The name of a class inside its own body has a variable of its own. It has
	// its value before the outer one, while the static members still start.
	isSettled(node, symbols) {
		// Only the members of the same class can name its hidden table.
		symbols = symbols.filter(symbol => symbol !== this.records.get(node)?.token);
		if (!symbols.every(symbol => isSingle((this.outerNames?.get(symbol) ?? symbol)?.valueDeclaration))) return false;
		return !node || !symbols.some(symbol => symbol?.valueDeclaration === node) || this.isReady(node);
	}
	/** Whether nothing can call the members of this class while it starts. */
	isReady(node) {
		return !node.members.some(member => ts.isClassStaticBlockDeclaration(member) ||
			isStatic(member) && ts.isPropertyDeclaration(member) && member.initializer && !isConstant(member.initializer));
	}
	/** Reads one hidden slot of a plain class. */
	hidden(fn, record, name, node, environment = this.environment(fn, record, node)) {
		const slot = record.slots.get(name);
		if (slot === undefined) fn.fail(node, `Class ${record.name} has no hidden ${name}`);
		return this.windowOp(fn, VALUE.GET, [environment, { constant: slot }], node);
	}
	/**
	 * A value operation whose operands are written straight into its argument
	 * window: constants load into their slot instead of a temporary that is then
	 * moved. Returns the result register.
	 */
	windowOp(fn, operation, operands, node) {
		this.lib.use(fn, node, operation < 32);
		const window = this.window(fn, operands, node), result = fn.register(node);
		fn.emit(OP.VALUE_OP, result, operation, window.range);
		return result;
	}
	/** The prototype of a class for a new instance. It is a data property, so a read without a reader can go. */
	prototypeOf(fn, constructor, node) {
		const prototype = this.windowOp(fn, VALUE.GET, [constructor, { constant: 'prototype' }], node);
		(this.compiler.prototypeReads ??= new WeakSet()).add(fn.instructions.at(-1));
		return prototype;
	}
	/** A one-operand value operation reading its operand in place: a single register is a complete window. */
	direct(fn, operation, register, node) {
		this.lib.use(fn, node, operation < 32);
		const result = fn.register(node); fn.emit(OP.VALUE_OP, result, operation, (1 << 16) | register);
		return result;
	}
	/** Allocates a contiguous operand window; an undefined operand leaves its slot for the caller to fill. */
	window(fn, operands, node) {
		const base = fn.registers, registers = operands.map(() => fn.register(node));
		operands.forEach((operand, index) => { if (operand !== undefined) this.fill(fn, registers[index], operand, node); });
		return { registers, range: (operands.length << 16) | base };
	}
	/** Writes a register value, or a `{ constant }`, into one window slot. */
	fill(fn, register, operand, node) {
		if (operand !== null && typeof operand === 'object') fn.emit(OP.CONST, register, this.compiler.constant(operand.constant, node));
		else fn.emit(OP.MOVE, register, operand);
	}
	plainDefine(fn, target, key, value, node, enumerable = true) {
		return this.windowOp(fn, VALUE.DEFINE, [target, typeof key === 'string' ? { constant: key } : key, value, { constant: true }, { constant: enumerable }, { constant: true }], node);
	}
	/**
	 * One DEFINE window [receiver, key, value, true, true, true] shared by a
	 * plain class's public fields (and instance parameter properties): the
	 * receiver and attribute slots load once, each field writes key and value.
	 */
	defineWindow(fn, record, staticFields, properties, receiver = fn.thisRegister) {
		const needed = record.members.some(member => isStatic(member) === staticFields && dataField(member) && !omitted(member) && !isBranded(member.name)) ||
			(properties && this.parameterPropertyList(record).length > 0);
		return needed ? this.window(fn, [receiver, undefined, undefined, { constant: true }, { constant: true }, { constant: true }], record.node) : undefined;
	}
	defineInto(fn, window, key, value, node) {
		this.fill(fn, window.registers[1], typeof key === 'string' ? { constant: key } : key, node);
		// Defines of one window run in straight-line order and only they write
		// its slots, so an undefined value slot stays undefined for the next field.
		if (value !== undefined || !window.undefinedValue) this.fill(fn, window.registers[2], value ?? { constant: undefined }, node);
		window.undefinedValue = value === undefined;
		this.lib.use(fn, node);
		fn.emit(OP.VALUE_OP, fn.register(node), VALUE.DEFINE, window.range);
	}
	privateInfo(name) {
		const declaration = this.compiler.checker.getSymbolAtLocation(name)?.declarations?.find(item => item.name && ts.isPrivateIdentifier(item.name));
		if (!declaration || (!ts.isClassDeclaration(declaration.parent) && !ts.isClassExpression(declaration.parent))) return;
		const record = this.record(declaration.parent), index = record.members.indexOf(declaration);
		return { record, index, member: declaration };
	}
	environment(fn, record, node) {
		if (fn.classContext === record && fn.classEnvironment !== undefined) return fn.classEnvironment;
		const local = fn.localSymbol(record.token);
		if (!local) fn.fail(node, 'Private member lexical environment is unavailable');
		const value = fn.register(node); fn.emit(OP.CELL_GET, value, local.register); return value;
	}
	brand(fn, info, node) {
		if (info.record.plain) return this.hidden(fn, info.record, `brand${info.record.privateGroups.get(privateGroup(info.member))}`, node);
		return this.get(fn, this.environment(fn, info.record, node), `brand${info.index}`, node);
	}
	/** A class environment entry: a hidden slot of a plain class, or a property of the decorator-capable environment. */
	entry(fn, record, name, node) { return record.plain ? this.hidden(fn, record, name, node) : this.get(fn, fn.classEnvironment, name, node); }
	privateGet(fn, object, brand, member, node) {
		const value = this.op(fn, 31, [object, brand], node);
		if (!ts.isGetAccessorDeclaration(member) && !ts.isSetAccessorDeclaration(member) && !isAutoAccessor(member)) return value;
		const getter = this.get(fn, value, 'get', node), absent = fn.register(node), result = this.undef(fn, node);
		fn.emit(OP.EQ, absent, getter, this.undef(fn, node)); const call = fn.emit(OP.JUMP_FALSE, absent), done = fn.emit(OP.JUMP); fn.patch(call);
		fn.emit(OP.MOVE, result, this.invoke(fn, getter, object, [], node)); fn.patch(done); return result;
	}
	privateSet(fn, object, brand, member, value, node) {
		if (ts.isMethodDeclaration(member)) fn.fail(node, 'Private methods cannot be assigned');
		if (!ts.isGetAccessorDeclaration(member) && !ts.isSetAccessorDeclaration(member) && !isAutoAccessor(member)) return this.op(fn, 45, [object, brand, value], node);
		const descriptor = this.op(fn, 31, [object, brand], node), setter = this.get(fn, descriptor, 'set', node);
		this.invoke(fn, setter, object, [value], node); return value;
	}
	type(type) {
		return this.decoratorType(type) || (type.getSymbol()?.declarations?.some(node => ts.isClassDeclaration(node) || ts.isClassExpression(node)) ?? false);
	}
	decoratorType(type) {
		return type.getSymbol()?.declarations?.some(node => {
			if (!this.compiler.builtins.isStandardSource(node.getSourceFile())) return false;
			while (node.parent && !ts.isSourceFile(node.parent)) node = node.parent;
			return ts.isInterfaceDeclaration(node) && /^Class.*Decorator/.test(node.name.text);
		}) ?? false;
	}
	// TypeScript uses one symbol for a declaration's outer binding and
	// the name available inside its class body. A helper defined outside
	// the class must still read the outer cell during static initialization.
	outerName(node) {
		const record = this.record(node);
		if (!record.outerName) (this.outerNames ??= new Map()).set(record.outerName = Symbol('outer class name'), this.compiler.resolveSymbol(node.name));
		return record.outerName;
	}
	// The constructor closure is made before its class value. Its own cell of
	// the class name gets the value before the static fields run.
	captures(fn, node, record, instance = false) {
		const { compiler } = this, symbol = instance && node.name && compiler.resolveSymbol(node.name);
		if (symbol && !fn.localSymbol(symbol)) {
			const register = fn.register(node);
			fn.emit(OP.CELL, register, 65535);
			fn.scopes.at(-1).set(symbol, { register, cell: true, mutable: false });
		}
		const captures = new Map();
		if (record) {
			const local = fn.localSymbol(record.token);
			if (!local) fn.fail(node, 'Class environment is unavailable in this scope');
			captures.set(record.token, local);
		}
		const from = instance ? node : node.parent;
		for (const [key, local] of compiler.captures.of(node, fn, from, instance)) {
			// A register of the startup function has no meaning in another frame.
			if (fn.localSymbol(compiler.captures.rename(key, node, from)) !== local) {
				compiler.captures.release(node, key, undefined, instance);
				fn.fail(node, 'A class or object member must reference a lexical variable in the enclosing scope');
			}
			captures.set(key, local);
		}
		for (const [key, local] of captures) {
			if (local.cell) continue;
			if (local.mutable) fn.fail(node, 'A class or object member must reference a lexical variable in the enclosing scope');
			// This closure has a copy. Another path through the function does not
			// run this code, so the register of the constant stays as it is.
			const register = fn.register(node);
			fn.emit(OP.CELL, register, local.register);
			captures.set(key, { ...local, register, cell: true });
		}
		return captures;
	}
	callable(owner, node, record, parameters, receivesThis, compile, label = 'member', prepareDefinition = false) {
		// A plain class's members capture its hidden values only when they use
		// a private name or super; decorated classes always capture their environment.
		let environment = !!record && this.needsEnvironment(record, node);
		const compiler = this.compiler;
		let captured;
		if (environment && record.plain) {
			// A super call that passes the variables of its method needs no table.
			captured = this.captures(owner, node);
			environment = this.needsEnvironment(record, node, captured);
		}
		if (environment || !captured) captured = this.captures(owner, node, environment ? record : undefined);
		const fn = compiler.makeFunction(`${record?.name ?? 'Object'}_${label}_${compiler.functions.length}`);
		if (receivesThis && record?.plain && ts.isMethodDeclaration(node) &&
			!environment && !node.asteriskToken && !node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) &&
			parameters.length < 32 && parameters.every(p => !p.dotDotDotToken && p.name.text !== 'this') && !usesReceiver(node)) {
			// No receiver slot means an otherwise pure numeric method can use
			// the same guarded AOT scalar kernel as a standalone function.
			receivesThis = false;
			if (!parameters.length && node.body?.statements.length === 1) {
				const [only] = node.body.statements;
				if (ts.isReturnStatement(only) && only.expression && ts.isNumericLiteral(only.expression))
					fn.constantResult = compiler.machine.stateLiteral(only.expression);
			}
		}
		fn.captureCount = captured.size; fn.captureSymbols = [...captured.keys()]; fn.receivesThis = receivesThis;
		fn.async = node.modifiers?.some(item => item.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
		fn.generator = !!node.asteriskToken;
		if (fn.generator) { if (fn.async) owner.fail(node, 'Async generators are not supported yet'); }
		const ordinary = parameters.filter(parameter => parameter.name?.text !== 'this');
		const arity = captured.size + Number(receivesThis) + ordinary.length;
		if (arity > CALL_SLOTS) {
			compiler.captures.release(node);
			owner.fail(node, 'Class callable exceeds 32 parameters and captures');
		}
		compiler.callables.push({ fn: fn.id, arity });
		if (ordinary.at(-1)?.dotDotDotToken) fn.restIndex = arity - 1;
		if (this.directTargets && (ts.isMethodDeclaration(node) || ts.isAccessor(node)) && this.isCallable(node) && !compiler.closedHelpers?.has(helperKey(node)) &&
			this.isSettled(record?.node, fn.captureSymbols)) this.directTargets.set(node, fn);
		const lower = child => {
			for (const [symbol, local] of captured) child.scopes[0].set(symbol, { register: child.register(node), cell: true, mutable: local.mutable });
			if (receivesThis) child.thisRegister = child.register(node);
			if (receivesThis && record && !isStatic(node)) markInstance(compiler, child, record.node);
			const values = ordinary.map(parameter => child.register(parameter));
			if (ts.isMethodDeclaration(node) || ts.isSetAccessorDeclaration(node))
				compiler.machine?.parameterChecks(child, ordinary.map((parameter, i) => ({ parameter, register: values[i] })));
			const bound = compiler.machine?.bindInputs(child, node);
			if (record) {
				child.classContext = record;
				child.classStatic = isStatic(node);
				if (environment) {
					child.classEnvironment = child.register(node);
					child.emit(OP.CELL_GET, child.classEnvironment, child.localSymbol(record.token).register);
				}
			}
			for (let index = 0; index < ordinary.length; index++) {
				const parameter = ordinary[index];
				if (bound?.has(parameter)) continue;
				let value = values[index];
				if (parameter.initializer) value = this.lib.defaultValue(child, value, parameter.initializer, parameter);
				this.lib.bindPattern(child, parameter.name, value, false, parameter);
			}
			if (child.generator) child.emit(OP.GENERATOR_START);
			compile(child, values);
			this.finish(child);
		};
		if (prepareDefinition) lower(fn);
		else compiler.callableQueue.push({ fn, declaration: node, compile: lower });
		owner.calls.add(fn.id); owner.callSites.push({ function: fn.id, node });
		return owner.callValues(OP.CLOSURE, fn.id, [...captured.values()].map(local => local.register), node);
	}
	manual(owner, node, values, arity, receivesThis, compile, label) {
		const fn = this.compiler.makeFunction(`__class_${label}_${this.compiler.functions.length}`);
		fn.captureCount = values.length; fn.receivesThis = receivesThis;
		this.compiler.callables.push({ fn: fn.id, arity: values.length + arity + Number(receivesThis) });
		const cells = values.map(value => { const cell = owner.register(node); owner.emit(OP.CELL, cell, value); return cell; });
		this.compiler.callableQueue.push({ declaration: node, fn, compile: child => {
			const captureSlots = cells.map(() => child.register(node));
			if (receivesThis) child.thisRegister = child.register(node);
			const args = Array.from({ length: arity }, () => child.register(node));
			const captured = captureSlots.map(cell => { const value = child.register(node); child.emit(OP.CELL_GET, value, cell); return value; });
			compile(child, captured, args); this.finish(child);
		} });
		owner.calls.add(fn.id);
		return owner.callValues(OP.CLOSURE, fn.id, cells, node);
	}
	argsArray(fn, args, node) {
		// Arguments are evaluated in order into fresh registers, so one ARRAY
		// operation holds exactly the values that per-argument pushes would.
		if (args.length <= 32 && !args.some(ts.isSpreadElement)) return this.op(fn, VALUE.ARRAY, args.map(argument => fn.expression(argument)), node);
		const array = this.op(fn, VALUE.ARRAY, [], node);
		for (const argument of args) {
			if (ts.isSpreadElement(argument)) this.lib.copyArray(fn, array, argument);
			else this.op(fn, VALUE.PUSH, [array, fn.expression(argument)], argument);
		}
		return array;
	}
	invoke(fn, callable, receiver, args, node) { return fn.callValues(OP.INVOKE_METHOD, callable, [receiver, ...args], node); }
	runInitializers(fn, queue, receiver, node, value) {
		const index = fn.loadConstant(0, node), one = fn.loadConstant(1, node);
		// The queue is an internal array. Re-read its length each iteration,
		// since invoking an initializer can run arbitrary application code.
		const start = fn.instructions.length, length = this.get(fn, queue, 'length', node);
		fn.recordScalarRead(length, REP.NUMBER);
		const condition = fn.register(node);
		fn.emit(OP.LT, condition, index, length); const end = fn.emit(OP.JUMP_FALSE, condition);
		const callback = this.get(fn, queue, index, node);
		const result = this.invoke(fn, callback, receiver, value === undefined ? [] : [value], node);
		if (value !== undefined) fn.emit(OP.MOVE, value, result);
		fn.emit(OP.ADD, index, index, one); fn.emit(OP.JUMP, 0, 0, start); fn.patch(end);
		return value;
	}
	throwError(fn, message, node) {
		const error = fn.register(node); fn.emit(OP.NEW_ERROR, error, fn.loadConstant(message, node)); fn.emit(OP.THROW, error);
	}
	context(fn, record, member, key, queue, node, suppliedBrand) {
		const context = this.op(fn, VALUE.OBJECT, [fn.loadConstant(null, node)], node);
		const kind = !member ? 'class' : isAutoAccessor(member) ? 'accessor' : ts.isMethodDeclaration(member) ? 'method' : ts.isGetAccessorDeclaration(member) ? 'getter' : ts.isSetAccessorDeclaration(member) ? 'setter' : 'field';
		this.set(fn, context, 'kind', fn.loadConstant(kind, node), node);
		this.set(fn, context, 'name', key, node);
		if (member) {
			this.set(fn, context, 'static', fn.loadConstant(isStatic(member), node), node);
			this.set(fn, context, 'private', fn.loadConstant(ts.isPrivateIdentifier(member.name), node), node);
		}
		const access = this.op(fn, VALUE.OBJECT, [fn.loadConstant(null, node)], node);
		if (member) {
			const privateMember = ts.isPrivateIdentifier(member.name), privateBrand = privateMember ? suppliedBrand : undefined;
			const accessKey = privateBrand ?? key;
			const has = this.manual(fn, node, [accessKey], 1, false, (child, [property], [object]) => child.returnValue(this.op(child, privateMember ? 46 : VALUE.HAS, [object, property], node)), 'access_has');
			this.set(fn, access, 'has', has, node);
			if (kind !== 'setter') this.set(fn, access, 'get', this.manual(fn, node, [accessKey], 1, false,
				(child, [property], [object]) => child.returnValue(privateMember ? this.privateGet(child, object, property, member, node) : this.get(child, object, property, node)), 'access_get'), node);
			if (kind === 'field' || kind === 'setter' || kind === 'accessor') this.set(fn, access, 'set', this.manual(fn, node, [accessKey], 2, false,
				(child, [property], [object, value]) => { if (privateMember) this.privateSet(child, object, property, member, value, node); else this.set(child, object, property, value, node); child.returnValue(this.undef(child, node)); }, 'access_set'), node);
			this.set(fn, context, 'access', access, node);
		}
		const active = this.op(fn, VALUE.OBJECT, [fn.loadConstant(null, node)], node);
		this.set(fn, active, 'open', fn.loadConstant(true, node), node);
		const add = this.manual(fn, node, [queue, active], 1, false, (child, [initializers, state], [callback]) => {
			// Only the decorator machinery can write this private Boolean.
			const open = this.get(child, state, 'open', node);
			child.recordScalarRead(open, REP.BOOL);
			const closed = child.emit(OP.JUMP_FALSE, open);
			const callable = this.op(child, VALUE.TYPEOF, [callback], node), valid = child.register(node);
			child.emit(OP.EQ, valid, callable, child.loadConstant('function', node)); const invalid = child.emit(OP.JUMP_FALSE, valid);
			this.op(child, VALUE.PUSH, [initializers, callback], node); child.returnValue(this.undef(child, node));
			child.patch(closed); child.patch(invalid); this.throwError(child, 'Decorator initializer must be a function added during decoration', node);
		}, 'add_initializer');
		this.set(fn, context, 'addInitializer', add, node);
		this.set(fn, context, 'metadata', this.undef(fn, node), node);
		return { context, active };
	}
	decorate(fn, record, member, key, value, decoratorValues, extras, fieldInitializers, node) {
		let current = value;
		for (const decorator of [...decoratorValues].reverse()) {
			const brand = member && ts.isPrivateIdentifier(member.name) ? this.get(fn, fn.localSymbol(record.token) ? this.environment(fn, record, node) : fn.classEnvironment, `brand${record.members.indexOf(member)}`, node) : this.undef(fn, node);
			const helper = this.manual(fn, node, [current, key, extras, fieldInitializers ?? this.undef(fn, node), decorator, brand], 0, false,
				(child, [original, memberKey, extraQueue, fieldQueue, operation, privateBrand]) => {
					const { context, active } = this.context(child, record, member, memberKey, extraQueue, node, privateBrand);
					const returned = child.callValues(OP.INVOKE, operation, [original, context], node);
					this.set(child, active, 'open', child.loadConstant(false, node), node);
					const absent = child.register(node); child.emit(OP.EQ, absent, returned, this.undef(child, node));
					const replace = child.emit(OP.JUMP_FALSE, absent); child.returnValue(original); child.patch(replace);
					const valid = !member ? this.op(child, 28, [returned], node) : isAutoAccessor(member) ? this.op(child, 29, [returned], node) : (() => {
						const type = this.op(child, VALUE.TYPEOF, [returned], node), result = child.register(node);
						child.emit(OP.EQ, result, type, child.loadConstant('function', node)); return result;
					})();
					const invalid = child.emit(OP.JUMP_FALSE, valid);
					if (member && isAutoAccessor(member)) {
						// A decorator can retain its input descriptor in a wrapper closure.
						// Replacing accessors must not mutate that retained target.
						const updated = this.op(child, VALUE.OBJECT, [child.loadConstant(null, node)], node);
						for (const name of ['get', 'set']) this.set(child, updated, name, this.get(child, original, name, node), node);
						for (const name of ['get', 'set', 'init']) {
							const replacement = this.get(child, returned, name, node), absent = child.register(node);
							child.emit(OP.EQ, absent, replacement, this.undef(child, node)); const apply = child.emit(OP.JUMP_FALSE, absent), done = child.emit(OP.JUMP); child.patch(apply);
							const type = this.op(child, VALUE.TYPEOF, [replacement], node), callable = child.register(node); child.emit(OP.EQ, callable, type, child.loadConstant('function', node));
							const bad = child.emit(OP.JUMP_FALSE, callable);
							if (name === 'init') this.op(child, VALUE.UNSHIFT, [fieldQueue, replacement], node); else this.set(child, updated, name, replacement, node);
							const skip = child.emit(OP.JUMP); child.patch(bad); this.throwError(child, 'Accessor decorator replacement must be callable', node); child.patch(skip); child.patch(done);
						}
						child.returnValue(updated);
					} else if (fieldInitializers !== undefined) { this.op(child, VALUE.UNSHIFT, [fieldQueue, returned], node); child.returnValue(original); }
					else child.returnValue(returned);
					child.patch(invalid); this.throwError(child, 'Decorator returned an invalid replacement', node);
				}, 'decorate');
			current = fn.callValues(OP.INVOKE, helper, [], node);
		}
		return current;
	}
	declaration(owner, node) {
		if ((this.compiler.machineFields ?? this.compiler.typedHeap)?.erased.has(node)) return;
		// Each definition has its own bounded register frame. Multiple classes in
		// an entry do not accumulate all decorator temporaries in startup.
		this.lib.use(owner, node);
		// Register exact callable targets before subsequent startup expressions.
		// This emits only the definition body early. The class still executes
		// at its declaration, and all method bodies remain on the normal queue.
		const prepare = this.directOwners?.has(node) && !node.members.some(member =>
			ts.isClassStaticBlockDeclaration(member) || member.name && ts.isComputedPropertyName(member.name) ||
			isStatic(member) && ts.isPropertyDeclaration(member) && member.initializer && !isConstant(member.initializer));
		const definition = this.callable(owner, node, undefined, [], false,
			child => child.returnValue(this.definition(child, node)), 'definition', prepare);
		const value = owner.callValues(OP.INVOKE, definition, [], node);
		if (node.name) {
			const symbol = this.compiler.checker.getSymbolAtLocation(node.name), existing = owner.localSymbol(symbol);
			if (existing?.cell) owner.emit(OP.CELL_SET, existing.register, value);
			else { const register = owner.register(node); owner.emit(OP.CELL, register, value); owner.scopes.at(-1).set(symbol, { register, cell: true, mutable: true }); }
		}
		return value;
	}
	definition(fn, node) {
		const record = this.record(node); this.lib.use(fn, node);
		if (record.plain) return this.plainDefinition(fn, node, record);
		const classDecorators = decorators(node).map(item => fn.expression(item.expression));
		const base = record.base ? fn.expression(record.base) : fn.loadConstant(null, node);
		const parentPrototype = record.base ? this.get(fn, base, 'prototype', node) : fn.loadConstant(null, node);
		const prototype = this.op(fn, VALUE.OBJECT, [parentPrototype], node);
		const environment = this.op(fn, VALUE.OBJECT, [fn.loadConstant(null, node)], node), environmentCell = fn.register(node);
		fn.emit(OP.CELL, environmentCell, environment); fn.scopes.at(-1).set(record.token, { register: environmentCell, cell: true, mutable: false });
		this.set(fn, environment, 'base', base, node);
		for (const name of ['instanceExtras', 'staticExtras', 'classExtras']) this.set(fn, environment, name, this.op(fn, VALUE.ARRAY, [], node), node);
		const constructor = this.constructorCallable(fn, record);
		let classValue = this.op(fn, 26, [constructor, prototype, base], node);
		this.set(fn, environment, 'class', classValue, node);
		this.define(fn, prototype, 'constructor', classValue, node, false);
		this.define(fn, classValue, 'name', fn.loadConstant(record.name, node), node, false);
		if (node.name) {
			const symbol = this.compiler.checker.getSymbolAtLocation(node.name), local = fn.localSymbol(symbol);
			if (local?.cell) fn.emit(OP.CELL_SET, local.register, classValue);
			else { const register = fn.register(node); fn.emit(OP.CELL, register, classValue); fn.scopes.at(-1).set(symbol, { register, cell: true, mutable: true }); }
		}
		record.privateGroups = new Map();
		for (const [index, member] of record.members.entries()) if (member.name && (ts.isPrivateIdentifier(member.name) || isAutoAccessor(member))) {
			const group = ts.isPrivateIdentifier(member.name) ? `${isStatic(member)}:${member.name.text}` : `auto:${index}`;
			const first = record.privateGroups.get(group) ?? index; record.privateGroups.set(group, first); member.silictsPrivateFirst = first;
			this.temporaries(fn, () => {
				const brand = first === index ? this.op(fn, VALUE.OBJECT, [fn.loadConstant(null, member)], member) : this.get(fn, environment, `brand${first}`, member);
				this.set(fn, environment, `brand${index}`, brand, member);
				if (ts.isPrivateIdentifier(member.name) && isAutoAccessor(member)) this.set(fn, environment, `backing${index}`, this.op(fn, VALUE.OBJECT, [fn.loadConstant(null, member)], member), member);
			});
		}
		const members = [...record.members.entries()].filter(([, member]) =>
			!ts.isConstructorDeclaration(member) && !ts.isSemicolonClassElement(member) && !ts.isClassStaticBlockDeclaration(member) &&
			!member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword || modifier.kind === ts.SyntaxKind.AbstractKeyword));
		// Evaluate expressions and computed keys in source order before invoking
		// any decorators. Application order groups static/instance non-fields,
		// then static/instance fields, as TypeScript's modern decorator emit does.
		for (const [index, member] of members) this.temporaries(fn, () => {
			for (const [decoratorIndex, decorator] of decorators(member).entries())
				this.set(fn, environment, `decorator${index}_${decoratorIndex}`, fn.expression(decorator.expression), member);
			const key = ts.isPrivateIdentifier(member.name) ? fn.loadConstant(member.name.text, member) : this.lib.key(fn, member.name, member);
			this.set(fn, environment, `key${index}`, key, member);
		});
		const order = member => (ts.isPropertyDeclaration(member) && !isAutoAccessor(member) ? 2 : 0) + (isStatic(member) ? 0 : 1);
		members.sort(([, left], [, right]) => order(left) - order(right));
		for (const [index, member] of members) {
			if (ts.isConstructorDeclaration(member) || ts.isSemicolonClassElement(member) || ts.isClassStaticBlockDeclaration(member)) continue;
			if (member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword || modifier.kind === ts.SyntaxKind.AbstractKeyword)) continue;
			this.temporaries(fn, () => {
			const evaluatedDecorators = decorators(member).map((_, decoratorIndex) => this.get(fn, environment, `decorator${index}_${decoratorIndex}`, member));
			const key = this.get(fn, environment, `key${index}`, member), target = isStatic(member) ? classValue : prototype;
			if (ts.isPropertyDeclaration(member)) {
				const initializers = this.op(fn, VALUE.ARRAY, [], member), extras = this.op(fn, VALUE.ARRAY, [], member);
				this.set(fn, environment, `init${index}`, initializers, member); this.set(fn, environment, `extra${index}`, extras, member);
				if (isAutoAccessor(member)) {
					const brand = this.get(fn, environment, `${ts.isPrivateIdentifier(member.name) ? 'backing' : 'brand'}${index}`, member), descriptor = this.op(fn, VALUE.OBJECT, [fn.loadConstant(null, member)], member);
					this.set(fn, descriptor, 'get', this.manual(fn, member, [brand], 0, true, (child, [slot]) => child.returnValue(this.op(child, 31, [child.thisRegister, slot], member)), 'auto_get'), member);
					this.set(fn, descriptor, 'set', this.manual(fn, member, [brand], 1, true, (child, [slot], [value]) => { this.op(child, 45, [child.thisRegister, slot, value], member); child.returnValue(this.undef(child, member)); }, 'auto_set'), member);
					const decorated = this.decorate(fn, record, member, key, descriptor, evaluatedDecorators, extras, initializers, member);
					if (ts.isPrivateIdentifier(member.name)) this.set(fn, environment, `privateValue${index}`, decorated, member);
					else this.op(fn, VALUE.ACCESSOR, [target, key, this.get(fn, decorated, 'get', member), this.get(fn, decorated, 'set', member), fn.loadConstant(false, member), fn.loadConstant(true, member)], member);
				} else this.decorate(fn, record, member, key, this.undef(fn, member), evaluatedDecorators, extras, initializers, member);
				return;
			}
			if (!member.body) fn.fail(member, 'Class member requires an implementation');
			let callable = this.callable(fn, member, record, [...member.parameters], true, child => child.block(member.body), nameText(member.name) ?? 'computed');
			const extras = this.get(fn, environment, isStatic(member) ? 'staticExtras' : 'instanceExtras', member);
			callable = this.decorate(fn, record, member, key, callable, evaluatedDecorators, extras, undefined, member);
			if (ts.isPrivateIdentifier(member.name)) {
				if (ts.isMethodDeclaration(member)) this.set(fn, environment, `privateValue${index}`, callable, member);
				else {
					const first = member.silictsPrivateFirst;
					const descriptor = first === index ? this.op(fn, VALUE.OBJECT, [fn.loadConstant(null, member)], member) : this.get(fn, environment, `privateValue${first}`, member);
					this.set(fn, descriptor, ts.isGetAccessorDeclaration(member) ? 'get' : 'set', callable, member);
					this.set(fn, environment, `privateValue${first}`, descriptor, member);
				}
			} else if (ts.isMethodDeclaration(member)) this.define(fn, target, key, callable, member, false);
			else if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
				// Computed names can resolve to the same key. Preserve only the
				// complementary own accessor, never one inherited from a base class.
				const complementary = this.undef(fn, member);
				const missing = fn.emit(OP.JUMP_FALSE, this.op(fn, 48, [target, key], member));
				fn.emit(OP.MOVE, complementary, this.op(fn, ts.isGetAccessorDeclaration(member) ? VALUE.SETTER : VALUE.GETTER, [target, key], member));
				fn.patch(missing);
				const getter = ts.isGetAccessorDeclaration(member) ? callable : complementary;
				const setter = ts.isSetAccessorDeclaration(member) ? callable : complementary;
				this.op(fn, VALUE.ACCESSOR, [target, key, getter, setter, fn.loadConstant(false, member), fn.loadConstant(true, member)], member);
			} else fn.fail(member, 'Unsupported class member');
			});
		}
		classValue = this.decorate(fn, record, undefined, fn.loadConstant(record.name, node), classValue, classDecorators,
			this.get(fn, environment, 'classExtras', node), undefined, node);
		if (node.name) fn.emit(OP.CELL_SET, fn.local(node.name).register, classValue);
		const saved = { thisRegister: fn.thisRegister, classContext: fn.classContext, classEnvironment: fn.classEnvironment, classStatic: fn.classStatic };
		fn.thisRegister = classValue; fn.classContext = record; fn.classEnvironment = environment; fn.classStatic = true;
		this.privateMethods(fn, record, true);
		this.runInitializers(fn, this.get(fn, environment, 'staticExtras', node), classValue, node);
		this.fields(fn, record, true);
		Object.assign(fn, saved);
		this.runInitializers(fn, this.get(fn, environment, 'classExtras', node), classValue, node);
		return classValue;
	}
	/**
	 * An undecorated class: no environment object, initializer queues or
	 * runInitializers loops. Elements are defined in source order, the order of
	 * ClassDefinitionEvaluation (only computed keys can observe it), and field
	 * initializers run inline when the class or an instance initializes. Values
	 * created once per class evaluation (base, private brands and values,
	 * computed field keys) live in one hidden array, read by constant index.
	 */
	plainDefinition(fn, node, record) {
		const base = record.base ? fn.expression(record.base) : fn.loadConstant(null, node);
		const parentPrototype = record.base ? this.get(fn, base, 'prototype', node) : fn.loadConstant(null, node);
		const prototype = this.direct(fn, VALUE.OBJECT, parentPrototype, node);
		let table, pushed = 0;
		const hide = (name, value, at) => {
			if (record.slots.get(name) !== pushed++) fn.fail(at, `Class ${record.name} hidden slot ${name} is out of order`);
			this.windowOp(fn, VALUE.PUSH, [table, value], at);
		};
		const fresh = at => this.direct(fn, VALUE.OBJECT, fn.loadConstant(null, at), at);
		if (record.table) {
			table = this.op(fn, VALUE.ARRAY, [], node);
			const cell = fn.register(node); fn.emit(OP.CELL, cell, table);
			fn.scopes.at(-1).set(record.token, { register: cell, cell: true, mutable: false });
			if (record.slots.has('base')) hide('base', base, node);
		}
		const constructor = record.inheritsInitializer
			? this.direct(fn, 27, base, node)
			: this.constructorCallable(fn, record);
		const classValue = record.classTag === undefined ? this.op(fn, 26, [constructor, prototype, base], node)
			: this.windowOp(fn, 26, [constructor, prototype, base, { constant: record.classTag }], node);
		this.plainDefine(fn, prototype, 'constructor', classValue, node, false);
		this.plainDefine(fn, classValue, 'name', { constant: record.name }, node, false);
		if (node.name) {
			const symbol = this.compiler.checker.getSymbolAtLocation(node.name), local = fn.localSymbol(symbol);
			if (local?.cell) fn.emit(OP.CELL_SET, local.register, classValue);
			else { const register = fn.register(node); fn.emit(OP.CELL, register, classValue); fn.scopes.at(-1).set(symbol, { register, cell: true, mutable: true }); }
		}
		for (const [index, member] of record.members.entries()) {
			if (member.silictsPrivateFirst === undefined) continue;
			this.temporaries(fn, () => {
				if (member.silictsPrivateFirst === index) hide(`brand${index}`, fresh(member), member);
				if (ts.isPrivateIdentifier(member.name) && isAutoAccessor(member)) hide(`backing${index}`, fresh(member), member);
			});
		}
		for (const [index, member] of record.members.entries()) {
			if (omitted(member)) continue;
			this.temporaries(fn, () => {
				const isPrivate = isBranded(member.name), target = isStatic(member) ? classValue : prototype;
				if (dataField(member)) {
					if (ts.isComputedPropertyName(member.name)) hide(`key${index}`, this.lib.key(fn, member.name, member), member);
					return;
				}
				const key = isPrivate ? undefined : this.lib.key(fn, member.name, member);
				if (isAutoAccessor(member)) {
					const storage = this.hidden(fn, record, `${isPrivate ? 'backing' : 'brand'}${index}`, member, table);
					const getter = this.manual(fn, member, [storage], 0, true, (child, [slot]) => child.returnValue(this.op(child, 31, [child.thisRegister, slot], member)), 'auto_get');
					const setter = this.manual(fn, member, [storage], 1, true, (child, [slot], [value]) => { this.op(child, 45, [child.thisRegister, slot, value], member); child.returnValue(this.undef(child, member)); }, 'auto_set');
					if (!isPrivate) { this.op(fn, VALUE.ACCESSOR, [target, key, getter, setter, fn.loadConstant(false, member), fn.loadConstant(true, member)], member); return; }
					const descriptor = fresh(member);
					this.windowOp(fn, VALUE.SET, [descriptor, { constant: 'get' }, getter], member);
					this.windowOp(fn, VALUE.SET, [descriptor, { constant: 'set' }, setter], member);
					hide(`privateValue${index}`, descriptor, member);
					return;
				}
				if (!member.body) fn.fail(member, 'Class member requires an implementation');
				const callable = this.callable(fn, member, record, [...member.parameters], true, child => child.block(member.body), nameText(member.name) ?? 'computed');
				if (isPrivate) {
					if (ts.isMethodDeclaration(member)) { hide(`privateValue${index}`, callable, member); return; }
					// A private getter/setter pair shares one descriptor and brand.
					const first = member.silictsPrivateFirst;
					const descriptor = first === index ? fresh(member) : this.hidden(fn, record, `privateValue${first}`, member, table);
					this.windowOp(fn, VALUE.SET, [descriptor, { constant: ts.isGetAccessorDeclaration(member) ? 'get' : 'set' }, callable], member);
					if (first === index) hide(`privateValue${index}`, descriptor, member);
				} else if (ts.isMethodDeclaration(member)) this.plainDefine(fn, target, key, callable, member, false);
				else if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
					// Computed names can resolve to the same key. Preserve only the
					// complementary own accessor, never one inherited from a base class.
					const complementary = this.undef(fn, member);
					const missing = fn.emit(OP.JUMP_FALSE, this.op(fn, 48, [target, key], member));
					fn.emit(OP.MOVE, complementary, this.op(fn, ts.isGetAccessorDeclaration(member) ? VALUE.SETTER : VALUE.GETTER, [target, key], member));
					fn.patch(missing);
					const getter = ts.isGetAccessorDeclaration(member) ? callable : complementary;
					const setter = ts.isSetAccessorDeclaration(member) ? callable : complementary;
					this.op(fn, VALUE.ACCESSOR, [target, key, getter, setter, fn.loadConstant(false, member), fn.loadConstant(true, member)], member);
				} else fn.fail(member, 'Unsupported class member');
			});
		}
		if (pushed !== record.slots.size) fn.fail(node, `Class ${record.name} defined ${pushed} of ${record.slots.size} hidden slots`);
		const saved = { thisRegister: fn.thisRegister, classContext: fn.classContext, classEnvironment: fn.classEnvironment, classStatic: fn.classStatic };
		fn.thisRegister = classValue; fn.classContext = record; fn.classEnvironment = table; fn.classStatic = true;
		this.privateMethods(fn, record, true);
		this.fields(fn, record, true);
		Object.assign(fn, saved);
		return classValue;
	}
	/**
	 * A plain class's fields in declaration order: static blocks run in place,
	 * private fields and auto-accessor storage are added by brand, and public
	 * fields are defined through one shared window (defineWindow).
	 */
	plainFields(fn, record, staticFields, window) {
		const receiver = fn.thisRegister;
		for (const [index, member] of record.members.entries()) {
			if (isStatic(member) !== staticFields) continue;
			if (ts.isClassStaticBlockDeclaration(member)) { if (staticFields) fn.block(member.body); continue; }
			if (!ts.isPropertyDeclaration(member) || omitted(member)) continue;
			this.temporaries(fn, () => {
				const isPrivate = isBranded(member.name), publicData = !isPrivate && dataField(member);
				const key = !publicData ? undefined : ts.isComputedPropertyName(member.name) ? this.hidden(fn, record, `key${index}`, member) : memberKey(member.name) ?? nameText(member.name);
				if (publicData && key === undefined) fn.fail(member, 'Object properties require a public literal or computed key');
				const value = member.initializer ? fn.expression(member.initializer) : undefined;
				if (isPrivate || isAutoAccessor(member)) {
					const storage = this.hidden(fn, record, `${isPrivate && isAutoAccessor(member) ? 'backing' : 'brand'}${index}`, member);
					this.windowOp(fn, 30, [receiver, storage, value ?? { constant: undefined }], member);
				} else this.defineInto(fn, window, key, value, member);
			});
		}
	}
	fields(fn, record, staticFields) {
		if (record.plain) return this.plainFields(fn, record, staticFields, this.defineWindow(fn, record, staticFields, false));
		const receiver = fn.thisRegister, environment = fn.classEnvironment;
		for (const [index, member] of record.members.entries()) {
			if (isStatic(member) !== staticFields) continue;
			if (ts.isClassStaticBlockDeclaration(member)) { if (staticFields) fn.block(member.body); continue; }
			if (!ts.isPropertyDeclaration(member) || member.modifiers?.some(modifier => [ts.SyntaxKind.DeclareKeyword, ts.SyntaxKind.AbstractKeyword].includes(modifier.kind))) continue;
			this.temporaries(fn, () => {
			const key = this.get(fn, environment, `key${index}`, member);
			const value = member.initializer ? fn.expression(member.initializer) : this.undef(fn, member);
			this.runInitializers(fn, this.get(fn, environment, `init${index}`, member), receiver, member, value);
			if (ts.isPrivateIdentifier(member.name) || isAutoAccessor(member)) this.op(fn, 30, [receiver, this.get(fn, environment, `${ts.isPrivateIdentifier(member.name) && isAutoAccessor(member) ? 'backing' : 'brand'}${index}`, member), value], member);
			else this.define(fn, receiver, key, value, member);
			this.runInitializers(fn, this.get(fn, environment, `extra${index}`, member), receiver, member);
			});
		}
	}
	// A fresh base instance is unobservable until the first user expression.
	// Fold only a complete, ordered sequence of "this.field = parameter"
	// statements. Keep all initializers, bindings, derived classes and other
	// effects on the general path, including any access to an existing field.
	initialFieldCopies(record) {
		const ctor = record.constructor;
		if (!record.plain || record.base || record.table || !ctor?.body ||
			ctor.parameters.some(p => !ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken || p.modifiers?.length)) return;
		const fields = record.members.filter(m => !isStatic(m) && !omitted(m) && ts.isPropertyDeclaration(m));
		if (!fields.length || fields.length !== ctor.body.statements.length) return;
		const checker = this.compiler.checker;
		const parameters = new Set(ctor.parameters.map(p => checker.getSymbolAtLocation(p.name)));
		const copies = [];
		for (const [index, field] of fields.entries()) {
			const statement = ctor.body.statements[index];
			if (!dataField(field) || field.initializer || !memberKey(field.name) || !ts.isExpressionStatement(statement)) return;
			const expr = statement.expression;
			if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
				!ts.isPropertyAccessExpression(expr.left) || expr.left.expression.kind !== ts.SyntaxKind.ThisKeyword ||
				memberKey(expr.left.name) !== memberKey(field.name) || !ts.isIdentifier(expr.right)) return;
			const symbol = checker.getSymbolAtLocation(expr.right);
			const conversion = this.compiler.machine.report.conversions.get(expr.right);
			if (!symbol || !parameters.has(symbol) || conversion && (!machineFieldKind(this.compiler, expr.right) ||
				machineFieldKind(this.compiler, expr.right, false) !== machineFieldKind(this.compiler, expr.right)) ||
				checker.getTypeAtLocation(expr.right) !== checker.getTypeAtLocation(field.name)) return;
			copies.push(expr);
		}
		return copies;
	}
	constructorCallable(owner, record) {
		// A static-only class still has identity and a prototype. The class
		// brand needs no closure when neither it nor any derived class can
		// instantiate it. Type flow propagates derived instances to bases.
		const flow = this.compiler.typeFlow;
		if (this.compiler.prune && record.plain &&
			!record.constructor && flow.definedClasses.has(record.node) && !flow.instantiated.has(record.node) ||
			this.compiler.machineFields?.unrun.has(record.node) || this.compiler.machineFields?.running.has(record.node))
			return owner.loadConstant(null, record.node);
		const node = record.constructor ?? record.node, environment = !record.plain || record.table;
		// Two explicit internal parameters: allocated receiver and original argument array.
		const captured = this.captures(owner, record.node, environment ? record : undefined, true);
		if (captured.size + 2 > CALL_SLOTS) {
			this.compiler.captures.release(record.node, undefined, undefined, true);
			owner.fail(node, 'Class callable exceeds 32 parameters and captures');
		}
		const fn = this.compiler.makeFunction(`${record.name}_constructor`);
		fn.captureCount = captured.size;
		const copies = !captured.size && this.initialFieldCopies(record);
		if (copies && copies.length <= 4 && copies.length === record.constructor.parameters.length &&
			copies.every((copy, i) => copy.right.text === record.constructor.parameters[i].name.text &&
				copy.left.name.text !== '__proto__' &&
				!this.compiler.primitiveLanguage.kind(copy.right))) record.inlineCopies = copies;
		this.compiler.callables.push({ fn: fn.id, arity: captured.size + 2 });
		this.compiler.callableQueue.push({ fn, declaration: node, compile: child => {
			for (const [symbol, local] of captured) child.scopes[0].set(symbol, { register: child.register(node), cell: true, mutable: local.mutable });
			const receiver = child.register(node), args = child.register(node);
			// A plain base class's receiver is this for the whole constructor;
			// only a derived constructor replaces it and tracks super().
			const plainBase = record.plain && !record.base;
			if (plainBase) child.thisRegister = receiver;
			else { child.thisRegister = child.register(node); child.emit(OP.MOVE, child.thisRegister, receiver); }
			child.classContext = record; child.constructorContext = { receiver, args, ready: plainBase ? undefined : child.loadConstant(!record.base, node) };
			if (environment) { child.classEnvironment = child.register(node); child.emit(OP.CELL_GET, child.classEnvironment, child.localSymbol(record.token).register); }
			const window = plainBase ? this.defineWindow(child, record, false, true) : undefined;
			if (!record.base && !copies) this.initializeInstance(child, record, false, window);
			const parameters = record.constructor?.parameters ?? [];
			let argument;
			for (const [index, parameter] of parameters.entries()) {
				let value;
				if (parameter.dotDotDotToken) value = this.op(child, VALUE.SLICE, [args, child.loadConstant(index, parameter), this.undef(child, parameter)], parameter);
				else if (copies) {
					// Omitted arguments have the ordinary undefined value.
					value = child.register(parameter);
					child.emit(OP.SEQ_AT, value, args, child.loadConstant(index, parameter), parameter);
				} else if (record.plain) {
					// The argument array is always the ARRAY built by new or
					// super(), which has no accessors: read elements directly
					// through one [args, index] window.
					argument ??= this.window(child, [args, undefined], parameter);
					this.fill(child, argument.registers[1], { constant: index }, parameter);
					this.lib.use(child, parameter); value = child.register(parameter); child.emit(OP.VALUE_OP, value, VALUE.GET, argument.range);
				} else value = this.get(child, args, child.loadConstant(index, parameter), parameter);
				if (parameter.initializer) value = this.lib.defaultValue(child, value, parameter.initializer, parameter);
				this.lib.bindPattern(child, parameter.name, value, false, parameter);
			}
			const originalReturn = child.returnValue.bind(child);
			child.returnValue = value => {
				if (child.finalizers.length) return originalReturn(value);
				const object = this.op(child, 29, [value], node), primitive = child.emit(OP.JUMP_FALSE, object);
				originalReturn(value); child.patch(primitive);
				if (record.base) {
					const empty = child.register(node); child.emit(OP.EQ, empty, value, this.undef(child, node));
					const invalid = child.emit(OP.JUMP_FALSE, empty);
					this.assertThis(child, node); originalReturn(child.thisRegister); child.patch(invalid);
					this.throwError(child, 'Derived constructor must return an object or undefined', node);
				} else originalReturn(child.thisRegister);
			};
			if (!record.base) this.parameterProperties(child, record, window);
			if (copies) {
				const previous = child.sourceNode;
				for (const copy of copies) {
					child.sourceNode = copy;
					this.defineInto(child, window, memberKey(copy.left.name), child.expression(copy.right), copy);
				}
				child.sourceNode = previous;
			} else if (record.constructor?.body) child.block(record.constructor.body);
			else if (record.base) this.superCall(child, args, node);
			this.assertThis(child, node); originalReturn(child.thisRegister); this.finish(child, false);
		} });
		owner.calls.add(fn.id);
		return owner.callValues(OP.CLOSURE, fn.id, [...captured.values()].map(local => local.register), node);
	}
	/**
	 * The function that fills the fields of an object which its construction
	 * creates (constructor-runs.mjs). Only direct calls reach it, so it has no
	 * object of its own. The first call creates it. `from` is its node in `owner`.
	 */
	constructorRun(owner, plan, from) {
		const { node, constructor: ctor, base } = plan, { compiler } = this, at = ctor ?? node, parameters = [...plan.parameters];
		if (!compiler.captures.isNamed(node, owner, from, true)) runConstructor(compiler, node);
		const captured = compiler.captures.of(node, owner, from, true), arity = captured.size + 1 + parameters.length;
		if (arity > CALL_SLOTS) runConstructor(compiler, node);
		const fn = compiler.makeFunction(`${plan.record.name}_constructor`);
		fn.captureCount = captured.size; fn.captureSymbols = [...captured.keys()]; fn.receivesThis = true;
		if (parameters.at(-1)?.dotDotDotToken) fn.restIndex = arity - 1;
		compiler.callables.push({ fn: fn.id, arity });
		this.runs.set(node, fn);
		compiler.callableQueue.push({ fn, declaration: at, compile: child => {
			for (const [symbol, local] of captured) child.scopes[0].set(symbol, { register: child.register(at), cell: true, mutable: local.mutable });
			child.thisRegister = child.register(at);
			markInstance(compiler, child, node);
			child.classContext = plan.record;
			child.constructorRun = plan;
			const values = parameters.map(parameter => child.register(parameter));
			let bound;
			if (ctor) {
				compiler.machine.parameterChecks(child, parameters.map((parameter, i) => ({ parameter, register: values[i] })));
				bound = compiler.machine.bindInputs(child, ctor);
			}
			if (!base) this.runFields(child, plan);
			if (ctor) for (const [i, parameter] of parameters.entries()) if (!bound.has(parameter)) {
				const value = parameter.initializer ? this.lib.defaultValue(child, values[i], parameter.initializer, parameter) : values[i];
				this.lib.bindPattern(child, parameter.name, value, false, parameter);
			}
			if (!base) this.runProperties(child, plan);
			// Without a constructor of its own a class passes its arguments on.
			else if (!ctor) this.runBase(child, plan, values, node);
			if (ctor) child.block(ctor.body);
			this.finish(child);
		} });
		return fn;
	}
	runStore(fn, plan, member, value) {
		const key = plan.key(member), { kind } = plan.keys.get(key);
		this.lib.use(fn, member);
		fn.emit(OP.FIELD_SET, value, fn.thisRegister, (kind << 16) | this.compiler.constant(key, member), member);
	}
	runFields(fn, plan) {
		for (const member of plan.stores) this.temporaries(fn, () => this.runStore(fn, plan, member, fn.expression(member.initializer)));
	}
	runProperties(fn, plan) {
		for (const property of plan.properties) this.temporaries(fn, () => this.runStore(fn, plan, property, fn.expression(property.name)));
	}
	/** The call of super() in such a function, with the fields of the class behind it. */
	runBase(fn, plan, values, node) {
		this.runCall(fn, plan.base, fn.thisRegister, values, node);
		this.runFields(fn, plan);
		this.runProperties(fn, plan);
		return fn.thisRegister;
	}
	/** Runs the constructor of a class on an object that has all fields. */
	runCall(fn, plan, object, values, node) {
		const owner = ConstructorRuns.owner(plan);
		if (!owner) return;
		if (this.compiler.closedCalls.has(callKey(node, owner.node))) runConstructor(this.compiler, owner.node);
		this.runs ??= new Map();
		const target = this.runs.get(owner.node) ?? this.constructorRun(fn, owner, node);
		const prefix = target.captureSymbols.map(symbol => {
			const local = fn.localSymbol(this.compiler.captures.rename(symbol, owner.node, node));
			if (!local || !local.cell && local.mutable) runConstructor(this.compiler, owner.node);
			if (local.cell) return local.register;
			const register = fn.register(node);
			fn.emit(OP.CELL, register, local.register);
			return register;
		});
		fn.calls.add(target.id);
		fn.callSites.push({ function: target.id, node });
		fn.callValues(callOp(target), target.id, [...prefix, object, ...values], node);
	}
	initializeInstance(fn, record, properties = true, window) {
		this.privateMethods(fn, record, false);
		// ES2022 class fields declare parameter properties before the other
		// fields and assign them in the constructor, so their keys come first
		// while field initializers still read them as undefined.
		const declared = this.parameterPropertyList(record).length > 0 &&
			record.members.some(member => !isStatic(member) && dataField(member) && !omitted(member) && !isBranded(member.name));
		if (record.plain) {
			window ??= this.defineWindow(fn, record, false, properties);
			if (declared) this.parameterProperties(fn, record, window, false);
			this.plainFields(fn, record, false, window);
		} else {
			this.runInitializers(fn, this.get(fn, fn.classEnvironment, 'instanceExtras', record.node), fn.thisRegister, record.node);
			if (declared) this.parameterProperties(fn, record, undefined, false);
			this.fields(fn, record, false);
		}
		if (properties) this.parameterProperties(fn, record, window);
	}
	parameterPropertyList(record) {
		return (record.constructor?.parameters ?? []).filter(parameter => parameter.modifiers?.some(modifier => [ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.ReadonlyKeyword].includes(modifier.kind)));
	}
	/** Defines each parameter property from its parameter, or as undefined when only declaring it. */
	parameterProperties(fn, record, window, assign = true) {
		for (const parameter of this.parameterPropertyList(record)) {
			if (!ts.isIdentifier(parameter.name)) fn.fail(parameter, 'Constructor parameter properties require simple names');
			this.temporaries(fn, () => {
				if (window) this.defineInto(fn, window, parameter.name.text, assign ? fn.expression(parameter.name) : undefined, parameter);
				else this.define(fn, fn.thisRegister, parameter.name.text, assign ? fn.expression(parameter.name) : this.undef(fn, parameter), parameter);
			});
		}
	}
	privateMethods(fn, record, staticMethods) {
		for (const [index, member] of record.members.entries()) {
			if (!member.name || !isBranded(member.name) || (ts.isPropertyDeclaration(member) && !isAutoAccessor(member)) || isStatic(member) !== staticMethods || member.silictsPrivateFirst !== index) continue;
			this.temporaries(fn, () => this.op(fn, 30, [fn.thisRegister, this.entry(fn, record, `brand${index}`, member), this.entry(fn, record, `privateValue${index}`, member)], member));
		}
	}
	assertThis(fn, node) {
		if (!fn.constructorContext || !fn.classContext?.base) return;
		const missing = fn.emit(OP.JUMP_FALSE, fn.constructorContext.ready), done = fn.emit(OP.JUMP);
		fn.patch(missing); this.throwError(fn, 'Must call super constructor before accessing this', node); fn.patch(done);
	}
	superCall(fn, args, node) {
		if (!fn.constructorContext || !fn.classContext?.base) fn.fail(node, 'super() requires a derived constructor');
		const proceed = fn.emit(OP.JUMP_FALSE, fn.constructorContext.ready); this.throwError(fn, 'Super constructor may only be called once', node); fn.patch(proceed);
		const base = this.entry(fn, fn.classContext, 'base', node), initializer = this.op(fn, 27, [base], node);
		const result = fn.callValues(OP.INVOKE, initializer, [fn.constructorContext.receiver, args], node);
		fn.emit(OP.MOVE, fn.thisRegister, result); fn.emit(OP.CONST, fn.constructorContext.ready, this.compiler.constant(true));
		this.initializeInstance(fn, fn.classContext); return fn.thisRegister;
	}
	// Each startup owns its register file. Never use process-global mutable
	// storage, or keep a pointer to these slots after startup returns.
	promoteModuleFields(fn, declaration) {
		const heap = this.compiler.machineFields ?? this.compiler.typedHeap;
		// A private consumer's proven const alias needs no second slot.
		// The incoming reference lives in this activation's argument window.
		const receiver = heap?.moduleAliases.get(declaration);
		if (receiver) {
			const local = fn.localSymbol(receiver);
			if (!local || local.mutable || local.cell || local.register === undefined || fn.local(declaration.name)) return false;
			fn.bind(declaration.name, { register: local.register, mutable: false });
			return true;
		}
		const plan = heap?.moduleFields.get(declaration);
		if (!plan || fn !== this.compiler.asyncLanguage.startup || fn.fixedRegisters || fn.local(declaration.name)) return false;
		const { node, keys, sites } = plan;
		const literal = ts.isObjectLiteralExpression(node);
		if (!literal && !heap.layouts.has(node)) return false;
		// Keep startup register pressure bounded even if hundreds of module
		// objects live to the last statement. Each replaces one object slot.
		const used = new Set(sites.map(([, field]) => field.key));
		const extra = (fn.moduleExtraSlots ?? 0) + used.size - 1;
		if (extra > 16) return false;
		fn.moduleExtraSlots = extra;
		// A refused record keeps its share. Otherwise another one takes its place.
		if (refusedRecord(this.compiler, declaration)) return false;
		const slots = new Map();
		for (const index of literal ? keys.keys() : inputOrder(fn, heap.inputs.get(node))) {
			const key = keys[index], source = literal ? node.properties[index] : heap.inputs.get(node)[index];
			const value = literal && ts.isShorthandPropertyAssignment(source)
				? this.lib.shorthand(fn, source) : literal ? fn.expression(source.initializer) : inputValue(fn, source, node);
			if (!used.has(key)) continue; // Preserve even an unread initializer's effects.
			const slot = fn.register(source ?? node);
			fn.emit(OP.MOVE, slot, value, 0, source ?? node);
			slots.set(key, slot);
		}
		fn.recordSlots ??= new Map();
		for (const [access, field] of sites) fn.recordSlots.set(access, slots.get(field.key));
		(fn.localRecords ??= []).push({ declaration, plan: { keys: slots, sites } });
		return true;
	}
	// Only private, non-captured functions receive a selector.
	// Public method signatures and callbacks keep their original arity.
	parameterDispatch(declaration) {
		if (!this.selectors?.size) return;
		const slots = [];
		for (const selector of declaration.parameters) {
			if (slots.length + declaration.parameters.length >= 32) break;
			const choice = this.selectors.get(selector)?.find(plan => plan.tag &&
				(plan.fieldDispatch || typeof plan.key === 'function' || this.availableChoice(plan)));
			const tag = choice?.tag ?? this.compiler.receiverRelays.get(selector);
			if (tag) slots.push({ selector, tag });
		}
		if (slots.length) return slots;
	}
	argumentSelector(fn, dispatch, node) {
		const tag = dispatch.tag.get(node);
		if (tag === undefined) fn.fail(node, 'Missing closed receiver selector for direct call');
		if (typeof tag !== 'object') return fn.loadConstant(tag, node);
		const value = fn.receiverTags?.get(tag.relay ?? tag);
		if (value === undefined) fn.fail(node, 'Missing branch selector for direct call');
		return value;
	}
	// Only a dominating, never-written local can skip the receiver copy.
	// No argument can change it. Evaluating any other expression may run
	// effects or check a binding that has not yet been initialized.
	taggedReceiver(fn, source) {
		const local = ts.isIdentifier(source) && fn.local(source);
		if (local?.register !== undefined && !local.cell && fn.plainRead(source) && (local.classTag !== undefined || local.mutable === false ||
			!this.compiler.controlFlowLanguage.assignedNames().has(this.compiler.resolveSymbol(source)))) return local.register;
		return fn.expression(source);
	}
	classTag(fn, source, receiver, node) {
		const local = ts.isIdentifier(source) && !fn.expressionValues?.has(source) && fn.local(source);
		return local?.classTag ?? this.direct(fn, VALUE.CLASS_TAG, receiver, node);
	}
	storeReceiverTag(fn, node) {
		const store = this.receiverStores?.get(node);
		if (!store || fn.fixedRegisters) return;
		const { selector, tag } = store;
		if (node === selector) {
			if (!this.compiler.receiverRelays.has(selector) && !this.selectors.get(selector).some(plan =>
				typeof plan.key === 'function' || this.availableChoice(plan))) return;
			(fn.receiverTags ??= new Map()).set(selector, fn.register(node));
		}
		const slot = fn.receiverTags?.get(selector);
		if (slot !== undefined) fn.emit(OP.CONST, slot, this.compiler.constant(tag, node), 0, node);
	}
	// Whether a call can use this selector. The function of the call can
	// still fail to name a captured variable of a target.
	availableChoice(plan) {
		return !plan.disabled && ['method', 'get', 'set'].some(slot => this.choiceMembers(plan, slot));
	}
	choiceMembers(choice, slot) {
		const targets = choice.arms.map(arm => this.directTargets.get(arm[slot]));
		if (targets.every(target => target && (target.restIndex ?? 255) === 255)) return targets;
	}
	/**
	 * The function behind each row of a choice. `node` is the access whose
	 * function passes the captured variables. Without one no target has any.
	 */
	choiceTargets(choice, slot, fn, node) {
		if (!choice || choice.disabled) return;
		const targets = this.choiceMembers(choice, slot);
		if (targets?.every((target, i) => !target.captureSymbols.length ||
			!!node && !!this.capturePrefix(fn, target, choice.arms[i][slot], node))) return targets;
	}
	/** Runs the target of one row with the receiver and the arguments that the caller has. */
	dispatch(fn, node, access, { choice, slot, targets, tag }, receiver, args) {
		const inputs = new Map(targets.map((target, i) => [target, choice.arms[i][slot]]));
		for (const [target, member] of inputs) inputs.set(target, {
			prefix: this.capturePrefix(fn, target, member, access), count: member.parameters.length,
		});
		return dispatchChoice(fn, node, tag, targets, receiver, args, choice.thresholds, inputs);
	}
	expression(fn, node) {
		const plans = this.selectors?.get(node);
		if (plans && !fn.fixedRegisters && plans.some(plan =>
			plan.required || typeof plan.key === 'function' || this.availableChoice(plan)))
			return emitReceiverChoice(fn, node, plans);
		if (node.kind === ts.SyntaxKind.ThisKeyword) {
			if (fn.thisRegister === undefined) fn.fail(node, 'this requires a method or function receiver');
			this.assertThis(fn, node); return fn.thisRegister;
		}
		if (ts.isClassExpression(node)) return this.declaration(fn, node);
		if (ts.isNewExpression(node)) {
			const type = this.compiler.checker.getTypeAtLocation(node.expression);
			if (!this.type(type) && !this.compiler.checker.getSignaturesOfType(type, ts.SignatureKind.Construct).some(signature => !signature.declaration?.getSourceFile().isDeclarationFile)) return;
			const proven = this.compiler.machineFields ?? this.compiler.typedHeap;
			const closed = proven?.layouts.get(node);
			if (closed) {
				const sealed = proven.sealed.has(node);
				const prototype = fn.loadConstant(sealed ? undefined : null, node);
				const values = inputValues(fn, proven.inputs.get(node) ?? node.arguments, node);
				noteLayout(this.compiler, node, closed);
				return this.lib.struct(fn, node, closed, prototype, values);
			}
			// Operation 27 accepts only a class, whose own prototype property is a
			// non-configurable, non-writable data property (operation 26), so it is
			// read directly rather than through the accessor-aware helper.
			const constructor = fn.expression(node.expression);
			// A tiny copy-only constructor has no observable initialization work
			// beyond defining its own fields. Expand at most one hot site per class.
			const declaration = fn.loops.length && !fn.fixedRegisters && ts.isIdentifier(node.expression) &&
				this.compiler.resolveSymbol(node.expression)?.valueDeclaration;
			const record = declaration && ts.isClassDeclaration(declaration) && ts.isSourceFile(declaration.parent) &&
				this.records.get(declaration);
			const heap = this.compiler.typedHeap ?? this.compiler.machineFields;
			const planned = !fn.fixedRegisters && heap?.constructors.get(node);
			const defaults = !fn.fixedRegisters && !planned && heap?.defaultedConstructor?.(node);
			const fields = planned || defaults?.fields;
			const layout = fields && reserveLayout(this.compiler, fields);
			if (layout) {
				// Retain the class prototype for instanceof and inherited members.
				// The body only copies the arguments in source order.
				const prototype = this.prototypeOf(fn, constructor, node);
				const inputs = defaults?.inputs ?? heap.inputs.get(node);
				const values = inputValues(fn, inputs, node);
				noteLayout(this.compiler, node, layout);
				return this.lib.struct(fn, node, layout, prototype, values);
			}
			const run = !fn.fixedRegisters && this.compiler.machineFields?.starts.get(node);
			if (run) {
				if (node.arguments) this.lib.checkArguments(node);
				const values = this.lib.arguments(fn, node.arguments ?? [], run, node), prototype = this.prototypeOf(fn, constructor, node);
				const fields = run.fields.map(({ kind, initial }) => initial ? fn.expression(initial) : kind === 13 ? this.undef(fn, node) :
					fn.loadConstant(ConstructorRuns.empty(kind), node));
				const layout = reserveLayout(this.compiler, run.fields.map(({ key, kind }) => [key, kind]));
				noteLayout(this.compiler, node, layout);
				const object = this.lib.struct(fn, node, layout, prototype, fields);
				this.runCall(fn, run, object, values, node);
				return object;
			}
			const constructed = ts.isIdentifier(node.expression) && this.compiler.resolveSymbol(node.expression)?.valueDeclaration;
			if (this.compiler.machineFields?.unrun.has(constructed) || this.compiler.machineFields?.running.has(constructed)) runConstructor(this.compiler, constructed);
			const copies = record?.inlineCopies;
			const inline = copies && node.arguments?.length === copies.length && !node.arguments.some(ts.isSpreadElement);
			const initializer = inline ? undefined : this.direct(fn, 27, constructor, node);
			const prototype = this.prototypeOf(fn, constructor, node);
			const instance = this.direct(fn, VALUE.OBJECT, prototype, node);
			if (inline) {
				record.inlineCopies = undefined;
				// Evaluate all arguments once, in order, before the first definition.
				const values = node.arguments.map(argument => fn.expression(argument));
				const window = this.defineWindow(fn, record, false, true, instance);
				for (const [i, copy] of copies.entries()) this.defineInto(fn, window, memberKey(copy.left.name), values[i], copy);
				return instance;
			}
			return fn.callValues(OP.INVOKE, initializer, [instance, this.argsArray(fn, node.arguments ?? [], node)], node);
		}
	}
	binary(fn, node) {
		if (node.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isPrivateIdentifier(node.left)) {
			const info = this.privateInfo(node.left); if (!info) fn.fail(node, 'Unknown private member');
			return this.op(fn, 46, [fn.expression(node.right), this.brand(fn, info, node)], node);
		}
		if (node.operatorToken.kind !== ts.SyntaxKind.InstanceOfKeyword || this.compiler.isErrorConstructor(node.right) || this.lib.global(node.right,'AggregateError')) return;
		const scalar = fn.scalarMethods?.get(node);
		if (scalar) return emitReceiver(fn, node, scalar);
		if ((this.compiler.machineFields ?? this.compiler.typedHeap)?.projections.instances.has(node)) {
			// Preserve cell reads and temporal-dead-zone checks on the left.
			fn.expression(node.left);
			return fn.loadConstant(true, node);
		}
		const guard = this.compiler.classGuards?.get(node);
		if (guard) {
			const receiver = this.taggedReceiver(fn, node.left), test = () => classTest(fn, node, guard, () => this.classTag(fn, node.left, receiver, node));
			if (!guard.mayBeEmpty) return test();
			// Only an object has a class to read.
			const result = fn.register(node);
			fn.emit(OP.TAG_TEST, result, receiver, 1 << REP.DYN, node);
			const skip = fn.emit(OP.JUMP_FALSE, result);
			fn.emit(OP.MOVE, result, test(), 0, node);
			fn.patch(skip);
			return result;
		}
		const instance = fn.expression(node.left), constructor = fn.expression(node.right);
		this.op(fn, 27, [constructor], node); // Validate constructor identity before walking the prototype chain.
		return this.op(fn, VALUE.IS_PROTOTYPE, [this.get(fn, constructor, 'prototype', node), instance], node);
	}
	baseTarget(fn, node) {
		if (!fn.classContext?.base) fn.fail(node, 'super member access requires a derived class');
		const base = this.entry(fn, fn.classContext, 'base', node);
		return fn.classStatic ? base : this.get(fn, base, 'prototype', node);
	}
	/** The accessors of a direct site. With `fn`, only the ones whose captured variables this function can pass. */
	directAccessor(node, fn) {
		const slot = this.directSlot(node);
		if (!slot || slot.method || slot.arrow) return;
		const target = member => {
			const target = this.directTargets.get(member);
			return target && (!fn || this.capturePrefix(fn, target, member, node)) ? target : undefined;
		};
		const getter = target(slot.get), setter = target(slot.set);
		if (!getter && !setter) return;
		const base = node.expression.kind === ts.SyntaxKind.SuperKeyword;
		// Either half could close over the class environment. Never fall
		// back to ordinary property lookup for a lexical base access.
		if (base && (!getter || slot.set && !setter)) return;
		return { getter, setter, base, slot };
	}
	callAccessor(fn, target, member, args, node) {
		fn.calls.add(target.id);
		fn.callSites.push({ function: target.id, node });
		return fn.callValues(OP.CALL, target.id, [...this.capturePrefix(fn, target, member, node), ...args], node);
	}
	choiceReference(fn, node, choice) {
		const getters = this.choiceTargets(choice, 'get', fn, node);
		const setters = this.choiceTargets(choice, 'set', fn, node);
		if ((!getters && !setters) || fn.fixedRegisters || fn.expressionValues?.size && !choice.thresholds) return;
		this.lib.use(fn, node);
		const object = this.taggedReceiver(fn, node.expression);
		const tag = choice.thresholds ? this.classTag(fn, node.expression, object, node) : fn.receiverTags?.get(choice.selector);
		const type = this.compiler.checker.getTypeAtLocation(node.expression);
		return {
			object,
			get: () => {
				if (!getters || tag === undefined) return this.lib.readMember(fn, node, type, object, fn.loadConstant(choice.key, node));
				return this.dispatch(fn, node, node, { choice, slot: 'get', targets: getters, tag }, object, []);
			},
			set: value => {
				if (tag !== undefined && setters) this.dispatch(fn, node, node, { choice, slot: 'set', targets: setters, tag }, object, [value]);
				else this.set(fn, object, choice.key, value, node);
				return value;
			},
		};
	}
	// Reindex the formulae after the table planner has coalesced classes
	// and reordered rows. An unavailable selector uses the original ID tree.
	fieldDispatch(fn, site, source, object, plan) {
		const { selector, factored } = plan;
		if (!plan.splits) return { arms: [plan.arms[0]] };
		if (selector && !selector.disabled && selector.tag && fn.receiverTags?.has(selector.selector)) {
			const arms = selectorArms(plan);
			if (arms) return { arms, tag: fn.receiverTags.get(selector.selector), factored };
		}
		const tag = this.classTag(fn, source, object, site);
		return { arms: plan.arms, thresholds: plan.thresholds, tag, factored };
	}
	// Evaluate a receiver, selector and arguments exactly once. Load common
	// fields after argument evaluation and arm-specific fields on demand.
	fieldMethod(fn, site, access, plan) {
		this.lib.use(fn, site);
		const source = access.expression;
		const receiver = this.taggedReceiver(fn, source);
		const dispatch = this.fieldDispatch(fn, site, source, receiver, plan);
		const values = plan.arms[0].args.map(arg => fn.expression(arg));
		return this.applyFieldMethod(fn, site, dispatch, receiver, values);
	}
	applyFieldMethod(fn, site, { arms, thresholds, tag, factored }, receiver, values) {
		if (factored) {
			const operand = dispatchBranches(fn, site, tag, arms, thresholds, (arm, out) =>
				fn.emit(OP.CONST, out, this.compiler.constant(factored.literals.get(arm), site), 0, site));
			values = [...values, operand];
			arms = [factored.body];
			tag = undefined;
		}
		const shared = new Map();
		const read = ([key, kind]) => {
			if (shared.has(key)) return shared.get(key);
			const slot = fn.register(site);
			fn.emit(OP.FIELD_GET, slot, receiver, (kind << 16) | this.compiler.constant(key, site), site);
			return slot;
		};
		for (const field of arms[0].keys)
			if (arms.every(arm => arm.keys.some(([key]) => key === field[0]))) shared.set(field[0], read(field));
		const write = ([key, kind], value) =>
			fn.emit(OP.FIELD_SET, value, receiver, (kind << 16) | this.compiler.constant(key, site), site);
		const common = arms[0].store;
		const oneStore = common && arms.every(arm => arm.store?.[0] === common[0] && arm.store[1] === common[1]);
		const apply = arm => {
			const value = emitReceiver(fn, site, { ...arm, slots: arm.keys.map(read) }, values);
			if (!oneStore && arm.store) write(arm.store, value);
			return value;
		};
		const result = tag === undefined ? apply(arms[0]) : dispatchBranches(fn, site, tag, arms, thresholds,
			(arm, out) => fn.emit(OP.MOVE, out, apply(arm), 0, site));
		if (oneStore) write(common, result);
		return result;
	}
	accessorReference(fn, node) {
		const projection = this.compiler.machineFields?.fieldCalls.get(node);
		if (projection?.receiver) return { get: () => this.lib.inlineFieldCall(fn, node, projection) };
		const choice = this.compiler.methodChoices?.get(node);
		if (choice) return this.choiceReference(fn, node, choice);
		const direct = !ts.isPrivateIdentifier(node.name ?? node) || memberKey(node.name) ? this.directAccessor(node, fn) : undefined;
		if (!direct) return;
		const { getter, setter, base, slot } = direct;
		this.lib.use(fn, node);
		// Snapshot the receiver before evaluating the RHS, including for a
		// compound assignment.
		if (base) this.assertThis(fn, node);
		const object = base ? fn.thisRegister : fn.expression(node.expression), { name } = slot.get ?? slot.set, key = memberKey(name) ?? name.text;
		const call = (target, member, args) => this.callAccessor(fn, target, member, args, node);
		return {
			object,
			get: () => {
				const type = this.compiler.checker.getTypeAtLocation(node.expression);
				if (!getter) return this.lib.readMember(fn, node, type, object, fn.loadConstant(key, node));
				const value = call(getter, slot.get, [object]);
				return value;
			},
			set: value => {
				if (setter) call(setter, slot.set, [object, value]);
				else this.set(fn, object, key, value, node);
				return value;
			},
		};
	}
	reference(fn, node) {
		if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
		const scalar = fn.scalarMethods?.get(node);
		if (scalar?.setter) return { set: value => {
			emitReceiver(fn, node, scalar, [value]);
			return value;
		} };
		if (scalar) return { get: () => emitReceiver(fn, node, scalar) };
		const method = (this.compiler.machineFields ?? this.compiler.typedHeap)?.fieldMethods.get(node);
		if (method?.arms[0].setter) {
			// Snapshot the receiver before evaluating the assignment. The
			// setter consumes that result once, even if its field also occurs
			// on the RHS. The assignment itself produces the original RHS.
			this.lib.use(fn, node);
			const object = this.taggedReceiver(fn, node.expression);
			const dispatch = this.fieldDispatch(fn, node, node.expression, object, method);
			return { object, set: value => {
				this.applyFieldMethod(fn, node, dispatch, object, [value]);
				return value;
			} };
		}
		if (method) return { get: () => this.fieldMethod(fn, node, node, method) };
		const managed = this.compiler.typedHeap?.managedFields.get(node);
		if (managed && !fn.fixedRegisters && !fn.recordSlots?.has(node)) {
			// The owning data field cannot be an accessor. A promoted local
			// already has a rooted register and no materialized receiver.
			const local = fn.local(node.expression);
			const object = local && !local.cell && !local.mutable && fn.plainRead(node.expression)
				? local.register : fn.expression(node.expression);
			if (managed.rooted) {
				const operand = (13 << 16) | this.compiler.constant(managed.key, node);
				return {
					object,
					get: () => {
						const value = fn.register(node);
						fn.emit(OP.FIELD_GET, value, object, operand, node);
						return value;
					},
					set: value => {
						fn.emit(OP.FIELD_SET, value, object, operand, node);
						return value;
					},
				};
			}
			const key = { constant: managed.key };
			return {
				object,
				get: () => {
					const value = this.windowOp(fn, VALUE.GET, [object, key], node);
					return value;
				},
				set: value => this.windowOp(fn, VALUE.SET, [object, key, value], node),
			};
		}
		const accessor = this.accessorReference(fn, node);
		if (accessor) return accessor;
		// A store in a field that the class does not have.
		if (!fn.fixedRegisters && this.compiler.machineFields?.discarded.has(node)) return { set: value => value };
		if (ts.isPropertyAccessExpression(node) && isBranded(node.name)) {
			const info = this.privateInfo(node.name); if (!info) fn.fail(node, 'Unknown private member');
			const object = fn.expression(node.expression), brand = this.brand(fn, info, node);
			const { getter, setter, slot } = this.directAccessor(node, fn) ?? {};
			// The brand decides whether the object has the accessor at all.
			const call = (target, member, args) => {
				this.op(fn, 31, [object, brand], node);
				return this.callAccessor(fn, target, member, args, node);
			};
			return { object, key: brand,
				get: () => getter ? call(getter, slot.get, [object]) : this.privateGet(fn, object, brand, info.member, node),
				set: value => {
					if (!setter) return this.privateSet(fn, object, brand, info.member, value, node);
					call(setter, slot.set, [object, value]);
					return value;
				} };
		}
		if (node.expression.kind === ts.SyntaxKind.ThisKeyword) {
			// Inlined data methods may bind this field in the caller
			// without materializing a receiver or publishing a class layout.
			if (fn.recordSlots?.has(node) || this.compiler.machineFields?.fields.has(node) && !fn.fixedRegisters)
				return this.lib.fieldReference(fn, node);
			const receiver = this.expression(fn, node.expression);
			const key = ts.isPropertyAccessExpression(node) ? this.lib.key(fn, node.name) : fn.expression(node.argumentExpression);
			return { object: receiver, key, get: () => {
				const value = this.get(fn, receiver, key, node);
				fn.checkScalarRead(node, value, this.compiler.checker.getTypeAtLocation(node.expression));
				return value;
			},
				set: value => this.set(fn, receiver, key, value, node) };
		}
		if (node.expression.kind !== ts.SyntaxKind.SuperKeyword) return;
		this.assertThis(fn, node);
		const target = this.baseTarget(fn, node), receiver = fn.thisRegister;
		const key = ts.isPropertyAccessExpression(node) ? this.lib.key(fn, node.name) : fn.expression(node.argumentExpression);
		return { object: receiver, key, get: () => {
			const getter = this.op(fn, VALUE.GETTER, [target, key], node), absent = fn.register(node), result = fn.register(node);
			fn.emit(OP.EQ, absent, getter, this.undef(fn, node)); const call = fn.emit(OP.JUMP_FALSE, absent);
			fn.emit(OP.MOVE, result, this.op(fn, VALUE.GET, [target, key], node)); const done = fn.emit(OP.JUMP); fn.patch(call);
			fn.emit(OP.MOVE, result, this.invoke(fn, getter, receiver, [], node)); fn.patch(done); return result;
		}, set: value => {
			const setter = this.op(fn, VALUE.SETTER, [target, key], node), absent = fn.register(node);
			fn.emit(OP.EQ, absent, setter, this.undef(fn, node)); const call = fn.emit(OP.JUMP_FALSE, absent);
			this.set(fn, receiver, key, value, node); const done = fn.emit(OP.JUMP); fn.patch(call);
			this.invoke(fn, setter, receiver, [value], node); fn.patch(done); return value;
		} };
	}
	forwardMethod(fn, node, declaration) {
		const plan = this.compiler.methodForwarders?.get(node);
		if (!plan || plan.fn !== declaration || plan.hotOnly && !fn.loops.length) return;
		let target = this.directTargets.get(plan.method);
		if (target?.captureSymbols.length || (target?.restIndex ?? 255) !== 255) target = undefined;
		const dispatch = this.choiceTargets(plan.choice, 'method');
		if (!target && (!dispatch || !this.canDispatch(fn, node.arguments[0], plan.choice))) return;
		this.lib.use(fn, node);
		this.lib.checkArguments(plan.call);
		// No payload is needed when all targets ignore this. Only skip
		// already initialized plain locals. A getter, cell or constructor
		// still evaluates once through the ordinary operand path.
		if (dispatch && fn.loops.length && node.arguments.length === 1 &&
			dispatch.every(target => !target.receivesThis)) {
			const arg = node.arguments[0], choice = plan.choice;
			const inert = value => ts.isIdentifier(value) && fn.local(value) && !fn.local(value).cell;
			if (choice.selector === arg && ts.isConditionalExpression(arg) && choice.values?.length === 2 &&
				typeof choice.values[0] === 'boolean' && inert(arg.whenTrue) && inert(arg.whenFalse)) {
				const condition = fn.condition(arg.condition);
				return dispatchChoice(fn, node, condition, choice.values[0] ? dispatch : [...dispatch].reverse(), undefined, []);
			}
		}
		// Even a receiver-free implementation must evaluate its receiver
		// before the other arguments, including any throwing constructor.
		const args = this.lib.arguments(fn, node.arguments, declaration, node);
		if (dispatch) return dispatchChoice(fn, node, fn.receiverTags.get(plan.choice.selector), dispatch, args[0], args.slice(1));
		if (!target.receivesThis) args.shift();
		fn.calls.add(target.id);
		fn.callSites.push({ function: target.id, node });
		return fn.callValues(callOp(target), target.id, args, node);
	}
	canDispatch(fn, receiver, choice) {
		if (fn.fixedRegisters || fn.expressionValues?.size && !choice.thresholds) return false;
		// An inline receiver emits its selector while evaluating the object.
		// An earlier alias must already have emitted it in this very frame.
		return !!choice.thresholds || fn.receiverTags?.has(choice.selector) || inside(choice.selector, receiver);
	}
	/** Whether a step of an optional chain needs no value of its method. */
	callsKnown(node, fn) {
		const choice = this.compiler.methodChoices?.get(node.expression);
		return !!this.choiceTargets(choice, 'method', fn, node) && this.canDispatch(fn, node.expression.expression, choice) || !!this.directMethod(node, fn);
	}
	directMethod(node, fn) {
		// An inner override may need a closure environment, or its selector
		// may exceed the caller's budget. The outer slot is still exact.
		const slot = this.directSlot(node.expression), { length } = node.arguments;
		// Request.json() gets a schema in place of its argument (invoke in library.mjs).
		if (slot?.method && this.compiler.builtins.intrinsics.get(this.compiler.resolveSymbol(slot.method.name))?.kind === 'http-json') return;
		for (const method of [slot?.method, slot?.arrow, this.compiler.receiverWrappers?.get(node.expression)]) {
			const target = method && (method === slot?.arrow ? fn && this.arrowTarget(fn, method, node) : this.directTargets.get(method));
			if (!target || node.arguments.some(ts.isSpreadElement) || length > method.parameters.length && !method.parameters.at(-1)?.dotDotDotToken ||
				!method.parameters.slice(length).every(p => p.questionToken || p.initializer || p.dotDotDotToken)) continue;
			const prefix = !fn ? [] : method === slot?.arrow ? this.compiler.asyncLanguage.findPrefix(fn, target, method, node.expression)
				: this.capturePrefix(fn, target, method, node);
			if (prefix) return { method, target, prefix };
		}
	}
	/** The function in a field of an object that exists once. */
	arrowTarget(fn, arrow, node) {
		if (arrow.asteriskToken || this.compiler.closedHelpers?.has(helperKey(arrow)) || this.compiler.numericAdapters?.nodes.has(arrow) || !this.compiler.captures.isNamed(arrow, fn, node)) return;
		const target = this.compiler.asyncLanguage.function(fn, arrow, node);
		if (target.captureThis || target.generator || target.moduleInputs || target.recordSignature || target.privateCallback || target.parameterDispatch?.length) return;
		if (target.captureSymbols.every(isSingleSymbol)) return target;
	}
	call(fn, node) {
		if (fn.constructorRun && unwrapValue(node.expression).kind === ts.SyntaxKind.SuperKeyword) {
			const { base } = fn.constructorRun;
			return this.runBase(fn, fn.constructorRun, this.lib.arguments(fn, node.arguments, base, node), node);
		}
		const scalar = fn.scalarMethods?.get(node);
		if (scalar) {
			this.lib.checkArguments(node);
			return emitReceiver(fn, node, scalar);
		}
		const fieldMethod = (this.compiler.machineFields ?? this.compiler.typedHeap)?.fieldMethods.get(node);
		if (fieldMethod) {
			this.lib.checkArguments(node);
			return this.fieldMethod(fn, node, node.expression, fieldMethod);
		}
		const projection = (this.compiler.machineFields ?? this.compiler.typedHeap)?.fieldCalls.get(node);
		if (projection?.receiver) {
			this.lib.use(fn, node);
			this.lib.checkArguments(node);
			return this.lib.inlineFieldCall(fn, node, projection);
		}
		if ((this.compiler.machineFields ?? this.compiler.typedHeap)?.projections.methods.has(node.expression))
			return this.lib.fieldReference(fn, node.expression).get();
		const choice = this.compiler.methodChoices?.get(node.expression);
		const targets = this.choiceTargets(choice, 'method', fn, node);
		if (targets && this.canDispatch(fn, node.expression.expression, choice)) {
			this.lib.use(fn, node);
			this.lib.checkArguments(node);
			const receiver = this.taggedReceiver(fn, node.expression.expression);
			const tag = choice.thresholds ? this.classTag(fn, node.expression.expression, receiver, node) : fn.receiverTags.get(choice.selector);
			const args = node.arguments.map(arg => fn.expression(arg));
			return this.dispatch(fn, node, node, { choice, slot: 'method', targets, tag }, receiver, args);
		}
		const direct = this.directMethod(node, fn);
		if (direct) {
			const { method, target, prefix } = direct;
			this.lib.use(fn, node);
			this.lib.checkArguments(node);
			// Preserve cell reads (including temporal-dead-zone errors) before
			// evaluating arguments. An uncaptured local is already initialized.
			const access = node.expression, receiver = access.expression, isChecked = ts.isPropertyAccessExpression(access) && isBranded(access.name);
			const local = ts.isIdentifier(receiver) ? fn.local(receiver) : undefined;
			const args = [];
			if (receiver.kind === ts.SyntaxKind.SuperKeyword) {
				this.assertThis(fn, node);
				if (target.receivesThis) args.push(fn.thisRegister);
			} else if (target.receivesThis || !local || local.cell || isChecked) {
				const value = fn.expression(receiver);
				if (isChecked) this.op(fn, 31, [value, this.brand(fn, this.privateInfo(access.name), access)], access);
				if (target.receivesThis) args.push(value);
			}
			args.push(...this.lib.arguments(fn, node.arguments, method, node));
			if (fn.loops.length && !args.length && target.constantResult !== undefined)
				return fn.loadConstant(target.constantResult, node);
			fn.calls.add(target.id);
			fn.callSites.push({ function: target.id, node });
			return fn.inlineArithmetic(target, method, args, node) ?? fn.callValues(callOp(target), target.id, [...prefix, ...args], node);
		}
		const expression = unwrapValue(node.expression);
		if (expression.kind === ts.SyntaxKind.SuperKeyword) return this.superCall(fn, this.argsArray(fn, node.arguments, node), node);
		const ref = this.reference(fn, expression);
		// Ordinary method calls already have a fixed register argument window.
		// Only spread calls need a managed array; preserve receiver/callee evaluation
		// before argument evaluation through the shared invocation lowering.
		if (ref) return this.lib.invoke(fn, fn.checkPresent(node.expression, ref.get()), node.arguments, node, ref.object);
	}
	objectMember(fn, object, member) {
		if (!member.body) fn.fail(member, 'Object member requires an implementation');
		const key = this.lib.key(fn, member.name), callback = this.callable(fn, member, undefined, [...member.parameters], true, child => child.block(member.body), nameText(member.name) ?? 'computed');
		if (ts.isMethodDeclaration(member)) this.define(fn, object, key, callback, member);
		else {
			const getter = ts.isGetAccessorDeclaration(member) ? callback : this.op(fn, VALUE.GETTER, [object, key], member);
			const setter = ts.isSetAccessorDeclaration(member) ? callback : this.op(fn, VALUE.SETTER, [object, key], member);
			this.op(fn, VALUE.ACCESSOR, [object, key, getter, setter, fn.loadConstant(true, member), fn.loadConstant(true, member)], member);
		}
	}
}
