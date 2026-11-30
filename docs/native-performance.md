# ESP32-S3 native arithmetic measurements

Measured on 2026-11-30 using the connected Hosyond ES3C28P (`hosyond-esp32s3-2.8cap`),
ESP32-S3 at 240 MHz, 16 MiB flash, 8 MiB PSRAM and USB console on COM46. These are
physical firmware timings. The GTK simulator continues interpreting `.uvm`.

The toolchain was ESP-IDF 5.5.1, Espressif LLVM 20.1.1, Xtensa GCC 14.2.0 and the
repository's Espressif Rust toolchain. The Rust runtime retains size optimization;
application LLVM optimization and C++ component optimization are recorded below.
No floating-point fast-math flags were enabled. Watchdog/cancellation observation,
PSRAM-safe atomics and explicit scheduling calls remain enabled.

## Unchanged loop example

[`examples/loop/main.ts`](../examples/loop/main.ts) increments a `number` counter
one million times and calls `scheduler.yield()` every 10,000 iterations, including
iteration zero. All measured runs returned `1000000`. Timing includes the
example's start-time console log and 100 scheduling pauses; this is not a pure
arithmetic benchmark.

| Implementation | Application LLVM level | Elapsed microseconds | Application bytes |
| --- | --- | ---: | ---: |
| Original operation helpers and per-instruction checks | `-Os` | 32,185,172 | 816,800 |
| Direct binary64 scalar arithmetic and bounded checkpoints | `-O2` | 2,918,784 / 2,918,815 / 2,918,812 | 821,040 |
| Proven 32-bit integer arithmetic and bounded checkpoints | `-O2` | 500,354 / 500,389 / 500,385 | 820,976 |

The intermediate scalar version improved this example by about 11 times; the
integer version improves it by about 64.3 times (median 500,385 microseconds). The
optimization level changed as well as code generation, so this comparison is
the end-to-end firmware improvement, not an isolated measurement of either
change. The portable package is identical in both builds: SHA-256
`4b574075d37fceb93236db6b4351856b723686397470d3dc669153e5a8af08de`.

## Matched C++ binary64 computation

The [benchmark fixture](../tests/fixtures/native-aot-benchmark/README.md) runs a
20,000-iteration recurrence using a runtime seed. Both implementations use
binary64 operations, including the loop index. Both execute in the same firmware
and check identical checksums. Execution order alternates, and timing excludes
console logging and seed generation. SilicTS used LLVM `-Os`; the C++ reference
used GCC `-Os`, confirmed in `compile_commands.json`. Different compiler backends
can still make different optimization decisions.

| Workload | SilicTS samples, microseconds | C++ samples, microseconds | Median SilicTS / C++ |
| --- | --- | --- | ---: |
| Pure recurrence | 49,176 / 49,143 / 49,122 | 45,650 / 45,636 / 45,620 | 1.077 |
| Recurrence plus 20 yields | 98,000 / 98,526 / 98,539 | 79,417 / 79,741 / 79,406 | 1.241 |

This demonstrates about 7.7% overhead for this floating-point computation and
24.1% for its yielding variant. It does not establish universal C++ parity.
The yielded version uses the same platform yield function on both sides, but
also performs additional arithmetic and crosses managed/native boundaries.
Scheduling waits and RTOS preemption contribute to the measurements.

These samples precede integer specialization and retain the `number`/`double`
contract. An integer C++ kernel or explicit single-precision kernel is a different
comparison. Ordinary `number` is not silently changed to `f32`.

## Matched C++ integer computation

The separate [integer fixture](../tests/fixtures/native-aot-integer-benchmark/README.md)
uses a runtime Boolean to select seed 17 or 23, then performs a bounded 20,000-step
recurrence. SilicTS source still declares ordinary `number`; the AOT range proof
permits 32-bit arithmetic. The C++ reference explicitly uses `uint32_t`. All
intermediate values fit both representations, and checksums match: 54,456 for
seed 17, 53,115 for seed 23. Both application and C++ reference use `-Os`.

| Workload | SilicTS samples, microseconds | C++ samples, microseconds | Median SilicTS / C++ |
| --- | --- | --- | ---: |
| Pure integer recurrence | 2,911 / 2,899 / 2,899 | 1,135 / 1,125 / 1,129 | 2.568 |
| Integer recurrence plus 20 yields | 20,504 / 20,328 / 20,120 | 19,624 / 19,364 / 19,626 | 1.036 |

The integer computation remains about 2.57 times the C++ reference time, despite
the much larger improvement over the original backend. Yielding dominates the
second case, reducing the measured difference to about 3.6%. The native backend
still accounts for executed instructions and polls cancellation/watchdog state;
the standalone C++ arithmetic kernel does not. These results identify remaining
overhead rather than justify removing safety checks or reducing number precision.

Target disassembly confirms that the integer loops remain and use integer
arithmetic; software floating-point helpers do not run on their ordinary hot
paths. C++ uses an Xtensa hardware loop, while generated SilicTS code also maintains
checkpoint counters and branches. The larger original loop spills more counters,
dirty flags and temporary values to the stack. These are plausible costs to
investigate; timings alone do not assign a precise percentage to each one.

## Reproduction and limits

The fixture README gives isolated binding/build/upload commands. Run on the
selected physical board, check every result, record toolchain flags, alternate
measurement order, and retain all samples. Never use host/simulator timings as
ESP32 performance evidence. Inspect emitted LLVM and target disassembly when
claiming that a runtime helper or software arithmetic operation was removed.

Local evidence is retained under ignored `out/`: `native-opt-baseline.log`,
`loop-native-opt-repeat.log`, `loop-native-integer-repeat.log`,
`native-aot-benchmark-serial.log`, `native-aot-integer-benchmark-serial.log`, and their firmware
directories, build logs and upload logs. Generated firmware and toolchains are
not committed. See [AOT ABI v3](spec/aot-abi-v3.md) for checks, numeric semantics,
strict-budget fallback and native-object compatibility.
