// SilicTS bounded native compressed-audio sink. Project license not selected.
import * as native from './native';
import type { NativeAudioHandle } from './types';
export interface DecoderOptions { volume?: number }
export interface DecoderInfo {
	state: 'buffering' | 'playing' | 'paused' | 'ended' | 'error';
	sampleRate: number;
	/** Encoded source channel count; ES8311 output is downmixed to mono. */
	channels: number;
	encodedBytes: number;
	decodedFrames: number;
	/** Frames submitted to I2S, not an acoustic playback measurement. */
	playedFrames: number;
	bufferedBytes: number;
	/** Input-starvation transitions, not electrical DMA underruns. */
	underruns: number;
	stackFree: number;
	/** Eight native amplitude envelopes, 0..100; not an FFT. */
	levels: number[];
	error: string;
}
export interface EncodedAudio {
	readonly simulated: boolean;
	/** Enqueue up to 4096 encoded bytes. Partial acceptance is possible. */
	write(bytes: Buffer, timeoutMs?: number): Promise<number>;
	/** Mark EOF and wait for decode plus speaker DMA drain. */
	finish(timeoutMs?: number): Promise<void>;
	/** Preserve buffered data. Already queued DMA audio may finish first. */
	pause(paused: boolean): Promise<void>;
	info(): Promise<DecoderInfo>;
	setVolume(percent: number): Promise<void>;
	close(): Promise<void>;
}
function timeout(value: number): void {
	if (!Number.isFinite(value) || value % 1 !== 0 || value < 1 || value > 60000) throw new Error('Decoder timeout must be 1..60000 ms');
}
export function checkedVolume(options: DecoderOptions): number {
	const value = options.volume ?? 25;
	if (!Number.isFinite(value) || value % 1 !== 0 || value < 0 || value > 100) throw new Error('Audio volume must be within 0..100');
	return value;
}
let construct: ((handle: NativeAudioHandle, simulated: boolean) => EncodedAudio) | undefined;
function constructor(): (handle: NativeAudioHandle, simulated: boolean) => EncodedAudio {
	class Decoder implements EncodedAudio {
		private closed = false;
		private closing = false;
		private writing = false;
		private finishing = false;
		constructor(private handle: NativeAudioHandle, readonly simulated: boolean) {}
		private active(): void { if (this.closed || this.closing) throw new Error('Audio decoder is closed or closing'); }
		async write(bytes: Buffer, timeoutMs = 10000): Promise<number> {
			this.active(); timeout(timeoutMs);
			if (bytes.length < 1 || bytes.length > 4096) throw new Error('Encoded chunks require 1..4096 bytes');
			if (this.writing || this.finishing) throw new Error('Await the previous decoder write or finish');
			this.writing = true;
			try { return await native.encodedWrite(this.handle, bytes, timeoutMs); }
			finally { this.writing = false; }
		}
		async finish(timeoutMs = 30000): Promise<void> {
			this.active(); timeout(timeoutMs);
			if (this.writing || this.finishing) throw new Error('Await the previous decoder write or finish');
			this.finishing = true;
			try { await native.encodedFinish(this.handle, timeoutMs); }
			finally { this.finishing = false; }
		}
		async pause(paused: boolean): Promise<void> { this.active(); await native.encodedPause(this.handle, paused); }
		async info(): Promise<DecoderInfo> { this.active(); return JSON.parse(await native.encodedInfo(this.handle)); }
		async setVolume(percent: number): Promise<void> {
			this.active(); checkedVolume({ volume: percent }); await native.audioVolume(this.handle, percent);
		}
		async close(): Promise<void> {
			if (this.closed) return;
			if (this.closing) throw new Error('Audio close is already pending');
			this.closing = true;
			try { await native.audioClose(this.handle); this.closed = true; }
			finally { this.closing = false; }
		}
	}
	return (handle: NativeAudioHandle, simulated: boolean) => new Decoder(handle, simulated);
}
export function wrap(handle: NativeAudioHandle): EncodedAudio {
	if (construct === undefined) construct = constructor();
	return construct(handle, native.isSimulated());
}
