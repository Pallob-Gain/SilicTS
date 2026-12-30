// SilicTS selected JPEG decoder build policy. Project license not selected.
import { VIDEO_CODEC_VERSION, VIDEO_CODEC_SHA256 } from './video-codec.mjs';
import { H264_CODEC_VERSION, H264_CODEC_SHA256 } from './h264-codec.mjs';
export function firmwareVideoDecoder(description) {
	const jpeg = (description.nativeImports ?? []).some(binding => binding.name === 'silicts.video.jpeg.present');
	const h264 = (description.nativeImports ?? []).some(binding => binding.name === 'silicts.video.h264.present');
	return { version: 1, jpeg, backend: jpeg ? 'esp_new_jpeg-software' : null, ...(h264 ? { h264: true } : {}) };
}
export function validateVideoDecoderSelection(selection) {
	if (!selection || selection.version !== 1 || typeof selection.jpeg !== 'boolean'
		|| (selection.h264 !== undefined && selection.h264 !== true)
		|| selection.backend !== (selection.jpeg ? 'esp_new_jpeg-software' : null)) throw new Error('Invalid native video decoder selection');
	return selection;
}
export function validateVideoDecoderManifest(manifest, description) {
	const expected = firmwareVideoDecoder(description);
	validateVideoDecoderSelection(manifest);
	if (manifest.jpeg !== expected.jpeg || manifest.h264 !== expected.h264) throw new Error('Video decoder disagrees with the verified package');
	if (expected.jpeg) {
		if (manifest.vendorVersion !== VIDEO_CODEC_VERSION || manifest.vendorSha256 !== VIDEO_CODEC_SHA256)
			throw new Error('Video decoder dependency differs from the pinned version');
	} else if (manifest.vendorVersion !== undefined || manifest.vendorSha256 !== undefined) throw new Error('Unused video decoder dependency');
	if (expected.h264) {
		if (manifest.h264Version !== H264_CODEC_VERSION || manifest.h264Sha256 !== H264_CODEC_SHA256)
			throw new Error('H.264 decoder dependency differs from the pinned version');
	} else if (manifest.h264Version !== undefined || manifest.h264Sha256 !== undefined) throw new Error('Unused H.264 dependency');
	return expected;
}
export function validateVideoDecoderSymbols(symbols, selection, { nativeLibraries = [] } = {}) {
	validateVideoDecoderSelection(selection);
	for (const name of ['jpeg_dec_open', 'jpeg_dec_process']) {
		const present = new RegExp(`\\b[Tt] ${name}\\b`).test(symbols);
		if ((selection.jpeg && !present) || (!selection.jpeg && !nativeLibraries.length && present)) throw new Error(`Native video decoder selection disagrees with linked ${name}`);
	}
	if (!nativeLibraries.length && /\b[Tt] jpeg_enc_\w+\b/.test(symbols)) throw new Error('Unused native JPEG encoder was linked');
	const h264 = /\b[Tt] esp_h264_dec_process\b/.test(symbols);
	if ((selection.h264 && !h264) || (!selection.h264 && !nativeLibraries.length && h264))
		throw new Error('H.264 selection disagrees with linked esp_h264_dec_process');
	if (!nativeLibraries.length && /\b[Tt] esp_h264_enc_\w+\b/.test(symbols)) throw new Error('Unused H.264 encoder was linked');
	return selection.jpeg || !!selection.h264;
}
