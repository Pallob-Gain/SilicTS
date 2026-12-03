// SilicTS generic native-widget lowering. Project license not selected.
import ts from 'typescript';
import { unwrapValue } from './library.mjs';
import { WIDGET_DEFINITIONS, WIDGET_STYLE_KEYS, CONTAINER_STYLE_KEYS } from '../sdk/widgets/bindings.mjs';

export function nativeWidget(compiler, node, parent, api, decodeText) {
	if (!api || api.module !== '@uvm/widgets' || !Object.hasOwn(WIDGET_DEFINITIONS, api.name)) return false;
	compiler.requireRichWidgets(node);
	compiler.minimumVersion = Math.max(compiler.minimumVersion, 19);
	const definition = WIDGET_DEFINITIONS[api.name];
	const opening = ts.isJsxElement(node) ? node.openingElement : node;
	if (opening.typeArguments?.length) compiler.fail(opening, 'Native widgets do not accept type arguments');
	if (compiler.widgets.length >= 4096) compiler.fail(node, 'At most 4096 widgets are supported');
	if (parent === 65535) compiler.fail(node, 'Native widgets require a root View');
	if (definition.kind === 15 && compiler.widgets[parent]?.kind !== 14) compiler.fail(node, 'Tab must be a direct child of TabView');
	const id = compiler.widgets.length;
	const widget = { kind: definition.kind, parent, text: compiler.constant(''), style: compiler.constant('{}') };
	compiler.widgets.push(widget);
	const config = { ...definition.defaults }, seen = new Set();
	let style = definition.size ?? {}, chartData;
	for (const attribute of opening.attributes.properties) {
		if (!ts.isJsxAttribute(attribute) || !ts.isIdentifier(attribute.name)) compiler.fail(attribute, 'Native widgets require named JSX attributes');
		const name = attribute.name.text;
		if (seen.has(name)) compiler.fail(attribute, `Duplicate ${name} attribute`);
		seen.add(name);
		const value = unwrapValue(attribute.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : attribute.initializer);
		if (name === 'style') {
			if (!value) compiler.fail(attribute, 'style requires a static object');
			const supplied = JSON.parse(compiler.style(value, 0, id));
			const keys = definition.container ? CONTAINER_STYLE_KEYS : WIDGET_STYLE_KEYS;
			for (const key of Object.keys(supplied)) if (!keys.includes(key)) compiler.fail(value, `${api.name} does not support style property ${key}`);
			style = { ...style, ...supplied };
		} else if (name === definition.binding?.name || (name === 'enabled' && definition.enabled)) {
			if (!value && name === 'enabled') { compiler.constantPropertyBinding(attribute, id, 2, true); continue; }
			if (!value) compiler.fail(attribute, `${name} requires an expression`);
			const binding = name === 'enabled' ? { id: 2, type: 'boolean' } : definition.binding;
			compiler.propertyBinding(value, id, binding.id, binding.type);
			if (binding.type === 'chart') chartData = value;
		} else if (name === 'onChange' && definition.event) {
			if (!value) compiler.fail(attribute, 'onChange requires an arrow callback');
			compiler.widgetEvent(value, id, name, definition.event);
		} else if (definition.properties.includes(name)) {
			config[name] = attribute.initializer && ts.isStringLiteral(attribute.initializer)
				? decodeText(attribute.initializer.text, attribute.initializer) : value ? compiler.staticValue(value) : true;
		} else compiler.fail(attribute, `Unsupported ${api.name} property ${name}`);
	}
	if (definition.binding && !definition.binding.optional && !seen.has(definition.binding.name)) compiler.fail(node, `${api.name} requires ${definition.binding.name}`);
	try { definition.configure?.(config); } catch (error) { compiler.fail(node, error.message); }
	if (chartData) {
		chartData = unwrapValue(chartData);
		if (chartData.elements.length !== config.series.length || chartData.elements.some((row, i) => {
			row = unwrapValue(row);
			return row.elements.length !== config.series[i].points.length;
		})) compiler.fail(chartData, 'Chart data must match the configured series and point counts');
	}
	const encoded = JSON.stringify(config);
	if (Buffer.byteLength(encoded, 'utf8') > 8192) compiler.fail(node, 'Native widget configuration exceeds 8192 UTF-8 bytes');
	compiler.nativeWidgets.push({ widget: id, config: encoded });
	widget.style = compiler.constant(JSON.stringify(style), node);
	const children = ts.isJsxElement(node) ? node.children : [];
	for (const child of children) {
		if (ts.isJsxText(child) && !child.text.trim() || ts.isJsxExpression(child) && !child.expression) continue;
		if (!definition.container) compiler.fail(child, `${api.name} cannot contain children`);
		compiler.widget(child, id);
	}
	if (definition.kind === 14) {
		const tabs = compiler.widgets.filter(child => child.parent === id);
		if (!tabs.length || tabs.length > 16 || tabs.some(child => child.kind !== 15)) compiler.fail(node, 'TabView requires 1..16 direct Tab children');
	}
	return true;
}
