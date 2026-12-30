// SilicTS bounded raw MJPEG playback for interactive timelines. Project license not selected.
import * as fs from '../fs/index';
import { openFramer, nextFrame, framerError, finishFramer, closeFramer } from './native';

/** One seek index per playback session. Keep at most 1 KiB of offsets, never image data. */
export class MjpegIndex {
	path = '';
	size: int = 0;
	mtime: i64 = 0;
	frames: int = 0;
	stride: int = 1;
	readonly offsets = new Int32Array(256);

	remember(offset: int): void {
		if (this.frames % this.stride === 0) {
			// Keep every second entry when full. Earlier offsets stay usable.
			if (this.frames === this.stride * this.offsets.length) {
				for (let i = 1; i < this.offsets.length / 2; i++) this.offsets[i] = this.offsets[i * 2];
				this.stride *= 2;
			}
			this.offsets[int(this.frames / this.stride)] = offset;
		}
		this.frames++;
	}
}

/** Count once before starting the clock. Subsequent seeks restart at a known
 * JPEG boundary. The caller paces presentation against absolute frame times. */
export async function playMjpegTimeline(path: string, fps: int, startMs: int,
	duration: (ms: int) => void, present: (data: Buffer, atMs: int) => Promise<void>,
	cancelled: () => boolean, index: MjpegIndex = new MjpegIndex()): Promise<int> {
	if (fps < 1 || fps > 1000) throw new Error('Invalid MJPEG frame rate');
	if (startMs < 0) throw new Error('Invalid MJPEG start time');
	if (cancelled()) return 0;
	const info = await fs.stat(path);
	if (info.size > 2147483647) throw new Error('MJPEG file exceeds signed 32-bit offsets');
	const size = int(info.size);
	const known = index.path === path && index.size === size && index.mtime === info.mtimeMs;
	const empty = Buffer.alloc(0);
	let shown = 0;
	const file = await fs.open(path, 'r');
	try {
		for (let pass = known ? 1 : 0; pass < 2; pass++) {
			let pos = 0;
			let frame = 0;
			let target = 0;
			let payload = 0;
			if (pass === 0) {
				index.path = ''; // Publish the new index only after a clean EOF.
				index.frames = 0;
				index.stride = 1;
			} else {
				const end = i64(index.frames) * 1000 / fps;
				if (end > 2147483647) throw new Error('MJPEG duration too long');
				duration(int(end));
				if (startMs >= end || cancelled()) return 0;
				// Latest frame whose rounded-down timestamp is <= startMs.
				target = int(((i64(startMs) + 1) * fps - 1) / 1000);
				if (index.stride) {
					const entry = int(target / index.stride);
					frame = entry * index.stride;
					pos = index.offsets[entry];
				}
			}

			const scanner = openFramer();
			try {
				while (pos < size) {
					if (cancelled()) return shown;
					const chunk = await file.read(Math.min(size - pos, 4096), pos);
					if (cancelled()) return shown;
					if (!chunk.length) throw new Error('Truncated MJPEG file');
					pos += chunk.length;
					let jpeg = nextFrame(scanner, chunk);
					while (jpeg.length) {
						if (pass === 0) {
							index.remember(payload);
							payload += jpeg.length;
						} else if (frame >= target) {
							await present(jpeg, int(i64(frame) * 1000 / fps));
							shown++;
							if (cancelled()) return shown;
						}
						frame++;
						jpeg = nextFrame(scanner, empty);
					}
					const error = framerError(scanner);
					if (error) throw new Error(error);
				}
				const error = finishFramer(scanner);
				if (error) throw new Error(error);
			} finally { closeFramer(scanner); }

			if (pass === 0) {
				// Multipart headers or padding invalidate payload-derived offsets.
				// Replay those files from byte zero, skipping presentation until target.
				if (payload !== size) index.stride = 0;
				index.size = size;
				index.mtime = info.mtimeMs;
				index.path = path;
			}
		}
		return shown;
	} finally { await file.close(); }
}
