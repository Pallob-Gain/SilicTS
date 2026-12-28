// SilicTS mount-bound lexical UI callbacks. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

export function capturedWidgetEvent(compiler, arrow, widget, arity) {
	const startup = compiler.asyncLanguage?.startup;
	if (!startup) return false;
	let captured = false;
	const visited = new Set();
	const scan = node => {
		if (!node || visited.has(node)) return;
		visited.add(node);
		const prop = compiler.components?.prop(node);
		if (prop?.kind === 'ref') scan(prop.node);
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
			const symbol = compiler.resolveSymbol(node), local = startup.localSymbol(symbol);
			if (local && (local.cell || compiler.asyncLanguage.copiedCaptures?.has(symbol))) captured = true;
			const helper = compiler.graph.functionDeclaration(node);
			if (helper && compiler.graph.functions.has(helper)) scan(helper.body);
			const constant = compiler.asyncLanguage.directCalls.called(node, symbol);
			if (constant) scan(constant.body);
		}
		ts.forEachChild(node, scan);
	};
	scan(arrow.body);
	if (!captured) return false;
	const oldContext = startup.componentContext, oldStates = startup.stateSymbols;
	startup.componentContext = compiler.componentContext;
	startup.stateSymbols = compiler.stateSymbols;
	try {
		const callee = compiler.asyncLanguage.function(startup, arrow);
		if (callee.receivesThis || callee.restIndex !== 255) compiler.fail(arrow, 'UI callbacks cannot use a dynamic receiver or rest arguments');
		compiler.events.push({ widget, fn: callee.id });
		const closure = compiler.asyncLanguage.closure(startup, arrow);
		const binding = compiler.nativeImport({id:'silicts.ui.bindEvent',version:1}, arrow);
		startup.callValues(OP.NATIVE_CALL, binding, [startup.loadConstant(widget, arrow), closure], arrow);
	} finally { startup.componentContext = oldContext; startup.stateSymbols = oldStates; }
	return true;
}
