// SilicTS filesystem capabilities and public data. Project license not selected.
declare const filesystemHandleBrand: unique symbol;
/** Trusted native capability; file descriptors cannot be supplied as numbers. */
export interface NativeFileHandle { readonly [filesystemHandleBrand]: true }
export type OpenFlags = 'r' | 'r+' | 'w' | 'w+' | 'a' | 'a+' | 'wx' | 'wx+' | 'ax' | 'ax+';
export interface MkdirOptions { recursive?: boolean }
export interface FileHandle {
	read(maximum?: number, position?: number): Promise<Buffer>;
	write(data: string | Buffer, position?: number): Promise<number>;
	sync(): Promise<void>;
	close(): Promise<void>;
}
export interface StatData { size: number; mtimeMs: number; isFile: boolean; isDirectory: boolean }
