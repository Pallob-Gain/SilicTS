// SilicTS linked display/touch driver regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFirmwareDriverSymbols } from '../tools/firmware-symbols.mjs';

const panels = { st7789: 'esp_lcd_new_panel_st7789', ili9341: 'uvm_new_panel_ili9341' };
const touch = ['uvm_touch_open', 'uvm_touch_poll', 'uvm_touch_close'];
const nm = names => names.map((name, index) => `${(0x42001000 + index * 16).toString(16)} T ${name}`).join('\r\n');
const features = (displayDriver = null, touchDriver = null) => ({ gui: displayDriver !== null, displayDriver, touchDriver });

test('linked driver verification accepts each exact panel and optional FT6336G implementation', () => {
	assert.deepEqual(validateFirmwareDriverSymbols(nm(['uvm_firmware_main']), features()), { display: [], touch: [] });
	for (const [driver, symbol] of Object.entries(panels)) {
		assert.deepEqual(validateFirmwareDriverSymbols(nm([symbol]), features(driver)), { display: [symbol], touch: [] });
		assert.deepEqual(validateFirmwareDriverSymbols(nm([symbol, ...touch]), features(driver, 'ft6336g')), { display: [symbol], touch });
	}
});

test('every selected factory and touch lifecycle operation must be defined', () => {
	for (const [driver, symbol] of Object.entries(panels)) {
		assert.throws(() => validateFirmwareDriverSymbols(nm(touch), features(driver, 'ft6336g')), /Missing selected .*display driver/);
		for (const missing of touch) {
			assert.throws(() => validateFirmwareDriverSymbols(nm([symbol, ...touch.filter(name => name !== missing)]), features(driver, 'ft6336g')), new RegExp(`Missing selected ft6336g.*${missing}$`));
		}
	}
});

test('unused panels and even a partial unused touch adapter are rejected', () => {
	for (const symbol of Object.values(panels)) assert.throws(() => validateFirmwareDriverSymbols(nm([symbol]), features()), /Unused display driver/);
	for (const driver of Object.keys(panels)) assert.throws(() => validateFirmwareDriverSymbols(nm(Object.values(panels)), features(driver)), /Unused display driver/);
	for (const symbol of touch) {
		assert.throws(() => validateFirmwareDriverSymbols(nm([symbol]), features()), /Unused touch driver/);
		assert.throws(() => validateFirmwareDriverSymbols(nm([panels.ili9341, symbol]), features('ili9341')), /Unused touch driver/);
	}
});

test('symbol checks ignore undefined references, substrings, data, and C++ names', () => {
	const distractors = Object.values(panels).concat(touch).flatMap(name => [
		`         U ${name}`, `         w ${name}`, `42001000 D ${name}`, `42001000 T ${name}_extra`,
		`42001000 t ${name}.constprop.0`, `42001000 T wrapper::${name}()`, `42001000 T ${name}()`,
	]).join('\n');
	assert.deepEqual(validateFirmwareDriverSymbols(distractors, features()), { display: [], touch: [] });
	assert.throws(() => validateFirmwareDriverSymbols(distractors, features('ili9341')), /Missing selected ili9341/);
	for (const type of ['T', 't', 'W', 'w']) {
		const definition = `  0000000042001000 ${type} ${panels.ili9341}  \r\n`;
		assert.doesNotThrow(() => validateFirmwareDriverSymbols(definition, features('ili9341')));
	}
});

test('native libraries may link independent panels without bypassing required driver or touch checks', () => {
	const options = { nativeLibraries: ['custom-panel'] };
	assert.deepEqual(validateFirmwareDriverSymbols(nm(Object.values(panels)), features(), options), { display: Object.values(panels), touch: [] });
	assert.doesNotThrow(() => validateFirmwareDriverSymbols(nm(Object.values(panels)), features('ili9341'), options));
	assert.throws(() => validateFirmwareDriverSymbols('', features('ili9341'), options), /Missing selected ili9341/);
	assert.throws(() => validateFirmwareDriverSymbols(nm(touch), features(), options), /Unused touch driver/);
});

test('invalid selections fail closed instead of reporting absent drivers as valid', () => {
	for (const selection of [null, {}, features('virtual'), features(null, 'ft6336g'), features('ili9341', 'unknown'), { ...features(), displayDriver: undefined }]) {
		assert.throws(() => validateFirmwareDriverSymbols('', selection), /Invalid firmware display\/touch/);
	}
	assert.throws(() => validateFirmwareDriverSymbols(null, features()), /Invalid firmware driver symbol inputs/);
});
