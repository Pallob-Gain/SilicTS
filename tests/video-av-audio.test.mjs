// SilicTS MP4 audio flow control with a deterministic speaker. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

function speaker(decoder, packets) {
	const events = [];
	const imports = {
		'../fs/index': { async open() { return {async close() { events.push('file closed'); }}; } },
		'../audio/aac': { async open() { return decoder; } },
		'./mp4-aac': {
			async readMp4Aac(file, size, sink, options) {
				events.push(['seek', options.startMs]);
				sink.configure(32000, 1);
				for (const packet of packets) await sink.packet(packet, 0);
			},
		},
	};
	const source = readFileSync(new URL('../sdk/video/soundtrack.ts', import.meta.url), 'utf8');
	const {outputText} = ts.transpileModule(source, {compilerOptions: {
		target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
	}});
	const api = {};
	new Function('exports', 'require', 'console', outputText)(api, name => imports[name], {log: (...args) => events.push(args)});
	const controls = {interrupted: () => false, notify: () => events.push('done')};
	return {audio: new api.Soundtrack('/sd/video/clip.mp4', 25, controls), events};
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
	assert.deepEqual(events, [['seek', 6000], 'file closed', ['MP4 AAC', 32000, 'Hz', 1, 'channels'], 'done']);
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
	assert.deepEqual(events, [['seek', 0], 'file closed', 'done']);
	assert.equal(audio.done, true);
});
