// SilicTS bounded WebSocket server messages. Project license not selected.
import * as native from '../net/native';
import type { NativeHandle } from '../net/types';
import { timer } from '../system/index';
import { HttpError } from '../http/encoding';
import type { Request, Response } from '../http/index';

export interface UpgradeOptions {
	/** Selected subprotocol; it must appear in the client's offer. */
	protocol?: string;
	/** Exact browser Origin allowlist. When supplied, a missing Origin is rejected. */
	origins?: readonly string[];
	/** Maximum complete message size, 1..16384 bytes; default 4096. */
	maxMessageBytes?: number;
}
export type Message = { type: 'text'; data: string } | { type: 'binary'; data: Buffer };
interface Frame { final: boolean; opcode: number; payload: Buffer }
interface Fragments { bytes: Buffer; size: number; kind: number }
function timeout(value: number): void {
	if (!Number.isFinite(value) || value % 1 !== 0 || value < 0 || value > 60000) throw new Error('WebSocket timeout must be 0..60000 milliseconds');
}
function validClose(code: number): boolean {
	return Number.isFinite(code) && code % 1 === 0 &&
		((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999));
}
function utf8(bytes: Buffer): string {
	const text = bytes.toString();
	if (!Buffer.from(text).equals(bytes)) throw new Error('Invalid WebSocket UTF-8');
	return text;
}
function validHeader(header: Buffer): boolean {
	const opcode = header[0] & 15;
	return (header[0] & 112) === 0 && (header[1] & 128) !== 0 &&
		(opcode === 0 || opcode === 1 || opcode === 2 || opcode === 8 || opcode === 9 || opcode === 10);
}
function unmask(payload: Buffer, mask: Buffer): void {
	for (let index = 0; index < payload.length; index++) payload[index] = payload[index] ^ mask[index % 4];
}
function validateUpgrade(request: Request, options: UpgradeOptions): number {
	if (request.method !== 'GET') throw new HttpError(400, 'WebSocket upgrade requires GET');
	const maximum = options.maxMessageBytes ?? 4096;
	if (!Number.isFinite(maximum) || maximum % 1 !== 0 || maximum < 1 || maximum > 16384) throw new Error('WebSocket message bound must be 1..16384 bytes');
	if (options.origins !== undefined) {
		if (options.origins.length > 16) throw new Error('WebSocket origin allowlist exceeds 16 entries');
		const origin = request.headers.origin ?? '';
		if (origin === '' || !options.origins.includes(origin)) throw new HttpError(403, 'WebSocket Origin is not allowed');
	}
	return maximum;
}
/** Upgrade a GET request before writing a response. The caller owns the returned connection. */
export async function upgrade(request: Request, response: Response, options: UpgradeOptions = {}): Promise<WebSocket> {
	const maximum = validateUpgrade(request, options);
	const protocol = options.protocol ?? '';
	const handle = await response.upgradeTransport(async handle => {
		try { return await native.wsUpgrade(handle, protocol); }
		catch (_) { throw new HttpError(400, 'Invalid WebSocket upgrade'); }
	}, async handle => { await native.wsClose(handle); });
	return new WebSocket(handle, protocol, maximum);
}

/** Server-side RFC 6455 connection. Await one receive and one send at a time. */
export class WebSocket {
	private terminated = false;
	private closing = false;
	private receiving = false;
	private sending = false;
	private pendingWrites = 0;
	private writeTail: Promise<void> = Promise.resolve();
	private input = Buffer.alloc(0);
	private inputAt = 0;
	private peerCode = 1006;
	private peerReason = '';
	constructor(private handle: NativeHandle, readonly protocol = '', readonly maxMessageBytes = 4096) {
		if (!Number.isFinite(this.maxMessageBytes) || this.maxMessageBytes % 1 !== 0 || this.maxMessageBytes < 1 || this.maxMessageBytes > 16384)
			throw new Error('WebSocket message bound must be 1..16384 bytes');
	}
	get closed(): boolean { return this.terminated; }
	/** 1006 indicates transport loss; 1005 indicates a peer close without a code. */
	get closeCode(): number { return this.peerCode; }
	get closeReason(): string { return this.peerReason; }
	private remaining(deadline: number): number {
		if (deadline === 0) return 0;
		const remaining = Math.ceil((deadline - timer.getMicroseconds()) / 1000);
		if (remaining <= 0) throw new Error('WebSocket receive timed out');
		return Math.min(60000, remaining);
	}
	private async exact(count: number, deadline: number): Promise<Buffer | null> {
		const result = Buffer.alloc(count);
		let offset = 0;
		while (offset < count) {
			if (this.inputAt === this.input.length) {
				this.input = Buffer.from(await native.wsRead(this.handle, 4096, this.remaining(deadline)));
				this.inputAt = 0;
				if (this.input.length === 0) {
					if (offset === 0) return null;
					throw new Error('Truncated WebSocket frame');
				}
			}
			const size = Math.min(count - offset, this.input.length - this.inputAt);
			this.input.copy(result, offset, this.inputAt, this.inputAt + size);
			this.inputAt += size; offset += size;
		}
		return result;
	}
	private async frame(opcode: number, payload: Buffer, final: boolean, timeoutMs: number): Promise<void> {
		if (this.pendingWrites >= 8) throw new Error('WebSocket write queue is full');
		const deadline = timeoutMs === 0 ? 0 : timer.getMicroseconds() + timeoutMs * 1000;
		// Closing the native transport wakes an earlier blocked writer too.
		const alarm = timeoutMs === 0 ? 0 : setTimeout(() => { this.terminate(); }, timeoutMs);
		const previous = this.writeTail;
		let release: () => void = () => {};
		this.writeTail = new Promise<void>(resolve => { release = resolve; });
		this.pendingWrites++;
		try {
			await previous;
			if (this.terminated || (this.closing && opcode !== 8)) throw new Error('WebSocket is closing');
			const size = payload.length;
			const header = size < 126 ? 2 : 4;
			const bytes = Buffer.alloc(header + size);
			bytes[0] = (final ? 128 : 0) | opcode;
			bytes[1] = size < 126 ? size : 126;
			if (header === 4) bytes.writeUInt16BE(size, 2);
			payload.copy(bytes, header);
			let offset = 0;
			while (offset < bytes.length) {
				const written = await native.wsWrite(this.handle, bytes.subarray(offset, Math.min(bytes.length, offset + 4096)), this.remaining(deadline));
				if (written <= 0) throw new Error('WebSocket write made no progress');
				offset += written;
			}
		} finally { if (alarm !== 0) clearTimeout(alarm); this.pendingWrites--; release(); }
	}
	/** Send one bounded message within timeoutMs, including queued writes and fragments. Keep a Buffer unchanged until completion. */
	async send(data: string | Buffer, timeoutMs = 30000): Promise<void> {
		timeout(timeoutMs);
		if (this.terminated || this.closing) throw new Error('WebSocket is closed');
		if (this.sending) throw new Error('Await the previous WebSocket send');
		const bytes = typeof data === 'string' ? Buffer.from(data) : data;
		if (bytes.length > this.maxMessageBytes) throw new Error('WebSocket message exceeds its configured bound');
		this.sending = true;
		const deadline = timeoutMs === 0 ? 0 : timer.getMicroseconds() + timeoutMs * 1000;
		try {
			let offset = 0;
			while (true) {
				const end = Math.min(bytes.length, offset + 4092);
				await this.frame(offset === 0 ? (typeof data === 'string' ? 1 : 2) : 0, bytes.subarray(offset, end), end === bytes.length, this.remaining(deadline));
				offset = end;
				if (offset >= bytes.length) break;
			}
		} catch (error) { await this.terminate(); throw error; }
		finally { this.sending = false; }
	}
	async ping(data = Buffer.alloc(0), timeoutMs = 30000): Promise<void> {
		timeout(timeoutMs);
		if (data.length > 125) throw new Error('WebSocket ping exceeds 125 bytes');
		try { await this.frame(9, data, true, timeoutMs); }
		catch (error) { await this.terminate(); throw error; }
	}
	private async fail(message: string, code = 1002): Promise<Error> {
		try {
			if (!this.closing && !this.terminated) {
				this.closing = true;
				const payload = Buffer.alloc(2); payload.writeUInt16BE(code, 0);
				await this.frame(8, payload, true, 1000);
			}
		} catch (_) {} finally { await this.terminate(); }
		return new Error(message);
	}
	private async length(code: number, deadline: number): Promise<number> {
		if (code < 126) return code;
		const extended = await this.exact(code === 126 ? 2 : 8, deadline);
		if (extended === null) throw new Error('Truncated WebSocket length');
		if (code === 127) {
			if ((extended[0] & 128) !== 0 || (extended.readUInt32BE(0) === 0 && extended.readUInt32BE(4) < 65536))
				throw await this.fail('Invalid or noncanonical WebSocket length');
			throw await this.fail('WebSocket message exceeds its configured bound', 1009);
		}
		const length = extended.readUInt16BE(0);
		if (length < 126) throw await this.fail('Noncanonical WebSocket length');
		return length;
	}
	private async incoming(deadline: number, available: number): Promise<Frame | null> {
		const header = await this.exact(2, deadline);
		if (header === null) return null;
		const final = (header[0] & 128) !== 0, opcode = header[0] & 15;
		if (!validHeader(header))
			throw await this.fail('Invalid WebSocket frame flags/opcode or missing client mask');
		const code = header[1] & 127;
		if (opcode >= 8 && (!final || code > 125)) throw await this.fail('Invalid WebSocket control frame');
		const length = await this.length(code, deadline);
		if (opcode < 8 && length > available) throw await this.fail('WebSocket message exceeds its configured bound', 1009);
		const mask = await this.exact(4, deadline);
		const payload = await this.exact(length, deadline);
		if (mask === null || payload === null) throw new Error('Truncated WebSocket payload');
		unmask(payload, mask);
		return { final, opcode, payload };
	}
	private async control(frame: Frame, deadline: number): Promise<void> {
		const payload = frame.payload, length = payload.length;
		if (frame.opcode === 9) { await this.frame(10, payload, true, this.remaining(deadline)); return; }
		if (frame.opcode === 10) return;
		if (length === 1) throw await this.fail('Invalid WebSocket close payload');
		const code = length === 0 ? 1005 : payload.readUInt16BE(0);
		if (length !== 0 && !validClose(code)) throw await this.fail('Invalid WebSocket close code');
		let reason = '';
		try { if (length > 2) reason = utf8(payload.subarray(2)); }
		catch (_) { throw await this.fail('Invalid WebSocket close reason', 1007); }
		this.peerCode = code; this.peerReason = reason;
		if (!this.closing) { this.closing = true; await this.frame(8, payload, true, this.remaining(deadline)); }
		await this.terminate();
	}
	private async assemble(frame: Frame, state: Fragments): Promise<Message | null> {
		if ((frame.opcode === 0 && state.kind === 0) || (frame.opcode !== 0 && state.kind !== 0)) throw await this.fail('Invalid WebSocket fragmentation');
		if (frame.opcode !== 0) state.kind = frame.opcode;
		frame.payload.copy(state.bytes, state.size); state.size += frame.payload.length;
		if (!frame.final) return null;
		if (this.closing) { state.size = 0; state.kind = 0; return null; }
		const data = Buffer.from(state.bytes.subarray(0, state.size));
		if (state.kind === 2) return { type: 'binary', data };
		try { return { type: 'text', data: utf8(data) }; }
		catch (_) { throw await this.fail('Invalid WebSocket text UTF-8', 1007); }
	}
	private async message(deadline: number): Promise<Message | null> {
		const state: Fragments = { bytes: Buffer.alloc(this.maxMessageBytes), size: 0, kind: 0 };
		let frames = 0;
		while (!this.terminated) {
			if (++frames > 256) throw await this.fail('WebSocket message uses too many frames', 1008);
			const frame = await this.incoming(deadline, this.maxMessageBytes - state.size);
			if (frame === null) { await this.terminate(); return null; }
			if (frame.opcode >= 8) { await this.control(frame, deadline); continue; }
			const result = await this.assemble(frame, state);
			if (result !== null) return result;
		}
		return null;
	}
	/** Control frames are handled internally; returns null after close/EOF. */
	async receive(timeoutMs = 30000): Promise<Message | null> {
		timeout(timeoutMs);
		if (this.terminated) return null;
		if (this.receiving) throw new Error('Await the previous WebSocket receive');
		this.receiving = true;
		const deadline = timeoutMs === 0 ? 0 : timer.getMicroseconds() + timeoutMs * 1000;
		try { return await this.message(deadline); }
		catch (error) { await this.terminate(); throw error; }
		finally { this.receiving = false; }
	}
	/** Send a close frame and wait up to timeoutMs for the peer, then release transport. */
	async close(code = 1000, reason = '', timeoutMs = 1000): Promise<void> {
		timeout(timeoutMs);
		if (!validClose(code)) throw new Error('Invalid WebSocket close code');
		const text = Buffer.from(reason);
		if (text.length > 123) throw new Error('WebSocket close reason exceeds 123 bytes');
		if (this.terminated || this.closing) return;
		this.closing = true;
		const boundedTimeout = timeoutMs === 0 ? 1000 : timeoutMs;
		const alarm = setTimeout(() => { this.terminate(); }, boundedTimeout);
		try {
			const deadline = timer.getMicroseconds() + boundedTimeout * 1000;
			const payload = Buffer.alloc(text.length + 2);
			payload.writeUInt16BE(code, 0); text.copy(payload, 2);
			await this.frame(8, payload, true, this.remaining(deadline));
			if (!this.receiving) {
				try { await this.receive(this.remaining(deadline)); } catch (_) {}
			} else {
				while (!this.terminated && timer.getMicroseconds() < deadline)
					await new Promise<void>(resolve => setTimeout(resolve, 5));
			}
		} finally { clearTimeout(alarm); await this.terminate(); }
	}
	/** Immediately close the transport; reset/disposal also performs this cleanup. */
	async terminate(): Promise<void> {
		if (this.terminated) return;
		this.terminated = true; this.input = Buffer.alloc(0); this.inputAt = 0;
		try { await native.wsClose(this.handle); } catch (_) {}
	}
}
