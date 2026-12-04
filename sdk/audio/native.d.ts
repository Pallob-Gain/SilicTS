// SilicTS trusted native audio declarations. Project license not selected.
import type { NativeAudioHandle } from './types';
export declare function audioOpen(rate: number, channels: number, volume: number): Promise<NativeAudioHandle>;
export declare function audioRead(handle: NativeAudioHandle, bytes: number, timeoutMs: number): Promise<Buffer>;
export declare function audioWrite(handle: NativeAudioHandle, pcm: Buffer, timeoutMs: number): Promise<number>;
export declare function audioVolume(handle: NativeAudioHandle, percent: number): Promise<void>;
export declare function audioClose(handle: NativeAudioHandle): Promise<void>;
