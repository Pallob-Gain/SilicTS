// SilicTS firmware LVGL selection tests. Project license not yet selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firmwareWidgets, firmwareWidgetHeader, validateFirmwareWidgets, validateFirmwareWidgetSymbols } from '../tools/firmware-widgets.mjs';
import { LVGL_WIDGETS, PLATFORM_NEEDS } from '../compiler/libraries.mjs';
import { findClang } from '../tools/aot.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const description = widgets => ({ application: { display: { driver: 'ili9341' } }, widgets });
const widget = (kind, config = null) => ({ kind, config });
const basic = description(['View', 'Text'].map(kind => widget(kind)));
const decoder = ['<uvm_lvgl::records::ControlConfig>::decode', 'uvm_lvgl::controls::validate', '<uvm_lvgl::controls::Data>::new'];
// Functions every version 2 GUI image links: the RGB565 blend target, flex
// layout and, for native controls, the renderer's configuration decoder.
const linkedBase = plan => ['lv_draw_sw_blend_image_to_rgb565', 'lv_flex_init', ...(plan?.nativeControls ? decoder : [])]
	.map(name => `42000000 T ${name}`).join('\n') + '\n';

test('headless firmware does not select LVGL and GUI requires verified inventory', () => {
	assert.equal(firmwareWidgets({ application: { display: null }, widgets: [] }), null);
	assert.throws(() => firmwareWidgets({ application: basic.application }), /complete verified/);
	assert.throws(() => firmwareWidgets(description([])), /complete verified/);
	assert.throws(() => firmwareWidgets(description([widget('FutureWidget')])), /Unsupported verified widget/);
});

test('basic controls omit advanced LVGL families with deterministic manifest and header', () => {
	const plan = firmwareWidgets(basic);
	assert.deepEqual(plan, { version: 2, widgets: ['Text', 'View'], components: ['label'], nativeControls: false,
		lvglNeededBy: { grid: [], al88: [], i1: [], l8: [] } });
	const header = firmwareWidgetHeader(plan);
	for (const name of ['USE_GRID', 'DRAW_SW_AL88', 'DRAW_SW_I1', 'DRAW_SW_L8']) assert.match(header, new RegExp(`#define UVM_LVGL_${name} 0`));
	assert.match(header, /#define UVM_LVGL_USE_CALENDAR 0/);
	assert.match(header, /#define UVM_LVGL_USE_KEYBOARD 0/);
	for (const component of ['ARC', 'BAR', 'SLIDER']) assert.match(header, new RegExp(`#define UVM_LVGL_USE_${component} 0`));
	assert.deepEqual(validateFirmwareWidgets(plan, basic), plan);
	assert.throws(() => validateFirmwareWidgets({ ...plan, components: [...plan.components, 'calendar'] }, basic), /disagrees/);
	assert.throws(() => firmwareWidgetHeader({ ...plan, components: ['invalid\n#define UNSAFE 1'] }), /Invalid firmware/);
});

test('button and image classes follow actual controls, including Video and implicit tab buttons', () => {
	const empty = firmwareWidgets(basic);
	assert.match(firmwareWidgetHeader(empty), /#define UVM_LVGL_USE_BUTTON 0/);
	assert.match(firmwareWidgetHeader(empty), /#define UVM_LVGL_USE_IMAGE 0/);
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols(linkedBase(empty) + '42000000 T lv_image_src_get_type', empty));
	for (const family of ['button', 'image']) {
		assert.throws(() => validateFirmwareWidgetSymbols(linkedBase(empty) + `42000000 T lv_${family}_create`, empty), /unused LVGL constructor/);
		assert.throws(() => validateFirmwareWidgetSymbols(linkedBase(empty) + `3c040000 R lv_${family}_class`, empty), /unused LVGL class/);
	}
	for (const [kind, expected] of [
		['Button', ['button']], ['Image', ['image']], ['Video', ['image']],
		['TabView', ['button', 'tabview']], ['Tab', ['button', 'tabview']], ['Canvas', []],
	]) {
		const plan = firmwareWidgets(description([widget(kind, kind === 'Canvas' ? { mode: '2d' } : {})]));
		assert.deepEqual(plan.components, ['label', ...expected].sort(), kind);
		const symbols = linkedBase(plan) + (plan.canvas2d ? '42000000 T tvg_swcanvas_create\n' : '');
		const constructors = expected.map(name => `42000100 T lv_${name}_create`);
		assert.doesNotThrow(() => validateFirmwareWidgetSymbols(symbols + constructors.join('\n'), plan));
		for (const entry of constructors)
			assert.throws(() => validateFirmwareWidgetSymbols(symbols + constructors.filter(s => s !== entry).join('\n'), plan), /omitted required LVGL/, kind);
	}
});

test('hidden tabs retain all controls and calendar pulls its native dropdown and buttonmatrix', () => {
	const plan = firmwareWidgets(description([
		widget('View'), widget('TabView'), widget('Tab'),
		{ ...widget('Calendar'), visible: false }, { ...widget('Chart'), active: false },
	]));
	for (const component of ['calendar', 'calendar_header_dropdown', 'dropdown', 'buttonmatrix', 'chart', 'tabview']) assert.ok(plan.components.includes(component), component);
	assert.ok(!plan.components.includes('keyboard'));
	assert.ok(!plan.components.includes('textarea'));
	assert.deepEqual(firmwareWidgets(description([widget('Calendar'), widget('Chart'), widget('Tab'), widget('TabView'), widget('View'), widget('View')])), plan);
});

test('on-screen keyboard follows all TextInput configurations, including hidden inputs', () => {
	assert.throws(() => firmwareWidgets(description([widget('TextInput')])), /keyboard setting/);
	const without = firmwareWidgets(description([widget('TextInput', { keyboard: false })]));
	assert.ok(without.components.includes('textarea'));
	assert.ok(!without.components.includes('keyboard'));
	assert.ok(!without.components.includes('buttonmatrix'));
	const withKeyboard = firmwareWidgets(description([
		widget('TextInput', { keyboard: false }), { ...widget('TextInput', { keyboard: true }), visible: false },
	]));
	for (const component of ['textarea', 'keyboard', 'buttonmatrix']) assert.ok(withKeyboard.components.includes(component), component);
});

test('imported native libraries conservatively retain controls until recipes declare LVGL requirements', () => {
	// Undeclared libraries may include LVGL headers: they keep grid and every blend format too.
	const libraryNeeds = ['another', 'custom-panel'].map(id => ({ id, declared: false, needs: PLATFORM_NEEDS }));
	const native = { nativeLibraries: ['custom-panel', 'another', 'custom-panel'], libraryNeeds };
	const plan = firmwareWidgets(basic, native);
	assert.deepEqual(plan.widgets, ['Text', 'View']);
	assert.deepEqual(plan.nativeLibraries, ['another', 'custom-panel']);
	assert.deepEqual(plan.lvglNeededBy, Object.fromEntries(['grid', 'al88', 'i1', 'l8'].map(key => [key, ['another', 'custom-panel']])));
	for (const component of ['textarea', 'switch', 'checkbox', 'dropdown', 'calendar', 'calendar_header_dropdown', 'chart', 'tabview', 'keyboard', 'buttonmatrix']) assert.ok(plan.components.includes(component), component);
	assert.doesNotMatch(firmwareWidgetHeader(plan).replace('#define UVM_LVGL_USE_CANVAS2D 0', ''), /#define UVM_LVGL_\w+ 0/);
	assert.deepEqual(validateFirmwareWidgets(plan, basic, native), plan);
	assert.throws(() => validateFirmwareWidgets(plan, basic), /disagrees/);
	assert.throws(() => firmwareWidgets(basic, { nativeLibraries: [null] }), /Invalid native library/);
	assert.throws(() => firmwareWidgets(basic, { nativeLibraries: [''] }), /Invalid native library/);
	assert.equal(firmwareWidgets({ application: { display: null }, widgets: [] }, native), null);
});

test('explicit library platform needs keep only requested LVGL widgets and their dependencies', () => {
	const options = (...needs) => ({ nativeLibraries: ['panel'], libraryNeeds: [{ id: 'panel', declared: true, needs }] });
	const none = firmwareWidgets(basic, options());
	assert.deepEqual(none.components, firmwareWidgets(basic).components);
	assert.deepEqual(none.nativeLibraries, ['panel']);
	assert.equal(none.libraryOnly, undefined);
	assert.match(firmwareWidgetHeader(none), /#define UVM_LVGL_USE_KEYBOARD 0/);
	assert.deepEqual(firmwareWidgets(basic, options('lwip-ipv6')), none);
	for (const [component, expected] of [
		['button', ['button']], ['image', ['image']], ['tabview', ['button', 'tabview']],
		['keyboard', ['buttonmatrix', 'keyboard', 'textarea']],
		['calendar-header-dropdown', ['buttonmatrix', 'calendar', 'calendar_header_dropdown', 'dropdown']],
		['slider', ['bar', 'slider']], ['textarea', ['textarea']], ['chart', ['chart']],
	]) {
		const native = options('lvgl-widget-' + component);
		const plan = firmwareWidgets(basic, native);
		assert.deepEqual(plan.libraryOnly, expected, component);
		assert.equal(plan.nativeControls, false);
		assert.deepEqual(plan.components, [...none.components, ...expected].sort());
		assert.deepEqual(validateFirmwareWidgets(plan, basic, native), plan);
		assert.throws(() => validateFirmwareWidgets(plan, basic, options()), /disagrees/);
		// A library can ask for headers and classes without using their constructors.
		assert.doesNotThrow(() => validateFirmwareWidgetSymbols(linkedBase(plan), plan, native));
	}
	const mixed = options('lvgl-widget-switch');
	mixed.nativeLibraries.push('no-declaration');
	assert.deepEqual(firmwareWidgets(basic, mixed).libraryOnly, LVGL_WIDGETS);
	const both = options('lvgl-widget-switch');
	both.libraryNeeds.push({ id: 'silicts-extra', declared: true, needs: ['lvgl-widget-chart'] });
	assert.deepEqual(firmwareWidgets(basic, both).libraryOnly, ['chart', 'switch']);
});

test('LVGL grid layout and L8, AL88 and I1 blending stay only for linked libraries that need them', () => {
	const needs = (id, ...list) => ({ id, declared: true, needs: list });
	const symbols = (plan, ...names) => linkedBase(plan) + names.map(name => `42000100 T ${name}`).join('\n') + '\n';
	const blend = format => [`lv_draw_sw_blend_image_to_${format}`, `lv_draw_sw_blend_color_to_${format}`];
	// Excluded: no library, the SDK WebSocket library (declares nothing needed) or an IPv6-only library.
	for (const libraryNeeds of [[], [needs('silicts-websocket')], [needs('mesh-tool', 'lwip-ipv6')]]) {
		const plan = firmwareWidgets(basic, { libraryNeeds });
		assert.deepEqual(plan.lvglNeededBy, { grid: [], al88: [], i1: [], l8: [] });
		assert.doesNotThrow(() => validateFirmwareWidgetSymbols(symbols(plan), plan));
		for (const name of ['lv_grid_init', ...blend('al88'), ...blend('i1'), ...blend('l8')])
			assert.throws(() => validateFirmwareWidgetSymbols(symbols(plan, name), plan), /linked unused LVGL code/, name);
	}
	// Kept: grid for one library, I1 for another; L8 also keeps AL88, which LVGL uses to recolor it.
	const libraryNeeds = [needs('grid-panel', 'lvgl-grid'), needs('mono-art', 'lvgl-draw-i1', 'lvgl-draw-l8')];
	const plan = firmwareWidgets(basic, { libraryNeeds });
	assert.deepEqual(plan.lvglNeededBy, { grid: ['grid-panel'], al88: ['mono-art'], i1: ['mono-art'], l8: ['mono-art'] });
	const header = firmwareWidgetHeader(plan);
	for (const name of ['USE_GRID', 'DRAW_SW_AL88', 'DRAW_SW_I1', 'DRAW_SW_L8']) assert.match(header, new RegExp(`#define UVM_LVGL_${name} 1`));
	const linked = ['lv_grid_init', ...blend('al88'), ...blend('i1'), ...blend('l8')];
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols(symbols(plan, ...linked), plan));
	// The positive controls: selected features must actually be linked.
	for (const name of linked)
		assert.throws(() => validateFirmwareWidgetSymbols(symbols(plan, ...linked.filter(other => other !== name)), plan), /missing LVGL .* needed by (grid-panel|mono-art)/, name);
	// Only the AL88 part when a library asks for AL88 alone.
	const al88 = firmwareWidgets(basic, { libraryNeeds: [needs('gray-art', 'lvgl-draw-al88')] });
	assert.deepEqual(al88.lvglNeededBy, { grid: [], al88: ['gray-art'], i1: [], l8: [] });
	assert.throws(() => validateFirmwareWidgetSymbols(symbols(al88, ...blend('al88'), 'lv_grid_init'), al88), /unused LVGL code: lv_grid_init/);
	// Re-derived from the declarations, not taken from the manifest.
	assert.deepEqual(validateFirmwareWidgets(plan, basic, { libraryNeeds }), plan);
	assert.throws(() => validateFirmwareWidgets(plan, basic), /disagrees/);
	assert.throws(() => firmwareWidgetHeader({ ...plan, lvglNeededBy: { grid: [] } }), /Invalid firmware/);
	assert.throws(() => firmwareWidgetHeader({ ...plan, lvglNeededBy: undefined }), /Invalid firmware/);
});

test('Progress variants, Sliders and Gauges select arc, bar and slider', () => {
	const progress = variant => ({ kind: 'Progress', config: null, variant });
	const components = widgets => firmwareWidgets(description([widget('View'), ...widgets])).components.filter(name => ['arc', 'bar', 'slider'].includes(name));
	assert.deepEqual(components([progress('bar')]), ['bar']);
	assert.deepEqual(components([progress('ring')]), ['arc']);
	assert.deepEqual(components([widget('Slider')]), ['bar', 'slider']);
	assert.deepEqual(components([widget('Gauge', {})]), ['arc']);
	assert.deepEqual(components([progress('bar'), progress('ring'), widget('Slider')]), ['arc', 'bar', 'slider']);
	assert.throws(() => firmwareWidgets(description([progress(undefined)])), /Progress metadata must declare its variant/);
	// Only native control kinds select the renderer's configuration decoder.
	assert.equal(firmwareWidgets(description([widget('View'), progress('ring'), widget('Slider')])).nativeControls, false);
	for (const kind of ['ScrollView', 'Gauge', 'Canvas', 'Video', 'Tab'])
		assert.equal(firmwareWidgets(description([widget('View'), widget(kind, {})])).nativeControls, true, kind);
	// Plans of earlier builds are rejected.
	const old = { version: 1, widgets: ['Progress', 'View'], components: ['arc', 'bar', 'button', 'image', 'label', 'slider'] };
	assert.throws(() => validateFirmwareWidgets(old, description([widget('View'), progress('bar')])), /disagrees/);
	assert.throws(() => firmwareWidgetHeader(old), /Invalid firmware/);
	assert.throws(() => firmwareWidgetHeader({ ...firmwareWidgets(basic), nativeControls: undefined }), /Invalid firmware/);
});

test('linked ELF evidence rejects extra or missing constructors and checks implicit dependencies', () => {
	const plan = firmwareWidgets(description([widget('Calendar')]));
	const symbols = names => linkedBase(plan) + names.map(name => `42000100 T lv_${name}_create`).join('\n');
	const required = ['buttonmatrix', 'calendar', 'calendar_header_dropdown', 'dropdown'];
	assert.deepEqual(validateFirmwareWidgetSymbols(symbols(required), plan), {
		selected: required, linked: required, nativeLibrariesMayAddWidgets: false, nativeControls: decoder,
	});
	for (const component of required) assert.throws(() => validateFirmwareWidgetSymbols(symbols(required.filter(name => name !== component)), plan), /omitted required LVGL/);
	assert.throws(() => validateFirmwareWidgetSymbols(symbols([...required, 'keyboard']), plan), /linked unused LVGL constructor: lv_keyboard_create/);
	assert.throws(() => validateFirmwareWidgetSymbols(symbols(['chart']), firmwareWidgets(basic)), /linked unused LVGL/);
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols(linkedBase(firmwareWidgets(basic)) + '42001000 T lv_chart_create_fake\n42002000 T lv_textarea_create_copy', firmwareWidgets(basic)));
	// Unused blend targets, grid layout and formatted labels are configuration, not widgets.
	for (const name of ['lv_draw_sw_blend_image_to_i1', 'lv_draw_sw_blend_color_to_l8', 'lv_draw_sw_blend_image_to_al88', 'lv_grid_init', 'lv_label_set_text_fmt'])
		assert.throws(() => validateFirmwareWidgetSymbols(linkedBase(firmwareWidgets(basic)) + `42000100 T ${name}`, firmwareWidgets(basic)), /linked unused LVGL code/, name);
	assert.throws(() => validateFirmwareWidgetSymbols('42000000 T lv_flex_init\n', firmwareWidgets(basic)), /RGB565 blend target/);
	// A decoder without native controls, or native controls without it, is rejected.
	assert.throws(() => validateFirmwareWidgetSymbols(linkedBase(firmwareWidgets(basic)) + `42000100 T ${decoder[0]}`, firmwareWidgets(basic)), /unused native control/);
	assert.throws(() => validateFirmwareWidgetSymbols(symbols(required).replace(decoder[1], 'other'), plan), /omitted the native control decoder/);
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols('', null));
	assert.throws(() => validateFirmwareWidgetSymbols(symbols(['chart']), null), /linked unused LVGL/);
});

test('an imported native widget never weakens the app’s requirements or permits unrelated widget classes', () => {
	const native = { nativeLibraries: ['native-dashboard'], libraryNeeds: [{ id: 'native-dashboard', declared: true,
		needs: ['lvgl-widget-chart', 'lvgl-widget-switch'] }] };
	const plan = firmwareWidgets(description([widget('Switch')]), native);
	assert.deepEqual(plan.libraryOnly, ['chart']);
	const symbols = linkedBase(plan) + '42001000 T lv_switch_create\n42002000 T lv_chart_create\n42003000 T lv_label_set_text_fmt';
	assert.deepEqual(validateFirmwareWidgetSymbols(symbols, plan, native), {
		selected: ['chart', 'switch'], linked: ['chart', 'switch'], nativeLibrariesMayAddWidgets: true, nativeControls: decoder,
	});
	assert.throws(() => validateFirmwareWidgetSymbols('42002000 T lv_chart_create\n3c040000 R lv_switch_class', plan, native), /omitted required LVGL/);
	assert.throws(() => validateFirmwareWidgetSymbols(symbols + '\n42003000 T lv_keyboard_create', plan, native), /unused LVGL constructor/);
	for (const entry of ['R lv_keyboard_class', 'r lv_chart_class', 'D lv_switch_class', 'd lv_dropdownlist_class']) {
		const unused = { nativeLibraries: ['driver'], libraryNeeds: [{ id: 'driver', declared: true, needs: [] }] };
		const app = firmwareWidgets(basic, unused);
		assert.throws(() => validateFirmwareWidgetSymbols(linkedBase(app) + '3c040000 ' + entry, app, unused), /unused LVGL class/);
		assert.throws(() => validateFirmwareWidgetSymbols('3c040000 ' + entry, null, unused), /unused LVGL class/);
		assert.doesNotThrow(() => validateFirmwareWidgetSymbols(linkedBase(app) + '3c040000 ' + entry + '_other', app, unused));
	}
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols('3c040000 R lv_chart_class', null, native));
	const appOnly = firmwareWidgets(description([widget('Switch')]));
	const unknown = { nativeLibraries: ['native-dashboard'] };
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols(symbols, appOnly, unknown));
	assert.throws(() => validateFirmwareWidgetSymbols('42002000 T lv_chart_create', appOnly, unknown), /omitted required LVGL/);
	assert.throws(() => validateFirmwareWidgetSymbols(symbols + '\n3c040000 R lv_keyboard_class', appOnly, native), /unused LVGL class/);
});

test('inherited LVGL base classes can remain after unused base constructors are removed', () => {
	const verify = (widgets, constructors, inherited) => {
		const plan = firmwareWidgets(description(widgets));
		const calls = linkedBase(plan) + constructors.map(name => `42001000 T lv_${name}_create\n`).join('');
		assert.throws(() => validateFirmwareWidgetSymbols(calls, plan), /omitted required LVGL/);
		return () => validateFirmwareWidgetSymbols(calls + '3c040000 R lv_' + inherited + '_class', plan);
	};
	assert.doesNotThrow(verify([widget('Slider')], ['slider'], 'bar'));
	assert.doesNotThrow(verify([widget('TextInput', { keyboard: true })], ['textarea', 'keyboard'], 'buttonmatrix'));
	assert.throws(verify([widget('Slider'), { kind: 'Progress', variant: 'bar' }], ['slider'], 'bar'), /lv_bar_create/);
	assert.throws(verify([widget('Calendar')], ['calendar', 'calendar_header_dropdown', 'dropdown'], 'buttonmatrix'), /lv_buttonmatrix_create/);
});

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const lvgl = process.env.UVM_LVGL_SOURCE || join(toolchainPaths().vendorRoot, 'vendor/lvgl');
if (!existsSync(join(lvgl, 'lvgl.h'))) missing ??= 'Pinned LVGL source missing; run python platforms/lvgl/setup.py';

test('native bridge and LVGL dependencies compile with each selected control and without unused references', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 180000,
}, () => {
	assert.equal(missing, undefined);
	const output = join(root, 'out'); mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'firmware-widgets-'));
	const bridge = join(root, 'platforms/lvgl/native/uvm_lvgl.c');
	const families = LVGL_WIDGETS.filter(name => name !== 'calendar_header_dropdown');
	const configurations = [
		['basic', basic],
		['canvas2d', description([widget('Canvas', { mode: '2d' })])],
		...['Button', 'Image', 'Video', 'Switch', 'Checkbox', 'Dropdown', 'Calendar', 'Chart', 'TabView', 'Slider', 'Gauge'].map(kind => [kind, description([widget('View'), widget(kind)])]),
		...['bar', 'ring'].map(variant => [`Progress-${variant}`, description([widget('View'), { kind: 'Progress', config: null, variant }])]),
		['input-only', description([widget('TextInput', { keyboard: false })])],
		['input-keyboard', description([widget('TextInput', { keyboard: true })])],
		['simulator', null],
	];
	function run(args) {
		const result = spawnSync(clang, args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
		assert.ifError(result.error); assert.equal(result.status, 0, result.stderr || result.stdout);
	}
	try {
		for (const [name, metadata] of configurations) {
			const plan = metadata && firmwareWidgets(metadata);
			if (plan) writeFileSync(join(directory, 'uvm_lvgl_widgets.h'), firmwareWidgetHeader(plan));
			const flags = ['-std=c11', '-Werror=implicit-function-declaration', '-DLV_CONF_INCLUDE_SIMPLE', '-DLV_KCONFIG_IGNORE', '-I', directory, '-I', lvgl, '-I', join(root, 'platforms/lvgl/native')];
			if (plan) flags.push('-DUVM_LVGL_FIRMWARE_WIDGETS');
			const ir = join(directory, `${name}.ll`);
			run([...flags, '-S', '-emit-llvm', '-O1', bridge, '-o', ir]);
			const source = readFileSync(ir, 'utf8');
			const body = symbol => {
				const match = new RegExp('^define [^\\n]*@' + symbol + '\\([^]*?^}', 'm').exec(source);
				assert.ok(match, name + ' missing ' + symbol);
				return match[0];
			};
			// Opaque native state can shrink, but the public C entry points remain
			// callable even when their features are absent.
			if (plan && !plan.components.includes('keyboard')) {
				const query = body('uvm_lvgl_keyboard_rect');
				assert.match(query, /ret i32 0/);
				assert.doesNotMatch(query, /@lv_|\bload\b/);
			}
			if (plan && !plan.components.includes('image')) {
				for (const symbol of ['uvm_lvgl_set_image', 'uvm_lvgl_set_video', 'uvm_lvgl_clear_images'])
					assert.doesNotMatch(body(symbol), /@lv_|\bload\b/);
			}
			if (name === 'canvas2d') assert.match(source, /@lv_draw_image\(/);
			const poll = body('uvm_lvgl_poll_event');
			if (plan && !plan.components.some(c => c === 'textarea' || c === 'calendar'))
				assert.doesNotMatch(poll, /@(strlen|free)\(/);
			else assert.match(poll, /@free\(/);
			for (const family of families) {
				const referenced = new RegExp(`@lv_${family}_[a-z_]+\\(`).test(source);
				if (plan && !plan.components.includes(family)) assert.equal(referenced, false, `${name} retains unused ${family} calls`);
				// Buttonmatrix belongs to LVGL's keyboard/calendar internals, rather than the bridge,
				// and a Slider's bar to lv_slider.
				else if (family !== 'buttonmatrix' && !(family === 'bar' && name === 'Slider')) assert.equal(referenced, true, `${name} lost required ${family} calls`);
			}
			// Check real LVGL sources as well as the bridge: dependency guards must
			// agree, and disabled source files must remain valid translation units.
			const sources = [join(lvgl, 'src/themes/default/lv_theme_default.c'),
				...families.map(family => join(lvgl, `src/widgets/${family}/lv_${family}.c`)),
				join(lvgl, 'src/widgets/calendar/lv_calendar_header_dropdown.c')];
			run([...flags, '-fsyntax-only', ...sources]);
		}
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

test('Canvas2D selects native vector rasterization only for context mode', () => {
	const legacy = firmwareWidgets(description([widget('Canvas', { capacity: 16 })]));
	assert.equal(legacy.canvas2d, undefined);
	assert.match(firmwareWidgetHeader(legacy), /UVM_LVGL_USE_CANVAS2D 0/);
	const context = firmwareWidgets(description([widget('Canvas', { mode: '2d', capacity: 256, width: 160, height: 160 })]));
	assert.equal(context.canvas2d, true);
	assert.match(firmwareWidgetHeader(context), /UVM_LVGL_USE_CANVAS2D 1/);
	assert.throws(() => validateFirmwareWidgets({ ...context, canvas2d: undefined }, description([widget('Canvas', { mode: '2d' })])), /disagrees/);
	assert.throws(() => validateFirmwareWidgetSymbols('', context), /omitted required Canvas2D/);
	assert.throws(() => validateFirmwareWidgetSymbols('42000000 T tvg_swcanvas_create', legacy), /unused Canvas2D/);
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols(linkedBase(context) + '42000000 T tvg_swcanvas_create', context));
});
