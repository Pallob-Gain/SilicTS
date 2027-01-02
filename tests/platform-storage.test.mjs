// SilicTS trusted storage driver selection. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { firmwareCores } from '../hardware/cores.mjs';
import { storageProfile } from '../hardware/storage.mjs';
import { firmwareStorageComponents, validateFirmwareStorage } from '../tools/firmware-storage.mjs';

test('storage requires core support and selects just the requested physical backends', () => {
	assert.deepEqual(firmwareStorageComponents('esp32s3', ['flash', 'sdspi']), {
		sources: ['uvm_filesystem.c'], requires: ['fatfs'], defines: ['UVM_FS_FLASH', 'UVM_FS_SDSPI'],
	});
	assert.throws(() => firmwareStorageComponents('esp32s3', ['toString']), /Unsupported .* backend/);
	const drive = { name: 'sd', type: 'sdcard', filesystem: 'fatfs', connection: {
		kind: 'spi', port: 2, frequencyHz: 400000, pins: { sck: 4, mosi: 5, miso: 6, cs: 7 },
	} };
	assert.deepEqual(validateFirmwareStorage([drive], undefined, 'esp32s3'), [drive]);
	for (const chip of ['esp32c3', 'imxrt1062', 'desktop']) {
		assert.deepEqual(validateFirmwareStorage([], undefined, chip), []);
		assert.throws(() => validateFirmwareStorage([drive], undefined, chip), /unsupported storage device/);
		assert.throws(() => firmwareStorageComponents(chip, ['sdspi']), /unsupported storage device/);
	}
});

test('only a trusted core can replace the platform storage profile and restrict available transports', async () => {
	const root = resolve(import.meta.dirname, '..'), out = join(root, 'out');
	mkdirSync(out, { recursive: true });
	const dir = mkdtempSync(join(out, 'storage-profile-'));
	try {
		const platforms = new Set(firmwareCores.map(core => `platforms/${core.platform}/platform.json`));
		for (const item of ['cores', 'hardware/cores.mjs', 'hardware/host.mjs', 'hardware/storage.mjs', 'hardware/chips', ...platforms])
			cpSync(join(root, item), join(dir, item), { recursive: true });
		const coreFile = join(dir, 'cores/espressif/esp32s3/core.json');
		const core = JSON.parse(readFileSync(coreFile, 'utf8'));
		writeFileSync(coreFile, JSON.stringify({ ...core, storageOverride: 'flash-only' }));
		const profile = { ...storageProfile('esp32s3'), id: 'flash-only', source: 'flash_worker.c', drivers: { flash: 'UVM_FS_FLASH' } };
		const profileFile = join(dir, 'platforms/esp-idf/storage/flash-only.json');
		mkdirSync(dirname(profileFile), { recursive: true });
		writeFileSync(profileFile, JSON.stringify(profile));
		const storage = await import(pathToFileURL(join(dir, 'hardware/storage.mjs')));
		assert.deepEqual(storage.storageProfile('esp32s3'), profile);
		const board = { chip: 'esp32s3', storageOverride: 'fatfs', drives: {
			sd: { type: 'sdcard', filesystem: 'fatfs', connection: { kind: 'spi' } },
		} };
		assert.throws(() => storage.resolveDrives(board, {}, {}), /unsupported storage device/);
		writeFileSync(profileFile, JSON.stringify({ ...profile, source: '../outside.c' }));
		assert.throws(() => storage.storageProfile('esp32s3'), /Invalid storage profile/);
	} finally {
		assert.equal(dirname(dir), out);
		rmSync(dir, { recursive: true, force: true });
	}
});
