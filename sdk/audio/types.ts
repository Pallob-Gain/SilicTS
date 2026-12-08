// SilicTS buffered PCM audio. Project license not selected.
export interface NativeAudioHandle { readonly __nativeAudio: unique symbol }
export interface AudioOptions {
	/** Hardware sample rate; no runtime resampling. Default 16000 Hz. */
	sampleRate?: 8000 | 16000 | 32000 | 44100 | 48000;
	/** The selected ES8311 implementation supports signed 16-bit little-endian mono PCM. */
	channels?: 1;
	/** Speaker volume in percent, default 25. Zero mutes playback. */
	volume?: number;
}
export interface AudioDevice {
	readonly sampleRate: number;
	readonly channels: number;
	/** True only for the simulator silence/sink model; hardware I2S provides its own pacing. */
	readonly simulated: boolean;
	/** Capture an even number of bytes, 2..4096. May return a shorter aligned chunk. */
	read(bytes?: number, timeoutMs?: number): Promise<Buffer>;
	/** Queue one even-sized PCM chunk, 2..4096 bytes. Returns bytes accepted by I2S. */
	write(pcm: Buffer, timeoutMs?: number): Promise<number>;
	/** Wait until earlier writes have played, using bounded native DMA draining. */
	drain(timeoutMs?: number): Promise<void>;
	setVolume(percent: number): Promise<void>;
	/**
	 * Raise the speaker by 0..24 whole decibels on top of the volume, until changed
	 * or closed; 0 at open. The codec applies it, so loud samples clip at full scale.
	 */
	setOutputGain(decibels: number): Promise<void>;
	/** Cancel pending I/O and release resources. Repeating a completed close is harmless. */
	close(): Promise<void>;
}
