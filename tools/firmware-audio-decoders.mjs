// SilicTS pinned native MP3/AAC provisioning. Project license not selected.
// ESP32 firmware only: upstream binaries are licensed exclusively for Espressif products.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { toolchainPaths } from './toolchain-paths.mjs';
import { resolveDecoder } from '../hardware/decoders.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const AUDIO_DECODERS_VERSION = '2.6.2';
export const AUDIO_DECODERS_SHA256 = '97ef6143d23a313cabb045c12834f22617f0b0f88928b246e7fae3d84c21ffcf';
export const AUDIO_DECODERS_URL = 'https://components.espressif.com/api/downloads/?object_id=c3f851f5-3b84-444b-8807-bd22d9e425f6&object_type=component';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const files = {
	'LICENSE': 'f9af95d73bd683a810ed8dc655b2af91258852934ba8e687ddcfaaf54ff2d755',
	'README.md': '9d93788535397eb562e9fb0606446dc3e8f96efbb6ff64e283113c033227e123',
	'include/esp_audio_types.h': '51b85195e45e4060ca217b0e0b2f268013941a9893d50d86d91341a4b4f14237',
	'include/decoder/esp_audio_dec.h': 'be3eca50795e9ee603d7cbc14d7d48dbc8993b718fa090fc3831021306961435',
	'include/decoder/esp_audio_dec_reg.h': '6b4b60f16d48851b6cad02b4e870a9eb287976d66a563538185c515579a2c1cd',
	'include/decoder/impl/esp_mp3_dec.h': '5ff16647eddaed0e5b3a5dd3e0b931420f775ec0a91a909192a0e41facd37e1b',
	'include/decoder/impl/esp_aac_dec.h': 'c4f8a48fe6007b59cc860403d4432c87bd4925079fd580777737a7f6a41170ea',
	'lib/esp32s3/libesp_audio_codec.a': 'dc511e7ac323fd7a32a50ecb022608ec21a2e4eab3b5e075cf7fa1478612293c',
};

/** Recorded in the manifest beside firmware.features. */
export function firmwareAudioDecoders(description) {
	const names = new Set((description.nativeImports ?? []).map(binding => binding.name));
	const codecs = ['mp3', 'aac'].filter(codec => names.has(`silicts.audio.${codec}.open`));
	// Manifest v1 has one shared backend for all linked audio codecs.
	const backends = new Set(codecs.map(codec => resolveDecoder(description.application?.chip, codec)));
	if (backends.size > 1) throw new Error('Selected audio decoders require incompatible backends');
	return { version: 1, codecs, backend: backends.values().next().value ?? null };
}
export function validateAudioDecoderSelection(selection) {
	if (!selection || selection.version !== 1 || !Array.isArray(selection.codecs)
		|| selection.codecs.some((codec, index) => !['mp3', 'aac'].includes(codec) || selection.codecs.indexOf(codec) !== index)
		|| JSON.stringify(selection.codecs) !== JSON.stringify(['mp3', 'aac'].filter(codec => selection.codecs.includes(codec)))
		|| selection.backend !== (selection.codecs.length ? 'esp_audio_codec-software' : null))
		throw new Error('Invalid native audio decoder selection');
	return selection;
}
export function validateAudioDecoderManifest(manifest, description) {
	const expected = firmwareAudioDecoders(description);
	validateAudioDecoderSelection(manifest);
	if (manifest.backend !== expected.backend || JSON.stringify(manifest.codecs) !== JSON.stringify(expected.codecs))
		throw new Error('Audio decoders disagree with the verified package');
	if (expected.codecs.length) {
		if (manifest.vendorVersion !== AUDIO_DECODERS_VERSION || manifest.vendorSha256 !== AUDIO_DECODERS_SHA256)
			throw new Error('Audio decoder dependency differs from the pinned version');
	} else if (manifest.vendorVersion !== undefined || manifest.vendorSha256 !== undefined) throw new Error('Unused audio decoder dependency');
	return expected;
}
export function validateAudioDecoderSymbols(symbols, selection, { nativeLibraries = [] } = {}) {
	validateAudioDecoderSelection(selection);
	const present = name => new RegExp(`\\b[Tt] ${name}\\b`).test(symbols);
	for (const codec of ['mp3', 'aac']) {
		const selected = selection.codecs.includes(codec);
		for (const operation of ['open', 'decode', 'close']) {
			const name = `esp_${codec}_dec_${operation}`;
			if ((selected && !present(name)) || (!selected && !nativeLibraries.length && present(name))) throw new Error(`Native audio decoder selection disagrees with linked ${name}`);
		}
	}
	// The selected sink uses direct calls. No default registry, generic stream
	// parser, other codecs, or encoders belong in its final link.
	if (!nativeLibraries.length && /\b[Tt] esp_(?:audio_(?:simple_dec(?:_\w+)?|dec_register_default|enc_register_default)|(?:opus|flac|vorbis|amrnb|amrwb|alac|sbc|lc3|g722|g711)[_\w]*_(?:open|decode)|[a-z0-9]+_enc_(?:open|process|encode))\b/.test(symbols))
		throw new Error('Unused native audio codec or decoder registry was linked');
	return selection.codecs;
}
async function verify(directory) {
	const base = await fs.lstat(directory);
	if (!base.isDirectory() || base.isSymbolicLink()) throw new Error('Invalid audio decoder cache directory');
	const found = [];
	async function walk(at, prefix = '') {
		for (const item of await fs.readdir(at, { withFileTypes: true })) {
			const name = prefix + item.name;
			if (item.isSymbolicLink()) throw new Error('Audio decoder cache must not contain symbolic links');
			if (item.isDirectory()) await walk(path.join(at, item.name), name + '/');
			else if (item.isFile()) found.push(name);
			else throw new Error('Invalid audio decoder cache entry');
		}
	}
	await walk(directory);
	if (found.length !== Object.keys(files).length || found.some(name => !Object.hasOwn(files, name)))
		throw new Error('Audio decoder cache contains unexpected files');
	for (const [name, hash] of Object.entries(files))
		if (digest(await fs.readFile(path.join(directory, name))) !== hash) throw new Error(`Audio decoder cache content mismatch: ${name}`);
}
export async function prepareAudioDecoders({ setup = false, cacheDirectory = path.join(toolchainPaths({ root }).vendorRoot, 'audio-decoders'), python = process.env.UVM_PYTHON ?? 'python', archive: providedArchive } = {}) {
	cacheDirectory = path.resolve(cacheDirectory);
	await fs.mkdir(cacheDirectory, { recursive: true });
	const directory = path.join(cacheDirectory, `esp_audio_codec-${AUDIO_DECODERS_VERSION}-${AUDIO_DECODERS_SHA256.slice(0, 12)}`);
	let exists = true;
	try { await fs.lstat(directory); } catch (error) { if (error.code === 'ENOENT') exists = false; else throw error; }
	if (!exists) {
		const archive = providedArchive ? path.resolve(providedArchive) : path.join(cacheDirectory, `esp_audio_codec-${AUDIO_DECODERS_VERSION}.zip`);
		let bytes;
		try { bytes = await fs.readFile(archive); } catch (error) { if (error.code !== 'ENOENT' || providedArchive) throw error; }
		if (bytes && digest(bytes) !== AUDIO_DECODERS_SHA256) throw new Error('Pinned audio decoder archive checksum mismatch');
		if (!bytes) {
			if (!setup && toolchainPaths({ root }).managed) throw new Error('Missing pinned audio decoder archive. Run firmware with --setup.');
			const response = await fetch(AUDIO_DECODERS_URL, { signal: AbortSignal.timeout(60000) });
			if (!response.ok) throw new Error(`Audio decoder download failed: HTTP ${response.status}`);
			const parts = []; let size = 0;
			for await (const chunk of response.body) {
				size += chunk.length;
				if (size > 24 * 1024 * 1024) throw new Error('Audio decoder archive exceeds 24 MiB');
				parts.push(chunk);
			}
			bytes = Buffer.concat(parts);
			if (digest(bytes) !== AUDIO_DECODERS_SHA256) throw new Error('Pinned audio decoder archive checksum mismatch');
			await fs.writeFile(archive, bytes, { flag: 'wx' });
		}
		const temporary = path.join(cacheDirectory, 'extract-' + randomUUID());
		const selected = path.join(cacheDirectory, 'selected-' + randomUUID());
		await fs.mkdir(temporary); await fs.mkdir(selected);
		try {
			const result = spawnSync(python, [path.join(root, 'native/tools/extract_zip.py'), archive, temporary], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
			if (result.error || result.status !== 0) throw new Error(`Audio decoder extraction failed: ${result.error?.message ?? result.stderr}`);
			for (const name of Object.keys(files)) {
				const target = path.join(selected, name);
				await fs.mkdir(path.dirname(target), { recursive: true });
				await fs.copyFile(path.join(temporary, 'esp_audio_codec', name), target);
			}
			await verify(selected); await fs.rename(selected, directory);
		} finally {
			// Only unique direct children created by this invocation are removed.
			for (const item of [temporary, selected]) {
				if (path.dirname(item) !== cacheDirectory) throw new Error('Invalid decoder temporary directory');
				await fs.rm(item, { recursive: true, force: true });
			}
		}
	}
	await verify(directory);
	return {
		version: AUDIO_DECODERS_VERSION, sha256: AUDIO_DECODERS_SHA256, directory,
		// Ordinary archive linking, never WHOLE_ARCHIVE: direct decoder calls pull only used code.
		library: path.join(directory, 'lib/esp32s3/libesp_audio_codec.a'),
		includeDirectories: ['include', 'include/decoder', 'include/decoder/impl'].map(name => path.join(directory, name)),
		license: path.join(directory, 'LICENSE'), readme: path.join(directory, 'README.md'),
	};
}
