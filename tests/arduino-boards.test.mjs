// Generated profiles use the same board catalog and firmware path as hand-written profiles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { BOARD_PROFILES, createBoardPolicy, listTargets, resolveTarget, validateHardwareConfig } from '../hardware/catalog.mjs';
import { compileFileArtifact } from '../compiler/index.mjs';
import { starterPins } from '../tools/starter.mjs';
import { validateFirmwareHardware } from '../tools/firmware-validation.mjs';
import { resolveBoardMemory } from '../hardware/board-packages.mjs';
import { firmwareBoard, firmwareConsole } from '../tools/firmware-boards.mjs';
import { boardDefaults, pinAliases } from '../tools/import-arduino-boards.mjs';
import { ESP_VERSIONS } from '../tools/toolchain-paths.mjs';

const directory = new URL('../hardware/boards/', import.meta.url);
const profiles = fs.readdirSync(directory).filter(name => name.endsWith('.json')).flatMap(name => {
	const board = JSON.parse(fs.readFileSync(new URL(name, directory), 'utf8'));
	return board.arduino ? [{ name, board }] : [];
});

test('Arduino-ESP32 3.3.0 census keeps every physical profile and excludes the hidden family selector', () => {
	// SHA-256 of sorted boards.txt names (ID before .name), separated by LF, except esp32_family.
	const ids = profiles.map(({ board }) => board.id).sort();
	assert.equal(ids.length, 346);
	assert.equal(createHash('sha256').update(ids.join('\n')).digest('hex'),
		'ffc2bb00a50fc346e6c6ea853f5b97106c1689dfbe54d06142874952a26b53d4');
	assert.ok(!ids.includes('esp32_family'));
	assert.deepEqual(profiles.filter(({ board }) => board.referenceOnly).map(({ board }) => board.id), []);
	const total = {};
	for (const { name, board } of profiles) {
		assert.equal(name, board.id + '.json');
		assert.equal(board.arduino.id, board.id);
		assert.equal(board.arduino.version, ESP_VERSIONS.arduino);
		assert.equal(board.format, 'silicts-board-v1');
		total[board.chip] = (total[board.chip] ?? 0) + 1;
	}
	assert.deepEqual(total, { esp32: 141, esp32s2: 26, esp32s3: 132, esp32c2: 1, esp32c3: 26,
		esp32c5: 1, esp32c6: 15, esp32h2: 3, esp32p4: 1 });
});

test('each board resolves through normal SilicTS firmware policies or reports why it cannot be selected', () => {
	const ordinary = new Set(listTargets().map(item => item.id));
	const all = new Map(listTargets({ all: true }).map(item => [item.id, item]));
	for (const { board } of profiles) {
		const { id, chip, revision } = board;
		assert.equal(all.get(id)?.chip, chip, id);
		assert.equal(ordinary.has(id), !board.referenceOnly, id);
		if (board.referenceOnly) {
			assert.ok(board.referenceReasons.length > 0, id);
			assert.deepEqual(all.get(id).referenceReasons, board.referenceReasons, id);
			assert.throws(() => resolveTarget(id), /reference only/i, id);
			continue;
		}
		const target = BOARD_PROFILES[id];
		const hardware = { target: id, chip, revision, display: null, buses: [] };
		const policy = createBoardPolicy(target, hardware);
		validateHardwareConfig({ ...hardware, boardPolicy: policy });
		assert.equal(firmwareBoard(id).chip, chip, id);
		assert.ok(!Object.hasOwn(policy, 'arduino'), id);
		for (const pin of board.exposedPins) {
			assert.equal(board.pins['GPIO' + pin], pin, id);
			assert.equal(policy.pins.find(p => p.number === pin)?.available, !Object.hasOwn(board.reservedPins, pin), id);
		}
		assert.deepEqual(resolveBoardMemory(target).psram, board.memory.psram ?? null, id);
		if (board.firmware?.consoleUart) assert.deepEqual(firmwareConsole('uart', target), { transport: 'uart', ...board.firmware.consoleUart }, id);
		else {
			assert.equal(policy.consoleUart, null, id);
			assert.throws(() => firmwareConsole('uart', target), /console UART/, id);
			assert.deepEqual(firmwareConsole('none', target), { transport: 'none' });
		}
	}
});

test('physical GPIO aliases, conservative memory and unavailable configurations', () => {
	const nano = resolveTarget('nano_nora');
	assert.deepEqual([nano.pins.D0, nano.pins.D1, nano.pins.D13, nano.pins.STATUS_LED, nano.pins.A4], [44, 43, 48, 48, 11]);
	assert.deepEqual({ ...nano.memory.psram }, { sizeMiB: 8, interface: 'octal' });
	assert.equal(resolveTarget('alfredo-nou3').pins.G8, 8);
	assert.equal(resolveTarget('d32').pins.RX, 3);
	assert.equal(resolveTarget('esp32c3').pins.TX, 21);
	assert.equal(resolveTarget('esp32p4').memory.flash.sizeMiB, 4);
	const rgb = resolveTarget('nologo_esp32s3_pico');
	assert.equal(rgb.pins.PIN_RGB_LED, 21);
	assert.equal(rgb.pins.STATUS_LED, undefined);
	assert.equal(resolveBoardMemory(resolveTarget('esp32s3')).psram, null);
	const omitted = resolveTarget('um_feathers3');
	assert.equal(omitted.arduino.psramDefaultEnabled, true);
	assert.equal(resolveBoardMemory(omitted).psram, null);
	assert.ok(omitted.arduino.notes.some(note => note.includes('PSRAM')));
});

test('C2, C5, H2 and NINA use their variant flash defaults, UART0 pins and protected pads', () => {
	// Arduino-ESP32 3.3.0 variants and ESP-IDF 5.5.1 GPIO restrictions.
	for (const [id, size, tx, rx, protectedPins] of [
		['esp32c2', 2, 20, 19, [8, 9, 13]],
		['esp32c5', 4, 11, 12, [2, 27]],
		['esp32h2', 4, 24, 23, [2, 3, 8, 25]],
		['esp32h2-devkitlipo', 4, 24, 23, [2, 3, 8, 9, 25]],
		['Pcbcupid_GLYPH_H2', 2, 24, 23, [2, 3, 8, 9, 25]],
		['nina_w10', 2, 1, 3, [0, 2, 5, 12, 13, 14, 15]],
	]) {
		const board = firmwareBoard(id);
		assert.deepEqual(resolveBoardMemory(board), { flash: { sizeMiB: size }, psram: null }, id);
		assert.deepEqual(firmwareConsole('uart', board), { transport: 'uart', port: 0, tx, rx, baudRate: 115200 }, id);
		assert.deepEqual(Object.keys(board.reservedPins).map(Number), protectedPins, id);
		const pins = starterPins(board);
		for (const pin of [...protectedPins, tx, rx]) {
			assert.ok(!pins.outputs.includes(pin) && !pins.analog.includes(pin), id + ' GPIO' + pin);
		}
	}
	assert.deepEqual(starterPins(resolveTarget('esp32c2')).analog, [1, 2, 3, 4]);
	assert.equal(resolveTarget('esp32c2').pins.PIN_RGB_LED, 13);
	assert.equal(resolveTarget('esp32c5').pins.PIN_RGB_LED, 27);
	assert.equal(resolveTarget('esp32h2').pins.PIN_RGB_LED, 8);
});

test('Blink excludes battery sense and switch contacts, including an LED shared with a switch', () => {
	const glyph = resolveTarget('Pcbcupid_GLYPH_H2'), nina = resolveTarget('nina_w10');
	assert.equal(starterPins(glyph).led, 0);
	assert.ok(starterPins(glyph).analog.includes(glyph.pins.BAT_MEASURE));
	assert.ok(!starterPins(glyph).outputs.includes(glyph.pins.BAT_MEASURE));
	assert.equal(nina.pins.SW1, nina.pins.LED_GREEN);
	for (const pin of [nina.pins.SW1, nina.pins.SW2]) assert.ok(!starterPins(nina).outputs.includes(pin));
	const button = { ...glyph, pins: { ...glyph.pins, KEY_BUILTIN: 4 } };
	assert.ok(starterPins(glyph).outputs.includes(4));
	assert.ok(!starterPins(button).outputs.includes(4));
});

test('ESP320 compiles Hello on UART0 with every other named pin protected', () => {
	const board = resolveTarget('esp320');
	const app = { target: board.id, chip: board.chip, revision: board.revision, display: null, buses: [] };
	app.boardPolicy = createBoardPolicy(board, app);
	assert.equal(validateFirmwareHardware({ application: app }).target, board.id);
	assert.deepEqual(starterPins(board), { outputs: [], analog: [] });
	assert.deepEqual(app.boardPolicy.pins.filter(pin => pin.available).map(pin => pin.number), [1, 3]);
	for (const pin of board.exposedPins) {
		const application = { ...app, gpios: [{ pin, direction: 'output', initial: false }] };
		assert.throws(() => validateFirmwareHardware({ application }), [1, 3].includes(pin) ? /UART0 console/ : /not exposed|reserved/);
	}
	const hello = compileFileArtifact('templates/hello/src/main.ts', { target: board.id });
	assert.ok(hello.binary.length > 0);
	assert.deepEqual(hello.warnings, []);
});

test('board defaults take the first option and resolve GPIO aliases without evaluating C expressions', () => {
	const [source] = boardDefaults(['demo.name=Demo', 'demo.build.flash_size=16MB',
		'demo.menu.FlashSize.4M=4 MB', 'demo.menu.FlashSize.4M.build.flash_size=4MB',
		'demo.menu.FlashSize.8M=8 MB', 'demo.menu.FlashSize.8M.build.flash_size=8MB'].join('\n'));
	assert.equal(source.build.get('build.flash_size'), '4MB');
	assert.throws(() => boardDefaults('../unsafe.name=bad\nunsafe/path.name=bad'), /Invalid board ID/);
	const aliases = pinAliases([
		'#ifndef Pins_Arduino_h', '#define Pins_Arduino_h', '#define COLOR_CODE 12', '#define LED_BUILTIN COLOR_CODE',
		'static constexpr uint8_t TX = GPIO_NUM_43;', 'static const uint8_t RX = (44);',
		'#define RGB_BUILTIN (SOC_GPIO_PIN_COUNT + 8)', '#define USB_PID 5',
		'#define SDA SCL', '#define SCL SDA', '#define MISO 4', '#define MISO 5', '#define MOSI -1',
		'#if OTHER_VARIANT', '#define SCK 5', '#endif', '#endif'
	].join('\n'));
	assert.deepEqual({ ...aliases }, { LED_BUILTIN: 12, PIN_RGB_LED: 8, TX: 43, RX: 44 });
});
