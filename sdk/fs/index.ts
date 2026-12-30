// SilicTS Promise filesystem API. Project license not selected.
import * as native from './native';
import type { NativeFileHandle, OpenFlags, MkdirOptions, StatData, DirentData, FileHandle } from './types';
import { FsError, failure, driveName, pathName, filePosition, ownedBytes } from './validation';
export { FsError } from './validation';
export type { OpenFlags, MkdirOptions, FileHandle } from './types';

export async function mount(name: string): Promise<void> {
	driveName(name);
	try { await native.fsMount(name); } catch (error) { throw failure(error); }
}
export async function unmount(name: string): Promise<void> {
	driveName(name);
	try { await native.fsUnmount(name); } catch (error) { throw failure(error); }
}
/** Erase an unmounted flash volume or private simulator directory. Never formats physical SD/eMMC. */
export async function format(name: string): Promise<void> {
	driveName(name);
	try { await native.fsFormat(name); } catch (error) { throw failure(error); }
}

// The compiler omits the methods, and their native operations, of a class that
// no reachable code constructs. A build with --no-prune keeps all of them for
// any import of this module. A class made in open() would avoid that, but
// open() can run repeatedly, so the program would need the cycle collector.
class OpenFile implements FileHandle {
	private closed = false;
	private busy = false;
	constructor(private handle: NativeFileHandle) {}
	private begin(): void {
		if (this.closed) throw new FsError('EBADF', 'File handle is closed');
		if (this.busy) throw new FsError('EBUSY', 'Await the previous file operation');
		this.busy = true;
	}
	/** Read up to 4096 bytes. Omit position to advance the cursor. Read-only files can span up to 2147483647 bytes. */
	async read(maximum: int = 4096, position?: int): Promise<Buffer> {
		if (!Number.isFinite(maximum) || maximum < 1 || maximum > 4096) throw new FsError('EINVAL', 'File reads must request 1..4096 bytes');
		const offset = filePosition(position, 2147483647);
		this.begin();
		try { return Buffer.from(await native.fsRead(this.handle, maximum, offset)); }
		catch (error) { throw failure(error); }
		finally { this.busy = false; }
	}
	/** Write one owned chunk of at most 4096 bytes; returns the actual byte count. */
	async write(data: string | Buffer, position?: int): Promise<int> {
		const offset = filePosition(position), bytes = ownedBytes(data, 4096);
		this.begin();
		try { return await native.fsWrite(this.handle, bytes, offset); }
		catch (error) { throw failure(error); }
		finally { this.busy = false; }
	}
	async sync(): Promise<void> {
		this.begin();
		try { await native.fsSync(this.handle); } catch (error) { throw failure(error); }
		finally { this.busy = false; }
	}
	async close(): Promise<void> {
		if (this.closed) return;
		this.begin();
		try { await native.fsClose(this.handle); this.closed = true; }
		catch (error) { throw failure(error); }
		finally { this.busy = false; }
	}
}
export async function open(path: string, flags: OpenFlags = 'r'): Promise<FileHandle> {
	pathName(path);
	if (flags !== 'r' && flags !== 'r+' && flags !== 'w' && flags !== 'w+' && flags !== 'a' && flags !== 'a+'
		&& flags !== 'wx' && flags !== 'wx+' && flags !== 'ax' && flags !== 'ax+') throw new FsError('EINVAL', 'Unsupported file open flags');
	try { return new OpenFile(await native.fsOpen(path, flags)); }
	catch (error) { throw failure(error); }
}

export class Stats {
	readonly size: i64;
	readonly mtimeMs: i64;
	private file: boolean;
	private directory: boolean;
	constructor(data: StatData) {
		this.size = data.size; this.mtimeMs = data.mtimeMs;
		this.file = data.isFile; this.directory = data.isDirectory;
	}
	isFile(): boolean { return this.file; }
	isDirectory(): boolean { return this.directory; }
}
export async function stat(path: string): Promise<Stats> {
	pathName(path);
	try { return new Stats(await native.fsStat(path)); }
	catch (error) { throw failure(error); }
}
export class Dirent {
	readonly name: string;
	private file: boolean;
	private directory: boolean;
	constructor(data: DirentData) {
		this.name = data.name;
		this.file = data.isFile;
		this.directory = data.isDirectory;
	}
	isFile(): boolean { return this.file; }
	isDirectory(): boolean { return this.directory; }
}

export interface Dir extends AsyncIterable<Dirent> {
	/** Advance one entry in filesystem order. Returns null at end. */
	read(): Promise<Dirent | null>;
	/** Request 1..16 entries without reading ahead. An empty array marks the end. */
	readBatch(maximum: int): Promise<Dirent[]>;
	/** Manual reads require close in finally. A for-await loop closes automatically. */
	close(): Promise<void>;
}

class OpenDir implements Dir {
	private closed = false;
	private busy = false;
	constructor(private handle: NativeFileHandle) {}
	private begin(): void {
		if (this.closed) throw new FsError('EBADF', 'Directory handle is closed');
		if (this.busy) throw new FsError('EBUSY', 'Await the previous directory operation');
		this.busy = true;
	}
	async read(): Promise<Dirent | null> {
		this.begin();
		try {
			const entries = await native.fsDirRead(this.handle, 1);
			return entries.length === 0 ? null : new Dirent(entries[0]);
		} catch (error) { throw failure(error); }
		finally { this.busy = false; }
	}
	async readBatch(maximum: int): Promise<Dirent[]> {
		if (maximum < 1 || maximum > 16) throw new FsError('EINVAL', 'Directory reads must request 1..16 entries');
		this.begin();
		try {
			const entries = await native.fsDirRead(this.handle, maximum);
			const result: Dirent[] = [];
			for (const entry of entries) result.push(new Dirent(entry));
			return result;
		} catch (error) { throw failure(error); }
		finally { this.busy = false; }
	}
	async close(): Promise<void> {
		if (this.closed) return;
		this.begin();
		try { await native.fsClosedir(this.handle); this.closed = true; }
		catch (error) { throw failure(error); }
		finally { this.busy = false; }
	}
	[Symbol.asyncIterator](): AsyncIterator<Dirent> { return this; }
	async next(): Promise<IteratorResult<Dirent>> {
		if (!this.closed) {
			try {
				const entry = await this.read();
				if (entry !== null) return { done: false, value: entry };
			} catch (error) {
				// A rejected next() has no implicit IteratorClose.
				try { await this.close(); } catch (_) {}
				throw error;
			}
			await this.close();
		}
		return { done: true, value: undefined };
	}
	async return(): Promise<IteratorResult<Dirent>> {
		await this.close();
		return { done: true, value: undefined };
	}
}

/** Open a live directory cursor. No listing is collected or sorted. */
export async function opendir(path: string): Promise<Dir> {
	pathName(path);
	try { return new OpenDir(await native.fsOpendir(path)); }
	catch (error) { throw failure(error); }
}

/** Return at most 64 names; oversized directories reject rather than truncate. */
export async function readdir(path: string): Promise<string[]> {
	pathName(path);
	try { return await native.fsReaddir(path); }
	catch (error) { throw failure(error); }
}
async function mkdirOne(path: string, recursive: boolean): Promise<void> {
	try { await native.fsMkdir(path); }
	catch (error) {
		const reason = failure(error);
		if (!recursive || reason.code !== 'EEXIST') throw reason;
		if (!(await stat(path)).isDirectory()) throw new FsError('ENOTDIR', 'A parent path is not a directory');
	}
}
export async function mkdir(path: string, options: MkdirOptions = {}): Promise<void> {
	pathName(path);
	const recursive = options.recursive ?? false;
	if (typeof recursive !== 'boolean') throw new FsError('EINVAL', 'mkdir recursive must be Boolean');
	if (!recursive) { await mkdirOne(path, false); return; }
	const parts = path.split('/');
	let current = '/' + parts[1];
	if (!(await stat(current)).isDirectory()) throw new FsError('ENOTDIR', 'Drive root is not a directory');
	for (let index = 2; index < parts.length; index++) { current += '/' + parts[index]; await mkdirOne(current, true); }
}
export async function unlink(path: string): Promise<void> {
	pathName(path);
	try { await native.fsUnlink(path); } catch (error) { throw failure(error); }
}
/** Remove an empty directory. Recursive removal is intentionally not exposed. */
export async function rmdir(path: string): Promise<void> {
	pathName(path);
	try { await native.fsRmdir(path); } catch (error) { throw failure(error); }
}
export async function rename(previous: string, next: string): Promise<void> {
	pathName(previous); pathName(next);
	if (previous.split('/')[1] !== next.split('/')[1]) throw new FsError('EXDEV', 'Rename requires the same volume');
	try { await native.fsRename(previous, next); } catch (error) { throw failure(error); }
}

async function readBytes(path: string): Promise<Buffer> {
	const file = await open(path);
	let failed = false;
	try {
		const output = Buffer.alloc(65536);
		let length = 0;
		while (true) {
			const bytes = await file.read(Math.min(4096, 65536 - length + 1));
			if (bytes.length === 0) return length === output.length ? output : Buffer.from(output.subarray(0, length));
			if (length + bytes.length > 65536) throw new FsError('EFBIG', 'readFile is limited to 64 KiB; use FileHandle.read');
			bytes.copy(output, length); length += bytes.length;
		}
	} catch (error) { failed = true; throw error; }
	finally { await closeAfter(file, failed); }
}
async function closeAfter(file: FileHandle, failed: boolean): Promise<void> {
	try { await file.close(); }
	catch (error) { if (!failed) throw error; }
}
export function readFile(path: string): Promise<Buffer>;
export function readFile(path: string, encoding: 'utf8' | 'utf-8'): Promise<string>;
export async function readFile(path: string, encoding?: 'utf8' | 'utf-8'): Promise<Buffer | string> {
	if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'utf-8') throw new FsError('EINVAL', 'readFile supports UTF-8 or Buffer results');
	const bytes = await readBytes(path);
	return encoding === undefined ? bytes : bytes.toString();
}
async function writeBytes(path: string, bytes: Buffer, flags: OpenFlags): Promise<void> {
	const file = await open(path, flags);
	let failed = false;
	try {
		let offset = 0;
		while (offset < bytes.length) {
			const count = await file.write(bytes.subarray(offset, offset + 4096));
			if (count <= 0) throw new FsError('EIO', 'File write made no progress');
			offset += count;
		}
		await file.sync();
	} catch (error) { failed = true; throw error; }
	finally { await closeAfter(file, failed); }
}
export async function writeFile(path: string, data: string | Buffer): Promise<void> {
	pathName(path);
	await writeBytes(path, ownedBytes(data, 65536), 'w');
}
export async function appendFile(path: string, data: string | Buffer): Promise<void> {
	pathName(path);
	await writeBytes(path, ownedBytes(data, 65536), 'a');
}
