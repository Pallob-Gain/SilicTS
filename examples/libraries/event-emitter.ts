// SilicTS reusable source-library example. Project license not selected.
export type Listener<T> = (value: T) => void;
export interface Emitter<T> {
	on(listener: Listener<T>): () => void;
	emit(value: T): void;
	listenerCount(): number;
}

// Removal takes effect immediately; listeners added during dispatch wait for
// the next emit. Each registration is independent, even for the same callback.
export function createEmitter<T>(maxListeners = 16): Emitter<T> {
	const listeners: { callback: Listener<T> }[] = [];
	const on = (listener: Listener<T>): (() => void) => {
		if (listeners.length >= maxListeners) throw new Error('Listener limit reached');
		const entry = { callback: listener };
		listeners.push(entry);
		return () => {
			const index = listeners.indexOf(entry);
			if (index !== -1) listeners.splice(index, 1);
		};
	};
	const emit = (value: T): void => {
		const snapshot = listeners.slice();
		for (let index = 0; index < snapshot.length; index++) {
			const entry = snapshot[index];
			if (listeners.includes(entry)) entry.callback(value);
		}
	};
	const listenerCount = (): number => listeners.length;
	return { on, emit, listenerCount };
}
