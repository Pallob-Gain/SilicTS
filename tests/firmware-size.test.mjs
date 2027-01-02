// SilicTS build-time memory accounting regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareSizeReport, formatFirmwareSizeReport, staticInternalUsage, validateFirmwareInternalBytes, validateFirmwareMapEnd, validateFirmwareMapSections, validateFirmwareStaticInternal } from '../tools/firmware-size.mjs';

function sample() {
	return {
		// Captured from the pinned ESP-IDF size tool on a linked ESP32-S3 image.
		// IRAM/DRAM address windows alias, but these groups already account for that.
		idfSize: { used_dram: 0, dram_total: 0, used_iram: 16384, iram_total: 16384,
			used_diram: 69075, diram_total: 341760, total_size: 701783 },
		memory: { flash: { sizeMiB: 16 }, psram: { sizeMiB: 8, interface: 'octal' } },
		layout: { applicationOffset: 0x10000, applicationBytes: 0x300000, assetsOffset: 0x310000, assetsBytes: 0x4f0000 },
		applicationBytes: 701936, externalAssetBytes: 1024,
		flashSegments: [{ offset: 0, bytes: 22304 }, { offset: 0x8000, bytes: 3072 },
			{ offset: 0x10000, bytes: 701936 }, { offset: 0x310000, bytes: 1024 }],
	};
}

test('flash percentages use actual upload images and partition capacities', () => {
	const report = firmwareSizeReport(sample());
	assert.equal(report.format, 'silicts-firmware-size-v1');
	assert.deepEqual(report.flash.application, { usedBytes: 701936, capacityBytes: 3145728, percent: 22.31 });
	assert.deepEqual(report.flash.assets, { usedBytes: 1024, capacityBytes: 5177344, percent: 0.02 });
	assert.equal(report.flash.buildPayload.usedBytes, 728336);
	assert.equal(report.flash.buildPayload.capacityBytes, 16777216);
	assert.equal(report.flash.buildPayload.percent, 4.34);
	// No ELF, sparse merged-image gaps, nor IDF total_size substitutes for binary bytes.
	assert.notEqual(report.flash.application.usedBytes, sample().idfSize.total_size);
	assert.ok(report.flash.buildPayload.usedBytes < sample().layout.assetsOffset);
});

test('static internal RAM uses disjoint physical-region accounting, not both aliases', () => {
	const report = firmwareSizeReport(sample()).ram.staticInternal;
	assert.equal(report.usedBytes, 85459);
	assert.equal(report.capacityBytes, 358144);
	assert.equal(report.percent, 23.86);
	assert.equal(report.regions.dram.capacityBytes, 0);
	assert.equal(report.regions.dram.percent, null);
	assert.equal(report.regions.iram.percent, 100);
	assert.equal(report.regions.diram.percent, 20.21);
	assert.equal(report.capacityBasis, 'linker-regions-alias-deduplicated');
	assert.notEqual(report.capacityBytes, 0x57700 + 0x53700);
});

test('dynamic RAM and PSRAM usage stay unknown rather than being reported as zero', () => {
	for (const [sizeMiB, interfaceName] of [[2, 'quad'], [8, 'octal']]) {
		const input = sample();
		input.memory.psram = { sizeMiB, interface: interfaceName };
		const report = firmwareSizeReport(input);
		assert.deepEqual(report.ram.psram, { capacityBytes: sizeMiB * 1048576, interface: interfaceName, usedBytes: null, percent: null });
		assert.deepEqual(report.ram.dynamicRuntime, { heapUsedBytes: null, stackUsedBytes: null });
		const text = formatFirmwareSizeReport(report);
		assert.match(text, /usage requires runtime measurement/);
		assert.match(text, /runtime heap\/stacks not measured/);
		assert.match(text, /excludes gaps and existing storage/);
		assert.match(text, /Static internal RAM: 85,459 \/ 358,144 bytes \(23.86%\)/);
	}
});

test('zero external assets and undeclared PSRAM have distinct meanings', () => {
	const input = sample();
	input.externalAssetBytes = 0; input.flashSegments.pop(); input.memory.psram = null;
	const report = firmwareSizeReport(input);
	assert.equal(report.flash.assets.percent, 0);
	assert.equal(report.flash.assets.usedBytes, 0);
	assert.equal(report.ram.psram, null);
	assert.match(formatFirmwareSizeReport(report), /PSRAM: not declared \(internal RAM only\)/);
});

test('same payload written to separate addresses consumes both ranges', () => {
	const input = sample();
	input.flashSegments.push({ offset: 0x400000, bytes: input.applicationBytes });
	const report = firmwareSizeReport(input);
	assert.equal(report.flash.buildPayload.usedBytes, 728336 + 701936);
});

test('invalid or inconsistent source measurements fail rather than invent percentages', () => {
	for (const bad of [NaN, Infinity, -1, 0.5, undefined, Number.MAX_SAFE_INTEGER + 1]) {
		const input = sample(); input.idfSize.used_diram = bad;
		assert.throws(() => firmwareSizeReport(input), /Invalid firmware size/);
	}
	for (const input of [{ ...sample(), idfSize: null }, { ...sample(), idfSize: [] }]) {
		assert.throws(() => firmwareSizeReport(input), /Invalid ESP-IDF size summary/);
	}
	const zero = sample();
	zero.idfSize = { used_dram: 0, dram_total: 0, used_iram: 0, iram_total: 0, used_diram: 0, diram_total: 0 };
	assert.throws(() => firmwareSizeReport(zero), /no internal RAM regions/);
	const missing = sample(); delete missing.idfSize.diram_total;
	assert.throws(() => firmwareSizeReport(missing), /diram_total/);
	const app = sample(); app.applicationBytes++;
	assert.throws(() => firmwareSizeReport(app), /Application image size disagrees/);
	const assets = sample(); assets.externalAssetBytes++;
	assert.throws(() => firmwareSizeReport(assets), /External asset size disagrees/);
});

test('the verifier compares the recorded internal RAM with its own measurement', () => {
	const report = JSON.parse(JSON.stringify(firmwareSizeReport(sample()))), measured = staticInternalUsage(sample().idfSize);
	validateFirmwareStaticInternal(report, measured);
	const other = sample().idfSize; other.used_diram++;
	assert.throws(() => validateFirmwareStaticInternal(report, staticInternalUsage(other)), /disagree with the linker map/);
	report.ram.staticInternal.usedBytes--;
	for (const bad of [report, {}, undefined]) assert.throws(() => validateFirmwareStaticInternal(bad, measured), /disagree with the linker map/);
});

test('the linker map must end its static data where the ELF does', () => {
	const map = '                0x3fc9b3a8                        _heap_start = _heap_low_start\r\n' +
		'                0x3fc9b3a8                        _heap_low_start = ABSOLUTE (.)\r\n';
	validateFirmwareMapEnd(map, '40387c00 A _iram_end\r\n3fc9b3a8 A _heap_low_start\r\n');
	for (const [bad, symbols] of [[map, '3fc9b3b0 A _heap_low_start'], [map, ''], ['', '3fc9b3a8 A _heap_low_start']])
		assert.throws(() => validateFirmwareMapEnd(bad, symbols), /Linker map disagrees/);
});

test('the linker map must have the internal RAM sections of the ELF', () => {
	const memory = 'Memory Configuration\r\n\r\nName             Origin             Length             Attributes\r\niram0_0_seg      0x40378000         0x00053700         xr\r\n' +
		'iram0_2_seg      0x42000020         0x007fffe0         xr\r\ndram0_0_seg      0x3fc88000         0x00053700         rw\r\n*default*        0x00000000         0xffffffff\r\n\r\nLinker script and memory map\r\n\r\n';
	const map = memory + '.rtc.text       0x600fe000        0x0\r\n.iram0.text     0x40378404     0xf947\r\n *(.iram0.literal)\r\n' +
		'.noinit         0x3fc9ab70        0x0\r\n.dram0.bss      0x3fc9ab70      0xa38\r\n.iram0.text_end\r\n                0x40387d4b       0xb5\r\n .iram0.text.f  0x40378404       0x20 a.o\r\n *fill*         0x40378424        0x4 \r\n';
	const headers = '\r\nSections:\r\nIdx Name          Size      VMA       LMA       File off  Algn\r\n  0 .rtc.text     00000000  600fe000  600fe000  000c0020  2**0\r\n' +
		'  6 .iram0.text   0000f947  40378404  40378404  00033404  2**2\r\n                  CONTENTS, ALLOC, LOAD, READONLY, CODE\r\n' +
		'  9 .noinit       00000000  3fc9ab70  3fc9ab70  00000000  2**0\r\n 10 .dram0.bss    00000a38  3fc9ab70  3fc9ab70  00032b70  2**3\r\n' +
		' 11 .flash.text   0007c2f8  42000020  42000020  00043020  2**2\r\n 16 .iram0.text_end 000000b5  40387d4b  40387d4b  00042d4b  2**0\r\n';
	validateFirmwareMapSections(map, headers);
	validateFirmwareMapSections(map.replace('0x40378000         0x00053700', '0x40374000         0x00057700'), headers);
	const changed = [map + ' .dram0.bss 0x3fc9ab70 0x10\r\n', map + 'other 0x3fc9b000 0x10\r\n', map + ' other\r\n                0x40387e00 0x10\r\n', map.replace('0xf947', '0x1947'), map.replace('0x40387d4b', '0x40387d4c'), map.replace(/^\.dram0.*$/m, ''), map + '.dram0.data 0x3fc97e00 0x10\r\n'];
	for (const bad of changed) assert.throws(() => validateFirmwareMapSections(bad, headers), /sections of the firmware ELF/);
	assert.throws(() => validateFirmwareMapSections(map, ''), /sections of the firmware ELF/);
	// The size tool keeps the last line of each name, also one that this check leaves out.
	validateFirmwareInternalBytes({ usedBytes: 0xf947 + 0xa38 }, headers);
	for (const [usedBytes, list] of [[0xa38, headers], [0xf947 + 0xa38 + 0xb5, headers], [0, headers], [0, '']])
		assert.throws(() => validateFirmwareInternalBytes({ usedBytes }, list), /Linker map reports \d+ bytes of internal RAM/);
	const other = ['', map.slice(memory.length), map.replace('0x3fc88000         0x00053700', '0x3fc88000         0x0005b700'), map.replace('0x40378000 ', '0x40374000 '), map.replace(/^dram0.*$/m, ''),
		map.replace('Memory Configuration', 'Memory Configuration\r\nmore_seg         0x3fcdb700         0x00001000         rw')];
	for (const bad of other) assert.throws(() => validateFirmwareMapSections(bad, headers), /another internal RAM/);
});

test('flash accounting rejects overlapping or out-of-range upload segments', () => {
	const overlap = sample(); overlap.flashSegments.push({ offset: 100, bytes: 1000 });
	assert.throws(() => firmwareSizeReport(overlap), /overlap/);
	const outside = sample(); outside.flashSegments.push({ offset: 16 * 1048576, bytes: 1 });
	assert.throws(() => firmwareSizeReport(outside), /exceed board flash/);
	assert.throws(() => firmwareSizeReport({ ...sample(), flashSegments: [] }), /requires flash segments/);
});
