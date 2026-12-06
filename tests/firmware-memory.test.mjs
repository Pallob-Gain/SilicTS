// SilicTS board-selected memory configuration. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { firmwareBoard, firmwareConsole } from '../tools/firmware-boards.mjs';
import { firmwareBoardSdkconfig, mergeFirmwareSdkconfig, validateFirmwareMemoryConfig } from '../tools/firmware-config.mjs';
import { resolveBoardMemory } from '../hardware/board-packages.mjs';

function board(interfaceName) {
	const value = structuredClone(firmwareBoard('ES3C28P'));
	value.memory = { flash: { sizeMiB: 16 }, psram: { sizeMiB: interfaceName === 'quad' ? 2 : 8, interface: interfaceName } };
	return value;
}
function config(value) {
	return firmwareBoardSdkconfig(value, firmwareConsole('uart', value));
}
function rows(text) {
	return [...text.matchAll(/^(CONFIG_[A-Z0-9_]+)=(.*)$/gm)].map(([, key, value]) => [key, value]);
}
function resolved(interfaceName) {
	return {
		SPIRAM: true, SPIRAM_USE_MALLOC: true, STDATOMIC_S32C1I_SPIRAM_WORKAROUND: true,
		SPIRAM_MODE_QUAD: interfaceName === 'quad', SPIRAM_MODE_OCT: interfaceName === 'octal',
		SPIRAM_TYPE_AUTO: true, SPIRAM_SPEED_80M: true,
	};
}

test('board PSRAM selects exactly one interface independently from quad flash', async () => {
	const base = await readFile(new URL('../platforms/esp32s3/sdkconfig.defaults', import.meta.url), 'utf8');
	for (const mode of ['quad', 'octal']) {
		const selected = board(mode);
		const settings = new Map(rows(mergeFirmwareSdkconfig(base, config(selected))));
		assert.equal(settings.get('CONFIG_SPIRAM_MODE_QUAD'), mode === 'quad' ? 'y' : 'n');
		assert.equal(settings.get('CONFIG_SPIRAM_MODE_OCT'), mode === 'octal' ? 'y' : 'n');
		assert.equal(settings.get('CONFIG_ESPTOOLPY_FLASHMODE_QIO'), 'y');
		assert.equal(settings.get('CONFIG_ESPTOOLPY_FLASHSIZE_16MB'), 'y');
		assert.equal(settings.get('CONFIG_SPIRAM_SPEED_80M'), 'y');
		assert.equal(settings.get('CONFIG_SPIRAM_TYPE_AUTO'), 'y');
		assert.equal(settings.get('CONFIG_STDATOMIC_S32C1I_SPIRAM_WORKAROUND'), 'y');
		validateFirmwareMemoryConfig(resolved(mode), selected);
	}
});

test('switching PSRAM modes replaces stale choices in both directions', () => {
	for (const [oldMode, newMode] of [['quad', 'octal'], ['octal', 'quad']]) {
		const old = config(board(oldMode)) + '\nCONFIG_SPIRAM_TYPE_ESPPSRAM16=y\nCONFIG_SPIRAM_SPEED_40M=y\n';
		const merged = rows(mergeFirmwareSdkconfig(old, config(board(newMode))));
		const settings = new Map(merged);
		assert.equal(settings.size, merged.length, 'all overridden keys occur only once');
		assert.equal(settings.get('CONFIG_SPIRAM_MODE_QUAD'), newMode === 'quad' ? 'y' : 'n');
		assert.equal(settings.get('CONFIG_SPIRAM_MODE_OCT'), newMode === 'octal' ? 'y' : 'n');
		for (const key of ['SPIRAM_TYPE_ESPPSRAM16', 'SPIRAM_TYPE_ESPPSRAM32', 'SPIRAM_TYPE_ESPPSRAM64', 'SPIRAM_SPEED_40M', 'SPIRAM_SPEED_120M']) {
			assert.equal(settings.get('CONFIG_' + key), 'n');
		}
	}
});

test('resolved PSRAM rejects incorrect or simultaneously enabled interfaces', () => {
	for (const mode of ['quad', 'octal']) {
		const selected = board(mode), good = resolved(mode);
		assert.throws(() => validateFirmwareMemoryConfig(resolved(mode === 'quad' ? 'octal' : 'quad'), selected), /wrong interface/);
		assert.throws(() => validateFirmwareMemoryConfig({ ...good, SPIRAM_MODE_OCT: true, SPIRAM_MODE_QUAD: true }, selected), /wrong interface/);
		for (const key of ['SPIRAM', 'SPIRAM_USE_MALLOC', mode === 'quad' ? 'SPIRAM_MODE_QUAD' : 'SPIRAM_MODE_OCT']) {
			assert.throws(() => validateFirmwareMemoryConfig({ ...good, [key]: false }, selected), /omitted board PSRAM/);
		}
		assert.throws(() => validateFirmwareMemoryConfig({ ...good, STDATOMIC_S32C1I_SPIRAM_WORKAROUND: false }, selected), /atomic/);
		for (const changes of [{ SPIRAM_TYPE_AUTO: false }, { SPIRAM_TYPE_ESPPSRAM16: true }, { SPIRAM_SPEED_80M: false }, { SPIRAM_SPEED_40M: true }, { SPIRAM_SPEED_120M: true }]) {
			assert.throws(() => validateFirmwareMemoryConfig({ ...good, ...changes }, selected), /auto-detect PSRAM capacity at 80 MHz/);
		}
	}
});

test('existing board memory and legacy firmware descriptions retain octal 8 MiB', () => {
	for (const id of ['ES3C28P', 'hosyond-esp32s3-2.8cap', 'uvm-esp32s3-reference']) {
		const selected = firmwareBoard(id), legacy = structuredClone(selected);
		delete legacy.memory;
		assert.deepEqual(resolveBoardMemory(selected), resolveBoardMemory(legacy));
		assert.deepEqual(resolveBoardMemory(selected).psram, { sizeMiB: 8, interface: 'octal' });
		assert.equal(config(selected), config(legacy));
	}
});

test('explicit boards without PSRAM do not silently get legacy octal defaults', () => {
	const selected = board('quad');
	delete selected.memory.psram;
	assert.equal(resolveBoardMemory(selected).psram, null);
	assert.throws(() => config(selected), /requires declared PSRAM/);
	assert.throws(() => validateFirmwareMemoryConfig(resolved('octal'), selected), /requires declared PSRAM/);
});
