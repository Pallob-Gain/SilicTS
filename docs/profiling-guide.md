# Optional runtime profiling

Function profiling is compiled only when the Rust runtime's `profiling` Cargo feature is enabled. Default firmware has no profiler state, timestamp reads, or profiler call hooks. Profiling adds timing and bookkeeping overhead, so measure final performance again with it disabled.

The runtime exposes `profile_snapshot()` and `reset_profile()` to its host. A snapshot reports whether profiling is enabled, each observed function's ID/name, logical call count, execution-segment count, inclusive active elapsed nanoseconds, and maximum observed call depth. Without the feature it returns an empty, disabled snapshot.

An async function is one logical call with potentially many execution segments. A segment stops when the function suspends; time waiting for a Promise or idle host polling is excluded. Synchronous native I/O, yielding inside a running function, OS preemption, and nested call time are included. These are elapsed timings while invocation segments are active, not CPU-cycle measurements. Inclusive timings overlap between callers and callees and must not be summed as total program duration.

Eligible direct scalar helpers can be inlined by LLVM. Their time and instruction work are attributed to the caller, with no independent call count or profiling hook. Dynamically invoked scalar adapters, including eligible `Array.map` callbacks, have their own counts and elapsed time. Maximum depth reflects observed managed/dynamic calls, excluding private inlined leaves. The snapshot explicitly marks `inlined_calls_attributed_to_caller = true`.

Counters belong to one runtime owner. Explicit worker threads have separate runtimes; the main runtime's snapshot does not aggregate worker profiles. Async operations remain on their existing execution owner.

`reset_profile()` clears counters without changing application state, instruction budgets, pending work, or watchdog policy. Application reset starts a fresh profile. Disposal and a fatal application failure retain the final profile for inspection. Profiling never feeds the watchdog.

Storage is bounded by the package's 4,096-function limit and 32 active call frames. Names are taken from the verified package when the host requests a snapshot. Timings use the platform's monotonic `Instant`; nanosecond units do not imply nanosecond clock resolution.

For device performance comparisons, use the same application input and build settings, separate warm-up samples, and exclude serial logging from timed regions. [The native-call example](../examples/native-calls/README.md) compares direct helper calls, inline arithmetic, ordinary array mapping and an indexed loop. The interpreter remains useful for correctness comparisons; its timings do not predict native firmware performance.
