// SilicTS bounded WebSocket client (RFC 6455) over a verified TLS stream or
// any byte stream. Project license not selected.
// The SDK native library in ./native (C++, bound like any FFI library) builds
// the opening handshake, checks the server's reply and builds every masked
// frame, so work that touches each byte costs the board no TypeScript
// operations. Connection state is one plain record and the operations are
// module functions: on the board a class costs several times the native code
// of the same logic.
import { connect as connectTls } from '../tls/index';
import { timer } from '../system/index';
import { remainingMilliseconds } from '../system/deadline';
import { timeout, validClose, utf8, closePayload } from './common';
import type { Message } from './common';
import { clientFrame, clientHandshake, clientHandshakeReply, frameHeader } from './native/index';
export type { Message } from './common';

/** A connected byte stream, such as a `@silicts/tls` or `@silicts/tcp` socket. */
export interface Stream {
	read(maxBytes?: int, timeoutMs?: int): Promise<Buffer>;
	write<T extends NativeNumeric = int>(data: string | Buffer, wait?: T): Promise<void>;
	close(): Promise<void>;
}
export interface Headers { [name: string]: string | undefined }
export interface ClientOptions {
	/** Request path with its query, starting with '/'; default '/'. */
	path?: string;
	/** Subprotocols offered in order (at most 16); the server may select one. */
	protocols?: readonly string[];
	/** Extra request headers (at most 32), such as Authorization. Upgrade headers are managed. */
	headers?: Headers;
	/** Largest message received, 1..1048576 bytes; default 65536. Larger ones fail with 1009. */
	maxMessageBytes?: int;
	/** Handshake deadline, 1..60000 milliseconds; default 10000. */
	timeoutMs?: int;
}
export interface ConnectOptions extends ClientOptions {
	host: string;
	/** Default 443. */
	port?: int;
	/** Omit for the platform's public roots. A PEM string replaces them for this connection. */
	ca?: string | undefined;
	/** Name the certificate must carry, also sent as Host; default `host`. */
	serverName?: string;
}
/** A message's bytes, borrowed from the connection until its next receive. */
export interface RawMessage { text: boolean; data: Buffer }

/**
 * Client side of an RFC 6455 connection. Sends queue in order (up to eight at
 * a time); await one receive at a time. Control frames are answered inside
 * receive, so keep a receive pending to answer pings and see a close.
 */
export interface ClientWebSocket {
	/** The subprotocol the server selected, or ''. */
	readonly protocol: string;
	readonly closed: boolean;
	/** 1006 indicates transport loss; 1005 indicates a peer close without a code. */
	readonly closeCode: u16;
	readonly closeReason: string;
	/**
	 * Send one message within timeoutMs, after the writes queued before it: a
	 * string as text, a Buffer as binary, at most 1 MiB. Keep a Buffer unchanged
	 * until the promise settles.
	 */
	send(data: string | Buffer, timeoutMs?: int): Promise<void>;
	/** Send UTF-8 bytes already in a Buffer as one text message, like `send`. The bytes are not checked. */
	sendText(bytes: Buffer, timeoutMs?: int): Promise<void>;
	ping(data?: Buffer, timeoutMs?: int): Promise<void>;
	/** Resolves once every write queued so far has gone out or failed. */
	flush(): Promise<void>;
	/** Next message as an owned string or Buffer; null after close/EOF. A timeout throws and leaves the connection open. */
	receive(timeoutMs?: int): Promise<Message | null>;
	/**
	 * Next message without copying: `data` is borrowed from the connection and
	 * valid until the next receive. Text bytes are not checked as UTF-8. Returns
	 * null after close/EOF. A timeout throws and leaves the connection open.
	 */
	receiveBytes(timeoutMs?: int): Promise<RawMessage | null>;
	/** Send a close frame and wait up to timeoutMs for the peer's, then release the stream. */
	close(code?: int, reason?: string, timeoutMs?: int): Promise<void>;
	/** Immediately close the stream; reset/disposal also performs this cleanup. */
	terminate(): Promise<void>;
}

/** Largest handshake reply head accepted. */
const REPLY_BYTES = 8192;
const CONTINUATION = 0, TEXT = 1, BINARY = 2, CLOSE = 8, PING = 9, PONG = 10;
/** Payload bytes per outgoing frame, so a frame fits the 64 KiB native result bound. */
const FRAME_PAYLOAD = 65522;
/** Messages for frameHeader's negative results; -5 closes with 1009, the rest with 1002. */
const FRAME_ERRORS = ['', 'The server used a WebSocket extension that was not offered', 'The server masked a WebSocket frame',
	'Noncanonical WebSocket length', 'Invalid or noncanonical WebSocket length', 'WebSocket message exceeds its configured bound',
	'Invalid WebSocket control frame', 'Invalid WebSocket opcode', 'Invalid WebSocket header length'];

/**
 * The connection's state, which is also the object handed to the caller: its
 * methods are closures over it, and the public fields above stay writable here.
 */
interface Connection extends ClientWebSocket {
	protocol: string;
	closed: boolean;
	closeCode: u16;
	closeReason: string;
	stream: Stream;
	maxMessageBytes: int;
	/** No new message may be queued: close() or a failure started closing. */
	closing: boolean;
	/** The close frame went out; frames queued behind it are dropped. */
	closeSent: boolean;
	receiving: boolean;
	pendingWrites: int;
	writeTail: Promise<void>;
	/** The last read chunk and the next byte of it to parse. */
	input: Buffer;
	inputAt: int;
	/** The header of the next frame, gathered across reads (at most 10 bytes). */
	head: Buffer;
	headLength: int;
	/** The frame being read: payload bytes still expected, opcode and FIN bit. Data payloads are dropped while closing. */
	inFrame: boolean;
	left: i64;
	opcode: u8;
	final: boolean;
	/** The message being assembled: its bytes, length and opcode (0 when none). */
	message: Buffer;
	length: int;
	kind: u8;
	control: Buffer;
	controlLength: int;
	/** Why `parse` stopped with -1, and the close code to send. */
	failure: string;
	failureCode: u16;
}

function bounded(value: int, minimum: int, maximum: int, message: string): int {
	if (!Number.isFinite(value) || value < minimum || value > maximum) throw new Error(message);
	return value;
}
function remaining(deadline: i64): int {
	const value = remainingMilliseconds(deadline);
	if (value <= 0) throw new Error('WebSocket handshake timed out');
	return Math.min(value, 60000);
}

/** Open a verified TLS connection and upgrade it (wss). The caller owns the returned connection. */
export async function connect(options: ConnectOptions): Promise<ClientWebSocket> {
	const host = options.host, port: int = options.port ?? 443, ca = options.ca, serverName = options.serverName ?? host;
	bounded(port, 1, 65535, 'Invalid WebSocket port');
	const handshakeMs = bounded(options.timeoutMs ?? 10000, 1, 60000, 'WebSocket handshake timeout must be 1..60000 milliseconds');
	const socket = await connectTls({ host, port, ca, serverName, timeoutMs: Math.min(handshakeMs, 5000) });
	return await open(socket, port === 443 ? serverName : serverName + ':' + port, options);
}

/**
 * Upgrade an open stream to a WebSocket; `host` is the Host header value. On
 * failure the stream is closed. Use `connect` for TLS; a plain `@silicts/tcp`
 * stream (ws) carries frames that anything on the path can read.
 */
export async function open(stream: Stream, host: string, options: ClientOptions = {}): Promise<ClientWebSocket> {
	try {
		const protocols = options.protocols ?? [];
		const headers: Headers = options.headers ?? Object.create(null);
		const maximum = bounded(options.maxMessageBytes ?? 65536, 1, 1048576, 'WebSocket message bound must be 1..1048576 bytes');
		const deadline = timer.getMicroseconds() + bounded(options.timeoutMs ?? 10000, 1, 60000, 'WebSocket handshake timeout must be 1..60000 milliseconds') * 1000;
		// Everything is validated natively before any byte is sent.
		const names = Object.keys(headers);
		let spec = host + '\n' + (options.path ?? '/');
		// Indexed loops: for-of costs the board an iterator and its close handling.
		for (let index = 0; index < protocols.length; index++) spec += '\n' + protocols[index];
		for (let index = 0; index < names.length; index++) {
			const name = names[index], value = headers[name];
			if (typeof value !== 'string') throw new Error('WebSocket header values must be strings');
			spec += '\n' + name + '\n' + value;
		}
		const request = clientHandshake(Buffer.from(spec), u32(protocols.length), u32(names.length));
		if (!request.startsWith('+')) throw new Error(request.substring(1));
		const accept = request.substring(1, 29), offered = protocols.join(',');
		await stream.write(request.substring(29), remaining(deadline));
		const reply = Buffer.alloc(REPLY_BYTES);
		let length = 0, result = '';
		while (result === '') {
			if (length >= REPLY_BYTES) throw new Error('WebSocket handshake reply is too long');
			const room = REPLY_BYTES - length;
			const chunk = await stream.read(room < 4096 ? room : 4096, remaining(deadline));
			if (chunk.length === 0) throw new Error('The server closed the connection during the WebSocket handshake');
			length += chunk.copy(reply, length);
			result = clientHandshakeReply(reply.subarray(0, length), accept, offered);
		}
		if (!result.startsWith('+')) throw new Error(result.substring(1));
		const cut = result.indexOf('\n'), end = parseInt(result.substring(1, cut), 10);
		if (!Number.isFinite(end) || end < 4 || end > length) throw new Error('Invalid WebSocket handshake reply offset');
		return connected(stream, result.substring(cut + 1), maximum, Buffer.from(reply.subarray(int(end), length)));
	} catch (error) {
		try { await stream.close(); } catch (_) {}
		throw error;
	}
}

// Allocate the connection after the upgrade, outside the suspended handshake frame.
function connected(stream: Stream, protocol: string, maximum: int, input: Buffer): ClientWebSocket {
	const c: Connection = {
		protocol, closed: false, closeCode: 1006, closeReason: '',
		stream, maxMessageBytes: maximum, closing: false, closeSent: false, receiving: false, pendingWrites: 0,
		writeTail: Promise.resolve(), input, inputAt: 0, head: Buffer.alloc(10), headLength: 0,
		inFrame: false, left: 0, opcode: 0, final: false, message: Buffer.alloc(0), length: 0, kind: 0, control: Buffer.alloc(125),
		controlLength: 0, failure: '', failureCode: 1002,
		send: (data: string | Buffer, timeoutMs: int = 30000) => sendMessage(c, typeof data === 'string' ? TEXT : BINARY, typeof data === 'string' ? Buffer.from(data) : data, timeoutMs),
		sendText: (bytes: Buffer, timeoutMs: int = 30000) => sendMessage(c, TEXT, bytes, timeoutMs),
		ping: (data = Buffer.alloc(0), timeoutMs: int = 30000) => ping(c, data, timeoutMs),
		flush: () => c.writeTail,
		receive: (timeoutMs: int = 30000) => receive(c, timeoutMs),
		receiveBytes: (timeoutMs: int = 30000) => take(c, timeoutMs),
		close: (code: int = 1000, reason = '', timeoutMs: int = 1000) => close(c, code, reason, timeoutMs),
		terminate: () => terminate(c),
	};
	return c;
}

/**
 * Write one message after every write queued before it, as one frame or as
 * fragments that nothing else interleaves with. `payload` stays unchanged
 * until the promise settles. At most eight messages and pings wait; pongs and
 * close frames, which the protocol bounds, always queue. A message whose
 * deadline passes before its first byte is written fails alone; one cut short
 * leaves the stream unusable and terminates it.
 */
async function write(c: Connection, opcode: u8, payload: Buffer, timeoutMs: int): Promise<void> {
	if (opcode !== PONG && opcode !== CLOSE && c.pendingWrites >= 8) throw new Error('WebSocket write queue is full');
	const deadline = timeoutMs === 0 ? 0 : timer.getMicroseconds() + timeoutMs * 1000;
	const previous = c.writeTail;
	let release: () => void = () => {};
	c.writeTail = new Promise<void>(resolve => { release = resolve; });
	c.pendingWrites++;
	try {
		await previous;
		if (c.closed || c.closeSent) throw new Error('WebSocket is closed');
		let offset = 0;
		do {
			const left = deadline === 0 ? 0 : remainingMilliseconds(deadline);
			if (deadline !== 0 && left <= 0) {
				if (offset !== 0) await terminate(c);
				throw new Error('WebSocket send timed out');
			}
			const end = Math.min(payload.length, offset + FRAME_PAYLOAD);
			const first = (end === payload.length ? 128 : 0) | (offset === 0 ? opcode : CONTINUATION);
			// Header, a fresh random key and the masked payload, built natively in one pass.
			const bytes = Buffer.from(clientFrame(u8(first), offset === 0 && end === payload.length ? payload : payload.subarray(offset, end)));
			if (bytes.length === 0) throw new Error('WebSocket frame exceeds 65522 payload bytes');
			if (opcode === CLOSE) c.closeSent = true;
			try { await c.stream.write(bytes, Math.min(left, 60000)); }
			catch (error) { await terminate(c); throw error; }
			offset = end;
		} while (offset < payload.length);
	} finally { c.pendingWrites--; release(); }
}
async function sendMessage(c: Connection, opcode: u8, bytes: Buffer, timeoutMs: int): Promise<void> {
	timeout(timeoutMs);
	if (c.closed || c.closing) throw new Error('WebSocket is closed');
	// All inputs are now Buffers. Their backing allocation already enforces the 1 MiB limit.
	await write(c, opcode, bytes, timeoutMs);
}
async function ping(c: Connection, data: Buffer, timeoutMs: int): Promise<void> {
	timeout(timeoutMs);
	if (c.closed || c.closing) throw new Error('WebSocket is closed');
	if (data.length > 125) throw new Error('WebSocket ping exceeds 125 bytes');
	await write(c, PING, data, timeoutMs);
}
/** Send a close frame with `code`, then try to close politely before terminating. */
async function fail(c: Connection, message: string, code: u16): Promise<Error> {
	try {
		if (!c.closing && !c.closed) {
			c.closing = true;
			const payload = Buffer.alloc(2); payload.writeUInt16BE(code, 0);
			await write(c, CLOSE, payload, 1000);
		}
	} catch (_) {} finally { await terminate(c); }
	return new Error(message);
}

/** Record why the stream must fail; returns -1 for `parse`. */
function problem(c: Connection, message: string, code: u16): int {
	c.failure = message; c.failureCode = code;
	return -1;
}
/**
 * Prepare for the payload of a frame whose header frameHeader decoded (and
 * already checked) into `info`; -1 on a fragmentation error or an oversized
 * message.
 */
function begin(c: Connection, info: i64, flags: int): int {
	// Only the low nine bits are flags. Keep the length in i64 until the
	// configured message bound has been checked.
	const opcode = u8((flags >> 4) & 15), size = (info - flags) / 512;
	if (opcode >= CLOSE) {
		c.controlLength = 0;
	} else if (opcode === CONTINUATION) {
		if (c.kind === 0) return problem(c, 'Invalid WebSocket fragmentation', 1002);
	} else {
		if (c.kind !== 0) return problem(c, 'Invalid WebSocket fragmentation', 1002);
		c.kind = opcode; c.length = 0;
	}
	// While closing, data payloads are dropped: a borrowed message stays intact.
	if (opcode < CLOSE && !c.closing && c.length + size > c.message.length) {
		const need = c.length + size;
		if (need > c.maxMessageBytes) return problem(c, 'WebSocket message exceeds its configured bound', 1009);
		let grown = c.message.length < 4096 ? 4096 : c.message.length * 2;
		while (grown < need) grown *= 2;
		const larger = Buffer.alloc(grown < c.maxMessageBytes ? grown : c.maxMessageBytes);
		c.message.copy(larger, 0, 0, c.length);
		c.message = larger;
	}
	c.opcode = opcode; c.final = (flags & 256) !== 0; c.left = size; c.inFrame = true;
	return 0;
}
/**
 * Consume buffered input until a frame completes (1), the input runs out (0)
 * or the server breaks the protocol (-1).
 */
function parse(c: Connection): int {
	const input = c.input, size = input.length;
	while (c.inputAt < size) {
		const at = c.inputAt;
		if (!c.inFrame) {
			// Gather up to 10 header bytes (a header may span reads) and decode them natively.
			const old = c.headLength, have = old + input.copy(c.head, old, at, size);
			// Native frameHeader packs a 32-bit length and 9 flag bits exactly in f64.
			const info = i64(frameHeader(c.head, u32(have)));
			if (info === 0) { c.headLength = have; c.inputAt = size; return 0; }
			if (info < 0) return problem(c, FRAME_ERRORS[int(-info)], info === -5 ? 1009 : 1002);
			const flags = int(info & 511);
			c.headLength = 0; c.inputAt = at + (flags & 15) - old;
			if (begin(c, info, flags) < 0) return -1;
		} else {
			const available = size - at;
			const take = c.left < available ? int(c.left) : available;
			if (c.opcode >= CLOSE) c.controlLength += input.copy(c.control, c.controlLength, at, at + take);
			else if (!c.closing) c.length += input.copy(c.message, c.length, at, at + take);
			c.inputAt = at + take;
			c.left -= take;
		}
		if (c.left === 0) { c.inFrame = false; return 1; }
	}
	return 0;
}
/** Read the next chunk; false at EOF. A read timeout throws and keeps the partial frame. */
async function fill(c: Connection, deadline: i64): Promise<boolean> {
	const left = deadline === 0 ? 0 : remainingMilliseconds(deadline);
	if (deadline !== 0 && left <= 0) throw new Error('WebSocket receive timed out');
	let chunk = c.input;
	try { chunk = await c.stream.read(4096, Math.min(left, 60000)); }
	catch (error) {
		if (!c.closed && error instanceof Error && error.message.indexOf('timed out') >= 0) throw new Error('WebSocket receive timed out');
		throw error;
	}
	c.input = chunk; c.inputAt = 0;
	return chunk.length !== 0;
}
/** Answer a complete control frame. */
async function answer(c: Connection): Promise<void> {
	const opcode = c.opcode, length = c.controlLength;
	if (opcode === PING) {
		// Queued behind any pending sends without holding up this receive; a lost
		// pong is not an error. The payload is copied: control frames reuse c.control.
		if (!c.closing) write(c, PONG, Buffer.from(c.control.subarray(0, length)), 10000).catch(() => {});
		return;
	}
	if (opcode === PONG) return;
	if (length === 1) throw await fail(c, 'Invalid WebSocket close payload', 1002);
	const code = length === 0 ? 1005 : c.control.readUInt16BE(0);
	if (length !== 0 && !validClose(code)) throw await fail(c, 'Invalid WebSocket close code', 1002);
	let reason = '';
	try { if (length > 2) reason = utf8(c.control.subarray(2, length)); }
	catch (_) { throw await fail(c, 'Invalid WebSocket close reason', 1007); }
	c.closeCode = code; c.closeReason = reason;
	if (!c.closing) {
		c.closing = true;
		try { await write(c, CLOSE, c.control.subarray(0, length === 0 ? 0 : 2), 1000); } catch (_) {}
	}
	await terminate(c);
}
/** Next complete data message, or null after close/EOF; throws on a timeout without closing. */
async function next(c: Connection, deadline: i64): Promise<RawMessage | null> {
	while (!c.closed) {
		if (c.inputAt === c.input.length && !await fill(c, deadline)) { await terminate(c); return null; }
		const parsed = parse(c);
		if (parsed < 0) throw await fail(c, c.failure, c.failureCode);
		if (parsed === 0) continue;
		if (c.opcode >= CLOSE) { await answer(c); continue; }
		if (!c.final) continue;
		const kind = c.kind;
		c.kind = 0;
		if (!c.closing) return { text: kind === TEXT, data: c.message.subarray(0, c.length) };
	}
	return null;
}
async function take(c: Connection, timeoutMs: int): Promise<RawMessage | null> {
	timeout(timeoutMs);
	if (c.closed) return null;
	if (c.receiving) throw new Error('Await the previous WebSocket receive');
	c.receiving = true;
	const deadline = timeoutMs === 0 ? 0 : timer.getMicroseconds() + timeoutMs * 1000;
	try { return await next(c, deadline); }
	catch (error) {
		if (!(error instanceof Error && error.message === 'WebSocket receive timed out')) await terminate(c);
		throw error;
	}
	finally { c.receiving = false; }
}
async function receive(c: Connection, timeoutMs: int): Promise<Message | null> {
	const raw = await take(c, timeoutMs);
	if (raw === null) return null;
	if (!raw.text) return { type: 'binary', data: Buffer.from(raw.data) };
	try { return { type: 'text', data: utf8(raw.data) }; }
	catch (_) { throw await fail(c, 'Invalid WebSocket text UTF-8', 1007); }
}
async function close(c: Connection, code: int, reason: string, timeoutMs: int): Promise<void> {
	timeout(timeoutMs);
	const payload = closePayload(code, reason);
	if (c.closed || c.closing) return;
	c.closing = true;
	const boundedTimeout = timeoutMs === 0 ? 1000 : timeoutMs;
	const alarm = setTimeout(() => { terminate(c); }, boundedTimeout);
	try {
		const deadline = timer.getMicroseconds() + boundedTimeout * 1000;
		await write(c, CLOSE, payload, boundedTimeout);
		if (!c.receiving) {
			try { while (await take(c, Math.max(1, remainingMilliseconds(deadline))) !== null) {} } catch (_) {}
		} else {
			while (!c.closed && timer.getMicroseconds() < deadline)
				await new Promise<void>(resolve => setTimeout(resolve, 5));
		}
	} catch (_) {
	} finally { clearTimeout(alarm); await terminate(c); }
}
async function terminate(c: Connection): Promise<void> {
	if (c.closed) return;
	c.closed = true; c.input = Buffer.alloc(0); c.inputAt = 0;
	try { await c.stream.close(); } catch (_) {}
}
