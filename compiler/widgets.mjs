// SilicTS generic native-widget lowering. Project license not selected.
import ts from 'typescript';
import { unwrapValue } from './library.mjs';
import path from 'node:path';
import { CANVAS_REF_SOURCE } from '../sdk/canvas/bindings.mjs';
import { VIDEO_REF_SOURCE } from '../sdk/video/bindings.mjs';
import { OP } from './bytecode.mjs';
import { WIDGET_DEFINITIONS, WIDGET_STYLE_KEYS, CONTAINER_STYLE_KEYS } from '../sdk/widgets/bindings.mjs';
import { DYNAMIC_STYLE, encodeConfig } from './widget-records.mjs';

// References are ordinary SDK objects. Only their static attachment is intrinsic.
export function canvasReference(compiler, node) {
	const forwarded = compiler.components.prop(node);
	if (forwarded?.kind === 'ref') return forwarded.node;
	if (!ts.isIdentifier(node)) return;
	const declaration = compiler.resolveSymbol(node)?.valueDeclaration;
	if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
		!ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
		!ts.isSourceFile(declaration.parent.parent.parent)) return;
	const call = unwrapValue(declaration.initializer);
	if (!ts.isCallExpression(call) || call.arguments.length) return;
	const factory = compiler.graph.functionDeclaration(call.expression);
	if (!factory) return;
	const source = path.resolve(factory.getSourceFile().fileName);
	if (!(source === path.resolve(CANVAS_REF_SOURCE) && ['createRef', 'createCanvasRef'].includes(factory.name?.text)) &&
		!(source === path.resolve(VIDEO_REF_SOURCE) && factory.name?.text === 'createVideoRef')) return;
	return node;
}
export function attachCanvasReferences(compiler) {
	const fn = compiler.asyncLanguage.startup;
	for (const { node, widget, width, height } of compiler.canvasReferences ?? []) {
		const object = fn.expression(node);
		const method = compiler.libraryLanguage.get(fn, object, fn.loadConstant('__attach', node), node);
		fn.callValues(OP.INVOKE_METHOD, method, [object, fn.loadConstant(widget, node), fn.loadConstant(width, node), fn.loadConstant(height, node)], node);
	}
}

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
	const widget = { kind: definition.kind, parent, text: compiler.constant('') };
	compiler.widgets.push(widget);
	const config = { ...definition.defaults }, seen = new Set();
	let style = definition.size ?? {}, chartData, reference, suppliedStyle = {};
	for (const attribute of opening.attributes.properties) {
		if (!ts.isJsxAttribute(attribute) || !ts.isIdentifier(attribute.name)) compiler.fail(attribute, 'Native widgets require named JSX attributes');
		const name = attribute.name.text;
		if (seen.has(name)) compiler.fail(attribute, `Duplicate ${name} attribute`);
		seen.add(name);
		const input = attribute.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : attribute.initializer;
		const value = unwrapValue(input);
		if (name === 'style') {
			if (!value) compiler.fail(attribute, 'style requires a static object');
			const supplied = compiler.style(value, 0, id);
			suppliedStyle = supplied;
			const keys = definition.container ? CONTAINER_STYLE_KEYS : WIDGET_STYLE_KEYS;
			for (const key of [...Object.keys(supplied), ...supplied[DYNAMIC_STYLE]]) if (!keys.includes(key)) compiler.fail(value, `${api.name} does not support style property ${key}`);
			if (definition.reference && supplied[DYNAMIC_STYLE].some(key => key === 'width' || key === 'height')) compiler.fail(value, `${api.name} width and height must be static`);
			style = { ...style, ...supplied };
		} else if (name === 'ref' && definition.reference) {
			if (!value || !(reference = canvasReference(compiler, value))) compiler.fail(attribute, 'Canvas ref must be a module-level const created by createCanvasRef() or createRef<CanvasElement>()');
		} else if (name === definition.binding?.name || (name === 'enabled' && definition.enabled)) {
			if (!value && name === 'enabled') { compiler.constantPropertyBinding(attribute, id, 2, true); continue; }
			if (!value) compiler.fail(attribute, `${name} requires an expression`);
			const binding = name === 'enabled' ? { id: 2, type: 'boolean' } : definition.binding;
			compiler.propertyBinding(compiler.packageVersion === 38 ? input : value, id, binding.id, binding.type);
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
	if (reference) {
		if (chartData) compiler.fail(node, 'Canvas cannot combine a ref with legacy data');
		const video = definition.reference === 'video';
        const declaration = compiler.resolveSymbol(reference)?.valueDeclaration;
        const referenceCall = declaration && unwrapValue(declaration.initializer);
        const referenceFactory = referenceCall && compiler.graph.functionDeclaration(referenceCall.expression);
        const videoRef = referenceFactory && path.resolve(referenceFactory.getSourceFile().fileName) === path.resolve(VIDEO_REF_SOURCE);
        if (Boolean(videoRef) !== video) compiler.fail(reference, 'Reference factory does not match the native surface');
        if (video && compiler.widgets.filter(widget => widget.kind === 17).length > 1) compiler.fail(node, 'At most one Video surface is supported');
		if (!video) config.mode = '2d';
		if (!video) config.capacity = seen.has('capacity') ? config.capacity : 256;
		config.width ??= style.width ?? 160;
		config.height ??= style.height ?? 160;
		if (!Object.hasOwn(suppliedStyle, 'width')) style = { ...style, width: config.width };
		if (!Object.hasOwn(suppliedStyle, 'height')) style = { ...style, height: config.height };
		compiler.minimumVersion = Math.max(compiler.minimumVersion, video ? 31 : 30);
		const symbol = compiler.resolveSymbol(reference);
		compiler.canvasReferences ??= [];
		if (compiler.canvasReferences.some(ref => ref.symbol === symbol)) compiler.fail(reference, 'A Canvas ref can attach to only one Canvas');
		compiler.canvasReferences.push({ node: reference, symbol, widget: id, width: config.width, height: config.height });
		if (compiler.canvasReferences.reduce((pixels, ref) => pixels + ref.width * ref.height, 0) > 1048576) compiler.fail(node, 'Canvas bitmaps exceed the aggregate 1048576 pixel limit');
	}
	if (definition.reference === 'video' && !reference) compiler.fail(node, 'Video requires a createVideoRef() ref');
	try { definition.configure?.(config); } catch (error) { compiler.fail(node, error.message); }
	if (chartData) {
		chartData = unwrapValue(chartData);
		const rows = chartData.elements?.map(row => unwrapValue(row).elements?.length);
		if (!rows || rows.some(columns => columns === undefined)) compiler.fail(chartData, 'Reactive widget data requires nested array literals');
		try { definition.dataCheck(config, rows); } catch (error) { compiler.fail(chartData, error.message); }
	}
	let encoded;
	try { encoded = encodeConfig(definition.kind, config); } catch (error) { compiler.fail(node, error.message); }
	compiler.nativeWidgets.push({ widget: id, config: encoded });
	compiler.setStyle(widget, style, node);
	const children = ts.isJsxElement(node) ? node.children : [];
	for (const child of children) {
		if (ts.isJsxText(child) && !child.text.trim() || ts.isJsxExpression(child) && !child.expression) continue;
		if (!definition.container) compiler.fail(child, `${api.name} cannot contain children`);
		if (ts.isJsxExpression(child) && compiler.components?.mapChildren(child.expression, id)) continue;
		compiler.widget(child, id);
	}
	if (definition.kind === 14) {
		const tabs = compiler.widgets.filter(child => child.parent === id);
		if (!tabs.length || tabs.length > 16 || tabs.some(child => child.kind !== 15)) compiler.fail(node, 'TabView requires 1..16 direct Tab children');
	}
	return true;
}
