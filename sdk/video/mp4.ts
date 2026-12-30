// SilicTS timed playback from a seekable MP4 reader. Project license not selected.
import { timer } from '../system';
import { remainingMilliseconds } from '../system/deadline';
import { playMp4 as readSamples } from './mp4-reader';
import type { Mp4Reader } from './mp4-reader';
import type { VideoSurface } from './types';
export type { Mp4Reader, Mp4Sink } from './mp4-reader';
export { playMp4 as readMp4 } from './mp4-reader';

/** Play one MP4 video track, with at most one presentation pending.
 * The caller retains the source. The decoder is released on exit. */
export async function playMp4(surface: VideoSurface, source: Mp4Reader, size: int): Promise<int> {
	let origin: i64 = -1;
	let decoding = false;
	const wait = async (atMs: int): Promise<void> => {
		if (origin < 0) origin = timer.getMicroseconds();
		const ms = remainingMilliseconds(origin + i64(atMs) * 1000);
		if (ms > 0) await new Promise<void>(resolve => setTimeout(resolve, ms));
	};
	try {
		return await readSamples(source, size, {
			async jpeg(data: Buffer, atMs: int): Promise<void> {
				await wait(atMs);
				await surface.presentJpeg(data);
			},
			async h264(data: Buffer, atMs: int): Promise<void> {
				await wait(atMs);
				await surface.presentH264(data);
				decoding = true;
			},
		});
	} finally {
		if (decoding) await surface.closeH264();
	}
}
