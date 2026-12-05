// SilicTS Music control notification. Project license not selected.
// One owner waits at a time. UI callbacks wake it without polling faster or
// executing playback inside the callback; Promise continuation stays async.
interface ControlWake { notify(): void; wait(milliseconds: number): Promise<void> }
function createControlWake(): ControlWake {
	let notified = false;
	let waiting: (() => void) | null = null;
	return {
		notify(): void {
			notified = true;
			const wake = waiting;
			if (wake !== null) wake();
		},
		wait(milliseconds: number): Promise<void> {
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
					clearTimeout(timeout);
					resolve();
				};
				waiting = wake;
				timeout = setTimeout(wake, milliseconds);
			});
		}
	};
}
export const controlWake = createControlWake();
