// SilicTS frame-local machine records. Project license not selected.
import ts from 'typescript';
import { OP, REP } from './opcodes.mjs';
import { machineFieldKind } from './records.mjs';

// Keep FIELD_GET/SET checks when a field is promoted. The independently
// verified AOT facts turn checks of known tags into ordinary copies.
export function copyField(fn, to, from, kind, node) {
	const rep = kind === 12 ? REP.BOOL : kind === 10 ? REP.NUMBER : kind ? REP.U8 + kind - 1 : REP.DYN;
	fn.emit(rep ? OP.UNBOX : OP.MOVE, to, from, rep, node);
}

// machineRecordSites has already proved each field's storage width, including
// assignment conversions. Removing object identity requires a stronger proof:
// every reference must be a particular field access or an immutable alias in
// this same invocation. A helper parameter, instanceof, or capture needs the
// original receiver even when all its fields have statically known offsets.
export function localMachineRecord(compiler, node, shape, bindings, sites, uses, projected) {
	// Bound the extra live registers. Traced fields need their original
	// ownership and release points. Kind 11 is not a machine width.
	if (shape.length > 8 || shape.some(([, k]) => k !== 12 && !(k >= 1 && k <= 10))) return;
	const root = bindings[0];
	const frame = n => ts.findAncestor(n, p => ts.isFunctionLike(p) || ts.isClassLike(p) || ts.isTryStatement(p));
	const owner = frame(root);
	if (!owner || !ts.isFunctionDeclaration(owner) || owner.asteriskToken ||
		owner.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return;

	const consumed = new Set(projected.map(([call]) => call.arguments[0]));
	for (const site of sites.keys()) {
		if (!ts.isIdentifier(site.expression)) return;
		consumed.add(site.expression);
	}
	for (const decl of bindings) {
		if (!ts.isVariableDeclaration(decl) || !(decl.parent.flags & ts.NodeFlags.Const) ||
			!ts.isVariableStatement(decl.parent.parent) || !ts.isBlock(decl.parent.parent.parent) ||
			frame(decl) !== owner) return;
		if (decl !== root) {
			if (!ts.isIdentifier(decl.initializer)) return;
			consumed.add(decl.initializer);
		}
	}
	for (const decl of bindings) {
		const symbol = compiler.resolveSymbol(decl.name);
		if (compiler.asyncLanguage.captured.has(symbol)) return;
		for (const use of uses.get(symbol) ?? []) {
			if (use.pos < decl.end || frame(use) !== owner || !consumed.delete(use)) return;
		}
	}
	if (consumed.size) return;
	return { node, keys: shape.map(([key]) => key), sites, projected, aliases: bindings.slice(1) };
}

// A factory can return an addressable record while retaining direct field
// accesses in each caller. Demand one concrete literal and account for every
// direct call. Unknown exports, aliases of the function, overloads and other
// return paths never supply a layout proof.
export function* machineRecordFactories(compiler, uses) {
	for (const [symbol, refs] of uses) {
		const fn = symbol.valueDeclaration;
		if (!ts.isFunctionDeclaration(fn) || !ts.isSourceFile(fn.parent) || !fn.name ||
			symbol.declarations?.length !== 1 || fn.modifiers?.length || fn.asteriskToken ||
			fn.typeParameters || fn.body?.statements.length !== 1 || !compiler.graph.functions.has(fn)) continue;
		const exit = fn.body.statements[0];
		if (!ts.isReturnStatement(exit) || !exit.expression || !ts.isObjectLiteralExpression(exit.expression)) continue;
		const bindings = [];
		for (const use of refs) {
			const call = use.parent, decl = call.parent;
			if (!ts.isCallExpression(call) || call.expression !== use || call.questionDotToken ||
				compiler.graph.functionDeclaration(use) !== fn || !ts.isVariableDeclaration(decl) ||
				!ts.isIdentifier(decl.name) || decl.initializer !== call ||
				!ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const)) break;
			bindings.push(decl);
		}
		if (bindings.length === refs.length && bindings.length) yield [bindings, exit.expression];
	}
}

// A private, single-load helper can disappear completely. The caller still
// checks the field tag and applies its own numeric conversion. A conversion
// *in the helper*, another argument, or any effect keeps the normal call.
export function machineFieldHelper(compiler, param, sites, uses) {
	const fn = param.parent;
	if (fn.parameters.length !== 1 || fn.typeParameters || fn.modifiers?.length || fn.asteriskToken ||
		fn.body?.statements.length !== 1 || compiler.resolveSymbol(fn.name)?.declarations?.length !== 1) return;
	const stmt = fn.body.statements[0];
	if (!ts.isReturnStatement(stmt) || !stmt.expression) return;
	const read = stmt.expression, left = sites.get(read);
	if (!left || left.kind === 13 || !ts.isIdentifier(read.expression) ||
		compiler.resolveSymbol(read.expression)?.valueDeclaration !== param ||
		compiler.machine.report.conversions.get(read)?.mode ||
		machineFieldKind(compiler, read) !== left.kind) return;
	const calls = [];
	for (const use of uses.get(compiler.resolveSymbol(fn.name)) ?? []) {
		const call = use.parent;
		if (!ts.isCallExpression(call) || call.expression !== use || call.typeArguments ||
			call.arguments.length !== 1 || !ts.isIdentifier(call.arguments[0]) ||
			compiler.graph.functionDeclaration(use) !== fn || compiler.methodForwarders?.has(call) ||
			machineFieldKind(compiler, call, false) !== left.kind) return;
		calls.push(call);
	}
	if (calls.length) return { calls, read, plan: { decl: fn, left } };
}
