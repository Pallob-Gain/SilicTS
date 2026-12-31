// SilicTS Music directory I/O bounds. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../examples/music/src/directory.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, {compilerOptions: {
	target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
}}).outputText;

// Generate names on demand. A scan at open or a second read of the
// lookahead entry fails the read-count assertions, even on a huge drive.
function fixture(count, entry = i => ({name: i + '.MP3', isFile: () => true})) {
	const io = {opens: 0, closes: 0, reads: 0};
	const fs = {
		async opendir(path) {
			assert.equal(path, '/sd/music');
			assert.equal(io.opens, io.closes);
			io.opens++;
			let position = 0, closed = false;
			return {
				async readBatch(n) {
					assert.ok(!closed && n > 0 && n <= 16);
					const result = [];
					while (position < count && result.length < n) {
						io.reads++;
						result.push(entry(++position));
					}
					return result;
				},
				async read() { return (await this.readBatch(1))[0] ?? null; },
				async close() { assert.equal(closed, false); io.closes++; closed = true; },
			};
		},
	};
	const api = {};
	new Function('require', 'exports', js)(() => fs, api);
	return {directory: new api.MusicDirectory('/sd/music'), io};
}

test('Music reads only one page and a lookahead, then resumes from the live cursor', async () => {
	const {directory, io} = fixture(100000);
	assert.equal((await directory.readPage(0)).at(-1), '8.MP3');
	assert.deepEqual(io, {opens: 1, closes: 0, reads: 9});
	assert.equal((await directory.readPage(1))[0], '9.MP3');
	assert.equal(io.reads, 17);
	assert.deepEqual(await directory.adjacent(17, true), {index: 17, name: '17.MP3'});
	assert.equal(io.reads, 17);
	assert.deepEqual(await directory.adjacent(18, true), {index: 18, name: '18.MP3'});
	assert.equal(io.reads, 18);
	assert.equal((await directory.readPage(0))[0], '1.MP3');
	assert.deepEqual(io, {opens: 2, closes: 1, reads: 27});
	await directory.close();
	assert.equal(io.closes, 2);
});

test('Unrelated files consume a slot, exact multiples end without an empty page', async () => {
	const {directory, io} = fixture(16, i => ({
		isFile: () => i !== 9,
		name: i === 9 ? 'folder.mp3' : i === 10 ? 'track.WAV' : i === 15 ? 'last.aAc' : 'notes.txt',
	}));
	assert.deepEqual(await directory.readPage(0), Array(8).fill(''));
	assert.equal(directory.hasMore(), true);
	assert.deepEqual(await directory.readPage(1), ['', 'track.WAV', '', '', '', '', 'last.aAc', '']);
	assert.equal(directory.hasMore(), false);
	assert.deepEqual(io, {opens: 1, closes: 1, reads: 16});
	assert.deepEqual(await directory.adjacent(14, false), {index: 10, name: 'track.WAV'});
	assert.deepEqual(await directory.adjacent(11, true), {index: 15, name: 'last.aAc'});
	assert.equal(await directory.adjacent(16, true), null);
	assert.equal(io.opens, io.closes);
});

test('A failed directory read releases the cursor before another attempt', async () => {
	let fail = true;
	const {directory, io} = fixture(80, i => {
		if (fail && i === 10) throw new Error('card removed');
		return {name: i + '.mp3', isFile: () => true};
	});
	await directory.readPage(0);
	await assert.rejects(directory.readPage(1), /card removed/);
	assert.equal(io.closes, 1);
	assert.equal(directory.hasMore(), false);
	fail = false;
	assert.equal((await directory.readPage(1))[0], '9.mp3');
	await directory.close();
	assert.equal(io.closes, 2);
});
