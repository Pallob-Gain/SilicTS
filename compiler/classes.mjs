// SilicTS class and modern decorator lowering. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';
import { VALUE, unwrapValue } from './library.mjs';

const isStatic = node => ts.isClassStaticBlockDeclaration(node) || (node.modifiers?.some(item => item.kind === ts.SyntaxKind.StaticKeyword) ?? false);
const decorators = node => ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
const nameText = node => node && (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) ? node.text : undefined;
const isAutoAccessor = node => node.modifiers?.some(item => item.kind === ts.SyntaxKind.AccessorKeyword) ?? false;
const inside = (node, parent) => { for (let current = node; current; current = current.parent) if (current === parent) return true; return false; };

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
		// Class bodies form lexical environments even before they are linked.
		for (const source of this.compiler.graph.files) {
			const visit = node => {
				if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
					this.record(node);
					const capture = child => {
						if (ts.isIdentifier(child)) {
							const symbol = this.compiler.resolveSymbol(child), declaration = symbol?.valueDeclaration;
							if (declaration && !inside(declaration, node) && (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration)))
								this.compiler.asyncLanguage.captured.add(symbol);
						}
						ts.forEachChild(child, capture);
					};
					for (const member of node.members) if (!this.compiler.unusedClassMembers?.has(member)) capture(member);
				}
				ts.forEachChild(node, visit);
			};
			visit(source);
		}
	}
	record(node) {
		if (this.records.has(node)) return this.records.get(node);
		const record = { node, id: this.sequence++, name: node.name?.text ?? 'AnonymousClass', token: Symbol('class environment'),
			members: [...node.members].filter(member => !this.compiler.unusedClassMembers?.has(member)) };
		record.constructor = record.members.find(ts.isConstructorDeclaration);
		record.base = node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
		this.records.set(node, record); return record;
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
	brand(fn, info, node) { return this.get(fn, this.environment(fn, info.record, node), `brand${info.index}`, node); }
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
		return type.getSymbol()?.declarations?.some(node => /[\\/]lib\.decorators\.d\.ts$/.test(node.getSourceFile().fileName)) ?? false;
	}
	cell(fn, local, node) {
		if (!local.cell) {
			const register = fn.register(node); fn.emit(OP.CELL, register, local.register);
			local.register = register; local.cell = true;
		}
		return local.register;
	}
	captures(fn, node, record) {
		const result = new Map();
		const visitedFunctions=new Set();
		if (record) {
			const local = fn.localSymbol(record.token);
			if (!local) fn.fail(node, 'Class environment is unavailable in this scope');
			result.set(record.token, local);
		}
		const visit = child => {
			if (ts.isPrivateIdentifier(child)) {
				const info = this.privateInfo(child), local = info && fn.localSymbol(info.record.token);
				if (local) result.set(info.record.token, local);
			}
			if (ts.isIdentifier(child)||ts.isPropertyAccessExpression(child)) {
				const valueSymbol=this.compiler.asyncLanguage.valueSymbol(child),symbol = valueSymbol??this.compiler.resolveSymbol(child);
				const declaration = valueSymbol?this.compiler.graph.functionDeclaration(child):symbol?.valueDeclaration;
				if (declaration && !inside(declaration, node)) {
					const local = fn.localSymbol(symbol) ?? this.compiler.asyncLanguage.startup?.localSymbol(symbol);
					if (local&&(!ts.isFunctionDeclaration(declaration)||valueSymbol)) result.set(symbol, local);
				}
				// Direct imported helpers can themselves capture module variables or
				// classes. A method needs those cells when it creates the helper's
				// closure, just as an ordinary nested function does.
				if(declaration&&ts.isFunctionDeclaration(declaration)&&this.compiler.graph.functions.has(declaration)&&!visitedFunctions.has(declaration)) {
					visitedFunctions.add(declaration);for(const parameter of declaration.parameters)if(parameter.initializer)visit(parameter.initializer);visit(declaration.body);
				}
			}
			ts.forEachChild(child, visit);
		};
		visit(node);
		for (const local of result.values()) this.cell(fn, local, node);
		return result;
	}
	callable(owner, node, record, parameters, receivesThis, compile, label = 'member') {
		const compiler = this.compiler, captured = this.captures(owner, node, record);
		const fn = compiler.makeFunction(`${record?.name ?? 'Object'}_${label}_${compiler.functions.length}`);
		fn.captureCount = captured.size; fn.receivesThis = receivesThis;
		fn.async = node.modifiers?.some(item => item.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
		fn.generator = !!node.asteriskToken;
		if (fn.generator) { compiler.minimumVersion = Math.max(34, compiler.minimumVersion); if (fn.async) owner.fail(node, 'Async generators are not supported yet'); }
		const ordinary = parameters.filter(parameter => parameter.name?.text !== 'this');
		const arity = captured.size + Number(receivesThis) + ordinary.length;
		if (arity > 32) owner.fail(node, 'Class callable exceeds 32 parameters and captures');
		compiler.callables.push({ fn: fn.id, arity });
		if (ordinary.at(-1)?.dotDotDotToken) fn.restIndex = arity - 1;
		compiler.callableQueue.push({ fn, declaration: node, compile: child => {
			for (const [symbol, local] of captured) child.scopes[0].set(symbol, { register: child.register(node), cell: true, mutable: local.mutable });
			if (receivesThis) child.thisRegister = child.register(node);
			const values = ordinary.map(parameter => child.register(parameter));
			if (record) {
				child.classContext = record;
				child.classStatic = isStatic(node);
				child.classEnvironment = child.register(node);
				child.emit(OP.CELL_GET, child.classEnvironment, child.localSymbol(record.token).register);
			}
			for (let index = 0; index < ordinary.length; index++) {
				const parameter = ordinary[index];
				let value = values[index];
				if (parameter.initializer) value = this.lib.defaultValue(child, value, parameter.initializer, parameter);
				this.lib.bindPattern(child, parameter.name, value, false, parameter);
			}
			if (child.generator) child.emit(OP.GENERATOR_START);
			compile(child, values);
			this.finish(child);
		} });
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
		const array = this.op(fn, VALUE.ARRAY, [], node);
		for (const argument of args) {
			if (ts.isSpreadElement(argument)) this.lib.copyArray(fn, array, fn.expression(argument.expression), argument);
			else this.op(fn, VALUE.PUSH, [array, fn.expression(argument)], argument);
		}
		return array;
	}
	invoke(fn, callable, receiver, args, node) { return fn.callValues(OP.INVOKE_METHOD, callable, [receiver, ...args], node); }
	runInitializers(fn, queue, receiver, node, value) {
		const index = fn.loadConstant(0, node), one = fn.loadConstant(1, node);
		const start = fn.instructions.length, length = this.get(fn, queue, 'length', node), condition = fn.register(node);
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
			const closed = child.emit(OP.JUMP_FALSE, this.get(child, state, 'open', node));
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
		// Each definition has its own bounded register frame. Multiple classes in
		// an entry do not accumulate all decorator temporaries in startup.
		this.lib.use(owner, node);
		const definition = this.callable(owner, node, undefined, [], false,
			child => child.returnValue(this.definition(child, node)), 'definition');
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
	fields(fn, record, staticFields) {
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
	constructorCallable(owner, record) {
		const node = record.constructor ?? record.node;
		// Two explicit internal parameters: allocated receiver and original argument array.
		const captured = this.captures(owner, record.node, record), fn = this.compiler.makeFunction(`${record.name}_constructor`);
		fn.captureCount = captured.size;
		this.compiler.callables.push({ fn: fn.id, arity: captured.size + 2 });
		this.compiler.callableQueue.push({ fn, declaration: node, compile: child => {
			for (const [symbol, local] of captured) child.scopes[0].set(symbol, { register: child.register(node), cell: true, mutable: local.mutable });
			const receiver = child.register(node), args = child.register(node);
			child.thisRegister = child.register(node); child.emit(OP.MOVE, child.thisRegister, receiver);
			child.classContext = record; child.constructorContext = { receiver, args, ready: child.loadConstant(!record.base, node) };
			child.classEnvironment = child.register(node); child.emit(OP.CELL_GET, child.classEnvironment, child.localSymbol(record.token).register);
			if (!record.base) this.initializeInstance(child, record, false);
			const parameters = record.constructor?.parameters ?? [];
			for (const [index, parameter] of parameters.entries()) {
				let value = parameter.dotDotDotToken ? this.op(child, VALUE.SLICE, [args, child.loadConstant(index, parameter), this.undef(child, parameter)], parameter) : this.get(child, args, child.loadConstant(index, parameter), parameter);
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
			if (!record.base) this.parameterProperties(child, record);
			if (record.constructor?.body) child.block(record.constructor.body);
			else if (record.base) this.superCall(child, args, node);
			this.assertThis(child, node); originalReturn(child.thisRegister); this.finish(child, false);
		} });
		owner.calls.add(fn.id);
		return owner.callValues(OP.CLOSURE, fn.id, [...captured.values()].map(local => local.register), node);
	}
	initializeInstance(fn, record, properties = true) {
		this.privateMethods(fn, record, false);
		this.runInitializers(fn, this.get(fn, fn.classEnvironment, 'instanceExtras', record.node), fn.thisRegister, record.node);
		this.fields(fn, record, false);
		if (properties) this.parameterProperties(fn, record);
	}
	parameterProperties(fn, record) {
		for (const parameter of record.constructor?.parameters ?? []) if (parameter.modifiers?.some(modifier => [ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.ReadonlyKeyword].includes(modifier.kind))) {
			if (!ts.isIdentifier(parameter.name)) fn.fail(parameter, 'Constructor parameter properties require simple names');
			this.define(fn, fn.thisRegister, parameter.name.text, fn.expression(parameter.name), parameter);
		}
	}
	privateMethods(fn, record, staticMethods) {
		for (const [index, member] of record.members.entries()) {
			if (!member.name || !ts.isPrivateIdentifier(member.name) || (ts.isPropertyDeclaration(member) && !isAutoAccessor(member)) || isStatic(member) !== staticMethods || member.silictsPrivateFirst !== index) continue;
			this.temporaries(fn, () => this.op(fn, 30, [fn.thisRegister, this.get(fn, fn.classEnvironment, `brand${index}`, member), this.get(fn, fn.classEnvironment, `privateValue${index}`, member)], member));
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
		const base = this.get(fn, fn.classEnvironment, 'base', node), initializer = this.op(fn, 27, [base], node);
		const result = fn.callValues(OP.INVOKE, initializer, [fn.constructorContext.receiver, args], node);
		fn.emit(OP.MOVE, fn.thisRegister, result); fn.emit(OP.CONST, fn.constructorContext.ready, this.compiler.constant(true));
		this.initializeInstance(fn, fn.classContext); return fn.thisRegister;
	}
	expression(fn, node) {
		if (node.kind === ts.SyntaxKind.ThisKeyword) {
			if (fn.thisRegister === undefined) fn.fail(node, 'this requires a method or function receiver');
			this.assertThis(fn, node); return fn.thisRegister;
		}
		if (ts.isClassExpression(node)) return this.declaration(fn, node);
		if (ts.isNewExpression(node)) {
			const type = this.compiler.checker.getTypeAtLocation(node.expression);
			if (!this.type(type) && !this.compiler.checker.getSignaturesOfType(type, ts.SignatureKind.Construct).some(signature => !signature.declaration?.getSourceFile().isDeclarationFile)) return;
			const constructor = fn.expression(node.expression), prototype = this.get(fn, constructor, 'prototype', node);
			const instance = this.op(fn, VALUE.OBJECT, [prototype], node), initializer = this.op(fn, 27, [constructor], node);
			return fn.callValues(OP.INVOKE, initializer, [instance, this.argsArray(fn, node.arguments ?? [], node)], node);
		}
	}
	binary(fn, node) {
		if (node.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isPrivateIdentifier(node.left)) {
			const info = this.privateInfo(node.left); if (!info) fn.fail(node, 'Unknown private member');
			return this.op(fn, 46, [fn.expression(node.right), this.brand(fn, info, node)], node);
		}
		if (node.operatorToken.kind !== ts.SyntaxKind.InstanceOfKeyword || this.compiler.isErrorConstructor(node.right) || this.lib.global(node.right,'AggregateError')) return;
		const instance = fn.expression(node.left), constructor = fn.expression(node.right);
		this.op(fn, 27, [constructor], node); // Validate constructor identity before walking the prototype chain.
		return this.op(fn, VALUE.IS_PROTOTYPE, [this.get(fn, constructor, 'prototype', node), instance], node);
	}
	baseTarget(fn, node) {
		if (!fn.classContext?.base) fn.fail(node, 'super member access requires a derived class');
		const base = this.get(fn, fn.classEnvironment, 'base', node);
		return fn.classStatic ? base : this.get(fn, base, 'prototype', node);
	}
	reference(fn, node) {
		if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
		if (ts.isPropertyAccessExpression(node) && ts.isPrivateIdentifier(node.name)) {
			const info = this.privateInfo(node.name); if (!info) fn.fail(node, 'Unknown private member');
			const object = fn.expression(node.expression), brand = this.brand(fn, info, node);
			return { object, key: brand, get: () => this.privateGet(fn, object, brand, info.member, node), set: value => this.privateSet(fn, object, brand, info.member, value, node) };
		}
		if (node.expression.kind === ts.SyntaxKind.ThisKeyword) {
			const receiver = this.expression(fn, node.expression);
			const key = ts.isPropertyAccessExpression(node) ? this.lib.key(fn, node.name) : fn.expression(node.argumentExpression);
			return { object: receiver, key, get: () => this.get(fn, receiver, key, node), set: value => this.set(fn, receiver, key, value, node) };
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
	call(fn, node) {
		const expression = unwrapValue(node.expression);
		if (expression.kind === ts.SyntaxKind.SuperKeyword) return this.superCall(fn, this.argsArray(fn, node.arguments, node), node);
		const ref = this.reference(fn, expression);
		// Ordinary method calls already have a fixed register argument window.
		// Only spread calls need a managed array; preserve receiver/callee evaluation
		// before argument evaluation through the shared invocation lowering.
		if (ref) return this.lib.invoke(fn, ref.get(), node.arguments, node, ref.object);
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
