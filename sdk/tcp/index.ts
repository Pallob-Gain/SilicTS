// SilicTS bounded TCP byte streams. Project license not selected.
import * as native from '../net/native';
import { timer } from '../system/index';
import { remainingMilliseconds } from '../system/deadline';
import type { NativeHandle, AddressInfo } from '../net/types';
export interface ListenOptions { host?: string; port: int }
export interface ConnectOptions { host: string; port: int; timeoutMs?: int }
function endpoint(host: string, port: int, listening: boolean): void {
	if (typeof host !== 'string' || host.length < 1 || host.length > 253 || host.includes('\0')) throw new Error('Invalid TCP host');
	if (!Number.isFinite(port) || port < (listening ? 0 : 1) || port > 65535) throw new Error('Invalid TCP port');
}
export class Socket {
	private closed = false;
	constructor(private handle: NativeHandle) {}
	async read(maxBytes: int = 4096, timeoutMs: int = 30000): Promise<Buffer> {
		if (this.closed) throw new Error('Socket is closed');
		if (!Number.isFinite(maxBytes) || maxBytes < 1 || maxBytes > 4096) throw new Error('TCP read size must be 1..4096 bytes');
		return Buffer.from(await native.tcpRead(this.handle, maxBytes, timeoutMs));
	}
	async write<T extends NativeNumeric = int>(data: string | Buffer, wait?: T): Promise<void> {
		if (this.closed) throw new Error('Socket is closed');
		// Validate the original numeric width. Narrowing a fraction to zero
		// here would turn a bounded write into an unlimited one.
		const timeoutMs = wait === undefined ? 30000 : int.tryFrom(wait);
		if (timeoutMs === undefined || timeoutMs < 0 || timeoutMs > 60000) throw new Error('TCP write timeout must be 0..60000 ms');
		const deadline = timeoutMs === 0 ? 0 : timer.getMicroseconds() + timeoutMs * 1000;
		const bytes = typeof data === 'string' ? Buffer.from(data) : data;
		let offset = 0;
		while (offset < bytes.length) {
			const remaining = deadline === 0 ? 0 : remainingMilliseconds(deadline);
			if (deadline !== 0 && remaining <= 0) throw new Error('TCP write deadline exceeded');
			const written = await native.tcpWrite(this.handle, bytes.subarray(offset, offset + 4096), remaining);
			if (written <= 0) throw new Error('Socket write made no progress');
			if (deadline !== 0 && timer.getMicroseconds() >= deadline) throw new Error('TCP write deadline exceeded');
			offset += written;
		}
	}
	async info(): Promise<AddressInfo> { return await native.tcpInfo(this.handle); }
	async close(): Promise<void> {
		if (!this.closed) { this.closed = true; await native.tcpClose(this.handle); }
	}
}
export class Server {
	private closed = false;
	constructor(private handle: NativeHandle) {}
	async accept(timeoutMs: int = 0): Promise<Socket> {
		if (this.closed) throw new Error('TCP server is closed');
		return new Socket(await native.tcpAccept(this.handle, timeoutMs));
	}
	async info(): Promise<AddressInfo> { return await native.tcpInfo(this.handle); }
	async close(): Promise<void> {
		if (!this.closed) { this.closed = true; await native.tcpClose(this.handle); }
	}
}
export async function listen(options: ListenOptions): Promise<Server> {
	const host = options.host ?? '0.0.0.0';
	endpoint(host, options.port, true);
	return new Server(await native.tcpListen(host, options.port));
}
export async function connect(options: ConnectOptions): Promise<Socket> {
	endpoint(options.host, options.port, false);
	return new Socket(await native.tcpConnect(options.host, options.port, options.timeoutMs ?? 5000));
}
