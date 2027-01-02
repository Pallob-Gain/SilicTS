// SilicTS host target selection and ABI checks. MIT licensed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareCores, firmwareCore, resolveCore, resolvePort } from '../hardware/cores.mjs';
import { loadChip } from '../hardware/board-packages.mjs';
import { createBoardPolicy, validateHardwareConfig } from '../hardware/catalog.mjs';
import { firmwareBoard } from '../tools/firmware-boards.mjs';
import { firmwareRustEnvironment } from '../tools/firmware.mjs';
import { asyncMemoryArgsFor } from '../tools/firmware-async-memory.mjs';
import { buildFlashArgs, validateConnectedBoard } from '../tools/upload-firmware.mjs';

test('core registration and public controller names agree with chip capabilities', () => {
	assert.equal(new Set(firmwareCores.map(c => c.id)).size, firmwareCores.length);
	for (const core of [...firmwareCores, resolveCore('desktop')]) {
		const chip = loadChip(core.id);
		assert.ok(Object.isFrozen(core));
		for (const kind of ['spi', 'i2c', 'uart']) {
			const aliases = core.ports[kind];
			assert.ok(Object.isFrozen(aliases));
			assert.deepEqual(new Set(Object.values(aliases)), new Set(chip[kind + 'Ports']));
			for (const [name, port] of Object.entries(aliases))
				assert.equal(resolvePort(core.id, kind, name), port);
		}
	}
});

test('board and package data cannot select an arbitrary core or executable', () => {
	assert.throws(() => firmwareCore('desktop'), /Unsupported firmware target/);
	for (const id of ['..', 'constructor', '__proto__', '../esp32s3', 'ESP32-S3', 'file:///core.mjs', undefined])
		assert.throws(() => resolveCore(id), /No supported SilicTS core/);
	const core = firmwareCore('esp32s3');
	assert.throws(() => { core.build.rustFlags.push('-Copt-level=0'); }, TypeError);
	const app = validateHardwareConfig({ target: 'ES3C28P' });
	assert.equal(firmwareBoard(app).chip, core.id);
	assert.throws(() => firmwareBoard({ ...app, chip: 'unregistered' }), /chip does not match board/);
	const boardPolicy = createBoardPolicy('ES3C28P', app);
	assert.throws(() => firmwareBoard({ ...app, boardPolicy, chip: 'unregistered' }), /No supported SilicTS core/);
	for (const name of ['I2C0', 'SPI0', 'SPI02', 'constructor', 'toString', 2, null])
		assert.throws(() => resolvePort(core.id, 'spi', name), /Invalid SPI port/);
});

test('ESP32-S3 retains the native ABI, PSRAM atomic flags and upload identity', () => {
	const core = firmwareCore('esp32s3');
	assert.deepEqual(core.numeric, { pointerBits: 32, softwareDouble: true });
	assert.deepEqual(asyncMemoryArgsFor(core), ['--async-memory', '--target-triple', 'xtensa-esp-elf']);
	assert.equal(core.build.rustTarget, 'xtensa-esp32s3-espidf');
	assert.equal(core.build.elfMachine, 94);
	const env = firmwareRustEnvironment({ RUSTFLAGS: '-Ctarget-feature=+s32c1i' }, { core });
	assert.match(env.RUSTFLAGS, /-Ctarget-feature=-s32c1i$/);
	const internal = firmwareRustEnvironment({}, { core, psram: false });
	assert.doesNotMatch(internal.RUSTFLAGS, /-s32c1i/);
	assert.equal(buildFlashArgs({ port: 'COM3', baud: 115200 }, [], core)[3], core.id);
	for (const model of ['ESP32', 'ESP32-S2', 'ESP32-S3X', 'ESP32-S3-WRONG'])
		assert.throws(() => validateConnectedBoard('Chip is ' + model + '\nDetected flash size: 16MB', 'ES3C28P'), /did not report/);
});
