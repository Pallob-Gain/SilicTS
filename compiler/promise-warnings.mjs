// SilicTS warnings about Promises that nothing settles. Project license not selected.
import ts from 'typescript';
import { inSdkDirectory } from './sdk-selection.mjs';

// An await on a Promise that never settles waits forever and reports nothing.
// These advisories cover two mistakes that the source shows: a function of
// `new Promise` that never uses its `resolve`, and one that can end before it
// has used it. Handing `resolve` to other code counts as a use, because only
// the running program knows when that code calls it.
export function promiseWarnings(compiler, sdkDirectory) {
	const { checker, graph } = compiler, warnings = [];
	const fromSdk = (node, name) => ts.isIdentifier(node) && node.text === name
		&& Boolean(checker.getSymbolAtLocation(node)?.declarations?.some(d =>
			d.getSourceFile().isDeclarationFile && inSdkDirectory(sdkDirectory, d.getSourceFile().fileName)));
	const scan = node => {
		if (ts.isTypeNode(node)) return;
		if (ts.isNewExpression(node) && node.arguments?.length && fromSdk(node.expression, 'Promise')) {
			let given = node.arguments[0];
			while (ts.isParenthesizedExpression(given)) given = given.expression;
			const message = (ts.isArrowFunction(given) || ts.isFunctionExpression(given)) && new Ways(checker, fromSdk).message(given);
			if (message) {
				const file = node.getSourceFile(), pos = file.getLineAndCharacterOfPosition(node.getStart());
				warnings.push({ code: 'SILICTS_PROMISE', file: file.fileName, line: pos.line + 1, column: pos.character + 1, message });
			}
		}
		ts.forEachChild(node, scan);
	};
	for (const file of graph.files) {
		if (!file.isDeclarationFile && !inSdkDirectory(sdkDirectory, file.fileName) && !/[\\/]node_modules[\\/]/.test(file.fileName)) scan(file);
	}
	return warnings;
}

const settled = Infinity;

// Follows the ways through one function of `new Promise`. A state is `settled`
// when no way is left that has not used `resolve`. Otherwise it counts the
// tests of an open way that belong together with a use of `resolve`. Two such
// tests can depend on each other, as in `if (a) resolve(1); if (!a) resolve(2);`,
// so only a way with at most one of them gives a warning.
class Ways {
	jumps = new Map();
	// The open state of an error for each handler around the current statement.
	handlers = [];

	constructor(checker, fromSdk) { this.checker = checker; this.fromSdk = fromSdk; }

	message(given) {
		const { body, parameters: [resolve, reject] } = given;
		// A function without parameters says that the Promise stays open.
		if (!resolve || ![resolve, reject].every(p => !p || ts.isIdentifier(p.name) && !p.dotDotDotToken)) return;
		this.settlers = new Set([resolve, reject].filter(Boolean).map(p => this.checker.getSymbolAtLocation(p.name)));
		if (ts.isBlock(body)) {
			// Such a function also exists before its place in the text.
			if (body.statements.some(s => ts.isFunctionDeclaration(s) && this.uses(s))) return;
			if (this.list(body.statements, 0) <= 1) this.end ??= body.getLastToken();
		} else if (this.expression(body, 0) <= 1) this.end = body;
		if (!this.end) return;
		const name = resolve.name.text;
		if (!this.uses(body)) return `This Promise never settles, because its function does not use '${name}'. ` +
			'An await on it waits forever. Leave the parameter out if the Promise must stay open.';
		const { line } = this.end.getSourceFile().getLineAndCharacterOfPosition(this.end.getStart());
		return `This Promise may never settle. Its function can end at line ${line + 1} before it uses '${name}'` +
			`${reject ? ` or '${reject.name.text}'` : ''}. An await on it then waits forever.`;
	}

	isSettler(node) {
		return ts.isIdentifier(node) && this.settlers.has(node.parent && ts.isShorthandPropertyAssignment(node.parent)
			? this.checker.getShorthandAssignmentValueSymbol(node.parent) : this.checker.getSymbolAtLocation(node));
	}

	uses(node) { return this.isSettler(node) || Boolean(ts.forEachChild(node, child => this.uses(child))); }

	list(statements, state) {
		for (const statement of statements) if (state !== settled) state = this.statement(statement, state);
		return state;
	}

	// The states behind a test: `yes` and `no` follow its branches from a state.
	test(state, nodes, yes, no) {
		if (state === settled) return state;
		// Behind a test that belongs to a use of `resolve`, another test can depend on it.
		const inside = state ? state + 1 : state;
		const first = yes(inside), second = no(nodes[0] && this.uses(nodes[0]) ? state + 1 : state);
		return Math.min(nodes[1] && this.uses(nodes[1]) ? first + 1 : first, second);
	}

	jump(target, state) { this.jumps.set(target, Math.min(this.left(target), state)); }

	left(target) {
		const state = this.jumps.get(target) ?? settled;
		this.jumps.delete(target);
		return state;
	}

	// Without a handler, an error of the function rejects the Promise.
	fail(state) { if (this.handlers.length) this.handlers.push(Math.min(this.handlers.pop(), state)); }

	expression(node, state) {
		if (state === settled || !node || ts.isTypeNode(node)) return state;
		if (ts.isFunctionLike(node) || ts.isClassLike(node)) return this.uses(node) ? settled : state;
		if (this.isSettler(node)) return settled;
		if (ts.isConditionalExpression(node)) return this.test(this.expression(node.condition, state), [node.whenTrue, node.whenFalse],
			s => this.expression(node.whenTrue, s), s => this.expression(node.whenFalse, s));
		if (ts.isBinaryExpression(node) && shortcuts.has(node.operatorToken.kind))
			return this.test(this.expression(node.left, state), [node.right], s => this.expression(node.right, s), s => s);
		if (ts.isCallExpression(node)) {
			const settles = this.isSettler(node.expression), before = state;
			for (const part of settles ? node.arguments : [node.expression, ...node.arguments]) state = this.expression(part, state);
			if (ts.isOptionalChain(node) && state === settled) return before + 1;
			if (settles || state === settled) return settled;
			const { expression: object } = node.expression;
			if (!object || !['console', 'Math'].some(name => this.fromSdk(object, name))) this.fail(state);
			return this.checker.getTypeAtLocation(node).flags & ts.TypeFlags.Never ? settled : state;
		}
		ts.forEachChild(node, child => { state = this.expression(child, state); });
		if (ts.isNewExpression(node) || ts.isAwaitExpression(node)) this.fail(state);
		return state;
	}

	statement(node, state) {
		if (ts.isBlock(node)) return this.list(node.statements, state);
		if (ts.isIfStatement(node)) return this.test(this.expression(node.expression, state), [node.thenStatement, node.elseStatement],
			s => this.statement(node.thenStatement, s), s => node.elseStatement ? this.statement(node.elseStatement, s) : s);
		if (ts.isReturnStatement(node)) {
			if (this.expression(node.expression, state) <= 1) this.end ??= node;
			return settled;
		}
		if (ts.isThrowStatement(node)) {
			this.fail(this.expression(node.expression, state));
			return settled;
		}
		if (ts.isBreakOrContinueStatement(node)) {
			this.jump(jumpTarget(node), state);
			return settled;
		}
		if (ts.isLabeledStatement(node)) return Math.min(this.statement(node.statement, state), this.left(node));
		if (ts.isIterationStatement(node, false)) return this.loop(node, state);
		if (ts.isSwitchStatement(node)) return this.switch(node, this.expression(node.expression, state));
		if (ts.isTryStatement(node)) return this.try(node, state);
		return this.expression(node, state);
	}

	loop(node, state) {
		const walks = ts.isForOfStatement(node) || ts.isForInStatement(node);
		state = this.expression(walks ? node.expression : node.initializer, state);
		if (state === settled) return state;
		const condition = ts.isForStatement(node) ? node.condition : walks ? undefined : node.expression;
		const endless = !walks && (!condition || condition.kind === ts.SyntaxKind.TrueKeyword);
		// Each later turn starts with fewer open ways than the first one.
		const turn = Math.min(this.statement(node.statement, state), this.left(node.statement));
		const end = endless ? settled : ts.isDoStatement(node) ? turn : Math.min(state, turn);
		return Math.min(end, this.left(node));
	}

	switch(node, state) {
		if (state === settled) return state;
		const { clauses } = node.caseBlock, inside = state ? state + 1 : state;
		// Without a default, the labels may cover every value.
		let open = settled, end = clauses.some(ts.isDefaultClause) ? settled : this.uses(node.caseBlock) ? state + 2 : state;
		for (const clause of clauses) open = this.list(clause.statements, Math.min(open, inside));
		end = Math.min(end, open, this.left(node));
		return this.uses(node.caseBlock) ? Math.max(end, state + 1) : end;
	}

	try({ tryBlock, catchClause, finallyBlock }, state) {
		// A cleanup that always uses `resolve` covers each way out.
		if (finallyBlock) {
			const cleanup = new Ways(this.checker, this.fromSdk);
			cleanup.settlers = this.settlers;
			if (cleanup.list(finallyBlock.statements, 0) === settled && !cleanup.end && !cleanup.jumps.size) return settled;
		}
		if (catchClause) this.handlers.push(settled);
		state = this.list(tryBlock.statements, state);
		if (catchClause) state = Math.min(state, this.list(catchClause.block.statements, this.handlers.pop()));
		return finallyBlock ? this.list(finallyBlock.statements, state) : state;
	}
}

const shortcuts = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
	ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);

// `continue` ends the body of its loop, `break` the loop, switch or label itself.
function jumpTarget(node) {
	const again = ts.isContinueStatement(node);
	for (let at = node.parent; at; at = at.parent) {
		if (node.label) {
			if (!ts.isLabeledStatement(at) || at.label.text !== node.label.text) continue;
			let inner = at.statement;
			while (ts.isLabeledStatement(inner)) inner = inner.statement;
			return again ? inner.statement : at;
		}
		if (ts.isIterationStatement(at, false)) return again ? at.statement : at;
		if (!again && ts.isSwitchStatement(at)) return at;
	}
}
