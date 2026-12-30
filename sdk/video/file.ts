// SilicTS playback from a mounted drive. Project license not selected.
import * as fs from '../fs/index';
import { timer } from '../system';
import { remainingMilliseconds } from '../system/deadline';
import { playMjpeg } from './mjpeg';
import { playMp4, type Mp4PlaybackOptions } from './mp4';
import type { VideoElement, VideoSurface } from './types';

/** Play a classic MP4 file on a mounted drive and release the file on exit. */
export async function playMp4File(surface: VideoSurface, path: string,
	options: Mp4PlaybackOptions = {}): Promise<int> {
	const size = (await fs.stat(path)).size;
	if (size > 2147483647) throw new Error('MP4 file exceeds signed 32-bit offsets');
	const file = await fs.open(path, 'r');
	try {
		return await playMp4(surface, { read: (bytes: int, offset: int) => file.read(bytes, offset) }, int(size), options);
	} finally {
		await file.close();
	}
}

/** Raw MJPEG carries no clock. Pass the frame rate used to prepare the file. */
export async function playMjpegFile(surface: VideoElement, path: string, fps: int = 7): Promise<int> {
	if (fps < 1 || fps > 1000) throw new Error('Invalid MJPEG frame rate');
	const file = await fs.open(path, 'r');
	try {
		const start = timer.getMicroseconds();
		let frames = 0;
		return await playMjpeg({
			width: surface.width, height: surface.height,
			async presentJpeg(data: Buffer): Promise<void> {
				const ms = remainingMilliseconds(start + i64(frames) * 1000000 / fps);
				if (ms > 0) await new Promise<void>(resolve => setTimeout(resolve, ms));
				await surface.presentJpeg(data);
				frames++;
			},
		}, { read: (bytes: int) => file.read(bytes) });
	} finally {
		await file.close();
	}
}

/** Select playback by extension. Mount and unmount the drive outside the playback loop. */
export async function playVideoFile(surface: VideoSurface, path: string, mjpegFps: int = 7): Promise<int> {
	const name = path.toLowerCase();
	if (name.endsWith('.mp4')) return await playMp4File(surface, path);
	if (name.endsWith('.mjpg') || name.endsWith('.mjpeg')) return await playMjpegFile(surface, path, mjpegFps);
	throw new Error('Expected an MP4 or MJPEG video file');
}
