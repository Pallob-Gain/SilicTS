// SilicTS chip-core peripheral resolution contracts. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBoardPolicy, validateHardwareConfig } from '../hardware/catalog.mjs';
import { validatePeripherals } from '../hardware/peripherals.mjs';
import { configureAdc, configureEncoder, configureEncoderGenerator, configureMcpwm, configurePcnt,
	configurePwm, configureRmt } from '../sdk/hardware/peripherals/resources.mjs';

const target = 'uvm-esp32s3-reference';
const resolve = peripherals => validateHardwareConfig({ target, peripherals }).peripherals;
const pwm = (pin, channel) => configurePwm({ pin, channel, frequencyHz: 1000 });
const rmt = (pin, channel) => ({ ...configureRmt({ pin }), channel });
const pair = configureEncoderGenerator({ pins: { a: 6, b: 7 }, frequencyHz: 1000 });

test('SDK requests resolve to the same descriptors for ESP32-S3 and its desktop model', () => {
	const requests = [configureAdc({ pin: 2, attenuationDb: 2.5 }), pwm(11),
		configurePcnt({ pin: 4 }), configureMcpwm({ pin: 5, frequencyHz: 20000 }), pair,
		configureEncoder({ pins: { a: 8, b: 9 } }), rmt(10)];
	for (const request of requests) Object.freeze(request);
	assert.equal(requests[1].kind, 'pwm');
	const expected = resolve(requests);
	assert.deepEqual(expected.map(p => [p.kind, p.channel, p.frequency, p.resolution, p.filterNs, p.attenuation]), [
		['adc', 1, 0, 12, 0, 1], ['ledc', 0, 1000, 10, 0, 0], ['pcnt', 0, 0, 1, 1000, 0],
		['mcpwm', 0, 20000, 0, 0, 0], ['encoder-generator', 0, 1000, 0, 0, 0],
		['encoder', 1, 0, 4, 1000, 0], ['rmt', 2, 1000000, 0, 0, 0],
	]);
	for (const board of [target, 'desktop']) {
		const hardware = validateHardwareConfig({ target: board, peripherals: requests });
		assert.deepEqual(hardware.peripherals, expected);
		const boardPolicy = createBoardPolicy(board, hardware);
		assert.deepEqual(validateHardwareConfig({ ...hardware, boardPolicy }).peripherals, expected);
	}
});

test('fixed channels take precedence without reordering existing valid assignments', () => {
	assert.deepEqual(resolve([pwm(4), pwm(5, 0), pwm(6)]).map(p => p.channel), [1, 0, 2]);
	assert.deepEqual(resolve([pwm(4), pwm(5, 2), pwm(6)]).map(p => p.channel), [0, 2, 1]);
	assert.throws(() => resolve([pwm(4), pwm(5, 2), pwm(6, 2)]), /already configured/);
	assert.throws(() => resolve([pwm(4, 4)]), /capacity/);
});

test('RMT allocation preserves first fit and reconsiders it for a contiguous encoder pair', () => {
	assert.deepEqual(resolve([rmt(4), pair, rmt(5)]).map(p => p.channel), [0, 1, 3]);
	assert.deepEqual(resolve([rmt(4), pair, rmt(5, 2)]).map(p => p.channel), [3, 0, 2]);
	assert.throws(() => resolve([rmt(4, 0), pair, rmt(5, 2)]), /capacity/);
	assert.throws(() => resolve([{ ...pair, channel: 1 }, rmt(5, 2)]), /already configured/);
});

test('core rejects unrepresentable limits, pin routes and unsupported timer rates', () => {
	const validate = (requests, peripherals) => validatePeripherals(requests, { id: 'esp32s3', peripherals }, pin => pin);
	assert.throws(() => validate([pwm(4), pwm(5)], { ledcChannels: 1 }), /capacity/);
	assert.throws(() => validate([pwm(4)], { ledcChannels: 5 }), /ledcChannels/);
	assert.throws(() => validate([configureAdc({ pin: 11 })], { adcPins: [11] }), /ADC1/);
	assert.throws(() => resolve([configureMcpwm({ pin: 4, frequencyHz: 1234 })]), /divide/);
	assert.throws(() => resolve([configureRmt({ pin: 4, resolutionHz: 2000000 })]), /1000000/);
	assert.throws(() => validatePeripherals([pwm(4)], { id: 'unregistered' }, pin => pin), /core/);
});
