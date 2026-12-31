# Async functions, timers, and clocks

SilicTS compiles async functions, timer callbacks, and their captured local variables into the application package. The interpreter and LLVM AOT execute the same scheduler semantics; the simulator never evaluates application TypeScript or JavaScript source.

```ts
import { timer } from '@silicts/system';

async function pause(milliseconds: int): Promise<void> {
	await new Promise<void>(resolve => setTimeout(resolve, milliseconds));
}

const start = timer.getMicroseconds();
console.log('Calendar time:', Date.now());
await pause(1000);
console.log('Elapsed microseconds:', timer.getMicroseconds() - start);
```

Build and run the complete [timers example](../examples/timers/src/main.ts):

```powershell
npm.cmd run sim:timers
# Or open its console and hardware inspector:
node tools/silicts.mjs run out/timers.uvm --gui

# Compile the same package to native LLVM machine code:
node tools/silicts.mjs aot out/timers.uvm -o out/timers.exe
# An executable also accepts interactive runtime commands on stdin.
out/timers.exe

# Build reference firmware without uploading it:
node tools/silicts.mjs firmware out/timers.uvm -o out/timers-device
```

## Execution and timers

An async function starts immediately and returns a Promise. `await` suspends that function, retaining its locals and pending `finally` completions. Other ready application work can then run. Resuming an `await` uses the Promise job queue, including when the awaited value is already settled. Ordinary synchronous code continues running until it returns or reaches an `await`; a timer cannot interrupt an infinite synchronous loop.

The word `async` does not make code slower. A loop in an async function runs the same machine code as in an ordinary function, whether the function waits before it, after it or never. Only these steps have a cost:

- An `await` lets other ready work run first and then continues. If nothing else is ready, it continues at once. Avoid an `await` in the innermost loop when the value is already there.
- A call of an async function delivers a Promise. If the function contains no `await`, it runs like an ordinary call, and a Promise object exists only when the caller can use it. `await helper()` with a small helper costs little more than one ready `await`, because the compiler usually places the code of the helper in its caller. For a helper in a hot loop, an ordinary function is still the cheapest.

[async-parity.ts](../examples/benchmark/src/async-parity.ts) measures these forms next to each other on the board.

`setTimeout(callback, milliseconds)` schedules one callback. `setInterval(callback, milliseconds)` repeats until cancelled. Both return a numeric timer identity. `clearTimeout(id)` and `clearInterval(id)` cancel either kind; clearing an inactive identity does nothing. Delays are scheduling requests, not deadlines or promises of microsecond precision. Timer callbacks and serial/UI callbacks run on the same application execution owner, never concurrently.

```ts
let ticks = 0;
const interval = setInterval(() => {
	ticks++;
	console.log('Tick', ticks);
	if (ticks === 3) clearInterval(interval);
}, 1000);
```

Closures share captured bindings, so the callback above sees and updates the same `ticks` variable. Creating a closure is not equivalent to taking a snapshot of each captured scalar.

`requestAnimationFrame(callback)` runs `callback` once, at the next display frame, with the frame's time in monotonic milliseconds. Use it instead of `setTimeout` for animation: the host starts a frame only after the previous one reached the screen, at most 60 times a second, so an animation never queues frames faster than the display shows them. All callbacks requested before a frame run in that frame, in request order, each followed by its Promise jobs. A callback that requests another frame continues in the next one. `cancelAnimationFrame(id)` cancels a request; frames share the timer limit and identities with `setTimeout`.

```ts
function step(time: number): void {
	angle = (time / 1000) % (2 * Math.PI); // Move by elapsed time, not by frame count.
	draw();
	if (running) requestAnimationFrame(step);
}
requestAnimationFrame(step);
```

The firmware and the GTK simulator start frames. The headless runtime starts one for each `frame` console command and does not wait for frames, so a program that only animates exits there. Animation frames require [UVM35](spec/package-v35.md).

Reset, Stop, disposal, and panic release scheduled timers, suspended functions, and queued jobs. A previous application mount cannot resume after reset. The simulator keeps GTK responsive on its main thread and runs application segments on its execution worker. Firmware polls scheduled work between hardware/USB service passes. Headless hosts emit additional snapshots when scheduled work produces output or state changes. The CLI streams those snapshots and waits while timers or ready jobs remain; Ctrl+C ends the run. An unresolved Promise without a timer or other event source does not keep a headless process alive.

## Exceptions and cleanup

Throwing inside an async function rejects its Promise. Awaiting that Promise throws at the `await`, allowing the surrounding `catch` and `finally` to run. A `finally` block can itself await. A throw or return inside the finalizer replaces the pending completion according to the existing language rules. Unhandled rejections use the runtime panic path and `console.error`; fatal resource, instruction-budget, cancellation, and watchdog failures bypass application handlers.

```ts
async function check(): Promise<void> {
	try {
		await new Promise<void>((resolve, reject) => {
			setTimeout(() => reject(new Error('Timed operation failed')), 20);
		});
	} catch (error) {
		if (error instanceof Error) console.error(error.message);
	} finally {
		await new Promise<void>(resolve => setTimeout(resolve, 10));
		console.log('Cleanup completed');
	}
}
await check();
```

A `try` block costs nothing by itself. An `await` inside it takes the same time as one outside, and the code of the block runs at the speed of ordinary code. Only an error that is really thrown takes extra time. A small `finally` block costs only its own statements.

Timers and Promise operations are effects and cannot run inside reactive UI binding expressions. Keep side effects in startup, event callbacks, or functions they call; update scalar state to trigger rendering.

## Async iteration

`for await...of` is supported in async functions and application entry for ordinary arrays, Unicode strings, numeric typed arrays, PackedArray, Buffer, Map, Set and their built-in iterators. It awaits each yielded value, so an array or Set of Promises supplies resolved values to the body. A Promise containing an iterable must be awaited explicitly before iteration.

```ts
async function consume(readings: Promise<number>[]): Promise<void> {
	outer: for await (const reading of readings) {
		try {
			if (reading < 0) continue outer;
			console.log(reading);
			if (reading > 100) break outer;
		} finally {
			await Promise.resolve();
			console.log('Reading handled');
		}
	}
}
await consume([Promise.resolve(21), Promise.resolve(102)]);
```

The iterable expression is evaluated once; each iteration creates fresh lexical bindings. Mutation and iterator exhaustion follow the synchronous built-in rules. Next-result fulfillment/rejection and abrupt iterator-close completion retain JavaScript Promise job ordering. Labelled exits and return/throw run applicable finalizers; same-loop continue does not close the iterator. Awaiting a rejected yielded value throws before entering that iteration's body. Pending iteration is cancelled with the owner on reset/disposal, just like other async work.

Custom `Symbol.iterator` and `Symbol.asyncIterator` protocols are also supported. A true async iterator has its next result awaited without unwrapping its value; synchronous values are Promise-unwrapped. Async generators and custom thenables remain unsupported. See [iterators and generators](iterators-and-generators.md). Iteration creates no thread. Ordinary `for...of` avoids Promise scheduling when values do not need awaiting.

The compiler can inline a private async iterator's `next()` when it proves that the step cannot suspend, reject or expose the iterator. It can keep a numeric or boolean result in a scalar slot through up to eight return paths. Numeric `const` locals and short-circuit comparisons run in source order. Even a final value that the loop ignores still runs once for its side effects. Each step keeps its await boundary. Calls, getters, uncertain types and observable cleanup use the ordinary iterator protocol.

## Promise chains and groups

Promise callbacks run as queued jobs after the current synchronous code. `.then(onFulfilled, onRejected)` returns a new Promise. A callback's return value resolves that Promise, a returned Promise is adopted, and an explicit throw rejects it. Missing handlers pass the value or rejection through. A throw from `onFulfilled` reaches the returned Promise; it does not call the sibling `onRejected` argument.

`.catch(onRejected)` is the rejection-only form of `.then`. `.finally(onFinally)` calls its callback without arguments and preserves the original value or rejection after the callback completes. A callback throw or returned rejected Promise replaces that original completion. A returned fulfilled value is ignored.

```ts
const readings = await Promise.all([
	Promise.resolve(21).then(value => value + 1),
	Promise.resolve(65),
]);
console.log('Readings:', readings.join(', '));

await Promise.reject(new Error('Sensor offline'))
	.catch(error => console.error(error.message))
	.finally(() => console.log('Read complete'));
```

A generic async function hands on the value that it awaits. The `T` of the parameter
`Promise<T>` is the type of `value` here:

```ts
async function retry<T>(load: () => Promise<T>, times: i32): Promise<T> {
	for (let i = 1; i < times; i++) {
		try {
			const value = await load();
			return value;
		} catch (error) {
			console.log('Again');
		}
	}
	return load();
}
console.log(await retry(async () => 5, 3));
```

A plain `T` can itself be a Promise, so `await x` with `x: T` has the type `Awaited<T>`
and does not fit a `T`. Declare the parameter as `Promise<T>` instead. No Promise delivers
another Promise, so the `T` of such a function can never be a Promise. The compiler reports
a call that would need it. `Promise.all` and
`Promise.race` inside of a generic function have the same limit. Await each Promise of
the list in a loop there.

An `await` on a Promise that nothing settles waits forever and reports nothing. The
compiler therefore warns (`SILICTS_PROMISE`) about two mistakes in the function of
`new Promise`: it never uses its `resolve`, or it can end before it has used it.

```ts
new Promise<i32>((resolve, reject) => {
	if (!ready) return; // warning: may never settle
	resolve(1);
});
```

The warning never changes the program. Once the function has handed `resolve` to
other code, such as a timer or a list of waiters, the compiler cannot know whether
that code calls it, and gives no warning. Two tests that can depend on each other
give none either. Leave the parameter out, `new Promise<void>(() => {})`, for a
Promise that must stay open.

The four combinators accept an ordinary array of values and Promises. Every input is observed immediately; completing a group does not cancel the other inputs.

| API | Result |
| --- | --- |
| `Promise.all(inputs)` | Values in input order after every input fulfills; rejects on the first rejection |
| `Promise.race(inputs)` | The first input to settle determines fulfillment or rejection |
| `Promise.allSettled(inputs)` | Input-order records `{ status: 'fulfilled', value }` or `{ status: 'rejected', reason }` |
| `Promise.any(inputs)` | The first fulfillment; if all inputs reject, an `AggregateError` containing input-order `errors` |

Empty `all` and `allSettled` arrays fulfill with an empty array; empty `any` rejects; empty `race` remains pending. `AggregateError` produced by `any` supports `instanceof Error`, `instanceof AggregateError`, and read-only `name`, `message`, and `errors` reads. Constructing arbitrary AggregateError instances is outside this milestone. A group can have as many inputs as the shared limits of live Promises and reactions allow.

When `race`, `any` or `all` settles early, the runtime detaches its internal
waiters from inputs that are still pending. Repeated races against a pending
input can release their results. The other operations continue running and
their rejections remain handled. Jobs that are already ready keep their order.

## Clock domains

| API | Unit and origin | Use |
| --- | --- | --- |
| `Date.now()` | Whole milliseconds since the Unix epoch, using the platform calendar clock | Dates, timestamps |
| `timer.getMicroseconds()` from `@silicts/system` | Monotonic microseconds, with a platform-specific origin | Elapsed-time measurements |

The desktop calendar clock follows the operating system. The ESP32 implementation reads `gettimeofday()`; firmware does not automatically set the calendar clock or configure network time. Calendar time can change when the system is synchronized. The monotonic clock is unaffected by those adjustments. On ESP32 it reads `esp_timer_get_time()` and starts near boot; a deep-sleep restart starts a new time origin. See the official ESP-IDF [system time](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/system/system_time.html) and [high-resolution timer](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-reference/system/esp_timer.html) documentation.

The desktop monotonic origin is the process's first clock read and survives application reset. Microseconds describe the clock's unit. They do not imply that a JavaScript timer callback or the simulator is scheduled with one-microsecond accuracy. Use a difference between readings in the same boot/process, rather than comparing the monotonic reading with `Date.now()`.

## Implemented language subset

- Async named functions, async arrows/function expressions, top-level await, and async UI/UART callbacks are supported. Nested function declarations remain unsupported; use an arrow for a local callback.
- Promise support includes constructor executors, `Promise.resolve`, `Promise.reject`, await, `.then`, `.catch`, `.finally`, and the four array combinators above. Arbitrary thenable objects, custom iterables, Promise subclassing/species, and additional Promise constructor APIs remain unsupported.
- Timers accept a function and optional numeric delay. String handlers and extra callback arguments are unsupported. Capture values in an arrow instead. Delays outside 1..2147483647, including NaN, use 1 ms; fractional delays are truncated. Overdue intervals coalesce instead of building an unbounded backlog.
- `new Date()`, `new Date(milliseconds)`, copying a Date, and supported ISO strings create read-only Date values. `Date.parse`, `Date.UTC`, `getTime`, `valueOf`, `toISOString`, `toJSON`, and the UTC getters are implemented. Parsing supports four-digit `YYYY-MM-DD` dates and timestamps with `T`, hours 00–23, minutes, seconds, optional fractional seconds, and explicit `Z` or `±HH:MM`. Local-time getters, calendar-component constructors, Date mutation, locale formatting, extended-year parsing, and non-ISO parsing remain unsupported. The runtime's Date timezone is UTC, so `getTimezoneOffset()` returns zero. Invalid Date values produce NaN timestamps and null through `toJSON`; ISO conversion of an invalid value is a runtime error.
- Packages distinguish `undefined` from `null` and support ordinary objects and arrays. General implicit object coercion and unrestricted module side effects remain unsupported; see [source libraries](modules-guide.md) and [the feature tracker](feature-status.md).
- Timer/Promise closures can capture lexical variables by reference. Static UI/UART callback roots retain their previous startup-capture restrictions; use scalar `state(...)` for shared application data. A serial callback's own immutable buffer and local variables can survive an await or be captured by its nested timer callback.

### Async memory during a firmware build

The firmware command prints the async estimate just before the size summary.
The builder and verifier use the same target slot width and verified suspension
masks. For a straight startup prefix the builder counts known buffer lengths,
counting views of one backing store once. It rejects proven capacity or buffer
limit violations. It accounts for the internal owner stack separately from
storage eligible for PSRAM. It cannot predict fragmentation.

See `asyncMemory` in `firmware.json` for the per-function register, capture
and backing-store figures. A direct acyclic call graph can give an upper
estimate for dense suspended register slots. The estimate adds overlapping
children and retires an awaited child before the next call. Indirect calls,
branches and event sources can leave that bound dynamic. The full heap peak
is always dynamic. Captured objects, platform requests and scheduler metadata
can use additional storage. No memory estimation pass runs on the device.

### When a reservation fails

An owner reserves an immutable error when its first Promise registry grows.
When there is an independent completion and a safe delivery path, a failed
queue reservation rejects the Promise with `error.name` equal to
`OutOfMemoryError`. Its message is empty. No new error allocation is needed.
This applies to reactions, adoption links, ordinary unprotected suspensions
and thread wait or join reservations. A failed combinator registration removes
its own pending links and still observes the remaining input rejections.

This is limited to fallible reservations. Creating the result Promise itself,
exceeding a hard limit, or losing storage for a private continuation or a
frame that must run a handler cannot always deliver a rejection. An
undeliverable job stops dispatch with a runtime error and host cleanup.
This mechanism cannot recover from every physical heap allocation failure.

The number of live Promises, pending Promise reactions, callback values, captured variables, suspended tasks and timers is limited by the memory. A long list costs no more time per operation than a short one. As a last bound each kind can have 65,535 live entries, and the error names this number. If the device has no memory for a longer list, the program stops with an error such as `out of memory for another Promise`. Functions have at most 32 parameters, receivers, and captures combined and 32 active call frames. Retained values participate in the managed payload limit, including callbacks and intermediate combinator results. Limit violations are fatal runtime errors with normal host cleanup. A poll handles a bounded microtask checkpoint so host recovery can run even when async work continually creates more ready jobs. See [UVM10](spec/package-v10.md) for the original async encoding and [UVM13](spec/package-v13.md) for ordinary values, Promise chains, and combinators.

`scheduler.yield()` remains synchronous: it gives platform work time to run and then resumes the same active call stack. Use `await` for application-level suspension. Neither yielding, awaiting, nor timer callbacks implicitly feed an application watchdog. Applications that take watchdog ownership must arrange their own feeds or stop it explicitly.

Between completed async jobs, the ESP32 owner checks how many FreeRTOS ticks have elapsed since its last rest. At the 10 ms threshold (at least one tick), it gives the idle task a chance to run. The owner loop and async checkpoints share this accounting. A scheduled wait that crossed a tick already counts as rest, so waking a timer does not immediately force another delay.

Fixed AOT firmware with an await or Promise operation can resume as soon as the idle task on the same core acknowledges the wait. The owner must be pinned to that core. The wait is capped at one tick. If the hook is unavailable, the owner yields for one tick as before. This mechanism has its own signal and leaves device notifications pending. Synchronous programs without those operations omit the hook and its storage.

The owner caches the platform's readiness probe at configuration time. When no rest is due, it skips borrowing the hardware backend. It still reads the control word. A platform without a probe keeps its regular checkpoint callback. The scheduler skips adoption and lock scans only when its respective owner count is zero. A stale positive count costs a scan and cannot conceal a pending job or a held mutex.

The checkpoint preserves Promise job order, dispatches no application callbacks and delivers no new native completions. Cancellation is checked before the next job. Synchronous application segments still run to completion and need explicit yielding for long-running loops. Explicit yields and watchdog feeding keep their existing behavior.

## Native asynchronous operations and threads

`async` and `await` do not create an OS thread or FreeRTOS task. AOT saves managed locals and a continuation identifier when an await suspends; the owner-thread scheduler calls the compiled continuation when its Promise settles. CPU work between awaits still runs synchronously.

The [native async bridge](native-async-guide.md) lets a trusted platform provider start nonblocking work and queue an owned completion. It creates no worker threads. A provider may use a driver event or its own separately managed worker, but that context cannot execute application callbacks or retain managed runtime references. Runtime polling validates the completion, settles its Promise, and schedules application code on the owning thread.

The separate [`@silicts/thread` SDK](thread-guide.md) starts real application workers explicitly. Each worker has its own async scheduler: timers, Promise reactions and awaited continuations run on that worker's thread. `await worker.join()` leaves the caller's scheduler free to run. Blocking `Thread.sleep()` or a synchronous synchronization wait blocks that worker's async jobs too. `Thread.yield()` is an OS scheduling hint, while `scheduler.yield()` preserves the existing platform-service and short-pause behavior. Neither implicitly feeds an application watchdog.
