// SilicTS Promise audio API. Project license not selected.
import * as native from './native';
import type { AudioOptions, AudioDevice, NativeAudioHandle } from './types';
export type { AudioOptions, AudioDevice } from './types';
function volume(percent: number): void {
	if ((!Number.isFinite(percent) || percent % 1 !== 0) || percent < 0 || percent > 100) throw new Error('Audio volume must be within 0..100');
}
function gain(decibels: number): void {
	if ((!Number.isFinite(decibels) || decibels % 1 !== 0) || decibels < 0 || decibels > 24) throw new Error('Audio output gain must be within 0..24 dB');
}
function timeout(timeoutMs: number): void {
	if ((!Number.isFinite(timeoutMs) || timeoutMs % 1 !== 0) || timeoutMs < 1 || timeoutMs > 60000) throw new Error('Audio timeout must be within 1..60000 ms');
}
function chunk(bytes: number, timeoutMs: number): void {
	if ((!Number.isFinite(bytes) || bytes % 1 !== 0) || bytes < 2 || bytes > 4096 || bytes % 2 !== 0) throw new Error('PCM chunks require an even byte count within 2..4096');
	timeout(timeoutMs);
}
// Materialize methods only for reachable open() calls, avoiding eager linkage.
let construct: ((handle: NativeAudioHandle, rate: number, simulated: boolean) => AudioDevice) | undefined;
function constructor(): (handle: NativeAudioHandle, rate: number, simulated: boolean) => AudioDevice {
	class Device implements AudioDevice {
		readonly channels = 1;
		private closed = false;
		private closing = false;
		private busy = false;
		constructor(private handle: NativeAudioHandle, readonly sampleRate: number, readonly simulated: boolean) {}
		private begin(): void {
			if (this.closed || this.closing) throw new Error('Audio device is closed or closing');
			if (this.busy) throw new Error('Await the previous audio operation');
			this.busy = true;
		}
		async read(bytes = 2048, timeoutMs = 1000): Promise<Buffer> {
			chunk(bytes, timeoutMs); this.begin();
			try { return Buffer.from(await native.audioRead(this.handle, bytes, timeoutMs)); }
			finally { this.busy = false; }
		}
		async write(pcm: Buffer, timeoutMs = 1000): Promise<number> {
			chunk(pcm.length, timeoutMs); this.begin();
			// Native submission snapshots the bytes before the worker starts.
			try { return await native.audioWrite(this.handle, pcm, timeoutMs); }
			finally { this.busy = false; }
		}
		async drain(timeoutMs = 1000): Promise<void> {
			timeout(timeoutMs); this.begin();
			try { await native.audioDrain(this.handle, timeoutMs); }
			finally { this.busy = false; }
		}
		async setVolume(percent: number): Promise<void> {
			volume(percent); this.begin();
			try { await native.audioVolume(this.handle, percent); }
			finally { this.busy = false; }
		}
		async setOutputGain(decibels: number): Promise<void> {
			gain(decibels); this.begin();
			try { await native.audioGain(this.handle, decibels); }
			finally { this.busy = false; }
		}
		async close(): Promise<void> {
			if (this.closed) return;
			if (this.closing) throw new Error('Audio close is already pending');
			this.closing = true;
			try { await native.audioClose(this.handle); this.closed = true; }
			finally { this.closing = false; }
		}
	}
	return (handle: NativeAudioHandle, rate: number, simulated: boolean) => new Device(handle, rate, simulated);
}
// Validate the actual argument even when a caller asserts a literal type.
function checkedChannels(value: number): number {
	if (value !== 1) throw new Error('Audio requires mono signed 16-bit little-endian PCM');
	return value;
}
/** Open the build-selected board codec. One device owns its I2S controller. */
export async function open(options: AudioOptions = {}): Promise<AudioDevice> {
	const rate = options.sampleRate ?? 16000, channels = options.channels ?? 1, percent = options.volume ?? 25;
	if (rate !== 8000 && rate !== 16000 && rate !== 32000 && rate !== 44100 && rate !== 48000) throw new Error('Unsupported audio sample rate');
	const mono = checkedChannels(channels);
	volume(percent);
	const create = construct ?? (construct = constructor());
	return create(await native.audioOpen(rate, mono, percent), rate, native.isSimulated());
}
