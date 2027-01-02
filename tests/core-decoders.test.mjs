// SilicTS build-host core decoder selection. MIT licensed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDecoder } from '../hardware/decoders.mjs';
import { AUDIO_DECODERS_VERSION, AUDIO_DECODERS_SHA256,
	firmwareAudioDecoders, validateAudioDecoderManifest } from '../tools/firmware-audio-decoders.mjs';
import { firmwareVideoDecoder, validateVideoDecoderManifest } from '../tools/firmware-video.mjs';
import { H264_CODEC_VERSION, H264_CODEC_SHA256 } from '../tools/h264-codec.mjs';

function app(chip, ...names) {
	return { application: { chip }, nativeImports: names.map(name => ({ name: 'silicts.' + name })) };
}

test('S3 resolves exactly the linked codecs and preserves the explicit H.264 override', () => {
	const desc = app('esp32s3', 'audio.aac.open', 'audio.mp3.open', 'video.jpeg.present', 'video.h264.advance');
	assert.deepEqual(firmwareAudioDecoders(desc),
		{ version: 1, codecs: ['mp3', 'aac'], backend: 'esp_audio_codec-software' });
	const video = { version: 1, jpeg: true, backend: 'esp_new_jpeg-software', h264: true };
	assert.deepEqual(firmwareVideoDecoder(desc), video);
	assert.deepEqual(firmwareVideoDecoder(desc, 'esp-h264'), video);
	assert.deepEqual(firmwareVideoDecoder(desc, 'openh264'), { ...video, openh264: true });
	assert.throws(() => firmwareVideoDecoder(desc, 'unknown'), /--h264-decoder/);
});

test('decoder selection cannot be supplied by project or manifest metadata', () => {
	const desc = app('esp32s3', 'audio.mp3.open', 'video.h264.present');
	const audio = { ...firmwareAudioDecoders(desc), vendorVersion: AUDIO_DECODERS_VERSION, vendorSha256: AUDIO_DECODERS_SHA256 };
	const video = { ...firmwareVideoDecoder(desc), h264Version: H264_CODEC_VERSION, h264Sha256: H264_CODEC_SHA256 };
	assert.deepEqual(validateAudioDecoderManifest(audio, desc), firmwareAudioDecoders(desc));
	assert.deepEqual(validateVideoDecoderManifest(video, desc), firmwareVideoDecoder(desc));
	desc.application.decoders = { mp3: ['esp_audio_codec-software'], h264: ['esp-h264'] };
	for (const chip of ['desktop', 'unregistered', null]) {
		desc.application.chip = chip;
		assert.throws(() => validateAudioDecoderManifest(audio, desc), /firmware target|core for chip/);
		assert.throws(() => validateVideoDecoderManifest(video, desc), /firmware target|core for chip/);
	}
});

test('unsupported codec or provider cannot switch to a default or inject a path', () => {
	assert.throws(() => resolveDecoder('esp32s3', 'av1'), /No av1 decoder/);
	assert.throws(() => resolveDecoder('esp32s3', 'constructor'), /No constructor decoder/);
	for (const provider of ['esp-h264', '../unknown', 'toString', null])
		assert.throws(() => resolveDecoder('esp32s3', 'mp3', provider), /Unsupported mp3 decoder/);
	assert.equal(resolveDecoder('esp32s3', 'h264'), 'esp-h264');
	assert.equal(resolveDecoder('esp32s3', 'h264', 'openh264'), 'openh264');
});

test('unlinked media operations do not select a decoder', () => {
	const desc = app('esp32s3', 'audio.open', 'audio.encoded.info', 'video.jpeg.acquire');
	assert.deepEqual(firmwareAudioDecoders(desc), { version: 1, codecs: [], backend: null });
	assert.deepEqual(firmwareVideoDecoder(desc, 'openh264'), { version: 1, jpeg: false, backend: null });
});
