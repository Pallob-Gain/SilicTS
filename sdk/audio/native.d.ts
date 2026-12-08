// SilicTS trusted native audio declarations. Project license not selected.
import type { NativeAudioHandle } from './types';
import type { DecoderInfo } from './encoded';
export declare function audioOpen(rate: number, channels: number, volume: number): Promise<NativeAudioHandle>;
export declare function audioRead(handle: NativeAudioHandle, bytes: number, timeoutMs: number): Promise<Buffer>;
export declare function audioWrite(handle: NativeAudioHandle, pcm: Buffer, timeoutMs: number): Promise<number>;
export declare function audioVolume(handle: NativeAudioHandle, percent: number): Promise<void>;
export declare function audioGain(handle: NativeAudioHandle, decibels: number): Promise<void>;
export declare function audioDrain(handle: NativeAudioHandle, timeoutMs: number): Promise<void>;
export declare function isSimulated(): boolean;
export declare function audioClose(handle: NativeAudioHandle): Promise<void>;
export declare function mp3Open(volume: number): Promise<NativeAudioHandle>;
export declare function aacOpen(volume: number): Promise<NativeAudioHandle>;
export declare function encodedWrite(handle: NativeAudioHandle, bytes: Buffer, timeoutMs: number): Promise<number>;
export declare function encodedFinish(handle: NativeAudioHandle, timeoutMs: number): Promise<void>;
export declare function encodedInfo(handle: NativeAudioHandle): Promise<DecoderInfo>;
export declare function encodedPause(handle: NativeAudioHandle, paused: boolean): Promise<void>;
