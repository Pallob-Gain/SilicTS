// SilicTS managed device tests. No serial device or ESP toolchain. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { monitorDevice, uploadDevice } from '../tools/managed-device-io.mjs';
import { partitionTable } from './partition-table-fixtures.mjs';

const port = 'COM9378';
const target = 'ES3C28P';
const packageSha256 = 'a'.repeat(64);
const tools = { python: process.env.UVM_ESP_PYTHON ?? process.env.UVM_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3') };
const source = name => new URL('../tools/' + name, import.meta.url);

async function fixture(t) {
	const parent = resolve('out');
	await mkdir(parent, { recursive: true });
	const root = await mkdtemp(join(parent, 'managed device '));
	t.after(() => rm(root, { recursive: true, force: true }));
	// Test a relocated tool bundle. Substitute the verifier and OS cache
	// folder; the actual uploader checks segments, layout and build lock.
	const folder = join(root, 'tools');
	await mkdir(folder);
	await mkdir(join(root, 'hardware'));
	await writeFile(join(root, 'hardware/cores.mjs'), 'export * from ' + JSON.stringify(source('../hardware/cores.mjs').href));
	for (const name of ['managed-device-io.mjs', 'upload-firmware.mjs', 'device-lock.mjs', 'host-lock.mjs', 'host_lock.py'])
		await copyFile(source(name), join(folder, name));
	for (const name of ['firmware-validation.mjs', 'firmware-layout.mjs', 'firmware-boards.mjs'])
		await writeFile(join(folder, name), 'export * from ' + JSON.stringify(source(name).href));
	await writeFile(join(folder, 'toolchain-paths.mjs'), 'export const userDirectories = () => ({ cache: ' + JSON.stringify(root) + ' });');
	await writeFile(join(folder, 'setup-esp.mjs'), 'export function ensureEspTools() { throw Error("Unexpected tool lookup"); }');
	await writeFile(join(folder, 'verify-firmware.mjs'), `export async function verifyFirmware(directory, tools) {
		return { target: tools.target ?? 'ES3C28P', mode: 'aot', packageSha256: '${packageSha256}', console: { transport: 'usb' } };
	}`);
	return { root, folder, ...await import(pathToFileURL(join(folder, 'managed-device-io.mjs'))) };
}

test('device commands always require an explicit port, bounded JSON and a current package', async () => {
	for (const name of [undefined, '', 'auto', 'COM0', '--port', '/dev/../bad']) {
		await assert.rejects(uploadDevice({ port: name }), /port/i);
		await assert.rejects(monitorDevice({ port: name }), /port/i);
	}
	await assert.rejects(uploadDevice({ port, directory: resolve('out'), target }), /SHA-256/);
	await assert.rejects(monitorDevice({ port, json: true }), /duration-ms/);
	for (const durationMs of [0, -1, 3600001, '1e2', '25ms', 2.5])
		await assert.rejects(monitorDevice({ port, durationMs }), /duration-ms/);
	for (const baud of [0, -1, '115200x', 4000001])
		await assert.rejects(monitorDevice({ port, baud }), /baud/);
	await assert.rejects(monitorDevice({ port, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('upload rechecks current board and package under build lock; JSON dry run never touches a port', async t => {
	const { root, uploadDevice } = await fixture(t);
	const directory = join(root, 'firmware');
	await mkdir(directory);
	const records = [[0, 'boot.bin', Buffer.from('BOOT')], [0x8000, 'part.bin', partitionTable('reference-3m')],
		[0x10000, 'app.bin', Buffer.from('APP')]];
	const merged = Buffer.alloc(0x10003, 255);
	for (const [offset, name, data] of records) {
		data.copy(merged, offset);
		await writeFile(join(directory, name), data);
	}
	await writeFile(join(directory, 'firmware-merged.bin'), merged);
	const manifest = { format: 'uvm-firmware-v1', target, packageSha256, hardware: target, storage: [],
		flashSizeMiB: 16, flashLayout: 'reference-3m', flashFiles: records.map(([offset, file]) => ({ offset: '0x' + offset.toString(16), file })) };
	await writeFile(join(directory, 'firmware.json'), JSON.stringify(manifest));
	const options = { directory, target, port: port.toLowerCase(), packageSha256, dryRun: true, json: true,
		tools: { python: 'no-python-or-device-needed' } };
	await assert.rejects(uploadDevice({ ...options, target: 'another' }), /selected board/);
	await assert.rejects(uploadDevice({ ...options, packageSha256: 'b'.repeat(64) }), /Stale/);
	await assert.rejects(uploadDevice({ ...options, tools: { target: 'another' } }), /selected board/);
	const logs = t.mock.method(console, 'log', () => {});
	const result = await uploadDevice(options);
	assert.equal(logs.mock.callCount(), 0);
	assert.equal(result.port, port);
	assert.equal(result.uploaded, false);
	assert.equal(result.console, 'usb');
	assert.deepEqual(result.segments.map(s => s.offset), [0, 0x8000, 0x10000]);
	await writeFile(join(directory, 'app.bin'), 'BAD');
	await assert.rejects(uploadDevice(options), /differs from the verified/);
	const lock = join(directory, '.build.lock');
	await assert.rejects(access(lock), { code: 'ENOENT' });
	await writeFile(lock, 'other process');
	await assert.rejects(uploadDevice(options), /being built/);
	assert.equal(await readFile(lock, 'utf8'), 'other process');
});

test('monitor opens without asserting DTR/RTS, captures UTF-8, releases on cancellation and respects a busy port', async t => {
	const { folder, monitorDevice } = await fixture(t);
	const { withDeviceLock } = await import(pathToFileURL(join(folder, 'device-lock.mjs')));
	const original = await readFile(source('managed-monitor.py'), 'utf8');
	// Replace the pyserial import entirely. Never resolve a real serial driver.
	const fake = `class serial:
            class Serial:
                def __init__(self, port, baudrate, timeout, exclusive):
                    assert port is None and baudrate == 115200 and exclusive
                    self.in_waiting = 4096
                def open(self):
                    assert self.port == "${port}" and not self.rts and not self.dtr
                def read(self, size):
                    if self.in_waiting:
                        self.in_waiting = 0
                        return "Ready ✓\\r\\n".encode()
                    time.sleep(0.001)
                    return b""
                def close(self):
                    pass`;
	const script = original.replace('import serial', fake);
	assert.ok(!script.includes('import serial') && script.includes('class serial:'));
	const file = join(folder, 'managed-monitor.py');
	await writeFile(file, script);
	const options = { tools, port: port.toLowerCase(), json: true, durationMs: '25' };
	await withDeviceLock({ python: tools.python, port }, () => assert.rejects(monitorDevice(options), /locked/));
	const controller = new AbortController();
	const pending = monitorDevice({ ...options, signal: controller.signal, durationMs: 30000 });
	const timeout = setTimeout(() => controller.abort(), 250);
	try { await assert.rejects(pending, { name: 'AbortError' }); } finally { clearTimeout(timeout); }
	const result = await monitorDevice(options);
	assert.equal(result.port, port);
	assert.equal(result.output, 'Ready ✓\r\n');
	assert.equal(result.bytes, Buffer.byteLength(result.output));
	await writeFile(file, 'import sys\nsys.stdout.buffer.write(b"x" * 1048577)');
	await assert.rejects(monitorDevice(options), /exceeded 1 MiB/);
});
