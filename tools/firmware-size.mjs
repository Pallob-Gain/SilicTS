// SilicTS build-time firmware memory report. Project license not selected.
import { defaultFirmwareCore } from '../hardware/cores.mjs';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

function bytes(value, label) {
	if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid firmware size: ${label}`);
	return value;
}
function usage(usedBytes, capacityBytes) {
	return { usedBytes, capacityBytes, percent: capacityBytes ? Math.round(usedBytes / capacityBytes * 10000) / 100 : null };
}

/** Use the pinned ESP-IDF tool's physical-region accounting, including D/IRAM aliases. */
export function readEspIdfSize({ python, env, mapFile, core = defaultFirmwareCore }) {
	const result = spawnSync(python, ['-B', '-m', 'esp_idf_size', '--format', 'json', '--target', core.id, mapFile], {
		env, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024, stdio: 'pipe',
	});
	if (result.error || result.status !== 0) throw new Error(`ESP-IDF size report failed: ${result.error?.message ?? result.stderr ?? result.status}`);
	try { return JSON.parse(result.stdout); }
	catch { throw new Error('ESP-IDF size report did not contain valid JSON'); }
}

/** Internal RAM that the linked image takes before the heap and the stacks. */
export function staticInternalUsage(idfSize) {
	if (!idfSize || typeof idfSize !== 'object' || Array.isArray(idfSize)) throw new Error('Invalid ESP-IDF size summary');
	const regions = Object.fromEntries(['dram', 'iram', 'diram'].map(name => [name,
		usage(bytes(idfSize['used_' + name], 'used_' + name), bytes(idfSize[name + '_total'], name + '_total'))]));
	// ESP-IDF's dedicated DRAM/IRAM and alias-deduplicated D/IRAM groups are disjoint.
	// Summing raw linker IRAM and DRAM address windows would count shared SRAM twice.
	const usedInternal = Object.values(regions).reduce((total, item) => total + item.usedBytes, 0);
	const totalInternal = Object.values(regions).reduce((total, item) => total + item.capacityBytes, 0);
	if (!totalInternal) throw new Error('ESP-IDF size summary has no internal RAM regions');
	return { ...usage(usedInternal, totalInternal), regions };
}

/** The linker map must describe this ELF: both name the same end of static data. */
export function validateFirmwareMapEnd(map, symbols) {
	const end = /^([\da-f]+) \w _heap_low_start$/im.exec(symbols), mapped = /^\s*0x([\da-f]+)\s+_heap_low_start\b/im.exec(map);
	if (!end || !mapped || parseInt(end[1], 16) !== parseInt(mapped[1], 16)) throw new Error('Linker map disagrees with the firmware ELF');
}

// The internal RAM of the ESP32-S3 that a program can link. The larger instruction cache takes 16 KiB from the start of IRAM.
const DRAM = 'dram0_0_seg 3fc88000 53700', IRAM = ['iram0_0_seg 40374000 57700', 'iram0_0_seg 40378000 53700'];
const SOC_DRAM_LOW = 0x3fc88000, SOC_DRAM_HIGH = 0x3fd00000;
const inRam = ({ address }) => address >= SOC_DRAM_LOW && address < SOC_DRAM_HIGH || address >= 0x40370000 && address < 0x403e0000;

// The pinned ESP32-S3 soc/soc.h defines the entire byte-accessible DRAM
// window. The linker table omits some reclaimable space. Use the larger
// physical ceiling for refusal, excluding IRAM-only sections entirely.
export function esp32s3DataCeiling({ regions: { dram, diram } }) {
	return SOC_DRAM_HIGH - SOC_DRAM_LOW - dram.usedBytes - diram.usedBytes;
}

const entry = (name, address, size) => ({ name, address: parseInt(address, 16), size: parseInt(size, 16) });
const usedIn = sections => sections.filter(section => section.size && inRam(section));
const elfSections = headers => usedIn([...headers.matchAll(/^\s*\d+\s+(\S+)\s+([\da-f]+)\s+([\da-f]+)/gm)].map(([, name, size, address]) => entry(name, address, size)));

/** The figures come from the memory table and the sections in the map. The table never changes, and the sections must be those of this ELF, as `objdump -h` prints them. */
export function validateFirmwareMapSections(map, headers) {
	const lines = map.split(/\r?\n/), at = title => lines.findIndex(line => line.trim() === title), start = at('Linker script and memory map');
	const table = lines.slice(at('Memory Configuration') + 1, start).map(line => /^(\S+) +0x([\da-f]+) +0x([\da-f]+)/.exec(line)).filter(Boolean)
		.map(([, ...item]) => entry(...item)).filter(inRam).map(({ name, address, size }) => [name, address.toString(16), size.toString(16)].join(' ')).sort();
	if (start < 0 || !IRAM.some(iram => isDeepStrictEqual(table, [DRAM, iram]))) throw new Error('Linker map has another internal RAM than the ESP32-S3');
	// esp_idf_size reads every line with a name, an address and a size as a section when no file follows. A long name has its own line.
	const mapped = [];
	let name = '';
	for (const line of lines.slice(start + 1)) {
		if (line.trim() === 'Cross Reference Table') break;
		const alone = /^\s*(\S*)$/.exec(line), section = /^\s*(\S*) +0x([\da-f]+) +0x([\da-f]+)\s*$/.exec(line);
		if (section && section[1] !== '*fill*') mapped.push(entry(section[1] || name, section[2], section[3]));
		if (alone) [, name] = alone; else if (/0x[\da-f]+\s*0x[\da-f]/.test(line)) name = '';
	}
	const linked = elfSections(headers), sorted = sections => sections.sort((a, b) => a.address - b.address || (a.name < b.name ? -1 : 1));
	if (!linked.length || !isDeepStrictEqual(sorted(linked), sorted(usedIn(mapped)))) throw new Error('Linker map disagrees with the sections of the firmware ELF');
}

/** The size tool reads the map in its own way, so its sum must also be the sum of the ELF sections. It leaves out the padding sections. */
export function validateFirmwareInternalBytes(measured, headers) {
	const linked = elfSections(headers).filter(({ name }) => !/(?:dummy|\.text_end)$/.test(name)).reduce((total, { size }) => total + size, 0);
	if (!linked || linked !== measured.usedBytes) throw new Error(`Linker map reports ${measured.usedBytes} bytes of internal RAM, but the firmware ELF has ${linked}`);
}

/** The figures in the manifest must be those of the linked image. */
export function validateFirmwareStaticInternal(report, measured) {
	const { source, capacityBasis, ...recorded } = report?.ram?.staticInternal ?? {};
	if (!isDeepStrictEqual(recorded, measured)) throw new Error('Firmware internal RAM figures disagree with the linker map');
}

/** Only linked static allocations are measurable here; runtime heap/PSRAM use is unknown. */
export function firmwareSizeReport({ idfSize, memory, layout, applicationBytes, externalAssetBytes, flashSegments }) {
	const staticInternal = staticInternalUsage(idfSize);
	const flashBytes = bytes(memory?.flash?.sizeMiB * 1048576, 'board flash capacity');
	if (!flashBytes) throw new Error('Firmware size report requires board flash capacity');
	bytes(applicationBytes, 'application image'); bytes(externalAssetBytes, 'external assets');
	bytes(layout?.applicationBytes, 'application partition'); bytes(layout?.assetsBytes, 'asset partition');
	if (!Array.isArray(flashSegments) || !flashSegments.length) throw new Error('Firmware size report requires flash segments');
	const segments = flashSegments.map(item => ({ offset: bytes(item.offset, 'flash offset'), bytes: bytes(item.bytes, 'flash segment') }))
		.sort((a, b) => a.offset - b.offset);
	let end = 0, payloadBytes = 0;
	for (const segment of segments) {
		if (segment.offset < end || segment.offset + segment.bytes > flashBytes) throw new Error('Firmware flash segments overlap or exceed board flash');
		end = segment.offset + segment.bytes;
		payloadBytes += segment.bytes;
	}
	const matches = (offset, count) => segments.some(segment => segment.offset === offset && segment.bytes === count);
	if (!matches(layout.applicationOffset, applicationBytes)) throw new Error('Application image size disagrees with flash segments');
	if (externalAssetBytes && !matches(layout.assetsOffset, externalAssetBytes)) throw new Error('External asset size disagrees with flash segments');
	const psram = memory.psram ? { capacityBytes: bytes(memory.psram.sizeMiB * 1048576, 'board PSRAM capacity'),
		interface: memory.psram.interface, usedBytes: null, percent: null } : null;
	return {
		format: 'silicts-firmware-size-v1',
		flash: {
			application: usage(applicationBytes, layout.applicationBytes),
			assets: usage(externalAssetBytes, layout.assetsBytes),
			buildPayload: { ...usage(payloadBytes, flashBytes), segments },
		},
		ram: {
			staticInternal: { ...staticInternal, source: 'esp_idf_size', capacityBasis: 'linker-regions-alias-deduplicated' },
			psram,
			dynamicRuntime: { heapUsedBytes: null, stackUsedBytes: null },
		},
	};
}

export function formatFirmwareSizeReport(report) {
	const count = value => value.toLocaleString('en-US');
	const line = (label, value) => `${label}: ${count(value.usedBytes)} / ${count(value.capacityBytes)} bytes (${value.percent === null ? 'unknown' : value.percent.toFixed(2) + '%'})`;
	const psram = report.ram.psram;
	return [
		line('Application flash', report.flash.application),
		line('External assets', report.flash.assets),
		line('Build flash payload', report.flash.buildPayload) + ' (upload files; excludes gaps and existing storage)',
		line('Static internal RAM', report.ram.staticInternal) + ' (linker regions; runtime heap/stacks not measured)',
		psram ? `PSRAM: ${count(psram.capacityBytes)} bytes declared (${psram.interface}); usage requires runtime measurement` : 'PSRAM: not declared',
	].join('\n');
}
