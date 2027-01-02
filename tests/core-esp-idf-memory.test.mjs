// SilicTS ESP-IDF memory layouts and basic reference boards. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { firmwareCore } from '../hardware/cores.mjs';
import { loadBoard, loadChip } from '../hardware/board-packages.mjs';
import { createBoardPolicy, validateHardwareConfig } from '../hardware/catalog.mjs';
import { internalDataCeiling, validateFirmwareInternalBytes, validateFirmwareMapEnd, validateFirmwareMapSections } from '../tools/firmware-size.mjs';
import { firmwareMemoryPlan, validateFirmwareAsyncMemory } from '../tools/firmware-async-memory.mjs';
import { OP } from '../compiler/opcodes.mjs';

// From the installed IDF's esp_system/ld/<chip>/{memory,sections}.ld.in.
// One row per actual address space. IRAM aliases never increase data capacity.
const targets = {
	esp32c2: { uart: [20, 19], clock: [80, 120], segments: ['dram0_0_seg 3fca0000 2eb70', 'iram0_0_seg 40380000 2eb70'],
		heap: ['_heap_start'], ram: 256 * 1024 },
	esp32c5: { uart: [11, 12], clock: [80, 160, 240], segments: ['sram_seg 40800000 4e5a0'],
		heap: ['_heap_start'], ram: 384 * 1024 },
	esp32h2: { uart: [24, 23], clock: [48, 64, 96], segments: ['sram_seg 40800000 3efd0'],
		heap: ['_heap_start'], ram: 320 * 1024 },
	esp32: { uart: [1, 3], clock: [80, 160, 240], segments: ['dram0_0_seg 3ffb0000 2c200', 'iram0_0_seg 40080000 20000'],
		heap: ['_heap_low_start'], ram: 328 * 1024 },
	esp32s2: { uart: [43, 44], clock: [80, 160, 240], segments: ['dram0_0_seg 3ffb4000 2a000', 'iram0_0_seg 40024000 2a000'],
		heap: ['_heap_low_start'], ram: 304 * 1024, config: { ESP32S2_INSTRUCTION_CACHE_SIZE: 8192, ESP32S2_DATA_CACHE_SIZE: 8192 } },
	esp32c3: { uart: [21, 20], clock: [80, 160], segments: ['dram0_0_seg 3fc80000 4e710', 'iram0_0_seg 40380000 4e710'],
		heap: ['_heap_start'], ram: 384 * 1024 },
	esp32c6: { uart: [16, 17], clock: [80, 120, 160], segments: ['sram_seg 40800000 6e610'],
		heap: ['_heap_start'], ram: 512 * 1024 },
	esp32p4: { uart: [37, 38], clock: [360], segments: ['sram_low 4ff00000 2cbd0', 'sram_high 4ff40000 60000'],
		heap: ['_heap_start_low', '_heap_start_high'], ram: 640 * 1024, config: { CACHE_L2_CACHE_SIZE: 131072 } },
};

for (const [chip, expected] of Object.entries(targets)) {
	test(chip + ' reference profile selects safe example pins and requires no PSRAM', () => {
		const target = 'uvm-' + chip + '-reference';
		const board = loadBoard(target), soc = loadChip(chip);
		assert.equal(board.chip, chip);
		assert.deepEqual(soc.cpuFrequenciesMHz, expected.clock);
		assert.deepEqual([board.firmware.consoleUart.tx, board.firmware.consoleUart.rx], expected.uart);
		assert.equal(board.memory.psram, undefined);
		const profile = validateHardwareConfig({ target, gpios: [
			{ pin: board.pins.STATUS_LED, direction: 'output' },
			{ pin: board.pins.BUTTON, direction: 'input', pull: 'up' },
		] });
		const boardPolicy = createBoardPolicy(board, profile);
		assert.deepEqual(validateHardwareConfig({ ...profile, boardPolicy }).gpios, profile.gpios);
		assert.throws(() => validateHardwareConfig({ target, peripherals: [{ kind: 'pwm', pin: board.pins.BUTTON }] }), /Unavailable peripheral/);
	});

	test(chip + ' linker map agrees with its ELF sections, heap symbols and data ceiling', () => {
		const core = firmwareCore(chip);
		const rows = expected.segments.map(item => item.split(' '));
		const memory = rows.map(([name, address, size]) => name + ' 0x' + address + ' 0x' + size).join('\n');
		const sections = rows.map(([, address], i) => '.block' + i + ' 0x' + address + ' 0x40').join('\n');
		const headers = rows.map(([, address], i) => ' ' + i + ' .block' + i + ' 00000040 ' + address).join('\n');
		const symbols = expected.heap.map((name, i) => rows[i][1] + ' A ' + name).join('\n');
		const heap = expected.heap.map((name, i) => '  0x' + rows[i][1] + ' ' + name + ' = ABSOLUTE (.)').join('\n');
		const map = ['Memory Configuration', memory, 'Linker script and memory map', sections, heap].join('\n');
		validateFirmwareMapEnd(map, symbols, core);
		validateFirmwareMapSections(map, headers, core);
		validateFirmwareInternalBytes({ usedBytes: rows.length * 64 }, headers, core);
		assert.throws(() => validateFirmwareMapEnd(map, symbols.slice(0, -1), core), /disagrees/);
		assert.throws(() => validateFirmwareMapSections(map.replace(rows[0][2], '99999'), headers, core), /another internal RAM/);
		assert.throws(() => validateFirmwareMapSections(map, headers.replace('00000040', '00000041'), core), /disagrees/);
		assert.throws(() => validateFirmwareInternalBytes({ usedBytes: 1 }, headers, core), /Linker map reports/);

		const description = { startup: 0, asyncInputs: { stride: 8, payloadLimit: 999999, bufferLimit: 999999,
			functions: [{ id: 0, registers: 2, captures: 0, code: [[OP.AWAIT, 0, 1, 0]] }] } };
		const config = { ...expected.config, ESP_MAIN_TASK_STACK_SIZE: 4096 };
		const internal = { regions: { dram: { usedBytes: 0 }, diram: { usedBytes: 8192 }, iram: { usedBytes: 4096 } } };
		assert.equal(internalDataCeiling(internal, config, core), expected.ram - 8192);
		const { asyncMemory, ramPlan } = firmwareMemoryPlan(description, {}, internal, config, core);
		assert.equal(asyncMemory.generalCeilingBytes, expected.ram - 8192 - 4096);
		assert.equal(asyncMemory.psramEligibleBytes, 0);
		validateFirmwareAsyncMemory({ asyncMemory, ramPlan, memory: {} }, description, internal, config, core);
	});
}

test('C2, C5 and H2 describe their own flash offsets, GPIO protections and ADC1 inputs', () => {
	// esptool targets and ESP-IDF soc/{soc_caps,uart_pins,adc_channel}.h.
	for (const [id, image, offset, count, adc, blocked] of [
		['esp32c2', 12, 0, 21, [0, 1, 2, 3, 4], [8, 9, 11, 12, 13, 14, 15, 16, 17]],
		['esp32c5', 23, 0x2000, 29, [1, 2, 3, 4, 5, 6], [2, 7, 13, 14, 16, 17, 18, 19, 20, 21, 22, 25, 27, 28]],
		['esp32h2', 16, 0, 28, [1, 2, 3, 4, 5], [2, 3, 6, 7, 8, 9, 15, 16, 17, 18, 19, 20, 21, 25, 26, 27]],
	]) {
		const core = firmwareCore(id), chip = loadChip(id), board = loadBoard('uvm-' + id + '-reference');
		assert.equal(core.build.imageChipId, image);
		assert.equal(core.build.bootloaderOffset, offset);
		assert.ok(core.memory.flashMiB.includes(2));
		assert.equal(chip.pins.length, count);
		assert.deepEqual(chip.peripherals.adcPins, adc);
		assert.deepEqual(chip.pins.filter(pin => pin.capabilities.includes('adc')).map(pin => pin.number), adc);
		assert.deepEqual(chip.pins.map(pin => pin.number).filter(pin =>
			!board.exposedPins.includes(pin) || Object.hasOwn(board.reservedPins, pin)), blocked);
	}
});

test('ESP-IDF heap alignment is excluded only for a valid bounded linker gap', () => {
	for (const chip of ['esp32', 'esp32s2', 'esp32c2', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32h2']) {
		const core = firmwareCore(chip);
		const alignment = chip === 'esp32' || chip === 'esp32s2' ? 8 : 16;
		const address = Number(core.memory.internal.data[0]) + 0x1000;
		const pad = alignment / 2;
		const headers = [
			' 0 .dram0.data 00000004 ' + address.toString(16),
			' 1 .dram0.heap_start ' + pad.toString(16).padStart(8, '0') + ' ' + (address + alignment - pad).toString(16),
		].join('\n');
		validateFirmwareInternalBytes({ usedBytes: 4 }, headers, core);
		assert.throws(() => validateFirmwareInternalBytes({ usedBytes: 4 }, headers.replace(
			(address + alignment - pad).toString(16), (address + 1).toString(16)), core), /alignment/);
	}
});

test('P4 alignment gaps before both heaps are padding only up to their 16-byte boundary', () => {
	const core = firmwareCore('esp32p4');
	const headers = [
		' 0 .iram0.text 0000e2b4 4ff00000',
		' 1 .iram0.text_end 0000004c 4ff0e2b4',
		' 2 .dram0.data 00001f2c 4ff0e300',
		' 3 .dram0.bss 00001858 4ff10230',
		' 4 .dram0.heap_start_low 00000008 4ff11a88',
		' 5 .dram1.bss 00000004 4ff40000',
		' 6 .dram1.heap_start_high 0000000c 4ff40004',
	].join('\n');
	const measured = { usedBytes: 72248 + 4 };
	validateFirmwareInternalBytes(measured, headers, core);
	assert.throws(() => validateFirmwareInternalBytes(measured, headers.replace('00000008', '00000018'), core), /alignment/);
	assert.throws(() => validateFirmwareInternalBytes(measured, headers.replace('4ff40004', '4ff40008'), core), /alignment/);
	assert.throws(() => validateFirmwareInternalBytes(measured, headers.replace('_start_low', '_other'), core), /Linker map reports/);
});

test('S2 shared IRAM reservation matches the physical code extent and counts once', () => {
	const core = firmwareCore('esp32s2');
	const headers = [
		' 0 .iram0.vectors 00000404 40024000',
		' 1 .iram0.text 0000ba9c 40024404',
		' 2 .dram0_reserved_for_iram 0000bea0 3ffb4000',
		' 3 .dram0.data 00001bf4 3ffbfea0',
		' 4 .dram0.bss 00000950 3ffc1a98',
	].join('\n');
	const measured = { usedBytes: 58340 };
	validateFirmwareInternalBytes(measured, headers, core);
	assert.throws(() => validateFirmwareInternalBytes(measured, headers.replace('0000bea0', '0000bea4'), core), /reservation/);
	assert.throws(() => validateFirmwareInternalBytes(measured, headers.replace('3ffb4000', '3ffb5000'), core), /reservation/);
});

test('input-only pads and unverified RAM windows never fall back to another chip', () => {
	for (const [target, pin] of [['uvm-esp32-reference', 34], ['uvm-esp32s2-reference', 46]]) {
		const board = loadBoard(target);
		assert.equal(loadChip(board.chip).pins.find(p => p.number === pin).capabilities.includes('output'), false);
		assert.throws(() => validateHardwareConfig({ target, gpios: [{ pin, direction: 'output' }] }), /reserved|does not support/);
	}
	assert.throws(() => validateFirmwareMapSections('', '', { id: 'other' }), /No verified/);
});
