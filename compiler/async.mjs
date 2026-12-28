// uVM asynchronous language lowering. Project license not yet selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { compiledNode } from './reachability.mjs';
import { OP } from './bytecode.mjs';
import { callbackPlans, privateCallback } from './private-callbacks.mjs';
import { localArrow, localArrowCell, callLocalArrow } from './local-arrows.mjs';
import { namedPackedCallback } from './packed-callbacks.mjs';
import { inlineCallback } from './array-callbacks.mjs';
import { innerConstructions } from './class-layouts.mjs';
import { helperKey } from './module-owners.mjs';
import { CALL_SLOTS, DirectCalls, compileAgain, fitCaptures, selectorKey } from './direct-calls.mjs';

const asyncModifier = node => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
const isFunction = node => ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) ||
	ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isConstructorDeclaration(node);
const ancestor = (node, parent) => { for (let current = node; current; current = current.parent) if (current === parent) return true; return false; };

export class AsyncLanguage {
	constructor(compiler) {
		this.compiler = compiler;
		this.captured = new Set();
		this.localArrows = new Map();
		this.packedCallbacks = new WeakMap();
		this.inlineCaptures = new Set();
		this.inlineCalls = new Map();
		this.namedValues = new Map();
		this.callbackPlans = callbackPlans(compiler);
		this.directCalls = new DirectCalls(compiler);
		// Share the existing capture/materialization reachability with feature selection.
		this.reachableFunctions = new Set();
		for(const source of compiler.graph.files) this.scanCaptures(source);
	}
	/** The array method call that contains the body of this function, if any. */
	inlineCall(fn) {
		if (!this.inlineCalls.has(fn)) this.inlineCalls.set(fn, inlineCallback(this.compiler, fn));
		return this.inlineCalls.get(fn);
	}
	/** The function or module whose activation runs this node. */
	owner(node) {
		for (let current = node.parent; current; current = current.parent)
			if (ts.isSourceFile(current) || isFunction(current) && !this.inlineCall(current)) return current;
	}
	// Setup, closure construction and nested readers must agree on whether
	// each prefix slot is a value or an activation's shared cell.
	get copiedCaptures() {
		return (this.compiler.machineFields ?? this.compiler.typedHeap)?.copiedCaptures;
	}
	isFunctionValue(node) {
		if (this.callbackPlans.direct.has(node)) return false;
		if(ts.isPropertyAccessExpression(node.parent)&&node.parent.name===node)return false;
		let expression=node;
		while(expression.parent&&(ts.isParenthesizedExpression(expression.parent)||ts.isAsExpression(expression.parent)||ts.isTypeAssertionExpression(expression.parent)||ts.isNonNullExpression(expression.parent)))expression=expression.parent;
		const parent=expression.parent;
		if(ts.isCallExpression(parent)&&parent.expression===expression&&!parent.questionDotToken)return false;
		if(ts.isCallExpression(parent)&&parent.arguments[0]===expression&&this.compiler.isApiCall(parent,'@uvm/ui','render'))return false;
		if((ts.isJsxOpeningElement(parent)||ts.isJsxClosingElement(parent)||ts.isJsxSelfClosingElement(parent))&&parent.tagName===expression)return false;
		if(ts.isPropertyAssignment(parent)||ts.isShorthandPropertyAssignment(parent)) {
			const object=parent.parent,declaration=object?.parent;
			if(ts.isVariableDeclaration(declaration)&&this.compiler.graph.namespaces.has(declaration))return false;
		}
		return true;
	}
	valueSymbol(node) {
		const declaration=this.compiler.graph.functionDeclaration(node);
		return declaration&&(!ts.isSourceFile(declaration.parent)||this.isFunctionValue(node))?this.namedValues.get(declaration):undefined;
	}
	prepareNamedValues(fn) {
		// Module declarations have one identity per mount. Only reachable value
		// references need a cell; direct calls keep the older function-table path.
		for(const [declaration,symbol] of this.namedValues) {
			if(!ts.isSourceFile(declaration.parent))continue;
			this.use(fn,declaration);
			const initial=fn.loadConstant(null,declaration),register=fn.register(declaration);
			fn.emit(OP.CELL,register,initial);fn.scopes[0].set(symbol,{register,cell:true,mutable:false});
		}
	}
	readNamedValue(fn,node) {
		// A private caller can still need a real closure (e.g. captures of
		// a named function). Only this nonescaping edge may have a fresh one.
		if (this.callbackPlans.direct.has(node))
			return this.closure(fn, this.compiler.graph.functionDeclaration(node), node);
		const declaration=this.compiler.graph.functionDeclaration(node),symbol=declaration&&this.namedValues.get(declaration);
		if(!symbol)return;
		const local=fn.localSymbol(symbol);if(!local?.cell)fn.fail(node,'Function declaration value is outside its lexical environment');
		this.use(fn,node);
		if(!ts.isSourceFile(declaration.parent)){const value=fn.register(node);fn.emit(OP.CELL_GET,value,local.register);return value;}
		const value=fn.register(node),missing=fn.register(node);fn.emit(OP.CELL_GET,value,local.register);
		fn.emit(OP.EQ,missing,value,fn.loadConstant(null,node));const present=fn.emit(OP.JUMP_FALSE,missing);
		const initialized=this.closure(fn,declaration,node);fn.emit(OP.CELL_SET,local.register,initialized);fn.emit(OP.MOVE,value,initialized);fn.patch(present);return value;
	}
	scanCaptures(root) {
		const reachable = new Set();
		const visit = node => {
			node = compiledNode(this.compiler, node);
			if (!node) return;
			this.compiler.numericAdapters?.reachable(node);
			if (ts.isExpressionWithTypeArguments(node)) return visit(node.expression);
			if (this.compiler.graph.namespaces.has(node)) return;
			if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node)||ts.isInterfaceDeclaration(node)||ts.isTypeAliasDeclaration(node)||ts.isTypeNode(node))return;
			if (ts.isVariableDeclaration(node) && !this.localArrows.has(node)) {
				const plan = localArrow(this.compiler, node);
				if (plan) {
					this.localArrows.set(node, plan);
					this.directCalls.keep(node);
					if (plan.inline) for (const read of plan.inline.captures) this.inlineCaptures.add(read);
				}
			}
			// Declaring an unused helper does not materialize its environment.
			if (ts.isFunctionDeclaration(node)) return;
			if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
				const fn = this.compiler.graph.functionDeclaration(node);
				if(fn&&this.compiler.graph.functions.has(fn)&&!this.directCalls.functions.has(fn)&&(!ts.isSourceFile(fn.parent)||this.isFunctionValue(node)))this.namedValues.set(fn,this.compiler.bindingSymbol(node));
				if (fn && this.compiler.graph.functions.has(fn) && !reachable.has(fn)) {
					reachable.add(fn);this.reachableFunctions.add(fn);for(const parameter of fn.parameters)if(parameter.initializer)visit(parameter.initializer);visit(fn.body);
				}
			}
			if (ts.isIdentifier(node)) {
				const symbol = this.compiler.resolveSymbol(node), declaration = symbol?.valueDeclaration;
				if (declaration && (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration) || ts.isBindingElement(declaration) || ts.isClassDeclaration(declaration) || ts.isEnumDeclaration(declaration)) && this.owner(declaration) !== this.owner(node) && !this.inlineCaptures.has(node) && !this.directCalls.arrows.has(symbol))
					this.captured.add(symbol);
			}
			ts.forEachChild(node, visit);
		};
		visit(root);
	}
	use(fn, node) {
		if (fn.pure) fn.fail(node, 'Reactive bindings cannot use timers, promises, closures, or clocks');
		fn.effectful = true;
	}
	global(node, name) { return this.compiler.builtins.isGlobal(node, name); }
	isPromise(type) { return this.compiler.builtins.isType(type, 'Promise') || this.compiler.builtins.isType(type, 'PromiseLike'); }
	isDate(type) { return this.compiler.builtins.isType(type, 'Date'); }
	isCallable(type) { return (!!this.compiler.collectionLanguage?.protocol?.protocols && !!(type.flags & ts.TypeFlags.Any)) || this.compiler.checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0; }
	promiseOperation(fn,kind,values,node) {
		this.use(fn,node);
		return fn.callValues(OP.PROMISE_OP,kind,values,node);
	}
	staticSetup(node, seen = new Set()) {
		if (!node) return false;
		if(this.compiler.graph.isFunctionNamespace(node))return true;
		if (this.compiler.resourceCall(node) ||
			this.compiler.isApiCall(node, '@uvm/core', 'state') || this.compiler.isApiCall(node, '@uvm/ui', 'state') ||
			this.compiler.isApiCall(node, '@uvm/ui', 'stateTuple') || this.compiler.isApiCall(node, '@uvm/ui', 'stateObject')) return true;
		if (ts.isObjectLiteralExpression(node)) return false;
		if (this.compiler.staticShape(node) && !this.compiler.libraryLanguage?.object(this.compiler.checker.getTypeAtLocation(node))) return true;
		if (ts.isIdentifier(node)) {
			const symbol = this.compiler.resolveSymbol(node), declaration = this.compiler.graph.constants.get(symbol);
			if (!declaration || seen.has(symbol)) return false;
			const next = new Set(seen); next.add(symbol); return this.staticSetup(declaration.initializer, next);
		}
		if (ts.isPropertyAccessExpression(node)) return !node.questionDotToken && this.staticSetup(node.expression, seen);
		if (ts.isObjectLiteralExpression(node)) return node.properties.every(property =>
			ts.isPropertyAssignment(property) ? this.staticSetup(property.initializer, seen) : ts.isShorthandPropertyAssignment(property));
		return false;
	}
	prepareScope(fn, statements) {
		this.compiler.enumLanguage?.prepareScope(fn,statements);
		const prepareName=(name,constant)=>{
			if(!ts.isIdentifier(name)){for(const item of name.elements)if(!ts.isOmittedExpression(item))prepareName(item.name,constant);return;}
			const symbol=this.compiler.checker.getSymbolAtLocation(name);
			if(!this.captured.has(symbol))return;
			this.use(fn,name);const register=fn.register(name);fn.emit(OP.CELL,register,65535);
			fn.bind(name,{register,cell:true,mutable:!constant});
		};
		for(const statement of statements)if(ts.isClassDeclaration(statement)&&statement.name)prepareName(statement.name,false);
		for (const statement of statements) if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				if (this.compiler.unusedModuleValues?.has(declaration)) continue;
				// Resource declarations and inert configuration remain compile-time values.
				const init = declaration.initializer;
				if (fn === this.startup && (statement.declarationList.flags & ts.NodeFlags.Const) && this.staticSetup(init)) continue;
				prepareName(declaration.name,!!(statement.declarationList.flags&ts.NodeFlags.Const));
			}
		}
		const declarations=statements.filter(node=>ts.isFunctionDeclaration(node)&&!ts.isSourceFile(node.parent)&&this.namedValues.has(node));
		// Allocate every cell first: mutually recursive declarations and future
		// let/const captures must share the current activation's environment.
		for(const declaration of declarations){const register=fn.register(declaration);fn.emit(OP.CELL,register,65535);fn.bind(declaration.name,{register,cell:true,mutable:true});}
		for(const declaration of declarations)fn.emit(OP.CELL_SET,fn.local(declaration.name).register,this.closure(fn,declaration));
	}
	function(fn, declaration, node = declaration) {
		const compiler = this.compiler;
		const functions = fn.componentContext?.callables ?? compiler.callableFunctions;
		let callee = functions.get(declaration);
		if (callee) return callee;
		if (!declaration.body ||
			declaration.modifiers?.some(modifier => ![ts.SyntaxKind.AsyncKeyword, ts.SyntaxKind.ExportKeyword,ts.SyntaxKind.DefaultKeyword].includes(modifier.kind)))
			fn.fail(declaration, 'Callbacks require a supported function body');
		const parameters=[...declaration.parameters].filter(parameter=>parameter.name?.text!=='this');
		let thisUsed=false;
		const scanThis = item => {
			item = compiledNode(compiler, item);
			if (!item || item !== declaration.body && isFunction(item) && !ts.isArrowFunction(item)) return;
			if (item.kind === ts.SyntaxKind.ThisKeyword || item.kind === ts.SyntaxKind.SuperKeyword) thisUsed = true;
			ts.forEachChild(item, scanThis);
		};
		scanThis(declaration.body);
		const captureThis=ts.isArrowFunction(declaration)&&thisUsed&&fn.thisRegister!==undefined;
		const receivesThis=!ts.isArrowFunction(declaration)&&(thisUsed||declaration.parameters.some(parameter=>parameter.name?.text==='this'));
		const lexicalClass=fn.classContext&&ancestor(declaration,fn.classContext.node)?fn.classContext:undefined;
		const slots = Number(captureThis) + Number(receivesThis) + parameters.length;
		const captures = fitCaptures(compiler, declaration, CALL_SLOTS - slots, pairs => {
			const captures = new Map(), visitedFunctions = new Set([declaration]);
			// A direct call of a named function needs the variables that the callee
			// reads from outside. A chain of calls that enters the function that owns
			// the variable creates a new one there.
			const reads = [], callers = new Map(), entered = [];
			let reader = declaration;
			const isFree = (target, at, seen = new Set()) => {
				if (seen.has(at) || ancestor(target, at)) return false;
				seen.add(at);
				return at === declaration || [...callers.get(at)].some(caller => isFree(target, caller, seen));
			};
			if(lexicalClass&&compiler.classes.needsEnvironment(lexicalClass,declaration)){const local=fn.localSymbol(lexicalClass.token);if(local)captures.set(lexicalClass.token,local);}
			const enter = called => {
				const at = reader;
				if (!callers.has(called)) callers.set(called, new Set());
				callers.get(called).add(at);
				if (visitedFunctions.has(called)) return;
				visitedFunctions.add(called);
				reader = called;
				for (const parameter of called.parameters) if (parameter.initializer) visit(parameter.initializer);
				visit(called.body);
				reader = at;
			};
			const visit = item => {
				item = compiledNode(compiler, item);
				if (!item) return;
				// Match scanCaptures: a decorator's nested this: Class annotation
				// names a type only. Its closure never reads the class cell.
				if (ts.isExpressionWithTypeArguments(item)) return visit(item.expression);
				if (ts.isTypeNode(item) || ts.isInterfaceDeclaration(item) || ts.isTypeAliasDeclaration(item)) return;
				// A proven class test consumes the receiver's selector or tag.
				// No constructor reference crosses this call boundary.
				if (compiler.classGuards?.has(item)) { visit(item.left); return; }
				if (compiler.numericAdapters) reads.push(() => compiler.numericAdapters.capture(fn, item, captures));
				innerConstructions(compiler, item).forEach(visit);
				const prop = compiler.components?.prop(item, fn.componentContext);
				if (prop?.kind === 'ref') visit(prop.node);
				if (ts.isIdentifier(item)||ts.isPropertyAccessExpression(item)) {
					const valueSymbol=this.valueSymbol(item),symbol = valueSymbol??compiler.resolveSymbol(item);
					const target=valueSymbol?compiler.graph.functionDeclaration(item):symbol?.valueDeclaration;
					const at = reader, pending = entered.length ? [...entered] : entered;
					if (target) reads.push(() => {
						if (!isFree(valueSymbol && ts.isFunctionDeclaration(target) ? target.parent : target, at)) return;
						const key = compiler.classes.captureKey(symbol, declaration, item);
						const local = fn.localSymbol(compiler.classes.captureKey(key, node, declaration)) ?? this.startup?.localSymbol(symbol);
						if (local && (!ts.isFunctionDeclaration(target) || valueSymbol)) { captures.set(key, local); for (const { symbols } of pending) symbols.add(key); }
					});
					const called = this.directCalls.called(item, symbol) ?? target;
					if (called && (called !== target || ts.isFunctionDeclaration(target) && compiler.graph.functions.has(target))) enter(called);
				}
				compiler.classes.enterMethods(item, pairs, entered, enter);
				ts.forEachChild(item, visit);
			};
			for(const parameter of declaration.parameters)if(parameter.initializer)visit(parameter.initializer);
			visit(declaration.body);
			for (const read of reads) read();
			return captures;
		});
		if (captures.size + slots > CALL_SLOTS) try {
			fn.fail(node, 'Functions support at most 32 parameters and captured variables combined');
		} catch (error) {
			// The function can still run in place or receive its captures as arguments.
			throw Object.assign(error, { helper: helperKey(declaration) });
		}
		callee = compiler.makeFunction(declaration.name?.text ?? `callback_${compiler.functions.length}`);
		callee.componentContext = fn.componentContext;
		callee.classContext=lexicalClass;callee.classStatic=lexicalClass?fn.classStatic:undefined;
		callee.stateSymbols = fn.stateSymbols;
		callee.async = asyncModifier(declaration);
		callee.generator = !!declaration.asteriskToken;
		if(callee.generator){if(callee.async)fn.fail(declaration,'Async generators are not implemented yet');}
		callee.captureThis=captureThis;callee.receivesThis=receivesThis;
		callee.captureCount = captures.size+Number(captureThis);
		callee.captureSymbols = [...captures.keys()];
		const rest=parameters.findIndex(parameter=>parameter.dotDotDotToken);
		callee.restIndex=rest<0?255:callee.captureCount+Number(receivesThis)+rest;
		functions.set(declaration, callee);
		const heap = compiler.machineFields ?? compiler.typedHeap;
		callee.recordSignature = heap?.signatures.get(declaration);
		if (!receivesThis && !callee.generator) callee.parameterDispatch = compiler.classes?.parameterDispatch(declaration);
		if (callee.parameterDispatch && callee.captureCount && (captureThis || callee.recordSignature || !this.directCalls.has(declaration) ||
			callee.captureCount + parameters.length + callee.parameterDispatch.length > CALL_SLOTS)) {
			// An object of this function takes no selector. The class ID of the argument selects instead.
			compiler.closedCalls.add(selectorKey(declaration));
			throw compileAgain(compiler, 'A function with captured variables takes no selector');
		}
		const inputs = heap?.moduleViewPlans?.get(declaration)?.inputs;
		if (inputs?.size && !receivesThis && !callee.recordSignature && captures.size &&
			callee.captureSymbols.every(symbol => heap.moduleReceivers.get(declaration).has(symbol)) &&
			callee.captureCount + parameters.length + inputs.size + (callee.parameterDispatch?.length ?? 0) <= 32)
			callee.moduleInputs = [...inputs];
		callee.privateCallback = privateCallback(fn, declaration, callee, node);
		compiler.callables.push({ fn: callee.id, arity: callee.captureCount + Number(receivesThis) +
			(callee.privateCallback ? callee.privateCallback.count - 1 : 0) +
			(callee.moduleInputs?.length ?? 0) +
			(callee.recordSignature?.arity ?? parameters.length) + (callee.parameterDispatch?.length ?? 0) });
		compiler.callableQueue.push({ declaration, fn: callee, captures });
		if (callee.async || captures.size) this.use(fn, node);
		return callee;
	}
	bindLocalArrow(fn, declaration) {
		if (this.compiler.unusedModuleValues?.has(declaration) || this.directCalls.arrows.has(this.compiler.resolveSymbol(declaration.name))) return true;
		const plan = this.localArrows.get(declaration);
		if (!plan) {
			// An alias only inherits an already bound plan. A failed capture
			// proof at the original declaration keeps ordinary closure identity.
			const init = declaration.initializer;
			if (init && ts.isIdentifier(init)) {
				const directArrow = fn.local(init)?.directArrow;
				if (directArrow?.aliases.has(declaration)) {
					fn.bind(declaration.name, { mutable: false, directArrow });
					return true;
				}
			}
			const packed = namedPackedCallback(this.compiler, declaration);
			if (!packed) return false;
			for (const entry of packed) this.packedCallbacks.set(entry.argument, entry);
			return true;
		}
		const callee = plan.inline ? undefined : this.function(fn, plan.arrow, declaration);
		if (callee?.receivesThis || callee?.captureThis) return false;
		const prefix = [];
		if (callee?.captureCount) {
			// A non-escaping arrow can receive the existing cell handle in the
			// same prefix position a closure would use. Never snapshot its
			// contents: argument evaluation, nested calls and throws can expose
			// updates through a second closure. Keep future bindings indirect.
			for (const symbol of callee.captureSymbols) {
				const local = fn.localSymbol(symbol);
				if (local?.register === undefined) return false;
				if (this.copiedCaptures?.has(symbol)) {
					if (local.cell || local.mutable) return false;
				} else if (!local.cell || !local.mutable ||
					!localArrowCell(symbol.valueDeclaration, declaration, plan.owner)) return false;
				prefix.push(local.register);
			}
			callee.captureCount = 0;
		}
		this.use(fn, declaration);
		fn.bind(declaration.name, { mutable: false, directArrow: { callee, prefix, inline: plan.inline, aliases: plan.aliases } });
		return true;
	}
	capturePrefix(fn, callee, declaration, node) {
		return (callee.captureSymbols ?? []).map(symbol => {
			const local = fn.localSymbol(this.compiler.classes.captureKey(symbol, node, declaration));
			const copied = this.copiedCaptures?.has(symbol);
			if (!local || (copied ? local.cell || local.mutable : !local.cell))
				fn.fail(node, 'A callback capture must reference a lexical variable in the enclosing scope');
			return local.register;
		});
	}
	/** The same arguments, or undefined if this function cannot name one of the variables. */
	findPrefix(fn, callee, declaration, node) {
		const isNamed = callee.captureSymbols.every(symbol => {
			const local = fn.localSymbol(this.compiler.classes.captureKey(symbol, node, declaration));
			return local && (this.copiedCaptures?.has(symbol) ? !local.cell && !local.mutable : local.cell);
		});
		return isNamed ? this.capturePrefix(fn, callee, declaration, node) : undefined;
	}
	closure(fn, declaration, node = declaration) {
		this.use(fn, node);
		const callee = this.function(fn, declaration, node);
		const values = this.capturePrefix(fn, callee, declaration, node);
		if(callee.captureThis){const cell=fn.register(node);fn.emit(OP.CELL,cell,fn.thisRegister);values.push(cell);}
		fn.calls.add(callee.id); fn.callSites.push({ function: callee.id, node });
		return fn.callValues(OP.CLOSURE, callee.id, values, node);
	}
	await(fn, node) {
		this.use(fn, node);
		if (!fn.async) fn.fail(node, 'await requires an async function or the application entry');
		const value = fn.expression(node.expression), result = fn.register(node);
		fn.emit(OP.AWAIT, result, value); return result;
	}
	// AWAIT already performs PromiseResolve. For a private scalar wrapper
	// it also accounts for the temporary Promise slot and its scheduler
	// order, even when no allocation is needed. Never elide AWAIT itself.
	immediateScalarResolve(node) {
		if (!ts.isAwaitExpression(node.parent)
			|| node.parent.expression !== node) return false;
		if (!node.arguments.length) return true;
		const type = this.compiler.checker.getTypeAtLocation(node.arguments[0]);
		const scalar = ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined;
		return (type.isUnion() ? type.types : [type]).every(t =>
			numericRepresentation(t).like || (t.flags & scalar) !== 0 || this.compiler.primitiveLanguage.typeKind(t) !== 0);
	}
	construct(fn, node) {
		if (this.global(node.expression, 'Promise')) {
			this.use(fn, node);
			if (node.arguments?.length !== 1 || node.arguments.some(ts.isSpreadElement)) fn.fail(node, 'Promise requires one executor callback');
			const executor = fn.expression(node.arguments[0]), result = fn.register(node);
			fn.emit(OP.PROMISE_NEW, result, executor); return result;
		}
		if (this.global(node.expression, 'Date')) {
			this.use(fn, node);
			if (node.typeArguments?.length || (node.arguments?.length ?? 0) > 1 || node.arguments?.some(ts.isSpreadElement))
				fn.fail(node, 'Date supports no arguments or one millisecond timestamp/ISO string; use Date.UTC for calendar components');
			let time;
			if (!node.arguments?.length) { time = fn.register(node); fn.emit(OP.DATE_NOW, time); }
			else {
				const argument = node.arguments[0], value = fn.expression(argument), type = this.compiler.checker.getTypeAtLocation(argument);
				if (type.flags & ts.TypeFlags.StringLike) { time = fn.register(node); fn.emit(OP.DATE_PARSE, time, value); }
				else if (this.isDate(type)) { time = fn.register(node); fn.emit(OP.DATE_GET, time, value); }
				else { fn.assertType(argument, 'number'); time = value; }
			}
			const result = fn.register(node); fn.emit(OP.DATE_NEW, result, time); return result;
		}
	}
	call(fn, node) {
		const expression = node.expression, args = [...node.arguments];
		if (ts.isIdentifier(expression)) {
			for (const name of ['requestAnimationFrame', 'cancelAnimationFrame']) if (this.global(expression, name)) {
				// UVM35: an animation frame is a timer that waits for the host's next display frame.
				this.use(fn, node);
				if (args.length !== 1 || ts.isSpreadElement(args[0])) fn.fail(node, `${name} requires exactly one argument`);
				if (name === 'cancelAnimationFrame') {
					fn.emit(OP.CLEAR_TIMER, fn.expression(args[0])); return fn.loadConstant(null, node);
				}
				const callback = fn.expression(args[0]), result = fn.register(node);
				fn.emit(OP.SET_TIMER, result, callback, fn.loadConstant(0, node) | 2 << 16); return result;
			}
			for (const name of ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']) if (this.global(expression, name)) {
				this.use(fn, node);
				if (name.startsWith('clear')) {
					if (args.length !== 1) fn.fail(node, `${name} requires one timer ID`);
					fn.emit(OP.CLEAR_TIMER, fn.expression(args[0])); return fn.loadConstant(null, node);
				}
				if (args.length < 1 || args.length > 2) fn.fail(node, `${name} requires a callback and optional delay; callback arguments are not supported`);
				const callback = fn.expression(args[0]);
				if (args[1]) fn.assertType(args[1], 'number');
				const delay = args[1] ? fn.expression(args[1]) : fn.loadConstant(0, node), result = fn.register(node);
				fn.emit(OP.SET_TIMER, result, callback, delay | (name === 'setInterval' ? 1 << 16 : 0)); return result;
			}
			const local = fn.local(expression);
			if (local?.directArrow) return callLocalArrow(fn, node, local.directArrow);
			if (local && this.isCallable(this.compiler.checker.getTypeAtLocation(expression))) {
				this.use(fn, node);
				const direct = this.directCalls.calls.has(node) ? this.compiler.userCall(fn, node, true) : undefined;
				if (direct !== undefined) return direct;
				return this.compiler.libraryLanguage.invoke(fn,fn.expression(expression),args,node);
			}
		}
		if (!ts.isPropertyAccessExpression(expression)) return;
		const receiver = expression.expression, name = expression.name.text;
		if (this.global(receiver, 'Promise')) {
			this.use(fn, node);
			if(['all','race','allSettled','any'].includes(name)){
				if(args.length!==1||ts.isSpreadElement(args[0])||!this.compiler.libraryLanguage.array(this.compiler.checker.getTypeAtLocation(args[0])))fn.fail(node,`Promise.${name} requires one ordinary array; general iterables are unsupported`);
				return this.promiseOperation(fn,{all:2,race:3,allSettled:4,any:5}[name],[fn.expression(args[0])],node);
			}
			if (!['resolve', 'reject'].includes(name) || args.length > 1 || args.some(ts.isSpreadElement)) fn.fail(node, 'Unsupported Promise static operation');
			const value = args.length ? fn.expression(args[0]) : fn.implicitReturnValue(node);
			if (name === 'resolve' && this.immediateScalarResolve(node)) return value;
			const result = fn.register(node);
			fn.emit(name === 'resolve' ? OP.PROMISE_RESOLVE : OP.PROMISE_REJECT, result, value); return result;
		}
		if(this.isPromise(this.compiler.checker.getTypeAtLocation(receiver))){
			if(!['then','catch','finally'].includes(name)||args.length>(name==='then'?2:1)||args.some(ts.isSpreadElement))fn.fail(node,'Promise values support then(onFulfilled?, onRejected?), catch(onRejected?), and finally(onFinally?)');
			const promise=fn.expression(receiver),handlers=args.map(argument=>fn.expression(argument)),missing=()=>this.compiler.libraryLanguage.undefined(fn,node);
			if(name==='finally')return this.promiseOperation(fn,1,[promise,handlers[0]??missing()],node);
			return this.promiseOperation(fn,0,[promise,name==='catch'?missing():handlers[0]??missing(),name==='catch'?handlers[0]??missing():handlers[1]??missing()],node);
		}
		if (this.global(receiver, 'Date')) {
			this.use(fn, node);
			if (name === 'now' && !args.length) { const result = fn.register(node); fn.emit(OP.DATE_NOW, result); return result; }
			if (name === 'parse' && args.length === 1) {
				fn.assertType(args[0], 'string'); const value = fn.expression(args[0]), result = fn.register(node); fn.emit(OP.DATE_PARSE, result, value); return result;
			}
			if (name === 'UTC' && args.length >= 1 && args.length <= 7) {
				for (const argument of args) fn.assertType(argument, 'number');
				return fn.call(OP.DATE_UTC, 0, args, node);
			}
			fn.fail(node, 'Date supports now(), parse(ISO string), and UTC(year, month?, day?, hours?, minutes?, seconds?, milliseconds?)');
		}
		if (this.isDate(this.compiler.checker.getTypeAtLocation(receiver))) {
			this.use(fn, node);
			const methods = { getTime: 0, valueOf: 0, toISOString: 1, toJSON: 11, getUTCFullYear: 2, getUTCMonth: 3,
				getUTCDate: 4, getUTCDay: 5, getUTCHours: 6, getUTCMinutes: 7, getUTCSeconds: 8, getUTCMilliseconds: 9, getTimezoneOffset: 10 };
			if (args.length || !Object.hasOwn(methods, name)) fn.fail(node, 'Date values support getTime(), valueOf(), toISOString(), toJSON(), UTC getters, and getTimezoneOffset(); local timezone and mutation methods are unsupported');
			const date = fn.expression(receiver), result = fn.register(node); fn.emit(OP.DATE_GET, result, date, methods[name]); return result;
		}
	}
}
