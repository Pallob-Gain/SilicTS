// SilicTS selected native MP3/AAC build and cache verification. Project license not selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
	firmwareAudioDecoders, prepareAudioDecoders, validateAudioDecoderSelection,
	validateAudioDecoderManifest, validateAudioDecoderSymbols, AUDIO_DECODERS_VERSION, AUDIO_DECODERS_SHA256,
} from '../tools/firmware-audio-decoders.mjs';
import { firmwareComponents, firmwareFeatures } from '../tools/firmware-features.mjs';
const description = (...names) => ({ nativeImports: names.map(name => ({ name, version: 1 })) });
const select = (...codecs) => firmwareAudioDecoders(description(...codecs.map(codec => `silicts.audio.${codec}.open`)));
const symbols = (...codecs) => codecs.flatMap(codec => ['open', 'decode', 'close'].map(operation => `42000000 T esp_${codec}_dec_${operation}`)).join('\n');

test('reachable codec-specific opens select only their native decoder', () => {
	assert.deepEqual(select(), { version: 1, codecs: [], backend: null });
	assert.deepEqual(select('mp3').codecs, ['mp3']);
	assert.deepEqual(select('aac').codecs, ['aac']);
	assert.deepEqual(select('aac', 'mp3', 'aac').codecs, ['mp3', 'aac']);
	assert.deepEqual(firmwareAudioDecoders(description('silicts.audio.open', 'silicts.audio.encoded.info', 'foreign.mp3.open')), select());
	for (const invalid of [{ ...select('mp3'), codecs: ['mp3', 'mp3'] }, { ...select('aac'), codecs: ['aac', 'mp3'] }, { ...select(), codecs: ['opus'] }, { ...select(), backend: 'hardware' }])
		assert.throws(() => validateAudioDecoderSelection(invalid), /Invalid native audio decoder selection/);
});

test('decoder components stay separate from PCM audio and unrelated facilities', () => {
	const features = firmwareFeatures(description('silicts.audio.mp3.open'));
	const plain = firmwareComponents(features);
	assert.ok(!plain.sources.includes('uvm_audio_decode.c'));
	const mp3 = firmwareComponents(features, { audioDecoders: select('mp3') });
	assert.ok(mp3.sources.includes('uvm_audio.c'));
	assert.ok(mp3.sources.includes('uvm_audio_decode.c'));
	assert.ok(mp3.defines.includes('UVM_AUDIO_MP3=1'));
	assert.ok(!mp3.defines.includes('UVM_AUDIO_AAC=1'));
	assert.ok(!mp3.requires.includes('esp_wifi'));
	assert.ok(!mp3.requires.includes('fatfs'));
	assert.ok(!mp3.cargoFeatures.includes('gui'));
	const both = firmwareComponents(features, { audioDecoders: select('aac', 'mp3') });
	assert.ok(both.defines.includes('UVM_AUDIO_AAC=1'));
	assert.throws(() => firmwareComponents(firmwareFeatures({}), { audioDecoders: select('mp3') }), /require selected audio hardware/);
});

test('firmware manifest and ELF verification detect unused or missing decoders', () => {
	const app = description('silicts.audio.mp3.open');
	const manifest = { ...select('mp3'), vendorVersion: AUDIO_DECODERS_VERSION, vendorSha256: AUDIO_DECODERS_SHA256 };
	assert.deepEqual(validateAudioDecoderManifest(manifest, app), select('mp3'));
	assert.throws(() => validateAudioDecoderManifest(undefined, {}), /Invalid native audio decoder selection/);
	assert.throws(() => validateAudioDecoderManifest(undefined, app), /Invalid native audio decoder selection/);
	assert.throws(() => validateAudioDecoderManifest({ ...manifest, vendorSha256: 'changed' }, app), /pinned version/);
	assert.throws(() => validateAudioDecoderManifest(manifest, {}), /verified package/);
	assert.deepEqual(validateAudioDecoderSymbols(symbols('mp3'), select('mp3')), ['mp3']);
	assert.throws(() => validateAudioDecoderSymbols(symbols('mp3', 'aac'), select('mp3')), /linked esp_aac_dec_open/);
	assert.throws(() => validateAudioDecoderSymbols('', select('mp3')), /linked esp_mp3_dec_open/);
	assert.throws(() => validateAudioDecoderSymbols(symbols('mp3') + '\n42000000 T esp_aac_enc_open', select('mp3')), /Unused native audio codec/);
	assert.throws(() => validateAudioDecoderSymbols(symbols('mp3') + '\n42000000 T esp_audio_dec_register_default', select('mp3')), /Unused native audio codec/);
});

const root = resolve('.');
const archive = join(toolchainPaths().vendorRoot, 'audio-decoders/esp_audio_codec-2.6.2.zip');
test('pinned decoder cache verifies headers and binary without a network dependency', { skip: !existsSync(archive) ? 'Pinned decoder archive is not cached' : false, timeout: 30000 }, async () => {
	const out = join(root, 'out'); mkdirSync(out, { recursive: true });
	const cache = mkdtempSync(join(out, 'audio-decoders-test-'));
	const fetch = globalThis.fetch;
	try {
		globalThis.fetch = () => { throw new Error('Unexpected network request'); };
		const first = await prepareAudioDecoders({ cacheDirectory: cache, archive });
		assert.equal(first.sha256, AUDIO_DECODERS_SHA256);
		assert.match(await readFile(first.license, 'utf8'), /EXCLUSIVELY with Espressif Systems products/);
		assert.ok(first.library.endsWith('libesp_audio_codec.a'));
		assert.ok(!first.includeDirectories.some(directory => directory.includes('encoder') || directory.includes('simple_dec')));
		assert.deepEqual(await prepareAudioDecoders({ cacheDirectory: cache }), first);
		await writeFile(join(first.includeDirectories[0], 'esp_audio_types.h'), 'modified decoder header');
		await assert.rejects(prepareAudioDecoders({ cacheDirectory: cache }), /cache content mismatch/);
	} finally {
		globalThis.fetch = fetch;
		assert.equal(dirname(cache), out); rmSync(cache, { recursive: true, force: true });
	}
});
