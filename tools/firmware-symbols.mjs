// SilicTS linked hardware driver verification. Project license not yet selected.
import { validatePeripheralDrivers } from './firmware-features.mjs';
import { driverSymbolCatalog, driverSymbolMetadata } from '../hardware/drivers.mjs';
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
export function validateFirmwareDriverSymbols(symbols, features, { nativeLibraries = [], project, driverSnapshots } = {}) {
	if (typeof symbols !== 'string' || !Array.isArray(nativeLibraries)) throw new Error('Invalid firmware driver symbol inputs');
	if (!features || typeof features.gui !== 'boolean' || (!features.gui && (features.displayDriver !== null || features.touchDriver !== null)))
		throw new Error('Invalid firmware display/touch driver selection');
	function selected(kind, id) {
		if (driverSnapshots === undefined) return driverSymbolMetadata(kind, id, { project });
		const snapshot = driverSnapshots.find(item => item.kind === kind && item.id === id);
		if (!snapshot) throw new Error('Missing frozen selected driver');
		return { driver: snapshot.manifest, native: snapshot.manifest.platforms.esp32s3 };
	}
	let display, touch;
	try {
		display = features.gui ? selected('display', features.displayDriver) : null;
		touch = features.touchDriver == null ? null : selected('touch', features.touchDriver);
	} catch (error) { throw new Error(`Invalid firmware display/touch driver selection: ${error.message}`); }
	const defined = functionDefinitions(symbols);
	const candidates = driverSymbolCatalog({ project, builtinsOnly: driverSnapshots !== undefined });
	if (display && !candidates.some(driver => driver.platforms.esp32s3.factory === display.native.factory)) candidates.push(display.driver);
	if (display && !defined.has(display.native.factory)) throw new Error(`Missing selected ${display.driver.id} display driver symbol: ${display.native.factory}`);
	const displaySymbols = new Set();
	for (const driver of candidates) {
		const symbol = driver.platforms.esp32s3.factory;
		if (defined.has(symbol)) displaySymbols.add(symbol);
		// Multiple package IDs can intentionally wrap the same vendor factory.
		if (display?.native.factory !== symbol && defined.has(symbol) && nativeLibraries.length === 0)
			throw new Error(`Unused display driver linked into firmware: ${driver.id} (${symbol})`);
	}
	for (const symbol of touchSymbols) {
		if (touch && !defined.has(symbol)) throw new Error(`Missing selected ${touch.driver.id} touch driver symbol: ${symbol}`);
		if (!touch && defined.has(symbol)) throw new Error(`Unused touch driver linked into firmware: ${symbol}`);
	}
	return { display: [...displaySymbols], touch: touchSymbols.filter(symbol => defined.has(symbol)) };
}
