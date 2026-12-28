// SilicTS functions that are only called. Project license not selected.
import ts from 'typescript';
import { helperKey } from './module-owners.mjs';
import { compiledNode } from './reachability.mjs';

const isFunction = node => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const isImported = node => ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isExportSpecifier(node) || ts.isExportAssignment(node);

/** The most arguments of a call, together with its receiver and the captured variables. */
export const CALL_SLOTS = 32;

/**
 * The captured variables of a function. `collect` also returns the ones that
 * the function needs only to call a method directly, by the pair of the calling
 * function and the method. If all of them need more than `room` slots, some
 * calls go through the object of the method again. A pair of another function
 * can be compiled already, so the program then compiles again.
 */
export function fitCaptures(compiler, node, room, collect) {
	let isOther = false;
	for (;;) {
		const pairs = new Map(), captures = collect(pairs);
		if (captures.size > room && pairs.size) {
			const [key, { caller }] = [...pairs].reduce((widest, pair) => pair[1].symbols.size > widest[1].symbols.size ? pair : widest);
			compiler.closedCalls.add(key);
			isOther ||= caller !== node;
		} else if (isOther) throw compileAgain(compiler, 'A direct call of a method has no room for its variables');
		else return captures;
	}
}

/** Names a function whose object can exist, so that no caller passes the class of an argument. */
export const selectorKey = declaration => '?' + helperKey(declaration);
/** The error that makes compileSourceArtifact start again with a longer list of closed calls. */
export const compileAgain = ({ closedCalls }, reason) => Object.assign(new Error(reason), { closedCalls });

// Another run of the code around a declaration has a variable of its own. A
// method of an older object keeps the older one.
export function isSingle(declaration) {
	for (let node = declaration?.parent; node; node = node.parent) {
		if (ts.isSourceFile(node)) return true;
		if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isIterationStatement(node, false)) return false;
	}
	return false;
}

// An arrow function in a constant uses the this of the code around it.
function usesOuterThis(node) {
	if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword) return true;
	return !!ts.forEachChild(node, child => (!ts.isFunctionLike(child) || ts.isArrowFunction(child)) && !ts.isClassLike(child) && usesOuterThis(child));
}

const hasMarkup = node => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node) || !!ts.forEachChild(node, hasMarkup);

/**
 * Finds the calls of known functions. Such a call passes the captured variables
 * as leading arguments. A function that the program only calls in this way needs
 * no object. Any other use keeps the object, and a call whose arguments do not
 * fit uses it.
 */
export class DirectCalls {
	/** The declared functions that are only called. */
	functions = new Set();
	/** The function of each constant that is only called, by the symbol of the constant. */
	arrows = new Map();
	/** The function of each constant that also has other uses. */
	shared = new Map();
	/** The calls that can pass the captured variables. */
	calls = new Set();

	constructor(compiler) {
		this.compiler = compiler;
		const { graph } = compiler, candidates = new Map(), names = new Set(), aliases = [], ids = [];
		const add = (name, fn, declaration) => {
			const symbol = compiler.resolveSymbol(name);
			if (symbol?.declarations?.length !== 1 || compiler.closedHelpers?.has(helperKey(fn))) return;
			candidates.set(symbol, { fn, declaration, calls: [], isShared: false });
			names.add(name.text);
		};
		const visit = node => {
			node = compiledNode(compiler, node);
			if (!node) return;
			if (ts.isIdentifier(node)) ids.push(node);
			if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node) || ts.isImportClause(node)) aliases.push(node);
			if (ts.isFunctionDeclaration(node)) {
				if (node.body && node.name && graph.functions.has(node) && this.#isPlain(node) && !this.#isDrawn(node)) add(node.name, node, node);
			} else if (ts.isVariableDeclaration(node) && this.#isConstantFunction(node)) add(node.name, node.initializer, node);
			ts.forEachChild(node, visit);
		};
		for (const file of graph.files) visit(file);
		if (!candidates.size) return;
		for (const { name } of aliases) if (name) names.add(name.text);
		// const api = { read, write } stays a table while the program only calls api.read().
		for (const table of graph.namespaces) for (const { name } of table.initializer.properties) names.add(name.text);
		for (const id of ids) {
			if (!names.has(id.text)) continue;
			const { parent } = id, member = ts.isPropertyAccessExpression(parent) && parent.name === id ? parent : undefined;
			const declared = member && graph.functionDeclaration(member);
			const symbol = compiler.resolveSymbol(declared?.name ?? id), candidate = candidates.get(symbol);
			if (!candidate || candidate.declaration.name === id || isImported(parent) || ts.isTypeQueryNode(parent)) continue;
			if (this.#isTable(parent)) continue;
			const callee = member ?? id, call = callee.parent;
			if ((!member || declared || this.#isModule(member.expression)) && ts.isCallExpression(call) && call.expression === callee &&
				this.#fits(call, candidate.fn) && this.#isReady(id, candidate)) candidate.calls.push(call);
			else candidate.isShared = true;
		}
		for (const [symbol, { fn, declaration, calls, isShared }] of candidates) {
			if (!calls.length) continue;
			if (fn !== declaration) (isShared ? this.shared : this.arrows).set(symbol, fn);
			else if (!isShared) this.functions.add(fn);
			for (const call of calls) this.calls.add(call);
		}
		this.#dropEarly();
	}

	/** The function that this name or member calls, if it is that of a constant. */
	called(node, symbol) {
		const { parent } = node;
		return this.arrows.get(symbol) ?? (this.shared.size && ts.isCallExpression(parent) && parent.expression === node && this.calls.has(parent) ? this.shared.get(symbol) : undefined);
	}

	/** The function behind the name of a constant, also in write(m.name). */
	arrow(node) {
		if (!this.arrows.size && !this.shared.size) return;
		if (ts.isPropertyAccessExpression(node)) {
			if (node.questionDotToken || !this.#isModule(node.expression)) return;
			node = node.name;
		}
		if (!ts.isIdentifier(node)) return;
		const symbol = this.compiler.resolveSymbol(node);
		return this.arrows.get(symbol) ?? this.shared.get(symbol);
	}

	/** Whether each call of this function can pass its captured variables. */
	has(fn) { return this.functions.has(fn) || ts.isVariableDeclaration(fn.parent) && this.arrows.get(this.compiler.resolveSymbol(fn.parent.name)) === fn; }

	/** This constant keeps its function object. */
	keep(declaration) {
		const symbol = this.compiler.resolveSymbol(declaration.name);
		this.arrows.delete(symbol); this.shared.delete(symbol);
	}

	#isPlain(fn) { return !fn.asteriskToken && !fn.parameters.some(p => ts.isIdentifier(p.name) && p.name.text === 'this'); }

	// A widget function has its own copy of each function inside.
	#isDrawn(node) {
		let outer;
		for (let parent = node.parent; parent; parent = parent.parent) if (ts.isFunctionLike(parent)) outer = parent;
		if (!outer || outer.getSourceFile().languageVariant !== ts.LanguageVariant.JSX) return false;
		this.markup ??= new Map();
		if (!this.markup.has(outer)) this.markup.set(outer, hasMarkup(outer));
		return this.markup.get(outer);
	}

	#isConstantFunction(node) {
		const { initializer: fn, name, parent } = node;
		return !!fn && isFunction(fn) && !fn.name && ts.isIdentifier(name) && ts.isVariableDeclarationList(parent) && !!(parent.flags & ts.NodeFlags.Const) &&
			ts.isVariableStatement(parent.parent) && (ts.isSourceFile(parent.parent.parent) || ts.isBlock(parent.parent.parent)) &&
			this.#isPlain(fn) && !usesOuterThis(fn) && !this.compiler.numericAdapters?.nodes.has(fn) && !this.#isDrawn(node);
	}

	#isModule(node) {
		return ts.isIdentifier(node) && !!this.compiler.resolveSymbol(node)?.declarations?.some(ts.isSourceFile);
	}

	#isTable(node) {
		return (ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) && this.compiler.graph.namespaces.has(node.parent.parent);
	}

	#fits(call, { parameters }) {
		const rest = parameters.at(-1)?.dotDotDotToken;
		return !ts.isOptionalChain(call) && !call.questionDotToken && !call.arguments.some(ts.isSpreadElement) &&
			(rest || call.arguments.length <= parameters.length) &&
			parameters.slice(call.arguments.length).every(p => p.initializer || p.questionToken || p.dotDotDotToken);
	}

	// A constant of a block has its value after its statement. A declared
	// function can run before that statement, so its calls prove nothing.
	#isReady(id, { fn, declaration }) {
		if (fn === declaration || ts.isSourceFile(declaration.parent.parent.parent)) return true;
		const block = declaration.parent.parent.parent;
		for (let node = id; node !== block; node = node.parent) if (node === fn) return true;
		if (id.pos < declaration.end) return false;
		for (let node = id; node !== block; node = node.parent) if (ts.isFunctionDeclaration(node)) return false;
		return true;
	}

	// The code of a module runs in the order of its statements. A function or a
	// class runs only after the program has named it. A constant that such code
	// can call before its statement keeps its object, so the program stops there.
	#dropEarly() {
		const { compiler } = this, { graph } = compiler, waiting = new Map(), visited = new Set();
		for (const [symbol, fn] of [...this.arrows, ...this.shared]) if (ts.isSourceFile(fn.parent.parent.parent.parent)) waiting.set(symbol, fn);
		if (!waiting.size) return;
		const early = new Set(), waits = new Set(waiting.values());
		const enter = node => { if (!visited.has(node)) { visited.add(node); ts.forEachChild(node, visit); } };
		const visit = node => {
			node = compiledNode(compiler, node);
			if (!node || !waiting.size) return;
			if (ts.isExpressionWithTypeArguments(node)) return visit(node.expression);
			if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isFunctionDeclaration(node)) return;
			if (ts.isClassDeclaration(node)) {
				node.modifiers?.forEach(visit);
				node.heritageClauses?.forEach(visit);
				for (const member of node.members) {
					member.modifiers?.forEach(visit);
					if (member.name && ts.isComputedPropertyName(member.name)) visit(member.name);
					if (ts.isClassStaticBlockDeclaration(member) || ts.isPropertyDeclaration(member) && ts.hasStaticModifier(member)) enter(member);
				}
				return;
			}
			if (ts.isVariableDeclaration(node) && waits.has(node.initializer)) {
				waiting.delete(compiler.resolveSymbol(node.name));
				return;
			}
			if (ts.isIdentifier(node)) {
				const symbol = compiler.resolveSymbol(node), declaration = graph.functionDeclaration(node) ?? symbol?.valueDeclaration;
				if (waiting.has(symbol)) early.add(symbol);
				const fn = waiting.get(symbol) ?? this.arrows.get(symbol) ?? this.shared.get(symbol);
				if (waits.has(fn)) enter(fn);
				else if (declaration && (ts.isFunctionDeclaration(declaration) && declaration.body || ts.isClassDeclaration(declaration))) enter(declaration);
				return;
			}
			ts.forEachChild(node, visit);
		};
		for (const file of graph.files) for (const statement of file.statements) visit(statement);
		for (const symbol of early) { this.arrows.delete(symbol); this.shared.delete(symbol); }
	}
}
