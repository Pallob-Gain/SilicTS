// SilicTS linked hardware driver verification. Project license not yet selected.
import { firmwareManifestIoSelection, validatePeripheralDrivers } from './firmware-features.mjs';
import { driverSymbolCatalog, driverSymbolMetadata, nativeDriverPlatform } from '../hardware/drivers.mjs';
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

// PCNT reads and PWM duty changes are shared. The physical driver alone
// cannot tell us which acquisition methods and startup hooks should remain.
const resourceBridges = {
	adc: ['uvm_adc_open', 'uvm_adc_read'],
	ledc: ['uvm_ledc_open', 'uvm_pwm_set_duty'],
	mcpwm: ['uvm_mcpwm_open', 'uvm_pwm_set_duty'],
	pcnt: ['uvm_pcnt_open', 'uvm_pcnt_read', 'uvm_pcnt_clear'],
	encoder: ['uvm_pcnt_encoder_open', 'uvm_pcnt_read', 'uvm_pcnt_clear'],
	rmt: ['uvm_rmt_open', 'uvm_rmt_transmit'],
	'encoder-generator': ['uvm_rmt_encoder_open', 'uvm_encoder_generate', 'uvm_encoder_start', 'uvm_encoder_stop'],
	'gpio-interrupt': ['uvm_gpio_interrupt_open', 'uvm_gpio_interrupt_next', 'uvm_gpio_interrupt_remove'],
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

// Validate SilicTS C entry points, not shared IDF symbols. UART console
// output and panel SPI alone never imply the generic application bridges.
export function validateFirmwareIoSymbols(symbols, manifest, description) {
	const defined = functionDefinitions(symbols);
	const selection = manifest.ioSelection;
	const linked = {};
	const bridges = {
		gpio: ['uvm_gpio_write', 'uvm_gpio_open', 'uvm_gpio_read'],
		uart: ['uvm_uart_open', 'uvm_uart_read', 'uvm_uart_write_some'],
		spi: ['uvm_spi_transfer'],
		i2c: ['uvm_i2c_transfer'],
	};
	const expected = firmwareManifestIoSelection(manifest, description);
	if (JSON.stringify(selection) !== JSON.stringify(expected))
		throw new Error('Firmware I/O selection disagrees with the verified package');
	if (!selection && !defined.has('uvm_gpio_write')) {
		throw new Error('Missing physical GPIO implementation');
	}
	for (const [kind, names] of Object.entries(bridges)) {
		linked[kind] = names.some(name => defined.has(name));
		if (selection?.[kind] && !names.every(name => defined.has(name)))
			throw new Error(`Missing selected ${kind} application I/O implementation`);
		// A native driver package may call any bridge directly. In particular
		// both bundled touch drivers use the physical GPIO reset helpers.
		if (selection && !selection[kind] && !selection.shared && linked[kind])
			throw new Error(`Unused ${kind} application I/O linked into firmware`);
	}
	if (selection) {
		const expected = new Set(selection.peripherals.flatMap(kind => resourceBridges[kind]));
		const names = new Set(Object.values(resourceBridges).flat());
		names.add('uvm_peripherals_close_all');
		const peripherals = selection.peripherals.some(kind => kind !== 'gpio-interrupt');
		if (peripherals) expected.add('uvm_peripherals_close_all');
		// With other resources active this cleanup may inline into the C
		// shutdown path. IRQ-only images call it directly from Rust.
		const irq = selection.peripherals.includes('gpio-interrupt');
		if (!peripherals || !irq) names.add('uvm_gpio_interrupt_close_all');
		if (!peripherals && irq) expected.add('uvm_gpio_interrupt_close_all');
		for (const name of names) {
			if (expected.has(name) && !defined.has(name)) throw new Error('Missing selected peripheral bridge: ' + name);
			if (!expected.has(name) && defined.has(name)) throw new Error('Unused peripheral bridge linked into firmware: ' + name);
		}
	}
	return linked;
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
export function validateFirmwareDriverSymbols(symbols, features, { nativeLibraries = [], project, driverSnapshots, chip } = {}) {
	if (typeof symbols !== 'string' || !Array.isArray(nativeLibraries)) throw new Error('Invalid firmware driver symbol inputs');
	if (!features || typeof features.gui !== 'boolean' || (!features.gui && (features.displayDriver !== null || features.touchDriver !== null)))
		throw new Error('Invalid firmware display/touch driver selection');
	function selected(kind, id) {
		if (driverSnapshots === undefined) return driverSymbolMetadata(kind, id, { project, chip });
		const snapshot = driverSnapshots.find(item => item.kind === kind && item.id === id);
		if (!snapshot) throw new Error('Missing frozen selected driver');
		const native = nativeDriverPlatform(snapshot.manifest, chip);
		if (!native) throw new Error('Missing frozen driver implementation for selected core');
		return { driver: snapshot.manifest, native };
	}
	let display, touch;
	try {
		display = features.gui ? selected('display', features.displayDriver) : null;
		touch = features.touchDriver == null ? null : selected('touch', features.touchDriver);
	} catch (error) { throw new Error(`Invalid firmware display/touch driver selection: ${error.message}`); }
	const defined = functionDefinitions(symbols);
	const candidates = driverSymbolCatalog({ project, chip, builtinsOnly: driverSnapshots !== undefined });
	if (display && !candidates.some(driver => nativeDriverPlatform(driver, chip).factory === display.native.factory)) candidates.push(display.driver);
	if (display && !defined.has(display.native.factory)) throw new Error(`Missing selected ${display.driver.id} display driver symbol: ${display.native.factory}`);
	const displaySymbols = new Set();
	for (const driver of candidates) {
		const symbol = nativeDriverPlatform(driver, chip).factory;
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
