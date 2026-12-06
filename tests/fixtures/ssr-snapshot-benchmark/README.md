# SSR snapshot comparison

Compile the same `main.ts` with the baseline SDK/compiler and the current SDK/compiler. The source uses only pre-existing APIs. Recompile the application for each SDK: reusing the old `.uvm` retains its old JSON roundtrip implementation.

The dashboard case performs 60 measured renders; the nested near-limit case performs 15 with a 16,000-byte ASCII payload. One warmup precedes each case. Timers measure complete render batches, including Promise continuations; zero-delay timers yield between the three batches outside measured intervals. Output reports elapsed microseconds, render count, ASCII byte count, and a deterministic checksum. Source mutation checks enforce snapshot isolation.

Compare equal count/bytes/checksum before interpreting timings. Measure multiple runs without global function profiling. Host results are not MCU performance claims. The fixture deliberately uses a minimal writer and does not include network or display work.

From the repository root:

```sh
node tools/silicts.mjs build tests/fixtures/ssr-snapshot-benchmark/main.ts --target desktop -o out/ssr-snapshot-current.uvm
node tools/silicts.mjs aot out/ssr-snapshot-current.uvm -o out/ssr-snapshot-current.exe
```

For this change's saved baseline, invoke `out/native-optimization-v7/baseline-source/tools/silicts.mjs` on the same absolute fixture path. Its compiler resolves its adjacent baseline SDK. Label runs using the same current AOT/runtime as an **SDK-only comparison**; use the archived host/runtime/toolchain too when comparing the entire baseline. Hardware builds should select the same board and toolchain for both packages.
