// SilicTS HTTP request/response API. Project license not selected.
import * as native from '../net/native';
import type { NativeHandle, AddressInfo, HttpRequestInfo } from '../net/types';
import { decode } from '../json/index';
import type { DecodeOptions, JsonValue } from '../json/index';
import { render } from '../ssr/index';
import type { Component } from '../ssr/index';
import { timer } from '../system/index';
import { info as resourceInfo, read as readResource } from '../resources/index';
import { fields, headerName, HttpError } from './encoding';
import type { Fields } from './encoding';
export { HttpError } from './encoding';
export interface ListenOptions { host?: string; port: number }
type Metadata = HttpRequestInfo;
export class Request {
	readonly method: string;
	readonly url: string;
	readonly path: string;
	readonly headers: Fields;
	readonly query: Fields;
	params: Fields = Object.create(null);
	private consumed = false;
	constructor(private handle: NativeHandle<'http-request'>, info: Metadata) {
		this.method = info.method;
		this.url = info.path;
		const query = info.path.indexOf('?');
		this.path = query < 0 ? info.path : info.path.slice(0, query);
		this.query = fields(query < 0 ? '' : info.path.slice(query + 1));
		this.headers = info.headers;
	}
	async bytes(): Promise<Buffer> {
		if (this.consumed) throw new HttpError(400, 'Request body already consumed');
		this.consumed = true;
		const length = Number(this.headers['content-length'] ?? '0');
		if (!Number.isFinite(length) || length % 1 !== 0 || length < 0 || length > 16384) throw new HttpError(413, 'Invalid bounded request body length');
		const bytes = Buffer.alloc(length);
		let size = 0;
		while (true) {
			const chunk = Buffer.from(await native.httpBody(this.handle, 4096, 30000));
			if (chunk.length === 0) {
				if (size !== length) throw new HttpError(400, 'Incomplete request body');
				return bytes;
			}
			if (size + chunk.length > length) throw new HttpError(413, 'Request body exceeds Content-Length');
			chunk.copy(bytes, size);
			size += chunk.length;
		}
	}
	async text(): Promise<string> {
		const bytes = await this.bytes();
		const text = bytes.toString();
		if (!Buffer.from(text).equals(bytes)) throw new HttpError(400, 'Request body is not UTF-8');
		return text;
	}
	/** Decode the bounded request body with a schema selected at the call site. */
	async json<T = JsonValue>(options?: DecodeOptions): Promise<NoInfer<T>> {
		const result = decode<T>(await this.bytes(), options);
		if (!result.ok) throw new HttpError(400, 'JSON ' + result.code + ' at ' + result.path + ' (byte ' + result.offset + ')');
		return result.value;
	}
	async form(): Promise<Fields> {
		const type = this.headers['content-type'] ?? '';
		if (type.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') throw new HttpError(415, 'Expected a URL-encoded form');
		return fields(await this.text());
	}
}
export class Response {
	/** Batch small SSR tokens before entering the bounded HTTP writer. */
	readonly coalesce = true;
	private code = 200;
	private headers: Fields = Object.create(null);
	private started = false;
	private ended = false;
	private buffer: Buffer | null = null;
	private buffered = 0;
	private writing = false;
	private flushedAt = timer.getMicroseconds();
	constructor(private handle: NativeHandle<'http-request'>, private method: string) {}
	get headersSent(): boolean { return this.started; }
	get finished(): boolean { return this.ended; }
	/** Native protocol adapters transfer ownership before any HTTP response bytes. */
	async upgradeTransport(upgrader: (request: NativeHandle<'http-request'>) => Promise<NativeHandle>, release: (handle: NativeHandle) => Promise<void>): Promise<NativeHandle> {
		if (this.started || this.ended || this.writing) throw new Error('Protocol upgrade requires an untouched HTTP response');
		this.writing = true;
		try {
			const handle = await upgrader(this.handle);
			if (this.ended) {
				try { await release(handle); } catch (_) {}
				throw new Error('HTTP response was closed during protocol upgrade');
			}
			this.started = true; this.ended = true; this.buffer = null; this.buffered = 0;
			return handle;
		} finally { this.writing = false; }
	}
	status(code: number): this {
		if (this.started) throw new Error('HTTP headers have already been sent');
		if (!Number.isFinite(code) || code % 1 !== 0 || code < 200 || code > 599) throw new Error('HTTP status must be 200..599');
		this.code = code;
		return this;
	}
	setHeader(name: string, value: string): this {
		if (this.started) throw new Error('HTTP headers have already been sent');
		const key = headerName(name);
		if (key === 'content-length' || key === 'transfer-encoding' || key === 'connection') throw new Error('HTTP framing headers are managed by the server');
		if (value.length > 2048) throw new Error('HTTP header value is too long');
		for (let index = 0; index < value.length; index++) {
			const code = value.charCodeAt(index);
			if (code < 32 || code === 127) throw new Error('Invalid HTTP header value');
		}
		this.headers[key] = value;
		return this;
	}
	private async start(): Promise<void> {
		if (this.ended) throw new Error('HTTP response is finished');
		if (!this.started) {
			// setHeader already rejected control characters, so each value fits one line.
			let lines = '';
			const names = Object.keys(this.headers);
			for (let index = 0; index < names.length; index++) lines += names[index] + ': ' + this.headers[names[index]] + '\r\n';
			if (Buffer.byteLength(lines) > 4096) throw new Error('Response headers exceed 4 KiB');
			await native.httpRespondStart(this.handle, this.code, lines);
			this.started = true;
		}
	}
	/** SSR fast path: accept a complete string only when no transport work is due. */
	tryWrite(chunk: string): boolean {
		if (!this.started || this.ended || this.writing) return false;
		if (this.method === 'HEAD' || this.code === 204 || this.code === 205 || this.code === 304) return true;
		const length = Buffer.byteLength(chunk, 'utf8');
		if (this.buffered + length >= 4096 || timer.getMicroseconds() - this.flushedAt >= 50000) return false;
		const buffer = this.buffer ?? (this.buffer = Buffer.alloc(4096));
		buffer.write(chunk, this.buffered, length, 'utf8');
		this.buffered += length;
		return true;
	}
	async write(chunk: string | Buffer): Promise<void> {
		if (this.ended) throw new Error('HTTP response is finished');
		if (this.writing) throw new Error('Await the previous HTTP write or flush before writing again');
		this.writing = true;
		try {
			if (!this.started) await this.start();
			if (this.ended) throw new Error('HTTP response is finished');
			if (this.method === 'HEAD' || this.code === 204 || this.code === 205 || this.code === 304) return;
			const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
			let offset = 0;
			while (offset < bytes.length) {
				const buffer = this.buffer ?? (this.buffer = Buffer.alloc(4096));
				const count = Math.min(4096 - this.buffered, bytes.length - offset);
				bytes.copy(buffer, this.buffered, offset, offset + count);
				this.buffered += count; offset += count;
				// Bound latency as well as memory while a slow producer renders.
				if (this.buffered === 4096 || timer.getMicroseconds() - this.flushedAt >= 50000) await this.flushBuffer();
			}
		} finally { this.writing = false; }
	}
	private async flushBuffer(): Promise<void> {
		const buffer = this.buffer;
		if (buffer === null || this.buffered === 0) return;
		const length = this.buffered;
		let offset = 0;
		while (offset < length) {
			const written = await native.httpWrite(this.handle, buffer.subarray(offset, length), 30000);
			if (this.ended) throw new Error('HTTP response is finished');
			if (written <= 0) throw new Error('HTTP write made no progress');
			offset += written;
		}
		this.buffered = 0;
		this.flushedAt = timer.getMicroseconds();
	}
	/** Send headers and the current bounded body chunk immediately. */
	async flush(): Promise<void> {
		if (this.ended) throw new Error('HTTP response is finished');
		if (this.writing) throw new Error('Await the previous HTTP write or flush before flushing again');
		this.writing = true;
		try {
			if (!this.started) await this.start();
			if (this.ended) throw new Error('HTTP response is finished');
			await this.flushBuffer();
		}
		finally { this.writing = false; }
	}
	async end(): Promise<void> {
		if (this.ended) return;
		if (this.writing) throw new Error('Await the previous HTTP write or flush before ending');
		this.writing = true;
		try {
			if (!this.started) await this.start();
			if (this.ended) throw new Error('HTTP response is finished');
			await this.flushBuffer();
			await native.httpFinish(this.handle);
			this.ended = true; this.buffer = null; this.buffered = 0;
		} finally { this.writing = false; }
	}
	async close(): Promise<void> {
		this.buffer = null; this.buffered = 0;
		if (!this.ended) { this.ended = true; await native.httpClose(this.handle); }
	}
	async text(value: string): Promise<void> {
		this.setHeader('content-type', 'text/plain; charset=utf-8');
		await this.write(value); await this.end();
	}
	async json(value: JsonValue): Promise<void> {
		this.setHeader('content-type', 'application/json; charset=utf-8');
		const text = JSON.stringify(value);
		if (text === undefined) throw new Error('HTTP JSON response requires a serializable value');
		await this.write(text); await this.end();
	}
	async redirect(location: string, code = 303): Promise<void> {
		if (!location.startsWith('/') || location.startsWith('//')) throw new Error('Redirect requires a local absolute path');
		this.status(code).setHeader('location', location);
		await this.end();
	}
	async render<P>(component: Component<P>, props: P): Promise<void> {
		this.setHeader('content-type', 'text/html; charset=utf-8');
		await render(component, props, this);
		await this.end();
	}
	async file(route: string): Promise<void> {
		const resource = resourceInfo(route);
		if (resource === null) { await this.status(404).text('Not Found'); return; }
		this.setHeader('content-type', resource.mime).setHeader('x-content-type-options', 'nosniff');
		if (this.method !== 'HEAD') {
			let offset = 0;
			while (offset < resource.byteLength) {
				const chunk = readResource(resource.id, offset, Math.min(4096, resource.byteLength - offset));
				if (chunk.length === 0) throw new Error('Resource read made no progress');
				await this.write(chunk);
				offset += chunk.length;
			}
		}
		await this.end();
	}
}
export type Handler = (request: Request, response: Response) => Promise<void>;
export class Server {
	private closed = false;
	private serving = false;
	private active = 0;
	constructor(private handle: NativeHandle<'http-server'>) {}
	async info(): Promise<AddressInfo> { return await native.httpInfo(this.handle); }
	async close(): Promise<void> {
		if (!this.closed) { this.closed = true; await native.httpClose(this.handle); }
	}
	private async dispatch(handle: NativeHandle<'http-request'>, handler: Handler): Promise<void> {
		let response: Response | null = null;
		try {
			const info: Metadata = await native.httpInfo(handle);
			response = new Response(handle, info.method);
			const request = new Request(handle, info);
			await handler(request, response);
			await response.end();
		} catch (error) {
			try {
				if (response !== null && !response.headersSent) {
					const status = error instanceof HttpError ? error.status : 500;
					await response.status(status).text(status === 500 ? 'Internal Server Error' : error instanceof HttpError ? error.message : 'Request failed');
				} else await native.httpClose(handle);
			} catch (_) { try { await native.httpClose(handle); } catch (_) {} }
		} finally { this.active--; }
	}
	async serve(handler: Handler): Promise<void> {
		if (this.serving) throw new Error('HTTP server is already serving');
		this.serving = true;
		try {
			while (!this.closed) {
				if (this.active >= 8) { await new Promise<void>(resolve => setTimeout(resolve, 5)); continue; }
				try {
					const request = await native.httpNext(this.handle, 0);
					this.active++;
					this.dispatch(request, handler);
				} catch (error) { if (!this.closed) throw error; }
			}
		} finally { this.serving = false; }
	}
}
export async function listen(options: ListenOptions): Promise<Server> {
	if (!Number.isFinite(options.port) || options.port % 1 !== 0 || options.port < 0 || options.port > 65535) throw new Error('Invalid HTTP port');
	return new Server(await native.httpListen(options.host ?? '0.0.0.0', options.port));
}
