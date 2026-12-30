// SilicTS streaming MP4 sample reader. Project license not selected.
export interface Mp4Reader { read(maximum: int, position: int): Promise<Buffer>; }

export interface Mp4Sink {
	jpeg(data: Buffer, atMs: int): Promise<void>;
	h264(annexB: Buffer, atMs: int): Promise<void>;
}

const maxFrame = 60 * 1024;
interface Box { kind: string; start: int; end: int }
interface Codec { nalBytes: int; headers: Buffer }

// A bounded read may end early. Keep the common single-read sample zero-copy.
async function bytes(file: Mp4Reader, start: int, count: int, end: int): Promise<Buffer> {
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
function word(data: Buffer, at: int): int {
	const n = data.readInt32BE(at);
	if (n < 0) throw new Error('MP4 field exceeds range');
	return n;
}

async function boxAt(file: Mp4Reader, at: int, end: int): Promise<Box> {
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

async function find(file: Mp4Reader, parent: Box, kind: string, skip: int = 0): Promise<Box> {
	let pos = parent.start + skip;
	while (pos < parent.end) {
		const box = await boxAt(file, pos, parent.end);
		if (box.kind === kind || (kind === 'stco' && box.kind === 'co64')) return box;
		pos = box.end;
	}
	throw new Error('Missing MP4 box ' + kind);
}

async function videoTrack(file: Mp4Reader, movie: Box): Promise<Box> {
	let pos = movie.start;
	while (pos < movie.end) {
		const track = await boxAt(file, pos, movie.end);
		pos = track.end;
		if (track.kind !== 'trak') continue;
		const media = await find(file, track, 'mdia');
		const handler = await find(file, media, 'hdlr');
		const kind = await bytes(file, handler.start + 8, 4, handler.end);
		if (kind.toString('latin1') === 'vide') return media;
	}
	throw new Error('No MP4 video track');
}

// Read the length-prefixed payload of one MPEG-4 descriptor (up to four size bytes).
function descriptor(data: Buffer, at: int, tag: int): Buffer {
	if (data[at] !== tag) throw new Error('Missing MP4 descriptor');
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

// FFmpeg writes MJPEG in mp4v with object type 0x6c. MPEG-4 Part 2 uses
// the same sample-entry name but has a different object type.
function isMjpeg(data: Buffer): boolean {
	const es = descriptor(data, 4, 3);
	if (es.length < 3) return false;
	let at = 3;
	if (es[2] & 128) at += 2;
	if (es[2] & 64) {
		if (at >= es.length) return false;
		at += 1 + es[at];
	}
	if (es[2] & 32) at += 2;
	const config = descriptor(es, at, 4);
	return config[0] === 108;
}

function avcConfig(data: Buffer): Codec {
	if (data.length < 7 || data[0] !== 1 || data[1] !== 66 || !(data[2] & 64))
		throw new Error('Requires H.264 constrained baseline');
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
			if (at + 2 > data.length) throw new Error('Truncated AVC parameters');
			const n = data.readUInt16BE(at);
			at += 2;
			if (!n || n > data.length - at || (data[at] & 31) !== 7 + list)
				throw new Error('Invalid AVC parameter set');
			if (list === 0 && (n < 4 || data[at + 1] !== 66 || !(data[at + 2] & 64)))
				throw new Error('Requires H.264 constrained baseline');
			prefix.writeUInt32BE(1, used);
			used += 4 + data.copy(prefix, used + 4, at, at + n);
			at += n;
		}
	}
	return { nalBytes: width, headers: prefix.slice(0, used) };
}

async function codec(file: Mp4Reader, table: Box): Promise<Codec> {
	const box = await find(file, table, 'stsd');
	const count = await bytes(file, box.start, 8, box.end);
	if (word(count, 4) !== 1) throw new Error('Expected a single MP4 video format');
	const sample = await boxAt(file, box.start + 8, box.end);
	const dimensions = await bytes(file, sample.start + 24, 4, sample.end);
	const w = dimensions.readUInt16BE(0);
	const h = dimensions.readUInt16BE(2);
	if (sample.kind === 'avc1') {
		if (!w || !h || w > 640 || h > 480 || (w & 1) || (h & 1)) throw new Error('H.264 requires even dimensions up to 640x480');
		const avc = await find(file, sample, 'avcC', 78);
		if (avc.end - avc.start > 4096) throw new Error('AVC configuration too large');
		return avcConfig(await bytes(file, avc.start, avc.end - avc.start, avc.end));
	}
	let jpeg = sample.kind === 'jpeg' || sample.kind === 'mjpa';
	if (sample.kind === 'mp4v') {
		const es = await find(file, sample, 'esds', 78);
		if (es.end - es.start > 4096) throw new Error('MP4 configuration too large');
		jpeg = isMjpeg(await bytes(file, es.start, es.end - es.start, es.end));
	}
	if (!jpeg) throw new Error('Unsupported MP4 codec ' + sample.kind);
	if (!w || !h || w > 640 || h > 480 || int(w) * int(h) > 153600) throw new Error('Unsupported MJPEG dimensions');
	return { nalBytes: 0, headers: Buffer.alloc(0) };
}

// AVCC stores a big-endian size before each NAL. Reuse the sample buffer
// for ordinary four-byte lengths, except when prepending the initial SPS/PPS.
function annexB(data: Buffer, config: Codec, first: boolean): Buffer {
	const width = config.nalBytes;
	const inPlace = width === 4 && !first;
	if (first && data.length + config.headers.length > maxFrame) throw new Error('Oversized initial AVC sample');
	const out = inPlace ? data : Buffer.alloc(width === 4 ? data.length + config.headers.length : maxFrame);
	let used = first ? config.headers.copy(out) : 0;
	let at = 0;
	while (at < data.length) {
		if (width > data.length - at) throw new Error('Truncated AVC sample');
		const n = width === 4 ? word(data, at) : width === 2 ? int(data.readUInt16BE(at)) : int(data[at]);
		at += width;
		if (n < 1 || n > data.length - at || n > maxFrame - used - 4) throw new Error('Invalid or oversized AVC sample');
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
	constructor(private file: Mp4Reader, private at: int, private end: int) {}
	async next(): Promise<int> {
		if (this.index === this.data.length) {
			const left = this.end - this.at;
			this.data = await bytes(this.file, this.at, left > 1024 ? 1024 : left, this.end);
			this.at += this.data.length;
			this.index = 0;
		}
		const n = word(this.data, this.index);
		this.index += 4;
		return n;
	}
}

interface SampleTable { count: int; fixed: int; wide: boolean; values: Words }
async function readTable(file: Mp4Reader, parent: Box, kind: string, stride: int): Promise<SampleTable> {
	const box = await find(file, parent, kind);
	const length = kind === 'stsz' ? 12 : 8;
	const header = await bytes(file, box.start, length, box.end);
	const count = word(header, length - 4);
	const fixed = kind === 'stsz' ? word(header, 4) : 0;
	const wide = box.kind === 'co64';
	const step = wide ? 8 : stride;
	const start = box.start + length;
	// Even with a constant sample size, each sample consumes at least one byte.
	const space = box.end - start;
	if (!count || count > 16777216 || (fixed ? space !== 0 : space % step !== 0 || count !== space / step))
		throw new Error('Unsupported or invalid MP4 table ' + box.kind);
	return { count, fixed, wide, values: new Words(file, start, box.end) };
}

/** Read one non-fragmented video track. Await each sink call before the next
 * sample. The caller owns the source and controls timing and presentation. */
export async function playMp4(file: Mp4Reader, size: int, sink: Mp4Sink): Promise<int> {
	if (size < 8 || size > 16777216) throw new Error('MP4 file must fit in 16 MiB');
	const root = { kind: '', start: 0, end: size };
	const movie = await find(file, root, 'moov');
	const media = await videoTrack(file, movie);
	const mdhd = await find(file, media, 'mdhd');
	const head = await bytes(file, mdhd.start, 16, mdhd.end);
	if (head[0] > 1) throw new Error('Invalid MP4 clock version');
	const scale = head[0] === 0 ? word(head, 12) : word(await bytes(file, mdhd.start + 20, 4, mdhd.end), 0);
	if (!scale) throw new Error('Invalid MP4 clock');
	const info = await find(file, media, 'minf');
	const table = await find(file, info, 'stbl');
	const config = await codec(file, table);
	const sizes = await readTable(file, table, 'stsz', 4);
	const times = await readTable(file, table, 'stts', 8);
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
	for (let chunk = 1; chunk <= chunks.count; chunk++) {
		if (chunk === nextRun) {
			perChunk = await runs.values.next();
			if (!perChunk || (await runs.values.next()) !== 1) throw new Error('Invalid MP4 sample mapping');
			run++;
			nextRun = run < runs.count ? await runs.values.next() : chunks.count + 1;
			if (nextRun <= chunk || (run < runs.count && nextRun > chunks.count)) throw new Error('Invalid MP4 chunk order');
		}
		if (perChunk > sizes.count - frame) throw new Error('Too many MP4 samples');
		if (chunks.wide && (await chunks.values.next()) !== 0) throw new Error('MP4 chunk offset too large');
		let offset = await chunks.values.next();
		if (offset < payload.start) throw new Error('Invalid MP4 chunk offset');
		for (let i = 0; i < perChunk; i++) {
			if (!remaining) {
				if (timeRow >= times.count) throw new Error('Missing MP4 sample time');
				timeRow++;
				remaining = await times.values.next();
				delta = await times.values.next();
				if (!remaining || !delta || remaining > sizes.count - frame) throw new Error('Invalid MP4 sample time');
			}
			if (ticks > i64(scale) * 2147483) throw new Error('MP4 duration too long');
			const atMs = int(ticks * 1000 / scale);
			const length = sizes.fixed ? sizes.fixed : await sizes.values.next();
			const data = await bytes(file, offset, length, payload.end);
			if (config.nalBytes === 0) {
				if (length < 4 || data.readUInt16BE(0) !== 65496 || data.readUInt16BE(length - 2) !== 65497)
					throw new Error('Invalid MP4 JPEG sample');
				await sink.jpeg(data, atMs);
			} else {
				await sink.h264(annexB(data, config, frame === 0), atMs);
			}
			offset += length;
			frame++;
			ticks += delta;
			remaining--;
		}
	}
	if (frame !== sizes.count || timeRow !== times.count) throw new Error('Incomplete MP4 sample table');
	return frame;
}
