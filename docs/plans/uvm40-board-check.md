# UVM40 on ES3C28P, 2026-12-17

Both captures used the 240 MHz ES3C28P. The board kit verified the 20-image set before each session. Each suite used control, candidate, candidate, control with the same archived control `1dec344fc`. The firmware rebuild after `1ff19cc4e` changed the candidate to `d897a368e`. Each column uses its own paired controls. Both sessions passed drift and repeatability checks, captured all four standalone controls and confirmed the restored Display application.

## Result

The latest candidate improved main and extended. The async time ratio was 1.0067. Its first await improved from 106 to 90 microseconds, compared with 88 in the control. For 256 keys, the public cursor improved from 3.096 to 1.686 microseconds per step. Small table operations and the larger raw JSON cases still regressed. The final approval remains blocked.

## Time on the device

Geometric mean time ratios below 1 indicate a faster candidate. They give short operations the same weight as long operations. The elapsed times for complete rounds are listed separately.

| Suite | 1ff19cc4e ratio | d897a368e ratio | Control round (ms) | Latest round (ms) |
| --- | ---: | ---: | ---: | ---: |
| main | 0.3712 | 0.3701 | 1830.079 | 1782.133 |
| extended | 0.5668 | 0.5606 | 96.936 | 83.913 |
| async | 1.1511 | 1.0067 | n/a | n/a |

Selected timings are inclusive microseconds per operation, rounded here to three decimal places. Each case keeps its benchmark definition. The empty iterator includes startup and the short case divides by 16. The last column reports the latest time converted to CPU cycles.

| Case | Control | 1ff19cc4e | d897a368e | Latest cycles |
| --- | ---: | ---: | ---: | ---: |
| class-field-read | 0.672 | 0.044 | 0.044 | 10.6 |
| class-field-write | 0.270 | 0.071 | 0.071 | 17.0 |
| array-index-read | 0.310 | 0.085 | 0.085 | 20.4 |
| array-index-write | 0.114 | 0.098 | 0.098 | 23.5 |
| array-map-inclusive | 1.781 | 1.307 | 1.176 | 282.2 |
| buffer-index-read | 0.222 | 0.102 | 0.102 | 24.5 |
| buffer-readInt16LE | 0.094 | 0.114 | 0.114 | 27.4 |
| string-switch-6 | 0.126 | 0.192 | 0.192 | 46.1 |
| string-concat | 2.155 | 1.552 | 1.552 | 372.5 |
| map-get | 0.642 | 0.049 | 0.049 | 11.8 |
| map-set-8 | 26.063 | 29.000 | 32.625 | 7830.0 |
| set-add-8 | 16.063 | 18.750 | 20.000 | 4800.0 |
| map-set-256 | 11.572 | 9.145 | 8.414 | 2019.4 |
| set-add-256 | 8.072 | 5.572 | 4.799 | 1151.8 |
| map-keys-next-8 | 7.250 | 8.250 | 9.250 | 2220.0 |
| map-keys-next-64 | 3.133 | 3.609 | 2.438 | 585.0 |
| map-keys-next-256 | 2.701 | 3.096 | 1.686 | 404.6 |
| class-escaping-store | 8.037 | 6.949 | 6.947 | 1667.3 |
| json-parse-32B | 21.695 | 21.320 | 21.672 | 5201.3 |
| json-typed-32B | 18.453 | 15.250 | 15.906 | 3817.4 |
| json-typed-128B | 30.258 | 27.563 | 28.227 | 6774.4 |
| json-parse-1024B | 49.321 | 48.625 | 58.164 | 13959.4 |
| json-typed-1024B | 46.180 | 43.094 | 43.727 | 10494.5 |
| generator-for-of | 0.188 | 0.156 | 0.117 | 28.1 |
| async-for-await | 31.469 | 32.282 | 31.469 | 7552.6 |
| async-first-us | 88.000 | 106.000 | 90.000 | 21600.0 |
| async-short-us | 4.438 | 5.688 | 4.375 | 1050.1 |
| async-steady-us | 2.213 | 2.199 | 2.239 | 537.4 |

The historical native reference table covers 59 comparable cases. The latest geometric mean time ratios were 5.951 against the C reference, 0.453 against C++ with integer counters and 0.353 against C++ with double counters. These references were collected separately. They do not establish parity for every case.

The release phase of the instrumented async controls averaged 8430 then 7428 cycles per sample. Use this profile to locate work. Only uninstrumented builds count toward the speed results. The separate IRAM versus flash ratio was 0.878. Keep production placement in flash until the complete application reserve and placement gate passes.

## Native references

The per-suite geometric mean is the ratio of SilicTS time to the archived native reference time. A value below one means SilicTS took less time. These are microbenchmarks. They do not predict a whole application.

| Suite | Cases | C | C++ integer | C++ double |
|---|---:|---:|---:|---:|
| main | 22 | 2.498 | 0.133 | 0.091 |
| extended | 34 | 8.951 | 0.921 | 0.763 |
| async | 3 | 33.908 | 1.219 | 1.189 |

The following cases exceed at least one C++ reference. The final column identifies work that remains in the measured path. These are investigation leads. The comparison alone cannot isolate each cost.

| Case | C++ integer | C++ double | Path to investigate |
|---|---:|---:|---|
| array-map-inclusive | 1.584 | 1.587 | Output allocation, initialization and first checked list window |
| map-set-8 | 5.426 | 4.431 | Table creation, quota checks and ordered row insertion |
| set-add-8 | 3.180 | 2.829 | Table creation, quota checks and ordered row insertion |
| map-for-of-8 | 5.923 | 5.392 | First checked access, iterator setup and row projection |
| set-for-of-8 | 11.008 | 9.025 | First checked access, iterator setup and row projection |
| map-keys-next-8 | 34.472 | 13.953 | Public cursor creation, mutation-aware lookup and end detection |
| map-set-64 | 1.580 | 1.521 | Table creation, quota checks and ordered row insertion |
| map-for-of-64 | 1.446 | 1.428 | First checked access, iterator setup and row projection |
| set-for-of-64 | 2.363 | 2.262 | First checked access, iterator setup and row projection |
| map-keys-next-64 | 9.198 | 3.740 | Public cursor creation, mutation-aware lookup and end detection |
| map-set-256 | 1.386 | 1.342 | Table creation, quota checks and ordered row insertion |
| set-for-of-256 | 1.450 | 1.413 | First checked access, iterator setup and row projection |
| map-keys-next-256 | 6.403 | 2.602 | Public cursor creation, mutation-aware lookup and end detection |
| class-escaping-store | 1.772 | 1.661 | Heap allocation and ownership at the escaping store |
| async-for-await | 3.612 | 3.594 | First suspension, scheduler admission and frame cleanup |
| async-first-us | 11.538 | 11.380 | First suspension, scheduler admission and frame cleanup |

For raw JSON, the two linked candidates had the same symbol sizes for `json_raw` (495 bytes), `json_string` (718), `check_growth` (202) and `recycle_json` (406). Their addresses changed. Timing and size alone cannot distinguish allocation, copying and instruction-cache effects. The generated typed reader uses a separate path.

## Memory and storage

Each pair shows control / latest candidate in bytes. The minimum free internal heap and stack numbers are low-water marks. PSRAM is the minimum of the samples taken during the scripted workload.

| Workload | Internal heap free | Stack free | PSRAM free |
| --- | ---: | ---: | ---: |
| widgets | 81283 / 107035 | 53968 / 52872 | 8089740 / 8089740 |
| smart-hub | 48871 / 48871 | 51920 / 50904 | 7815240 / 7858420 |

Firmware sizes include the application image and the listed asset payload. Bootloader and partition table are excluded. The Widgets and Smart Hub images include the workload instrumentation.

| Build | Control total | Latest firmware | Latest assets | Latest total | Change |
| --- | ---: | ---: | ---: | ---: | ---: |
| main | 707632 | 734112 | 0 | 734112 | 26480 |
| extended | 665328 | 702864 | 0 | 702864 | 37536 |
| async | 495600 | 520944 | 0 | 520944 | 25344 |
| work-widgets | 1906876 | 995040 | 949180 | 1944220 | 37344 |
| work-smart-hub | 2216276 | 1018160 | 1274644 | 2292804 | 76528 |

## Acceptance

The first run passed 4 of 38 stage checks and the latest passed 4 of 38. Several stages check the same operation. The kit applies the strictest configured limit to each occurrence. One missed check is enough to withhold acceptance.

- Operations flagged by the latest paired comparison include `extended:map-set-8`, `extended:set-add-8`, `extended:map-keys-next-8`, `extended:json-parse-128B`, `extended:json-parse-1024B`.
- First-use flags include `extended:map-set-8`, `extended:set-add-8`, `extended:map-keys-next-8`, `extended:json-parse-128B`, `extended:json-parse-1024B`, `async:async-first-us`, `async:async-short-us`.
- The mixed, repeated and conditional receiver ownership probes passed their checksum checks. The complete session failed performance acceptance, so the kit did not issue the device approval receipt. Keep D7 borrowing disabled.

| Stage | Checks passed | Still above target, in cycles (actual / limit) |
|---|---:|---|
| NG3 | 2 / 4 | map-for-of-256 (114.8 / 25), generator-for-of (28.1 / 16) |
| NG4 | 0 / 4 | async-for-await (7552.6 / 500), async-first-us (21600.0 / 1900), async-short-us (1050.1 / 210), async-steady-us (537.4 / 130) |
| NG5 | 1 / 2 | string-concat (372.5 / 120) |
| NG6 | 0 / 2 | class-local-read (22.6 / 10), class-escaping-store (1667.3 / 150) |
| NG7 | 1 / 15 | array-index-read (20.4 / 9), array-index-write (23.5 / 8.4), array-for-of (34.8 / 12), array-map-inclusive (282.2 / 94), map-set-8 (7830.0 / 1620), set-add-8 (4800.0 / 1340), map-set-256 (2019.4 / 450), set-add-256 (1151.8 / 350), map-get-256 (88.6 / 50.25), map-has-256 (58.8 / 40.75), set-has-256 (59.4 / 43.25), map-for-of-256 (114.8 / 25), set-for-of-256 (84.2 / 15), map-keys-next-256 (404.6 / 100) |
| NG8 | 0 / 5 | generator-for-of (28.1 / 16), async-for-await (7552.6 / 500), async-first-us (21600.0 / 1900), async-short-us (1050.1 / 210), async-steady-us (537.4 / 130) |
| NG9 | 0 / 5 | json-parse-32B (5201.3 / 2800), json-typed-32B (3817.4 / 1300), json-typed-128B (6774.4 / 2800), json-parse-1024B (13959.4 / 8000), json-typed-1024B (10494.5 / 7500) |
| NG10 | 0 / 1 | class-escaping-store (1667.3 / 150) |

The local comparisons are under `out/waves/ng40-1ff19cc4e/compare` and `out/waves/ng40-d897a368e/compare`. Keep the original configurations, images, captures and seals together. Use `node tools/board-kit.mjs analyze --config out/n1/wave40-integrated.json --session compare` for the latest analysis. The command writes the report before returning a nonzero exit status for missed targets.

## Host and linked checks

One full `npm.cmd test` invocation failed in the Rust stage. The remaining workspace and JavaScript tests ran separately to expose independent failures. The first JavaScript pass recorded 2,220 passed, 245 failed, two cancelled and one skipped. Fixes were checked in isolation, including renamed cases, the simulator input case and matching release artifacts. This is a set of focused reruns. There is no all-green full run at the final revision.

After integration all 25 tests in `tests/iterator-inline-async.test.mjs` and 11 additional renamed cases passed. The focused Rust groups included 25 suspension and await tests with profiling, 15 continuation proof tests, six list and pressure tests, two cursor tests, 37 collection tests and six ordered JSON tests. Groups overlap. The isolated ownership check exercised three verified loans over 11 starts per executable with instrumented Rust and LLVM, a shadow count comparison and negative verifier cases.

The linked Xtensa code for dense suspension release replaced the software bit count with a shift. Static calls to named helpers in the emitted IR changed from 1,861 to 1,440 in main, 707 to 537 in extended and 142 to 155 in async. These counts describe static sites. The number of calls at runtime depends on the application. Panic symbol checks on the first paired build resolved function 8 at PC 29 to `examples/benchmark/main.ts`, line 309, column 47.

The extended ELF has the following named text sizes from Xtensa `nm -C -S --defined-only`. These are unions of T/t/W/w symbol ranges with demangled names containing `uvm_runtime` or matching the runtime helper prefixes in `tools/firmware-native-audit.mjs`. Generated application bodies and adapters are excluded. Anonymous, inlined and shared code cannot be assigned precisely with this method.

| Extended image | Runtime (B) | Helpers (B) | Union (B) |
|---|---:|---:|---:|
| `1dec344fc` | 219999 | 38646 | 258645 |
| `1ff19cc4e` | 255954 | 31986 | 287940 |
| `d897a368e` | 257211 | 32309 | 289520 |

All three benchmark images still retain the cycle collector. A linked helper count alone cannot establish that every cold fallback is removable. The full NG10 comparison against `4908aadab`, the timers, muted offline Music and offline Wi-Fi Server runs, and a per-workload measurement of reference-count overhead remain open.
