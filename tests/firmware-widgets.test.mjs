// SilicTS firmware LVGL selection tests. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firmwareWidgets, firmwareWidgetHeader, validateFirmwareWidgets, validateFirmwareWidgetSymbols } from '../tools/firmware-widgets.mjs';
import { findClang } from '../tools/aot.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const description = widgets => ({ application: { display: { driver: 'ili9341' } }, widgets });
const widget = (kind, config = null) => ({ kind, config });
const basic = description(['View', 'Text', 'Button'].map(kind => widget(kind)));

test('headless firmware does not select LVGL and GUI requires verified inventory', () => {
	assert.equal(firmwareWidgets({ application: { display: null }, widgets: [] }), null);
	assert.throws(() => firmwareWidgets({ application: basic.application }), /complete verified/);
	assert.throws(() => firmwareWidgets(description([])), /complete verified/);
	assert.throws(() => firmwareWidgets(description([widget('FutureWidget')])), /Unsupported verified widget/);
});

test('basic controls omit advanced LVGL families with deterministic manifest and header', () => {
	const plan = firmwareWidgets(basic);
	assert.deepEqual(plan, { version: 1, widgets: ['Button', 'Text', 'View'], components: ['arc', 'bar', 'button', 'image', 'label', 'slider'] });
	const header = firmwareWidgetHeader(plan);
	assert.match(header, /#define UVM_LVGL_USE_CALENDAR 0/);
	assert.match(header, /#define UVM_LVGL_USE_KEYBOARD 0/);
	assert.deepEqual(validateFirmwareWidgets(plan, basic), plan);
	assert.throws(() => validateFirmwareWidgets({ ...plan, components: [...plan.components, 'calendar'] }, basic), /disagrees/);
	assert.throws(() => firmwareWidgetHeader({ ...plan, components: ['invalid\n#define UNSAFE 1'] }), /Invalid firmware/);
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
	const native = { nativeLibraries: ['custom-panel', 'another', 'custom-panel'] };
	const plan = firmwareWidgets(basic, native);
	assert.deepEqual(plan.widgets, ['Button', 'Text', 'View']);
	assert.deepEqual(plan.nativeLibraries, ['another', 'custom-panel']);
	for (const component of ['textarea', 'switch', 'checkbox', 'dropdown', 'calendar', 'calendar_header_dropdown', 'chart', 'tabview', 'keyboard', 'buttonmatrix']) assert.ok(plan.components.includes(component), component);
	assert.doesNotMatch(firmwareWidgetHeader(plan).replace('#define UVM_LVGL_USE_CANVAS2D 0', ''), /#define UVM_LVGL_USE_\w+ 0/);
	assert.deepEqual(validateFirmwareWidgets(plan, basic, native), plan);
	assert.throws(() => validateFirmwareWidgets(plan, basic), /disagrees/);
	assert.throws(() => firmwareWidgets(basic, { nativeLibraries: [null] }), /Invalid native library/);
	assert.throws(() => firmwareWidgets(basic, { nativeLibraries: [''] }), /Invalid native library/);
	assert.equal(firmwareWidgets({ application: { display: null }, widgets: [] }, native), null);
});

test('linked ELF evidence rejects extra or missing constructors and checks implicit dependencies', () => {
	const symbols = names => names.map(name => `42000100 T lv_${name}_create`).join('\n');
	const plan = firmwareWidgets(description([widget('Calendar')]));
	const required = ['buttonmatrix', 'calendar', 'calendar_header_dropdown', 'dropdown'];
	assert.deepEqual(validateFirmwareWidgetSymbols(symbols(required), plan), {
		selected: required, linked: required, nativeLibrariesMayAddWidgets: false,
	});
	for (const component of required) assert.throws(() => validateFirmwareWidgetSymbols(symbols(required.filter(name => name !== component)), plan), /omitted required LVGL/);
	assert.throws(() => validateFirmwareWidgetSymbols(symbols([...required, 'keyboard']), plan), /linked unused LVGL constructor: lv_keyboard_create/);
	assert.throws(() => validateFirmwareWidgetSymbols(symbols(['chart']), firmwareWidgets(basic)), /linked unused LVGL/);
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols('42001000 T lv_chart_create_fake\n42002000 T lv_textarea_create_copy', firmwareWidgets(basic)));
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols('', null));
	assert.throws(() => validateFirmwareWidgetSymbols(symbols(['chart']), null), /linked unused LVGL/);
});

test('third-party native libraries may link extra controls but cannot excuse missing selected controls', () => {
	const symbols = '42001000 T lv_switch_create\n42002000 T lv_chart_create';
	const plan = firmwareWidgets(description([widget('Switch')]));
	const native = { nativeLibraries: ['native-dashboard'] };
	assert.deepEqual(validateFirmwareWidgetSymbols(symbols, plan, native), {
		selected: ['switch'], linked: ['chart', 'switch'], nativeLibrariesMayAddWidgets: true,
	});
	assert.throws(() => validateFirmwareWidgetSymbols('42002000 T lv_chart_create', plan, native), /omitted required LVGL/);
});

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const lvgl = join(root, '.cache/vendor/lvgl');
if (!existsSync(join(lvgl, 'lvgl.h'))) missing ??= 'Pinned LVGL source missing; run python platforms/lvgl/setup.py';

test('native bridge and LVGL dependencies compile with each selected control and without unused references', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 180000,
}, () => {
	assert.equal(missing, undefined);
	const output = join(root, 'out'); mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'firmware-widgets-'));
	const bridge = join(root, 'platforms/lvgl/native/uvm_lvgl.c');
	const families = ['textarea', 'switch', 'checkbox', 'dropdown', 'calendar', 'chart', 'tabview', 'keyboard', 'buttonmatrix'];
	const configurations = [
		['basic', basic],
		...['Switch', 'Checkbox', 'Dropdown', 'Calendar', 'Chart', 'TabView'].map(kind => [kind, description([widget('View'), widget(kind)])]),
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
			for (const family of families) {
				const referenced = new RegExp(`@lv_${family}_[a-z_]+\\(`).test(source);
				if (plan && !plan.components.includes(family)) assert.equal(referenced, false, `${name} retains unused ${family} calls`);
				// Buttonmatrix belongs to LVGL's keyboard/calendar internals, rather than the bridge.
				else if (family !== 'buttonmatrix') assert.equal(referenced, true, `${name} lost required ${family} calls`);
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
	assert.doesNotThrow(() => validateFirmwareWidgetSymbols('42000000 T tvg_swcanvas_create', context));
});
