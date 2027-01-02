// SilicTS board storage descriptions and resource validation. No license selected.
import { isDeepStrictEqual } from 'node:util';
import { resolveCore } from './cores.mjs';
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
	const drives = names.map(name => {
		if (!/^[a-z][a-z0-9_-]{0,15}$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) throw new Error(`Invalid drive name ${name}`);
		const item = defaults[name], prefix = `Drive ${name}`;
		own(item, ['type', 'filesystem', 'partition', 'connection'], ['type', 'filesystem'], prefix);
		if (item.type === 'directory') {
			if (board.chip !== 'desktop' || item.filesystem !== 'host' || item.partition || item.connection) throw new Error(`${prefix}: directory drives require the desktop host filesystem`);
			return { name, type: 'directory', filesystem: 'host' };
		}
		if (item.filesystem !== 'fatfs') throw new Error(`${prefix}: physical drives require fatfs`);
		if (!resolveCore(board.chip).features.storage) throw new Error(`${prefix}: unsupported storage device`);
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
		const frequencyHz = integer(connection.frequencyHz, 400000, 40000000, `${prefix} frequency`);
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
		if (kind !== 'sdmmc' || ![0, 1].includes(port) || !(item.type === 'emmc' ? [1, 4, 8] : [1, 4]).includes(connection.width)) throw new Error(`${prefix}: invalid SDMMC controller or bus width`);
		const keys = ['clk', 'cmd', ...Array.from({ length: connection.width }, (_, i) => `d${i}`)];
		own(connection.pins, keys, keys, `${prefix} pins`);
		const pins = {};
		for (const key of keys) pins[key] = pin(connection.pins[key], `${prefix} ${key}`, key === 'clk' ? 'output' : ['input', 'output']);
		return { name, type: item.type, filesystem: item.filesystem, connection: { kind, port, width: connection.width, pins, frequencyHz } };
	});
	if (supplied !== undefined && !isDeepStrictEqual(supplied, drives)) throw new Error('Storage metadata does not match the selected board drives');
	return drives;
}
