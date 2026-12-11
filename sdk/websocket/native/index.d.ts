// SilicTS generated native library declarations for uVM. Project license not yet selected.
import type { SerialBuffer } from "@silicts/hardware";
export declare function clientFrame(first: u8, payload: SerialBuffer | ArrayBuffer | ArrayBufferView): SerialBuffer;
export declare function frameHeader(bytes: SerialBuffer | ArrayBuffer | ArrayBufferView, count: u32): f64;
export declare function clientHandshake(spec: SerialBuffer | ArrayBuffer | ArrayBufferView, protocolCount: u32, headerCount: u32): string;
export declare function clientHandshakeReply(reply: SerialBuffer | ArrayBuffer | ArrayBufferView, accept: string, protocols: string): string;
