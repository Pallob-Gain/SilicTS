// SilicTS compile-time audio endpoint selection. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { firmwareAudioDecoders } from '../tools/firmware-audio-decoders.mjs';
import { firmwareFeatures } from '../tools/firmware-features.mjs';
import { startHost } from './network-fixtures.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tools = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug');
const executable = name => join(tools, name + (process.platform === 'win32' ? '.exe' : ''));
const reference = 'uvm-esp32s3-reference';
const boardAudio = {
	driver: 'es8311',
	control: { port: 0, sda: 16, scl: 15, address: 0x18, frequencyHz: 400000 },
	i2s: { port: 0, mclk: 4, bclk: 5, ws: 7, dataOut: 8, dataIn: 6 },
	amplifier: { pin: 1, activeLevel: 0 },
	speakerChannels: 1, microphoneChannels: 1,
};

function compile(source, target = 'ES3C28P') {
	return compileSource(source, { fileName: join(root, 'out', 'audio-resources.tsx'), target });
}

function build(t, source, target) {
	const binary = compile(source, target);
	mkdirSync(join(root, 'out'), { recursive: true });
	const dir = mkdtempSync(join(root, 'out', 'audio-resources-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	writeFileSync(input, binary);
	const result = spawnSync(executable('uvm-aot'), [input, '--describe'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const description = JSON.parse(result.stdout);
	return {
		input, audio: description.application.audio, features: firmwareFeatures(description),
		codecs: firmwareAudioDecoders(description).codecs, imports: description.nativeImports.map(binding => binding.name),
	};
}

test('duplex endpoints inherit the board wiring and preserve runtime volume evaluation', async t => {
	const { input, audio, codecs } = build(t, `
		import { createAudioOutput, createAudioInput, open } from '@silicts/audio';
		const speaker = createAudioOutput();
		const mic = createAudioInput();
		function volume(level: int): int { console.log('VOLUME', level); return level; }
		try {
			const invalid = await open({ output: speaker, input: mic, volume: volume(101) });
			await invalid.close();
		} catch (error) { console.log('REJECTED', error instanceof Error); }
		const device = await open({ output: speaker, input: mic, volume: volume(25) });
		const pcm = await device.read(16);
		console.log('BYTES', await device.write(pcm));
		await device.close();
		console.log('DONE');
	`);
	assert.deepEqual(audio, boardAudio);
	assert.deepEqual(codecs, []);
	const host = startHost(executable('uvm-runtime'), [input], root);
	try {
		await host.waitLog(log => log === 'DONE');
		assert.deepEqual(host.logs, ['VOLUME 101', 'REJECTED true', 'VOLUME 25', 'BYTES 16', 'DONE']);
	} finally { await host.stop(); }
});

test('speaker volume survives PCM, stream and decoder sessions on the selected pins', async t => {
	const { input, audio, imports } = build(t, `
		import { createAudioOutput, open, openStream } from '@silicts/audio';
		import { open as aac } from '@silicts/audio/aac';
		import { open as mp3 } from '@silicts/audio/mp3';
		const output = createAudioOutput({ volume: 100, connection: { dataOut: 14 }, amplifier: null });
		console.log('INITIAL', output.getVolume());
		const device = await open({ output });
		output.setVolume(0);
		await device.close();
		console.log('CLOSED', output.getVolume());
		output.setVolume(37);
		const stream = await openStream({ output });
		console.log('STREAM', output.getVolume());
		output.setVolume(20);
		output.setVolume(45);
		await stream.write(Buffer.alloc(32));
		await stream.close();
		const first = await aac({ output });
		console.log('AAC', output.getVolume());
		output.setVolume(52);
		await first.close();
		const second = await mp3({ output });
		console.log('MP3', output.getVolume());
		try { output.setVolume(101); } catch (error) { console.log('RANGE', error instanceof Error); }
		try { output.setVolume(1.5); } catch (error) { console.log('FRACTION', error instanceof Error); }
		await second.close();
		console.log('DONE', output.getVolume());
	`);
	assert.deepEqual(audio, { ...boardAudio, i2s: { ...boardAudio.i2s, dataOut: 14, dataIn: null }, amplifier: null, microphoneChannels: 0 });
	assert.ok(imports.includes('silicts.audio.volume'));
	const host = startHost(executable('uvm-runtime'), [input], root);
	try {
		await host.waitLog(log => log.startsWith('DONE'));
		assert.deepEqual(host.logs, ['INITIAL 100', 'CLOSED 0', 'STREAM 37', 'AAC 45', 'MP3 52', 'RANGE true', 'FRACTION true', 'DONE 52']);
	} finally { await host.stop(); }
});

test('an unconfigured speaker supports live controls without explicit wiring', async t => {
	const { input, audio } = build(t, `
		import { createAudioOutput, open } from '@silicts/audio';
		import type { AudioOutput } from '@silicts/audio';
		function configure(out: AudioOutput): void {
			console.log('DEFAULT', out.getVolume());
			out.setVolume(63);
		}
		const speaker = createAudioOutput();
		function level(out: AudioOutput): int { return out.getVolume(); }
		configure(speaker);
		const pcm = await open({ output: speaker });
		console.log('OPEN', level(speaker));
		await pcm.close();
		console.log('DONE');
	`);
	assert.equal(audio.i2s.dataOut, boardAudio.i2s.dataOut);
	const host = startHost(executable('uvm-runtime'), [input], root);
	try {
		await host.waitLog(log => log === 'DONE');
		assert.deepEqual(host.logs, ['DEFAULT 25', 'OPEN 63', 'DONE']);
	} finally { await host.stop(); }
});

test('speaker rejects an invalid initial volume at compile time', () => {
	assert.throws(() => compile(`
		import { createAudioOutput } from '@silicts/audio';
		const speaker = createAudioOutput({ volume: 101 });
		console.log(speaker.getVolume());
	`), /volume.*0\.\.100/i);
});

test('one external ES8311 serves PCM streaming, AAC and MP3 on a board without onboard audio', t => {
	const { audio, features, codecs, imports } = build(t, `
		import { createAudioOutput, openStream } from '@silicts/audio';
		import * as aac from '@silicts/audio/aac';
		import * as mp3 from '@silicts/audio/mp3';
		const output = createAudioOutput({
			driver: 'es8311',
			control: { port: 'I2C0', sda: 16, scl: 15, address: 0x18, frequencyHz: 400000 },
			connection: { port: 'I2S0', mclk: 4, bclk: 5, ws: 7, dataOut: 14 },
			amplifier: { enablePin: 1, activeLevel: 0 },
		});
		const stream = await openStream({ output }); await stream.close();
		const first = await aac.open({ output }); await first.close();
		const second = await mp3.open({ output }); await second.close();
	`, reference);
	assert.deepEqual(audio, { ...boardAudio, i2s: { ...boardAudio.i2s, dataOut: 14, dataIn: null }, microphoneChannels: 0 });
	assert.equal(features.audioDriver, 'es8311');
	assert.deepEqual(codecs, ['mp3', 'aac']);
	assert.ok(imports.includes('silicts.audio.stream.open'));
});

test('input-only overrides leave the speaker pins and amplifier free', t => {
	const { audio } = build(t, `
		import * as audio from '@silicts/audio';
		const input = audio.createAudioInput({ connection: { dataIn: 14 } });
		const device = await audio.open({ input }); await device.close();
	`);
	assert.deepEqual(audio, { ...boardAudio, i2s: { ...boardAudio.i2s, dataOut: null, dataIn: 14 }, amplifier: null, speakerChannels: 0 });
});

const video = `
	import { View, render } from '@silicts/ui';
	import { Video } from '@silicts/widgets';
	import { createDisplay } from '@silicts/display';
	import { createVideoRef } from '@silicts/video';
	import * as av from '@silicts/video/av';
	import { createAudioOutput } from '@silicts/audio';
	const ref = createVideoRef();
	function App() { return <View><Video ref={ref} width={320} height={240} /></View>; }
	render(App, { display: createDisplay() });
	const controls = new av.VideoControls();
	const speaker = createAudioOutput({ connection: { dataOut: 14 }, amplifier: null });
`;

test('video selects the requested output and disables the board amplifier', t => {
	const { audio, codecs } = build(t, video + `
		const options = { audio: speaker, controls };
		await av.playVideoFile(ref.current!, '/sd/example.mp4', options);
	`);
	assert.deepEqual(audio, { ...boardAudio, i2s: { ...boardAudio.i2s, dataOut: 14, dataIn: null }, amplifier: null, microphoneChannels: 0 });
	assert.deepEqual(codecs, ['aac']);
});

test('silent video keeps playback controls and omits the unused speaker, codec and audio bindings', t => {
	const { audio, codecs, features, imports } = build(t, video + `await av.playVideoFile(ref.current!, '/sd/example.mp4', { audio: false, controls });`);
	assert.ok(features.filesystem && imports.includes('silicts.video.h264.present'));
	assert.deepEqual(imports.filter(name => name.startsWith('silicts.audio.')), []);
	assert.equal(features.audio, false);
	assert.equal(features.audioDriver, null);
	assert.ok(audio == null);
	assert.deepEqual(codecs, []);
});

test('unused endpoint declarations do not require onboard audio or select a driver', t => {
	const { audio, features } = build(t, `
		import { createAudioOutput } from '@silicts/audio';
		const unused = createAudioOutput({ volume: 70 });
		console.log('No audio');
	`, reference);
	assert.ok(audio == null);
	assert.equal(features.audio, false);
	assert.equal(features.audioDriver, null);
});

test('endpoint selection rejects missing defaults, overlapping pins, incompatible duplex clocks and multiple outputs', () => {
	const base = `import { createAudioInput, createAudioOutput, open } from '@silicts/audio';`;
	const speaker = `const speaker = createAudioOutput(); await open({ output: speaker });`;
	assert.throws(() => compile(base + speaker, reference), /no defaultAudio|no default audio/i);
	assert.throws(() => compile(base + `
		const output = createAudioOutput({ connection: { dataOut: 7 } });
		await open({ output });
	`), /conflict.*GPIO7/i);
	assert.throws(() => compile(base + `
		const output = createAudioOutput({ connection: { ws: 7 } });
		const input = createAudioInput({ connection: { ws: 14 } });
		await open({ output, input });
	`), /conflicting audio connection\.ws/i);
	assert.throws(() => compile(base + speaker + `
		const other = createAudioOutput({ connection: { dataOut: 14 } });
		await open({ output: other });
	`), /conflicting|multiple|only one|different audio/i);
});

test('a silent call can share the application with an audible call without reserving the board audio route', t => {
	const { audio, codecs } = build(t, video + `
		const muted = false;
		await av.playVideoFile(ref.current!, '/sd/muted.mp4', { audio: muted });
		await av.playVideoFile(ref.current!, '/sd/music.mp4', { audio: speaker });
	`);
	assert.equal(audio.i2s.dataOut, 14);
	assert.deepEqual(codecs, ['aac']);
});

test('compiler rejects overwritten options, conflicting default routes and a stream with no output', () => {
	const base = `import { createAudioInput, createAudioOutput, open, openStream } from '@silicts/audio';`;
	assert.throws(() => compile(base + `
		const settings = { output: createAudioOutput(), volume: 20 };
		settings.volume = 30;
		await open(settings);
	`), /static endpoint options/);
	assert.throws(() => compile(base + `
		const output = createAudioOutput({ connection: { dataOut: 14 } });
		await open({ output });
		await open();
	`), /Conflicting default and explicit audio/);
	assert.throws(() => compile(base + `
		const input = createAudioInput();
		await openStream({ input });
	`), /openStream requires an explicit output/);
});

test('default duplex selectors add no package bytes to PCM and compressed playback', () => {
	const imports = `
		import { openStream, createAudioInput, createAudioOutput } from '@silicts/audio';
		import { open as mp3 } from '@silicts/audio/mp3';
		import { open as aac } from '@silicts/audio/aac';
	`;
	const program = explicit => imports + (explicit ? `
		const output = createAudioOutput();
		const input = createAudioInput();
	` : '') + `
		const stream = await openStream({ ${explicit ? 'output, input,' : ''} sampleRate: 16000, volume: 30 });
		await stream.close();
		const first = await mp3({ ${explicit ? 'output,' : ''} volume: 15 });
		await first.close();
		const second = await aac({ ${explicit ? 'output,' : ''} volume: 25 });
		await second.close();
	`;
	assert.ok(compile(program(true)).equals(compile(program(false))));
});
