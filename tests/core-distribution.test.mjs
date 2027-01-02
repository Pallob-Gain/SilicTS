// SilicTS chip core discovery and distribution. MIT licensed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { driverPolicy, nativeDriver } from '../hardware/drivers.mjs';
import { firmwareCores } from '../hardware/cores.mjs';
import { coreBundleFiles, inspectCore, listCores, platformBundleFiles } from '../tools/managed-core.mjs';
import { selectCore } from '../tools/managed-build.mjs';
import { toolchainId } from '../tools/toolchain-paths.mjs';

test('standalone core inventory includes the registry, descriptors, resolvers and platform locks', () => {
	const inventory = new Set(coreBundleFiles());
	assert.ok(inventory.has('hardware/cores.mjs'));
	for (const core of firmwareCores) {
		assert.ok(inventory.has('platforms/' + core.platform + '/platform.json'));
		const base = 'cores/' + core.vendor + '/' + core.id;
		assert.ok(inventory.has(base + '/core.json'));
		assert.ok(inventory.has(base + '/peripherals.mjs'));
		if (core.resolveExternalRam) assert.ok(inventory.has(base + '/memory.mjs'));
		if (core.build.backend === 'teensy') assert.ok(inventory.has(core.platformSources + '/lowering.mjs'));
		assert.ok(inventory.has(core.build.backend === 'teensy' ? 'tools/setup-teensy.mjs' : core.platformSources + '/Cargo.lock'));
	}
	for (const header of ['i2c/uvm_i2c.h', 'spi/uvm_spi_hosts.h', 'adc/uvm_adc_config.h', 'i2s/uvm_audio_driver.h'])
		assert.ok(inventory.has('platforms/esp-idf/hal/' + header), header);
	for (const path of inventory) assert.ok(existsSync(join(import.meta.dirname, '..', path)), path);
});

test('an isolated engine resolves platform drivers and storage with the checkout fingerprints', async t => {
	const root = join(import.meta.dirname, '..');
	const stage = mkdtempSync(join(tmpdir(), 'SilicTS platform '));
	t.after(() => rmSync(stage, { recursive: true, force: true }));
	const files = platformBundleFiles();
	for (const path of coreBundleFiles(files)) {
		const target = join(stage, path);
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(join(root, path), target);
	}
	const bundled = await import(pathToFileURL(join(stage, 'hardware/drivers.mjs')));
	const { storageProfile } = await import(pathToFileURL(join(stage, 'hardware/storage.mjs')));
	assert.equal(storageProfile('esp32s3').id, 'fatfs');
	const options = { chip: 'esp32s3', project: stage };
	for (const [kind, id] of [['display', 'gc9a01'], ['touch', 'cst816s'], ['audio', 'es8311'],
		['display', 'ili9341'], ['touch', 'ft6336g'], ['display', 'st7789']]) {
		const { driver } = bundled.nativeDriver(kind, id, options);
		const manifest = join(root, 'hardware/drivers', kind, id, 'driver.json');
		const original = nativeDriver(kind, manifest, options).driver;
		assert.equal(driver.sha256, original.sha256, id);
		assert.deepEqual(driver.fileHashes, original.fileHashes, id);
		for (const [input, hash] of driver.fileHashes) {
			const path = relative(stage, join(driver.baseDirectory, input)).split(sep).join('/');
			assert.equal(files.get(path), hash, path);
		}
	}
	for (const chip of ['esp32c3', 'imxrt1062']) {
		const driver = bundled.resolveDriver('audio', 'es8311', { ...options, chip });
		assert.equal(bundled.nativeDriverPlatform(driver, chip), undefined);
	}
	assert.equal([...files.keys()].some(name => /^(?:platforms|cores)\/.*\/drivers\/.*\.json$/.test(name)), false);
	for (const id of ['ssd1306', 'virtual']) {
		const file = join(root, 'hardware/drivers/display', id, 'driver.json');
		assert.deepEqual(bundled.driverPolicy('display', id, options), driverPolicy('display', file, options));
	}
	for (const file of ['LICENSE', 'NOTICE.md', 'gc9a01.c']) {
		assert.match(files.get('hardware/drivers/display/gc9a01/' + file), /^[a-f0-9]{64}$/);
	}
	assert.equal(files.has('hardware/drivers/touch/cst816s/README.md'), false);
});

test('registered firmware has one managed inventory entry per chip and retains the shared S3 cache', async () => {
	const environment = { SILICTS_HOME: join(tmpdir(), 'SilicTS core ' + randomUUID()) };
	const listed = await listCores({ environment });
	assert.deepEqual(listed.map(({ id, name }) => ({ id, name })), firmwareCores.map(({ id, name }) => ({ id, name })));
	assert.equal(new Set(listed.map(item => item.id)).size, listed.length);
	const s3 = await inspectCore('esp32s3', { environment });
	assert.deepEqual(s3, listed.find(item => item.id === 'esp32s3'));
	assert.equal(s3.toolchainId, toolchainId);
	assert.equal(s3.directory, join(environment.SILICTS_HOME, 'data', 'packages', 's3-' + toolchainId.slice(0, 16)));
	assert.equal(existsSync(environment.SILICTS_HOME), false);
});

test('desktop targets and unregistered chips cannot select or probe a toolchain', async () => {
	const environment = { SILICTS_HOME: 'invalid-relative-cache' };
	for (const chip of ['desktop', 'unregistered-chip', '../esp32s3', 'constructor', '__proto__']) {
		assert.equal(await inspectCore(chip, { environment }), undefined);
		await assert.rejects(selectCore('ES3C28P', chip), { diagnosticCode: 'SIL1503' });
	}
});
