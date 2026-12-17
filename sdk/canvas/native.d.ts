// SilicTS owner-thread Canvas native boundary. Project license not selected.
import type { NativeCanvasHandle } from './types';
export declare function acquire(widget: u32): NativeCanvasHandle;
export declare function mounted(handle: NativeCanvasHandle): boolean;
export declare function command(handle: NativeCanvasHandle, opcode: u8,
	a: f32, b: f32, c: f32, d: f32, e: f32, f: f32, g: f32, h: f32,
	color: u32, flags: u8): void;

export declare function strokeLines(handle: NativeCanvasHandle, segments: Buffer): void;
