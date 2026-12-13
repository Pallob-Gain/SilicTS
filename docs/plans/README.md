<!-- SilicTS planning document. Project license not selected. -->

# Native-performance work: handoff

This folder holds the plans and the change log for the SilicTS native-performance work started in December 2026. It is written so that another agent (for example Codex) or a person can continue it without the original conversation.

**Start with [NEXT.md](NEXT.md)** and the [remaining work for S2a through S5](roadmap.md#remaining-work-from-s2a-to-s5). These sections supersede the old worktree and workflow instructions. See the [ownership and specialization log](changes.md#native-ownership-and-specialization-follow-up) and [ES3C28P measurements](es3c28p-typed-checks.md#ownership-and-specialization) for the latest implementation and timing evidence.

Read the files in this order:
1. **This README:** direction, decisions, rules, and where the work stands.
2. **[roadmap.md](roadmap.md):** every planned stage, in order, with files, tests and expected wins.
3. **[changes.md](changes.md):** what has been changed so far, where, and how it was verified.
4. **[design/](design/):** the full design and the evidence behind it. Start with [design/README.md](design/README.md), which maps the scratch paths in the workflow scripts to their copies and lists the superseded design figures.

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
- **Priorities:** performance first, then RAM, then flash.
- **Desktop simulator:** it enforces the same language rules as the board. It uses the same compiler, and a checked typed-register mode is on by default *(lead, 01:55)*.

## Settled decisions

These were decided by the user, except the items marked *(lead, 01:55)*: the lead agent decided those at 01:55 under the user's priorities, and they are recorded in [status/overnight-report.md](status/overnight-report.md). Treat both kinds as settled, and ask the user before reopening either. The same 01:55 list put device ticks only at function entries and loop back-edges; phase 2 replaced that with checkpoints in every loop and at most 256 instructions apart.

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

The design's §14 item 1 (flash before RAM) is settled by the priority order: performance, then RAM, then flash.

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
- Judge each stage by the [gate rules](roadmap.md#gate-rules): compare with the previous stage on the same configuration. No case may regress more than 3% on a 32 KB I-cache build; default-cache timing is reported but not gated.

**Builds:**
- Run ESP-IDF builds from PowerShell with `npm.cmd`.
- Never flash as part of a build.
- Never commit `out/`, `target/`, binaries or `node_modules`.

**Testing:**
- **Per stage:** `cargo test --workspace`, `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot`, the related node tests, and board checks when available.
- **Full `npm test`:** once at the end of a sequence of stages, not after every stage.

**Code style:**
- Tabs in JS/TS/JSON.
- A SilicTS header and "Project license not selected" on new files.
- Keep each file's existing line endings.
- Change producer, consumer, docs and tests together.

**Do not change** `platforms/esp32s3/main/uvm_owner.h` or `uvm_touch_driver.h`.

**Keep these documents current:** record every change in [changes.md](changes.md) as it lands, and every plan change in [roadmap.md](roadmap.md).

## Continuing after the previous agent stopped

The work is run by Claude workflows: each stage is one agent with a written task. If credits ran out, the latest state is saved automatically.

**What is saved:**
- **[status/live-status.md](status/live-status.md):** a helper rewrites it about every 10 minutes while the work runs. It records:
  - each work tree's location, base and change size;
  - every workflow stage, either done (with its report) or in progress (with the agent's last steps).
- **`out/overnight/live/<tree>.patch`:** a full binary patch of each tree against its base, refreshed at the same time. It survives the loss of a worktree. The patches include `docs/plans/` (except `status/`); strip that folder before applying a live patch to another tree.
- **[status/workflows/](status/workflows/):** the workflow scripts. Each `agent(...)` prompt in them is the complete task for that stage, including its tests and acceptance checks.
- **[status/reports/](status/reports/):** the verbatim report of every finished stage.
- **The helper:** `out/overnight/snapshot-state.mjs` (local, not in the repository). Run `node out/overnight/snapshot-state.mjs` to refresh the files by hand.

**To continue:**
1. Run the helper once, so the status is current.
2. Open `status/live-status.md` and find the stages marked "in progress or cut off".
3. For each of those stages:
   1. read its prompt in the workflow script;
   2. read the reports of the stages before it;
   3. read its last steps;
   4. inspect that tree's diff, keeping correct partial edits and finishing the rest.
4. Run the later stages of the same script in order. They are usually review, fix, a board check (deferred while the board is away) and an evidence check.
5. Save the phase patch, record the result in [changes.md](changes.md), and move to the next item in [roadmap.md](roadmap.md).

Cautions:
- There is no workflow runner outside Claude. Run a stage by hand as [changes.md §8](changes.md#8-in-progress-work-what-each-remaining-stage-was-asked-to-do) describes.
- Only three scripts in `status/workflows/` hold unfinished work: phase 2, phase 3a and stage S1a/P. The others are finished or older work.
- `status/live-status.md` has two stale entries, `sound-types-design (wf_8a1c54f5-a24)` (superseded by `wf_ff19dc8f-5db`, all done) and `handoff-plan-docs (wf_73c523d4-79c)`. Neither needs continuing.
- The scripts mention Claude scratch paths under `C:/Users/pallo/AppData/Local/Temp/claude/...`, which may be gone. [design/README.md](design/README.md#scratch-path-map) maps each one to its copy.
- Before you edit a tree, make sure no agent still works in it. No `node`, `cargo`, `clang` or `idf.py` process should run from it (PowerShell: `Get-CimInstance Win32_Process | Where-Object CommandLine -like '*SilicTS-p3*'`), and no file should have changed in the last 15 minutes.
- The helper reads the Claude session folder. Without Claude its stage sections stop changing, so record progress in [changes.md §11](changes.md#11-entries).
- The phase 2 and phase 3a scripts skip their board stages unless run with `args.board`. Run those checks by hand once the board is connected.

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

The [combined npm run and focused reruns](changes.md#final-integrated-checks) are recorded. Live Wi-Fi behavior and audio headroom after association remain open. Use the existing baseline profile by default until the RAM threshold for automatic selection is agreed.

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
