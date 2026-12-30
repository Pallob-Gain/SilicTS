// SilicTS card-video preparation checks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const tool = resolve(import.meta.dirname, '../tools/prepare-card-video.mjs');
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const ffprobe = process.env.FFPROBE || ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');

async function workspace(t) {
	const dir = await mkdtemp(join(tmpdir(), 'silicts-video-prep-'));
	t.after(() => rm(dir, {recursive: true, force: true}));
	return dir;
}

function run(program, args, env = process.env) {
	return spawnSync(program, args, {encoding: 'utf8', env, timeout: 60000, windowsHide: true});
}

test('video folder arguments require one unambiguous source and destination', async t => {
	const dir = await workspace(t);
	const output = join(dir, 'converted clips');
	const help = run(process.execPath, [tool, '--help']);
	assert.equal(help.status, 0);
	assert.match(help.stdout, /--input .*--output /);
	for (const args of [
		['--input', dir],
		['--output', output],
		['--input', dir, '--output', output, dir],
		['-i', dir, '--in', dir, '-o', output],
		['--input', dir, '--output', output, '--out', dir],
	]) {
		const result = run(process.execPath, [tool, ...args]);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Usage/);
	}
	assert.deepEqual(await readdir(dir), []);
	const empty = run(process.execPath, [tool, '--in', dir, '--out', output]);
	assert.equal(empty.status, 1);
	assert.match(empty.stderr, /No MP4 files/);
});

test('video preparation rejects invalid formats and keeps existing files on failure', async t => {
	const dir = await workspace(t);
	const file = join(dir, 'input.mp4');
	await writeFile(file, 'untouched');
	const args = [tool, '--out', dir, '--format'];
	const invalid = run(process.execPath, [...args, 'bogus', file]);
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /--format mjpeg\|h264/);
	const recursive = run(process.execPath, [...args, 'h264', dir]);
	assert.equal(recursive.status, 1);
	assert.match(recursive.stderr, /separate output folder/);
	for (const format of ['mjpeg', 'h264']) {
		const unavailable = run(process.execPath, [...args, format, file], {...process.env, FFMPEG: join(dir, 'missing-ffmpeg')});
		assert.equal(unavailable.status, 1);
		assert.match(unavailable.stderr, /Could not launch FFmpeg/);
	}
	assert.deepEqual(await readdir(dir), ['input.mp4']);
	assert.equal(await readFile(file, 'utf8'), 'untouched');
});

test('H.264 preparation produces independent, bounded Constrained Baseline MP4 parts', {timeout: 90000}, async t => {
	const encoders = run(ffmpeg, ['-hide_banner', '-encoders']);
	if (!encoders.stdout?.includes('libx264') || run(ffprobe, ['-version']).status !== 0)
		return t.skip('Requires local FFmpeg with libx264 and FFprobe');
	const dir = await workspace(t);
	const input = join(dir, 'source clips');
	const output = join(dir, 'converted clips');
	await mkdir(input);
	const clip = join(input, 'test clip.MP4');
	const generated = run(ffmpeg, [
		'-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x54:rate=2',
		'-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '241',
		'-c:v', 'mpeg4', '-c:a', 'aac', clip,
	]);
	assert.equal(generated.status, 0, generated.stderr);
	const converted = run(process.execPath, [tool, '--input', input, '--output', output, '--format', 'h264']);
	assert.equal(converted.status, 0, converted.stderr);
	const files = (await readdir(output)).sort();
	assert.deepEqual(files, ['test clip-0001.mp4', 'test clip-0002.mp4']);
	let frames = 0;
	for (const name of files) {
		const path = join(output, name);
		assert.ok((await stat(path)).size < 16 * 1024 * 1024);
		const probe = run(ffprobe, [
			'-v', 'error', '-show_entries',
			'stream=codec_name,profile,width,height,pix_fmt,has_b_frames,r_frame_rate:packet=pts_time,size,flags',
			'-of', 'json', path,
		]);
		assert.equal(probe.status, 0, probe.stderr);
		const {streams, packets} = JSON.parse(probe.stdout);
		assert.deepEqual(streams, [{
			codec_name: 'h264', profile: 'Constrained Baseline', width: 320, height: 240,
			pix_fmt: 'yuv420p', has_b_frames: 0, r_frame_rate: '10/1',
		}]);
		assert.match(packets[0].flags, /K/);
		assert.equal(Number(packets[0].pts_time), 0);
		assert.ok(packets.every(packet => Number(packet.size) < 60 * 1024));
		frames += packets.length;
	}
	assert.equal(frames, 2410);
	// Supply a tiny second input so the collision check is quick.
	const short = join(dir, 'test clip.mp4');
	const fixture = run(ffmpeg, ['-v', 'error', '-i', clip, '-t', '1', '-c', 'copy', short]);
	assert.equal(fixture.status, 0, fixture.stderr);
	const before = await readFile(join(output, files[0]));
	const collision = run(process.execPath, [tool, '--format', 'h264', '--out', output, short]);
	assert.equal(collision.status, 1);
	assert.match(collision.stderr, /EEXIST/);
	assert.deepEqual(await readFile(join(output, files[0])), before);
	const small = join(dir, 'small clips');
	await mkdir(small);
	const bytes = await readFile(short);
	await writeFile(join(small, 'first.mp4'), bytes);
	await writeFile(join(small, 'second.MP4'), bytes);
	await writeFile(join(small, 'ignore.txt'), 'ignored');
	const batch = join(dir, 'batch');
	const result = run(process.execPath, [tool, '-i', small, '-o', batch]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual((await readdir(batch)).sort(), ['first-0001.mjpeg', 'second-0001.mjpeg']);
	const legacy = run(process.execPath, [tool, '--out', output, short]);
	assert.equal(legacy.status, 0, legacy.stderr);
	assert.ok((await stat(join(output, 'test clip-0001.mjpeg'))).size > 0);
});
