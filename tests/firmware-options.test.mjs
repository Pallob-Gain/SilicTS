// SilicTS firmware build options. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseFirmware, firmwareRustEnvironment } from '../tools/firmware.mjs';
import { firmwareBoard, firmwareConsole } from '../tools/firmware-boards.mjs';
import { resolveFirmwareOptions, validateFirmwareOptions } from '../tools/firmware-options.mjs';
import { firmwareHeapCmake, validateFirmwareHeapCommands, firmwareBoardSdkconfig, mergeFirmwareSdkconfig, validateFirmwareBuildConfig } from '../tools/firmware-config.mjs';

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

test('firmware CLI accepts legacy lowering only for native AOT generation', () => {
	assert.equal(parseFirmware(['app.uvm']).legacyLowering, undefined);
	assert.equal(parseFirmware(['app.uvm', '--legacy-lowering']).legacyLowering, true);
	assert.equal(parseFirmware(['--legacy-lowering', '--mode', 'aot', 'app.uvm']).legacyLowering, true);
	assert.throws(() => parseFirmware(['app.uvm', '--legacy-lowering', '--mode', 'vm']), /requires --mode aot/);
	assert.throws(() => parseFirmware(['app.uvm', '--legacy-lowering', '--legacy-lowering']), /Repeated/);
	assert.throws(() => parseFirmware(['app.uvm', '--legacy-lowering', 'false']), /Unexpected/);
});

test('firmware CLI rejects invalid, missing and duplicate build options', () => {
	for (const [flag, valid, invalid] of [
		['--performance-profile', 'speed', ['fast', 'SPEED', '0', '']],
		['--icache', '32k', ['16', '32KB', '64k', 'auto', '']],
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
		assert.deepEqual(resolveFirmwareOptions({}, board), {
			coreDebugLevel: 'info', cpuFrequencyMHz: 240, usbDfuOnBoot: false,
			performance: { profile: 'baseline', instructionCacheKiB: 16, dataCacheKiB: 32, heapOptLevel: 's', rustOptLevel: 's' },
		});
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
		const settings = resolveFirmwareOptions({ coreDebugLevel: 'debug' }, board);
		assert.deepEqual(validateFirmwareOptions(settings, board, console), settings);
		for (const invalid of [null, {}, { ...settings, extra: true }, { ...settings, coreDebugLevel: undefined },
			{ ...settings, cpuFrequencyMHz: '240' }, { ...settings, cpuFrequencyMHz: 120 }, { ...settings, usbDfuOnBoot: 'disable' }, { ...settings, performance: undefined }]) {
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
		ESP32S3_INSTRUCTION_CACHE_SIZE: options.performance.instructionCacheKiB * 1024,
		ESP32S3_INSTRUCTION_CACHE_16KB: options.performance.instructionCacheKiB === 16,
		ESP32S3_INSTRUCTION_CACHE_32KB: options.performance.instructionCacheKiB === 32,
		ESP32S3_DATA_CACHE_SIZE: 32768, ESP32S3_DATA_CACHE_32KB: true,
		COMPILER_OPTIMIZATION_SIZE: true, SPIRAM_XIP_FROM_PSRAM: false,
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

test('resolved firmware config rejects stale debug and CPU settings and requires every build option', () => {
	const board = firmwareBoard(targets[0]), console = firmwareConsole('uart', board), options = resolveFirmwareOptions({}, board);
	const config = resolvedConfig(board, options);
	for (const changes of [
		{ LOG_DEFAULT_LEVEL: 4 }, { LOG_MAXIMUM_LEVEL: 5 }, { LOG_MAXIMUM_EQUALS_DEFAULT: false },
		{ LOG_DEFAULT_LEVEL_DEBUG: true }, { LOG_DEFAULT_LEVEL_INFO: false },
	]) assert.throws(() => validateFirmwareBuildConfig({ ...config, ...changes }, board, console, options), /core debug level/);
	for (const changes of [{ ESP_DEFAULT_CPU_FREQ_MHZ: 160 }, { ESP_DEFAULT_CPU_FREQ_MHZ_160: true }, { ESP_DEFAULT_CPU_FREQ_MHZ_240: false }]) {
		assert.throws(() => validateFirmwareBuildConfig({ ...config, ...changes }, board, console, options), /CPU frequency/);
	}
	const { performance, ...incomplete } = options;
	assert.throws(() => validateFirmwareOptions(incomplete, board, console), /build-options/);
	assert.throws(() => validateFirmwareOptions(undefined, board, console), /build-options/);
});

test('firmware profiles isolate Rust caches and keep cache overrides separate from profiling and AOT', () => {
	const board = firmwareBoard(targets[0]);
	const initial = { CARGO_TARGET_DIR: 'local-target', CARGO_PROFILE_RELEASE_OPT_LEVEL: '3' };
	for (const [profile, cache, kib, level] of [
		['baseline', undefined, 16, 's'], ['baseline', '32k', 32, 's'],
		['speed', undefined, 32, '2'], ['speed', '16k', 16, '2'],
	]) {
		const parsed = parseFirmware(['app.uvm', '--performance-profile', profile, '--opt', 'z', ...(cache ? ['--icache', cache] : [])]);
		assert.equal(parsed.profile, undefined);
		assert.equal(parsed.opt, 'z');
		const settings = resolveFirmwareOptions(parsed, board);
		const perf = settings.performance;
		assert.deepEqual(perf, { profile, instructionCacheKiB: kib, dataCacheKiB: 32, heapOptLevel: level, rustOptLevel: level });
		const port = firmwareConsole('usb', board);
		assert.deepEqual(validateFirmwareOptions(settings, board, port), settings);
		const config = firmwareBoardSdkconfig(board, port, settings);
		assert.ok(config.includes('CONFIG_ESP32S3_INSTRUCTION_CACHE_' + kib + 'KB=y'));
		assert.ok(config.includes('CONFIG_ESP32S3_INSTRUCTION_CACHE_' + (48 - kib) + 'KB=n'));
		const env = firmwareRustEnvironment(initial, { performance: perf });
		assert.equal(env.CARGO_PROFILE_RELEASE_OPT_LEVEL, level);
		assert.equal(env.CARGO_TARGET_DIR.replaceAll('\\', '/'), level === '2' ? 'local-target/opt2' : 'local-target');
		assert.match(env.RUSTFLAGS, /-Ctarget-feature=-s32c1i/);
		assert.equal(firmwareHeapCmake(perf).includes('PRIVATE -O2'), level === '2');
	}
	assert.deepEqual(initial, { CARGO_TARGET_DIR: 'local-target', CARGO_PROFILE_RELEASE_OPT_LEVEL: '3' });
});

test('manifest validation rejects inconsistent performance profiles and stale cache selections', () => {
	const board = firmwareBoard(targets[0]), port = firmwareConsole('uart', board);
	const settings = resolveFirmwareOptions({ performanceProfile: 'speed' }, board);
	for (const change of [{ profile: 'other' }, { rustOptLevel: 's' }, { heapOptLevel: 's' }, { instructionCacheKiB: 64 },
		{ instructionCacheKiB: '32' }, { dataCacheKiB: 64 }, { extra: 0 }]) {
		const performance = { ...settings.performance, ...change };
		assert.throws(() => validateFirmwareOptions({ ...settings, performance }, board, port), /performance|icache/);
	}
	const config = resolvedConfig(board, settings);
	assert.doesNotThrow(() => validateFirmwareBuildConfig(config, board, port, settings));
	for (const change of [{ ESP32S3_INSTRUCTION_CACHE_SIZE: 16384 }, { ESP32S3_INSTRUCTION_CACHE_16KB: true },
		{ ESP32S3_INSTRUCTION_CACHE_32KB: false }, { ESP32S3_DATA_CACHE_SIZE: 65536 }, { SPIRAM_XIP_FROM_PSRAM: true },
		{ COMPILER_OPTIMIZATION_SIZE: false }]) {
		assert.throws(() => validateFirmwareBuildConfig({ ...config, ...change }, board, port, settings), /cache|optimization/);
	}
});

test('verification checks the effective optimization of every ESP-IDF heap source, including nested files', () => {
	const board = firmwareBoard(targets[0]);
	const baseline = resolveFirmwareOptions({}, board).performance;
	const speed = resolveFirmwareOptions({ performanceProfile: 'speed' }, board).performance;
	const other = { file: '/idf/components/driver/driver.c', command: 'gcc -Os -c driver.c' };
	const one = { file: '/idf/components/heap/heap_caps.c', command: 'gcc -Os -O2 -c heap_caps.c' };
	const two = { file: 'D:\\idf\\components\\heap\\tlsf\\tlsf.c', command: 'gcc -Os -O2 -c tlsf.c' };
	assert.doesNotThrow(() => validateFirmwareHeapCommands([other, one, two], speed));
	assert.throws(() => validateFirmwareHeapCommands([one, two], baseline), /heap optimization/);
	assert.throws(() => validateFirmwareHeapCommands([other], speed), /heap optimization/);
	assert.throws(() => validateFirmwareHeapCommands([one, { ...two, command: 'gcc -O2 -Os -c tlsf.c' }], speed), /heap optimization/);
	assert.doesNotThrow(() => validateFirmwareHeapCommands([{ ...two, command: 'gcc -Os -c tlsf.c' }], baseline));
});
