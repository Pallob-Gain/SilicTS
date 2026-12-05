// SilicTS trusted video bindings. Project license not selected.
import type { NativeVideoHandle, NativeJpegFramerHandle } from './types';
export declare function acquire(widget: number): NativeVideoHandle;
export declare function mounted(handle: NativeVideoHandle): boolean;
export declare function present(handle: NativeVideoHandle, jpeg: Buffer): Promise<void>;

/** Internal bounded native marker scan; payload copies use Buffer.copy. */
export declare function findMarker(bytes: Buffer, start: number): number;
export declare function openFramer(): NativeJpegFramerHandle;
/** Pass an empty buffer to drain remaining frames before another chunk. */
export declare function nextFrame(handle: NativeJpegFramerHandle, chunk: Buffer): Buffer;
export declare function framerError(handle: NativeJpegFramerHandle): string;
export declare function finishFramer(handle: NativeJpegFramerHandle): string;
export declare function closeFramer(handle: NativeJpegFramerHandle): void;
