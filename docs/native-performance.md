# ESP32-S3 native arithmetic measurements

Measured on 2026-11-30 using the connected Hosyond ES3C28P (`hosyond-esp32s3-2.8cap`),
ESP32-S3 at 240 MHz, 16 MiB flash, 8 MiB PSRAM and USB console on COM46. These are
physical firmware timings. The GTK simulator continues interpreting `.uvm`.

The toolchain was ESP-IDF 5.5.1, Espressif LLVM 20.1.1, Xtensa GCC 14.2.0 and the
repository's Espressif Rust toolchain. The Rust runtime retains size optimization;
application LLVM optimization and C++ component optimization are recorded below.
No floating-point fast-math flags were enabled. Watchdog/cancellation observation,
PSRAM-safe atomics and explicit scheduling calls remain enabled.

## Automatic numeric representation

Source `number` still follows binary64 semantics. The native compiler may choose
a narrower representation only when its type and range analysis proves identical
results through the relevant operations and control flow. The current integer
specialization uses nonnegative 32-bit ranges; it is not general signed `i32`
inference. An integer initializer alone does not prove that later values remain
integral or fit 32 bits.

Fractional `number` values are not automatically converted to `f32`: single
precision has 24 significant binary bits, compared with binary64's 53. Such a
conversion can alter rounding, accumulated error and branch decisions. ESP32-S3
has hardware single-precision support, while double-precision arithmetic uses
software, as described in the [ESP-IDF speed guide](https://docs.espressif.com/projects/esp-idf/en/v5.5.1/esp32s3/api-guides/performance/speed.html).
Explicit [native numeric types](numeric-types.md), including `f32`, were added
after these measurements. They have distinct arithmetic and ABI representations;
the historical results below measure ordinary `number`, not those newer types.

## Unchanged loop example

[`examples/loop/src/main.ts`](../examples/loop/src/main.ts) increments a `number` counter
one million times and calls `scheduler.yield()` every 10,000 iterations, including
iteration zero. All measured runs returned `1000000`. Timing includes the
example's start-time console log and 100 scheduling pauses; this is not a pure
arithmetic benchmark.

| Implementation | Application LLVM level | Elapsed microseconds | Application bytes |
| --- | --- | ---: | ---: |
| Original operation helpers and per-instruction checks | `-Os` | 32,185,172 | 816,800 |
| Direct binary64 scalar arithmetic and bounded checkpoints | `-O2` | 2,918,784 / 2,918,815 / 2,918,812 | 821,040 |
| Proven 32-bit integer arithmetic, sparse scalar bridges and bounded checkpoints | `-O2` | 500,353 / 500,389 / 500,386 | 820,976 |

The intermediate scalar version improved this example by about 11 times; the
integer version improves it by about 64.3 times (median 500,386 microseconds). The
optimization level changed as well as code generation, so this comparison is
the end-to-end firmware improvement, not an isolated measurement of either
change. The portable package is identical in both builds: SHA-256
`4b574075d37fceb93236db6b4351856b723686397470d3dc669153e5a8af08de`.

An additional `--opt 3` build produced an application object identical byte for
byte to `--opt 2` for this example (SHA-256
`09f6c3d0274c8180a57fd241a2d489dfba75f58d7c8e5b76c5fc3a2fc1008fe4`).
There is therefore no additional application-code improvement from `-O3` for
this workload; it was not reported as a separate physical timing sample.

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
| Pure recurrence | 49,170 / 49,068 / 49,133 | 45,649 / 45,556 / 45,629 | 1.077 |
| Recurrence plus 20 yields | 98,989 / 99,545 / 99,506 | 79,413 / 79,900 / 79,404 | 1.253 |

This demonstrates about 7.7% overhead for this floating-point computation and
25.3% for its yielding variant. It does not establish universal C++ parity.
The yielded version uses the same platform yield function on both sides, but
also performs additional arithmetic and crosses managed/native boundaries.
Scheduling waits and RTOS preemption contribute to the measurements.

These samples use the final emitter, including sparse scalar bridges. This
kernel retains the `number`/`double` contract because its runtime arguments do
not establish a bounded integer range. An integer C++ kernel or explicit single-precision kernel is a different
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
| Pure integer recurrence | 2,907 / 2,903 / 2,899 | 1,136 / 1,135 / 1,127 | 2.558 |
| Integer recurrence plus 20 yields | 20,496 / 20,302 / 20,135 | 19,650 / 19,334 / 19,650 | 1.033 |

The integer computation remains about 2.56 times the C++ reference time, despite
the much larger improvement over the original backend. Yielding dominates the
second case, reducing the measured difference to about 3.3%. The native backend
still accounts for executed instructions and polls cancellation/watchdog state;
the standalone C++ arithmetic kernel does not. These results identify remaining
overhead rather than justify removing safety checks or reducing number precision.

Target disassembly confirms that the integer loops remain and use integer
arithmetic; software floating-point helpers do not run on their ordinary hot
paths. C++ uses an Xtensa hardware loop, while generated SilicTS code also maintains
checkpoint counters and branches. The larger original loop spills more counters,
dirty flags and temporary values to the stack. These are plausible costs to
investigate; timings alone do not assign a precise percentage to each one.

## Record access and construction, 2026-12-05

The later [object-layout measurements](object-layout-guide.md#esp32-s3-measurement-2026-12-05)
compare identical packages before and after compact records and guarded native
field calls. On ES3C28P, the measured field-update workload was 4.09 times faster,
and four-field construction took 19.2% less time. The same section records the
larger firmware images and matched Music RAM samples; it does not establish C++
struct parity or an end-to-end Music frame-rate improvement. Use the
[record benchmark fixture](../tests/fixtures/native-record-benchmark/README.md)
to reproduce that workload separately from the arithmetic fixtures above.

## Reproduction and limits

The fixture README gives isolated binding/build/upload commands. Run on the
selected physical board, check every result, record toolchain flags, alternate
measurement order, and retain all samples. Never use host/simulator timings as
ESP32 performance evidence. Inspect emitted LLVM and target disassembly when
claiming that a runtime helper or software arithmetic operation was removed.

Local evidence is retained under ignored `out/`: `native-opt-baseline.log`,
`loop-native-opt-repeat.log`, `loop-native-sparse-repeat.log`,
`native-aot-benchmark-sparse-serial.log`, `native-aot-integer-benchmark-sparse-serial.log`, and their firmware
directories, build logs and upload logs. Generated firmware and toolchains are
not committed. The November arithmetic measurements used
[AOT ABI v3](spec/aot-abi-v3.md). The current
[AOT ABI v7](spec/aot-abi-v7.md) retains numeric and strict-budget guarantees and
adds guarded scalar field and checked packed-read results to the record-slot
calls introduced in v6; native objects must match the runtime ABI. See the
[native pipeline measurements](native-pipeline-optimization.md) for this revision.
