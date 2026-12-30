// SilicTS SD video with an optional AAC-LC soundtrack. Project license not selected.
import * as fs from '../fs/index';
import { open } from '../audio/aac';
import type { EncodedAudio } from '../audio/aac';
import { playMp4File, playVideoFile as playSilent } from './file';
import { readMp4Aac } from './mp4-aac';
import type { VideoSurface } from './types';

export interface PlaybackOptions { volume?: int; mjpegFps?: int }

// Use a separate cursor so a pending audio write never holds up a video read.
// The decoder owns the playback queue. Only one 4 KiB batch is staged here.
class Soundtrack {
	private decoder: EncodedAudio | null = null;
	private feeding: Promise<void> | null = null;
	private stopped = false;
	private batch = Buffer.alloc(4096);
	private used: int = 0;
	private ready: (() => void) | null = null;
	constructor(private path: string, private volume: int) {}

	start(size: int): Promise<void> {
		return new Promise<void>(resolve => {
			this.ready = () => resolve();
			this.feeding = this.feed(size);
		});
	}

	private begin(): void {
		const wake = this.ready;
		this.ready = null;
		if (wake !== null) wake();
	}

	private async flush(): Promise<void> {
		if (!this.used) return;
		let decoder = this.decoder;
		if (decoder === null) {
			decoder = await open({ volume: this.volume });
			this.decoder = decoder;
		}
		let at = 0;
		while (at < this.used) {
			if (this.stopped) throw new Error('Video stopped');
			const n = await decoder.write(this.batch.slice(at, this.used));
			if (n <= 0 || n > this.used - at) throw new Error('Invalid AAC write count');
			at += n;
		}
		this.used = 0;
		// Native playback primes a queue before starting. The simulated sink
		// accepts writes without reporting a hardware sample clock.
		if (this.ready !== null && (decoder.simulated || (await decoder.info()).sampleRate > 0)) this.begin();
	}

	private async packet(data: Buffer): Promise<void> {
		if (this.stopped) throw new Error('Video stopped');
		if (this.used + data.length > this.batch.length) await this.flush();
		this.used += data.copy(this.batch, this.used);
	}

	private async feed(size: int): Promise<void> {
		try {
			let rate = 0;
			let channels = 0;
			const file = await fs.open(this.path, 'r');
			try {
				await readMp4Aac({ read: (n: int, pos: int) => file.read(n, pos) }, size, {
					configure(sampleRate: int, count: int): void {
						rate = sampleRate;
						channels = count;
					},
					packet: (data: Buffer, atMs: int) => this.packet(data),
				});
				await this.flush();
			} finally {
				await file.close();
			}
			const decoder = this.decoder;
			if (decoder !== null && !this.stopped) {
				// EOF also starts clips shorter than the decoder's prebuffer.
				const drained = decoder.finish(60000);
				this.begin();
				await drained;
				console.log('MP4 AAC', rate, 'Hz', channels, 'channels');
			}
		} catch (error) {
			if (!this.stopped && error instanceof Error) console.log('Audio skipped:', error.message);
		} finally {
			this.begin();
		}
	}

	async join(): Promise<void> {
		const task = this.feeding;
		if (task !== null) await task;
	}

	async close(): Promise<void> {
		this.stopped = true;
		const decoder = this.decoder;
		try {
			// A failed frame must also interrupt a blocked write or drain.
			if (decoder !== null) await decoder.close();
		} finally {
			await this.join();
		}
	}
}

/** Play classic MP4 with its first AAC-LC track, or raw silent MJPEG.
 * An absent or unsupported soundtrack leaves the picture playable. */
export async function playVideoFile(surface: VideoSurface, path: string, options: PlaybackOptions = {}): Promise<int> {
	if (!path.toLowerCase().endsWith('.mp4')) return await playSilent(surface, path, options.mjpegFps ?? 7);
	const volume = options.volume ?? 25;
	if (volume < 0 || volume > 100) throw new Error('Audio volume must be within 0..100');
	const audio = new Soundtrack(path, volume);
	try {
		const frames = await playMp4File(surface, path, (size: int) => audio.start(size));
		await audio.join();
		return frames;
	} finally {
		await audio.close();
	}
}
