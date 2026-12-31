// SilicTS offline migration of pinned ESP vendor downloads. Project license not selected.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants, copyFile, link, lstat, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import lvgl from '../platforms/lvgl/vendor.json' with { type: 'json' };
import { USB_DFU_COMPONENT } from './setup-usb-dfu.mjs';
import { AUDIO_CODEC_VERSION, AUDIO_CODEC_SHA256 } from './audio-codec.mjs';
import { AUDIO_DECODERS_VERSION, AUDIO_DECODERS_SHA256 } from './firmware-audio-decoders.mjs';
import { VIDEO_CODEC_VERSION, VIDEO_CODEC_SHA256 } from './video-codec.mjs';
import { H264_CODEC_VERSION, H264_CODEC_SHA256 } from './h264-codec.mjs';
import { OPENH264_REVISION, OPENH264_SHA256 } from './openh264-codec.mjs';

// All destinations are relative to the resolved vendor root. Never copy a
// developer's expanded sources, build trees, customizations or cache stamps.
export const vendorArchives = Object.freeze([
	{ name: 'lvgl', relative: `vendor/lvgl-v${lvgl.version}.zip`, sha256: lvgl.sha256 },
	{ name: 'tinyusb', relative: 'esp/usb-dfu/downloads/tinyusb-0.17.0_2.zip', sha256: USB_DFU_COMPONENT.sha256 },
	{ name: 'esp_codec_dev', relative: `audio-codec/esp_codec_dev-${AUDIO_CODEC_VERSION}.zip`, sha256: AUDIO_CODEC_SHA256 },
	{ name: 'esp_audio_codec', relative: `audio-decoders/esp_audio_codec-${AUDIO_DECODERS_VERSION}.zip`, sha256: AUDIO_DECODERS_SHA256 },
	{ name: 'esp_new_jpeg', relative: `video-codec/esp_new_jpeg-${VIDEO_CODEC_VERSION}.zip`, sha256: VIDEO_CODEC_SHA256 },
	{ name: 'esp_h264', relative: `video-codec/esp_h264-${H264_CODEC_VERSION}.zip`, sha256: H264_CODEC_SHA256 },
	{ name: 'openh264', relative: `video-codec/openh264-esp32-${OPENH264_REVISION}.zip`, sha256: OPENH264_SHA256 },
].map(Object.freeze));

async function inspect(root, relative, sha256) {
	const parts = relative.split('/');
	let file = root;
	try {
		for (const [i, name] of parts.entries()) {
			file = join(file, name);
			const info = await lstat(file);
			if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile()) return 'invalid';
		}
		const digest = createHash('sha256');
		for await (const chunk of createReadStream(file)) digest.update(chunk);
		return digest.digest('hex') === sha256 ? 'valid' : 'invalid';
	} catch (error) {
		if (error.code === 'ENOENT') return 'missing';
		throw error;
	}
}

async function importArchive(sourceRoot, destinationRoot, { name, relative, sha256 }) {
	const existing = await inspect(destinationRoot, relative, sha256);
	if (existing !== 'missing') return existing === 'valid' ? 'reused' : 'invalid';
	let input = relative;
	let state = await inspect(sourceRoot, input, sha256);
	if (state === 'missing' && name === 'esp_new_jpeg') {
		input = `vendor/esp-new-jpeg-${VIDEO_CODEC_VERSION}.zip`;
		state = await inspect(sourceRoot, input, sha256);
	}
	if (state !== 'valid') return state;

	const destination = join(destinationRoot, relative);
	const staging = relative + '.' + randomUUID() + '.tmp';
	const temporary = join(destinationRoot, staging);
	await mkdir(dirname(destination), { recursive: true });
	await copyFile(join(sourceRoot, input), temporary, constants.COPYFILE_EXCL);
	try {
		// Verify the private copy too, then publish without replacing a file
		// created by a concurrent import. No links back to the checkout.
		if (await inspect(destinationRoot, staging, sha256) !== 'valid') return 'invalid';
		try {
			try {
				await link(temporary, destination);
			} catch (error) {
				// Some portable homes cannot create hard links. Keep the same
				// no-overwrite rule even on these filesystems.
				if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
				await copyFile(temporary, destination, constants.COPYFILE_EXCL);
			}
			return 'imported';
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;
			return await inspect(destinationRoot, relative, sha256) === 'valid' ? 'reused' : 'invalid';
		}
	} finally {
		await unlink(temporary);
	}
}

export async function importVendorArchives({ sourceRoot, destinationRoot }) {
	const result = { imported: [], reused: [], missing: [], invalid: [] };
	for (const archive of vendorArchives) {
		const status = await importArchive(sourceRoot, destinationRoot, archive);
		result[status].push(archive.name);
	}
	return result;
}
