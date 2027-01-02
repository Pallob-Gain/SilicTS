// SilicTS project firmware defaults. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readProject } from '../compiler/numeric-config.mjs';
import { createBoardPolicy } from '../hardware/catalog.mjs';
import { parseFirmware, firmwareBoardForPackage } from '../tools/firmware.mjs';
import { resolveFirmwareOptions } from '../tools/firmware-options.mjs';

const app = { schemaVersion: 1, kind: 'app', name: 'Project defaults', target: 'ES3C28P', entries: ['src/main.ts'] };
const workspace = { schemaVersion: 1, kind: 'workspace', name: 'Workspace', members: ['apps/*/silicts.json'] };
function fixture(t) {
	const root = fs.mkdtempSync(path.join(tmpdir(), 'SilicTS project flags '));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const manifest = path.join(root, 'silicts.json');
	function write(value) {
		fs.writeFileSync(manifest, typeof value === 'string' ? value : JSON.stringify(value));
		return readProject(manifest);
	}
	const parse = (...args) => parseFirmware(['out/app.uvm', '--project', root, ...args]);
	return { root, manifest, write, parse };
}

test('app build defaults and editor schema accept the same typed options', t => {
	const { write, parse } = fixture(t);
	const schema = JSON.parse(fs.readFileSync(new URL('../docs/spec/silicts.schema.json', import.meta.url)));
	const buildSchema = schema.$defs.build;
	assert.equal(buildSchema.additionalProperties, false);
	assert.equal(schema.oneOf.find(item => item.properties.kind.const === 'app').properties.build.$ref, '#/$defs/build');
	for (const [key, settings] of Object.entries(buildSchema.properties)) {
		for (const value of settings.enum ?? [true, false]) {
			const build = { [key]: value };
			const target = key === 'cpuFrequency' && ({ 48: 'uvm-esp32h2-reference', 64: 'uvm-esp32h2-reference', 96: 'uvm-esp32h2-reference', 120: 'uvm-esp32c6-reference', 360: 'uvm-esp32p4-reference', 600: 'teensy41' })[value];
			const project = write({ ...app, target: target || app.target, build });
			assert.deepEqual(project.diagnostics, []);
			assert.deepEqual(project.build, build);
			assert.equal(parse()[key], typeof value === 'number' ? String(value) : value);
		}
	}
});

test('project clocks match the selected board rather than the union of supported frequencies', t => {
	const { write } = fixture(t);
	for (const [target, allowed] of [['uvm-esp32c6-reference', [80, 120, 160]], ['uvm-esp32p4-reference', [360]],
		['uvm-esp32h2-reference', [48, 64, 96]], ['uvm-esp32c2-reference', [80, 120]],
		['uvm-esp32c5-reference', [80, 160, 240]], ['teensy41', [600]], ['ES3C28P', [80, 160, 240]]]) {
		for (const cpuFrequency of [48, 64, 80, 96, 120, 160, 240, 360, 600, 'highest']) {
			const project = write({ ...app, target, build: { cpuFrequency } });
			if (allowed.includes(cpuFrequency) || cpuFrequency === 'highest') assert.deepEqual(project.diagnostics, []);
			else assert.match(project.diagnostics[0].messageText, /build\.cpuFrequency must be one of/);
		}
	}
});

test('invalid, repeated and non-app settings cannot alter a firmware invocation', t => {
	const { write, parse } = fixture(t);
	for (const build of [null, [], 'usb', { console: null }, { coreDebugLevel: 'loud' }, { cpuFrequency: '160' },
		{ cpuFrequency: 90 }, { opt: '2' }, { opt: 4 }, { usbDfuOnBoot: 'enable' }, { performanceProfile: 'fast' },
		{ icache: 16 }, { panicSites: 'off' }, { mode: 'native' }, { h264Decoder: 'abc' }, { target: 'desktop' },
		{ output: 'elsewhere' }, { projectRoot: 'outside' }, { command: 'shell' }, { setup: true }, { profile: true },
		{ testMode: true }, { port: 'COM3' }, { constructor: {} }, { ['__proto__']: {} }]) {
		const [error] = write({ ...app, build }).diagnostics;
		assert.equal(error?.code, 98027, JSON.stringify(build));
		assert.ok(error.file && error.length > 0);
		assert.throws(() => parse('--console', 'usb'), /build/);
	}
	write(JSON.stringify({ ...app, build: {} }).replace('{}', '{"opt":0,"opt":3}'));
	assert.throws(() => parse(), /Repeated configuration key build.opt/);
	for (const settings of [workspace, { schemaVersion: 1, kind: 'library', name: 'Lib', manifest: 'lib.json' }, { target: 'desktop' }])
		assert.match(write({ ...settings, build: {} }).diagnostics[0].messageText, /build/);
	write(workspace);
	assert.throws(() => parse(), /requires .*app/);
	assert.throws(() => parseFirmware(['app.uvm', '--project']), /Missing value/);
	assert.throws(() => parse('--project', '.'), /Repeated --project/);
});

test('CLI options override app defaults before combined hardware checks', t => {
	const { root, manifest, parse, write } = fixture(t);
	write({ ...app, build: { console: 'uart', coreDebugLevel: 'warn', usbDfuOnBoot: true, mode: 'aot',
		performanceProfile: 'speed', cpuFrequency: 160, icache: '16k', opt: 3, panicSites: 'host' } });
	const selected = parseFirmware(['--console', 'usb', 'out/app.uvm', '--project', manifest,
		'--usb-dfu-on-boot', 'disable', '--opt', 's', '--cpu-frequency', '80']);
	assert.equal(selected.projectRoot, root);
	assert.equal(selected.console, 'usb');
	assert.equal(selected.opt, 's');
	assert.equal(selected.profile, undefined);
	assert.equal(selected.coreDebugLevel, 'warn');
	assert.equal(selected.panicSites, 'host');
	assert.equal(parse().usbDfuOnBoot, true);
	assert.throws(() => parse('--console', 'usb'), /DFU.*console usb/);
	assert.throws(() => parse('--mode', 'vm'), /requires --mode aot/);
	assert.throws(() => parse('--target', 'uvm-esp32s3-reference'), /must match the silicts.json target/);
	assert.equal(parse('--mode', 'vm', '--panic-sites', 'device').mode, 'vm');
	const hardware = { target: app.target, chip: 'esp32s3', revision: '1', buses: [] };
	const frozen = { ...hardware, boardPolicy: createBoardPolicy(hardware.target, hardware) };
	const board = firmwareBoardForPackage(frozen, selected);
	const resolved = resolveFirmwareOptions(selected, board);
	assert.equal(resolved.cpuFrequencyMHz, 80);
	assert.equal(resolved.usbDfuOnBoot, false);
	assert.equal(resolved.performance.profile, 'speed');
	assert.equal(resolved.performance.instructionCacheKiB, 16);
	write({ ...app, target: 'uvm-esp32s3-reference' });
	assert.throws(() => firmwareBoardForPackage(frozen, parse()), /silicts.json target .*compiled package target ES3C28P/);
});

test('implicit settings apply only to packages inside the current app, never a workspace or sidecar', t => {
	const { root, write } = fixture(t);
	const original = process.cwd();
	try {
		process.chdir(root);
		const local = () => parseFirmware(['out/app.uvm']);
		write({ ...app, build: { console: 'usb', opt: 0 } });
		assert.equal(local().console, 'usb');
		assert.equal(local().opt, '0');
		assert.equal(parseFirmware(['../unrelated.uvm']).console, 'uart');
		fs.mkdirSync('out');
		fs.writeFileSync('out/silicts.json', JSON.stringify({ ...app, build: { console: 'none' } }));
		write(workspace);
		assert.equal(local().console, 'uart');
		write(app);
		assert.equal(local().projectRoot, undefined);
		write({ ...app, build: { console: 'usb' } });
		fs.mkdirSync('src');
		process.chdir('src');
		assert.equal(local().console, 'uart');
		assert.throws(() => parseFirmware(['out/app.uvm', '--project', '.']), /No silicts.json/);
	} finally { process.chdir(original); }
});
