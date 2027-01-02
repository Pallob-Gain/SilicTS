// SilicTS bounded reference flash layouts. Project license not selected.
import { validateFirmwareStorage } from './firmware-storage.mjs';
const layouts = Object.freeze({
	'compact-1536k': Object.freeze({ name: 'compact-1536k', applicationOffset: 0x10000, applicationBytes: 0x180000, assetsOffset: 0x190000, assetsBytes: 0x70000 }),
	'compact-3m': Object.freeze({ name: 'compact-3m', applicationOffset: 0x10000, applicationBytes: 0x300000, assetsOffset: 0x310000, assetsBytes: 0xf0000 }),
	'reference-3m': Object.freeze({ name: 'reference-3m', applicationOffset: 0x10000, applicationBytes: 0x300000, assetsOffset: 0x310000, assetsBytes: 0x4f0000 }),
	// Application/assets share the first 8 MiB; persistent storage never moves.
	'media-6m': Object.freeze({ name: 'media-6m', applicationOffset: 0x10000, applicationBytes: 0x600000, assetsOffset: 0x610000, assetsBytes: 0x1f0000 }),
	'network-4m': Object.freeze({ name: 'network-4m', applicationOffset: 0x10000, applicationBytes: 0x400000, assetsOffset: 0x410000, assetsBytes: 0x3f0000 }),
});
export function firmwareFlashLayout(name) {
	if (typeof name !== 'string' || !Object.hasOwn(layouts, name)) throw new Error(`Unknown reference firmware flash layout: ${name}`);
	return layouts[name];
}

export function selectFirmwareFlashLayout(features, { audioDecoders, flashSizeMiB } = {}) {
	if (flashSizeMiB === 2 || flashSizeMiB === 4) {
		if (features.network || (features.gui && audioDecoders?.codecs?.length))
			throw new Error(`Selected firmware features require more than ${flashSizeMiB} MiB flash`);
		return firmwareFlashLayout(flashSizeMiB === 2 ? 'compact-1536k' : 'compact-3m');
	}
	const media = features.gui && Boolean(audioDecoders?.codecs?.length);
	return firmwareFlashLayout(media ? 'media-6m' : features.network ? 'network-4m' : 'reference-3m');
}
export function validateFirmwareFlashSelection(name, features, selections = {}) {
	const actual = firmwareFlashLayout(name), expected = selectFirmwareFlashLayout(features, selections);
	if (actual.name !== expected.name) throw new Error('Flash layout disagrees with package networking/media features');
	return actual;
}

export function validateFirmwarePartitionLayout(bytes, name, storage = [], flashBytes = 8 * 1024 * 1024) {
	const layout = firmwareFlashLayout(name);
	if (layout.assetsOffset + layout.assetsBytes > flashBytes)
		throw new Error('Firmware partitions exceed the selected board flash capacity');
	const expected = new Map([
		['nvs', [1, 2, 0x9000, 0x6000]], ['phy_init', [1, 1, 0xf000, 0x1000]],
		['factory', [0, 0, layout.applicationOffset, layout.applicationBytes]],
		['uvm_assets', [1, 0x40, layout.assetsOffset, layout.assetsBytes]],
	]);
	for (const drive of validateFirmwareStorage(storage, flashBytes)) if (drive.type === 'flash') {
		const { label, offset, size } = drive.partition;
		expected.set(label, [1, 0x81, offset, size]);
	}
	const seen = new Set();
	for (let offset = 0; offset + 32 <= bytes.length; offset += 32) {
		const magic = bytes.readUInt16LE(offset);
		if (magic === 0xffff || magic === 0xebeb) break;
		if (magic !== 0x50aa) throw new Error('Invalid firmware partition table entry');
		const label = bytes.subarray(offset + 12, offset + 28).toString('ascii').split('\0')[0];
		const specification = expected.get(label);
		const actual = [bytes[offset + 2], bytes[offset + 3], bytes.readUInt32LE(offset + 4), bytes.readUInt32LE(offset + 8)];
		if (!specification || seen.has(label) || specification.some((value, index) => value !== actual[index]) || bytes.readUInt32LE(offset + 28) !== 0) {
			throw new Error(`Firmware partition table disagrees with ${layout.name} layout: ${label}`);
		}
		seen.add(label);
	}
	if (seen.size !== expected.size) throw new Error(`Firmware partition table is incomplete for ${layout.name}`);
}
