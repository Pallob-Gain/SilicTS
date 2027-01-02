// SilicTS build-host core and driver selection. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { relative, resolve, sep } from 'node:path';
import { createBoardPolicy, resolveTarget, validateHardwareConfig } from '../hardware/catalog.mjs';
import { driverSnapshot, driverSymbolCatalog, nativeDriver, nativeDriverPlatform,
	selectedDriverHeader, validateDriverSnapshots } from '../hardware/drivers.mjs';
import { firmwareComponents, firmwareDriverPackages, firmwareFeatures } from '../tools/firmware-features.mjs';
import { firmwareAudioHeader, firmwareAudioSelection, validateFirmwareAudioSelection } from '../tools/firmware-audio.mjs';
import { firmwareCxxPolicy } from '../tools/firmware-cxx.mjs';
import { validateFirmwareDriverSymbols } from '../tools/firmware-symbols.mjs';

function es3c28p() {
	const board = resolveTarget('ES3C28P');
	const application = validateHardwareConfig({ target: board.id, display: { rotation: undefined }, touch: {},
		hardwareRequirements: ['audio', 'drives'] });
	const description = { application, nativeImports: [{ name: 'silicts.audio.open', version: 1 }] };
	const features = firmwareFeatures(description);
	const policies = createBoardPolicy(board, application).drivers;
	const options = { chip: application.chip, policies };
	const packages = firmwareDriverPackages(features, options);
	const snapshots = packages.map(({ driver }) => driverSnapshot(driver));
	return { board, description, features, options, packages, snapshots };
}

test('ES3C28P keeps the same driver inputs, source order and generated headers', () => {
	const { board, description, features, options, packages, snapshots } = es3c28p();
	assert.deepEqual(packages.map(({ driver }) => driver.id), ['ili9341', 'ft6336g', 'es8311']);
	for (const { driver, native } of packages) assert.equal(native, driver.platforms.esp32s3);
	assert.deepEqual(validateDriverSnapshots(snapshots, options.policies, options.chip), snapshots);
	const components = firmwareComponents(features, options);
	assert.deepEqual(components, firmwareComponents(features));
	const drivers = resolve(import.meta.dirname, '..');
	assert.deepEqual(components.sources.filter(source => /ili9341|ft6336|es8311/.test(source))
		.map(file => relative(drivers, file).split(sep).join('/')), [
		'hardware/drivers/display/ili9341/ili9341.c', 'hardware/drivers/touch/ft6336g/ft6336g.c',
		'platforms/esp-idf/drivers/audio/es8311/uvm_audio_es8311.c',
	]);
	assert.equal(selectedDriverHeader(packages[0], board), selectedDriverHeader(nativeDriver('display', 'ili9341'), board));
	const selection = firmwareAudioSelection(description);
	const header = firmwareAudioHeader(description.application.audio, packages[2], selection);
	assert.deepEqual(validateFirmwareAudioSelection(selection, description, {}, header, snapshots), selection);
	assert.equal(firmwareCxxPolicy({ chip: options.chip, driverPackages: snapshots }).exceptions, false);
});

test('desktop simulation cannot acquire native drivers from ESP32-S3 packages or snapshots', () => {
	const { description, features, options, packages, snapshots } = es3c28p();
	const chip = 'desktop';
	assert.deepEqual(driverSymbolCatalog({ chip }), []);
	assert.throws(() => firmwareDriverPackages(features, { chip }), /no desktop implementation/);
	assert.throws(() => validateDriverSnapshots(snapshots, options.policies, chip), /driver interface/);
	assert.throws(() => validateFirmwareDriverSymbols('', features, { chip, driverSnapshots: snapshots }),
		/Missing frozen driver implementation/);
	const selection = firmwareAudioSelection(description);
	const header = firmwareAudioHeader(description.application.audio, packages[2], selection);
	description.application.chip = chip;
	assert.throws(() => validateFirmwareAudioSelection(selection, description, {}, header, snapshots), /audio configuration/);
	assert.equal(firmwareCxxPolicy({ chip, driverPackages: snapshots }).exceptions, true);
});

test('only a trusted core and an own driver platform entry can supply native code', () => {
	const { driver, native } = nativeDriver('touch', 'ft6336g', { chip: 'esp32s3' });
	const platforms = { desktop: native, null: native, esp32s3: { ...native, interface: 'i2s-codec-v1' } };
	assert.equal(nativeDriverPlatform({ ...driver, platforms }, 'desktop'), undefined);
	assert.equal(nativeDriverPlatform({ ...driver, platforms }, 'esp32s3'), undefined);
	assert.equal(nativeDriverPlatform({ ...driver, platforms: Object.create(driver.platforms) }, 'esp32s3'), undefined);
	for (const chip of ['../esp32s3', 'constructor', { id: 'esp32s3' }, null])
		assert.throws(() => nativeDriverPlatform(driver, chip), /core for chip/);
});

test('desktop storage uses host directories and rejects physical board wiring', () => {
	const desktop = resolveTarget('desktop');
	const physical = resolveTarget('ES3C28P');
	const config = target => validateHardwareConfig({ target, hardwareRequirements: ['drives'] });
	assert.deepEqual(config(desktop).drives, [{ name: 'flash', type: 'directory', filesystem: 'host' }]);
	for (const drive of Object.values(physical.drives))
		assert.throws(() => config({ ...desktop, drives: { flash: drive } }), /unsupported storage device/);
});
