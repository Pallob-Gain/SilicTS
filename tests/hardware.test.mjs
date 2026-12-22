// uVM hardware catalog contract tests. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTarget, validateHardwareConfig } from '../hardware/catalog.mjs';
import { resolveGuiDefaults } from '../hardware/gui-defaults.mjs';

const target = 'uvm-esp32s3-reference';
const spi = { kind: 'spi', port: 2, pins: { sck: 12, mosi: 11 } };
const display = { driver: 'st7789', width: 320, height: 240 };

test('custom reference aliases and omitted connection resolve into explicit wiring', () => {
	assert.equal(resolveTarget(target).pins.STATUS_LED, 7);
	const result = validateHardwareConfig({ target, display });
	assert.equal(result.target, target);
	assert.deepEqual(result.buses, [{ ...spi, pins: { ...spi.pins, miso: null }, frequencyHz: 0 }]);
	assert.deepEqual(result.display.connection, { kind: 'spi', bus: 0, cs: 10, dc: 9, reset: 8, frequencyHz: 20000000, mode: 0 });
	assert.deepEqual(validateHardwareConfig({ target, buses: [spi], display }).buses, result.buses);
	assert.throws(() => validateHardwareConfig({ target, buses: [{ ...spi, pins: { sck: 13, mosi: 11 } }], display }), /Default display wiring conflicts/);
});

test('hardware descriptions reject unavailable and reserved GPIOs and conflicting claims', () => {
	for (const pin of [22, 26, 35, 0, 19, 45, 64]) {
		assert.throws(() => validateHardwareConfig({ target, gpios: [{ pin, direction: 'output' }] }), /not exposed|reserved|integer/);
	}
	assert.throws(() => validateHardwareConfig({ target, buses: [spi], gpios: [{ pin: 12, direction: 'output' }] }), /conflicts/);
	assert.throws(() => validateHardwareConfig({ target, buses: [spi, spi] }), /already open/);
	assert.throws(() => validateHardwareConfig({ target, buses: [{ ...spi, port: 0 }] }), /Unavailable/);
	assert.throws(() => resolveTarget('unknown-board'), /Unknown target/);
});

test('driver transports, dimensions and addresses are validated independently of TypeScript', () => {
	const bus = { kind: 'i2c', port: 0, pins: { sda: 4, scl: 5 } };
	const oled = { driver: 'ssd1306', width: 128, height: 64, connection: { bus: 0, address: 0x3c } };
	const result = validateHardwareConfig({ target, buses: [bus], display: oled });
	assert.equal(result.buses[0].frequencyHz, 400000);
	assert.equal(result.display.connection.kind, 'i2c');
	assert.throws(() => validateHardwareConfig({ target, buses: [bus], display: { ...display, connection: { bus: 0, dc: 9 } } }), /does not support/);
	assert.throws(() => validateHardwareConfig({ target, buses: [bus], display: { ...oled, connection: { bus: 0, address: 0x78 } } }), /I2C address/);
	assert.throws(() => validateHardwareConfig({ target, display: { ...display, width: 480 } }), /ST7789/);
	assert.throws(() => validateHardwareConfig({ target, display: { driver: 'virtual', width: 320, height: 240 } }), /requires an explicit connection|Virtual displays/);
	assert.equal(validateHardwareConfig({ display: { driver: 'virtual', width: 800, height: 480 } }).display.connection, null);
});

test('GPIO input defaults and output resource limits are deterministic', () => {
	const result = validateHardwareConfig({ target, gpios: [{ pin: 6, direction: 'input', pull: 'up' }, { pin: 7, direction: 'output' }] });
	assert.deepEqual(result.gpios.map(gpio => gpio.initial), [true, false]);
	assert.throws(() => validateHardwareConfig({ gpios: [{ pin: 1, direction: 'input', pull: 'up', initial: false }] }), /initial/);
	assert.throws(() => validateHardwareConfig({ gpios: [{ pin: 1, direction: 'output', pull: 'down' }] }), /pull/);
	assert.throws(() => validateHardwareConfig({ gpios: Array(65).fill({ pin: 1, direction: 'output' }) }), /resource limit/);
});

test('Hosyond board retains supplied pins and claims its onboard LCD/touch auxiliaries', () => {
	const target = 'hosyond-esp32s3-2.8cap';
	const board = resolveTarget(target);
	assert.equal(board.firmware.flashSizeMiB, 16);
	assert.equal(board.pins.DISPLAY_DC, 46);
	assert.equal(board.pins.DISPLAY_RESET, undefined, 'Shared CHIP_PU must not be exposed as a GPIO reset');
	const display = { driver: 'ili9341', width: 240, height: 320, rotation: 0 };
	const hardware = validateHardwareConfig({ target, display });
	assert.deepEqual(hardware.buses[0], { kind: 'spi', port: 2, pins: { sck: 12, mosi: 11, miso: 13 }, frequencyHz: 0 });
	assert.deepEqual(hardware.display.connection, { kind: 'spi', bus: 0, cs: 10, dc: 46, reset: null, frequencyHz: 40000000, mode: 0 });
	assert.equal(validateHardwareConfig({ target, display: { ...display, width: 320, height: 240, rotation: 90 } }).display.width, 320);
	for (const pin of [45, 16, 15, 18, 17]) {
		assert.throws(() => validateHardwareConfig({ target, display, touch: {}, gpios: [{ pin, direction: 'output' }] }), /conflicts/);
	}
	assert.throws(() => validateHardwareConfig({ target, display, touch: {}, buses: [{ kind: 'i2c', port: 0, pins: { sda: 2, scl: 14 } }] }), /Default touch wiring conflicts/);
	for (const touch of [undefined, null])
		assert.equal(validateHardwareConfig({ target, display, touch, gpios: [{ pin: 16, direction: 'output' }] }).gpios[0].pin, 16, 'Only a requested touch controller claims its pins');
	assert.throws(() => validateHardwareConfig({ target, display: { ...display, width: 241 } }), /ILI9341/);
	for (const pin of [0, 19, 20, 35]) {
		assert.throws(() => validateHardwareConfig({ target, gpios: [{ pin, direction: 'output' }] }), /not exposed|reserved/);
	}
	assert.equal(validateHardwareConfig({ target, gpios: [{ pin: 4, direction: 'output' }] }).gpios[0].pin, 4, 'Audio pins stay available when no audio binding is linked');
	assert.equal(validateHardwareConfig({ target, gpios: [{ pin: 3, direction: 'output' }] }).gpios[0].pin, 3);
	assert.equal(validateHardwareConfig({ target, gpios: [{ pin: 45, direction: 'output' }] }).gpios[0].pin, 45, 'Headless apps may manage the backlight explicitly');
});

test('default display wiring keeps the board clock up to the panel driver limit', () => {
	const connection = { kind: 'spi', cs: 3, dc: 4, reset: null, frequencyHz: 40000000, mode: 0 };
	const board = driver => ({ id: 'clock-board', chip: 'esp32s3',
		defaultDisplay: { driver, bus: { kind: 'spi', port: 2, pins: { sck: 1, mosi: 2, miso: null } }, connection } });
	const lookup = (kind, id) => ({ id, maxFrequencyHz: id === 'slow' ? 20000000 : 40000000 });
	assert.equal(resolveGuiDefaults(board('fast'), [], { driver: 'fast' }, null, lookup).display.connection.frequencyHz, 40000000);
	assert.equal(resolveGuiDefaults(board('slow'), [], { driver: 'slow' }, null, lookup).display.connection.frequencyHz, 20000000);
	// The board profile itself is not changed.
	assert.equal(connection.frequencyHz, 40000000);
});
