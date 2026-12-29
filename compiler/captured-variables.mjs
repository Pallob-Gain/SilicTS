// SilicTS captured variables of functions and classes. Project license not selected.
import ts from 'typescript';
import { compiledNode } from './reachability.mjs';
import { plannedCode } from './class-layouts.mjs';
import { ConstructorRuns } from './constructor-runs.mjs';
import { helperKey } from './module-owners.mjs';
import { memberKey } from './private-names.mjs';
import { MAX_REGISTERS } from './registers.mjs';
import { CALL_SLOTS, callKey, compileAgain, hasMarkup, isSingle, selectorKey, usesOuterThis } from './direct-calls.mjs';

const isStatic = node => ts.isClassStaticBlockDeclaration(node) || !!node.modifiers?.some(item => item.kind === ts.SyntaxKind.StaticKeyword);
const isType = node => ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
	ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
const isVariable = node => ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) ||
	ts.isClassLike(node) || ts.isEnumDeclaration(node) || ts.isFunctionExpression(node);
const isScope = node => ts.isBlock(node) || ts.isCaseBlock(node) || ts.isModuleBlock(node) || ts.isCatchClause(node) ||
	ts.isIterationStatement(node, false) || ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isClassStaticBlockDeclaration(node);
const inside = (node, parent) => { for (let at = node; at; at = at.parent) if (at === parent) return true; return false; };

// The code that can name a variable, or undefined for the whole program.
function blockOf(declaration) {
	for (let node = declaration.parent; node && !ts.isSourceFile(node); node = node.parent) if (isScope(node)) return node;
}

/** This function cannot name the variable, so it cannot call the method directly. */
const LOST = Symbol('lost variable');
/** A direct call can pass the variable only if its function uses it anyway. */
const OWN = Symbol('own variable');

/**
 * The variables that each function takes from outside. A direct call passes the
 * variables of its callee, so the caller needs them too, except those that a
 * new activation of the caller creates. All functions are solved together:
 * the caller and the callee always agree, and one compilation finds every
 * call that has to use the object of its function instead.
 *
 * A unit is the code of one frame: a function, the definition of a class, or
 * its constructor with the initializers of its fields. An edge leads from a
 * unit to the ones that it creates or calls.
 */
export class Captures {
	#units = new Map();
	#instances = new Map();
	#variables = new Map();
	#outer = new Map();
	#inner = new Map();
	#tokens = new Map();
	#listed;

	constructor(compiler) { this.compiler = compiler; }

	/** Finds the variables of the whole program and the calls that have no room for them. */
	solve() {
		const { compiler } = this;
		this.#listed = this.#list(compiler.graph.files.map(file => this.#unit(file)));
		this.#propagate(this.#listed);
		this.#closeCrowded();
		this.#closePassing();
		this.#closeCrowded();
		let isObject = false;
		for (const { edges } of this.#listed) for (const edge of edges) if (edge.isClosed && edge.isOnlyCalled) {
			compiler.closedCalls.add(edge.key);
			isObject = true;
		}
		if (isObject) throw compileAgain(compiler, 'A constant function has no room for its variables');
		for (const unit of this.#listed) this.#sort(unit);
	}

	/**
	 * The captured variables of a function or class by the names that its body
	 * uses. `fn` creates or calls it at the node `from` and holds them.
	 */
	of(node, fn, from, isInstance) {
		const result = new Map(), unit = this.#solved(node, isInstance);
		for (const variable of unit.order) {
			const local = this.#find(fn, variable, from);
			if (local) result.set(this.#name(variable, node), local);
		}
		if (fn.componentContext) for (const reference of this.#references(unit, fn.componentContext)) {
			const local = this.#find(fn, reference, from);
			if (local) result.set(reference.symbol, local);
		}
		return result;
	}

	/** Whether this function can name every captured variable of the other one. */
	isNamed(node, fn, from, isInstance) {
		return this.#solved(node, isInstance).order.every(variable => !this.#hasLocal(variable) || this.#find(fn, variable, from));
	}

	/** The name of a captured variable in the code at `to`, from its name in the code at `from`. */
	rename(symbol, from, to) {
		const { classes } = this.compiler, name = classes.outerNames?.get(symbol), target = (name ?? symbol)?.valueDeclaration;
		if (!target || !ts.isClassDeclaration(target)) return symbol;
		return (name || !inside(from, target)) && inside(to, target) ? classes.outerName(target) : name ?? symbol;
	}

	/**
	 * A call finds no slot or no cell for a variable of this function. Closes
	 * the direct calls that carry it, so that the next compilation uses the
	 * objects of those methods. Without such a call the error is real.
	 */
	release(node, symbol, call, isInstance = false) {
		const { compiler } = this, { closedCalls } = compiler, count = closedCalls.size;
		const name = compiler.classes.outerNames?.get(symbol) ?? symbol, region = this.#list([this.#unit(node, isInstance)]);
		for (const { edges } of region) for (const edge of edges)
			if (!edge.isClosed && edge.key && (!symbol || [...edge.to.need ?? []].some(variable => variable.symbol === name))) closedCalls.add(edge.key);
		if (call && compiler.asyncLanguage.directCalls.calls.has(call)) closedCalls.add(callKey(call, node));
		if (closedCalls.size > count) throw compileAgain(compiler, 'A direct call cannot pass the variables of its function');
	}

	/** Closes every function that takes a selector and also variables, but has no way to receive both. */
	releaseSelectors() {
		const { compiler } = this, { asyncLanguage: { directCalls }, classes } = compiler;
		const heap = compiler.machineFields ?? compiler.typedHeap;
		for (const unit of this.#listed) {
			const { node } = unit;
			if (!ts.isFunctionLike(node) || !this.#count(unit)) continue;
			const selectors = node.parameters.filter(parameter => classes.selectors?.get(parameter)?.some(plan => plan.tag) || compiler.receiverRelays?.get(parameter)).length;
			if (selectors && (heap?.signatures.get(node) || !directCalls.has(node) || this.#count(unit) + node.parameters.length + selectors > CALL_SLOTS))
				compiler.closedCalls.add(selectorKey(node));
		}
	}

	/** Whether what this function creates or calls takes variables only to call something else. */
	passes(name) {
		return this.#list(this.#children(name)).some(({ edges }) => edges.some(edge => edge.key && !edge.isClosed && this.#count(edge.to)));
	}

	#unit(node, isInstance = false) {
		const units = isInstance ? this.#instances : this.#units;
		let unit = units.get(node);
		if (!unit) {
			units.set(node, unit = { node, isInstance, items: [], edges: [], callers: [], bound: new Map() });
			this.#scan(unit);
		}
		return unit;
	}

	#solved(node, isInstance) {
		const unit = this.#unit(node, isInstance);
		if (!unit.order) {
			const region = this.#list([unit]);
			this.#propagate(region);
			for (const other of region) if (!other.order) this.#sort(other);
		}
		return unit;
	}

	#scan(unit) {
		const { compiler } = this, { node } = unit, { graph, asyncLanguage, classes } = compiler, { directCalls } = asyncLanguage;
		// The code of a planned construction runs here, not in its class. The
		// parameters of that constructor are registers of this function.
		let isPlanned = false;
		const isRegister = ({ declaration }) => isPlanned && !!declaration && ts.isParameter(declaration);
		const read = variable => { if (variable && !isRegister(variable) && !this.#isBound(unit, variable)) unit.items.push({ variable }); };
		const enter = (target, options) => {
			const edge = { from: unit, to: this.#unit(target, options?.isInstance), ...options };
			if (unit.edges.some(other => other.to === edge.to && other.key === edge.key)) return;
			unit.edges.push(edge); unit.items.push({ edge });
			edge.to.callers.push(edge);
			if (edge.isOnlyCalled) (edge.object.calls ??= []).push(edge);
		};
		const visit = item => {
			item = compiledNode(compiler, item);
			if (!item || isType(item) && !ts.isExpressionWithTypeArguments(item) || graph.namespaces.has(item)) return;
			if (ts.isExpressionWithTypeArguments(item)) return visit(item.expression);
			if (ts.isHeritageClause(item) && item.token === ts.SyntaxKind.ImplementsKeyword) return;
			// A proven class test consumes the receiver's selector or tag.
			// No constructor reference crosses this call boundary.
			if (compiler.classGuards?.has(item)) return visit(item.left);
			const cell = compiler.numericAdapters?.nodes.get(item)?.cell;
			if (cell) read(this.#variable(cell));
			const code = plannedCode(compiler, item);
			if (code.length) {
				const wasPlanned = isPlanned;
				isPlanned = true;
				code.forEach(visit);
				isPlanned = wasPlanned;
			}
			if (item !== node && ts.isClassLike(item)) return enter(item);
			if (item !== node && ts.isFunctionLike(item)) {
				// A declared function belongs to the code that names it, and a
				// constant that is only called to its callers.
				if (ts.isFunctionDeclaration(item) || ts.isVariableDeclaration(item.parent) && directCalls.has(item)) return;
				// The class reads the decorators and the computed name of a member.
				item.modifiers?.forEach(visit);
				if (item.name && !ts.isIdentifier(item.name)) visit(item.name);
				if (item.body) enter(item);
				return;
			}
			if (ts.isPrivateIdentifier(item)) {
				const info = memberKey(item) ? undefined : classes.privateInfo(item);
				if (info) read(this.#token(info.record));
			} else if (ts.isPropertyAccessExpression(item) || ts.isIdentifier(item) && !(ts.isPropertyAccessExpression(item.parent) && item.parent.name === item)) {
				if (!ts.isIdentifier(item) && ts.isIdentifier(item.expression)) (unit.accesses ??= []).push(item);
				this.#enterName(item, isPlanned ? node : item, read, enter);
			}
			this.#enterMethods(item, enter);
			this.#enterRun(compiler.machineFields?.starts.get(item), item, enter);
			ts.forEachChild(item, visit);
		};
		if (ts.isClassLike(node)) this.#scanClass(unit, visit, enter);
		else if (ts.isFunctionLike(node)) {
			for (const parameter of node.parameters) visit(parameter);
			visit(node.body);
		} else ts.forEachChild(node, visit);
	}

	#scanClass({ node, isInstance }, visit, enter) {
		const { compiler } = this, isField = member => ts.isPropertyDeclaration(member) && !isStatic(member);
		if (isInstance) {
			if (compiler.machineFields?.unrun.has(node)) return;
			for (const member of node.members) {
				if (!compiledNode(compiler, member)) continue;
				if (ts.isConstructorDeclaration(member)) { member.parameters.forEach(visit); visit(member.body); }
				else if (isField(member) && member.initializer) visit(member.initializer);
			}
			this.#enterRun(compiler.machineFields?.running.get(node)?.base, node, enter);
			return;
		}
		node.modifiers?.forEach(visit);
		node.heritageClauses?.forEach(visit);
		// Its constructions call such a constructor. The class does not have it.
		if (!compiler.machineFields?.running.has(node)) enter(node, { isInstance: true });
		for (const member of node.members) {
			if (!compiledNode(compiler, member) || ts.isConstructorDeclaration(member)) continue;
			if (!isField(member)) { visit(member); continue; }
			member.modifiers?.forEach(visit);
			visit(member.name);
		}
	}

	// The variable and the function behind a name.
	#enterName(item, at, read, enter) {
		const { compiler } = this, { graph, asyncLanguage } = compiler, declared = graph.functionDeclaration(item);
		const value = asyncLanguage.valueSymbol(item), symbol = value ?? compiler.resolveSymbol(item), declaration = symbol?.valueDeclaration;
		if (value) read(this.#variable(value, declared.parent));
		// The field of a parameter property has the same declaration as the parameter.
		else if (declaration && isVariable(declaration) && !(symbol.flags & ts.SymbolFlags.Property)) read(this.#variableOf(symbol, declaration, at));
		const { directCalls } = asyncLanguage, constant = declaration?.name !== item && directCalls.called(item, symbol);
		if (constant) {
			const isOnlyCalled = directCalls.arrows.get(symbol) === constant;
			enter(constant, { key: callKey(item, constant), isOnlyCalled, object: this.#variableOf(symbol, declaration, at) });
		} else if (declared?.body && graph.functions.has(declared)) enter(declared);
	}

	// The methods and accessors that this access runs directly.
	#enterMethods(node, enter) {
		const { compiler } = this, { classes } = compiler, slot = classes.directSlot(node), wrapper = compiler.receiverWrappers?.get(node), choice = compiler.methodChoices?.get(node);
		if (!slot && !wrapper && !choice) return;
		// A choice calls the member of each class that the receiver can have.
		const part = ts.isAssignmentTarget(node) ? arm => [arm.get, arm.set] : arm => [arm.method ?? arm.get];
		for (const method of new Set([slot?.method, slot?.arrow, slot?.get, slot?.set, wrapper, ...choice?.arms.flatMap(part) ?? []])) {
			if (!method?.body || !compiledNode(compiler, method) || !compiledNode(compiler, method.parent) || compiler.closedHelpers?.has(helperKey(method)) || !classes.isCallable(method)) continue;
			const key = callKey(node, method);
			if (!compiler.closedCalls.has(key)) enter(method, { key, isMethod: true });
		}
	}

	// The constructor that a construction or super() calls directly.
	#enterRun(plan, node, enter) {
		const target = ConstructorRuns.owner(plan)?.node, key = target && callKey(node, target);
		if (target && !this.compiler.closedCalls.has(key)) enter(target, { key, isInstance: true, isMethod: true, isRun: true });
	}

	#variable(symbol, place, options) {
		if (!this.#variables.has(symbol)) this.#variables.set(symbol, { symbol, place, block: place && !ts.isSourceFile(place) ? place : undefined, isSingle: true, ...options });
		return this.#variables.get(symbol);
	}

	#variableOf(symbol, declaration, at) {
		if (declaration.getSourceFile().isDeclarationFile) return;
		if (ts.isClassLike(declaration)) return inside(at, declaration) ? this.#innerName(symbol, declaration) : this.#outerName(symbol, declaration);
		return this.#variables.get(symbol) ?? this.#variable(symbol, declaration, { block: blockOf(declaration), isSingle: isSingle(declaration), declaration });
	}

	// The name of a class inside of its body is a variable of its own.
	#innerName(symbol, node) {
		if (!this.#inner.has(node)) this.#inner.set(node, { symbol, place: node, block: node, isSingle: isSingle(node), isInner: true,
			outer: ts.isClassDeclaration(node) ? this.#outerName(symbol, node) : undefined });
		return this.#inner.get(node);
	}

	#outerName(symbol, node) {
		if (!this.#outer.has(node)) this.#outer.set(node, { symbol, place: node.parent, block: blockOf(node), isSingle: isSingle(node), declaration: node });
		return this.#outer.get(node);
	}

	#token(record) {
		if (!this.#tokens.has(record)) this.#tokens.set(record, { symbol: record.token, place: record.node, block: record.node, isSingle: false, record });
		return this.#tokens.get(record);
	}

	// Each activation of a unit creates the variables inside of it.
	#isBound(unit, variable) {
		if (!variable.place) return false;
		let result = unit.bound.get(variable);
		if (result === undefined) unit.bound.set(variable, result = !(unit.isInstance && variable.place === unit.node) && inside(variable.place, unit.node));
		return result;
	}

	// The variable of the callee as the caller names it, undefined if the
	// caller creates it, or LOST if a direct call of a method cannot pass it.
	#across({ from, to, isMethod, isRun }, variable) {
		// Only the members of a class can name its hidden table. The brand of a
		// private method shows that the object belongs to the same table. The
		// caller of a function that takes the table for a public method could
		// not call that function directly.
		if (isMethod && variable.record) {
			if (!inside(from.node, variable.place)) return LOST;
			return ts.isPrivateIdentifier(to.node.name) ? variable : isSingle(variable.place) ? OWN : LOST;
		}
		// The name inside of a class has its value before the outer one, while
		// the static members still start and can call a method. A construction
		// reads the outer name first, so its constructor never runs too early.
		if (isMethod && (!variable.isSingle || !isRun && variable.isInner && !this.compiler.classes.isReady(variable.place))) return LOST;
		if (variable.isInner && !inside(from.node, variable.place)) {
			variable = variable.outer;
			if (!variable) return isMethod ? LOST : undefined;
		}
		if (this.#isBound(from, variable)) return;
		return isMethod && variable.block && !inside(from.node, variable.block) ? LOST : variable;
	}

	// The units that these ones reach through open edges, callees first.
	#list(roots, seen = new Set()) {
		const units = [];
		for (const root of roots) {
			if (seen.has(root)) continue;
			seen.add(root);
			const stack = [[root, 0]];
			while (stack.length) {
				const entry = stack.at(-1), edge = entry[0].edges[entry[1]++];
				if (!edge) { units.push(entry[0]); stack.pop(); }
				else if (!edge.isClosed && !seen.has(edge.to)) { seen.add(edge.to); stack.push([edge.to, 0]); }
			}
		}
		return units;
	}

	// The smallest sets that agree along every open edge.
	#propagate(units) {
		const active = new Set(units);
		for (let isLost = true; isLost;) {
			isLost = false;
			const work = [], tables = [];
			const add = (unit, variable) => {
				if (unit.need.has(variable)) return;
				unit.need.add(variable); work.push([unit, variable]);
			};
			for (const unit of units) unit.need = new Set();
			for (const unit of units) for (const { variable, edge } of unit.items) {
				if (variable) add(unit, variable);
				// The caller then reads the constant.
				else if (edge.isClosed && edge.isOnlyCalled && !this.#isBound(unit, edge.object)) add(unit, edge.object);
			}
			while (work.length) {
				const [unit, variable] = work.pop();
				for (const edge of unit.callers) {
					if (edge.isClosed || !active.has(edge.from)) continue;
					const own = this.#across(edge, variable);
					if (own === LOST) edge.isClosed = isLost = true;
					else if (own === OWN) tables.push([edge, variable]);
					else if (own) add(edge.from, own);
				}
			}
			for (const [edge, variable] of tables) if (!edge.isClosed && !edge.from.need.has(variable)) edge.isClosed = isLost = true;
		}
	}

	#count(unit) {
		let count = 0;
		for (const variable of unit.need) if (this.#hasLocal(variable)) count++;
		return count;
	}

	// Whether the program keeps this variable in a register or cell. The value
	// of a constant or a static handle is part of the code.
	#hasLocal(variable) {
		// A closed call uses the object of the constant.
		if (variable.calls?.some(edge => edge.isClosed)) return true;
		if (variable.hasLocal !== undefined) return variable.hasLocal;
		const { compiler } = this, { asyncLanguage } = compiler, { symbol, record, declaration } = variable;
		const isKept = () => {
			if (record) return !record.plain || record.table;
			if (!declaration || ts.isClassLike(declaration)) return true;
			if (ts.isEnumDeclaration(declaration)) return !declaration.modifiers?.some(item => item.kind === ts.SyntaxKind.ConstKeyword);
			if (!asyncLanguage.captured.has(symbol) && !asyncLanguage.copiedCaptures?.has(symbol) || compiler.unusedModuleValues?.has(declaration)) return false;
			return !(ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const &&
				ts.isSourceFile(declaration.parent.parent.parent) && asyncLanguage.staticSetup(declaration.initializer));
		};
		return variable.hasLocal = isKept();
	}

	// The code of a component, or of a callback that an array method runs in
	// place, belongs to the function around it. Nothing calls it with arguments.
	#isPart(unit) {
		const { node } = unit;
		return unit.isPart ??= ts.isFunctionLike(node) && (!!this.compiler.asyncLanguage.inlineCall(node) ||
			node.getSourceFile().languageVariant === ts.LanguageVariant.JSX && hasMarkup(node));
	}

	// How many slots a call of this unit would need above the limit.
	#excess(unit) {
		const { node, isInstance, need } = unit;
		if (ts.isSourceFile(node) || this.#isPart(unit)) return 0;
		const count = this.#count(unit), { classes } = this.compiler;
		const token = owner => {
			const record = classes.record(owner);
			return Number(![...need].some(variable => variable.record === record) && (isInstance ? !record.plain || record.table : classes.needsEnvironment(record, node)));
		};
		const run = isInstance && this.compiler.machineFields?.running.get(node);
		if (run) return count + 1 + run.parameters.length - CALL_SLOTS;
		if (ts.isClassLike(node)) return count + (isInstance ? token(node) + 2 : 0) - CALL_SLOTS;
		const parameters = node.parameters.filter(parameter => parameter.name.text !== 'this').length;
		const free = CALL_SLOTS - count - parameters;
		if (free >= 2) return 0;
		const isMember = ts.isMethodDeclaration(node) || ts.isAccessor(node), owner = ts.findAncestor(node.parent, ts.isClassLike);
		const hasReceiver = isMember || parameters < node.parameters.length || usesOuterThis(node);
		return Number(hasReceiver) + (owner && !(isMember && node.parent !== owner) ? token(owner) : 0) - free;
	}

	// The callees come first. A call that they give up also helps their callers.
	#closeCrowded() {
		for (;;) {
			const crowded = this.#listed.filter(unit => this.#excess(unit) > 0);
			if (!crowded.length || !crowded.map(unit => this.#fit(unit)).some(Boolean)) return;
			this.#propagate(this.#listed);
		}
	}

	// Closes calls until this unit has room, first the ones with the most
	// variables. A call of a function without an object needs another compilation.
	#fit(unit) {
		const region = this.#list([unit]);
		const isFull = () => { this.#propagate(region); return this.#excess(unit) > 0; };
		if (!isFull()) return false;
		const edges = region.flatMap(({ edges }) => edges.filter(edge => edge.key && !edge.isClosed)).map(edge => ({ edge, width: this.#count(edge.to) }))
			.filter(({ width }) => width).sort((left, right) => Number(!!left.edge.isOnlyCalled) - Number(!!right.edge.isOnlyCalled) || right.width - left.width).map(({ edge }) => edge);
		const close = count => edges.forEach((edge, i) => edge.isClosed = i < count);
		let low = 0, high = edges.length;
		close(high);
		if (isFull()) { close(0); return false; }
		while (high - low > 1) {
			const middle = low + high >> 1;
			close(middle);
			if (isFull()) low = middle; else high = middle;
		}
		close(high);
		// Some of them carry only what another one also needs.
		for (let i = high - 2; i >= 0 && i >= high - 64; i--) {
			edges[i].isClosed = false;
			if (isFull()) edges[i].isClosed = true;
		}
		return true;
	}

	// A function without registers for all variables of its classes and callees
	// does not pass the ones that they only need for a call of another function.
	#closePassing() {
		const names = new Set([...this.compiler.closedHelpers ?? []].filter(key => key.startsWith('passes ')).map(key => key.slice(7)));
		// A startup that is clearly too large needs no failed compilation first.
		const isEarly = !names.has('startup') && this.#size('startup') > MAX_REGISTERS;
		if (isEarly) names.add('startup');
		for (const name of names) {
			const size = this.#size(name), reached = new Map();
			for (const child of this.#children(name)) for (const { edges } of this.#list([child])) for (const edge of edges) {
				if (!edge.key || edge.isClosed) continue;
				if (!reached.has(edge)) reached.set(edge, new Set());
				reached.get(edge).add(child);
			}
			for (const edge of reached.keys()) edge.isClosed = true;
			this.#propagate(this.#listed);
			for (const [edge, users] of reached) {
				const symbols = [...edge.to.need].filter(variable => this.#hasLocal(variable)).map(({ symbol }) => symbol);
				if ([...users].every(({ need }) => { const known = new Set([...need].map(({ symbol }) => symbol)); return symbols.every(symbol => known.has(symbol)); }))
					edge.isClosed = false;
			}
			this.#propagate(this.#listed);
			// The objects of the called functions can need more than the calls.
			// An early choice is only a guess, so it has to make enough room.
			if (this.#size(name) <= (isEarly && name === 'startup' ? MAX_REGISTERS - 16 : size)) continue;
			for (const edge of reached.keys()) edge.isClosed = false;
			this.#propagate(this.#listed);
		}
	}

	// The registers that this function needs at least. All variables that its
	// classes and callees take have a cell, and one of them gets its variables
	// side by side.
	#size(name) {
		const variables = new Set();
		let widest = 0;
		for (const child of this.#children(name)) {
			widest = Math.max(widest, this.#count(child));
			for (const variable of child.need) if (this.#hasLocal(variable)) variables.add(variable);
		}
		return variables.size + widest;
	}

	// What the function with this name creates or calls.
	#children(name) {
		const owners = new Set(name === 'startup' ? this.#listed.filter(({ node }) => ts.isSourceFile(node))
			: this.#listed.filter(({ node }) => ts.isFunctionLike(node) && helperKey(node) === name));
		const children = new Set();
		for (const { edges } of owners) for (const { key, to } of edges) if (!key) (this.#isPart(to) ? owners : children).add(to);
		// A constant function without direct calls gets its object from here.
		const nodes = new Set([...owners].map(({ node }) => node));
		for (const { edges } of this.#listed) for (const { isClosed, isOnlyCalled, object, to } of edges)
			if (isClosed && isOnlyCalled && nodes.has(ts.findAncestor(object.declaration, node => ts.isFunctionLike(node) || ts.isSourceFile(node)))) children.add(to);
		return children;
	}

	// The order of the source keeps the slots of a function stable.
	#sort(unit) {
		const order = new Set();
		for (const { variable, edge } of unit.items) {
			if (variable) order.add(variable);
			else if (!edge.isClosed) for (const inner of edge.to.order ?? edge.to.need) {
				const own = this.#across(edge, inner);
				if (own && own !== LOST && own !== OWN) order.add(own);
			}
		}
		unit.order = [...order];
	}

	#name({ symbol, isInner, declaration }, at) {
		return !isInner && declaration && ts.isClassDeclaration(declaration) && inside(at, declaration) ? this.compiler.classes.outerName(declaration) : symbol;
	}

	#find(fn, variable, from) {
		const local = fn.localSymbol(this.#name(variable, from));
		if (local || variable.record || variable.isInner && inside(from, variable.place)) return local;
		return this.compiler.asyncLanguage.startup?.localSymbol(variable.symbol);
	}

	// A property of a component can stand for a constant of the module.
	#references(unit, context) {
		const { compiler } = this, found = new Set();
		for (const { accesses = [] } of this.#list([unit])) for (const access of accesses) {
			const prop = compiler.components?.prop(access, context);
			if (prop?.kind !== 'ref') continue;
			const symbol = compiler.resolveSymbol(prop.node), declaration = symbol?.valueDeclaration;
			if (declaration && isVariable(declaration)) found.add(this.#variableOf(symbol, declaration, prop.node));
		}
		return found;
	}
}
