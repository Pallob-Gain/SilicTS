// SilicTS voice assistant sound constants and loudness helpers over mono signed
// 16-bit PCM. Project license not selected.
// GPT-Live exchanges 16 kHz PCM in both directions, the rate the board's codec
// already runs at, so no sample is ever converted. On the board each sample read
// from TypeScript is expensive, so loudness looks at a few spread-out samples.

/** Codec and session sample rate in Hz. */
export const RATE = 16000;
/** One microphone read and one append event: 2048 samples, 128 ms. */
export const BLOCK_BYTES = 4096;
/** One lip-sync chunk: 512 samples, 32 ms. */
export const CHUNK_BYTES = 1024;
export const CHUNK_MICROS = 32000;
/** Samples read to estimate the loudness of up to one chunk. */
const LEVEL_SAMPLES = 16;

/**
 * Mean absolute deviation from the mean of about 16 samples spread over
 * `pcm[start, start + bytes)`, 0..32767. An odd stride cannot lock onto the
 * period of a low tone, and removing the mean ignores any DC offset.
 */
export function level(pcm: Buffer, start: number, bytes: number): number {
	const samples = Math.floor(bytes / 2);
	if (samples < 1) return 0;
	const step = samples > LEVEL_SAMPLES ? Math.floor(samples / LEVEL_SAMPLES) | 1 : 1;
	let sum = 0;
	let count = 0;
	for (let index = 0; index < samples; index += step) {
		sum += pcm.readInt16LE(start + index * 2);
		count++;
	}
	const mean = sum / count;
	let deviation = 0;
	for (let index = 0; index < samples; index += step) {
		const value = pcm.readInt16LE(start + index * 2) - mean;
		deviation += value < 0 ? -value : value;
	}
	return deviation / count;
}

/** Mouth opening for one reply chunk, 0..255: closed below 250, wide open from 3250. */
export function mouth(value: number): number {
	const opening = Math.round((value - 250) * 255 / 3000);
	return opening < 0 ? 0 : opening > 255 ? 255 : opening;
}

/**
 * Listening loudness for the face, 0..1 in quarters. The board's microphone
 * measures a quiet room at about 3..14 and a near voice at a few hundred.
 */
export function hearing(value: number): number {
	const amount = (value - 40) / 400;
	return amount <= 0 ? 0 : amount >= 1 ? 1 : Math.round(amount * 4) / 4;
}
