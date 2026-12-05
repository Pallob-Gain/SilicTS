// SilicTS bounded native concatenated-JPEG / multipart MJPEG framing. No license selected.
import type { VideoElement } from './types';
import { openFramer, nextFrame, framerError, finishFramer, closeFramer } from './native';
export interface VideoReader { read(bytes: number): Promise<Buffer>; }

/** Read JPEG frames from an owned stream; the caller closes the source.
 * Native code frames each bounded chunk, preserving marker lengths and entropy
 * escapes. Awaiting presentation prevents decoded-frame queues from growing.
 */
export async function playMjpeg(surface: VideoElement, source: VideoReader, maximumFrames = 1000000): Promise<number> {
	if (maximumFrames % 1 !== 0 || maximumFrames < 1 || maximumFrames > 1000000) throw new Error('Invalid MJPEG frame limit');
	const scanner = openFramer();
	const empty = Buffer.alloc(0);
	let frames = 0;
	try {
		while (frames < maximumFrames) {
			const chunk = await source.read(4096);
			if (chunk.length > 4096) throw new Error('MJPEG source exceeded its requested chunk size');
			if (!chunk.length) {
				const error = finishFramer(scanner);
				if (error) throw new Error(error);
				return frames;
			}
			let frame = nextFrame(scanner, chunk);
			while (frame.length) {
				await surface.presentJpeg(frame); frames++;
				if (frames === maximumFrames) return frames;
				frame = nextFrame(scanner, empty);
			}
			const error = framerError(scanner);
			if (error) throw new Error(error);
		}
		return frames;
	} finally { closeFramer(scanner); }
}
