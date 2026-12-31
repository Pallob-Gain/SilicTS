// SilicTS one-owner video transport. Project license not selected.
/** Create one control per playing file. All commands are synchronous and
 * wake the owner without queuing operations on a decoder from a UI callback. */
export class VideoControls {
	paused = false;
	stopped = false;
	private requested: int = -1;
	private wake: (() => void) | null = null;

	pause(value: boolean): void { this.paused = value; this.notify(); }
	seek(ms: int): void { this.requested = ms < 0 ? 0 : ms; this.notify(); }
	stop(): void { this.stopped = true; this.notify(); }

	/** @internal */
	interrupted(): boolean { return this.stopped || this.requested >= 0; }
	/** @internal */
	takeSeek(): int {
		const seek = this.requested;
		this.requested = -1;
		return seek < 0 ? 0 : seek;
	}
	/** @internal */
	notify(): void {
		const wake = this.wake;
		if (wake !== null) wake();
	}
	/** @internal Zero waits for a command or an audio completion. */
	wait(ms: int): Promise<void> {
		return new Promise<void>(resolve => {
			let timeout = 0;
			let active = true;
			const wake = () => {
				if (!active) return;
				active = false;
				this.wake = null;
				if (timeout > 0) clearTimeout(timeout);
				resolve();
			};
			this.wake = wake;
			if (ms > 0) timeout = setTimeout(wake, ms);
		});
	}
}
