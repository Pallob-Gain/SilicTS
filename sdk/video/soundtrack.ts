// SilicTS SD video with an optional AAC-LC soundtrack. Project license not selected.
import * as fs from '../fs/index';
import { open } from '../audio/aac';
import type { EncodedAudio } from '../audio/aac';
import type { VideoControls } from './controls';
import { readMp4Aac } from './mp4-aac';

// Use a separate cursor so a pending audio write never holds up a video read.
// The decoder owns the playback queue. Only one 4 KiB batch is staged here.
export class Soundtrack {
	private paused = false;
	private resumed: (() => void) | null = null;
	private epoch = 0;
	done = false;
	private decoder: EncodedAudio | null = null;
	private feeding: Promise<void> | null = null;
	private stopped = false;
	private batch = Buffer.alloc(4096);
	private used: int = 0;
	private ready: (() => void) | null = null;
	constructor(private path: string, public volume: int, private controls: VideoControls) {}

	start(size: int, startMs: int): Promise<void> {
		return new Promise<void>(resolve => {
			this.ready = () => resolve();
			this.feeding = this.feed(size, startMs);
		});
	}

	private begin(): void {
		const wake = this.ready;
		this.ready = null;
		if (wake !== null) wake();
	}

	private wakeProducer(): void {
		const resume = this.resumed;
		this.resumed = null;
		if (resume !== null) resume();
	}

	// The timeline serializes this with pause and close. It may overlap
	// a pending write or finish, even when a seek has not opened the codec yet.
	async setVolume(percent: int): Promise<void> {
		const decoder = this.decoder;
		this.volume = percent;
		if (decoder === null || this.done) return;
		try { await decoder.setVolume(percent); }
		catch (error) { if (!this.done) throw error; }
	}

	// Position at the I2S submission boundary. The simulated sink and an
	// unprimed decoder have no speaker clock so the timeline uses its timer.
	async playedMicros(): Promise<i64> {
		const decoder = this.decoder;
		if (decoder === null || decoder.simulated || this.done || this.paused) return -1;
		const status = await decoder.info();
		if (status.sampleRate === 0 || status.playedFrames === 0) return -1;
		return i64(status.playedFrames) * 1000000 / i64(status.sampleRate);
	}

	async pause(value: boolean): Promise<void> {
		const decoder = this.decoder;
		if (decoder === null || this.done || value === this.paused) return;
		this.epoch++;
		this.paused = value;
		try { await decoder.pause(value); }
		catch (error) { if (!this.done) throw error; }
		if (!value) this.wakeProducer();
	}

	// A long pause can outlive a pending native write or EOF deadline.
	// The driver reports positive partial counts, so a timeout accepted no bytes.
	private async send(decoder: EncodedAudio, data: Buffer | null): Promise<int> {
		while (!this.stopped) {
			if (this.paused) {
				await new Promise<void>(resolve => { this.resumed = () => resolve(); });
				continue;
			}
			const epoch = this.epoch;
			try {
				if (data !== null) return await decoder.write(data);
				await decoder.finish(60000);
				return 0;
			} catch (error) {
				if ((this.paused || epoch !== this.epoch) && error instanceof Error && error.message.includes('ETIMEDOUT')) continue;
				throw error;
			}
		}
		throw new Error('Video stopped');
	}

	private async flush(): Promise<void> {
		if (!this.used) return;
		let decoder = this.decoder;
		if (decoder === null) {
			decoder = await open({ volume: this.volume });
			this.decoder = decoder;
			console.log('AAC decoder opened, volume', this.volume);
		}
		let at = 0;
		while (at < this.used) {
			if (this.stopped) throw new Error('Video stopped');
			const n = await this.send(decoder, this.batch.slice(at, this.used));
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

	private async feed(size: int, startMs: int): Promise<void> {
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
				}, { startMs, cancelled: () => this.stopped || this.controls.interrupted() });
				if (this.stopped || this.controls.interrupted()) return;
				if (rate === 0) console.log('MP4: no audio track');
				else if (this.decoder === null && this.used === 0) console.log('MP4: no AAC packets at this position');
				await this.flush();
			} finally {
				await file.close();
			}
			const decoder = this.decoder;
			if (decoder !== null && !this.stopped) {
				// EOF also starts clips shorter than the decoder's prebuffer.
				const drained = this.send(decoder, null);
				this.begin();
				await drained;
				if (decoder.simulated === false && !this.stopped) {
					const stats = await decoder.info();
					console.log('Speaker frames', stats.playedFrames, 'buffer underruns', stats.underruns);
				}
				console.log('MP4 AAC', rate, 'Hz', channels, 'channels');
			}
		} catch (error) {
			if (!this.stopped && error instanceof Error) console.log('Audio skipped:', error.message);
		} finally {
			this.done = true;
			this.begin();
			this.controls.notify();
		}
	}

	private async join(): Promise<void> {
		const task = this.feeding;
		if (task !== null) await task;
	}

	async close(): Promise<void> {
		this.stopped = true;
		this.wakeProducer();
		const decoder = this.decoder;
		try {
			// A failed frame must also interrupt a blocked write or drain.
			if (decoder !== null) await decoder.close();
		} finally {
			await this.join();
		}
	}
}
