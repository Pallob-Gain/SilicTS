// SilicTS selected video decoder build policy. Project license not selected.
import { resolveDecoder } from '../hardware/decoders.mjs';
import { VIDEO_CODEC_VERSION, VIDEO_CODEC_SHA256 } from './video-codec.mjs';
import { H264_CODEC_VERSION, H264_CODEC_SHA256 } from './h264-codec.mjs';
import { OPENH264_VERSION, OPENH264_SHA256, OPENH264_TREE_SHA256 } from './openh264-codec.mjs';

// Only for builds without external memory. The pinned allocator has two paths,
// SPIRAM-only under ESP_PLATFORM and standard malloc/free otherwise. Select the
// latter for that translation unit alone. IDF malloc then uses internal RAM.
export function openH264MemoryOptions(dependency, quote) {
	const allocators = dependency.sources.filter(file => file.replaceAll('\\', '/').endsWith('/codec/common/src/memory_align.cpp'));
	if (allocators.length !== 1) throw new Error('Expected one pinned OpenH264 allocator source');
	return 'set_property(SOURCE ' + quote(allocators[0]) + ' APPEND PROPERTY COMPILE_OPTIONS -UESP_PLATFORM)\n';
}

export function firmwareVideoDecoder(description, decoder) {
	if (decoder !== undefined && !['esp-h264', 'openh264'].includes(decoder)) throw new Error('--h264-decoder must be esp-h264 or openh264');
	const jpeg = (description.nativeImports ?? []).some(binding => binding.name === 'silicts.video.jpeg.present');
	const h264 = (description.nativeImports ?? []).some(binding =>
		binding.name === 'silicts.video.h264.present' || binding.name === 'silicts.video.h264.advance');
	const chip = description.application?.chip;
	const backend = jpeg ? resolveDecoder(chip, 'jpeg') : null;
	const h264Provider = h264 ? resolveDecoder(chip, 'h264', decoder) : null;
	return { version: 1, jpeg, backend, ...(h264 ? { h264: true } : {}), ...(h264Provider === 'openh264' ? { openh264: true } : {}) };
}
export function validateVideoDecoderSelection(selection, chip) {
	if (!selection || selection.version !== 1 || typeof selection.jpeg !== 'boolean'
		|| (selection.h264 !== undefined && selection.h264 !== true)
		|| (selection.openh264 !== undefined && (selection.h264 !== true || selection.openh264 !== true))
		|| (selection.jpeg ? !['esp_new_jpeg-software', 'esp_driver_jpeg-hardware'].includes(selection.backend) : selection.backend !== null))
		throw new Error('Invalid native video decoder selection');
	if (chip !== undefined) {
		if (selection.jpeg && selection.backend !== resolveDecoder(chip, 'jpeg'))
			throw new Error('JPEG decoder disagrees with the selected core');
		if (selection.h264) resolveDecoder(chip, 'h264', selection.openh264 ? 'openh264' : 'esp-h264');
	}
	return selection;
}
export function validateVideoDecoderManifest(manifest, description) {
	validateVideoDecoderSelection(manifest);
	const expected = firmwareVideoDecoder(description, manifest.openh264 ? 'openh264' : 'esp-h264');
	if (manifest.jpeg !== expected.jpeg || manifest.backend !== expected.backend
		|| manifest.h264 !== expected.h264 || manifest.openh264 !== expected.openh264)
		throw new Error('Video decoder disagrees with the verified package');
	if (expected.backend === 'esp_new_jpeg-software') {
		if (manifest.vendorVersion !== VIDEO_CODEC_VERSION || manifest.vendorSha256 !== VIDEO_CODEC_SHA256)
			throw new Error('Video decoder dependency differs from the pinned version');
	} else if (manifest.vendorVersion !== undefined || manifest.vendorSha256 !== undefined) throw new Error('Unused video decoder dependency');
	if (manifest.h264TreeSha256 !== (expected.openh264 ? OPENH264_TREE_SHA256 : undefined))
		throw new Error('H.264 decoder sources differ from the pinned version');
	if (expected.h264) {
		const version = expected.openh264 ? OPENH264_VERSION : H264_CODEC_VERSION;
		const checksum = expected.openh264 ? OPENH264_SHA256 : H264_CODEC_SHA256;
		if (manifest.h264Version !== version || manifest.h264Sha256 !== checksum)
			throw new Error('H.264 decoder dependency differs from the pinned version');
	} else if (manifest.h264Version !== undefined || manifest.h264Sha256 !== undefined) throw new Error('Unused H.264 dependency');
	return expected;
}
export function validateVideoDecoderSymbols(symbols, selection, { nativeLibraries = [], internalOnly = false } = {}) {
	validateVideoDecoderSelection(selection);
	const providers = {
		'esp_new_jpeg-software': ['jpeg_dec_open', 'jpeg_dec_process'],
		'esp_driver_jpeg-hardware': ['jpeg_new_decoder_engine', 'jpeg_alloc_decoder_mem', 'jpeg_decoder_process', 'jpeg_del_decoder_engine'],
	};
	for (const [backend, names] of Object.entries(providers)) for (const name of names) {
		const selected = selection.backend === backend && !(internalOnly && name === 'jpeg_alloc_decoder_mem');
		const present = new RegExp(`\\b[Tt] ${name}\\b`).test(symbols);
		if ((selected && !present) || (!selected && !nativeLibraries.length && present)) throw new Error(`Native video decoder selection disagrees with linked ${name}`);
	}
	if (!nativeLibraries.length && /\b[Tt] jpeg_(?:enc_\w+|encoder_process|new_encoder_engine)\b/.test(symbols)) throw new Error('Unused native JPEG encoder was linked');
	const h264 = /\b[Tt] esp_h264_dec_process\b/.test(symbols);
	const openh264 = /\b[Tt] WelsCreateDecoder\b/.test(symbols);
	if ((selection.openh264 && !openh264) || (!selection.openh264 && openh264 && !nativeLibraries.length))
		throw new Error('H.264 selection disagrees with linked WelsCreateDecoder');
	if (!nativeLibraries.length && /\b[Tt] WelsCreateSVCEncoder\b/.test(symbols)) throw new Error('Unused OpenH264 encoder was linked');
	const compact = selection.h264 && !selection.openh264;
	if ((compact && !h264) || (!compact && !nativeLibraries.length && h264))
		throw new Error('H.264 selection disagrees with linked esp_h264_dec_process');
	if (!nativeLibraries.length && /\b[Tt] esp_h264_enc_\w+\b/.test(symbols)) throw new Error('Unused H.264 encoder was linked');
	return selection.jpeg || !!selection.h264;
}
