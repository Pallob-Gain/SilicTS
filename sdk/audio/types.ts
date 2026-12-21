// SilicTS buffered PCM audio. Project license not selected.
export interface NativeAudioHandle { readonly __nativeAudio: unique symbol }
export interface AudioOptions<V extends NativeNumeric = int> {
	/** Hardware sample rate; no runtime resampling. Default 16000 Hz. */
	sampleRate?: 8000 | 16000 | 32000 | 44100 | 48000;
	/** The selected ES8311 implementation supports signed 16-bit little-endian mono PCM. */
	channels?: 1;
	/** Whole speaker volume percent, default 25. Zero mutes playback. */
	volume?: V;
}
export interface AudioDevice {
	readonly sampleRate: u32;
	readonly channels: u8;
	/** True only for the simulator silence/sink model; hardware I2S provides its own pacing. */
	readonly simulated: boolean;
	/** Capture an even number of bytes, 2..4096. May return a shorter aligned chunk. */
	read<B extends NativeNumeric = int, T extends NativeNumeric = int>(bytes?: B, timeoutMs?: T): Promise<Buffer>;
	/** Queue one even-sized PCM chunk, 2..4096 bytes. Returns bytes accepted by the native playback queue (openStream) or I2S (open). */
	write<T extends NativeNumeric = int>(pcm: Buffer, timeoutMs?: T): Promise<int>;
	/** Finish the final short block and wait for playback. Call at end of stream, never between packets. */
	drain<T extends NativeNumeric = int>(timeoutMs?: T): Promise<void>;
	/** In stream mode one volume operation may overlap a write. */
	setVolume<V extends NativeNumeric>(percent: V): Promise<void>;
	/**
	 * Raise the speaker by 0..24 whole decibels on top of the volume, until changed
	 * or closed; 0 at open. The codec applies it, so loud samples clip at full scale.
	 */
	setOutputGain<G extends NativeNumeric>(decibels: G): Promise<void>;
	/** Cancel pending I/O and release resources. Repeating a completed close is harmless. */
	close(): Promise<void>;
}
