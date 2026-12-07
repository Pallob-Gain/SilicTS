// SilicTS echo bot regression: the compiled speech detector, pre-roll recorder and
// pitch shifter keep their chunk timing, byte counts, DC removal and pitch ratio.
// Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';

const root = resolve(import.meta.dirname, '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const echo = readFileSync(join(root, 'examples/echo-bot/echo.ts'), 'utf8');

function run(body) {
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'echo-bot-test-'));
	try {
		const input = join(directory, 'app.uvm');
		writeFileSync(input, compileSource(body, { fileName: join(directory, 'main.ts'), target: 'desktop', files: { 'echo.ts': echo } }));
		const result = spawnSync(runtime, [input, '--budget', '20000000'], { cwd: root, windowsHide: true, encoding: 'utf8',
			input: 'quit\n', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
		assert.equal(result.error, undefined, result.error?.message);
		assert.equal(result.status, 0, result.stderr);
		const snapshots = result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
		for (const snapshot of snapshots) assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
		return snapshots.flatMap(snapshot => snapshot.logs);
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		rmSync(directory, { recursive: true, force: true });
	}
}

test('echo bot detector records pre-roll, rejects clicks and caps utterances at four seconds', { timeout: 60000 }, () => {
	const logs = run(`import {createRecorder, listen, CHUNK_BYTES, NONE} from './echo';
const recorder = createRecorder();
const counter = {fed: 0};
function chunkOf(amplitude: number): Buffer {
	const chunk = Buffer.alloc(CHUNK_BYTES);
	const start = counter.fed * 512;
	for (let index = 0; index < 512; index++) chunk.writeInt16LE(Math.round(amplitude * Math.sin(2 * Math.PI * 200 * (start + index) / 16000)), index * 2);
	return chunk;
}
function feed(label: string, count: number, amplitude: number): void {
	for (let index = 0; index < count; index++) {
		const event = listen(recorder, chunkOf(amplitude));
		counter.fed++;
		if (event !== NONE) console.log(label + ' ' + counter.fed + ' ' + event + ' ' + recorder.keep + ' ' + recorder.voiced);
	}
}
function utterance(): void {
	feed('A', 10, 0);
	feed('A', 20, 6000);
	feed('A', 20, 0);
	console.log('take ' + recorder.take.readInt16LE(2 * CHUNK_BYTES + 40) + ' ' + recorder.take.readInt16LE(4 * CHUNK_BYTES + 40) + ' ' + recorder.threshold);
}
function click(): void {
	feed('B', 3, 6000);
	feed('B', 20, 0);
}
function longest(): void {
	feed('C', 125, 6000);
}
utterance();
click();
longest();
`);
	assert.deepEqual(logs, [
		// Eight chunks learn the (silent) room; the second loud chunk, 12, starts a take
		// that already holds six pre-roll chunks (7..12).
		'A 12 1 0 2',
		// Sixteen quiet chunks after the last loud one (30) end it: 24 chunks through
		// the last loud one plus a four-chunk tail.
		'A 46 2 28672 20',
		// Chunk 9 is quiet pre-roll; chunk 11 is the first loud one. The threshold stays at its floor.
		'take 0 6000 220',
		// Quiet chunks 47..50 refill the pre-roll; three loud chunks are a click, not speech.
		'B 52 1 28672 2',
		'B 69 3 11264 3',
		// Continuous sound is cut at 125 chunks (four seconds), pre-roll included, and
		// the following loud chunks start a new take.
		'C 75 1 11264 2',
		'C 194 2 128000 121',
		'C 196 1 128000 2',
	]);
});

test('echo bot pitch shifter raises pitch by 1.6 while keeping length, levels and DC removal', { timeout: 60000 }, () => {
	const logs = run(`import {createRecorder, measure, gainFor, createShifter, beginShift, shiftTo, blockLevel, syntheticSpeech, giggleSound, CHUNK_BYTES} from './echo';
function crossings(samples: Int16Array, from: number, to: number): number {
	let count = 0;
	for (let index = from + 1; index < to; index++) if (samples[index - 1] < 0 && samples[index] >= 0) count++;
	return count;
}
function pitch(): void {
	const input = new Int16Array(8000);
	for (let index = 0; index < 8000; index++) input[index] = Math.round(8000 * Math.sin(2 * Math.PI * 200 * index / 16000));
	const sliced = new Int16Array(8000);
	const slices = createShifter(input, sliced);
	beginShift(slices, 8000, 1, 0);
	for (let end = 2048; end < 8000; end += 2048) shiftTo(slices, end);
	shiftTo(slices, 8000);
	const whole = new Int16Array(8000);
	const once = createShifter(input, whole);
	beginShift(once, 8000, 1, 0);
	shiftTo(once, 8000);
	let same = true;
	let peak = 0;
	for (let index = 0; index < 8000; index++) {
		if (sliced[index] !== whole[index]) same = false;
		if (index >= 1600 && index < 6400 && whole[index] > peak) peak = whole[index];
	}
	console.log('pitch ' + crossings(input, 1600, 6400) + ' ' + crossings(whole, 1600, 6400) + ' ' + peak + ' ' + same);
}
function levels(): void {
	const probe = createRecorder();
	const constant = Buffer.alloc(CHUNK_BYTES);
	const square = Buffer.alloc(CHUNK_BYTES);
	for (let index = 0; index < 512; index++) {
		constant.writeInt16LE(1000, index * 2);
		square.writeInt16LE(Math.floor(index / 8) % 2 === 0 ? 1500 : 2500, index * 2);
	}
	console.log('measure ' + measure(probe, constant) + ' ' + measure(probe, square));
	console.log('gain ' + gainFor(0) + ' ' + gainFor(450) + ' ' + gainFor(1500) + ' ' + gainFor(9000));
	const blocks = new Int16Array(1024);
	for (let index = 0; index < 1024; index++) blocks[index] = index < 512 ? 1000 : -2000;
	console.log('blocks ' + blockLevel(blocks, 1024, 0) + ' ' + blockLevel(blocks, 1024, 1) + ' ' + blockLevel(blocks, 600, 1) + ' ' + blockLevel(blocks, 512, 1));
	console.log('sounds ' + syntheticSpeech(16000).length % CHUNK_BYTES + ' ' + giggleSound(16000).length);
}
pitch();
levels();
`);
	const pitch = logs[0].split(' ');
	assert.equal(pitch[0], 'pitch');
	// Rising zero crossings from 0.1 to 0.4 seconds: 200 Hz gives 59 after the excluded first one.
	assert.equal(Number(pitch[1]), 59);
	// 320 Hz gives 94.4; phase-aligned grains keep the tone instead of snapping to the 50 Hz grain rate.
	assert.ok(Math.abs(Number(pitch[2]) - 94.4) <= 1.6, logs[0]);
	// In-phase cross-fades keep the amplitude.
	assert.ok(Number(pitch[3]) >= 7600 && Number(pitch[3]) <= 8000, logs[0]);
	assert.equal(pitch[4], 'true', 'sliced shifting matches one pass');
	assert.deepEqual(logs.slice(1), ['measure 0 500', 'gain 1 6 3 0.7', 'blocks 1000 2000 2000 0', 'sounds 0 13440']);
});
