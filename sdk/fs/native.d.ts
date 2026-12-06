// SilicTS trusted asynchronous filesystem declarations. Project license not selected.
import type { NativeFileHandle, StatData } from './types';
export declare function fsMount(name: string): Promise<void>;
export declare function fsUnmount(name: string): Promise<void>;
export declare function fsFormat(name: string): Promise<void>;
export declare function fsOpen(path: string, flags: string): Promise<NativeFileHandle>;
export declare function fsRead(handle: NativeFileHandle, maximum: number, position: number): Promise<Buffer>;
export declare function fsWrite(handle: NativeFileHandle, bytes: Buffer, position: number): Promise<number>;
export declare function fsSync(handle: NativeFileHandle): Promise<void>;
export declare function fsClose(handle: NativeFileHandle): Promise<void>;
export declare function fsStat(path: string): Promise<StatData>;
export declare function fsReaddir(path: string): Promise<string[]>;
export declare function fsMkdir(path: string): Promise<void>;
export declare function fsUnlink(path: string): Promise<void>;
export declare function fsRmdir(path: string): Promise<void>;
export declare function fsRename(previous: string, next: string): Promise<void>;
