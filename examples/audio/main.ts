// SilicTS ES3C28P buffered microphone and speaker demonstration.
import { createAudioInput, createAudioOutput, open } from '@silicts/audio';
import { timer } from '@silicts/system';

const output = createAudioOutput();
const input = createAudioInput();
const audio = await open({ output, input, sampleRate: 16000, volume: 20 });
try {
	// A brief quiet 440 Hz tone. PCM is generated once and sent in DMA chunks.
	const tone = Buffer.alloc(2048);
	for (let sample = 0; sample < 1024; sample++) {
		tone.writeInt16LE(i16(Math.round(Math.sin(2 * Math.PI * 440 * f32(sample) / 16000) * 2000)), sample * 2);
	}
	for (let block = 0; block < 4; block++) {
		let offset = 0;
		while (offset < tone.length) offset += await audio.write(tone.subarray(offset));
	}
	// write() reports DMA acceptance; drain waits for queued samples before muting.
	await audio.drain();
	await audio.setVolume(0);
	// Collect PCM first: per-sample diagnostics must not delay I2S reads.
	const recording = Buffer.alloc(16384);
	const started = timer.getMicroseconds();
	let bytes = 0;
	while (bytes < recording.length) {
		const pcm = await audio.read(Math.min(2048, recording.length - bytes));
		pcm.copy(recording, bytes);
		bytes += pcm.length;
	}
	const elapsed = timer.getMicroseconds() - started;
	// Sample the captured data after collection; this is not a DSP benchmark.
	let peak = 0;
	for (let offset = 0; offset < bytes; offset += 32) {
		peak = Math.max(peak, Math.abs(recording.readInt16LE(offset)));
	}
	console.log('Audio capture:', bytes, 'bytes; sampled peak:', peak, 'capture us:', elapsed);
} finally {
	await audio.close();
}
console.log('Audio closed');
