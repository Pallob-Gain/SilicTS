// SilicTS binary host protocol decoder for testers and tools.
// Project license not selected.
//
// Runtimes, test-mode firmware and the simulator reply with typed binary
// frames (docs/spec/host-protocol-v1.md): `00 55 type:u8 length:u32 payload
// crc32:u32`, little-endian, CRC-32 over type, length and payload. Text
// console lines may surround frames. This module turns frames back into plain
// objects for tests and diagnostics; nothing on the device parses JSON.
import { EventEmitter } from 'node:events';
import { crc32 } from '../compiler/bytecode.mjs';
import { decodeConfig, decodeStyle } from '../compiler/widget-records.mjs';

export const FRAME = Object.freeze({ SNAPSHOT: 1, ERROR: 2, ASSET: 3, ASSETS: 4, BENCHMARK: 5 });
export const MAX_PAYLOAD = 64 << 20;
const WIDGET_NAMES = ['View', 'Text', 'Button', 'Image', 'Progress', 'Slider', 'TextInput', 'Switch', 'Checkbox', 'Dropdown',
	'Calendar', 'Chart', 'Gauge', 'ScrollView', 'TabView', 'Tab', 'Canvas', 'Video'];
const GPIO_MODES = ['input', 'input-pullup', 'input-pulldown', 'output', 'output-open-drain'];
const PERIPHERAL_KINDS = ['adc', 'ledc', 'pcnt', 'mcpwm', 'rmt', 'encoder', 'encoder-generator'];
const LOG_LEVELS = ['log', 'info', 'warn', 'error', 'debug'];
const UPDATE_NAMES = ['text', 'visible', 'value', 'enabled', 'value', 'style'];
const ASSET_FORMATS = ['rgba8', 'rgb565', 'rgb565a8'];

/** Shortest decimal that reads back as the same f32, like Rust's f32 Display. */
export function shortestF32(value) {
	if (!Number.isFinite(value) || Number.isInteger(value)) return value;
	for (let digits = 1; digits <= 9; digits++) {
		const candidate = Number(value.toPrecision(digits));
		if (Math.fround(candidate) === value) return candidate;
	}
	return value;
}

class Reader {
	constructor(bytes) { this.bytes = bytes; this.offset = 0; }
	take(length) {
		if (this.offset + length > this.bytes.length) throw new Error('Truncated protocol payload');
		const value = this.bytes.subarray(this.offset, this.offset + length); this.offset += length; return value;
	}
	u8() { return this.take(1)[0]; }
	u16() { return this.take(2).readUInt16LE(0); }
	u32() { return this.take(4).readUInt32LE(0); }
	i32() { return this.take(4).readInt32LE(0); }
	u64() { return Number(this.take(8).readBigUInt64LE(0)); }
	bigU64() { return this.take(8).readBigUInt64LE(0); }
	f32() { return this.take(4).readFloatLE(0); }
	f64() { return this.take(8).readDoubleLE(0); }
	name() { return this.take(this.u16()).toString('utf8'); }
	bytesField() { return this.take(this.u32()); }
	text() { return this.bytesField().toString('utf8'); }
}

function primitive(kind, bits, owner) {
	const buffer = Buffer.alloc(8); buffer.writeBigUInt64LE(BigInt.asUintN(64, bits));
	if (kind === 9) return shortestF32(buffer.readFloatLE(0));
	if (kind === 10) return buffer.readDoubleLE(0);
	const width = [0, 8, 8, 16, 16, 32, 32, 64, 64][kind];
	if (!width) throw new Error(`Invalid primitive numeric kind ${kind}`);
	const integer = [2, 4, 6, 8].includes(kind) ? BigInt.asIntN(width, bits) : BigInt.asUintN(width, bits);
	const result = Number(integer);
	// Preserve the numeric API and expose the original word for JSON clients.
	if (!Number.isSafeInteger(result)) owner.exactInteger = integer.toString();
	return result;
}

function value(reader, owner) {
	const tag = reader.u8();
	switch (tag) {
		case 0: return null;
		case 1: return false;
		case 2: return true;
		case 3: return reader.f64();
		case 4: return reader.text();
		case 5: { const kind = reader.u8(); return primitive(kind, reader.bigU64(), owner); }
		case 6: return Array.from({ length: reader.u8() }, () => Array.from({ length: reader.u16() }, () => reader.f64()));
		case 7: {
			const firstSequence = reader.u64();
			const commands = Array.from({ length: reader.u16() }, () => {
				const opcode = reader.u32(), flags = reader.u32();
				const args = Array.from({ length: 8 }, () => shortestF32(reader.f32()));
				return { opcode, flags, args, color: reader.u32() };
			});
			return { firstSequence, commands };
		}
		default: throw new Error(`Invalid protocol value tag ${tag}`);
	}
}

/** Decode one snapshot payload into the documented plain-object shape. */
export function decodeSnapshot(payload) {
	const reader = new Reader(payload);
	const version = reader.u8();
	if (version !== 1) throw new Error(`Unsupported snapshot version ${version}`);
	const flags = reader.u8();
	const states = Array.from({ length: reader.u16() }, (_, id) => {
		const state = { id, name: reader.name() };
		state.value = value(reader, state);
		return state;
	});
	const widgets = Array.from({ length: reader.u16() }, (_, id) => {
		const kind = reader.u8(), parent = reader.u16(), text = reader.text();
		const record = reader.take(reader.u8());
		const styleRevision = reader.u32(), bits = reader.u8();
		const widget = { id, kind: WIDGET_NAMES[kind], parent: parent === 0xffff ? null : parent, text, style: decodeStyle(record).style };
		if (styleRevision) widget.styleRevision = styleRevision;
		if (bits & 16) widget.fontFamily = reader.u8();
		if (bits & 1) widget.visible = (bits & 2) !== 0;
		if (bits & 32) { const variant = reader.u8(); widget.value = reader.f64(); widget.variant = ['bar', 'ring'][variant]; }
		let image;
		if (bits & 64) image = { asset: reader.u16(), fit: ['contain', 'cover', 'stretch'][reader.u8()] };
		if (bits & 128) { widget.config = decodeConfig(kind, reader.take(reader.u16())); widget.value = value(reader, widget); }
		const enabled = (bits & 4) !== 0;
		if ((bits & 128) || !enabled) widget.enabled = enabled;
		if (kind === 5 || kind >= 6) widget.clickable = (bits & 8) !== 0;
		if (image) Object.assign(widget, image);
		return widget;
	});
	const updates = Array.from({ length: reader.u16() }, () => {
		const id = reader.u16(), code = reader.u8(), widget = widgets[id];
		const current = code === 0 ? widget.text : code === 1 ? widget.visible : code === 3 ? widget.enabled ?? true : code === 5 ? widget.style : widget.value ?? null;
		return { id, property: UPDATE_NAMES[code], value: current };
	});
	const metrics = { instructions: reader.u64(), bindingsEvaluated: reader.u32(), subscriptions: reader.u32(), widgetCount: widgets.length };
	const brightness = reader.f64();
	const gpio = Array.from({ length: reader.u16() }, (_, id) => {
		const pin = reader.u16(), mode = GPIO_MODES[reader.u8()], level = reader.u8() !== 0;
		return { id, pin, direction: mode.startsWith('output') ? 'output' : 'input', value: level, mode,
			pull: mode === 'input-pullup' ? 'up' : mode === 'input-pulldown' ? 'down' : 'none' };
	});
	const logs = [], logLevels = [];
	for (let count = reader.u16(); count > 0; count--) { logLevels.push(LOG_LEVELS[reader.u8()] ?? 'log'); logs.push(reader.text()); }
	const serial = [], serialTx = [];
	for (let id = 0, count = reader.u16(); id < count; id++) {
		const port = reader.u8(), rxPending = reader.u32(), tx = reader.bytesField();
		serial.push({ id, port, rxPending });
		if (tx.length) serialTx.push({ port, data: tx.toString('hex') });
	}
	const failure = reader.u8() ? { kind: reader.name(), name: reader.name(), message: reader.text(), function: reader.name(), pc: reader.u32(), phase: reader.name() } : null;
	const peripherals = Array.from({ length: reader.u16() }, (_, id) => {
		const kind = reader.u8(), pin = reader.u16(), pinB = reader.u16();
		const entry = { id, kind: PERIPHERAL_KINDS[kind], pin };
		if (pinB !== 0xffff) entry.pinB = pinB;
		if (kind === 0) entry.raw = reader.u16();
		else if (kind === 1 || kind === 3) entry.duty = reader.f64();
		else if (kind === 2 || kind === 5) { entry.count = reader.i32(); if (kind === 5) entry.overflow = reader.u8() !== 0; }
		else if (kind === 4) Object.assign(entry, { transmissions: reader.u64(), symbolCount: reader.u32(), durationUs: reader.f64() });
		else if (kind === 6) Object.assign(entry, { running: reader.u8() !== 0, direction: reader.i32(), frequency: reader.u32(), transmissions: reader.u64(), durationUs: reader.f64() });
		return entry;
	});
	const wires = Array.from({ length: reader.u16() }, () => ({ output: reader.u16(), input: reader.u16() }));
	if (reader.offset !== payload.length) throw new Error('Trailing snapshot bytes');
	return { type: 'snapshot', states, widgets, updates, metrics, disposed: (flags & 1) !== 0,
		displayBrightness: Number.isNaN(brightness) ? null : brightness, gpio, logs, logLevels, serial, serialTx,
		faulted: (flags & 2) !== 0, failure, peripherals, wires };
}

function decodeAssets(payload) {
	const reader = new Reader(payload);
	const assets = Array.from({ length: reader.u16() }, () => {
		const id = reader.u16(), kind = ASSET_FORMATS[reader.u8()], width = reader.u16(), height = reader.u16();
		const asset = { id, kind, width, height };
		if (reader.u8()) { asset.storage = 'external'; asset.path = reader.name(); asset.crc32 = reader.u32(); }
		const data = reader.bytesField();
		return { ...asset, byteLength: data.length, data: data.toString('base64') };
	});
	return assets;
}

/** Decode one frame's payload by type. */
export function decodeFrame(type, payload) {
	switch (type) {
		case FRAME.SNAPSHOT: return decodeSnapshot(payload);
		case FRAME.ERROR: return { type: 'error', message: payload.toString('utf8') };
		case FRAME.ASSET: return { type: 'asset', asset: decodeAssets(payload)[0] };
		case FRAME.ASSETS: return { type: 'assets', assets: decodeAssets(payload) };
		case FRAME.BENCHMARK: {
			const reader = new Reader(payload);
			const backend = reader.name(), iterations = reader.u64(), warmup = reader.u64(), elapsedNs = reader.u64(), instructions = reader.u64();
			return { type: 'benchmark', backend, iterations, warmup, elapsedNs, nsPerIteration: elapsedNs / iterations, instructions,
				snapshot: decodeSnapshot(payload.subarray(reader.offset)) };
		}
		default: throw new Error(`Unknown protocol frame type ${type}`);
	}
}

/**
 * Incremental stream reader. Bytes outside frames are console text, reported
 * line by line; a frame whose CRC fails is treated as text so the reader
 * resynchronizes on the next frame marker.
 */
export class FrameReader {
	pending = Buffer.alloc(0);
	text = '';
	constructor({ onFrame, onText = () => {} } = {}) { this.onFrame = onFrame; this.onText = onText; }
	#emitText(bytes) {
		if (!bytes.length) return;
		this.text += bytes.toString('utf8');
		let newline;
		while ((newline = this.text.indexOf('\n')) >= 0) {
			const line = this.text.slice(0, newline).replace(/\r$/, '');
			this.text = this.text.slice(newline + 1);
			this.onText(line);
		}
	}
	push(chunk) {
		this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk);
		for (;;) {
			let start = -1;
			for (let at = this.pending.indexOf(0); at >= 0; at = this.pending.indexOf(0, at + 1)) {
				if (at + 1 >= this.pending.length || this.pending[at + 1] === 0x55) { start = at; break; }
			}
			if (start < 0) { this.#emitText(this.pending); this.pending = Buffer.alloc(0); return; }
			this.#emitText(this.pending.subarray(0, start));
			this.pending = this.pending.subarray(start);
			if (this.pending.length < 7) return;
			const length = this.pending.readUInt32LE(3);
			if (length > MAX_PAYLOAD) { this.#emitText(this.pending.subarray(0, 1)); this.pending = this.pending.subarray(1); continue; }
			if (this.pending.length < 11 + length) return;
			const checked = this.pending.subarray(2, 7 + length);
			if (crc32(checked) !== this.pending.readUInt32LE(7 + length)) {
				this.#emitText(this.pending.subarray(0, 1)); this.pending = this.pending.subarray(1); continue;
			}
			const type = this.pending[2], payload = Buffer.from(this.pending.subarray(7, 7 + length));
			this.pending = this.pending.subarray(11 + length);
			this.onFrame(decodeFrame(type, payload), type, payload);
		}
	}
	/** Flush a trailing partial text line at end of stream. */
	end() {
		if (this.pending.length) { this.#emitText(this.pending); this.pending = Buffer.alloc(0); }
		if (this.text) { this.onText(this.text); this.text = ''; }
	}
}

/** Decode every frame in a complete output buffer; text lines are returned separately. */
export function decodeOutput(output) {
	const frames = [], text = [];
	const reader = new FrameReader({ onFrame: frame => frames.push(frame), onText: line => text.push(line) });
	reader.push(Buffer.isBuffer(output) ? output : Buffer.from(output, 'latin1'));
	reader.end();
	return Object.assign(frames, { text });
}

/** Build a stream frame (tests and simulated hosts). */
export function encodeFrame(type, payload) {
	const frame = Buffer.alloc(11 + payload.length);
	frame[0] = 0; frame[1] = 0x55; frame[2] = type; frame.writeUInt32LE(payload.length, 3);
	payload.copy(frame, 7);
	frame.writeUInt32LE(crc32(frame.subarray(2, 7 + payload.length)), 7 + payload.length);
	return frame;
}

/**
 * Re-emit each decoded reply of a binary runtime stream as one JSON text line,
 * for human-readable CLI output and line-oriented test harnesses. Console text
 * lines pass through unchanged. Events are emitted synchronously as bytes
 * arrive; `end` follows the source stream.
 */
export function replyLines(stream) {
	if (stream.readableEncoding) throw new Error('replyLines needs a binary stream; do not set an encoding');
	const lines = new EventEmitter();
	const reader = new FrameReader({
		onFrame: frame => lines.emit('data', `${JSON.stringify(frame)}\n`),
		onText: line => lines.emit('data', `${line}\n`),
	});
	stream.on('data', chunk => reader.push(chunk));
	stream.on('end', () => { reader.end(); lines.emit('end'); });
	return lines;
}
