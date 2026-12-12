<!-- SilicTS planning document. Project license not selected. -->

# Native-performance checkpoint

## Working agreement

Continue through the final roadmap stage and its verification unless the user asks to pause or a genuine blocker requires their input. Progress reports, passing checkpoints and local commits are intermediate steps. Keep updates brief and reserve the full `npm test` run for the final stage. Prefer compile-time proofs and prioritize MCU performance, then RAM, then flash.

## Current work on dev

Resume on `dev` with the local changes through `a53594699`. See the [S2a through S5 status and acceptance checks](roadmap.md#remaining-work-from-s2a-to-s5) and the [linked class and inheritance audit](../firmware-size-audit.md#checking-reachability-in-the-linked-image). The next candidate is [multi-branch reference ownership](roadmap.md#suggested-next-implementation). Sections below this handoff record earlier work. Do not replay old patches or merge the former worktrees again.

Rebuild the compiler, runtime, sidecars and firmware together. Compare [the three benchmark entries](../../examples/benchmark/README.md) against their own baselines. See [the ES3C28P results](es3c28p-typed-checks.md#compiler-reachability-and-numeric-loops) and [verification log](changes.md#native-performance-follow-up). The tracked documents and tests are sufficient to resume from a fresh clone. Raw captures, local workflow output and private configuration stay outside the handoff.

- S2a–S2b cover persistent receivers, direct class and accessor calls, shared override selectors, eligible mixed layouts, scalar replacement, native stores and transfers into retained arrays. JSON uses compile-time schemas, checked transaction bounds, flat result storage reuse, reordered keys, short decimals and aligned string scans.
- S2c–S2d cover numeric windows and nested loop proofs, guarded stack forwarding, ordered Map and Set cursors, dense numeric lookups, private steps, pure callback projections, whole-program reachability and selective platform linkage. Preserve subview bounds, object identity and mutation order.
- S3a–S3b cover conditional reference selection and transfer, shared unwind paths, synchronous callback arena reuse, borrowed mutable cells and direct ABI2 shims. Escaping closures and arbitrary asynchronous callbacks still require independent lifetimes.
- S4 specializes private iterator factories and cleanup while keeping observable getters and real Promise turns. Verified scalar awaits can discard dead results and retain native locals. Guarded timer callbacks can resume on the owner. Measure first response, short loops and steady throughput separately from the scheduler delay after CPU-bound work.
- S5 includes static call tables, flash pools for small BigInts, bounded reuse, compact exact values, grouped scalar records, loop-invariant string dispatch and optional host panic symbols. Retain the distinction between static linker RAM and runtime peaks. [Muted Music](es3c28p-typed-checks.md#music-playback-memory) documents the earlier playback check.
- Track cycle detection and candidate-only collection separately. Use public configuration templates for unattended compilation. Live Voice Assistant and Echo Bot tests need the user present. Never put credentials in logs.

## S1c on the main checkout

Local checkpoints on `dev` are `afa23a52e` (S1a) and `e003d688b` (S1b register representations and speed profile). The S1c checkpoint includes the subsequent panic, sequence, class, typed-boundary and checkpoint changes. Continue in SilicTS, with SilicTS-s1 and SilicTS-p3 retained for reference.

- The CLI and benchmarks build [UVM38](../spec/package-v38.md) by default. Rebuild earlier packages from source. For low-level compiler tests select `{ packageVersion: 38 }` explicitly. A second implementation in Rust verifies all register claims before host execution or AOT generation. Desktop interpretation checks writes by default. `--unchecked-types` disables only the repeat checks. Fixed firmware strips the type section. A `Dyn` slot holds a legacy representation that lacks a stronger proof. It grants no permission for source `any`, `unknown` or unchecked casts.
- The compiler can pass an existing contiguous argument window to a call and omit a provably dead implicit return. Preserve the canonical accessor helper layout and reachable fallback returns. See [the board results](es3c28p-typed-checks.md) for the initial regression, correction, test scope and RAM costs.
- The compiler, simulator and builder have separate switches. The desktop `--fixed-shape` AOT option selects firmware-style dispatch for tests. The ESP32-S3 `--performance-profile speed` option selects the f4 settings. Keep the baseline profile available and defer automatic selection until the RAM threshold and voice-assistant policy are agreed.
- Local evidence lives under `out/home-s1/`. The ES3C28P on COM46 was left running the typed production benchmark. The user confirmed both buttons and brightness on the physical panel. The offline Music and HTTP tests do not cover Wi-Fi association, playback while connected, remote clients or WebSocket traffic. The subsequent integrated test run is recorded above.

- The second increment covers `PANIC`, `UNWRAP`, direct sequence access, optional `.at()`, checked typed-view indices and required dictionary reads. Six fatal sites matched across the interpreter, fixed-shape and budgeted native executables and ES3C28P test firmware. The [board report](es3c28p-typed-checks.md) records the production benchmark after restoring native arithmetic and specializing two plain-class cases.

### S1c handoff before the current work

The [ABI v9 emitter](../spec/aot-abi-v9.md) produces a single fixed body for
each registered function in a verified UVM38 package. This was checked across
42 examples and 1,464 functions using public configuration overlays.
Desktop AOT has separate unlimited and budgeted bodies. The legacy switch
is `--legacy-lowering`. Rebuild experimental packages and linked code together.

The [ES3C28P results](es3c28p-typed-checks.md#s1c-typed-native-firmware)
record the speed-profile timing, stack check and Voice Assistant build
comparison. Direct calls changed from 0.260 to 0.275 µs after loop subtraction,
a 15 ns difference the user treats as equivalent. The other cases remained
within the timing limit. Keep the 3% threshold for subsequent work.

1. The first follow-up was [S2a](roadmap.md#65-s2a-typed-heap-structs-classes-interfaces-methods).
   The next work covers fixed field layouts, heap ownership, and native method
   boundaries. Preserve overrides and evaluation order. A declared method cannot
   be replaced at runtime. Mutable function-valued fields remain valid.
2. Keep explicit assertions at opaque boundaries and preserve instruction
   charges, traps, source locations and getter side effects. The native code
   still uses services for managed values and indexed access outside proven
   native windows. The compiler now supports direct raw buffer loads.
3. The user dropped backward compatibility as an acceptance requirement.
   Test current packages and keep the same-package comparison where useful.
   Run the full npm sequence at the end of the planned batch. Earlier
   handoff notes below are historical.

## Prior S1a integration and scoped validation

S1a is integrated into the main SilicTS working checkout. The user has authorized a local checkpoint commit of the completed work; no push or publication is authorized. Continue S1b work in main. Retain SilicTS-s1 as a backup; do not continue a second implementation there. Main retains the earlier Phase 3a/P changes. Before-merge backups and the initial integration patch are in out/s1a-main-merge/; final corrections are in the main working files.

Both any and unknown are rejected. Main SDK/project checks have zero diagnostics and all 42 examples compile with public configuration overlays. Focused source/interpreter tests passed 322/322, class tests 39/39, and the Rust workspace 806 tests with 3 intentional ignores. The final default-argument correction passed 217 sound-type tests and independent adversarial review. It accepts explicit undefined only where a default replaces it; required arguments and native numeric kinds stay checked.

Core LLVM cases passed across the full run and targeted scalar-guard rerun. The full run exposed an obsolete any-based fixture and a checker rejection of valid default arguments; both were fixed without removing native assertions. SSR parity passed at O0/O2 and reset. SSR snapshot binding v2 preserves exact successful data types and request isolation; unsupported values fail before copying. Existing SSR packages using snapshot v1 must be rebuilt.

The separate basic-board buffer firmware built and passed verification: 726128 application bytes, 11797 package bytes, no external assets, GUI or networking. The previous application was 726144 bytes. No flash operation or MCU timing measurement was performed. Logs and verification are in out/s1a-main-merge/. The full npm suite and GUI/audio hardware checks remain final sequence gates, not claimed passes.

S1a establishes source contracts. Next: S1b typed IR/verifier, then S1c/S2 direct native lowering. Language-operation helpers and necessary bounds/representation guards remain until the corresponding proofs and lowering land. Two conservative generic/default inference limitations are documented in docs/sound-types.md.

COM8 remains the last verified basic ESP32-S3 N16R8 port (formerly COM3). The previous buffer firmware passed startup/reset correctness 28/28 twice. See the current ES3C28P results above for the later COM46 checks.

## Earlier checkpoint history

## Codex checkpoint (2026-12-11)

The user approved completing the handoff and the typed-native plan. Final MCU language operations must not call shared interpreter execution helpers. Longer compile time is acceptable; inlining must remain selective. Nothing is committed. The user has now connected a basic ESP32-S3-N16R8 on COM3 (USB OTG), with no display, speaker or microphone. Only display-free basic checks are authorized on that board; GUI/audio board gates remain deferred.

- Main includes reviewed Phase 2, Phase 3a and Stage P. Phase 2 isolated iterator/generator AOT passed15/15; Phase3a isolated core20/20 plus collection/class fixtures passed; integrated Rust804 passed,3 ignored. Main combined typeflow/application checks passed35/35.
- Benchmark, Widgets and buffer ES3C28P binaries compile and pass firmware verification. Buffer interpreter output matches Node28/28. Its emitted indexed accesses still use a helper: direct loads are a pending S1b/S1c acceptance gate, not an achieved result. Reports/logs are in out/codex-handoff/.
- Stage P core AOT20/20 and focused class/collection/iterator checks63/63 passed. The inherited broad batch was intentionally stopped after40 passing checks; its unrun remainder belongs to final merged validation. New bounded actual-string-key proofs pass their regressions; seven frozen-source no-prune packages match saved baselines byte-for-byte, with no additional savings from the new proof.
- S1a is active work in SilicTS-s1. The compiler and editor now use sdk/lib/silicts.d.ts with noLib; declaration/identity tests15/15 pass, project typecheck passes, and all42 examples compile. SDK declarations and sources are migrating. The soundness validator now runs by default before generation; focused tests and independent adversarial reviews are ongoing. Do not claim guards can be removed before S1b verification.
- Continue S1a correctness fixes, SDK/example migration and compiler integration, then targeted AOT/firmware validation and the final combined suite. Preserve source/config privacy rules and no-commit instruction. COM46 remains unavailable. Root owns COM3 access for display-free buffer/loop checks; use out/com3-native/board.json, not an ES3C28P profile.

The original Claude handoff below remains historical context; this checkpoint supersedes its interrupted-test status.

**Claude has stopped. All its workflows, monitors and the snapshot helper are stopped, and no agent is editing any tree. It is safe for Codex to start.**

The user asked Claude to stop here and hand over. This page lists exactly what is finished and what is pending. Read [README.md](README.md) first for the direction, decisions, rules and hazards. Then read [roadmap.md](roadmap.md) and [changes.md](changes.md).

**What was saved at the stop (19:28 UTC):**
- **[status/live-status.md](status/live-status.md):** each tree's change size and every stage's report or last steps. The helper is stopped; rerun `node out/overnight/snapshot-state.mjs` only if you want the tree sizes and patches refreshed.
- **`out/overnight/live/{main,main-phase2-only,p3,s1}.patch`:** full patches of each tree. They include `docs/plans/`; strip it before applying one elsewhere.
- **`out/overnight/phase-1.patch` and `out/overnight/phase-2.patch`:** phase 2 alone, against HEAD + phase 1 + benchmark, without `docs/plans/`.
- **`out/overnight/logs/p3a-compiler/` and `out/overnight/logs/s1-typeflow/`:** the last test logs of the two stages that were cut off, copied out of the temporary folder.

**State when Claude stopped:**
- Nothing is committed. The last commit, `448b9fda5`, is a working fallback.
- At 12:40 all three trees compiled and ran the examples, and `cargo check` passed in the main checkout and the phase 3a tree.

**How to run a pending stage without Claude:**
- Every stage's full task is the text of its `agent(...)` call in the workflow script under [status/workflows/](status/workflows/).
- The shared rules are in the `COMMON` constant at the top of each script. The `${...}` placeholders are earlier stages' reports, which are in [status/reports/](status/reports/).
- Scratch paths under `C:/Users/pallo/AppData/Local/Temp/claude/...` may be gone; use the copies in [design/](design/) (map in design/README.md).
- **Run AOT-heavy tests in one tree at a time.** Most timeouts below came from three trees running `test:aot` at once.

## A. Phase 2: main checkout (`E:/Software projects/Other projects/SilicTS`), code complete

**Goal:**
- native code stops calling a tick per instruction (batched counter with exact positions);
- fixed firmware becomes fast-only, with no strict copies or dispatch;
- the guard rules and register sharing are fixed (`aot/src/values.rs`);
- the ESP-IDF HTTP server is linked only when used.

**Done** (reports 01–06 in [status/reports/phase2-native-quick-wins/](status/reports/phase2-native-quick-wins/)):
- Three implementation stages, two reviews, and the fix stage (report 06: all four findings fixed, none rejected).
- **Tests:**
  - `cargo test --workspace`: 792 passed, 0 failed, 3 ignored.
  - `test:aot`: 21/21 when run alone.
  - Related node batches: all pass, some only on a rerun alone after load timeouts.
- **Firmware:**
  - Voice-assistant image 3,958,304 → about 3,658,528 B; fast code has no tick calls.
  - `out/p2/*` builds pass `verify-firmware`.
- **Patch:** `out/overnight/phase-2.patch`.

**Pending:**
1. **Board check** (the `board` prompt in the phase 2 script) when COM46 is connected: benchmark against the phase-1 medians, plus timers, widgets-test, smart-hub-test, music and wifi-server. Then run the evidence check (`verdict` prompt).
2. Before committing, rerun `iterator-generators-aot` alone on an idle machine; it passed only across two runs.

`git status` also lists nine files with no content change (`aot/src/ir.rs` and eight `runtime/src/*.rs`). They are byte-identical to `HEAD`: nothing to restore, and they are in no patch.

## B. Phase 3a: worktree `E:/Software projects/Other projects/SilicTS-p3`, compiler step cut off in final testing

The base is HEAD + phase 1 + the benchmark example; the base tree id is in `out/overnight/p3-base-tree.txt`. The script is `status/workflows/phase3a-hot-paths-*.js`. The full current patch is `out/overnight/live/p3.patch` (22 files).

**Done:**
- **Config experiments (report 01).** The recommended "f4" setting is a 32 KB I-cache, Rust opt-level 2 and the ESP-IDF heap at -O2. It speeds up every case: for example method call 696 → 176 µs and class allocation 6.9 → 3.7 ms. It costs +61 KB flash and −17 KB internal RAM.
- **Runtime hot-path fixes (report 02 is empty: the agent stopped without writing it).**
  - **Changes:** `runtime/src/values.rs`, `object_shapes.rs`, `gc.rs`, `gc_tests.rs` and the JSON code. They add O(1) storage accounting and shaped class instances, and cut GC and JSON costs.
  - **Tests (`SilicTS-p3/out/t3-*.log`):** `cargo test` exit 0.
- **Compiler step, code written but not finished:**
  - #6: undecorated classes get direct construction (`compiler/classes.mjs`);
  - #4: for-of over an Array becomes a guarded index loop (`compiler/control-flow.mjs`).

  The agent was in its final AOT parity run when stopped, and it wrote no report.
- **Desktop interpreter, one round, before → phase 3a:**

  | Case (µs) | Before | Phase 3a |
  |---|---|---|
  | for-of | 20.3 | 0.14 |
  | `new` | 102 | 31 |
  | `JSON.parse` | 9.6 | 3.5 |

**Test status of the compiler step** (logs in `out/overnight/logs/p3a-compiler/`):

| Run | Result |
|---|---|
| Interpreter node batches 2 and 3 | 187/187 and 199/199 |
| `class-libraries` | 27/27 |
| `cargo test` | passed |
| Node batch 1 | 220 pass, 6 fail, 4 cancelled; failing tests include async do-while and object rest at O2 |
| `test:aot` | 16 pass, 2 fail, 2 cancelled |
| `aot-tests.log` | **for-of over arrays re-reads length, sees mutation and holes and keeps iterator semantics** failed after 82 s, and **async enumeration and switch preserve captures** failed after 40 s |

The `aot-tests.log` failures may be real bugs in the new for-of lowering; they are not obviously timeouts. The other failures ran while three trees were testing at once, so they may be load.

**Pending, in order:**
1. **Finish the compiler step** (its prompt is `impl:compiler-classes-forof`):
   1. Rerun `tests/aot.test.mjs` and the failing node tests alone.
   2. Fix every real failure in the for-of lowering and async/switch interaction. If the for-of index loop cannot be made exact, drop #4 and keep #6.
   3. Write the stage report into changes.md.
2. **Reviews** (correctness/parity, performance), then the **fix** stage, then rebuild `out/p3a/*` with verify-firmware.
3. **Save the patch** as `out/overnight/phase-3a.patch`. Drop the scratch firmware hooks (`UVM_FIRMWARE_SDKCONFIG_EXTRA`, `UVM_FIRMWARE_PROJECT_CMAKE_EXTRA`, `UVM_FIRMWARE_CARGO_CONFIG`) from it unless they become a real builder setting.
4. **Board check** when the board is home.

## C. Stages P + S1a: worktree `E:/Software projects/Other projects/SilicTS-s1`, type flow cut off in final testing

The base tree id is in `out/overnight/s1-base-tree.txt`. The script is `status/workflows/stage-s1a-p-sound-types-*.js`. The design is [design/typed-lowering-design.md](design/typed-lowering-design.md), stages P and S1a with rules §4.1. The full current patch is `out/overnight/live/s1.patch` (14 files).

**Done** (stage P code written; no report, because the agent was in its last test batch when stopped):
- `compiler/typeflow.mjs` and `tests/typeflow.test.mjs`, wired into `compiler/index.mjs`/`classes.mjs`/`modules.mjs`, with a `--no-prune` flag.
- **Pruning result:** voice-assistant image −254,672 B on the phase-1 base, from about 3,958,464 to 3,703,792 B.
- **Tests** (logs in `out/overnight/logs/s1-typeflow/`):

  | Run | Result |
  |---|---|
  | Batch A rerun (`batchA2.log`) | 438/438. The first run had 11 Canvas failures, fixed before the rerun. |
  | `language-compatibility` | 39/39 |
  | `test-aot-rest` | 5/5 |
  | `test:aot` | 16 pass, 2 fail, 2 cancelled. The failures hit the 1,200,000 ms timeout while other trees were testing, with no assertion failure seen. |
  | Batch B | still running when stopped; no result |

**Pending, in order:**
1. **Finish stage P:**
   1. Run batch B (compile and language AOT tests) and `test:aot` alone.
   2. Confirm that `--no-prune` packages are byte-identical to the base for every example.
   3. Confirm that `tests/integration.test.mjs` and `tests/application.test.mjs` snapshots are unchanged.
   4. Record the results in changes.md.
2. **`impl:sound-rules-S1a`:** `compiler/sound.mjs`, the SilicTS lib `sdk/lib/silicts.d.ts`, `at()`, and `tests/sound-types.test.mjs` from the probes in [design/sound-type-probes/](design/sound-type-probes/).
3. **`impl:migration-S1a`:** migrate the SDK, examples and tests under the rules; write `docs/sound-types.md`; add the AGENTS.md paragraph.
4. Then the soundness-adversary and consistency reviews, the fix stage, and verification (firmware builds, no flashing). Output: `out/overnight/phase-s1a.patch`.

## D. Handoff docs: `docs/plans/`, done

- [roadmap.md](roadmap.md), [changes.md](changes.md) and [design/](design/) are written.
- The cold-start check found gaps; they are applied, including in this file and the README.
- changes.md §11 describes the state as of 12:58. **This page supersedes it** for phase 2's completion and the stop at 13:30. Add a §11 entry when you continue.

## After A, B and C

1. Merge into the main checkout in this order: phase 2 (already there), then phase 3a, then P + S1a. Resolve overlaps; `compiler/classes.mjs` is touched by both B and C.
2. Run the per-stage tests, then the full `npm test` once.
3. Run the board checks (benchmark, timers, widgets-test, smart-hub-test, music, wifi-server; never voice-assistant or echo-bot), following the README board rules.
4. Adopt f4 as a builder setting.
5. Continue [roadmap.md](roadmap.md):
   - **S1b:** UVM38 typed IR, panic/Option opcodes, verifier, checked simulator mode.
   - **S1c:** one guard-free native body.
   - **S2a:** typed layouts and direct calls.

   This is the route to true native code; the user prefers it over further dynamic-runtime tuning.
6. After each step, record it in changes.md, update README's state table, and ask the user before committing. Never add AI attribution.
