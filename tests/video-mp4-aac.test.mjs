// SilicTS MP4-to-ADTS streaming tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function load(name, reader) {
	const source = readFileSync(new URL('../sdk/video/' + name + '.ts', import.meta.url), 'utf8');
	const { outputText } = ts.transpileModule(source, { compilerOptions: {
		target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
	} });
	const api = {};
	new Function('exports', 'require', 'int', 'i64', 'u8', outputText)(api, specifier => {
		assert.equal(specifier, './mp4-reader');
		return reader;
	}, Math.trunc, Math.trunc, n => n & 255);
	return api;
}
const { readMp4Aac } = load('mp4-aac', load('mp4-reader'));

function words(...values) {
	const bytes = Buffer.alloc(4 * values.length);
	values.forEach((value, i) => bytes.writeUInt32BE(value, 4 * i));
	return bytes;
}
function box(kind, ...parts) {
	const payload = Buffer.concat(parts);
	return Buffer.concat([words(payload.length + 8), Buffer.from(kind), payload]);
}
function descriptor(tag, ...parts) {
	const bytes = Buffer.concat(parts);
	assert.ok(bytes.length < 128);
	return Buffer.concat([Buffer.from([tag, 0x80, 0x80, 0x80, bytes.length]), bytes]);
}

const handler = name => box('hdlr', words(0, 0), Buffer.from(name));
const video = box('trak', box('mdia', handler('vide')));
const first = Buffer.from([1, 2, 3]);
const second = Buffer.from([4, 5]);
function movie({ asc = [0x12, 0x88, 0x56, 0xe5, 0], kind = 'mp4a', object = 64,
	stream = 0x15, sample = first, es, version = 0 } = {}) {
	const esds = es ?? descriptor(3, Buffer.from([0, 1, 0]),
		descriptor(4, Buffer.from([object, stream]), Buffer.alloc(11), descriptor(5, Buffer.from(asc))),
		descriptor(6, Buffer.from([2])));
	const entry = Buffer.alloc(28);
	entry.writeUInt16BE(version, 8);
	entry.writeUInt16BE(2, 16); // FFmpeg may write stereo here even with a mono AudioSpecificConfig.
	const audio = box(kind, entry, box('esds', words(0), esds));
	const table = box('stbl',
		box('stsd', words(0, 1), audio),
		box('stts', words(0, 1, 2, 1024)),
		box('stsc', words(0, 1, 1, 2, 1)),
		box('stsz', words(0, 0, 2, sample.length, second.length)),
		box('stco', words(0, 1, 8)));
	const sound = box('mdia', handler('soun'), box('mdhd', words(0, 0, 0, 32000)), box('minf', table));
	return Buffer.concat([box('mdat', sample, second), box('moov', video, box('trak', sound))]);
}
async function read(data, sink) {
	return readMp4Aac({
		async read(maximum, position) {
			assert.ok(maximum <= 4096);
			return data.subarray(position, position + Math.min(11, maximum));
		},
	}, data.length, sink);
}

test('AudioSpecificConfig supplies the mono layout and each awaited packet is a complete ADTS frame', async () => {
	const events = [];
	const count = await read(movie(), {
		configure(rate, channels) { events.push([rate, channels]); },
		async packet(data, atMs) {
			await new Promise(resolve => setImmediate(resolve));
			events.push([atMs, ...data]);
		},
	});
	assert.equal(count, 2);
	assert.deepEqual(events, [
		[32000, 1],
		[0, 0xff, 0xf1, 0x54, 0x40, 0x01, 0x5f, 0xfc, ...first],
		[32, 0xff, 0xf1, 0x54, 0x40, 0x01, 0x3f, 0xfc, ...second],
	]);
});

test('adjacent AAC packets share one bounded read while retaining separate ADTS headers', async () => {
	const data = movie();
	const reads = [], packets = [];
	await readMp4Aac({
		async read(count, position) {
			if (position >= 8 && position < 13) reads.push([position, count]);
			return data.subarray(position, position + count);
		},
	}, data.length, {
		configure() {},
		async packet(frame) { packets.push(frame.subarray(7)); },
	});
	assert.deepEqual(reads, [[8, 5]]);
	assert.deepEqual(packets, [first, second]);
});

test('Video-only movies leave the audio sink untouched', async () => {
	assert.equal(await read(box('moov', video), { configure: assert.fail, packet: assert.fail }), 0);
});

test('Stereo AAC-LC supports an exact 4096-byte frame including its ADTS header', async () => {
	const sample = Buffer.alloc(4089, 0x71);
	const frames = [];
	const sink = {
		configure(rate, channels) { assert.deepEqual([rate, channels], [44100, 2]); },
		async packet(data) { frames.push(data); },
	};
	const asc = [0x12, 0x10];
	await read(movie({ asc, sample }), sink);
	assert.deepEqual([...frames[0].subarray(0, 7)], [0xff, 0xf1, 0x50, 0x82, 0, 0x1f, 0xfc]);
	assert.deepEqual(frames[0].subarray(7), sample);
	await assert.rejects(read(movie({ asc, sample: Buffer.alloc(4090) }), sink), /budget/);
	assert.equal(frames.length, 2);
});

test('Unsupported codecs, malformed descriptors and non-LC configurations fail before opening audio', async () => {
	const sink = { configure: assert.fail, packet: assert.fail };
	for (const [options, error] of [
		[{ kind: 'ac-3' }, /codec ac-3/],
		[{ version: 1 }, /sample version/],
		[{ object: 0x6b }, /MPEG-4 AAC/],
		[{ stream: 0x11 }, /MPEG-4 AAC/],
		[{ es: Buffer.from([3, 0x80, 1]) }, /descriptor/],
		[{ asc: [0x12] }, /AAC-LC/],
		[{ asc: [0x2a, 0x10] }, /AAC-LC/],
		[{ asc: [0x12, 0x14] }, /AAC-LC/],
		[{ asc: [0x12, 0x10, 0x56, 0xe5, 0x80] }, /extension/],
		[{ asc: [0x17, 0x90] }, /sample rate/],
		[{ asc: [0x12, 0x00] }, /mono or stereo/],
		[{ asc: [0x12, 0x30] }, /mono or stereo/],
	]) await assert.rejects(read(movie(options), sink), error);
});
