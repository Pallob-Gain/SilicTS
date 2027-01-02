// SilicTS board storage descriptions and resource validation. No license selected.
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativePlatform, resolveCore } from './cores.mjs';

// A trusted core can select a different worker profile within its platform.
// Board and package metadata can select only physical drives and connections.
export function storageProfile(chipId) {
	const core = resolveCore(chipId);
	if (core.features.storage !== true) throw new Error(`${core.id}: unsupported storage device`);
	const platform = nativePlatform(core);
	const id = Object.hasOwn(core, 'storageOverride') ? core.storageOverride : platform?.storage;
	if (!platform || typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id))
		throw new Error(`Invalid storage profile for ${core.id}`);
	const profile = JSON.parse(readFileSync(join(platform.directory, 'storage', id + '.json'), 'utf8'));
	const { source, requires, drivers, sdmmcPorts, minFrequencyHz, maxFrequencyHz } = profile;
	if (profile.format !== 'silicts-storage-v1' || profile.id !== id || profile.filesystem !== 'fatfs' ||
		typeof source !== 'string' || !/^[a-zA-Z_][a-zA-Z_0-9]*\.c(pp)?$/.test(source) ||
		!Array.isArray(requires) || !requires.every(name => typeof name === 'string' && /^[a-zA-Z_][a-zA-Z_0-9-]*$/.test(name)) ||
		!drivers || typeof drivers !== 'object' || !Object.keys(drivers).length ||
		!Object.entries(drivers).every(([key, flag]) => ['flash', 'sdspi', 'sdmmc'].includes(key) && typeof flag === 'string' && /^UVM_FS_[A-Z0-9_]+$/.test(flag)) ||
		!Array.isArray(sdmmcPorts) || !sdmmcPorts.every(port => Number.isInteger(port) && port >= 0 && port <= 255) ||
		!Number.isInteger(minFrequencyHz) || minFrequencyHz <= 0 || !Number.isInteger(maxFrequencyHz) ||
		maxFrequencyHz < minFrequencyHz || maxFrequencyHz > 0xffffffff)
		throw new Error(`Invalid storage profile ${platform.id}/${id}`);
	return profile;
}

export function storageDriver(drive) {
	if (drive.type !== 'sdcard' && drive.type !== 'emmc') return drive.type;
	return drive.connection?.kind === 'spi' ? 'sdspi' : 'sdmmc';
}

const own = (value, allowed, required, label) => {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
	for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}: unknown property ${key}`);
	for (const key of required) if (!Object.hasOwn(value, key)) throw new Error(`${label}: missing ${key}`);
};
const integer = (value, min, max, label) => {
	if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
	return value;
};
/** Only linked filesystem operations activate these otherwise passive board descriptions. */
export function resolveDrives(board, chip, { pin, ports }, supplied) {
	const defaults = board.drives ?? {};
	if (typeof defaults !== 'object' || Array.isArray(defaults)) throw new Error('Board drives must be a named object');
	const names = Object.keys(defaults);
	if (names.length > 4) throw new Error('At most four board drives are supported');
	const partitions = [], labels = new Set();
	let profile;
	const drives = names.map(name => {
		if (!/^[a-z][a-z0-9_-]{0,15}$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) throw new Error(`Invalid drive name ${name}`);
		const item = defaults[name], prefix = `Drive ${name}`;
		own(item, ['type', 'filesystem', 'partition', 'connection'], ['type', 'filesystem'], prefix);
		if (item.type === 'directory') {
			if (board.chip !== 'desktop' || item.filesystem !== 'host' || item.partition || item.connection) throw new Error(`${prefix}: directory drives require the desktop host filesystem`);
			return { name, type: 'directory', filesystem: 'host' };
		}
		profile ??= storageProfile(board.chip);
		if (item.filesystem !== profile.filesystem) throw new Error(`${prefix}: physical drives require fatfs`);
		if (!Object.hasOwn(profile.drivers, storageDriver(item))) throw new Error(`${prefix}: unsupported storage device`);
		if (item.type === 'flash') {
			if (item.connection) throw new Error(`${prefix}: flash requires a local partition`);
			own(item.partition, ['label', 'offset', 'size'], ['label', 'offset', 'size'], `${prefix} partition`);
			const { label, offset, size } = item.partition;
			if (!/^[a-z][a-z0-9_]{0,15}$/.test(label) || ['nvs', 'phy_init', 'factory', 'uvm_assets'].includes(label) || labels.has(label)) throw new Error(`${prefix}: invalid or duplicate partition label`);
			labels.add(label);
			// Existing firmware/assets layouts occupy the first 8 MiB. Preserve them.
			integer(offset, 0x800000, 0x1000000, `${prefix} offset`);
			integer(size, 0x10000, 0x800000, `${prefix} size`);
			if (offset % 4096 || size % 4096 || offset + size > (board.memory?.flash?.sizeMiB ?? board.firmware?.flashSizeMiB ?? 8) * 1048576) throw new Error(`${prefix}: partition must be 4 KiB aligned and fit flash after the existing 8 MiB layout`);
			if (partitions.some(other => offset < other.offset + other.size && other.offset < offset + size)) throw new Error(`${prefix}: flash partitions overlap`);
			partitions.push({ offset, size });
			return { name, type: item.type, filesystem: item.filesystem, partition: { label, offset, size } };
		}
		if (!['sdcard', 'emmc'].includes(item.type) || item.partition) throw new Error(`${prefix}: unsupported storage device`);
		const connection = item.connection;
		own(connection, ['kind', 'port', 'width', 'frequencyHz', 'pins'], ['kind', 'port', 'frequencyHz', 'pins'], `${prefix} connection`);
		const frequencyHz = integer(connection.frequencyHz, profile.minFrequencyHz, profile.maxFrequencyHz, `${prefix} frequency`);
		const port = connection.port, kind = connection.kind;
		const portKey = `${kind}${port}`;
		if (ports.has(portKey)) throw new Error(`${prefix}: controller ${portKey} is already used`);
		ports.add(portKey);
		if (kind === 'spi') {
			if (item.type !== 'sdcard' || !chip.spiPorts.includes(port) || connection.width !== undefined) throw new Error(`${prefix}: invalid SD SPI controller`);
			own(connection.pins, ['sck', 'mosi', 'miso', 'cs'], ['sck', 'mosi', 'miso', 'cs'], `${prefix} pins`);
			const pins = {};
			for (const key of ['sck', 'mosi', 'miso', 'cs']) pins[key] = pin(connection.pins[key], `${prefix} ${key}`, key === 'miso' ? ['input', 'spi'] : key === 'cs' ? 'output' : ['output', 'spi']);
			return { name, type: item.type, filesystem: item.filesystem, connection: { kind, port, pins, frequencyHz } };
		}
		if (kind !== 'sdmmc' || !profile.sdmmcPorts.includes(port) || !(item.type === 'emmc' ? [1, 4, 8] : [1, 4]).includes(connection.width)) throw new Error(`${prefix}: invalid SDMMC controller or bus width`);
		const keys = ['clk', 'cmd', ...Array.from({ length: connection.width }, (_, i) => `d${i}`)];
		own(connection.pins, keys, keys, `${prefix} pins`);
		const pins = {};
		for (const key of keys) pins[key] = pin(connection.pins[key], `${prefix} ${key}`, key === 'clk' ? 'output' : ['input', 'output']);
		return { name, type: item.type, filesystem: item.filesystem, connection: { kind, port, width: connection.width, pins, frequencyHz } };
	});
	if (supplied !== undefined && !isDeepStrictEqual(supplied, drives)) throw new Error('Storage metadata does not match the selected board drives');
	return drives;
}
