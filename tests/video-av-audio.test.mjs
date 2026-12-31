// SilicTS MP4 audio flow control with a deterministic speaker. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

function sdkModule(name, imports, events = []) {
	const source = readFileSync(new URL('../sdk/video/' + name + '.ts', import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {
		target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
	}});
	const api = {};
	new Function('exports', 'require', 'console', 'i64', 'int', outputText)(api, name => imports[name],
		{log: (...args) => events.push(args), error: (...args) => events.push(args)}, Number,
		Object.assign(n => Math.trunc(n), {tryFrom: n => Number.isInteger(n) ? n : undefined}));
	return api;
}

function speaker(decoder, packets) {
	const events = [];
	const imports = {
		'../fs/index': { async open() { return {async close() { events.push('file closed'); }}; } },
		'../audio/aac': { async open() { return decoder; } },
		'./mp4-aac': {
			async readMp4Aac(file, size, sink, options) {
				events.push(['seek', options.startMs]);
				if (packets === null) return 0;
				sink.configure(32000, 1);
				for (const packet of packets) await sink.packet(packet, 0);
			},
		},
	};
	const api = sdkModule('soundtrack', imports, events);
	const controls = {interrupted: () => false, notify: () => events.push('done')};
	return {audio: new api.Soundtrack('/sd/video/clip.mp4', undefined, controls), events};
}

test('a paused AAC drain retries after resume, without replaying any accepted bytes', {timeout: 3000}, async () => {
	const written = [];
	const pauses = [];
	let timeout;
	let finishes = 0;
	let closed = 0;
	const decoder = {
		async write(data) {
			assert.ok(data.length <= 4096);
			const count = Math.min(data.length, 555);
			// The device copies accepted bytes before resolving the write.
			written.push(Buffer.from(data.subarray(0, count)));
			return count;
		},
		async info() { return {sampleRate: 0}; },
		async finish() {
			finishes++;
			if (finishes === 1) await new Promise((_, reject) => { timeout = reject; });
		},
		async pause(paused) {
			pauses.push(paused);
			if (paused) timeout(new Error('ETIMEDOUT'));
		},
		async close() { closed++; },
	};
	const packets = [Buffer.alloc(3200, 1), Buffer.alloc(1100, 2), Buffer.alloc(257, 3)];
	const {audio, events} = speaker(decoder, packets);
	await audio.start(20000, 6000);
	assert.equal(finishes, 1);
	assert.deepEqual(Buffer.concat(written), Buffer.concat(packets));
	await audio.pause(true);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(finishes, 1);
	assert.equal(audio.done, false);
	await audio.pause(false);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(audio.done, true);
	assert.equal(finishes, 2);
	assert.deepEqual(pauses, [true, false]);
	await audio.close();
	assert.equal(closed, 1);
	assert.deepEqual(events, [['seek', 6000], ['AAC decoder opened'], 'file closed', ['MP4 AAC', 32000, 'Hz', 1, 'channels'], 'done']);
});

test('skipping during speaker backpressure cancels the pending write and releases the SD cursor', {timeout: 3000}, async () => {
	let cancel;
	let writes = 0;
	const decoder = {
		async write(data) {
			if (++writes === 1) return data.length;
			return await new Promise((_, reject) => { cancel = reject; });
		},
		async info() { return {sampleRate: 32000}; },
		async close() { cancel(new Error('ECANCELED')); },
	};
	const {audio, events} = speaker(decoder, [Buffer.alloc(4096), Buffer.alloc(4096)]);
	await audio.start(12000, 0);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(writes, 2);
	await audio.close();
	assert.deepEqual(events, [['seek', 0], ['AAC decoder opened'], 'file closed', 'done']);
	assert.equal(audio.done, true);
});

// Exercise the public controls against a deferred decoder. No display, SD
// content, audio hardware or wall-clock deadline is needed for these checks.
test('live volume coalesces during EOF drain and follows a paused seek', {timeout: 3000}, async () => {
	const tick = () => new Promise(resolve => setImmediate(resolve));
	const events = [];
	let acknowledge, drain;
	const controlsApi = sdkModule('controls', {});
	const controls = new controlsApi.VideoControls();
	const {createAudioOutput} = sdkModule('../audio/output', {});
	const output = createAudioOutput({volume: 80});
	const native = {
		isSimulated: () => true,
		async aacOpen(level) { events.push(['open', level]); return {}; },
		async encodedWrite(handle, data) { return data.length; },
		async encodedFinish() { await new Promise(resolve => { drain = resolve; }); },
		async audioVolume(handle, value) {
			events.push(['volume', value]);
			if (value === 40) await new Promise(resolve => { acknowledge = resolve; });
		},
		async encodedPause(handle, paused) { events.push(['pause', paused]); },
		async audioClose() { events.push(['close']); drain(); },
	};
	const encoded = sdkModule('../audio/encoded', {'./native': native});
	const aac = sdkModule('../audio/aac', {'./native': native, './encoded': encoded});
	const {Soundtrack} = sdkModule('soundtrack', {
		'../fs/index': { async open() { return {async close() {}}; } },
		'../audio/aac': aac,
		'./mp4-aac': {
			async readMp4Aac(file, size, sink) {
				sink.configure(32000, 1);
				await sink.packet(Buffer.alloc(10), 0);
			},
		},
	});
	const player = sdkModule('av', {
		'../system': {timer: {getMicroseconds: () => 1000}},
		'../system/deadline': {remainingMilliseconds: () => 0},
		'./file': {
			async playMp4File(surface, path, options) {
				options.duration(2000);
				await options.beforeFrame(options.startMs, 12000);
				return 1;
			},
		},
		'./controls': controlsApi,
		'./soundtrack': {Soundtrack},
	});
	assert.throws(() => output.setVolume(-1), /0\.\.100/);
	assert.throws(() => output.setVolume(101), /0\.\.100/);
	assert.throws(() => output.setVolume(1.5), /0\.\.100/);
	assert.equal(output.getVolume(), 80);
	const playing = player.playVideoFile({}, '/sd/video/clip.mp4', { controls, audio: output });
	await tick();
	assert.deepEqual(events, [['open', 80]]);
	output.setVolume(40);
	await tick();
	output.setVolume(60);
	output.setVolume(70);
	await tick();
	assert.deepEqual(events, [['open', 80], ['volume', 40]]);
	acknowledge();
	await tick();
	controls.pause(true);
	await tick();
	output.setVolume(0);
	await tick();
	assert.deepEqual(events.slice(2), [['volume', 70], ['pause', true], ['volume', 0]]);
	controls.seek(1000);
	await tick();
	assert.deepEqual(events.slice(5), [['close']]);
	output.setVolume(85);
	controls.pause(false);
	await tick();
	assert.deepEqual(events.slice(6), [['open', 85]]);
	drain();
	await playing;
	assert.deepEqual(events.slice(7), [['close']]);
});

test('speaker keeps the latest level across an in-flight open and an old session completion', async () => {
	const {createAudioOutput} = sdkModule('../audio/output', {});
	const output = createAudioOutput({volume: 20});
	const events = [];
	const pending = [];
	let session = 0;
	const native = {
		isSimulated: () => true,
		async aacOpen(level) { events.push(['open', level]); return ++session; },
		async audioVolume(handle, level) {
			events.push([handle, level]);
			await new Promise(resolve => pending.push(resolve));
		},
		async audioClose() {},
	};
	const encoded = sdkModule('../audio/encoded', {'./native': native});
	const aac = sdkModule('../audio/aac', {'./native': native, './encoded': encoded});
	const opening = aac.open({output});
	output.setVolume(30);
	const first = await opening;
	await first.close();
	output.setVolume(40);
	const second = await aac.open({output});
	output.setVolume(50);
	pending.shift()();
	await new Promise(resolve => setImmediate(resolve));
	output.setVolume(60);
	assert.deepEqual(events, [['open', 20], [1, 30], ['open', 40], [2, 50]]);
	pending.shift()();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(events.at(-1), [2, 60]);
	pending.shift()();
	await new Promise(resolve => setImmediate(resolve));
	const muted = second.setVolume(0);
	pending.shift()();
	await muted;
	output.setVolume(60);
	assert.deepEqual(events.slice(-2), [[2, 0], [2, 60]]);
	pending.shift()();
	await second.close();
});

test('a file with no audio track reports why it is silent without opening a decoder', async () => {
	const {audio, events} = speaker({}, null);
	await audio.start(12000, 0);
	await audio.close();
	assert.deepEqual(events, [['seek', 0], ['MP4: no audio track'], 'file closed', 'done']);
});

test('the speaker clock suppresses late painting while decoding references and preserving the final picture', async () => {
	let now = 1000000, audio;
	const events = [];
	const system = {timer: {getMicroseconds: () => now}};
	const deadline = {remainingMilliseconds: () => 0};
	const media = sdkModule('mp4', {
		'../system': system,
		'../system/deadline': deadline,
		'./mp4-reader': {
			async playMp4(source, size, sink, options) {
				options.duration(500);
				for (let i = 0; i < 5; i++) {
					now = [1000000, 1100000, 1300000, 1400000, 1500000][i];
					await sink.h264(Buffer.from([i]), 100 * i);
				}
				audio.done = true;
				return 5;
			},
		},
	});
	const player = sdkModule('av', {
		'../system': system,
		'../system/deadline': deadline,
		'./controls': sdkModule('controls', {}),
		'./soundtrack': {Soundtrack: class {
			constructor() { audio = this; }
			async start() {}
			async playedMicros() { return now - 1000000; }
			async close() { events.push('speaker closed'); }
		}},
		'./file': {playMp4File: (surface, path, options) => media.playMp4(surface, {}, 1000, options)},
	});
	let busy = false;
	const submit = async (op, packet) => {
		assert.equal(busy, false);
		busy = true;
		await new Promise(resolve => setImmediate(resolve));
		events.push([op, packet[0]]);
		busy = false;
	};
	await player.playVideoFile({
		presentH264: data => submit('show', data),
		advanceH264: data => submit('advance', data),
		async closeH264() { assert.equal(busy, false); events.push('video closed'); },
	}, '/sd/video/clip.mp4');
	assert.deepEqual(events, [['show', 0], ['show', 1], ['advance', 2], ['show', 3], ['show', 4],
		'video closed', 'speaker closed']);
});
