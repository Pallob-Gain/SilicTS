# LLVM ahead-of-time compilation

SilicTS compiles a verified `.uvm` package into native firmware through LLVM. The existing TypeScript/TSX compiler still produces the portable package first. The AOT compiler translates its functions and control flow into LLVM IR, and the native linker combines the resulting object code with Rust runtime support. Application source is not evaluated during this process, and no generated C application is involved. The GTK simulator continues interpreting `.uvm`; native host executables are available for differential tests and command-line applications.

```text
TypeScript / TSX → .uvm → verified intermediate representation → LLVM IR
                                                                  ↓
                                                     native object + runtime
                                                                  ↓
                                                   firmware / native executable
```

## Requirements

Use the repository's existing Node.js and Rust requirements, the native linker for your Rust host, and LLVM/Clang 20. The initial Windows toolchain is LLVM 20.1.8 with the `x86_64-pc-windows-msvc` Rust host. A host AOT build does not need GTK because it uses the command-line runtime.

Select Clang with `--clang PATH`, `UVM_CLANG`, or `UVM_LLVM_DIR` pointing to the toolchain root. On Windows, builds and the desktop simulator check `.cache/llvm/20.1.8/bin/clang.exe` in the current checkout. A linked Git worktree also checks its main checkout’s cache before searching the system path. Paths containing spaces are supported. A toolchain mismatch should fail before executable publication.

The workspace's portable Windows compiler was extracted from the official LLVM release without running its installer or changing the machine PATH:

- Release: [LLVM 20.1.8](https://github.com/llvm/llvm-project/releases/tag/llvmorg-20.1.8).
- Asset: `LLVM-20.1.8-win64.exe`.
- SHA256: `3197846a2b19063687dd56e93e34cd941e3548d907f23a6131571321bdf9fe7b`.

Downloaded tools, emitted IR, objects, executables, and benchmark output belong in ignored cache/output directories and must not be committed.

## Build a native application

```sh
node tools/silicts.mjs build examples/aot/src/main.ts --target desktop -o out/aot.uvm
node tools/silicts.mjs aot out/aot.uvm -o out/aot.exe --opt 2 --emit-ir out/aot.ll
```

Use `out/aot` instead of `out/aot.exe` on Linux. `npm run build:aot` builds the same example package. AOT currently targets the build machine's Rust host ABI. The package's hardware profile describes simulated resources; compiling a package containing an ESP32-S3 reference profile on Windows does not create ESP32-S3 firmware.

`--opt` selects LLVM optimization level `0`, `1`, `2`, `3`, `s`, or `z`. `--emit-ir` retains an inspectable copy of the LLVM IR. These options do not remove application limits or change number/exception semantics. `--target host` selects the desktop native host. Use the separate `firmware` command for ESP32-S3 firmware, as described in the [firmware guide](../platforms/esp-idf/README.md).

The resulting executable implements the binary snapshot and command protocol ([host protocol v1](spec/host-protocol-v1.md)). It executes startup and accepts commands such as `snapshot`, `reset`, and `dispose` through standard input, allowing the same command sequences to test interpreted and native execution. It does not open the GTK simulator or create serial monitor devices by itself.

For example, in PowerShell:

```powershell
.\out\aot.exe --inspect
"quit" | .\out\aot.exe --budget 100000
```

The executable embeds its verified package, including metadata, constants, and bytecode used for validation; execution uses the generated native functions. It does not need the original `.uvm` file at launch. Embedded image pixels remain indexed rather than eagerly copied into runtime RAM. External compiled assets are validated and copied one at a time beside the executable in `assets/`; keep that directory with the executable when moving it. Image reads retain the existing per-asset bounds.

The adjacent `NAME.exe.aot.json` (or `NAME.aot.json` for a native output without `.exe`) records the LLVM/Rust versions, target, optimization, package SHA256, object/executable sizes, external asset paths, and lowering/codegen/link timings. The manifest is build information; runtime validation uses the embedded package and generated function identity.

### Run the firmware dispatch path on the host

For a differential test, add `--fixed-shape` to `aot`. It selects the same fast-only LLVM code generator used by fixed firmware. The resulting host executable retains the checked desktop package loader and the standard headless protocol.

```sh
node tools/silicts.mjs aot out/aot.uvm --fixed-shape -o out/fast.exe --emit-ir out/fast.ll
```

The manifest records `nativeDispatch` as `fast-only` for this build and `dual` for an ordinary host build. Fixed-shape execution retains checkpoints and any required specialization fallback, and rejects an explicit instruction budget. Use an ordinary host build for `--budget` tests. Host timings and memory layout depend on the host CPU and cannot establish MCU performance.

When using `uvm-aot` directly, combine `--fixed-shape` with `--emit-llvm` and optionally `--emit-host`. The flag cannot be combined with `--fixed-firmware`, `--emit-fixed-image` or `--emit-registration`.

Unlimited-budget native code (fixed-shape hosts, fixed firmware and the fast body of dual desktop builds) can run proven counted loop nests on exact integer locals; see [integer loop versions](spec/aot-abi-v9.md#integer-loop-versions). Fixed-shape builds record the loop coverage summary as `integerLoops` in their manifest. Add `--loop-report out/fast.loops.json` to a `--fixed-shape` build to keep the per-function report, which lists every versioned nest and the first reason for each rejected nest. `--integer-loops off`, or `UVM_AOT_INTEGER_LOOPS=0` when the option is omitted, keeps the binary64 loops of the same package for an A/B comparison, in fixed-shape and dual builds alike. The firmware command accepts the same option and writes `application.loops.json`.

The rejection reason `boxed-fill-cost` identifies a simple counted Map or Set fill whose guarded integer copy would still have to convert values for insertion on every trip. The compiler keeps a single body in this case. A statically proven trip range or a loop that also accumulates a result can still use integer operations.

## Firmware board and console selection

Use `firmware` to link the LLVM output with ESP-IDF for a physical board. The firmware board is inferred from the `.uvm` package's compiled target; passing `--target` explicitly checks that it matches, and does not retarget an existing package. The reference profile selects 8 MiB flash; `hosyond-esp32s3-2.8cap` selects 16 MiB flash. Both profiles declare 8 MiB octal PSRAM.

```sh
node tools/silicts.mjs firmware out/app.uvm -o out/app-device --console uart
```

Firmware application code defaults to LLVM `-O2`. Select `--opt 0|1|2|3|s|z` to change the application object's optimization level; this does not change the Rust runtime or ESP-IDF/C++ component settings. The firmware manifest records the selected level. Record all three toolchain settings when comparing firmware performance with a C++ reference.

`--console` accepts `uart`, `usb`, or `none` and defaults to `uart`. UART console uses UART0 at 115200 baud, 8N1, with TX GPIO43 and RX GPIO44. The firmware validator reserves both pins and UART0 against application resources and native-library claims. Native USB Serial/JTAG console is selected with `--console usb`; this flag is required to retain the project's earlier USB-console behavior. `--console none` disables application console output and interactive commands. Both USB and none modes leave UART0 available for application use; no secondary USB console is enabled.

This selection applies equally to LLVM AOT and `--mode vm` builds. The generated Kconfig and firmware manifest record it. Change the option, rebuild, and upload the resulting build directory to switch transports. Uploading still uses the separately selected `--port`; choosing an upload COM port does not configure where the running application logs or accepts commands. ESP boot-ROM output is separate from the application console.

See the [firmware setup guide](firmware-guide.md) for the cached toolchain and the [ESP32-S3 platform guide](../platforms/esp-idf/README.md) for physical connections and console commands.

## What is shared with the interpreter

UVM1-10 packages retain their existing encodings. UVM11 adds managed binary-memory operations; see the [buffer guide](buffer-guide.md) for the supported source API and limits. The generated functions use native control flow and direct helper calls. They share managed values, reference-counted identities, scalar state, reactive dependency tracking, GPIO operations, UART buffer operations, logging, and limits with the interpreter.

Application `throw`, `catch`, and `finally` keep their defined ordering across helper calls. Uncaught throws follow the panic/reset path. Fatal instruction, type, allocation, and call-depth traps remain uncatchable and skip application `finally`; host/runtime resource cleanup still runs. Generated code uses explicit status results across the native interface instead of Rust/C++ stack unwinding.

The C-compatible [AOT ABI version 8](spec/aot-abi-v8.md) passes an opaque context to generated functions and returns `OK = 0`, `THROWN = 1`, `TRAP = 2`, or `SUSPENDED = 3`. Async functions resume through native instruction blocks. The runtime retains their registers between segments. Generated code and the package must match the function count and executable fingerprint before mounting. The fingerprint detects accidental mismatches without authenticating the program. Rebuild older native objects and firmware for ABI v8.

Verified ordinary property helpers can use guarded access to compact own-data slots without allocating helper frames; see [object layouts](object-layout-guide.md). Guarded scalar field and checked packed-array read results can remain in native locals for following arithmetic. If a result guard fails after a getter or read, execution continues at the next native instruction without replaying the effect. Proven small scalar helpers can use typed LLVM kernels and raw callback adapters; unsupported inputs fall back to managed calls before effects. Ordinary Array.map uses that callback optimization while preserving holes, captured length, callback order, mutation and exceptions. Programs using exact primitive numeric values select UVM24; existing portable packages remain supported.

Verified scalar regions use native LLVM arithmetic, comparisons and local storage. Runtime type guards permit the optimized path for numeric/Boolean inputs; mismatches select the general path before application effects. Managed objects, closures, resources and dynamic operations still cross checked runtime boundaries. Ordinary `number` keeps binary64 semantics, including signed zero, NaN and infinities: integer storage requires proof of equivalent results, and fractional values are not silently narrowed to `f32`.

The compiler tracks which scalar registers may have changed since the previous managed operation. At the next boundary it emits stores only for those registers, preserving writes from every incoming branch and loop path. Runtime dirty flags still guard each store, so a path that did not initialize or change a local does not read it. Calls, returns, exceptions and awaits see the current managed values; resumed async frames restore checked scalar locals with clean dirty flags.

Optional specialization has code-size limits. A function with more than 4,096 scalar bridge slots uses unspecialized lowering. The count includes possible register stores at each boundary and scalar restore slots for resumable functions. If specialized LLVM text exceeds the 128 MiB module limit, the compiler retries the module without specialization. Ordinary host builds then keep the strict native implementation. Fixed firmware and fixed-shape hosts keep fast-only bodies with bounded checkpoints. If the retry also exceeds the limit, compilation fails explicitly.

Normal unlimited execution checks cancellation, explicit watchdog expiry and fatal worker failures at bounded checkpoints, with at most 256 completed pure instructions between checks. Effectful operations retain checks at their boundaries. Ordinary desktop AOT builds support explicit instruction budgets through the strict per-instruction implementation, preserving exact failure positions and earlier effects. Checkpoints neither yield nor feed a watchdog. The simulator retains its interpreter execution path.

Built-in GPIO imports and UART instructions share the same execution services as linked native libraries. `add arduino TFT_eSPI` installs the pinned Arduino library and its binding recipe; `bind` discovers supported functions from a C/C++ header using Clang. The AOT build verifies package imports against generated signature metadata, compiles the selected wrappers and library sources, and links their Rust registry into the executable. Target-only libraries fail explicitly on a host without an implementation. See the [native library guide](native-libraries-guide.md) for supported signatures, ownership, and examples.

## Host test builds

Use a release emitter and the matching runtime when comparing native output. Set `UVM_REQUIRE_LLVM=1` for comparisons so missing LLVM tools fail the test. Keep heavy native suites serial. Use `UVM_TEST_AOT_NO_BUILD=1` only after building both host binaries from the current tree.

To test the record pages of a firmware profile, build the host binaries with its runtime features, for example `--features uvm-runtime/reuse-scalar-block,uvm-runtime/reuse-list-block`, in their own `CARGO_TARGET_DIR`. Pass the JSON messages of that build to `cargoNativeLinkArgs`. Without them the next AOT build can refresh its link metadata with an ordinary Cargo build, which replaces the runtime by one without pages. Compare the hash of `release/libuvm_runtime.rlib` with the recorded build before and after the suites.

For a change to code generation, compare the [escaping-record fixture](../tests/fixtures/escaping-record/main.ts) with the generated IR. The census uses the host target triple and native layout. Inspect the changed helper sites before accepting a new baseline with `node tools/escaping-record-baseline.mjs --update`. Then run the fixture's instruction-budget comparisons. A count of static call sites cannot establish a speedup.

For target timings see [board sessions](profiling-guide.md#board-sessions).

## Check the toolchain

```sh
node tools/aot-probe.mjs
node tools/aot-probe.mjs --clang "C:/path/to/LLVM/bin/clang.exe"
```

The host probe generates a small LLVM function, compiles it to a native object, links it to a Rust caller, and checks that execution returns the expected result. The command saves source, object, executable, and `report.json` in a fresh directory under `.cache/aot-probes/`; `--output DIRECTORY` selects a different parent directory. It never replaces existing probe files.

`npm run probe:aot` invokes the host probe. `npm run test:aot` runs the focused AOT comparisons; the full `npm test` and `cargo test --workspace` remain required for changes spanning compiler/runtime contracts.

For an installed Espressif toolchain, explicitly select its compiler and GNU linker:

```sh
node tools/aot-probe.mjs --esp-clang "C:/Espressif/esp-clang/bin/clang.exe" --esp-linker "C:/Espressif/xtensa-esp-elf/bin/xtensa-esp32s3-elf-ld.exe"
```

The optional check requests `xtensa-esp-elf` with CPU `esp32s3`, emits an object, and attempts relocatable linking. Without those tools the report says `not-configured`. A successful probe establishes only the tested compiler/object/linker combination. It does not prove Rust runtime, ESP-IDF, C++ library, physical peripheral, or firmware-image compatibility. See [Espressif's toolchain documentation](https://docs.espressif.com/projects/rust/book/getting-started/toolchain.html) for the separate Xtensa Rust/LLVM requirements.

The initial Windows probe passed with Espressif Clang `20.1.1` (`esp-20.1.1_20250829`) and GNU ld `2.43.1` from the `esp-14.2.0_20241119` toolchain. Both the generated and linked files are little-endian ELF32 Xtensa relocatable objects. The portable archives were verified against official release metadata:

| Archive | SHA256 |
| --- | --- |
| `clang-esp-20.1.1_20250829-x86_64-w64-mingw32.tar.xz` | `f40d7fa0efa399d129b675585355a7ef42a3492188d743e8e089b6038fcc0da1` |
| `xtensa-esp-elf-14.2.0_20241119-x86_64-w64-mingw32.zip` | `62ae704777d73c30689efff6e81178632a1ca44d1a2d60f4621eb997e040e028` |

Compiler metadata is available in the [Espressif LLVM release](https://github.com/espressif/llvm-project/releases/tag/esp-20.1.1_20250829); the GNU archive hash is recorded in [ESP-IDF v5.5's tool manifest](https://github.com/espressif/esp-idf/blob/v5.5/tools/tools.json). Downloading these tools does not install ESP-IDF or complete the embedded runtime port.

## Measure performance

See [ESP32-S3 native measurements](native-performance.md) for physical loop
timings and matched C++ comparisons. The commands below measure the host runtime.

```sh
node tools/benchmark-aot.mjs
node tools/benchmark-aot.mjs --iterations 1000 --samples 7 --warmup 100 --opt 2
```

`npm run bench:aot` runs the benchmark with its defaults. The benchmark compares an optimized interpreter and native application using the same package, workload, and limits. It covers arithmetic loops, ordinary helper calls, and GPIO helpers. Each run checks equivalent snapshots and instruction counts before accepting measurements, alternates interpreter/native sample order, and reports the median plus the observed range. Results and generated artifacts go to `out/aot-benchmark/`; `--output DIRECTORY` selects another location.

Timing covers repeated in-process application reset/startup, including managed frames, runtime checks, and simulated resources. It excludes compilation, process startup, package loading, warmup, snapshot serialization, and stdout. `results.json` includes toolchain/host details, raw sample times, iteration counts, package/executable sizes, build timings, and logs. Helper-call overhead, bounds checks, value management, and logging can dominate small workloads; LLVM AOT does not promise a speedup for every program.

For an existing package, both native and interpreted command-line hosts accept `--benchmark N --warmup N --command "reset"` or `--command "click WIDGET_ID"`. These commands time execution without serializing a snapshot per iteration. The final benchmark response includes the final observable snapshot. Use identical packages, command sequences, and budgets for comparisons; a changed workload is not an AOT speed comparison.

Desktop results are not ESP32-S3 timing, RAM, flash, or display measurements. The GTK4 simulator uses LVGL to render the application framebuffer; GTK retains the inspector and window controls. The firmware build uses the same LVGL scene renderer with partial RGB565 display transfers. Other graphics libraries are optional native bindings and must not claim the same display or pins at the same time.

### Initial Windows baseline

The first measured backend uses shared runtime helpers for managed values and exact instruction checks. On this workspace's Intel Core i9-12900HK, Windows x64, LLVM 20.1.8 at `-O2`, and Rust 1.97.1, the median times were:

| Workload | Interpreter, microseconds/run | LLVM AOT, microseconds/run | Native executable bytes |
| --- | ---: | ---: | ---: |
| Arithmetic, 1,000 loop iterations | 237.3 | 239.5 | 398,848 |
| Helper calls, 500 loop iterations | 192.9 | 215.3 | 399,872 |
| GPIO helpers, 500 loop iterations | 214.7 | 239.4 | 400,896 |

Each result uses seven alternating interpreter/native samples, 1,000 command iterations per sample, and 100 warmup iterations. Package loading, process launch, compilation, snapshot serialization and output are excluded. Managed frame allocation, reset, limits and application operations are included. The release interpreter executable was 357,376 bytes; native sizes include the Rust host/runtime and embedded validation package. These are desktop executable sizes, not firmware estimates.

This historical baseline predates ABI v3 scalar specialization and bounded checkpoints. It shows approximate parity for arithmetic and about 12% longer execution for the helper workloads in that original implementation; it does not describe current firmware performance. The local `out/aot-benchmark/results.json` report records raw samples, instruction counts, sizes, toolchains and build timings; rerunning `npm run bench:aot` replaces it with a fresh measurement.

The architectural decision is recorded in [0011: LLVM AOT](decisions/0011-llvm-aot.md).
