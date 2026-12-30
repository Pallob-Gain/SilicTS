// SilicTS timed playback from a seekable MP4 reader. Project license not selected.
import { timer } from '../system';
import { remainingMilliseconds } from '../system/deadline';
import { playMp4 as readSamples } from './mp4-reader';
import type { Mp4Reader, Mp4Format, Mp4ReadOptions } from './mp4-reader';
import type { VideoSurface } from './types';
export type { Mp4Reader, Mp4Sink, Mp4Format, Mp4ReadOptions } from './mp4-reader';
export { playMp4 as readMp4, probeMp4 } from './mp4-reader';

export interface Mp4PlaybackOptions extends Mp4ReadOptions {
	/** An external clock owns pacing when supplied. */
	beforeFrame?(atMs: int, size: int): Promise<void>;
}

/** Play one MP4 video track, with at most one presentation pending.
 * The caller retains the source. The decoder is released on exit. */
export async function playMp4(surface: VideoSurface, source: Mp4Reader, size: int,
	options: Mp4PlaybackOptions = {}): Promise<int> {
	let origin: i64 = -1;
	let decoding = false;
	let av1 = false;
	const wait = async (atMs: int): Promise<void> => {
		if (options.beforeFrame) { await options.beforeFrame(atMs, size); return; }
		if (origin === -1) origin = timer.getMicroseconds() - i64(atMs) * 1000;
		const ms = remainingMilliseconds(origin + i64(atMs) * 1000);
		if (ms > 0) await new Promise<void>(resolve => setTimeout(resolve, ms));
	};
	try {
		return await readSamples(source, size, {
			configure(format: Mp4Format): void {
				if (format.codec === 'av1') {
					if (!surface.presentAv1 || !surface.closeAv1) throw new Error('AV1 video requires an AV1 decoder on this target');
				} else if (format.codec === 'h264') {
					if (surface.checkH264) surface.checkH264(format.width, format.height, format.profile);
				} else if (format.codec === 'jpeg' && (format.width !== surface.width || format.height !== surface.height))
					throw new Error('MJPEG dimensions must match the video surface');
			},
			async av1(data: Buffer, atMs: int): Promise<void> {
				await wait(atMs);
				if (!surface.presentAv1) throw new Error('Missing AV1 decoder');
				av1 = true;
				await surface.presentAv1(data);
			},
			async jpeg(data: Buffer, atMs: int): Promise<void> {
				await wait(atMs);
				await surface.presentJpeg(data);
			},
			async h264(data: Buffer, atMs: int): Promise<void> {
				await wait(atMs);
				decoding = true;
				await surface.presentH264(data);
			},
		}, options);
	} finally {
		if (decoding) await surface.closeH264();
		if (av1 && surface.closeAv1) await surface.closeAv1();
	}
}
