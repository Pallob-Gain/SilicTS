// SilicTS streaming MP4 AAC-LC reader. Project license not selected.
import { boxAt, bytes, decoderConfig, descriptor, find, findMedia, mediaClock, walkMp4Samples, word } from './mp4-reader';
import type { Box, Mp4Reader, Mp4ReadOptions } from './mp4-reader';

export interface Mp4AacSink {
	configure(sampleRate: int, channels: int): void;
	/** One complete ADTS frame. Awaited before the next sample is read. */
	packet(adts: Buffer, atMs: int): Promise<void>;
}

function sampleRate(index: int): int {
	switch (index) {
		case 3: return 48000;
		case 4: return 44100;
		case 5: return 32000;
		case 6: return 24000;
		case 7: return 22050;
		case 8: return 16000;
		case 9: return 12000;
		case 10: return 11025;
		case 11: return 8000;
	}
	throw new Error('Unsupported MP4 AAC sample rate');
}

async function audioConfig(file: Mp4Reader, table: Box): Promise<Buffer> {
	const stsd = await find(file, table, 'stsd');
	const header = await bytes(file, stsd.start, 8, stsd.end);
	if (word(header, 0) !== 0 || word(header, 4) !== 1) throw new Error('Expected one MP4 audio description');
	const sample = await boxAt(file, stsd.start + 8, stsd.end);
	if (sample.kind !== 'mp4a') throw new Error('Unsupported MP4 audio codec ' + sample.kind);
	const entry = await bytes(file, sample.start, 28, sample.end);
	if (entry.readUInt16BE(8) !== 0) throw new Error('Unsupported MP4 audio sample version');
	const box = await find(file, sample, 'esds', 28);
	const length = box.end - box.start;
	if (length < 6 || length > 4096) throw new Error('Invalid MP4 audio descriptor size');
	const data = await bytes(file, box.start, length, box.end);
	if (word(data, 0) !== 0) throw new Error('Unsupported MP4 audio descriptor version');
	const config = decoderConfig(data);
	if (config.length <= 13 || config[0] !== 64 || config[1] >> 2 !== 5)
		throw new Error('Expected MPEG-4 AAC audio');
	return descriptor(config, 13, 5);
}

/** Stream the first sound track, returning zero if the movie has no sound track. */
export async function readMp4Aac(file: Mp4Reader, size: int, sink: Mp4AacSink,
	options: Mp4ReadOptions = {}): Promise<int> {
	if (size < 8) throw new Error('Invalid MP4 file size');
	const movie = await find(file, { kind: '', start: 0, end: size }, 'moov');
	const media = await findMedia(file, movie, 'soun');
	if (media === null) return 0;
	const clock = await mediaClock(file, media);
	const info = await find(file, media, 'minf');
	const table = await find(file, info, 'stbl');
	// The sample entry may say stereo for a mono track. AudioSpecificConfig
	// carries the actual channel count, frequency index and AAC profile.
	const asc = await audioConfig(file, table);
	if (asc.length < 2 || asc[0] >> 3 !== 2 || (asc[1] & 7) !== 0)
		throw new Error('Expected AAC-LC with 1024 samples per frame');
	// FFmpeg can append a sync extension (0x2b7, type 5) declaring SBR absent.
	if (asc.length !== 2 && (asc.length !== 5 || asc[2] !== 0x56 || asc[3] !== 0xe5 || asc[4] !== 0))
		throw new Error('Unsupported MP4 AAC extension');
	const index = ((int(asc[0]) & 7) << 1) | (int(asc[1]) >> 7);
	const channels = (int(asc[1]) >> 3) & 15;
	if (channels !== 1 && channels !== 2) throw new Error('Expected mono or stereo AAC');
	sink.configure(sampleRate(index), channels);
	// MPEG-4 AAC-LC, no CRC, one raw data block. Reserve seven header bytes
	// within the native decoder's 4096-byte input limit.
	const profile = 0x40 | (index << 2);
	const layout = channels << 6;
	return await walkMp4Samples(file, size, table, clock, 4096 - 7, async (data: Buffer, atMs: int): Promise<void> => {
		const length = data.length + 7;
		const adts = Buffer.alloc(length);
		adts[0] = 0xff;
		adts[1] = 0xf1;
		adts[2] = u8(profile);
		adts[3] = u8(layout | (length >> 11));
		adts[4] = u8((length >> 3) & 255);
		adts[5] = u8(((length & 7) << 5) | 31);
		adts[6] = 0xfc;
		data.copy(adts, 7);
		await sink.packet(adts, atMs);
	}, 0, false, options);
}
