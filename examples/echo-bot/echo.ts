// SilicTS echo bot signal helpers: speech detection, a bounded recorder with a
// lip-sync envelope, and the robot's sounds, over mono signed 16-bit PCM.
// Project license not selected. Nothing here touches the audio device or the
// display, so the same code runs on the ear worker thread, in the simulator and
// in host tests.

/** Microphone rate in Hz. */
export const LISTEN_RATE = 16000;
/** Speaker volume in percent for every sound. */
export const VOLUME = 100;
/** Most decibels a quiet reply is raised above the volume; the room's noise rises with it. */
export const MAX_BOOST_DB = 18;
/** One microphone read and one message between threads: 2048 samples, 128 ms at 16 kHz. */
export const BLOCK_BYTES = 4096;
/** One detector chunk: 512 samples, 32 ms at 16 kHz. */
export const CHUNK_BYTES = 1024;
export const CHUNK_SAMPLES = 512;
export const CHUNK_MICROS = 32000;
/** Chunks kept from before speech starts, so the first syllable is not clipped. */
export const PRE_ROLL = 6;
/** Consecutive loud chunks that start a recording (64 ms). */
export const START_CHUNKS = 2;
/** Loud chunks an utterance needs; a click or a cough is ignored. */
export const MIN_VOICED = 6;
/** Quiet chunks that end a recording (about half a second). */
export const HANGOVER = 16;
/** Quiet chunks kept after the last loud one. */
export const TAIL_CHUNKS = 4;
/** Longest recording, pre-roll included: 125 chunks, 4 seconds. */
export const MAX_CHUNKS = 125;
/** Chunks averaged to learn the room's background level before listening. */
export const PRIME_CHUNKS = 8;

export const NONE = 0;
export const STARTED = 1;
export const ENDED = 2;
export const DISCARDED = 3;

export interface Recorder {
	/** True while an utterance is being recorded. */
	recording: boolean;
	/** Slow estimate of the background level, and the speech threshold derived from it. */
	noise: number;
	threshold: number;
	/** Chunks measured while learning the background level. */
	primed: number;
	/** Consecutive loud chunks while waiting, consecutive quiet chunks while recording. */
	loud: number;
	quiet: number;
	/** Loud chunks and all chunks in the current recording. */
	voiced: number;
	chunks: number;
	/** Level of the latest chunk, the loudest chunk of the recording and the running DC offset. */
	level: number;
	peak: number;
	offset: number;
	/** Pre-roll ring: PRE_ROLL chunk slots, the bytes held by each and their levels. */
	ring: Buffer;
	ringSizes: Int32Array;
	ringLevels: Float32Array;
	ringNext: number;
	ringCount: number;
	/** Linear recording, bytes recorded, end of the last loud chunk and bytes kept. */
	take: Buffer;
	bytes: number;
	loudEnd: number;
	keep: number;
	/** Level of each recorded chunk, for the reply's lip sync. */
	levels: Float32Array;
}

export function createRecorder(): Recorder {
	return {
		recording: false, noise: 0, threshold: 600, primed: 0, loud: 0, quiet: 0, voiced: 0, chunks: 0,
		level: 0, peak: 0, offset: 0,
		ring: Buffer.alloc(PRE_ROLL * CHUNK_BYTES), ringSizes: new Int32Array(PRE_ROLL), ringLevels: new Float32Array(PRE_ROLL),
		ringNext: 0, ringCount: 0,
		take: Buffer.alloc(MAX_CHUNKS * CHUNK_BYTES), bytes: 0, loudEnd: 0, keep: 0, levels: new Float32Array(MAX_CHUNKS),
	};
}

/**
 * Speech level for a background level. The board's microphone measures a quiet
 * room at about 3..14, so the floor, not the noise, usually decides; lower it
 * for a more sensitive ear.
 */
export const THRESHOLD_FLOOR = 60;
function thresholdFor(noise: number): number {
	const value = noise * 3 + 40;
	return value < THRESHOLD_FLOOR ? THRESHOLD_FLOOR : value > 6000 ? 6000 : value;
}

/**
 * Mean absolute deviation from the chunk's own mean, 0..32767, from about 32
 * samples: every 17th of a 512-sample chunk. An odd stride cannot lock onto the
 * period of a low tone, and on the board each sample read costs tens of
 * microseconds. Removing the mean ignores any DC offset of the input. Updates
 * `recorder.level` and the recorder's running DC estimate.
 */
export function measure(recorder: Recorder, chunk: Buffer): number {
	const samples = Math.floor(chunk.length / 2);
	if (samples < 1) {
		recorder.level = 0;
		return 0;
	}
	// Typed views need an even byte offset; device reads and whole-chunk slices have one.
	const aligned = chunk.byteOffset % 2 === 0 ? chunk : Buffer.from(chunk);
	const view = new Int16Array(aligned.buffer, aligned.byteOffset, samples);
	const step = samples > 32 ? Math.floor(samples / 32) | 1 : 1;
	let sum = 0;
	let count = 0;
	for (let index = 0; index < samples; index += step) {
		sum += view[index];
		count++;
	}
	const mean = sum / count;
	let deviation = 0;
	for (let index = 0; index < samples; index += step) {
		const value = view[index] - mean;
		deviation += value < 0 ? -value : value;
	}
	recorder.offset += (mean - recorder.offset) * 0.05;
	recorder.level = deviation / count;
	return recorder.level;
}

/**
 * Feed one microphone chunk. Returns STARTED when speech begins, ENDED for an
 * accepted utterance (its bytes are `take.subarray(0, keep)`), DISCARDED for one
 * that was too short and NONE otherwise.
 */
export function listen(recorder: Recorder, chunk: Buffer): number {
	const level = measure(recorder, chunk);
	return recorder.recording ? record(recorder, chunk, level) : wait(recorder, chunk, level);
}

function wait(recorder: Recorder, chunk: Buffer, level: number): number {
	remember(recorder, chunk, level);
	if (recorder.primed < PRIME_CHUNKS) {
		recorder.primed++;
		recorder.noise += (level - recorder.noise) / recorder.primed;
		recorder.threshold = thresholdFor(recorder.noise);
		return NONE;
	}
	if (level < recorder.threshold) {
		// Follow slow changes in the room while nobody is talking.
		recorder.noise += (level - recorder.noise) * 0.05;
		recorder.threshold = thresholdFor(recorder.noise);
		recorder.loud = 0;
		return NONE;
	}
	recorder.loud++;
	if (recorder.loud < START_CHUNKS) return NONE;
	begin(recorder, level);
	return STARTED;
}

/** Keep the latest chunks in the pre-roll ring while waiting for speech. */
function remember(recorder: Recorder, chunk: Buffer, level: number): void {
	const slot = recorder.ringNext;
	const size = chunk.length < CHUNK_BYTES ? chunk.length : CHUNK_BYTES;
	chunk.copy(recorder.ring, slot * CHUNK_BYTES, 0, size);
	recorder.ringSizes[slot] = size;
	recorder.ringLevels[slot] = level;
	recorder.ringNext = (slot + 1) % PRE_ROLL;
	if (recorder.ringCount < PRE_ROLL) recorder.ringCount++;
}

/** Start a recording with the pre-roll, oldest chunk first; it already holds the loud start. */
function begin(recorder: Recorder, level: number): void {
	recorder.recording = true;
	recorder.bytes = 0;
	recorder.chunks = 0;
	for (let index = 0; index < recorder.ringCount; index++) {
		const slot = (recorder.ringNext - recorder.ringCount + index + PRE_ROLL) % PRE_ROLL;
		const start = slot * CHUNK_BYTES;
		recorder.bytes += recorder.ring.copy(recorder.take, recorder.bytes, start, start + recorder.ringSizes[slot]);
		recorder.levels[recorder.chunks] = recorder.ringLevels[slot];
		recorder.chunks++;
	}
	recorder.ringCount = 0;
	recorder.voiced = recorder.loud;
	recorder.loud = 0;
	recorder.quiet = 0;
	recorder.loudEnd = recorder.bytes;
	recorder.peak = level;
}

function record(recorder: Recorder, chunk: Buffer, level: number): number {
	if (recorder.bytes < recorder.take.length) recorder.bytes += chunk.copy(recorder.take, recorder.bytes);
	if (recorder.chunks < MAX_CHUNKS) recorder.levels[recorder.chunks] = level;
	recorder.chunks++;
	if (level >= recorder.threshold) {
		recorder.voiced++;
		recorder.quiet = 0;
		recorder.loudEnd = recorder.bytes;
		if (level > recorder.peak) recorder.peak = level;
	} else {
		recorder.quiet++;
	}
	if (recorder.quiet < HANGOVER && recorder.chunks < MAX_CHUNKS) return NONE;
	recorder.recording = false;
	const tail = recorder.loudEnd + TAIL_CHUNKS * CHUNK_BYTES;
	recorder.keep = tail < recorder.bytes ? tail : recorder.bytes;
	return recorder.voiced >= MIN_VOICED ? ENDED : DISCARDED;
}

/** Forget the pre-roll and any loud start after the speaker was in use, keeping the learned noise. */
export function rearm(recorder: Recorder): void {
	recorder.recording = false;
	recorder.ringCount = 0;
	recorder.loud = 0;
	recorder.quiet = 0;
}

/** Loudness of the latest chunk relative to the speech threshold, 0..1, for the listening face. */
export function voiceLevel(recorder: Recorder): number {
	const value = (recorder.level - recorder.threshold * 0.6) / (recorder.threshold * 3);
	return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Gain that would bring the loudest chunk of an utterance to a comfortable level; it scales the lip sync, so a quiet take still moves the mouth. */
export function gainFor(peak: number): number {
	if (peak <= 0) return 1;
	const value = 4500 / peak;
	return value < 0.7 ? 0.7 : value > 6 ? 6 : value;
}

/**
 * Speaker boost in whole decibels for a reply, from 0 to MAX_BOOST_DB: it
 * brings the loudest chunk toward the level `gainFor` aims for, so a quiet
 * take plays about as loud as a near one.
 */
export function boostFor(peak: number): number {
	if (peak <= 0) return 0;
	const value = Math.round(20 * Math.log(4500 / peak) / Math.LN10);
	return value < 0 ? 0 : value > MAX_BOOST_DB ? MAX_BOOST_DB : value;
}

/** Mouth opening for one reply chunk, 0..255: closed below 250 after the gain, wide open from 3250. */
export function mouthFor(level: number, gain: number): number {
	const value = Math.round((level * gain - 250) * 255 / 3000);
	return value < 0 ? 0 : value > 255 ? 255 : value;
}

/** Three quick rising chirps: the robot's giggle when its face is tapped. */
export function giggleSound(sampleRate: number): Buffer {
	const total = Math.floor(sampleRate * 0.42);
	const output = Buffer.alloc(total * 2);
	const view = new Int16Array(output.buffer, output.byteOffset, total);
	let phase: number = 0;
	for (let index = 0; index < total; index++) {
		const time = index / sampleRate;
		const note = Math.floor(time / 0.14);
		const local = time - note * 0.14;
		if (local > 0.1) continue;
		phase += 2 * Math.PI * (900 + note * 220 + local * 6000) / sampleRate;
		view[index] = Math.round(5000 * Math.sin(Math.PI * local / 0.1) * Math.sin(phase));
	}
	return output;
}

/** A short two-syllable synthetic voice for the silent simulator, a whole number of chunks long. */
export function syntheticSpeech(sampleRate: number): Buffer {
	const samples = Math.floor(sampleRate * 0.9 / CHUNK_SAMPLES) * CHUNK_SAMPLES;
	const output = Buffer.alloc(samples * 2);
	const view = new Int16Array(output.buffer, output.byteOffset, samples);
	for (let index = 0; index < samples; index++) {
		const time = index / sampleRate;
		const position: number = time < 0.4 ? time / 0.4 : time >= 0.5 && time < 0.9 ? (time - 0.5) / 0.4 : -1;
		if (position < 0) continue;
		const phase = 2 * Math.PI * (170 * time + 40 * position * position);
		view[index] = Math.round(7000 * Math.sin(Math.PI * position) * (Math.sin(phase) + 0.4 * Math.sin(2 * phase)));
	}
	return output;
}
