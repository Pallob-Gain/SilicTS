// SilicTS bounded outbound HTTP/1.x framing. Project license not selected.
import { timer } from '../system/index';
import { remainingMilliseconds } from '../system/deadline';
import { decimal as parseDecimal, headerName } from './encoding';

export interface Headers { [name: string]: string | undefined }
export interface RequestOptions {
	host: string;
	port?: number;
	path?: string;
	method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
	headers?: Headers;
	body?: string | Buffer;
	/** Total connection, request and response deadline, 1..60000 ms. */
	timeoutMs?: number;
}
export interface Transport {
	read(maxBytes?: number, timeoutMs?: number): Promise<Buffer>;
	write(data: string | Buffer, timeoutMs?: number): Promise<void>;
	close(): Promise<void>;
}
export interface PreparedRequest {
	host: string; port: number; method: string; head: string; body: Buffer; deadline: number;
}

export function remaining(deadline: number): number {
	const value = remainingMilliseconds(deadline);
	if (value <= 0) throw new Error('HTTP request deadline exceeded');
	return Math.min(value, 60000);
}
function fieldValue(value: string | undefined): void {
	if (typeof value !== 'string' || value.length > 2048) throw new Error('Invalid HTTP header value');
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if ((code < 32 && code !== 9) || code === 127 || code > 255) throw new Error('Invalid HTTP header value');
	}
}
function managed(name: string): boolean {
	return name === 'host' || name === 'content-length' || name === 'transfer-encoding'
		|| name === 'connection' || name === 'trailer' || name === 'upgrade' || name === 'expect';
}
/** Validate and own request bytes before any transport is opened. */
function validateHost(host: string): void {
	if (typeof host !== 'string' || host.length < 1 || host.length > 253) throw new Error('Invalid HTTP host');
	for (let index = 0; index < host.length; index++) {
		const code = host.charCodeAt(index);
		if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 46)) throw new Error('HTTP host must be an ASCII hostname or IPv4 address');
	}
}
function validatePath(path: string): void {
	if (typeof path !== 'string' || !path.startsWith('/') || path.length > 2048) throw new Error('HTTP path must be a bounded origin-form path');
	for (let index = 0; index < path.length; index++) {
		const code = path.charCodeAt(index);
		if (code <= 32 || code >= 127 || code === 35 || code === 92) throw new Error('HTTP path requires ASCII with percent-encoded data and no fragment');
	}
}
function requestBody(input: string | Buffer | undefined): Buffer {
	if (input !== undefined && typeof input !== 'string' && !Buffer.isBuffer(input)) throw new Error('HTTP request body must be a string or Buffer');
	if (input !== undefined && (typeof input === 'string' ? Buffer.byteLength(input) : input.length) > 16384) throw new Error('HTTP request body exceeds 16 KiB');
	return input === undefined ? Buffer.alloc(0) : typeof input === 'string' ? Buffer.from(input) : Buffer.from(input);
}
function requestHeaders(headers: Headers): string {
	let head = '';
	const names: Headers = Object.create(null);
	const keys = Object.keys(headers);
	if (keys.length > 32) throw new Error('Too many HTTP request headers');
	for (const key of keys) {
		const name = headerName(key), value = headers[key];
		if (managed(name)) throw new Error('HTTP framing and connection headers are managed by the client');
		if (names[name] !== undefined) throw new Error('Duplicate HTTP request header');
		fieldValue(value); names[name] = value;
		head += name + ': ' + value + '\r\n';
		if (head.length > 4096) throw new Error('HTTP request headers exceed 4 KiB');
	}
	if (names['accept-encoding'] === undefined) head += 'accept-encoding: identity\r\n';
	return head;
}
function validateRequest(method: string, port: number, timeout: number): void {
	if (!Number.isFinite(port) || port % 1 !== 0 || port < 1 || port > 65535) throw new Error('Invalid HTTP port');
	if (!Number.isFinite(timeout) || timeout % 1 !== 0 || timeout < 1 || timeout > 60000) throw new Error('HTTP timeout must be 1..60000 ms');
	if (method !== 'GET' && method !== 'HEAD' && method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE' && method !== 'OPTIONS') throw new Error('Unsupported HTTP method');
}
function requestHead(host: string, port: number, defaultPort: number, method: string, path: string,
	headers: Headers, bodyLength: number, hasBody: boolean): string {
	let head = method + ' ' + path + ' HTTP/1.1\r\nHost: ' + host + (port === defaultPort ? '' : ':' + port) + '\r\nConnection: close\r\n';
	head += requestHeaders(headers);
	if (hasBody) head += 'Content-Length: ' + bodyLength + '\r\n';
	head += '\r\n';
	if (head.length > 4096) throw new Error('HTTP request headers exceed 4 KiB');
	return head;
}
export function prepare(options: RequestOptions, defaultPort: number): PreparedRequest {
	// Accessors may have effects: snapshot each option once, then validate and
	// serialize only those values so the checked and transmitted bytes agree.
	const host = options.host, port = options.port ?? defaultPort, path = options.path ?? '/', method = options.method ?? 'GET';
	const timeout = options.timeoutMs ?? 30000, bodyInput = options.body, headers: Headers = options.headers ?? Object.create(null);
	validateHost(host); validatePath(path); validateRequest(method, port, timeout);
	const body = requestBody(bodyInput);
	if (method === 'HEAD' && body.length !== 0) throw new Error('HEAD requests cannot have a body');
	const head = requestHead(host, port, defaultPort, method, path, headers, body.length, bodyInput !== undefined);
	return { host, port, method, head, body, deadline: timer.getMicroseconds() + timeout * 1000 };
}

class Reader {
	private bytes = Buffer.alloc(0);
	private offset = 0;
	constructor(private socket: Transport, private deadline: number) {}
	setDeadline(deadline: number): void { this.deadline = deadline; }
	private async fill(): Promise<boolean> {
		remaining(this.deadline);
		if (this.offset < this.bytes.length) return true;
		this.bytes = await this.socket.read(4096, remaining(this.deadline));
		remaining(this.deadline);
		this.offset = 0;
		return this.bytes.length !== 0;
	}
	async line(limit: number): Promise<string> {
		let line = '';
		while (true) {
			if (!await this.fill()) throw new Error('Truncated HTTP line');
			const text = this.bytes.toString('latin1', this.offset), end = text.indexOf('\n');
			if (end >= 0) {
				line += text.slice(0, end); this.offset += end + 1;
				if (!line.endsWith('\r')) throw new Error('HTTP lines require CRLF');
				if (line.length + 1 > limit) throw new Error('HTTP line or headers exceed their limit');
				return line.slice(0, -1);
			}
			line += text; this.offset = this.bytes.length;
			if (line.length >= limit) throw new Error('HTTP line or headers exceed their limit');
		}
	}
	async take(maxBytes: number): Promise<Buffer> {
		if (!await this.fill()) return Buffer.alloc(0);
		const end = Math.min(this.bytes.length, this.offset + maxBytes), result = this.bytes.subarray(this.offset, end);
		this.offset = end;
		return result;
	}
}

function parseHeader(line: string, headers: Headers, trailer: boolean): void {
	const colon = line.indexOf(':');
	if (colon <= 0) throw new Error('Invalid HTTP response header');
	const name = headerName(line.slice(0, colon)), raw = line.slice(colon + 1);
	fieldValue(raw);
	let start = 0, end = raw.length;
	while (start < end && (raw[start] === ' ' || raw[start] === '\t')) start++;
	while (end > start && (raw[end - 1] === ' ' || raw[end - 1] === '\t')) end--;
	const value = raw.slice(start, end);
	if (headers[name] !== undefined) throw new Error('Duplicate HTTP response header');
	if (trailer && (managed(name) || name === 'content-encoding' || name === 'content-type' || name === 'authorization')) throw new Error('Forbidden HTTP trailer');
	headers[name] = value;
}
function decimal(value: string): number {
	if (value.length > 10) throw new Error('Invalid HTTP Content-Length');
	const length = parseDecimal(value);
	if (length === -1) throw new Error('Invalid HTTP Content-Length');
	if (length === -2) throw new Error('HTTP body length exceeds 2 GiB');
	return length;
}
function tokenCode(code: number): boolean {
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || "!#$%&'*+-.^_`|~".includes(String.fromCharCode(code));
}
function whitespace(line: string, index: number): number {
	while (line[index] === ' ' || line[index] === '\t') index++;
	return index;
}
function extensionToken(line: string, index: number): number {
	const start = index;
	while (index < line.length && tokenCode(line.charCodeAt(index))) index++;
	if (index === start) throw new Error('Invalid HTTP chunk extension token');
	return index;
}
function extensionQuote(line: string, index: number): number {
	while (index < line.length) {
		let code = line.charCodeAt(index++);
		if (code === 34) return index;
		if (code === 92) { if (index >= line.length) break; code = line.charCodeAt(index++); }
		if ((code < 32 && code !== 9) || code === 127) throw new Error('Invalid HTTP quoted chunk extension');
	}
	throw new Error('Unterminated HTTP chunk extension');
}
function extensions(line: string, index: number): void {
	while (index < line.length) {
		index = whitespace(line, index);
		if (line[index++] !== ';') throw new Error('Invalid HTTP chunk extension');
		index = extensionToken(line, whitespace(line, index));
		index = whitespace(line, index);
		if (line[index] === '=') {
			index = whitespace(line, index + 1);
			index = line[index] === '"' ? extensionQuote(line, index + 1) : extensionToken(line, index);
		}
	}
}
function chunkLength(line: string): number {
	let length = 0, index = 0;
	for (; index < line.length; index++) {
		const code = line.charCodeAt(index);
		const digit = code >= 48 && code <= 57 ? code - 48 : code >= 65 && code <= 70 ? code - 55 : code >= 97 && code <= 102 ? code - 87 : -1;
		if (digit < 0) break;
		// INT32_MAX is 0x7fffffff. Reserve the final nibble before shifting.
		if (index >= 8 || length > 0x07ffffff) throw new Error('HTTP chunk length exceeds its limit');
		length = length * 16 + digit;
	}
	if (index === 0) throw new Error('Invalid HTTP chunk length');
	// Extensions do not change framing. Validate bounded token/quoted-string
	// syntax, then ignore their meanings as required for HTTP/1.1 recipients.
	extensions(line, index);
	return length;
}

export class ClientStreamResponse {
	private done = false;
	private closed = false;
	protected busy = false;
	private chunkLeft = 0;
	private chunkEnd = false;
	private total = 0;
	constructor(readonly status: number, readonly statusText: string, readonly headers: Headers,
		private socket: Transport, private reader: Reader, private deadline: number,
		private mode: string, private left: number) {}
	/** Each read returns at most 4096 bytes; an empty result is normal body EOF. */
	async read(maxBytes = 4096): Promise<Buffer> {
		if (!Number.isFinite(maxBytes) || maxBytes % 1 !== 0 || maxBytes < 1 || maxBytes > 4096) throw new Error('HTTP read size must be 1..4096');
		if (this.busy) throw new Error('Await the previous HTTP response read');
		this.busy = true;
		try { return await this.readBody(maxBytes); }
		catch (error) { try { await this.close(); } catch (_) {} throw error; }
		finally { this.busy = false; }
	}
	/** Live media: a fresh deadline for this body read only (including chunk framing).
	 * Ordinary read/text retain the original total request deadline. */
	async readStream(maxBytes = 4096, timeoutMs = 10000): Promise<Buffer> {
		if (!Number.isFinite(maxBytes) || maxBytes % 1 !== 0 || maxBytes < 1 || maxBytes > 4096) throw new Error('HTTP read size must be 1..4096');
		if (!Number.isFinite(timeoutMs) || timeoutMs % 1 !== 0 || timeoutMs < 1 || timeoutMs > 60000) throw new Error('HTTP streaming timeout must be 1..60000 ms');
		if (this.busy) throw new Error('Await the previous HTTP response read');
		this.busy = true;
		const original = this.deadline;
		this.deadline = timer.getMicroseconds() + timeoutMs * 1000;
		this.reader.setDeadline(this.deadline);
		try { return await this.readBody(maxBytes); }
		catch (error) { try { await this.close(); } catch (_) {} throw error; }
		finally { this.deadline = original; this.reader.setDeadline(original); this.busy = false; }
	}
	private async finish(): Promise<Buffer> {
		this.done = true; await this.close(); return Buffer.alloc(0);
	}
	private async trailers(): Promise<void> {
		let bytes = 0, count = 0;
		const headers: Headers = Object.create(null);
		while (true) {
			const line = await this.reader.line(4096 - bytes); bytes += line.length + 2;
			if (line === '') return;
			if (++count > 32) throw new Error('Too many HTTP trailers');
			parseHeader(line, headers, true);
		}
	}
	private async nextChunk(): Promise<boolean> {
		if (this.chunkLeft === 0) {
			if (this.chunkEnd && await this.reader.line(2) !== '') throw new Error('Invalid HTTP chunk terminator');
			this.chunkEnd = false;
			this.chunkLeft = chunkLength(await this.reader.line(512));
			if (this.chunkLeft === 0) { await this.trailers(); return false; }
			if (this.status === 205) throw new Error('HTTP 205 response cannot contain content');
		}
		return true;
	}
	private consume(length: number): void {
		if (length > 2147483647 - this.total) throw new Error('HTTP response body exceeds 2 GiB');
		this.total += length;
		if (this.mode === 'length') this.left -= length;
		if (this.mode === 'chunked') { this.chunkLeft -= length; if (this.chunkLeft === 0) this.chunkEnd = true; }
	}
	protected async readBody(maxBytes: number): Promise<Buffer> {
		if (this.done) return Buffer.alloc(0);
		if (this.closed) throw new Error('HTTP response is closed');
		remaining(this.deadline);
		const mode = this.mode;
		if (mode === 'none' || (mode === 'length' && this.left === 0)) return await this.finish();
		if (mode === 'chunked' && !await this.nextChunk()) return await this.finish();
		const count = mode === 'length' ? Math.min(maxBytes, this.left) : mode === 'chunked' ? Math.min(maxBytes, this.chunkLeft) : maxBytes;
		const bytes = await this.reader.take(count);
		if (this.closed) throw new Error('HTTP response is closed');
		if (bytes.length === 0) {
			if (mode !== 'eof') throw new Error('Truncated HTTP response body');
			return await this.finish();
		}
		if (this.status === 205) throw new Error('HTTP 205 response cannot contain content');
		this.consume(bytes.length);
		remaining(this.deadline);
		return bytes;
	}
	async close(): Promise<void> {
		if (!this.closed) { this.closed = true; await this.socket.close(); }
	}
}

interface ResponseHead { status: number; statusText: string; old: boolean; headers: Headers }
async function readHead(reader: Reader): Promise<ResponseHead> {
	const statusLine = await reader.line(4096);
	if ((!statusLine.startsWith('HTTP/1.1 ') && !statusLine.startsWith('HTTP/1.0 ')) || statusLine.length < 12 || (statusLine.length > 12 && statusLine[12] !== ' ')) throw new Error('Invalid HTTP status line');
	const status = decimal(statusLine.slice(9, 12));
	if (status < 100 || status > 599) throw new Error('Invalid HTTP response status');
	const statusText = statusLine.length > 12 ? statusLine.slice(13) : ''; fieldValue(statusText);
	let bytes = statusLine.length + 2, count = 0;
	const headers: Headers = Object.create(null);
	while (true) {
		const line = await reader.line(4096 - bytes); bytes += line.length + 2;
		if (line === '') break;
		if (++count > 32) throw new Error('Too many HTTP response headers');
		parseHeader(line, headers, false);
	}
	return { status, statusText, old: statusLine.startsWith('HTTP/1.0 '), headers };
}
function framing(head: ResponseHead, method: string): { mode: string; length: number } {
	const status = head.status, headers = head.headers;
	const contentLength = headers['content-length'], transfer = headers['transfer-encoding'];
	if (contentLength !== undefined && transfer !== undefined) throw new Error('Ambiguous HTTP response framing');
	const length = contentLength === undefined ? 0 : decimal(contentLength);
	if (transfer !== undefined && transfer.toLowerCase() !== 'chunked') throw new Error('Unsupported HTTP transfer encoding');
	if (transfer !== undefined && head.old) throw new Error('HTTP/1.0 cannot use Transfer-Encoding');
	if (status === 101) throw new Error('HTTP protocol upgrades are not supported by the client');
	if (status < 200) {
		if (contentLength !== undefined || transfer !== undefined) throw new Error('Invalid informational response framing');
		return { mode: 'interim', length: 0 };
	}
	if (status === 204 && (transfer !== undefined || contentLength !== undefined)) throw new Error('Invalid bodyless HTTP response framing');
	if (status === 205 && length !== 0) throw new Error('Invalid HTTP 205 response framing');
	const mode = method === 'HEAD' || status === 204 || status === 304 ? 'none' : transfer !== undefined ? 'chunked' : contentLength !== undefined ? 'length' : 'eof';
	return { mode, length };
}
interface OpenResponse { socket: Transport; head: ResponseHead; body: {mode: string; length: number}; reader: Reader }
async function response(socket: Transport, request: PreparedRequest): Promise<OpenResponse> {
	const reader = new Reader(socket, request.deadline);
	for (let interim = 0; interim <= 4; interim++) {
		const head = await readHead(reader), body = framing(head, request.method);
		remaining(request.deadline);
		if (body.mode === 'interim') continue;
		return { socket, head, body, reader };
	}
	throw new Error('Too many informational HTTP responses');
}

/** Shared HTTP framing; transport adapters keep plaintext and TLS dependencies separate. */
export async function openResponse(request: PreparedRequest, connect: (host: string, port: number, timeoutMs: number) => Promise<Transport>): Promise<OpenResponse> {
	let socket: Transport | null = null;
	try {
		socket = await connect(request.host, request.port, remaining(request.deadline));
		await socket.write(Buffer.from(request.head, 'latin1'), remaining(request.deadline));
		for (let offset = 0; offset < request.body.length; offset += 4096) await socket.write(request.body.subarray(offset, offset + 4096), remaining(request.deadline));
		return await response(socket, request);
	} catch (error) { if (socket !== null) { try { await socket.close(); } catch (_) {} } throw error; }
}

export async function executeStream(request: PreparedRequest, connect: (host: string, port: number, timeoutMs: number) => Promise<Transport>): Promise<ClientStreamResponse> {
	const opened = await openResponse(request, connect);
	return new ClientStreamResponse(opened.head.status, opened.head.statusText, opened.head.headers, opened.socket, opened.reader, request.deadline, opened.body.mode, opened.body.length);
}
