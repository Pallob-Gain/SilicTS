// SilicTS silent music fixture for board measurements. Project license not selected.
// Runs the real player screens, WAV reader, spectrum and PCM queue code on the
// bundled track. It opens no codec, so the speaker amplifier stays off, and it
// uses no drive, network or private settings.
import { render, state, stateTuple } from '@silicts/ui';
import * as resources from '@silicts/resources';
import { timer } from '@silicts/system';
import { display } from './display';
import { MusicApp } from './app';
import { parseWav, spectrumBands } from './sources';
import { writeAll } from './playback';
import type { PcmWriter } from './playback';
import { formatTime } from './time';
import { drawSpectrum, clearSpectrum } from './canvas';
import { controlWake, playerWake } from './control-wake';

const library = state(false);
const playing = state(true);
const trackRequest = state<i32>(-1);
const stepRequest = state<i32>(0);
const seekRequest = state<i32>(-1);
const title = state('Spinning Wheels');
const artist = state('SilicTS chiptune');
const detail = state('Bundled PCM · Silent');
const cover = state<u8>(0);
const position = state<u8>(0);
const elapsed = state('0:00');
const duration = state('0:00');
const seekable = state(false);
const volume = state<u8>(0);
const status = state('Silent fixture');
const slots = stateTuple(1, '');
const page = state<int>(0);
const pageRequest = state<int>(0);
const more = state(false);

function App() {
	return <MusicApp library={library} playing={playing} trackRequest={trackRequest} stepRequest={stepRequest} seekRequest={seekRequest}
		title={title} artist={artist} detail={detail} cover={cover}
		position={position} elapsed={elapsed} duration={duration} seekable={seekable}
		volume={volume} status={status}
		slots={slots} page={page} pageRequest={pageRequest} more={more} />;
}

/** Accepts PCM at the rate of the codec, two chunks ahead, and discards it. */
class SilentWriter implements PcmWriter {
	late: int = 0;
	private end: i64 = 0;
	constructor(private bytesPerSecond: i64) {}
	async write<T extends NativeNumeric = int>(pcm: Buffer, timeoutMs?: T): Promise<int> {
		const now = timer.getMicroseconds();
		if (this.end < now) {
			if (this.end !== 0) this.late++;
			this.end = now;
		}
		const lead: i64 = 8192;
		const wait = this.end - now - lead * 1000000 / this.bytesPerSecond;
		this.end += i64(pcm.length) * 1000000 / this.bytesPerSecond;
		if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, int((wait + 999) / 1000)));
		return pcm.length;
	}
}

const levels = new Float32Array(8);
async function animate(): Promise<void> {
	while (library.value) await playerWake.wait();
	if (playing.value) await drawSpectrum(levels);
	setTimeout(animate, 150);
}

async function play(): Promise<void> {
	const track = resources.info('/spinning-wheels.wav');
	if (track === null) throw new Error('Bundled track is missing');
	const wav = parseWav(resources.read(track.id, 0, 512));
	if (!wav.ok) throw new Error('Bundled track rejected: ' + wav.reason);
	const rate = wav.sampleRate * 2;
	duration.value = formatTime(u32(wav.dataBytes / rate));
	slots[0].value = '▶ 1. Spinning Wheels';
	let pass: int = 0;
	while (true) {
		const writer = new SilentWriter(i64(rate));
		let played: usize = 0;
		let nextProgress: i64 = 0;
		while (played < wav.dataBytes) {
			while (!playing.value) await controlWake.wait(150);
			const remaining = wav.dataBytes - played;
			const pcm = resources.read(track.id, int(wav.dataOffset + played), int(remaining < 4096 ? remaining : 4096));
			await writeAll(writer, pcm);
			played += usize(pcm.length);
			if (library.value) continue;
			spectrumBands(pcm, levels);
			const now = timer.getMicroseconds();
			if (now < nextProgress) continue;
			nextProgress = now + 500000;
			elapsed.value = formatTime(u32(played / rate));
			position.value = u8(i64(played) * 100 / wav.dataBytes);
		}
		console.log('Silent music pass ' + (++pass) + ' bytes=' + played + ' late=' + writer.late);
	}
}

render(App, { display });
clearSpectrum();
setTimeout(animate, 50);
play();
