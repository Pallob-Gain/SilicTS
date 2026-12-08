// uVM PNG preflight and compilation assets. No project license selected.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { crc32 } from './bytecode.mjs';

export const MAX_PNG_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_EXTERNAL_IMAGE_BYTES = 64 * 1024 * 1024;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function assetMode(mode = 'embedded') {
	if (!['embedded', 'external'].includes(mode)) throw new Error('Assets must be embedded or external');
	return mode;
}

function readBounded(file) {
	const descriptor = fs.openSync(file, 'r');
	try {
		const stat = fs.fstatSync(descriptor);
		if (!stat.isFile() || stat.size > MAX_PNG_BYTES) throw new Error('PNG source must be a regular file no larger than 8 MiB');
		const data = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < data.length) {
			const count = fs.readSync(descriptor, data, offset, data.length - offset, null);
			if (!count) throw new Error('PNG source changed while it was being read');
			offset += count;
		}
		if (fs.readSync(descriptor, Buffer.alloc(1), 0, 1, null)) throw new Error('PNG source changed while it was being read');
		return data;
	} finally { fs.closeSync(descriptor); }
}

export function decodePng(data) {
	if (!Buffer.isBuffer(data) || data.length > MAX_PNG_BYTES) throw new Error('PNG source exceeds 8 MiB');
	if (data.length < 8 || !data.subarray(0, 8).equals(signature)) throw new Error('Invalid PNG signature');
	let offset = 8, header, palette = 0, transparency = false, gamma = false;
	let hadData = false, dataEnded = false, ended = false;
	const compressed = [];
	while (offset < data.length) {
		if (data.length - offset < 12) throw new Error('Truncated PNG chunk');
		const length = data.readUInt32BE(offset), end = offset + 12 + length;
		if (end > data.length) throw new Error('Truncated PNG chunk data');
		const type = data.toString('ascii', offset + 4, offset + 8);
		const typeBytes = data.subarray(offset + 4, offset + 8);
		if (![...typeBytes].every(byte => (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122)) || (typeBytes[2] & 32))
			throw new Error('Invalid PNG chunk type');
		if (crc32(data.subarray(offset + 4, end - 4)) !== data.readUInt32BE(end - 4)) throw new Error(`Invalid PNG ${type} CRC`);
		const body = data.subarray(offset + 8, end - 4);
		if (!header && type !== 'IHDR') throw new Error('PNG IHDR must be first');
		if (['acTL', 'fcTL', 'fdAT'].includes(type)) throw new Error('Animated PNG (APNG) is unsupported');
		if (type !== 'IDAT' && hadData) dataEnded = true;
		if (type === 'IHDR') {
			if (header || length !== 13) throw new Error('PNG requires one 13-byte IHDR');
			const width = body.readUInt32BE(0), height = body.readUInt32BE(4), depth = body[8], color = body[9];
			if (!width || !height || width > 1024 || height > 1024) throw new Error('PNG dimensions must be 1..1024 pixels');
			if (!depths[color]?.includes(depth)) throw new Error('Unsupported PNG color type or bit depth');
			if (body[10] !== 0 || body[11] !== 0) throw new Error('Unsupported PNG compression or filter method');
			if (body[12] !== 0) throw new Error('Interlaced PNG is unsupported; export a non-interlaced PNG');
			header = { width, height, depth, color };
		} else if (type === 'PLTE') {
			if (palette || hadData || transparency || !length || length % 3 || length > 768 || [0, 4].includes(header.color))
				throw new Error('Invalid PNG palette');
			palette = length / 3;
			if (header.color === 3 && palette > 2 ** header.depth) throw new Error('PNG palette exceeds its bit depth');
		} else if (type === 'tRNS') {
			if (transparency || hadData || ![0, 2, 3].includes(header.color)) throw new Error('Invalid PNG transparency');
			if (header.color === 3) {
				if (!palette || !length || length > palette) throw new Error('Invalid PNG palette transparency');
			} else {
				if (length !== (header.color === 0 ? 2 : 6)) throw new Error('Invalid PNG transparent color');
				for (let index = 0; index < length; index += 2)
					if (body.readUInt16BE(index) >= 2 ** header.depth) throw new Error('PNG transparent color exceeds its bit depth');
			}
			transparency = true;
		} else if (type === 'gAMA') {
			if (gamma || palette || hadData || length !== 4 || !body.readUInt32BE(0)) throw new Error('Invalid PNG gamma chunk');
			gamma = true;
		} else if (type === 'IDAT') {
			if (dataEnded || (header.color === 3 && !palette)) throw new Error('Invalid PNG image data order or missing palette');
			hadData = true; compressed.push(body);
		} else if (type === 'IEND') {
			if (length || !hadData || end !== data.length) throw new Error('Invalid PNG end or trailing data');
			ended = true;
		} else if (!(typeBytes[0] & 32)) throw new Error(`Unsupported critical PNG chunk ${type}`);
		offset = end;
	}
	if (!ended) throw new Error('PNG is missing IEND');
	const expected = (Math.ceil(header.width * channels[header.color] * header.depth / 8) + 1) * header.height;
	const packed = Buffer.concat(compressed);
	const inflated = inflateSync(packed, { maxOutputLength: expected, info: true });
	if (inflated.buffer.length !== expected || inflated.engine.bytesWritten !== packed.length)
		throw new Error('PNG decompressed data size or compressed stream length is invalid');
	// Preflight bounds every allocation before pngjs parses the same immutable
	// bytes. Preserve sample values; gamma/color-profile transformations are not applied.
	const decoded = PNG.sync.read(data, { checkCRC: true });
	if (decoded.width !== header.width || decoded.height !== header.height || decoded.data.length !== header.width * header.height * 4)
		throw new Error('PNG decoder returned inconsistent image dimensions');
	return { width: header.width, height: header.height, data: decoded.data };
}

/**
 * Convert straight-alpha RGBA8 to the RGB565 panels every firmware display uses,
 * in LVGL's own layout: little-endian RGB565, then (only when some pixel is not
 * opaque) one alpha byte per pixel. Channels keep their top 5/6/5 bits, as LVGL
 * does when it draws RGBA8 onto RGB565, so opaque pixels look identical.
 */
export function panelPixels(rgba) {
	const pixels = rgba.length / 4;
	let opaque = true;
	for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { opaque = false; break; }
	const data = Buffer.alloc(pixels * (opaque ? 2 : 3));
	for (let i = 0; i < pixels; i++) {
		const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
		data.writeUInt16LE(((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3), i * 2);
		if (!opaque) data[pixels * 2 + i] = rgba[i * 4 + 3];
	}
	return { format: opaque ? 'rgb565' : 'rgb565a8', data };
}

export class ImageAssets {
	assets = [];
	paths = new Map();
	contents = new Map();
	bytes = 0;
	/** panel: emit the RGB565 panel format (firmware targets) instead of RGBA8. */
	constructor(mode = 'embedded', panel = false) { this.mode = assetMode(mode); this.panel = panel; }
	add(file) {
		const canonical = fs.realpathSync(file);
		if (this.paths.has(canonical)) return this.paths.get(canonical);
		const decoded = { format: 'rgba8', ...decodePng(readBounded(canonical)) };
		const hash = `${decoded.width}x${decoded.height}:` + createHash('sha256').update(decoded.data).digest('hex');
		let index = this.contents.get(hash);
		if (index === undefined) {
			if (this.assets.length >= 128) throw new Error('At most 128 distinct image assets are supported');
			if (this.panel) Object.assign(decoded, panelPixels(decoded.data));
			const limit = this.mode === 'external' ? MAX_EXTERNAL_IMAGE_BYTES : MAX_IMAGE_BYTES;
			if (this.bytes + decoded.data.length > limit) throw new Error(`Decoded image assets exceed ${limit / 1048576} MiB`);
			if (this.mode === 'external') {
				const dimensions = Buffer.alloc(4);
				dimensions.writeUInt16LE(decoded.width); dimensions.writeUInt16LE(decoded.height, 2);
				const digest = createHash('sha256').update(dimensions).update(decoded.data).digest('hex');
				decoded.path = `assets/${digest}.${decoded.format}`;
				decoded.crc32 = crc32(decoded.data);
			}
			index = this.assets.length;
			this.assets.push(decoded); this.contents.set(hash, index); this.bytes += decoded.data.length;
		}
		this.paths.set(canonical, index);
		return index;
	}
}
