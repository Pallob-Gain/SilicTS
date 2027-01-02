// SilicTS Waveshare SKU 25098 board/selected-driver integration. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTarget, validateHardwareConfig } from '../hardware/catalog.mjs';
import { compileFile, compileSource } from '../compiler/index.mjs';
import { resolveBoardMemory } from '../hardware/board-packages.mjs';
import { firmwareFeatures, firmwareComponents } from '../tools/firmware-features.mjs';
import { firmwareBoard, firmwareConsole } from '../tools/firmware-boards.mjs';
import { firmwareBoardSdkconfig } from '../tools/firmware-config.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = path.resolve(import.meta.dirname, '..');
const target = 'waveshare-esp32-s3-touch-lcd-1.28';
const runtime = path.resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
fs.mkdirSync(path.join(root, 'out'), { recursive: true });
const directory = fs.mkdtempSync(path.join(root, 'out/waveshare-test-'));
let sequence = 0;
test.after(() => {
	assert.equal(path.dirname(directory), path.join(root, 'out'));
	fs.rmSync(directory, { recursive: true, force: true });
});
function execute(binary, args = [], commands = []) {
	const filename = path.join(directory, sequence++ + '.uvm');
	fs.writeFileSync(filename, binary);
	const result = spawnSync(runtime, [filename, ...args], {
		cwd: root, input: Buffer.from([...commands, 'quit', ''].join('\n')), encoding: 'latin1',
		windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024,
	});
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	return decodeReplies(runtime, filename, result.stdout);
}

test('SKU 25098 exposes verified wiring and selects quad PSRAM with UART console', () => {
	const board = resolveTarget(target);
	assert.equal(board.sku, '25098');
	assert.deepEqual(resolveBoardMemory(board), { flash: { sizeMiB: 16 }, psram: { sizeMiB: 2, interface: 'quad' } });
	assert.equal(board.pins.GPIO33, 33);
	for (const pin of [19, 20, 26, 27, 28, 29, 30, 31, 32]) assert.equal(board.exposedPins.includes(pin), false);
	assert.match(board.reservedPins[3], /IMU/);
	const selected = firmwareBoard(target);
	const config = firmwareBoardSdkconfig(selected, firmwareConsole('uart', selected));
	assert.match(config, /CONFIG_SPIRAM_MODE_QUAD=y/);
	assert.match(config, /CONFIG_SPIRAM_MODE_OCT=n/);
	assert.equal(selected.firmware.consoleUart.tx, 43);
	assert.equal(selected.firmware.consoleUart.rx, 44);
	for (const rotation of [0, 90, 180, 270]) {
		const hardware = validateHardwareConfig({ target, display: { rotation }, touch: {} });
		assert.equal(hardware.display.driver, 'gc9a01');
		assert.equal(hardware.display.connection.frequencyHz, board.defaultDisplay.connection.frequencyHz);
		assert.equal(hardware.touch.driver, 'cst816s');
		assert.equal(hardware.touch.connection.address, 0x15);
		assert.equal(hardware.touch.connection.interrupt, 5);
		assert.equal(hardware.display.width, 240);
		assert.equal(hardware.display.height, 240);
	}
	assert.throws(() => validateHardwareConfig({ target, display: { width: 320, height: 240 } }), /geometry|dimensions|240|size/i);
	assert.throws(() => validateHardwareConfig({ target, gpios: [{ pin: 3, direction: 'output' }] }), /reserved|unavailable/i);
});

test('round display package freezes only its selected native drivers and memory', () => {
	const binary = compileFile(path.join(root, 'examples/round-display/src/main.ts'), { target });
	const description = execute(binary, ['--inspect'])[0];
	assert.deepEqual(description.application.boardPolicy.psram, { sizeMiB: 2, interface: 'quad' });
	assert.deepEqual(description.application.boardPolicy.drivers.map(driver => driver.id).sort(), ['cst816s', 'gc9a01']);
	const features = firmwareFeatures(description);
	const components = firmwareComponents(features, { policies: description.application.boardPolicy.drivers });
	assert.equal(features.displayDriver, 'gc9a01');
	assert.equal(features.touchDriver, 'cst816s');
	assert.ok(components.sources.some(file => file.includes('gc9a01')));
	assert.ok(components.sources.some(file => file.includes('cst816s')));
	assert.equal(components.sources.some(file => /ili9341|ft6336|st7789/.test(file)), false);
	assert.equal(features.network, false);
	assert.equal(features.audio, false);
	const initial = execute(binary)[0];
	assert.equal(initial.faulted, false);
	const tap = initial.widgets.find(widget => widget.kind === 'Button' && widget.text === 'Tap');
	const reset = initial.widgets.find(widget => widget.kind === 'Button' && widget.text === 'Reset');
	const slider = initial.widgets.find(widget => widget.kind === 'Slider');
	assert.ok(tap && reset && slider);
	const replies = execute(binary, [], ['click ' + tap.id, 'change ' + slider.id + ' 35', 'click ' + reset.id]);
	assert.ok(replies.every(reply => !reply.faulted));
	assert.ok(replies[1].widgets.some(widget => widget.text === 'Touches: 1'));
	assert.equal(replies[2].displayBrightness, 35);
	assert.ok(replies[3].widgets.some(widget => widget.text === 'Touches: 0'));
});

test('unused board peripherals add no driver sources to headless firmware', () => {
	const binary = compileSource('console.log(42);', { fileName: path.join(directory, 'headless.ts'), target });
	const description = execute(binary, ['--inspect'])[0];
	assert.deepEqual(description.application.boardPolicy.drivers, []);
	const features = firmwareFeatures(description);
	assert.equal(features.gui, false);
	const components = firmwareComponents(features, { policies: description.application.boardPolicy.drivers });
	assert.equal(components.sources.some(file => /gc9a01|cst816s|uvm_display|uvm_touch/.test(file)), false);
});
