// SilicTS echo bot ear: a worker thread that analyzes everything the microphone
// hears. Project license not selected.
// Only the main owner may use the audio device and the display, so it reads the
// microphone, draws the face and plays the replies. Reading one sample from
// TypeScript costs tens of microseconds on the board, so the owner never touches
// samples: this worker, on the other CPU core, runs the speech detector, keeps
// the pre-roll and the take, builds the lip-sync envelope and synthesizes the
// giggle. Messages are copied between
// threads and hold at most 4096 bytes. Each
// queue or shared-value call also costs the owner time, so it sends one message
// per 128 ms read and reads one shared counter to see news.
// The ear reports loudness only when it changes by a quarter.
import { Shared, SignalQueue, Thread } from '@silicts/thread';
import { timer } from '@silicts/system';
import { createRecorder, listen, rearm, voiceLevel, gainFor, boostFor, mouthFor, giggleSound,
	LISTEN_RATE, BLOCK_BYTES, CHUNK_BYTES, STARTED, ENDED, DISCARDED } from './echo';
import type { Recorder } from './echo';

/** News from the ear; the first byte of each message is its kind. */
export const SPEECH_STARTED = 1;
/** Byte 1: the listening loudness in quarters, 0..4. */
export const SPEECH_LEVEL = 2;
/** Too short to be speech: a click or a knock. */
export const SPEECH_DROPPED = 3;
/**
 * A sound header, followed by the sound's PCM in pieces of at most 4096 bytes.
 * Byte 1 is the speaker boost in decibels (0 for the giggle), bytes 2..3 the envelope length, bytes 4..7 the
 * PCM byte count, and from SOUND_HEADER the mouth opening (0..255) of each
 * 32 ms chunk. A take is the recorded utterance; the giggle has no envelope.
 */
export const TAKE = 4;
export const GIGGLE = 5;
export const SOUND_HEADER = 8;

/** Blocks the ear may fall behind and pieces it may send ahead. Queued messages may hold 64 KiB per application; these hold 48. */
const HEARD_SLOTS = 4;
const NEWS_SLOTS = 8;
/** The owner looks for news this often while it waits. */
const POLL_MS = 5;
/** An ear that sends nothing for this long while the owner waits has stopped. */
export const STALL_MICROS = 10000000;

export interface Ear {
	/** Owner to ear: microphone blocks, and one-byte "listen again" messages. */
	heard: SignalQueue<Buffer>;
	/** Ear to owner: news and sounds, each sound followed by its PCM pieces. */
	news: SignalQueue<Buffer>;
	/** Messages the ear has put on `news`, so the owner pops only what is there. */
	posted: Shared<number>;
	/** Owner side: `posted` when last read, messages taken, and blocks dropped while the ear was behind. */
	known: number;
	taken: number;
	dropped: number;
	/** True when no thread could be started for the ear. */
	failed: boolean;
}

/**
 * Start the ear. Its first message is the giggle, synthesized before it listens.
 * On the board a worker's stack needs one contiguous block of about 124 KiB of
 * internal RAM, so start the ear before anything else allocates internal memory.
 */
export function startEar(): Ear {
	const heard = SignalQueue.create<Buffer>({ capacity: HEARD_SLOTS });
	const news = SignalQueue.create<Buffer>({ capacity: NEWS_SLOTS });
	const posted = new Shared<number>(0);
	const ear: Ear = { heard, news, posted, known: 0, taken: 0, dropped: 0, failed: false };
	supervise(ear);
	return ear;
}

/**
 * Pin the ear to core 1; the owner task runs on core 0. A host that cannot pin
 * threads (macOS, a single CPU) rejects that worker before it runs, so start it
 * on any core there. The ear itself never ends with an error.
 */
async function supervise(ear: Ear): Promise<void> {
	const heard = ear.heard;
	const news = ear.news;
	const posted = ear.posted;
	try {
		await Thread.spawn(() => serve(heard, news, posted), { core: 1 }).join();
	} catch (error) {
		try {
			await Thread.spawn(() => serve(heard, news, posted)).join();
		} catch (failure) {
			ear.failed = true;
		}
	}
}

/** The ear's own state; it never leaves the worker. */
interface Hearing {
	news: SignalQueue<Buffer>;
	posted: Shared<number>;
	count: number;
	recorder: Recorder;
	/** False from handing over a take until the owner asks it to listen again. */
	listening: boolean;
	/** Loudness last reported, in quarters; -1 before the first report of a take. */
	level: number;
}

/** Worker entry. */
function serve(heard: SignalQueue<Buffer>, news: SignalQueue<Buffer>, posted: Shared<number>): void {
	const hearing: Hearing = { news, posted, count: 0, recorder: createRecorder(), listening: false, level: -1 };
	try {
		const giggle = giggleSound(LISTEN_RATE);
		postHeader(hearing, GIGGLE, giggle.length, null, 0, 1, 0);
		postPieces(hearing, giggle, giggle.length);
		while (true) {
			const message = heard.pop();
			// PCM blocks have an even length, so an odd one is a request.
			if (message.length % 2 === 1) {
				rearm(hearing.recorder);
				hearing.listening = true;
			} else if (hearing.listening) {
				analyze(hearing, message);
			}
		}
	} catch (error) {
		// Reset and shutdown wake the blocked queue wait with an error: stop quietly.
	}
}

/** Queue one message for the owner; waits while the owner has eight unread. */
function post(hearing: Hearing, message: Buffer): void {
	hearing.news.push(message);
	hearing.count++;
	hearing.posted.write(hearing.count);
}

function notice(hearing: Hearing, kind: number, value: number): void {
	const message = Buffer.alloc(2);
	message[0] = kind;
	message[1] = value;
	post(hearing, message);
}

/** Detect speech chunk by chunk; a finished take is handed over at once. */
function analyze(hearing: Hearing, block: Buffer): void {
	const recorder = hearing.recorder;
	for (let offset = 0; offset < block.length; offset += CHUNK_BYTES) {
		const event = listen(recorder, block.subarray(offset, offset + CHUNK_BYTES));
		if (event === STARTED) {
			notice(hearing, SPEECH_STARTED, 0);
			hearing.level = -1;
		} else if (event === DISCARDED) {
			notice(hearing, SPEECH_DROPPED, 0);
		} else if (event === ENDED) {
			handOver(hearing);
			return;
		}
	}
	if (!recorder.recording) return;
	const level = Math.round(voiceLevel(recorder) * 4);
	if (level !== hearing.level) {
		hearing.level = level;
		notice(hearing, SPEECH_LEVEL, level);
	}
}

/** Send the take with its lip-sync envelope, then wait to be asked to listen again. */
function handOver(hearing: Hearing): void {
	const recorder = hearing.recorder;
	const bytes = recorder.keep - recorder.keep % 2;
	postHeader(hearing, TAKE, bytes, recorder.levels, Math.ceil(bytes / CHUNK_BYTES), gainFor(recorder.peak), boostFor(recorder.peak));
	postPieces(hearing, recorder.take, bytes);
	hearing.listening = false;
	rearm(recorder);
}

function postHeader(hearing: Hearing, kind: number, bytes: number, levels: Float32Array | null, chunks: number, gain: number, boost: number): void {
	const header = Buffer.alloc(SOUND_HEADER + chunks);
	header[0] = kind;
	header[1] = boost;
	header.writeUInt16LE(chunks, 2);
	header.writeUInt32LE(bytes, 4);
	if (levels !== null) {
		for (let chunk = 0; chunk < chunks; chunk++) header[SOUND_HEADER + chunk] = mouthFor(levels[chunk], gain);
	}
	post(hearing, header);
}

function postPieces(hearing: Hearing, pcm: Buffer, bytes: number): void {
	for (let sent = 0; sent < bytes; sent += BLOCK_BYTES) {
		post(hearing, pcm.subarray(sent, sent + BLOCK_BYTES < bytes ? sent + BLOCK_BYTES : bytes));
	}
}

/** Owner side: hand one microphone block to the ear without waiting; a full queue means the ear is behind. */
export function hear(ear: Ear, block: Buffer): void {
	try {
		ear.heard.push(block, 0);
	} catch (error) {
		ear.dropped++;
	}
}

/** Owner side: forget anything half heard and listen again, after the speaker was used. */
export function resumeEar(ear: Ear): void {
	ear.heard.push(Buffer.alloc(1), 200);
}

/** Owner side: the next message from the ear, or null when there is none yet. Never waits. */
export function nextNews(ear: Ear): Buffer | null {
	if (ear.taken >= ear.known) {
		ear.known = ear.posted.read();
		if (ear.taken >= ear.known) return null;
	}
	ear.taken++;
	return ear.news.pop(0);
}

function sleep(ms: number): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}

/** Owner side: wait for the next message, such as a sound's next piece. Polling keeps the face and touch running. */
export async function awaitNews(ear: Ear, stallMicros: number): Promise<Buffer> {
	const began = timer.getMicroseconds();
	while (true) {
		const news = nextNews(ear);
		if (news !== null) return news;
		if (ear.failed) throw new Error('The ear thread could not start');
		if (timer.getMicroseconds() - began > stallMicros) throw new Error('The ear thread stopped');
		await sleep(POLL_MS);
	}
}
