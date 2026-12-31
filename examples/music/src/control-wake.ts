// SilicTS Music control notification. Project license not selected.
// One owner waits at a time. UI callbacks wake it without polling faster or
// executing playback inside the callback; Promise continuation stays async.
interface ControlWake { notify(): void; wait(milliseconds?: int): Promise<void> }
function createControlWake(): ControlWake {
	let notified = false;
	let waiting: (() => void) | null = null;
	return {
		notify(): void {
			notified = true;
			const wake = waiting;
			if (wake !== null) wake();
		},
		wait(milliseconds: int = 0): Promise<void> {
			if (waiting !== null) throw new Error('Music control wait already pending');
			if (notified) { notified = false; return Promise.resolve(); }
			return new Promise<void>(resolve => {
				let timeout = 0;
				let active = true;
				const wake = () => {
					if (!active) return;
					active = false;
					waiting = null;
					notified = false;
					if (milliseconds > 0) clearTimeout(timeout);
					resolve();
				};
				waiting = wake;
				if (milliseconds > 0) timeout = setTimeout(wake, milliseconds);
			});
		}
	};
}
export const controlWake = createControlWake();
// The hidden player has no animation timer. It resumes when the playlist closes.
export const playerWake = createControlWake();

// Paging has its own waiter. Directory I/O never borrows the audio wake.
export const browseWake = createControlWake();
