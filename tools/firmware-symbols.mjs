// SilicTS linked hardware driver verification. Project license not yet selected.
import { validatePeripheralDrivers } from './firmware-features.mjs';
const displaySymbols = {
	st7789: 'esp_lcd_new_panel_st7789',
	ili9341: 'uvm_new_panel_ili9341',
};
const touchSymbols = ['uvm_touch_open', 'uvm_touch_poll', 'uvm_touch_close'];
const peripheralSymbols = {
	adc: 'adc_oneshot_new_unit',
	// SD-SPI can also use IDF's GPIO ISR service. Check our actual callback so
	// another platform driver does not look like an unused application IRQ.
	'gpio-interrupt': 'gpio_edge',
	ledc: 'ledc_timer_config',
	mcpwm: 'mcpwm_new_timer',
	pcnt: 'pcnt_new_unit',
	rmt: 'rmt_new_tx_channel',
};

function functionDefinitions(symbols) {
	if (typeof symbols !== 'string') throw new Error('Invalid firmware driver symbol inputs');
	const defined = new Set();
	for (const line of symbols.split(/\r?\n/)) {
		const match = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+(\S+)\s*$/.exec(line);
		if (match) defined.add(match[1]);
	}
	return defined;
}

/** Check IDF implementations, not ABI bridge functions that may be tiny stubs. */
export function validateFirmwarePeripheralSymbols(symbols, features, { nativeLibraries = [] } = {}) {
	const selected = new Set(validatePeripheralDrivers(features?.peripheralDrivers));
	if (!Array.isArray(nativeLibraries)) throw new Error('Invalid firmware driver symbol inputs');
	const defined = functionDefinitions(symbols);
	for (const [driver, symbol] of Object.entries(peripheralSymbols)) {
		if (selected.has(driver) && !defined.has(symbol)) throw new Error(`Missing selected ${driver} peripheral driver symbol: ${symbol}`);
		if (!selected.has(driver) && defined.has(symbol) && nativeLibraries.length === 0) throw new Error(`Unused peripheral driver linked into firmware: ${driver} (${symbol})`);
	}
	return Object.entries(peripheralSymbols).filter(([, symbol]) => defined.has(symbol)).map(([driver]) => driver);
}

/** Validate exact function definitions from GNU nm -C --defined-only output. */
export function validateFirmwareDriverSymbols(symbols, features, { nativeLibraries = [] } = {}) {
	if (typeof symbols !== 'string' || !Array.isArray(nativeLibraries)) throw new Error('Invalid firmware driver symbol inputs');
	if (!features || typeof features.gui !== 'boolean'
		|| (features.gui ? !Object.hasOwn(displaySymbols, features.displayDriver) : features.displayDriver !== null)
		|| ![null, 'ft6336g'].includes(features.touchDriver) || (!features.gui && features.touchDriver !== null)) {
		throw new Error('Invalid firmware display/touch driver selection');
	}
	// Address-less U/w entries are undefined. Match complete names, so a clone,
	// C++ method or debug string containing a driver name cannot satisfy checks.
	const defined = functionDefinitions(symbols);
	for (const [driver, symbol] of Object.entries(displaySymbols)) {
		const present = defined.has(symbol);
		if (features.displayDriver === driver && !present) throw new Error(`Missing selected ${driver} display driver symbol: ${symbol}`);
		// Native recipes may legitimately use a different panel independently of
		// the LVGL display (or in an otherwise headless application).
		if (features.displayDriver !== driver && present && nativeLibraries.length === 0) {
			throw new Error(`Unused display driver linked into firmware: ${driver} (${symbol})`);
		}
	}
	for (const symbol of touchSymbols) {
		if (features.touchDriver === 'ft6336g' && !defined.has(symbol)) throw new Error(`Missing selected ft6336g touch driver symbol: ${symbol}`);
		if (features.touchDriver === null && defined.has(symbol)) throw new Error(`Unused touch driver linked into firmware: ${symbol}`);
	}
	return {
		display: Object.values(displaySymbols).filter(symbol => defined.has(symbol)),
		touch: touchSymbols.filter(symbol => defined.has(symbol)),
	};
}
