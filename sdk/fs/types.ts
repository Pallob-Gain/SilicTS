// SilicTS filesystem capabilities and public data. Project license not selected.
declare const filesystemHandleBrand: unique symbol;
/** Trusted native capability; file descriptors cannot be supplied as numbers. */
export interface NativeFileHandle { readonly [filesystemHandleBrand]: true }
export type OpenFlags = 'r' | 'r+' | 'w' | 'w+' | 'a' | 'a+' | 'wx' | 'wx+' | 'ax' | 'ax+';
export interface MkdirOptions { recursive?: boolean }
export interface FileHandle {
	read(maximum?: int, position?: int): Promise<Buffer>;
	write(data: string | Buffer, position?: int): Promise<int>;
	sync(): Promise<void>;
	close(): Promise<void>;
}
export interface StatData { size: i64; mtimeMs: i64; isFile: boolean; isDirectory: boolean }
export interface DirentData { name: string; isFile: boolean; isDirectory: boolean }
