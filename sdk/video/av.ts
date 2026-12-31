// SilicTS timed video playback with optional AAC-LC. Project license not selected.
import { timer } from '../system';
import { remainingMilliseconds } from '../system/deadline';
import { playMp4File, playVideoFile as playSilent } from './file';
import { MjpegIndex, playMjpegTimeline } from './mjpeg-file';
import { Soundtrack } from './soundtrack';
import { VideoControls } from './controls';
import type { VideoSurface } from './types';
import type { AudioOutput } from '../audio/types';
export { VideoControls } from './controls';

export interface PlaybackOptions {
	/** Build-time output selection. Omit for board audio or pass false for silent playback. */
	audio?: AudioOutput | false;
	volume?: int;
	mjpegFps?: int;
	controls?: VideoControls;
	onProgress?(positionMs: int, durationMs: int): void;
}

// One clock for the picture and speaker. The first packet after a seek
// establishes the actual (keyframe-aligned) start of this playback segment.
class Timeline {
	duration: int = 0;
	private first: int = -1;
	private size: int = 0;
	private origin: i64 = -1;
	private resyncAt: i64 = 0;
	private lastShown: i64 = -1;
	private previous: int = -1;
	private speakerClock = false;
	private displayUpdates = 0;
	private peakLate: i64 = 0;
	discard = false;
	catchUpMs: int = -1;
	constructor(private controls: VideoControls, private options: PlaybackOptions, private audio: Soundtrack | null) {}

	private report(atMs: int): void {
		if (this.options.onProgress) this.options.onProgress(atMs, this.duration);
	}

	private async pace(atMs: int, draining: boolean): Promise<void> {
		const control = this.controls;
		const audio = this.audio;
		let pausedAt: i64 = -1;
		while (!control.interrupted()) {
			if (control.paused && pausedAt < 0) {
				pausedAt = timer.getMicroseconds();
				if (audio !== null) await audio.pause(true);
				continue;
			}
			// Both a paused timeline and a blocked EOF drain wake on commands.
			// Recheck after each await so a newer slider value wins.
			if (audio !== null && !audio.done) {
				const volume = control.volumeOr(audio.volume);
				if (volume !== audio.volume) {
					await audio.setVolume(volume);
					continue;
				}
			}
			if (control.paused) { await control.wait(0); continue; }
			if (pausedAt >= 0) {
				if (audio !== null) await audio.pause(false);
				if (this.origin >= 0) this.origin += timer.getMicroseconds() - pausedAt;
				pausedAt = -1;
				this.resyncAt = 0;
				continue;
			}
			if (this.origin < 0) {
				if (audio !== null) await audio.start(this.size, this.first);
				this.origin = timer.getMicroseconds();
				continue;
			}
			// Sample the real speaker a few times per second. Interpolate with
			// the monotonic timer between samples, including after the audio ends.
			if (!draining && audio !== null && !audio.done && timer.getMicroseconds() >= this.resyncAt) {
				const played = await audio.playedMicros();
				const now = timer.getMicroseconds();
				this.resyncAt = now + 250000;
				if (played >= 0) {
					this.origin = now - played;
					this.speakerClock = true;
				}
				continue;
			}
			const delay = remainingMilliseconds(this.origin + i64(atMs - this.first) * 1000);
			if (delay > 0) await control.wait(delay);
			else if (draining && audio !== null && !audio.done) await control.wait(0);
			else return;
		}
	}

	async frame(atMs: int, size: int): Promise<void> {
		if (this.first < 0) {
			this.first = atMs;
			this.size = size;
			// A paused seek shows one preview frame without starting the speaker.
			if (this.controls.paused) { this.report(atMs); return; }
		}
		await this.pace(atMs, false);
		// Skip only the display work for a late picture. Reference decoding
		// must continue. Keep previews, the tail and a regular visible update.
		const now = timer.getMicroseconds();
		const late = now - this.origin - i64(atMs - this.first) * 1000;
		this.discard = this.speakerClock && this.lastShown >= 0 && now - this.lastShown < 220000
			&& late > 65000 && this.duration - atMs > atMs - this.previous;
		this.catchUpMs = this.speakerClock && late > 65000
			? int((now - this.origin) / 1000) + this.first : -1;
		this.previous = atMs;
		if (!this.discard) {
			this.lastShown = now;
			this.displayUpdates++;
		}
		if (late > this.peakLate) this.peakLate = late;
		if (this.controls.interrupted()) throw new Error('Video playback interrupted');
		this.report(atMs);
	}

	async finish(): Promise<void> {
		if (this.first < 0) return;
		if (this.speakerClock) console.log('Video updates', this.displayUpdates, 'peak decode start lag (us)', this.peakLate);
		await this.pace(this.duration, true);
		if (!this.controls.interrupted()) this.report(this.duration);
	}
}

type SoundtrackFactory = (path: string, volume: int, controls: VideoControls) => Soundtrack;

function createSoundtrack(path: string, volume: int, controls: VideoControls): Soundtrack {
	return new Soundtrack(path, volume, controls);
}

/** Play a classic MP4 with its first AAC-LC track or raw silent MJPEG.
 * Seek requests restart at the preceding sync sample and preserve pause. */
export function playVideoFile(surface: VideoSurface, path: string, options: PlaybackOptions = {}): Promise<int> {
	return playTimeline(surface, path, options, createSoundtrack);
}

/** @internal Target of the compiler's audio: false specialization. */
export function playSilentVideoFile(surface: VideoSurface, path: string, options: PlaybackOptions = {}): Promise<int> {
	return playTimeline(surface, path, options, null);
}

// Inject one factory per file, keeping the silent entry free of native audio imports.
async function playTimeline(surface: VideoSurface, path: string, options: PlaybackOptions,
	makeSoundtrack: SoundtrackFactory | null): Promise<int> {
	const mp4 = path.toLowerCase().endsWith('.mp4');
	const fps = options.mjpegFps ?? 7;
	if (!mp4 && !options.controls && !options.onProgress) return await playSilent(surface, path, fps);
	if (!mp4 && !path.toLowerCase().endsWith('.mjpeg') && !path.toLowerCase().endsWith('.mjpg'))
		throw new Error('Expected an MP4 or MJPEG video file');
	const volume = options.volume ?? 25;
	if (volume < 0 || volume > 100) throw new Error('Audio volume must be within 0..100');
	const controls = options.controls ?? new VideoControls();
	const index = mp4 ? null : new MjpegIndex();
	let frames = 0;
	let duration = 0;
	while (!controls.stopped) {
		const seek = controls.takeSeek();
		const startMs = duration > 0 && seek >= duration ? duration - 1 : seek;
		const audio = mp4 && makeSoundtrack !== null ? makeSoundtrack(path, volume, controls) : null;
		const timeline = new Timeline(controls, options, audio);
		const clock = (ms: int) => { duration = ms; timeline.duration = ms; };
		const cancelled = () => controls.interrupted();
		try {
			if (index === null) {
				frames += await playMp4File(surface, path, {
					startMs, duration: clock, cancelled,
					beforeFrame: (ms: int, size: int) => timeline.frame(ms, size),
					discardPicture: () => timeline.discard,
					catchUpMs: () => controls.paused ? -1 : timeline.catchUpMs,
				});
			} else {
				frames += await playMjpegTimeline(path, fps, startMs, clock, async (data: Buffer, ms: int) => {
					await timeline.frame(ms, 0);
					await surface.presentJpeg(data);
				}, cancelled, index);
			}
			await timeline.finish();
		} catch (error) {
			if (!controls.interrupted()) throw error;
		} finally {
			if (audio !== null) await audio.close();
		}
		if (!controls.interrupted()) break;
	}
	return frames;
}
