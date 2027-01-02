// SilicTS board-selected memory configuration. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { firmwareBoard, firmwareConsole, validateEspMemoryProfile } from '../tools/firmware-boards.mjs';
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
	const base = await readFile(new URL('../platforms/esp-idf/sdkconfig.defaults', import.meta.url), 'utf8');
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

test('explicit boards without PSRAM use the internal heap and clear stale PSRAM choices', async () => {
	const selected = board('quad');
	delete selected.memory.psram;
	assert.equal(resolveBoardMemory(selected).psram, null);
	const base = await readFile(new URL('../platforms/esp-idf/sdkconfig.basic.defaults', import.meta.url), 'utf8');
	const previous = await readFile(new URL('../platforms/esp-idf/sdkconfig.defaults', import.meta.url), 'utf8');
	for (const defaults of [base, previous, config(board('quad'))]) {
		const settings = new Map(rows(mergeFirmwareSdkconfig(defaults, config(selected))));
		assert.equal(settings.get('CONFIG_SPIRAM'), 'n');
		assert.equal(settings.get('CONFIG_IDF_TARGET'), '"esp32s3"');
		assert.equal(settings.get('CONFIG_ESPTOOLPY_FLASHSIZE_16MB'), 'y');
		assert.ok(![...settings.keys()].some(key => key.startsWith('CONFIG_SPIRAM_') || key.includes('S32C1I')));
	}
	const good = { IDF_TARGET: 'esp32s3', SPIRAM: false };
	validateFirmwareMemoryConfig(good, selected);
	validateFirmwareMemoryConfig({ IDF_TARGET: 'esp32s3' }, selected);
	for (const patch of [{ IDF_TARGET: 'esp32' }, { SPIRAM_USE_MALLOC: true }, { SPIRAM_BOOT_INIT: true }, resolved('octal')])
		assert.throws(() => validateFirmwareMemoryConfig({ ...good, ...patch }, selected), /internal RAM only/);
});

test('internal-only builds identify incompatible reachable features and keep simple GPIO and ADC applications available', () => {
	const small = firmwareBoard('esp32c2');
	validateEspMemoryProfile(small, { gpio: true, peripherals: true }, { mode: 'aot' });
	validateEspMemoryProfile(small, { network: true, threading: true });
	assert.throws(() => validateEspMemoryProfile(small, { gui: true, network: true }), /no firmware support for display/);
	assert.throws(() => validateEspMemoryProfile(firmwareBoard('esp32h2'), { network: true }), /Wi-Fi/);
	const internal = structuredClone(firmwareBoard('ES3C28P'));
	delete internal.memory.psram;
	validateEspMemoryProfile(internal, { gui: true, network: true, threading: true, audio: true, filesystem: true }, { icache: '32k' });
	assert.throws(() => validateEspMemoryProfile(small, {}, { icache: '32k' }), /custom instruction cache/);
	assert.throws(() => validateEspMemoryProfile(small, {}, { mode: 'vm' }), /interpreter mode/);
	validateEspMemoryProfile(firmwareBoard('ES3C28P'), { gui: true, network: true });
});

test('ESP-IDF cores without PSRAM support keep their selected chip, flash and internal memory', () => {
	for (const chip of ['esp32', 'esp32s2', 'esp32c2', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32h2', 'esp32p4']) {
		const selected = structuredClone(firmwareBoard('uvm-' + chip + '-reference'));
		const settings = new Map(rows(config(selected)));
		assert.equal(settings.get('CONFIG_SPIRAM'), 'n');
		assert.equal(settings.get('CONFIG_IDF_TARGET'), JSON.stringify(chip));
		assert.equal(settings.get('CONFIG_ESPTOOLPY_FLASHSIZE_' + selected.memory.flash.sizeMiB + 'MB'), 'y');
		validateFirmwareMemoryConfig({ IDF_TARGET: chip }, selected);
		selected.memory.psram = { sizeMiB: 2, interface: 'quad' };
		assert.throws(() => config(selected), /internal RAM only/);
		assert.throws(() => validateFirmwareMemoryConfig(resolved('quad'), selected), /internal RAM only/);
	}
});
