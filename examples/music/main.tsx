// SilicTS music player demo entry: retained UI plus a pipelined
// playback engine. Tracks come from a bundled pre-rendered PCM resource,
// PCM WAV/MP3/AAC files on the board's drive, and direct HTTP radio.
// Compressed codecs run in a native worker with bounded lookahead. PCM is only moved in bounded chunks: the application
// never computes audio per sample, which is far too slow on the MCU.
// The UI layout follows LVGL's music demo; see THIRD_PARTY_NOTICES.md.
import { render, state, stateTuple } from '@silicts/ui';
import { openStream } from '@silicts/audio';
import type { AudioDevice } from '@silicts/audio';
import * as fs from '@silicts/fs/promises';
import * as wifi from '@silicts/wifi';
import * as resources from '@silicts/resources';
import { timer } from '@silicts/system';
import { display } from './display';
import { settings } from './config';
import { MusicApp } from './app';
import { directoryLimit } from './layout';
import { parseWav, spectrumBands } from './sources';
import { writeAll, finishPrefetch } from './playback';
import { openDecoder, radioReader, fileReader, feed } from './compressed';
import type { EncodedAudio, FeedControl } from './compressed';
import { formatTime } from './time';
import { drawSpectrum, clearSpectrum } from './canvas';
import { controlWake, playerWake } from './control-wake';

// Callbacks publish the current request and wake the playback owner.
const library = state(false);
const playing = state(false);
const trackRequest = state<i32>(-1);
const stepRequest = state<i32>(0);
const seekRequest = state<i32>(-1);
// Idle sleeve from the LVGL demo; showTrack replaces it with the real source.
const title = state('Waiting for true love');
const artist = state('The John Smith Band');
const detail = state('Rock · 1997');
const cover = state<u8>(0);
const position = state<u8>(0);
const elapsed = state('0:00');
const duration = state('0:00');
const seekable = state(true);
const volume = state<u8>(60);
const status = state('Ready — press ▶');
// A state tuple holds at most 64 rows. Keep the two overflow rows in the
// same scroll view so a full directory leaves room for both other sources.
const slots = stateTuple(directoryLimit, '');
const extraSlots = stateTuple(2, '');

function App() {
	return <MusicApp library={library} playing={playing} trackRequest={trackRequest} stepRequest={stepRequest} seekRequest={seekRequest}
		title={title} artist={artist} detail={detail} cover={cover}
		position={position} elapsed={elapsed} duration={duration} seekable={seekable}
		volume={volume} status={status}
		slots={slots} extraSlots={extraSlots} />;
}

interface Track {
	kind: string; // resource, file (PCM WAV), station, mp3, or aac
	title: string;
	artist: string;
	sampleRate: 8000 | 16000 | 32000 | 44100 | 48000;
	seconds: u32;
	path: string;
	dataOffset: usize;
	dataBytes: usize;
	host: string;
	port: u16;
	resource: i32;
}

/** Narrow an already validated rate to the codec's supported literal rates. */
function supportedRate(value: u32): 8000 | 16000 | 32000 | 44100 | 48000 {
	if (value === 8000) return 8000;
	if (value === 16000) return 16000;
	if (value === 32000) return 32000;
	if (value === 44100) return 44100;
	return 48000;
}

let playlist: Track[] = [];
let trackIndex: usize = 0;
let resumeBytes: usize = 0;

/** Build one playlist record; keeps large literals out of big functions. */
function makeTrack(kind: string, trackTitle: string, trackArtist: string,
	sampleRate: 8000 | 16000 | 32000 | 44100 | 48000, seconds: u32,
	path: string, dataOffset: usize, dataBytes: usize, host: string, port: u16, resource: i32): Track {
	return { kind, title: trackTitle, artist: trackArtist, sampleRate, seconds, path, dataOffset, dataBytes, host, port, resource };
}

function sleep(ms: int): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}


function playedMicroseconds(bytes: usize, sampleRate: int): i64 {
	return i64(bytes) * 1000000 / (sampleRate * 2);
}

function totalBytesOf(track: Track): usize {
	return track.kind === 'resource' || track.kind === 'file' ? track.dataBytes : 0;
}

function seekOffset(track: Track, percent: i32): usize {
	const bytes = i64(totalBytesOf(track)) * percent / 100;
	return usize(bytes - (bytes % 2));
}

function updateRow(index: usize): void {
	const marker = index === trackIndex ? '▶ ' : '   ';
	const label = marker + String(index + 1) + '. ' + playlist[index].title;
	if (index < usize(directoryLimit)) slots[index].value = label;
	else extraSlots[index - usize(directoryLimit)].value = label;
}

// The track list is built once. A track change only moves the playing marker.
let markedIndex: usize = 0;
function updateMarker(): void {
	if (markedIndex === trackIndex) return;
	updateRow(markedIndex);
	updateRow(trackIndex);
	markedIndex = trackIndex;
}

function showTrack(): void {
	const track = playlist[trackIndex];
	title.value = track.title;
	artist.value = track.artist;
	detail.value = track.kind === 'resource' ? 'Chiptune · Bundled PCM'
		: track.kind === 'file' ? 'WAV · Mono PCM'
		: track.kind === 'mp3' ? 'MP3 · Native decoding' : track.kind === 'aac' ? 'AAC · Native decoding' : 'Radio · MP3';
	cover.value = u8(trackIndex % 3);
	seekable.value = track.kind === 'resource' || track.kind === 'file';
	if (!seekable.value) position.value = 0;
	duration.value = track.kind === 'station' ? 'LIVE' : track.kind === 'mp3' || track.kind === 'aac' ? 'STREAM' : formatTime(track.seconds);
	updateMarker();
}

function showProgress(bytesPlayed: usize, track: Track): void {
	elapsed.value = formatTime(u32(bytesPlayed / (track.sampleRate * 2)));
	if (track.kind !== 'station') {
		const total = totalBytesOf(track);
		const percent = total > 0 ? int(i64(bytesPlayed) * 100 / total) : 0;
		position.value = u8(percent > 100 ? 100 : percent);
	}
}

/** Apply queued track selection; returns true when the track changed. */
function applyQueuedSelection(): boolean {
	let switched = false;
	const request = trackRequest.value;
	if (request >= 0) {
		trackRequest.value = -1;
		const requested = usize(request);
		if (requested < usize(playlist.length) && requested !== trackIndex) {
			trackIndex = requested;
			resumeBytes = 0;
			switched = true;
		}
	}
	const step = stepRequest.value;
	if (step !== 0) {
		stepRequest.value = 0;
		if (playlist.length > 0) {
			const count = i32(playlist.length);
			trackIndex = usize((i32(trackIndex) + step + count) % count);
			resumeBytes = 0;
			switched = true;
		}
	}
	return switched;
}

function takeSeek(): i32 {
	const seek = seekRequest.value;
	if (seek >= 0) seekRequest.value = -1;
	return seek;
}

/** Commands that are safe to apply while nothing is playing. */
function applyIdleCommands(): void {
	if (playlist.length === 0) return;
	if (applyQueuedSelection()) {
		showTrack();
		showProgress(resumeBytes, playlist[trackIndex]);
	}
	const track = playlist[trackIndex];
	const seek = takeSeek();
	if (seek >= 0 && track.kind !== 'station') {
		resumeBytes = seekOffset(track, seek);
		showProgress(resumeBytes, track);
	}
}

// One volume command may overlap a PCM write. While it runs the slider itself
// stores the newest request. Never queue a Promise per move or poll for changes.
interface PcmControl { stopped: boolean; failure: Error | null }
async function followVolume(device: AudioDevice, current: u8, control: PcmControl): Promise<void> {
	try {
		while (!control.stopped) {
			const wanted = volume.value;
			if (wanted === current) await controlWake.wait();
			else {
				await device.setVolume(int(wanted));
				current = wanted;
			}
		}
	} catch (error) {
		// Observe rejection immediately and surface it once the PCM owners retire.
		control.failure = error;
	}
}

function rebaseline(track: Track, played: usize): i64 {
	return timer.getMicroseconds() - playedMicroseconds(played, track.sampleRate);
}

/** Only the simulator needs artificial pacing; hardware is clocked by I2S. */
async function paceChunk(track: Track, played: usize, baseline: i64): Promise<void> {
	const ahead = playedMicroseconds(played, track.sampleRate) - (timer.getMicroseconds() - baseline) - 100000;
	if (ahead > 20000) await sleep(int(ahead / 1000));
}
interface Visualization { levels: Float32Array; buffered: boolean; nextProgress: i64; clearPending: boolean }
function createVisualization(): Visualization {
	return { levels: new Float32Array(8), buffered: true, nextProgress: 0, clearPending: false };
}
const visualization = createVisualization();
// Radio refills take priority below the low-water mark; hysteresis prevents
// repeated redraw/refill oscillation. PCM uses time-based pacing below.
function resetSpectrum(): void {
	visualization.clearPending = library.value;
	if (!library.value) clearSpectrum();
}
async function animate(): Promise<void> {
	while (library.value) await playerWake.wait();
	if (visualization.clearPending) resetSpectrum();
	else if (playing.value && visualization.buffered) {
		await drawSpectrum(visualization.levels);
	}
	// Geometry yields between bounded chunks. Schedule after completion so frames
	// never overlap or catch up; native audio refill still gates visualization.
	setTimeout(animate, 150);
}
/** Audio output was already submitted. Visualization samples bounded native PCM. */
function showChunk(pcm: Buffer, played: usize, track: Track): void {
	if (library.value) return;
	spectrumBands(pcm, visualization.levels);
	const now = timer.getMicroseconds();
	if (now >= visualization.nextProgress) { visualization.nextProgress = now + 500000; showProgress(played, track); }
}
async function closeQuietly(device: AudioDevice): Promise<void> {
	try { resetSpectrum(); }
	finally { await device.close(); }
}
/** Synchronous flash reads overlap the already submitted native write. */
async function playResourceChunk(device: AudioDevice, pcm: Buffer, played: usize, track: Track): Promise<Buffer> {
	const writing = writeAll(device, pcm);
	try {
		const next = readResourceChunk(track, played);
		showChunk(pcm, played, track);
		await writing;
		return next;
	} catch (error) { await writing; throw error; }
}
function readResourceChunk(track: Track, played: usize): Buffer {
	if (played >= track.dataBytes) return Buffer.alloc(0);
	const remaining = track.dataBytes - played;
	const request = remaining < 4096 ? remaining : 4096;
	if (request < 2) return Buffer.alloc(0);
	const chunk = resources.read(int(track.resource), int(track.dataOffset + played), int(request));
	if (chunk.length !== int(request)) throw new Error('Truncated bundled PCM data');
	return chunk;
}

/** Read the next even-sized PCM chunk; empty means the track is finished. */
async function readFileChunk(file: fs.FileHandle, track: Track, played: usize): Promise<Buffer> {
	if (played >= track.dataBytes) return Buffer.alloc(0);
	const remaining = track.dataBytes - played;
	const request = remaining < 4096 ? remaining - (remaining % 2) : 4096;
	if (request < 2) return Buffer.alloc(0);
	const chunk = await file.read(int(request), int(track.dataOffset + played));
	const usable = chunk.length - (chunk.length % 2);
	if (usable === 0) throw new Error('Truncated WAV data');
	return usable === chunk.length ? chunk : chunk.subarray(0, usable);
}

/** Start source I/O while the previous PCM block is moving through DMA. */
async function playFileChunk(device: AudioDevice, file: fs.FileHandle, pcm: Buffer, played: usize, track: Track): Promise<Buffer> {
	const writing = writeAll(device, pcm);
	const next = finishPrefetch(writing, readFileChunk(file, track, played));
	try { showChunk(pcm, played, track); }
	catch (error) { await next; throw error; }
	return next;
}
/** Both PCM sources use the same owner for volume, writes and cleanup. */
async function streamPcm(device: AudioDevice, initialVolume: u8, track: Track, file: fs.FileHandle | null): Promise<string> {
	const control: PcmControl = { stopped: false, failure: null };
	const controls = followVolume(device, initialVolume, control);
	try {
		let played = resumeBytes;
		const baseline = rebaseline(track, played);
		let chunk = file === null ? readResourceChunk(track, played) : await readFileChunk(file, track, played);
		while (true) {
			if (control.failure !== null) break;
			if (!playing.value) { resumeBytes = played; return 'paused'; }
			if (applyQueuedSelection()) return 'switched';
			const seek = takeSeek();
			if (seek >= 0) { resumeBytes = seekOffset(track, seek); return 'seeked'; }
			if (chunk.length === 0) break;
			played += usize(chunk.length);
			chunk = file === null ? await playResourceChunk(device, chunk, played, track)
				: await playFileChunk(device, file, chunk, played, track);
			if (device.simulated) await paceChunk(track, played, baseline);
		}
		showProgress(played, track);
		return 'ended';
	} finally {
		// Do not let a late slider event reach a draining or closed device.
		control.stopped = true;
		controlWake.notify();
		await controls;
		if (control.failure !== null) throw control.failure;
	}
}
async function playPcm(track: Track): Promise<string> {
	const file = track.kind === 'resource' ? null : await fs.open(track.path, 'r');
	try {
		const initialVolume = volume.value;
		const device = await openStream({ sampleRate: track.sampleRate, volume: int(initialVolume) });
		try {
			const reason = await streamPcm(device, initialVolume, track, file);
			if (reason === 'ended') await device.drain();
			return reason;
		} finally {
			await closeQuietly(device);
		}
	} finally {
		if (file !== null) await file.close();
	}
}

/** Native audio continues independently while owner-thread controls/graphics run. */
async function encodedControls(decoder: EncodedAudio, volumeLevel: u8, source: {error: string; paused: boolean; pauseEpoch: u32}): Promise<string> {
	let paused = false;
	let nextInfo: i64 = 0;
	while (true) {
		if (source.error !== '') throw new Error(source.error);
		if (applyQueuedSelection()) return 'switched';
		const pause = !playing.value;
		source.paused = pause;
		if (pause !== paused) {
			if (pause) resetSpectrum();
			source.pauseEpoch++; await decoder.pause(pause); paused = pause; status.value = paused ? 'Paused' : 'Playing';
		}
		if (volume.value !== volumeLevel) { volumeLevel = volume.value; await decoder.setVolume(int(volumeLevel)); }
		takeSeek(); // Compressed seeking requires a frame/sample index; not guessed byte offsets.
		// Control wakes do not bring the next status poll forward or postpone it.
		const remaining = nextInfo - timer.getMicroseconds();
		if (remaining > 0) {
			await controlWake.wait(int((remaining + 999) / 1000));
			continue;
		}
		const info = await decoder.info();
		nextInfo = timer.getMicroseconds() + 150000;
		if (info.error !== '') throw new Error(info.error);
		if (info.state === 'ended') return 'ended';
		if (info.bufferedBytes < 8192) visualization.buffered = false;
		else if (info.bufferedBytes >= 16384) visualization.buffered = true;
		if (library.value) continue;
		const levels = visualization.levels;
		for (let index = 0; index < 8; index++) levels[index] = info.levels[index];
		if (info.sampleRate > 0) elapsed.value = formatTime(u32(info.playedFrames / info.sampleRate));
	}
}
async function playCompressed(track: Track): Promise<string> {
	visualization.buffered = false;
	status.value = track.kind === 'station' ? 'Connecting to ' + track.host : 'Opening native decoder';
	const reader = track.kind === 'station' ? await radioReader(track.host, track.port, track.path) : await fileReader(track.path);
	let decoder: EncodedAudio | null = null;
	let feeding: Promise<void> | null = null;
	const source: FeedControl & {error: string} = {error: '', paused: false, stopped: false, pauseEpoch: 0};
	try {
		const initialVolume = volume.value;
		decoder = await openDecoder(track.kind === 'aac' ? 'aac' : 'mp3', initialVolume);
		feeding = feed(reader, decoder, source).catch(error => { source.error = error instanceof Error ? error.message : 'Encoded source failed'; });
		status.value = 'Playing';
		return await encodedControls(decoder, initialVolume, source);
	} finally {
		// Close interrupts source reads and queued writes before waiting for ownership.
		source.stopped = true;
		try { await reader.close(); }
		finally {
			try { if (decoder !== null) await decoder.close(); }
			finally { if (feeding !== null) await feeding; visualization.buffered = true; resetSpectrum(); }
		}
	}
}

async function playbackLoop(): Promise<void> {
	while (true) {
		applyIdleCommands();
		if (!playing.value || playlist.length === 0) {
			await controlWake.wait(120);
			continue;
		}
		const track = playlist[trackIndex];
		showTrack();
		if (track.kind !== 'station') status.value = 'Playing';
		let reason = 'error';
		try {
			if (track.kind === 'resource' || track.kind === 'file') reason = await playPcm(track);
			else reason = await playCompressed(track);
		} catch (error) {
			const message = error instanceof Error ? error.message : 'playback failed';
			status.value = track.title + ': ' + message;
			console.error('Playback failed:', message);
		}
		if (reason === 'error') {
			// Skip an unplayable track (for example an unreachable station) and
			// continue with the rest of the playlist after a short backoff.
			resumeBytes = 0;
			trackIndex = (trackIndex + 1) % usize(playlist.length);
			updateMarker();
			await sleep(1000);
		} else if (reason === 'ended') {
			resumeBytes = 0;
			trackIndex = (trackIndex + 1) % usize(playlist.length);
			updateMarker();
			status.value = 'Track finished';
		} else if (reason === 'paused') {
			status.value = 'Paused';
		}
	}
}

async function addWavTrack(base: string, name: string): Promise<boolean> {
	const path = base + '/' + name;
	const file = await fs.open(path, 'r');
	try {
		const info = parseWav(await file.read(512, 0));
		if (!info.ok) {
			console.log('Skipping', name + ':', info.reason);
			return false;
		}
		const seconds = u32(info.dataBytes / (info.sampleRate * 2));
		playlist.push(makeTrack('file', name.slice(0, name.length - 4), 'Drive ' + settings.drive,
			supportedRate(info.sampleRate), seconds, path, info.dataOffset, info.dataBytes, '', 0, -1));
		return true;
	} finally {
		await file.close();
	}
}

async function scanDriveTracks(): Promise<void> {
	status.value = 'Scanning ' + settings.drive + ':/music…';
	await fs.mount(settings.drive);
	const base = '/' + settings.drive + '/music';
	await fs.mkdir(base, { recursive: true });
	const names = await fs.readdir(base);
	let added = 0;
	for (let index = 0; index < names.length; index++) {
		const name = names[index];
		const lower = name.toLowerCase();
		if (lower.endsWith('.mp3') || lower.endsWith('.aac')) {
			playlist.push(makeTrack(lower.endsWith('.aac') ? 'aac' : 'mp3', name, 'Drive ' + settings.drive, 16000, 0, base + '/' + name, 0, 0, '', 0, -1));
			added++; continue;
		}
		if (!lower.endsWith('.wav')) continue;
		try {
			if (await addWavTrack(base, name)) added++;
		} catch (error) {
			console.log('Skipping unreadable file:', name);
		}
	}
	console.log('Drive tracks found:', added);
	status.value = String(added) + ' tracks on ' + settings.drive;
}

/** Associate in the background; playback must never wait for Wi-Fi. */
async function associateWifi(): Promise<void> {
	try {
		status.value = 'Connecting Wi-Fi…';
		await wifi.connect({ ssid: settings.wifi.ssid, password: settings.wifi.password, timeoutMs: 15000 });
		status.value = 'Wi-Fi connected';
		console.log('Wi-Fi connected');
	} catch (error) {
		const message = error instanceof Error ? error.message : 'association failed';
		status.value = 'Wi-Fi failed';
		console.error('Wi-Fi failed:', message);
	}
}

/** Register the bundled pre-rendered track from the package resource table. */
function addBundledTrack(): void {
	const bundled = resources.info('/spinning-wheels.wav');
	if (!bundled) {
		console.log('Bundled track resource is missing');
		return;
	}
	const wav = parseWav(resources.read(bundled.id, 0, 512));
	if (!wav.ok) {
		console.log('Bundled track rejected:', wav.reason);
		return;
	}
	playlist.push(makeTrack('resource', 'Spinning Wheels', 'SilicTS chiptune',
		supportedRate(wav.sampleRate), u32(wav.dataBytes / (wav.sampleRate * 2)),
		'', wav.dataOffset, wav.dataBytes, '', 0, i32(bundled.id)));
}

async function startup(): Promise<void> {
	addBundledTrack();
	const connectOnPlay = !playing.value;
	if (!connectOnPlay && settings.wifi.ssid !== '') associateWifi();
	try {
		await scanDriveTracks();
	} catch (error) {
		const message = error instanceof Error ? error.message : 'mount failed';
		console.log('No readable music drive:', message);
		status.value = settings.drive + ': ' + message;
	}
	playlist.push(makeTrack('station', settings.station.title, settings.station.artist,
		16000, 0, settings.station.path, 0, 0, settings.station.host, u16(settings.station.port), -1));
	for (let index: usize = 0; index < usize(playlist.length); index++) updateRow(index);
	showTrack();
	showProgress(resumeBytes, playlist[trackIndex]);
	console.log('Music player ready:', playlist.length, 'tracks');
	// Browsing alone should never start audio or connect to a network.
	while (!playing.value) await controlWake.wait();
	if (connectOnPlay && settings.wifi.ssid !== '') associateWifi();
	await playbackLoop();
}

// Discover tracks on the first visit to the library or first play request.
async function bootstrap(): Promise<void> {
	clearSpectrum();
	// One bounded owner timer yields drawing time to the audio producer.
	setTimeout(animate, 50);
	console.log('Music player mounted; open All tracks or press play to scan');

	while (!playing.value && !library.value) await controlWake.wait();
	await startup();
}

render(App, { display });

bootstrap();
