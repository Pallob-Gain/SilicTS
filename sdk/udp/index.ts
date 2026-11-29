// SilicTS bounded IPv4 datagrams. Project license not selected.
import * as native from '../net/native';
import type { NativeHandle, AddressInfo } from '../net/types';
export interface BindOptions { host?: string; port: number }
export interface Peer { address: string; port: number }
export interface Datagram { data: Buffer; address: string; port: number; truncated: boolean }
function port(value: number, minimum: number): void {
	if (!Number.isFinite(value) || value % 1 !== 0 || value < minimum || value > 65535) throw new Error('Invalid UDP port');
}
export class Socket {
	private closed = false;
	constructor(private handle: NativeHandle) {}
	async send(data: string | Buffer, peer: Peer, timeoutMs = 30000): Promise<void> {
		if (this.closed) throw new Error('UDP socket is closed');
		port(peer.port, 1);
		const bytes = typeof data === 'string' ? Buffer.from(data) : data;
		if (bytes.length > 4096) throw new Error('UDP datagram exceeds 4096 bytes');
		const count = await native.udpSend(this.handle, peer.address, peer.port, bytes, timeoutMs);
		if (count !== bytes.length) throw new Error('UDP datagram was not sent atomically');
	}
	async receive(maxBytes = 4096, timeoutMs = 30000): Promise<Datagram> {
		if (this.closed) throw new Error('UDP socket is closed');
		if (!Number.isFinite(maxBytes) || maxBytes % 1 !== 0 || maxBytes < 1 || maxBytes > 4096) throw new Error('UDP receive size must be 1..4096 bytes');
		const packet = Buffer.from(await native.udpReceive(this.handle, maxBytes, timeoutMs));
		if (packet.length < 8) throw new Error('Invalid native UDP packet');
		return { data: packet.subarray(8), address: packet[0] + '.' + packet[1] + '.' + packet[2] + '.' + packet[3],
			port: packet.readUInt16BE(4), truncated: packet[6] !== 0 };
	}
	async info(): Promise<AddressInfo> { return JSON.parse(await native.udpInfo(this.handle)); }
	async close(): Promise<void> { if (!this.closed) { this.closed = true; await native.udpClose(this.handle); } }
}
export async function bind(options: BindOptions): Promise<Socket> {
	port(options.port, 0);
	return new Socket(await native.udpBind(options.host ?? '0.0.0.0', options.port));
}
