// SilicTS storage partition preservation and optional dependency tests. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { firmwareFeatures, firmwareComponents, validateFirmwareFeatures } from '../tools/firmware-features.mjs';
import { firmwareStorage, validateFirmwareStorage, firmwareStorageHeader, firmwareStoragePartitionCsv } from '../tools/firmware-storage.mjs';
import { firmwareFlashLayout, validateFirmwarePartitionLayout } from '../tools/firmware-layout.mjs';
import { prepareFlashSegments } from '../tools/upload-firmware.mjs';
import { validateFirmwareFilesystemConfig } from '../tools/firmware-config.mjs';
import { validateFirmwareHardware } from '../tools/firmware-validation.mjs';
import { validateHardwareConfig } from '../hardware/catalog.mjs';
const flash = { name: 'storage', type: 'flash', filesystem: 'fatfs', partition: { label: 'storage', offset: 0x800000, size: 0x200000 } };
const sd = { name: 'sd', type: 'sdcard', filesystem: 'fatfs', connection: { kind: 'sdmmc', port: 1, width: 4, frequencyHz: 20000000, pins: { clk: 38, cmd: 40, d0: 39, d1: 41, d2: 48, d3: 47 } } };
const description = { application: { drives: [flash, sd] }, nativeImports: [{ name: 'silicts.fs.mount' }] };
test('resolved FATFS configuration preserves portable filenames, bounded handles and wear levelling', () => {
	const config = { FATFS_LFN_HEAP: true, FATFS_MAX_LFN: 128, FATFS_API_ENCODING_UTF_8: true, FATFS_VOLUME_COUNT: 4, FATFS_FS_LOCK: 8, WL_SECTOR_SIZE: 4096 };
	assert.doesNotThrow(() => validateFirmwareFilesystemConfig(config, { filesystem: true }));
	assert.doesNotThrow(() => validateFirmwareFilesystemConfig({}, { filesystem: false }));
	for (const key of Object.keys(config)) assert.throws(() => validateFirmwareFilesystemConfig({ ...config, [key]: undefined }, { filesystem: true }), /Generated filesystem configuration/);
});
test('only reachable filesystem imports select FATFS and declared physical backends', () => {
	const enabled = firmwareFeatures(description), component = firmwareComponents(enabled);
	assert.equal(enabled.filesystem, true); assert.deepEqual(enabled.filesystemDrivers, ['flash', 'sdmmc']);
	assert.ok(component.sources.includes('uvm_filesystem.c')); assert.ok(component.requires.includes('fatfs'));
	assert.ok(component.defines.includes('UVM_FS_FLASH')); assert.ok(component.defines.includes('UVM_FS_SDMMC')); assert.ok(!component.defines.includes('UVM_FS_SDSPI'));
	assert.ok(!component.requires.includes('esp_lcd')); assert.ok(!component.requires.includes('esp_wifi'));
	const disabled = firmwareFeatures({ application: description.application }), omitted = firmwareComponents(disabled);
	assert.equal(disabled.filesystem, false); assert.deepEqual(disabled.filesystemDrivers, []); assert.ok(!omitted.requires.includes('fatfs')); assert.ok(!omitted.sources.includes('uvm_filesystem.c'));
	assert.deepEqual(firmwareStorage({ application: description.application }, 0x1000000), []);
	assert.throws(() => validateFirmwareFeatures({ ...enabled, filesystem: false }, description), /disagree/);
	assert.throws(() => validateFirmwareFeatures({ ...enabled, filesystemDrivers: ['flash'] }, description), /disagree/);
});
test('filesystem firmware requires the selected board drive table and reserves native pins/controllers', () => {
	const application = validateHardwareConfig({ target: 'hosyond-esp32s3-2.8cap', hardwareRequirements: ['drives'] });
	const packageInfo = { application, nativeImports: [{ name: 'silicts.fs.mount' }] };
	assert.doesNotThrow(() => validateFirmwareHardware(packageInfo, {}, 'usb'));
	assert.throws(() => validateFirmwareHardware({ ...packageInfo, application: { ...application, drives: [] } }, {}, 'usb'), /Storage metadata/);
	assert.throws(() => validateFirmwareHardware(packageInfo, { claimedPins: [38] }, 'usb'), /conflicts/);
	const custom = structuredClone(application); custom.drives[1].connection.pins.clk = 43;
	assert.throws(() => validateFirmwareHardware({ ...packageInfo, application: custom }, {}, 'uart'), /Storage metadata|console|conflict/);
});
test('flash filesystems occupy aligned unused board flash without relocating firmware or assets', () => {
	assert.deepEqual(firmwareStorage(description, 0x1000000), [flash, sd]);
	for (const partition of [{ ...flash.partition, offset: 0x7ff000 }, { ...flash.partition, offset: 0x800001 }, { ...flash.partition, size: 4096 }, { ...flash.partition, offset: 0xf00000 }, { ...flash.partition, label: 'uvm_assets' }]) assert.throws(() => validateFirmwareStorage([{ ...flash, partition }], 0x1000000));
	assert.throws(() => validateFirmwareStorage([flash], 0x800000), /fit the board flash/);
	assert.throws(() => validateFirmwareStorage([flash, { ...flash, name: 'second', partition: { ...flash.partition, label: 'second' } }], 0x1000000), /overlap/);
	assert.throws(() => validateFirmwareStorage([{ name: 'data', type: 'directory', filesystem: 'host' }], 0x1000000), /require FATFS/);
	assert.deepEqual(validateFirmwareStorage([sd], 0x800000), [sd]);
	for (const width of [0, -1, 3, 8, '4', null, Number.MAX_SAFE_INTEGER, Infinity]) {
		assert.throws(() => validateFirmwareStorage([{ ...sd, connection: { ...sd.connection, width } }], 0x1000000), /Invalid filesystem controller or bus width/);
	}
	const header = firmwareStorageHeader([flash, sd]);
	assert.match(header, /"sd","",2,1,4,20000000,\{38,40,39,41,48,47,-1,-1,-1,-1\}/);
	assert.equal(firmwareStoragePartitionCsv('factory,app,factory,0x10000,3M,\n', [flash, sd]), 'factory,app,factory,0x10000,3M,\nstorage, data, fat, 0x800000, 0x200000,\n');
});
function partitions(name = 'reference-3m') {
	const layout = firmwareFlashLayout(name);
	const entries = [['nvs', 1, 2, 0x9000, 0x6000], ['phy_init', 1, 1, 0xf000, 0x1000], ['factory', 0, 0, layout.applicationOffset, layout.applicationBytes], ['uvm_assets', 1, 0x40, layout.assetsOffset, layout.assetsBytes], ['storage', 1, 0x81, 0x800000, 0x200000]];
	const bytes = Buffer.alloc(entries.length * 32);
	entries.forEach(([name, type, subtype, offset, size], index) => { const at = index * 32; bytes.writeUInt16LE(0x50aa, at); bytes[at + 2] = type; bytes[at + 3] = subtype; bytes.writeUInt32LE(offset, at + 4); bytes.writeUInt32LE(size, at + 8); bytes.write(name, at + 12, 'ascii'); });
	return bytes;
}
test('uploads verify FAT partition declarations but never write filesystem data', async () => {
	for (const name of ['reference-3m', 'network-4m', 'media-6m']) assert.doesNotThrow(() => validateFirmwarePartitionLayout(partitions(name), name, [flash], 0x1000000));
	assert.throws(() => validateFirmwarePartitionLayout(partitions(), 'reference-3m'), /disagrees/);
	const parent = resolve('out'); await mkdir(parent, { recursive: true }); const directory = await mkdtemp(join(parent, 'filesystem-upload-test-'));
	try {
		const records = [[0, 'boot.bin', Buffer.from([1, 2, 3, 4])], [0x8000, 'partitions.bin', partitions()], [0x10000, 'app.bin', Buffer.from([5, 6, 7, 8])]];
		const merged = Buffer.alloc(0x10004, 255);
		for (const [offset, name, bytes] of records) { bytes.copy(merged, offset); await writeFile(join(directory, name), bytes); }
		const manifest = { format: 'uvm-firmware-v1', target: 'hosyond-esp32s3-2.8cap', hardware: 'hosyond-esp32s3-2.8cap', flashSizeMiB: 16, flashLayout: 'reference-3m', storage: [flash], flashFiles: records.map(([offset, file]) => ({ offset: `0x${offset.toString(16)}`, file })) };
		await writeFile(join(directory, 'firmware.json'), JSON.stringify(manifest)); await writeFile(join(directory, 'firmware-merged.bin'), merged);
		assert.deepEqual((await prepareFlashSegments(directory)).map(s => s.offset), [0, 0x8000, 0x10000]);
		manifest.flashFiles.push({ offset: '0x800000', file: 'storage.bin' }); await writeFile(join(directory, 'firmware.json'), JSON.stringify(manifest));
		await assert.rejects(prepareFlashSegments(directory), /Invalid or duplicate reference flash offset/);
	} finally { assert.equal(dirname(directory), parent); await rm(directory, { recursive: true, force: true }); }
});
