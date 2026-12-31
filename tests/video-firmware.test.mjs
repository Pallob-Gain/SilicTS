// SilicTS selective video decoder build checks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwareVideoDecoder, validateVideoDecoderManifest, validateVideoDecoderSymbols } from '../tools/firmware-video.mjs';
import { firmwareFeatures, firmwareComponents } from '../tools/firmware-features.mjs';
import { VIDEO_CODEC_VERSION, VIDEO_CODEC_SHA256 } from '../tools/video-codec.mjs';
const source = names => ({ application: { display: { driver: 'ili9341' } }, nativeImports: names.map(name => ({ name })) });
import { OPENH264_VERSION, OPENH264_SHA256, OPENH264_TREE_SHA256 } from '../tools/openh264-codec.mjs';
import { H264_CODEC_VERSION, H264_CODEC_SHA256 } from '../tools/h264-codec.mjs';
const active = source(['silicts.video.jpeg.present']);

test('JPEG dependency selection requires reachable frame presentation, not a widget alone', () => {
	const none = firmwareVideoDecoder(source(['silicts.video.jpeg.acquire', 'silicts.video.jpeg.mounted']));
	assert.deepEqual(none, { version: 1, jpeg: false, backend: null });
	const selected = firmwareVideoDecoder(active);
	assert.deepEqual(selected, { version: 1, jpeg: true, backend: 'esp_new_jpeg-software' });
	const features = firmwareFeatures(active);
	assert.ok(!firmwareComponents(features, { videoDecoder: none }).sources.includes('uvm_video.c'));
	const component = firmwareComponents(features, { videoDecoder: selected });
	assert.ok(component.sources.includes('uvm_video.c'));
	assert.ok(component.defines.includes('UVM_WITH_VIDEO=1'));
	assert.ok(!component.sources.includes('uvm_audio.c'));
	assert.ok(!component.requires.includes('esp_wifi'));
	assert.throws(() => firmwareComponents(firmwareFeatures({}), { videoDecoder: selected }), /requires a display/);
});

test('JPEG build manifest and final symbols preserve selected decoder-only linkage', () => {
	const selected = firmwareVideoDecoder(active);
	const manifest = { ...selected, vendorVersion: VIDEO_CODEC_VERSION, vendorSha256: VIDEO_CODEC_SHA256 };
	assert.deepEqual(validateVideoDecoderManifest(manifest, active), selected);
	assert.throws(() => validateVideoDecoderManifest(undefined, {}), /Invalid native video decoder selection/);
	assert.throws(() => validateVideoDecoderManifest(undefined, active), /Invalid native video decoder selection/);
	assert.throws(() => validateVideoDecoderManifest({ ...manifest, vendorVersion: 'changed' }, active), /pinned version/);
	assert.throws(() => validateVideoDecoderManifest(manifest, {}), /verified package/);
	const symbols = '42000000 T jpeg_dec_open\n42000004 T jpeg_dec_process';
	assert.equal(validateVideoDecoderSymbols(symbols, selected), true);
	assert.throws(() => validateVideoDecoderSymbols('', selected), /linked jpeg_dec_open/);
	assert.throws(() => validateVideoDecoderSymbols(symbols, firmwareVideoDecoder({})), /linked jpeg_dec_open/);
	assert.throws(() => validateVideoDecoderSymbols(symbols + '\n42000008 T jpeg_enc_open', selected), /Unused native JPEG encoder/);
});

test('H.264 requires an explicit import, a pinned decoder and matching symbols', () => {
	const desc = source(['silicts.video.h264.present']);
	const h264 = firmwareVideoDecoder(desc);
	const selected = firmwareComponents(firmwareFeatures(desc), {videoDecoder: h264});
	assert.ok(selected.sources.includes('uvm_h264.c'));
	assert.ok(!selected.defines.includes('UVM_VIDEO_JPEG=1'));
	assert.ok(!firmwareComponents(firmwareFeatures(active), {videoDecoder: firmwareVideoDecoder(active)}).sources.includes('uvm_h264.c'));
	const manifest = { ...h264, h264Version: H264_CODEC_VERSION, h264Sha256: H264_CODEC_SHA256 };
	assert.deepEqual(validateVideoDecoderManifest(manifest, desc), h264);
	assert.throws(() => validateVideoDecoderManifest({...manifest, h264Sha256:'wrong'}, desc), /pinned/);
	assert.throws(() => validateVideoDecoderManifest(manifest, {}), /verified package/);
	assert.equal(validateVideoDecoderSymbols('42000000 T esp_h264_dec_process', h264), true);
	assert.throws(() => validateVideoDecoderSymbols('', h264), /esp_h264_dec_process/);
	assert.throws(() => validateVideoDecoderSymbols('42000000 T esp_h264_dec_process', firmwareVideoDecoder({})), /esp_h264_dec_process/);
});

test('Decode-only H.264 selects the same single decoder without pulling in JPEG', () => {
	const present = 'silicts.video.h264.present';
	const advance = 'silicts.video.h264.advance';
	for (const decoder of ['esp-h264', 'openh264']) {
		const expected = firmwareVideoDecoder(source([present]), decoder);
		assert.deepEqual(firmwareVideoDecoder(source([advance]), decoder), expected);
		assert.deepEqual(firmwareVideoDecoder(source([advance, present]), decoder), expected);
		assert.deepEqual(firmwareVideoDecoder(source(['silicts.video.h264.other']), decoder), firmwareVideoDecoder({}));
	}
});

test('OpenH264 requires a reachable AVC operation and replaces the compact decoder', () => {
	const desc = source(['silicts.video.h264.present']);
	const h264 = firmwareVideoDecoder(desc, 'openh264');
	const selected = firmwareComponents(firmwareFeatures(desc), {videoDecoder: h264});
	assert.ok(selected.sources.includes('uvm_openh264.cpp'));
	assert.ok(!selected.sources.includes('uvm_h264.c'));
	assert.ok(selected.defines.includes('UVM_VIDEO_OPENH264=1'));
	assert.deepEqual(firmwareVideoDecoder(active, 'openh264'), firmwareVideoDecoder(active));
	assert.throws(() => firmwareVideoDecoder(desc, 'invalid'), /h264-decoder/);
	const manifest = {...h264, h264Version: OPENH264_VERSION, h264Sha256: OPENH264_SHA256, h264TreeSha256: OPENH264_TREE_SHA256};
	assert.deepEqual(validateVideoDecoderManifest(manifest, desc), h264);
	assert.throws(() => validateVideoDecoderManifest({...manifest, h264TreeSha256: ''}, desc), /pinned/);
	assert.throws(() => validateVideoDecoderManifest({...manifest, h264Sha256: H264_CODEC_SHA256}, desc), /pinned/);
	assert.throws(() => validateVideoDecoderManifest({...manifest, h264: undefined}, desc), /selection/);
	const symbol = '42000000 T WelsCreateDecoder';
	assert.equal(validateVideoDecoderSymbols(symbol, h264), true);
	assert.throws(() => validateVideoDecoderSymbols('', h264), /WelsCreateDecoder/);
	assert.throws(() => validateVideoDecoderSymbols(symbol, firmwareVideoDecoder(active)), /jpeg_dec_open/);
	assert.throws(() => validateVideoDecoderSymbols(symbol, firmwareVideoDecoder({})), /WelsCreateDecoder/);
	assert.throws(() => validateVideoDecoderSymbols(symbol + '\n42000000 T esp_h264_dec_process', h264), /esp_h264_dec_process/);
	assert.throws(() => validateVideoDecoderSymbols(symbol + '\n42000000 T WelsCreateSVCEncoder', h264), /encoder/);
});
