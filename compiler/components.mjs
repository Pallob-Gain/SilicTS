// uVM static component composition. Project license not yet selected.
import ts from 'typescript';
import { canvasReference } from './widgets.mjs';

const unwrap = node => { while (ts.isParenthesizedExpression(node)) node = node.expression; return node; };
const scalar = value => value === null || ['number', 'string', 'boolean'].includes(typeof value);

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
		if (ts.isIdentifier(node)) return states.get(this.compiler.checker.getSymbolAtLocation(node));
		const prop = this.prop(node, context);
		if (prop?.kind === 'state') return prop.id;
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
				const reference = canvasReference(compiler, value);
				if (reference) { props.set(name, { kind: 'ref', node: reference }); continue; }
				const forwarded = this.prop(value);
				const constant = forwarded?.kind === 'scalar' ? forwarded.value : compiler.staticValue(value);
				if (!scalar(constant)) compiler.fail(value, 'Component props support state handles and static scalar values only');
				props.set(name, { kind: 'scalar', value: constant });
			}
		}
		this.render(declaration, parent, props);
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
