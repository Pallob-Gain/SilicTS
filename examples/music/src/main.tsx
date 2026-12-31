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
import { settings } from '../config';
import { MusicApp } from './app';
import { playlistRows, entriesPerPage, MusicDirectory } from './directory';
import type { Song } from './directory';
import { parseWav, spectrumBands } from './sources';
import { writeAll, finishPrefetch } from './playback';
import { openDecoder, radioReader, fileReader, feed } from './compressed';
import type { EncodedAudio, FeedControl } from './compressed';
import { formatTime } from './time';
import { drawSpectrum, clearSpectrum } from './canvas';
import { browseWake, controlWake, playerWake } from './control-wake';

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
// Row zero is the bundled track and the last row is radio. The same
// scrollable drive rows are reused on every page.
const slots = stateTuple(playlistRows, '');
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

// Only the playing track owns playback metadata. Browsing another page
// never replaces or renumbers it. Drive positions are one-based, radio is -1.
let active: Track | null = null;
let bundledTrack: Track | null = null;
let trackIndex: int = 0;
let beforeRadio: int = 0;
let names: string[] = [];
let directory: MusicDirectory | null = null;
let reading: Promise<void> | null = null;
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

function rowNumber(row: int): int {
	if (row === 0) return 0;
	if (row === entriesPerPage + 1) return -1;
	return page.value * entriesPerPage + row;
}

function updateRows(): void {
	const bundled = bundledTrack;
	slots[0].value = bundled === null ? '' : (trackIndex === 0 ? '▶ ' : '   ') + bundled.title;
	for (let row = 1; row <= entriesPerPage; row++) {
		const number = rowNumber(row);
		const name = row <= names.length ? names[row - 1] : '';
		slots[row].value = name === '' ? '' : (number === trackIndex ? '▶ ' : '   ') + String(number) + '. ' + name;
	}
	slots[entriesPerPage + 1].value = (trackIndex === -1 ? '▶ ' : '   ') + settings.station.title;
}

function showTrack(track: Track): void {
	title.value = track.title;
	artist.value = track.artist;
	detail.value = track.kind === 'resource' ? 'Chiptune · Bundled PCM'
		: track.kind === 'file' ? 'WAV · Mono PCM'
		: track.kind === 'mp3' ? 'MP3 · Native decoding' : track.kind === 'aac' ? 'AAC · Native decoding' : 'Radio · MP3';
	cover.value = u8(trackIndex < 0 ? 2 : trackIndex % 3);
	seekable.value = track.kind === 'resource' || track.kind === 'file';
	if (!seekable.value) position.value = 0;
	duration.value = track.kind === 'station' ? 'LIVE' : track.kind === 'mp3' || track.kind === 'aac' ? 'STREAM' : formatTime(track.seconds);
}

function showProgress(bytesPlayed: usize, track: Track): void {
	elapsed.value = formatTime(u32(bytesPlayed / (track.sampleRate * 2)));
	if (track.kind !== 'station') {
		const total = totalBytesOf(track);
		const percent = total > 0 ? int(i64(bytesPlayed) * 100 / total) : 0;
		position.value = u8(percent > 100 ? 100 : percent);
	}
}

// Audio control checks never perform directory I/O. Finish the active
// decoder or PCM stream before resolving a new selection.
function selectionPending(): boolean {
	if (active !== null && trackRequest.value >= 0 && rowNumber(trackRequest.value) === trackIndex) trackRequest.value = -1;
	return trackRequest.value >= 0 || stepRequest.value !== 0;
}

function takeSeek(): i32 {
	const seek = seekRequest.value;
	if (seek >= 0) seekRequest.value = -1;
	return seek;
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
			if (selectionPending()) return 'switched';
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
		if (selectionPending()) return 'switched';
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

async function loadPage(target: int): Promise<void> {
	const reader = directory;
	if (reader === null) return;
	try {
		names = await reader.readPage(target);
		page.value = target;
		more.value = reader.hasMore();
		let found = false;
		for (const name of names) if (name !== '') found = true;
		if (!playing.value) status.value = found ? 'Drive ' + settings.drive : 'No audio on this page';
	} catch (error) {
		const message = error instanceof Error ? error.message : 'directory read failed';
		console.log('No readable music drive:', message);
		status.value = settings.drive + ': ' + message;
		directory = null;
		names = [];
		page.value = 0;
		more.value = false;
	}
	updateRows();
}

// The browser has a separate wake, so a slow SD read does not stall
// volume changes, PCM writes or compressed playback control.
async function browse(): Promise<void> {
	while (true) {
		await browseWake.wait();
		const step = pageRequest.value;
		if (step !== -1 && step !== 1) continue;
		const pending = loadPage(page.value + step);
		reading = pending;
		try { await pending; }
		finally { reading = null; pageRequest.value = 0; }
	}
}

// The browser may have moved elsewhere while a track was playing.
// Advancing playback must neither move its page nor select an unrelated row.
async function adjacent(step: int): Promise<Song> {
	const radio = { index: -1, name: '' };
	const first = { index: 0, name: '' };
	if (trackIndex === 0 && step < 0) return radio;
	if (trackIndex === -1 && step > 0 && bundledTrack !== null) return first;
	let target = trackIndex === -1 ? (step < 0 ? beforeRadio : 1) : trackIndex + step;
	const base = page.value * entriesPerPage;
	while (target > base && target <= base + names.length) {
		const name = names[target - base - 1];
		if (name !== '') return { index: target, name };
		target += step;
	}
	const reader = directory;
	if (target > 0 && reader !== null && !(step > 0 && !more.value && target > base + names.length)) {
		const song = await reader.adjacent(target, step > 0);
		if (song !== null) return song;
	}
	if (step < 0 && bundledTrack !== null) return first;
	return radio;
}

async function driveTrack(name: string): Promise<Track> {
	const path = '/' + settings.drive + '/music/' + name;
	const lower = name.toLowerCase();
	if (!lower.endsWith('.wav'))
		return makeTrack(lower.endsWith('.aac') ? 'aac' : 'mp3', name, 'Drive ' + settings.drive, 16000, 0, path, 0, 0, '', 0, -1);
	// Opening the folder never opens audio files, even on an all-WAV card.
	const file = await fs.open(path, 'r');
	try {
		const info = parseWav(await file.read(512, 0));
		if (!info.ok) throw new Error(info.reason);
		const seconds = u32(info.dataBytes / (info.sampleRate * 2));
		return makeTrack('file', name.slice(0, name.length - 4), 'Drive ' + settings.drive,
			supportedRate(info.sampleRate), seconds, path, info.dataOffset, info.dataBytes, '', 0, -1);
	} finally { await file.close(); }
}

async function selectTrack(): Promise<void> {
	const pending = reading;
	if (pending !== null) await pending;
	const request = trackRequest.value;
	const step = stepRequest.value;
	trackRequest.value = -1;
	stepRequest.value = 0;
	// Serialize seeks on the live directory with manual page turns.
	pageRequest.value = 2;
	try {
		const choice: Song = request >= 0
			? { index: rowNumber(request), name: request >= 1 && request <= names.length ? names[request - 1] : '' }
			: await adjacent(step < 0 ? -1 : 1);
		const next = choice.index;
		if (next === -1 && trackIndex >= 0) beforeRadio = trackIndex;
		active = null;
		trackIndex = next;
		resumeBytes = 0;
		seekRequest.value = -1;
		if (next === 0) active = bundledTrack;
		else if (next < 0) active = makeTrack('station', settings.station.title, settings.station.artist,
			16000, 0, settings.station.path, 0, 0, settings.station.host, u16(settings.station.port), -1);
		else active = await driveTrack(choice.name);
		updateRows();
	} finally { pageRequest.value = 0; }
}

async function playbackLoop(): Promise<void> {
	while (true) {
		if (!playing.value) {
			const paused = active;
			const seek = takeSeek();
			if (paused !== null && seek >= 0 && seekable.value) {
				resumeBytes = seekOffset(paused, seek);
				showProgress(resumeBytes, paused);
			}
			await controlWake.wait();
			continue;
		}
		let reason = 'error';
		try {
			if (selectionPending() || active === null) await selectTrack();
			if (!playing.value || selectionPending()) continue;
			const track = active;
			if (track === null) throw new Error('No playable track');
			showTrack(track);
			if (track.kind !== 'station') {
				const seek = takeSeek();
				if (seek >= 0) resumeBytes = seekOffset(track, seek);
				showProgress(resumeBytes, track);
				status.value = 'Playing';
			}
			if (track.kind === 'resource' || track.kind === 'file') reason = await playPcm(track);
			else reason = await playCompressed(track);
		} catch (error) {
			const message = error instanceof Error ? error.message : 'playback failed';
			status.value = 'Playback failed: ' + message;
			console.error('Playback failed:', message);
		}
		if (reason === 'error' || reason === 'ended') {
			resumeBytes = 0;
			if (reason === 'error') await sleep(1000);
			else status.value = 'Track finished';
			if (trackRequest.value < 0 && stepRequest.value === 0) stepRequest.value = 1;
		} else if (reason === 'paused') {
			status.value = 'Paused';
		}
	}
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
	bundledTrack = makeTrack('resource', 'Spinning Wheels', 'SilicTS chiptune',
		supportedRate(wav.sampleRate), u32(wav.dataBytes / (wav.sampleRate * 2)),
		'', wav.dataOffset, wav.dataBytes, '', 0, i32(bundled.id));
}

async function startup(): Promise<void> {
	addBundledTrack();
	const connectOnPlay = !playing.value;
	if (!connectOnPlay && settings.wifi.ssid !== '') associateWifi();
	active = bundledTrack;
	pageRequest.value = 2;
	try {
		await fs.mount(settings.drive);
		directory = new MusicDirectory('/' + settings.drive + '/music');
		await loadPage(0);
	} catch (error) {
		const message = error instanceof Error ? error.message : 'mount failed';
		console.log('No readable music drive:', message);
		status.value = settings.drive + ': ' + message;
		updateRows();
	}
	pageRequest.value = 0;
	const initial = active;
	if (initial !== null) { showTrack(initial); showProgress(0, initial); }
	else if (stepRequest.value === 0) stepRequest.value = 1;
	browse();
	console.log('Music player ready');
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
