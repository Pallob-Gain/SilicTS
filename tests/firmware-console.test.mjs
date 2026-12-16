// SilicTS firmware console and board contracts. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseFirmware } from '../tools/firmware.mjs';
import { firmwareBoard, firmwareConsole, firmwareBoardHeader } from '../tools/firmware-boards.mjs';
import { firmwareBoardSdkconfig, mergeFirmwareSdkconfig, validateFirmwareBuildConfig } from '../tools/firmware-config.mjs';
import { validateFirmwareHardware } from '../tools/firmware-validation.mjs';
import { validateTestControlSymbols } from '../tools/verify-firmware.mjs';
import { firmwareConsoleFeatures } from '../tools/firmware-features.mjs';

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

test('firmware --test-mode is opt-in, needs a console and cannot repeat', () => {
	assert.equal(parseFirmware(['out/app.uvm']).testMode, false);
	assert.equal(parseFirmware(['out/app.uvm', '--test-mode']).testMode, true);
	assert.equal(parseFirmware(['out/app.uvm', '--test-mode', '--console', 'usb']).testMode, true);
	assert.throws(() => parseFirmware(['out/app.uvm', '--test-mode', '--console', 'none']), /--test-mode needs a console/);
	assert.throws(() => parseFirmware(['out/app.uvm', '--test-mode', '--test-mode']), /Repeated --test-mode/);
});

test('normal firmware delivers hardware input typed and keeps console injection in test mode', async () => {
	const host = await readFile(new URL('../platforms/esp32s3/src/lib.rs', import.meta.url), 'utf8');
	const manifest = await readFile(new URL('../platforms/esp32s3/Cargo.toml', import.meta.url), 'utf8');
	assert.match(manifest, /^test-mode = \["console-input"\]\r?$/m);
	assert.doesNotMatch(manifest, /serde_json/, 'the firmware host encodes no JSON');
	// Touch, native controls and UART bytes never format text commands.
	assert.doesNotMatch(host, /event\.command\(\)/);
	assert.doesNotMatch(host, /format!\("serial /);
	assert.match(host, /HostInput::Serial \{/);
	assert.equal(host.match(/deliver\(&mut runtime, &device, &mut renderer, control_input\(event\)\)/g)?.length, 2);
	// Lifecycle commands are typed calls. The text command parser, snapshots
	// and touch injection compile only into test builds.
	assert.match(host, /runtime\.host_reset\(\);/);
	assert.match(host, /runtime\.host_dispose\(\);/);
	assert.doesNotMatch(host, /command_without_snapshot\("(?:reset|dispose)"\)/);
	assert.match(host, /#\[cfg\(feature = "test-mode"\)\]\r?\n\s*test_command\(runtime, device, renderer, line\);/);
	const tester = host.match(/#\[cfg\(feature = "test-mode"\)\]\r?\nfn test_command\([\s\S]*?\r?\n\}\r?\n/)?.[0];
	assert.ok(tester, 'the test-mode command handler is compiled only into test builds');
	assert.match(tester, /if line == "snapshot"/);
	assert.match(tester, /runtime\.command_without_snapshot\(line\)/);
	assert.equal(host.split('command_without_snapshot(').length - 1, 1, 'only test_command uses the text parser');
	assert.match(host, /#\[cfg\(all\(feature = "gui", feature = "test-mode"\)\)\]\r?\n\s*if let Some\(position\) = line\.strip_prefix\("touch "\)/);
});

test('production firmware reads no console input; only test and profiling builds read commands', async () => {
	const host = await readFile(new URL('../platforms/esp32s3/src/lib.rs', import.meta.url), 'utf8');
	const manifest = await readFile(new URL('../platforms/esp32s3/Cargo.toml', import.meta.url), 'utf8');
	const driver = await readFile(new URL('../platforms/esp32s3/main/uvm_console.c', import.meta.url), 'utf8');
	const platform = await readFile(new URL('../platforms/esp32s3/main/uvm_platform.c', import.meta.url), 'utf8');
	const builder = await readFile(new URL('../tools/firmware.mjs', import.meta.url), 'utf8');
	// Only test and profiling features select console input; nothing is on by default.
	assert.match(manifest, /^default = \[\]\r?$/m);
	assert.match(manifest, /^console-input = \[\]\r?$/m);
	const selecting = manifest.split(/\r?\n/).filter(line => line.includes('"console-input"')).map(line => line.split(' =')[0]);
	assert.deepEqual(selecting.sort(), ['profiling', 'test-mode', 'touch-profiling']);
	// The reader, command handler, banner and console reboot are gated.
	for (const item of [/fn uvm_console_read\(/, /fn uvm_reboot\(\);/, /struct Console \{/, /impl Console \{/, /fn command\(/, /pub extern "C" fn uvm_console_commands\(/]) {
		const at = host.search(item);
		assert.ok(at > 0, String(item));
		assert.match(host.slice(0, at), /#\[cfg\(feature = "console-input"\)\](?:\r?\n[^\r\n]*){1,3}$/, `${item} is compiled only with console input`);
	}
	assert.equal(host.split('uvm_console_read(').length - 1, 2, 'one declaration and one read');
	assert.equal(host.split('uvm_reboot(').length - 1, 2, 'one declaration and one command');
	// The C console registers no input hook and defines no reader without it.
	const input = /#ifdef UVM_CONSOLE_INPUT\r?\n(?:(?!#endif)[\s\S])*?/;
	assert.match(driver, new RegExp(input.source + 'usb_serial_jtag_set_select_notif_callback\\(console_input\\)'));
	assert.match(driver, new RegExp(input.source + 'uart_set_select_notif_callback\\(port, console_input\\)'));
	assert.match(driver, /#ifdef UVM_CONSOLE_INPUT\r?\nint32_t uvm_console_read\(/);
	assert.match(platform, /#ifdef UVM_CONSOLE_INPUT\r?\n\s*if \(console\) printf\("SilicTS ESP32-S3 firmware: %s console ready \(%s\)\\n", console, uvm_console_commands\(\)\);/);
	// The builder selects the Cargo features and the C define from one helper.
	for (const [options, sources, features] of [
		[{}, [], []],
		[{ testMode: true }, [], ['test-mode', 'test-control']],
		[{ profile: true }, [], ['profiling']],
		[{}, ['uvm_touch_ft6336.c'], ['touch-profiling']],
		[{ profile: true, testMode: true }, ['uvm_touch_ft6336.c'], ['profiling', 'test-mode', 'test-control', 'touch-profiling']],
	]) assert.deepEqual(firmwareConsoleFeatures(options, sources), { features, consoleInput: features.length > 0 });
	assert.match(builder, /firmwareConsoleFeatures\(options,\s*touchProfileSources\)/);
	assert.match(builder, /if\s*\(\s*consoleInput\s*\)\s*component\.defines\.push\(\s*'UVM_CONSOLE_INPUT'\s*\)/);
	assert.match(builder, /manifest\.consoleInput\s*=\s*consoleInput/);
});

test('only a test-mode image contains the cross-core execution control fixture', async () => {
	const builder = await readFile(new URL('../tools/firmware.mjs', import.meta.url), 'utf8');
	assert.match(builder, /if\(diagnosticFeatures\.includes\('test-control'\)\)component\.sources\.push\('uvm_test_control\.c'\)/);
	const symbols = '42000010 T uvm_test_control_begin\n42000020 T uvm_test_control_set\n';
	validateTestControlSymbols({ testMode: true }, symbols);
	assert.throws(() => validateTestControlSymbols({ testMode: true }, ''), /missing/);
	for (const manifest of [{}, { testMode: false }, { consoleInput: true, profile: true, testMode: false }]) {
		validateTestControlSymbols(manifest, '42000030 T uvm_console_commands\n');
		assert.throws(() => validateTestControlSymbols(manifest, symbols), /must not link/);
		assert.throws(() => validateTestControlSymbols(manifest, '42000010 t <uvm_runtime::ExecutionControl>::test_expire'), /must not link/);
	}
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

test('application UART input wakes the owner and is read only after it arrives', async () => {
	const platform = await readFile(new URL('../platforms/esp32s3/main/uvm_platform.c', import.meta.url), 'utf8');
	// The driver's interrupt hook ignores write space, marks the port and wakes the owner.
	assert.match(platform, /static void IRAM_ATTR uart_wake\(uart_port_t port, uart_select_notif_t notification, BaseType_t \*woken\) \{\r?\n\s*if \(notification == UART_SELECT_WRITE_NOTIF \|\| port < 0 \|\| port > 2\) return;\r?\n\s*uart_input\[port\] = true;\r?\n\s*uvm_owner_notify_from_isr\(woken\);\r?\n\}/);
	assert.match(platform, /uart_input\[port\] = true;[^]*?uart_set_select_notif_callback\(\(uart_port_t\)port, uart_wake\);/);
	// A read happens only after input; a full read may leave more, so it re-arms.
	assert.match(platform, /if \(!uart_input\[port\]\) return 0;\r?\n\s*\/\*[^*]*\*\/\r?\n\s*uart_input\[port\] = false;\r?\n\s*int count = uart_read_bytes\(\(uart_port_t\)port, bytes, length, 0\);/);
	assert.match(platform, /if \(count < 0 \|\| \(uint32_t\)count == length\) uart_input\[port\] = true;/);
	// Closing a port forgets its pending input.
	assert.match(platform, /uart_driver_delete\(\(uart_port_t\)port\);\r?\n\s*uart_input\[port\] = false;/);
});
