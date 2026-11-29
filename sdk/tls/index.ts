// SilicTS verified TLS streams. Project license not selected.
import * as native from '../net/native';
import type { NativeHandle, AddressInfo } from '../net/types';
export interface ServerOptions { certificate: string; privateKey: string }
export interface ListenOptions extends ServerOptions { host?: string; port: number }
export interface ConnectOptions { host: string; port: number; ca: string; serverName?: string; timeoutMs?: number }
/** Set a trusted Unix time for certificate validation (2020..2100). Does not disable validation. */
export async function setTime(epochMilliseconds: number): Promise<void> {
	await native.tlsSetTime(epochMilliseconds);
}
export class Socket {
	private closed = false;
	constructor(private handle: NativeHandle) {}
	async read(maxBytes = 4096, timeoutMs = 30000): Promise<Buffer> {
		if (this.closed) throw new Error('TLS socket is closed');
		return Buffer.from(await native.tlsRead(this.handle, maxBytes, timeoutMs));
	}
	async write(data: string | Buffer, timeoutMs = 30000): Promise<void> {
		if (this.closed) throw new Error('TLS socket is closed');
		const bytes = typeof data === 'string' ? Buffer.from(data) : data;
		let offset = 0;
		while (offset < bytes.length) {
			const written = await native.tlsWrite(this.handle, bytes.subarray(offset, offset + 4096), timeoutMs);
			if (written <= 0) throw new Error('TLS write made no progress');
			offset += written;
		}
	}
	async info(): Promise<AddressInfo> { return JSON.parse(await native.tlsInfo(this.handle)); }
	async close(): Promise<void> { if (!this.closed) { this.closed = true; await native.tlsClose(this.handle); } }
}
export class Server {
	private closed = false;
	constructor(private handle: NativeHandle) {}
	async accept(timeoutMs = 30000): Promise<Socket> {
		if (this.closed) throw new Error('TLS server is closed');
		return new Socket(await native.tlsAccept(this.handle, timeoutMs));
	}
	async info(): Promise<AddressInfo> { return JSON.parse(await native.tlsInfo(this.handle)); }
	async close(): Promise<void> { if (!this.closed) { this.closed = true; await native.tlsClose(this.handle); } }
}
export async function listen(options: ListenOptions): Promise<Server> {
	return new Server(await native.tlsListen(options.host ?? '0.0.0.0', options.port,
		JSON.stringify({ certificate: options.certificate, privateKey: options.privateKey })));
}
export async function connect(options: ConnectOptions): Promise<Socket> {
	return new Socket(await native.tlsConnect(options.host, options.port,
		JSON.stringify({ ca: options.ca, serverName: options.serverName ?? options.host }), options.timeoutMs ?? 5000));
}
