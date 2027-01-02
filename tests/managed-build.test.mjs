// SilicTS managed device build boundaries. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deviceEnvironment, firmwareFolder, uploadBuild } from '../tools/managed-build.mjs';
import { engineRoot } from '../tools/managed-project.mjs';

function app(t) {
	const root = mkdtempSync(join(tmpdir(), 'silicts device '));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, target: 'ES3C28P', build: { console: 'usb' } };
}

const core = { directory: 'shared', toolchainId: 'test' };
const engine = { digest: '1'.repeat(64) };
const entry = 'src/main.ts';

test('device builds separate engine, entry, target, compiler options, native locks and core cache', t => {
	const project = app(t);
	const folder = () => firmwareFolder(project, engine, entry, core);
	const original = folder();
	assert.equal(folder(), original);
	assert.equal(new Set([original,
		firmwareFolder(project, {}, entry, core),
		firmwareFolder(project, engine, 'src/other.ts', core),
		firmwareFolder(project, engine, entry, { ...core, directory: 'other' }),
		firmwareFolder({ ...project, target: 'uvm-esp32s3-reference' }, engine, entry, core),
		firmwareFolder({ ...project, build: { console: 'uart' } }, engine, entry, core),
	]).size, 6);
	const lock = join(project.root, 'silicts.lock.json');
	writeFileSync(lock, '{"dependencies":{"native":{"integrity":"A"}}}');
	const bound = folder();
	assert.notEqual(bound, original);
	writeFileSync(lock, '{"dependencies":{"native":{"integrity":"B"}}}');
	assert.notEqual(folder(), bound);
});

test('a missing firmware image cannot trigger a build or serial operation on upload', async t => {
	await assert.rejects(uploadBuild({ project: app(t), engine, entry, core, mode: 'preview' }),
		error => error.diagnosticCode === 'SIL1505');
});

test('firmware host uses the installed emitter, shared LVGL sources and scoped offline policy', () => {
	const original = { CARGO_TARGET_DIR: 'foreign', UVM_ESP_CARGO: 'foreign', UVM_LVGL_SOURCE: 'fonts-only',
		SILICTS_TOOLCHAIN: 'checkout', SILICTS_D7: '1' };
	const env = deviceEnvironment('preview', true, original);
	assert.equal(env.SILICTS_TOOLCHAIN, 'managed');
	assert.equal(env.CARGO_TARGET_DIR, join(engineRoot, 'target'));
	assert.equal(env.CARGO_NET_OFFLINE, 'true');
	assert.equal(env.UVM_ESP_CARGO, undefined);
	assert.equal(env.SILICTS_D7, undefined);
	assert.equal(env.UVM_LVGL_SOURCE, undefined);
	assert.equal(original.UVM_LVGL_SOURCE, 'fonts-only');
	assert.equal(deviceEnvironment('source', false, original).CARGO_TARGET_DIR, 'foreign');
});

test('managed device actions emit a single JSON result and fail before accessing a missing core', t => {
	const { root } = app(t);
	mkdirSync(join(root, 'src'));
	writeFileSync(join(root, 'src/main.ts'), "console.log('ready');\n");
	const version = JSON.parse(readFileSync(join(engineRoot, 'package.json'))).version;
	let target = 'ES3C28P';
	function run(...args) {
		const project = join(root, 'silicts.json');
		writeFileSync(project, JSON.stringify({ schemaVersion: 1, kind: 'app', name: 'device',
			entries: [entry], target, dependencies: {} }));
		const child = spawnSync(process.execPath, [join(engineRoot, 'tools/managed.mjs')], {
			cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
			env: { ...process.env, SILICTS_HOME: join(root, 'missing') },
			input: JSON.stringify({ mode: 'source', protocolVersion: 1, managerVersion: version, requestId: 'test',
				cwd: root, project, args: [...args, '--offline', '--json'] }),
		});
		const report = JSON.parse(child.stdout);
		assert.equal(child.status, report.status === 'ok' ? 0 : 1, child.stderr);
		return report;
	}
	assert.equal(run('core', 'list').cores[0].installed, false);
	assert.equal(run('core', 'install', 'invalid').diagnostics[0].code, 'SIL1500');
	assert.equal(run('upload').diagnostics[0].code, 'SIL1005');
	assert.equal(run('build', '--port', 'COM1').diagnostics[0].code, 'SIL1005');
	assert.equal(run('build').diagnostics[0].code, process.platform === 'win32' && process.arch === 'x64' ? 'SIL1501' : 'SIL1503');
	target = 'uvm-esp32c3-reference';
	const doctor = run('doctor', '--device');
	assert.equal(doctor.device.core.id, 'esp32c3');
	assert.match(doctor.diagnostics[0].message, /ESP32-C3/);
	target = 'teensy41';
	const nxp = run('doctor', '--device');
	assert.equal(nxp.device.core.id, 'imxrt1062');
	assert.match(nxp.diagnostics[0].message, /RT1062/);
	assert.notEqual(nxp.device.core.toolchainId, doctor.device.core.toolchainId);
});
