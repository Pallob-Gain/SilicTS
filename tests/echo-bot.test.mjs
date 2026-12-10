// SilicTS echo bot regression: the compiled speech detector, pre-roll recorder,
// lip sync and the ear worker thread keep their timing and bytes.
// Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { execute } from './thread-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(import.meta.dirname, '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const echo = readFileSync(join(root, 'examples/echo-bot/echo.ts'), 'utf8');
const worker = readFileSync(join(root, 'examples/echo-bot/worker.ts'), 'utf8');

function run(body) {
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'echo-bot-test-'));
	try {
		const input = join(directory, 'app.uvm');
		writeFileSync(input, compileSource(body, { fileName: join(directory, 'main.ts'), target: 'desktop', files: { 'echo.ts': echo } }));
		const result = spawnSync(runtime, [input, '--budget', '20000000'], { cwd: root, windowsHide: true, encoding: 'latin1',
			input: 'quit\n', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
		assert.equal(result.error, undefined, result.error?.message);
		assert.equal(result.status, 0, result.stderr);
		const snapshots = decodeOutput(result.stdout);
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
		'take 0 6000 60',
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

test('echo bot levels set the lip sync, and the sounds fit their chunks', { timeout: 60000 }, () => {
	const logs = run(`import {createRecorder, measure, listen, gainFor, boostFor, mouthFor, syntheticSpeech, giggleSound, CHUNK_BYTES, LISTEN_RATE} from './echo';
const probe = createRecorder();
const constant = Buffer.alloc(CHUNK_BYTES);
const square = Buffer.alloc(CHUNK_BYTES);
for (let index = 0; index < 512; index++) {
	constant.writeInt16LE(1000, index * 2);
	square.writeInt16LE(Math.floor(index / 8) % 2 === 0 ? 1500 : 2500, index * 2);
}
console.log('measure ' + measure(probe, constant) + ' ' + Math.round(measure(probe, square)));
console.log('gain ' + gainFor(0) + ' ' + gainFor(450) + ' ' + gainFor(1500) + ' ' + gainFor(9000));
console.log('boost ' + boostFor(0) + ' ' + boostFor(450) + ' ' + boostFor(1500) + ' ' + boostFor(2076) + ' ' + boostFor(9000));
console.log('mouth ' + mouthFor(100, 1) + ' ' + mouthFor(1750, 1) + ' ' + mouthFor(1000, 3) + ' ' + mouthFor(9000, 1));
// A soft 150-amplitude voice in a silent room starts a take on its second chunk.
function softVoice(): void {
	const soft = createRecorder();
	const voice = Buffer.alloc(CHUNK_BYTES);
	for (let index = 0; index < 512; index++) voice.writeInt16LE(Math.round(150 * Math.sin(2 * Math.PI * 200 * index / 16000)), index * 2);
	let events = '';
	for (let index = 0; index < 8; index++) events += listen(soft, Buffer.alloc(CHUNK_BYTES));
	events += listen(soft, voice);
	events += listen(soft, voice);
	console.log('soft ' + events + ' ' + soft.threshold + ' ' + Math.round(soft.level));
}
softVoice();
console.log('sounds ' + syntheticSpeech(LISTEN_RATE).length % CHUNK_BYTES + ' ' + giggleSound(LISTEN_RATE).length);
`);
	assert.deepEqual(logs, [
		// A constant chunk has no deviation from its own mean; every 17th sample of the
		// 1500/2500 square wave gives 16 low and 15 high points.
		'measure 0 499',
		'gain 1 6 3 0.7',
		// 4500/1500 is 9.5 dB and 4500/2076 6.7 dB; a quiet take stops at 18 dB, a loud one gets none.
		'boost 0 18 10 7 0',
		'mouth 0 128 234 255',
		// Its level, 94, is above the floor of 60; the earlier floor of 220 ignored it.
		'soft 0000000001 60 94',
		'sounds 0 13440',
	]);
});

test('echo bot ear thread hands over the same take and envelope as the detector on one thread', { timeout: 60000 }, async () => {
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'echo-bot-test-'));
	try {
		const input = join(directory, 'app.uvm');
		writeFileSync(input, compileSource(`import {syntheticSpeech, createRecorder, listen, gainFor, boostFor, mouthFor, LISTEN_RATE, BLOCK_BYTES, CHUNK_BYTES, ENDED} from './echo';
import type {Recorder} from './echo';
import {startEar, resumeEar, nextNews, awaitNews, GIGGLE, TAKE, SPEECH_STARTED, SPEECH_LEVEL, SPEECH_DROPPED, SOUND_HEADER} from './worker';
import type {Ear} from './worker';
interface Heard { header: Buffer | null; take: Buffer; got: number; started: number; levels: number; dropped: number }
function sleep(ms: number): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}
// One second of silence, the two-syllable phrase, then two seconds of silence.
function stream(): Buffer {
	const phrase = syntheticSpeech(LISTEN_RATE);
	const all = Buffer.alloc(8 * BLOCK_BYTES + phrase.length + 16 * BLOCK_BYTES);
	phrase.copy(all, 8 * BLOCK_BYTES);
	return all;
}
function drain(ear: Ear, heard: Heard): void {
	let news = nextNews(ear);
	while (news !== null) {
		if (heard.header !== null) heard.got += news.copy(heard.take, heard.got);
		else if (news[0] === TAKE) {
			heard.header = news;
			heard.take = Buffer.alloc(news.readUInt32LE(4));
		} else if (news[0] === SPEECH_STARTED) heard.started++;
		else if (news[0] === SPEECH_LEVEL) heard.levels++;
		else if (news[0] === SPEECH_DROPPED) heard.dropped++;
		news = nextNews(ear);
	}
}
// The board's owner drops blocks while the ear is behind; this test waits instead.
async function listenTo(ear: Ear, all: Buffer): Promise<Heard> {
	const heard: Heard = { header: null, take: Buffer.alloc(0), got: 0, started: 0, levels: 0, dropped: 0 };
	resumeEar(ear);
	for (let offset = 0; offset < all.length; offset += BLOCK_BYTES) {
		while (true) {
			drain(ear, heard);
			try {
				ear.heard.push(all.subarray(offset, offset + BLOCK_BYTES), 0);
				break;
			} catch (error) {
				await sleep(2);
			}
		}
	}
	for (let waited = 0; (heard.header === null || heard.got < heard.take.length) && waited < 4000; waited++) {
		drain(ear, heard);
		await sleep(2);
	}
	return heard;
}
async function giggle(ear: Ear): Promise<void> {
	const header = await awaitNews(ear, 10000000);
	let got = 0;
	while (got < header.readUInt32LE(4)) got += (await awaitNews(ear, 10000000)).length;
	console.log('giggle ' + (header[0] === GIGGLE) + ' ' + header[1] + ' ' + header.readUInt16LE(2) + ' ' + got);
}
function same(left: Buffer, right: Buffer, bytes: number): boolean {
	if (left.length < bytes || right.length < bytes) return false;
	for (let index = 0; index < bytes; index++) if (left[index] !== right[index]) return false;
	return true;
}
function envelopeMatches(header: Buffer, reference: Recorder, chunks: number): boolean {
	if (header.readUInt16LE(2) !== chunks || header.length !== SOUND_HEADER + chunks) return false;
	for (let chunk = 0; chunk < chunks; chunk++) {
		if (header[SOUND_HEADER + chunk] !== mouthFor(reference.levels[chunk], gainFor(reference.peak))) return false;
	}
	return true;
}
// The same detector on one thread.
function detect(all: Buffer): Recorder {
	const reference = createRecorder();
	for (let offset = 0; offset < all.length; offset += CHUNK_BYTES) {
		if (listen(reference, all.subarray(offset, offset + CHUNK_BYTES)) === ENDED) return reference;
	}
	return reference;
}
async function check(ear: Ear, all: Buffer): Promise<Heard> {
	const reference = detect(all);
	const keep = reference.keep - reference.keep % 2;
	const chunks = Math.ceil(keep / CHUNK_BYTES);
	const heard = await listenTo(ear, all);
	const header = heard.header;
	if (header === null) throw new Error('No take arrived');
	console.log('take ' + keep + ' ' + chunks + ' ' + (heard.take.length === keep && same(heard.take, reference.take, keep))
		+ ' ' + (header[1] === boostFor(reference.peak)) + ' ' + envelopeMatches(header, reference, chunks)
		+ ' ' + heard.started + ' ' + (heard.levels > 0) + ' ' + heard.dropped);
	return heard;
}
async function main(): Promise<void> {
	const ear = startEar();
	await giggle(ear);
	const all = stream();
	const first = await check(ear, all);
	// After the reply the owner asks the ear to listen again; the same speech gives the same take.
	const second = await listenTo(ear, all);
	console.log('again ' + (second.take.length === first.take.length && same(second.take, first.take, first.take.length)));
	console.log('done');
}
await main();
`, { fileName: join(directory, 'main.ts'), target: 'desktop', files: { 'echo.ts': echo, 'worker.ts': worker } }));
		const { logs } = await execute(runtime, [input]);
		const take = logs[1].split(' ');
		assert.deepEqual(logs[0], 'giggle true 0 0 13440');
		assert.equal(take[0], 'take');
		// The kept take starts with the pre-roll and ends four chunks after the last loud one.
		assert.ok(Number(take[1]) > 20 * 1024 && Number(take[1]) <= 125 * 1024, logs[1]);
		assert.equal(Number(take[2]), Math.ceil(Number(take[1]) / 1024));
		assert.deepEqual(take.slice(3), ['true', 'true', 'true', '1', 'true', '0'], logs[1]);
		assert.deepEqual(logs.slice(2), ['again true', 'done']);
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		rmSync(directory, { recursive: true, force: true });
	}
});
