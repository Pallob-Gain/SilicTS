// SilicTS receiver-aware iterator protocols and abrupt completion cleanup. No project license selected.
import ts from 'typescript';
import { OP, REP } from './opcodes.mjs';
import { VALUE } from './library.mjs';
import { postfixWord, reduceWord } from './iterator-words.mjs';

// The block of a loop. Its labels do not change what it iterates over.
const container = loop => ts.isLabeledStatement(loop.parent) ? container(loop.parent) : loop.parent;

// Built-ins that can store a key which no source text names.
const KEY_WRITERS = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf', '__proto__', 'getOwnPropertySymbols', 'getOwnPropertyDescriptors', 'ownKeys']);

export const ITERATION = Object.freeze({ IS_OBJECT:220, IS_CALLABLE:221, TYPE_ERROR:222 });
export class IteratorLanguage {
	constructor(compiler) {
		this.compiler=compiler;this.protocols=false;
		// Whether a list, table, text or view can have an iterator of its own.
		this.replaceable = false;
		this.privateLoops = new WeakMap();
		this.inlineSources = new WeakMap();
		this.guardedSources = new WeakMap();
		const visit=node=>{
			// Declarations have no evaluation effects until reached. Reuse capture analysis,
			// including aliases/defaults/callbacks; keep expressions and methods conservative.
			if(ts.isFunctionDeclaration(node)&&!compiler.asyncLanguage.reachableFunctions.has(node))return;
			if(compiler.unusedClassMembers?.has(node)||compiler.unusedClasses?.has(node))return;
			if(node.asteriskToken&&(ts.isFunctionDeclaration(node)||ts.isFunctionExpression(node)||ts.isMethodDeclaration(node)))this.protocols=true;
			if(ts.isPropertyAccessExpression(node)&&['iterator','asyncIterator'].includes(node.name.text)&&compiler.libraryLanguage.global(node.expression,'Symbol')){
				this.protocols=true;
				if (!this.isMember(node)) this.replaceable = true;
			}
			if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && KEY_WRITERS.has(node.text)) this.replaceable = true;
			if (ts.isForOfStatement(node)) {
				const proof = this.privateIterator(node);
				if (proof) {
					this.planSteps(node, proof);
					// A non-inlined sync source still needs the full protocol.
					if (!proof.sync || this.inlineSources.has(proof.source)) this.privateLoops.set(node, proof);
				}
			}
			ts.forEachChild(node,visit);
		};
		for(const source of compiler.graph.files)visit(source);
	}
	get lib(){return this.compiler.libraryLanguage;}
	/** Whether a Symbol.iterator only names a member of a new object or class, or reads one. */
	isMember(key) {
		const owner = key.parent;
		return ts.isComputedPropertyName(owner) || ts.isElementAccessExpression(owner) && owner.argumentExpression === key &&
			!ts.isAssignmentTarget(owner) && !ts.isDeleteExpression(owner.parent);
	}
	/**
	 * Whether a value of this type always has its built-in iterator. A script
	 * can pass anything for its types, and an Iterator can be an object of the
	 * program.
	 */
	isBuiltin(node, type) {
		return !this.replaceable && !(node.flags & ts.NodeFlags.JavaScriptFile) && this.builtinType(type) &&
			this.compiler.collectionLanguage.kind(type) !== 'iterator';
	}
	use(fn,node){this.lib.use(fn,node);}
	symbol(fn,id,node){this.use(fn,node);return fn.loadConstant({symbol:id},node);}
	operation(fn,op,args,node){this.use(fn,node);return this.lib.op(fn,op,args,node,false);}
	throwType(fn,message,node){fn.emit(OP.THROW,this.operation(fn,ITERATION.TYPE_ERROR,[fn.loadConstant(message,node)],node));}
	require(fn,value,op,message,node,adapter){
		const valid=this.operation(fn,op,[value],node),bad=fn.emit(OP.JUMP_FALSE,valid),done=fn.emit(OP.JUMP);
		fn.patch(bad);
		if (adapter) this.delaySyncFailure(fn, adapter, node, true);
		this.throwType(fn,message,node);fn.patch(done);
	}
	invoke(fn,method,receiver,args,node){return fn.callValues(OP.INVOKE_METHOD,method,[receiver,...args],node);}
	method(fn,receiver,key,node){return this.lib.get(fn,receiver,key,node);}
	nullish(fn,value,node){return this.lib.op(fn,33,[value],node,false);}
	isMode(fn,record,mode,node){const result=fn.register(node);fn.emit(OP.EQ,result,record.mode,fn.loadConstant(mode,node));return result;}
	builtinType(type){
		const collection=this.compiler.collectionLanguage,kind=collection.kind(type),buffer=this.compiler.bufferLanguage.kind(type);
		return ['map','set','iterator'].includes(kind)||this.lib.array(type)||this.lib.string(type)||(buffer>=0&&buffer<9)||[10,12].includes(buffer);
	}
	// A private source feeds one loop or two direct sibling loops of
	// the same kind. Keep the actual iterator whenever return() might
	// be observable, or a method can expose its receiver.
	privateIterator(node) {
		let source = node.expression, block = container(node);
		// Follow a chain only when each binding feeds exactly the next one.
		// Strictly earlier declarations exclude cycles and premature reads.
		for (;;) {
			while (ts.isParenthesizedExpression(source) || ts.isSatisfiesExpression(source)) source = source.expression;
			if (!ts.isIdentifier(source)) break;
			const symbol = this.compiler.resolveSymbol(source), decl = symbol?.valueDeclaration;
			if (symbol?.declarations?.length !== 1 || !decl || !ts.isVariableDeclaration(decl) ||
				!ts.isIdentifier(decl.name) || !decl.initializer || !ts.isVariableDeclarationList(decl.parent) ||
				!(decl.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(decl.parent.parent) ||
				!ts.isBlock(decl.parent.parent.parent) || decl.end > source.pos) return;
			// Include shorthand properties, captured reads and nested writes.
			// False positives for shadowed names simply keep full dispatch.
			block = decl.parent.parent.parent;
			let siblings = 0;
			const otherUse = child => {
				if (!ts.isIdentifier(child) || child.text !== source.text || child === decl.name || child === source)
					return ts.forEachChild(child, otherUse);
				// Both loops must independently find this same proof. Do not
				// erase a source used through a second alias or another activation.
				const loop = child.parent;
				return source !== node.expression || container(node) !== block || !ts.isForOfStatement(loop) ||
					!!loop.awaitModifier !== !!node.awaitModifier || loop.expression !== child || container(loop) !== block || child.pos < decl.end ||
					this.compiler.resolveSymbol(child) !== symbol || ++siblings > 1;
			};
			if (otherUse(block)) return;
			source = decl.initializer;
		}
		if (!ts.isObjectLiteralExpression(source) || source.properties.length !== 1) return;
		const factory = source.properties[0];
		if (!ts.isMethodDeclaration(factory) || factory.modifiers?.length || factory.asteriskToken ||
			factory.parameters.length || !factory.body || !ts.isComputedPropertyName(factory.name)) return;
		const key = factory.name.expression;
		if (!ts.isPropertyAccessExpression(key) || key.questionDotToken ||
			!ts.isIdentifier(key.expression) || !this.lib.global(key.expression, 'Symbol')) return;
		const sync = key.name.text === 'iterator';
		if (!sync && (!node.awaitModifier || key.name.text !== 'asyncIterator')) return;
		const statements = factory.body.statements, ret = statements.at(-1);
		// An iterator may keep private state in the factory. Execute those
		// declarations once in their original scope, even for an empty loop.
		if (!ret || !ts.isReturnStatement(ret) || !ret.expression || !ts.isObjectLiteralExpression(ret.expression) ||
			!statements.slice(0, -1).every(ts.isVariableStatement)) return;
		let next, close = false;
		for (const field of ret.expression.properties) {
			if (!field.name || !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) return;
			if (field.name.text === 'return' && !close) {
				close = true;
				continue;
			}
			if (field.name.text !== 'next' || next) return;
			if (ts.isMethodDeclaration(field)) next = field;
			else if (ts.isPropertyAssignment(field) && ts.isArrowFunction(field.initializer)) next = field.initializer;
			else return;
		}
		if (!next?.body || next.asteriskToken || next.parameters.length || next.typeParameters?.length) return;
		const asyncNext = !!next.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
		if (asyncNext === sync) return;
		const exposesReceiver = child => child.kind === ts.SyntaxKind.ThisKeyword || child.kind === ts.SyntaxKind.SuperKeyword ||
			(ts.isIdentifier(child) && child.text === 'arguments') || ts.forEachChild(child, exposesReceiver);
		close ||= !!exposesReceiver(next.body);
		// A sequence of guarded literal returns followed by a final literal
		// return always fulfills with an object and a real boolean done flag.
		// Other bodies keep result checks, including getters and thenables.
		const steps = [];
		let plain = true, before = [], suspension;
		const result = (expression, guard, inside = []) => {
			while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
			if (!ts.isObjectLiteralExpression(expression)) return false;
			const fields = expression.properties;
			if (fields.length < 1 || fields.length > 2 || !fields.every(p =>
				(ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) ||
				(ts.isShorthandPropertyAssignment(p) && p.name.text === 'value' && !p.objectAssignmentInitializer))) return false;
			const done = fields.find(p => p.name.text === 'done')?.initializer;
			const field = fields.find(p => p.name.text === 'value');
			// resolveSymbol follows the shorthand's lexical binding.
			const shorthand = field && ts.isShorthandPropertyAssignment(field);
			const value = shorthand ? field.name : field?.initializer;
			if (fields.length !== Number(!!done) + Number(!!value)) return false;
			if (done && ![ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(done.kind)) return false;
			const complete = done?.kind === ts.SyntaxKind.TrueKeyword;
			if (!complete && !value) return false;
			// IterationResult permits {value} and {done:true}. Only inline
			// the implicit false. A real object still needs its normal lookup.
			if (!done || shorthand) plain = false;
			steps.push({ before, guard, inside, done: complete, value });
			before = [];
			return true;
		};
		// A final conditional or if/else becomes two ordered steps. Evaluate
		// only the chosen expression, always before the await.
		const returned = (expression, guard, inside = []) => {
			while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
			if (guard) return result(expression, guard, inside);
			// Locals in the final block must run once, before a conditional.
			for (const declaration of inside) before.push(declaration);
			if (ts.isConditionalExpression(expression))
				return result(expression.whenTrue, expression.condition) && result(expression.whenFalse);
			return result(expression);
		};
		const branch = (statement, guard) => {
			let inside;
			if (ts.isBlock(statement)) {
				inside = statement.statements.slice(0, -1);
				if (!inside.every(ts.isVariableStatement)) return false;
				statement = statement.statements.at(-1);
			}
			return !!statement && ts.isReturnStatement(statement) && !!statement.expression && returned(statement.expression, guard, inside);
		};
		const literalResults = ts.isBlock(next.body)
			? next.body.statements.length > 0 && next.body.statements.every((statement, i, all) => {
				const last = i === all.length - 1;
				if (!last && ts.isVariableStatement(statement)) { before.push(statement); return true; }
				if (!ts.isIfStatement(statement)) return last && branch(statement);
				const arm = statement.thenStatement;
				if (!last && !suspension && !statement.elseStatement && ts.isExpressionStatement(arm) &&
					ts.isAwaitExpression(arm.expression)) {
					suspension = { condition: statement.expression, awaited: arm.expression, position: steps.length };
					return true;
				}
				return branch(arm, statement.expression) &&
					(last ? !!statement.elseStatement && branch(statement.elseStatement) : !statement.elseStatement);
			})
			: returned(next.body);
		// An unproven declaration keeps the original checked result path.
		const plainResult = literalResults && plain && steps.every(step => !step.before.length && !step.inside.length);
		return { sync, literalResults, plainResult, source, block, steps, close, next, suspension,
			setup: statements.slice(0, -1) };
	}
	// Inline only private steps proven unable to suspend or reject.
	// Calls, properties and unsupported conversions stay inside the
	// original method, including on the guarded async suspension edge.
	planSteps(node, proof) {
		if (!proof.literalResults || proof.close || proof.steps.length > 8) return;
		const { source, block, steps, setup, suspension } = proof;
		let owner = block;
		while (owner && !ts.isFunctionLike(owner) && !ts.isClassLike(owner)) owner = owner.parent;
		if (!owner || !ts.isFunctionLike(owner) ||
			(node.awaitModifier && !owner.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))) return;
		for (let parent = node.parent; parent !== block; parent = parent.parent) {
			if (!parent || ts.isFunctionLike(parent) || ts.isClassLike(parent)) return;
		}
		const captures = new Set(), privateLocals = new Set(), writes = new Set();
		const { bindings, kinds, conversions } = this.compiler.machine.report;
		const word = type => type === 'i32' || type === 'int';
		const numeric = type => word(type) || type === 'f32' || type === 'f64';
		const sourceKind = expr => kinds.get(expr) ?? (ts.isIdentifier(expr) &&
			ts.isShorthandPropertyAssignment(expr.parent) ?
			bindings.get(this.compiler.resolveSymbol(expr)?.valueDeclaration) : undefined);
		const width = expr => conversions.get(expr)?.to ?? sourceKind(expr);
		const scalar = expr => numeric(sourceKind(expr)) && numeric(width(expr));
		const local = (id, write = false) => {
			if (!ts.isIdentifier(id)) return false;
			const symbol = this.compiler.resolveSymbol(id), decl = symbol?.valueDeclaration;
			// A required numeric argument already belongs to this async
			// activation. Keep a live cell if another callback can change it.
			if (decl && ts.isParameter(decl) && decl.parent === owner && ts.isIdentifier(decl.name) &&
				word(bindings.get(decl)) && !decl.questionToken &&
				!decl.initializer && !decl.dotDotDotToken) {
				captures.add(symbol);
				if (write) writes.add(symbol);
				return true;
			}
			if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) ||
				!ts.isVariableStatement(decl.parent.parent) ||
				(!privateLocals.has(symbol) && (decl.parent.parent.parent !== block ||
					decl.end > source.pos || !decl.initializer || !ts.isNumericLiteral(decl.initializer))) ||
				!(decl.parent.flags & (write ? ts.NodeFlags.Let : ts.NodeFlags.Let | ts.NodeFlags.Const)) ||
				!word(bindings.get(decl))) return false;
			captures.add(symbol);
			if (write) writes.add(symbol);
			return true;
		};
		const k = ts.SyntaxKind;
		// Bound total expansion even when several guards have boolean trees.
		let budget = 48;
		const number = expr => {
			if (--budget < 0) return false;
			if (ts.isParenthesizedExpression(expr)) return number(expr.expression);
			// Never hoist a trap across the rejected-promise boundary.
			if (!scalar(expr)) return false;
			if (ts.isNumericLiteral(expr)) return true;
			if (ts.isIdentifier(expr)) return local(expr);
			if (ts.isPrefixUnaryExpression(expr) && [k.TildeToken, k.PlusToken, k.MinusToken].includes(expr.operator))
				return number(expr.operand);
			if (ts.isPrefixUnaryExpression(expr) || ts.isPostfixUnaryExpression(expr))
				return [k.PlusPlusToken, k.MinusMinusToken].includes(expr.operator) && local(expr.operand, true);
			if (!ts.isBinaryExpression(expr)) return false;
			const op = expr.operatorToken.kind;
			if (op === k.SlashToken || op === k.PercentToken) {
				// A positive, representable integer literal rules out both
				// division by zero and the signed MIN / -1 trap.
				if (!ts.isNumericLiteral(expr.right) || !Number.isSafeInteger(Number(expr.right.text)) ||
					Number(expr.right.text) <= 0 || Number(expr.right.text) > 0x7fffffff) return false;
			} else if (![k.PlusToken, k.MinusToken, k.AsteriskToken, k.AsteriskAsteriskToken,
				k.AmpersandToken, k.BarToken, k.CaretToken].includes(op)) return false;
			return number(expr.left) && number(expr.right);
		};
		const predicate = (expr, guard) => {
			if (--budget < 0) return false;
			if (ts.isParenthesizedExpression(expr)) return predicate(expr.expression, guard);
			if (!guard && (expr.kind === k.TrueKeyword || expr.kind === k.FalseKeyword)) return true;
			if (!guard && ts.isPrefixUnaryExpression(expr) && expr.operator === k.ExclamationToken)
				return number(expr.operand) || predicate(expr.operand, false);
			if (!ts.isBinaryExpression(expr)) return false;
			const op = expr.operatorToken.kind;
			if (guard && (op === k.AmpersandAmpersandToken || op === k.BarBarToken))
				return predicate(expr.left, true) && predicate(expr.right, true);
			return [k.EqualsEqualsEqualsToken, k.ExclamationEqualsEqualsToken, k.LessThanToken,
				k.LessThanEqualsToken, k.GreaterThanToken, k.GreaterThanEqualsToken].includes(op) &&
				number(expr.left) && number(expr.right);
		};
		// Register each symbol only after checking its initializer. Only
		// factory state can be mutable. Step locals are recreated on each call.
		const declarations = (statements, factory = false) => {
			for (const statement of statements) {
				const list = statement.declarationList;
				if (!(list.flags & (factory ? ts.NodeFlags.Let | ts.NodeFlags.Const : ts.NodeFlags.Const)) ||
					(list.flags & ts.NodeFlags.Using)) return false;
				for (const decl of list.declarations) {
					if (!ts.isIdentifier(decl.name) || !decl.initializer || !number(decl.initializer) ||
						!word(bindings.get(decl))) return false;
					const symbol = this.compiler.resolveSymbol(decl.name);
					if (!symbol || symbol.declarations?.length !== 1 || symbol.valueDeclaration !== decl) return false;
					privateLocals.add(symbol);
				}
			}
			return true;
		};
		if (!declarations(setup, true)) return;
		let yieldsBoolean, yieldedKind;
		for (const step of steps) {
			const { before, guard, inside, done, value } = step;
			if (!declarations(before) || (guard && !predicate(guard, true)) || !declarations(inside)) return;
			if (done && (!value || (ts.isIdentifier(value) && this.lib.global(value, 'undefined')))) {
				step.value = undefined;
				continue;
			}
			const boolean = !!(this.compiler.checker.getTypeAtLocation(value).flags & ts.TypeFlags.BooleanLike);
			if (!(boolean ? predicate(value, false) : number(value))) return;
			if (!done) {
				if (yieldsBoolean !== undefined && yieldsBoolean !== boolean) return;
				yieldsBoolean = boolean;
				if (!boolean) {
					const type = width(value) ?? width(ts.skipParentheses(value));
					if (!numeric(type)) return;
					const kind = this.compiler.machine.kind(type);
					if (kind < 0 || yieldedKind !== undefined && yieldedKind !== kind) return;
					yieldedKind = kind;
				}
			}
		}
		// Preserve cells shared with any other callable, including shorthand
		// properties and callbacks scheduled between two steps.
		const shared = symbol => {
			const elsewhere = (child, nested = false) => {
				if (child === source) return false;
				if (nested && ts.isIdentifier(child) && child.text === symbol.name) return true;
				const inside = nested || ts.isFunctionLike(child) || ts.isClassLike(child);
				return ts.forEachChild(child, item => elsewhere(item, inside));
			};
			const scope = ts.isParameter(symbol.valueDeclaration) ? owner : block;
			return ts.forEachChild(scope, child => elsewhere(child));
		};
		const plan = { sync: proof.sync, steps, setup, yieldsBoolean, yieldedKind };
		if (suspension) {
			// If the first conjunct can be true, invoke the original async
			// method. It owns all possible suspension, rejection and effects.
			// Only already initialized scalar reads and literal comparisons
			// may be repeated on that path.
			if (setup.length || !proof.plainResult || steps.length > 4) return;
			const test = ts.skipParentheses(suspension.condition);
			const gate = ts.isBinaryExpression(test) && test.operatorToken.kind === k.AmpersandAmpersandToken
				? ts.skipParentheses(test.left) : test;
			const inert = expr => ts.isNumericLiteral(expr) || ts.isIdentifier(expr) && local(expr);
			const comparison = expr => expr && ts.isBinaryExpression(expr) && inert(expr.left) && inert(expr.right);
			if (!comparison(gate) || !predicate(gate, true) ||
				!steps.slice(0, suspension.position).every(step => comparison(step.guard))) return;
			plan.gate = gate;
			plan.guardedStep = steps[suspension.position];
			// A second short-circuit test can also skip the call if it is an
			// initialized boolean binding. Keep every other RHS in next().
			const flag = gate !== test && ts.skipParentheses(test.right);
			const localFlag = () => {
				if (!ts.isIdentifier(flag) || !(this.compiler.checker.getTypeAtLocation(flag).flags & ts.TypeFlags.BooleanLike))
					return false;
				const symbol = this.compiler.resolveSymbol(flag), decl = symbol?.valueDeclaration;
				if (!decl?.name || !ts.isIdentifier(decl.name)) return false;
				const parameter = ts.isParameter(decl) && decl.parent === owner &&
					!decl.initializer && !decl.questionToken && !decl.dotDotDotToken;
				const constant = ts.isVariableDeclaration(decl) && decl.initializer && decl.end <= source.pos &&
					(decl.parent.flags & ts.NodeFlags.Const) && ts.isVariableStatement(decl.parent.parent) &&
					decl.parent.parent.parent === block;
				if (!parameter && !constant) return false;
				captures.add(symbol);
				return true;
			};
			// Only scalar result expressions can write these bindings. The
			// awaited expression must neither update them nor retain a nested
			// observer. Rejection then leaves their pre-call values intact.
			const observed = child => ts.isIdentifier(child) && captures.has(this.compiler.resolveSymbol(child)) ||
				ts.forEachChild(child, observed);
			if (!writes.size || (flag && !localFlag()) || observed(suspension.awaited) || [...captures].some(shared)) {
				this.guardedSources.set(source, plan);
				return;
			}
			plan.flag = flag;
			plan.direct = { next: proof.next, captures, writes };
		}
		this.inlineSources.set(source, plan);
		for (const symbol of privateLocals) this.compiler.asyncLanguage.captured.delete(symbol);
		for (const symbol of captures) {
			if (!privateLocals.has(symbol) && (plan.direct || !shared(symbol))) this.compiler.asyncLanguage.captured.delete(symbol);
		}
	}
	// A fresh receiver with no observable identity, return() or setup can
	// call its original async method directly. Only the suspension edge
	// needs cell handles. They die after copying back the private writes.
	directAsyncStep(fn, node, { next, captures, writes }) {
		const language = this.compiler.asyncLanguage;
		const cells = new Map(), updates = [];
		for (const symbol of captures) {
			const local = fn.localSymbol(symbol), cell = fn.register(node);
			fn.emit(OP.CELL, cell, local.register, 0, node);
			cells.set(symbol, { register: cell, mutable: local.mutable, cell: true });
			if (writes.has(symbol)) updates.push({ cell, register: local.register });
		}
		fn.scopes.push(cells);
		const callee = language.function(fn, next);
		const prefix = language.capturePrefix(fn, callee, next, next);
		fn.scopes.pop();
		callee.captureCount = 0;
		fn.calls.add(callee.id);
		fn.callSites.push({ function: callee.id, node });
		const pending = fn.callValues(OP.ASYNC_CALL, callee.id, prefix, node), result = fn.register(node);
		fn.emit(OP.AWAIT, result, pending, 0, node);
		for (const { cell, register } of updates) {
			const raw = fn.register(node);
			fn.emit(OP.CELL_GET, raw, cell, 0, node);
			// local() admits writes only to int/i32. Check the actual
			// value at this join so the ready path retains a scalar slot.
			fn.emit(OP.UNBOX, register, raw, REP.I32, node);
		}
		return result;
	}
	inlineLoop(fn, node, { sync, steps, setup, yieldsBoolean, yieldedKind = 6, gate, flag, guardedStep }, checkedStep) {
		// enumerate() owns a fresh lexical scope. Initialize the private
		// iterator state here, before the loop's back edge and first await.
		for (const statement of setup) fn.variables(statement.declarationList);
		const immediate = sync && !node.awaitModifier;
		const value = fn.register(node), ready = [], exits = [];
		const start = fn.instructions.length;
		// A two-way result already has a boolean discriminator. Keep that
		// exact comparison across suspension, even if peers change its inputs.
		const useTest = !immediate && !guardedStep && steps.length === 2 &&
			steps[0].guard && steps[0].done !== steps[1].done;
		let done = immediate || useTest ? undefined : fn.register(node), resumed;
		const scalarItem = !fn.fixedRegisters && (yieldsBoolean || yieldedKind === 6);
		const reduce = scalarItem && !yieldsBoolean ? () => reduceWord(fn, node, value) : undefined;
		for (const step of steps) {
			if (step === guardedStep) {
				const fast = fn.emit(OP.JUMP_FALSE, fn.condition(gate));
				const skip = flag && fn.emit(OP.JUMP_FALSE, fn.condition(flag));
				fn.emit(OP.MOVE, value, checkedStep(exits));
				resumed = fn.emit(OP.JUMP);
				fn.patch(fast);
				if (flag) fn.patch(skip);
			}
			for (const statement of step.before) fn.variables(statement.declarationList);
			const test = step.guard && fn.condition(step.guard);
			const skip = step.guard && fn.emit(OP.JUMP_FALSE, test);
			if (useTest && step.guard) done = test;
			for (const statement of step.inside) fn.variables(statement.declarationList);
			if (!immediate && !useTest) fn.emit(OP.CONST, done, this.compiler.constant(step.done, node));
			// Snapshot the yield before suspension. Evaluate a final value for
			// effects but publish the same scalar kind on every incoming path.
			if (step.done) {
				if (step.value) fn.discardExpression(step.value);
				if (immediate) exits.push(fn.emit(OP.JUMP));
				else fn.emit(OP.CONST, value, this.compiler.constant(yieldsBoolean ? false : yieldedKind === 0 ? 0 : { primitive: yieldedKind, bits: '0' }, node));
			} else if (!postfixWord(fn, value, step.value)) fn.emit(OP.MOVE, value, fn.expression(step.value));
			if (step.guard) {
				if (!immediate || !step.done) ready.push(fn.emit(OP.JUMP));
				fn.patch(skip);
			}
		}
		for (const jump of ready) fn.patch(jump);
		if (immediate) return { record: { noClose: true }, start, value, exits, scalarItem, reduce };
		// A boolean always resumes unchanged. Keep its native type across
		// the checkpoint instead of branching on an opaque await result.
		if (sync && node.awaitModifier) this.awaitPair(fn, value, done, node);
		else if (!sync) fn.emit(OP.AWAIT, fn.register(node), done, 0, node);
		if (useTest && !steps[0].done) exits.push(fn.emit(OP.JUMP_FALSE, done));
		else {
			const enter = fn.emit(OP.JUMP_FALSE, done);
			exits.push(fn.emit(OP.JUMP));
			fn.patch(enter);
		}
		if (resumed !== undefined) fn.patch(resumed); // The original method already supplied its await.
		// AsyncFromSync still queues one close job for an absent return().
		const record = sync && node.awaitModifier ? { builtin: true, awaiting: true } : { noClose: true };
		return { record, start, value, exits, scalarItem, reduce };
	}
	privateLoop(fn, node, source, proof) {
		this.use(fn, node);
		const plan = this.inlineSources.get(proof.source);
		if (plan && !plan.direct) return this.inlineLoop(fn, node, plan);
		const own = (object, key) => this.lib.op(fn, VALUE.GET, [object, key], node, false);
		let iterator, next;
		if (!plan) {
			const method = own(source, this.symbol(fn, 2, node));
			iterator = this.invoke(fn, method, source, [], node);
			next = own(iterator, fn.loadConstant('next', node));
		}
		const doneKey = proof.plainResult ? undefined : fn.loadConstant('done', node);
		const valueKey = plan ? undefined : fn.loadConstant('value', node);
		const checkedStep = exits => {
			// Keep one real await per step, including completion and rejection.
			// A true async iterator never awaits its result.value a second time.
			let result;
			if (plan) result = this.directAsyncStep(fn, node, plan.direct);
			else {
				const pending = this.invoke(fn, next, iterator, [], node);
				result = fn.register(node);
				fn.emit(OP.AWAIT, result, pending);
			}
			if (!proof.plainResult) this.require(fn, result, ITERATION.IS_OBJECT, 'Iterator next must return an object', node);
			let done;
			if (proof.plainResult) {
				done = fn.register(node);
				fn.emit(OP.FIELD_GET, done, result, (12 << 16) | this.compiler.constant('done', node), node);
			} else {
				done = this.lib.truthy(fn, this.lib.get(fn, result, doneKey, node), node);
			}
			const enter = fn.emit(OP.JUMP_FALSE, done);
			exits.push(fn.emit(OP.JUMP));
			fn.patch(enter);
			if (plan) {
				const value = fn.register(node), kind = plan.yieldsBoolean ? 12 : plan.yieldedKind || 10;
				fn.emit(OP.FIELD_GET, value, result, (kind << 16) | this.compiler.constant('value', node), node);
				return value;
			}
			return proof.plainResult ? own(result, valueKey) : this.lib.get(fn, result, valueKey, node);
		};
		const guarded = plan ?? this.guardedSources.get(proof.source);
		if (guarded) return this.inlineLoop(fn, node, guarded, checkedStep);
		const start = fn.instructions.length, exits = [], value = checkedStep(exits);
		const record = proof.close ? { iterator, awaiting: true, knownAsync: true } : { noClose: true };
		return { record, start, exits, value };
	}
	prepare(fn,source,node,awaiting=false,type) {
		const collection=this.compiler.collectionLanguage;
		if(type&&(this.protocols?this.isBuiltin(node,type):this.builtinType(type)))return {iterator:collection.iterator(fn,source,0,node),builtin:true,awaiting};
		this.use(fn,node);
		const record={iterator:fn.register(node),next:fn.register(node),mode:fn.register(node),awaiting,builtin:false};
		const missing=this.lib.undefined(fn,node),method=fn.register(node);fn.emit(OP.MOVE,method,missing);
		const setup=(symbol,mode)=>{
			fn.emit(OP.MOVE,method,this.method(fn,source,this.symbol(fn,symbol,node),node));
			this.require(fn,method,ITERATION.IS_CALLABLE,'Iterator method is not callable',node);
			fn.emit(OP.MOVE,record.iterator,this.invoke(fn,method,source,[],node));
			this.require(fn,record.iterator,ITERATION.IS_OBJECT,'Iterator method must return an object',node);
			fn.emit(OP.CONST,record.mode,this.compiler.constant(mode));
		};
		let afterAsync;
		if(awaiting){
			const asyncMethod=this.method(fn,source,this.symbol(fn,2,node),node),present=fn.emit(OP.JUMP_FALSE,this.nullish(fn,asyncMethod,node)),fallback=fn.emit(OP.JUMP);
			fn.patch(present);this.require(fn,asyncMethod,ITERATION.IS_CALLABLE,'Async iterator method is not callable',node);
			fn.emit(OP.MOVE,record.iterator,this.invoke(fn,asyncMethod,source,[],node));
			this.require(fn,record.iterator,ITERATION.IS_OBJECT,'Async iterator method must return an object',node);
			fn.emit(OP.CONST,record.mode,this.compiler.constant(2));afterAsync=fn.emit(OP.JUMP);fn.patch(fallback);
		}
		setup(1,1);
		if(afterAsync!==undefined)fn.patch(afterAsync);
		// Capture next exactly once, including getters. Builtin iterators use the
		// existing native cursor operation after this one-time protocol lookup.
		fn.emit(OP.MOVE,record.next,this.method(fn,record.iterator,fn.loadConstant('next',node),node));
		// Reading next belongs to GetIterator itself. A non-callable next
		// instead fails on the first call through the async-from-sync wrapper.
		this.require(fn,record.next,ITERATION.IS_CALLABLE,'Iterator next is not callable',node,awaiting && record);
		const synchronous=fn.emit(OP.JUMP_FALSE,this.isMode(fn,record,2,node)),done=fn.emit(OP.JUMP);fn.patch(synchronous);
		const builtin=collection.op(fn,177,[record.iterator],node),custom=fn.emit(OP.JUMP_FALSE,builtin);
		fn.emit(OP.CONST,record.mode,this.compiler.constant(0));fn.patch(custom);fn.patch(done);
		return record;
	}
	syncFields(fn, result, node) {
		const done = this.lib.truthy(fn, this.lib.get(fn, result, fn.loadConstant('done', node), node), node);
		const value = this.lib.get(fn, result, fn.loadConstant('value', node), node);
		return { done, value };
	}
	// A synchronous failure in AsyncFromSync becomes a rejected promise.
	// A real async iterator throwing directly (mode 2) has no such wrapper.
	delaySyncFailure(fn, record, node, close = false) {
		let skip;
		if (!record.knownSync && !record.builtin) {
			const sync = fn.emit(OP.JUMP_FALSE, this.isMode(fn, record, 2, node));
			skip = fn.emit(OP.JUMP);
			fn.patch(sync);
		}
		if (close) this.close(fn, { ...record, awaiting: false }, { kind: fn.loadConstant(1, node) }, node);
		fn.emit(OP.AWAIT, fn.register(node), this.lib.undefined(fn, node));
		if (skip !== undefined) fn.patch(skip);
	}
	// Two jobs for an unobservable result and its consumer. For a close
	// operation the enclosing handler also covers a rejecting first await.
	awaitPair(fn, value, flag, node) {
		fn.emit(OP.AWAIT, fn.register(node), value, 0, node);
		fn.emit(OP.AWAIT, fn.register(node), flag, 0, node);
	}
	// Snapshot both fields before suspension. Rejection of a yielded value
	// closes the iterator during the first reaction, before the consumer's
	// second turn. A throw from next() or a result getter closes immediately
	// and needs only the consumer turn. Share that cold edge for both errors.
	awaitSyncStep(fn, step, node, record, call) {
		if (call) {
			call.end = fn.instructions.length;
			fn.tryDepth--;
		}
		const value = fn.register(node), error = call?.catchRegister ?? fn.register(node);
		const handler = fn.beginHandler(node, error);
		fn.emit(OP.AWAIT, value, step.value);
		handler.end = fn.instructions.length;
		fn.tryDepth--;
		const fulfilled = fn.emit(OP.JUMP);
		handler.catchPC = fn.instructions.length;
		if (!record.builtin) {
			const close = fn.emit(OP.JUMP_FALSE, step.done), finished = fn.emit(OP.JUMP);
			fn.patch(close);
			call.catchPC = fn.instructions.length;
			if (!record.knownSync) {
				const sync = fn.emit(OP.JUMP_FALSE, this.isMode(fn, record, 2, node));
				fn.emit(OP.THROW, error);
				fn.patch(sync);
			}
			this.close(fn, { ...record, awaiting: false }, { kind: fn.loadConstant(1, node) }, node);
			fn.patch(finished);
		}
		fn.emit(OP.AWAIT, fn.register(node), this.lib.undefined(fn, node));
		fn.emit(OP.THROW, error);
		fn.patch(fulfilled);
		// Await a boolean so the unwrapped value is never assimilated again.
		const done = fn.register(node);
		fn.emit(OP.AWAIT, done, step.done);
		return { value, done };
	}
	next(fn,record,node,sent,readDone=true) {
		const collection=this.compiler.collectionLanguage;
		if (record.builtin) {
			if (record.awaiting)
				return this.awaitSyncStep(fn, collection.cursor(fn, record.iterator, node), node, record);
			return collection.next(fn, record.iterator, node);
		}
		const call = record.awaiting && fn.beginHandler(node, fn.register(node));
		const result=fn.register(node),builtin=fn.emit(OP.JUMP_FALSE,this.isMode(fn,record,0,node));
		fn.emit(OP.MOVE,result,collection.op(fn,174,[record.iterator],node));const customDone=fn.emit(OP.JUMP);fn.patch(builtin);
		fn.emit(OP.MOVE,result,this.invoke(fn,record.next,record.iterator,sent===undefined?[]:[sent],node));fn.patch(customDone);
		let step;
		if(record.awaiting){
			const sync=fn.emit(OP.JUMP_FALSE,this.isMode(fn,record,2,node)),awaited=fn.register(node);fn.emit(OP.AWAIT,awaited,result);fn.emit(OP.MOVE,result,awaited);
			this.require(fn,result,ITERATION.IS_OBJECT,'Iterator next must return an object',node);
			const done=fn.register(node),value=fn.register(node);fn.emit(OP.MOVE,value,this.lib.undefined(fn,node));fn.emit(OP.MOVE,done,this.lib.truthy(fn,this.lib.get(fn,result,fn.loadConstant('done',node),node),node));
			// The value of a true async iterator is not Promise-unwrapped by the loop.
			const exhausted=fn.emit(OP.JUMP_FALSE,done),skipValue=fn.emit(OP.JUMP);fn.patch(exhausted);fn.emit(OP.MOVE,value,this.lib.get(fn,result,fn.loadConstant('value',node),node));fn.patch(skipValue);
			const finish=fn.emit(OP.JUMP);fn.patch(sync);this.require(fn,result,ITERATION.IS_OBJECT,'Iterator next must return an object',node);
			step = this.awaitSyncStep(fn, this.syncFields(fn, result, node), node, record, call);
			fn.emit(OP.MOVE, done, step.done);fn.emit(OP.MOVE, value, step.value);fn.patch(finish);return {result,done,value};
		}
		this.require(fn,result,ITERATION.IS_OBJECT,'Iterator next must return an object',node);
		return {result,done:readDone?this.lib.truthy(fn,this.lib.get(fn,result,fn.loadConstant('done',node),node),node):undefined};
	}
	value(fn,step,node){return step.value??this.lib.get(fn,step.result,fn.loadConstant('value',node),node);}
	iterate(fn,record,node,body){
		if(record.builtin&&!record.awaiting&&this.compiler.collectionLanguage.compact)
			return this.compiler.collectionLanguage.iterate(fn,record.iterator,node,body);
		const start=fn.instructions.length,step=this.next(fn,record,node),enter=fn.emit(OP.JUMP_FALSE,step.done),exit=fn.emit(OP.JUMP);fn.patch(enter);
		if(record.builtin)body(this.value(fn,step,node));
		else {fn.finallyRegion(node,()=>body(this.value(fn,step,node)),frame=>this.close(fn,record,frame,node),{abrupt:true});}
		fn.emit(OP.JUMP,0,0,start);fn.patch(exit);
	}
	destructure(fn,source,node,body){
		const record=this.prepare(fn,source,node),exhausted=fn.loadConstant(false,node);
		const next=(location,read=true)=>{
			const value=this.lib.undefined(fn,location),active=fn.emit(OP.JUMP_FALSE,exhausted),skip=fn.emit(OP.JUMP);fn.patch(active);
			// IteratorStep/IteratorValue failures mark the iterator done before
			// destructuring's enclosing cleanup; binding/default failures do not.
			fn.emit(OP.CONST,exhausted,this.compiler.constant(true));const step=this.next(fn,record,location),present=fn.emit(OP.JUMP_FALSE,step.done),done=fn.emit(OP.JUMP);fn.patch(present);
			if(read)fn.emit(OP.MOVE,value,this.value(fn,step,location));fn.emit(OP.CONST,exhausted,this.compiler.constant(false));fn.patch(done);fn.patch(skip);return value;
		};
		const rest=location=>{const values=this.lib.op(fn,5,[],location),start=fn.instructions.length,value=next(location),append=fn.emit(OP.JUMP_FALSE,exhausted),end=fn.emit(OP.JUMP);fn.patch(append);this.lib.op(fn,6,[values,value],location);fn.emit(OP.JUMP,0,0,start);fn.patch(end);return values;};
		fn.finallyRegion(node,()=>body(next,rest),frame=>{
			const close=fn.emit(OP.JUMP_FALSE,exhausted),skip=fn.emit(OP.JUMP);fn.patch(close);
			const kind=fn.register(node);fn.emit(OP.MOVE,kind,frame.kind);const normal=this.isMode(fn,{mode:kind},0,node),abrupt=fn.emit(OP.JUMP_FALSE,normal);fn.emit(OP.CONST,kind,this.compiler.constant(3));fn.patch(abrupt);this.close(fn,record,{...frame,kind},node);fn.patch(skip);
		});
	}
	close(fn,record,frame,node){
		const normal=fn.register(node);fn.emit(OP.EQ,normal,frame.kind,fn.loadConstant(0,node));
		const closing=fn.emit(OP.JUMP_FALSE,normal),done=fn.emit(OP.JUMP);fn.patch(closing);
		if (record.builtin) {
			if (record.awaiting) {
				const missing = this.lib.undefined(fn, node);
				// A generator has return(), so its unobservable completion value
				// is unwrapped before resuming a break, return or original throw.
				if (record.range) this.awaitPair(fn, missing, missing, node);
				else fn.emit(OP.AWAIT, fn.register(node), missing);
			}
			fn.patch(done);
			return;
		}
		// An original throw takes precedence over every close failure, while
		// getter/call effects still occur. A generic finally alone cannot do this.
		const error=fn.register(node),handler=fn.beginHandler(node,error);
		const method=this.method(fn,record.iterator,fn.loadConstant('return',node),node),present=fn.emit(OP.JUMP_FALSE,this.nullish(fn,method,node));
		if (record.awaiting && !record.knownAsync) this.delaySyncFailure(fn, record, node);
		const absentDone=fn.emit(OP.JUMP);fn.patch(present);
		this.require(fn,method,ITERATION.IS_CALLABLE,'Iterator return is not callable',node);
		const result=this.invoke(fn,method,record.iterator,[],node);
		if (record.awaiting) {
			let complete;
			if (!record.knownSync) {
				const sync = !record.knownAsync && fn.emit(OP.JUMP_FALSE, this.isMode(fn, record, 2, node));
				const awaited = fn.register(node);
				fn.emit(OP.AWAIT, awaited, result);
				this.require(fn, awaited, ITERATION.IS_OBJECT, 'Iterator return must return an object', node);
				if (!record.knownAsync) { complete = fn.emit(OP.JUMP); fn.patch(sync); }
			}
			if (!record.knownAsync) {
				this.require(fn, result, ITERATION.IS_OBJECT, 'Iterator return must return an object', node);
				const step = this.syncFields(fn, result, node);
				this.awaitPair(fn, step.value, step.done, node);
			}
			if (complete !== undefined) fn.patch(complete);
		} else this.require(fn,result,ITERATION.IS_OBJECT,'Iterator return must return an object',node);
		fn.patch(absentDone);handler.end=fn.instructions.length;fn.tryDepth--;const success=fn.emit(OP.JUMP);handler.catchPC=fn.instructions.length;
		// One rejection turn for a synchronous throw or the second turn
		// if the return value itself rejected during its first await.
		if (record.awaiting && !record.knownAsync) this.delaySyncFailure(fn, record, node);
		const originalThrow=fn.register(node);fn.emit(OP.EQ,originalThrow,frame.kind,fn.loadConstant(1,node));const replace=fn.emit(OP.JUMP_FALSE,originalThrow),preserve=fn.emit(OP.JUMP);fn.patch(replace);fn.emit(OP.THROW,error);
		fn.patch(preserve);fn.patch(success);fn.patch(done);
	}
}
