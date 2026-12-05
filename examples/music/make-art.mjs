// SilicTS music example: regenerate the circular album photos.
// Crops the original LVGL music demo cover photos (MIT; see
// THIRD_PARTY_NOTICES.md) into alpha-masked circles; the animated spectrum
// ring around them is drawn natively at runtime by the Canvas widget.
// Host-side tool only. Project license not selected.
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { decodePng } from '../../compiler/assets.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const revision = '71d59e8d9727f7e0e1d45d0f6b382f80dec440d6';

const SIZE = 112;
const CENTER = SIZE / 2;
const RADIUS = SIZE / 2 - 1;

function crc32(bytes) {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
	const header = Buffer.alloc(4);
	header.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const tail = Buffer.alloc(4);
	tail.writeUInt32BE(crc32(body));
	return Buffer.concat([header, body, tail]);
}
function encodePng(width, height, rgba) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const raw = Buffer.alloc(height * (1 + width * 4));
	for (let y = 0; y < height; y++) rgba.copy(raw, y * (1 + width * 4) + 1, y * width * 4, (y + 1) * width * 4);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
	]);
}

function fetchCover(index) {
	const file = join(tmpdir(), `lvgl-cover-${index}.png`);
	if (!existsSync(file)) {
		const url = `https://raw.githubusercontent.com/lvgl/lvgl/${revision}/demos/music/assets/png/272_png/cover_${index}.png`;
		execFileSync('curl.exe', ['-sL', url, '-o', file]);
	}
	return decodePng(readFileSync(file));
}

function bilinear(source, x, y) {
	const x0 = Math.max(0, Math.min(source.width - 1, Math.floor(x)));
	const y0 = Math.max(0, Math.min(source.height - 1, Math.floor(y)));
	const x1 = Math.min(source.width - 1, x0 + 1);
	const y1 = Math.min(source.height - 1, y0 + 1);
	const fx = x - x0;
	const fy = y - y0;
	const sample = [0, 0, 0, 0];
	for (let channel = 0; channel < 4; channel++) {
		const top = source.data[(y0 * source.width + x0) * 4 + channel] * (1 - fx) + source.data[(y0 * source.width + x1) * 4 + channel] * fx;
		const bottom = source.data[(y1 * source.width + x0) * 4 + channel] * (1 - fx) + source.data[(y1 * source.width + x1) * 4 + channel] * fx;
		sample[channel] = Math.round(top * (1 - fy) + bottom * fy);
	}
	return sample;
}

// Deterministic per-tick pattern so frames animate but stay reproducible.
function renderPhoto(cover) {
	const out = Buffer.alloc(SIZE * SIZE * 4);
	const sourceScale = (Math.min(cover.width, cover.height) / 2 - 1) / RADIUS;
	const sx = cover.width / 2;
	const sy = cover.height / 2;
	for (let y = 0; y < SIZE; y++) {
		for (let x = 0; x < SIZE; x++) {
			const dx = x + 0.5 - CENTER;
			const dy = y + 0.5 - CENTER;
			const radius = Math.sqrt(dx * dx + dy * dy);
			if (radius > RADIUS) continue;
			const offset = (y * SIZE + x) * 4;
			const [r, g, b] = bilinear(cover, sx + dx * sourceScale, sy + dy * sourceScale);
			out[offset] = r;
			out[offset + 1] = g;
			out[offset + 2] = b;
			// Soft antialiased photo edge.
			out[offset + 3] = radius > RADIUS - 1 ? Math.round((RADIUS - radius) * 255) : 255;
		}
	}
	return out;
}

for (let index = 1; index <= 3; index++) {
	const cover = fetchCover(index);
	const file = join(here, 'assets', `photo_${index - 1}.png`);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, encodePng(SIZE, SIZE, renderPhoto(cover)));
	console.log('wrote', file);
}
console.log('Done: 3 circular album photos.');
