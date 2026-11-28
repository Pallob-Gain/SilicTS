// uVM asynchronous language lowering. Project license not yet selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

const asyncModifier = node => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
const isFunction = node => ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const ancestor = (node, parent) => { for (let current = node; current; current = current.parent) if (current === parent) return true; return false; };
const owner = node => { for (let current = node.parent; current; current = current.parent) if (isFunction(current) || ts.isSourceFile(current)) return current; };

export class AsyncLanguage {
	constructor(compiler) {
		this.compiler = compiler;
		this.captured = new Set();
		this.scanCaptures(compiler.sourceFile);
	}
	scanCaptures(root) {
		const reachable = new Set();
		const visit = node => {
			// Declaring an unused helper does not materialize its environment.
			if (ts.isFunctionDeclaration(node)) return;
			if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
				const fn = this.compiler.graph.functionDeclaration(node);
				if (fn && this.compiler.graph.functions.has(fn) && !reachable.has(fn)) {
					reachable.add(fn); visit(fn.body);
				}
			}
			if (ts.isIdentifier(node)) {
				const symbol = this.compiler.checker.getSymbolAtLocation(node), declaration = symbol?.valueDeclaration;
				if (declaration && (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration)) && owner(declaration) !== owner(node))
					this.captured.add(symbol);
			}
			ts.forEachChild(node, visit);
		};
		visit(root);
	}
	use(fn, node) {
		if (fn.pure) fn.fail(node, 'Reactive bindings cannot use timers, promises, closures, or clocks');
		this.compiler.minimumVersion = Math.max(this.compiler.minimumVersion, 10);
		fn.effectful = true;
	}
	global(node, name) {
		if (!ts.isIdentifier(node) || node.text !== name) return false;
		const symbol = this.compiler.checker.getSymbolAtLocation(node);
		if (name === 'undefined' && symbol && !symbol.declarations?.length) return true;
		return !!symbol?.declarations?.length && symbol.declarations.every(item => item.getSourceFile().isDeclarationFile);
	}
	isPromise(type) { return type.getSymbol()?.name === 'Promise' && type.getSymbol()?.declarations?.every(node => node.getSourceFile().isDeclarationFile); }
	isDate(type) { return type.getSymbol()?.name === 'Date' && type.getSymbol()?.declarations?.every(node => node.getSourceFile().isDeclarationFile); }
	isCallable(type) { return this.compiler.checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0; }
	staticSetup(node, seen = new Set()) {
		if (this.compiler.staticShape(node) || this.compiler.resourceCall(node) ||
			this.compiler.isApiCall(node, '@uvm/core', 'state') || this.compiler.isApiCall(node, '@uvm/ui', 'state')) return true;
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
		for (const statement of statements) if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				const symbol = this.compiler.checker.getSymbolAtLocation(declaration.name);
				if (!this.captured.has(symbol) || !ts.isIdentifier(declaration.name)) continue;
				// Resource declarations and inert configuration remain compile-time values.
				const init = declaration.initializer;
				if (fn === this.startup && (statement.declarationList.flags & ts.NodeFlags.Const) && this.staticSetup(init)) continue;
				this.use(fn, declaration);
				const register = fn.register(declaration);
				fn.emit(OP.CELL, register, 65535);
				fn.bind(declaration.name, { register, cell: true, mutable: !(statement.declarationList.flags & ts.NodeFlags.Const) });
			}
		}
	}
	function(fn, declaration, node = declaration) {
		const compiler = this.compiler;
		const functions = fn.componentContext?.callables ?? compiler.callableFunctions;
		let callee = functions.get(declaration);
		if (callee) return callee;
		if (!declaration.body || declaration.typeParameters?.length || declaration.asteriskToken ||
			declaration.modifiers?.some(modifier => ![ts.SyntaxKind.AsyncKeyword, ts.SyntaxKind.ExportKeyword].includes(modifier.kind)))
			fn.fail(declaration, 'Callbacks require a function body without generic parameters or generators');
		for (const parameter of declaration.parameters) if (!ts.isIdentifier(parameter.name) || parameter.dotDotDotToken || parameter.initializer || parameter.questionToken)
			fn.fail(parameter, 'Callback parameters require simple names without defaults, rest, or destructuring');
		const captures = new Map(), visitedFunctions = new Set([declaration]);
		const visit = item => {
			if (ts.isIdentifier(item)) {
				const symbol = compiler.checker.getSymbolAtLocation(item), target = symbol?.valueDeclaration;
				if (target && !ancestor(target, declaration)) {
					const local = fn.localSymbol(symbol) ?? this.startup?.localSymbol(symbol);
					if (local) captures.set(symbol, local);
				}
				if (target && ts.isFunctionDeclaration(target) && compiler.graph.functions.has(target) && !visitedFunctions.has(target)) {
					visitedFunctions.add(target); visit(target.body);
				}
			}
			ts.forEachChild(item, visit);
		};
		visit(declaration.body);
		if (captures.size + declaration.parameters.length > 32) fn.fail(node, 'Functions support at most 32 parameters and captured variables combined');
		callee = compiler.makeFunction(declaration.name?.text ?? `callback_${compiler.functions.length}`);
		callee.componentContext = fn.componentContext;
		callee.stateSymbols = fn.stateSymbols;
		callee.async = asyncModifier(declaration);
		callee.captureCount = captures.size;
		callee.captureSymbols = [...captures.keys()];
		functions.set(declaration, callee);
		compiler.callables.push({ fn: callee.id, arity: captures.size + declaration.parameters.length });
		compiler.callableQueue.push({ declaration, fn: callee, captures });
		if (callee.async || captures.size) this.use(fn, node);
		return callee;
	}
	closure(fn, declaration, node = declaration) {
		this.use(fn, node);
		const callee = this.function(fn, declaration, node);
		const values = (callee.captureSymbols ?? []).map(symbol => {
			const local = fn.localSymbol(symbol);
			if (!local?.cell) fn.fail(node, 'A callback capture must reference a lexical variable in the enclosing scope');
			return local.register;
		});
		fn.calls.add(callee.id); fn.callSites.push({ function: callee.id, node });
		return fn.callValues(OP.CLOSURE, callee.id, values, node);
	}
	await(fn, node) {
		this.use(fn, node);
		if (!fn.async) fn.fail(node, 'await requires an async function or the application entry');
		const value = fn.expression(node.expression), result = fn.register(node);
		fn.emit(OP.AWAIT, result, value); return result;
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
			if (local && this.isCallable(this.compiler.checker.getTypeAtLocation(expression))) {
				this.use(fn, node);
				return fn.call(OP.INVOKE, fn.expression(expression), args, node);
			}
		}
		if (!ts.isPropertyAccessExpression(expression) || expression.questionDotToken) return;
		const receiver = expression.expression, name = expression.name.text;
		if (this.global(receiver, 'Promise')) {
			this.use(fn, node);
			if (!['resolve', 'reject'].includes(name) || args.length > 1) fn.fail(node, 'Promise supports resolve(value), reject(reason), and constructor executors');
			const value = args.length ? fn.expression(args[0]) : fn.loadConstant(null, node), result = fn.register(node);
			fn.emit(name === 'resolve' ? OP.PROMISE_RESOLVE : OP.PROMISE_REJECT, result, value); return result;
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
