// SilicTS independently supplied board definitions. Project license not selected.
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BOARD_PROFILES, CHIP_PROFILES, resolveTarget, validateHardwareConfig, createBoardPolicy, resolveHardwareBoard } from '../hardware/catalog.mjs';
import { boardPolicyHash, validateBoardPolicy, createPolicy } from '../hardware/board-policy.mjs';
import { readDescription, loadBoard, resolveBoardMemory, validateBoard } from '../hardware/board-packages.mjs';
import { resolveDriver } from '../hardware/drivers.mjs';
import { compileSource } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { packageSections } from './package-sections.mjs';
import { firmwareBoard } from '../tools/firmware-boards.mjs';
import { resolveFirmwareOptions } from '../tools/firmware-options.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-board-packages-'));
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));
const write = (name, value) => {
	const filename = path.join(directory, name);
	fs.mkdirSync(path.dirname(filename), { recursive: true });
	fs.writeFileSync(filename, JSON.stringify(value));
	return filename;
};
const board = () => ({ ...structuredClone(BOARD_PROFILES['hosyond-esp32s3-2.8cap']), id: 'custom-panel-board', name: 'User board' });

test('a JSON target outside the source tree works without registering its ID', () => {
	const file = write('custom.json', board());
	const selected = resolveTarget(file);
	assert.equal(selected.id, 'custom-panel-board');
	assert.equal(selected.pins.DISPLAY_DC, 46);
	const hardware = validateHardwareConfig({ target: file, display: { rotation: undefined }, touch: {} });
	assert.equal(hardware.target, selected.id);
	assert.equal(hardware.display.driver, 'ili9341');
	hardware.boardPolicy = createBoardPolicy(selected, hardware);
	assert.deepEqual(validateHardwareConfig(hardware), hardware);
	assert.equal(firmwareBoard(hardware).firmware.flashSizeMiB, 16);
	assert.equal(hardware.boardPolicy.backlightPin, 45);
});

test('frozen package policy survives removal of the original board and chip JSON', () => {
	const chip = structuredClone(CHIP_PROFILES.esp32s3);
	chip.cpuFrequenciesMHz = [80, 160];
	const chipFile = write('frozen-chip.json', chip);
	const description = board();
	description.chipDefinition = './frozen-chip.json';
	const file = write('frozen-board.json', description);
	const selected = resolveTarget(file);
	const hardware = validateHardwareConfig({ target: file, gpios: [{ pin: 3, direction: 'output' }] });
	hardware.boardPolicy = createBoardPolicy(selected, hardware);
	fs.unlinkSync(file); fs.unlinkSync(chipFile);
	assert.equal(resolveFirmwareOptions({}, resolveHardwareBoard(hardware)).cpuFrequencyMHz, 160);
	assert.deepEqual(validateHardwareConfig(hardware), hardware);
	assert.deepEqual(hardware.boardPolicy.drivers, [], 'unused board peripherals do not select drivers');
	assert.equal(hardware.boardPolicy.backlightPin, null);
	assert.ok(!JSON.stringify(hardware.boardPolicy).includes(directory), 'no source paths in runtime policy');
});

test('driver paths are relative to the board and compile to installed-independent identities', () => {
	write('panel/driver.json', { format: 'silicts-driver-v1', id: 'external-panel', version: '1.0.0', kind: 'display', transport: 'spi',
		geometry: { nativeWidth: 240, nativeHeight: 320, exact: true, rotations: [0, 90, 180, 270] },
		defaults: { colorOrder: 'rgb' }, maxFrequencyHz: 40000000, platforms: {} });
	const description = board();
	description.defaultDisplay.driver = './panel/driver.json';
	const file = write('external-driver-board.json', description);
	const hardware = validateHardwareConfig({ target: file, display: { rotation: undefined }, touch: null });
	assert.equal(hardware.display.driver, 'external-panel');
	hardware.boardPolicy = createBoardPolicy(resolveTarget(file), hardware);
	assert.equal(hardware.boardPolicy.drivers[0].id, 'external-panel');
	assert.equal(hardware.boardPolicy.backlightPin, 45);
	assert.deepEqual(validateHardwareConfig(hardware), hardware);
});

test('board data cannot execute code or silently replace duplicate fields', () => {
	const duplicate = path.join(directory, 'duplicate.json');
	fs.writeFileSync(duplicate, '{"id":"first","id":"second"}');
	assert.throws(() => readDescription(duplicate), /Duplicate hardware field/);
	const executable = path.join(directory, 'bad.ts');
	fs.writeFileSync(executable, 'export default process.exit(0);');
	assert.throws(() => readDescription(executable), /requires literal data/);
	const invalid = board(); invalid.exposedPins.push(63);
	assert.throws(() => resolveTarget(write('invalid.json', invalid)), /unavailable chip GPIO63/);
});

test('installed board IDs and legacy literal TS paths need no core registry edits', () => {
	const description = board(); description.id = 'installed-board';
	write('.uvm/boards/installed-board.json', description);
	assert.equal(loadBoard('installed-board', { project: directory }).id, 'installed-board');
	const legacy = path.join(directory, 'legacy-board.ts');
	fs.writeFileSync(legacy, `import type { BoardDefinition } from '@silicts/hardware/definitions';\nexport default ${JSON.stringify(description)} satisfies BoardDefinition;\n`);
	assert.equal(resolveTarget(legacy).id, description.id);
	assert.equal(validateHardwareConfig({ target: legacy, gpios: [{ pin: 3, direction: 'output' }] }).gpios[0].pin, 3);
});

test('consumer validation rejects damaged policy and valid-hash resource conflicts', () => {
	const hardware = validateHardwareConfig({ target: 'hosyond-esp32s3-2.8cap', display: { rotation: undefined }, touch: null });
	hardware.boardPolicy = createBoardPolicy(BOARD_PROFILES[hardware.target], hardware);
	const damaged = structuredClone(hardware.boardPolicy);
	damaged.backlightPin = 17;
	assert.throws(() => validateBoardPolicy(damaged), /SHA-256/);
	const forged = structuredClone(hardware);
	forged.boardPolicy.backlightPin = 46;
	forged.boardPolicy.sha256 = boardPolicyHash(forged.boardPolicy);
	assert.throws(() => validateHardwareConfig(forged), /conflicts/);
});

test('driver-declared discrete geometry preserves SSD1306 dimensions', () => {
	const options = { target: 'desktop', display: { driver: 'ssd1306', width: 128, height: 32, rotation: 0 }, touch: null };
	for (const height of [32, 64]) assert.equal(validateHardwareConfig({ ...options, display: { ...options.display, height } }).display.height, height);
	for (const [width, height] of [[64, 64], [128, 17], [32, 128]]) {
		assert.throws(() => validateHardwareConfig({ ...options, display: { ...options.display, width, height } }), /SSD1306/);
		const { rotation, ...legacyDisplay } = options.display;
		assert.throws(() => validateHardwareConfig({ ...options, display: { ...legacyDisplay, width, height } }), /SSD1306/);
	}
});

test('frozen driver geometry contains only wire fields and canonical rotation order', () => {
	const selected = BOARD_PROFILES['hosyond-esp32s3-2.8cap'];
	const driver = structuredClone(resolveDriver('display', 'ili9341'));
	const original = createPolicy(selected, {}, { drivers: [driver] });
	driver.geometry.rotations.reverse();
	driver.geometry.description = 'Build-time documentation';
	const normalized = createPolicy(selected, {}, { drivers: [driver] });
	assert.deepEqual(normalized, original);
	assert.deepEqual(normalized.drivers[0].geometry.rotations, [0, 90, 180, 270]);
	assert.equal(Object.hasOwn(normalized.drivers[0].geometry, 'description'), false);
	validateBoardPolicy(normalized);
});

test('source-only board and chip metadata preserves SHA through binary runtime inspection', () => {
	const chip = structuredClone(CHIP_PROFILES.esp32s3);
	chip.peripherals.description = 'Manufacturer controller notes';
	write('metadata-chip.json', chip);
	const description = board();
	description.chipDefinition = './metadata-chip.json';
	description.firmware.consoleUart.description = 'Debug connector label';
	const target = write('metadata-board.json', description);
	const source = `import {createDisplay} from '@silicts/display';import {render,View} from '@silicts/ui';
		const display=createDisplay();function App(){return <View/>;}render(App,{display});`;
	const binary = compileSource(source, { fileName: path.join(directory, 'metadata.tsx'), target });
	const filename = path.join(directory, 'metadata.uvm'); fs.writeFileSync(filename, binary);
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const executable = path.join(process.env.CARGO_TARGET_DIR ? path.resolve(root, process.env.CARGO_TARGET_DIR) : path.join(root, 'target'),
		'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const result = spawnSync(executable, [filename, '--inspect'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 });
	assert.equal(result.status, 0, result.error?.message ?? result.stderr);
	const application = JSON.parse(result.stdout).application;
	const policy = application.boardPolicy;
	assert.deepEqual(Object.keys(policy.consoleUart).sort(), ['baudRate', 'port', 'rx', 'tx']);
	assert.deepEqual(Object.keys(policy.peripherals).sort(), ['adcPins', 'ledcChannels', 'mcpwmGroups', 'pcntUnits', 'rmtTxChannels']);
	assert.equal(boardPolicyHash(policy), policy.sha256);
	assert.deepEqual(validateHardwareConfig(application), application);
});

test('root memory normalizes the legacy flash alias and resolves physical PSRAM', () => {
	const description = board();
	description.memory = { flash: { sizeMiB: 16 }, psram: { sizeMiB: 2, interface: 'quad' } };
	delete description.firmware.flashSizeMiB;
	const selected = loadBoard(write('quad-memory.json', description));
	assert.equal(selected.firmware.flashSizeMiB, 16);
	assert.doesNotThrow(() => validateBoard(selected, CHIP_PROFILES.esp32s3));
	assert.deepEqual(resolveBoardMemory(selected), { flash: { sizeMiB: 16 }, psram: { sizeMiB: 2, interface: 'quad' } });
	for (const [interfaceName, sizes] of [['quad', [2, 4, 8]], ['octal', [4, 8, 16, 32, 64]]]) {
		for (const sizeMiB of sizes) {
			description.memory.psram = { sizeMiB, interface: interfaceName };
			assert.deepEqual(resolveBoardMemory(description).psram, description.memory.psram);
		}
	}
	const legacy = board(); delete legacy.memory; legacy.firmware.flashSizeMiB = 16;
	assert.deepEqual(resolveBoardMemory(legacy), { flash: { sizeMiB: 16 }, psram: { sizeMiB: 8, interface: 'octal' } });
	assert.equal(createPolicy(loadBoard(write('legacy-memory.json', legacy)), {}).version, 1);
	assert.equal(createPolicy(loadBoard(write('legacy-memory-v2.json', legacy)), { audio: {} }, { drivers: [] }).version, 2);
	const desktop = resolveTarget('desktop');
	assert.deepEqual(resolveBoardMemory(desktop), { flash: null, psram: null });
	assert.equal(createPolicy(desktop, {}).version, 1);
});

test('memory declarations reject conflicting flash and unsupported PSRAM combinations', () => {
	const description = board();
	description.memory = { flash: { sizeMiB: 16 }, psram: { sizeMiB: 2, interface: 'quad' } };
	description.firmware.flashSizeMiB = 8;
	assert.throws(() => loadBoard(write('conflicting-memory.json', description)), /Conflicting/);
	delete description.firmware.flashSizeMiB;
	for (const psram of [
		{ sizeMiB: 2, interface: 'octal' }, { sizeMiB: 16, interface: 'quad' },
		{ sizeMiB: 3, interface: 'quad' }, { sizeMiB: 2, interface: 'opi' },
		{ sizeMiB: '2', interface: 'quad' }, [], false,
	]) {
		description.memory.psram = psram;
		assert.throws(() => loadBoard(write('invalid-memory.json', description)), /PSRAM/);
	}
	for (const psram of [undefined, null]) {
		description.memory.psram = psram;
		assert.equal(resolveBoardMemory(description).psram, null);
	}
	for (const memory of [
		{ flash: { sizeMiB: 16 }, typo: 1 },
		{ flash: { sizeMiB: 16, typo: 1 } },
		{ flash: { sizeMiB: 16 }, psram: { sizeMiB: 2, interface: 'quad', mode: 'quad' } },
	]) assert.throws(() => resolveBoardMemory({ ...description, memory }), /Unknown board memory/);
	description.memory.flash.sizeMiB = 0;
	assert.throws(() => resolveBoardMemory(description), /Flash size/);
});

function inspectMemoryPackage(binary, name) {
	const filename = path.join(directory, name + '.uvm'); fs.writeFileSync(filename, binary);
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const executable = path.join(process.env.CARGO_TARGET_DIR ? path.resolve(root, process.env.CARGO_TARGET_DIR) : path.join(root, 'target'),
		'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	return spawnSync(executable, [filename, '--inspect'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 });
}

test('policy v3 freezes quad and octal memory through binary inspection without source JSON', () => {
	for (const psram of [{ sizeMiB: 2, interface: 'quad' }, { sizeMiB: 8, interface: 'octal' }, null]) {
		const description = board();
		description.memory = { flash: { sizeMiB: 16 }, psram };
		delete description.firmware.flashSizeMiB;
		const target = write('frozen-memory-' + (psram?.interface ?? 'none') + '.json', description);
		const binary = compileSource('console.log(42);', { fileName: path.join(directory, 'memory.ts'), target });
		assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION, 'policy v3 has its own version, independent of application features');
		const sections = packageSections(binary);
		assert.equal(binary[sections.boardPolicy], 3);
		assert.deepEqual([...binary.subarray(sections.boardPsram, sections.boardPsram + 2)],
			psram ? [psram.interface === 'quad' ? 1 : 2, psram.sizeMiB] : [0, 0]);
		fs.unlinkSync(target);
		const inspected = inspectMemoryPackage(binary, 'frozen-memory');
		assert.equal(inspected.status, 0, inspected.error?.message ?? inspected.stderr);
		const hardware = JSON.parse(inspected.stdout).application, policy = hardware.boardPolicy;
		assert.equal(policy.version, 3);
		assert.deepEqual(policy.psram, psram);
		assert.deepEqual(policy.i2sPorts, [0, 1]);
		assert.equal(boardPolicyHash(policy), policy.sha256);
		assert.deepEqual(resolveBoardMemory(resolveHardwareBoard(hardware)), { flash: { sizeMiB: 16 }, psram });
		assert.deepEqual(validateHardwareConfig(hardware), hardware);
		const damaged = structuredClone(policy); damaged.psram = { sizeMiB: 2, interface: 'octal' };
		damaged.sha256 = boardPolicyHash(damaged);
		assert.throws(() => validateBoardPolicy(damaged), /PSRAM/);
	}
});

test('malformed policy v3 PSRAM bytes are rejected with valid package checksum', () => {
	const description = board();
	description.memory = { flash: { sizeMiB: 16 }, psram: { sizeMiB: 2, interface: 'quad' } };
	const target = write('malformed-memory.json', description);
	const binary = compileSource('console.log(42);', { fileName: path.join(directory, 'memory-invalid.ts'), target });
	const at = packageSections(binary).boardPsram;
	for (const [interfaceCode, sizeMiB] of [[0, 2], [1, 0], [1, 16], [2, 2], [3, 8], [255, 8]]) {
		const invalid = Buffer.from(binary);
		invalid[at] = interfaceCode; invalid[at + 1] = sizeMiB;
		invalid.writeUInt32LE(crc32(invalid.subarray(16)), 12);
		const result = inspectMemoryPackage(invalid, 'invalid-memory');
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /PSRAM/, result.error?.message);
	}
});
