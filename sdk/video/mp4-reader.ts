// SilicTS streaming MP4 sample reader. Project license not selected.
export interface Mp4Reader { read(maximum: int, position: int): Promise<Buffer>; }

export interface Mp4ReadOptions {
	/** Start at the preceding video sync sample or AAC frame. Timestamps stay absolute. */
	startMs?: int;
	/** Full track length, reported before the first packet, even on a seek. */
	duration?(ms: int): void;
	/** Returning true stops index traversal or playback and returns the emitted count. */
	cancelled?(): boolean;
	/** Latest usable random-access time. Only timed AVC playback supplies it. */
	catchUpMs?(): int;
}

/** Container metadata. Decode support and output limits belong to the selected sink. */
export interface Mp4Format {
	codec: string;
	width: int;
	height: int;
	profile: int;
	level: int;
	constrainedBaseline: boolean;
}

export interface Mp4Sink {
	/** Called before any media payload is read. Throw to reject an unsupported format. */
	configure?(format: Mp4Format): void;
	/** Bounded output per packet, including any initial codec configuration. */
	maxSampleBytes?: int;
	/** A temporal unit in low-overhead OBU format, with initial config OBUs if present. */
	av1?(data: Buffer, atMs: int): Promise<void>;
	jpeg?(data: Buffer, atMs: int): Promise<void>;
	h264?(annexB: Buffer, atMs: int): Promise<void>;
}

const maxFrame = 1024 * 1024;
export interface Box { kind: string; start: int; end: int }
interface Codec { format: Mp4Format; nalBytes: int; headers: Buffer }

// A bounded read may end early. Keep the common single-read sample zero-copy.
export async function bytes(file: Mp4Reader, start: int, count: int, end: int): Promise<Buffer> {
	if (count < 1 || count > maxFrame || start < 0 || count > end - start) throw new Error('Invalid MP4 range');
	let data = await file.read(count > 4096 ? 4096 : count, start);
	if (data.length === count) return data;
	const out = Buffer.alloc(count);
	let offset = 0;
	while (true) {
		if (data.length === 0 || data.length > count - offset) throw new Error('Short MP4 read');
		offset += data.copy(out, offset);
		if (offset === count) return out;
		const left = count - offset;
		data = await file.read(left > 4096 ? 4096 : left, start + offset);
	}
}

// Files fit a signed 32-bit offset. Reject unrepresentable sizes before arithmetic.
export function word(data: Buffer, at: int): int {
	const n = data.readInt32BE(at);
	if (n < 0) throw new Error('MP4 field exceeds range');
	return n;
}

export async function boxAt(file: Mp4Reader, at: int, end: int): Promise<Box> {
	const header = await bytes(file, at, 8, end);
	let size = word(header, 0);
	let start = at + 8;
	if (size === 1) {
		const large = await bytes(file, start, 8, end);
		if (word(large, 0) !== 0) throw new Error('MP4 box too large');
		size = word(large, 4);
		start += 8;
	} else if (size === 0) size = end - at;
	if (size < start - at || size > end - at) throw new Error('Invalid MP4 box');
	return { kind: header.toString('latin1', 4, 8), start, end: at + size };
}

async function findOptional(file: Mp4Reader, parent: Box, kind: string, skip: int): Promise<Box | null> {
	if (skip < 0 || skip > parent.end - parent.start) throw new Error('Invalid MP4 child offset');
	let pos = parent.start + skip;
	while (pos < parent.end) {
		const box = await boxAt(file, pos, parent.end);
		if (box.kind === kind || (kind === 'stco' && box.kind === 'co64')) return box;
		pos = box.end;
	}
	return null;
}

export async function find(file: Mp4Reader, parent: Box, kind: string, skip: int = 0): Promise<Box> {
	const box = await findOptional(file, parent, kind, skip);
	if (!box) throw new Error('Missing MP4 box ' + kind);
	return box;
}

export async function findMedia(file: Mp4Reader, movie: Box, handlerKind: string): Promise<Box | null> {
	let pos = movie.start;
	while (pos < movie.end) {
		const track = await boxAt(file, pos, movie.end);
		pos = track.end;
		if (track.kind !== 'trak') continue;
		const media = await find(file, track, 'mdia');
		const handler = await find(file, media, 'hdlr');
		if (handler.end - handler.start < 12) throw new Error('Truncated MP4 handler');
		const kind = await bytes(file, handler.start + 8, 4, handler.end);
		if (kind.toString('latin1') === handlerKind) return media;
	}
	return null;
}

// Read the length-prefixed payload of one MPEG-4 descriptor (up to four size bytes).
export function descriptor(data: Buffer, at: int, tag: int): Buffer {
	if (at < 0 || at >= data.length || data[at] !== tag) throw new Error('Missing MP4 descriptor');
	let size = 0;
	for (let i = 0; i < 4; i++) {
		at++;
		if (at >= data.length) break;
		size = size * 128 + (data[at] & 127);
		if (data[at] < 128) {
			if (!size || size > data.length - at - 1) break;
			return data.slice(at + 1, at + 1 + size);
		}
	}
	throw new Error('Invalid MP4 descriptor');
}

export function decoderConfig(data: Buffer): Buffer {
	const es = descriptor(data, 4, 3);
	if (es.length < 3) throw new Error('Truncated MP4 descriptor');
	let at = 3;
	if (es[2] & 128) at += 2;
	if (es[2] & 64) {
		if (at >= es.length) throw new Error('Truncated MP4 descriptor');
		at += 1 + es[at];
	}
	if (es[2] & 32) at += 2;
	return descriptor(es, at, 4);
}

// FFmpeg writes MJPEG in mp4v with object type 0x6c. MPEG-4 Part 2 uses
// the same sample-entry name but has a different object type.
function isMjpeg(data: Buffer): boolean {
	return decoderConfig(data)[0] === 108;
}

function avcConfig(data: Buffer, w: int, h: int): Codec {
	if (data.length < 7 || data[0] !== 1) throw new Error('Invalid MP4 AVC configuration');
	const width = (data[4] & 3) + 1;
	if (width === 3) throw new Error('Invalid AVC NAL length');
	const prefix = Buffer.alloc(data.length * 2);
	let used = 0;
	let at = 5;
	for (let list = 0; list < 2; list++) {
		if (at >= data.length) throw new Error('Missing AVC parameters');
		const count = data[at] & (list === 0 ? 31 : 255);
		at++;
		if (!count) throw new Error('Missing AVC parameters');
		for (let i = 0; i < count; i++) {
			if (at + 2 > data.length) throw new Error('Truncated MP4 AVC parameters');
			const n = data.readUInt16BE(at);
			at += 2;
			if (!n || n > data.length - at || (data[at] & 31) !== 7 + list)
				throw new Error('Invalid AVC parameter set');
			if (list === 0 && (n < 4 || data[at + 1] !== data[1]))
				throw new Error('Inconsistent MP4 AVC profile');
			prefix.writeUInt32BE(1, used);
			used += 4 + data.copy(prefix, used + 4, at, at + n);
			at += n;
		}
	}
	return { format: { codec: 'h264', width: w, height: h, profile: int(data[1]), level: int(data[3]),
		constrainedBaseline: data[1] === 66 && (data[2] & 64) !== 0 },
		nalBytes: width, headers: prefix.slice(0, used) };
}

async function codec(file: Mp4Reader, table: Box): Promise<Codec> {
	const box = await find(file, table, 'stsd');
	const count = await bytes(file, box.start, 8, box.end);
	if (word(count, 4) !== 1) throw new Error('Expected a single MP4 video format');
	const sample = await boxAt(file, box.start + 8, box.end);
	if (sample.end - sample.start < 78) throw new Error('Truncated MP4 visual sample entry');
	const dimensions = await bytes(file, sample.start + 24, 4, sample.end);
	const w = dimensions.readUInt16BE(0);
	const h = dimensions.readUInt16BE(2);
	if (!w || !h) throw new Error('Invalid MP4 dimensions');
	if (sample.kind === 'av01') {
		const av1 = await find(file, sample, 'av1C', 78);
		const length = av1.end - av1.start;
		if (length < 4 || length > 4096) throw new Error('Invalid MP4 AV1 configuration size');
		const data = await bytes(file, av1.start, length, av1.end);
		if (data[0] !== 129) throw new Error('Invalid MP4 AV1 configuration version');
		return { format: { codec: 'av1', width: int(w), height: int(h),
			profile: int(data[1]) >> 5, level: int(data[1]) & 31, constrainedBaseline: false },
			nalBytes: 0, headers: data.slice(4) };
	}
	if (sample.kind === 'avc1') {
		const avc = await find(file, sample, 'avcC', 78);
		if (avc.end - avc.start > 4096) throw new Error('AVC configuration too large');
		return avcConfig(await bytes(file, avc.start, avc.end - avc.start, avc.end), int(w), int(h));
	}
	let jpeg = sample.kind === 'jpeg' || sample.kind === 'mjpa';
	if (sample.kind === 'mp4v') {
		const es = await find(file, sample, 'esds', 78);
		if (es.end - es.start > 4096) throw new Error('MP4 configuration too large');
		jpeg = isMjpeg(await bytes(file, es.start, es.end - es.start, es.end));
	}
	if (!jpeg) throw new Error('Unsupported MP4 codec ' + sample.kind);
	return { format: { codec: 'jpeg', width: int(w), height: int(h), profile: 0, level: 0, constrainedBaseline: false },
		nalBytes: 0, headers: Buffer.alloc(0) };
}

// AVCC stores a big-endian size before each NAL. Reuse the sample buffer
// for ordinary four-byte lengths, except when prepending the initial SPS/PPS.
function annexB(data: Buffer, config: Codec, first: boolean, limit: int): Buffer {
	const width = config.nalBytes;
	const inPlace = width === 4 && !first;
	let size = data.length + (first ? config.headers.length : 0);
	// One/two-byte lengths expand. Count only those uncommon packets twice
	// so a tiny sample never reserves the full decoder budget.
	if (width !== 4) {
		let pos = 0;
		while (pos < data.length) {
			if (width > data.length - pos) throw new Error('Truncated AVC sample');
			const n = width === 2 ? int(data.readUInt16BE(pos)) : int(data[pos]);
			pos += width;
			size += 4 - width;
			if (n < 1 || n > data.length - pos || size > limit) throw new Error('Invalid or oversized AVC sample');
			pos += n;
		}
	}
	if (size > limit) throw new Error('Oversized initial AVC sample');
	const out = inPlace ? data : Buffer.alloc(size);
	let used = first ? config.headers.copy(out) : 0;
	let at = 0;
	while (at < data.length) {
		if (width > data.length - at) throw new Error('Truncated AVC sample');
		const n = width === 4 ? word(data, at) : width === 2 ? int(data.readUInt16BE(at)) : int(data[at]);
		at += width;
		if (n < 1 || n > data.length - at || n > limit - used - 4) throw new Error('Invalid or oversized AVC sample');
		out.writeUInt32BE(1, used);
		if (!inPlace) data.copy(out, used + 4, at, at + n);
		at += n;
		used += n + 4;
	}
	return used === out.length ? out : out.slice(0, used);
}

// Keep an independent small window on each table. Their sizes can be
// proportional to video duration, and audio may be interleaved in mdat.
class Words {
	private data = Buffer.alloc(0);
	private index: int = 0;
	private start: int;
	constructor(private file: Mp4Reader, private at: int, private end: int) { this.start = at; }
	seek(index: int): void {
		if (index < 0 || index > (this.end - this.start) / 4) throw new Error('Invalid MP4 index');
		const position = this.start + index * 4;
		if (position >= this.at - this.data.length && position <= this.at) {
			this.index = this.data.length - (this.at - position);
		} else {
			this.at = position;
			this.data = Buffer.alloc(0);
			this.index = 0;
		}
	}
	// Only use adjacent sizes already in this table window. The next sample
	// can span a window boundary without moving the table cursor early.
	batchBytes(length: int, left: int, fixed: int): int {
		let count = length;
		let at = this.index;
		while (left > 0 && count < 4096) {
			if (!fixed && at >= this.data.length) break;
			const next = fixed ? fixed : word(this.data, at);
			if (!next || next > 4096 - count) break;
			count += next;
			at += 4;
			left--;
		}
		return count;
	}
	// Table windows usually cover hundreds of samples. Stay synchronous
	// for cached words in the packet loop and only await an actual refill.
	cached(): boolean { return this.index < this.data.length; }
	take(): int {
		const n = word(this.data, this.index);
		this.index += 4;
		return n;
	}
	async next(): Promise<int> {
		if (this.index === this.data.length) {
			const left = this.end - this.at;
			this.data = await bytes(this.file, this.at, left > 1024 ? 1024 : left, this.end);
			this.at += this.data.length;
			this.index = 0;
		}
		return this.take();
	}
}

interface SampleTable { count: int; fixed: int; wide: boolean; values: Words }
async function readTable(file: Mp4Reader, parent: Box, kind: string, stride: int): Promise<SampleTable> {
	return await tableAt(file, await find(file, parent, kind), stride);
}

async function tableAt(file: Mp4Reader, box: Box, stride: int): Promise<SampleTable> {
	const kind = box.kind;
	const length = kind === 'stsz' ? 12 : 8;
	const header = await bytes(file, box.start, length, box.end);
	const count = word(header, length - 4);
	const fixed = kind === 'stsz' ? word(header, 4) : 0;
	const wide = box.kind === 'co64';
	const step = wide ? 8 : stride;
	const start = box.start + length;
	// Even with a constant sample size, each sample consumes at least one byte.
	const space = box.end - start;
	if (!count || (fixed ? space !== 0 : space % step !== 0 || count !== space / step))
		throw new Error('Unsupported or invalid MP4 table ' + box.kind);
	return { count, fixed, wide, values: new Words(file, start, box.end) };
}

interface MediaClock { scale: int; duration: int }

function millis(ticks: i64, scale: int): int {
	if (ticks > i64(scale) * 2147483) throw new Error('MP4 duration too long');
	return int(ticks * 1000 / scale);
}

export async function mediaClock(file: Mp4Reader, media: Box): Promise<MediaClock> {
	const mdhd = await find(file, media, 'mdhd');
	const length = mdhd.end - mdhd.start;
	const head = await bytes(file, mdhd.start, length > 32 ? 32 : length, mdhd.end);
	const long = head[0] === 1;
	if (head[0] > 1 || length < (long ? 24 : 16)) throw new Error('Invalid MP4 clock version');
	const scale = word(head, long ? 20 : 12);
	if (!scale) throw new Error('Invalid MP4 clock');
	// Some producers omit duration, set it to zero or mark it unknown (all ones).
	// For those tracks the timing runs supply the exact duration on request.
	let duration = 0;
	if (long && length >= 32) {
		const high = head.readUInt32BE(24);
		const low = head.readUInt32BE(28);
		if (high !== 0xffffffff || low !== 0xffffffff) {
			if (high > 0x7fffffff) throw new Error('MP4 duration too long');
			duration = millis(i64(high) * 65536 * 65536 + i64(low), scale);
		}
	} else if (!long && length >= 20) {
		const ticks = head.readUInt32BE(16);
		if (ticks !== 0xffffffff) duration = millis(i64(ticks), scale);
	}
	return { scale, duration };
}

// stss sample numbers are one-based. Without stss every sample is a sync sample.
async function syncFrame(file: Mp4Reader, table: Box, target: int, total: int, options: Mp4ReadOptions): Promise<int> {
	const box = await findOptional(file, table, 'stss', 0);
	if (!box) return target;
	const sync = await tableAt(file, box, 4);
	if (sync.count > total) throw new Error('Invalid MP4 sync sample count');
	let previous = 0;
	let frame = -1;
	for (let row = 0; row < sync.count; row++) {
		if ((row & 127) === 0 && options.cancelled && options.cancelled()) return total;
		const sample = await sync.values.next();
		if (sample <= previous || sample > total) throw new Error('Invalid MP4 sync sample order');
		if (sample - 1 <= target) frame = sample - 1;
		previous = sample;
	}
	if (frame < 0) throw new Error('No preceding MP4 sync sample');
	return frame;
}

// Seek by timing runs, never by reading/decompressing earlier payloads.
// A timestamp returned to a caller must select the same sample on a later seek,
// even when that sample's timestamp was rounded down to a whole millisecond.
async function locateFrame(file: Mp4Reader, table: Box, times: SampleTable, total: int, clock: MediaClock,
	video: boolean, options: Mp4ReadOptions): Promise<int> {
	const start = options.startMs ?? 0;
	let needDuration = false;
	if (options.duration) {
		if (clock.duration) options.duration(clock.duration);
		else needDuration = true;
	}
	if (start <= 0 && !needDuration) return 0;
	if (clock.duration && start >= clock.duration) return total;
	const lastTick = ((i64(start) + 1) * clock.scale - 1) / 1000;
	let frame = start > 0 ? total : 0;
	let count = 0;
	let ticks: i64 = 0;
	for (let row = 0; row < times.count; row++) {
		if ((row & 127) === 0 && options.cancelled && options.cancelled()) return total;
		const n = await times.values.next();
		const delta = await times.values.next();
		if (!n || !delta || n > total - count) throw new Error('Invalid MP4 sample time');
		const end = ticks + i64(n) * delta;
		if (frame === total && lastTick < end) {
			frame = count + int((lastTick - ticks) / delta);
			if (!needDuration) break;
		}
		ticks = end;
		count += n;
	}
	if (needDuration || frame === total) {
		if (count !== total) throw new Error('Incomplete MP4 sample time table');
		if (needDuration && options.duration) options.duration(millis(ticks, clock.scale));
	}
	times.values.seek(0);
	if (start > 0 && video && frame < total) return await syncFrame(file, table, frame, total, options);
	return frame;
}

interface Track { table: Box; clock: MediaClock; config: Codec }
async function trackInfo(file: Mp4Reader, size: int): Promise<Track> {
	if (size < 8) throw new Error('Invalid MP4 file size');
	const root = { kind: '', start: 0, end: size };
	const movie = await find(file, root, 'moov');
	const media = await findMedia(file, movie, 'vide');
	if (!media) throw new Error('No MP4 video track');
	const clock = await mediaClock(file, media);
	const info = await find(file, media, 'minf');
	const table = await find(file, info, 'stbl');
	return { table, clock, config: await codec(file, table) };
}

/** Probe only the track headers. No video decoder, display or media payload needed. */
export async function probeMp4(file: Mp4Reader, size: int): Promise<Mp4Format> {
	const info = await trackInfo(file, size);
	return info.config.format;
}

/** Deliver in decode order with stts timestamps in milliseconds. A decoder may
 * buffer pictures for presentation ordering. Await each sink before reading more. */
export async function playMp4(file: Mp4Reader, size: int, sink: Mp4Sink,
	options: Mp4ReadOptions = {}): Promise<int> {
	const info = await trackInfo(file, size);
	const table = info.table;
	const config = info.config;
	const av1 = config.format.codec === 'av1';
	const jpeg = config.format.codec === 'jpeg';
	const limit = sink.maxSampleBytes ?? (jpeg ? 61440 : 262144);
	if (limit < 1 || limit > maxFrame) throw new Error('Invalid MP4 sample budget');
	if (sink.configure) sink.configure(config.format);
	if (av1 && !sink.av1) throw new Error('AV1 video requires an AV1 decoder on this target');
	return await walkMp4Samples(file, size, table, info.clock, limit, async (data: Buffer, atMs: int, first: boolean) => {
		const length = data.length;
		const prefix = first ? config.headers.length : 0;
		if (av1) {
			let unit = data;
			if (prefix) {
				unit = Buffer.alloc(prefix + length);
				config.headers.copy(unit);
				data.copy(unit, prefix);
			}
			if (!sink.av1) throw new Error('Missing AV1 sink');
			await sink.av1(unit, atMs);
		} else if (jpeg) {
			if (length < 4 || data.readUInt16BE(0) !== 65496 || data.readUInt16BE(length - 2) !== 65497)
				throw new Error('Invalid MP4 JPEG sample');
			if (!sink.jpeg) throw new Error('Missing MP4 JPEG decoder');
			await sink.jpeg(data, atMs);
		} else {
			if (!sink.h264) throw new Error('Missing MP4 H.264 decoder');
			await sink.h264(annexB(data, config, first, limit), atMs);
		}
	}, config.headers.length, true, options, !av1 && !jpeg);
}

// Keep track-specific framing out of the bounded MP4 sample table reader.
export async function walkMp4Samples(file: Mp4Reader, size: int, table: Box, clock: MediaClock, limit: int,
	consume: (data: Buffer, atMs: int, first: boolean) => Promise<void>, initialBytes: int,
	video: boolean, options: Mp4ReadOptions, avc: boolean = false): Promise<int> {
	const root = { kind: '', start: 0, end: size };
	const sizes = await readTable(file, table, 'stsz', 4);
	const times = await readTable(file, table, 'stts', 8);
	const first = await locateFrame(file, table, times, sizes.count, clock, video, options);
	if (first === sizes.count) return 0;
	// Only bypass compressed input when an independent restart is due.
	// Use a streaming stss cursor, never a list proportional to the clip.
	let sync: SampleTable | null = null;
	let syncIndex = 0;
	let key = -1;
	let skipTo = -1;
	let skippedSamples = 0;
	if (avc && options.catchUpMs) {
		const box = await findOptional(file, table, 'stss', 0);
		if (box) {
			sync = await tableAt(file, box, 4);
			if (sync.count > sizes.count) throw new Error('Invalid MP4 sync sample count');
		}
	}
	const chunks = await readTable(file, table, 'stco', 4);
	const runs = await readTable(file, table, 'stsc', 12);
	const payload = await find(file, root, 'mdat');
	let nextRun = await runs.values.next();
	if (nextRun !== 1) throw new Error('Invalid initial MP4 chunk');
	let run = 0;
	let perChunk = 0;
	let frame = 0;
	let timeRow = 0;
	let remaining = 0;
	let delta = 0;
	let ticks: i64 = 0;
	// Position the timing cursor at the selected sync frame, which may be
	// in an earlier timing run than the requested timestamp.
	let skipTime = first;
	while (skipTime > 0) {
		if ((timeRow & 127) === 0 && options.cancelled && options.cancelled()) return 0;
		if (timeRow >= times.count) throw new Error('Missing MP4 sample time');
		timeRow++;
		remaining = await times.values.next();
		delta = await times.values.next();
		if (!remaining || !delta || remaining > sizes.count - (first - skipTime))
			throw new Error('Invalid MP4 sample time');
		const skip = remaining < skipTime ? remaining : skipTime;
		ticks += i64(skip) * delta;
		remaining -= skip;
		skipTime -= skip;
	}
	for (let chunk = 1; chunk <= chunks.count; chunk++) {
		if (chunk === nextRun) {
			perChunk = runs.values.cached() ? runs.values.take() : await runs.values.next();
			if (!perChunk || (runs.values.cached() ? runs.values.take() : await runs.values.next()) !== 1) throw new Error('Invalid MP4 sample mapping');
			run++;
			nextRun = run < runs.count ? (runs.values.cached() ? runs.values.take() : await runs.values.next()) : chunks.count + 1;
			if (nextRun <= chunk || (run < runs.count && nextRun > chunks.count)) throw new Error('Invalid MP4 chunk order');
			// Skip complete chunks arithmetically. Their offsets and sample sizes
			// need never be read, even when the movie has millions of samples.
			if (frame < first) {
				if ((run & 127) === 0 && options.cancelled && options.cancelled()) return 0;
				const whole = int((first - frame) / perChunk);
				const skip = whole < nextRun - chunk ? whole : nextRun - chunk;
				chunk += skip;
				frame += skip * perChunk;
				chunks.values.seek((chunk - 1) * (chunks.wide ? 2 : 1));
				if (!sizes.fixed) sizes.values.seek(frame);
				if (chunk === nextRun) {
					chunk--;
					continue;
				}
			}
		}
		if (perChunk > sizes.count - frame) throw new Error('Too many MP4 samples');
		if (chunks.wide && (await chunks.values.next()) !== 0) throw new Error('MP4 chunk offset too large');
		let offset = chunks.values.cached() ? chunks.values.take() : await chunks.values.next();
		if (offset < payload.start || offset >= payload.end) throw new Error('Invalid MP4 chunk offset');
		const endFrame = frame + perChunk;
		if (frame < first && sizes.fixed) {
			if (first - frame > (payload.end - offset) / sizes.fixed) throw new Error('Invalid MP4 chunk size');
			offset += (first - frame) * sizes.fixed;
			frame = first;
		}
		while (frame < first) {
			if ((frame & 127) === 0 && options.cancelled && options.cancelled()) return 0;
			const skipped = await sizes.values.next();
			if (!skipped || skipped > payload.end - offset) throw new Error('Invalid MP4 sample size');
			offset += skipped;
			frame++;
		}
		// A single SD read can cover several contiguous AAC packets. Never
		// read across a chunk boundary into the interleaved video stream.
		let batch: Buffer | null = null;
		let cursor = 0;
		while (frame < endFrame) {
			if (options.cancelled && options.cancelled()) return frame - first - skippedSamples;
			if (!remaining) {
				if (timeRow >= times.count) throw new Error('Missing MP4 sample time');
				timeRow++;
				remaining = await times.values.next();
				delta = await times.values.next();
				if (!remaining || !delta || remaining > sizes.count - frame) throw new Error('Invalid MP4 sample time');
			}
			const atMs = millis(ticks, clock.scale);
			const length = sizes.fixed ? sizes.fixed : sizes.values.cached() ? sizes.values.take() : await sizes.values.next();
			if (length > limit - (frame === first ? initialBytes : 0)) throw new Error('MP4 sample exceeds decoder budget');
			if (sync !== null && frame > first && frame > skipTo) {
				while (key < frame && syncIndex < sync.count) {
					if ((syncIndex & 127) === 0 && options.cancelled && options.cancelled()) return frame - first - skippedSamples;
					const next = (await sync.values.next()) - 1;
					if (next <= key || next >= sizes.count) throw new Error('Invalid MP4 sync sample order');
					key = next;
					syncIndex++;
				}
				// Only project timestamps inside the current timing run.
				if (key > frame && key - frame < remaining && options.catchUpMs) {
					const due = options.catchUpMs();
					if (due > atMs && millis(ticks + i64(key - frame) * delta, clock.scale) <= due) skipTo = key;
				}
			}
			if (!video && batch === null && frame + 1 < endFrame && length > 0) {
				const count = sizes.values.batchBytes(length, endFrame - frame - 1, sizes.fixed);
				if (count > length) {
					batch = await bytes(file, offset, count, payload.end);
					cursor = 0;
				}
			}
			if (frame < skipTo) {
				// Keep validating and advancing the table cursors without payload I/O.
				if (!length || length > payload.end - offset) throw new Error('Invalid MP4 sample size');
				skippedSamples++;
			} else if (batch !== null) {
				await consume(batch.subarray(cursor, cursor + length), atMs, frame === first);
				cursor += length;
				if (cursor === batch.length) batch = null;
			} else {
				const data = await bytes(file, offset, length, payload.end);
				await consume(data, atMs, frame === first);
			}
			offset += length;
			frame++;
			ticks += delta;
			remaining--;
		}
	}
	if (frame !== sizes.count || timeRow !== times.count || remaining !== 0) throw new Error('Incomplete MP4 sample table');
	return frame - first - skippedSamples;
}
