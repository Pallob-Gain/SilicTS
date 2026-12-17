// SilicTS echo bot voice loop: listen through the microphone, then replay what was
// heard at the rate it was recorded while the face follows along. Project license
// not selected.
// This loop runs on the main owner, which alone may use the audio device and the
// display. It only moves bytes: each block it reads goes to the ear worker thread
// (worker.ts), which does all the analysis, and finished takes come back in pieces.
// On the board an awaited async call costs about 3 ms and every audio read or
// write already makes one inside the SDK, so the loops that feed the codec do as
// little else as possible: a reply arrives whole before it plays.
// Audio is half-duplex: the board has no echo cancellation, so the robot does not
// listen while it talks and discards its own echo before listening again.
import { open } from '@silicts/audio';
import type { AudioDevice } from '@silicts/audio';
import { timer } from '@silicts/system';
import { pose, IDLE, HEARING, THINKING, SPEAKING, HAPPY, SLEEPY } from './face';
import { syntheticSpeech, LISTEN_RATE, VOLUME, BLOCK_BYTES } from './echo';
import { startEar, hear, resumeEar, nextNews, awaitNews, STALL_MICROS,
	SPEECH_STARTED, SPEECH_LEVEL, SPEECH_DROPPED, TAKE, GIGGLE, SOUND_HEADER } from './worker';
import type { Ear } from './worker';

/** Shows a status line under the face. */
export type Show = (text: string) => void;

/** Microseconds without speech before the robot dozes off. */
const DOZE_AFTER = 45000000;
/** Shortest "Hmm..." before a reply, collecting the take included. */
const THINK_MICROS = 350000;
/** A new mood redraws the whole face, the slowest frame; it is done before sound starts. */
const POSE_MS = 250;
/** Playing time of one microphone block at the listening rate. */
const BLOCK_MS = BLOCK_BYTES / 2 * 1000 / LISTEN_RATE;
/** The ear synthesizes the giggle before it listens; allow a slow board that long. */
const WAKE_MICROS = 30000000;
/** Silent-simulator demo: blocks before the first synthetic phrase and between phrases. */
const DEMO_FIRST = 16;
const DEMO_GAP = 40;

interface Voice {
	/** The open codec; it stays open at the listening rate. */
	audio: AudioDevice | null;
	/** True while the ear is recording an utterance. */
	hearing: boolean;
	/** Set by a tap on the face; served when not recording. */
	pet: boolean;
	giggle: Buffer | null;
	/** Silent-simulator phrase, its read position and the blocks until it plays. */
	demo: Buffer | null;
	demoCursor: int;
	demoWait: int;
}

// Module objects come from factories: startup keeps only their references.
function createVoice(): Voice {
	return { audio: null, hearing: false, pet: false, giggle: null, demo: null, demoCursor: 0, demoWait: DEMO_FIRST };
}
const voice = createVoice();

/** Ask for a giggle; the voice loop plays it as soon as it is not recording. */
export function pet(): void {
	voice.pet = true;
}

function sleep(ms: int): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}

function device(): AudioDevice {
	const audio = voice.audio;
	if (audio === null) throw new Error('The audio device is closed');
	return audio;
}

/**
 * Queue a whole sound in writes of up to 4096 bytes; a partial native write
 * keeps the remaining bytes. Silent simulation pretends that the sound takes its
 * real playing time.
 */
async function playAll(audio: AudioDevice, pcm: Buffer): Promise<void> {
	let offset = 0;
	while (offset < pcm.length) {
		const end = offset + BLOCK_BYTES < pcm.length ? offset + BLOCK_BYTES : pcm.length;
		const accepted = await audio.write(pcm.subarray(offset, end));
		if (accepted < 2 || accepted % 2 !== 0 || accepted > end - offset) throw new Error('Invalid PCM write progress');
		offset += accepted;
	}
	if (audio.simulated) await sleep(int((i64(pcm.length) * 500 + audio.sampleRate / 2) / audio.sampleRate));
}

/**
 * The silent simulator has no microphone and no real-time pacing, so it paces
 * the reads and substitutes a synthetic phrase every few seconds to show the
 * whole listen-and-reply cycle.
 */
async function simulate(block: Buffer): Promise<Buffer> {
	await sleep(BLOCK_MS);
	if (voice.demoWait > 0) {
		voice.demoWait--;
		return block;
	}
	let clip = voice.demo;
	if (clip === null) {
		clip = syntheticSpeech(LISTEN_RATE);
		voice.demo = clip;
	}
	const piece = clip.subarray(voice.demoCursor, voice.demoCursor + BLOCK_BYTES);
	voice.demoCursor += BLOCK_BYTES;
	if (voice.demoCursor >= clip.length) {
		voice.demoCursor = 0;
		voice.demoWait = DEMO_GAP;
	}
	return piece;
}

/**
 * Discard microphone input buffered while the speaker played (it holds the
 * robot's own voice) and the codec's start-up, until reads wait for live audio.
 */
async function settle(audio: AudioDevice): Promise<void> {
	const began = timer.getMicroseconds();
	while (true) {
		const before = timer.getMicroseconds();
		if (audio.simulated) await sleep(BLOCK_MS);
		await audio.read(BLOCK_BYTES, 2000);
		const now = timer.getMicroseconds();
		if (now - began >= 3000000) return;
		if (now - began >= 350000 && now - before >= 48000) return;
	}
}

function ready(show: Show): void {
	voice.hearing = false;
	pose.mood = IDLE;
	pose.level = 0;
	show('Say something!');
}

/** After the speaker was used: drop its echo, then let the ear listen again. */
async function listenAgain(ear: Ear, show: Show): Promise<void> {
	await settle(device());
	resumeEar(ear);
	ready(show);
}

/** Collect a sound's PCM pieces after its header. */
async function receive(ear: Ear, header: Buffer): Promise<Buffer> {
	const sound = Buffer.alloc(int(header.readUInt32LE(4)));
	let got = 0;
	while (got < sound.length) got += (await awaitNews(ear, STALL_MICROS)).copy(sound, got);
	return sound;
}

/**
 * Think while the whole take arrives, then replay it at full volume, raised by
 * the take's boost, while the mouth follows its envelope.
 */
async function reply(ear: Ear, header: Buffer, show: Show): Promise<void> {
	voice.hearing = false;
	pose.mood = THINKING;
	pose.level = 0;
	show('Hmm...');
	const began = timer.getMicroseconds();
	const take = await receive(ear, header);
	const audio = device();
	const rest = int((THINK_MICROS - (timer.getMicroseconds() - began) + 999) / 1000);
	if (rest > 0) await sleep(rest);
	pose.envelope = header.subarray(SOUND_HEADER);
	pose.blocks = header.readUInt16LE(2);
	pose.mood = SPEAKING;
	show('');
	await sleep(POSE_MS);
	const boost = header[1];
	if (boost > 0) await audio.setOutputGain(boost);
	pose.started = timer.getMicroseconds();
	await playAll(audio, take);
	await audio.drain(3000);
	pose.started = 0;
	if (boost > 0) await audio.setOutputGain(0);
	pose.mood = HAPPY;
	await sleep(500);
	await listenAgain(ear, show);
}

async function giggle(ear: Ear, show: Show): Promise<void> {
	const sound = voice.giggle;
	if (sound === null) return;
	pose.mood = HAPPY;
	show('Hehe!');
	await sleep(POSE_MS);
	const audio = device();
	await playAll(audio, sound);
	await audio.drain(3000);
	await sleep(500);
	await listenAgain(ear, show);
}

async function converse(ear: Ear, show: Show): Promise<void> {
	let quietSince = timer.getMicroseconds();
	while (true) {
		if (voice.pet && !voice.hearing) {
			voice.pet = false;
			await giggle(ear, show);
			quietSince = timer.getMicroseconds();
			continue;
		}
		// One 128 ms microphone block straight to the ear.
		const audio = device();
		let block = await audio.read(BLOCK_BYTES, 2000);
		if (audio.simulated) block = await simulate(block);
		hear(ear, block);
		let news = nextNews(ear);
		while (news !== null) {
			const kind = news[0];
			if (kind === TAKE) {
				// The ear sends nothing more until it is asked to listen again.
				await reply(ear, news, show);
				quietSince = timer.getMicroseconds();
				break;
			}
			if (kind === SPEECH_STARTED) {
				voice.hearing = true;
				pose.mood = HEARING;
				show('Listening...');
			} else if (kind === SPEECH_LEVEL) {
				pose.level = f32(news[1]) / 4;
			} else if (kind === SPEECH_DROPPED) {
				ready(show);
				quietSince = timer.getMicroseconds();
			}
			news = nextNews(ear);
		}
		if (pose.mood === IDLE && timer.getMicroseconds() - quietSince > DOZE_AFTER) {
			pose.mood = SLEEPY;
			show('Zzz... say something');
		}
	}
}

/** Start the ear, open the codec and keep listening and replying; status text goes through `show`. */
export async function startVoice(show: Show): Promise<void> {
	// The ear's stack must be allocated before the codec takes internal RAM.
	const ear = startEar();
	try {
		voice.audio = await open({ sampleRate: LISTEN_RATE, volume: int(VOLUME) });
	} catch (error) {
		pose.mood = SLEEPY;
		show('No audio device');
		return;
	}
	try {
		const header = await awaitNews(ear, WAKE_MICROS);
		if (header[0] !== GIGGLE) throw new Error('The ear must send its giggle first');
		voice.giggle = await receive(ear, header);
		await listenAgain(ear, show);
		await converse(ear, show);
	} catch (error) {
		pose.mood = SLEEPY;
		show(ear.failed ? 'No memory for the ear thread' : 'Audio stopped');
		const audio: AudioDevice | null = voice.audio;
		voice.audio = null;
		if (audio !== null) await audio.close();
	}
}
