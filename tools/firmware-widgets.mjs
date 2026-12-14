// SilicTS package-driven LVGL selection. Project license not yet selected.
// This input is Package::description_json, after binary verification. Never use
// a rendered snapshot: inactive tabs and hidden controls must remain available.
// Version 1 plans always linked arc, bar and slider; version 2 selects them from
// the inventory and records whether any native control (configuration record)
// exists, which selects the renderer's `native-controls` feature.
// Version 2 also decides LVGL features that SilicTS itself never uses: grid
// layout and software blending of L8, AL88 and I1 buffers (displays, layers,
// images and canvases are RGB565, RGB565A8, ARGB8888 or XRGB8888, glyphs A8).
// `lvglNeededBy` names the linked native libraries (project or SDK) that need
// each one, from their platformNeeds declarations; an empty list omits it.
import { platformNeededBy } from './firmware-features.mjs';
const baseComponents = ['button', 'image', 'label'];
const legacyBaseComponents = ['arc', 'bar', 'button', 'image', 'label', 'slider'];
const optionalComponents = ['arc', 'bar', 'buttonmatrix', 'calendar', 'calendar_header_dropdown', 'chart', 'checkbox', 'dropdown', 'keyboard', 'slider', 'switch', 'tabview', 'textarea'];
const kinds = new Set(['View', 'Text', 'Button', 'Image', 'Progress', 'Slider', 'TextInput', 'Switch', 'Checkbox', 'Dropdown', 'Calendar', 'Chart', 'Gauge', 'ScrollView', 'TabView', 'Tab', 'Canvas', 'Video']);
const controls = { TextInput: 'textarea', Switch: 'switch', Checkbox: 'checkbox', Dropdown: 'dropdown', Calendar: 'calendar', Chart: 'chart', Gauge: 'arc', TabView: 'tabview', Tab: 'tabview', Slider: 'slider' };
// Kinds with a compiled configuration record (uvm_lvgl controls::kind).
const nativeControlKinds = new Set(['TextInput', 'Switch', 'Checkbox', 'Dropdown', 'Calendar', 'Chart', 'Gauge', 'ScrollView', 'TabView', 'Tab', 'Canvas', 'Video']);
const dependencies = {
	calendar: ['buttonmatrix', 'calendar_header_dropdown'],
	calendar_header_dropdown: ['dropdown'],
	keyboard: ['buttonmatrix', 'textarea'],
	slider: ['bar'],
	tabview: ['button', 'label'],
	textarea: ['label'],
	dropdown: ['label'],
};

const nativeControlFunctions = ['<uvm_lvgl::records::ControlConfig>::decode', 'uvm_lvgl::controls::validate', '<uvm_lvgl::controls::Data>::new'];
// lvglNeededBy keys, their library platform needs and generated lv_conf switches.
const lvglOptions = [
	['grid', 'lvgl-grid', 'UVM_LVGL_USE_GRID'],
	['al88', 'lvgl-draw-al88', 'UVM_LVGL_DRAW_SW_AL88'],
	['i1', 'lvgl-draw-i1', 'UVM_LVGL_DRAW_SW_I1'],
	['l8', 'lvgl-draw-l8', 'UVM_LVGL_DRAW_SW_L8'],
];

// LVGL recolors and transforms L8 images through AL88 buffers, so a library
// that needs L8 keeps AL88 as well.
function lvglNeededBy(libraryNeeds) {
	const needed = Object.fromEntries(lvglOptions.map(([key, need]) => [key, platformNeededBy(libraryNeeds, need)]));
	needed.al88 = [...new Set([...needed.al88, ...needed.l8])].sort();
	return needed;
}

export function firmwareWidgets(description, { nativeLibraries = [], libraryNeeds = [], version = 2 } = {}) {
	if (!description.application?.display) return null;
	if (!Array.isArray(nativeLibraries) || nativeLibraries.some(name => typeof name !== 'string' || !name.trim() || /[\x00-\x1f]/.test(name))) {
		throw new Error('Invalid native library identifiers for firmware LVGL selection');
	}
	if (!Array.isArray(description.widgets) || description.widgets.length === 0) {
		throw new Error('GUI firmware requires the complete verified package widget inventory; rebuild the AOT metadata tool');
	}
	if (version !== 1 && version !== 2) throw new Error('Invalid firmware LVGL selection version');
	const widgets = new Set(), components = new Set(version === 1 ? legacyBaseComponents : baseComponents);
	let canvas2d = false, nativeControls = false;
	function requireComponent(component) {
		if (components.has(component)) return;
		components.add(component);
		for (const dependency of dependencies[component] ?? []) requireComponent(dependency);
	}
	for (const widget of description.widgets) {
		if (!kinds.has(widget?.kind)) throw new Error(`Unsupported verified widget kind: ${widget?.kind}`);
		widgets.add(widget.kind);
		if (widget.kind === 'Canvas' && widget.config?.mode === '2d') canvas2d = true;
		if (nativeControlKinds.has(widget.kind)) nativeControls = true;
		if (controls[widget.kind]) requireComponent(controls[widget.kind]);
		// A Progress bar is lv_bar; a ring is lv_arc with a label.
		if (widget.kind === 'Progress' && version === 2) {
			if (widget.variant !== 'bar' && widget.variant !== 'ring') throw new Error('Verified Progress metadata must declare its variant; rebuild the AOT metadata tool');
			requireComponent(widget.variant === 'ring' ? 'arc' : 'bar');
		}
		if (widget.kind === 'TextInput') {
			if (typeof widget.config?.keyboard !== 'boolean') throw new Error('Verified TextInput metadata must declare its keyboard setting');
			if (widget.config.keyboard) requireComponent('keyboard');
		}
	}
	// Native recipes do not yet declare their private LVGL dependencies. Keep
	// every existing control when an imported library might use them internally.
	// Installed but unreachable libraries are absent from nativeLibraries.
	if (nativeLibraries.length) for (const component of optionalComponents) requireComponent(component);
	return { version, widgets: [...widgets].sort(), components: [...components].sort(),
		...(version === 2 ? { nativeControls, lvglNeededBy: lvglNeededBy(libraryNeeds) } : {}),
		...(canvas2d ? { canvas2d: true } : {}),
		...(nativeLibraries.length ? { nativeLibraries: [...new Set(nativeLibraries)].sort() } : {}) };
}

export function validateFirmwareWidgets(plan, description, options = {}) {
	const expected = firmwareWidgets(description, { ...options, version: plan?.version === 1 ? 1 : 2 });
	if (JSON.stringify(plan) !== JSON.stringify(expected)) throw new Error('Firmware LVGL selection disagrees with the verified package widgets');
	return expected;
}

export function firmwareWidgetHeader(plan) {
	const known = new Set([...baseComponents, ...optionalComponents]);
	if (plan?.canvas2d !== undefined && plan.canvas2d !== true) throw new Error('Invalid Canvas2D firmware selection');
	if ((plan?.version !== 1 && plan?.version !== 2) || !Array.isArray(plan.components) || plan.components.some(component => !known.has(component))
		|| (plan.version === 1 ? legacyBaseComponents : baseComponents).some(component => !plan.components.includes(component))
		|| (plan.version === 2) !== (typeof plan.nativeControls === 'boolean')
		|| (plan.version === 2 && (typeof plan.lvglNeededBy !== 'object' || plan.lvglNeededBy === null || Object.keys(plan.lvglNeededBy).length !== lvglOptions.length
			|| lvglOptions.some(([key]) => !Array.isArray(plan.lvglNeededBy[key]) || plan.lvglNeededBy[key].some(id => typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)))))) {
		throw new Error('Invalid firmware LVGL selection');
	}
	const lines = ['/* Generated from the complete verified package widget inventory. */', '#ifndef UVM_LVGL_WIDGETS_H', '#define UVM_LVGL_WIDGETS_H'];
	for (const component of optionalComponents) lines.push(`#define UVM_LVGL_USE_${component.toUpperCase()} ${Number(plan.components.includes(component))}`);
	lines.push(`#define UVM_LVGL_USE_CANVAS2D ${Number(plan.canvas2d === true)}`);
	// Version 1 firmware kept LVGL's defaults (enabled) for these.
	for (const [key, , name] of lvglOptions) lines.push(`#define ${name} ${Number(plan.version === 1 || plan.lvglNeededBy[key].length > 0)}`);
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
	// Version 2: the renderer decodes, validates and marshals native control
	// configuration only with its `native-controls` feature. These functions
	// are never inlined when linked, and native libraries cannot call them.
	// Grid layout and the L8, AL88 and I1 blend targets are linked exactly when
	// a library needs them (RGB565 blending and flex layout are the positive
	// controls), and the Gauge label no longer formats text.
	let nativeControls;
	if (plan?.version === 2) {
		const has = name => functions.has(name);
		if (!has('lv_draw_sw_blend_image_to_rgb565') || !has('lv_flex_init')) throw new Error('Firmware is missing its RGB565 blend target or flex layout');
		const option = { grid: ['lv_grid_init'] };
		for (const format of ['al88', 'i1', 'l8']) option[format] = [`lv_draw_sw_blend_image_to_${format}`, `lv_draw_sw_blend_color_to_${format}`];
		for (const [key] of lvglOptions) {
			const needed = plan.lvglNeededBy[key], missing = option[key].find(name => !has(name));
			if (needed.length && missing) throw new Error(`Firmware is missing LVGL ${missing} needed by ${needed.join(', ')}`);
		}
		const unused = lvglOptions.filter(([key]) => !plan.lvglNeededBy[key].length).flatMap(([key]) => option[key])
			.concat(nativeLibraries.length ? [] : ['lv_label_set_text_fmt']).filter(has);
		if (unused.length) throw new Error(`Firmware linked unused LVGL code: ${unused[0]}`);
		nativeControls = nativeControlFunctions.filter(name => new RegExp(`^\\s*[\\da-fA-F]+\\s+[TtWw]\\s+${name.replace(/[<>:]/g, '\\$&')}\\s*$`, 'm').test(symbols));
		if (plan.nativeControls && nativeControls.length !== nativeControlFunctions.length) throw new Error('Firmware omitted the native control decoder required by the package widgets');
		if (!plan.nativeControls && nativeControls.length) throw new Error(`Firmware linked unused native control code: ${nativeControls[0]}`);
	}
	return { selected, linked, nativeLibrariesMayAddWidgets: nativeLibraries.length > 0, ...(nativeControls ? { nativeControls } : {}) };
}
