// SilicTS selected JPEG decoder build policy. Project license not selected.
import { VIDEO_CODEC_VERSION, VIDEO_CODEC_SHA256 } from './video-codec.mjs';
export function firmwareVideoDecoder(description) {
	const jpeg = (description.nativeImports ?? []).some(binding => binding.name === 'silicts.video.jpeg.present');
	return { version: 1, jpeg, backend: jpeg ? 'esp_new_jpeg-software' : null };
}
export function validateVideoDecoderSelection(selection) {
	if (!selection || selection.version !== 1 || typeof selection.jpeg !== 'boolean'
		|| selection.backend !== (selection.jpeg ? 'esp_new_jpeg-software' : null)) throw new Error('Invalid native video decoder selection');
	return selection;
}
export function validateVideoDecoderManifest(manifest, description) {
	const expected = firmwareVideoDecoder(description);
	if (manifest === undefined && !expected.jpeg) return undefined;
	validateVideoDecoderSelection(manifest);
	if (manifest.jpeg !== expected.jpeg) throw new Error('Video decoder disagrees with the verified package');
	if (expected.jpeg) {
		if (manifest.vendorVersion !== VIDEO_CODEC_VERSION || manifest.vendorSha256 !== VIDEO_CODEC_SHA256)
			throw new Error('Video decoder dependency differs from the pinned version');
	} else if (manifest.vendorVersion !== undefined || manifest.vendorSha256 !== undefined) throw new Error('Unused video decoder dependency');
	return expected;
}
export function validateVideoDecoderSymbols(symbols, selection, { nativeLibraries = [] } = {}) {
	validateVideoDecoderSelection(selection);
	for (const name of ['jpeg_dec_open', 'jpeg_dec_process']) {
		const present = new RegExp(`\\b[Tt] ${name}\\b`).test(symbols);
		if ((selection.jpeg && !present) || (!selection.jpeg && !nativeLibraries.length && present)) throw new Error(`Native video decoder selection disagrees with linked ${name}`);
	}
	if (!nativeLibraries.length && /\b[Tt] jpeg_enc_\w+\b/.test(symbols)) throw new Error('Unused native JPEG encoder was linked');
	return selection.jpeg;
}
