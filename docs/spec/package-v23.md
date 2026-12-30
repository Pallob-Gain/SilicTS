# UVM23: explicit real threads

UVM23 uses magic `UVMN` and numeric version/minimum runtime version 23. It retains
the UVM22 section layout and instructions. Linked `silicts.thread.*` version-1
native imports select this version; unused SDK declarations do not.

Thread operations use the existing trusted native-call instruction. They require
the active execution context for callable transfer, worker startup, and joining.
The external C-library ABI and native asynchronous provider ABI are unchanged.
Third-party binding registries cannot override the reserved `silicts.thread.*`
namespace. Packages using these operations with an older version are rejected.

The Promise waits `silicts.thread.notify.next`, `signal.next`, `queue.receive`
and `queue.send` are further version-1 imports in the same namespace; they keep
UVM23 and need a runtime that registers them. Each returns a Promise settled on
the calling owner. A wait that cannot complete yet stays on that owner and is
retried without blocking, in order per handle. The current runtime grows the
wait and join lists on demand within the owner's live Promise limit. A pending
send counts against the same shared payload budget as a queued message.

The native handle is an opaque managed value. It references synchronized owned
storage and a mount identity; it is never an application-provided pointer. Plain
managed values, captured cells and Promise references are not sent between OS
threads. Worker transfer copies permitted values and reconstructs local wrappers
around explicitly shared capabilities. Compiled code is shared independently of
the worker-owned execution context and heap.

Worker Promise queues, timers, continuation frames and errors belong to the worker.
Joining settles a Promise on the joining owner. No driver, completion sender or
ISR runs application callbacks in a different owner's execution context. Reset
and disposal stop workers before releasing mounted hardware and reject stale
capabilities from earlier mounts.

Runtime-only handles introduce no serialized constant kind. Automatic native
stack sizing is a firmware build artifact, not an application-supplied package
field. Older package formats and watchdog/scheduler bindings remain unchanged.

The [thread guide](../thread-guide.md) describes the source API, communication
semantics, ownership restrictions and automatic stack allocation.
