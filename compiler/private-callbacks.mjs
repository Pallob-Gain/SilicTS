// SilicTS direct calls through private callback parameters. Project license not selected.
import ts from 'typescript';
import { callOp } from './opcodes.mjs';
import { closedCalls } from './closed-calls.mjs';

// Demand one actual function at every incoming edge. Never infer a target
// from the function type. A spread, export, forwarded parameter, alias,
// adapter, reassignment or appearance as a value opens the caller set.
function invocations(c, fn, param, arity) {
	const symbol = c.resolveSymbol(param.name);
	if (symbol?.declarations?.length !== 1) return false;
	let count = 0;
	function invalid(node) {
		if (ts.isIdentifier(node) && node.text === param.name.text && c.resolveSymbol(node) === symbol) {
			const call = node.parent;
			if (!ts.isCallExpression(call) || call.expression !== node || ts.isOptionalChain(call) ||
				call.typeArguments || call.arguments.length !== arity || call.arguments.some(ts.isSpreadElement) ||
				ts.findAncestor(node, n => ts.isFunctionLike(n) || ts.isClassLike(n)) !== fn) return true;
			count++;
		}
		return ts.forEachChild(node, invalid);
	}
	return !invalid(fn.body) && count !== 0;
}

function candidate(c, fn, calls, parameter) {
	const index = fn.parameters.indexOf(parameter), argument = calls[0].arguments[index];
	const literal = ts.isArrowFunction(argument);
	const body = literal ? argument : ts.isIdentifier(argument) && c.graph.functionDeclaration(argument);
	if (!body || (!literal && (!c.graph.functions.has(body) || !ts.isSourceFile(body.parent))) ||
		body === fn || body.modifiers?.some(m => m.kind !== ts.SyntaxKind.AsyncKeyword) || body.asteriskToken || body.typeParameters ||
		body.parameters.some(p => !ts.isIdentifier(p.name) || p.name.text === 'this' || p.dotDotDotToken ||
			p.questionToken || p.initializer)) return;
	for (const site of calls) {
		const value = site.arguments[index];
		if (site.typeArguments || c.numericAdapters?.nodes.has(value) || c.graph.functionDeclaration(site.expression) !== fn ||
			(literal ? argument !== value : !ts.isIdentifier(value) || c.graph.functionDeclaration(value) !== body)) return;
	}
	if (!invocations(c, fn, parameter, body.parameters.length)) return;

	return { index, body, literal, calls, parameter };
}

// Mark invocation-only references before capture analysis. A named function
// need not force a hidden cell into the caller just to compare its identity
// if no operation on this edge could ever observe that identity.
export function callbackPlans(c) {
	const plans = new Map(), direct = new Set();
	if (c.machine && c.prune !== false) {
		let sites;
		for (const fn of c.graph.functions) {
			if (!ts.isFunctionDeclaration(fn) || !ts.isSourceFile(fn.parent) ||
				fn.modifiers?.some(m => m.kind !== ts.SyntaxKind.AsyncKeyword) || fn.typeParameters || fn.asteriskToken) continue;
			const param = fn.parameters.find(p => p.type && (ts.isFunctionTypeNode(p.type) ||
				ts.isTypeReferenceNode(p.type) && c.checker.getTypeAtLocation(p).getCallSignatures().length === 1));
			if (!param || !ts.isIdentifier(param.name)) continue;
			sites ??= closedCalls(c.graph, id => c.resolveSymbol(id));
			const calls = sites.get(fn);
			if (!calls?.length) continue;
			const plan = candidate(c, fn, calls, param);
			if (!plan) continue;
			plans.set(fn, plan);
			if (!plan.literal) for (const call of calls) direct.add(call.arguments[plan.index]);
		}
	}
	return { plans, direct };
}

export function privateCallback(owner, fn, callee, call) {
	const language = owner.compiler.asyncLanguage, candidate = language.callbackPlans.plans.get(fn);
	if (!candidate || owner.componentContext || language.namedValues.has(fn) ||
		callee.captureCount || callee.receivesThis || callee.parameterDispatch?.length ||
		callee.recordSignature || callee.restIndex !== 255 || !candidate.calls.includes(call)) return;
	const { index, parameter, literal, body } = candidate;
	const argument = call.arguments[index];
	const target = language.function(owner, body, argument);
	if (target.receivesThis || target.captureThis || target.recordSignature ||
		target.parameterDispatch?.length || target.moduleInputs || target.restIndex !== 255) return;
	// An inline arrow has one producer. Forward its existing environment as
	// ordinary arguments. A shared mutable binding stays the same cell, even
	// when a later argument updates it. A named target can have other users.
	const count = target.captureCount;
	if (target.captureSymbols.length !== count || count && (!literal || fn.parameters.length - 1 + count > 32)) return;
	target.captureCount = 0;
	return { target, parameter, index, count, body };
}

export function callWithCallback(fn, callee, node) {
	const { index, target, body } = callee.privateCallback;
	const args = [];
	for (const [i, arg] of node.arguments.entries()) {
		if (i !== index) args.push(fn.expression(arg));
		else args.push(...fn.compiler.asyncLanguage.capturePrefix(fn, target, body, arg));
	}
	return fn.callValues(callOp(callee), callee.id, args, node);
}
