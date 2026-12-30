# Real threads

`@silicts/thread` separates explicit parallel execution from JavaScript async
execution. `Thread.spawn()` starts an operating-system thread on desktop and a
FreeRTOS task on ESP32. An `async` function creates no thread. A worker may run
async functions, timers and Promise callbacks on its own owning thread.

The compiler produces the worker's code with the rest of the application. The
simulator executes verified bytecode; LLVM firmware workers execute compiled
native functions. Workers do not evaluate TypeScript source, repeat module
initialization, remount hardware, or share an unsynchronized managed heap.

## Start a worker and await completion

```ts
import { Shared, Thread } from '@silicts/thread';

const total = new Shared<number>(0);
const worker = Thread.spawn(async () => {
	await new Promise<void>(resolve => setTimeout(resolve, 10));
	return total.update(value => value + 1);
}, { core: 1, priority: Thread.Priority.normal });

console.log('Worker result:', await worker.join());
console.log('Shared value:', total.value);
```

`join()` returns a Promise. Waiting does not block the calling thread's event
loop. A synchronous entry returns its result directly; an async entry must finish
before the worker can complete. Return values cross the thread boundary as
shared data (see below). Ordinary uncaught application throws reject the join Promise. Runtime
traps remain fatal failures, not catchable application exceptions.

A retained failed worker can be joined later without a premature console error.
If its handle is dropped without observing the result, cleanup reports the
unjoined application error once. Disposing the entire runtime may discard a
retained unobserved failure along with the rest of that application's state.

Each worker has separate locals, captured cells, managed values, timers and
Promise queues. Awaited continuations execute on that same worker. Capturing an
explicit shared capability keeps access to its synchronized native storage;
ordinary mutable objects do not become shared merely because a closure captures
them. GPIO, display, sockets and other existing hardware capabilities retain their
owner-thread rules.

The first worker implementation allows language/buffer operations, console output,
thread primitives, clocks and `scheduler.yield()`. It does not allow existing
hardware, networking, filesystem, watchdog or external native-library operations
inside a worker. Those need separate ownership and native stack contracts before
they can be enabled. Keep them on the main application owner and exchange data
through the synchronization primitives.

Pass an identifiable arrow, function declaration or constant function alias to
`spawn()`. Dynamically supplied callback parameters are currently rejected.
Immutable scalar captures, enum members, constant `static readonly` members and explicit
synchronization wrappers are supported;
ordinary mutable captures, including those hidden in called helpers, in the default
values of their parameters and behind `import * as lib`, are rejected.
Return only shared data (or `void`), optionally through a Promise; returned arrays and objects reach the joining owner frozen.

`core` defaults to `'auto'`; explicit `0`/`1` selects a CPU and `priority` defaults
to `Thread.Priority.normal`. ESP32 maps these to task affinity and FreeRTOS
priority. Windows/Linux apply native affinity and priority settings; unavailable
CPUs or insufficient permission produce an error rather than being ignored.
On Linux, normal priority preserves inherited niceness; raising priority can
require additional host permission.
Other desktop platforms currently require automatic affinity and normal priority.
`join()` delivers the number type that the entry returns, also without a written type:
`Thread.spawn(() => size(1) + size(2))` delivers an `i32` for two `i32` values. If a
list, a variable or a choice holds such threads with different number types, they
deliver an `f64`. A 64-bit integer keeps its type, so write the result types there.
The worker's async event loop lasts until its entry finishes. Await work that must
finish; outstanding timers are not a way to keep a completed entry alive.

## Shared values and locking

```ts
const value = new Shared<number>(0);
value.value = 5;
console.log(value.value);
value.write(value.read() + 1);
const next = value.update(current => current + 1);
```

Property reads and writes are individually synchronized. `value.value++` and
`value.write(value.read() + 1)` are separate read and write operations; concurrent
writers can lose updates. `update()` protects the entire synchronous operation
and returns the new value. Its callback must not await or perform blocking work.
An explicit throw releases the lock without committing a replacement value.

Shared payloads are plain data: scalars, strings, BigInts, copied bytes and
typed arrays, Dates, and arrays and plain objects of them, nested up to 32
levels. Interfaces, tuples and object literal types all qualify:

```ts
interface Track { title: string; seconds: number; tags: string[]; added?: Date }
const playlist = new Shared<Track[]>([]);
const latest = new Signal<{ index: number; track: Track }>();
const pairs = SignalQueue.create<[number, string]>({ capacity: 8 });

playlist.update(list => [...list, { title: 'Two', seconds: 2, tags: [] }]);
latest.signal({ index: 1, track: playlist.value[1] });
```

Sending arrays and plain objects (a `Shared` write or `update()`, `signal()`,
`push()` or a worker result) freezes them once into one immutable native block.
The sender keeps its own value; later changes to it are not seen by receivers.
Every receiver (`.value`, `read()`, `wait()`, `pop()` and `join()`) gets the
same block: receiving costs one atomic reference increment, with no copy, and
properties, indexes, `length`, iteration, `JSON.stringify`, `Object.keys`,
`indexOf`/`includes`, `join`, `slice` and spread read the block in place.
Reading the same value twice returns the same identity (`shared.value ===
shared.value`) until the next write, and sending a received value (or nesting
it in a new one) shares its block instead of copying it.

Received values are therefore deeply read-only. The SDK types them as
`Frozen<T>`, so assigning a property, `push()`, `sort()` and other writes are
compile errors. To change one, build a new value and send or write that:

```ts
playlist.update(list => list.map(track => ({ ...track, seconds: track.seconds + 1 })));
const local = [...playlist.value]; // an ordinary array of frozen tracks
local.push({ title: 'Three', seconds: 3, tags: [] });
playlist.value = local;
```

A write forced past the types (for example through a cast) is a fatal runtime
error, not a catchable exception. Each read of a byte or `Date` field inside a
frozen value returns its own copy, so its identity is not stable. Values that
contain typed arrays or packed arrays are still copied for each receiver,
because their backing stores belong to one owner.

Functions, class instances, `Map`/`Set`, Symbol keys, accessors, capabilities
and cycles are rejected; the types reject functions, `Map`/`Set` and classes
with methods at compile time, and the runtime rejects the rest when the value is
sent. Freezing costs time proportional to the value's size once per send, so
keep frequently changed values small and send bulk samples as packed arrays or
buffers.

Use a mutex for a transaction across multiple shared values:

```ts
import { Mutex } from '@silicts/thread';
const mutex = new Mutex();
mutex.withLock(() => {
	value.value = value.value + 1;
});

mutex.lock();
try {
	value.write(value.read() + 1);
} finally {
	mutex.unlock();
}
```

A mutex does not make an ordinary variable shared. Protected data must still use
explicit shared storage. Keep critical sections short and synchronous. Do not
await, sleep, or wait for another worker while holding a mutex. Fatal cleanup is
owned by the runtime because fatal traps bypass application `finally` blocks.

## Notifications, signals and queues

| Primitive | Behavior |
| --- | --- |
| `Notify` | One retained notification without a payload; duplicate notifications coalesce and one waiter consumes the permit. |
| `Signal<T>` | Latest-value mailbox; a new signal replaces an unread value and `wait()` consumes it. |
| `SignalQueue<T>` | Bounded FIFO; each accepted message is retained until consumed. |

```ts
import { Notify, Signal, SignalQueue } from '@silicts/thread';
const notify = new Notify();
const ready = new Signal<boolean>();
const queue = SignalQueue.create<number>({ capacity: 16 });

notify.notify();
notify.wait(1000);
ready.signal(true);
console.log(ready.wait(1000));
queue.push(42, 1000);
console.log(queue.pop(1000));
queue.close();
```

Wait timeouts are milliseconds. Omitting a timeout waits indefinitely; zero tests
the current state without waiting. A timeout is an application exception. Full
queues block producers until capacity is available, timeout occurs, or cleanup
wakes the operation. Closing a queue prevents further writes and releases waits.
Values already accepted by a closed queue can still be read until it is empty.
The explicit timeout `-1` also means indefinitely; other timeouts must be integers
from zero through `2147483647`.
Synchronous waits block their calling thread, including that thread's async jobs.
Use messages and asynchronous joining without blocking the main GUI/network
owner when it needs to process events.

### Waiting without blocking

On the main thread, wait with Promises instead. They never block the thread, so
its display, input, timers and I/O keep running while it waits:

| Promise | Settles when |
| --- | --- |
| `notify.next()` | A notification is pending; it consumes it |
| `signal.next()` | A value is signalled; it consumes and returns it (frozen) |
| `queue.receive()` | A message is queued; it removes and returns it (frozen), or rejects once the queue is closed and empty |
| `queue.send(value)` | The queue has room and the value is queued, or rejects if the queue is closed |

```ts
import { SignalQueue, Thread } from '@silicts/thread';
const work = SignalQueue.create<number>({ capacity: 4 });
const results = SignalQueue.create<number>({ capacity: 4 });
const worker = Thread.spawn(() => {
	try {
		while (true) results.push(work.pop() * 2);
	} catch (error) {
		results.close(); // pop() throws once work is closed and empty
	}
});
await work.send(21);
console.log(await results.receive()); // 42
work.close();
await worker.join();
```

A value that is already available settles the Promise at once. Otherwise the
runtime retries the wait each time its owner polls, without blocking. Several
waits of one kind on one handle settle in the order they were made: when a
`send` waits behind a `receive` on the same queue, the `send` completes first
and its value goes to the earliest waiting `receive`. A worker that completes
a wait wakes the owner, so firmware and the simulator settle it within about a
millisecond instead of after their idle wait. Workers can use the same Promises
inside their own async code. A wait that nothing can complete (no live worker
and nothing queued) does not keep a headless runtime alive. Reset and disposal
drop pending waits with the rest of the application's state.

While a `send` or blocking `push` waits for space, its payload counts toward
the shared storage budget. On success the queue takes over the same charge.
A closed queue, timeout or cancellation releases the waiting sender's charge.
Closing a queue preserves messages that were already enqueued until they are
received or the last handle is released.

If the runtime already has a result Promise but cannot reserve a wait, join
or queue slot, it rejects that Promise without publishing the operation.
The shared payload limit remains a hard runtime limit.

These Promises have no timeout. To give up after a while, race one against a
timer with `Promise.race`; the wait stays registered and consumes the next
value when it arrives, so prefer closing the queue to end a conversation.

## Stop and cleanup

`worker.requestStop()` sets a cooperative stop flag and wakes sleeping/waiting
operations. A loop should check `Thread.shouldStop()` and return. A cancelled
channel wait throws the same recoverable error as a timeout/closed channel;
handle it if the entry needs to return normally. Requesting stop is not a forced
thread kill and does not guarantee that arbitrary code checks the flag.

Runtime reset, disposal and fatal failure cancel managed execution and join all
workers before releasing the runtime's hardware. A worker that exits holding a
manual lock poisons that lock so another worker cannot silently use potentially
incomplete data. Prefer `withLock()` or `try/finally` around manual locking.

## Resource bounds

Limits apply to a runtime and its worker group:

| Resource | Limit |
| --- | --- |
| Concurrent application workers | 8, subject to available platform RAM |
| Synchronization/worker handles | 128 live handles |
| One string or byte payload | 4096 bytes |
| One structured payload (arrays/objects) | 512 values, 32 levels and 16 KiB, counting 16 bytes per value plus keys, strings and bytes |
| Retained shared payloads, including waiting sends, and worker results | 64 KiB total |
| Retained worker results | 128 |
| Queue capacity | 1–256 entries |
| Captured graph | 512 nodes and 64 KiB |
| Pending joins and Promise waits (`next`, `receive`, `send`) | Available memory and the owner's shared limit of 65,535 live Promises |
| Forwarded worker console | 256 entries and 64 KiB |

The runtime also enforces its ordinary managed-memory and call-depth limits in
each owner. These bounds do not reserve enough device RAM for every limit to be
reached simultaneously. Thread-creation and configured resource-limit failures
are reported explicitly; general device heap exhaustion can still terminate the
firmware.

## Yielding and sleeping

| Operation | Meaning |
| --- | --- |
| `scheduler.yield()` from `@silicts/system` | Existing platform cooperation: service platform work and briefly pause so lower-priority tasks can run. |
| `Thread.yield()` | Yield to the OS scheduler; the current thread may resume immediately. No guarantee that an idle task runs. |
| `Thread.sleep(ms)` | Suspend the calling real thread; its own Promise jobs and timers wait too. |
| `await` an unresolved Promise | Suspend an async function and allow its owning scheduler to run other ready jobs. |

Neither yielding API feeds an explicitly started application watchdog. Default
ESP-IDF idle-task monitoring benefits when the scheduler gives idle tasks CPU
time. Application progress still requires explicit `wdt.feed()`.

## Automatic stack allocation

Application authors do not specify `stackSize`. The firmware builder calculates
the native stack allocation using target-generated function-frame information,
bounded call depth and internal runtime/platform reserves. A build report records
the selected allocation and its assumptions. Async continuations retain managed
values separately; pending Promises do not each allocate another native stack.

For ESP32, inspect `thread-stacks.json` in the firmware output directory. It uses
LLVM/Xtensa function-frame metadata, a maximum managed call depth of 32, and
runtime/platform reserves plus a safety margin. Internal RAM holds these stacks.
An awaited async child can continue in its caller's turn with a fresh depth.
Programs with such a call get one more native level for the waiting caller.
The analysis follows the calls between the generated functions. A function has
an entry for the host, for callbacks and for general calls. A direct call enters
the private body of the function and leaves the entry out, so a recursion of
direct calls pays only for the frame of the body at each level. A callback can
reach every function with an entry except startup. Only the owner of the
application runs startup, and the package loader refuses code that names it. The
builder takes the number of startup from the verified package and stops without
it. If the generated code still names startup, it counts like any other function
(`startupCallable` in the report). Separately emitted fast/strict
implementations, including guard fallback, count for the same call as their
entry. Inlined functions are already included in their caller's target frame;
their logical call edges still participate in the bounded path calculation. If
LLVM makes several copies of a function, the largest frame counts. The planner
finds the function of a frame by its symbol, because a cold function or one with
a chosen section does not have a section of its own name. The build stops if a
surviving function has no frame size or if a function reference is not a call
that the analysis knows.

The `callPaths` entries report the largest temporary stack costs in bytes
for argument setup, projected reads, return, callback setup and release.
In native builds, `callPaths.value_op` covers the ABI entry and the
larger of the JSON and value-operation paths, including the dispatcher.
The last owner of a list releases every record in it. The runtime goes four
containers deep on the stack and keeps the others in a work list on the heap, so
the length of a list or the depth of a tree does not count. `releasePathBytes` is
the stack for these levels and belongs to the reserve of every thread.
Opcode 55 finishes before the application can call a getter or a callback.
The compiler charges that temporary path once. Indirect invocation uses
its own instruction and retains its full depth allowance.
A callback or generator frame that stays active across a nested call is
charged at each possible nesting level. The planner charges temporary work
only once at the peak. VM builds allow for all 32 interpreter frames since
a call eliminated in native code can still recurse in the interpreter.
Thread-enabled firmware prefers PSRAM for all ordinary nonzero heap allocations,
keeping managed metadata and buffers from consuming the internal heap needed for
contiguous stacks. Allocations can fall back to internal RAM; explicit internal/DMA
requests remain unchanged. Thread-enabled firmware reserves a 128 KiB internal
pool, matching networking firmware. ESP-IDF manages this reserve as a separate
heap: the non-thread default of 64 KiB cannot hold a larger analyzed worker stack,
even when aggregate free RAM is sufficient. The larger pool supports these
contiguous allocations without reducing calculated stack sizes or moving task
stacks to PSRAM. Actual capacity still depends on the program and other drivers.
The report is kept outside the firmware image; stack-analysis sections are not
application payloads. A single primitive currently selects the shared threading
engine; unused imports select none of it.

ESP32-S3 hardware atomic instructions cannot safely access PSRAM, including
reference counts inside `Arc`. Rust atomic operations must use ESP-IDF's
address-aware helpers: internal RAM keeps hardware atomics, while PSRAM operations
use a shared lock across both cores. Firmware configuration requires
`CONFIG_STDATOMIC_S32C1I_SPIRAM_WORKAROUND=y`, including builds without application
threads. See Espressif's [PSRAM atomic limitation](https://docs.espressif.com/projects/rust/book/application-development/alloc.html#psram).

The generated ESP-IDF project also applies a narrow compatibility fix to its
pthread thread-local cleanup. Values without destructors remain available until
deferred cleanup callbacks finish, allowing Rust to release each thread's handle
and parking resources. The builder copies the pinned IDF source into the build
directory, preserves its notices, and rejects an unexpected upstream cleanup
implementation for review. The cached toolchain source is left unchanged.

This is a conservative allocation, not an exact minimum derived from TypeScript
locals. Arbitrary native recursion, dynamic stack allocation, and unanalysed
library callbacks cannot be assigned a proven bound from application source
alone. Native code needs a supported stack contract before it can run in a worker.
Stack guards and device high-water measurements supplement analysis; measurements
alone do not prove the worst case or automatically shrink an allocation.

Thread counts, shared storage and queued payloads are bounded. Resource exhaustion
must fail explicitly rather than create an unbounded number of tasks. Firmware
selects the threading adapter from linked imports independently of GUI, networking
and storage. Merely selecting a board does not start an application worker.

See [async behavior](async-guide.md), [native completion ownership](native-async-guide.md),
and [UVM23](spec/package-v23.md) for the execution and package boundaries.
