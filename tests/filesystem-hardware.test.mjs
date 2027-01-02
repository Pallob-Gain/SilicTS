// SilicTS storage metadata and feature isolation. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { packageSections } from './package-sections.mjs';
import { resolveTarget, validateHardwareConfig, CHIP_PROFILES } from '../hardware/catalog.mjs';
import { resolveDrives } from '../hardware/storage.mjs';
import { firmwareFeatures, firmwareComponents } from '../tools/firmware-features.mjs';
const root = resolve(import.meta.dirname, '..'), output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const hosyond = 'hosyond-esp32s3-2.8cap';
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'filesystem-hardware-')); });
after(() => { assert.equal(dirname(directory), output); rmSync(directory, { recursive: true, force: true }); });
function compile(source, target = hosyond) {
	return compileSource(source, { fileName: join(directory, 'main.ts'), target });
}
function inspect(binary, reject) {
	const file = join(directory, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file, '--inspect'], { cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true });
	assert.equal(result.error, undefined);
	if (reject) { assert.notEqual(result.status, 0); assert.match(result.stderr + result.stdout, reject); return; }
	assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
}
function checksum(binary) { binary.writeUInt32LE(binary.length - 16, 8); binary.writeUInt32LE(crc32(binary.subarray(16)), 12); return binary; }

test('linked filesystem gets board drives independently of GUI and networking', () => {
	const binary = compile("import {mount} from '@silicts/fs'; await mount('flash');");
	assert.equal(binary.toString('ascii', 0, 4), 'UVMe'); assert.equal(binary.readUInt16LE(4), 40);
	const description = inspect(binary), drives = description.application.drives;
	assert.equal(description.application.display, null);
	assert.deepEqual(drives, validateHardwareConfig({ target: hosyond, hardwareRequirements: ['drives'] }).drives);
	assert.deepEqual(drives[0].partition, { label: 'storage', offset: 0x800000, size: 0x200000 });
	assert.deepEqual(drives[1].connection.pins, { clk: 38, cmd: 40, d0: 39, d1: 41, d2: 48, d3: 47 });
	const features = firmwareFeatures(description);
	assert.equal(features.filesystem, true); assert.equal(features.gui, false); assert.equal(features.network, false);
	assert.deepEqual(features.filesystemDrivers, ['flash', 'sdmmc']);
	const components = firmwareComponents(features);
	assert.ok(components.sources.includes('uvm_filesystem.c'));
	assert.ok(components.requires.includes('fatfs'));
	assert.ok(!components.requires.includes('esp_wifi'));
	assert.ok(!components.sources.some(file => file.endsWith('ft6336g.c')));
});

test('unused filesystem imports/helpers retain no filesystem bindings and claim no drive pins', () => {
	const source = "import {gpio} from '@silicts/hardware'; const led = gpio.output({pin:38});led.write(true);";
	const plain = compile(source);
	for (const prefix of ["import {mount} from '@silicts/fs';", "import {mount} from '@silicts/fs'; async function unused(){await mount('sd');}"]) {
		const binary = compile(prefix + source), description = inspect(binary);
		assert.ok(!description.nativeImports.some(binding => binding.name.startsWith('silicts.fs.')));
		assert.equal(description.application.drives, undefined);
		assert.equal(firmwareFeatures(description).filesystem, false);
	}
	const description = inspect(plain);
	assert.equal(description.application.drives, undefined);
	const features = firmwareFeatures(description), components = firmwareComponents(features);
	assert.equal(features.filesystem, false);
	assert.ok(!components.sources.includes('uvm_filesystem.c')); assert.ok(!components.requires.includes('fatfs'));
	assert.throws(() => compile("import {mount} from '@silicts/fs';" + source + "await mount('flash');"), /conflicts/);
});

test('desktop drive metadata is private-host storage; legacy targets can have no drives', () => {
	const source = "import {mount} from '@silicts/fs/promises';await mount('flash');";
	assert.deepEqual(inspect(compile(source, 'desktop')).application.drives, [{ name: 'flash', type: 'directory', filesystem: 'host' }]);
	assert.equal(inspect(compile(source, 'uvm-esp32s3-reference')).application.drives, undefined);
	assert.deepEqual(compile(source.replace('@silicts/', '@uvm/')), compile(source));
});

test('storage schemas reject overlapping partitions and malformed SD/eMMC wiring', () => {
	const board = resolveTarget(hosyond), chip = CHIP_PROFILES.esp32s3;
	function validate(drives, ports = new Set()) {
		const pins = new Set();
		return resolveDrives({ ...board, drives }, chip, { ports, pin(value) {
			if (!board.exposedPins.includes(value) || pins.has(value)) throw Error('invalid or duplicate pin');
			pins.add(value); return value;
		} });
	}
	const flash = board.drives.flash, sd = board.drives.sd;
	assert.throws(() => validate({ first: flash, second: { ...flash, partition: { ...flash.partition, label: 'other' } } }), /overlap/);
	for (const partition of [{ ...flash.partition, offset: 0x700000 }, { ...flash.partition, size: 0x1000000 }, { ...flash.partition, offset: 0x800001 }, { ...flash.partition, label: 'nvs' }])
		assert.throws(() => validate({ flash: { ...flash, partition } }), /partition|offset|size/);
	assert.throws(() => validate({ 'Bad': flash }), /drive name/);
	assert.throws(() => validate({ aux: flash }), /drive name/);
	assert.throws(() => validate({ sd: { ...sd, connection: { ...sd.connection, width: 8 } } }), /width/);
	assert.throws(() => validate({ sd: { ...sd, connection: { ...sd.connection, pins: { ...sd.connection.pins, d1: 39 } } } }), /duplicate pin/);
	assert.throws(() => validate({ sd }, new Set(['sdmmc1'])), /already used/);
	const emmc = { type: 'emmc', filesystem: 'fatfs', connection: { kind: 'sdmmc', port: 0, width: 8, frequencyHz: 20000000, pins: { clk: 38, cmd: 40, d0: 39, d1: 41, d2: 48, d3: 47, d4: 2, d5: 3, d6: 14, d7: 21 } } };
	assert.equal(validate({ emmc })[0].connection.width, 8);
	assert.throws(() => validateHardwareConfig({ target: hosyond, drives: {} }), /array/);
	assert.throws(() => validateHardwareConfig({ target: hosyond, drives: [{ name: 'forged' }] }), /does not match/);
});

test('runtime independently rejects corrupt storage tables and downgraded filesystem imports', () => {
	const source = "import {mount} from '@silicts/fs'; await mount('flash');";
	const original = compile(source, 'desktop');
	const sections = packageSections(original), start = sections.drives;
	const badCount = Buffer.from(original); badCount.writeUInt16LE(5, start); inspect(checksum(badCount), /storage drives/);
	const badKind = Buffer.from(original); badKind[start + 2 + 4 + 5 + 4] = 120; inspect(checksum(badKind), /unsupported drive/);
	const badPresence = Buffer.from(original); badPresence[sections.driveEnd - 1] = 2; inspect(checksum(badPresence), /connection presence/);
	// Missing storage metadata is still invalid even under the current header.
	inspect(checksum(Buffer.from(original.subarray(0, start))), /truncated package/);
	const downgraded = Buffer.from(original); downgraded.writeUInt16LE(20, 4); downgraded.writeUInt16LE(20, 6);
	inspect(downgraded, /unsupported package version or native ABI/);
	downgraded.write('UVMK');
	inspect(downgraded, /invalid package magic/);
	const physical = compile(source), overlap = Buffer.from(physical);
	const partition = overlap.indexOf(Buffer.from([7, 0, 0, 0, ...Buffer.from('storage')]));
	assert.ok(partition > 0); overlap.writeUInt32LE(0x100000, partition + 11);
	inspect(checksum(overlap), /partition/);
});
