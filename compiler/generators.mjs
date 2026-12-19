// SilicTS pull-driven synchronous generator lowering. No project license selected.
import ts from 'typescript';
import { MACHINE_OP as M } from './numeric-bytecode.mjs';
import { OP } from './bytecode.mjs';
import { ITERATION } from './iterators.mjs';

function directGenerator(compiler, call) {
	if (!ts.isCallExpression(call) || ts.isOptionalChain(call) || !ts.isIdentifier(call.expression) ||
		call.arguments.length > 4 || call.arguments.some(ts.isSpreadElement)) return;
	const decl = compiler.graph.functionDeclaration(call.expression);
	if (decl?.asteriskToken && ts.isFunctionDeclaration(decl) && ts.isSourceFile(decl.parent) &&
		!decl.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) && decl.body &&
		decl.parameters.length === call.arguments.length && compiler.graph.functions.has(decl)) return decl;
}

// Only a private numeric induction variable, immutable argument snapshots and
// finite numeric literals are permitted here. Never infer purity from the
// declared Generator type. Public cursors, captures and cleanup keep the
// ordinary suspension protocol.
function rangePlan(compiler, decl, inputs, path = new Set()) {
    const k = ts.SyntaxKind, parameters = decl.parameters;
    // A private induction variable has exactly one machine width. Never
    // narrow a JS numeric literal or bypass a conversion at a yield boundary.
    const { bindings, kinds, conversions } = compiler.machine.report;
    const word = type => type === 'i32' || type === 'int';
    const wordValue = expr => word(kinds.get(expr)) &&
        (!conversions.has(expr) || word(conversions.get(expr).to));
    if (!parameters.every(p => ts.isIdentifier(p.name) && p.name.text !== 'this' &&
        !p.initializer && !p.dotDotDotToken && !p.questionToken && word(bindings.get(p)))) return;
    const symbols = parameters.map(p => compiler.resolveSymbol(p.name));
    if (symbols.some(s => !s) || new Set(symbols).size !== symbols.length) return;
    const strip = expr => {
        while (expr && ts.isParenthesizedExpression(expr)) expr = expr.expression;
        return expr;
    };
    const symbol = expr => ts.isIdentifier(expr) ? compiler.resolveSymbol(expr) : undefined;
    const input = (expr, exclude) => {
        expr = strip(expr);
        const parameter = symbols.indexOf(symbol(expr));
        if (parameter !== -1 && symbols[parameter] !== exclude) return { parameter };
        let sign = 1;
        if (ts.isPrefixUnaryExpression(expr) && [k.MinusToken, k.PlusToken].includes(expr.operator)) {
            sign = expr.operator === k.MinusToken ? -1 : 1;
            expr = strip(expr.operand);
        }
        if (ts.isNumericLiteral(expr)) {
            const value = sign * Number(expr.text);
            if (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) return { literal: value };
        }
    };
	let statements = decl.body.statements;
	const completion = statements.at(-1);
	if (completion && ts.isReturnStatement(completion) && (!completion.expression ||
		(ts.isIdentifier(completion.expression) && compiler.libraryLanguage.global(completion.expression, 'undefined'))))
		statements = statements.slice(0, -1);
    const loop = statements.at(-1);
	// A tail yield* of a fresh private range exposes neither generator nor
	// IteratorResult. The leaf always completes with undefined, even when
	// the relay returns its completion. Reject cycles and bound proof depth.
	if (statements.length === 1 && (ts.isExpressionStatement(loop) || ts.isReturnStatement(loop)) && loop.expression) {
		if (path.size >= 8 || path.has(decl)) return;
		path.add(decl);
		const item = strip(loop.expression);
		if (!ts.isYieldExpression(item) || !item.asteriskToken || !item.expression) return;
		const call = strip(item.expression), target = directGenerator(compiler, call);
		if (!target || compiler.resolveSymbol(call.expression)?.declarations?.length !== 1) return;
		const forwarded = [];
		for (const arg of call.arguments) {
			const value = input(arg);
			if (!value || !wordValue(arg)) return;
			forwarded.push(value.parameter === undefined ? value : inputs[value.parameter]);
		}
		return rangePlan(compiler, target, forwarded, path);
	}
    if (!loop || !(ts.isForStatement(loop) || ts.isWhileStatement(loop))) return;
    let parts = ts.isBlock(loop.statement) ? loop.statement.statements : [loop.statement];
    const locals = [];
    let guard, skipWhenTrue = false;
    if (ts.isForStatement(loop)) {
        // Keep the increment unconditional. A guarded yield in a while
        // loop might also guard the update and must stay on the protocol.
        while (parts.length && ts.isVariableStatement(parts[0])) {
            const list = parts[0].declarationList;
            if ((list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const ||
                locals.length + list.declarations.length > 3) return;
            locals.push(...list.declarations);
            parts = parts.slice(1);
        }
        if (parts.length && ts.isIfStatement(parts[0])) {
            const branch = parts[0];
            if (branch.elseStatement) return;
            guard = strip(branch.expression);
            const arm = branch.thenStatement;
            const statement = ts.isBlock(arm) && arm.statements.length === 1 ? arm.statements[0] : arm;
            if (ts.isContinueStatement(statement) && !statement.label) {
                skipWhenTrue = true;
                parts = parts.slice(1);
            } else {
                if (parts.length !== 1) return;
                parts = [statement];
            }
        }
    }
    if (!parts.length || !ts.isExpressionStatement(parts[0])) return;
    const item = strip(parts[0].expression);
    if (!ts.isYieldExpression(item) || item.asteriskToken || !item.expression) return;
    let yielded = item.expression, advanceFirst = false;
    let initializer, condition, update;
    if (ts.isForStatement(loop)) {
        if (statements.length !== 1 || parts.length !== 1) return;
        ({ initializer, condition, incrementor: update } = loop);
    } else {
        if (statements.length === 2 && ts.isVariableStatement(statements[0])) {
            initializer = statements[0].declarationList;
        } else if (statements.length !== 1) return;
        condition = loop.expression;
        if (parts.length === 2 && ts.isExpressionStatement(parts[1])) {
            update = parts[1].expression;
        } else if (parts.length === 1) {
            // while (n > 0) yield n--; and while (i < end) yield ++i;
            update = strip(yielded);
            if (!ts.isPostfixUnaryExpression(update) && !ts.isPrefixUnaryExpression(update)) return;
            advanceFirst = ts.isPrefixUnaryExpression(update);
            yielded = update.operand;
        } else return;
    }
    condition = strip(condition);
    update = strip(update);
    if (!condition || !ts.isBinaryExpression(condition) || !update) return;
    const comparison = condition.operatorToken.kind;
    if (![k.LessThanToken, k.LessThanEqualsToken, k.GreaterThanToken, k.GreaterThanEqualsToken].includes(comparison)) return;
    const target = ts.isBinaryExpression(update) ? strip(update.left) :
        ts.isPrefixUnaryExpression(update) || ts.isPostfixUnaryExpression(update) ? strip(update.operand) : undefined;
    if (!target) return;
    const index = symbol(target);
    if (!index) return;
    let name, initial;
    if (initializer) {
        if (!ts.isVariableDeclarationList(initializer) || !(initializer.flags & ts.NodeFlags.Let) ||
            initializer.declarations.length !== 1) return;
        const variable = initializer.declarations[0];
        if (!ts.isIdentifier(variable.name) || symbol(variable.name) !== index ||
            !word(bindings.get(variable)) || !variable.initializer) return;
        name = variable.name;
        initial = strip(variable.initializer);
    } else {
        // The sole writable parameter also needs a private induction slot.
        if (!ts.isWhileStatement(loop) || !symbols.includes(index)) return;
        name = parameters[symbols.indexOf(index)].name;
        initial = name;
    }
    const operand = expr => input(expr, index);
    const begin = initializer ? operand(initial) : { parameter: symbols.indexOf(index) };
    const indexLeft = symbol(strip(condition.left)) === index;
    if (!indexLeft && symbol(strip(condition.right)) !== index) return;
    const limit = operand(indexLeft ? condition.right : condition.left);
    if (!begin || !limit) return;
    let addition, stride;
    if (ts.isBinaryExpression(update)) {
        const op = update.operatorToken.kind;
        if (op === k.EqualsToken) {
            const rhs = strip(update.right);
            if (!ts.isBinaryExpression(rhs) || symbol(strip(rhs.left)) !== index ||
                ![k.PlusToken, k.MinusToken].includes(rhs.operatorToken.kind)) return;
            addition = rhs.operatorToken.kind === k.PlusToken;
            stride = operand(rhs.right);
        } else {
            if (op !== k.PlusEqualsToken && op !== k.MinusEqualsToken) return;
            addition = op === k.PlusEqualsToken;
            stride = operand(update.right);
        }
    } else {
        if (update.operator !== k.PlusPlusToken && update.operator !== k.MinusMinusToken) return;
        addition = update.operator === k.PlusPlusToken;
        stride = { literal: 1 };
    }
    if (!stride) return;
    // Bound source duplication. In particular no call, property, assignment
    // or secondary suspension may be moved into the consuming loop.
    let budget = guard || locals.length ? 18 : 9;
    const visible = new Set([...symbols, index]);
    const projection = expr => {
        if (--budget < 0) return false;
        expr = strip(expr);
        if (ts.isNumericLiteral(expr)) return Number.isFinite(Number(expr.text));
        if (ts.isIdentifier(expr)) return visible.has(symbol(expr));
        if (ts.isPrefixUnaryExpression(expr) && [k.TildeToken, k.PlusToken, k.MinusToken].includes(expr.operator))
            return projection(expr.operand);
        return ts.isBinaryExpression(expr) && [k.PlusToken, k.MinusToken, k.AsteriskToken, k.PercentToken,
            k.AmpersandToken, k.BarToken, k.CaretToken, k.LessThanLessThanToken,
            k.GreaterThanGreaterThanToken, k.GreaterThanGreaterThanGreaterThanToken].includes(expr.operatorToken.kind) &&
            projection(expr.left) && projection(expr.right);
    };
    // Resolve by declaration identity, in order. This rejects outer values
    // and reads of a local before its initializer has completed.
    for (const local of locals) {
        const binding = symbol(local.name);
        if (!binding || visible.has(binding) || !word(bindings.get(local)) ||
            !local.initializer || !projection(local.initializer)) return;
        visible.add(binding);
    }
    if (guard && (!ts.isBinaryExpression(guard) || ![k.EqualsEqualsEqualsToken, k.ExclamationEqualsEqualsToken,
        k.LessThanToken, k.LessThanEqualsToken, k.GreaterThanToken, k.GreaterThanEqualsToken].includes(guard.operatorToken.kind) ||
        !projection(guard.left) || !projection(guard.right))) return;
    if (!wordValue(yielded) || !projection(yielded)) return;
    // Preserve the comparison independently of the step. Zero, signed and
    // fractional steps must use the source arithmetic, never a trip count.
    const reversed = comparison === k.GreaterThanToken || comparison === k.GreaterThanEqualsToken;
    const inclusive = comparison === k.LessThanEqualsToken || comparison === k.GreaterThanEqualsToken;
	const yieldsIndex = symbol(strip(yielded)) === index;
    return { parameters, inputs, name, begin, limit, stride, addition, advanceFirst, yielded, yieldsIndex, condition, update,
        indexFirst: indexLeft !== reversed, inclusive, locals, guard, skipWhenTrue };
}

export class GeneratorLanguage {
    constructor(compiler){this.compiler=compiler;}
    get protocol(){return this.compiler.collectionLanguage.protocol;}
    get lib(){return this.compiler.libraryLanguage;}
    equal(fn,value,constant,node){const result=fn.register(node);fn.emit(OP.EQ,result,value,fn.loadConstant(constant,node));return result;}
    suspend(fn,value,node,raw=false){const sent=fn.register(node),kind=fn.register(node);fn.emit(OP.GENERATOR_YIELD,sent,value,kind|(raw?65536:0));return {sent,kind};}
    rangeLoop(fn, node, source) {
        if (fn.fixedRegisters) return;
        const op = fn.instructions.at(-1);
        let call = node.expression;
        while (ts.isParenthesizedExpression(call)) call = call.expression;
		if (op?.[0] !== OP.GENERATOR_CALL || op[1] !== source) return;
		const decl = directGenerator(this.compiler, call);
		if (!decl || (op[3] >>> 16) !== call.arguments.length) return;
		const plan = rangePlan(this.compiler, decl, call.arguments.map((_, parameter) => ({ parameter })));
        if (!plan) return;
        const { name, begin, limit, stride, addition, advanceFirst, yielded, condition, update, indexFirst, inclusive } = plan;
        // All arguments have already run in source order. Keep the original
        // instruction position and copy the index into the former result slot.
        const args = op[3] & 0xffff, index = source;
        const word = n => ({ primitive: 6, bits: String(n >>> 0) });
		const initial = begin.parameter === undefined ? begin : plan.inputs[begin.parameter];
		fn.instructions[fn.instructions.length - 1] = initial.parameter === undefined
			? [OP.CONST, index, this.compiler.constant(word(initial.literal), node), 0]
			: [OP.MOVE, index, args + initial.parameter, 0];
		const inputs = plan.inputs.map(input => input.parameter === undefined
			? fn.loadConstant(word(input.literal), node) : args + input.parameter);
		const read = input => input.parameter === undefined ? fn.loadConstant(word(input.literal), node) : inputs[input.parameter];
        const bound = read(limit), amount = read(stride);
        const more = fn.register(node), start = fn.instructions.length;
        const binary = (dest, left, op, right, at) =>
            fn.emit(OP.PRIMITIVE, dest, left, (6 | op << 8 | right << 16) >>> 0, at);
        binary(more, indexFirst ? index : bound, inclusive ? M.LE : M.LT, indexFirst ? bound : index, condition);
        const exhausted = fn.emit(OP.JUMP_FALSE, more);
        const advance = () => binary(index, index, addition ? M.ADD : M.SUB, amount, update);
        if (advanceFirst) advance();
        fn.scopes.push(new Map());
		plan.parameters.forEach((parameter, i) => fn.bind(parameter.name, { register: inputs[i] }));
        // A skipped candidate stays inside this next() call. Snapshot its
        // index before advancing so both branches share one update, and
        // branch straight back to the poll without queuing an await.
        const current = plan.guard ? fn.register(node) : index;
        if (plan.guard) fn.emit(OP.MOVE, current, index, 0, name);
        fn.bind(name, { register: current });
        for (const local of plan.locals)
            fn.bind(local.name, { register: fn.expression(local.initializer), mutable: false });
        if (plan.guard) {
            const test = fn.condition(plan.guard);
            advance();
            if (plan.skipWhenTrue) {
                const keep = fn.emit(OP.JUMP_FALSE, test);
                fn.emit(OP.JUMP, 0, 0, start);
                fn.patch(keep);
            } else fn.emit(OP.JUMP_FALSE, test, 0, start);
        }
		// A plain synchronous yield of the index can expose the slot itself.
		// Keep it unchanged until normal resumption, including a continue.
		// A captured loop binding still gets a fresh cell on each iteration.
		const direct = !node.awaitModifier && plan.yieldsIndex;
		const value = direct ? current : fn.register(node);
		if (!direct) fn.emit(OP.MOVE, value, fn.expression(yielded), 0, yielded);
		fn.scopes.pop();
		const pending = !advanceFirst && !plan.guard;
		if (pending && !direct) advance();
		if (!node.awaitModifier) return {
			record: { builtin: true }, start, value, exits: [exhausted],
			advance: direct && pending ? advance : undefined,
		};
        // AsyncFromSync also runs both jobs on exhaustion. Define the dead
        // value on that edge without evaluating the source yield expression.
        const ready = fn.emit(OP.JUMP);
        fn.patch(exhausted);
        fn.emit(OP.CONST, value, this.compiler.constant(word(0), node));
        fn.patch(ready);
        this.protocol.awaitPair(fn, value, more, node);
        return { record: { builtin: true, awaiting: true, range: true }, start, value, exits: [fn.emit(OP.JUMP_FALSE, more)] };
    }
    expression(fn,node){
        if(ts.isPropertyAccessExpression(node)&&['iterator','asyncIterator'].includes(node.name.text)&&this.lib.global(node.expression,'Symbol'))return this.protocol.symbol(fn,node.name.text==='iterator'?1:2,node);
        if(ts.isElementAccessExpression(node)&&(this.compiler.checker.getTypeAtLocation(node.argumentExpression).flags&ts.TypeFlags.ESSymbolLike))return this.lib.get(fn,fn.expression(node.expression),fn.expression(node.argumentExpression),node);
        if(!ts.isYieldExpression(node))return undefined;
        if(!fn.generator)fn.fail(node,'yield requires a synchronous generator function');
        this.protocol.use(fn,node);
        if(node.asteriskToken)return this.delegate(fn,node);
		return this.yieldValue(fn, node.expression ? fn.expression(node.expression) : this.lib.undefined(fn, node), node);
	}
	yieldValue(fn, value, node) {
		const { sent, kind } = this.suspend(fn, value, node);
        const abrupt=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,0,node)),normal=fn.emit(OP.JUMP);fn.patch(abrupt);
        const returning=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,2,node));fn.emit(OP.THROW,sent);this.compiler.requireExceptions(node);fn.patch(returning);fn.returnValue(sent);fn.patch(normal);return sent;
    }
    delegate(fn,node){
		const protocol = this.protocol, source = fn.expression(node.expression);
		// An escaping outer generator still publishes a fresh result per
		// next(). A private range cannot inspect sent values, intercept
		// return/throw, run cleanup or supply a distinct completion value.
		// Its index lives across the outer suspension instead of allocating
		// a second generator and forwarding its results.
		const range = this.rangeLoop(fn, node, source);
		if (range) {
			this.yieldValue(fn, range.value, node);
			range.advance?.();
			fn.emit(OP.JUMP, 0, 0, range.start);
			for (const exit of range.exits) fn.patch(exit);
			return this.lib.undefined(fn, node);
		}
		const record = protocol.prepare(fn, source, node, false, this.compiler.checker.getTypeAtLocation(node.expression));
        const sent=fn.register(node),kind=fn.register(node),result=fn.register(node),output=fn.register(node);
        fn.emit(OP.MOVE,sent,this.lib.undefined(fn,node));fn.emit(OP.CONST,kind,this.compiler.constant(0));
        const start=fn.instructions.length,notNext=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,0,node));
        const step=protocol.next(fn,record,node,sent,false);fn.emit(OP.MOVE,result,step.result);const nextDone=fn.emit(OP.JUMP);fn.patch(notNext);
        const notThrow=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,2,node));
        const throwing=protocol.method(fn,record.iterator,fn.loadConstant('throw',node),node),hasThrow=fn.emit(OP.JUMP_FALSE,protocol.nullish(fn,throwing,node));
        const cleanup=protocol.method(fn,record.iterator,fn.loadConstant('return',node),node),hasCleanup=fn.emit(OP.JUMP_FALSE,protocol.nullish(fn,cleanup,node)),skipCleanup=fn.emit(OP.JUMP);fn.patch(hasCleanup);
        protocol.require(fn,cleanup,ITERATION.IS_CALLABLE,'Iterator return is not callable',node);
        const cleaned=protocol.invoke(fn,cleanup,record.iterator,[],node);protocol.require(fn,cleaned,ITERATION.IS_OBJECT,'Iterator return must return an object',node);fn.patch(skipCleanup);
        protocol.throwType(fn,'Delegated iterator has no throw method',node);fn.patch(hasThrow);
        protocol.require(fn,throwing,ITERATION.IS_CALLABLE,'Iterator throw is not callable',node);fn.emit(OP.MOVE,result,protocol.invoke(fn,throwing,record.iterator,[sent],node));const thrownDone=fn.emit(OP.JUMP);fn.patch(notThrow);
        const returning=protocol.method(fn,record.iterator,fn.loadConstant('return',node),node),hasReturn=fn.emit(OP.JUMP_FALSE,protocol.nullish(fn,returning,node));fn.returnValue(sent);fn.patch(hasReturn);
        protocol.require(fn,returning,ITERATION.IS_CALLABLE,'Iterator return is not callable',node);fn.emit(OP.MOVE,result,protocol.invoke(fn,returning,record.iterator,[sent],node));
        fn.patch(thrownDone);fn.patch(nextDone);protocol.require(fn,result,ITERATION.IS_OBJECT,'Delegated iterator method must return an object',node);
        const done=this.lib.truthy(fn,this.lib.get(fn,result,fn.loadConstant('done',node),node),node),unfinished=fn.emit(OP.JUMP_FALSE,done);
        fn.emit(OP.MOVE,output,this.lib.get(fn,result,fn.loadConstant('value',node),node));
        const normalCompletion=fn.emit(OP.JUMP_FALSE,this.equal(fn,kind,1,node));fn.returnValue(output);fn.patch(normalCompletion);const exit=fn.emit(OP.JUMP);fn.patch(unfinished);
        const resume=this.suspend(fn,result,node,true);fn.emit(OP.MOVE,sent,resume.sent);fn.emit(OP.MOVE,kind,resume.kind);fn.emit(OP.JUMP,0,0,start);fn.patch(exit);return output;
    }
}
