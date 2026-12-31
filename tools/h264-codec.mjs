// SilicTS pinned ESP32-S3 H.264 software decoder. Project license not selected.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { toolchainPaths } from './toolchain-paths.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
export const H264_CODEC_VERSION = '1.1.3';
export const H264_CODEC_SHA256 = 'f58f5124ab31daaad05accea72386a32ecb620168eeed7a6720c13e09481985a';
export const H264_CODEC_URL = 'https://components.espressif.com/api/downloads/?object_type=component&object_id=a0e5f213-1421-4bb4-bd58-1660bde4d9c5';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Only the ESP32-S3 tinyh264 decoder and its ESP-IDF 5.3+ wrappers.
// No OpenH264 encoder, P4 HAL, vendor examples or component-wide Kconfig.
const files = {
	'LICENSE': 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
	'interface/include/esp_h264_dec.h': 'b040a649f143152ce725ff51a7ae5a722f220e9e84a4fae5aa2d0414fc9e4e63',
	'interface/include/esp_h264_dec_param.h': 'a625c4bf495c2ba82d881ad09d131244c825c88fc722f5f26564020a11067ed6',
	'interface/include/esp_h264_types.h': '0db59304481ac0fce4640a9cc2a33f2754fd1f787089d51f76ee8919ce478933',
	'interface/src/esp_h264_dec.c': 'fa65b0b79f334c95c335bf6980fcdd86ab70d0836a29389cc6bf448355df4296',
	'interface/src/esp_h264_dec_param.c': 'cc9a9974869e8e5ec1a557af7ef1716562dcf699fccf883205db4d2dda850f10',
	'port/inc/esp_h264_cache.h': 'efc0534f11d8f65a8c2e3daf0be2f4698e3ac5f1a391c853e533def8845f4197',
	'port/inc/esp_h264_check.h': 'c4b9a4c89cb667387d0a6773ac79a4bfbb0b884d7a87da34bb303c4b5dd2cbce',
	'port/include/esp_h264_alloc.h': '22abc46d69b46a7d508c44dbef1b88f5205744072fd26c97a5f67485c677f312',
	'port/src/esp_h264_alloc.c': '490b626dd5de212f7781c319061165846965a2c1c1652c76f6ec83197434c59b',
	'port/src/esp_h264_cache.c': 'ad3a681f1ba9c97e82ac01d9deb3eef3e8a42eecf9965af325ecd940255f8d48',
	'sw/include/esp_h264_dec_sw.h': 'a2896bd47c55ec3eb9482beaa4241d5935c88db57a4c11d50f6956aaa9e79b4f',
	'sw/libs/esp32s3/libtinyh264.a': '492e423fdb4fff3a1938c1df8fda50f75c90d581eddb6af6a85fa3c5d89a5e0b',
	'sw/libs/tinyh264_inc/basetype.h': 'fe0cab0d93808a21ccb8cc9899e1310b757a9d437d7b4d5fbfa9d158f470545e',
	'sw/libs/tinyh264_inc/h264bsd_decoder.h': 'c0de19f51c407adbe8e5043ad88cf76a80cb4f31fa3af78f95fe26a8b0bd0861',
	'sw/src/esp_h264_dec_sw.c': 'f7286b88e9b6a3491ed197a070b39ebc6d8a8e50d68034761922f3649afae205',
};
const names = Object.keys(files);
const includes = ['interface/include', 'port/inc', 'port/include', 'sw/include', 'sw/libs/tinyh264_inc'];

async function verify(directory) {
	const stat = await fs.lstat(directory);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid H.264 codec cache directory');
	let count = 0;
	async function walk(relative) {
		for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
			const name = relative ? relative + '/' + entry.name : entry.name;
			if (entry.isDirectory() && names.some(file => file.startsWith(name + '/'))) {
				await walk(name);
			} else if (entry.isFile() && Object.hasOwn(files, name)) {
				if (digest(await fs.readFile(path.join(directory, name))) !== files[name])
					throw new Error('H.264 codec cache checksum mismatch: ' + name);
				count++;
			} else throw new Error('Unexpected H.264 codec cache entry: ' + name);
		}
	}
	await walk('');
	if (count !== names.length) throw new Error('Incomplete H.264 codec cache');
}

async function archiveBytes(filename, provided, setup) {
	let bytes;
	try { bytes = await fs.readFile(filename); }
	catch (error) {
		if (provided || error.code !== 'ENOENT') throw error;
		if (!setup && toolchainPaths({ root }).managed) throw new Error('Missing pinned H.264 codec archive. Run firmware with --setup.');
		const response = await fetch(H264_CODEC_URL, { signal: AbortSignal.timeout(60000) });
		if (!response.ok) throw new Error('H.264 codec download failed: HTTP ' + response.status);
		const chunks = [];
		let length = 0;
		for await (const chunk of response.body) {
			length += chunk.length;
			if (length > 16 * 1024 * 1024) throw new Error('H.264 codec archive exceeds download bound');
			chunks.push(chunk);
		}
		bytes = Buffer.concat(chunks);
	}
	if (digest(bytes) !== H264_CODEC_SHA256) throw new Error('Pinned H.264 codec archive checksum mismatch');
	return bytes;
}

export async function prepareH264Codec({
	setup = false, cacheDirectory = path.join(toolchainPaths({ root }).vendorRoot, 'video-codec'),
	python = process.env.UVM_PYTHON ?? 'python', archive,
} = {}) {
	cacheDirectory = path.resolve(cacheDirectory);
	await fs.mkdir(cacheDirectory, { recursive: true });
	const base = 'esp_h264-' + H264_CODEC_VERSION;
	const directory = path.join(cacheDirectory, base + '-' + H264_CODEC_SHA256.slice(0, 12));
	const exists = await fs.lstat(directory).catch(error => {
		if (error.code !== 'ENOENT') throw error;
		return null;
	});
	if (!exists) {
		const filename = path.join(cacheDirectory, base + '.zip');
		const bytes = await archiveBytes(archive ?? filename, archive != null, setup);
		const temporary = await fs.mkdtemp(path.join(cacheDirectory, 'extract-h264-'));
		try {
			const input = path.join(temporary, 'component.zip');
			const unpacked = path.join(temporary, 'unpacked');
			const selected = path.join(temporary, 'selected');
			await fs.mkdir(unpacked);
			await fs.writeFile(input, bytes, { flag: 'wx' });
			const result = spawnSync(python, [path.join(root, 'native/tools/extract_zip.py'), input, unpacked],
				{ encoding: 'utf8', windowsHide: true, timeout: 30000 });
			if (result.error || result.status !== 0)
				throw new Error('H.264 codec extraction failed: ' + (result.error?.message ?? result.stderr));
			for (const name of names) {
				const target = path.join(selected, name);
				await fs.mkdir(path.dirname(target), { recursive: true });
				await fs.copyFile(path.join(unpacked, 'esp_h264', name), target);
			}
			await verify(selected);
			// A concurrent builder may have published the same verified cache.
			try { await fs.copyFile(input, filename, fs.constants.COPYFILE_EXCL); }
			catch (error) { if (error.code !== 'EEXIST') throw error; }
			try { await fs.rename(selected, directory); }
			catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
		} finally {
			if (path.dirname(temporary) === cacheDirectory)
				await fs.rm(temporary, { recursive: true, force: true });
		}
	}
	await verify(directory);
	const local = name => path.join(directory, name);
	return {
		directory, library: local('sw/libs/esp32s3/libtinyh264.a'),
		includeDirectories: includes.map(local),
		headers: names.filter(name => name.endsWith('.h')).map(local),
		sources: names.filter(name => name.endsWith('.c')).map(local),
		license: local('LICENSE'), version: H264_CODEC_VERSION, sha256: H264_CODEC_SHA256,
	};
}
