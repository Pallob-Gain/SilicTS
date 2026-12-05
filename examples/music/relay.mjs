// SilicTS music example: PC-side radio relay. Transcodes any audio/radio URL
// (or local file) into the raw signed 16-bit LE mono PCM TCP stream the
// player's station entry expects. Requires ffmpeg on PATH. Host-side tool
// only; nothing here runs on the device. Project license not selected.
//
//   node examples/music/relay.mjs https://ice1.somafm.com/groovesalad-128-mp3
//   node examples/music/relay.mjs song.mp3 --port 8090 --rate 16000
//
// Point config.ts station.host at one of the printed addresses.
import { spawn } from 'node:child_process';
import { networkInterfaces } from 'node:os';

const positional = [];
let port = 8090;
let rate = 16000;
const rest = process.argv.slice(2);
for (let index = 0; index < rest.length; index++) {
	if (rest[index] === '--port') port = Number(rest[++index]);
	else if (rest[index] === '--rate') rate = Number(rest[++index]);
	else positional.push(rest[index]);
}
const source = positional[0];
if (!source || ![8000, 16000, 32000, 44100, 48000].includes(rate) || !Number.isInteger(port) || port < 1 || port > 65535) {
	console.error('Usage: node examples/music/relay.mjs <station-url-or-file> [--port 8090] [--rate 16000]');
	process.exit(1);
}

const addresses = Object.values(networkInterfaces()).flat()
	.filter(entry => entry && entry.family === 'IPv4' && !entry.internal)
	.map(entry => entry.address);
console.log(`Relaying ${source}`);
console.log(`PCM: s16le mono ${rate} Hz on TCP port ${port} (one listener at a time)`);
console.log('Set examples/music/config.ts station.host to one of:', ['127.0.0.1 (simulator)', ...addresses.map(a => a + ' (device on your LAN)')].join(', '));
console.log('Press Ctrl+C to stop. Restart to reconnect a dropped listener.');

function run() {
	const ffmpeg = spawn('ffmpeg', [
		'-hide_banner', '-loglevel', 'warning',
		'-re', ...(source.includes('://') ? [] : ['-stream_loop', '-1']),
		'-i', source,
		'-f', 's16le', '-ar', String(rate), '-ac', '1',
		`tcp://0.0.0.0:${port}?listen=1`,
	], { stdio: ['ignore', 'inherit', 'inherit'] });
	ffmpeg.on('error', error => {
		console.error(error.code === 'ENOENT' ? 'ffmpeg not found; install it and ensure it is on PATH' : String(error));
		process.exit(1);
	});
	ffmpeg.on('exit', code => {
		// The TCP listener ends when its single client disconnects; reopen it.
		console.log(`ffmpeg exited (${code}); reopening listener in 1s`);
		setTimeout(run, 1000);
	});
}
run();
