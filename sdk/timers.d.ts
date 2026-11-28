// uVM timer globals. Project license not yet selected.
/** Queue a callback after the current task, returning a cancellable timer ID. */
declare function setTimeout(callback: (...arguments_: any[]) => void, delayMs?: number): number;
/** Queue repeated callbacks without overlapping synchronous invocations. */
declare function setInterval(callback: (...arguments_: any[]) => void, delayMs?: number): number;
declare function clearTimeout(id: number | undefined): void;
declare function clearInterval(id: number | undefined): void;
