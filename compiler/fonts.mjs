// SilicTS static TrueType font assets. Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import { createHash } from 'node:crypto';
import { assetMode } from './assets.mjs';
import { crc32 } from './bytecode.mjs';

export const MAX_FONT_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_FONT_BYTES = 64 * 1024 * 1024;
export const fontSourceBrand = Symbol('SilicTS compiler font source');

function readFont(file) {
	const descriptor = fs.openSync(file, 'r');
	try {
		const before = fs.fstatSync(descriptor);
		if (!before.isFile() || before.size > MAX_FONT_BYTES) throw new Error('Font source must be a regular file no larger than 4 MiB');
		const data = Buffer.alloc(before.size);
		let offset = 0;
		while (offset < data.length) {
			const count = fs.readSync(descriptor, data, offset, data.length - offset, null);
			if (!count) throw new Error('Font source changed while it was being read');
			offset += count;
		}
		const after = fs.fstatSync(descriptor);
		if (fs.readSync(descriptor, Buffer.alloc(1), 0, 1, null) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
			throw new Error('Font source changed while it was being read');
		return data;
	} finally { fs.closeSync(descriptor); }
}

/** Bounded producer preflight; the runtime independently validates the complete
 * supported glyf profile before any bytes reach the native font decoder. */
export function preflightTrueType(data) {
	if (!Buffer.isBuffer(data) || data.length < 12 || data.length > MAX_FONT_BYTES || data.readUInt32BE(0) !== 0x00010000)
		throw new Error('Unsupported font: expected a TrueType glyf .ttf file no larger than 4 MiB (not TTC, CFF/OTF or WOFF)');
	const count = data.readUInt16BE(4);
	if (!count || count > 64 || 12 + count * 16 > data.length) throw new Error('Invalid TrueType table directory');
	const tables = new Map();
	for (let i = 0; i < count; i++) {
		const entry = 12 + i * 16, tag = data.toString('latin1', entry, entry + 4);
		const offset = data.readUInt32BE(entry + 8), length = data.readUInt32BE(entry + 12);
		if (tables.has(tag) || offset < 12 + count * 16 || offset > data.length || length > data.length - offset)
			throw new Error(`Invalid TrueType ${tag} table bounds or duplicate tag`);
		tables.set(tag, data.subarray(offset, offset + length));
	}
	for (const [tag, minimum] of [['head', 54], ['hhea', 36], ['maxp', 32], ['cmap', 4], ['hmtx', 4], ['loca', 4], ['glyf', 1]])
		if (!tables.has(tag) || tables.get(tag).length < minimum) throw new Error(`Unsupported font: missing or truncated TrueType ${tag} table`);
	if (tables.has('fvar') || tables.has('gvar') || tables.has('CFF ') || tables.has('CFF2')) throw new Error('Unsupported font: variable and CFF fonts are not supported');
	const head = tables.get('head'), maxp = tables.get('maxp'), hhea = tables.get('hhea');
	const glyphs = maxp.readUInt16BE(4), metrics = hhea.readUInt16BE(34), location = head.readInt16BE(50), em = head.readUInt16BE(18);
	if (head.readUInt32BE(12) !== 0x5f0f3cf5 || maxp.readUInt32BE(0) !== 0x00010000 || em < 16 || em > 16384 || !glyphs || !metrics || metrics > glyphs || ![0, 1].includes(location))
		throw new Error('Invalid TrueType metrics or glyph index format');
	if (tables.get('loca').length < (glyphs + 1) * (location ? 4 : 2) || tables.get('hmtx').length < metrics * 4 + (glyphs - metrics) * 2)
		throw new Error('Truncated TrueType glyph locations or metrics');
	return data;
}

export class FontAssets {
	faces = [];
	families = [];
	refs = [];
	paths = new Map();
	contents = new Map();
	byteLength = 0;
	constructor(mode = 'embedded') { this.mode = assetMode(mode); }
	add(file) {
		// Rust's canonical paths use the Windows extended-length prefix. Node's
		// JavaScript realpath fallback mis-parses that prefix; the native API keeps
		// both long paths and UNC paths intact.
		const canonical = fs.realpathSync.native(file);
		if (this.paths.has(canonical)) return this.paths.get(canonical);
		const data = preflightTrueType(readFont(canonical));
		const hash = createHash('sha256').update(data).digest('hex');
		let id = this.contents.get(hash);
		if (id === undefined) {
			if (this.faces.length >= 64) throw new Error('At most 64 distinct font faces are supported');
			if (data.length > MAX_TOTAL_FONT_BYTES - this.byteLength) throw new Error('Total font assets exceed 64 MiB');
			id = this.faces.length;
			this.faces.push({ format: 0, data, crc32: crc32(data), ...(this.mode === 'external' ? { path: `assets/${hash}.ttf` } : {}) });
			this.byteLength += data.length;
			this.contents.set(hash, id);
		}
		this.paths.set(canonical, id);
		return id;
	}
	family(value) {
		const source = value?.[fontSourceBrand];
		if (source) return this.pair(this.add(source.file));
		if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['normal', 'bold'].includes(key)) || !value.normal?.[fontSourceBrand] || (value.bold !== undefined && !value.bold?.[fontSourceBrand]))
			throw new Error('fontFamily requires a static .ttf import or { normal: font, bold?: font }');
		const normal = this.add(value.normal[fontSourceBrand].file);
		return this.pair(normal, value.bold === undefined ? normal : this.add(value.bold[fontSourceBrand].file));
	}
	pair(normal, bold = normal) {
		const found = this.families.findIndex(family => family.normal === normal && family.bold === bold);
		if (found >= 0) return found;
		if (this.families.length >= 64) throw new Error('At most 64 font families are supported');
		this.families.push({ normal, bold });
		return this.families.length - 1;
	}
	/**
	 * The font table: `bold` says whether any static style or style binding can
	 * select fontWeight bold. The renderer picks a family's bold face only then,
	 * so otherwise each family uses its normal face for both and the unused bold
	 * faces (including the default Montserrat-Bold) are not packaged.
	 */
	finish(widgets, { bold = true } = {}) {
		if (!widgets.length) return undefined;
		let family = this.refs.find(ref => ref.widget === 0)?.family;
		if (family === undefined) {
			const { managed, vendorRoot } = toolchainPaths();
			const source = process.env.UVM_LVGL_SOURCE ? path.resolve(process.env.UVM_LVGL_SOURCE) : path.join(vendorRoot, 'vendor', 'lvgl');
			const directory = path.join(source, 'fonts');
			try {
				const normal = this.add(path.join(directory, 'DejaVuSans.ttf'));
				family = this.pair(normal, bold ? this.add(path.join(directory, 'Montserrat-Bold.ttf')) : normal);
			} catch (error) {
				const setup = managed ? 'node tools/setup-lvgl.mjs' : 'python platforms/lvgl/setup.py or set UVM_LVGL_SOURCE';
				throw new Error(`Cannot compile default display fonts: ${error.message}. Run ${setup}`);
			}
		}
		return this.selectable(family, bold);
	}
	// Keep the faces a style can select, renumbered in their original order;
	// families that become identical share one entry.
	selectable(defaultFamily, bold) {
		const pairs = this.families.map(family => ({ normal: family.normal, bold: bold ? family.bold : family.normal }));
		const used = [...new Set(pairs.flatMap(pair => [pair.normal, pair.bold]))].sort((a, b) => a - b);
		const face = new Map(used.map((id, index) => [id, index]));
		const families = [], renumbered = pairs.map(pair => {
			const mapped = { normal: face.get(pair.normal), bold: face.get(pair.bold) };
			const found = families.findIndex(family => family.normal === mapped.normal && family.bold === mapped.bold);
			return found >= 0 ? found : families.push(mapped) - 1;
		});
		return {
			faces: used.map(id => this.faces[id]), families, defaultFamily: renumbered[defaultFamily],
			refs: this.refs.map(ref => ({ ...ref, family: renumbered[ref.family] })),
		};
	}
}
