// SilicTS build-time provider routing. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { coreBundleFiles } from '../tools/managed-core.mjs';
import { driverSnapshot, installDriverPackage, nativeDriver, resolveDriver } from '../hardware/drivers.mjs';
import { firmwareCores, nativePlatform } from '../hardware/cores.mjs';

const root = resolve(import.meta.dirname, '..');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
function scratch(t) {
	const dir = mkdtempSync(join(tmpdir(), 'silicts-drivers-'));
	t.after(() => {
		assert.equal(dirname(dir), resolve(tmpdir()));
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

test('device declarations have no chip, SDK, source paths or vendor packages', () => {
	const platform = nativePlatform('esp32s3');
	for (const core of firmwareCores.filter(core => core.vendor === 'espressif')) {
		assert.equal(nativePlatform(core), platform);
		assert.equal(core.platformSources, 'platforms/esp-idf');
	}
	for (const name of Object.keys(platform.drivers)) {
		const [kind, id] = name.split('.');
		const raw = read(join(root, 'hardware/drivers', kind, id, 'driver.json'));
		assert.equal(raw.format, 'silicts-driver-v2');
		assert.ok(raw.requires.includes(raw.transport));
		assert.doesNotMatch(JSON.stringify(raw), /esp32|esp-idf|esp-lcd|platforms|vendor|sources/);
		const selected = nativeDriver(kind, id, { chip: 'esp32s3' });
		assert.deepEqual(Object.keys(driverSnapshot(selected.driver).manifest.platforms), ['esp32s3']);
		for (const chip of ['esp32c3', 'imxrt1062', 'desktop'])
			assert.throws(() => nativeDriver(kind, id, { chip }), /no .* implementation/);
	}
});

test('a compatible core inherits one provider and overrides another without changing its sibling', async t => {
	const dir = scratch(t);
	for (const name of coreBundleFiles()) {
		const dest = join(dir, name);
		mkdirSync(dirname(dest), { recursive: true });
		copyFileSync(join(root, name), dest);
	}
	// An isolated future port, not an assertion of hardware support on C3.
	const chip = 'esp32c3', project = dir;
	const file = join(dir, 'cores/espressif', chip, 'core.json');
	const core = read(file);
	core.features.displayInterface = 'esp-lcd-spi-rgb565-v1';
	core.driverOverrides = { 'display.st7789': 'panel.json' };
	writeFileSync(file, JSON.stringify(core));
	const override = join(dirname(file), 'panel.json');
	const panel = { ...read(join(dir, 'platforms/esp-idf/drivers/display/st7789.json')), factory: 'custom_panel', symbols: ['custom_panel'] };
	writeFileSync(override, JSON.stringify(panel));
	const drivers = await import(pathToFileURL(join(dir, 'hardware/drivers.mjs')));
	const get = (id, target = chip) => drivers.nativeDriver('display', id, { chip: target, project });
	assert.equal(get('ili9341').native.factory, get('ili9341', 'esp32s3').native.factory);
	assert.deepEqual(Object.keys(get('ili9341').driver.platforms), [chip]);
	assert.equal(get('st7789').native.factory, 'custom_panel');
	assert.equal(get('st7789', 'esp32s3').native.factory, 'esp_lcd_new_panel_st7789');
	const hash = get('st7789').driver.sha256;
	writeFileSync(override, JSON.stringify({ ...panel, defines: ['PANEL_OPTION'] }));
	assert.notEqual(hash, get('st7789').driver.sha256);
	writeFileSync(override, JSON.stringify({ ...panel, sources: ['../outside.c'] }));
	assert.throws(() => get('st7789'), /escapes/);
	writeFileSync(override, JSON.stringify({ ...panel, interface: 'i2c-touch-v1' }));
	assert.throws(() => get('st7789'), /interface mismatch/);
	const display = join(dir, 'hardware/drivers/display/ili9341/driver.json');
	const device = read(display);
	device.requires.push('i2s');
	writeFileSync(display, JSON.stringify(device));
	assert.throws(() => get('ili9341'), /no esp32c3 implementation/);
	assert.ok(get('ili9341', 'esp32s3').native);
});

test('a project can package a portable implementation but never borrow a built-in by name', t => {
	const project = scratch(t), directory = join(project, 'panel');
	mkdirSync(directory);
	const file = join(directory, 'driver.json');
	const device = read(join(root, 'hardware/drivers/display/ili9341/driver.json'));
	writeFileSync(file, JSON.stringify(device));
	assert.throws(() => nativeDriver('display', file, { project }), /no esp32s3 implementation/);
	device.id = 'local-panel';
	device.portable = { contract: device.interface, interface: 'esp-lcd-spi-rgb565-v1',
		factory: 'local_panel', sources: ['panel.c'] };
	writeFileSync(file, JSON.stringify(device));
	writeFileSync(join(directory, 'panel.c'), '// local implementation\n');
	const installed = installDriverPackage(directory, { project });
	const selected = nativeDriver('display', device.id, { project });
	assert.equal(selected.driver.sha256, installed.sha256);
	assert.equal(selected.native.factory, 'local_panel');
	device.portable.sources = ['../outside.c'];
	writeFileSync(file, JSON.stringify(device));
	assert.throws(() => resolveDriver('display', file, { project }), /escapes/);
});
