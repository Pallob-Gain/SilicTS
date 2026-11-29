# Execution, yielding, and watchdogs

SilicTS applications have no default total instruction limit. A finite loop can run to completion in the interpreter or LLVM AOT without choosing a larger budget. Memory, stack depth, package validation, and bounded queues remain enforced. An explicit `--budget N` still limits the instructions executed by each command for testing or debugging; exhaustion is a fatal runtime error, not a catchable application exception.

The `@silicts/system` SDK provides optional yielding and application watchdog control. Importing the module has no runtime effect. Reachable system operations use trusted native bindings in UVM9; unused imports do not upgrade an older package.

```ts
import { scheduler, watchdog } from '@silicts/system';

const wdt = watchdog.start({ timeoutMs: 2000 });
let sum = 0;

for (let i = 0; i < 1000000; i++) {
	sum += i;
	if (i % 10000 === 0) {
		scheduler.yield();
		wdt.feed();
	}
}

console.log('Sum:', sum);
wdt.stop();
```

## Optional yielding

`scheduler.yield()` gives the host/platform scheduler an opportunity to run, then resumes the same function with its local values and pending exception/finally state intact. It does not change the instruction budget or feed a watchdog. It is synchronous. For application-level suspension, use the separately implemented [async/await and timer APIs](async-guide.md).

The native simulator keeps GTK work on its main thread and application execution on a separate worker. Host interaction and cancellation therefore do not rely on the application voluntarily yielding. On ESP32-S3, the platform yields to FreeRTOS. Runtime callbacks are serialized: a synchronous yield does not recursively enter another application callback. Long-running application code must return or suspend at `await` for queued application events to execute.

Without a watchdog or explicit budget, an infinite application loop may run until the host cancels it or the device is reset. Keeping the simulator responsive does not make an infinite loop complete.

[`Thread.yield()`](thread-guide.md#yielding-and-sleeping) is a different operation:
it only yields to the operating-system scheduler and may resume immediately.
`scheduler.yield()` keeps its existing platform-service and brief-pause behavior.
Neither operation feeds an explicit application watchdog. A thread's own timers
and Promise callbacks run when that thread returns to its async event loop.

## Watchdog ownership

The ESP32-S3 firmware retains ESP-IDF's automatic task-watchdog monitoring at boot. Application code can take control of that monitoring:

| Operation | Behavior |
| --- | --- |
| Import `watchdog` | No change to monitoring |
| Execute `watchdog.start({ timeoutMs })` | Start one application watchdog and hand control over from automatic idle-task monitoring |
| `wdt.feed()` | Explicitly report application progress and refresh its deadline |
| `wdt.stop()` | End application monitoring and restore the default platform policy |
| Application reset, disposal, or runtime panic cleanup | Release application monitoring and restore the default platform policy |

`timeoutMs` must be a finite whole number from 1 through 1,073,741,823, matching the ESP32-S3 watchdog timer range. The options object may be written inline with supported scalar expressions, or supplied as inert static configuration. Spreads, computed properties, getters, and extra fields are rejected. Inline field expressions execute once, when the call executes.

Only one application watchdog can be active in a runtime. Starting a second one while the first is active is a fatal runtime error. A stopped handle is invalid, including after another watchdog starts: feeding or stopping that stale identity also fails. Handles can pass through supported helper parameters/returns and be retained by supported UVM10 lexical closures, but cannot be forged or stored in scalar state. Static UI/UART callback roots retain their startup-local capture restrictions. `watchdog.feed(handle)` and `watchdog.stop(handle)` are equivalent explicit-handle forms of the methods.

The watchdog remains armed after a callback returns unless the application stops it. Expiry does not depend on calling `scheduler.yield()`; a tight non-yielding loop must still be detected. Desktop hosts report a fatal `application watchdog timeout` and release runtime resources. A timeout bypasses application `catch` and `finally`, like other fatal runtime failures. On physical firmware, the ESP-IDF watchdog can trigger platform panic/reset independently of the VM, so application cleanup code is not guaranteed to execute.

The headless interpreter and native AOT hosts also monitor an armed watchdog while waiting for input. Expiry emits an unsolicited fatal snapshot without requiring another command; protocol clients must handle that asynchronous event. The host remains available for inspection and reset afterwards.

For a headless application stuck in startup or a callback, send `interrupt reset`, `interrupt dispose`, or `interrupt quit` on standard input. These host recovery commands cancel the current execution at the next VM boundary and discard older queued commands. Ordinary `reset`/`dispose`/`quit` retain their ordered protocol behavior, including when prebuffered before startup. The input queue holds at most 16 ordinary commands; overflow reports an error while the reader continues accepting recovery commands. The GTK Stop/Reset controls perform cancellation directly. A trusted native C/C++ call must return before VM cancellation can take effect; platform watchdog hardware remains independent of that return.

Task-watchdog settings are shared across ESP-IDF subscribers. The platform manages its application subscription and default idle-task policy centrally; it must not silently remove other native-library subscribers. Boot and interrupt watchdogs are separate platform mechanisms. The desktop simulator implements the application watchdog behavior, not ESP32 timing or automatic idle-task monitoring.

## SDK and compiler boundary

The SDK defines the public module, nominal handle type, and option projection. The compiler uses generic trusted binding descriptors to project options to scalar native arguments and resolve exact handle methods. There is no compiler dispatch on watchdog API names. The scheduler wrapper is executable TypeScript source. The portable runtime owns application identity, lifecycle, cancellation, and fatal-error behavior; platform code performs the physical watchdog handover and scheduling operations.

System calls are effects. Reactive bindings cannot call them directly or through helpers, class methods, or closures. `timer.getMicroseconds()` is a trusted clock binding; it returns monotonic microseconds for elapsed-time measurement. See [async, timers, and clocks](async-guide.md) for supported closures and the distinction between this clock and `Date.now()`.

[UVM13](spec/package-v13.md) adds bounded ordinary objects/arrays and receiver-aware functions. These values can organize library state, including existing opaque handles, without changing watchdog ownership or static resource setup. The [library guide](libraries-guide.md) and [class guide](classes-guide.md) describe supported parameter forms, classes/decorators, and memory limits. Matching an interface or asserting a type cannot create a watchdog capability, and object storage does not stop or feed a watchdog automatically.
