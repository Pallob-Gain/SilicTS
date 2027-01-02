// SilicTS ESP-IDF ADC1 route and capability tests. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBoard, loadChip } from '../hardware/board-packages.mjs';
import { createBoardPolicy, validateHardwareConfig } from '../hardware/catalog.mjs';
import { validatePeripherals } from '../hardware/peripherals.mjs';
import { configureAdc } from '../sdk/hardware/peripherals/resources.mjs';

// Ordered by physical ADC1 channel in ESP-IDF soc/adc_channel.h.
const routes = {
	esp32: [36, 37, 38, 39, 32, 33, 34, 35],
	esp32s2: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
	esp32c2: [0, 1, 2, 3, 4],
	esp32c3: [0, 1, 2, 3, 4],
	esp32c5: [1, 2, 3, 4, 5, 6],
	esp32c6: [0, 1, 2, 3, 4, 5, 6],
	esp32h2: [1, 2, 3, 4, 5],
	esp32p4: [16, 17, 18, 19, 20, 21, 22, 23],
};

for (const [id, pins] of Object.entries(routes)) {
	test(id + ' selects physical ADC1 channels even when some pins are reserved or unexposed', () => {
		const chip = loadChip(id), target = 'uvm-' + id + '-reference', board = loadBoard(target);
		assert.deepEqual(chip.peripherals.adcPins, pins);
		assert.deepEqual(chip.pins.filter(p => p.capabilities.includes('adc')).map(p => p.number).sort((a, b) => a - b),
			[...pins].sort((a, b) => a - b));
		const available = [], attenuation = [0, 2.5, 6, 12];
		for (const [channel, pin] of pins.entries()) {
			const adc = configureAdc({ pin, attenuationDb: attenuation[channel % 4] });
			if (board.exposedPins.includes(pin) && !Object.hasOwn(board.reservedPins, pin)) available.push(adc);
			else assert.throws(() => validateHardwareConfig({ target, peripherals: [adc] }), /reserved|not exposed|unavailable/i);
		}
		assert.ok(available.length > 0);
		const hw = validateHardwareConfig({ target, peripherals: available });
		assert.deepEqual(hw.peripherals.map(p => [p.pin, p.channel, p.resolution, p.attenuation]),
			available.map(({ pin }) => [pin, pins.indexOf(pin), 12, pins.indexOf(pin) % 4]));
		const boardPolicy = createBoardPolicy(target, hw);
		assert.deepEqual(validateHardwareConfig({ ...hw, boardPolicy }).peripherals, hw.peripherals);
		const [first] = hw.peripherals;
		assert.throws(() => validateHardwareConfig({ target, peripherals: [{ ...first, channel: first.channel + 1 }] }), /incorrect ADC1/);
		assert.throws(() => validateHardwareConfig({ target, gpios: [{ pin: first.pin, direction: 'input' }],
			peripherals: [first] }), /conflicts/);
	});
}

test('a custom chip policy can limit ADC1 access but cannot invent or renumber channels', () => {
	const validate = (adcPins, request) => validatePeripherals([request], { id: 'esp32', peripherals: { adcPins } }, pin => pin);
	assert.equal(validate([35, 32], configureAdc({ pin: 32 }))[0].channel, 4);
	assert.throws(() => validate([35], configureAdc({ pin: 32 })), /ADC1/);
	assert.throws(() => validate([18], configureAdc({ pin: 18 })), /ADC1/);
	assert.throws(() => validate([35], configureAdc({ pin: 35, attenuationDb: 4 })), /attenuation/);
	assert.throws(() => validate([35], { kind: 'adc', pin: 35, attenuation: 4 }), /attenuation/);
	assert.throws(() => validate([35], { kind: 'adc', pin: 35, pinB: 32 }), /single pin/);
});
