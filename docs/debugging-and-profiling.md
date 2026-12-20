# Firmware source locations and profiling

SilicTS keeps the `.uvm` simulator path and the LLVM firmware path. Debug metadata
is a host-side artifact: it does not put TypeScript source or a DWARF decoder into
the ESP32 firmware.

## Build and decode

```powershell
node tools/silicts.mjs build examples/native-calls/main.ts --target hosyond-esp32s3-2.8cap -o out/native-calls.uvm
node tools/silicts.mjs firmware out/native-calls.uvm -o out/native-calls-device --console usb
node tools/silicts.mjs debug out/native-calls-device --trace out/serial.log
```

`build` publishes `PACKAGE.uvm.map.json` containing source paths, source hashes,
function IDs and instruction locations. Firmware copies the matching sidecar into
its output directory and embeds source line information in `firmware.elf`.
The `.bin` remains the flash image. Keep the ELF, manifest, package and map from
the **same build** when reporting a failure.

For a runtime failure, use its function name (or numeric ID) and `pc`:

```powershell
node tools/silicts.mjs debug out/native-calls-device --function directBenchmark --pc 12
```

For native crash addresses:

```powershell
node tools/silicts.mjs debug out/native-calls-device 0x42012345 0x42023456
```

The decoder checks package and ELF hashes. It reads `Backtrace:` program-counter
addresses from a serial log and invokes the installed ESP32 `addr2line`; stack
addresses are not treated as code. `--addr2line PATH` selects another compatible
decoder. No device connection is needed.

Firmware strings carry no build-machine paths. Rust panic locations and the
debug information of the Rust runtime use virtual roots: `silicts` for the
repository, `cargo` for the Cargo registry sources, `cargo-home` for the rest of
`CARGO_HOME` and `rust` for the standard library sources. SilicTS C files use
`silicts` in `__FILE__`, and ESP-IDF already uses `/IDF`. `firmware.json`
`debug.pathPrefixes` records the roots, and `verify-firmware` rejects an image
that still contains the repository, Cargo, Rust or toolchain directory. The
decoder maps the roots back to this machine's directories when it prints
`addr2line` output or a `panicked at` line from the trace, so the reported
paths open locally.

Optimized code can combine, inline or eliminate source operations. An address
therefore identifies the available source location, not an exact execution
history. Typed helper kernels carry per-operation locations. Internal
instructions without a mapped location stay unmapped; generated SSR source is
identified as generated. Older packages without a map still build and run.
Sidecars are build artifacts, not signed attestations; do not edit them manually.

## Compact typed panic messages

Fixed AOT builds default to `--panic-sites device`, which prints readable errors
over serial. To keep fatal trap descriptions on the host, use
`--panic-sites host` and save the console output.

```powershell
node tools/silicts.mjs firmware out/native-calls.uvm -o out/native-calls-device --console usb --panic-sites host
node tools/silicts.mjs debug out/native-calls-device --trace out/serial.log
```

For example, `P5 8.0 4` expands to `panic: index 8.0 outside sequence of length 4`.
The decoder reads `debug.panicSites` from the matching firmware manifest and
looks up the original function and PC. Without a source map it can still
expand the message and report the raw location. The setting covers unwrap,
unreachable, missing key, type violation, indexing and array length traps
(`P1`–`P6`). It also covers fatal checkpoint, PC, projection, catch,
return, import and completion failures, invalid operation and register
windows, instruction limits and worker restrictions (`C1`–`C32`).
Call depth, register initialization, clock hints, scalar kernel results,
async continuations and completion invariants use `C33`–`C43`.
Codes `C44`–`C51` cover invalid collection flags, capture and cell
contracts, missing call operands, worker arguments, iterator methods
and the generator storage limit.
For example, `C4` expands to `invalid native reference projection`.
The firmware leaves application exceptions, console logs, Rust panics and
simulator diagnostics unchanged. When decoding a capture, the host expands
only complete diagnostic lines. A log that reproduces a full diagnostic
verbatim is indistinguishable from the original.

## Checking release on the host

Use `--typed-debug` to check that a headless run releases the previous
application's owners on `reset`, `dispose` and normal exit (`quit` or EOF).
For example, after building the Classes package, run

```sh
node tools/silicts.mjs run out/classes.uvm --headless --typed-debug
```

To send commands interactively, use
`target/debug/uvm-runtime out/classes.uvm --typed-debug` or rebuild the
native host executable with the current emitter and runtime and run
`./out/classes.exe --typed-debug`. Try a sequence of `reset`, `dispose`,
`reset` and `quit`, each on a separate line. A surviving owner makes
the host exit with an error. The CLI requires an explicit `--headless`.
The host rejects combining this check with `--inspect` or `--benchmark`.

The probe keeps weak references and allocation counters. It checks
registered objects, arrays, maps, sets, iterators, RegExp plans, cells,
closures and promises, plus scalar record and numeric list counts and
their charged bytes. The probe runs only on the host. Enabling it
leaves firmware and the package format unchanged.

The check covers the owners visible at the teardown boundary. It can miss
allocations lost earlier, including during failed startup. It does not
audit every worker heap, buffer backing store, native library allocation
or Rust allocator block. A crash can bypass teardown.

## Optional function timing

```powershell
node tools/silicts.mjs firmware out/native-calls.uvm -o out/native-calls-profile --console usb --profile
```

Send `profile` through the serial console after the workload completes. It reports:

- Managed payload and binary backing bytes, tracked objects, cycle collection
  counts and collection scratch use.
- Internal heap free/minimum/largest block, PSRAM free space, and the main task's
  minimum free stack in bytes.
- Per-function calls, resumed execution segments, inclusive active elapsed
  microseconds, and maximum observed managed call depth.

`profile reset` clears timing and optional touch counters. Production firmware reads no
console input, so `profile` needs a build that reads console commands: `--profile`,
`--test-mode` or `UVM_TOUCH_PROFILE=1`. Without `--profile`, the report covers memory
and stack and says that function timing is disabled.

Timing instrumentation is compiled in **only** with `--profile`. Clock reads and
counter updates add overhead; use a normal build for final performance numbers.
Inclusive elapsed time includes synchronous waits and OS preemption, but excludes
await suspension and host idle. Nested timings overlap and must not be summed as
total runtime. Inlined helpers are charged to their caller. Resumed async segments
do not count as new logical invocations.

Each explicit application thread owns its profiler and managed heap. The firmware
console currently reports the main runtime/task; it does not aggregate worker
profiles or infer worker stack use. Automatic worker stack analysis remains in
`thread-stacks.json` for builds that use threads.

The native embedding APIs are `Runtime::profile_snapshot()`,
`Runtime::reset_profile()`, and `Runtime::memory_statistics()`; see
[managed memory](memory-stability.md) for retained-memory limits.

## Physical touch sampling

For GUI firmware using the FT6336G driver, `--profile` also enables bounded,
native acquisition counters. To measure normal playback without managed function
timing, use the independent opt-in environment setting instead:

```powershell
$env:UVM_TOUCH_PROFILE = '1'
node tools/silicts.mjs firmware out/music.uvm --console usb -o out/music-touch-device
Remove-Item Env:UVM_TOUCH_PROFILE
```

Omit `--profile` for this diagnostic build. The setting accepts only `0` or `1`
(and an unset/empty value disables it); enabling it requires a selected touch
driver with profiling support. It compiles the driver's existing counter hooks
only in its own C sources, preserving the locked source fingerprint. The manifest
records `touchProfiling` and `ownerLoopProfiling` independently of `profiling`.
Function timing stays disabled when `--profile` is absent.

This mode also reports `Owner phase=poll_events`, `phase=refresh`, and
`phase=present`, each with `count`, `total_us`, and `max_us`. These are elapsed
owner-thread times: polling includes callbacks, Promise jobs and bindings;
refresh includes log output, widget synchronization, layout and Canvas command
rasterization; presentation includes dirty LVGL redraws and physical display
transfers. Idle calls count too, so compare maxima as well as totals/counts.
These counters include synchronous waits and OS preemption, without tracing
individual managed function calls. `profile reset` clears owner timings alongside
touch counters. A normal build with the environment setting removed and without
`--profile` includes neither counter group.

The `profile` command reports `samples`, `down`,
`move`, `up`, `errors`, `max_gap_us`, and `max_read_us`. No touch counter storage,
extra clock reads, or reporting code is included in ordinary firmware or in
firmware without that driver.

A separate `Touch worker minimum_free_stack_bytes=N` line reports the native
acquisition task's minimum free stack since it was created (ESP-IDF bytes).
The allocation is currently 4096 bytes. Zero means the worker is closed;
`profile reset` does not reset this FreeRTOS task-lifetime high-water mark.
The query runs only for an explicit diagnostic `profile` command, and both its
function and stack scan are omitted from ordinary firmware. Measure actual
acquisition/error paths before reducing the allocation; an idle sample alone
does not establish worst-case stack use.

`samples` counts actual I2C acquisitions performed by the native touch worker,
not calls to the owner's nonblocking event dequeue. In interrupt mode, idle
periods normally produce no samples. `max_gap_us` is the largest interval
between read starts during an active contact; intentional interrupt-idle waits
are excluded. For a no-interrupt board's 20 ms fallback, every interval counts.
`max_read_us` is the longest I2C read duration. Samples include unchanged
contacts, rejected coordinates and failed reads. `down`/`move`/`up` count sensor
transitions observed before motion coalescing, not dispatched LVGL clicks;
`errors` counts I2C failures and unrecoverable event-queue overflow.

Counter reads and resets synchronize with the native worker. Successful touch
initialization and `profile reset` clear counters; closing preserves the last
values for failure inspection. Resetting counters does not change contact
state, queued input or worker wakeups. These seven fields retain their console
format, but their acquisition semantics differ from the earlier owner-polling
implementation. Do not compare an idle interrupt build's zero sample count or
zero maximum gap with the old continuous-polling baseline as a latency result.

The GPIO ISR only wakes acquisition. The worker samples independently of the
application owner and queues observed down/move/up phases. The owner still
must consume those events and render a response; acquisition timing therefore
is not end-to-end input latency. A transition too short for the controller to
report cannot be recovered from software counters. Record actual contacts
alongside the owner-phase timings when investigating a missed tap.

For scale, a full 320 x 240 RGB565 frame contains 1,228,800 bits: at 20 MHz SPI,
its theoretical pixel-wire time is 61.44 ms, before command and software overhead.
That is a calculated lower bound for a full-frame transfer, **not a measured
refresh time or touch latency**. Partial redraws transfer fewer pixels. Compare
the acquisition gaps and owner-phase timing during the affected interaction
before changing capture or rendering behavior; serial profile output itself also takes time.

### Earlier owner-polling baseline

The following measurements predate interrupt-driven acquisition and are retained
for context; they do not validate the current interrupt path. The profiling
widgets firmware was built and uploaded to the Hosyond ESP32-S3
on COM46. After resetting counters, 160 idle samples reported no I2C errors,
a 24,981 µs maximum read-start gap and a 332 µs maximum read duration. Five
console-injected button clicks produced five callback invocations and the expected
final button state; a subsequent click toggled it back without a runtime fault.
Console injection bypasses the sensor:
this checks firmware dispatch, not physical tap recognition, scrolling feel or
a missed-contact rate. Actual finger contacts during the affected interaction
are still needed to diagnose that intermittent symptom.

The normal widgets build was restored afterward. Its linked ELF contains neither
touch profiling function, and its console reports that function timing is disabled.
The separate profiling image remains available for gathering contact diagnostics.
