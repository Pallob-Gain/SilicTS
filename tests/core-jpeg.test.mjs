// SilicTS P4 hardware JPEG selection. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { basename } from 'node:path';
import { firmwareComponents, firmwareFeatures } from '../tools/firmware-features.mjs';
import { firmwareVideoDecoder, validateVideoDecoderManifest, validateVideoDecoderSymbols } from '../tools/firmware-video.mjs';

const description = chip => ({
	application: { chip, display: {} },
	nativeImports: [{ name: 'silicts.video.jpeg.present' }],
});

test('P4 hardware JPEG uses the IDF component while S3 keeps the pinned software decoder', () => {
	const p4 = description('esp32p4'), s3 = description('esp32s3');
	const videoDecoder = firmwareVideoDecoder(p4);
	assert.deepEqual(videoDecoder, { version: 1, jpeg: true, backend: 'esp_driver_jpeg-hardware' });
	assert.deepEqual(validateVideoDecoderManifest(videoDecoder, p4), videoDecoder);
	assert.throws(() => validateVideoDecoderManifest({ ...videoDecoder, vendorVersion: '1' }, p4), /Unused video/);
	assert.throws(() => validateVideoDecoderManifest(videoDecoder, s3), /verified package/);
	const parts = desc => firmwareComponents(firmwareFeatures(desc), {
		chip: desc.application.chip, videoDecoder: firmwareVideoDecoder(desc),
	});
	assert.ok(parts(p4).requires.includes('esp_driver_jpeg'));
	assert.ok(parts(p4).sources.some(source => basename(source) === 'uvm_video_p4.c'));
	assert.ok(!parts(p4).sources.includes('uvm_video.c'));
	assert.ok(parts(s3).sources.includes('uvm_video.c'));
	assert.ok(!parts(s3).requires.includes('esp_driver_jpeg'));
	assert.throws(() => firmwareComponents(firmwareFeatures(s3), { chip: 'esp32s3', videoDecoder }), /selected core/);
	assert.throws(() => firmwareVideoDecoder({ ...p4, nativeImports: [{ name: 'silicts.video.h264.present' }] }), /No h264 decoder/);
	p4.nativeImports.length = 0;
	assert.ok(!parts(p4).requires.includes('esp_driver_jpeg'));
	assert.ok(!parts(p4).sources.some(source => source.endsWith('uvm_video_p4.c')));
});

test('the linked P4 decoder must contain the IDF engine and exclude unused JPEG code', () => {
	const selection = firmwareVideoDecoder(description('esp32p4'));
	const names = ['jpeg_new_decoder_engine', 'jpeg_decoder_process', 'jpeg_alloc_decoder_mem', 'jpeg_del_decoder_engine'];
	const symbols = names => names.map(name => '40000000 T ' + name).join('\n');
	assert.equal(validateVideoDecoderSymbols(symbols(names), selection), true);
	for (const missing of names)
		assert.throws(() => validateVideoDecoderSymbols(symbols(names.filter(name => name !== missing)), selection), new RegExp(missing));
	for (const extra of ['jpeg_dec_open', 'jpeg_dec_process', 'jpeg_new_encoder_engine', 'jpeg_encoder_process'])
		assert.throws(() => validateVideoDecoderSymbols(symbols([...names, extra]), selection), /JPEG encoder|linked jpeg/);
	assert.throws(() => validateVideoDecoderSymbols(symbols(names), firmwareVideoDecoder({})), /linked jpeg/);
});
