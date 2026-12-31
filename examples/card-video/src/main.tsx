// SilicTS interactive SD video player. Project license not selected.
import { View, Text, Button, Slider, render, state } from '@silicts/ui';
import { Video } from '@silicts/widgets';
import { createVideoRef, type VideoSurface } from '@silicts/video';
import { VideoControls, playVideoFile } from '@silicts/video/av';
import { createAudioOutput } from '@silicts/audio';
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import * as fs from '@silicts/fs/promises';

const speaker = createAudioOutput({ volume: 100 });
const video = createVideoRef();
const message = state('Opening /sd/video');
const detail = state('Insert a FAT card before startup');
const playing = state(true);
const overlay = state(true);
const volume = state(100);
let latestMs: int = 0;
let hideTimer = 0;
const position = state(0);
const elapsed = state('0:00');
const duration = state('0:00');
const seekable = state(false);
let controls = new VideoControls();
let lengthMs: int = 0;
let seekTimer = 0;
let current = 0;
let requested = 0;
let restartAt: int = 0;
let idle: (() => void) | null = null;

function time(ms: int): string {
	const seconds = int(ms / 1000);
	const rest = seconds % 60;
	return String(int(seconds / 60)) + (rest < 10 ? ':0' : ':') + String(rest);
}

function progress(ms: int, total: int): void {
	if (seekTimer || controls.stopped) return;
	if (lengthMs !== total) {
		lengthMs = total;
		duration.value = time(total);
		seekable.value = total > 0;
	}
	latestMs = ms;
	if (!overlay.value) return;
	const percent = total > 0 ? int(i64(ms) * 100 / total) : 0;
	if (percent !== position.value) position.value = percent;
	const label = time(ms);
	if (elapsed.value !== label) elapsed.value = label;
}

// Only the playback owner opens files and changes decoder state. Touch
// callbacks publish the latest navigation request and wake that owner.
function select(index: int, ms: int): void {
	cancelHide();
	if (seekTimer) clearTimeout(seekTimer);
	seekTimer = 0;
	requested = index < 0 ? 0 : index;
	restartAt = ms;
	controls.stop();
	const wake = idle;
	if (wake !== null) wake();
}

function toggle(): void {
	if (idle !== null) { select(current, 0); return; }
	playing.value = !playing.value;
	controls.pause(!playing.value);
	showControls();
}

function seek(value: int): void {
	if (lengthMs <= 0) return;
	showControls();
	position.value = value;
	const ms = value === 100 ? lengthMs - 1 : int(i64(lengthMs) * value / 100);
	elapsed.value = time(ms);
	// Preview the drag immediately and restart decoding only once it settles.
	if (seekTimer) clearTimeout(seekTimer);
	seekTimer = setTimeout(() => {
		seekTimer = 0;
		if (idle !== null) select(current, ms);
		else controls.seek(ms);
	}, 140);
}

function cancelHide(): void {
	if (hideTimer) clearTimeout(hideTimer);
	hideTimer = 0;
}

function showControls(): void {
	cancelHide();
	if (!overlay.value) {
		overlay.value = true;
		progress(latestMs, lengthMs);
	}
	if (playing.value) hideTimer = setTimeout(() => {
		hideTimer = 0;
		overlay.value = false;
	}, 3500);
}

function toggleControls(): void {
	if (!overlay.value) { showControls(); return; }
	cancelHide();
	overlay.value = false;
}

function changeVolume(value: int): void {
	showControls();
	speaker.setVolume(value);
	volume.value = speaker.getVolume();
}

function App() {
	return (
		<View style={{ width: 320, height: 240, backgroundColor: '#080e17' }}>
			<View visible={message.value !== ''} style={{ width: 320, height: 240, padding: 20, gap: 10, justifyContent: 'center', backgroundColor: '#0d1927' }}>
				<Text style={{ fontSize: 12, color: '#63cced' }}>SilicTS   /   SD VIDEO</Text>
				<Text style={{ fontSize: 20, color: '#ffffff' }}>{message.value}</Text>
				<Text style={{ fontSize: 14, color: '#bbcbdb' }}>{detail.value}</Text>
			</View>
			<View visible={message.value === ''} style={{ width: 320, height: 240 }}>
				<Video ref={video} width={320} height={240}>
					{/* Hidden controls leave one full-screen touch target. */}
					<View visible={!overlay.value} style={{ width: 320, height: 240, backgroundColor: 'transparent' }}>
						<Button onClick={() => toggleControls()}
							style={{ width: 320, height: 240, padding: 0, borderRadius: 0, backgroundColor: 'transparent' }} />
					</View>
					<View visible={overlay.value} style={{ width: 320, height: 240, backgroundColor: 'transparent' }}>
						<View style={{ width: 320, height: 200, flexDirection: 'row' }}>
							<Button onClick={() => toggleControls()}
								style={{ width: 60, height: 200, padding: 0, borderRadius: 0, backgroundColor: 'transparent' }} />
							<View style={{ width: 200, height: 200 }}>
								<Button onClick={() => toggleControls()}
									style={{ width: 200, height: 98, padding: 0, borderRadius: 0, backgroundColor: 'transparent' }} />
								<View style={{ width: 200, height: 44, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 16 }}>
									<Button onClick={() => select(current - 1, 0)}
										style={{ width: 38, height: 38, padding: 0, borderRadius: 19, fontSize: 12, color: '#f6fbff', backgroundColor: '#081423cf' }}>▏◀</Button>
									<Button onClick={() => toggle()}
										style={{ width: 44, height: 44, padding: 0, borderRadius: 22, fontSize: 15, color: '#071725', backgroundColor: '#62dcffef' }}>{playing.value ? '▮▮' : '▶'}</Button>
									<Button onClick={() => select(current + 1, 0)}
										style={{ width: 38, height: 38, padding: 0, borderRadius: 19, fontSize: 12, color: '#f6fbff', backgroundColor: '#081423cf' }}>▶▕</Button>
								</View>
								<Button onClick={() => toggleControls()}
									style={{ width: 200, height: 58, padding: 0, borderRadius: 0, backgroundColor: 'transparent' }} />
							</View>
							<View style={{ width: 60, height: 200, justifyContent: 'center', alignItems: 'center' }}>
								<View style={{ width: 44, height: 146, padding: 5, gap: 2, alignItems: 'center', justifyContent: 'center', borderRadius: 20, backgroundColor: '#081423d9' }}>
									<Text style={{ fontSize: 10, color: '#c5d6e4', backgroundColor: 'transparent' }}>VOL</Text>
									<Slider value={volume.value} onChange={value => changeVolume(value)}
										style={{ width: 34, height: 96, color: '#7aebce', backgroundColor: '#42586c' }} />
									<Text style={{ fontSize: 12, color: '#7aebce', backgroundColor: 'transparent' }}>{volume.value}%</Text>
								</View>
							</View>
						</View>
						<View style={{ width: 320, height: 40, alignItems: 'center' }}>
							<View style={{ width: 304, height: 32, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 6, borderRadius: 16, backgroundColor: '#081423df' }}>
								<Text style={{ width: 42, fontSize: 12, textAlign: 'center', color: '#edf6ff', backgroundColor: 'transparent' }}>{elapsed.value}</Text>
								<Slider value={position.value} enabled={seekable.value} onChange={value => seek(value)}
									style={{ width: 192, height: 26, color: '#62dcff', backgroundColor: '#42586c' }} />
								<Text style={{ width: 42, fontSize: 12, textAlign: 'center', color: '#c5d6e4', backgroundColor: 'transparent' }}>{duration.value}</Text>
							</View>
						</View>
					</View>
				</Video>
			</View>
		</View>
	);
}

// Auto-advance with a single directory iterator. To go backwards reopen it
// and skip names, so even a large card never needs an in-memory playlist.
async function run(surface: VideoSurface): Promise<void> {
	const start = requested;
	const backwards = start < current;
	requested = -1;
	await fs.mount('sd');
	try {
		const folder = await fs.opendir('/sd/video');
		let found = 0;
		let played = 0;
		let lastPlayed = -1;
		let lastDuration = 0;
		for await (const entry of folder) {
			if (requested >= 0) break;
			if (!entry.isFile()) continue;
			const name = entry.name.toLowerCase();
			if (!name.endsWith('.mp4') && !name.endsWith('.mjpeg') && !name.endsWith('.mjpg')) continue;
			found++;
			if (found <= start) continue;
			current = found - 1;
			const path = '/sd/video/' + entry.name;
			console.log('Opening', path);
			controls = new VideoControls();
			if (restartAt) controls.seek(restartAt);
			restartAt = 0;
			playing.value = true;
			progress(0, 0);
			message.value = '';
			showControls();
			try {
				const frames = await playVideoFile(surface, path, { audio: speaker, controls, onProgress: progress });
				if (controls.stopped) break;
				if (frames === 0) throw new Error('Empty video');
				console.log('Played', frames, 'frames from', path);
				played++;
				lastPlayed = current;
				lastDuration = lengthMs;
			} catch (error) {
				if (error instanceof fs.FsError) console.error('Skipped', path, error.code, error.message);
				else if (error instanceof Error) console.error('Skipped', path, error.message);
				else throw error;
				// Previous must keep going backwards across an unsupported clip.
				if (backwards && played === 0 && start > 0 && requested < 0) {
					requested = start - 1;
					return;
				}
			} finally {
				cancelHide();
				if (seekTimer) clearTimeout(seekTimer);
				seekTimer = 0;
			}
		}
		if (requested >= 0) return;
		if (found > 0 && start > 0 && played === 0) { requested = 0; return; }
		if (lastPlayed >= 0 && current !== lastPlayed) {
			// A broken trailing file must not become the replay target.
			current = lastPlayed;
			progress(lastDuration, lastDuration);
		}
		console.log('Videos played:', played, 'of', found);
		if (played === 0) {
			message.value = found === 0 ? 'No videos found' : 'No playable videos';
			detail.value = found === 0 ? 'Put MP4 or MJPEG files in /video' : 'Check the serial log for details';
		}
	} finally {
		await fs.unmount('sd');
	}
}

async function player(surface: VideoSurface): Promise<void> {
	while (true) {
		await run(surface);
		if (requested >= 0) continue;
		if (message.value !== '') return;
		playing.value = false;
		showControls();
		await new Promise<void>(resolve => { idle = () => { idle = null; resolve(); }; });
	}
}

const touch = createTouch();
render(App, { display: createDisplay({ touch }) });
try {
	await player(video.current!);
} catch (error) {
	message.value = 'Cannot open SD video';
	if (error instanceof fs.FsError) detail.value = error.code + ' ' + error.message;
	else if (error instanceof Error) detail.value = error.message;
	else throw error;
	console.error(message.value, detail.value);
}
