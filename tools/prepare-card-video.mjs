// SilicTS SD video preparation. Project license not selected.
import {spawn} from 'node:child_process';
import {constants, copyFile, mkdir, mkdtemp, open, opendir, realpath, rm, stat, unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, extname, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';

const usage = `Usage
  node tools/prepare-card-video.mjs --input <folder-or-clip.mp4> --output <folder> [--format mjpeg|h264]
  node tools/prepare-card-video.mjs --out <folder> <clip.mp4 ... | input-folder>

  -i, --input, --in    One MP4 file or a folder of MP4 files (no subfolders)
  -o, --output, --out  Destination folder, created if missing
      --format         mjpeg (default) or h264
  -h, --help           Show this help`;
const maxFrame = 60 * 1024;
const maxPart = 16 * 1024 * 1024;

async function* sources(paths, destination, format) {
	for (const path of paths) {
		const input = resolve(path);
		const info = await stat(input);
		if (info.isDirectory() && paths.length === 1) {
			// H.264 parts also end in .mp4. Never feed newly published parts back to the encoder.
			if (format === 'h264' && await realpath(input) === await realpath(destination))
				throw new Error('Choose a separate output folder for the converted MP4 files');
			for await (const file of await opendir(input)) {
				if (file.isFile() && /\.mp4$/i.test(file.name)) yield join(input, file.name);
			}
		} else if (info.isFile() && /\.mp4$/i.test(input)) yield input;
		else throw new Error(usage);
	}
}

function partPath(input, destination, part, suffix) {
	const stem = basename(input, extname(input));
	const name = stem + '-' + String(part).padStart(4, '0') + suffix;
	if (Buffer.byteLength(name) > 128 || /[\x00-\x1f<>:"\\|?*]/.test(name))
		throw new Error('Rename this clip to a shorter FAT-compatible filename: ' + input);
	return join(destination, name);
}

async function transcode(input, fps, outputArgs, consume) {
	// Fit the display aspect ratio, including sources with non-square pixels.
	const filter = 'fps=' + fps + ",scale='max(2,trunc(min(320,240*dar)/2)*2)':'max(2,trunc(min(240,320/dar)/2)*2)',setsar=1,pad=320:240:(ow-iw)/2:(oh-ih)/2:black";
	const ffmpeg = spawn(process.env.FFMPEG || 'ffmpeg', [
		'-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'file,pipe', '-i', input,
		'-map', '0:V:0', '-an', '-vf', filter, ...outputArgs,
	], {stdio: ['ignore', consume ? 'pipe' : 'ignore', 'pipe'], windowsHide: true});
	let failed, diagnostic = '';
	ffmpeg.on('error', error => { failed = error; });
	ffmpeg.stderr.setEncoding('utf8');
	ffmpeg.stderr.on('data', text => { diagnostic = (diagnostic + text).slice(-4096); });
	const exit = new Promise(resolveExit => ffmpeg.once('close', resolveExit));
	try {
		if (consume) await consume(ffmpeg.stdout);
		const code = await exit;
		if (failed) throw new Error('Could not launch FFmpeg. Check PATH or set FFMPEG to its executable. ' + failed.message);
		if (code !== 0) {
			let hint = '';
			if (/unknown encoder.*libx264|encoder.*libx264.*not found/i.test(diagnostic))
				hint = ' Install FFmpeg with the libx264 encoder or use --format mjpeg.';
			else if (/av01|\bav1\b/i.test(diagnostic))
				hint = ' This input needs an FFmpeg build with an AV1 decoder such as libdav1d.';
			else if (/decoder.*not found|unknown decoder|unsupported codec/i.test(diagnostic))
				hint = ' Install FFmpeg with a decoder for this input codec.';
			throw new Error('Could not convert ' + input + '.' + hint + '\n' + diagnostic.trim());
		}
	} finally {
		if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) ffmpeg.kill();
		await exit;
	}
}

async function convertH264(input, destination) {
	const temporary = await mkdtemp(join(tmpdir(), 'silicts-card-video-'));
	try {
		// A 256 kbit VBV bounds bursts below 60 KiB. At 384 kbit/s four
		// minutes use about 11 MiB, leaving ample room for MP4 metadata.
		// Each segment starts on a closed GOP and has its own sample tables.
		await transcode(input, 10, [
			'-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
			'-bf', '0', '-refs', '1', '-g', '20', '-sc_threshold', '0',
			'-crf', '23', '-maxrate', '384k', '-bufsize', '256k',
			'-f', 'segment', '-segment_format', 'mp4', '-segment_time', '240',
			'-segment_start_number', '1', '-reset_timestamps', '1',
			'-segment_format_options', 'movflags=+faststart',
			join(temporary.replaceAll('%', '%%'), '%04d.mp4'),
		]);
		for (let part = 1; ; part++) {
			const file = join(temporary, String(part).padStart(4, '0') + '.mp4');
			let info;
			try { info = await stat(file); }
			catch (error) {
				if (error.code === 'ENOENT' && part > 1) break;
				throw error;
			}
			if (!info.size || info.size >= maxPart) throw new Error('Empty or oversized H.264 part for ' + input);
			const output = partPath(input, destination, part, '.mp4');
			await copyFile(file, output, constants.COPYFILE_EXCL);
			console.log(output, info.size, 'bytes');
		}
	} finally {
		// Private work directory created exclusively for this conversion.
		await rm(temporary, {recursive: true, force: true});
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

async function convertMjpeg(input, destination) {
	let file, output, part = 0, bytes = 0;
	async function finish() {
		await file.close();
		file = undefined;
		console.log(output, bytes, 'bytes');
	}
	try {
		await transcode(input, 7, [
			'-c:v', 'mjpeg', '-q:v', '5', '-pix_fmt', 'yuvj420p', '-f', 'mpjpeg', 'pipe:1',
		], async stream => {
			for await (const frame of frames(stream)) {
				if (file && bytes + frame.length > maxPart) await finish();
				if (!file) {
					output = partPath(input, destination, ++part, '.mjpeg');
					file = await open(output, 'wx');
					bytes = 0;
				}
				await file.writeFile(frame);
				bytes += frame.length;
			}
		});
		if (!file) throw new Error('No video frames found in ' + input);
		await finish();
	} finally {
		// Only a still-open, exclusively created part can be incomplete.
		if (file) { await file.close(); await unlink(output); }
	}
}

async function main() {
	const {values, positionals, tokens} = parseArgs({options: {
		input: {type: 'string', short: 'i'}, in: {type: 'string'},
		output: {type: 'string', short: 'o'}, out: {type: 'string'},
		format: {type: 'string', default: 'mjpeg'}, help: {type: 'boolean', short: 'h'},
	}, allowPositionals: true, tokens: true});
	if (values.help) return console.log(usage);
	// Check the aliases together so a second path cannot silently replace the first.
	const paths = (name, alias) => tokens.filter(token =>
		token.kind === 'option' && (token.name === name || token.name === alias));
	const input = values.input ?? values.in;
	const output = values.output ?? values.out;
	if (paths('input', 'in').length > 1 || (input !== undefined && positionals.length))
		throw new Error('Use --input once or supply positional paths.\n' + usage);
	if (paths('output', 'out').length > 1)
		throw new Error('Specify only one output folder.\n' + usage);
	const inputs = input === undefined ? positionals : [input];
	if (!output || !inputs.length || inputs.includes('') || !['mjpeg', 'h264'].includes(values.format))
		throw new Error(usage);
	const destination = resolve(output);
	const convert = values.format === 'h264' ? convertH264 : convertMjpeg;
	await mkdir(destination, {recursive: true});
	let converted = 0;
	for await (const input of sources(inputs, destination, values.format)) {
		await convert(input, destination);
		converted++;
	}
	if (!converted) throw new Error('No MP4 files in the input folder');
}

main().catch(error => {
	console.error(error.message);
	process.exitCode = 1;
});
