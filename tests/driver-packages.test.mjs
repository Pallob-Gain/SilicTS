// SilicTS independently selected native driver package regressions. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { BOARD_PROFILES } from '../hardware/catalog.mjs';
import { validateBoardPolicy } from '../hardware/board-policy.mjs';
import { resolveDriver, driverPolicy, selectedDriverHeader, nativeDriver, installDriverPackage, driverSnapshot, validateDriverSnapshots } from '../hardware/drivers.mjs';
import { firmwareComponents, firmwareDriverPackages } from '../tools/firmware-features.mjs';
import { validateFirmwareDriverSymbols } from '../tools/firmware-symbols.mjs';

const root = path.resolve(import.meta.dirname, '..');
function fixture(action) {
	fs.mkdirSync(path.join(root, 'out'), { recursive: true });
	const project = fs.mkdtempSync(path.join(root, 'out/driver-package-'));
	try { return action(project); }
	finally { assert.equal(path.dirname(project), path.join(root, 'out')); fs.rmSync(project, { recursive: true, force: true }); }
}
function panel(project, patch = {}) {
	const directory = path.join(project, 'panel'); fs.mkdirSync(directory);
	fs.writeFileSync(path.join(directory, 'panel.c'), '// independently supplied native driver\nint custom_panel_factory(void) { return 0; }\n');
	fs.writeFileSync(path.join(directory, 'panel.h'), 'int custom_panel_factory(void);\n');
	const manifest = { format: 'silicts-driver-v1', id: 'custom-panel', version: '1.0.0', kind: 'display', transport: 'spi',
		geometry: { nativeWidth: 240, nativeHeight: 320, exact: false, rotations: [0,90,180,270] }, maxFrequencyHz: 20000000, defaults: { colorOrder: 'rgb' },
		platforms: { esp32s3: { interface: 'esp-lcd-spi-rgb565-v1', sources: ['panel.c'], files: ['panel.h'], includeDirectories: ['.'], headers: ['panel.h'], requires: ['esp_lcd'], factory: 'custom_panel_factory' } }, ...patch };
	fs.writeFileSync(path.join(directory, 'driver.json'), JSON.stringify(manifest));
	return directory;
}
const features = { gui: true, displayDriver: 'custom-panel', touchDriver: null, network: false, networkApis: [], filesystem: false, filesystemDrivers: [], threading: false, peripheralDrivers: [] };

test('an external driver installs beside native libraries and binds without adding a core driver name', () => fixture(project => {
	const source = panel(project), before = driverPolicy('display', source, { project });
	const installed = installDriverPackage(source, { project });
	assert.equal(installed.sha256, before.sha256);
	assert.deepEqual(driverPolicy('display', 'custom-panel', { project }), before);
	const lock = JSON.parse(fs.readFileSync(path.join(project, 'uvm.lock.json')));
	assert.equal(lock.format, 'uvm-libraries-v1'); assert.deepEqual(lock.libraries, []); assert.equal(lock.drivers[0].id, 'custom-panel');
	const component = firmwareComponents(features, { project, policies: [before] });
	assert.ok(component.sources.includes(path.join(installed.directory, 'panel.c')));
	assert.ok(component.requires.includes('esp_lcd'));
	assert.equal(component.sources.some(source => /uvm_panel_ili9341|uvm_touch_ft6336/.test(source)), false);
	const header = selectedDriverHeader(nativeDriver('display', 'custom-panel', { project }), {});
	assert.match(header, /#define UVM_SELECTED_PANEL_FACTORY custom_panel_factory/);
	assert.match(header, /#define UVM_BOARD_DISPLAY_PORT -1/);
	assert.deepEqual(validateFirmwareDriverSymbols('42001000 T custom_panel_factory\n', features, { project }), { display: ['custom_panel_factory'], touch: [] });
}));

test('driver content is frozen through source hashes, not only its manifest version', () => fixture(project => {
	const source = panel(project); installDriverPackage(source, { project });
	const frozen = driverPolicy('display', 'custom-panel', { project });
	const cpp = path.join(project, '.uvm/drivers/display/custom-panel/panel.c');
	fs.appendFileSync(cpp, '\n// changed implementation\n');
	assert.notEqual(driverPolicy('display', 'custom-panel', { project }).sha256, frozen.sha256);
	assert.throws(() => firmwareDriverPackages(features, { project, policies: [frozen] }), /differs from compiled configuration/);
}));

test('unused driver packages do not add sources or native dependencies', () => fixture(project => {
	installDriverPackage(panel(project), { project });
	const component = firmwareComponents({ ...features, gui: false, displayDriver: null }, { project });
	assert.equal(component.requires.includes('esp_lcd'), false);
	assert.equal(component.sources.some(source => source.endsWith('panel.c')), false);
	assert.deepEqual(firmwareDriverPackages({ ...features, gui: false, displayDriver: null }, { project }), []);
}));

test('driver manifests reject escaped native files and executable build fragments', () => fixture(project => {
	const source = panel(project);
	const file = path.join(source, 'driver.json'), original = JSON.parse(fs.readFileSync(file));
	fs.writeFileSync(path.join(project, 'outside.c'), 'outside');
	for (const patch of [ { sources: ['../outside.c'] }, { factory: 'factory(); injected()' }, { requires: ['esp_lcd;injected'] }, { defines: ['X=$(command)'] } ]) {
		fs.writeFileSync(file, JSON.stringify({ ...original, platforms: { esp32s3: { ...original.platforms.esp32s3, ...patch } } }));
		assert.throws(() => resolveDriver('display', source, { project }), /escapes|Invalid|requires a native factory/);
	}
}));

test('package kind and geometry validation precede native build selection', () => fixture(project => {
	const source = panel(project);
	assert.throws(() => resolveDriver('touch', source, { project }), /Invalid touch driver/);
	const file = path.join(source, 'driver.json'), original = JSON.parse(fs.readFileSync(file));
	fs.writeFileSync(file, JSON.stringify({ ...original, geometry: { ...original.geometry, nativeWidth: 100000 } }));
	assert.throws(() => resolveDriver('display', source, { project }), /Invalid driver geometry/);
	assert.throws(() => nativeDriver('display', 'virtual', { project }), /no esp32s3 implementation/);
}));

test('transitive quoted local headers change the pinned source fingerprint', () => fixture(project => {
	const source = panel(project);
	fs.appendFileSync(path.join(source, 'panel.c'), '#include "dependent.h"\n');
	fs.writeFileSync(path.join(source, 'dependent.h'), '#define PANEL_MODE 1\n');
	const before = driverPolicy('display', source, { project });
	fs.writeFileSync(path.join(source, 'dependent.h'), '#define PANEL_MODE 2\n');
	assert.notEqual(driverPolicy('display', source, { project }).sha256, before.sha256);
}));

test('an invalid existing dependency lock does not publish a partial installed package', () => fixture(project => {
	const source = panel(project);
	fs.writeFileSync(path.join(project, 'uvm.lock.json'), '{"format":"unrelated","libraries":[]}');
	assert.throws(() => installDriverPackage(source, { project }), /Invalid uVM library lockfile/);
	assert.equal(fs.existsSync(path.join(project, '.uvm/drivers/display/custom-panel')), false);
}));

test('default I2C addresses remain overridable unless the driver declares a fixed address', () => {
	const driver = resolveDriver('touch', 'ft6336g');
	assert.equal(driver.defaults.address, 56);
	assert.equal(driverPolicy('touch', 'ft6336g').address, 56);
	assert.deepEqual(driverPolicy('display', 'ssd1306').geometry.sizes, [[128, 32], [128, 64]]);
});

test('frozen driver artifacts verify after both original and installed native sources are removed', () => fixture(project => {
	const source = panel(project), installed = installDriverPackage(source, { project });
	const policy = driverPolicy('display', 'custom-panel', { project });
	const snapshot = driverSnapshot(resolveDriver('display', 'custom-panel', { project }));
	assert.equal(path.dirname(source), project); fs.rmSync(source, { recursive: true });
	assert.equal(installed.directory, path.join(project, '.uvm/drivers/display/custom-panel'));
	fs.rmSync(installed.directory, { recursive: true });
	const driverSnapshots = validateDriverSnapshots([snapshot], [policy]);
	assert.deepEqual(validateFirmwareDriverSymbols('42001000 T custom_panel_factory', features, { project, driverSnapshots }), { display: ['custom_panel_factory'], touch: [] });
	for (const change of [
		value => value.manifest.platforms.esp32s3.factory = 'substituted_factory',
		value => value.files[0][1] = '0'.repeat(64),
		value => value.id = 'another-panel',
	]) {
		const changed = structuredClone(snapshot); change(changed);
		assert.throws(() => validateDriverSnapshots([changed], [policy]), /Frozen native driver/);
	}
	assert.throws(() => validateDriverSnapshots([], [policy]), /selection disagrees/);
}));

test('legacy symbol verification does not require driver source files', () => fixture(project => {
	const installed = installDriverPackage(panel(project), { project });
	fs.unlinkSync(path.join(installed.directory, 'panel.c'));
	fs.unlinkSync(path.join(installed.directory, 'panel.h'));
	assert.deepEqual(validateFirmwareDriverSymbols('42001000 T custom_panel_factory', features, { project }), { display: ['custom_panel_factory'], touch: [] });
}));


test('generated-adapter headers are fingerprinted without redundant files entries', () => fixture(project => {
	const source = panel(project), file = path.join(source, 'driver.json');
	const manifest = JSON.parse(fs.readFileSync(file));
	delete manifest.platforms.esp32s3.files;
	fs.writeFileSync(file, JSON.stringify(manifest));
	const before = driverPolicy('display', source, { project });
	fs.appendFileSync(path.join(source, 'panel.h'), '#define ADAPTER_REVISION 2\n');
	assert.notEqual(driverPolicy('display', source, { project }).sha256, before.sha256);
}));

test('reserved hashes and unrepresentable geometry fields fail before compilation', () => fixture(project => {
	const source = panel(project), file = path.join(source, 'driver.json');
	const manifest = JSON.parse(fs.readFileSync(file));
	fs.writeFileSync(file, JSON.stringify({ ...manifest, sha256: '0'.repeat(64) }));
	assert.throws(() => resolveDriver('display', source, { project }), /Invalid display driver manifest/);
	fs.writeFileSync(file, JSON.stringify({ ...manifest, geometry: { ...manifest.geometry, customDimension: 1 } }));
	assert.throws(() => resolveDriver('display', source, { project }), /Invalid driver geometry field/);
}));

test('arbitrary rotation ordering survives the binary policy and snapshot round trip', () => fixture(project => {
	const source = panel(project, { geometry: { rotations: [90, 0], exact: true, nativeHeight: 320, nativeWidth: 240 } });
	const policy = driverPolicy('display', source, { project });
	assert.deepEqual(policy.geometry.rotations, [0, 90]);
	const snapshot = driverSnapshot(resolveDriver('display', source, { project }));
	const board = structuredClone(BOARD_PROFILES['hosyond-esp32s3-2.8cap']);
	board.id = 'rotation-order-board'; board.defaultDisplay.driver = './panel/driver.json';
	const target = path.join(project, 'board.json'); fs.writeFileSync(target, JSON.stringify(board));
	const binary = compileSource("import {createDisplay} from '@silicts/display';import {render} from '@silicts/ui';import {App} from './app';const display=createDisplay();render(App,{display});", {
		fileName: path.join(project, 'main.ts'), target,
		files: { 'app.tsx': "import {View} from '@silicts/ui';export function App(){return <View/>;}" },
	});
	const input = path.join(project, 'rotation.uvm'); fs.writeFileSync(input, binary);
	const runtime = path.join(process.env.CARGO_TARGET_DIR ? path.resolve(root, process.env.CARGO_TARGET_DIR) : path.join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const result = spawnSync(runtime, [input, '--inspect'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 });
	assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr || result.stdout);
	const frozen = JSON.parse(result.stdout).application.boardPolicy;
	assert.doesNotThrow(() => validateBoardPolicy(frozen));
	assert.deepEqual(frozen.drivers, [policy]);
	assert.doesNotThrow(() => validateDriverSnapshots([snapshot], frozen.drivers));
	for (const patch of [{ address: 56 }, { maxFrequencyHz: 10000000 }, { transport: 'i2c' }, { geometry: null }]) {
		assert.throws(() => validateDriverSnapshots([snapshot], [{ ...policy, ...patch }]), /constraints disagree/);
	}
}));
