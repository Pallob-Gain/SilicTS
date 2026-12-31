// SilicTS voice assistant voice loop: tap to call, talk, hear the answer.
// Project license not selected.
// The loop runs on the main owner, which alone may use the audio device and the
// display. While the robot listens, every 128 ms microphone block goes to
// GPT-Live as it is recorded. GPT-Live streams its output all the time, as
// near-silence when it has nothing to say, so loudness tells speech apart:
// while listening the loop retains a short lead-in, and the first output loud
// enough to be speech mutes the session input and plays the reply from the
// ring that the receive loop fills. Once the output has stayed quiet for
// 700 ms and everything played, the loop drops its own echo and listens again.
// The board has no echo cancellation, so the robot never listens while it
// talks; the model hears silence until it is done, sent in place of the
// microphone so that the input stream never pauses.
// A call is billed for as long as it is open, so the robot hangs up once
// nobody has spoken for a while or the call reaches its time limit, and a tap
// on its face ends the call at any time.
import { openStream } from '@silicts/audio';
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
import { settings } from '../config';

/** Shows a status line under the face. */
export type Show = (text: string) => void;

/** Playing time of one microphone block. */
const BLOCK_MS = BLOCK_BYTES / 2 * 1000 / RATE;
/** Reply audio gathered before playback starts, to ride out network jitter: 320 ms. */
const JITTER_BYTES = 10240;
/** Slow delivery only. Reserve at most 2.56 s of PCM and wait at most 4 s. */
const SLOW_LEAD_BYTES = 81920;
const MAX_LEAD_MICROS = 4000000;
/** Keep the most recent 128 ms of quiet output so soft onsets survive detection. */
const LEAD_BYTES = BLOCK_BYTES;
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
/** Silent simulator pacing mirrors the board's 8 KiB stream queue plus 8 KiB of DMA. */
const QUEUE_MICROS = 512000;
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
	/** A local hang-up cancels even a pending write or drain. */
	stopping: Promise<void> | null;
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
	/** True from startup buffering until the speaker drains or is cancelled. */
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
		audio: null, stopping: null, show: () => {}, tapped: false, tap: createSignal(), joining: null, online: false, networkError: '',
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
	stopPlayback();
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

/** A remote finish still allows buffered speech to play. A local stop never does. */
function withinCall(): boolean {
	return !voice.tapped && timer.getMicroseconds() < voice.deadline;
}

function going(session: Call): boolean {
	return connected(session) && withinCall();
}

function stopPlayback(): void {
	const audio = voice.audio;
	if (voice.speaking && audio !== null && voice.stopping === null) voice.stopping = audio.close();
}

/** Reopen a cancelled stream on the next call, restoring the configured level. */
async function device(): Promise<AudioDevice> {
	const current = voice.audio;
	if (current !== null) return current;
	const audio = await openStream({ sampleRate: RATE, volume: int(settings.volume) });
	try {
		if (settings.gainDb > 0) await audio.setOutputGain(settings.gainDb);
	} catch (error) {
		await audio.close();
		throw error;
	}
	voice.audio = audio;
	return audio;
}

/** Open the codec, then serve calls forever; status text goes through `show`. */
export async function startVoice(show: Show): Promise<void> {
	voice.show = show;
	if (settings.wifi.ssid !== '') voice.joining = associate();
	try {
		await device();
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
		const audio = await device();
		// A tap while connecting cancels before a billed session opens.
		if (voice.tapped) throw new Error('Cancelled');
		show('Calling...');
		session = await dial(settings.server.ca !== '' ? settings.server.ca : openaiRoots, listener);
		voice.deadline = timer.getMicroseconds() + i64(settings.maxCallMs) * 1000;
		await talk(session, audio);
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
	while (withinCall()) {
		// A short answer and the session close can both arrive during a microphone read.
		if (!connected(session)) {
			if (buffered(session) >= 2) await reply(session, audio);
			break;
		}
		if (speechWaiting(session)) {
			await reply(session, audio);
			if (!going(session)) continue;
			// Drop the robot's own echo; a reply that starts meanwhile plays without unmuting.
			await settle(audio, session);
			if (!going(session) || speechWaiting(session)) continue;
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
		if (!going(session)) continue;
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
	} else if (timer.getMicroseconds() >= voice.deadline) {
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
 * Start promptly on a real-time stream. If the first window ran out and
 * samples are still arriving well below real time, reserve a longer run of
 * speech in the existing ring. Stop early at a pause in speech, on recovery
 * or when the source goes quiet. Nothing here consumes a sample.
 */
async function waitForLead(session: Call): Promise<void> {
	const initial = buffered(session);
	const began = timer.getMicroseconds();
	if (initial >= JITTER_BYTES) return;
	const window = audioMicros(JITTER_BYTES);
	// Count only new PCM, starting at the last packet before mute finished.
	// The retained quiet lead-in and time spent muting can hide a slow feed.
	const first = session.lastAudio > 0 && began - session.lastAudio < window ? session.lastAudio : began;
	let checked = 0;
	let quiet = 0;
	while (going(session)) {
		const size = buffered(session);
		const now = timer.getMicroseconds();
		const elapsed = now - began;
		const added = size - initial;
		const caughtUp = added > 0 && audioMicros(added) * 5 >= (session.lastAudio - first) * 4;
		if (size >= SLOW_LEAD_BYTES || elapsed >= MAX_LEAD_MICROS) return;
		let remaining = window - elapsed;
		if (remaining > 0) {
			if (size >= JITTER_BYTES && caughtUp) return;
		} else {
			if (added <= 0 || caughtUp) return;
			const idle = now - session.lastAudio;
			if (idle >= window) return;
			remaining = window - idle;
			if (remaining > MAX_LEAD_MICROS - elapsed) remaining = MAX_LEAD_MICROS - elapsed;
			// A short answer should not wait for seconds of trailing silence.
			while (checked + CHUNK_BYTES <= size) {
				const part = nextAudio(session, CHUNK_BYTES, checked);
				if (level(part, 0, part.length) >= SPEECH_LEVEL) quiet = 0;
				else quiet += part.length;
				checked += part.length;
			}
			if (quiet >= 8 * CHUNK_BYTES) return;
		}
		await pause(session.audio, remaining > 100000 ? 100 : int((remaining + 999) / 1000));
	}
}

/** Play reply audio as it arrives, with the mouth following its loudness. */
async function reply(session: Call, audio: AudioDevice): Promise<void> {
	await mute(session, true);
	const left = voice.deadline - timer.getMicroseconds();
	if (voice.tapped || left <= 0) return;
	// Put mute ahead of the first silent frame on the WebSocket write queue.
	if (connected(session)) silence(session, true);
	voice.speaking = true;
	pose.mood = SPEAKING;
	pose.level = 0;
	const timeout = setTimeout(stopPlayback, int((left + 999) / 1000));
	try {
		session.maxDispatch = 0;
		const start = timer.getMicroseconds();
		await waitForLead(session);
		if (!withinCall()) return;
		const envelope = voice.envelope;
		envelope.fill(0);
		pose.envelope = envelope;
		pose.blocks = 0;
		await playReply(session, audio, timer.getMicroseconds() - start);
	} catch (error) {
		// Closing the device deliberately rejects pending I/O.
		if (voice.stopping === null) {
			stopPlayback();
			throw error;
		}
	} finally {
		clearTimeout(timeout);
		if (!withinCall()) stopPlayback();
		pose.started = 0;
		voice.speaking = false;
		const stopping = voice.stopping;
		if (stopping !== null) {
			voice.stopping = null;
			await stopping;
			voice.audio = null;
		}
	}
}

async function playReply(session: Call, audio: AudioDevice, lead: i64 = 0): Promise<void> {
	let written = 0;
	let baseline: i64 = 0;
	let queuedUntil: i64 = 0;
	let starts = 0;
	let emptySince: i64 = 0;
	let maxEmpty: i64 = 0;
	let maxWrite: i64 = 0;
	let lastGap: i64 = 0;
	let emptyGaps = 0;
	let recoveries = 0;
	// Bytes of quiet output written since the last speech.
	let quiet = 0;
	let spoken = 0;
	const began = timer.getMicroseconds();
	while (withinCall()) {
		const live = connected(session);
		if (live && quiet >= QUIET_BYTES) {
			// The robot stopped talking: play out the queue, unless it goes on.
			if (speechWaiting(session)) {
				quiet = 0;
			} else {
				if (timer.getMicroseconds() >= queuedUntil) break;
				await pause(session.audio, 50);
				continue;
			}
		}
		if (buffered(session) < 2) {
			const now = timer.getMicroseconds();
			if (!live && !audio.simulated) break;
			if (now >= queuedUntil && (!live || now - session.lastAudio >= HANGOVER_MICROS)) break;
			if (emptySince === 0) emptySince = now;
			await pause(session.audio, 100);
			continue;
		}
		let now = timer.getMicroseconds();
		if (emptySince !== 0) {
			if (now - emptySince > maxEmpty) maxEmpty = now - emptySince;
			emptySince = 0;
			if (written > 0 && now > queuedUntil) {
				emptyGaps++;
				// Resume a single late packet immediately. Two misses in a short
				// interval mean the producer is behind. Rebuild a lead once,
				// before taking a view of the ring, and keep all queued samples.
				if (live && lastGap !== 0 && now - lastGap < 2000000 && buffered(session) < JITTER_BYTES) {
					recoveries++;
					pose.started = 0;
					await waitForLead(session);
					if (!withinCall()) break;
					now = timer.getMicroseconds();
					lastGap = 0;
				} else {
					lastGap = now;
				}
			}
		}
		const piece = nextAudio(session, BLOCK_BYTES);
		const size = piece.length;
		const accepted = await audio.write(piece);
		const writeTime = timer.getMicroseconds() - now;
		if (writeTime > maxWrite) maxWrite = writeTime;
		if (accepted < 2 || accepted % 2 !== 0 || accepted > size) throw new Error('Invalid PCM write progress');
		// Account only for the accepted prefix. The rest stays in the ring for
		// the next write, and must not move the mouth or end a quiet turn early.
		if (follow(piece, written, accepted) >= SPEECH_LEVEL) {
			quiet = 0;
			spoken += accepted;
		} else {
			quiet += accepted;
		}
		if (written === 0 || now > queuedUntil) {
			baseline = now - audioMicros(written);
			pose.started = baseline > 0 ? baseline : 1;
			starts++;
		}
		consume(session, accepted);
		written += accepted;
		queuedUntil = baseline + audioMicros(written);
		if (audio.simulated) {
			const ahead = queuedUntil - timer.getMicroseconds() - QUEUE_MICROS;
			if (ahead > 0) await sleep(int((ahead + 999) / 1000));
		}
	}
	if (written > 0 && withinCall()) await audio.drain(3000);
	reportPlayback(written, spoken, began, starts);
	reportTiming(session, lead, emptyGaps, recoveries, maxEmpty, maxWrite);
}

function reportTiming(session: Call, lead: i64, emptyGaps: int, recoveries: int, maxEmpty: i64, maxWrite: i64): void {
	console.log('Reply timing: lead', lead / 1000, 'ms, empty gaps', emptyGaps, 'refills', recoveries,
		'max ms empty/dispatch/write', maxEmpty / 1000, session.maxDispatch / 1000, maxWrite / 1000);
}

function reportPlayback(written: int, spoken: int, began: i64, starts: int): void {
	// Estimate gaps from the submission clock. Native diagnostics measure the stream separately.
	const spokenMs: i64 = (audioMicros(spoken) + 500) / 1000;
	console.log('Reply:', (audioMicros(written) + 500) / 1000, 'ms of audio (' + spokenMs,
		'ms with speech) in', (timer.getMicroseconds() - began + 500) / 1000, 'ms,', starts > 0 ? starts - 1 : 0, 'underruns');
}

/**
 * Follow only the accepted prefix, starting `offset` bytes into the reply.
 * Record the mouth opening every 32 ms and return the loudest chunk's level.
 */
function follow(piece: Buffer, offset: int, accepted: int): f32 {
	const envelope = voice.envelope;
	const end = offset + accepted;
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

/**
 * Detect speech without clipping its onset. Scan past quiet samples, including
 * across ring wrap, and retain at most LEAD_BYTES before speech while listening.
 * During playback only look ahead. Never skip soft audio between words.
 */
function speechWaiting(session: Call): boolean {
	let quiet = session.checked;
	let found = false;
	while (!found && buffered(session) - quiet >= 2) {
		const piece = nextAudio(session, BLOCK_BYTES, quiet);
		for (let at = 0; at < piece.length; at += CHUNK_BYTES) {
			const bytes = at + CHUNK_BYTES < piece.length ? CHUNK_BYTES : piece.length - at;
			if (level(piece, at, bytes) >= SPEECH_LEVEL) {
				found = true;
				break;
			}
			quiet += bytes;
		}
	}
	if (!voice.speaking && quiet > LEAD_BYTES) {
		consume(session, quiet - LEAD_BYTES);
		quiet = LEAD_BYTES;
	}
	session.checked = quiet;
	return found;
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
