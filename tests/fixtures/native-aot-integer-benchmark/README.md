# Proven integer arithmetic comparison on ESP32-S3

This separate fixture tests range-proven integer lowering. The existing
`native-aot-benchmark` binary64 baseline stays unchanged. TypeScript still uses
`number`; the compiler must prove that integer operations preserve its result.
C++ uses `uint32_t`. Both kernels perform the same 20,000-step recurrence.
The accumulator stays below 65,521 and the largest intermediate is below
1,133,840, so there is no integer overflow or binary64 rounding difference.

A runtime Boolean selects seed 17 or 23, and each result is compared and logged.
Inspect generated LLVM IR and machine code to confirm that the loop remains;
the two possible seeds alone do not guarantee that an optimizer cannot transform
it. This measures a bounded integer workload, not arbitrary JavaScript numbers.

`integer pure` has no yields. `integer yielding` calls the same platform yield
from both implementations at iterations 0, 1,000, ..., 19,000. Each runs three
samples with alternating TS/C++ order. Seed generation and logging are outside
timed regions; calls, timer reads, preemption, and yield waits remain included.

## Build and upload

From the repository root, keep native registration isolated under ignored `out/`:

```powershell
New-Item -ItemType Directory -Force out/native-aot-integer-benchmark-project | Out-Null
Copy-Item tests/fixtures/native-aot-integer-benchmark/* out/native-aot-integer-benchmark-project/ -Force
Push-Location out/native-aot-integer-benchmark-project
try {
    node ../../tools/silicts.mjs bind library.h --name aot-integer-benchmark --source library.cpp --target esp32s3
    if ($LASTEXITCODE -ne 0) { throw 'Native binding failed' }
    node ../../tools/silicts.mjs build main.ts --target hosyond-esp32s3-2.8cap -o ../native-aot-integer-benchmark.uvm
    if ($LASTEXITCODE -ne 0) { throw 'Package build failed' }
    node ../../tools/silicts.mjs firmware ../native-aot-integer-benchmark.uvm -o ../native-aot-integer-benchmark-device --console usb --opt s
    if ($LASTEXITCODE -ne 0) { throw 'Firmware build failed' }
} finally {
    Pop-Location
}
```

After a successful build, upload from the repository root:

```powershell
npm.cmd run upload:binary -- --directory out/native-aot-integer-benchmark-device --port COM46
```

Record the board, CPU clock, LLVM/C++ optimization flags, toolchain versions,
revision, and all samples. Compare medians and ranges separately for pure and
yielding work. Host comparisons check correctness; only device measurements
establish ESP32 performance. Native registration and lockfiles belong to the
isolated project, so keep the same working directory for all three build steps.
