// SilicTS echo bot signal helpers: speech detection, a bounded recorder and a
// Talking-Tom style pitch shifter over mono signed 16-bit PCM.
// Project license not selected. Nothing here touches the audio device, so the
// same code runs in the simulator, on the board and in host tests.

/** Capture and playback rate in Hz. */
export const SAMPLE_RATE = 16000;
/** One microphone read: 512 samples, 32 ms at 16 kHz. */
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
/** Pitch ratio of the reply: about eight semitones up. */
export const PITCH = 1.6;
/** Half of the 40 ms overlap-add grain used by the pitch shifter. */
const HOP = 320;
/** Grain alignment search: up to 96 input samples (6 ms) either way. */
const SEARCH = 96;
/** Correlation points per alignment: every eighth sample of one hop. */
const TAPS = 40;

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
	/** Pre-roll ring: PRE_ROLL chunk slots and the bytes held by each. */
	ring: Buffer;
	ringSizes: Int32Array;
	ringNext: number;
	ringCount: number;
	/** Linear recording, its sample view, bytes recorded, end of the last loud chunk and bytes kept. */
	take: Buffer;
	samples: Int16Array;
	bytes: number;
	loudEnd: number;
	keep: number;
}

export function createRecorder(): Recorder {
	const take = Buffer.alloc(MAX_CHUNKS * CHUNK_BYTES);
	return {
		recording: false, noise: 0, threshold: 600, primed: 0, loud: 0, quiet: 0, voiced: 0, chunks: 0,
		level: 0, peak: 0, offset: 0,
		ring: Buffer.alloc(PRE_ROLL * CHUNK_BYTES), ringSizes: new Int32Array(PRE_ROLL), ringNext: 0, ringCount: 0,
		take, samples: new Int16Array(take.buffer, take.byteOffset, take.length / 2), bytes: 0, loudEnd: 0, keep: 0,
	};
}

function thresholdFor(noise: number): number {
	const value = noise * 2.5 + 160;
	return value < 220 ? 220 : value > 6000 ? 6000 : value;
}

/**
 * Mean absolute deviation from the chunk's own mean, 0..32767, from at most 64
 * evenly spaced samples. Removing the mean ignores any DC offset of the input.
 * Updates `recorder.level` and the recorder's running DC estimate.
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
	const step = samples > 64 ? Math.floor(samples / 64) : 1;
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
	remember(recorder, chunk);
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
function remember(recorder: Recorder, chunk: Buffer): void {
	const slot = recorder.ringNext;
	const size = chunk.length < CHUNK_BYTES ? chunk.length : CHUNK_BYTES;
	chunk.copy(recorder.ring, slot * CHUNK_BYTES, 0, size);
	recorder.ringSizes[slot] = size;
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

/** Playback gain that brings the loudest chunk of an utterance to a comfortable level. */
export function gainFor(peak: number): number {
	if (peak <= 0) return 1;
	const value = 4500 / peak;
	return value < 0.7 ? 0.7 : value > 6 ? 6 : value;
}

export interface Shifter {
	input: Int16Array;
	output: Int16Array;
	/** Input samples, playback gain and the input's DC level. */
	count: number;
	gain: number;
	offset: number;
	/** Output samples written so far. */
	done: number;
	/** Input start of the grain fading in and of the older grain fading out. */
	start: number;
	older: number;
	/** Input offsets of the correlation points, and the samples they are matched against. */
	taps: Int32Array;
	reference: Float64Array;
}

export function createShifter(input: Int16Array, output: Int16Array): Shifter {
	const taps = new Int32Array(TAPS);
	for (let index = 0; index < TAPS; index++) taps[index] = Math.round(index * 8 * PITCH);
	return { input, output, count: 0, gain: 1, offset: 0, done: 0, start: 0, older: -HOP * PITCH, taps, reference: new Float64Array(TAPS) };
}

/** Prepare to shift the first `count` input samples into the output from its start. */
export function beginShift(shifter: Shifter, count: number, gain: number, offset: number): void {
	shifter.count = count;
	shifter.gain = gain;
	shifter.offset = offset;
	shifter.done = 0;
	shifter.start = 0;
	// The first grain's partner reads the same samples, so the first hop is a plain resample.
	shifter.older = -HOP * PITCH;
}

/**
 * Talking-Tom voice: write output samples up to `end`, raised by PITCH while the
 * utterance keeps its length and rhythm. Overlapping 40 ms grains each replay
 * their stretch of the input PITCH times faster and cross-fade with triangular
 * windows. Each new grain starts where it best matches the waveform of the grain
 * it replaces (synchronized overlap-add), so cross-fades stay in phase and the
 * voice stays clean instead of buzzing at the grain rate.
 */
export function shiftTo(shifter: Shifter, end: number): void {
	let index = shifter.done;
	while (index < end) {
		const phase = index % HOP;
		if (phase === 0 && index > 0) {
			shifter.older = shifter.start;
			shifter.start = align(shifter, index, shifter.older + HOP * PITCH);
		}
		const stop = end - index < HOP - phase ? end : index + HOP - phase;
		blendHop(shifter, index, stop, phase);
		index = stop;
	}
	shifter.done = end;
}

/** Cross-fade the two grains over output [from, stop) inside one hop, starting at `phase`. */
function blendHop(shifter: Shifter, from: number, stop: number, phase: number): void {
	const input = shifter.input;
	const output = shifter.output;
	const limit = shifter.count - 1;
	const offset = shifter.offset;
	const gain = shifter.gain;
	const start = shifter.start;
	// Both read positions are never negative: grain starts are, and the first
	// hop's older grain begins HOP * PITCH before zero but reads from `phase + HOP`.
	// Positions come from the phase, not running sums, so slicing never changes output.
	const older = shifter.older + HOP * PITCH;
	for (let index = from, step = phase; index < stop; index++, step++) {
		const fresh = start + step * PITCH;
		const fading = older + step * PITCH;
		const rise = step / HOP;
		let value = 0;
		let base = Math.floor(fresh);
		if (base < limit) {
			const first = input[base];
			value = (first + (input[base + 1] - first) * (fresh - base) - offset) * rise;
		}
		base = Math.floor(fading);
		if (base < limit) {
			const first = input[base];
			value += (first + (input[base + 1] - first) * (fading - base) - offset) * (1 - rise);
		}
		value *= gain;
		// Typed-array stores truncate; clamping keeps loud input from wrapping.
		output[index] = value > 32767 ? 32767 : value < -32768 ? -32768 : value;
	}
}

/**
 * Input start, within SEARCH of the output position `nominal`, whose waveform best
 * matches the older grain's continuation at `continuation`. Staying near
 * `nominal` preserves the duration; matching keeps the cross-fade in phase.
 * A coarse pass over every sixth start with half the points finds the peak, and
 * a fine pass over its neighbours with all points places it to one sample.
 */
function align(shifter: Shifter, nominal: number, continuation: number): number {
	const input = shifter.input;
	const taps = shifter.taps;
	const reference = shifter.reference;
	const last = shifter.count - 1 - taps[TAPS - 1];
	const anchor = Math.round(continuation);
	const from = nominal - SEARCH < 0 ? 0 : nominal - SEARCH;
	const to = nominal + SEARCH > last ? last : nominal + SEARCH;
	if (anchor < 0 || anchor > last || to < from) return nominal;
	for (let index = 0; index < TAPS; index++) reference[index] = input[anchor + taps[index]];
	let best = from;
	let bestScore = -1e30;
	for (let start = from; start <= to; start += 6) {
		const score = similarity(input, taps, reference, start, 2);
		if (score > bestScore) {
			bestScore = score;
			best = start;
		}
	}
	const fineFrom = best - 3 < from ? from : best - 3;
	const fineTo = best + 3 > to ? to : best + 3;
	bestScore = -1e30;
	for (let start = fineFrom; start <= fineTo; start++) {
		const score = similarity(input, taps, reference, start, 1);
		if (score > bestScore) {
			bestScore = score;
			best = start;
		}
	}
	return best;
}

function similarity(input: Int16Array, taps: Int32Array, reference: Float64Array, start: number, stride: number): number {
	let sum = 0;
	for (let index = 0; index < TAPS; index += stride) sum += reference[index] * input[start + taps[index]];
	return sum;
}

/** Mean absolute level of one CHUNK_SAMPLES block of `samples[0, count)`, from every eighth sample. */
export function blockLevel(samples: Int16Array, count: number, block: number): number {
	const start = block * CHUNK_SAMPLES;
	const end = start + CHUNK_SAMPLES < count ? start + CHUNK_SAMPLES : count;
	let sum = 0;
	let points = 0;
	for (let index = start; index < end; index += 8) {
		const value = samples[index];
		sum += value < 0 ? -value : value;
		points++;
	}
	return points === 0 ? 0 : sum / points;
}

/** Three quick rising chirps: the robot's giggle when its face is tapped. */
export function giggleSound(sampleRate: number): Buffer {
	const total = Math.floor(sampleRate * 0.42);
	const output = Buffer.alloc(total * 2);
	const view = new Int16Array(output.buffer, output.byteOffset, total);
	let phase = 0;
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
		const position = time < 0.4 ? time / 0.4 : time >= 0.5 && time < 0.9 ? (time - 0.5) / 0.4 : -1;
		if (position < 0) continue;
		const phase = 2 * Math.PI * (170 * time + 40 * position * position);
		view[index] = Math.round(7000 * Math.sin(Math.PI * position) * (Math.sin(phase) + 0.4 * Math.sin(2 * phase)));
	}
	return output;
}
