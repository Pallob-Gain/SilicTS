// SilicTS package-driven LVGL selection. Project license not yet selected.
// This input is Package::description_json, after binary verification. Never use
// a rendered snapshot: inactive tabs and hidden controls must remain available.
const baseComponents = ['arc', 'bar', 'button', 'image', 'label', 'slider'];
const optionalComponents = ['buttonmatrix', 'calendar', 'calendar_header_dropdown', 'chart', 'checkbox', 'dropdown', 'keyboard', 'switch', 'tabview', 'textarea'];
const kinds = new Set(['View', 'Text', 'Button', 'Image', 'Progress', 'Slider', 'TextInput', 'Switch', 'Checkbox', 'Dropdown', 'Calendar', 'Chart', 'Gauge', 'ScrollView', 'TabView', 'Tab', 'Canvas', 'Video']);
const controls = { TextInput: 'textarea', Switch: 'switch', Checkbox: 'checkbox', Dropdown: 'dropdown', Calendar: 'calendar', Chart: 'chart', TabView: 'tabview', Tab: 'tabview' };
const dependencies = {
	calendar: ['buttonmatrix', 'calendar_header_dropdown'],
	calendar_header_dropdown: ['dropdown'],
	keyboard: ['buttonmatrix', 'textarea'],
	tabview: ['button', 'label'],
	textarea: ['label'],
	dropdown: ['label'],
};

export function firmwareWidgets(description, { nativeLibraries = [] } = {}) {
	if (!description.application?.display) return null;
	if (!Array.isArray(nativeLibraries) || nativeLibraries.some(name => typeof name !== 'string' || !name.trim() || /[\x00-\x1f]/.test(name))) {
		throw new Error('Invalid native library identifiers for firmware LVGL selection');
	}
	if (!Array.isArray(description.widgets) || description.widgets.length === 0) {
		throw new Error('GUI firmware requires the complete verified package widget inventory; rebuild the AOT metadata tool');
	}
	const widgets = new Set(), components = new Set(baseComponents);
	let canvas2d = false;
	function requireComponent(component) {
		if (components.has(component)) return;
		components.add(component);
		for (const dependency of dependencies[component] ?? []) requireComponent(dependency);
	}
	for (const widget of description.widgets) {
		if (!kinds.has(widget?.kind)) throw new Error(`Unsupported verified widget kind: ${widget?.kind}`);
		widgets.add(widget.kind);
		if (widget.kind === 'Canvas' && widget.config?.mode === '2d') canvas2d = true;
		if (controls[widget.kind]) requireComponent(controls[widget.kind]);
		if (widget.kind === 'TextInput') {
			if (typeof widget.config?.keyboard !== 'boolean') throw new Error('Verified TextInput metadata must declare its keyboard setting');
			if (widget.config.keyboard) requireComponent('keyboard');
		}
	}
	// Native recipes do not yet declare their private LVGL dependencies. Keep
	// every existing control when an imported library might use them internally.
	// Installed but unreachable libraries are absent from nativeLibraries.
	if (nativeLibraries.length) for (const component of optionalComponents) requireComponent(component);
	return { version: 1, widgets: [...widgets].sort(), components: [...components].sort(),
		...(canvas2d ? { canvas2d: true } : {}),
		...(nativeLibraries.length ? { nativeLibraries: [...new Set(nativeLibraries)].sort() } : {}) };
}

export function validateFirmwareWidgets(plan, description, options) {
	const expected = firmwareWidgets(description, options);
	if (JSON.stringify(plan) !== JSON.stringify(expected)) throw new Error('Firmware LVGL selection disagrees with the verified package widgets');
	return expected;
}

export function firmwareWidgetHeader(plan) {
	const known = new Set([...baseComponents, ...optionalComponents]);
	if (plan?.canvas2d !== undefined && plan.canvas2d !== true) throw new Error('Invalid Canvas2D firmware selection');
	if (plan?.version !== 1 || !Array.isArray(plan.components) || plan.components.some(component => !known.has(component))
		|| baseComponents.some(component => !plan.components.includes(component))) {
		throw new Error('Invalid firmware LVGL selection');
	}
	const lines = ['/* Generated from the complete verified package widget inventory. */', '#ifndef UVM_LVGL_WIDGETS_H', '#define UVM_LVGL_WIDGETS_H'];
	for (const component of optionalComponents) lines.push(`#define UVM_LVGL_USE_${component.toUpperCase()} ${Number(plan.components.includes(component))}`);
	lines.push(`#define UVM_LVGL_USE_CANVAS2D ${Number(plan.canvas2d === true)}`);
	lines.push('#endif', '');
	return lines.join('\n');
}

// Inspect linked functions, not just requested configuration. Third-party
// native code can intentionally bring its own LVGL controls; it never excuses
// a missing constructor that the compiled SilicTS widget tree needs.
export function validateFirmwareWidgetSymbols(symbols, plan, { nativeLibraries = [] } = {}) {
	if (plan !== null) firmwareWidgetHeader(plan);
	const functions = new Set();
	for (const line of symbols.split(/\r?\n/)) {
		const match = /^\s*[\da-fA-F]+\s+[TtWw]\s+(lv_[A-Za-z0-9_]+)\s*$/.exec(line);
		if (match) functions.add(match[1]);
	}
	const linked = [], selected = [];
	for (const component of optionalComponents) {
		const constructor = `lv_${component}_create`;
		const expected = plan?.components.includes(component) ?? false;
		const present = functions.has(constructor);
		if (expected) selected.push(component);
		if (present) linked.push(component);
		if (expected && !present) throw new Error(`Firmware omitted required LVGL constructor: ${constructor}`);
		if (!expected && present && nativeLibraries.length === 0) throw new Error(`Firmware linked unused LVGL constructor: ${constructor}`);
	}
	const hasVector = /\b[TtWw]\s+tvg_swcanvas_create\s*$/m.test(symbols);
	if (plan?.canvas2d && !hasVector) throw new Error('Firmware omitted required Canvas2D native rasterizer');
	if (!plan?.canvas2d && hasVector && nativeLibraries.length === 0) throw new Error('Firmware linked unused Canvas2D native rasterizer');
	return { selected, linked, nativeLibrariesMayAddWidgets: nativeLibraries.length > 0 };
}
