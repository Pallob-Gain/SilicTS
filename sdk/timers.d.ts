// uVM timer globals. Project license not yet selected.
/** Queue a callback after the current task, returning a cancellable timer ID. */
declare function setTimeout(callback: (...arguments_: any[]) => void, delayMs?: number): number;
/** Queue repeated callbacks without overlapping synchronous invocations. */
declare function setInterval(callback: (...arguments_: any[]) => void, delayMs?: number): number;
declare function clearTimeout(id: number | undefined): void;
declare function clearInterval(id: number | undefined): void;
/**
 * Run `callback` once before the next display frame is drawn, with the
 * monotonic time in milliseconds (the clock of `timer.getMicroseconds() / 1000`).
 * All callbacks of a frame run together, then the frame is rendered once. Frames
 * follow the display: on the board the next one starts after the previous one
 * was sent to the panel. Programs without a display, and worker threads, get no
 * frames. Request again inside the callback to animate.
 */
declare function requestAnimationFrame(callback: (time: number) => void): number;
declare function cancelAnimationFrame(id: number | undefined): void;
