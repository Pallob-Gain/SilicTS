// SilicTS trusted video bindings. Project license not selected.
import type { NativeVideoHandle, NativeJpegFramerHandle } from './types';
export declare function acquire(widget: u32): NativeVideoHandle;
export declare function mounted(handle: NativeVideoHandle): boolean;
export declare function present(handle: NativeVideoHandle, jpeg: Buffer): Promise<void>;

/** Internal end-of-stream marker is an empty buffer. */
export declare function presentH264(handle: NativeVideoHandle, annexB: Buffer): Promise<void>;
/** Decode a reference-dependent access unit without publishing a picture. */
export declare function advanceH264(handle: NativeVideoHandle, annexB: Buffer): Promise<void>;

/** Internal bounded native marker scan; payload copies use Buffer.copy. */
export declare function findMarker(bytes: Buffer, start: int): int;
export declare function openFramer(): NativeJpegFramerHandle;
/** Pass an empty buffer to drain remaining frames before another chunk. */
export declare function nextFrame(handle: NativeJpegFramerHandle, chunk: Buffer): Buffer;
export declare function framerError(handle: NativeJpegFramerHandle): string;
export declare function finishFramer(handle: NativeJpegFramerHandle): string;
export declare function closeFramer(handle: NativeJpegFramerHandle): void;
