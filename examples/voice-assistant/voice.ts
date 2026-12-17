// SilicTS voice assistant voice loop: tap to call, talk, hear the answer.
// Project license not selected.
// The loop runs on the main owner, which alone may use the audio device and the
// display. While the robot listens, every 128 ms microphone block goes to
// GPT-Live as it is recorded. GPT-Live streams its output all the time, as
// near-silence when it has nothing to say, so loudness tells speech apart:
// while listening the loop drops quiet output, and the first output loud
// enough to be speech mutes the session input and plays the reply from the
// ring that the receive loop fills. Once the output has stayed quiet for
// 700 ms and everything played, the loop drops its own echo and listens again.
// The board has no echo cancellation, so the robot never listens while it
// talks; the model hears silence until it is done, sent in place of the
// microphone so that the input stream never pauses.
// A call is billed for as long as it is open, so the robot hangs up once
// nobody has spoken for a while or the call reaches its time limit, and a tap
// on its face ends the call at any time.
import { open } from '@silicts/audio';
import type { AudioDevice } from '@silicts/audio';
import * as wifi from '@silicts/wifi';
import { timer } from '@silicts/system';
import { pose, IDLE, HEARING, THINKING, SPEAKING, HAPPY, SLEEPY } from './face';
import { RATE, BLOCK_BYTES, CHUNK_BYTES, level, mouth, hearing } from './sound';
import { dial, connected, endReason, sendAudio, silence, flushed, mute, hangUp, buffered, nextAudio, consume, discard,
	createSignal, pause, raise, errorText } from './live';
import type { Call, Listener, Signal } from './live';
import { clockIsSet, sync } from '@silicts/sntp';
import { openaiRoots } from './openai-ca';
import { settings } from './config';

/** Shows a status line under the face. */
export type Show = (text: string) => void;

/** Playing time of one microphone block. */
const BLOCK_MS = BLOCK_BYTES / 2 * 1000 / RATE;
/** Reply audio gathered before playback starts, to ride out network jitter: 320 ms. */
const JITTER_BYTES = 10240;
/**
 * Most reply audio gathered before playback resumes after it ran dry: 2 s. Each
 * underrun doubles the amount, so a reply that arrives slower than it plays
 * pauses a few times instead of stuttering.
 */
const MAX_GATHER_BYTES = 65536;
/** Longest wait to gather audio after playback ran dry; quiet output after the words ends it too. */
const GATHER_WAIT_MICROS = 1500000;
/**
 * A reply has ended once its output stayed quiet, or no output arrived, for
 * this long and everything queued has played.
 */
const HANGOVER_MICROS = 700000;
/** Playing time in microseconds for a byte offset in 16-bit mono audio. */
function audioMicros(bytes: int): i64 {
	return i64(bytes) * 1000000 / (RATE * 2);
}
/** HANGOVER_MICROS of output audio. */
const QUIET_BYTES = int(i64(HANGOVER_MICROS) * (RATE * 2) / 1000000);
/**
 * Output loudness, as level() measures it, from which a 32 ms chunk counts as
 * speech. GPT-Live's quiet output stays far below; spoken words reach thousands.
 */
const SPEECH_LEVEL = 150;
/** Lip-sync entries for one reply: 32 ms each, about four minutes. */
const ENVELOPE_CHUNKS = 8192;
/** The silent simulator pretends the codec holds this much queued audio, as the board's DMA does. */
const QUEUE_MICROS = 256000;
/** Quiet after the user's words before the face looks thoughtful. */
const PONDER_MICROS = 700000;
/**
 * A microphone read that starts this long after the previous one ended has
 * lost sound: the codec's DMA buffer holds 256 ms.
 */
const LATE_MICROS = 300000;
/** Idle time before the robot dozes off between calls. */
const DOZE_MICROS = 60000000;
/** Characters of conversation shown under the face: about two lines. */
const LINE_CHARS = 84;
const READY_TEXT = 'Tap me to talk';
const NOBODY = 0;
const USER = 1;
const ROBOT = 2;

interface Voice {
	audio: AudioDevice | null;
	show: Show;
	/** Set by a tap on the face; `tap` wakes the loop waiting for one. */
	tapped: boolean;
	tap: Signal;
	/** Wi-Fi association: running, done, and the last failure. */
	joining: Promise<void> | null;
	online: boolean;
	networkError: string;
	/** The conversation line under the face and whose words it holds: NOBODY, USER or ROBOT. */
	line: string;
	speaker: int;
	/** True while a reply plays; the line then follows the robot's words. */
	speaking: boolean;
	/** A short reason to show when the call ends; empty for the server's own. */
	reason: string;
	/** Monotonic microseconds when the current call reaches its time limit. */
	deadline: i64;
	envelope: Buffer;
}

// Module objects come from factories: startup keeps only their references.
function createVoice(): Voice {
	return {
		audio: null, show: () => {}, tapped: false, tap: createSignal(), joining: null, online: false, networkError: '',
		line: '', speaker: NOBODY, speaking: false, reason: '', deadline: 0, envelope: Buffer.alloc(ENVELOPE_CHUNKS),
	};
}
const voice = createVoice();

function createListener(): Listener {
	return {
		transcript: (user: boolean, text: string) => {
			const speaker = user ? USER : ROBOT;
			if (speaker !== voice.speaker) {
				voice.line = '';
				voice.speaker = speaker;
			}
			voice.line = tail(voice.line + text);
			voice.show(user ? 'You: ' + voice.line : voice.line);
		},
		notice: (text: string) => {
			voice.show(shorten(text));
		},
	};
}
const listener = createListener();

/** A tap calls the robot, or hangs up while it is on a call. */
export function tap(): void {
	voice.tapped = true;
	raise(voice.tap);
}

function sleep(ms: int): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}

/** The last words of `text` that fit under the face. */
function tail(text: string): string {
	const count = text.length;
	if (count <= LINE_CHARS) return text;
	const cut = text.substring(count - LINE_CHARS);
	const space = cut.indexOf(' ');
	return space >= 0 && space < 16 ? cut.substring(space + 1) : cut;
}

function shorten(text: string): string {
	return text.length <= LINE_CHARS ? text : text.substring(0, LINE_CHARS - 3) + '...';
}

/** True while the call may go on: neither tapped away nor past its time limit. */
function going(session: Call): boolean {
	return connected(session) && !voice.tapped && timer.getMicroseconds() < voice.deadline;
}

function device(): AudioDevice {
	const audio = voice.audio;
	if (audio === null) throw new Error('The audio device is closed');
	return audio;
}

/** Open the codec, then serve calls forever; status text goes through `show`. */
export async function startVoice(show: Show): Promise<void> {
	voice.show = show;
	if (settings.wifi.ssid !== '') voice.joining = associate();
	try {
		const audio = await open({ sampleRate: RATE, volume: int(settings.volume) });
		voice.audio = audio;
		if (settings.gainDb > 0) await audio.setOutputGain(settings.gainDb);
	} catch (error) {
		pose.mood = SLEEPY;
		show('No audio device');
		return;
	}
	while (true) {
		await waitForTap();
		try {
			await call();
		} catch (error) {
			// call() handles its own failures; this keeps one surprise from ending the robot.
			console.log('Call loop failed:', errorText(error));
		}
	}
}

async function waitForTap(): Promise<void> {
	pose.mood = IDLE;
	pose.level = 0;
	voice.show(READY_TEXT);
	voice.tapped = false;
	const since = timer.getMicroseconds();
	while (!voice.tapped) {
		await pause(voice.tap, 5000);
		if (pose.mood === IDLE && timer.getMicroseconds() - since > DOZE_MICROS) {
			pose.mood = SLEEPY;
			voice.show('Zzz... ' + READY_TEXT.toLowerCase());
		}
	}
	voice.tapped = false;
}

/** Associate with the configured network; the first call waits for it. */
async function associate(): Promise<void> {
	try {
		await wifi.connect({ ssid: settings.wifi.ssid, password: settings.wifi.password, timeoutMs: 20000, powerSave: 'none' });
		voice.online = true;
		console.log('Wi-Fi connected');
	} catch (error) {
		voice.networkError = errorText(error);
		console.log('Wi-Fi failed:', voice.networkError);
	}
}

async function network(): Promise<void> {
	if (settings.wifi.ssid === '') return;
	const joining = voice.joining;
	if (joining !== null) await joining;
	if (!voice.online) {
		voice.show('Joining Wi-Fi...');
		const association = associate();
		voice.joining = association;
		await association;
	}
	if (!voice.online) throw new Error('Wi-Fi: ' + voice.networkError);
}

/** One call, from dialing to hanging up. Never throws. */
async function call(): Promise<void> {
	const show = voice.show;
	if (settings.openai.apiKey === '') {
		pose.mood = SLEEPY;
		show('Put an OpenAI API key in config.ts');
		await sleep(3000);
		return;
	}
	pose.mood = THINKING;
	pose.level = 0;
	voice.reason = '';
	voice.line = '';
	voice.speaker = NOBODY;
	let session: Call | null = null;
	try {
		show('Connecting...');
		await network();
		if (!clockIsSet()) {
			show('Checking the date...');
			await sync(settings.ntpServer);
		}
		// A tap while connecting cancels before a billed session opens.
		if (voice.tapped) throw new Error('Cancelled');
		show('Calling...');
		session = await dial(settings.server.ca !== '' ? settings.server.ca : openaiRoots, listener);
		voice.deadline = timer.getMicroseconds() + i64(settings.maxCallMs) * 1000;
		await talk(session, device());
	} catch (error) {
		voice.reason = shorten(errorText(error));
		console.log('Call failed:', voice.reason);
	}
	voice.speaking = false;
	pose.started = 0;
	if (session !== null) {
		discard(session);
		await hangUp(session);
		if (voice.reason === '') voice.reason = shorten(endReason(session));
	}
	pose.mood = session !== null ? HAPPY : SLEEPY;
	show(voice.reason !== '' ? voice.reason : 'Bye!');
	await sleep(2500);
}

/**
 * Listen and stream the microphone until the robot has something to say, let
 * it speak, and repeat until the call ends, the user taps or nobody talks for
 * a while.
 */
async function talk(session: Call, audio: AudioDevice): Promise<void> {
	// Silence stands in for the codec's start-up, which settle() discards.
	silence(session, true);
	await settle(audio, session);
	let active = timer.getMicroseconds();
	let loudAt: i64 = 0;
	let spoke = false;
	let lastRead: i64 = 0;
	let late = 0;
	let loudest: f32 = 0;
	let heard = 0;
	listen();
	while (going(session)) {
		if (speechWaiting(session)) {
			silence(session, true);
			await reply(session, audio);
			if (!going(session)) break;
			// Drop the robot's own echo; a reply that starts meanwhile plays without unmuting.
			await settle(audio, session);
			if (speechWaiting(session)) continue;
			await mute(session, false);
			active = timer.getMicroseconds();
			spoke = false;
			lastRead = 0;
			// The robot's words stay on screen; the next words start a new line.
			voice.speaker = NOBODY;
			listen();
			continue;
		}
		silence(session, false);
		const block = await audio.read(BLOCK_BYTES, 2000);
		if (audio.simulated) await sleep(BLOCK_MS);
		const now = timer.getMicroseconds();
		if (lastRead !== 0 && now - lastRead > LATE_MICROS + BLOCK_MS * 1000) late++;
		lastRead = now;
		const raw = block.length >= 2 ? level(block, 0, block.length) : 0;
		if (block.length >= 2) heard++;
		if (raw > loudest) loudest = raw;
		const loudness = hearing(raw);
		pose.level = loudness;
		if (loudness > 0) {
			loudAt = now;
			spoke = true;
		}
		// Only words the model heard and its answers count as activity: background
		// noise near the microphone, or the quiet output GPT-Live streams between
		// answers, must not keep a billed call open. Each answer restarts the clock.
		if (session.lastHeard > active) active = session.lastHeard;
		pose.mood = spoke && now - loudAt > PONDER_MICROS ? THINKING : HEARING;
		if (now - active > settings.hangUpAfterMs * 1000) {
			voice.reason = 'Hung up after a quiet while';
			break;
		}
		// A reply that began during the read gets the microphone muted instead.
		if (block.length < 2 || speechWaiting(session)) continue;
		sendAudio(session, block);
	}
	if (voice.tapped) {
		voice.tapped = false;
		voice.reason = 'Bye!';
	} else if (connected(session) && timer.getMicroseconds() >= voice.deadline) {
		voice.reason = 'Call time limit reached';
	}
	silence(session, false);
	await flushed(session);
	// Above 40 counts as sound; a silent or unplugged microphone stays near 0.
	console.log('Microphone:', heard, 'blocks heard (' + Math.round(f32(heard) * BLOCK_MS / 100) / 10 + ' s), loudest level', Math.round(loudest),
		late > 0 ? '; fell behind ' + late + ' times and lost sound' : '');
}

function listen(): void {
	voice.speaking = false;
	pose.mood = HEARING;
	pose.level = 0;
	if (voice.line === '') voice.show('Listening...');
}

/**
 * Play reply audio as it streams in, with the mouth following its loudness.
 * Returns once the output stayed quiet, or none arrived, for HANGOVER_MICROS
 * and everything written has played.
 */
async function reply(session: Call, audio: AudioDevice): Promise<void> {
	await mute(session, true);
	voice.speaking = true;
	pose.mood = SPEAKING;
	pose.level = 0;
	while (going(session) && buffered(session) < JITTER_BYTES && timer.getMicroseconds() - session.lastAudio < HANGOVER_MICROS) {
		await pause(session.audio, 100);
	}
	const envelope = voice.envelope;
	envelope.fill(0);
	pose.envelope = envelope;
	pose.blocks = 0;
	await playReply(session, audio);
}

async function playReply(session: Call, audio: AudioDevice): Promise<void> {
	let written = 0;
	let baseline: i64 = 0;
	let queuedUntil: i64 = 0;
	let starts = 0;
	// Bytes of quiet output written since the last speech.
	let quiet = 0;
	let spoken = 0;
	let gather = JITTER_BYTES;
	// When playback last ran dry, or 0 while it plays.
	let dryAt: i64 = 0;
	const began = timer.getMicroseconds();
	while (going(session)) {
		if (quiet >= QUIET_BYTES) {
			// The robot stopped talking: play out the queue, unless it goes on.
			if (speechWaiting(session)) {
				quiet = 0;
			} else {
				if (timer.getMicroseconds() >= queuedUntil) break;
				await pause(session.audio, 50);
				continue;
			}
		}
		const ready = timer.getMicroseconds();
		if (written > 0 && ready >= queuedUntil && buffered(session) < gather) {
			// Playback ran dry: gather more before resuming, for a while, unless the reply stopped arriving.
			if (dryAt === 0) dryAt = ready;
			if (ready - dryAt < GATHER_WAIT_MICROS && ready - session.lastAudio < HANGOVER_MICROS) {
				await pause(session.audio, 100);
				continue;
			}
		}
		dryAt = 0;
		const piece = nextAudio(session, BLOCK_BYTES);
		const size = piece.length;
		if (size === 0) {
			const now = timer.getMicroseconds();
			if (now - session.lastAudio >= HANGOVER_MICROS && now >= queuedUntil) break;
			await pause(session.audio, 100);
			continue;
		}
		// One loudness pass per piece serves both the mouth and the end of the reply.
		if (follow(piece, written) >= SPEECH_LEVEL) {
			quiet = 0;
			spoken += size;
		} else {
			quiet += size;
		}
		const now = timer.getMicroseconds();
		if (now >= queuedUntil) {
			// The codec ran dry or has not started: this byte plays now.
			baseline = now - audioMicros(written);
			pose.started = baseline > 0 ? baseline : 1;
			queuedUntil = now;
			starts++;
			if (starts > 1 && gather < MAX_GATHER_BYTES) gather *= 2;
		}
		const accepted = await audio.write(piece);
		if (accepted < 2 || accepted % 2 !== 0 || accepted > size) throw new Error('Invalid PCM write progress');
		consume(session, accepted);
		written += accepted;
		queuedUntil = baseline + audioMicros(written);
		if (audio.simulated) {
			const ahead = queuedUntil - timer.getMicroseconds() - QUEUE_MICROS;
			if (ahead > 0) await sleep(int((ahead + 999) / 1000));
		}
	}
	if (going(session)) await audio.drain(3000);
	pose.started = 0;
	voice.speaking = false;
	reportPlayback(written, spoken, began, starts);
}

function reportPlayback(written: int, spoken: int, began: i64, starts: int): void {
	// Underruns are the starts after the first: the network fell behind playback.
	const spokenMs: i64 = (audioMicros(spoken) + 500) / 1000;
	console.log('Reply:', (audioMicros(written) + 500) / 1000, 'ms of audio (' + spokenMs,
		'ms with speech) in', (timer.getMicroseconds() - began + 500) / 1000, 'ms,', starts > 0 ? starts - 1 : 0, 'underruns');
}

/**
 * Record the mouth opening for each 32 ms chunk of `piece`, which starts
 * `offset` bytes into the reply, and return the loudest chunk's level.
 */
function follow(piece: Buffer, offset: int): f32 {
	const envelope = voice.envelope;
	const end = offset + piece.length;
	let loudest: f32 = 0;
	let chunk = offset / CHUNK_BYTES;
	while (chunk * CHUNK_BYTES < end) {
		const first = chunk * CHUNK_BYTES > offset ? chunk * CHUNK_BYTES : offset;
		const last = (chunk + 1) * CHUNK_BYTES < end ? (chunk + 1) * CHUNK_BYTES : end;
		const loudness = level(piece, first - offset, last - first);
		if (loudness > loudest) loudest = loudness;
		// Past the envelope's end the mouth rests, but loudness still counts.
		if (chunk < ENVELOPE_CHUNKS) {
			const opening = mouth(loudness);
			if (opening > envelope[chunk]) envelope[chunk] = u8(opening);
		}
		chunk++;
	}
	// pose.blocks never counts entries the envelope lacks.
	const blocks = chunk < ENVELOPE_CHUNKS ? chunk : ENVELOPE_CHUNKS;
	if (blocks > pose.blocks) pose.blocks = blocks;
	return loudest;
}

/** True when some 32 ms chunk of `pcm` is loud enough to be speech. */
function audible(pcm: Buffer): boolean {
	for (let at = 0; at < pcm.length; at += CHUNK_BYTES) {
		const end = at + CHUNK_BYTES < pcm.length ? at + CHUNK_BYTES : pcm.length;
		if (level(pcm, at, end - at) >= SPEECH_LEVEL) return true;
	}
	return false;
}

/**
 * True when the robot has something to say. Drops the quiet output in front of
 * the first piece with speech in it, so silence never builds up in the ring.
 */
function speechWaiting(session: Call): boolean {
	while (buffered(session) > 0) {
		const piece = nextAudio(session, BLOCK_BYTES);
		if (piece.length === 0) return false;
		if (audible(piece)) return true;
		consume(session, piece.length);
	}
	return false;
}

/**
 * Discard microphone input buffered while the speaker played (it holds the
 * robot's own voice) and the codec's start-up, until reads wait for live audio.
 * Stops early when the robot has more to say.
 */
async function settle(audio: AudioDevice, session: Call): Promise<void> {
	const began = timer.getMicroseconds();
	while (going(session) && !speechWaiting(session)) {
		const before = timer.getMicroseconds();
		await audio.read(BLOCK_BYTES, 2000);
		if (audio.simulated) await sleep(BLOCK_MS);
		const now = timer.getMicroseconds();
		if (now - began >= 3000000) return;
		if (now - began >= 350000 && now - before >= 48000) return;
	}
}
