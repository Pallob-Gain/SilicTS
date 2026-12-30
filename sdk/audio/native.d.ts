// SilicTS trusted native audio declarations. Project license not selected.
import type { NativeAudioHandle, AudioOutput, AudioInput, AudioOutputOptions, AudioInputOptions } from './types';
import type { DecoderInfo } from './encoded';
/** Declare the output wiring at module scope. This does not open the speaker. */
export declare function createAudioOutput(options?: AudioOutputOptions): AudioOutput;
/** Declare the input wiring at module scope. This does not start capture. */
export declare function createAudioInput(options?: AudioInputOptions): AudioInput;
export declare function audioOpen(rate: u32, channels: u8, volume: int): Promise<NativeAudioHandle>;
export declare function audioStreamOpen(rate: u32, channels: u8, volume: int): Promise<NativeAudioHandle>;
export declare function audioRead(handle: NativeAudioHandle, bytes: int, timeoutMs: int): Promise<Buffer>;
export declare function audioWrite(handle: NativeAudioHandle, pcm: Buffer, timeoutMs: int): Promise<int>;
export declare function audioVolume(handle: NativeAudioHandle, percent: int): Promise<void>;
export declare function audioGain(handle: NativeAudioHandle, decibels: int): Promise<void>;
export declare function audioDrain(handle: NativeAudioHandle, timeoutMs: int): Promise<void>;
export declare function isSimulated(): boolean;
export declare function audioClose(handle: NativeAudioHandle): Promise<void>;
export declare function mp3Open(volume: int): Promise<NativeAudioHandle>;
export declare function aacOpen(volume: int): Promise<NativeAudioHandle>;
export declare function encodedWrite(handle: NativeAudioHandle, bytes: Buffer, timeoutMs: int): Promise<int>;
export declare function encodedFinish(handle: NativeAudioHandle, timeoutMs: int): Promise<void>;
export declare function encodedInfo(handle: NativeAudioHandle): Promise<DecoderInfo>;
export declare function encodedPause(handle: NativeAudioHandle, paused: boolean): Promise<void>;
