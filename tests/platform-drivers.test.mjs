// SilicTS build-time provider routing. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { coreBundleFiles } from '../tools/managed-core.mjs';
import { driverPolicy, driverSnapshot, installDriverPackage, nativeDriver, resolveDriver, validateDriverSnapshots } from '../hardware/drivers.mjs';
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
	assert.equal(platform.drivers, undefined);
	for (const name of ['display.ili9341', 'display.gc9a01', 'display.st7789', 'touch.cst816s', 'touch.ft6336g', 'audio.es8311']) {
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
	core.features.touchInterface = 'i2c-touch-v1';
	writeFileSync(file, JSON.stringify(core));
	const override = join(dirname(file), 'drivers/display/ili9341');
	mkdirSync(override, { recursive: true });
	const drivers = await import(pathToFileURL(join(dir, 'hardware/drivers.mjs')));
	const get = (id, target = chip) => drivers.nativeDriver('display', id, { chip: target, project });
	assert.deepEqual(get('gc9a01').native.sources, get('gc9a01', 'esp32s3').native.sources);
	assert.deepEqual(Object.keys(get('gc9a01').driver.platforms), [chip]);
	assert.equal(get('st7789').native.factory, 'esp_lcd_new_panel_st7789');
	// A broken override must not silently fall through to the platform.
	assert.throws(() => get('ili9341'), /Missing native driver source/);
	const source = join(override, 'panel.cpp');
	writeFileSync(source, '#include "uvm_panel_ili9341.h"\n');
	assert.throws(() => get('ili9341'), /Missing native driver header/);
	writeFileSync(join(override, 'uvm_panel_ili9341.h'), '#pragma once\n');
	const { driver, native } = get('ili9341');
	assert.deepEqual(native.sources.map(name => resolve(driver.baseDirectory, name)), [source]);
	const sibling = get('ili9341', 'esp32s3');
	assert.deepEqual(sibling.native.sources, ['ili9341.c']);
	writeFileSync(source, '// replacement implementation\n');
	assert.notEqual(driver.sha256, get('ili9341').driver.sha256);
	assert.equal(sibling.driver.sha256, get('ili9341', 'esp32s3').driver.sha256);
	// The same two device sources build with a test HAL instead of ESP-IDF.
	const hal = join(dirname(file), 'hal/i2c/silicts_touch.h');
	mkdirSync(dirname(hal), { recursive: true });
	const probe = [
		'int main(void) {',
		'    const uint8_t packet[TOUCH_REPORT_BYTES] = { 1, 0, 42, 0, 19 };',
		'    return !(touch_report_count(packet) == 1 && touch_report_x(packet) == 42 && touch_report_y(packet) == 19);',
		'}',
	].join('\n');
	writeFileSync(hal, probe);
	for (const id of ['ft6336g', 'cst816s']) {
		const select = () => drivers.nativeDriver('touch', id, { chip, project });
		const { driver, native } = select();
		assert.deepEqual(native.sources, [id + '.c']);
		assert.ok(driver.fileHashes.some(([name]) => resolve(driver.baseDirectory, name) === hal));
		assert.ok(!driver.fileHashes.some(([name]) => name.includes('esp-idf')));
		const exe = join(dir, id + (process.platform === 'win32' ? '.exe' : ''));
		const result = spawnSync(findClang(), ['-std=c11', ...driver.halDirectories.flatMap(name => ['-I', name]),
			...driver.halDefines.map(flag => '-D' + flag),
			join(driver.baseDirectory, native.sources[0]), '-o', exe], { windowsHide: true, encoding: 'utf8' });
		assert.equal(result.status, 0, String(result.error ?? result.stderr));
		assert.equal(spawnSync(exe, [], { windowsHide: true }).status, 0);
		writeFileSync(hal, probe + '\n// changed ' + id);
		assert.notEqual(driver.sha256, select().driver.sha256);
	}
	const display = join(dir, 'hardware/drivers/display/ili9341/driver.json');
	const device = read(display);
	device.requires.push('i2s');
	writeFileSync(display, JSON.stringify(device));
	assert.throws(() => get('ili9341'), /no esp32c3 implementation/);
	assert.ok(get('ili9341', 'esp32s3').native);
	device.interface = 'i2c-touch-report-v1';
	writeFileSync(display, JSON.stringify(device));
	assert.throws(() => get('ili9341', 'esp32s3'), /interface mismatch/);
});

test('an I2C driver compiles beside its only manifest in C or C++ without a vendor SDK', t => {
	const project = scratch(t), base = join(project, 'hardware/drivers/touch/sample');
	mkdirSync(base, { recursive: true });
	const device = { ...read(join(root, 'hardware/drivers/touch/ft6336g/driver.json')), id: 'sample', interface: 'i2c-touch-v1', profiling: false };
	writeFileSync(join(base, 'driver.json'), JSON.stringify(device));
	writeFileSync(join(base, 'sample.h'), [
		'#pragma once', '#include <stdint.h>', '#ifdef __cplusplus', 'extern "C" {', '#endif',
		'int32_t uvm_touch_open(uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, int32_t, int32_t, uint32_t, uint32_t, int32_t, uint32_t);',
		'int32_t uvm_touch_poll(uint32_t *, uint32_t *);', 'void uvm_touch_close(void);',
		'#ifdef __cplusplus', '}', '#endif',
	].join('\n'));
	const code = [
		'#include "sample.h"',
		'int32_t uvm_touch_open(uint32_t bus, uint32_t sda, uint32_t scl, uint32_t hz, uint32_t addr, int32_t rst, int32_t irq, uint32_t w, uint32_t h, int32_t rot, uint32_t flags) { return 0; }',
		'int32_t uvm_touch_poll(uint32_t *x, uint32_t *y) { *x = 3; *y = 4; return 1; }',
		'void uvm_touch_close(void) {}',
		'int main(void) { uint32_t x, y; return !(uvm_touch_poll(&x, &y) == 1 && x == 3 && y == 4); }',
	].join('\n');
	const get = () => nativeDriver('touch', 'sample', { project });
	for (const ext of ['c', 'cpp']) {
		const source = join(base, 'sample.' + ext);
		writeFileSync(source, code);
		const { driver, native } = get();
		assert.deepEqual(native.sources, ['sample.' + ext]);
		assert.deepEqual(native.includeDirectories, ['.']);
		assert.equal(driver.fileHashes.length, 2);
		const executable = join(project, 'sample-' + ext + (process.platform === 'win32' ? '.exe' : ''));
		const build = spawnSync(findClang(), [source, '-o', executable], { encoding: 'utf8', windowsHide: true });
		assert.equal(build.status, 0, String(build.error ?? build.stderr));
		assert.equal(spawnSync(executable, [], { windowsHide: true }).status, 0);
		writeFileSync(source, code + '\n// revised');
		assert.notEqual(get().driver.sha256, driver.sha256);
		if (ext === 'c') rmSync(source);
	}
	writeFileSync(join(base, 'sample.c'), code);
	assert.throws(get, /Ambiguous portable/);
});

test('an installed controller keeps its HAL fingerprint when the project moves', t => {
	const project = scratch(t), original = join(root, 'hardware/drivers/touch/ft6336g');
	const source = join(project, 'sensor');
	mkdirSync(source);
	for (const file of ['driver.json', 'ft6336g.c', 'ft6336g.h'])
		copyFileSync(join(original, file), join(source, file));
	const installed = installDriverPackage(source, { project });
	const { driver, native } = nativeDriver('touch', 'ft6336g', { project });
	assert.equal(driver.sha256, installed.sha256);
	assert.deepEqual(native.sources, ['ft6336g.c']);
	assert.deepEqual(driver.halDefines, native.targetDefines);
	assert.ok(driver.halDefines.includes('SILICTS_CHIP_ESP32S3=1'));
	assert.ok(driver.halDefines.includes('SILICTS_DETAIL_DRIVER_HEADER="i2c/silicts_touch.h"'));
	assert.ok(driver.fileHashes.some(([name]) => name === '@silicts/native/include/SilicTS.h'));
	assert.ok(driver.fileHashes.some(([name]) => name === '@silicts/platforms/esp-idf/hal/i2c/silicts_touch.h'));
	assert.ok(!JSON.stringify(driverSnapshot(driver)).includes(JSON.stringify(project).slice(1, -1)));
	const snapshot = driverSnapshot(driver);
	snapshot.manifest.platforms.esp32s3.targetDefines.push('SILICTS_CHIP_WRONG=1');
	assert.throws(() => validateDriverSnapshots([snapshot], [driverPolicy('touch', 'ft6336g', { project })], 'esp32s3'),
		/fingerprints changed/);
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
