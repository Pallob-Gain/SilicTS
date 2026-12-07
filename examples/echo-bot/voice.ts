// SilicTS echo bot voice loop: listen through the microphone, then replay what was
// heard pitched up while the face follows along. Project license not selected.
// Audio is half-duplex: the board has no echo cancellation, so the robot does not
// listen while it talks and discards its own echo before listening again.
import { open } from '@silicts/audio';
import type { AudioDevice } from '@silicts/audio';
import { timer } from '@silicts/system';
import { pose, IDLE, HEARING, THINKING, SPEAKING, HAPPY, SLEEPY } from './face';
import { createRecorder, listen, rearm, voiceLevel, gainFor, createShifter, beginShift, shiftTo, blockLevel, giggleSound, syntheticSpeech,
	SAMPLE_RATE, CHUNK_BYTES, CHUNK_SAMPLES, MAX_CHUNKS, STARTED, ENDED, DISCARDED } from './echo';
import type { Recorder, Shifter } from './echo';

/** Shows a status line under the face. */
export type Show = (text: string) => void;

/** Speaker volume in percent. */
const VOLUME = 60;
/** Reply samples per speaker write: 4096 bytes, 128 ms. */
const WRITE_SAMPLES = 2048;
/** Microseconds without speech before the robot dozes off. */
const DOZE_AFTER = 45000000;
/** Silent-simulator demo: chunks before the first synthetic phrase and between phrases. */
const DEMO_FIRST = 60;
const DEMO_GAP = 150;

interface Voice {
	recorder: Recorder;
	/** The shifted reply and its sample view. */
	reply: Buffer;
	samples: Int16Array;
	shifter: Shifter;
	/** Set by a tap on the face; served when not recording. */
	pet: boolean;
	/** Silent-simulator phrase, its read position and the chunks until it plays. */
	demo: Buffer | null;
	demoCursor: number;
	demoWait: number;
	giggle: Buffer | null;
}

/** About 260 KiB allocated once: the recording and the shifted reply, 4 seconds each. */
function createVoice(): Voice {
	const recorder = createRecorder();
	const reply = Buffer.alloc(MAX_CHUNKS * CHUNK_BYTES);
	const samples = new Int16Array(reply.buffer, reply.byteOffset, reply.length / 2);
	return { recorder, reply, samples, shifter: createShifter(recorder.samples, samples), pet: false,
		demo: null, demoCursor: 0, demoWait: DEMO_FIRST, giggle: null };
}
const voice = createVoice();
const recorder = voice.recorder;

/** Ask for a giggle; the voice loop plays it as soon as it is not recording. */
export function pet(): void {
	voice.pet = true;
}

function sleep(ms: number): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}

/** Partial native writes keep the remaining bytes until every byte is accepted. */
async function writeAll(audio: AudioDevice, pcm: Buffer): Promise<void> {
	let offset = 0;
	while (offset < pcm.length) {
		const accepted = await audio.write(offset === 0 ? pcm : pcm.subarray(offset));
		if (accepted < 2 || accepted % 2 !== 0 || accepted > pcm.length - offset) throw new Error('Invalid PCM write progress');
		offset += accepted;
	}
}

/** Silent simulation pretends that queued PCM takes its real playing time. */
async function play(audio: AudioDevice, pcm: Buffer): Promise<void> {
	await writeAll(audio, pcm);
	if (audio.simulated) await sleep(Math.round(pcm.length / 2 * 1000 / SAMPLE_RATE));
}

/**
 * One 32 ms microphone chunk. The silent simulator has no microphone and no
 * real-time pacing, so it paces the reads and substitutes a synthetic phrase
 * every few seconds to show the whole listen-and-reply cycle.
 */
async function capture(audio: AudioDevice): Promise<Buffer> {
	const chunk = await audio.read(CHUNK_BYTES, 2000);
	if (!audio.simulated) return chunk;
	await sleep(32);
	if (voice.demoWait > 0) {
		voice.demoWait--;
		return chunk;
	}
	let clip = voice.demo;
	if (clip === null) {
		clip = syntheticSpeech(SAMPLE_RATE);
		voice.demo = clip;
	}
	const piece = clip.subarray(voice.demoCursor, voice.demoCursor + CHUNK_BYTES);
	voice.demoCursor += CHUNK_BYTES;
	if (voice.demoCursor >= clip.length) {
		voice.demoCursor = 0;
		voice.demoWait = DEMO_GAP;
	}
	return piece;
}

/**
 * Discard microphone input buffered while the speaker played (it holds the
 * robot's own voice), until reads wait for live audio again.
 */
async function settle(audio: AudioDevice): Promise<void> {
	const began = timer.getMicroseconds();
	while (true) {
		const before = timer.getMicroseconds();
		if (audio.simulated) await sleep(32);
		await audio.read(CHUNK_BYTES, 2000);
		const now = timer.getMicroseconds();
		if (now - began >= 3000000) return;
		if (now - began >= 350000 && now - before >= 12000) return;
	}
}

function ready(show: Show): void {
	pose.mood = IDLE;
	pose.level = 0;
	show('Say something!');
}

/** After the speaker was used: drop its echo, then listen again. */
async function listenAgain(audio: AudioDevice, show: Show): Promise<void> {
	await settle(audio);
	rearm(recorder);
	ready(show);
}

/** Think for a moment, then replay the utterance pitched up while the mouth follows it. */
async function reply(audio: AudioDevice, show: Show): Promise<void> {
	pose.mood = THINKING;
	pose.level = 0;
	show('Hmm...');
	await sleep(350);
	const count = Math.floor(recorder.keep / 2);
	beginShift(voice.shifter, count, gainFor(recorder.peak), recorder.offset);
	pose.blocks = Math.ceil(count / CHUNK_SAMPLES);
	pose.started = 0;
	let written = 0;
	while (written < count) {
		// Shift the next 128 ms just before queuing it; the previous piece is still playing.
		const end = written + WRITE_SAMPLES < count ? written + WRITE_SAMPLES : count;
		shiftTo(voice.shifter, end);
		for (let block = Math.floor(written / CHUNK_SAMPLES); block * CHUNK_SAMPLES < end; block++) {
			pose.envelope[block] = blockLevel(voice.samples, end, block);
		}
		if (written === 0) {
			pose.started = timer.getMicroseconds();
			pose.mood = SPEAKING;
			show('');
		}
		await play(audio, voice.reply.subarray(written * 2, end * 2));
		written = end;
	}
	await audio.drain(3000);
	pose.mood = HAPPY;
	await sleep(700);
	await listenAgain(audio, show);
}

async function giggle(audio: AudioDevice, show: Show): Promise<void> {
	pose.mood = HAPPY;
	show('Hehe!');
	let sound = voice.giggle;
	if (sound === null) {
		sound = giggleSound(SAMPLE_RATE);
		voice.giggle = sound;
	}
	for (let offset = 0; offset < sound.length; offset += 4096) {
		await play(audio, sound.subarray(offset, offset + 4096 < sound.length ? offset + 4096 : sound.length));
	}
	await audio.drain(3000);
	await sleep(500);
	await listenAgain(audio, show);
}

async function converse(audio: AudioDevice, show: Show): Promise<void> {
	let quietSince = timer.getMicroseconds();
	ready(show);
	while (true) {
		if (voice.pet && !recorder.recording) {
			voice.pet = false;
			await giggle(audio, show);
			quietSince = timer.getMicroseconds();
			continue;
		}
		const event = listen(recorder, await capture(audio));
		if (event === STARTED) {
			pose.mood = HEARING;
			show('Listening...');
		}
		if (recorder.recording) {
			pose.level = voiceLevel(recorder);
		} else if (event === DISCARDED) {
			ready(show);
			quietSince = timer.getMicroseconds();
		} else if (event === ENDED) {
			await reply(audio, show);
			quietSince = timer.getMicroseconds();
		} else if (pose.mood === IDLE && timer.getMicroseconds() - quietSince > DOZE_AFTER) {
			pose.mood = SLEEPY;
			show('Zzz... say something');
		}
	}
}

async function openAudio(show: Show): Promise<AudioDevice | null> {
	try {
		return await open({ sampleRate: SAMPLE_RATE, volume: VOLUME });
	} catch (error) {
		pose.mood = SLEEPY;
		show('No audio device');
		return null;
	}
}

/** Open the codec and keep listening and replying; status text goes through `show`. */
export async function startVoice(show: Show): Promise<void> {
	const audio = await openAudio(show);
	if (audio === null) return;
	try {
		await converse(audio, show);
	} catch (error) {
		pose.mood = SLEEPY;
		show('Audio stopped');
		await audio.close();
	}
}
