// SilicTS voice assistant GPT-Live session: speech goes up and comes back as
// speech, with no separate transcription or text-to-speech step. Project
// license not selected.
// One WebSocket carries the whole call (wss://api.openai.com/v1/live/sessions).
// The device sends session.start, waits for session.started, then streams
// 16 kHz PCM microphone blocks as session.input_audio.append events. The model
// listens all the time and decides by itself when to answer; its voice arrives
// as session.output_audio.delta events in the same format, which go straight
// into a playback ring for the voice loop. The board cannot hear and talk at
// once without hearing itself, so the voice loop mutes the input while the
// robot speaks.
//
// OpenAI asks for one continuous input stream, so while the robot is not
// listening (muted, or dropping its own echo) the call keeps sending silence in
// real time from one prebuilt frame of 256 ms.
//
// Compact audio deltas take the direct Buffer path. Decode only the fields
// used by the remaining events. Large messages and session echoes that hit
// decoder limits keep the windowed Buffer path, including audio backpressure.
import { decode, limits } from '@silicts/json';
import { timer } from '@silicts/system';
import { connect } from '@silicts/websocket/client';
import type { ClientWebSocket, RawMessage, Headers } from '@silicts/websocket/client';
import { BLOCK_BYTES } from './sound';
import { settings } from '../config';

/** Largest server message accepted; the largest seen is logged at hang-up. */
const MESSAGE_LIMIT = 524288;
/** Decoded reply audio waiting to play: 16 s at 16 kHz. */
const RING_BYTES = 524288;
/** Base64 characters decoded at a time: a multiple of 4, well under the 64 KiB string limit. */
const SLICE = 32768;
/** Bytes at the start of a message searched for an audio delta's type and key. */
const HEAD_BYTES = 160;
const TYPE_KEY = '"type"';
const AUDIO_TYPE = '"session.output_audio.delta"';
const DELTA_KEY = '"delta"';
/** Bytes of each message searched at a time, after a first small window. */
const WINDOW = 32768;
const FIRST_WINDOW = 256;
const START_TIMEOUT_MICROS = 15000000;
/** The receive loop wakes at least this often; a quiet server is not an error. */
const RECEIVE_TIMEOUT_MS = 30000;
const SEND_TIMEOUT_MS = 10000;
const CLOSE_TIMEOUT_MICROS = 3000000;
/** One microphone block's playing time: the pace of the input stream. */
const BLOCK_MICROS = 128000;
/**
 * Input frames queued for sending at most: about half a second. A network
 * stall longer than that drops blocks instead of holding up the microphone,
 * whose DMA buffer overflows after 256 ms.
 */
const IN_FLIGHT = 4;
/**
 * Microphone blocks of silence in one append frame while the robot does not
 * listen. At 256 ms the frame takes three 4 KiB TLS writes, keeping each
 * burst short while halving the number of frames compared with live input.
 */
const SILENT_BLOCKS = 2;

const APPEND_HEAD = '{"type":"session.input_audio.append","audio":"';
/** Room for `blocks` blocks' base64 between APPEND_HEAD and the closing `"}`. */
function appendBytes(blocks: int): int {
	return APPEND_HEAD.length + ((BLOCK_BYTES * blocks + 2) / 3) * 4 + 2;
}

export function errorText(error: Error): string {
	return error.message;
}

/** Wakes one waiting loop early. */
export interface Signal {
	wake: (() => void) | null;
}

export function createSignal(): Signal {
	return { wake: null };
}

/** Wait until `signal` is raised or `ms` pass, whichever comes first. */
export function pause(signal: Signal, ms: int): Promise<void> {
	return new Promise<void>(resolve => {
		const id = setTimeout(() => {
			signal.wake = null;
			resolve();
		}, ms);
		signal.wake = () => {
			clearTimeout(id);
			signal.wake = null;
			resolve();
		};
	});
}

export function raise(signal: Signal): void {
	const wake = signal.wake;
	if (wake !== null) wake();
}

/** What the voice loop shows and how it learns about the call. */
export interface Listener {
	/** A line of the conversation: the user's words or the robot's. */
	transcript(user: boolean, text: string): void;
	/** A problem the call survives, such as a refused event. */
	notice(text: string): void;
}

export interface Call {
	ws: ClientWebSocket | null;
	/** The receive loop, once started, and why the connection ended. */
	receiving: Promise<void> | null;
	linkReason: string;
	/** Why a send ended the connection, when one did. */
	sendError: string;
	/** Largest server message seen. */
	largest: int;
	listener: Listener;
	/** session.started arrived, and why the session ended once it did. */
	started: boolean;
	ended: boolean;
	reason: string;
	/** Reply audio: `size` bytes from `head`, wrapping at the end of `ring`. */
	ring: Buffer;
	head: int;
	size: int;
	/** Quiet prefix already inspected for speech, invalidated when the head moves. */
	checked: int;
	/** Raised when audio arrives, when ring space frees up and when the session starts or ends. */
	audio: Signal;
	space: Signal;
	changed: Signal;
	/** Monotonic microseconds of the last reply audio and user words. */
	lastAudio: i64;
	/** Longest receive-to-ring dispatch during this reply, including any waits for space. */
	maxDispatch: i64;
	lastHeard: i64;
	/** One decoded base64 slice. */
	scratch: Buffer;
	/** Append event bodies for microphone blocks, which of them wait to be sent, and all sends queued. */
	frames: Buffer[];
	busy: boolean[];
	inFlight: int;
	/** A complete append event of SILENT_BLOCKS silent blocks, sent while the robot does not listen. */
	silence: Buffer;
	silent: boolean;
	pumping: boolean;
	/** Input blocks dropped because the network fell behind, and blocks sent. */
	dropped: int;
	sent: int;
	/** Session time billed so far, in seconds. */
	seconds: f64;
}

function createFrame(blocks: int): Buffer {
	const frame = Buffer.alloc(appendBytes(blocks));
	frame.write(APPEND_HEAD, 0, APPEND_HEAD.length, 'latin1');
	return frame;
}

/** Complete the append event for `pcm` in `frame` and return its bytes. */
function fillFrame(frame: Buffer, pcm: Buffer): Buffer {
	const at = APPEND_HEAD.length;
	const written = frame.write(pcm.toString('base64'), at, frame.length - at - 2, 'latin1');
	frame[at + written] = 0x22;
	frame[at + written + 1] = 0x7d;
	return frame.subarray(0, at + written + 2);
}

function createCall(listener: Listener): Call {
	const frames: Buffer[] = [];
	const busy: boolean[] = [];
	for (let index = 0; index < IN_FLIGHT; index++) {
		frames.push(createFrame(1));
		busy.push(false);
	}
	return {
		ws: null, receiving: null, linkReason: '', sendError: '', largest: 0, listener, started: false, ended: false, reason: '', ring: Buffer.alloc(RING_BYTES), head: 0, size: 0, checked: 0,
		audio: createSignal(), space: createSignal(), changed: createSignal(), lastAudio: 0, maxDispatch: 0, lastHeard: 0,
		scratch: Buffer.alloc(SLICE / 4 * 3), frames, busy, inFlight: 0,
		silence: fillFrame(createFrame(SILENT_BLOCKS), Buffer.alloc(BLOCK_BYTES * SILENT_BLOCKS)), silent: false, pumping: false, dropped: 0, sent: 0, seconds: 0,
	};
}

/** Read and dispatch server messages until the connection ends; never throws. */
async function receive(call: Call, ws: ClientWebSocket): Promise<void> {
	try {
		while (true) {
			let message: RawMessage | null = null;
			try {
				message = await ws.receiveBytes(RECEIVE_TIMEOUT_MS);
			} catch (error) {
				// A timeout leaves the connection open.
				if (!ws.closed && errorText(error) === 'WebSocket receive timed out') continue;
				throw error;
			}
			if (message === null) break;
			if (!message.text) continue;
			const data = message.data, length = data.length;
			if (length > call.largest) call.largest = length;
			const start = timer.getMicroseconds();
			if (!quickAudio(call, data, length)) await handle(call, data, length);
			if (call.lastAudio >= start) {
				const elapsed = timer.getMicroseconds() - start;
				if (elapsed > call.maxDispatch) call.maxDispatch = elapsed;
			}
		}
		const why = ws.closeReason !== '' ? ' ' + ws.closeReason : '';
		call.linkReason = 'The server closed the connection (' + ws.closeCode + why + ')';
	} catch (error) {
		call.linkReason = errorText(error);
	}
	changed(call);
}

/** Wake everything waiting on the session. */
function changed(call: Call): void {
	raise(call.changed);
	raise(call.audio);
	raise(call.space);
}

interface StartResponses {
	model: string;
	tools?: { type: string }[];
}
interface StartSession {
	model: string;
	audio: { format: { type: string; rate: int }; output: { voice: string } };
	instructions?: string;
	delegation?: { type: string; responses?: StartResponses };
	input?: { type: string; role: string; content: { type: string; text: string }[] }[];
}

/** The session.start event, built from the settings. */
function startEvent(): string {
	const openai = settings.openai;
	const session: StartSession = {
		model: openai.model,
		audio: { format: { type: 'audio/pcm', rate: 16000 }, output: { voice: openai.voice } },
	};
	if (openai.instructions !== '') session.instructions = openai.instructions;
	if (openai.backendModel === '') {
		session.delegation = { type: 'client' };
	} else {
		const responses: StartResponses = { model: openai.backendModel };
		if (openai.webSearch) responses.tools = [{ type: 'web_search' }];
		session.delegation = { type: 'responses', responses };
	}
	if (openai.greeting !== '') {
		session.input = [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: openai.greeting }] }];
	}
	return JSON.stringify({ type: 'session.start', event_id: 'start_1', session })!;
}

/**
 * Connect and start a session; resolves once the model is listening. Throws
 * with a short reason when it cannot, having released the connection.
 */
export async function dial(listener: Listener): Promise<Call> {
	const call = createCall(listener);
	const server = settings.server;
	const headers: Headers = { Authorization: 'Bearer ' + settings.openai.apiKey };
	const ws = await connect({
		host: server.host, port: server.port, path: server.path,
		ca: server.ca === '' ? undefined : server.ca, serverName: server.serverName !== '' ? server.serverName : server.host,
		headers, maxMessageBytes: MESSAGE_LIMIT, timeoutMs: 15000,
	});
	call.ws = ws;
	const receiving = receive(call, ws);
	call.receiving = receiving;
	try {
		await ws.send(startEvent(), SEND_TIMEOUT_MS);
		const began = timer.getMicroseconds();
		while (!call.started && !call.ended && !ws.closed) {
			if (timer.getMicroseconds() - began > START_TIMEOUT_MICROS) throw new Error('No answer from the server');
			// The receive loop checks for a closed connection at least once a second.
			await pause(call.changed, 250);
		}
		if (!call.started) {
			// After a close the receive loop ends promptly, having recorded why.
			if (call.reason === '') await receiving;
			throw new Error(endReason(call) !== '' ? endReason(call) : 'The connection closed');
		}
		return call;
	} catch (error) {
		await ws.close();
		await receiving;
		throw error;
	}
}

/** True while the session can still carry audio. */
export function connected(call: Call): boolean {
	const ws = call.ws;
	return ws !== null && !ws.closed && !call.ended;
}

/** Why the call ended, for the status line. */
export function endReason(call: Call): string {
	if (call.reason !== '') return call.reason;
	if (call.sendError !== '') return call.sendError;
	return call.linkReason;
}

/**
 * Keep why a send ended the connection. A send that failed alone (a queued
 * block that timed out) or after the close did not end it.
 */
function sendFailed(call: Call, ws: ClientWebSocket, error: Error): void {
	const text = errorText(error);
	if (call.sendError === '' && ws.closed && text !== 'WebSocket is closed') call.sendError = text;
}

/**
 * Queue one microphone block for sending; `pcm` may be reused at once. Returns
 * false, dropping the block, while IN_FLIGHT frames already wait for the network.
 */
export function sendAudio(call: Call, pcm: Buffer): boolean {
	const ws = call.ws;
	if (ws === null || ws.closed || call.ended || call.inFlight >= IN_FLIGHT) {
		call.dropped++;
		return false;
	}
	let slot = 0;
	while (call.busy[slot]) slot++;
	call.busy[slot] = true;
	call.inFlight++;
	call.sent++;
	const release = () => {
		call.busy[slot] = false;
		call.inFlight--;
	};
	ws.sendText(fillFrame(call.frames[slot], pcm), SEND_TIMEOUT_MS).then(release, error => { sendFailed(call, ws, error); release(); });
	return true;
}

/**
 * While `on`, send 256 ms of silence every 256 ms in place of the microphone, so
 * the input stream never pauses. Call with false before sending microphone
 * blocks again.
 */
export function silence(call: Call, on: boolean): void {
	call.silent = on;
	if (on && !call.pumping) {
		call.pumping = true;
		pump(call);
	}
}

async function pump(call: Call): Promise<void> {
	const interval = BLOCK_MICROS * SILENT_BLOCKS;
	let next = timer.getMicroseconds();
	while (call.silent && connected(call)) {
		const ws = call.ws;
		if (ws !== null && call.inFlight < IN_FLIGHT) {
			call.inFlight++;
			call.sent += SILENT_BLOCKS;
			const release = () => {
				call.inFlight--;
			};
			ws.sendText(call.silence, SEND_TIMEOUT_MS).then(release, error => { sendFailed(call, ws, error); release(); });
		} else {
			call.dropped += SILENT_BLOCKS;
		}
		next += interval;
		const now = timer.getMicroseconds();
		// Keep the clock steady across small timer slips. After a long stall,
		// start a fresh interval so catch-up traffic cannot crowd out replies.
		if (next - now < BLOCK_MICROS) next = now + interval;
		await sleep(int((next - now + 999) / 1000));
	}
	call.pumping = false;
}

/** Resolves once every queued frame has gone out or failed. */
export async function flushed(call: Call): Promise<void> {
	const ws = call.ws;
	if (ws !== null) await ws.flush();
}

function sleep(ms: int): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}

/** Stop or resume feeding the model the microphone; it hears silence while muted. */
export async function mute(call: Call, muted: boolean): Promise<void> {
	const ws = call.ws;
	if (ws === null || ws.closed || call.ended) return;
	try {
		await ws.send(muted ? '{"type":"session.input_audio.mute"}' : '{"type":"session.input_audio.unmute"}', SEND_TIMEOUT_MS);
	} catch (error) {
		// The server can finish while the mute is in flight. Its buffered reply still plays.
		if (connected(call)) throw error;
	}
}

/** End the session politely, then the connection. Never throws. */
export async function hangUp(call: Call): Promise<void> {
	const ws = call.ws;
	if (ws === null) return;
	try {
		if (!ws.closed && !call.ended) {
			await ws.send('{"type":"session.close"}', SEND_TIMEOUT_MS);
			const began = timer.getMicroseconds();
			while (!call.ended && !ws.closed && timer.getMicroseconds() - began < CLOSE_TIMEOUT_MICROS) await pause(call.changed, 250);
		}
	} catch (error) {
		// The connection is going away anyway.
	}
	call.ended = true;
	call.silent = false;
	changed(call);
	await ws.close();
	const receiving = call.receiving;
	call.receiving = null;
	if (receiving !== null) await receiving;
	console.log('Call ended after', call.seconds, 'billed seconds;', call.sent, 'input blocks sent,', call.dropped,
		'dropped; largest message', call.largest, 'bytes');
}

/** Reply audio bytes waiting to play. */
export function buffered(call: Call): int {
	return call.size;
}

/** Peek at complete samples up to `limit` bytes, stopping at the ring boundary. */
export function nextAudio(call: Call, limit: int, offset: int = 0): Buffer {
	const start = (call.head + offset) % RING_BYTES;
	const available = call.size - offset;
	const run = start + available <= RING_BYTES ? available : RING_BYTES - start;
	let take = run < limit ? run : limit;
	take -= take % 2;
	return call.ring.subarray(start, start + take);
}

/** Mark `bytes` of reply audio as played. */
export function consume(call: Call, bytes: int): void {
	call.head = (call.head + bytes) % RING_BYTES;
	call.size -= bytes;
	call.checked = 0;
	raise(call.space);
}

/** Forget reply audio that has not played yet. */
export function discard(call: Call): void {
	call.head = 0;
	call.size = 0;
	call.checked = 0;
	raise(call.space);
}

/**
 * Index of ASCII `needle` in `message[from, end)`, or -1. Fields sought sit
 * near the start of their message, so the first window is small.
 */
function find(message: Buffer, from: int, end: int, needle: string): int {
	let first = from;
	let window = FIRST_WINDOW;
	while (first < end) {
		const last = first + window < end ? first + window : end;
		window = WINDOW;
		const at = message.toString('latin1', first, last).indexOf(needle);
		if (at >= 0) return first + at;
		if (last >= end) break;
		first = last - needle.length + 1;
	}
	return -1;
}

/** Return the start of a string value after a key, allowing JSON whitespace. */
function stringStart(message: Buffer, at: int, end: int): int {
	let colon = false;
	while (at < end) {
		const ch = message[at];
		at++;
		if (ch === 0x20 || ch === 0x0a || ch === 0x0d || ch === 0x09) continue;
		if (colon) return ch === 0x22 ? at : -1;
		if (ch !== 0x3a) return -1;
		colon = true;
	}
	return -1;
}

/** Index of the first character of the first string field `name` at or after `from`, or -1. */
function stringValue(message: Buffer, length: int, name: string, from: int): int {
	const key = '"' + name + '"';
	let at = find(message, from, length, key);
	while (at >= 0) {
		const start = stringStart(message, at + key.length, length);
		if (start >= 0) return start;
		at = find(message, at + 1, length, key);
	}
	return -1;
}

/**
 * The event's type: the first "type" field whose value names an event. Nested
 * objects carry types of their own ("audio/pcm", "message"), none of which
 * starts with "session." or is "error".
 */
function eventType(message: Buffer, length: int): string {
	let from = 0;
	while (from < length) {
		const at = stringValue(message, length, 'type', from);
		if (at < 0) return '';
		const value = message.toString('latin1', at, at + 48 < length ? at + 48 : length);
		const end = value.indexOf('"');
		const type = end < 0 ? '' : value.substring(0, end);
		if (type === 'error' || type.indexOf('session.') === 0) return type;
		from = at;
	}
	return '';
}

/** The value of string field `name`, read without escapes, or ''. */
function shortValue(message: Buffer, length: int, name: string): string {
	const at = stringValue(message, length, name, 0);
	if (at < 0) return '';
	const value = message.toString('latin1', at, at + 64 < length ? at + 64 : length);
	const end = value.indexOf('"');
	return end < 0 ? '' : value.substring(0, end);
}

/** True when the quote at `quote` follows an odd number of backslashes, which escape it. */
function escaped(message: Buffer, start: int, quote: int): boolean {
	let slashes = 0;
	while (quote - slashes - 1 >= start && message[quote - slashes - 1] === 0x5c) slashes++;
	return slashes % 2 === 1;
}

/**
 * The text of string field `name`, or null when the message has none. Simple
 * escapes are decoded here; text with \u escapes, which may pair surrogates,
 * returns null. Bounded transcripts already went through the typed decoder.
 */
function textValue(message: Buffer, length: int, name: string): string | null {
	const at = stringValue(message, length, name, 0);
	if (at < 0) return null;
	let end = find(message, at, length, '"');
	while (end >= 0 && escaped(message, at, end)) end = find(message, end + 1, length, '"');
	if (end < 0) return null;
	const raw = message.toString('utf8', at, end);
	if (raw.indexOf('\\') < 0) return raw;
	if (raw.indexOf('\\u') >= 0) return null;
	let text = '';
	let index = 0;
	while (index < raw.length) {
		const slash = raw.indexOf('\\', index);
		if (slash < 0 || slash + 1 >= raw.length) {
			text += raw.substring(index);
			break;
		}
		const kind = raw.charAt(slash + 1);
		text += raw.substring(index, slash) + (kind === 'n' || kind === 'r' || kind === 't' || kind === 'b' || kind === 'f' ? ' ' : kind);
		index = slash + 2;
	}
	return text;
}

/** The number in field `name` at or after `from`, or -1 when there is none. */
function numberValue(message: Buffer, length: int, name: string, from: int): f64 {
	const key = '"' + name + '"';
	const at = find(message, from, length, key);
	if (at < 0) return -1;
	const value = message.toString('latin1', at + key.length, at + key.length + 32 < length ? at + key.length + 32 : length);
	const colon = value.indexOf(':');
	if (colon < 0) return -1;
	const number = parseFloat(value.substring(colon + 1).trim());
	return isFinite(number) ? number : -1;
}

/**
 * Take one complete audio delta without awaiting. Restrict this shortcut to
 * flat headers so a nested event or delta goes through the typed decoder.
 */
function quickAudio(call: Call, message: Buffer, length: int): boolean {
	if (call.ended) return false;
	const limit = length < HEAD_BYTES ? length : HEAD_BYTES;
	const head = message.toString('latin1', 0, limit);
	const key = head.indexOf(DELTA_KEY);
	if (key < 0) return false;
	const type = head.indexOf(TYPE_KEY);
	const object = head.indexOf('{');
	if (type < 0 || object < 0 || head.indexOf('{', object + 1) >= 0) return false;
	const name = stringStart(message, type + TYPE_KEY.length, limit);
	if (name < 0 || !head.startsWith(AUDIO_TYPE, name - 1)) return false;
	const start = stringStart(message, key + DELTA_KEY.length, limit);
	if (start < 0) return false;
	// Search the byte view so the base64 text needs only one string.
	const span = length - start;
	const bytes = new Uint8Array(message.buffer, message.byteOffset + start, span > SLICE ? SLICE + 1 : span);
	const count = bytes.indexOf(0x22);
	if (count < 0 || RING_BYTES - call.size < count * 3 / 4) return false;
	call.lastAudio = timer.getMicroseconds();
	put(call, message.toString('latin1', start, start + count));
	raise(call.audio);
	return true;
}

/**
 * Write a slice directly into the ring when contiguous. On wrap copy from
 * scratch. If space is tight, return the scratch byte count for store().
 */
function put(call: Call, text: string): int {
	const maximum = text.length * 3 / 4;
	if (RING_BYTES - call.size < maximum) return call.scratch.write(text, 0, call.scratch.length, 'base64');
	const tail = (call.head + call.size) % RING_BYTES;
	const room = RING_BYTES - tail;
	// Buffer.write ignores the backslash in an escaped slash and returns the
	// actual number of bytes, including for unpadded input.
	if (maximum <= room) {
		call.size += call.ring.write(text, tail, maximum, 'base64');
	} else {
		const bytes = call.scratch.write(text, 0, call.scratch.length, 'base64');
		const first = room < bytes ? room : bytes;
		call.scratch.copy(call.ring, tail, 0, first);
		if (first < bytes) call.scratch.copy(call.ring, 0, first, bytes);
		call.size += bytes;
	}
	return 0;
}

interface Usage { seconds?: f64 | null }
interface SessionError { message?: string | null; code?: string | int | null }
interface Delegation { id?: string | null; target?: string | null }

type ServerEvent =
	| { type: 'session.started' }
	| { type: 'session.output_audio.delta'; delta: string }
	| { type: 'session.input_transcript.delta'; delta: string }
	| { type: 'session.output_transcript.delta'; delta: string }
	| { type: 'session.usage.updated'; usage?: Usage | null }
	| { type: 'session.closed'; usage?: Usage | null; reason?: string | null }
	| { type: 'session.delegation.created'; delegation?: Delegation | null }
	| { type: 'error'; error?: SessionError | null };

/** Decode the event envelope once. Unrecognized variants do not change the call. */
async function handle(call: Call, message: Buffer, length: int): Promise<void> {
	if (length > limits.maxLength) return handleLarge(call, message, length);
	const parsed = decode<ServerEvent>(length === message.length ? message : message.subarray(0, length));
	if (!parsed.ok) {
		if (parsed.code === 'limit') return handleLarge(call, message, length);
		if (parsed.code !== 'variant') console.log('Unreadable event:', parsed.code, parsed.path, parsed.offset);
		return;
	}
	const event = parsed.value;
	if (event.type === 'session.output_audio.delta') {
		if (call.ended) return;
		// For a non-flat event use only the top-level delta selected by the decoder.
		call.lastAudio = timer.getMicroseconds();
		const pending = put(call, event.delta);
		if (pending > 0) await store(call, pending);
		raise(call.audio);
	} else if (event.type === 'session.input_transcript.delta' || event.type === 'session.output_transcript.delta') {
		transcript(call, event.type === 'session.input_transcript.delta', event.delta);
	} else if (event.type === 'session.started') {
		call.started = true;
		changed(call);
	} else if (event.type === 'session.usage.updated' || event.type === 'session.closed') {
		const seconds = event.usage?.seconds;
		if (typeof seconds === 'number' && seconds >= 0) call.seconds = seconds;
		if (event.type === 'session.closed') ended(call, event.reason ?? '');
	} else if (event.type === 'error') {
		serverError(call, errorMessage(event.error));
	} else if (event.type === 'session.delegation.created') {
		await delegated(call, event.delegation);
	}
}

/** Keep large frames out of a single string and respect the playback ring's capacity. */
async function handleLarge(call: Call, message: Buffer, length: int): Promise<void> {
	const type = eventType(message, length);
	if (type === 'session.output_audio.delta') {
		await audioDelta(call, message, length);
	} else if (type === 'session.input_transcript.delta' || type === 'session.output_transcript.delta') {
		const delta = textValue(message, length, 'delta');
		if (delta !== null) transcript(call, type === 'session.input_transcript.delta', delta);
	} else if (type === 'session.started') {
		call.started = true;
		changed(call);
	} else if (type === 'session.usage.updated' || type === 'session.closed') {
		usage(call, message, length);
		if (type === 'session.closed') ended(call, shortValue(message, length, 'reason'));
	} else if (type === 'session.delegation.created' || type === 'error') {
		console.log('Skipped a', length, 'byte', type, 'event');
	}
}

function transcript(call: Call, user: boolean, text: string): void {
	if (user) call.lastHeard = timer.getMicroseconds();
	call.listener.transcript(user, text);
}

function serverError(call: Call, text: string): void {
	console.log('Server error:', text);
	if (!call.started) {
		call.reason = text;
		call.ended = true;
		changed(call);
	} else {
		call.listener.notice(text);
	}
}

/** Billed session seconds from the event's usage object. */
function usage(call: Call, message: Buffer, length: int): void {
	const at = find(message, 0, length, '"usage"');
	if (at < 0) return;
	const seconds = numberValue(message, length, 'seconds', at);
	if (seconds >= 0) call.seconds = seconds;
}

function ended(call: Call, reason: string): void {
	call.reason = reason !== '' ? closedText(reason) : 'Call ended';
	call.ended = true;
	call.silent = false;
	changed(call);
}

function errorMessage(error: SessionError | null | undefined): string {
	if (error?.message) return error.message;
	const code = error?.code;
	if (typeof code === 'string') return String(code);
	return 'Server error';
}

function closedText(reason: string): string {
	if (reason === 'expired') return 'The session reached its time limit';
	if (reason === 'content') return 'The session was stopped by a content filter';
	if (reason === 'close_requested') return 'Call ended';
	return 'Call ended (' + reason + ')';
}

/**
 * GPT-Live asks the application to handle a task it cannot. This robot has no
 * tools, so it tells the model to answer by itself. Responses delegations are
 * answered by the backend model and need nothing from the device.
 */
async function delegated(call: Call, delegation: Delegation | null | undefined): Promise<void> {
	if (delegation === null || delegation === undefined) return;
	const id = delegation.id;
	const ws = call.ws;
	if (delegation.target !== 'client' || typeof id !== 'string' || ws === null || ws.closed) return;
	await ws.send(JSON.stringify({ type: 'session.thinking.append', delegation_id: id,
		content: 'This device has no tools or internet access. Answer from your own knowledge, or say briefly that you cannot help. Reply to the user aloud now.' })!);
}

/** Decode one session.output_audio.delta into the ring, waiting for room while it is full. */
async function audioDelta(call: Call, message: Buffer, length: int): Promise<void> {
	const start = stringValue(message, length, 'delta', 0);
	if (start < 0) return;
	const bytes = new Uint8Array(message.buffer, message.byteOffset, length);
	const end = bytes.indexOf(0x22, start);
	if (end < 0) return;
	call.lastAudio = timer.getMicroseconds();
	let at = start;
	while (at < end && !call.ended) {
		let last = at + SLICE < end ? at + SLICE : end;
		if (last < end) {
			// Only an interior slice must finish on a complete base64 group.
			// Count ignored backslashes without splitting or rebuilding the text.
			const slice = bytes.subarray(at, last);
			let count = SLICE;
			for (let slash = slice.indexOf(0x5c); slash >= 0; slash = slice.indexOf(0x5c, slash + 1)) count--;
			let extra = count % 4;
			while (extra > 0) {
				last--;
				if (message[last] !== 0x5c) extra--;
			}
			if (last <= at) return;
		}
		const pending = put(call, message.toString('latin1', at, last));
		if (pending > 0) await store(call, pending);
		at = last;
	}
	raise(call.audio);
}

/** Copy `bytes` of decoded scratch into the ring, waiting while it is full. */
async function store(call: Call, bytes: int): Promise<void> {
	let from = 0;
	while (from < bytes && !call.ended) {
		const free = RING_BYTES - call.size;
		if (free === 0) {
			raise(call.audio);
			await pause(call.space, 250);
			continue;
		}
		const tail = (call.head + call.size) % RING_BYTES;
		const room = tail + free <= RING_BYTES ? free : RING_BYTES - tail;
		const take = bytes - from < room ? bytes - from : room;
		call.scratch.copy(call.ring, tail, from, from + take);
		call.size += take;
		from += take;
	}
}
