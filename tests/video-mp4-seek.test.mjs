// SilicTS MP4 seek tests. Project license not selected.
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
const reader = load('mp4-reader');
const { readMp4Aac } = load('mp4-aac', reader);

function words(...values) {
	const bytes = Buffer.alloc(4 * values.length);
	values.forEach((value, i) => bytes.writeUInt32BE(value, 4 * i));
	return bytes;
}
function box(kind, ...parts) {
	const payload = Buffer.concat(parts);
	return Buffer.concat([words(payload.length + 8), Buffer.from(kind), payload]);
}

function track(handler, mdhd, ...tables) {
	return box('trak', box('mdia', box('hdlr', words(0, 0), Buffer.from(handler)),
		box('mdhd', mdhd), box('minf', box('stbl', ...tables))));
}

const avc = box('avcC', Buffer.from('0142c00affe100046742c00a01000268ee', 'hex'));
function visual() {
	const entry = Buffer.alloc(78);
	entry.writeUInt16BE(320, 24);
	entry.writeUInt16BE(240, 26);
	return box('stsd', words(0, 1), box('avc1', entry, avc));
}

function source(clip, first, end) {
	return { async read(n, pos) {
		assert.ok(pos >= 0 && pos + n <= clip.length && n > 0 && n <= 4096);
		assert.ok(pos + n <= 8 || pos >= first, 'read skipped payload at ' + pos);
		assert.ok(!end || pos + n <= end || pos >= clip.readUInt32BE(0), 'read another track');
		return Buffer.from(clip.subarray(pos, pos + n));
	} };
}

// Video samples at 0, 40, 80, 140, 200, 260, 320, 380 ms. The second chunk
// run has a sync sample in the middle. Audio uses a single fixed-size chunk.
function movie(sync = [1, 3, 6, 8], mdhd = words(0, 0, 0, 1000)) {
	const frames = Array.from({ length: 8 }, (_, i) => Buffer.concat([words(2), Buffer.from([101, i])]));
	const audio = Buffer.concat(Array.from({ length: 14 }, (_, i) => Buffer.from([1, i])));
	const video = track('vide', mdhd, visual(),
		box('stts', words(0, 2, 2, 40, 6, 60)),
		box('stsz', words(0, 0, 8, ...frames.map(b => b.length))),
		box('stsc', words(0, 3, 1, 2, 1, 3, 3, 1, 4, 1, 1)),
		box('co64', words(0, 4, 0, 8, 0, 20, 0, 32, 0, 50)),
		sync ? box('stss', words(0, sync.length, ...sync)) : Buffer.alloc(0));
	const esds = box('esds', words(0), Buffer.from('0319000200041140150000000000fa000000fa0005021288060102', 'hex'));
	const sound = track('soun', words(0, 0, 0, 32000, 0),
		box('stsd', words(0, 1), box('mp4a', Buffer.alloc(28), esds)),
		box('stts', words(0, 1, 14, 1024)), box('stsz', words(0, 2, 14)),
		box('stsc', words(0, 1, 1, 14, 1)), box('stco', words(0, 1, 56)));
	return Buffer.concat([box('mdat', ...frames, audio), box('moov', video, sound)]);
}

test('MP4 seeks to the preceding sync sample, restores SPS/PPS and keeps absolute timestamps', async () => {
	const clip = movie();
	const times = [0, 40, 80, 140, 200, 260, 320, 380];
	for (const [startMs, first] of [[-1, 0], [0, 0], [79, 0], [80, 2], [259, 2], [260, 5], [377, 5],
		[380, 7], [439, 7], [440, 8], [9999, 8]]) {
		const events = [];
		const n = await reader.playMp4(source(clip, 8 + first * 6, 56), clip.length, {
			async h264(packet, ms) {
				assert.equal(packet.length, events.length === 1 ? 20 : 6);
				if (events.length === 1)
					assert.equal(packet.subarray(0, 14).toString('hex'), '000000016742c00a0000000168ee');
				assert.equal(packet.at(-1), first + events.length - 1);
				events.push(ms);
			},
		}, { startMs, duration(ms) { events.push(ms); } });
		assert.deepEqual(events, [440, ...times.slice(first)]);
		assert.equal(n, 8 - first);
	}
});

test('AAC starts at the packet spanning the actual video restart time', async () => {
	const clip = movie();
	for (const [startMs, first] of [[0, 0], [31, 0], [32, 1], [260, 8], [447, 13], [448, 14]]) {
		const events = [];
		const n = await readMp4Aac(source(clip, 56 + first * 2), clip.length, {
			configure(rate, channels) { assert.deepEqual([rate, channels], [32000, 1]); },
			async packet(adts, ms) {
				assert.equal(adts.at(-1), ms / 32);
				events.push(ms);
			},
		}, { startMs, duration(ms) { events.push(ms); } });
		assert.equal(n, 14 - first);
		assert.deepEqual(events, [448, ...Array.from({ length: n }, (_, i) => (first + i) * 32)]);
	}
});

test('No stss makes each frame seekable, including across timing and chunk run boundaries', async () => {
	for (const head of [words(0, 0, 0, 1000, 440), words(1 << 24, 0, 0, 0, 0, 1000, 0, 440)]) {
		const clip = movie(null, head);
		const events = [];
		const n = await reader.playMp4(source(clip, 32, 56), clip.length, {
			async h264(data, ms) { events.push(ms); },
		}, { startMs: 200, duration(ms) { events.push(ms); }, cancelled() { return events.length === 3; } });
		assert.deepEqual(events, [440, 200, 260]);
		assert.equal(n, 2);
	}
});

test('Large seeks skip entire sample size and offset table windows without reading any earlier payload', async () => {
	const n = 5000;
	const frames = Buffer.concat(Array(n).fill(Buffer.concat([words(2), Buffer.from([101, 1])])));
	const table = track('vide', words(0, 0, 0, 30000), visual(), box('stts', words(0, 1, n, 1001)),
		box('stsz', words(0, 0, n, ...Array(n).fill(6))), box('stsc', words(0, 1, 1, 1, 1)),
		box('stco', words(0, n, ...Array.from({ length: n }, (_, i) => 8 + 6 * i))));
	const clip = Buffer.concat([box('mdat', frames), box('moov', table)]);
	const data = source(clip, 8 + (n - 1) * 6);
	const startMs = Math.floor((n - 1) * 1001 / 30);
	let bytes = 0;
	const count = await reader.playMp4({ async read(n, position) {
		bytes += n;
		return data.read(n, position);
	} }, clip.length, {
		async h264(data, ms) { assert.equal(ms, startMs); },
	}, { startMs });
	assert.equal(count, 1);
	assert.ok(bytes < 2048, 'read ' + bytes + ' bytes');
});

test('Corrupt sync tables, timing runs and intra-chunk offsets are rejected before playback', async () => {
	const invalid = [[1, 6, 2], [1, 1], [0], [2], [1, 9]].map(rows => movie(rows));
	const badTime = movie();
	badTime.writeUInt32BE(0, badTime.indexOf('stts') + 16);
	invalid.push(badTime);
	const badSize = movie();
	badSize.writeUInt32BE(999, badSize.indexOf('stsz') + 16 + 4 * 4);
	for (const clip of invalid) {
		await assert.rejects(reader.playMp4(source(clip, 56), clip.length, {
			h264: assert.fail,
		}, { startMs: 1 }), /MP4/);
	}
	await assert.rejects(reader.playMp4(source(badSize, 56), badSize.length, {
		h264: assert.fail,
	}, { startMs: 270 }), /MP4 sample size/);
});
