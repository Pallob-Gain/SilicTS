// SilicTS Promise audio API. Project license not selected.
import * as native from './native';
import type { AudioOptions, AudioDevice, NativeAudioHandle, AudioOutput } from './types';
export type { AudioOptions, AudioDevice, AudioOutput, AudioInput, AudioOutputOptions, AudioInputOptions } from './types';
export { createAudioInput } from './native';
export { createAudioOutput } from './output';
// An implicit int parameter truncates fractions before validation. Accept
// the caller's width, then require an exact integer before acquiring I2S.
function volume(percent: int | undefined): int {
	if (percent === undefined || percent < 0 || percent > 100) throw new Error('Audio volume must be within 0..100');
	return percent;
}
function gain(decibels: int | undefined): int {
	if (decibels === undefined || decibels < 0 || decibels > 24) throw new Error('Audio output gain must be within 0..24 dB');
	return decibels;
}
function timeout(timeoutMs: int | undefined): int {
	if (timeoutMs === undefined || timeoutMs < 1 || timeoutMs > 60000) throw new Error('Audio timeout must be within 1..60000 ms');
	return timeoutMs;
}
function chunk(bytes: int | undefined): int {
	if (bytes === undefined || bytes < 2 || bytes > 4096 || bytes % 2 !== 0) throw new Error('PCM chunks require an even byte count within 2..4096');
	return bytes;
}
// Materialize methods only for reachable open() calls, avoiding eager linkage.
let construct: ((handle: NativeAudioHandle, rate: u32, simulated: boolean, streaming: boolean, output: AudioOutput | undefined) => AudioDevice) | undefined;
function constructor(): (handle: NativeAudioHandle, rate: u32, simulated: boolean, streaming: boolean, output: AudioOutput | undefined) => AudioDevice {
	class Device implements AudioDevice {
		readonly channels: u8 = 1;
		private closed = false;
		private closing = false;
		private busy = false;
		private writing = false;
		private changingVolume = false;
		constructor(private handle: NativeAudioHandle, readonly sampleRate: u32, readonly simulated: boolean, private streaming: boolean, private output: AudioOutput | undefined) {}
		private begin(write: boolean): void {
			if (this.closed || this.closing) throw new Error('Audio device is closed or closing');
			if (this.busy || (this.changingVolume && (!this.streaming || !write))) throw new Error('Await the previous audio operation');
			this.busy = true;
			this.writing = write;
		}
		async read<B extends NativeNumeric = int, T extends NativeNumeric = int>(count?: B, wait?: T): Promise<Buffer> {
			const bytes = count === undefined ? 2048 : chunk(int.tryFrom(count));
			const timeoutMs = wait === undefined ? 1000 : timeout(int.tryFrom(wait));
			this.begin(false);
			try { return Buffer.from(await native.audioRead(this.handle, bytes, timeoutMs)); }
			finally { this.busy = false; }
		}
		async write<T extends NativeNumeric = int>(pcm: Buffer, wait?: T): Promise<int> {
			chunk(pcm.length);
			const timeoutMs = wait === undefined ? 1000 : timeout(int.tryFrom(wait));
			this.begin(true);
			// Native submission snapshots the bytes before the worker starts.
			try { return await native.audioWrite(this.handle, pcm, timeoutMs); }
			finally { this.busy = false; }
		}
		async drain<T extends NativeNumeric = int>(wait?: T): Promise<void> {
			const timeoutMs = wait === undefined ? (this.streaming ? 2000 : 1000) : timeout(int.tryFrom(wait));
			this.begin(false);
			try { await native.audioDrain(this.handle, timeoutMs); }
			finally { this.busy = false; }
		}
		async setVolume<V extends NativeNumeric>(value: V): Promise<void> {
			const percent = volume(int.tryFrom(value));
			if (this.closed || this.closing) throw new Error('Audio device is closed or closing');
			if (this.changingVolume || (this.busy && (!this.streaming || !this.writing))) throw new Error('Await the previous audio operation');
			this.changingVolume = true;
			try { await native.audioVolume(this.handle, percent); }
			finally { this.changingVolume = false; }
		}
		async setOutputGain<G extends NativeNumeric>(value: G): Promise<void> {
			const decibels = gain(int.tryFrom(value));
			this.begin(false);
			try { await native.audioGain(this.handle, decibels); }
			finally { this.busy = false; }
		}
		async close(): Promise<void> {
			if (this.closed) return;
			if (this.closing) throw new Error('Audio close is already pending');
			this.closing = true;
			if (this.output) this.output.disconnectVolume();
			try { await native.audioClose(this.handle); this.closed = true; }
			finally { this.closing = false; }
		}
	}
	return (handle: NativeAudioHandle, rate: u32, simulated: boolean, streaming: boolean, output: AudioOutput | undefined) => new Device(handle, rate, simulated, streaming, output);
}
// Validate the actual argument even when a caller asserts a literal type.
function checkedChannels(value: int): u8 {
	if (value !== 1) throw new Error('Audio requires mono signed 16-bit little-endian PCM');
	return value;
}
function checkedRate(rate: int): u32 {
	if (rate !== 8000 && rate !== 16000 && rate !== 32000 && rate !== 44100 && rate !== 48000) throw new Error('Unsupported audio sample rate');
	return rate;
}

/** Open the build-selected board codec. One device owns its I2S controller. */
export async function open<V extends NativeNumeric = int>(options: AudioOptions<V> = {}): Promise<AudioDevice> {
	const rate = checkedRate(options.sampleRate ?? 16000);
	const mono = checkedChannels(options.channels ?? 1);
	const output = options.output;
	const previous = output ? output.getVolume() : 25;
	const requested = options.volume;
	const percent = requested === undefined ? previous : volume(int.tryFrom(requested));
	const create = construct ?? (construct = constructor());
	const handle = await native.audioOpen(rate, mono, percent);
	if (output) output.connectVolume((level: int) => native.audioVolume(handle, level), percent, previous);
	return create(handle, rate, native.isSimulated(), false, output);
}
/** Open the same codec with bounded native PCM playback and an independent volume control. */
export async function openStream<V extends NativeNumeric = int>(options: AudioOptions<V> = {}): Promise<AudioDevice> {
	const rate = checkedRate(options.sampleRate ?? 16000);
	const mono = checkedChannels(options.channels ?? 1);
	const output = options.output;
	const previous = output ? output.getVolume() : 25;
	const requested = options.volume;
	const percent = requested === undefined ? previous : volume(int.tryFrom(requested));
	const create = construct ?? (construct = constructor());
	const handle = await native.audioStreamOpen(rate, mono, percent);
	if (output) output.connectVolume((level: int) => native.audioVolume(handle, level), percent, previous);
	return create(handle, rate, native.isSimulated(), true, output);
}
