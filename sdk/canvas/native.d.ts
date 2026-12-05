// SilicTS owner-thread Canvas native boundary. Project license not selected.
import type { NativeCanvasHandle } from './types';
export declare function acquire(widget: number): NativeCanvasHandle;
export declare function mounted(handle: NativeCanvasHandle): boolean;
export declare function command(handle: NativeCanvasHandle, opcode: number,
	a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number,
	color: number, flags: number): void;

export declare function strokeLines(handle: NativeCanvasHandle, segments: Buffer): void;
