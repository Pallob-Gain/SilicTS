<!-- SilicTS planning document. Project license not selected. -->

# Design documents and evidence

This folder preserves the design documents and measurements behind the [SilicTS roadmap](../roadmap.md). The files were copied from temporary working directories on 2026-12-11.

How the copies were made:
- Scratch paths were rewritten to point at the copies in this folder. A reference to something that was not copied says "evidence not preserved".
- Documents keep their original text. Each starts with a one-line provenance note.
- The JSON reports were rendered as Markdown without changing their text.
- Scratch scripts are copied as text. Inside them the scratchpad folder is written `<scratch>`; replace it with a working folder of your own before running one.
- No binaries were copied: no packages, ELF files, `.bin` captures or firmware folders.

None of the scripts in this folder is part of SilicTS. They are kept so a measurement can be repeated. Never flash a board with them unless the user has said the board is connected and allowed it (see [README.md](../README.md#rules-for-whoever-continues)).

## Reading order

The current language decision is separate from the numbered list: **[native-numeric-types.md](native-numeric-types.md)** holds the user's binding guideline for decision D8 (removing `number`, C++-style conversions with compile-time warnings) and the lead's reading of its open points. The [numeric folder](numeric/README.md) has the full specification and the N1 steps, and [wave2-plan.md](wave2-plan.md) the plan for the next wave.

1. **[typed-lowering-design.md](typed-lowering-design.md): the approved final design.**
   - Covers UVM38 (`UVMc`) typed IR, AOT ABI v9 and the typed heap.
   - Lists stages S0.1-S0.6, P, S1a-S1c, S2a-S2d, S3a/S3b, S4 and S5 with files, tests, measures and rollback (§12), and its risks (§13).
   - Its §14 lists open decisions. The user has settled some of them since (see [README.md](../README.md#settled-decisions)).
   - **Read it with the roadmap's corrections.** [roadmap.md](../roadmap.md) item 5 lists the superseded design items (S0.3's interrupt word and "ABI v9 base", `--fixed-shape`, the flash-before-RAM order), and roadmap 6.3 resolves the S1b/S2a opcode overlap (65-73 against 71-80).
   - **Links in §11 are proposed AGENTS.md text.** They resolve relative to the repository root, not to this folder. Files such as `docs/spec/package-v38.md`, `docs/spec/aot-abi-v9.md` and `docs/sound-types.md` do not exist yet; the stages that create them are listed in §11.
   - **Its numbers are not the benchmark baselines.** The "today" figures in §1, §2 and §7.13 (a 37 µs field read, an 8 µs empty-loop step, ≥40 µs method calls) come from 2026-12-10 voice-assistant board timings with an earlier runtime, and from estimates. The benchmark measured an empty-loop step of 0.686 µs and class-field-read 155.3 µs (roadmap, [The phase-1 baseline](../roadmap.md#the-phase-1-baseline-board-measured)). Counts also differ: §2.2 gives 23,167 VA bytecode instructions where stage P measured 23,903 (changes.md §7.4), and §4.1 gives 7 kind-to-number widenings in `examples/music` where [sound-type-probes/widen.txt](sound-type-probes/widen.txt) lists 29 sites. Prefer the measured figures in the roadmap and changes.md.
2. **[sound-types-study.md](sound-types-study.md): why the typing rules are what they are.**
   - Gives the 12 rules and counterexamples C1-C9 (each one a real hole in TypeScript's checker, shown with a probe).
   - Says what stays at run time.
3. **[hotspot-plan.md](hotspot-plan.md) together with [hotspot-critique.md](hotspot-critique.md): the dynamic-path fixes #1-#13 (S0.7-S0.16).**
   - The critique's corrections override the plan wherever they disagree.
4. **[board-profile.md](board-profile.md): where the board's time goes.**
   - Built on a sampling profiler with Xtensa perfmon counters.
   - Gives the cost model (cycles ≈ instructions ÷ 0.62 + I-fetch stalls).
5. **The investigator reports behind the hot-spot plan:**
   - [classes.md](classes.md): class lowering, fields, methods and allocation;
   - [iteration.md](iteration.md): `for-of`, calls and closures;
   - [strings.md](strings.md): strings, Map, JSON and Buffer.

## What the roadmap uses from each document

| Document | Roadmap items |
|---|---|
| [typed-lowering-design.md](typed-lowering-design.md) | phase 2 (= S0.1-S0.3), phase 3b (S0.4, S0.5), P, S1a-S5, cycle collection (§5.9), strings (§5.2, §7.5), arrays (§5.4, §7.4) |
| [sound-types-study.md](sound-types-study.md) | S1a (rules 1-12, C1-C9 fixtures), S1b (what stays at run time) |
| [hotspot-plan.md](hotspot-plan.md) + [hotspot-critique.md](hotspot-critique.md) | phase 3a (#1a, #1c, #3, #4, #6, #9, #12a/b, M4; #1c is done there); phase 3b, narrowed by the 08:55 typed-native direction to S0.4 (#5) and S0.5 (#8) (roadmap item 5); #1b, #7, #11, #12c/d and #13 are interim, obsolete, dropped or moved items (roadmap item 5 and open question 10). There is no phase 3c. Board protocol (§6) |
| [board-profile.md](board-profile.md) | cost model, phase 3a configuration choices, measurement protocol |
| [evidence/](evidence/) | P (pruning), S1a (holes and rules), S1c (guards), S2b (JSON), flash/RAM projections |
| [board-config-evidence/](board-config-evidence/) | adoption of the f4 configuration as a builder setting |
| [phase1-baseline-evidence/](phase1-baseline-evidence/) | the phase-1 board baseline and the reference behaviour for later board checks |

## Subfolders

### evidence/

These are the investigator reports of the two night studies, rendered from JSON:

| File | Study | What it holds |
|---|---|---|
| [evidence/report-rules.md](evidence/report-rules.md) | strict typing | the rule set, the guards each rule removes, flash per rule |
| [evidence/report-holes.md](evidence/report-holes.md) | strict typing | the soundness holes and the list of about 25 sites to migrate |
| [evidence/report-guards.md](evidence/report-guards.md) | strict typing | the runtime guards, the helper-site census, the 1.03 MB upper bound |
| [evidence/report-json.md](evidence/report-json.md) | strict typing | typed JSON decoding (stage S2b) |
| [evidence/result-pruning.md](evidence/result-pruning.md) | firmware size | whole-program pruning (stage P) |
| [evidence/result-flash.md](evidence/result-flash.md) | firmware size | flash attribution of the voice-assistant image |
| [evidence/result-ram.md](evidence/result-ram.md) | firmware size | internal RAM, constant strings |
| [evidence/result-bytecode.md](evidence/result-bytecode.md) | firmware size | the embedded bytecode and boot checks (phase 1) |

Each size report ends with an independent verifier's confirmations, corrections and additions; those override the findings above them.

A `<scratch>/...` path inside these reports names a scratch file that was not copied.

### sound-type-probes/

These are the probe programs of the strict-typing study, with their results. [sound-type-probes/README.md](sound-type-probes/README.md) explains how they were run and how to run them again.

### board-evidence/

These come from the board hot-spot investigation (ES3C28P, phase-1 code, 2026-12-11 night).

**Instrumentation:**
- `hotspot.c`: the 250 Hz GPTimer sampling profiler with perfmon counters;
- `worktree-instrumentation.diff` and `patch.mjs`: how it was wired into a scratch worktree;
- `capture.py`.

**Analysis scripts:** `analyze.py`, `buckets.py`, `perop.py`, `crit.py`, `top.py`, `show.py`.

**Outputs:**
- per-operation counters: `perop-default.md`, `perop-cache.md`, `perop-o2.md`, `perop-o2-cache.md`;
- time buckets: `buckets-default.txt`, `buckets-cache.txt`, `buckets-o2-cache.txt`;
- `top-compact.txt`;
- two console logs.

**`tools/`** (`ops.py`, `fast.py`) are the static helper-count tools used in [strings.md](strings.md).

**`classes-tools/`** are the scripts and text outputs of [classes.md](classes.md).

**`iter-bytecode-cases.txt`** is the bytecode of the iteration cases, from [iteration.md](iteration.md).

Not preserved:
- the `hs*-analysis.json` files;
- the raw profile console logs;
- `.nm` symbol dumps;
- the five firmware folders (`prof/fw*`, about 100 MB each, 505 MB in all).

### board-config-evidence/

These are the phase-3a configuration experiments that chose **f4**. They are the source of the f4 table in [roadmap.md](../roadmap.md#the-f4-configuration-board-measured).

**Results:**
- [final-table.md](board-config-evidence/final-table.md): all 19 variants × 19 cases, plus app image size, static internal RAM and heap at boot. Medians of rounds 2-21, so 20 values per case.
- `final-medians.tsv`: the same medians, as TSV.

**`cfg/`** holds the sdkconfig fragments and the CMake fragment each variant used:

| Fragment | Settings |
|---|---|
| `i32.sdkconfig` | `CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y` |
| `i32d64.sdkconfig` | 32 KB I-cache, `CONFIG_ESP32S3_DATA_CACHE_64KB=y` |
| `i32d16.sdkconfig` | 32 KB I-cache, `CONFIG_ESP32S3_DATA_CACHE_16KB=y` |
| `xip.sdkconfig` | `CONFIG_SPIRAM_XIP_FROM_PSRAM`, `FETCH_INSTRUCTIONS`, `RODATA` |
| `perf.sdkconfig` | `CONFIG_COMPILER_OPTIMIZATION_PERF` with silent assertions |
| `heap-o2.cmake` | the ESP-IDF `heap` component at `-O2` |
| `i32perf.sdkconfig`, `i32xip.sdkconfig`, `i32xipperf.sdkconfig`, `xipperf.sdkconfig` | combinations of the above |

**`scripts/`:**
- `build.sh` builds one variant in the SilicTS-p3 worktree, never flashing;
- `flash-run.sh` flashes and captures under the COM46 lock;
- `capture.py`, `parse.mjs` and `final.mjs` produce the medians and tables;
- `queue1.sh`-`queue3.sh` hold the exact variant list;
- `lock.sh`, `clean-env.mjs` and `summary.mjs` are helpers;
- `firmware-hooks.diff` holds the three environment hooks the experiments added to `tools/firmware.mjs` in the SilicTS-p3 worktree.

**Variant names.** I32 = 32 KB I-cache. D64/D16 = 64/16 KB D-cache. XIP = execute from PSRAM. PERF = whole-IDF `-O2` with silent assertions. heapO2 = the `heap` component at `-O2`. O2 = Rust opt-level 2. Rust O2 comes in two forms:
- per-package (`uvm-runtime` and `uvm-esp32s3`): through `UVM_FIRMWARE_CARGO_CONFIG='profile.release.package.uvm-runtime.opt-level=2;profile.release.package.uvm-esp32s3.opt-level=2'`;
- "all", the whole tree including `std`: through `CARGO_PROFILE_RELEASE_OPT_LEVEL=2`, with its own target directory.

**f4** is `f4-i32heapo2o2all`: 32 KB I-cache, heap at `-O2`, and Rust O2 for the whole tree. **f5** is f4 plus XIP.

Not preserved:
- `runs/*-bench.json`;
- the console and upload logs;
- the firmware folders in `E:/Software projects/Other projects/SilicTS-p3/out/fw/`. Those may still exist while the worktree does.

The verbatim stage report is [status/reports/phase3a-hot-paths/01-impl-config-experiments.md](../status/reports/phase3a-hot-paths/01-impl-config-experiments.md).

### phase1-baseline-evidence/

This is the phase-1 board check (2026-12-11, 03:40, all PASS). It is the reference that later board checks compare against.

**Benchmark:**
- `bench-board.txt`: the raw `BENCH` lines, 25 rounds;
- `bench-board-median.tsv`: the medians over all 25 rounds, including round 1;
- `bench-desktop.txt`: the desktop interpreter run, for scale only. It is not a hardware result.

**Builds:** `p1_builds.ps1` has the exact build commands of the phase-1 example set; `builds.txt` lists the outputs.

**Behaviour references:**
- decoded snapshots: `hub-snap1/2-decoded.txt` and `music-test-snap1/2/3-decoded.txt`;
- `timers-boot.txt`;
- `wifi-http-results.txt` (status codes and sizes of the wifi-server GETs).

**Scripts:**
- `decode-bench.mjs`, `decode.mjs`, `compare-snap.mjs`, `verify-*.mjs`, `visible.mjs`, `widgets-check.mjs`, `recheck/`;
- `flash.ps1`, `lock.ps1`, `console-bin.ps1`, `wifi-run.ps1`;
- `scripts/testmode-run.ps1`, `scripts/capture.ps1`, `scripts/bench-run.ps1`, `scripts/console.ps1`.

Not preserved:
- the `.bin` captures, two of which contain the Wi-Fi network name;
- the Music and wifi-server boot logs, which contain network identifiers;
- the build, upload and verify logs;
- the decoded widgets-test snapshot.

The board report and its independent verification are in [status/reports/board-check-phase1/](../status/reports/board-check-phase1/).

## Scratch-path map

In the original workflow scripts, `${S}` refers to the temporary working directory. The other variables refer to subdirectories. The table maps those references to the preserved copies.

| Scratch reference | Script(s) | Copy, or what to do |
|---|---|---|
| `${S}/typed-lowering/typed-lowering-design.md` (`${OUT}` in the typed-lowering script) | phase 3a, P + S1a | [typed-lowering-design.md](typed-lowering-design.md) |
| `${S}/sound-types/critique.md` | phase 2, P + S1a | [sound-types-study.md](sound-types-study.md); also [status/reports/wf_ff19dc8f-5db/05-critique-synthesis.md](../status/reports/wf_ff19dc8f-5db/05-critique-synthesis.md) |
| `${S}/sound-types/report-*.json` (for example `report-guards.json`) | phase 2 | [evidence/report-*.md](evidence/) |
| `${S}/size-questions/result-*.json` (for example `result-pruning.json`) | P + S1a | [evidence/result-*.md](evidence/) |
| `${S}/sound-types/adv/` | P + S1a | [sound-type-probes/](sound-type-probes/) |
| `${S}/board-p1/` (`bench-board.txt`, `bench-desktop.txt`, `p1_builds.ps1`) | phase 2, phase 3a | [phase1-baseline-evidence/](phase1-baseline-evidence/) |
| `${H}` = `${S}/hotspots` (`hotspot-plan.md`, `hotspot-critique.md`, `board-profile.md`, `classes.md`, `iteration.md`, `strings.md`) | phase 3a | the files of the same names in this folder |
| `${H}/board/` | phase 3a | partly in [board-evidence/](board-evidence/) |
| `${OUT}` = `${S}/phase3a` in the phase-3a script (configuration runs) | phase 3a | [board-config-evidence/](board-config-evidence/) |
| `${S}/sound-types/per_function.csv` | phase 2 | not kept; regenerate it if needed |
| `${OUT}/violations.txt`, with `${OUT}` = `${S}/s1a` in the P + S1a script | P + S1a | not kept; regenerate it |

**Where to write instead.** When you run one of these prompts by hand, write any output it sends to `${P2}`, `${OUT}` or another scratch folder under `out/overnight/<stage>/` in the main checkout (for example `out/overnight/phase2/`, `out/overnight/phase3a/`, `out/overnight/s1a/`). `out/` is ignored by git, so nothing there is committed; copy any text evidence a successor needs into `docs/plans/`.

## Also kept elsewhere

- **The three competing typed-lowering proposals** (records, structs, hybrid) and the two judges' reports are in [status/reports/typed-lowering-design/](../status/reports/typed-lowering-design/). [roadmap.md](../roadmap.md#why-this-design-was-chosen) summarizes them.
- **Every other finished stage report** is under [status/reports/](../status/reports/). These include the firmware unused-code audit, the size questions and the phase-2 implementation and reviews.
- **The workflow scripts** under [status/workflows/](../status/workflows/) give the full task text of every stage.
