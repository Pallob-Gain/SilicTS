// SilicTS bounded MP4 reader regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import { readdir, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';

const source = readFileSync(new URL('../sdk/video/mp4-reader.ts', import.meta.url), 'utf8');
const api = {};
const result = ts.transpileModule(source, {compilerOptions: {
	target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
}});
new Function('exports', 'int', 'i64', result.outputText)(api, Math.trunc, Math.trunc);
const words = (...values) => {
	const buf = Buffer.alloc(4 * values.length);
	values.forEach((v, i) => buf.writeUInt32BE(v, 4 * i));
	return buf;
};
function box(name, ...parts) {
	const content = Buffer.concat(parts);
	return Buffer.concat([words(content.length + 8), Buffer.from(name, 'latin1'), content]);
}

// Two silent AAC-LC frames in one chunk. AudioSpecificConfig 0x1288 is
// mono, 32 kHz. The track is short enough to require EOF to start on hardware.
const silence = Buffer.from('01182007', 'hex');
function soundtrack(offset) {
	const entry = Buffer.alloc(28);
	entry.writeUInt16BE(1, 6);
	entry.writeUInt16BE(1, 16);
	entry.writeUInt16BE(16, 18);
	entry.writeUInt16BE(32000, 24);
	const esds = box('esds', words(0), Buffer.from('0319000200041140150000000000fa000000fa0005021288060102', 'hex'));
	const table = box('stbl',
		box('stsd', words(0, 1), box('mp4a', entry, esds)),
		box('stts', words(0, 1, 2, 1024)),
		box('stsz', words(0, silence.length, 2)),
		box('stsc', words(0, 1, 1, 2, 1)),
		box('stco', words(0, 1, offset)));
	return box('trak', box('mdia', box('hdlr', words(0, 0), Buffer.from('soun')),
		box('mdhd', words(0, 0, 0, 32000, 2048)), box('minf', table)));
}

// Two video chunks with an optional audio chunk between them. The movie index
// follows the payload. The sound handler comes first when present.
function movie(codec, config, frames, w = 320, h = 240, withAudio = false, sync = null) {
	const first = frames[0];
	const gap = withAudio ? Buffer.concat([silence, silence]) : Buffer.alloc(11);
	const payload = box('mdat', first, gap, ...frames.slice(1));
	const audio = withAudio ? soundtrack(8 + first.length) : Buffer.alloc(0);
	const entry = Buffer.alloc(78);
	entry.writeUInt16BE(w, 24);
	entry.writeUInt16BE(h, 26);
	const table = box('stbl',
		box('stsd', words(0, 1), box(codec, entry, config)),
		box('stts', words(0, 2, 1, 2, frames.length - 1, 3)),
		sync ? box('stss', words(0, sync.length, ...sync)) : Buffer.alloc(0),
		box('stsz', words(0, 0, frames.length, ...frames.map(f => f.length))),
		box('stsc', words(0, 2, 1, 1, 1, 2, frames.length - 1, 1)),
		box('co64', words(0, 2, 0, 8, 0, 8 + first.length + gap.length)));
	const video = box('trak', box('mdia', box('hdlr', words(0, 0), Buffer.from('vide')),
		box('mdhd', words(0, 0, 0, 20)), box('minf', table)));
	return Buffer.concat([payload, box('moov', audio, video)]);
}

function reader(data, limit = 4096) {
	return {
		async read(n, pos) {
			assert.ok(n > 0 && n <= 4096 && pos >= 0 && pos + n <= data.length);
			return Buffer.from(data.subarray(pos, pos + Math.min(limit, n)));
		},
	};
}

const jpeg = Buffer.from('ffd8ffd9', 'hex');
// FFmpeg wraps Motion JPEG as MPEG-4 object type 0x6c.
const esds = box('esds', Buffer.from('00000000038080800600010004016c', 'hex'));

test('MP4 skips audio, honors sample timing and supports short reads across table windows', async () => {
	const large = Buffer.concat([jpeg.subarray(0, 2), Buffer.alloc(4200), jpeg.subarray(2)]);
	const clip = movie('mp4v', esds, [large, ...Array(259).fill(jpeg)], 128, 96, true);
	let seen = 0;
	const count = await api.playMp4(reader(clip, 7), clip.length, {
		async jpeg(data, at) {
			assert.deepEqual(data, seen ? jpeg : large);
			assert.equal(at, seen ? 100 + (seen - 1) * 150 : 0);
			seen++;
		},
	});
	assert.equal(count, 260);
	assert.equal(seen, count);
});

test('MP4 AVC submits one Annex B access unit per sample with initial SPS/PPS', async () => {
	for (const width of [1, 2, 4]) {
		const avc = Buffer.from('0142c00affe100046742c00a01000268ee', 'hex');
		avc[4] = 252 + width - 1;
		const packet = Buffer.concat([words(2).subarray(4 - width), Buffer.from([101, 7])]);
		const clip = movie('avc1', box('avcC', avc), [Buffer.concat([packet, packet]), packet]);
		const actual = [];
		await api.playMp4(reader(clip), clip.length, {
			async h264(data) { actual.push(data.toString('hex')); },
		});
		assert.deepEqual(actual, ['000000016742c00a0000000168ee000000016507000000016507', '000000016507']);
	}
});

test('late AVC skips payload only up to an indexed, due restart and keeps the tail', async () => {
	const config = box('avcC', Buffer.from('0142c00affe100046742c00a01000268ee', 'hex'));
	const frames = [0, 1, 2, 3, 4].map(i => Buffer.concat([words(2), Buffer.from([i === 0 || i === 3 ? 101 : 65, i])]));
	for (const [sync, due, want] of [
		[[1, 4], 399, [0, 1, 2, 3, 4]],
		[[1, 4], 400, [0, 3, 4]],
		[null, 900, [0, 1, 2, 3, 4]],
	]) {
		const data = movie('avc1', config, frames, 320, 240, false, sync);
		const got = [];
		const count = await api.playMp4(reader(data), data.length, {
			async h264(bytes, at) { got.push(bytes.at(-1)); if (bytes.at(-1) === 3) assert.equal(at, 400); },
		}, {catchUpMs: () => due});
		assert.deepEqual(got, want);
		assert.equal(count, want.length);
	}
});

test('MP4 delivers Main and High AVC with sink-owned geometry and packet budgets', async () => {
	for (const profile of [77, 100]) {
		const avc = Buffer.from('0164002affe100046764002a01000268ee', 'hex');
		avc[1] = avc[9] = profile;
		const packet = Buffer.concat([words(70000), Buffer.alloc(70000, 101)]);
		const clip = movie('avc1', box('avcC', avc), [packet, packet], 1920, 1080);
		const format = await api.probeMp4(reader(clip), clip.length);
		assert.deepEqual(format, { codec: 'h264', width: 1920, height: 1080, profile, level: 42, constrainedBaseline: false });
		const lengths = [];
		await api.playMp4(reader(clip), clip.length, {
			configure(actual) { assert.deepEqual(actual, format); },
			async h264(data) { lengths.push(data.length); },
		});
		assert.deepEqual(lengths, [70018, 70004]);
		await assert.rejects(api.playMp4(reader(clip), clip.length, {maxSampleBytes: 70004}), /budget/);
		await assert.rejects(api.playMp4(reader(clip), clip.length, { configure() { throw new Error('unsupported on this board'); } }), /this board/);
	}
});

test('AV1 keeps odd dimensions and hands configuration OBUs to an AV1 decoder once', async () => {
	const config = box('av1C', Buffer.from('81010c000a0100', 'hex'));
	const packet = Buffer.from('320101', 'hex');
	const clip = movie('av01', config, [packet, packet], 640, 273);
	const format = await api.probeMp4(reader(clip), clip.length);
	assert.deepEqual(format, { codec: 'av1', width: 640, height: 273, profile: 0, level: 1, constrainedBaseline: false });
	await assert.rejects(api.playMp4(reader(clip), clip.length, {}), /AV1 decoder/);
	const units = [];
	await api.playMp4(reader(clip), clip.length, {async av1(data, time) { units.push([data.toString('hex'), time]); }});
	assert.deepEqual(units, [['0a0100320101', 0], ['320101', 100]]);
	clip[clip.indexOf('av1C') + 4] = 0;
	await assert.rejects(api.probeMp4(reader(clip), clip.length), /configuration version/);
});

test('MP4 seeks to a trailing index beyond 16 MiB without traversing the payload', async () => {
	const clip = movie('jpeg', Buffer.alloc(0), [jpeg, jpeg]);
	const originalIndex = clip.readUInt32BE(0);
	const pad = 1_900_000_000;
	clip.writeUInt32BE(originalIndex + pad, 0);
	let bytes = 0;
	const source = {async read(n, pos) {
		bytes += n;
		assert.ok(n <= 4096 && (pos + n <= originalIndex || pos >= originalIndex + pad));
		return reader(clip).read(n, pos >= originalIndex ? pos - pad : pos);
	}};
	const samples = await api.playMp4(source, clip.length + pad, {async jpeg(data) { assert.deepEqual(data, jpeg); }});
	assert.equal(samples, 2);
	assert.ok(bytes < 2048);
});

test('MP4 rejects out-of-bounds tables, malformed configuration and oversized samples before submission', async () => {
	const clip = movie('jpeg', Buffer.alloc(0), [jpeg, jpeg]);
	const wrongOffset = Buffer.from(clip);
	wrongOffset.writeUInt32BE(clip.length - 2, clip.indexOf('co64') + 16);
	const wrongCount = Buffer.from(clip);
	wrongCount.writeUInt32BE(3, clip.indexOf('stsz') + 12);
	const high = movie('avc1', box('avcC', Buffer.from('0164001fffe100', 'hex')), [jpeg, jpeg]);
	const oversized = movie('jpeg', Buffer.alloc(0), [Buffer.alloc(61441), jpeg]);
	const mpeg = movie('mp4v', box('esds', Buffer.from('000000000306000100040120', 'hex')), [jpeg, jpeg]);
	for (const file of [wrongOffset, wrongCount, high, oversized, mpeg])
		await assert.rejects(api.playMp4(reader(file), file.length, {}), /MP4/);
	await assert.rejects(api.playMp4(reader(clip), clip.length, {
		async jpeg() { throw new Error('sink stopped'); },
	}), /sink stopped/);
});

const root = resolve(import.meta.dirname, '..');
const runtime = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

test('video-only file playback omits all audio operations', () => {
	const binary = compileSource(`
		import { View, render } from '@silicts/ui';
		import { Video } from '@silicts/widgets';
		import { createDisplay } from '@silicts/display';
		import { createVideoRef } from '@silicts/video';
		import { playVideoFile } from '@silicts/video/file';
		const ref = createVideoRef();
		function App() { return <View><Video ref={ref} width={320} height={240} /></View>; }
		render(App, { display: createDisplay() });
		await playVideoFile(ref.current!, '/sd/example.mp4');
	`, { fileName: join(root, 'out/silent-video.tsx'), target: 'ES3C28P' });
	for (const op of ['fs.open', 'video.h264.present', 'video.jpeg.present'])
		assert.ok(binary.includes(Buffer.from('silicts.' + op)), op);
	assert.ok(!binary.includes(Buffer.from('silicts.audio.')));
});

test('compiled card-video drains AAC and releases SD and decoder handles across clips', {timeout: 60000}, async t => {
	const fileName = join(root, 'examples/card-video/src/main.tsx');
	const source = readFileSync(fileName, 'utf8');
	const binary = compileSource(source, { fileName, target: 'ES3C28P' });
	for (const op of ['fs.mount', 'fs.opendir', 'fs.dirread', 'fs.closedir', 'video.jpeg.present', 'video.h264.present',
		'audio.aac.open', 'audio.encoded.write', 'audio.encoded.finish', 'audio.close'])
		assert.ok(binary.includes(Buffer.from('silicts.' + op)), op);
	for (const op of ['fs.readdir', 'fs.format', 'wifi.', 'audio.mp3.open', 'audio.open', 'audio.read', 'audio.stream.open'])
		assert.ok(!binary.includes(Buffer.from('silicts.' + op)), op);
	// Substitute only the pixel output. Keep the actual app and compiled
	// SDK for async SD reads, pacing, failure recovery and end-of-stream.
	const instrumented = source.replace('await player(video.current!);', `
		const sink: VideoSurface = {
			width: 320, height: 240,
			async presentJpeg(data: Buffer): Promise<void> { console.log('JPEG', data.length); },
			async presentH264(data: Buffer): Promise<void> { console.log('AVC', data.length); },
			async closeH264(): Promise<void> { console.log('RELEASE'); },
		};
		await run(sink);
		const alternate: VideoSurface = {
			width: 320, height: 240,
			async presentJpeg(data: Buffer): Promise<void> { throw new Error('Injected frame failure'); },
			async presentH264(data: Buffer): Promise<void> {},
			async closeH264(): Promise<void> {},
			async presentAv1(data: Buffer): Promise<void> { console.log('AV1 UNIT', data.length); },
			async closeAv1(): Promise<void> { console.log('AV1 DRAINED'); },
		};
		await fs.mount('sd');
		try {
			await playVideoFile(alternate, '/sd/video/av1.mp4');
			try {
				await playVideoFile(alternate, '/sd/video/motion.mp4');
			} catch (error) {
				if (error instanceof Error) console.log(error.message);
				else throw error;
			}
			// The exclusive AAC handle must be available after a failed frame.
			console.log('REPLAY');
			await playVideoFile(alternate, '/sd/video/video.MP4');
		} finally { await fs.unmount('sd'); }
		console.log('UNMOUNTED');
	`);
	const directory = await mkdtemp(join(tmpdir(), 'silicts-card-video-'));
	t.after(() => rm(directory, {recursive: true, force: true}));
	const app = join(directory, 'app.uvm');
	await writeFile(app, compileSource(instrumented, { fileName, target: 'ES3C28P' }));
	const dir = join(app + '.storage', 'sd', 'video');
	await mkdir(join(dir, 'nested.mp4'), { recursive: true });
	const avc = box('avcC', Buffer.from('0142c00affe100046742c00a01000268ee', 'hex'));
	const packet = Buffer.from('000000026507', 'hex');
	await writeFile(join(dir, 'video.MP4'), movie('avc1', avc, [packet, packet], 320, 240, true));
	await writeFile(join(dir, 'broken.mp4'), movie('avc1', avc, [packet, Buffer.alloc(3)]));
	const high = box('avcC', Buffer.from('0164002affe100046764002a01000268ee', 'hex'));
	const large = Buffer.concat([words(70000), Buffer.alloc(70000, 101)]);
	await writeFile(join(dir, 'high.mp4'), movie('avc1', high, [large, packet], 640, 360));
	await writeFile(join(dir, 'av1.mp4'), movie('av01', box('av1C', Buffer.from('81010c00', 'hex')), [Buffer.alloc(138718, 1), packet], 640, 273));
	await writeFile(join(dir, 'motion.mp4'), movie('jpeg', Buffer.alloc(0), [jpeg, jpeg], 320, 240, true));
	await writeFile(join(dir, 'prepared.mjpeg'), jpeg);
	await writeFile(join(dir, 'skip.txt'), '');
	const host = startHost(runtime, [app], root);
	try {
		// Monitor each phase separately so large synthetic packets do not
		// consume the cleanup deadline while other native builds are running.
		await host.waitLog(line => line.startsWith('Videos played:') || line.startsWith('Cannot open SD'));
		await host.waitLog(line => line === 'REPLAY' || line.startsWith('Cannot open SD'));
		await host.waitLog(line => line === 'UNMOUNTED' || line.startsWith('Cannot open SD'));
		assert.equal(host.logs.filter(line => line === 'AVC 20').length, 2, host.logs.join(' / '));
		assert.equal(host.logs.filter(line => line === 'AVC 6').length, 2, host.logs.join(' / '));
		assert.equal(host.logs.filter(line => line === 'AVC 70018').length, 1);
		assert.ok(host.logs.some(line => line.includes('AV1 decoder')), host.logs.join(' / '));
		assert.equal(host.logs.filter(line => line === 'JPEG 4').length, 3);
		assert.equal(host.logs.filter(line => line === 'RELEASE').length, 3);
		const end = host.logs.indexOf('Videos played: 4 of 6');
		const replay = host.logs.indexOf('REPLAY');
		assert.ok(end >= 0 && replay > end, host.logs.join(' / '));
		const drained = line => line === 'MP4 AAC 32000 Hz 1 channels';
		assert.equal(host.logs.slice(0, end).filter(drained).length, 2, host.logs.join(' / '));
		assert.ok(host.logs.slice(end, replay).includes('Injected frame failure'), host.logs.join(' / '));
		assert.equal(host.logs.slice(replay).filter(drained).length, 1, host.logs.join(' / '));
		assert.ok(!host.logs.some(line => line.startsWith('Audio skipped:')), host.logs.join(' / '));
		assert.ok(host.logs.includes('AV1 UNIT 138718'), host.logs.join(' / '));
		assert.ok(host.logs.includes('AV1 UNIT 6'));
		assert.equal(host.logs.filter(line => line === 'AV1 DRAINED').length, 1);
		assert.ok(host.logs.includes('UNMOUNTED'));
	} finally { await host.stop(); }
});

test('compiled MP4 controls preview a sync frame while paused, resume and release on stop', {timeout: 60000}, async t => {
	const source = `
		import * as fs from '@silicts/fs/promises';
		import type { VideoSurface } from '@silicts/video';
		import { VideoControls, playVideoFile } from '@silicts/video/av';
		const controls = new VideoControls();
		const surface: VideoSurface = {
			width: 320, height: 240,
			async presentJpeg(data: Buffer): Promise<void> { throw new Error('Expected AVC'); },
			async presentH264(data: Buffer): Promise<void> {
				const id = data[data.length - 1];
				console.log('FRAME', id);
				if (id === 4) {
					console.log('STOP');
					controls.stop();
				}
			},
			async closeH264(): Promise<void> { console.log('CLOSED'); },
		};
		let step = 0;
		await fs.mount('sd');
		try {
			await playVideoFile(surface, '/sd/seek.mp4', {
				controls,
				onProgress: (ms: int, total: int) => {
					console.log('TIME', ms, total, controls.paused);
					if (step === 0) {
						step = 1;
						controls.pause(true);
						setTimeout(() => { console.log('SEEK'); controls.seek(450); }, 30);
					} else if (step === 1) {
						step = 2;
						// Leave more than one frame interval for a spurious advance.
						setTimeout(() => { console.log('RESUME'); controls.pause(false); }, 250);
					}
				},
			});
		} finally { await fs.unmount('sd'); }
		console.log('DONE');
	`;
	const binary = compileSource(source, {fileName: join(root, 'out/video-controls.ts'), target: 'ES3C28P'});
	const directory = await mkdtemp(join(tmpdir(), 'silicts-video-controls-'));
	t.after(() => rm(directory, {recursive: true, force: true}));
	const app = join(directory, 'app.uvm');
	const sd = join(app + '.storage', 'sd');
	await mkdir(sd, {recursive: true});
	await writeFile(app, binary);
	// PTS 0, 100, 250, 400, 550 ms. Only samples 1 and 3 are random
	// access points, so a seek to 450 must preview 250 and resume at 400.
	const avc = box('avcC', Buffer.from('0142c00affe100046742c00a01000268ee', 'hex'));
	const sync = [1, 3];
	const frames = [1, 2, 3, 4, 5].map(id => Buffer.from([0, 0, 0, 2, sync.includes(id) ? 0x65 : 0x41, id]));
	await writeFile(join(sd, 'seek.mp4'), movie('avc1', avc, frames, 320, 240, false, sync));
	const host = startHost(runtime, [app], root);
	try {
		await host.waitLog(line => line === 'DONE');
		assert.deepEqual(host.logs.filter(line => line.startsWith('TIME ')),
			['TIME 0 700 false', 'TIME 250 700 true', 'TIME 400 700 false']);
		// Each reopened track reports the absence of audio independently of frame timing.
		assert.equal(host.logs.filter(line => line === 'MP4: no audio track').length, 2);
		assert.deepEqual(host.logs.filter(line => !line.startsWith('TIME ') && line !== 'MP4: no audio track'), [
			'FRAME 1', 'SEEK', 'CLOSED', 'FRAME 3', 'RESUME', 'FRAME 4', 'STOP', 'CLOSED', 'DONE',
		]);
	} finally { await host.stop(); }
});

test('the public MP4 reader has no display or storage dependency and JPEG-only apps omit H.264', () => {
	const options = {fileName: join(root, 'out/selection.tsx'), target: 'ES3C28P'};
	const reader = compileSource(`
		import { readMp4 } from '@silicts/video/mp4';
		const source = { async read(n: int, pos: int): Promise<Buffer> { return Buffer.alloc(n); } };
		await readMp4(source, 32, {
			async jpeg(data: Buffer, at: int): Promise<void> { console.log('JPEG', at); },
			async h264(data: Buffer, at: int): Promise<void> { console.log('H264', at); },
		});
	`, options);
	assert.ok(!reader.includes(Buffer.from('silicts.video.')));
	assert.ok(!reader.includes(Buffer.from('silicts.fs.')));
	const one = compileSource(`
		import {View, render} from '@silicts/ui';
		import {Video} from '@silicts/widgets';
		import {createDisplay} from '@silicts/display';
		import {createVideoRef} from '@silicts/video';
		const ref = createVideoRef();
		function App() { return <View><Video ref={ref} width={320} height={240} /></View>; }
		render(App, {display: createDisplay()});
		await ref.current!.presentJpeg(Buffer.alloc(16));
	`, options);
	assert.ok(one.includes(Buffer.from('silicts.video.jpeg.present')));
	assert.ok(!one.includes(Buffer.from('silicts.video.h264.present')));
});

test('card-video touchscreen buttons change files, and dragging while paused keeps the preview still', {timeout: 60000}, async t => {
	const fileName = join(root, 'examples/card-video/src/main.tsx');
	const source = readFileSync(fileName, 'utf8').replace('await player(video.current!);', `
		const displaySink: VideoSurface = {
			width: 320, height: 240,
			async presentJpeg(data: Buffer): Promise<void> { console.log('PREVIEW', elapsed.value, playing.value); },
			async presentH264(data: Buffer): Promise<void> {},
			async closeH264(): Promise<void> {},
		};
		await player(displaySink);
	`);
	const directory = await mkdtemp(join(tmpdir(), 'silicts-video-navigation-'));
	t.after(() => rm(directory, {recursive: true, force: true}));
	const app = join(directory, 'app.uvm');
	await writeFile(app, compileSource(source, { fileName, target: 'ES3C28P' }));
	const dir = join(app + '.storage', 'sd', 'video');
	await mkdir(dir, {recursive: true});
	const clip = movie('jpeg', Buffer.alloc(0), Array(60).fill(jpeg), 320, 240, true);
	for (const name of ['a', 'b', 'c']) await writeFile(join(dir, name + '.mp4'), clip);
	// Break the middle entry in actual directory order, including on unsorted volumes.
	const middle = (await readdir(dir))[1];
	await writeFile(join(dir, middle), Buffer.alloc(3));
	const host = startHost(runtime, [app], root);
	try {
		const widgets = () => host.snapshots.at(-1).widgets;
		const click = label => {
			const button = widgets().find(w => w.kind === 'Button' && w.text === label);
			assert.ok(button, 'Missing ' + label + ' button');
			host.child.stdin.write('click ' + button.id + '\n');
		};
		const first = await host.waitLog(line => line.startsWith('Opening '));
		await host.waitLog(line => line.startsWith('PREVIEW '));
		const video = widgets().find(w => w.kind === 'Video');
		assert.equal(video.style.width, 320);
		assert.equal(video.style.height, 240);
		const [hidden, panel] = widgets().filter(w => w.kind === 'View' && w.parent === video.id);
		const backdrop = widgets().find(w => w.kind === 'Button' && w.style.width === 200);
		const reveal = widgets().find(w => w.kind === 'Button' && w.parent === hidden.id);
		assert.ok(backdrop && reveal && panel);
		const waitUntil = async check => {
			for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
			assert.ok(check());
		};
		host.child.stdin.write('click ' + backdrop.id + '\n');
		await waitUntil(() => widgets()[panel.id].visible === false);
		host.child.stdin.write('click ' + reveal.id + '\n');
		await waitUntil(() => widgets()[panel.id].visible !== false);
		click('▮▮');
		const [volume, slider] = widgets().filter(w => w.kind === 'Slider');
		assert.equal(volume.value, 100);
		assert.ok(volume.style.height > volume.style.width && slider.style.width > slider.style.height);
		host.child.stdin.write('change ' + volume.id + ' 0\nchange ' + volume.id + ' 72\n');
		await waitUntil(() => widgets()[volume.id].value === 72 && widgets().some(w => w.text === '72%'));
		host.child.stdin.write('change ' + slider.id + ' 25\nchange ' + slider.id + ' 50\n');
		await host.waitLog(line => line === 'PREVIEW 0:04 false');
		const paused = host.logs.length;
		await new Promise(resolve => setTimeout(resolve, 250));
		assert.ok(!host.logs.slice(paused).some(l => l.startsWith('PREVIEW ')));
		click('▶');
		await host.waitLog(line => line.startsWith('PREVIEW ') && line.endsWith('true'), paused);
		const next = host.logs.length;
		click('▶▕');
		const second = await host.waitLog(line => line.startsWith('Opening ') && !line.endsWith('/' + middle), next);
		assert.notEqual(second, first);
		assert.equal(widgets()[volume.id].value, 72);
		await host.waitLog(line => line.startsWith('PREVIEW '), next);
		const prev = host.logs.length;
		click('▏◀');
		await host.waitLog(line => line === first, prev);
		await host.waitLog(line => line.startsWith('PREVIEW '), prev);
		assert.equal(host.logs.filter(line => line.startsWith('Skipped ') && line.includes(middle)).length, 2);
		assert.ok(!host.logs.some(line => /Audio skipped|Cannot open/.test(line)), host.logs.join('\n'));
	} finally { await host.stop(); }
});
