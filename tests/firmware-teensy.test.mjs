// SilicTS freestanding lowering and upload checks. MIT licensed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateHardwareConfig } from '../hardware/catalog.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { lowerTeensy } from '../platforms/teensy/lowering.mjs';
import { checkTeensyHex } from '../tools/firmware-teensy.mjs';

const description = () => ({
	application: { gpios: [{ pin: 13, direction: 'output', initial: false, pull: 'none' }] },
	startup: 0,
	freestanding: {
		constants: [['bool', false], ['primitive', 6, '500'], ['undefined']],
		functions: [
			{ arity: 0, captures: 0, code: [
				[OP.CONST, 1, 0], [OP.CELL, 0, 1], [OP.CLOSURE, 2, 1, 1 << 16],
				[OP.CONST, 3, 1], [OP.SET_TIMER, 4, 2, 65539], [OP.CONST, 5, 2], [OP.RETURN, 5],
			] },
			{ arity: 1, captures: 1, code: [
				[OP.CELL_GET, 1, 0], [OP.NOT, 2, 1], [OP.CELL_SET, 0, 2], [OP.GPIO_WRITE, 2, 0],
				[OP.CONST, 3, 2], [OP.RETURN, 3],
			] },
		],
	},
});

test('freestanding Blink compiles the captured LED state into one static with a wrap-safe deadline', () => {
	const code = lowerTeensy(description());
	assert.equal(code.match(/static bool/g).length, 1);
	assert.match(code, /digitalWriteFast\(13, v\d+\)/);
	assert.match(code, /int32_t\(millis\(\) - deadline0\) >= 0/);
	assert.match(code, /millis\(\) \+ 500u/);
	assert.doesNotMatch(code, /uvm_|malloc|new |delay\(/);
});

test('freestanding lowering refuses unsupported functions, timer types and native imports', () => {
	for (const mutate of [
		d => { d.freestanding.functions[1] = null; },
		d => { d.freestanding.functions[1].code[1] = [OP.AWAIT, 2, 1]; },
		d => { d.freestanding.constants[1][2] = '0'; },
		d => { d.nativeImports = [{ name: 'other' }]; },
		d => { d.application.gpios[0].pin = 42; },
	]) {
		const d = description();
		mutate(d);
		assert.throws(() => lowerTeensy(d), /cannot lower/);
	}
});

test('Teensy ADC1 uses physical pins, a fixed input range and 12-bit samples', () => {
	const pins = [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 40, 41];
	const configure = peripherals => validateHardwareConfig({ target: 'teensy41', peripherals });
	const hw = configure(pins.map(pin => ({ kind: 'adc', pin })));
	assert.deepEqual(hw.peripherals.map(p => p.channel), [7, 8, 12, 11, 6, 5, 15, 0, 13, 14, 1, 2, 9, 10]);
	for (const options of [{ pin: 0 }, { pin: 26 }, { pin: 14, channel: 0 }, { pin: 14, attenuationDb: 12 }])
		assert.throws(() => configure([{ kind: 'adc', ...options }]), /adc|attenuation/i);
});

test('Teensy analog output samples exactly once and streams the stored integer', () => {
	const d = description();
	d.application.peripherals = [{ id: 0, kind: 'adc', pin: 14, resolution: 12, attenuation: 3 }];
	d.nativeImports = [{ name: 'uvm.adc.read', version: 1 }, { name: 'uvm.peripheral.handle', version: 1 }];
	d.freestanding.constants.push(['number', 0], ['utf8', 4, 65, 68, 67, 32]);
	d.freestanding.functions[1].code = [
		[OP.CONST, 1, 3], [OP.NATIVE_CALL, 2, 1, 65537], [OP.NATIVE_CALL, 3, 0, 65538],
		[OP.TEXT, 4, 3], [OP.CONST, 5, 4], [OP.ADD, 6, 5, 4], [OP.LOG, 6], [OP.LOG, 3],
		[OP.CONST, 7, 2], [OP.RETURN, 7],
	];
	const code = lowerTeensy(d);
	assert.match(code, /analogReadResolution\(12\)/);
	assert.equal(code.match(/analogRead\(14\)/g)?.length, 1);
	assert.equal(code.match(/Serial\.print\(sample\d+\)/g)?.length, 2);
	assert.doesNotMatch(code, /String\(|malloc|uvm\./);
	d.freestanding.functions[1].code[2][3] = 65537;
	assert.throws(() => lowerTeensy(d), /without handle/);
});

function record(address, kind, bytes) {
	const body = [bytes.length, address >> 8, address & 255, kind, ...bytes];
	return ':' + Buffer.from([...body, -body.reduce((a, b) => a + b, 0) & 255]).toString('hex');
}

test('HEX verification checks the PJRC flash range, IVT, record checksums and EOF', () => {
	const lines = [record(0, 4, [96, 0]), record(0, 0, [70, 67, 70, 66]),
		record(4096, 0, [209, 0, 32, 67]), record(0, 1, [])];
	assert.equal(checkTeensyHex(lines.join('\r\n')).usedBytes, 4100);
	assert.throws(() => checkTeensyHex(lines.join('\n').replace('46434642', '46434641')), /checksum/);
	assert.throws(() => checkTeensyHex(lines.slice(0, 3).join('\n')), /boot image/);
	assert.throws(() => checkTeensyHex([record(0, 4, [96, 128]), ...lines.slice(1)].join('\n')), /outside/);
	assert.throws(() => checkTeensyHex([...lines, lines[1]].join('\n')), /invalid/);
});
