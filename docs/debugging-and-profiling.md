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

Optimized code can combine, inline or eliminate source operations. An address
therefore identifies the available source location, not an exact execution
history. Typed helper kernels carry per-operation locations. Internal
instructions without a mapped location stay unmapped; generated SSR source is
identified as generated. Older packages without a map still build and run.
Sidecars are build artifacts, not signed attestations; do not edit them manually.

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

`profile reset` clears timing and optional touch counters. Ordinary firmware still supports the
memory/stack report and explains that function timing is disabled.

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
owner-task touch counters. The `profile` command reports `samples`, `down`,
`move`, `up`, `errors`, `max_gap_us`, and `max_read_us`. No touch counter storage,
extra clock reads, or reporting code is included in ordinary firmware or in
firmware without that driver.

`max_gap_us` is the largest interval between actual I2C read starts, excluding
calls skipped by the existing 20 ms polling gate. `max_read_us` is the longest
I2C read duration. Samples include unchanged contacts, rejected coordinates,
and failed reads; down/move/up count only observations returned by the driver.
They are not counts of physical finger contacts or accepted LVGL clicks.
Counters reset on successful touch initialization and `profile reset`; closing
the device preserves its last counters for inspecting a failure. Resetting
counters does not change pressed state or the next polling deadline.

The driver samples on the application owner task. Display transfers and long
synchronous handlers can lengthen the interval beyond 20 ms. A complete press
and release between actual reads may be unobserved; these counters cannot count
an event the sensor never reported. This is a sampling limitation, not evidence
that a particular missed tap has that cause.

For scale, a full 320 x 240 RGB565 frame contains 1,228,800 bits: at 20 MHz SPI,
its theoretical pixel-wire time is 61.44 ms, before command and software overhead.
That is a calculated lower bound for a full-frame transfer, **not a measured
refresh time or touch latency**. Partial redraws transfer fewer pixels. Compare
the measured polling gaps during the affected interaction before changing
polling or rendering behavior; serial profile output itself also takes time.

The profiling widgets firmware was built and uploaded to the Hosyond ESP32-S3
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
