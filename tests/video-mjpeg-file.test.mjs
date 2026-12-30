// SilicTS raw MJPEG session tests. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';

const root = resolve(import.meta.dirname, '..');
const runtime = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

test('compiled MJPEG seeks use native framing, bounded offsets and absolute timestamps', {timeout: 60000}, async t => {
	const source = `
		import * as fs from '@silicts/fs';
		import { MjpegIndex, playMjpegTimeline } from '../sdk/video/mjpeg-file';
		const raw = '/sd/test.mjpeg';
		const index = new MjpegIndex();
		let stopped = false;
		async function show(data: Buffer, at: int): Promise<void> {
			console.log('FRAME', data[6], at);
			stopped = true;
		}
		async function seek(path: string, at: int): Promise<void> {
			stopped = false;
			const count = await playMjpegTimeline(path, 7, at, (ms: int) => console.log('DURATION', ms),
				show, () => stopped, index);
			console.log('SHOWN', count, index.stride);
		}
		await fs.mount('sd');
		try {
			// Cancel during indexing, before duration or any frame is published.
			console.log('ABORT', await playMjpegTimeline(raw, 7, 0,
				(ms: int) => console.log('UNEXPECTED', ms), show, () => index.frames > 0, index));
			await seek(raw, 141);
			await seek(raw, 142);
			await seek(raw, 143);
			await seek(raw, 73856);
			await seek(raw, 73857);
			try {
				await playMjpegTimeline(raw, 7, 0, (ms: int) => {},
					async (data: Buffer, at: int): Promise<void> => { throw new Error('Display stopped'); },
					() => false, index);
			} catch (error) { if (error instanceof Error) console.log(error.message); }
			await seek('/sd/multipart.mjpeg', 285);
			try { await seek('/sd/truncated.mjpeg', 0); }
			catch (error) { if (error instanceof Error) console.log(error.message); }
			console.log('PLAYED', await playMjpegTimeline('/sd/multipart.mjpeg', 7, 142,
				(ms: int) => console.log('DURATION', ms), show, () => false));
			await seek(raw, 142);
		} finally { await fs.unmount('sd'); }
		console.log('CLOSED');
	`;
	const binary = compileSource(source, {fileName: join(root, 'out/timeline-test.ts'), target: 'ES3C28P'});
	const folder = await mkdtemp(join(root, 'out/mjpeg-timeline-'));
	t.after(() => rm(folder, {recursive: true, force: true}));
	const app = join(folder, 'timeline.uvm');
	const sd = join(app + '.storage', 'sd');
	await mkdir(sd, {recursive: true});
	await writeFile(app, binary);
	// APP0 contains an apparent EOI. Several frames cross a 4096-byte boundary.
	const frames = Array.from({length: 517}, (_, i) => Buffer.from([255, 216, 255, 224, 0, 5, i % 256, 255, 217, 255, 217]));
	await writeFile(join(sd, 'test.mjpeg'), Buffer.concat(frames));
	await writeFile(join(sd, 'multipart.mjpeg'), Buffer.concat(frames.slice(0, 3).flatMap(frame => [Buffer.from('--boundary\r\n'), frame])));
	await writeFile(join(sd, 'truncated.mjpeg'), frames[0].subarray(0, -1));
	const host = startHost(runtime, [app], root);
	try {
		await host.waitLog(line => line === 'CLOSED');
		assert.deepEqual(host.logs, [
			'ABORT 0',
			'DURATION 73857', 'FRAME 0 0', 'SHOWN 1 4',
			'DURATION 73857', 'FRAME 1 142', 'SHOWN 1 4',
			'DURATION 73857', 'FRAME 1 142', 'SHOWN 1 4',
			'DURATION 73857', 'FRAME 4 73714', 'SHOWN 1 4',
			'DURATION 73857', 'SHOWN 0 4',
			'Display stopped',
			'DURATION 428', 'FRAME 2 285', 'SHOWN 1 0',
			'Truncated MJPEG frame',
			'DURATION 428', 'FRAME 1 142', 'FRAME 2 285', 'PLAYED 2',
			'DURATION 73857', 'FRAME 1 142', 'SHOWN 1 4', 'CLOSED',
		]);
	} finally { await host.stop(); }
});
