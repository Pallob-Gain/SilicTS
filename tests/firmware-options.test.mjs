// SilicTS firmware build options. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseFirmware } from '../tools/firmware.mjs';
import { firmwareBoard, firmwareConsole } from '../tools/firmware-boards.mjs';
import { resolveFirmwareOptions, validateFirmwareOptions } from '../tools/firmware-options.mjs';
import { firmwareBoardSdkconfig, mergeFirmwareSdkconfig, validateFirmwareBuildConfig } from '../tools/firmware-config.mjs';

const targets = ['uvm-esp32s3-reference', 'hosyond-esp32s3-2.8cap'];
const levels = ['none', 'error', 'warn', 'info', 'debug', 'verbose'];
const frequencies = [80, 160, 240];

test('firmware CLI parses defaults and every supported build-option value', () => {
	const defaults = parseFirmware(['out/app.uvm']);
	assert.equal(defaults.coreDebugLevel, 'info');
	assert.equal(defaults.cpuFrequency, 'highest');
	assert.equal(defaults.usbDfuOnBoot, false);
	assert.equal(defaults.opt, '2');
	for (const opt of ['0', '1', '2', '3', 's', 'z']) {
		assert.equal(parseFirmware(['out/app.uvm', '--opt', opt]).opt, opt);
	}
	for (const target of targets) for (const level of levels) for (const frequency of ['highest', '80', '160', '240']) for (const dfu of ['enable', 'disable']) {
		const parsed = parseFirmware(['out/app.uvm', '--target', target, '--core-debug-level', level, '--cpu-frequency', frequency, '--usb-dfu-on-boot', dfu]);
		assert.equal(parsed.coreDebugLevel, level);
		assert.equal(parsed.cpuFrequency, frequency, 'CLI retains raw highest/numeric strings until board resolution');
		assert.equal(parsed.usbDfuOnBoot, dfu === 'enable');
	}
	assert.doesNotThrow(() => parseFirmware(['out/app.uvm', '--usb-dfu-on-boot', 'enable', '--console', 'none']));
	assert.doesNotThrow(() => parseFirmware(['out/app.uvm', '--console', 'usb', '--usb-dfu-on-boot', 'disable']));
	assert.throws(() => parseFirmware(['out/app.uvm', '--console', 'usb', '--usb-dfu-on-boot', 'enable']), /DFU.*console usb/);
});

test('firmware CLI rejects invalid, missing and duplicate build options', () => {
	for (const [flag, valid, invalid] of [
		['--opt', '2', ['4', 'fast', 'O2', '']],
		['--core-debug-level', 'debug', ['DEBUG', 'warning', '4', '']],
		['--cpu-frequency', 'highest', ['120', '240.0', '0240', '240MHz', 'fastest', '']],
		['--usb-dfu-on-boot', 'enable', ['true', 'false', 'enabled', '1', '']],
	]) {
		for (const value of invalid) assert.throws(() => parseFirmware(['out/app.uvm', flag, value]), new RegExp(flag.slice(2)));
		assert.throws(() => parseFirmware(['out/app.uvm', flag]), /Missing value/);
		assert.throws(() => parseFirmware(['out/app.uvm', flag, '--setup']), /Missing value/);
		assert.throws(() => parseFirmware(['out/app.uvm', flag, valid, flag, valid]), /Repeated/);
	}
});

test('firmware options default to info, highest supported CPU clock and disabled DFU', () => {
	for (const target of targets) {
		const board = firmwareBoard(target);
		assert.deepEqual(resolveFirmwareOptions({}, board), { coreDebugLevel: 'info', cpuFrequencyMHz: 240, usbDfuOnBoot: false });
		for (const coreDebugLevel of levels) for (const cpuFrequency of ['highest', '80', '160', '240']) {
			const settings = resolveFirmwareOptions({ coreDebugLevel, cpuFrequency }, board);
			assert.equal(settings.coreDebugLevel, coreDebugLevel);
			assert.equal(settings.cpuFrequencyMHz, cpuFrequency === 'highest' ? 240 : Number(cpuFrequency));
			assert.equal(settings.usbDfuOnBoot, false);
		}
	}
});

test('firmware option resolution rejects unsupported settings and conflicting USB ownership', () => {
	const board = firmwareBoard(targets[0]);
	for (const coreDebugLevel of ['', 'DEBUG', 'warning', 4, true]) assert.throws(() => resolveFirmwareOptions({ coreDebugLevel }, board), /core-debug-level/);
	for (const cpuFrequency of ['', 'fastest', '120', '040', '240MHz', '240.0', '0', 120, NaN, Infinity]) assert.throws(() => resolveFirmwareOptions({ cpuFrequency }, board), /cpu-frequency/);
	for (const usbDfuOnBoot of ['enable', 'disable', 0, 1]) assert.throws(() => resolveFirmwareOptions({ usbDfuOnBoot }, board), /usb-dfu-on-boot/);
	for (const console of ['uart', 'none']) assert.equal(resolveFirmwareOptions({ usbDfuOnBoot: true, console }, board).usbDfuOnBoot, true);
	assert.throws(() => resolveFirmwareOptions({ usbDfuOnBoot: true, console: 'usb' }, board), /DFU.*console usb/);
	assert.equal(resolveFirmwareOptions({ usbDfuOnBoot: false, console: 'usb' }, board).usbDfuOnBoot, false);
});

test('firmware manifests accept only the exact resolved option shape', () => {
	for (const target of targets) {
		const board = firmwareBoard(target), console = firmwareConsole('uart', board);
		const settings = { coreDebugLevel: 'debug', cpuFrequencyMHz: 240, usbDfuOnBoot: false };
		assert.deepEqual(validateFirmwareOptions(settings, board, console), settings);
		for (const invalid of [null, {}, { ...settings, extra: true }, { ...settings, coreDebugLevel: undefined },
			{ ...settings, cpuFrequencyMHz: '240' }, { ...settings, cpuFrequencyMHz: 120 }, { ...settings, usbDfuOnBoot: 'disable' }]) {
			assert.throws(() => validateFirmwareOptions(invalid, board, console), /build-options|cpu-frequency/);
		}
		assert.throws(() => validateFirmwareOptions({ ...settings, usbDfuOnBoot: true }, board, firmwareConsole('usb', board)), /DFU.*console usb/);
	}
});

function resolvedConfig(board, options) {
	return {
		ESP_CONSOLE_UART_CUSTOM: true, ESP_CONSOLE_SECONDARY_NONE: true,
		ESP_CONSOLE_UART_NUM: 0, ESP_CONSOLE_UART_TX_GPIO: 43, ESP_CONSOLE_UART_RX_GPIO: 44, ESP_CONSOLE_UART_BAUDRATE: 115200,
		ESPTOOLPY_FLASHSIZE: board.firmware.flashSizeMiB + 'MB',
		LOG_DEFAULT_LEVEL: levels.indexOf(options.coreDebugLevel), LOG_MAXIMUM_LEVEL: levels.indexOf(options.coreDebugLevel),
		LOG_MAXIMUM_EQUALS_DEFAULT: true,
		...Object.fromEntries(levels.map(level => ['LOG_DEFAULT_LEVEL_' + level.toUpperCase(), level === options.coreDebugLevel])),
		ESP_DEFAULT_CPU_FREQ_MHZ: options.cpuFrequencyMHz,
		...Object.fromEntries(frequencies.map(frequency => ['ESP_DEFAULT_CPU_FREQ_MHZ_' + frequency, frequency === options.cpuFrequencyMHz])),
		SILICTS_USB_DFU_ON_BOOT: options.usbDfuOnBoot,
	};
}

test('firmware Kconfig choices replace old debug and CPU values without duplicates', async () => {
	const base = await readFile(new URL('../platforms/esp32s3/sdkconfig.defaults', import.meta.url), 'utf8');
	for (const target of targets) for (const coreDebugLevel of levels) for (const cpuFrequency of frequencies) {
		const board = firmwareBoard(target), console = firmwareConsole('uart', board);
		const options = resolveFirmwareOptions({ coreDebugLevel, cpuFrequency }, board);
		const previous = firmwareBoardSdkconfig(board, console, resolveFirmwareOptions({ coreDebugLevel: 'info', cpuFrequency: 160 }, board));
		const merged = mergeFirmwareSdkconfig(mergeFirmwareSdkconfig(base, previous), firmwareBoardSdkconfig(board, console, options));
		const rows = [...merged.matchAll(/^(CONFIG_[A-Z0-9_]+)=(.*)$/gm)].map(([, key, value]) => [key, value]);
		const settings = new Map(rows);
		assert.equal(settings.size, rows.length);
		assert.deepEqual(levels.filter(level => settings.get('CONFIG_LOG_DEFAULT_LEVEL_' + level.toUpperCase()) === 'y'), [coreDebugLevel]);
		assert.equal(settings.get('CONFIG_LOG_MAXIMUM_EQUALS_DEFAULT'), 'y');
		assert.deepEqual(frequencies.filter(frequency => settings.get('CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_' + frequency) === 'y'), [cpuFrequency]);
		assert.doesNotThrow(() => validateFirmwareBuildConfig(resolvedConfig(board, options), board, console, options));
	}
});

test('DFU configuration follows its resolved manifest selection and stale values fail', () => {
	for (const target of targets) for (const usbDfuOnBoot of [false, true]) {
		const board = firmwareBoard(target), console = firmwareConsole('uart', board), options = resolveFirmwareOptions({ usbDfuOnBoot }, board);
		const generated = firmwareBoardSdkconfig(board, console, options);
		assert.match(generated, new RegExp('^CONFIG_SILICTS_USB_DFU_ON_BOOT=' + (usbDfuOnBoot ? 'y' : 'n') + '$', 'm'));
		const config = resolvedConfig(board, options);
		assert.doesNotThrow(() => validateFirmwareBuildConfig(config, board, console, options));
		for (const stale of [!usbDfuOnBoot, undefined, String(usbDfuOnBoot)]) {
			assert.throws(() => validateFirmwareBuildConfig({ ...config, SILICTS_USB_DFU_ON_BOOT: stale }, board, console, options), /USB DFU setting/);
		}
	}
});

test('Arduino resolved logging follows the selected level and keeps ESP-IDF console routing', () => {
	const board = firmwareBoard(targets[0]), console = firmwareConsole('uart', board);
	for (const coreDebugLevel of levels) {
		const options = resolveFirmwareOptions({ coreDebugLevel }, board);
		const config = { ...resolvedConfig(board, options), ARDUHAL_LOG_DEFAULT_LEVEL: levels.indexOf(coreDebugLevel), ARDUHAL_ESP_LOG: false };
		assert.doesNotThrow(() => validateFirmwareBuildConfig(config, board, console, options));
		assert.throws(() => validateFirmwareBuildConfig({ ...config, ARDUHAL_LOG_DEFAULT_LEVEL: (config.ARDUHAL_LOG_DEFAULT_LEVEL + 1) % 6 }, board, console, options), /Arduino core debug/);
		assert.throws(() => validateFirmwareBuildConfig({ ...config, ARDUHAL_ESP_LOG: true }, board, console, options), /Arduino core debug/);
	}
});

test('resolved firmware config rejects stale debug and CPU settings while legacy manifests remain supported', () => {
	const board = firmwareBoard(targets[0]), console = firmwareConsole('uart', board), options = resolveFirmwareOptions({}, board);
	const config = resolvedConfig(board, options);
	for (const changes of [
		{ LOG_DEFAULT_LEVEL: 4 }, { LOG_MAXIMUM_LEVEL: 5 }, { LOG_MAXIMUM_EQUALS_DEFAULT: false },
		{ LOG_DEFAULT_LEVEL_DEBUG: true }, { LOG_DEFAULT_LEVEL_INFO: false },
	]) assert.throws(() => validateFirmwareBuildConfig({ ...config, ...changes }, board, console, options), /core debug level/);
	for (const changes of [{ ESP_DEFAULT_CPU_FREQ_MHZ: 160 }, { ESP_DEFAULT_CPU_FREQ_MHZ_160: true }, { ESP_DEFAULT_CPU_FREQ_MHZ_240: false }]) {
		assert.throws(() => validateFirmwareBuildConfig({ ...config, ...changes }, board, console, options), /CPU frequency/);
	}
	const legacy = { ...config };
	for (const key of Object.keys(legacy)) if (key.startsWith('LOG_') || key.startsWith('ESP_DEFAULT_CPU_FREQ_')) delete legacy[key];
	assert.doesNotThrow(() => validateFirmwareBuildConfig(legacy, board, console));
});
