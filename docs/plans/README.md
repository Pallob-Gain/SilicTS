<!-- SilicTS planning document. Project license not selected. -->

# Native-performance work: handoff

This folder tracks SilicTS native performance. It covers the compiler, native execution, firmware size and measured results since December 2026.

**Start with [NEXT.md](NEXT.md#start-here-on-dev_claude)** for the current branch, local changes, verification limits and [integrated measurements](native-integration-results.md#private-insertions-and-json-fields). Since 2026-12-14 the remaining work follows stages NG1 to NG10 of the [native-gap analysis](native-gap-analysis.md), adopted in the [roadmap](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10) with the external review of the same day. The roadmap's [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) maps every open item of the [S2a to S5 checklist](roadmap.md#completion-checklist-for-s2a-to-s5) and [stage table](roadmap.md#remaining-work-from-s2a-to-s5) to the stage that now carries it. These supersede the old worktree and workflow instructions. See the [host verification](changes.md#verification-for-sessions-78-to-81) and [current board comparison](native-integration-results.md#focused-recheck-in-session-81).

Read the files in this order:
1. **This README:** direction, decisions, rules, and where the work stands.
2. **[roadmap.md](roadmap.md):** every planned stage, in order, with files, tests and expected wins.
3. **[native-gap-analysis.md](native-gap-analysis.md):** the board-measured gap to C and C++, and the NG1 to NG10 plan: the [external review](native-gap-analysis.md#external-review-2026-12-14) and how it changed the plan, sections 1, 5 and 7, and [section 6](native-gap-analysis.md#6-stage-ng1-implementation-brief), the original NG1 brief. The main checkout's copy is authoritative.
4. **[changes.md](changes.md):** what has been changed so far, where, and how it was verified.
5. **[design/](design/):** the full design and the evidence behind it. Start with [design/README.md](design/README.md), which maps the scratch paths in the workflow scripts to their copies and lists the superseded design figures.

[AGENTS.md](../../AGENTS.md) still applies to all work. Where a plan here contradicts AGENTS.md, AGENTS.md describes the current code, and the plan describes what the stage will change; that stage must update AGENTS.md together with the code.

## Direction (the user's words)

- "We are trying to make the TS to exact byte code, running as less support as possible from the runtime."
- "Our intention is not of making a full runtime. Our intention is to make true native code without runtime overhead for all operational. Yes runtime can work as os type kernel or scheduler or other stuff."
- "Performance is the first priority saving than flash and ram. But we need to optimize all the thing as much as possible from the build reducing run time overhead."
- "Get inspiration from rust how they are solving thing. And yes we need to make sure simulator in desktop is going to follow same rules."
- Strings: "do what ever make faster and save ram".
- Arrays: "make the array access more faster like native C++".

**What this means in practice:**
- Every language operation compiles to direct machine code with no run-time lookup or search: property access, method calls, `new`, array indexing, strings and arithmetic.
- The runtime is only a kernel: allocator and reference-count frees, the scheduler (timers, async, threads), drivers, LVGL and logging.
- The firmware verifies nothing at run time that the builder can prove. The builder verifies; the ESP-IDF bootloader's SHA-256 check protects the image. What the builder cannot prove stays as a cheap native check: `a[i]` range checks and `x!` unwraps that panic, checked integer conversions, and the bounded checkpoints (in every loop, at most 256 instructions apart) that observe cancellation and the watchdog.
- The linked firmware contains no unused code, data or function. The S2d removals continue alongside every stage, and the final linked image is the acceptance check.
- **Proof before guards:** guarded or managed execution is never the permanent solution for an operation the compiler can prove statically. Prefer complete compile-time proof and guard only where the proof is insufficient.
- **Priorities:** performance first, then RAM, then flash.
- **Performance gate (2026-12-14):** the overall improvement of each suite decides, by geometric mean of candidate/control medians and by round time. A small absolute change, about 0.1 µs/op or within noise, is acceptable. A suite-wide improvement must not conceal a significant regression in a frequently executed operation, and every large absolute regression is explained. Results are reported against optimized C, C++ with integer counters and C++ with `double` counters separately, changing inputs and realistic workloads are measured alongside the synthetic cases, and first use is reported apart from sustained throughput. See the [gate rules](roadmap.md#gate-rules).
- **Plan:** the [native-gap analysis](native-gap-analysis.md#5-the-final-plan) measured fixed firmware at a geometric mean of 18.3x of C over 59 cases on the ES3C28P. Its stages NG1 to NG10 are the execution order from 2026-12-14.
- **Desktop simulator:** it enforces the same language rules as the board. It uses the same compiler, and a checked typed-register mode is on by default *(lead, 01:55)*.

## Settled decisions

These were decided by the user, except the items marked *(lead, 01:55)*: the lead agent decided those at 01:55 under the user's priorities, and they are recorded in [status/overnight-report.md](status/overnight-report.md). Treat both kinds as settled, and ask the user before reopening either. Decision D1 of the NG plan was also taken by the lead agent; it is marked with its own condition below. The same 01:55 list put device ticks only at function entries and loop back-edges; phase 2 replaced that with checkpoints in every loop and at most 256 instructions apart.

### Strict typing (Rust-like; enforced by the compiler)

These are the approved end-state requirements, not a list of completed behavior.
[Current S1a coverage](../sound-types.md) establishes source contracts. Dynamic
index/unwrap traps belong to S1b, typed JSON decoding and representation-based
monomorphization to later typed-native stages. Current bounded cast proofs are
independent of Stage P; its incomplete analysis is not soundness evidence.

- **No `any` or `unknown`** in application code or SDK APIs. Executable types must be concrete, fully resolved generics or explicit closed unions. Internal analysis placeholders must resolve or produce a compile error; do not replace top types with a catch-all alias.
- **Casts:** `x as Foo` is allowed only for upcasts, otherwise it is a compile error.
- **Smart downcasts** are allowed when a whole-program analysis proves one of two things:
  - every value reaching the cast is the target class; or
  - only members common to every possible class are used.

  Otherwise the compiler reports an error that suggests `instanceof`.
- **Non-null and Option, Rust-like:**
  - `x!` is unwrap: it traps on `null`/`undefined`.
  - `?.` is an Option map.
  - `!:` and `let x!:` without definite assignment are compile errors.
- **Arrays:**
  - `a[i]` panics when out of range.
  - `a.at(i)` and `map.get(k)` return `T | undefined`.
  - `a[a.length] = v` appends *(lead, 01:55)*.
  - Holes are not allowed.
- **Lost narrowing** (across a call, `await`, `yield` or store) is a compile error with the hint "bind it to a const first" *(lead, 01:55)*.
- **Zero overhead:** the compiler resolves presence and ranges wherever it can prove them.
- **Typed JSON:**
  - `JSON.parse<T>` / decode into declared interfaces strips undeclared fields and throws on a missing required field.
  - Raw parse returns the closed JSON domain `JsonValue`, which must be narrowed. Typed schema decoding must validate at the boundary; an assertion or generic return declaration alone is not validation.
- **Native and network data** are typed by binding descriptors.
- **Generics** are monomorphized by representation *(lead, 01:55)*.
- **Budgets:** instruction budgets exist only in desktop builds; fixed firmware is fast-only *(lead, 01:55)*.

### Implementation

- **Typed lowering, approved:**
  - fixed object layouts;
  - direct calls;
  - unboxed values;
  - constant strings in flash;
  - no strict copies of native functions.
- **Strings:**
  - constants are referenced in place in flash, never copied;
  - strings are shared, with no copy on load or move;
  - the build precomputes length and hash;
  - string `switch` becomes hash dispatch.
- **Memory management (hybrid cycle collection, 2026-12-11):**
  - Keep reference counting with deterministic frees.
  - The build proves which types can form cycles. Objects of other types are never tracked.
  - If no type can form a cycle, the cycle collector is not linked.
  - Otherwise it examines only cycle-capable candidates.
  - The build warns at each cycle-capable field and suggests `WeakRef`.
- **Board configuration ("f4"):**
  - 32 KB instruction cache, Rust opt-level 2, ESP-IDF heap at -O2.
  - It is measured to help every benchmark case (see changes.md).
  - Adopt it as a builder setting, possibly chosen per application from its RAM headroom.
- **Integer loop versions (decision D1)** *(lead; accepted by the external review on 2026-12-14 with a condition)*: fixed firmware may contain an integer version of a loop nest, selected once at the preheader, within the registration's native code (inline in the registered body, or in an internal `fastcc` function called only from that body), with no mid-loop transfer. Both versions must remain genuinely native and preserve observable behaviour. A nest whose integer execution is fully proven at compile time gets only the integer version. AGENTS.md ("one function body per registration" and the fixed AOT paragraph) changes with NG1. Name D1 in the next report to the user, who may reopen it.

### Questions still open for the user

Ask before deciding; do not guess. The full list, with context, is in [roadmap.md](roadmap.md#open-questions-for-the-user-ask-do-not-guess):
- **JSON decode defaults:** numeric kinds, dates, duplicate keys, overflow, unknown variants, and whether an opt-in strict mode that rejects undeclared fields is wanted. Stripping undeclared fields is settled.
- **Panic message contents** on the board, given their flash cost.
- **The 1,024 live-container limit.**
- **Static spread** of class values: copying only declared fields deviates from JS width subtyping.
- **`WeakRef`:** its semantics, and whether to add it so the cycle warnings can be acted on.
- **Console release stripping:** whether release builds also strip `console.error`/`warn`.
- **f4:** the free-heap floor below which the builder falls back to the 16 KB I-cache, and whether the voice assistant gets Rust O2 now or after the S1c flash cuts.
- **Silent ESP-IDF assertions** (`ASSERTIONS_SILENT`): flash and RAM against assert diagnostics.
- **Interim dynamic-path items** (#7a, lean INVOKE, #1b): whether to do any, given the typed route.
- **NG decision D7** ([table](roadmap.md#decisions-for-the-ng-stages)): derived drop elision, deferred by the user to wave 5 (before NG10). D1 to D6 are decided, with conditions; the stages run in [batched waves](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10).

The design's §14 item 1 (flash before RAM) is settled by the priority order: correctness, then performance, then RAM, then flash.

## Rules for whoever continues

**Git:**
- Never commit or push without the user's explicit approval.
- Never add AI attribution anywhere: no `Co-Authored-By` lines, no "Generated with ..." text.

**Secrets:**
- Never read or print `examples/wifi-server/config.ts`, `examples/music/config.ts` or `examples/voice-assistant/config.ts`. They hold Wi-Fi credentials and an API key.
- A worktree build may copy them byte-for-byte without displaying them.
- Redact SSIDs, passwords and keys from any quoted log.

**Do not run:**
- the voice-assistant simulator smoke test (it starts a billed OpenAI call);
- the voice-assistant or echo-bot examples on the board (they need the user present).

**Hazards:**
- The worktrees use junctions: `SilicTS-p3/.cache` is one, and most subfolders of `SilicTS-s1/.cache` are. Remove them with `cmd /c rmdir <link>` before deleting a worktree; a recursive delete would empty the main checkout's toolchain cache.
- Do not run `npm.cmd run build:voice-assistant` in the main checkout: it overwrites `out/voice-assistant.uvm` and `out/voice-assistant-device`, the reference build.
- Never run `npm.cmd run sim:voice-assistant` or `silicts run` on a voice-assistant package: it starts billed OpenAI calls.
- Run AOT-heavy node tests in one tree at a time, rerunning with `--test-concurrency=1`. Concurrent runs give timeouts that look like failures.
- `docs/plans/status/` holds raw agent reports with local paths and session ids, and the main branch is `public`. Ask before committing it.

**Board:**
- ES3C28P on COM46; check `[System.IO.Ports.SerialPort]::GetPortNames()` first. Flash only for verification and only when the user has said the board is connected.
- Hold `out/com46.lock` while flashing; wait if a lock younger than 15 minutes exists.
- Confirm the upload log says `Board: ES3C28P`.
- Leave the board on a benchmark or timers firmware.
- Judge each stage by the [gate rules](roadmap.md#gate-rules): compare a same-day control and candidate on the same configuration. The overall improvement of each suite decides; small absolute changes within noise are acceptable; explain every large absolute regression and do not let a suite-wide gain hide one in a frequently executed operation. Default-cache timing is reported but not gated.

**Builds:**
- Run ESP-IDF builds from PowerShell with `npm.cmd`.
- Never flash as part of a build.
- Never commit `out/`, `target/`, binaries or `node_modules`.

**Testing:**
- **Per stage:** the focused tests the stage lists, with `UVM_REQUIRE_LLVM=1` and one AOT-heavy suite at a time, crate tests for the touched crates, and board checks when available.
- **Full `npm test` and `cargo test --workspace`:** once, at the end of the NG sequence (NG10), not after every stage. The user ordered this; it departs from the AGENTS.md sentence requiring both for changes crossing the compiler/runtime boundary, which NG1's AGENTS.md update amends ([principles](roadmap.md#principles-for-the-ng-stages)).

**Code style:**
- Tabs in JS/TS/JSON.
- A SilicTS header and "Project license not selected" on new files.
- Keep each file's existing line endings.
- Change producer, consumer, docs and tests together.

**Do not change** `platforms/esp32s3/main/uvm_owner.h` or `uvm_touch_driver.h`.

**Keep these documents current:** record every change in [changes.md](changes.md) as it lands, and every plan change in [roadmap.md](roadmap.md).

## Continuing the work

Use [the current checkpoint](NEXT.md) to choose a milestone. Compare the
working tree with its base before applying changes. The [roadmap](roadmap.md)
lists the implementation and verification work. Record measured results
and remaining limitations in the [change log](changes.md).

Earlier work used separate worktrees and local snapshots. The historical
[task descriptions](changes.md#8-in-progress-work-what-each-remaining-stage-was-asked-to-do)
and [scratch-path map](design/README.md#scratch-path-map) explain those
artifacts. The main checkout now contains the integrated work. Treat older
patches, interrupted test reports and local workflow logs as historical
evidence only. Current working instructions live in [AGENTS.md](../../AGENTS.md).

## Current implementation status

See [NEXT.md](NEXT.md) for the current handoff and [the ES3C28P measurements](es3c28p-typed-checks.md) for the performance, memory and behavior checks.

| Workstream | Location | State | Patch |
|---|---|---|---|
| Phase 1: stripped fixed image, no boot checksums | main checkout | done, tested, board-verified | `out/overnight/phase-1.patch` |
| Phase 2: batched ticks, fast-only fixed dispatch, guard rules, HTTP server gate | main checkout (on top of phase 1) | integrated and tested, combined board checks recorded below | `out/overnight/phase-2.patch` |
| Phase 3a: runtime hot paths, class/for-of compiler step | integrated in main; source worktree retained | integrated and tested, speed settings available as an opt-in | `out/overnight/phase-3a.patch` |
| Stage P (type flow, pruning) | integrated in main | reviewed, integrated and rechecked after strict decorator fixture fixes | `out/overnight/phase-P.patch` |
| S1a (sound source rules) | integrated into main; source worktree retained | local checkpoint `afa23a52e`, display and offline playback checks complete | `out/s1a-main-merge/phase-s1a.patch` |
| S1b register proofs | main checkout | UVM38 CLI builds, independent verifier, checked desktop modes and firmware benchmarks | [format](../spec/package-v38.md) |
| S2a–S2d | main checkout | Persistent and mixed records, inherited initializer reuse, typed JSON, Map and Set cursors, guarded list loops and pruning after inlining | [Package](../spec/package-v38.md) and [firmware audit](../firmware-size-audit.md#checking-reachability-in-the-linked-image) |
| S3a–S3b | main checkout | Nested scalar calls, borrowed argument selection, shared unwind paths, synchronous frame reuse, mutable cell forwarding and ABI2 shims | [ABI](../spec/aot-abi-v9.md) |
| S4–S5 | main checkout | Private iterator and timer continuations, bounded reuse, grouped records, flash tables, small BigInt pools and host panic symbols | [Measurements](es3c28p-typed-checks.md#compiler-reachability-and-numeric-loops) and [remaining work](roadmap.md#remaining-work-from-s2a-to-s5) |
| Cycle collection | main checkout | Verified omission for acyclic programs and advisory field and capture diagnostics. Mixed-graph analysis remains open. | [Memory](../memory-stability.md#proving-that-a-collector-can-be-omitted) |
| S1c typed native generation | main checkout | ABI v9 for verified UVM38, one fixed body per function, ES3C28P checks complete | [ABI](../spec/aot-abi-v9.md) and [measurements](es3c28p-typed-checks.md#s1c-typed-native-firmware) |
| ESP32-S3 builder settings | main checkout | `--performance-profile speed` and `--icache` ready for manual selection | [guide](../firmware-guide.md#firmware-performance-profiles) |
| S2d linked-image removals (size-audit mechanisms M1 to M6) | committed | Landed in `a9794e9fe` and accepted on the board. Open: M4.2 and M5.1 need a measurement. M4.3 and M6.2/M6.3 await a decision | [changes](changes.md#s2d-linked-image-removals) |
| NG1–NG3, NG5, N1 | committed | In use as UVM40 with ABI v10. Limits met in the baseline: NG1 12 of 14, NG2 6 of 6, NG3 6 of 6, NG5 2 of 2 | [baseline](changes.md#completion-of-the-ng-stages-on-dev_claude-from-2026-12-22-utc) |
| NG4, NG6–NG9 | committed, over their limits | Limits met in the baseline: NG4 0 of 4, NG6 0 of 2, NG7 4 of 15, NG8 0 of 5, NG9 2 of 5. Completion is in progress on `dev_claude` | [current work](NEXT.md#start-here-on-dev_claude) |
| NG10 | in progress | Collector omission for screen programs and the linked audit landed. The full matrix, D7 receipt and final test runs are open | [current work](NEXT.md#start-here-on-dev_claude) |

The [combined workspace run and focused reruns](changes.md#combined-native-path-verification) and [paired ES3C28P measurements](es3c28p-typed-checks.md#paired-native-paths-on-es3c28p) record the current results. Live Wi-Fi behavior and audio headroom after association remain open. Use the existing baseline profile by default until the RAM threshold for automatic selection is agreed.

The S1c baseline on `dev` is `94451eb2a`. The [next checkpoint](NEXT.md) includes the measured optimizations from S2 through S5 and the cycle analysis. The starting base commit was `448b9fda5` on branch `dev`. The worktrees' base tree, `58a09847fc286616fefad011c1ed2b5c1c142370`, is that commit plus `out/overnight/phase-1.patch` and `examples/benchmark/main.ts`. The FFI-backed SNTP and WebSocket client std modules are already in `448b9fda5` and are not pending.

Raw workflow/status files and captured board/probe outputs are retained locally outside this source checkpoint. Historical links to those artifacts require the original workspace; the committed roadmap, design and change log remain the continuation guide.

**Producing a phase patch** without touching the real index: follow [changes.md](changes.md#getting-a-reviewable-diff-without-touching-the-real-index). Use a temporary `GIT_INDEX_FILE`, run `read-tree HEAD`, `add -A` and `diff --binary <base tree> <written tree>`, and leave out `out/` and `docs/plans/`.

**Merge order:**
1. phase 2 (already in the main checkout);
2. phase 3a;
3. P + S1a.

Overlaps to resolve:
- `tools/firmware.mjs` (phase 2 and 3a);
- `compiler/async.mjs` (3a and S1);
- `AGENTS.md` (phase 2 and S1a);
- `compiler/classes.mjs` (3a lowering and P pruning).
