// SilicTS firmware console and board contracts. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseFirmware } from '../tools/firmware.mjs';
import { firmwareBoard, firmwareConsole, firmwareBoardHeader } from '../tools/firmware-boards.mjs';
import { firmwareBoardSdkconfig, mergeFirmwareSdkconfig, validateFirmwareBuildConfig } from '../tools/firmware-config.mjs';
import { validateFirmwareHardware } from '../tools/firmware-validation.mjs';

const targets = ['uvm-esp32s3-reference', 'hosyond-esp32s3-2.8cap'];
const modes = ['uart', 'usb', 'none'];
const application = target => ({ target, chip: 'esp32s3', revision: '1', buses: [], gpios: [], uarts: [], peripherals: [], display: null });

test('firmware parsing defaults to UART and leaves board selection to the package', () => {
	const defaults = parseFirmware(['out/app.uvm']);
	assert.equal(defaults.input, resolve('out/app.uvm'));
	assert.equal(defaults.console, 'uart');
	assert.equal(defaults.mode, 'aot');
	assert.equal(defaults.target, undefined, 'omitting --target must not force the reference board');
	for (const target of targets) for (const console of modes) {
		const options = parseFirmware(['out/app.uvm', '--console', console, '--target', target, '--mode', 'vm', '--setup']);
		assert.equal(options.console, console);
		assert.equal(options.target, target);
		assert.equal(options.mode, 'vm');
		assert.equal(options.setup, true);
	}
});

test('firmware parsing rejects missing, invalid and repeated console selections', () => {
	for (const args of [
		['--console'], ['--console', '--mode', 'vm'], ['--console', ''],
		['--console', 'USB'], ['--console', 'serial'], ['--console', 'uart0'],
		['--console', 'uart', '--console', 'uart'], ['--console', 'usb', '--console', 'none'],
		['--console=usb'], ['--target', 'desktop'], ['--target', 'missing-board'],
		['--target', targets[0], '--target', targets[1]],
	]) assert.throws(() => parseFirmware(['out/app.uvm', ...args]), /console|Repeated|firmware target/, args.join(' '));
});

test('board console defaults expose UART0 while generated headers retain board wiring', () => {
	for (const target of targets) {
		const board = firmwareBoard(target);
		assert.deepEqual(firmwareConsole('uart', board), { transport: 'uart', port: 0, tx: 43, rx: 44, baudRate: 115200 });
		assert.deepEqual(firmwareConsole('usb', board), { transport: 'usb' });
		assert.deepEqual(firmwareConsole('none', board), { transport: 'none' });
		assert.throws(() => firmwareConsole('other', board), /--console/);
		const header = firmwareBoardHeader(board);
		assert.ok(header.includes('#define UVM_BOARD_ID ' + JSON.stringify(target)));
		const mask = BigInt(header.match(/UVM_BOARD_GPIO_MASK (0x[0-9a-f]+)ULL/)[1]);
		assert.equal((mask >> 43n) & 1n, 1n);
		assert.equal((mask >> 44n) & 1n, 1n);
		assert.equal((mask >> 19n) & 1n, 0n, 'native USB wiring remains reserved in the board profile');
		assert.equal((mask >> 20n) & 1n, 0n);
	}
	assert.match(firmwareBoardHeader(firmwareBoard(targets[0])), /UVM_BOARD_BACKLIGHT_PIN \(-1\)/);
	assert.match(firmwareBoardHeader(firmwareBoard(targets[1])), /UVM_BOARD_BACKLIGHT_PIN \(45\)/);
	assert.match(firmwareBoardHeader(firmwareBoard(targets[1])), /UVM_BOARD_TOUCH_ADDRESS \(56\)/);
});

test('generated firmware config selects exactly one console and the board flash size', async () => {
	const base = await readFile(new URL('../platforms/esp32s3/sdkconfig.defaults', import.meta.url), 'utf8');
	const primary = ['UART_DEFAULT', 'UART_CUSTOM', 'USB_CDC', 'USB_SERIAL_JTAG', 'NONE'].map(name => 'CONFIG_ESP_CONSOLE_' + name);
	const selected = { uart: 'CONFIG_ESP_CONSOLE_UART_CUSTOM', usb: 'CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG', none: 'CONFIG_ESP_CONSOLE_NONE' };
	for (const target of targets) for (const mode of modes) {
		const board = firmwareBoard(target), console = firmwareConsole(mode, board);
		const merged = mergeFirmwareSdkconfig(base, firmwareBoardSdkconfig(board, console));
		const rows = [...merged.matchAll(/^(CONFIG_[A-Z0-9_]+)=(.*)$/gm)].map(([, key, value]) => [key, value]);
		const settings = new Map(rows);
		assert.equal(settings.size, rows.length, 'each setting must have a single effective assignment');
		assert.deepEqual(primary.filter(key => settings.get(key) === 'y'), [selected[mode]]);
		assert.equal(settings.get('CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG'), 'n');
		assert.equal(settings.get('CONFIG_ESP_CONSOLE_SECONDARY_NONE'), 'y');
		assert.equal(settings.get('CONFIG_ESPTOOLPY_FLASHSIZE_8MB'), target === targets[0] ? 'y' : 'n');
		assert.equal(settings.get('CONFIG_ESPTOOLPY_FLASHSIZE_16MB'), target === targets[1] ? 'y' : 'n');
		assert.equal(settings.get('CONFIG_SPIRAM_MODE_OCT'), 'y');
		if (mode === 'uart') {
			assert.equal(settings.get('CONFIG_ESP_CONSOLE_UART_CUSTOM_NUM_0'), 'y');
			assert.equal(settings.get('CONFIG_ESP_CONSOLE_UART_CUSTOM_NUM_1'), 'n');
			assert.equal(settings.get('CONFIG_ESP_CONSOLE_UART_TX_GPIO'), '43');
			assert.equal(settings.get('CONFIG_ESP_CONSOLE_UART_RX_GPIO'), '44');
			assert.equal(settings.get('CONFIG_ESP_CONSOLE_UART_BAUDRATE'), '115200');
		}
	}
});

test('resolved Kconfig must match the console manifest and physical board', () => {
	for (const target of targets) for (const mode of modes) {
		const board = firmwareBoard(target), console = firmwareConsole(mode, board);
		const config = {
			ESP_CONSOLE_UART_DEFAULT: false, ESP_CONSOLE_UART_CUSTOM: mode === 'uart',
			ESP_CONSOLE_USB_CDC: false, ESP_CONSOLE_USB_SERIAL_JTAG: mode === 'usb',
			ESP_CONSOLE_NONE: mode === 'none', ESP_CONSOLE_SECONDARY_NONE: true,
			ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG: false,
			ESP_CONSOLE_UART_NUM: mode === 'uart' ? 0 : -1,
			ESP_CONSOLE_UART_TX_GPIO: 43, ESP_CONSOLE_UART_RX_GPIO: 44, ESP_CONSOLE_UART_BAUDRATE: 115200,
			ESPTOOLPY_FLASHSIZE: target === targets[0] ? '8MB' : '16MB',
		};
		assert.doesNotThrow(() => validateFirmwareBuildConfig(config, board, console));
		const selected = mode === 'uart' ? 'ESP_CONSOLE_UART_CUSTOM' : mode === 'usb' ? 'ESP_CONSOLE_USB_SERIAL_JTAG' : 'ESP_CONSOLE_NONE';
		const other = mode === 'usb' ? 'ESP_CONSOLE_UART_CUSTOM' : 'ESP_CONSOLE_USB_SERIAL_JTAG';
		for (const changes of [
			{ [selected]: false, [other]: true }, // Cached configuration from another console mode.
			{ [other]: true }, // Two enabled primary choices must never pass.
			{ [selected]: false },
			{ ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG: true },
			{ ESP_CONSOLE_SECONDARY_NONE: false },
		]) assert.throws(() => validateFirmwareBuildConfig({ ...config, ...changes }, board, console), /console configuration/);
		for (const flash of [target === targets[0] ? '16MB' : '8MB', '4MB', undefined]) {
			assert.throws(() => validateFirmwareBuildConfig({ ...config, ESPTOOLPY_FLASHSIZE: flash }, board, console), /flash size/);
		}
		if (mode === 'uart') for (const changes of [
			{ ESP_CONSOLE_UART_NUM: 1 }, { ESP_CONSOLE_UART_TX_GPIO: 44 },
			{ ESP_CONSOLE_UART_RX_GPIO: 43 }, { ESP_CONSOLE_UART_BAUDRATE: 9600 },
			{ ESP_CONSOLE_UART_NUM: undefined }, { ESP_CONSOLE_UART_BAUDRATE: '115200' },
		]) assert.throws(() => validateFirmwareBuildConfig({ ...config, ...changes }, board, console), /UART configuration/);
	}
});

test('UART console reserves its controller and pins across application hardware kinds', () => {
	const resources = [
		{ gpios: [{ pin: 43, direction: 'output', initial: false }] },
		{ gpios: [{ pin: 44, direction: 'input', pull: 'none' }] },
		{ uarts: [{ port: 0, pins: { tx: 1, rx: 2 } }] },
		{ uarts: [{ port: 1, pins: { tx: 43, rx: 44 } }] },
		{ buses: [{ kind: 'spi', port: 2, pins: { sck: 43, mosi: 44, miso: null }, frequencyHz: 0 }] },
		{ buses: [{ kind: 'i2c', port: 0, pins: { sda: 43, scl: 44 }, frequencyHz: 100000 }] },
		{ peripherals: [{ kind: 'ledc', pin: 43, channel: 0, frequencyHz: 1000, duty: 0 }] },
	];
	for (const target of targets) {
		assert.equal(validateFirmwareHardware({ application: application(target) }).target, target);
		for (const resource of resources) {
			const description = { application: { ...application(target), ...resource } };
			assert.throws(() => validateFirmwareHardware(description), /UART0 console/);
			for (const mode of ['usb', 'none']) assert.doesNotThrow(() => validateFirmwareHardware(description, {}, mode));
		}
	}
});

test('native pin and UART0 claims obey console selection on both boards', () => {
	for (const target of targets) for (const claims of [{ claimedPins: [43] }, { claimedPins: [44] }, { claimedControllers: [{ kind: 'uart', port: 0 }] }]) {
		const description = { application: application(target) };
		assert.throws(() => validateFirmwareHardware(description, claims), /conflicts/);
		for (const mode of ['usb', 'none']) assert.doesNotThrow(() => validateFirmwareHardware(description, claims, mode));
	}
});
