// SilicTS optional filesystem firmware descriptors. Project license not selected.
// Storage partitions never produce an image or an upload segment.
const reservedLabels = new Set(['nvs', 'phy_init', 'factory', 'uvm_assets']);
export function firmwareStorage(description, flashBytes) {
	const used = (description.nativeImports ?? []).some(binding => binding.name.startsWith('silicts.fs.'));
	return validateFirmwareStorage(used ? description.application?.drives ?? [] : [], flashBytes);
}
export function validateFirmwareStorage(drives, flashBytes = 8 * 1024 * 1024) {
	if (!Array.isArray(drives) || drives.length > 4) throw new Error('Firmware permits at most four filesystem drives');
	const names = new Set(), labels = new Set(reservedLabels), ranges = [];
	for (const drive of drives) {
		if (!drive || !/^[a-z][a-z0-9_-]{0,15}$/.test(drive.name) || names.has(drive.name)) throw new Error('Invalid firmware filesystem drive name');
		names.add(drive.name);
		if (drive.filesystem !== 'fatfs' || !['flash', 'sdcard', 'emmc'].includes(drive.type)) throw new Error('ESP32 filesystem drives require FATFS flash, SD card, or eMMC storage');
		if (drive.type === 'flash') {
			const p = drive.partition;
			if (!p || !/^[a-z][a-z0-9_]{0,15}$/.test(p.label) || labels.has(p.label)) throw new Error('Invalid or duplicate filesystem partition label');
			labels.add(p.label);
			if (!Number.isSafeInteger(p.offset) || !Number.isSafeInteger(p.size) || p.offset % 4096 || p.size % 4096 || p.size < 65536 || p.offset < 0x800000 || p.offset + p.size > flashBytes) throw new Error('Filesystem flash partitions must be aligned, fit the board flash, and start after the existing 8 MiB firmware layout');
			if (ranges.some(([start, end]) => p.offset < end && p.offset + p.size > start)) throw new Error('Filesystem flash partitions overlap');
			ranges.push([p.offset, p.offset + p.size]);
		} else {
			const c = drive.connection;
			if (!c || !['spi', 'sdmmc'].includes(c.kind) || (drive.type === 'emmc' && c.kind !== 'sdmmc')) throw new Error('Invalid filesystem drive connection');
			if (!(c.kind === 'spi' ? [2, 3].includes(c.port) && c.width === undefined : [0, 1].includes(c.port) && [1, 4, ...(drive.type === 'emmc' ? [8] : [])].includes(c.width))) throw new Error('Invalid filesystem controller or bus width');
			const pins = c.kind === 'spi' ? ['sck', 'mosi', 'miso', 'cs'] : ['clk', 'cmd', ...Array.from({ length: c.width }, (_, n) => `d${n}`)];
			if (!Number.isInteger(c.frequencyHz) || c.frequencyHz < 400000 || c.frequencyHz > 40000000 || pins.some(pin => !Number.isInteger(c.pins?.[pin]) || c.pins[pin] < 0 || c.pins[pin] > 48)) throw new Error('Invalid filesystem clock or pins');
		}
	}
	return structuredClone(drives);
}
export function firmwareStorageHeader(drives) {
	const entries = drives.map(drive => {
		const c = drive.connection;
		const kind = drive.type === 'flash' ? 1 : drive.type === 'emmc' ? 4 : c.kind === 'spi' ? 3 : 2;
		const pins = c?.kind === 'spi' ? ['sck', 'mosi', 'miso', 'cs'].map(p => c.pins[p]) : c ? ['clk', 'cmd', ...Array.from({ length: c.width }, (_, n) => `d${n}`)].map(p => c.pins[p]) : [];
		while (pins.length < 10) pins.push(-1);
		return `\t{${JSON.stringify(drive.name)},${JSON.stringify(drive.partition?.label ?? '')},${kind},${c?.port ?? 0},${c?.width ?? 0},${c?.frequencyHz ?? 0},{${pins.join(',')}}},`;
	});
	return `/* SilicTS generated verified filesystem drives; no application source is executed. */\n#define UVM_FS_DRIVE_COUNT ${drives.length}\nstatic const fs_config_t uvm_fs_config[UVM_FS_DRIVE_COUNT] = {\n${entries.join('\n')}\n};\n`;
}
export function firmwareStoragePartitionCsv(base, drives) {
	return base.trimEnd() + '\n' + drives.filter(d => d.type === 'flash').map(d => `${d.partition.label}, data, fat, 0x${d.partition.offset.toString(16)}, 0x${d.partition.size.toString(16)},\n`).join('');
}
