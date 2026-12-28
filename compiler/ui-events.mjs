// SilicTS mount-bound lexical UI callbacks. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

export function capturedWidgetEvent(compiler, arrow, widget, arity) {
	const startup = compiler.asyncLanguage?.startup;
	if (!startup) return false;
	const oldContext = startup.componentContext, oldStates = startup.stateSymbols;
	startup.componentContext = compiler.componentContext;
	startup.stateSymbols = compiler.stateSymbols;
	try {
		// Without variables, the handler runs like any other callback.
		if (![...compiler.captures.of(arrow, startup, arrow)].some(([symbol, local]) => local.cell || compiler.asyncLanguage.copiedCaptures?.has(symbol))) return false;
		const callee = compiler.asyncLanguage.function(startup, arrow);
		if (callee.receivesThis || callee.restIndex !== 255) compiler.fail(arrow, 'UI callbacks cannot use a dynamic receiver or rest arguments');
		compiler.events.push({ widget, fn: callee.id });
		const closure = compiler.asyncLanguage.closure(startup, arrow);
		const binding = compiler.nativeImport({id:'silicts.ui.bindEvent',version:1}, arrow);
		startup.callValues(OP.NATIVE_CALL, binding, [startup.loadConstant(widget, arrow), closure], arrow);
	} finally { startup.componentContext = oldContext; startup.stateSymbols = oldStates; }
	return true;
}
