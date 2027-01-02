// SilicTS managed vendor cache and offline migration checks. Project license not selected.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { FontAssets } from '../compiler/fonts.mjs';
import { prepareAudioDecoders } from '../tools/firmware-audio-decoders.mjs';
import { prepareH264Codec } from '../tools/h264-codec.mjs';
import { prepareOpenH264Codec } from '../tools/openh264-codec.mjs';
import { ensureLvgl } from '../tools/setup-lvgl.mjs';
import { ensureUsbDfu } from '../tools/setup-usb-dfu.mjs';
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import { importVendorArchives, vendorArchives } from '../tools/vendor-archives.mjs';
import { prepareVideoCodec } from '../tools/video-codec.mjs';

const legacy = resolve(import.meta.dirname, '../.cache');
const codecs = {
	esp_audio_codec: prepareAudioDecoders, esp_new_jpeg: prepareVideoCodec,
	esp_h264: prepareH264Codec, openh264: prepareOpenH264Codec,
};

async function isolated(t) {
	const home = await mkdtemp(join(tmpdir(), 'SilicTS vendor test '));
	t.after(() => rm(home, { recursive: true, force: true }));
	const original = process.env;
	process.env = { ...original, SILICTS_HOME: home, SILICTS_TOOLCHAIN: 'managed' };
	delete process.env.UVM_LVGL_SOURCE;
	t.after(() => { process.env = original; });
	t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network access'); });
	return toolchainPaths().vendorRoot;
}

test('managed GUI and codec setup never falls back to checkout or downloads implicitly', async t => {
	const directory = await isolated(t);
	assert.equal(new FontAssets().finish([]), undefined);
	assert.throws(() => new FontAssets().finish([{}]), /node tools\/setup-lvgl\.mjs/);
	await assert.rejects(ensureUsbDfu({ python: 'unused' }), /--setup/);
	for (const prepare of Object.values(codecs)) await assert.rejects(prepare(), /--setup/);
	assert.equal(globalThis.fetch.mock.callCount(), 0);
	assert.ok(existsSync(join(directory, 'video-codec')));
	assert.ok(!vendorArchives.some(archive => archive.name === 'esp_codec_dev'));
	assert.ok(!existsSync(join(directory, 'audio-codec')));
});

test('migration skips unverified inputs and preserves modified downloads', async t => {
	const destinationRoot = await isolated(t);
	const sourceRoot = join(process.env.SILICTS_HOME, 'checkout');
	const invalid = vendorArchives.slice(0, 2);
	for (const [i, archive] of invalid.entries()) {
		const file = join(i === 0 ? sourceRoot : destinationRoot, archive.relative);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, 'user changes');
	}
	const result = await importVendorArchives({ sourceRoot, destinationRoot });
	assert.deepEqual(result.invalid, invalid.map(archive => archive.name));
	assert.deepEqual(result.imported, []);
	assert.equal(existsSync(join(destinationRoot, invalid[0].relative)), false);
	assert.equal(await readFile(join(destinationRoot, invalid[1].relative), 'utf8'), 'user changes');
});

test('offline smoke imports local pinned downloads and verifies expanded LVGL and selected components', {
	skip: process.env.SILICTS_TEST_VENDOR_IMPORT !== '1' && 'Set SILICTS_TEST_VENDOR_IMPORT=1 with cached vendor archives',
	timeout: 120000,
}, async t => {
	const destinationRoot = await isolated(t);
	// A managed developer machine can supply the same pinned archives without
	// copying them back into a worktree's legacy cache.
	const input = { sourceRoot: process.env.SILICTS_TEST_VENDOR_SOURCE ?? legacy, destinationRoot };
	const result = await importVendorArchives(input);
	assert.deepEqual(result.invalid, []);
	assert.ok(result.imported.includes('lvgl'));
	assert.deepEqual((await importVendorArchives(input)).reused, result.imported);
	const python = process.env.UVM_ESP_PYTHON ?? process.env.UVM_PYTHON ?? 'python';
	const directory = ensureLvgl({ python });
	assert.equal(directory, join(destinationRoot, 'vendor', 'lvgl'));
	assert.equal(new FontAssets().finish([{}]).faces.length, 2);
	assert.equal(ensureLvgl({ python }), directory);
	// A checkout switch must be independent of the managed source.
	process.env.SILICTS_TOOLCHAIN = 'checkout';
	if (existsSync(join(legacy, 'vendor/lvgl/fonts/DejaVuSans.ttf'))) {
		assert.equal(new FontAssets().finish([{}], { bold: false }).faces.length, 1);
	}
	process.env.SILICTS_TOOLCHAIN = 'managed';
	await writeFile(join(directory, 'lvgl.h'), 'locally changed source');
	assert.throws(() => ensureLvgl({ python }), /source checksum mismatch/);
	process.env.UVM_LVGL_SOURCE = join(directory, 'explicit-source');
	assert.throws(() => new FontAssets().finish([{}]), /explicit-source/);
	delete process.env.UVM_LVGL_SOURCE;
	for (const name of result.imported) {
		if (name === 'tinyusb') await ensureUsbDfu({ python });
		if (codecs[name]) assert.ok((await codecs[name]({ python })).directory.startsWith(destinationRoot));
	}
	assert.equal(globalThis.fetch.mock.callCount(), 0);
});
