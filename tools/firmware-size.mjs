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

// These are the linker layouts from the pinned ESP-IDF memory.ld.in and
// soc/soc.h. The two ESP32-S3 instruction-cache sizes share the same DRAM.
const s3 = {
	data: [0x3fc88000, 0x3fd00000], instruction: [0x40370000, 0x403e0000],
	heapStarts: ['_heap_low_start'],
	linkerLayouts: ['iram0_0_seg 40374000 57700', 'iram0_0_seg 40378000 53700']
		.map(iram => ['dram0_0_seg 3fc88000 53700', iram]),
};
function internalLayout(core) {
	const layout = core.id === defaultFirmwareCore.id ? s3 : core.memory?.internal;
	if (!layout?.data || !layout.heapStarts?.length || !layout.linkerLayouts?.length)
		throw new Error(`No verified internal RAM layout for ${core.id}`);
	return layout;
}

/** Each heap must begin at the same address in the map and its linked ELF. */
export function validateFirmwareMapEnd(map, symbols, core = defaultFirmwareCore) {
	for (const name of internalLayout(core).heapStarts) {
		const end = new RegExp(`^([\\da-f]+) \\w ${name}$`, 'im').exec(symbols);
		const mapped = new RegExp(`^\\s*0x([\\da-f]+)\\s+${name}\\b`, 'im').exec(map);
		if (!end || !mapped || parseInt(end[1], 16) !== parseInt(mapped[1], 16)) throw new Error('Linker map disagrees with the firmware ELF');
	}
}

// For a proven impossibility use the physical byte-addressable window, not
// just the static linker segments. Some bootloader SRAM is reclaimable.
// Subtract dedicated cache reservations where configured. Count aliased
// data/instructions only once, and exclude instruction-only RAM entirely.
export function internalDataCeiling({ regions: { dram, diram } }, config, core = defaultFirmwareCore) {
	const { data: [low, high], cacheSettings = [] } = internalLayout(core);
	const cache = cacheSettings.reduce((sum, key) => sum + bytes(Number(config[key] ?? 0), key), 0);
	return high - low - cache - dram.usedBytes - diram.usedBytes;
}

export function esp32s3DataCeiling(internal) {
	return internalDataCeiling(internal, {}, defaultFirmwareCore);
}

const entry = (name, address, size) => ({ name, address: parseInt(address, 16), size: parseInt(size, 16) });
function internalAddress(core) {
	const { data, instruction } = internalLayout(core);
	return ({ address }) => (address >= data[0] && address < data[1]) ||
		!!instruction && address >= instruction[0] && address < instruction[1];
}
const usedIn = (sections, inRam) => sections.filter(section => section.size && inRam(section));
const elfSections = (headers, inRam) => usedIn([...headers.matchAll(/^\s*\d+\s+(\S+)\s+([\da-f]+)\s+([\da-f]+)/gm)]
	.map(([, name, size, address]) => entry(name, address, size)), inRam);

/** The figures come from the memory table and the sections in the map. The table never changes, and the sections must be those of this ELF, as `objdump -h` prints them. */
export function validateFirmwareMapSections(map, headers, core = defaultFirmwareCore) {
	const inRam = internalAddress(core);
	const lines = map.split(/\r?\n/), at = title => lines.findIndex(line => line.trim() === title), start = at('Linker script and memory map');
	const table = lines.slice(at('Memory Configuration') + 1, start).map(line => /^(\S+) +0x([\da-f]+) +0x([\da-f]+)/.exec(line)).filter(Boolean)
		.map(([, ...item]) => entry(...item)).filter(inRam).map(({ name, address, size }) => [name, address.toString(16), size.toString(16)].join(' ')).sort();
	if (start < 0 || !internalLayout(core).linkerLayouts.some(layout => isDeepStrictEqual(table, layout)))
		throw new Error(`Linker map has another internal RAM than the ${core.name}`);
	// esp_idf_size reads every line with a name, an address and a size as a section when no file follows. A long name has its own line.
	const mapped = [];
	let name = '';
	for (const line of lines.slice(start + 1)) {
		if (line.trim() === 'Cross Reference Table') break;
		const alone = /^\s*(\S*)$/.exec(line), section = /^\s*(\S*) +0x([\da-f]+) +0x([\da-f]+)\s*$/.exec(line);
		if (section && section[1] !== '*fill*') mapped.push(entry(section[1] || name, section[2], section[3]));
		if (alone) [, name] = alone; else if (/0x[\da-f]+\s*0x[\da-f]/.test(line)) name = '';
	}
	const linked = elfSections(headers, inRam), sorted = sections => sections.sort((a, b) => a.address - b.address || (a.name < b.name ? -1 : 1));
	if (!linked.length || !isDeepStrictEqual(sorted(linked), sorted(usedIn(mapped, inRam)))) throw new Error('Linker map disagrees with the sections of the firmware ELF');
}

/** The size tool reads the map in its own way, so its sum must also be the sum of the ELF sections. It leaves out the padding sections. */
export function validateFirmwareInternalBytes(measured, headers, core = defaultFirmwareCore) {
	const sections = elfSections(headers, internalAddress(core));
	const { iramReservation, heapAlignment, data, instruction } = internalLayout(core);
	const linked = sections.reduce((total, { name, address, size }) => {
		if (/(?:dummy|\.text_end)$/.test(name)) return total;
		// Only a NOLOAD alignment gap before one of the declared heaps is padding.
		if (heapAlignment && Object.hasOwn(heapAlignment, name)) {
			const alignment = heapAlignment[name];
			if (size >= alignment || (address + size) % alignment !== 0)
				throw new Error('Invalid linker heap alignment padding');
			return total;
		}
		if (name === iramReservation) {
			// ESP-IDF reserves the same physical bytes in the data view of shared IRAM.
			const vectors = sections.find(section => section.name === '.iram0.vectors');
			const text = sections.find(section => section.name === '.iram0.text');
			if (!vectors || !text || vectors.address - instruction[0] !== address - data[0] ||
				text.address + text.size - vectors.address !== size)
				throw new Error('The internal RAM reservation disagrees with the linked IRAM sections');
			return total;
		}
		return total + size;
	}, 0);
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
		psram ? `PSRAM: ${count(psram.capacityBytes)} bytes declared (${psram.interface}); usage requires runtime measurement` : 'PSRAM: not declared (internal RAM only)',
	].join('\n');
}
