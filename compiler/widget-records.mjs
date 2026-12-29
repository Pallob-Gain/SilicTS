// SilicTS compiled widget style and native-control configuration records (UVM37).
// Project license not selected.
//
// The compiler resolves styles and control configuration to compact binary
// records. The runtime validates them once at package load and the renderer
// decodes the same bytes at mount; no JSON is parsed on the device.
// Layout: docs/spec/package-v37.md.

// Property id = index + 1. Ids 1..8 are numbers, 9..11 RGBA colors, 12..16 enums.
export const STYLE_PROPERTIES = Object.freeze(['width', 'height', 'flex', 'padding', 'gap', 'fontSize', 'borderRadius', 'borderWidth',
	'color', 'backgroundColor', 'borderColor', 'flexDirection', 'alignItems', 'justifyContent', 'fontWeight', 'textAlign']);
const STYLE_ENUMS = Object.freeze({
	flexDirection: ['column', 'row'],
	alignItems: ['flex-start', 'center', 'flex-end', 'stretch'],
	justifyContent: ['flex-start', 'center', 'flex-end'],
	fontWeight: ['normal', 'bold'],
	textAlign: ['left', 'center', 'right'],
});
const NAMED_COLORS = Object.freeze({
	transparent: [0, 0, 0, 0], black: [0, 0, 0, 255], white: [255, 255, 255, 255], red: [255, 0, 0, 255],
	green: [0, 128, 0, 255], lime: [0, 255, 0, 255], blue: [0, 0, 255, 255], yellow: [255, 255, 0, 255],
	cyan: [0, 255, 255, 255], aqua: [0, 255, 255, 255], magenta: [255, 0, 255, 255], fuchsia: [255, 0, 255, 255],
	gray: [128, 128, 128, 255], grey: [128, 128, 128, 255], silver: [192, 192, 192, 255], orange: [255, 165, 0, 255],
	purple: [128, 0, 128, 255], pink: [255, 192, 203, 255], navy: [0, 0, 128, 255], teal: [0, 128, 128, 255],
	olive: [128, 128, 0, 255], maroon: [128, 0, 0, 255], brown: [165, 42, 42, 255],
});
export const NUMERIC_F64 = 0x80;

/** Resolve a CSS-style color (#rgb, #rgba, #rrggbb, #rrggbbaa or a supported name) or a 0xRRGGBBAA number to RGBA bytes. */
export function resolveColor(value) {
	if (typeof value === 'number') {
		if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error('Style color numbers must be 0xRRGGBBAA integers');
		return [24, 16, 8, 0].map(shift => value >>> shift & 255);
	}
	if (typeof value !== 'string') throw new Error('Style colors must be strings or numbers');
	if (value.startsWith('#')) {
		const hex = value.slice(1);
		if (![3, 4, 6, 8].includes(hex.length) || !/^[0-9a-f]+$/i.test(hex)) throw new Error(`Unsupported color ${value}`);
		const expanded = hex.length <= 4 ? [...hex].map(digit => digit + digit).join('') : hex;
		const channels = expanded.match(/../g).map(pair => Number.parseInt(pair, 16));
		return channels.length === 4 ? channels : [...channels, 255];
	}
	const named = NAMED_COLORS[value.toLowerCase()];
	if (!named) throw new Error(`Unsupported color ${value}; use a hexadecimal color`);
	return named;
}

class RecordWriter {
	parts = [];
	u8(value) { this.parts.push(Buffer.from([value])); }
	u16(value) { const b = Buffer.alloc(2); b.writeUInt16LE(value); this.parts.push(b); }
	f64(value) { const b = Buffer.alloc(8); b.writeDoubleLE(value); this.parts.push(b); }
	string(value, max, name) {
		const bytes = Buffer.from(value, 'utf8');
		if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') || bytes.length > max)
			throw new Error(`${name} must be well-formed text of at most ${max} UTF-8 bytes without NUL`);
		this.u16(bytes.length); this.parts.push(bytes);
	}
	finish() { return Buffer.concat(this.parts); }
}

/** Compiler-internal: style keys a widget binds reactively instead of storing statically. */
export const DYNAMIC_STYLE = Symbol('SilicTS reactive style keys');
/** Enumerated style choices, in record index order. */
export const STYLE_CHOICES = STYLE_ENUMS;
/** Property binding code of a reactive style key (UVM37: 17 + property index). */
export function styleBindingCode(key) {
	const index = STYLE_PROPERTIES.indexOf(key);
	if (index < 0) throw new Error(`Unsupported style property ${key}`);
	return 17 + index;
}
/**
 * Typed number a reactive style binding returns for one static value, validated
 * like a static record: dimensions as-is, colors as 0xRRGGBBAA integers and
 * enumerations as their choice index.
 */
export function styleCode(key, value) {
	const index = STYLE_PROPERTIES.indexOf(key);
	encodeStyle({ [key]: value });
	if (index < 8) return value;
	if (index <= 10) { const [r, g, b, a] = resolveColor(value); return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0; }
	return STYLE_ENUMS[key].indexOf(value);
}

/** Encode a validated static style object; unknown or ill-typed properties are compile errors. */
export function encodeStyle(style) {
	const entries = [];
	for (const [key, value] of Object.entries(style)) {
		const index = STYLE_PROPERTIES.indexOf(key);
		if (index < 0) throw new Error(`Unsupported style property ${key}`);
		entries.push([index + 1, key, value]);
	}
	entries.sort((a, b) => a[0] - b[0]);
	const out = new RecordWriter();
	out.u8(entries.length);
	for (const [id, key, value] of entries) {
		if (id <= 8) {
			// Same limits as the runtime reader: fontSize 256, integer borderRadius 128 and borderWidth 16.
			const maximum = id === 6 ? 256 : id === 7 ? 128 : id === 8 ? 16 : 4096;
			if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum)
				throw new Error(`Style ${key} must be a finite number from 0 to ${maximum}`);
			if (id >= 7 && !Number.isInteger(value)) throw new Error(`Style ${key} must be an integer`);
			if (Number.isInteger(value)) { out.u8(id); out.u16(value); }
			else { out.u8(id | NUMERIC_F64); out.f64(value); }
		} else if (id <= 11) {
			out.u8(id); out.parts.push(Buffer.from(resolveColor(value)));
		} else {
			const choice = STYLE_ENUMS[key].indexOf(value);
			if (choice < 0) throw new Error(`Style ${key} must be ${STYLE_ENUMS[key].join(', ')}`);
			out.u8(id); out.u8(choice);
		}
	}
	return out.finish();
}

/** Whether a compiled static style selects the bold face (fontWeight bold). */
export function styleSelectsBold(record) {
	return decodeStyle(record).style.fontWeight === 'bold';
}

/**
 * Decode one compiled style record starting at `offset` for tools and tests.
 * Colors return as #rrggbb, or #rrggbbaa when translucent, matching runtime snapshots.
 */
export function decodeStyle(bytes, offset = 0) {
	const style = {};
	const hex = value => value.toString(16).padStart(2, '0');
	for (let count = bytes.readUInt8(offset++); count > 0; count--) {
		const tag = bytes.readUInt8(offset++), id = tag & ~NUMERIC_F64, key = STYLE_PROPERTIES[id - 1];
		if (!key || (tag & NUMERIC_F64 && id > 8)) throw new Error(`Invalid style tag ${tag}`);
		if (id <= 8) {
			if (tag & NUMERIC_F64) { style[key] = bytes.readDoubleLE(offset); offset += 8; }
			else { style[key] = bytes.readUInt16LE(offset); offset += 2; }
		} else if (id <= 11) {
			const [red, green, blue, alpha] = bytes.subarray(offset, offset + 4); offset += 4;
			style[key] = `#${hex(red)}${hex(green)}${hex(blue)}${alpha === 255 ? '' : hex(alpha)}`;
		} else style[key] = STYLE_ENUMS[key][bytes.readUInt8(offset++)];
	}
	return { style, offset };
}

const CONFIG_KEYS = Object.freeze({
	6: ['placeholder', 'maxLength', 'password', 'keyboard'], 7: [], 8: ['label'], 9: ['options'], 10: ['minYear', 'maxYear'],
	11: ['variant', 'minimum', 'maximum', 'series'], 12: ['minimum', 'maximum', 'label'], 13: ['direction'], 14: [], 15: ['title'],
	16: ['capacity', 'mode', 'width', 'height'], 17: ['width', 'height'],
});
const SCROLL_DIRECTIONS = ['vertical', 'horizontal', 'both'];

/** Encode one SDK-validated native widget configuration object for its widget kind. */
export function encodeConfig(kind, config) {
	const keys = CONFIG_KEYS[kind];
	if (!keys) throw new Error('Native widget configuration targets an invalid widget kind');
	for (const key of Object.keys(config)) if (!keys.includes(key)) throw new Error(`Unknown native widget configuration property ${key}`);
	const out = new RecordWriter();
	const integer = (value, min, max, name) => {
		if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
		out.u16(value);
	};
	const number = (value, name) => {
		if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
		out.f64(value);
	};
	switch (kind) {
		case 6:
			out.string(config.placeholder, 1024, 'TextInput placeholder');
			integer(config.maxLength, 1, 1024, 'TextInput maxLength');
			if (typeof config.password !== 'boolean' || typeof config.keyboard !== 'boolean') throw new Error('TextInput password/keyboard flags must be Boolean');
			out.u8(Number(config.password) | (Number(config.keyboard) << 1));
			break;
		case 8: out.string(config.label, 1024, 'Checkbox label'); break;
		case 9:
			if (!Array.isArray(config.options) || config.options.length < 1 || config.options.length > 32) throw new Error('Dropdown requires 1..32 options');
			out.u8(config.options.length);
			for (const option of config.options) out.string(option, 256, 'Dropdown option');
			break;
		case 10: integer(config.minYear, 1900, 2100, 'Calendar minYear'); integer(config.maxYear, 1900, 2100, 'Calendar maxYear'); break;
		case 11: {
			const variant = ['line', 'bar'].indexOf(config.variant);
			if (variant < 0) throw new Error('Chart variant must be line or bar');
			out.u8(variant); number(config.minimum, 'Chart minimum'); number(config.maximum, 'Chart maximum');
			if (!Array.isArray(config.series) || config.series.length < 1 || config.series.length > 8) throw new Error('Chart requires 1..8 series');
			out.u8(config.series.length);
			for (const series of config.series) {
				out.string(series.name, 128, 'Chart series name');
				if (typeof series.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(series.color)) throw new Error('Chart color must be #RRGGBB');
				out.parts.push(Buffer.from(resolveColor(series.color).slice(0, 3)));
				if (!Array.isArray(series.points) || series.points.length < 1 || series.points.length > 256) throw new Error('Chart requires 1..256 points per series');
				out.u16(series.points.length);
				for (const point of series.points) number(point, 'Chart point');
			}
			break;
		}
		case 12: number(config.minimum, 'Gauge minimum'); number(config.maximum, 'Gauge maximum'); out.string(config.label, 256, 'Gauge label'); break;
		case 13: {
			const direction = SCROLL_DIRECTIONS.indexOf(config.direction);
			if (direction < 0) throw new Error('ScrollView direction must be vertical, horizontal or both');
			out.u8(direction);
			break;
		}
		case 15: out.string(config.title, 128, 'Tab title'); break;
		case 16: {
			const context = config.mode === '2d';
			if (config.mode !== undefined && !context) throw new Error('invalid Canvas mode');
			out.u8(Number(context)); integer(config.capacity, 1, 1024, 'Canvas capacity');
			if (context) { integer(config.width, 1, 1024, 'Canvas width'); integer(config.height, 1, 1024, 'Canvas height'); }
			else if (config.width !== undefined || config.height !== undefined) throw new Error('Canvas bitmap dimensions require 2d mode');
			break;
		}
		case 17: integer(config.width, 1, 640, 'Video width'); integer(config.height, 1, 480, 'Video height'); break;
	}
	const bytes = out.finish();
	if (bytes.length > 8192) throw new Error('Native widget configuration exceeds 8192 bytes');
	return bytes;
}

/** Decode one compiled native-control configuration record (tools and testers). */
export function decodeConfig(kind, bytes) {
	let offset = 0;
	const u8 = () => bytes.readUInt8(offset++);
	const u16 = () => { const value = bytes.readUInt16LE(offset); offset += 2; return value; };
	const f64 = () => { const value = bytes.readDoubleLE(offset); offset += 8; return value; };
	const text = () => { const length = u16(); const value = bytes.toString('utf8', offset, offset + length); offset += length; return value; };
	const hex = value => value.toString(16).padStart(2, '0');
	switch (kind) {
		case 6: { const placeholder = text(), maxLength = u16(), flags = u8(); return { placeholder, maxLength, password: (flags & 1) !== 0, keyboard: (flags & 2) !== 0 }; }
		case 8: return { label: text() };
		case 9: return { options: Array.from({ length: u8() }, text) };
		case 10: return { minYear: u16(), maxYear: u16() };
		case 11: {
			const variant = u8() === 1 ? 'bar' : 'line', minimum = f64(), maximum = f64();
			const series = Array.from({ length: u8() }, () => {
				const name = text(), color = `#${hex(u8())}${hex(u8())}${hex(u8())}`;
				return { name, color, points: Array.from({ length: u16() }, f64) };
			});
			return { variant, minimum, maximum, series };
		}
		case 12: { const minimum = f64(), maximum = f64(); return { minimum, maximum, label: text() }; }
		case 13: return { direction: SCROLL_DIRECTIONS[u8()] };
		case 15: return { title: text() };
		case 16: {
			const context = u8() === 1, capacity = u16();
			return context ? { capacity, mode: '2d', width: u16(), height: u16() } : { capacity };
		}
		case 17: return { width: u16(), height: u16() };
		default: return {};
	}
}
