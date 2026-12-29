// uVM static component composition. Project license not yet selected.
import ts from 'typescript';
import { canvasReference } from './widgets.mjs';

const unwrap = node => { while (ts.isParenthesizedExpression(node)) node = node.expression; return node; };
const scalar = value => value === null || ['number', 'string', 'boolean'].includes(typeof value);

/**
 * Compile-time fixed group of independent scalar state ids. A group exists only in the
 * compiler: every element is an ordinary state slot, so reads and writes cost the same as
 * hand-written state declarations and no runtime object is created.
 */
export class StateGroup {
	constructor(kind, members, fields, name = 'state group') { this.kind = kind; this.members = members; this.fields = fields; this.name = name; }
}

/** Expand the retained widget tree at build time, without evaluating application source. */
export class ComponentTemplates {
	constructor(compiler, decodeText) { this.compiler = compiler; this.decodeText = decodeText; this.stack = []; this.declarations = new Set(); }
	prop(node, context = this.compiler.componentContext) {
		node = unwrap(node);
		if (!context || !ts.isPropertyAccessExpression(node) || node.questionDotToken || !ts.isIdentifier(node.expression)) return;
		return context.props.get(this.compiler.checker.getSymbolAtLocation(node.expression))?.get(node.name.text);
	}
	state(node, context = this.compiler.componentContext, states = this.compiler.stateSymbols) {
		node = unwrap(node);
		if (ts.isIdentifier(node)) {
			const id = states.get(this.compiler.checker.getSymbolAtLocation(node));
			return typeof id === 'number' ? id : undefined;
		}
		const prop = this.prop(node, context);
		if (prop?.kind === 'state') return prop.id;
		return this.member(node, context, states);
	}
	group(node, context = this.compiler.componentContext, states = this.compiler.stateSymbols) {
		node = unwrap(node);
		if (ts.isIdentifier(node)) {
			const value = states.get(this.compiler.checker.getSymbolAtLocation(node));
			return value instanceof StateGroup ? value : undefined;
		}
		const prop = this.prop(node, context);
		if (prop?.kind === 'group') return prop.group;
	}
	/**
	 * The position of `group[index]` when the build can work it out: a literal, a folded constant
	 * (`COUNT - 1`, `group.length - 1`), a scalar prop or a JSX map index. Such an access costs the
	 * same as a named state. Undefined means the index is known only at runtime.
	 */
	staticIndex(group, index, node, context = this.compiler.componentContext) {
		index = unwrap(index);
		const prop = this.prop(index, context);
		let value;
		if (ts.isNumericLiteral(index)) value = Number(index.text);
		else if (prop?.kind === 'scalar') value = prop.value;
		else if (prop) return undefined;
		else try { value = this.compiler.staticValue(index, true); } catch { return undefined; }
		if (!Number.isInteger(value) || value < 0 || value >= group.members.length) {
			// The code around t[Slot.Extra] can still prevent such a read.
			if (this.compiler.readsMember(index)) return undefined;
			this.compiler.fail(node, `State index ${String(value)} is outside ${group.name} (0..${group.members.length - 1})`);
		}
		return value;
	}
	/**
	 * `group[index]` with an index known only at runtime. Code reads or writes it through a
	 * bounds-checked branch over the group's states; a reactive binding depends only on the
	 * element it read and on what the index read.
	 */
	dynamicMember(node, context = this.compiler.componentContext, states = this.compiler.stateSymbols) {
		node = unwrap(node);
		if (!ts.isElementAccessExpression(node) || node.questionDotToken) return;
		const group = this.group(node.expression, context, states);
		if (group?.kind !== 'array') return;
		const index = unwrap(node.argumentExpression);
		if (this.staticIndex(group, index, node, context) === undefined) return { group, index, node };
	}
	/** Resolves `group[index]` and `group.field` to the element's state id; other nodes yield undefined. */
	member(node, context, states) {
		if (ts.isElementAccessExpression(node) && !node.questionDotToken) {
			const group = this.group(node.expression, context, states);
			if (!group) return undefined;
			if (group.kind !== 'array') this.compiler.fail(node, 'Only array state groups support index access');
			const position = this.staticIndex(group, node.argumentExpression, node, context);
			// Only a component prop reaches here with a runtime index: props are fixed at build time.
			if (position === undefined)
				this.compiler.fail(node, `A component prop needs ${group.name}[index] with a build-time index (a constant, a scalar prop or a map index); pass the whole group and index it inside the component instead`);
			return group.members[position];
		}
		if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && node.name.text !== 'value') {
			const group = this.group(node.expression, context, states);
			if (!group || group.kind !== 'object') return undefined;
			if (!group.fields.has(node.name.text)) this.compiler.fail(node.name, `Unknown state field ${node.name.text}`);
			return group.fields.get(node.name.text);
		}
	}
	expand(node, parent) {
		const compiler = this.compiler;
		const opening = ts.isJsxElement(node) ? node.openingElement : node;
		if (!ts.isIdentifier(opening.tagName) || opening.typeArguments?.length) return false;
		const declaration = compiler.graph.functionDeclaration(opening.tagName);
		if (!declaration || !compiler.graph.functions.has(declaration)) return false;
		const children = ts.isJsxElement(node) ? node.children : [];
		if (children.some(child => !(ts.isJsxText(child) && !child.text.trim()) && !(ts.isJsxExpression(child) && !child.expression)))
			compiler.fail(node, 'User components do not support children or JSX slots');
		const props = new Map();
		for (const attribute of opening.attributes.properties) {
			if (!ts.isJsxAttribute(attribute) || !ts.isIdentifier(attribute.name))
				compiler.fail(attribute, 'Component props require explicit named attributes; spreads are unsupported');
			const name = attribute.name.text;
			if (props.has(name)) compiler.fail(attribute, `Duplicate component prop ${name}`);
			if (!attribute.initializer) { props.set(name, { kind: 'scalar', value: true }); continue; }
			if (ts.isStringLiteral(attribute.initializer)) {
				props.set(name, { kind: 'scalar', value: this.decodeText(attribute.initializer.text, attribute.initializer) }); continue;
			}
			if (!ts.isJsxExpression(attribute.initializer) || !attribute.initializer.expression)
				compiler.fail(attribute, 'Component props require a state handle or static scalar');
			const value = unwrap(attribute.initializer.expression), state = this.state(value);
			if (state !== undefined) props.set(name, { kind: 'state', id: state });
			else {
				const group = this.group(value);
				if (group) { props.set(name, { kind: 'group', group }); continue; }
				const reference = canvasReference(compiler, value);
				if (reference) { props.set(name, { kind: 'ref', node: reference }); continue; }
				const forwarded = this.prop(value);
				const constant = forwarded?.kind === 'scalar' ? forwarded.value : compiler.staticValue(value);
				if (!scalar(constant)) compiler.fail(value, 'Component props support state handles, state groups and static scalar values only');
				// Static style evaluation uses the plain scalar. A runtime
				// read also needs the converted bits of the JSX literal,
				// including integer digits outside Number's exact range.
				const initial = typeof constant === 'number' ?
					forwarded?.initial ?? compiler.machine?.stateLiteral(value) : undefined;
				props.set(name, { kind: 'scalar', value: constant, initial, readsMember: compiler.readsMember(value) });
			}
		}
		this.render(declaration, parent, props);
		return true;
	}
	/**
	 * Unrolls `group.map((item, index) => <Element/>)` over a fixed array group at build time.
	 * Each iteration binds the item to one element's state and the index to a static scalar.
	 */
	mapChildren(node, parent) {
		const compiler = this.compiler;
		node = unwrap(node);
		if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
			node.expression.questionDotToken || node.expression.name.text !== 'map') return false;
		const group = this.group(node.expression.expression);
		if (!group) return false;
		const callback = node.arguments.length === 1 ? unwrap(node.arguments[0]) : undefined;
		if (group.kind !== 'array' || !callback || !ts.isArrowFunction(callback) ||
			callback.parameters.length < 1 || callback.parameters.length > 2 ||
			callback.parameters.some(parameter => !ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken || parameter.questionToken))
			compiler.fail(node, 'State group map requires an array group and one arrow callback with simple parameters');
		const body = ts.isBlock(callback.body)
			? (callback.body.statements.length === 1 && ts.isReturnStatement(callback.body.statements[0]) ? unwrap(callback.body.statements[0].expression ?? node) : undefined)
			: unwrap(callback.body);
		if (!body || !(ts.isJsxElement(body) || ts.isJsxSelfClosingElement(body)))
			compiler.fail(callback, 'State group map callback must return one JSX element');
		const [item, index] = callback.parameters;
		const itemSymbol = compiler.checker.getSymbolAtLocation(item.name);
		const indexSymbol = index && compiler.checker.getSymbolAtLocation(index.name);
		const previousStates = compiler.stateSymbols;
		const hadIndex = indexSymbol !== undefined && compiler.staticValues.has(indexSymbol);
		const previousIndex = indexSymbol !== undefined ? compiler.staticValues.get(indexSymbol) : undefined;
		compiler.stateSymbols = new Map(previousStates);
		try {
			group.members.forEach((id, position) => {
				compiler.stateSymbols.set(itemSymbol, id);
				if (indexSymbol !== undefined) compiler.staticValues.set(indexSymbol, position);
				compiler.widget(body, parent);
			});
		} finally {
			compiler.stateSymbols = previousStates;
			if (indexSymbol !== undefined) {
				if (hadIndex) compiler.staticValues.set(indexSymbol, previousIndex);
				else compiler.staticValues.delete(indexSymbol);
			}
		}
		return true;
	}
	render(declaration, parent = 65535, supplied = new Map()) {
		const compiler = this.compiler;
		if (this.stack.includes(declaration)) compiler.fail(declaration, 'Recursive component composition is unsupported');
		if (this.stack.length >= 32) compiler.fail(declaration, 'Component composition exceeds 32 levels');
		if (declaration.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) || !declaration.body || declaration.asteriskToken || declaration.typeParameters?.length)
			compiler.fail(declaration, 'Rendered components must be synchronous named functions without generics');
		if (declaration.parameters.length > 1 || (this.stack.length === 0 && declaration.parameters.length))
			compiler.fail(declaration, 'The rendered root cannot have parameters; child components accept one props parameter');
		const previousContext = compiler.componentContext, previousStates = compiler.stateSymbols;
		const context = { props: new Map(previousContext?.props), callables: new Map() };
		if (declaration.parameters.length) {
			const parameter = declaration.parameters[0];
			if (!ts.isIdentifier(parameter.name) || parameter.initializer || parameter.questionToken || parameter.dotDotDotToken)
				compiler.fail(parameter, 'Component props require one simple required parameter without destructuring or defaults');
			const expected = compiler.checker.getTypeAtLocation(parameter.name).getProperties();
			for (const name of supplied.keys()) if (!expected.some(property => property.name === name))
				compiler.fail(parameter, `Unknown component prop ${name}`);
			for (const property of expected) if (!supplied.has(property.name))
				compiler.fail(parameter, `Component prop ${property.name} must be supplied explicitly`);
			context.props.set(compiler.checker.getSymbolAtLocation(parameter.name), supplied);
		} else if (supplied.size) compiler.fail(declaration, 'Component does not declare props');
		this.declarations.add(declaration);
		this.stack.push(declaration);
		compiler.componentContext = context;
		compiler.stateSymbols = new Map(previousStates);
		try {
			let returned;
			for (const statement of declaration.body.statements) {
				if (returned) compiler.fail(statement, 'Statements after a component return are unsupported');
				if (ts.isVariableStatement(statement)) compiler.stateDeclaration(statement);
				else if (ts.isReturnStatement(statement) && statement.expression) returned = unwrap(statement.expression);
				else compiler.fail(statement, 'Components support const state declarations followed by one static JSX return');
			}
			if (!returned) compiler.fail(declaration, 'Component must return a static JSX element');
			const first = compiler.widgets.length;
			compiler.widget(returned, parent);
			if (parent === 65535 && compiler.widgets[first]?.kind !== 0) compiler.fail(returned, 'The root widget must be a View');
		} finally {
			compiler.componentContext = previousContext;
			compiler.stateSymbols = previousStates;
			this.stack.pop();
		}
	}
}
