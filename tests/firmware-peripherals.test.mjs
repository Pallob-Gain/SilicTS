// SilicTS selective peripheral firmware verification. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareFeatures, firmwareComponents, validateFirmwareFeatures } from '../tools/firmware-features.mjs';
import { firmwareBoard } from '../tools/firmware-boards.mjs';
import { validateFirmwarePeripheralSymbols } from '../tools/firmware-symbols.mjs';
import { validateFirmwareHardware } from '../tools/firmware-validation.mjs';
import { configureEncoder, configureEncoderGenerator } from '../sdk/hardware/peripherals/resources.mjs';

const drivers = ['adc', 'gpio-interrupt', 'ledc', 'mcpwm', 'pcnt', 'rmt'];
const components = { adc: 'esp_adc', 'gpio-interrupt': 'esp_driver_gpio', ledc: 'esp_driver_ledc', mcpwm: 'esp_driver_mcpwm', pcnt: 'esp_driver_pcnt', rmt: 'esp_driver_rmt' };
const factories = { adc: 'adc_oneshot_new_unit', 'gpio-interrupt': 'gpio_edge', ledc: 'ledc_timer_config', mcpwm: 'mcpwm_new_timer', pcnt: 'pcnt_new_unit', rmt: 'rmt_new_tx_channel' };
const symbols = names => names.map((name, i) => `${(0x42001000 + i * 16).toString(16)} T ${name}`).join('\n');
const describe = kinds => ({ application: { peripherals: kinds.map(kind => ({ kind })) } });

test('each configured peripheral selects only its physical driver and explicit C switch', () => {
	for (const [kind, driver] of Object.entries({ adc: 'adc', ledc: 'ledc', mcpwm: 'mcpwm', pcnt: 'pcnt', rmt: 'rmt', encoder: 'pcnt', 'encoder-generator': 'rmt' })) {
		const features = firmwareFeatures(describe([kind]));
		assert.deepEqual(features.peripheralDrivers, [driver]);
		const selected = firmwareComponents(features);
		for (const name of drivers) {
			assert.ok(selected.defines.includes(`UVM_PERIPHERAL_${name.toUpperCase().replaceAll('-', '_')}=${name === driver ? 1 : 0}`));
			if (name !== 'gpio-interrupt') assert.equal(selected.requires.includes(components[name]), name === driver);
		}
		assert.equal(selected.requires.includes('driver'), false);
	}
	assert.deepEqual(firmwareFeatures(describe(['rmt', 'encoder', 'encoder-generator', 'pcnt', 'adc'])).peripheralDrivers, ['adc', 'pcnt', 'rmt']);
	assert.throws(() => firmwareFeatures(describe(['unknown'])), /Unsupported ESP32 peripheral kind/);
});

test('GPIO interrupt setup selects IRQ code; removing an undeclared subscription does not', () => {
	const irq = firmwareFeatures({ application: { interrupts: [{ gpio: 0, edge: 3 }] } });
	assert.deepEqual(irq.peripheralDrivers, ['gpio-interrupt']);
	assert.ok(firmwareComponents(irq).defines.includes('UVM_PERIPHERAL_GPIO_INTERRUPT=1'));
	const noIrq = firmwareFeatures({ application: { interrupts: [], gpios: [{ pin: 6, direction: 'input' }] }, nativeImports: [{ name: 'uvm.gpio.removeInterrupt' }] });
	assert.deepEqual(noIrq.peripheralDrivers, []);
});

test('only a linked brightness operation on the onboard display selects backlight PWM', () => {
	const board = firmwareBoard('hosyond-esp32s3-2.8cap');
	const application = { target: board.id, buses: [structuredClone(board.defaultDisplay.bus)], touch: null,
		display: { driver: board.defaultDisplay.driver, connection: { ...board.defaultDisplay.connection, bus: 0 } } };
	const nativeImports = [{ name: 'uvm.display.brightness.set' }];
	assert.deepEqual(firmwareFeatures({ application, nativeImports }).peripheralDrivers, ['ledc']);
	assert.deepEqual(firmwareFeatures({ application }).peripheralDrivers, []);
	assert.deepEqual(firmwareFeatures({ application: { ...application, display: null }, nativeImports }).peripheralDrivers, []);
	const rewired = structuredClone(application);
	rewired.display.connection.dc = 14;
	assert.deepEqual(firmwareFeatures({ application: rewired, nativeImports }).peripheralDrivers, []);
	assert.deepEqual(firmwareFeatures({ application, nativeImports: [{ name: 'example.display.brightness.set' }] }).peripheralDrivers, []);
});

test('native libraries preserve legacy driver headers without enabling unused SilicTS adapters', () => {
	const features = firmwareFeatures({});
	for (const options of [{ nativeLibraries: ['custom-native'] }, { arduino: true }]) {
		const component = firmwareComponents(features, options);
		assert.ok(component.requires.includes('driver'));
		assert.ok(component.requires.includes('esp_adc'));
		for (const name of drivers) assert.ok(component.defines.includes(`UVM_PERIPHERAL_${name.toUpperCase().replaceAll('-', '_')}=0`));
	}
	const headless = firmwareComponents(features);
	assert.equal(headless.requires.includes('driver'), false);
	assert.equal(headless.requires.includes('esp_adc'), false);
});

test('firmware reserves both quadrature phase pins against external native libraries', () => {
	for (const resource of [configureEncoder({ pins: { a: 4, b: 5 } }), configureEncoderGenerator({ pins: { a: 8, b: 9 }, frequencyHz: 1000 })]) {
		const description = { application: { target: 'uvm-esp32s3-reference', chip: 'esp32s3', revision: '1', peripherals: [resource] } };
		assert.doesNotThrow(() => validateFirmwareHardware(description, {}, 'none'));
		for (const pin of [resource.pin, resource.pinB]) {
			assert.throws(() => validateFirmwareHardware(description, { claimedPins: [pin] }, 'none'), /conflicts with application hardware/);
		}
	}
});

test('new manifests verify exact peripheral requirements; old manifests remain verifiable', () => {
	const description = describe(['encoder', 'encoder-generator']);
	const expected = firmwareFeatures(description);
	assert.deepEqual(validateFirmwareFeatures(expected, description), expected);
	const { threading, peripheralDrivers, audio, audioDriver, ...seven } = expected;
	const { displayDriver, touchDriver, ...five } = seven;
	const { filesystem, filesystemDrivers, ...three } = five;
	for (const old of [three, five, seven]) assert.deepEqual(validateFirmwareFeatures(old, description), expected);
	for (const selection of [[], ['pcnt'], ['rmt', 'pcnt'], ['pcnt', 'pcnt', 'rmt'], ['unknown'], undefined]) {
		assert.throws(() => validateFirmwareFeatures({ ...expected, peripheralDrivers: selection }, description), /disagree/);
	}
	for (const selection of [undefined, ['unknown'], ['pcnt', 'pcnt'], ['rmt', 'pcnt']]) {
		assert.throws(() => firmwareComponents({ ...expected, peripheralDrivers: selection }), /Invalid firmware peripheral/);
	}
});

test('linked ELF verification requires selected implementations and rejects unused factories', () => {
	assert.deepEqual(validateFirmwarePeripheralSymbols(symbols(['uvm_pcnt_open', 'uvm_rmt_open', 'gpio_isr_handler_add']), firmwareFeatures({})), []);
	for (const driver of drivers) {
		const features = { peripheralDrivers: [driver] };
		assert.deepEqual(validateFirmwarePeripheralSymbols(symbols([factories[driver]]), features), [driver]);
		assert.throws(() => validateFirmwarePeripheralSymbols('', features), /Missing selected/);
		assert.throws(() => validateFirmwarePeripheralSymbols(symbols([factories[driver]]), { peripheralDrivers: [] }), /Unused peripheral/);
		const options = { nativeLibraries: ['custom-native'] };
		assert.doesNotThrow(() => validateFirmwarePeripheralSymbols(symbols([factories[driver]]), { peripheralDrivers: [] }, options));
		assert.throws(() => validateFirmwarePeripheralSymbols('', features, options), /Missing selected/);
	}
	const distractors = Object.values(factories).flatMap(name => [` U ${name}`, `42001000 D ${name}`, `42001000 T ${name}_unused`, `42001000 t ${name}.constprop.0`]).join('\n');
	assert.deepEqual(validateFirmwarePeripheralSymbols(distractors, { peripheralDrivers: [] }), []);
	for (const selection of [undefined, ['rmt', 'pcnt'], ['unknown']]) {
		assert.throws(() => validateFirmwarePeripheralSymbols('', { peripheralDrivers: selection }), /Invalid firmware peripheral/);
	}
});
