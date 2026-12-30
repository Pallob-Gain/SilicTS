// SilicTS SD video preparation. Project license not selected.
import {spawn} from 'node:child_process';
import {mkdir, open, opendir, stat, unlink} from 'node:fs/promises';
import {basename, extname, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';

const usage = 'node tools/prepare-card-video.mjs --out <video-folder> <clip.mp4 ... | input-folder>';
const maxFrame = 60 * 1024;
const maxPart = 16 * 1024 * 1024;

async function* sources(paths) {
	for (const path of paths) {
		const input = resolve(path);
		const info = await stat(input);
		if (info.isDirectory() && paths.length === 1) {
			for await (const file of await opendir(input)) {
				if (file.isFile() && /\.mp4$/i.test(file.name)) yield join(input, file.name);
			}
		} else if (info.isFile() && /\.mp4$/i.test(input)) yield input;
		else throw new Error(usage);
	}
}

// Let FFmpeg supply exact JPEG lengths. Never split on marker-like bytes
// in metadata or buffer an entire clip to find the part boundaries.
async function* frames(stream) {
	let pending = Buffer.alloc(0);
	for await (const chunk of stream) {
		pending = Buffer.concat([pending, chunk]);
		while (true) {
			const end = pending.indexOf('\r\n\r\n');
			if (end < 0 && pending.length <= 1024) break;
			if (end < 0 || end > 1024) throw new Error('Invalid FFmpeg frame header');
			const size = Number(/Content-Length:\s*(\d+)/i.exec(pending.toString('ascii', 0, end))?.[1]);
			if (!(size >= 4 && size <= maxFrame)) throw new Error('Invalid or oversized JPEG frame (60 KiB maximum)');
			const next = end + 4 + size;
			if (pending.length < next) break;
			const frame = pending.subarray(end + 4, next);
			if (frame.readUInt16BE(0) !== 0xffd8 || frame.readUInt16BE(size - 2) !== 0xffd9)
				throw new Error('Invalid JPEG in FFmpeg output');
			yield frame;
			pending = pending.subarray(next);
		}
	}
	if (pending.length && !/^\s*--ffmpeg(?:--)?\s*$/.test(pending.toString('ascii')))
		throw new Error('Incomplete FFmpeg frame');
}

async function convert(input, destination) {
	const stem = basename(input, extname(input));
	// Fit the display aspect ratio, including sources with non-square pixels.
	const filter = "fps=7,scale='max(2,trunc(min(320,240*dar)/2)*2)':'max(2,trunc(min(240,320/dar)/2)*2)',setsar=1,pad=320:240:(ow-iw)/2:(oh-ih)/2:black";
	const ffmpeg = spawn(process.env.FFMPEG || 'ffmpeg', [
		'-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe', '-i', input,
		'-map', '0:V:0', '-an', '-vf', filter, '-c:v', 'mjpeg', '-q:v', '5',
		'-pix_fmt', 'yuvj420p', '-f', 'mpjpeg', 'pipe:1',
	], {stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true});
	let failed;
	ffmpeg.on('error', error => { failed = error; });
	const exit = new Promise(resolveExit => ffmpeg.once('close', resolveExit));
	let file, output, part = 0, bytes = 0;
	async function finish() {
		await file.close();
		file = undefined;
		console.log(output, bytes, 'bytes');
	}
	try {
		for await (const frame of frames(ffmpeg.stdout)) {
			if (file && bytes + frame.length > maxPart) await finish();
			if (!file) {
				const name = stem + '-' + String(++part).padStart(4, '0') + '.mjpeg';
				if (Buffer.byteLength(name) > 128 || /[\x00-\x1f<>:"\\|?*]/.test(name))
					throw new Error('Rename this clip to a shorter FAT-compatible filename: ' + input);
				output = join(destination, name);
				file = await open(output, 'wx');
				bytes = 0;
			}
			await file.writeFile(frame);
			bytes += frame.length;
		}
		const code = await exit;
		if (failed) throw new Error('Could not launch FFmpeg. Check PATH or set FFMPEG to its executable. ' + failed.message);
		if (code !== 0 || !file) throw new Error('Could not convert video: ' + input);
		await finish();
	} finally {
		if (ffmpeg.exitCode === null) ffmpeg.kill();
		await exit;
		// Only a still-open, exclusively created part can be incomplete.
		if (file) { await file.close(); await unlink(output); }
	}
}

async function main() {
	const {values, positionals} = parseArgs({options: {out: {type: 'string'}, help: {type: 'boolean'}}, allowPositionals: true});
	if (values.help) return console.log(usage);
	if (!values.out || !positionals.length) throw new Error(usage);
	const destination = resolve(values.out);
	let converted = 0;
	for await (const input of sources(positionals)) {
		if (!converted) await mkdir(destination, {recursive: true});
		await convert(input, destination);
		converted++;
	}
	if (!converted) throw new Error('No MP4 files in the input folder');
}

main().catch(error => {
	console.error(error.message);
	process.exitCode = 1;
});
