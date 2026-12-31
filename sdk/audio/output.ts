// SilicTS speaker volume. Project license not selected.
import type { AudioOutput, AudioOutputOptions } from './types';

// The compiler resolves wiring before lowering. Only a speaker with a level
// or live controls needs this object. No codec is acquired by creating one.
export function createAudioOutput(options: AudioOutputOptions = {}): AudioOutput {
	class Speaker implements AudioOutput {
		private apply: ((value: int) => Promise<void>) | null = null;
		private sending = false;
		constructor(private level: int) {}
		getVolume(): int { return this.level; }
		setVolume<V extends NativeNumeric>(value: V): void {
			const percent = int.tryFrom(value);
			if (percent === undefined || percent < 0 || percent > 100)
				throw new Error('Audio volume must be a whole percent within 0..100');
			// A direct session setter may have changed the codec since the
			// last request. Coalesce only while a write is in flight.
			this.level = percent;
			this.send();
		}
		connectVolume(apply: (value: int) => Promise<void>, opened: int, previous: int): void {
			this.apply = apply;
			// A slider change made during the asynchronous open wins.
			if (previous === this.level) this.level = opened;
			if (opened !== this.level) this.send();
		}
		disconnectVolume(): void {
			this.apply = null;
			this.sending = false;
		}
		private send(): void {
			const apply = this.apply;
			if (apply === null || this.sending) return;
			this.sending = true;
			this.flush(apply);
		}
		private async flush(apply: (value: int) => Promise<void>): Promise<void> {
			while (true) {
				const requested = this.level;
				try { await apply(requested); }
				catch (error) {
					if (apply === this.apply) console.error('Speaker volume update failed');
				}
				// An old completion must never affect a reopened speaker.
				if (apply !== this.apply) return;
				if (this.level === requested) break;
			}
			this.sending = false;
		}
	}
	return new Speaker(options.volume ?? 25);
}
