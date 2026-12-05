// SilicTS music example: regenerate the bundled chiptune track.
// Runs on the build host only (node examples/music/make-track.mjs); the
// device streams the pre-rendered PCM, never synthesizing per sample.
// The tune is original SilicTS content. Project license not selected.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rate = 16000;
const noteSamples = 4000; // 0.25 s per melody step.
// A small A-minor riff; 0 is a rest. 32 steps = one 8-second pass.
const melody = [
	440, 523, 587, 659, 587, 523, 440, 392,
	330, 392, 440, 523, 440, 392, 330, 0,
	440, 523, 587, 659, 784, 659, 587, 523,
	587, 523, 440, 392, 440, 0, 330, 0,
];
const bass = [110, 87, 131, 98, 110, 87, 131, 98]; // One note per second.
const passes = 3;

function triangle(sample, frequency) {
	if (frequency === 0) return 0;
	const phase = (sample * frequency / rate) % 1;
	return phase < 0.5 ? phase * 4 - 1 : 3 - phase * 4;
}

const totalSamples = passes * melody.length * noteSamples;
const data = Buffer.alloc(totalSamples * 2);
for (let sample = 0; sample < totalSamples; sample++) {
	const note = Math.floor(sample / noteSamples);
	const noteSample = sample - note * noteSamples;
	// Short attack then linear decay keeps note edges click-free.
	const envelope = noteSample < 200 ? noteSample / 200 : 1 - (noteSample - 200) / (noteSamples - 200) * 0.8;
	const lead = triangle(sample, melody[note % melody.length]) * 7000;
	const low = triangle(sample, bass[Math.floor(note / 4) % bass.length]) * 3200;
	data.writeInt16LE(Math.round((lead + low) * envelope), sample * 2);
}

const header = Buffer.alloc(44);
header.write('RIFF', 0);
header.writeUInt32LE(36 + data.length, 4);
header.write('WAVE', 8);
header.write('fmt ', 12);
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20); // PCM
header.writeUInt16LE(1, 22); // mono
header.writeUInt32LE(rate, 24);
header.writeUInt32LE(rate * 2, 28);
header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34);
header.write('data', 36);
header.writeUInt32LE(data.length, 40);

const output = join(dirname(fileURLToPath(import.meta.url)), 'public', 'spinning-wheels.wav');
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, Buffer.concat([header, data]));
console.log('Wrote', output, 44 + data.length, 'bytes,', totalSamples / rate, 'seconds');
