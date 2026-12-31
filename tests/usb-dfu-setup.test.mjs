// SilicTS offline DFU dependency identity checks. Project license not selected.
import { pythonEnvironment } from '../tools/setup-esp.mjs';
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { ensureUsbDfu, USB_DFU_COMPONENT } from '../tools/setup-usb-dfu.mjs';

const root = resolve(import.meta.dirname, '..');
const python = process.env.UVM_ESP_PYTHON || pythonEnvironment(toolchainPaths().envRoot);
const archive = join(toolchainPaths().vendorRoot, 'esp/usb-dfu/downloads/tinyusb-0.17.0_2.zip');
const missing = !python || !existsSync(python) || !existsSync(archive);

test('DFU without setup rejects a missing cache without using the network', async () => {
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out/dfu-missing-'));
	const original = globalThis.fetch;
	try {
		globalThis.fetch = () => { throw new Error('Unexpected network access'); };
		await assert.rejects(ensureUsbDfu({ python: 'unused-python', cacheDirectory: directory }), /build once with --setup/);
	} finally {
		globalThis.fetch = original;
		assert.equal(dirname(resolve(directory)), join(root, 'out'));
		await rm(directory, { recursive: true, force: true });
	}
});

test('pinned DFU source extracts offline and rejects changed or extra source files', {
	skip: missing ? 'Pinned ESP Python and TinyUSB archive are not cached' : false, timeout: 60000,
}, async () => {
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out/dfu-cache-'));
	const original = globalThis.fetch;
	try {
		globalThis.fetch = () => { throw new Error('Unexpected network access'); };
		await mkdir(join(directory, 'downloads'));
		await copyFile(archive, join(directory, 'downloads/tinyusb-0.17.0_2.zip'));
		await assert.rejects(ensureUsbDfu({ python, cacheDirectory: directory }), /source is missing/);
		const installed = await ensureUsbDfu({ python, cacheDirectory: directory, setup: true });
		assert.equal(installed.sha256, USB_DFU_COMPONENT.sha256);
		await ensureUsbDfu({ python, cacheDirectory: directory });
		const cmake = join(installed.componentDirectory, 'CMakeLists.txt');
		const saved = await readFile(cmake);
		await writeFile(cmake, Buffer.concat([saved, Buffer.from('\n# changed\n')]));
		await assert.rejects(ensureUsbDfu({ python, cacheDirectory: directory }), /file changed/);
		await writeFile(cmake, saved);
		await writeFile(join(installed.componentDirectory, 'unexpected.c'), '// added');
		await assert.rejects(ensureUsbDfu({ python, cacheDirectory: directory }), /Unexpected cached/);
	} finally {
		globalThis.fetch = original;
		assert.equal(dirname(resolve(directory)), join(root, 'out'));
		await rm(directory, { recursive: true, force: true });
	}
});
