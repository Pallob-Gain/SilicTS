<!-- SilicTS planning document. -->

# Native-performance roadmap

The [SilicTS product plan](managed/README.md) tracks host tooling separately from native firmware. M1a provides [shared Windows tools](../shared-toolchain.md) and project identity in the source checkout. M1b has a [portable Windows simulator preview](../portable-preview.md). The [VS Code extension](../vscode-guide.md) supports F5 development, offline setup, chip and board selection and per-workspace upload ports. [Marketplace publication](managed/github-delivery.md#publish-the-vs-code-extension) requires a publisher and a manual release from `main`. [App build settings](../checkout-guide.md#project-build-settings) now supply firmware defaults. Distribute the [MIT notice](../../LICENSE) with SilicTS and review the licenses of bundled dependencies separately. The ZIP verifier prepares unsigned inventory reports. The [Sigstore workflow](managed/github-delivery.md#verify-a-windows-candidate-with-sigstore) signs the tested Windows builds on `dev` and `main`. Only `main` supplies release candidates. [Standalone examples](managed/projects.md#standalone-examples) have replaced the flat layouts. The preview supports [project and shared native dependencies](../native-libraries-guide.md#manage-libraries-in-a-standalone-app). Validate it on a clean PC before [GitHub delivery](managed/github-delivery.md). M2 adds the [shared chip core, device builds, explicit upload and serial monitor](../portable-preview.md#build-and-flash-a-device) to the CLI and editor.

### Firmware selection across driver families

Use verified imports, hardware configuration and declared native needs to
select application bridges, LVGL controls and audio and storage operations.
Check the final ELF where symbols identify the implementation. Preserve
shared services, fallback paths for opaque callers and required cleanup.
Keep feature selection off the MCU hot path.

### Direct native callbacks

Support synchronous, owner-thread ABI2 callback parameters with explicit
export selection and an exact i32 input and i32 or void result. Keep scalar
bindings direct. Verify selection on the linked image. Retained callbacks
and interrupt delivery would need separate ownership and scheduling rules.

### Async memory planning across targets

Use the selected board's memory regions and allocation policy. The compiler
should use suspension liveness, peak simultaneous calls, captured owners and
known buffer lengths. Sequential awaits can reuse storage. Concurrent work
must account for overlapping lifetimes, counting shared storage once.
Use the target's actual type sizes and alignment. Check internal-only memory
separately from allocations eligible for external RAM.

Reject a build when required simultaneous storage is proven to exceed an
available region. Report a conservative upper bound separately. A loose
upper bound above capacity does not prove the program will run out of RAM.
Mark input-dependent demand as dynamic. Keep fallible reservations where
storage grows, including when a static bound fits but fragmentation can
prevent allocation. Avoid heap walks, free-memory probes per await and small
board-specific count limits. Wider targets need wider queue cursors if they
outgrow the current 16-bit representation.

The firmware report includes a startup buffer floor on proven prefixes and
a dense suspended register estimate for closed direct call graphs. Input
dependent concurrency, captured payloads, driver allocations and total
peak heap use remain dynamic. See the [async guide](../async-guide.md).
The scheduler can reject eligible requests after a failed reservation
without allocating a fresh error. An unavailable continuation that must
run a handler still requires controlled shutdown.

Since 2026-12-14 the remaining work follows stages [NG1 to NG10](#execution-order-from-2026-12-14-ng1-to-ng10). The [S2a to S5 tables](#remaining-work-from-s2a-to-s5) record what those stages delivered, and the [traceability table](#where-the-s2a-to-s5-work-now-lives) shows which NG stage now carries each open item. Update the relevant stage status and [change log](changes.md) when work lands. [The design directory](design/) retains the reasoning behind the original plan.

The original December 11 snapshot used `448b9fda5` as its base. References to work cut off in that snapshot are historical. The current checkout includes the integrated Phase 2, Phase 3a and strict typing work. Local workflow logs and raw board captures are optional evidence.

The 2026-12-16 N1 precision decision applies to real Math functions and powers. The compiler selects `f32` unless an input or the declared output requests `f64`. Check the width of the operation itself and its operands in [the numeric rules](design/numeric/spec.md#25-constant-next-to-a-typed-operand) before the public package switch.

## Contents

- [Execution order from 2026-12-14: NG1 to NG10](#execution-order-from-2026-12-14-ng1-to-ng10)
- [Remaining work from S2a to S5](#remaining-work-from-s2a-to-s5)
- [Conventions](#conventions)
- [Overview](#overview)
- [Dependency order](#dependency-order)
- [1. Phase 1: stripped fixed image, no boot checksums](#1-phase-1-stripped-fixed-image-no-boot-checksums)
- [2. Phase 2: native quick wins (S0.1-S0.3 and the HTTP server gate)](#2-phase-2-native-quick-wins-s01-s03-and-the-http-server-gate)
- [3. Phase 3a: board configuration experiments and dynamic hot paths](#3-phase-3a-board-configuration-experiments-and-dynamic-hot-paths)
- [4. Merge, combined board check, and f4 as a builder setting](#4-merge-combined-board-check-and-f4-as-a-builder-setting)
- [5. Phase 3b: the next dynamic hot-path wave (narrowed)](#5-phase-3b-the-next-dynamic-hot-path-wave-narrowed)
- [6. The typed-native route: P, S1a-S1c, S2a-S2d, S3a/S3b, S4, S5](#6-the-typed-native-route-p-s1a-s1c-s2a-s2d-s3as3b-s4-s5)
- [7. Hybrid cycle collection](#7-hybrid-cycle-collection)
- [8. Typed JSON](#8-typed-json)
- [9. Strings](#9-strings)
- [10. Arrays](#10-arrays)
- [11. Other planned work](#11-other-planned-work)
- [Why this design was chosen](#why-this-design-was-chosen)
- [How to verify on the board](#how-to-verify-on-the-board)
- [Known risks and open questions](#known-risks-and-open-questions)

## Execution order from 2026-12-14: NG1 to NG10

### Integration order on dev_pending

1. Combine NG6 record layout and call specialization with NG10 ownership, lifetime and cycle proofs. Keep D7 gated on the independent verifier, shadow counts, AddressSanitizer and device acceptance.
2. Apply those proofs to NG7 numeric lanes, ordered tables and cursors.
3. Combine NG8 native continuations and NG4 scheduler work. Preserve asynchronous job order, cancellation and real suspension.
4. Combine NG5 strings and NG9 generated JSON readers. Measure raw and typed inputs separately.
5. Review NG3 linked dependencies and finish NG10 cleanup. Preserve the standard ESP-IDF heap.
6. Run the integrated host suite once, then verify linked binaries and run paired ES3C28P measurements. Until then use focused checks only. Keep commits local to this branch.

A source change or passing unit test alone does not close a board performance target. Keep the previously measured baseline separate from the current candidate.

### Headless verification on the reference board

The [reference ESP32-S3 follow-up](reference-board-ng.md) covers the
default and speed profiles, changing JSON rows and grouped allocation.
Keep these results separate from the ES3C28P gate. The ownership
decision and all absolute limits remain unchanged.

### Measured status on dev_claude (2026-12-23)

The [final session](changes.md#final-es3c28p-session-2026-12-23) compares the
finished tree with `a4177d444` on the ES3C28P. The fixed image is still parsed at start,
although NG10 asks for generated statics. The [handover](handover.md#missing-parts-of-ng1-to-ng10)
lists the promised parts that are still missing. Over
64 cases the tree takes 0.420 of the control's time and 0.092 of `4908aadab`. It
takes 1.68 times the C reference, 1.01 with the workload weights. No case is
slower. 44 of the 60 fixed limits are met, 32 before. The
[last session of 2026-12-29](changes.md#checks-and-board-session-of-the-four-branches-2026-12-29) meets 44 as well.
`class-local-read` is at 10.8 cycles there, and its limit is 10. Under gate rule 12 only `Array.map`
of the other 16 stays open.

| Stage | Implemented | Fixed limits met |
| --- | --- | ---: |
| NG1 | Integer loop versions, counted loops over parameters, optional hardware loops | 14 of 14 |
| NG2 | Bounded table growth on the platform heap, measured on its own | 6 of 6 |
| NG3 | Checked divisions and numbers in place, no loop checks where a proof exists | 6 of 6 |
| NG4 | Joined children, the ready path as one linked group in internal RAM | 4 of 4 |
| NG5 | Characters, text loops and comparisons without runtime calls | 2 of 2 |
| NG6 | Direct fields for records and constructed objects across the program | 1 of 2 (2026-12-29) |
| NG7 | Lists, rows, Maps and Sets as parameters, class fields and module variables | 8 of 15 |
| NG8 | Continuations in native code, ready awaits without a job | 1 of 5 |
| NG9 | Schema readers and writers, compile-time records | 2 of 5 |
| NG10 | Collector proof, inline UI states, link audit, old formats removed. D7 stays off. | 0 of 1 |

NG4 and NG8 share cases, and NG8 has the stricter limits. The values include the
[await path in internal RAM](changes.md#the-ready-await-path-in-internal-ram-2026-12-23).

### Async functions run like ordinary functions (user, 2026-12-23)

The user set two rules after the last stage:

1. An async function runs like an ordinary function wherever it does not wait. Only a
   real `await` may cost time.
2. An `await`, and the code around it, costs the same inside and outside of a `try`
   block.

Both are implemented
([record](changes.md#async-functions-at-the-speed-of-ordinary-functions-2026-12-23)).
They apply to every later optimization as well. `tests/async-parity.test.mjs` writes
the same body in several forms and compares the bytecode of the loops, and
`tests/async-parity-aot.test.mjs` compares the results and the native loops. The
control `async-parity` of the board kit measures the forms on the device. Do not skip
a pass because a function is async or has a handler.

The ES3C28P confirms both rules (2026-12-27). A loop over bytes takes 39 cycles for each
element in an ordinary function, 39 in an async one (945 before) and 43 after an `await`
(929 before). An awaited method that changes a field takes 1,216 cycles without and 1,218
with `try` (23,624 and 21,936 before). The pinned suites keep their level: 1.009 times
the control over all 64 cases. All functions of the main suite and those of the Map,
Set, class and JSON cases have the same instructions as before. 43 of the 60 fixed limits are met. `generator-for-of` moved from 15 to 16.8
cycles with a limit of 16, which is one step of the clock.

Two requests of the user from 2026-12-24 and 2026-12-25 belong to the same work. A
label on a loop costs nothing (`tests/loop-labels.test.mjs`). A `typeof` test whose
name or value stands in a variable that nothing changes reads one byte
(`tests/type-tests.test.mjs`).

### Calls cost no managed frame (user, 2026-12-27 and 2026-12-28)

The user asked for fast calls of every ordinary function, then for four forms that were
still slow. All of them are implemented
([record](changes.md#calls-of-ordinary-functions-2026-12-28)):

1. Functions and methods that change a variable of their module or an object.
2. New objects that a function returns.
3. Private `#` methods, and calls where the receiver can have two or more classes.
4. Callbacks out of a list, a field or a parameter.
5. Typed arrays in objects and in loops with calls.

A small function is copied into its caller, and a larger one has a native call without a
managed frame. On the ES3C28P the 18 cases of `calls.ts` take 0.056 of the time before, and
the 33 cases of `functions.ts` 0.626. C++ is still 5.4 and 7.0 times faster in these two
suites. The largest gaps are lists of objects, texts that change, callbacks from a list and
recursive functions. The next largest cost in ordinary code is a class whose constructor does
more than set fields ([next topic](NEXT.md#start-here-on-dev_claude)).

### Measured status after session 81 (2026-12-21 UTC)

Use the [paired measurements](native-integration-results.md#private-insertions-and-json-fields)
and [test coverage by revision](changes.md#verification-for-sessions-78-to-81).
The three focused comparisons use the original control. Each covers a
subset of the first run. They cannot establish a new combined result.

| Stage | Implementation and remaining evidence |
| --- | --- |
| NG1 | Keep the accepted integer loop baseline and the guarded fallback for unproven ranges. |
| NG2 | Keep bounded table growth on the standard IDF heap. The [separate growth measurement](changes.md#map-and-set-growth-on-its-own-2026-12-23) of 2026-12-23 accepts it. |
| NG3 | Four selected checks passed. The builder now separates push, unshift, splice and join dependencies. Linked sites still need attribution before removing more paths. |
| NG4 | The first timer await took 70 → 68 µs in session 79. Short and steady waits were within 0.1 µs. Their absolute limits remain open. |
| NG5 | Both fixed-string checks passed. Measure variable text and formatting separately. |
| NG6 | Constructor-based reads eliminated 12 of 16 checked sites in the ownership probe. Broader stack storage still needs proof of lifetime, identity and quota behavior. |
| NG7 | Private dense insertion is enabled for proven runs of 32–256 keys. The final comparison below separates insertion from public cursor performance. |
| NG8 | Direct suspension moves and reaction forwarding keep job order and cancellation. The async suite was roughly even in session 79. Nested iteration remains over its absolute limit. |
| NG9 | Raw and typed readers share the new byte scanner. Reuse depends on a live immutable string. Check workloads with changing payloads separately. |
| NG10 | Shadow counts, independent verification and sanitizer tests passed. The combined device timing check failed. Keep production reference counting enabled and D7 elision disabled. |

In the latest extended comparison, 256-key Map and Set insertion took
51.6% and 58.0% less time. Public cursor medians at 64 and 256 keys
rose by 0.0705 and 0.012 µs per key. The 1 KiB raw and typed JSON
medians improved 3.8% and 0.5%. Two of ten absolute limits passed.
[Resume here](NEXT.md#start-here-on-dev_claude) for the remaining
work and production constraints.

### Measured status after session 77 (2026-12-20 UTC)

[Sessions 76b and 77](native-integration-results.md#first-and-short-awaits)
update the async and collection measurements below. Other stages retain
their earlier status.

| Stage | Result and remaining work |
| --- | --- |
| NG4 | First timer await 73 → 70 µs, short 4.938 → 4.750 µs, sustained 1.600 → 1.590 µs. Keep measuring the cold and second empty sites separately. |
| NG8 | Nested iteration 27.844 → 25.6565 µs. Native continuation loads now require verified live frame copies across field accesses. Real suspension, alternating waits and bare waits still need work. All five selected absolute limits remain open. |
| NG7 | The extended suite slowed by 4.64%. Its steady flag is 64-key Map insertion. Matched instruction sequences alone do not establish the cause. Address this together with first cursor access. |

### Measured status after session 75 (2026-12-20 UTC)

[Session 75](native-integration-results.md#adjacent-records-and-checked-pcm-reads)
supersedes earlier timings for these inputs. The 17 limits are a sample.
They do not represent a percentage of implementation completed.

| Stage | Status and remaining work |
| --- | --- |
| NG1 | Accepted integer loop baseline. |
| NG2 | Standard ESP-IDF heap retained with bounded table growth. The [isolated comparison](changes.md#map-and-set-growth-on-its-own-2026-12-23) of 2026-12-23 accepts it. |
| NG3 | Original limits passed. The four selected checks pass. Changing inputs and remaining linked dependencies still need review. |
| NG4 | Steady ready waits improved. First and short waits slowed. All four selected async limits remain open. |
| NG5 | Both fixed-string limits pass. Changing text, builders and formatting still need paired native comparisons. |
| NG6 | Adjacent scalar publication is enabled for proven loops. Local reads take 19.68 cycles against 10. Extend escape proofs before using stack-backed identities. |
| NG7 | Both PCM passes use checked direct reads. Investigate the public Map cursor regression and small-table costs. |
| NG8 | Ready continuation and suspension ordering checks pass. Reduce the cost of true suspension, reaction scheduling and async iteration. |
| NG9 | Generated slot reads improved typed JSON by 0.9–3.7%. All five limits remain open. |
| NG10 | Retained stores fell to 540 cycles against 150. Isolated ownership safety checks passed. The combined performance check failed. Production elision stays disabled. |

### Class, ownership, Set and JSON follow-up (2026-12-20 UTC)

Use the [matched results](native-integration-results.md#record-construction-and-numeric-joins)
for the comparison of `1daefe992` and `4e56e0f5f`. These supersede the
performance conclusions immediately below for the five affected paths.

| Stage | Changes and remaining limits |
| --- | --- |
| NG6 | Fold redundant scalar copies before register reuse. Construct into existing array slots when the new identity is the next unconditional store. Both class timings improved and remain above target. |
| NG10 | Count additional aliases separately from the initial owner. Allow verified unary operations between borrowed reads in the isolated trial. The host audit and isolated board checks passed. Production elision remains disabled because the combined gate failed. |
| NG7 | A zero-based consecutive Set can store 64 keys without a backing vector. The 64-key regression is resolved. Eight-key insertion slowed and the first operation needs further investigation. |
| NG5 | Numeric joins now accept proven floating-point operands with source-width formatting. Both fixed limits pass. Changing-input controls have separate timings. |
| NG9 | Reuse validated immutable strings across adjacent JSON rows. All six measured raw and typed cases improved, though all five configured cycle limits still missed. |

Review the PCM difference before attributing it to code placement. Preserve
the paired timings, first-use diagnostics and strict approval criteria.
Do not grant D7 production access on a passing isolated control alone.

### Integrated records, ownership, strings and JSON (2026-12-20)

The [ES3C28P results](native-integration-results.md#native-layouts-and-ownership)
and [change log](changes.md#native-layouts-ownership-strings-and-json-on-dev_pending-2026-12-20)
cover this implementation. All 13 device inputs remained byte-identical
after the source corrections. Six of 17 cycle limits passed. The
functional controls and memory checks cannot override the negative
timing result. Keep the ownership experiment isolated and use the
standard IDF allocator.

| Stage | Implemented here | Remaining evidence or work |
| --- | --- | --- |
| NG6 | Reference-only and mixed layouts, aligned constructor positions, shared numeric return paths, inline captures and frame-local field updates | Class reads and retained stores miss their cycle goals. Only proven operations can use unboxed arguments. Objects with observable identity still need an owner. Broader addressable stack storage would need independent lifetime and quota proofs. |
| NG10 | Audited scalar receiver loans, exclusion of proven leaf cells and tables, fixed widget tables and host verification, added trap codes and allocation stack accounting | D7 stays off in production. The measured programs have actual or possible cycles. Trace remaining helper sites and measure reference-count time before removing more code. |
| NG5 | Both fixed string timings pass. Integer joins avoid temporary text. | Compare changing-input builder and formatting costs with their own native ports. Do not use literal-only times as the speed of a dynamic label. |
| NG9 | Exact grouped digit scanner, typed field selection, nested encoders and ordered dictionary reads | All five measured JSON limits remain open. Separate validation, conversion, construction and release costs. Keep error and duplicate-key checks on projected inputs. |

The 64-entry Set regression repeated in both run orders. The linked
insertion helper has no extra operations. Separate call-site placement
from table allocation and growth before changing either.
The [Music measurements](native-integration-results.md#music-command-latency)
isolate console ordering from the queue check and frame preparation.
Preserve reaction order and bound time between frames. No scheduler
or FreeRTOS configuration changed.
The driver counts missed descriptor refills during playback and logs
them when a stream drains. A true end-to-end audio claim still needs
that count from a playback run and a separate physical latency measurement.

### Combined NG8 and NG4 checkpoint (2026-12-20)

[Combined NG8 and NG4 results](native-integration-results.md#ng8-and-ng4-combined-implementation) supersede the earlier checkpoints.
Keep `8e28d194c`. Native resume dispatch, bounded frame transfer, scalar
callbacks, generator and iterator lowering, and deadline-aware ready
continuation admission are integrated. The checkpoint FIFO merges three
job sources while their owners keep the payloads. The compiler can
remove a private scalar completion when the caller and scheduler prove
exclusive use. Other paths keep a real Promise and ordered owner storage
where identity, ownership or timing can be observed. Inline, sparse,
packed and transferable dense storage coexist. There is no claim that
every call is allocation-free.

The user accepts a useful implementation without requiring all original
cycle limits for this checkpoint. Keep the measurements and the red
timing result. Focus any further async tuning on short streams, the
second warm iteration, the first round and child suspension. No changes
to FreeRTOS, the allocator or the IRAM policy. Final workspace testing
remains at NG10.

### Earlier NG8 hardware results (2026-12-20)

The [ready-call comparison](native-integration-results.md#ng8-ready-calls-on-es3c28p)
shows a large improvement for inlined scalar calls. The [first
suspension measurements](native-integration-results.md#ng8-continuation-timing-on-es3c28p)
separate frame storage and scheduler work from platform waits.
All five NG8 targets remain open. Track initial latency, sustained
throughput and nested suspension separately. Prioritize the cost of
saving and restoring private child state. Keep the production await
path in flash and retain the normal platform scheduler.

### NG3 hardware results (2026-12-18)

Session 53 verified the [core NG3 paths and control trials](native-integration-results.md#ng3-on-es3c28p)
on the ES3C28P. Keep two layers of evidence separate. All six original
cycle limits passed. The current kit requires faster Map and generator
loops. The changing-input stack, string and clock cases also remain
above their wave 2 limits. Do not issue an integrated approval.

1. Prove the exact type and lifetime of captured scalar reads. Forward
   calculated push values only when receiver identity, temporary reads,
   roots, quota checks and checkpoint invalidation remain correct.
2. Use that proof for changing string indexes. Keep the existing
   native string comparison. Specialize the deadline argument when
   its width is known and retain the checked path otherwise.
3. Keep the strict 25-cycle Map and 16-cycle generator limits with
   the NG7 and NG8 work. Recheck first-round async costs with NG4.
   Do not average them into the sustained throughput result.

### Native handoff and loop reuse

The [paired ES3C28P check](native-integration-results.md#public-cursors-and-nested-awaits-on-225600929)
met both NG5 timing goals. The [follow-up](native-integration-results.md#focused-follow-up-on-3ecdda04d)
met the 256-key goal and cleared the short await regression.
The [fused cursor check](native-integration-results.md#first-cursor-projection-on-3ad9b0f91)
cleared the eight-key regression. Keep the measured 256-key case
as a control while reducing small-table setup and mutation costs.
[Session 49](native-integration-results.md#reserved-integer-rows-on-1e3625297)
improved insertion and repeated small lookups. [Session 50](native-integration-results.md#ng7-cycle-targets-on-a9ce86673)
includes both follow-ups and shows the 13 open NG7 cycle limits.
Keep the two passing cases as controls. See the [live handoff](checkpoints.md#live-handoff-for-ng7)
for the next experiment and remaining workload checks.
The common GC changes still need full coverage before promotion.

### Follow-up measurement on dev_pending

The [focused ES3C28P comparison](native-integration-results.md#table-and-continuation-measurements-on-d6622d318)
on `d6622d318` removed the eight-entry Set regression. Four of 38 timing
requirements passed. The next priorities are initial async handoff,
Map cursor setup and the unresolved [stage targets](native-integration-results.md#unmet-targets-on-d6622d318).
Keep the full ownership and memory run below as separate evidence.

The [local changes](changes.md#follow-up-on-dev_pending) address short Set
construction, i32 inserts, record materialization, mixed ready awaits, text
and JSON validation, GC scans and collection dependency selection. Keep
device measurements separate from compiler and host tests. None of these
source changes alone satisfies a timing requirement.

### Integration measurements on 99e3ece48

The third [paired comparison](native-integration-results.md) reached
`99e3ece48` against control `1dec344fc`. Four of 38 stage timing requirements
passed. The workload-weighted estimate is 3.704× historical C time
against a target of 2.5×. Small Set construction regressed and async
remains near the control. The status below tracks cumulative implementation.
Use the measured results and remaining work in the report for planning.

For D7, require the same multi-read loan after scalar setup in the
isolated host and the device emitter. Validate a fourth independent
checksum each round. Exercise the packed-page counters through a separate
sanitized test harness. A timing failure still blocks promotion.

### Implementation coverage

The local dev_pending series covers scalar inputs in private calls, multi-read
receiver loans behind D7, compact array storage, ordered cursors, immediate
and suspended async frames, generated integer formatting, nested JSON field
projection, string operation selection and acyclic descriptor proofs.
The [integration log](changes.md#integration-on-dev_pending) distinguishes
the focused checks from the integrated comparison. All unconfirmed
targets remain open.

### UVM40 verification checkpoint on 2026-12-17

[Device results and open gates](uvm40-board-check.md) supersede the implementation-only status below. Production reads UVM40 with AOT ABI 10. NG1 remains the accepted starting point, NG2 retains the ESP-IDF heap and NG3–NG10 still have open measurements or implementation work.

| Stage | Verified in this batch | Outstanding |
|---|---|---|
| NG3–NG5 | Clock and string lowering, direct list and byte windows, and linked helper counts. Flash and IRAM await images ran on the board. | Keep exact checkpoints and PC reporting. String concatenation, the cold async cost, full application placement evidence and remaining dynamic string tables still need work. |
| NG6 | Scalar field paths, inheritance and class identity checks, and the escaping fixture have host coverage. The board measures both local and escaping records. | Escaping fields, reference-bearing records and captures still use managed storage in some paths. Broaden direct typed calls and prove lifetimes before moving additional records onto the stack. |
| NG7 | Numeric list lanes, compact table growth and direct cursor paths ran with mutation, quota and alias checks. | The first few insertions and public cursor setup remain expensive. Recover the eight-entry times. Improve array indexing, mapping and ordered iteration against their cycle limits. |
| NG8 | Native states, owner-preserving frame layouts and typed reactions ran on the host. The board measured both storage decisions and real suspensions. | See the combined report for remaining cycle misses, dense layouts and observable completion costs. |
| NG9 | Ordered generated readers include optional scalars. Projection and complete validation are independently checked. | General and nested schemas still need fallback. Trace untyped payload regressions and reduce copies while retaining UTF-16 accounting. |
| NG10 | Shadow counts, ASan, mutation checks, linked symbols, panic attribution, ownership probes and Display restore were checked. | The combined performance gate withheld device approval. Broader ownership elimination, cycle proofs, code-size reduction, reference builds and offline application comparisons remain open. Keep production D7 off. |

### UVM39 default decision

The user approved activating UVM39 before the original wave 3 switch. Rebuild older packages from source. This supersedes the opt-in preview and separate SDK requirements below. The cutover is independent of performance acceptance. Complete the remaining numeric reference matrix, editor integration, migration of old source fixtures and independent verifier checks as applicable. Keep the combined wave 2 hardware comparison, the later numeric board comparisons and the full NG10 suite as separate gates.


On 2026-12-14 the remaining native work was reordered into the stages NG1 to NG10 of the
[native-gap analysis](native-gap-analysis.md#5-the-final-plan). The reason is the
board-measured gap to C and C++. Over 59 benchmark cases on the ES3C28P, fixed SilicTS
firmware is a median 14.4x and a geometric mean 18.3x slower than optimized C (measured,
[section 2.2](native-gap-analysis.md#22-silicts-against-c-and-c-per-case-measured)).
The external review of 2026-12-14 is incorporated: its requirements below are binding
and take precedence over the analysis where they differ.

The S2a to S5 sections stay as the record of what those stages delivered and as the
source of the original requirements. The [traceability table](#where-the-s2a-to-s5-work-now-lives)
assigns every open item to an NG stage or to the continuous S2d work. Nothing was dropped.
Efforts, board gates and expected effects (est.) for each stage are in
[the analysis](native-gap-analysis.md#5-the-final-plan).

| Stage | Content | Implementation status through 2026-12-18 | Main original work it carries |
|---|---|---|---|
| NG1 | Integer loop nests in the AOT. Complete compile-time proof where possible, a guarded integer version selected at the preheader only where proof is insufficient. Changes AGENTS.md (one body per registration, the permitted internal functions, the full-test sentence) and adds an integer-loop section to the AOT ABI v9 document. | Accepted on local `dev` after the [ES3C28P checks](design/wave1-es3c28p.md#ng1-alone). Main 0.3903, extended 0.9581, async 1.0038 (identical code). Guarded simple boxed fills now keep one loop. Track the 1 KiB raw JSON placement cost and the remaining cycle gaps. After N1 the integer versions serve `f64` code and JavaScript libraries. | Packed loop and overflow candidates; bounds hoisting across stable windows |
| NG2 | Map and Set capacity growth on the ESP-IDF system heap | [D2 revised on 2026-12-15](design/ng2-system-heap.md). Retire the custom allocator. The [isolated comparison](changes.md#map-and-set-growth-on-its-own-2026-12-23) ran on 2026-12-23 in both orders. The extended suite takes 0.894 of the time and peak internal RAM rises by at most 1 KB. Accepted. | Container growth and short-lived memory peaks |
| NG3 | Kernel-path trims and codegen hygiene: collector polls, checkpoint cadence, `i64` clock, string-equality fast path, `strictfp`, cold traps, position-record alias scope. M1.4 requires measurements before changing the position rule. | Verified the measured cursor PC change, six original speed gates, exact counts, worker and control probes in [session 53](#ng3-hardware-results-2026-12-18). Changing inputs and two integrated limits remain open. See the [revised scope](design/numeric/waves.md#33-ng3). | Size-audit M1.1 for scalars, M1.3 and M1.4 |
| NG4 | Ready awaits and scheduler bookkeeping | [Combined NG8 and NG4 results](native-integration-results.md#ng8-and-ng4-combined-implementation). Reset, watchdog, offline worker, UI and muted Music checks ran. Warm and short stream regressions, four cycle goals and PCM underrun visibility remain open. | S4 suspension and microtask order |
| NG5 | One documented `repr(C)` object model and native strings. AOT ABI v10: a new specification, and the AGENTS.md references to ABI v9 and to unexposed managed-value layouts change (decision D5). | String and literal projections and checked view windows ported. Board timing and the scope of remaining dynamic tables are open. | S2a header layout and the unified heap; string joins; literal-union ordinals; composite constant tables |
| N1 | Machine numeric types instead of `number` (decision D8). UVM39, a new AOT ABI version if an entry changes, `docs/numeric-types.md`, and the AGENTS.md changes listed in the [migration plan](design/numeric/migration.md). | N1 shipped locally as UVM39. NG6 moves the compiler, AOT and simulator to UVM40 with ABI v10. See the [switch decision](#uvm39-default-decision) for remaining gates. | Packed loop and overflow candidates on typed values; bounds hoisting across stable windows |
| NG6 | Native records: classes, object literals, interfaces, errors, closures and cells; stack allocation of nonescaping records. A UVM40 typed section: a new package specification, `CURRENT_PACKAGE_VERSION` and the AGENTS.md sentences that pin UVM38. | UVM40 record provenance, local scalar replacement and mixed-class proofs in implementation. Verify escaping records, callbacks, lifetime and dispatch. | S2a, S3a and S3b, including the escaping mixed-record fixture as its parity gate; S5 stack allocation |
| NG7 | Lists in the width of their declared element type first, then typed Map and Set | Typed list lanes, ordered word tables, selected cursor loops and growth proofs in implementation. Verify mutation, widening and quota parity. | S2c |
| NG8 | Async functions and generators as native state machines | [Combined NG8 and NG4 results](native-integration-results.md#ng8-and-ng4-combined-implementation). Verified state dispatch, private frame placement, typed reactions, iterator order, cancellation and rejection. Five cycle goals remain open. | S4 |
| NG9 | JSON scanner and generated codecs | Shared scanner, ordered readers, projection masks and direct encoding in implementation. Verify validation, duplicate keys, quotas and benchmark outcomes. | S2b |
| NG10 | Ownership elision, collector omission by one whole-program proof (`points-to-v1`), kernel slimming, final link audit, the single full test run and the full board matrix. | D7 approved with gates. Collector and ownership proofs, fixed metadata, panic codes and helper inventory in implementation. Safety checks, linked audit and board parity remain open. | S3a cleanup ladders and last-use rules; S5 remaining startup metadata with generated statics, host panic mapping and cycle candidates; the final S2d audit |
| S2d (continuous) | Linked-image removals from the local size audit `out/size-audit/removal-plan.md` (mechanisms M1 to M6) | M2.1–M2.8, M3.1–M3.4, M4.1, M5.2 (the C++ runtime is now inferred from C-only driver sources), M5.3, M5.4, M1.5 with M5.5, and M6.1 are implemented and committed (`a9794e9fe`). The final verification on 2026-12-14 passed. It covered focused tests, the 11-image linked audit (each image 2.7% to 16.8% smaller), and the board A/B: geometric means were 0.945 for main, 0.948 for extended and 0.901 for async, and round time improved. It also covered the merge-gate checks for M2.2 and M2.3 ([changes](changes.md#s2d-linked-image-removals)). Remaining: M4.2, M4.3, M5.1 (station-only Wi-Fi) and M6.2/M6.3 (pending the user's release-profile decision), plus the M3.5 candidate. M1.1 to M1.4 move to NG3 and NG6. The merge gate's checks of the M2.2 control word and of instruction-count parity with accounting enabled ([analysis](native-gap-analysis.md#s2d-alongside-the-ng-stages)) passed on test-mode firmware, desktop AOT and the interpreter. Profiling firmware has no console command that reports the count. | The S2d checklist item and the package-driven selection gaps in [item 11](#11-other-planned-work) |

**Wave 2 progress, 2026-12-16.** UVM38 and native ABI 10 are active. The offline speed builds reduced static helper sites in both pinned images, with larger application binaries. The [local handoff](checkpoints.md#local-progress-on-2026-12-16) lists the exact counts, private numeric work, diagnostic images and remaining gates. Use the combined ES3C28P session to measure performance, RAM and stack.

**Order.** Keep the accepted NG1 system-heap base. Table growth is independent. NG3 follows the `fixed-no-*` work (size-audit
M2.1–M2.3 and M2.5). Step 1 of the [escaping mixed-record fixture](#first-change-together-for-s2a-and-s3a)
(the test and its current-IR baseline) lands before NG5 starts, so that the fixture
gates every stage from NG5. NG5 precedes NG6 because records need string fields. NG7
follows NG6 because Map and Set carry little weight in the real applications; within
NG7, number lists come first. NG8 and NG9 build on NG6 records. The S2d removals
continue alongside every stage, and NG10 runs the final linked-image audit.

**Batched waves (user, 2026-12-14; revised 2026-12-15 for decision D8).** To shorten calendar time, the remaining stages run
in waves instead of strictly one after another. The stages inside a wave are implemented in parallel worktrees by at most
three implementers, with file ownership assigned up front and focused host tests only. Every stage still gets its own
independent review; correctness is never traded for time. A review that did not finish does not count as passed. A stage
enters the wave's integration branch only after its host gates pass; a stage that fails is held back without blocking the
others. Each wave then has **one board session** on the ES3C28P (COM46), normally overnight, which satisfies gate rule 3 for
every stage in it. When a case regresses, images built from the integration branch's per-stage merge commits attribute it to
a stage; only that case is bisected. The previous wave's candidate is the next wave's control, after a short drift check. On
office days COM8 may run non-GUI pre-checks; the wave's official A/B stays on the ES3C28P. Decisions are asked one wave
ahead.

N1 removes `number` (decision D8), so counters and indexes become integers by type. Work that only proves integer facts
about `number` is therefore not started: the mixed and partial loop versions, the clock and pair facts, and the direct loads
inside guarded loop copies that were planned as NG1 follow-ups. Their reusable parts move into N1. N1's front end and its
package format run beside NG3 to NG5 in wave 2, and the rest of N1 is wave 3 with its own session, so that a regression can
be attributed to the change of types and not to NG6 or NG7.

| Wave | Stages | Decisions |
|---|---|---|
| 1 | NG1 accepted on local dev. The pool is retired. Table growth was measured separately on 2026-12-23 and accepted. | D1, revised D2 |
| 2 | NG3, NG4 and NG5 steps A to D (the escaping mixed-record fixture lands first). The user deferred T1 and its dependent link cache. Compiler speed work is outside the critical path. Keep all correctness, optimization and board checks. In parallel, N1 steps 0 to 5, 7a and 8: reference kit, rules, declarations, checker, range warnings, generated SDK copy, and the UVM39 format behind an internal switch. | D3, D4, D5 |
| 3 | The rest of N1: runtime, lowering, AOT operations and range proofs, fast paths and dense lists for native kinds, loop blocks, the change of all sources, the editor plugin, and removal of dead paths. With it NG5-F (buffer and view headers) and direct typed-array, Buffer and DataView loads. The loops of `level()`, `pcmLevel`, `stepped-int16-sum` and `byte-scan` are gated here. | D8 |
| 4 | NG6 (UVM40), then NG7: lists in the width of their element type, typed Map and Set after native records; NG5-E and NG5-G. | D6 |
| 5 | NG8 and NG9 | none |
| 6 | NG10, the isolated Map and Set growth check (done on 2026-12-23), then the single full test run and the full board matrix | D7: evaluated, stays off |

The reasons and the merge order are in [waves.md](design/numeric/waves.md).

Priorities for every wave, from the user: correctness, then execution performance, then
RAM, then flash. Remove runtime overhead through compile-time proofs, not by dropping
checks.

**AGENTS.md and specifications.** Several stages change rules that AGENTS.md states for
the current code: NG1 (one body per registration and its permitted internal functions;
the full-test sentence), NG3 (M1.4 and the PC store before every effectful helper), NG5
(AOT ABI v9 references; unexposed managed-value layouts, decision D5), N1 (number rules, UVM39 and
`CURRENT_PACKAGE_VERSION`), NG6 (UVM40) and NG10 (the whole-program collector
proof; drop elision, decision D7). Each stage changes AGENTS.md and the specifications
in the same change as its code ([rule 7 of section 6](#6-the-typed-native-route-p-s1a-s1c-s2a-s2d-s3as3b-s4-s5));
the analysis lists the exact sentences under each stage.

### Native layout correction (2026-12-16)

The runtime layout check found that the desktop heap record already has three
pointer words. Its slot stride is 32 bytes. Encode the actual width in the
target fingerprint to avoid a new heap indirection. Keep 16 bytes on ESP32-S3
without BigInt and 24 with it. Rebuild typed artifacts from their packages.

### Deferred collection idea

On 2026-12-16 the user put a growable vector API on hold. It is outside
the NG10 work and has no scheduled implementation. The original idea
was a segmented collection for numeric data. Rust's
[`Vec<T>`](https://doc.rust-lang.org/std/vec/struct.Vec.html) stores elements
contiguously. The proposed collection would use a table of fixed-size packed
blocks. Growing it could allocate a block without copying earlier elements.
SilicTS continues to use fixed, contiguous `PackedArray<T>` storage.

### Principles for the NG stages

- **Start with established implementations.** Prefer standard Rust containers,
  platform services and proven C++ or Rust techniques that fit SilicTS semantics.
  Identify the measured cost before introducing custom machinery. Check correctness
  and compare target performance, RAM and flash against the standard approach
  before enabling a replacement on dev.

- **Proof first.** Guarded or managed execution is never the permanent solution for an
  operation the compiler can prove statically. Prefer complete compile-time proof and
  emit a guard only where the proof is insufficient. Do not duplicate code, such as a
  loop, when a proof makes one version enough.
- **Native in firmware.** Every version of a function in fixed firmware is native code
  with the observable behaviour of the checked interpreter: values, errors and their
  order, trap PCs, quotas, cleanup, and instruction charges wherever a host can read
  them. Firmware performance does not depend on the interpreter's implementation
  constraints.
- **Nothing dropped.** An item leaves the [traceability table](#where-the-s2a-to-s5-work-now-lives)
  only when its stage has checked both its behaviour and its generated code.
- **Gates.** Judge every stage by the [gate rules](#gate-rules).
- **Tests.** Run the focused tests of each stage, with `UVM_REQUIRE_LLVM=1` and one
  AOT-heavy suite at a time. The full `npm.cmd test` and `cargo test --workspace` run
  once, at the end of the NG sequence (NG10). The user ordered this single run for the
  NG sequence. It departs from the AGENTS.md sentence "Run `npm test` and
  `cargo test --workspace` for changes crossing the compiler/runtime boundary", which
  NG5 and NG6 would otherwise trigger; NG1's AGENTS.md update amends that sentence to
  name the single end-of-sequence run for staged native work.
- **Traceability.** Each stage carries every row the [traceability table](#where-the-s2a-to-s5-work-now-lives)
  assigns to it, whether or not the analysis's stage section names it.
- **Priority.** Execution speed, then RAM, then flash.

### Requirements from the external review

The review of 2026-12-14 adds these requirements. They are binding. The analysis
records where each point changed it in its [external review](native-gap-analysis.md#external-review-2026-12-14)
section.

**NG1: integer loops.**
- Prefer completely compile-time-proven integer execution. When the proof is complete,
  emit only the integer loop. Generate a guarded integer version next to the binary64
  loop only when static proof is insufficient. Do not duplicate a loop unnecessarily.
- The trip count in [section 6.3 of the analysis](native-gap-analysis.md#63-the-preheader-guard)
  was corrected on 2026-12-14, and the implementation must use the corrected form. The
  formula first given there, `max(0, ceil((bound − init) / step))`, gave zero
  iterations for `for (let i = 0; i <= 0; i++)`, which executes once. An inclusive
  test also counts the bound itself. [`aot/src/integer.rs`](../../aot/src/integer.rs)
  already does this: it rounds the distance `bound + inclusive − offset − begin` up by
  the step.
- Prove inclusive boundaries, descending loops, conditional increments, that a `!==`
  exit is reached, overflow of nested trip-count products and of every multiplication,
  the final induction update after the last iteration, and every arithmetic
  intermediate.
- Reuse the existing analysis in `aot/src/integer.rs`, particularly lines 325–358 at
  `4908aadab`: the trip count, the affine header ranges, and the check that every affine
  intermediate stays within ±(2^53 − 1).
- Decision D1 is accepted provided both versions remain genuinely native and preserve
  observable behaviour.

**NG2 storage policy, revised 2026-12-15.**
- Use ESP-IDF's system heap via the default toolchain allocator. Let that
  allocator satisfy Rust layout alignment. Preserve the board's existing
  internal RAM and PSRAM policy. No SilicTS slab allocator, replacement
  global allocator, pool-specific startup hooks or reserved pool budget.
- Geometric Map and Set growth is appropriate. Preserve logical quotas, allocation-failure
  semantics and physical RAM limits. Run the standalone growth comparison in wave 6
  immediately before the combined tests. Keep normal collection correctness tests
  with the stages that change their behavior, including NG7.
- Validate cross-thread allocation and release, PSRAM placement, fragmentation and
  long-running memory stability.

**NG3 and NG4: runtime and async.**
- Preserve observable microtask ordering. An empty microtask queue alone does not prove
  that removing an asynchronous boundary is safe.
- Verify the new Xtensa inline atomic loads in `runtime/src/system.rs` (size-audit M2.2)
  under dual-core cancellation, watchdog expiry, worker failure and PSRAM workloads.
- The in-progress S2d work (size-audit M2.3, `fixed-no-instruction-count`) adds an
  option for production firmware to omit instruction accounting. Verify
  instruction-count parity with that instrumentation enabled.
- Both checks are part of the S2d merge gate that lands M2.2 and M2.3; if they cannot
  run first, those two items are held back until they do. NG3 repeats them after its
  own checkpoint and charge changes.

**NG5 to NG10: native architecture.**
- The documented native object ABI is the direction. Keep firmware performance
  independent of interpreter implementation constraints.
- Preserve the original S2a/S3a escaping-record fixture and its negative cases,
  inherited dispatch, exceptional cleanup and the ownership proofs.
- Retain the remaining S3b typed callback shims, mutable capture specialization, S5 stack
  allocation, immutable startup tables and host panic mapping. The
  [traceability table](#where-the-s2a-to-s5-work-now-lives) gives each one a stage.
- Do not treat guarded or managed execution as the permanent solution for a statically
  provable operation.

**S2d: firmware pruning.**
- Review the unconditional IPv6 exclusion (M3.1) and the LVGL format and grid exclusions
  (M3.2, M3.3) for third-party native libraries. An exclusion must not remove a feature
  that a linked native library needs.
- Check `platforms/lvgl/src/lib.rs`: control-dependent tests were registered even when
  the `native-controls` feature is disabled.
- Status: both points are addressed in the uncommitted S2d change (`platformNeeds`
  declarations with `PLATFORM_NEEDS` in `compiler/libraries.mjs`, the
  `sdkconfig.ipv4-only.defaults` overlay, `UVM_LVGL_*` macros in `lv_conf.h`, and
  `native-controls` gates on the control, video, incremental and viewport tests). The
  final verification on 2026-12-14 checked them with:
  - paired fixture builds;
  - a real-link positive control;
  - `uvm-lvgl` tested with the feature on (81 + 4 + 1) and off (34 + 4 + 0).

  No image has yet been linked with a real native library that declares IPv6 or grid.

**Performance acceptance.** Folded into the [gate rules](#gate-rules): separate C,
C++ (integer counters) and C++ (`double` counters) comparisons; changing inputs and
realistic workloads alongside synthetic cases; small absolute changes within noise
accepted; no significant regression in a frequently executed operation hidden by a
suite-wide gain; speed, then RAM, then flash. Every outstanding original requirement
stays traceable in this roadmap and in [NEXT.md](NEXT.md); the original S2c rule that
first use is measured separately from sustained throughput is [gate rule 7](#gate-rules).

### Where the S2a to S5 work now lives

Sources: the [stage table](#remaining-work-from-s2a-to-s5) (limits column), the
[first change for S2a and S3a](#first-change-together-for-s2a-and-s3a), the
[remaining implementation](#remaining-implementation-in-dependency-order),
the [acceptance rules](#acceptance-for-the-combined-change), the
[candidates to measure](#candidates-to-measure-next), the section 4 to 11 status
notes and the local size audit. "Constraint" means the rule applies to every stage
that touches the area.

| Original item | Source | Now carried by |
|---|---|---|
| Escaping mixed numeric and string record kept native across a call: an alias to the original, one of two instances selected through a base-typed parameter, a reassigned input, then a read of the returned field; an inherited method, a real override, `super`, a throwing exit through `finally`, and a caller that catches and reuses the alias | First change, step 1 | **Step 1 before NG5; NG6 parity gate.** The fixture and its current IR (step 1, no lowering change) must be recorded before NG5 starts, so that its assertions gate every stage from NG5. NG6 then passes it with native records (steps 2–4). [NEXT.md](checkpoints.md#ng6-parity-gate-the-escaping-mixed-record-fixture) keeps it visible. |
| Negative cases: an intervening mutation and a reentrant callback | First change, step 1 | NG6 parity gate, with the fixture |
| Layout, actual receiver and owner proved at every incoming edge; a stable descriptor; one object identity across calls; each new result rule derived independently in `compiler/types.mjs` and `runtime/src/typed/verify.rs` | First change, step 2 | NG6 (`Rep::Record`, derived independently on both sides) |
| Borrowed reference carried in LLVM SSA across a synchronous call; ownership transferred only where the source dies; cleanup on normal and exceptional exits; owners kept across possible invalidation | First change, step 3 | NG6 (inline counting, exceptional cleanup, ownership proofs); NG10 (borrow inference and drop elision, decision D7) |
| `compareTyped` across the checked interpreter, fixed AOT and budgeted AOT, with a `--legacy-lowering` ABI v8 control; a fixed-offset load and a correctly dispatched call; the frames, moves and retain/release calls that disappeared; identity, one evaluation per accessor, release order, quota traps, failure PC and instruction charges; heap, quota and stack cases | First change, step 4 | NG6 acceptance |
| Sanitizer coverage beyond the five generated loads, to Rust-side storage and teardown | First change, step 4; S3a limits | NG6 (record storage and teardown); NG10 (AddressSanitizer gates elision) |
| Shared typed descriptors for escaping mixed, optional, private and traced fields, module statics and errors; storage for escaping instances | Checklist S2a; S2a limits | NG6 |
| Header size and alignment on 32-bit targets; the original unified heap | Checklist S2a; S2a limits | NG5 (documented object header with static asserts, one model for both executors); NG6 (record layouts) |
| ID-range `instanceof` for proven hierarchies; inherited dispatch | Checklist S2a | NG6 (class-ID ranges and the generalized class planners) |
| Open receiver sets through native virtual or interface slots; writable entries, and writable decorated dispatch tables, where decorators require them | Checklist S2a; S2a limits | NG6 |
| Overrides, construction effects, observable identity, decorations and dynamic keys preserved beyond the bounded receiver proofs | Checklist S2a; S2a limits | Constraint for NG6. Families with dynamic keys, `delete`, enumeration or incomplete type flow stay on `record_dict` or `Value` until NG6 covers them. |
| Ordered dictionaries beyond typed JSON; specialized dictionaries for other sources | Checklist S2a; S2a limits | NG6 (dictionary fallback families); NG7 (typed Map and Set tables) |
| Native argument and return conventions; branch joins; size-audit M1.2 (native calling convention) | Checklist S3a; size audit | NG6 |
| Inline reference counting across all value types | Checklist S3a; S3a limits | NG5 (refcount fast path in the prelude); NG6 (every copy and drop of a record) |
| Per-function cleanup on throws and panics | Checklist S3a | NG6 (every record released on every exit); NG10 (shared cleanup ladders) |
| The verifier's last-use rules applied consistently; full SSA lifetimes | Checklist S3a; S3a limits | NG10 (drop placement derived from the checked program) |
| Allocation measured separately from dispatch, including mixed record allocation | Checklist S3a; candidate 4 | NG6 controls (escaping record, interface dispatch, bytes per object) |
| Large or widely shared bodies kept as native calls; selective inlining | Checklist S3a; [native-access clarification](#native-access-and-inlining-acceptance-clarification-user-2026-12-11) | Constraint for every stage |
| Depth, polls and worker stack planning rechecked; opcode 55 charged once while it cannot reenter | Checklist S3a | Constraint for every stage that changes frames (NG1, NG6, NG8). Reentry for opcode 55 needs a matching stack-graph change. |
| Reentry and suspension that need managed owners | S3a limits | NG6 (reentry); NG8 (suspension) |
| Rust instrumentation and per-thread stack measurements | S3a limits | NG6 (stack recheck with records); NG10 (full board matrix with per-thread headroom) |
| Multiple captures, mutable shared cells and escaping closures; **mutable capture specialization** | Checklist S3b; S3b limits | NG6. Closures become records first; mutable capture specialization follows within NG6, after the Music latency check of candidate 2. |
| **Typed callback shims**: typed ABI2 entries for timer, GPIO, UI and data callbacks; arbitrary event callbacks | Checklist S3b; S3b limits | NG6 (typed entries that take record captures). The existing shims stay until then. |
| Typed entries for Promise reactions | Checklist S3b | NG8 |
| Per-iteration captures, nested invocation, suspension, reset and disposal; separate closure identities; bounded owner-local frame reuse; no duplicated large mappers | Checklist S3b; S3b limits | NG6 tests and constraints; suspension cases again in NG8 |
| Sparse typed frames and typed Promise results for escaping async functions, custom iterators and delegated generators | Checklist S4 | NG8 |
| No iterator-result allocation where it is unobservable | Checklist S4 | NG8 (generators); NG7 (collection iterators) |
| True suspension, peer microtasks, cancellation, rejection, `finally` and iterator-close precedence; delegation, observable completion and accessors | Checklist S4; S4 limits | NG4 (ready paths) and NG8 (state machines), with microtask-order traces equal to Node |
| Async work kept separate from real threads | Checklist S4 | Constraint for NG4 and NG8 |
| Live Voice Assistant and Echo Bot tests | S4 limits | Only with the user present; outside NG10's offline matrix |
| Projection for more multi-use results, unions and known subsets of open keys; dictionaries, dynamic keys and observed whole results | Checklist S2b; S2b limits | NG9 (generated decoders reuse the projection plans) |
| Skipped values, numeric ranges, duplicate error priority, key order and array positions validated; full values kept when observed; both sides of the eight-key dictionary threshold | Checklist S2b; S2b limits | Constraint for NG9 |
| Whole-result allocation, larger service inputs and changing payloads under memory pressure | Checklist S2b; S2b limits | NG9 controls (changing inputs and realistic payloads) |
| Selective typed JSON with changing sizes and partial payloads; full validation, first-error parity and escape analysis; the 512-byte spare measured under memory pressure before its bound changes | Candidate 1 | NG9 |
| Dense native lists and packed transforms, including callbacks and overlapping aliases | Checklist S2c | NG7 (number-list element kinds first) |
| Bounds and backing checks hoisted only across stable windows | Checklist S2c | NG1 (read-only windows inside versioned nests); NG7 |
| Map reads and observable iterator results | Checklist S2c | NG7 |
| Dynamic string joins | Checklist S2c | NG5 (exact-size concatenation, in-place append, string-builder control) |
| Growth, insertion order, mutation, reentry and moving storage | Checklist S2c; S2c limits | NG2 (geometric growth); NG7 |
| First use measured separately from sustained throughput | Checklist S2c; S2c limits | [Gate rule 7](#gate-rules), every stage |
| Packed loops with the short mixed-width control: first checked access, a shared allocation against independent buffers, a shifted second input | Candidate 3 | NG1 (byte-scan and stepped `readInt16LE` controls); NG7. The first checked access is reported under gate rule 7. |
| A controlled `Uint8Array` throughput case in `examples/buffer` | Native-access clarification | NG7 |
| Map get at 256 entries 2.55% slower between `8aa138940` and `c7519a27e`, to be rechecked on the new baseline | Acceptance | Every extended-suite A/B from NG1 on; gated in NG7 (map-get-256) |
| Conditional length and alternating ready awaits; cancellation, exceptions, overflow and aliasing characterized separately | Candidate 4 | NG4 (ready awaits); NG1 (overflow and cancellation tests); NG6 (exceptions and aliasing) |
| Music private factory views: arithmetic separated from intentional async delays; queue latency and audio underruns during playback | Candidate 2 | NG6 (Music's private factory views as a realistic workload; the queue-latency and underrun check is the prerequisite of NG6's mutable capture specialization), with NG4 for the await part. NG2's parallel Music profile only replaces the static application weights. |
| Bounded per-owner size classes and larger allocator pools | Checklist S5 | Retired by revised D2. Use the ESP-IDF heap. |
| Short-lived PSRAM peaks that timed tests miss | S5 limits | NG2 validation (PSRAM placement, fragmentation, long-running stability) |
| **S5 stack allocation**: stack storage for addressable nonescaping records | Checklist S5; S5 limits; 6.12 escape analysis | NG6 (escape proof and stack placement on the record layouts; the worker stack planner changes in the same change) |
| Literal-union ordinals (`StrEnum`) | Checklist S5; 6.12 | NG5 |
| **Host panic mapping**: host panic symbols beyond the six typed traps and 32 fatal diagnostics | Checklist S5; S5 limits | NG10, with the final link audit. Related: S2d M6.2 (no location detail), pending the user's release-profile decision. |
| **Immutable startup tables**: remaining fixed widget, binding, resource and import metadata; composite constant tables; generated statics instead of fixed-image parsing | Checklist S5; S5 limits; 6.12 | NG5 (composite constant tables of immortal objects in flash); NG10 (remaining metadata and generated statics, after NG6 descriptors), measured with the S2d audit. An independent piece may land earlier as S2d work. |
| Mutable caches kept owner-local | Checklist S5 | Constraint for NG2, NG5 and NG9 |
| Cycle analysis that tracks only candidates; dropped references in mixed graphs | Checklist S5; [item 7](#7-hybrid-cycle-collection) | NG10 |
| Weak-reference semantics | Checklist S5; item 7 | [Open question 5](#open-questions-for-the-user-ask-do-not-guess), unchanged |
| Constructor effects, decorators, indirect registrations, inherited overrides and callback roots followed through the pruning checks | Checklist S2d | S2d, continuous |
| Optional LVGL formats, fonts, network roles, storage and hardware drivers audited in paired minimal and enabled builds; symbols, section sizes and assets checked in the linked image | Checklist S2d; item 11 selection gaps | S2d, continuous (size-audit M2 to M6); final audit in NG10 |
| Size-audit M1.1: native locals for proven values | Size audit | NG3 (scalar moves and boxing); NG6 (borrowed references) |
| Size-audit M1.3 (per-selector value-op entry points) and M1.4 (fewer position stores, optional, measured first) | Size audit | NG3 (M1.4 together with the position-record alias scope) |
| Size-audit M4.2: network tables in PSRAM, with an owner-turn board measurement | Size audit | S2d, continuous, validated together with NG2's PSRAM checks |
| Size-audit M4.3: dead `_svfiprintf_r` | Size audit | S2d, continuous |
| Size-audit M5.1: SoftAP off for station-only applications, using the M1.5 station-only operation | Size audit | S2d, continuous |
| Size-audit M6.2 (no location detail) and M6.3 (silent C assertions) | Size audit | S2d, pending the user's release-profile decision ([open questions 6 and 9](#open-questions-for-the-user-ask-do-not-guess)). M6.2 relates to NG10's host panic mapping. |
| Size-audit M3.5 (candidate only): `LV_COLOR_DEPTH 16` in firmware, halving opaque layer buffers and dropping the RGB888 blenders | Size audit | S2d, continuous, as a candidate: adopt only after Canvas2D (ThorVG), RGB565A8 and rendered pixels have been compared between firmware and simulator, because it changes intermediate blending precision |
| Size-audit M2.2 and M2.3 (control flags read inline; `fixed-no-instruction-count`) | Size audit; external review | S2d merge gate: the dual-core cancellation, watchdog, worker-failure and PSRAM board checks, and instruction-count parity with accounting enabled, run before they land, or the two items wait. They ran on 2026-12-14 and passed ([changes](changes.md#s2d-linked-image-removals)). Two parts are not covered by that run. First, the race between expiry and cancellation is a desktop unit test only, because the firmware watchdog is the hardware task watchdog and never sets the control word. Second, the control word itself was not placed in PSRAM. NG3 repeats both checks. |
| Review: IPv6 and LVGL format and grid exclusions made conditional for third-party native libraries | External review | S2d, with M3.1 to M3.3. Addressed in the uncommitted change (`platformNeeds`). Paired fixture tests and the positive control from the real link passed. No image has yet been linked with a real library that declares IPv6 or grid. |
| Review: control-dependent tests in `platforms/lvgl/src/lib.rs` registered only with the `native-controls` feature | External review | S2d. Addressed in the uncommitted change. `uvm-lvgl` passed its tests with the feature on (81 + 4 + 1) and off (34 + 4 + 0) on 2026-12-14. |
| Indirect entries, effectful initializers and open lookup that can be live; no negative proof for arbitrary native code or anonymous data | S2d limits | S2d, continuous; NG10 link audit |
| No shared interpreter execution helpers for supported language operations on the MCU, shown by IR and symbol evidence | [Native acceptance clarification](#native-acceptance-clarification-2026-12-11) | Each stage shows its removed helpers; NG10 link audit (fully native functions reference no `Value` operation helpers) |
| Compiler-side work where sound; fixed MCU paths free of interpreter dispatch; strict typing; `number` as binary64; wrapping fixed widths; `f32` rounding; signed zero and NaN; formats changed together across simulator, verifier, AOT, builder, specification and fixtures | Acceptance | Constraint for every stage |
| Responsiveness and audio underruns, then free internal RAM, peak PSRAM and per-thread stack headroom, then flash; unmeasured items reported | Acceptance | [Gate rules](#gate-rules), every stage |
| Live Wi-Fi association, remote HTTP and WebSocket traffic, and audio headroom with the radio active | [Item 4.2](#42-combined-board-check); [README](README.md#current-implementation-status) | Open. NG10's matrix is offline; a live run needs the user's configuration and agreement. |
| Automatic f4 selection and its RAM floor; Rust O2 for Voice Assistant | [Item 4.3](#43-f4-as-a-builder-setting) | Open questions 7 and 8, unchanged |
| Interim dynamic-path items #7a, lean INVOKE and #1b; deferred #1c lazy `room()` pruning | [Item 5](#5-phase-3b-the-next-dynamic-hot-path-wave-narrowed) | Open question 10, unchanged. The NG plan schedules none of them; NG3's room-check change touches #1c's area. |
| Optional interim item #12d, a fixed iterator-result shape | [Item 5](#5-phase-3b-the-next-dynamic-hot-path-wave-narrowed) | Not scheduled as an interim item: NG7 (collection iterators) and NG8 (generators) remove iterator-result allocation where it is unobservable, which supersedes it. Open question 10 applies if it is wanted earlier. |
| Console release stripping | Item 11 | Open question 6; decides M6.2 and M6.3 |
| Physical touch short taps, production profiling, Voice Assistant full duplex and PSRAM XIP | Item 11 | Unchanged, outside the NG plan |

## Remaining work from S2a to S5

Since 2026-12-14 the open items in this section are carried by the NG stages; the
[traceability table](#where-the-s2a-to-s5-work-now-lives) names the stage for each.
Keep this section as the record of what S2a to S5 delivered and of their original
requirements.

The ownership, numeric inference and specialization passes on `dev` extend all
eight stages below. The [extended measurements](es3c28p-typed-checks.md#extended-workloads-and-owner-jobs)
compare class, iterator, JSON and collection workloads on the same board.
The compiler and AOT pass specialize only uses they can prove. A dynamic receiver, callable reference or observable effect
can require code that one particular run never reaches. The final linked
image is the acceptance check for removal of unused firmware code and data.

[Current checkout](checkpoints.md#start-here-on-dev) · [completion checklist](#completion-checklist-for-s2a-to-s5) · [combined checks](changes.md#combined-native-path-verification)
· [paired device timings](es3c28p-typed-checks.md#paired-native-paths-on-es3c28p)
· [device measurements](es3c28p-typed-checks.md#ownership-and-specialization)
· [linked class audit](../firmware-size-audit.md#checking-reachability-in-the-linked-image).

| Stage | Implemented and checked | Limits of the proof and remaining work |
|---|---|---|
| S2a · classes and objects | [Private layouts](../../compiler/argument-layouts.mjs) store up to 64 mixed fields. [Class IDs](../../compiler/class-tags.mjs) select inherited overrides and test descendant ranges. Reassigned locals keep separate field versions. [Retained implementations](../../tests/retained-helpers.test.mjs) from unrelated class families can share an interface call. A budget limits expansion through inherited wrappers and repeated fixed-width mutations. [Fresh mixed records](../../tests/temporary-records.test.mjs) can disappear across a factory and its consumer. [64 local subclass operations](es3c28p-typed-checks.md#field-and-call-results) took 598 µs, down from 84,707. | Keep observable construction, identity, decorations and dynamic keys. Escaping instances still require storage. A [separate dictionary](../../runtime/src/record_dict.rs) covers typed JSON records. The original unified heap, writable decorated dispatch tables and specialized dictionaries for other sources remain open. |
| S2b · typed JSON | [Projection](../../tests/json-projection.test.mjs) follows immutable aliases, named fields and literal tuple or array indices. Object masks cover 256 fields, with a compact plan through 64. A required scalar can bypass all parent allocations through eligible destructuring and private helpers. Linked schema plans, aligned key scans and bounded decimal exponents reduce decoder work. Open-key records index existing entries and reuse the duplicate check when inserting. The decoder validates every value, including numbers in discarded arrays. [Eight nested reads](es3c28p-typed-checks.md#field-and-call-results) took 633 µs, down from 4,095. | Preserve index checks and each array position. Dictionaries, unions, dynamic keys and observed whole results can require full materialization. Measure larger service inputs under pressure. |
| S2c · sequences and collections | [Two-input maps](../../tests/view-mix-aot.test.mjs), packed transforms and seeded reductions use native loops with verified windows. Mixed widths, shared backing and [overlapping subviews](../../tests/view-overlap-aot.test.mjs) preserve read and write order. Stable cursor aliases avoid setup copies. Ordered numeric keys can omit a separate hash index. Proven dense scans share a window check. Direct Map and Set writes preserve growth limits. A [128-element map](es3c28p-typed-checks.md#sequence-results) took 734.5 µs, down from 6,086. | Moving storage, observable iterator results, reentry or mutation can require a fresh check. Measure sustained throughput separately from first use. |
| S2d · firmware dependencies | [The linked check](../firmware-size-audit.md#checking-reachability-in-the-linked-image) traces registration roots, scalar adapters and transitive calls. It catches disconnected cycles and unused class helpers. Pruning follows short-circuit flags, callbacks, overrides and named assignments through inherited and static setters. The compiler pairs inherited method bodies with their actual receivers at shared sites through eight classes. The builder independently omits unused callback storage, timer jobs, open-key JSON support and Promise reaction queues. [Mixed SDK](../../tests/firmware-pruning.test.mjs) and [collector](../memory-stability.md#proving-that-a-collector-can-be-omitted) checks cover optional modules. The [linked-image removals](changes.md#s2d-linked-image-removals) select the owner-turn paths, math groups, readers for absent sections, IPv6, LVGL formats, grid and controls, the C++ runtime and the TLS server role from the verified package. They shrank the 11 audit images by 2.7% to 16.8% and made all three board suites faster. | Indirect entries, effectful initializers and open lookup can be live. The symbol audit covers emitted code and selected helpers. It cannot prove a negative for arbitrary native code or anonymous data. |
| S3a · calls and references | [Borrowed arguments](../../tests/reference-calls.test.mjs), partial transfers and returned owners survive aliases, branch joins and exceptional exits. The compiler traces saved inputs independently of loans, follows control flow through eight calls within 512 blocks and tracks the actual catch binding on each edge. Proven scalar calls and bounded loops can stay native. [128 alternating inherited calls](es3c28p-typed-checks.md#native-accumulators-across-typed-reads) took 54 µs. | Reentry and suspension can need managed owners. Full SSA lifetimes, inline counting across all value types and cleanup ladders remain broader design work. [AddressSanitizer](../../tools/check-reference-asan.mjs) covers five generated loads. [Host teardown checks](../debugging-and-profiling.md#checking-release-on-the-host) cover reset and disposal. Rust instrumentation and per-thread stack measurements remain open. |
| S3b · closures and bindings | ABI2 shims use selected signatures. [Private callbacks](../../tests/local-arrows.test.mjs) can pass initialized outer cells directly or inline small updates. A single captured scalar fits in the callback itself. Widgets use direct inputs and compact event slots. Synchronous events, bindings and poll jobs can reuse up to 2 KiB of cleared owner-local storage. Poll jobs can borrow an existing callback buffer. Reset and disposal discard the spare. | Escaping callbacks need live cells. Shared mutable captures and arbitrary event callbacks still use managed entry points. Do not duplicate large mappers. |
| S4 · async and generators | [Stepped ranges](../../tests/iterator-generator-ranges.test.mjs) preserve argument order, waits and exits. Eligible filtered generators feed values and completion directly to async loops. Private awaits can retain buffers, typed records, collections and iterators in their existing owner. [Failures](../../tests/iterator-generator-cursors.test.mjs) respect close and rejection order. Sparse frames pack numeric slots, defer spills and cache direct byte charges. Copies survive resume only when both owners remain live across the relevant edges. [Eight yielded promises](es3c28p-typed-checks.md#sequence-results) took 1,634 µs, down from 12,181.5. | Delegation, observable completion, accessors and cancellation need protocol handling. Live Voice Assistant and Echo Bot tests require the owner. |
| S5 · memory and flash | Linked constants, state and function header rows, RegExp instructions and schema plans can live in flash. Retired scalar pages share the bounded owner pool. Private string choices can branch directly or use ordinals. Eligible ESP mixed records store a numeric word and traced slot inline. Batched weak cleanup still checks exact capacity before a limit failure. [The field and sequence images](es3c28p-typed-checks.md#local-fields-typed-json-and-async-iteration-on-es3c28p) saved 70,800 and 17,504 bytes with unchanged static internal RAM. Fixed firmware reads absent configuration sections with stubs that accept only the empty encoding, and it no longer embeds build-machine paths ([S2d](changes.md#s2d-linked-image-removals)). | Larger size-class pools, stack allocation for addressable records, composite constant tables and broader host panic mapping need separate proofs and measurements. Timed tests do not measure every short-lived PSRAM peak. |

### Completion checklist for S2a to S5

Start from [the published code checkpoint and focused commands](checkpoints.md#start-here-on-dev).
The table above records what works. The checklist below covers the gaps between
those proofs and the original goals in sections 6 to 10. Keep a case open until
both its behavior and its generated code have been checked.

#### First change together for S2a and S3a

Since 2026-12-14 this change is the parity gate of NG6, not the first task. Step 1 (the
fixture and its current IR, with no lowering change) must land before NG5 starts, so
that the fixture gates every stage from NG5. The fixture, its negative cases and steps
2 to 4 remain required; see [NEXT.md](checkpoints.md#ng6-parity-gate-the-escaping-mixed-record-fixture).

1. Extend [retained inheritance](../../tests/retained-inheritance-aot.test.mjs)
   and [reference calls](../../tests/reference-calls.test.mjs) with a mixed
   numeric and string record that escapes a private helper. Keep an alias to
   the original, select one of two instances through a base-typed parameter,
   reassign the input, then read the returned field. Exercise an inherited
   method, a real override, `super`, a throwing exit through `finally` and a
   caller that catches and reuses the alias. Add a negative case with an
   intervening mutation or reentrant callback. Establish the current IR and
   the expected result before changing lowering.
2. Trace [argument layouts](../../compiler/argument-layouts.mjs),
   [retained classes](../../compiler/retained-classes.mjs),
   [class IDs](../../compiler/class-tags.mjs) and
   [field selection](../../compiler/field-dispatch.mjs). Prove the layout,
   actual receiver and owner at every incoming edge. Give the escaping
   instance a stable descriptor. Keep the same object identity across calls.
   Independently derive each new result rule in [the compiler](../../compiler/types.mjs)
   and [the verifier](../../runtime/src/typed/verify.rs).
3. Use [liveness](../../runtime/src/typed/liveness.rs),
   [typed heap storage](../../runtime/src/typed/heap.rs),
   [reference lowering](../../aot/src/refs.rs) and
   [scalar reads](../../aot/src/scalar/refs.rs) to carry the borrowed reference
   in LLVM SSA across a synchronous call. Transfer ownership only where the
   source dies. Generate cleanup for normal and exceptional exits. Preserve
   owners across possible invalidation until a separate proof allows borrowing.
4. Use [compareTyped](../../tests/typed-executors.mjs) for the checked
   interpreter, fixed AOT and budgeted AOT on the same package. Its inspection
   callback receives fixed IR. Use `--legacy-lowering` separately for an ABI v8
   control if needed. Check for a fixed-offset load and a correctly dispatched
   call. Show which redundant frame, move and retain/release calls disappeared.
   Assert identity, one evaluation of each accessor, release order, quota traps,
   failure PC and instruction charges. Include [heap](../../tests/typed-heap-aot.test.mjs),
   [quota](../../tests/quota-parity.test.mjs) and
   [stack](../../tests/thread-stacks.test.mjs) cases. Expand sanitizer coverage
   beyond [the five generated loads](../../tools/check-reference-asan.mjs)
   to cover Rust-side storage and teardown.

#### Remaining implementation in dependency order

The NG stage that now carries each item is named in parentheses. Keep a box open until
that stage has checked the item's behaviour and generated code.

- [ ] **S2a — object storage and dispatch (NG5, NG6).** Extend shared typed descriptors
  to escaping mixed, optional, private and traced fields, module statics and
  errors. Check header size and alignment on 32-bit targets. Keep ID-range
  `instanceof` checks for proven hierarchies. For open receiver sets, use
  native virtual or interface slots where valid and writable entries where
  decorators require them. Preserve overrides, construction effects and dynamic
  keys beyond the current bounded receiver proofs. Extend
  [ordered dictionaries](../../runtime/src/record_dict.rs) beyond typed JSON
  where descriptor semantics permit.
- [ ] **S3a — calls and lifetime (NG6, NG10).** Generalize the first proof to native
  argument and return conventions, branch joins, inline reference counting
  and per-function cleanup on throws and panics. Apply the verifier's last-use
  rules consistently. Measure allocation separately from dispatch. Keep large
  or widely shared bodies as native calls. Recheck depth, polls and
  [worker stack planning](../../tools/firmware-thread-stacks.mjs). Opcode 55
  is charged once because it cannot reenter. Revisit that assumption if its
  behavior changes.
- [ ] **S2b — typed JSON (NG9).** Extend [projection](../../tests/json-projection.test.mjs)
  to more multi-use results, unions and known subsets of open keys. Measure
  whole-result allocation and changing service payloads under memory pressure.
  Validate skipped values, numeric ranges, duplicate error priority, key order
  and array positions. Keep full values when observed. Check both sides of
  the eight-key dictionary threshold.
- [ ] **S2c — sequences and collections (NG7; string joins NG5; stable windows also NG1).** Broaden dense native lists and
  [packed transforms](../../tests/view-mix-aot.test.mjs), including callbacks
  and overlapping aliases. Hoist bounds and backing checks only across stable
  windows. Optimize Map reads, observable iterator results and dynamic string
  joins. Check growth, insertion order, mutation and reentry. Separate first
  use from sustained throughput.
- [ ] **S3b — closures and bindings (NG6; Promise entries NG8).** Extend the single scalar capture to
  multiple captures, mutable shared cells and escaping closures. Broaden typed
  ABI2 entry shims for timer, GPIO, UI, data and Promise callbacks. Check
  per-iteration captures, nested invocation, suspension, reset and disposal.
  Retain separate closure identities and bound owner-local frame reuse.
- [x] **S4 — suspension (NG4, NG8), functional checkpoint.** Native
  resume states support typed and owner-bearing frames. Use the verified
  private route where eligible and preserve observable iterator results,
  rejections, cancellation and cleanup order. The performance limits and
  conditions for materialization are in the combined results above.
- [ ] **S5 — storage and startup (system heap, ordinals and composite constant tables NG5, stack storage NG6, remaining startup metadata, panic symbols and cycle candidates NG10, with S2d M6.2 related).** Evaluate stack storage for addressable
  nonescaping records, literal-union ordinals and host panic symbols. Move
  remaining fixed widget, binding, resource and import metadata to immutable
  tables where profitable. Keep mutable caches owner-local. Extend
  [cycle analysis](../memory-stability.md#proving-that-a-collector-can-be-omitted)
  to track candidates only, retaining deterministic release. Weak-reference
  semantics remain a separate API decision. S2d now gives fixed firmware stubs for
  absent configuration sections. Readers for sections that are present remain
  parsers, and generated statics remain NG10 work.
- [ ] **S2d — verify removal throughout and at final link (continuous; final audit NG10).** Follow constructor
  effects, decorators, indirect registrations, inherited overrides and callback
  roots through the [pruning checks](../../tests/firmware-pruning.test.mjs).
  Audit optional LVGL formats, fonts, network roles, storage and hardware drivers
  in paired minimal and enabled builds. Check symbols, section sizes and assets
  in the [linked firmware](../firmware-size-audit.md#checking-reachability-in-the-linked-image).
  Package counts alone cannot establish absence of unused data.
  The [linked-image removals](changes.md#s2d-linked-image-removals) passed their final
  verification on 2026-12-14 and are not committed. They cover M2.1–M2.8, M3.1–M3.4,
  M4.1, M5.2–M5.4, M1.5 with M5.5, and M6.1. Remaining size-audit mechanisms:
  - M1.1 native locals for proven values (NG3 for scalars, NG6 for borrowed
    references);
  - M1.2 native calling convention (NG6);
  - M1.3 per-selector value-op entry points (NG3);
  - M1.4 fewer position stores (NG3; it changes an AGENTS.md rule, so measure it
    first);
  - M4.2 network tables in PSRAM, with an owner-turn board measurement;
  - M4.3 the dead `_svfiprintf_r`;
  - M5.1 SoftAP off for station-only applications, using M1.5's station-only
    operation;
  - M6.2 (no location detail) and M6.3 (silent C assertions), pending the user's
    release-profile decision;
  - the M3.5 candidate `LV_COLOR_DEPTH 16`, adopted only after a pixel comparison
    between firmware and simulator.

#### Acceptance for the combined change

Since 2026-12-14 these rules apply to every NG stage, and the combined S2a/S3a change
itself is the NG6 parity gate.

Move work into the compiler whenever sound. Keep fixed MCU paths free of
interpreter dispatch. Preserve strict source typing, explicit `number` as
binary64, wrapping fixed widths, `f32` rounding, signed zero and NaN. If a
format must change, update the simulator, independent verifier, AOT, builder,
specification and fixtures together. No older package compatibility is required.

Use focused tests during development. Run the full `npm.cmd test` and
`cargo test --workspace` once, at the end of the NG sequence (NG10), as the user
ordered; the [principles](#principles-for-the-ng-stages) record how this departs from
AGENTS.md and which sentence NG1 amends. Save failures and distinguish isolated reruns
from a clean run.
Compare a freshly built control with the candidate using the
[benchmark commands](../../examples/benchmark/README.md) and [gate rules](#gate-rules).
The [historical comparison](es3c28p-typed-checks.md#extended-workloads-and-owner-jobs)
from `8aa138940` to `c7519a27e` went from 105.760 to 100.512 ms per round.
Map get at 256 entries slowed 2.55%. Recheck this case on the new baseline.
Use the same ES3C28P, USB, 240 MHz, speed profile, 32 KiB I-cache and Rust
opt-level 2. Compare medians of rounds 2 through 26 per operation. The overall
improvement of each suite, by geometric mean and round time, decides. A small
absolute change, about 0.1 µs/op or within noise, is acceptable. A suite-wide
improvement must not conceal a significant regression in a frequently executed
operation; explain every large absolute regression. Report the results against
optimized C, C++ with integer counters and C++ with `double` counters separately,
measure changing inputs and realistic workloads alongside the synthetic cases, and
report first use apart from sustained throughput.
Record responsiveness and audio
underruns first, minimum free internal RAM, peak PSRAM and per-thread stack
headroom second, then flash including external assets. Report any unmeasured
items explicitly. Update the stage table, [log](changes.md) and
[device results](es3c28p-typed-checks.md) with reproducible evidence.

### Candidates to measure next

Since 2026-12-14: candidate 1 belongs to NG9; candidate 2 to NG6 (its queue-latency and
underrun check precedes mutable capture specialization), with NG4 for the await part;
NG2's parallel Music profile only replaces the static application weights; candidate 3
to NG1 and NG7; candidate 4 to NG4, NG1 and NG6.

1. [Selective typed JSON](es3c28p-typed-checks.md#selective-json-on-es3c28p)
   now follows named nested paths. The paired control alternates two key
   orders. Profile changing sizes and partial payloads. Keep full validation, first-error parity
   and escape analysis. Measure the 512-byte spare separately under memory
   pressure before changing its bound.
2. [Music](es3c28p-typed-checks.md#private-factory-views-during-music-playback)
   exercises private factory views. Separate arithmetic from intentional
   async delays. Verify queue latency and audio underruns during playback
   before broadening the optimization to mutable captures or reentry.
3. Extend the [packed loop comparison](es3c28p-typed-checks.md#packed-loops-with-yields-outside-the-timer)
   with the [short mixed-width control](es3c28p-typed-checks.md#field-and-call-results).
   Isolate the first checked access from subsequent iterations. Compare a shared allocation with
   independent buffers and a shifted second input.
4. The [paired control](es3c28p-typed-checks.md#paired-native-paths-on-es3c28p)
   isolates conditional length and alternating ready awaits. Characterize
   cancellation, exceptions, overflow and aliasing separately. Measure
   mixed record allocation independently of method dispatch.

Group accepted changes for one workspace integration run.

Track the [cycle collector](#7-hybrid-cycle-collection) separately.
The [verification](changes.md#combined-native-path-verification) covers
one program with the collector omitted and another with it retained.
Tracking only dropped references in mixed graphs (now NG10) and the
weak-reference decision are still open.

## Conventions

**Measured and estimated.** Every number in this file is marked one of these ways:

| Mark | Meaning |
|---|---|
| **measured** | Taken on the ES3C28P board (ESP32-S3, COM46). |
| **measured, build** | A size read from a firmware build, ELF or package. |
| **measured, desktop** | Measured with the host interpreter or desktop AOT. Desktop figures are never hardware claims (AGENTS.md). |
| **est.** | An estimate from a design or investigation. No item may claim an estimate as a result until it is measured. |

**Benchmark figures:**
- They are microseconds per operation from [examples/benchmark/main.ts](../../examples/benchmark/src/main.ts).
- They are medians, with the empty loop's per-step cost subtracted. The `empty-loop` row itself is raw.
- See [How to verify on the board](#how-to-verify-on-the-board) for how they are taken.

**Short references:**
- **VA** means the voice-assistant firmware. Its app partition is 4,194,304 B.
- **"design §N"** means [design/typed-lowering-design.md](design/typed-lowering-design.md).
- **"hotspot #N"** means [design/hotspot-plan.md](design/hotspot-plan.md), as corrected by [design/hotspot-critique.md](design/hotspot-critique.md).
- **Effort** is the design's rough estimate in engineering weeks (est.).

**Status values:** done, in progress, next, later, optional, dropped, obsolete.

**Times:** all times are local (UTC-6) on 2026-12-11 unless marked otherwise. Snapshot times copied from `status/live-status.md` are marked UTC.

Line numbers quoted in the designs refer to commit `448b9fda5`. The phase 1-3a edits have since moved code, so check a location before editing there.

## Overview

The S2a–S5 timings compare the [December 12 benchmark images](es3c28p-typed-checks.md#native-performance-follow-up) on the same board. The detailed stage descriptions below also retain original design estimates for context.

| # | Item | Status | Where | Main win |
|---|---|---|---|---|
| 1 | Phase 1: stripped fixed image, no boot checksums | integrated | main checkout | VA image −196,864 B (measured, build) |
| 2 | Phase 2: S0.1 fast-only dispatch, S0.3-style batched ticks, S0.2 guard rules, HTTP server gate | integrated, combined board measurements recorded | main checkout | VA image 3,958,304 → 3,658,528 B (measured, build; preliminary); no per-instruction ticks |
| 3 | Phase 3a: f4 configuration found; runtime hot paths; decorator-free classes; for-of index loop | integrated, combined board measurements recorded | main checkout | f4: method-call −75%, json −64% (measured); class-field-read 155 → 31-35 µs (est.) |
| 4 | Merge phases 2 and 3a and P+S1a, combined board check, f4 as a builder setting | integrated | main checkout | [speed profile and results](es3c28p-typed-checks.md) |
| 5 | Phase 3b: shared `Str` (S0.4), frame arena (S0.5), optional interim kernels | later; partly obsolete | main checkout | string cases −40..−85% (est.) |
| 6.1 | P: whole-program type flow and pruning | integrated | main checkout | VA image −254,672 B on the phase-1 base (measured, build; agent's figure, unverified); planned −93.6 KB of functions plus about 72 KB (est.) |
| 6.2 | S1a: sound rules as compile errors | integrated | main checkout | soundness (enabler) |
| 6.3 | S1b: UVM38 skeleton, panics, Option, verifier, checked mode | register proofs and checked operations in current builds | main checkout | enabler |
| 6.4 | S1c: one guard-free native body per function | Implemented for current UVM38 builds | main checkout | VA application −350,784 B on the same package |
| 6.5 | S2a · typed heap and classes | Fixed mixed layouts, inherited slots and class-ID ranges | main checkout | 128 alternating guarded calls 22,269 → 54 µs |
| 6.6 | S2b · typed JSON | Ordered, reordered and escaped telemetry verified | main checkout | Typed 1 KiB parse 88.734 → 48.766 µs |
| 6.7 | S2c · sequences and collections | Selected loops and numeric keys | main checkout | Varying-key Map lookup at 256 entries 7.492 → 1.188 µs |
| 6.8 | S2d · firmware pruning | Class, inheritance and I/O fixtures verified | main checkout | Field-only builds can omit the packed allocator |
| 6.9 | S3a · native calls and references | Partial borrowing, native field loads and conditional returns | main checkout | Proven borrow windows, shared unwind and staged arguments |
| 6.10 | S3b · closures and native shims | Selected captures, events and signatures | main checkout | Direct ABI2 shims and reusable synchronous callback storage |
| 6.11 | S4 · typed async and generators | Private paths and compact frames | main checkout | Warmed 512-value stream 3.859 → 2.760 µs/value |
| 6.12 | S5 · measured refinements | Selected pools and static tables | main checkout | Extended benchmark application −19,664 bytes, isolated async +3,952 bytes |
| 7 | Hybrid cycle collection | Partial | main checkout | Verified omission for acyclic programs, mixed graphs pending |
| 8 | Typed JSON design | See S2b | main checkout | Input validation, direct stores and error results |
| 9 | Strings design | See S2c, S3a and S5 | main checkout | Constant borrowing, aligned scans and switch specialization |
| 10 | Arrays design | See S1b, S2a and S2c | main checkout | Native access within proven bounds |
| 11 | Other planned work | various | — | see the item table |
| 12 | NG1–NG10: native-gap plan, the execution order from 2026-12-14 | NG1 in progress on branch `ng1-integer-loops`; S2d removals verified in the main checkout, not committed; NG2–NG10 not started | worktree and main checkout | Today 18.3x of C by geometric mean over 59 cases (measured); stage targets are est. ([plan](#execution-order-from-2026-12-14-ng1-to-ng10)) |

## Dependency order

```
phase 1 (done)
  └─ phase 2 ──┐
  └─ phase 3a ─┼─ 4 merge + combined board check + f4 builder setting
  └─ P + S1a ──┘        │
                         ├─ 5 phase 3b: S0.4 shared Str, S0.5 arena (optional interim items)
                         └─ S1b → S1c → S2a → S2b* → S2c → S2d → S3a → S3b → S4 → S5
                                         (* S2b may move ahead of S2a if voice-assistant JSON blocks)
S0.4 (shared Str) → S0.5 (frame arena) → before S2a (arena frame protocol) and S2c (str.rs);
  S3a needs S0.4's flash string constants. S1b may run in parallel with S0.4/S0.5.
cycle collection: capability analysis is NOT part of the running P stage; do it as a P follow-up
  or the first step of S2a. ACYCLIC registration in S2a; collector gating in S2a/S2d.
strings: S0.4 (phase 3b) → S2c → S3a       arrays: S1b → S2a → S2c
```

**What to do while the board is absent.** Every board gate in this file waits for the user to say the board is connected. Meanwhile, finish each stage's desktop work (tests, builds, `verify-firmware`), save its patch, record the board checks as DEFERRED in [changes.md](changes.md), and continue with the next desktop stage. Run the deferred board checks once, on the merged tree (item 4.2), when the board returns; if a gate then fails, bisect with the saved firmware folders before reverting anything (see 4.2).

**The user's direction (2026-12-11, 08:55)** is that new effort goes to the direct typed-native route (P → S1a → S1b → S1c → S2a), not to further tuning of the dynamic runtime paths. Phase 3b is therefore narrowed to the pieces the typed route reuses; see item 5.

**From 2026-12-14** the remaining work follows the [NG stages](#execution-order-from-2026-12-14-ng1-to-ng10): accepted NG1 with system-heap table growth evaluated separately, then NG3 (after the `fixed-no-*` work), NG4, NG5, NG6, NG7, NG8, NG9 and NG10. The S2d removals continue alongside every stage.

---

## 1. Phase 1: stripped fixed image, no boot checksums

**Status** — Integrated in the local checkpoint, tested and board-checked. The historical patch is `out/overnight/phase-1.patch`.

**Goal:** fixed AOT firmware links a stripped image (`SFXI`, [AOT ABI v5](../spec/aot-abi-v5.md) descriptor v2) instead of the `.uvm` package. It no longer re-verifies on the device what the builder already verified; the ESP-IDF bootloader's SHA-256 check covers image integrity.

**Win:**

| Measure | Before | After |
|---|---|---|
| VA application image (measured, build) | 4,155,168 B (99.07% of the partition) | 3,958,304 B (94.37%; −196,864 B) |
| Linked package data (measured, build) | 216,350 B `.uvm` | 24,596 B `application.fixed` |
| Static internal RAM (measured, build) | 167,243 / 358,144 B | unchanged |

**What changed:**
- **Builder:**
  - `uvm-aot --fixed-firmware` fully verifies the package, then derives the image: no instruction bytes and no exception records.
  - The registration embeds the image with `include_bytes!` and asserts its length and its 16 header bytes at compile time.
  - `firmware.json` `packageValidation` is now v3, with `imageIntegrity: "bootloader-sha256"`.
- **Device loader:**
  - No checksum passes. Parsing stays bounded.
  - Embedded fonts rely on the bootloader SHA-256; external assets keep their length and CRC checks.
- **verify-firmware** checks the image link, the header constants, that the checked parser is absent and that no `BOOTLOADER_SKIP_VALIDATE_*` option is set.

**Files:**
- [AGENTS.md](../../AGENTS.md)
- `aot/src/lib.rs`, `aot/src/main.rs`, `aot/tests/fixed_firmware.rs`
- docs: `docs/board-and-driver-guide.md`, `docs/board-driver-validation.md`, `docs/firmware-guide.md`, `docs/firmware-size-audit.md`, `docs/font-assets-guide.md`, `docs/spec/aot-abi-v5.md`, `docs/spec/package-v26.md`, `docs/spec/package-v27.md`
- `platforms/esp-idf/src/lib.rs`, `platforms/lvgl/README.md`
- `runtime/src/{aot,assets,board_policy,fonts,lib,resources,tests,tests_fixed_aot}.rs`
- `tests/fixed-firmware.test.mjs`, `tests/font-firmware.test.mjs`
- `tools/firmware-package-policy.mjs`, `tools/firmware.mjs`, `tools/verify-firmware.mjs`

**Tests:**
After the 11 review fixes (see [status/reports/strip-fixed-firmware-image/](status/reports/strip-fixed-firmware-image/)):
- `cargo test --workspace`: 773 passed, 0 failed, 3 ignored.
- `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot`: 20/20, none skipped.
- Related node tests, including assets: 85/85.

**Board check (2026-12-11, 03:40):** all PASS for timers, widgets-test, smart-hub-test, music and wifi-server. Music had about 22 KB of internal RAM free after Wi-Fi started (measured). The evidence is in [design/phase1-baseline-evidence/](design/phase1-baseline-evidence/) and [status/reports/board-check-phase1/](status/reports/board-check-phase1/). The benchmark baseline taken from this firmware is in [How to verify on the board](#the-phase-1-baseline-board-measured).

**Rollback:** `git apply -R out/overnight/phase-1.patch` on a tree that has only phase 1. Every later phase builds on phase 1, so roll those back first.

**Next action:** commit, only after the user approves, together with or before phase 2.

---

## 2. Phase 2: native quick wins (S0.1-S0.3 and the HTTP server gate)

**Status** — Integrated in the local checkpoint. See [the combined checks](es3c28p-typed-checks.md). The following bullets describe the earlier review.

- Implementation and both reviews are done.
- The fix stage (`fix:review-findings`, workflow `phase2-native-quick-wins`) was running its node test batches at the last snapshot; it may have been cut off. Node batch 2 ended at 12:30 with 6 failed and 6 cancelled tests, all timeouts or cancellations under load; batch 3 was rerunning those files one at a time (changes.md §5.5).
- The board check and the evidence check are deferred until the board is connected.
- The patch is to be saved as `out/overnight/phase-2.patch`. Until then, `out/overnight/live/main-phase2-only.patch` is refreshed automatically.

**Goal:** fixed firmware runs fast code without per-instruction ticks or dispatch, with fewer always-failing guards, and links the ESP-IDF HTTP server only when the application uses it.

It has three parts. The full reports are in [status/reports/phase2-native-quick-wins/](status/reports/phase2-native-quick-wins/).
- **A. Batched ticks and fast-only fixed dispatch (design S0.1 and the tick half of S0.3):**
  - Fast code stores its function ID and pc in a `#[repr(C)]` position record before each effectful helper.
  - Instruction charges are deferred in a native counter of at most 256, settled by `uvm_aot_checkpoint` at compiler-placed check sites, by `uvm_aot_return_counted` or by `uvm_aot_account`. Cancellation, failure and watchdog are observed at entry and at checkpoints.
  - `uvm-aot --fixed-firmware` exports fast bodies directly; there is no `uvm_aot_fast_enabled`. `CompiledProgram::fast_only()` rejects a nonzero instruction budget.
  - Strict copies are kept only where fast code can reach them.
  - This differs from the design's S0.3: instruction accounting stays exact, and there is no separate interrupt word. AGENTS.md describes the implemented form.
- **B. Guard rules (design S0.2):**
  - Per-value requirements in a new `aot/src/values.rs`, with never-number operands.
  - ADD and EQ require Number only when an operand is speculated or required to be one.
  - A recognized default-parameter prologue guards its parameter as the literal's kind or `undefined` (`uvm_aot_is_undefined`).
- **C. HTTP server gate:**
  - `networkSelection` v2 adds `httpServer`, and `UVM_WITH_HTTP_SERVER` gates the C code.
  - `esp_http_server`, `http_parser` and `esp_https_server` are linked only for HTTP or WebSocket servers and `silicts.tls.httpListen`.

**Win:**

| Measure | Before (phase 1) | After | Basis |
|---|---|---|---|
| VA image, after A | 3,958,304 B | 3,827,088 B | measured, build |
| VA image, after A+B | | 3,769,392 B | measured, build |
| VA image, after A+B+C | | 3,730,032 B | measured, build |
| VA image, fix-stage build | | 3,658,528 B (87.23%) | measured, build; preliminary until the fix stage finishes |
| VA `uvm_aot_tick` calls in fast code | 17,404 | 0 | measured, build |
| VA fast-code checkpoint calls | 5,768 | 137 | measured, build |
| VA strict copies | 225 | 167 after A (all reachable); 142 after B | measured, build (fix-round count not reported) |
| VA functions whose fast code always fails at entry | 27 | 0 | measured, build |
| VA static internal RAM | 167,243 B | 165,395 B (−1,848, from C) | measured, build |
| Helper calls per iteration: class-field-read loop / method-call loop | 14 / 26 | 8 / 13 | measured, emitted IR |
| Music static internal RAM | 168,035 B | 166,179 B | measured, build |
| Benchmark board timings | see the [baseline](#the-phase-1-baseline-board-measured) | not measured yet | — |

Fix-stage builds of the example set, each passing `verify-firmware` (measured, build; preliminary):

| Example | Phase 1 (B) | Phase 2 (B) |
|---|---|---|
| benchmark | 955,136 | 925,392 |
| voice-assistant | 3,958,304 | 3,658,528 |
| widgets-test | 1,109,888 | 1,103,264 |
| smart-hub-test | 1,172,176 | 1,111,952 |
| music | 4,210,336 | 3,844,528 (6,291,456 B partition) |
| wifi-server | 2,995,920 | 2,852,128 |
| timers | 745,264 | 744,528 |

**Expected board effect (est., hotspot §7, corrected by the critique):**

| Case | Change |
|---|---|
| closure-call | 135 → about 125-130 µs |
| method-call | 696 → about 650-680 µs |
| class-field-read | 155 → about 140 µs |
| array-index read | 41 → about 33 µs |
| string-equals | 46 → 24-30 µs |
| string-switch-6 | 120 → 80-95 µs |

Most of the remaining cost is the dynamic object model, which phase 3a and the typed route address.

One known risk (changes.md §5.8): ADD and EQ of unknown values no longer speculate Number inside function bodies. If callers always pass numbers, such code may be slower on the board; the board check must look for it.

**Files** (phase-2-only diff):
- [AGENTS.md](../../AGENTS.md)
- aot: `aot/src/{lib,main,property,scalar}.rs`, `aot/src/values.rs` (new), `aot/tests/fixed_firmware.rs`
- compiler: `compiler/registers.mjs`
- docs: `docs/{firmware-features,firmware-guide,firmware-size-audit,http-client-guide,network-protocols-guide,networking-guide}.md`, `docs/spec/aot-abi-v5.md`, `docs/spec/aot-abi-v8.md`
- `package.json`
- platform: `platforms/esp-idf/README.md`, `platforms/esp-idf/main/uvm_network.c`, `uvm_network_transports.h`
- sdkconfig: `platforms/esp-idf/sdkconfig.http-server.defaults` (new), `sdkconfig.https-server.defaults` (new), `sdkconfig.network.defaults`, `sdkconfig.tls.defaults`
- runtime: `runtime/src/{aot,aot_property_tests,aot_scalar_tests,assets,async_execution,execution,generator_execution,lib,resources,tests,tests_fixed_aot,threading}.rs`
- tests: `tests/{aot,firmware-features,firmware-network-policy,fixed-firmware,native-calls,native-metadata,network-cancellation-native,network-firmware,register-allocation}.test.mjs`
- tools: `tools/{firmware-config,firmware-features,firmware-network-policy,firmware-package-policy,firmware,verify-firmware}.mjs`

The Task B implementer ran `cargo fmt` over the aot and runtime crates by mistake. Files that were clean were restored byte-for-byte. Files that already had Task A changes may still carry rustfmt-only hunks; `runtime/src/lib.rs` is confirmed to.

**Remaining steps:**
1. **Finish the fix stage.** Its task is the `fix` prompt in [status/workflows/phase2-native-quick-wins-wf_d687caeb-ee9.js](status/workflows/phase2-native-quick-wins-wf_d687caeb-ee9.js). Inspect the current diff and keep the partial edits that are correct. The findings to resolve:
   - **Important (correctness review): lost kernel proofs.** The new ADD/EQ rule means a pure numeric helper built only from `+` or `===` between parameters is no longer proven a scalar kernel. This is a performance regression against phase 1.
     - Restore the Number requirement for ADD/EQ operands when proving kernels (`prove_kernel`/`infer` with `conversion_guards=true`).
     - Apply a callee kernel's parameter kinds in the requirements' Call arm only when the argument is already speculated or required to be a Number.
   - **Nit: redundant function-ID stores.** Fast code re-stores the function ID before every effect, although only helpers that can run another frame change it. Store it at entry and after such helpers.
   - **Nit: strict-copy cases in the docs.** `docs/firmware-guide.md`, `docs/spec/aot-abi-v8.md` and AGENTS.md must list all three cases that link a strict copy:
     - a failed parameter guard, or a failed register guard when a suspended frame resumes;
     - a failed native result guard after a completed effect;
     - a pure call at the depth limit.
2. **Run the phase tests** (see Tests).
3. **Rebuild** `out/p2/{benchmark,widgets-test,smart-hub-test,music,wifi-server,timers}` and `out/voice-assistant-p2`, and run `node tools/verify-firmware.mjs` on each. The exact commands are in [design/phase1-baseline-evidence/p1_builds.ps1](design/phase1-baseline-evidence/p1_builds.ps1), with `p1` changed to `p2`. The VA build options are recorded in `out/voice-assistant-stripped/firmware.json`.
4. **Save the patch** into `out/overnight/phase-2.patch` with the exact commands in [changes.md §2, "Getting a reviewable diff"](changes.md#getting-a-reviewable-diff-without-touching-the-real-index): a temporary `GIT_INDEX_FILE`, `read-tree HEAD`, `add -A` without `out/` and `docs/plans/`, then `diff --cached --binary` against base tree `58a09847fc286616fefad011c1ed2b5c1c142370` (HEAD + phase 1 + the benchmark example). The result also contains the `package.json` benchmark scripts (changes.md §4); keep that hunk unless you mean to remove them.
5. **Check the coordination items** C1-C5 of [design/hotspot-plan.md §5](design/hotspot-plan.md#5-coordination-items-for-phase-2-owned-by-phase-2-check-before-it-merges):
   - **C1:** no `__atomic_load_*` libcall on per-instruction or per-kernel paths. Critique M1: firmware Rust is built with `-s32c1i`, so every Rust atomic is a libcall.
   - **C2:** the property helpers fn 3/fn 6 are covered.
   - **C3:** the constructor's strict re-entry at fn 7 pc 30.
   - **C4:** the bench gate uses the protocol in [How to verify on the board](#how-to-verify-on-the-board).
   - **C5:** the `uvm_aot_move` byte stores.
6. **When the board is connected**, run the `board:p2-check` and `verify:p2-evidence` stages: resume the workflow with `{board: true}`, or follow their prompts by hand.

**Tests:**
- **Unit:** `cargo test --workspace` (789 passed, 0 failed, 3 ignored, after Task C). This includes the aot crate unit tests (47) and the new value-requirement, prologue and helper tests.
- **AOT parity:** `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot` (21/21). This includes the interpreter-vs-native subtest for guards and default parameters, and the benchmark's matching instruction totals.
- **Node** (each passed after its task):
  - register-allocation, fixed-firmware, firmware-validation, language-v34, source-debug;
  - native-records, native-scalar-reads, async-aot, iterator-generators-aot, emitted-source-debug, native-aot-numeric;
  - all `firmware-*`, network and native tests (148/148).
- **Board:** see Acceptance.

**Acceptance:**
- All the tests above pass on the final sources.
- `verify-firmware` passes for all seven builds.
- In the fixed IR and ELF there is no `uvm_aot_fast_enabled`, no exported body calls `uvm_aot_tick`, and the registration declares fast-only. A firmware without the server has no `httpd_*` symbol.
- **Board:**
  - no benchmark case slower than the phase-1 baseline beyond the gate in [How to verify on the board](#gate-rules);
  - timers, widgets-test, smart-hub-test, music and wifi-server behave as in phase 1, with no panic, Guru Meditation, abort or reboot loop.
- **Gate note:** timing gates apply to 32 KB I-cache (I32) builds only. The phase-1 baseline and the `out/p2/*` builds use the default 16 KB cache, so their comparison is reported, not gated. To gate phase 2, build phase-1 and phase-2 benchmarks with the I32 fragment (see [Build the benchmark](#build-the-benchmark)) and compare those. If the board is still absent when item 4.1 is done, merge anyway and run the board check once on the combined tree (4.2).

**Rollback:** reverse-apply `out/overnight/phase-2.patch`. Each part can also be reverted on its own:
- A: `aot/src/lib.rs`, `aot/src/main.rs`, `runtime/src/aot.rs` emission and the registration;
- B: `aot/src/scalar.rs`, `aot/src/values.rs`, `compiler/registers.mjs`;
- C: the network policy, the sdkconfig overlays and the C gates.

**Depends on:** phase 1.

---

## 3. Phase 3a: board configuration experiments and dynamic hot paths

**Status** — Integrated in the main checkout. The prior worktree `SilicTS-p3` remains available for the stack probe and historical measurements. The notes below describe the original workflow.

| Stage | State |
|---|---|
| 1. Configuration experiments | done |
| 2. Runtime hot paths | implemented and marked done, but its final report is only a progress note; not reviewed |
| 3. Compiler changes | in progress or cut off. At 18:19 UTC it was checking `for-of` in protocols mode and inspecting failing language-compatibility tests; by 12:41 local its final interpreter node batch passed 199/199 and `test:aot` was running (changes.md §6.3; unverified) |
| Review, fix, rebuild, patch | pending |
| Board check, evidence check | deferred |

The patch is to be saved as `out/overnight/phase-3a.patch`. `out/overnight/live/p3.patch` is refreshed automatically.

**Goal:** remove the largest dynamic-path costs that need no language change. Find the best board configuration.

### 3.1 Configuration experiments (done)

19 variants were built and measured, each a production `--console usb` benchmark build. **f4** won: a 32 KB instruction cache, the ESP-IDF `heap` component at `-O2`, and Rust opt-level 2 for the whole tree. The full results are in [design/board-config-evidence/](design/board-config-evidence/), and f4 against the default build is tabled in [The f4 configuration](#the-f4-configuration-board-measured).

| f4 costs (measured, build and board) | Value |
|---|---|
| App image | +61,136 B (benchmark: 955,264 → 1,016,400 B) |
| Internal heap at boot | −16,896 B (382,972 → 366,076 B) |
| Owner stack, lowest free at full call depth | 23,432 → 21,192 B (−2.2 KB; music in normal use leaves 35,692 B free) |

Music with the 32 KB I-cache (measured):
- Free internal RAM after Wi-Fi starts drops only about 2 KB.
- The playback minimum is unchanged, at about 350 B in the 128 KB internal/DMA reserve.
- About 15 KB of small allocations move to PSRAM. Whether that slows Music has not been measured.

Rejected:
- the 64 KB D-cache (≤1% for 32 KB of RAM);
- the 16 KB D-cache (no RAM returned in IDF 5.5.1);
- whole-IDF `-O2` (mixed results; array-index-read +49% on the 16 KB cache).

Optional: PSRAM XIP. On top of f4 it helps only class-allocation (−15%); see item 11.

### 3.2 Runtime hot paths (implemented, unreviewed)

These follow [hotspot-critique.md §7](design/hotspot-critique.md#7-recommended-order), step 3:

| Fix | What it does |
|---|---|
| **#1a** O(1) storage accounting | `Registry::check_growth` decides from the maintained upper bound below 3/4 of the quota, and from an exact scan otherwise. There is a periodic exact refresh (`BOUND_REFRESH`) as the release-mode safety net. It is decision-identical by construction. |
| **#1c** lazy `room()` pruning | Not implemented; deferred. Existing eager weak-entry pruning also controls GC thresholds, so changing it requires coordinated live-count bookkeeping. New effort follows the typed-native route. |
| **#3** class instances start Shaped | Includes the R3a shape-cap prune backoff and the R3b root transition table: recent first-key transitions from the empty shape. |
| **#12a** inline GC gate fast path | A quiet window: one comparison and three flag loads. |
| **#12b** cheaper GC graph hashing | A multiplicative owner-local hasher instead of SipHash. |
| **M4** `&str` put path | `push_data`/`replace_data` allocate a key only when the layout falls back to a dictionary. |
| **#9** JSON parser allocation cuts | |

Files: `runtime/src/{values,gc,gc_tests,object_shapes,collections}.rs`.

### 3.3 Compiler (in progress)

- **#6 decorator-free lowering of undecorated classes.** No key/init/extra/brand environments, initializer queues or `runInitializers` loops. Field initializers are emitted inline, with exact JavaScript order. Decorated classes keep the old lowering.
- **#4 `for-of` over arrays as a guarded index loop**, with the same opcodes and the iterator protocol for everything else.

Files: `compiler/classes.mjs`, `compiler/control-flow.mjs`, `compiler/async.mjs`, `tests/library-aot.test.mjs`, and docs (`docs/memory-stability.md`, `docs/object-layout-guide.md`, `docs/native-evolution-plan.md`, `docs/ssr-guide.md`, `docs/native-async-guide.md`).

**Warning:** `tools/firmware.mjs` in the worktree carries three scratch environment hooks:
- `UVM_FIRMWARE_SDKCONFIG_EXTRA`;
- `UVM_FIRMWARE_PROJECT_CMAKE_EXTRA`;
- `UVM_FIRMWARE_CARGO_CONFIG`.

They are listed in [design/board-config-evidence/scripts/firmware-hooks.diff](design/board-config-evidence/scripts/firmware-hooks.diff). Do not ship them as they are: leave them out of the phase-3a patch, or replace them with item 4's builder options.

### 3.4 Win

| Measure | Value | Basis |
|---|---|---|
| f4 configuration | see [the f4 table](#the-f4-configuration-board-measured) | measured |
| Runtime step, interpreter | push-pop −67%, for-of −77%, class-allocation −34%, json −66% | measured, desktop, relative |
| Runtime step, desktop AOT | class-field-read −59% | measured, desktop, relative |
| Compiler step, interpreter | for-of 3.5 → 0.05 µs per element | measured, desktop; partial step |
| Compiler step, desktop AOT | class-allocation 66 → 11 µs | measured, desktop; partial step |
| VA package | 216,350 → 187,983 B (12:33; 187,759 B earlier in the step) | measured, build; partial step |
| VA class definitions / constructors | 3,555 → 1,154 / 1,158 → 222 bytecode instructions (194 earlier in the step) | measured, build; partial step |
| Benchmark firmware `t2-after` (default config) | 955,936 B | measured, build |

Board effect on the default cache ("wave A", est., from [hotspot-critique.md §8](design/hotspot-critique.md#8-corrected-projected-table-default-cache-µsop-est)):

| Case | Change |
|---|---|
| class-field-read | 155 → 31-35 µs |
| class-field-write | 138 → 32-40 µs |
| array-push-pop | 128 → 52-58 µs |
| class-allocation | 6.9 → 1.2-1.9 ms |
| json-parse | 701 → 430-520 µs |
| array-for-of | 890 → 12-22 µs per element |

The real applications have no `for-of` (critique M6), so #4 mostly helps the benchmark today. #3 and #6 pay off through SDK classes.

### 3.5 Remaining steps

1. **Finish the compiler step.** Its task is the `compilerFix` prompt in [status/workflows/phase3a-hot-paths-wf_e89f89bf-378.js](status/workflows/phase3a-hot-paths-wf_e89f89bf-378.js).
   - Read the agent's last steps in [status/live-status.md](status/live-status.md): it was checking `for-of` in protocols mode (custom `Symbol.iterator` on arrays) and inspecting failing language-compatibility tests.
   - It also changed `compiler/async.mjs` so an arrow function that uses `super` captures `this`. changes.md §6.3 says this fixes a bug that predates phase 3a (unverified); confirm it with a parity test against Node.
   - Then add the tests, re-measure the VA package and `new Point(...)`, and update `docs/classes-guide.md` and the iteration docs.
2. **Run the review lenses** (correctness and parity; performance and consistency), then the fix stage.
3. **Rebuild** `out/p3a/benchmark` (default config), `out/p3a/benchmark-best` (f4, through the hooks), and widgets-test, smart-hub-test, music, wifi-server and timers. Run `verify-firmware` on each.
4. **Save the patch** without the scratch hooks, and list its overlaps with phase 2 and P+S1a (see item 4).
5. **When the board is connected**, run the `board:p3a-check` and `verify:p3a-evidence` stages.

### 3.6 Tests

**Unit** (`cargo test --workspace`):
- the bound-vs-exact `check_growth` decision oracle;
- `collection_forgets_bound_then_rescans_once`;
- shaped-vs-dictionary class instance semantics: accessors, `setPrototypeOf`, `defineProperty`, `delete`, enumeration order, prototype getters and setters, read-only prototype properties;
- root-transition and shape-cap backoff tests;
- the hasher bucket-mixing test;
- GC on cyclic graphs (`runtime/src/gc_tests.rs`).

**AOT parity:** `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot`, with interpreter-vs-AOT probes for:
- class field order, private brands, derived classes and `super`;
- `for-of` corner cases: holes, mutation, reassignment, break/throw/return, async and generators.

**Node:**
- `tests/library-aot.test.mjs` and the class, iterator, async, generator, finally, JSON (`json`, `json-aot`) and collections tests;
- `tests/native-records.test.mjs`, whose quota numbers must stay unchanged;
- the threads tests.

**Board:** as in phase 2, plus benchmark-best.

### 3.7 Acceptance

- Behaviour is identical in the interpreter and AOT: values, errors and messages, quota decisions, GC results, enumeration order, thread transfers, Frozen data and snapshots.
- Class semantics match JavaScript for undecorated classes, and decorated classes are unchanged.
- Board: no case regresses against phase 2 on the same configuration; the behaviour checks PASS.
- **Gate note:** timing gates apply to I32 builds only; default-cache numbers are reported, not gated (see [Gate rules](#gate-rules)). If the board is still absent when item 4.1 is done, merge anyway and run 4.2 once on the combined tree. If a gate fails, bisect with the saved firmware folders (`out/p1/*`, `out/p2*`, `E:/Software projects/Other projects/SilicTS-p3/out/fw/*`) before reverting anything.

### 3.8 Rollback, dependencies and merge notes

**Rollback:** reverse-apply the patch. The runtime items share `values.rs`, so reverting one alone means reverting hunks by hand. The compiler items are separable by file.

**Depends on:** phase 1. It must merge after phase 2 (item 4).

**Phase-2 coordination:** phase 3a avoided phase-2 files on purpose. #1b, #11's slice change and everything touching `execution.rs`, `async_execution.rs`, `lib.rs` or `aot.rs` wait for item 5.

---

## 4. Merge, combined board check, and f4 as a builder setting

**Status** — Merge complete. The first [board checks](es3c28p-typed-checks.md) and opt-in profile are available. Live Wi-Fi checks and automatic cache selection remain open.

**Goal:** one tree with phases 1, 2 and 3a and stages P+S1a, verified together on the desktop and the board. The f4 configuration becomes a proper builder setting.

### 4.1 Merge

**Steps:**
1. Commit phases 1 and 2 in the main checkout, only with the user's approval, and without AI attribution.
2. Apply `out/overnight/phase-3a.patch`, then `out/overnight/phase-s1a.patch`.
   - `git apply --3way` needs the patch's pre-image blobs in the object store and writes to the index. The worktrees' base blobs were never committed, so it may fail; and without a commit you should not touch the real index. Use `git apply --reject --binary <patch>` instead, then resolve each `.rej` file by hand and delete it.
   - Never apply a live patch from `out/overnight/live/` as it is: those include `docs/plans/` (changes.md §2). Strip that folder first.
3. Resolve the known overlaps. Phase 1 is in every base, so only phase 2 and later count. This list is from the 12:40 live patches; refresh it from `out/overnight/live/*.patch` (or the saved phase patches) before merging, because the trees are still changing:

| File | Touched by | What to watch |
|---|---|---|
| `tools/firmware.mjs` | phases 2 and 3a | Drop phase 3a's scratch hooks; item 4.3 adds the real options. |
| `compiler/async.mjs` | phase 3a and P | 3a: arrows using `super` capture `this`; the class environment is captured only when needed. P: pruned classes and members capture nothing. |
| `compiler/index.mjs` | phase 3a and P | 3a: `parameterSymbol` for parameter properties. P: runs `analyzeTypeFlow`, the `prune` option. |
| `docs/classes-guide.md` | phase 3a and P | 3a: parameter-property ordering, direct lowering. P: "Unused classes and members". |
| `AGENTS.md` | phase 2 and P (S1a adds more) | S1a adds the sound-rules paragraph and changes the sentences saying source annotations are never trusted. |
| `docs/firmware-size-audit.md` | phase 2 and P | Each adds its own section; keep all of them. |
| `compiler/classes.mjs` | phase 3a (decorator-free lowering); P is specified to touch it too | P skips dead members and classes and generalizes `unusedClassMembers`. Reconcile P's pruning with the new direct construction path. |
| the docs of each patch | various | Check them against each other. |

4. Run all tests:
   - `cargo test --workspace`;
   - `UVM_REQUIRE_LLVM=1 npm.cmd run test:aot`;
   - the full `npm.cmd test`, once, because this ends a sequence of stages.
5. Build the seven examples, including the VA, with no flashing, and run `verify-firmware` on each.

**Acceptance:**
- Every test passes.
- Every example compiles. The emitted packages differ from the separate phase builds only by the documented changes.
- `verify-firmware` passes on all seven builds.

**Rollback:** each phase's patch can be reverse-applied in the reverse merge order.

### 4.2 Combined board check

The [first integrated checks](es3c28p-typed-checks.md) cover the benchmark, Buffer, timers, stack, Widgets, Display, Smart Hub, offline Music and a local HTTP client. Wi-Fi association, remote HTTP/WebSocket traffic and playback headroom with the radio active still need measurement. Follow [How to verify on the board](#how-to-verify-on-the-board).

1. **Benchmark, default configuration:** at least 25 rounds after round 1. Compare with the [phase-1 baseline](#the-phase-1-baseline-board-measured), and with the phase-2 and phase-3a numbers if those were taken.
2. **Benchmark with f4:** compare with the [f4 table](#the-f4-configuration-board-measured), which used phase-1 code. This separates the code wins from the configuration win.
3. **Behaviour** of timers, widgets-test, smart-hub-test, music and wifi-server, checked against [design/phase1-baseline-evidence/](design/phase1-baseline-evidence/). Never run the voice assistant or echo-bot on the board without the user.
4. **RAM and stack:**
   - Music: free internal RAM after Wi-Fi, and the minimum during playback;
   - the owner stack high-water mark at full call depth, with the probe in `E:/Software projects/Other projects/SilicTS-p3/out/probe-src/main.ts` if the worktree still exists. It runs 30 nested calls through callable properties plus the timer callback.

**Acceptance:**
- No benchmark case regresses against the previous measured state beyond the [gate](#gate-rules).
- Every behaviour check PASSes.
- Music still plays.
- The lowest free owner stack stays at or above about 20 KB. At f4 it was measured at 21,192 B.
- **Gate note:** timing gates apply to I32 builds only; default-cache phase-2 and phase-3a numbers are reported, not gated. If this check is the first board run after several merged phases and a gate fails, bisect with the saved firmware folders (`out/p1/*`, `out/p2*`, `E:/Software projects/Other projects/SilicTS-p3/out/fw/*`, rebuilt with I32 where needed) before reverting anything.

### 4.3 f4 as a builder setting

The [opt-in firmware profile](../firmware-guide.md#firmware-performance-profiles) implements the configuration and manifest checks below. Automatic selection and the fallback threshold are pending.

**Goal:** every ESP32-S3 firmware gets the f4 speedup by default (the README's settled decision), with a safe fallback when an application cannot spare the RAM.

**Win:** the [f4 table](#the-f4-configuration-board-measured), measured on the benchmark with phase-1 code:
- closure −49%, method −75%, class-field-read −51%, json −64%, class-allocation −47%;
- CPU-bound cases −16..−21%;
- costs: 16.9 KB of internal heap, +61 KB of flash on the benchmark, and est. +80-120 KB on the VA (critique #10).

**Design** (from the phase-3a recommendation):
- **The 32 KB I-cache is the default.** The builder falls back to the 16 KB I-cache, and prints a note, only when the statically known general heap would drop below a floor. That heap is the heap at boot minus the internal reserve. Its RAM cost is a fixed 16 KB that the builder can see after linking.
- **An override.** For example `--icache 16k|32k`; the exact name is to be decided.
- **The ESP-IDF `heap` component at `-O2`** through the project CMake. This is the content of [cfg/heap-o2.cmake](design/board-config-evidence/cfg/heap-o2.cmake).
- **Rust release at opt-level 2 for the whole tree, including `std`** (`CARGO_PROFILE_RELEASE_OPT_LEVEL=2` was measured).
  - The workspace `Cargo.toml` and `platforms/esp-idf/Cargo.toml` profiles are `opt-level = "s"` today.
  - Changing the firmware profile must not change desktop builds unless that is decided separately.
  - Give O2 builds their own cargo target directory, keyed by the profile, so a switch does not rebuild everything.
- **No default PSRAM XIP, no D-cache change and no whole-IDF `-O2`.** Each was measured and rejected.
- **The manifest records the choice** (cache sizes, C heap optimization, Rust opt-level), and `verify-firmware` checks the resolved sdkconfig against it.

**Files:**
- `tools/firmware.mjs` (argument names, sdkconfig merge, CMake fragment, cargo profile and target directory);
- `tools/firmware-options.mjs` (`resolveFirmwareOptions`/`validateFirmwareOptions`: defaults and validation of the new settings);
- `tools/firmware-config.mjs` (sdkconfig merging and validation);
- a new `platforms/esp-idf/sdkconfig.icache32.defaults` or an equivalent fragment;
- the project `CMakeLists.txt` template where the builder writes the ESP-IDF project;
- `tools/verify-firmware.mjs`;
- `tools/firmware-size.mjs` (`firmwareSizeReport` already reads the linked internal-RAM use; the fallback rule can use it after linking, with a rebuild at 16 KB when the floor is missed);
- docs: `docs/firmware-guide.md`, `docs/board-and-driver-guide.md` (memory configuration) and `platforms/esp-idf/README.md`;
- AGENTS.md only if a contract sentence changes.

**Tests:**
- **Node:** `tests/firmware-options.test.mjs` (parsing, defaults, the override), `tests/firmware-validation.test.mjs` (the manifest and sdkconfig agree), `tests/firmware-memory.test.mjs` (the floor rule and fallback) and `tests/firmware-console.test.mjs`.
- **Builds:** the seven examples build; `verify-firmware` passes.
- **Board:**
  - benchmark f4 within ±5-10% of the f4 table, allowing for layout noise on I32 builds;
  - Music plays, with free internal RAM after Wi-Fi no more than about 2 KB lower than the default build;
  - the owner stack check above.

**Acceptance:**
- The default build equals the measured f4 variant in configuration.
- Every example fits its partition.
- No case is slower than the 16 KB build.

**Rollback:** select the old configuration with the override. Reverting the default is one line.

**Depends on:** the merge (4.1). It is independent of phase 3b and the typed route.

**Open:** the floor value for the fallback rule, and whether the VA takes Rust O2 now or after the S1c flash cuts. The VA is at 87% after phase 2, so it fits by estimate. See [Known risks](#known-risks-and-open-questions).

---

## 5. Phase 3b: the next dynamic hot-path wave (narrowed)

**Status:** Shared strings and synchronous register storage are implemented. The following sections retain their original acceptance targets.
- S0.4 is next after the merge.
- S0.5's arena is next after S0.4.
- The other items are optional, obsolete or dropped, as explained below.

**Why narrowed.** On 2026-12-11 at 08:55 the user said new effort should favour the direct typed-native route over further dynamic-path tuning. Every phase-3b item was planned as UVM37 dynamic-path work. Items the typed route reuses stay; items the typed route deletes are kept only as fallbacks.

| Item | Hotspot # / design stage | Decision | Reason |
|---|---|---|---|
| Shared `Str` | #5 = S0.4 | **keep (next)** | The typed route uses the same header-based `uvm_str` (design §5.2). It is the first step of the strings plan (item 9). |
| Frame arena | #8 = S0.5 | **keep the arena** | Typed calls in S2a use the arena frame protocol. S3a then keeps the arena only for runtime refs and `Dyn`. |
| Lean INVOKE (part of #8) | #8 extension | **optional** | S2a direct calls and S3b typed closures replace INVOKE for typed code. Worth doing only if closure-heavy UVM37 apps must speed up before S3b. Est.: closure 135 → 40-60 µs; method −100..−150 µs. |
| Frame-free array kernels | #7a | **obsolete once S2c lands**; optional before | S2c native lists replace the property-kernel path for arrays. Est. index read/write 33-36 → 8-13 µs. Only bridges the gap until S2c (S1b → S1c → S2a → S2c, roughly 12 weeks est.). |
| Bounded `other` for value ops | #1b | **optional, low** | Use the `buffers::Other::bounded` lazy-exact pattern (critique). Runtime refs (Map/Set/Dict/Promise) keep using value ops after the typed route, so it keeps some value. Est. push-pop −15..−18 µs, class-alloc −0.2..−0.25 ms. |
| Dispatch split and slice entry | #11 = S0.15 | **obsolete for the board** | S2d gates the 14 KB dynamic `Registry::dispatch` and the legacy kernels out of UVM38 fixed firmware (hotspot §8). It would still help the simulator and VM firmware by −0.3..−1 µs per value op (est.); not worth a wide diff now. |
| Generalized GET and reference SET kernels | #7b/#7c | **obsolete; do not start** | S2a removes `__get_property` from UVM38 output and S2d deletes the kernels. They also need an AGENTS.md amendment the user has not given. Reconsider only if VA reference-field reads (248/292 µs, measured) block before S2a. |
| GC interval policy | #12c | **dropped for now** | A RAM risk against Music's headroom; most of the cost is gate calls (critique). |
| Fixed iterator-result shape | #12d | optional, low | S2c and S4 remove iterator-result allocation. |
| Small-block allocator front end | #13 = S0.16 | **moved to S5** | It becomes the design's S5 per-owner pools. Use per-class critical sections, not lock-free freelists (critique). |

**Superseded design items.** Read the design with these corrections:
- **Design S0.3 (interrupt word and polls; "AOT ABI v9 base"):** phase 2 did not build it. Phase 2 kept exact instruction accounting with a deferred counter and checkpoints (item 2), added a `#[repr(C)]` position record returned by `uvm_aot_enter` instead of design §7.1's context header, and kept AOT ABI v8. There is no interrupt word. AOT ABI v9 now starts in S1c, and S1b defines `POLL` as a checkpoint site (6.3).
- **`uvm-aot --fixed-shape`** (design S0.3) was not built; it moves to S1b (6.3).
- **Design §0.3 and §14 item 1 (flash before RAM):** superseded by the user's priority order in the README: performance, then RAM, then flash.
- **There is no phase 3c.** #1c was originally listed for phase 3a but was not implemented (confirmed during review on 2026-12-11); it is deferred, not completed; #12c is dropped, #12d is optional and #13 moved to S5 (table above). The hot-spot plan itself groups the fixes into waves A and B (hotspot §7).
- **The lead's 01:55 decision "the device ticks only at function entries and loop back-edges"** (design §0.1 "polls only where needed"): superseded by phase 2's checkpoint placement (every loop, and at most 256 instructions apart on every path).

### 5.1 S0.4: one header-based `Str` (shared strings)

**Goal:** a string constant, move or key never allocates.

**Win (est.):**
- string-equals 24-30 → 6-12 µs;
- string-switch-6 80-95 → 15-25 µs;
- string-concat about 55-65 → 12-20 µs;
- object-field-read about 31 → 12-15 µs;
- map-get about 43 → 22-27 µs;
- method −45 µs;
- class-allocation −0.1 ms once #6 is in;
- internal RAM +19-25 KB from constant strings and function names leaving internal RAM (about 24.6 KB of them today, measured: 19,356 + 5,244 B);
- flash +about 15 KB for `Str` headers (est.).

**Change** (design §12 S0.4 plus hotspot #5):
- A new `runtime/src/str.rs` with the 20-byte `uvm_str` header (design §5.2): reference count, flags, byte length, UTF-16 units, hash.
- `Value::String(Str)`. `CONST` and `MOVE` retain; immortal constants are never copied; `length` is O(1); equality has fast paths.
- In-place append for a uniquely owned grown string. String+String concatenation allocates once with exact capacity.
- `same_value_zero` and `Table::find` take a pointer-equality fast path.
- SFXI descriptor v3 stores the constant pool as flash records, and function names become `&'static str`. On the desktop, constants live in one immortal block per package.
- UVM≤37 quota rules are unchanged; `VALUE_BYTES` is pinned.

**Files:**
- `runtime/src/str.rs` (new), `runtime/src/lib.rs` (`Value`), `values.rs`, `execution.rs`;
- every `Value::String` match: `values*.rs`, `collections.rs`, `regexp*.rs`, `native*.rs`, `network*.rs`, `widgets.rs`, `ui_events.rs`, `frozen.rs`, `protocol.rs` and others;
- `runtime/src/aot.rs` (the constant helper);
- `aot/src/main.rs` and `aot/src/lib.rs` (the fixed-image writer), and the fixed loader;
- `docs/spec/aot-abi-v5.md` (descriptor v3).

**Tests:**
- **Unit:** allocation counting (string `CONST`, `MOVE`, argument passing and property keys allocate nothing); UTF-16 length for ASCII, BMP and astral strings; equality; Map keys; the fixed loader borrows constants (`runtime/src/tests_fixed_aot.rs`).
- **AOT parity:** `test:aot`.
- **Node:**
  - `tests/native-records.test.mjs` quota numbers unchanged;
  - `JSON.stringify`, SSR escaping and LVGL Text binding suites;
  - `tests/firmware-memory.test.mjs`.
- **Board:** the bench gate, plus internal RAM free after boot.

**Acceptance:** every quota and semantics test is unchanged, the string cases improve, and Music's internal RAM does not drop.

**Rollback:** revert, together with the descriptor v3 bump.

**Depends on:** the merge. It touches every phase-2 file. Effort 1-1.5 weeks.

### 5.2 S0.5: frame arena

**Goal:** calls stop allocating a register `Vec` per frame.

**Win (est.):** −5-12 µs per call outside 11-16 registers; with lean INVOKE, closure 135 → 40-60 µs.

**Change:**
- One growable register arena per owner replaces the per-call `Vec` in `push_frame`/`finish_call`, and the spare-vector mechanism goes away.
- Push only bumps a pointer; there is no initialization memcpy.
- Suspension moves the frame into the task, as today.
- The first chunk (about 2 KB) is in internal RAM, the rest in PSRAM. The size is decided by the bench and the RAM gate.
- Record `failure_function`/`failure_pc` before `finish_call` pops on a trap.
- Reset and disposal drop every slot.

**Files:** `runtime/src/execution.rs` (`push_frame`, `finish_call`), `lib.rs`, `async_state.rs`, `gc.rs` (roots), `threading.rs` (per-owner arena), and `async_execution.rs` if lean INVOKE is included.

**Tests:**
- **Unit:** `runtime/src/gc_tests.rs` arena roots; reset and panic cleanup (`runtime/src/tests.rs`).
- **Node:** call-depth parity at 32 through closures (`tests/native-calls.test.mjs`); `tests/finally.test.mjs`; the async and generator suites; reactive bindings through closures.
- **Board:** bench direct-call, closure-call and method-call; Music minimum free internal RAM; the owner stack.

**Rollback:** revert.

**Depends on:** S0.4. Effort about 1 week.

### 5.3 Optional interim items

#7a, #1b, lean INVOKE and #12d are specified in [design/hotspot-plan.md §4](design/hotspot-plan.md#4-the-fixes-in-rank-order), with the critique's corrections. Do them only if a real application needs the speed before the typed stage that replaces them. Each needs the user's agreement, given the direction above.

---

## 6. The typed-native route: P, S1a-S1c, S2a-S2d, S3a/S3b, S4, S5

**This was the main line of work until 2026-12-14.** It makes the TypeScript types trustworthy, then compiles every language operation to direct machine code over one typed heap shared by the interpreter and native code. Its open items now continue in the [NG stages](#execution-order-from-2026-12-14-ng1-to-ng10); the [traceability table](#where-the-s2a-to-s5-work-now-lives) names the stage for each.

The full design is [design/typed-lowering-design.md](design/typed-lowering-design.md):
- §4 rules and representations;
- §5 the typed heap;
- §6 the typed IR;
- §7 native code shapes;
- §8 parity;
- §9 package and firmware;
- §11 the AGENTS.md changes;
- §12 stages;
- §13 risks.

The rules are explained in [design/sound-types-study.md](design/sound-types-study.md). Each stage below gives the essentials; §12 of the design has the complete file and test lists.

**Rules for every stage** (design §12, with the gate corrected by hotspot §6):
1. Each stage lands as its own commit series, with the user's approval.
   - Run the related node tests and crate tests with `UVM_REQUIRE_LLVM=1`, one AOT-heavy suite at a time.
   - Run the full `npm test` and `cargo test --workspace` once, at the end of the sequence of stages (for the NG stages, in NG10). The user ordered this; it departs from the AGENTS.md sentence about changes crossing the compiler/runtime boundary, which NG1 amends ([principles](#principles-for-the-ng-stages)).
2. Board bench gate: see [Gate rules](#gate-rules).
3. Size audit: `node tools/firmware-size.mjs` on the VA build.
4. RAM: free internal RAM at idle, plus the minimum during Music playback. From S2a on, the minimum during a voice reply too, but only when the user runs the voice assistant.
5. Voice-assistant metrics (owner timer lag during replies, per-event time): only with the user present.
6. Desktop numbers come from `npm run bench:aot` and are never hardware results.
7. Every stage updates AGENTS.md and the specifications in the same change (design §11).

### 6.1 P: whole-program type flow and pruning

**Status** — Integrated in the main checkout with S1a. The following worktree notes describe the earlier Stage P development.

So far the worktree has:
- `compiler/typeflow.mjs` and `tests/typeflow.test.mjs`, both new;
- changes to `compiler/index.mjs`, `iterators.mjs`, `modules.mjs`, `async.mjs`, `sdk/catalog.mjs`, `sdk/thread/bindings.mjs`, `tools/silicts.mjs` and the docs.

**Goal:** know, at build time, which classes reach which sites, and remove code nothing can reach.

**Win:** VA flash −93.6 KB of functions (measured function sizes, [evidence/result-pruning.md](design/evidence/result-pruning.md)) plus an est. 72 KB of definition shrink, about 166 KB in all (est.). The stage-P agent measured −254,672 B of VA app image on the phase-1 base (3,958,464 → 3,703,792 B; measured, build; unverified, changes.md §7.4), more than the estimate because each removed function also had a native fast body and strict continuations. The biggest items are the Canvas2D `Context` methods (about 155 KB) and the TLS `Server` class (about 32 KB), both in the [unused-code audit](status/reports/firmware-unused-code-audit/).

**Change:**
- A context-insensitive, field-based type-flow analysis, solved as a least fixpoint together with reachability from startup and every package-table function.
- Getters, setters, methods and field reads/writes are tracked separately.
- Conservative fallbacks for `any`, casts, dynamic keys, `in`, `JSON.stringify` and implicit protocol names.
- Prune never-instantiated classes and dead members. Prune fields only when no enumeration can reach instances.
- Export class sets per site, the call graph with indirect-call targets, and per-function effect summaries, for S1a, S2a and S3a.
- A permanent `--no-prune` flag.

**Files:**
- `compiler/typeflow.mjs` (new);
- `compiler/classes.mjs` (skip dead members; generalizes `unusedClassMembers`);
- `compiler/modules.mjs` (replace `PURE_CLASSES`/`unusedPureClass*`);
- `compiler/index.mjs`;
- `sdk/thread/bindings.mjs` (drop the opt-in);
- `tools/silicts.mjs` (the flag).

**Tests:**
- **Node:** `tests/typeflow.test.mjs`:
  - a getter-only read keeps the getter, not the setter;
  - compound assignment keeps both;
  - an extracted method is kept;
  - a dynamic key keeps all members;
  - a never-instantiated class is pruned;
  - decorator references keep their targets;
  - `Object.keys` and stringify output are unchanged;
  - the Canvas2D and TLS `Server` pruning happens in a VA fixture.

  Every example compiles, and `tests/integration.test.mjs` and `tests/application.test.mjs` are unchanged.
- **Soundness review:** probes showing that members reachable only through dynamic or reflective paths are never pruned.

**Acceptance:**
- Emitted packages differ from `--no-prune` builds only by pruned code.
- The VA firmware builds and shrinks by roughly the estimate.
- All tests pass.

**Rollback:** `--no-prune`, then revert.

**Depends on:** phase 1. It merges in item 4. Effort about 2 weeks.

### 6.2 S1a: sound rules as compile errors

**Status:** S1a is integrated into the main working checkout, with the source worktree retained. Both any and unknown are rejected. Main SDK/project checks, all 42 example compilations, 322 focused source/interpreter tests and 39 class tests pass. The merged Rust workspace passes 806 tests with 3 intentional ignores. Core LLVM cases pass across the full run and focused correction rerun; SSR O0/O2 parity and the basic-board firmware build/verification pass. The final default-argument fix passes 217 sound-type tests. See [NEXT.md](NEXT.md) and the [board checks](es3c28p-typed-checks.md) for follow-up verification and remaining gates. This stage establishes source contracts; it does not remove MCU language-operation helpers.

**Goal:** every unsound construct is a compile error, so later stages can trust the types completely. The same compiler gives the same errors for the simulator and the board.

**Win:** stronger source contracts that enable S1c and S2a. General typed-native lowering remains pending. This stage also contains explicit boundary corrections: concrete catch bindings, representation-aware Error field access, `HttpError.name`, and type-preserving SSR snapshot binding v2, alongside pruning, `at()` and source/SDK migrations. These differences require correctness checks; they are not a claim that all emitted packages remain byte-identical.

**Change** (design §4.1, [sound-types-study.md](design/sound-types-study.md), and the user's settled decisions in [README.md](README.md#strict-typing-rust-like-enforced-by-the-compiler)):
- `compiler/sound.mjs` checks every assignability site. The rules:
  - no `any` or `unknown` in application code or public SDK contracts;
  - casts are safe upcasts, `as const`, or bounded independently proven class/common-member uses; incomplete Stage P results are not cast evidence;
  - method and setter parameters are contravariant; mutable fields, elements and index signatures are invariant; readonly is covariant;
  - no implicit index signatures, and optional parameters cannot be dropped;
  - numeric kinds are disjoint from `number` everywhere (C1);
  - classes are nominal;
  - narrowing works only for const locals and never-reassigned parameters, and is lost across calls, `await`, `yield` and stores ("bind it to a const first"); getters never narrow;
  - `void` values are unusable (C4);
  - type predicates and assertion functions are proven by their bodies;
  - overloads only in trusted `.d.ts` files;
  - no `!:` and no `let x!:`;
  - two-phase constructors;
  - provable TDZ reads are rejected (C9);
  - no holes;
  - non-Promise thenables are rejected (C3);
  - `yield` is typed `TNext | undefined` (C5);
  - extracting a method that uses `this` is rejected.
- A SilicTS standard library: `noLib` plus `sdk/lib/silicts.d.ts`, with neither `any` nor `unknown` and corrected result types. Raw `JSON.parse` returns the closed JSON domain `JsonValue`; typed schema decoding remains later work.
- `exactOptionalPropertyTypes`, `noImplicitOverride` and `noImplicitReturns` are turned on.
- `Array.at`, string `at` and buffer `at` are built from existing opcodes.
- Migrate the SDK and the examples: about 25 sites ([evidence/report-holes.md](design/evidence/report-holes.md)), the 29 kind widenings in `examples/music` ([sound-type-probes/widen.txt](design/sound-type-probes/widen.txt)) and the SDK `Fields`/`Headers` types. The benchmark's `jsonParse` uses `tryParse` plus narrowing.
- `docs/sound-types.md` and the AGENTS.md sound-rules paragraph.

**Files:**
- `compiler/sound.mjs` (new), `compiler/index.mjs`, `compiler/primitives.mjs`, `compiler/library.mjs`;
- `sdk/lib/silicts.d.ts` (new), `sdk/canvas/index.ts`, `sdk/thread/*`, `sdk/http/*`;
- `examples/music/*`, `examples/wifi-server/*` (never read `config.ts`), `examples/benchmark/main.ts`;
- `tsconfig.json`;
- docs.

**Tests:**
- **Node:**
  - a new `tests/sound-types.test.mjs`: C1-C9 and every probe in [design/sound-type-probes/](design/sound-type-probes/) as rejection fixtures with exact messages, plus acceptance fixtures;
  - `tests/native-calls.test.mjs:72-94` and `tests/loose-equality.test.mjs` rewritten;
  - every test that compiles examples or SDK modules;
  - `tests/register-allocation.test.mjs`;
  - the language, class, iterator, async and JSON tests.
- **AOT parity:** `test:aot`.
- **Unit:** `cargo test --workspace` if Rust changes.

**Acceptance:**
- Every probe that demonstrates a hole is rejected with the rule's message.
- Every example and SDK module compiles.
- Compare packages where executable source contracts are unchanged. For intentional differences from pruning, `at()`, strict source/SDK migrations, concrete catch/Error handling, `HttpError.name` and SSR snapshot v2, record the semantic difference and verify the affected source, interpreter and AOT behavior. Do not use a blanket byte-identity claim or treat these corrections as general typed-native lowering.
- The firmware of the seven examples builds and verifies.

**Rollback:** revert. The language rules are settled by the user, so there is no permanent escape hatch.

**Depends on:** P. Effort 2-3 weeks.

### 6.3 S1b: UVM38 skeleton, panic and Option opcodes, verifier, checked mode

**Status** — The CLI and benchmarks produce [UVM38](../spec/package-v38.md). The first increment covers register representations, host verification, checked interpretation, fixed-image stripping and argument-window reuse. The second increment implements panic, non-null unwrap, required dictionary reads, checked sequence and binary access, optional `.at()` and safe length changes. ABI v8 gains additive entry points. The fixed descriptor remains v2. The combined third increment adds explicit tag tests, boxing and unboxing, checkpoint placement proofs, direct call contracts and the first closed-instance method specialization. The low-level compiler can still generate earlier test fixtures.

**Goal:** the bytecode becomes a typed IR (UVM38, magic `UVMc`), checked by an independent verifier. The simulator runs it in checked typed-register mode, so typed bugs trap on the desktop exactly as they would on the board.

**Win:** correctness, and it enables S1c. No speed change on the board (est., within the gate).

**Change:**
- A type section with feature `TYPED`.
- `compiler/types.mjs` maps types to representations; registers are shared only within a representation.
- New opcodes `POLL`, `PANIC`, `UNWRAP`, `TAG_TEST`, `BOX`, `UNBOX`, `SEQ_GET`/`SEQ_SET`/`SEQ_AT` and `SEQ_OP` (length, truncate). Legacy heap reads are `Dyn` and need an explicit `UNBOX`.
- `runtime/src/typed/verify.rs`, run by `uvm-aot` and the safe loaders.
- The interpreter runs checked mode by default, with `--unchecked-types` for profiling.
- The AOT lowers the new opcodes; `UNWRAP`, `SEQ_*` and `UNBOX` branch to a cold panic.
- VM firmware runs unchecked and does not link the verifier.

**Files:**
- compiler: `compiler/bytecode.mjs` (opcodes 65-70: `POLL`, `PANIC`, `UNWRAP`, `TAG_TEST`, `BOX`, `UNBOX`; and 81-84: `SEQ_GET`/`SEQ_SET`/`SEQ_AT`/`SEQ_OP`; magic; section writer), `compiler/types.mjs` (new), `compiler/index.mjs`, `compiler/registers.mjs`;
  - **Opcode conflict in the design:** design §12 gives S1b "`OP` 65-73", but 71-73 are `CAST_CLASS`, `STRUCT_NEW` and `FIELD_GET`, which design §12 gives to S2a ("`OP` 71-80, 88"). Take 65-70 and 81-84 here. Design §12's S1b verifier test "unproven `CAST_CLASS`" then also moves to S2a, unless S1b decides to take `CAST_CLASS` (71) alone; record that choice in `docs/spec/package-v38.md`.
  - The magic chain in `compiler/bytecode.mjs` (`version === 37 ? 'UVMb' : …` near line 403) gains `version === 38 ? 'UVMc'`, and version selection must choose 38 for every new compile.
- runtime: `runtime/src/lib.rs` (`PACKAGE_MAGICS`, today `[[u8; 4]; 37]`, gains `*b"UVMc"`; section loading), `runtime/src/typed/{mod,verify,panic,reps}.rs` (new), `runtime/src/execution.rs`;
- aot: `aot/src/ir.rs`, `aot/src/lib.rs`, and `aot/src/main.rs` (strip the type section when deriving the fixed image);
- tools: `tools/firmware-package-policy.mjs` (version and image checks), `tools/verify-firmware.mjs`;
- docs: `docs/spec/package-v38.md` (new), `docs/spec/aot-abi-v5.md` (the fixed-image header says "source package version (1..37)"; make it 1..38), AGENTS.md (design §11.1).

**ABI and image versions (recommendation; confirm when S1b starts and record the choice here):**
- S1b keeps AOT ABI v8 (`ABI_VERSION` = 8 in `runtime/src/aot.rs`) and `FIXED_EXECUTION_VERSION` = 2. AOT ABI v9 is created in S1c, which adds feature `TYPED`.
- If S1b's new helpers or the stripped type section change what a registration or a fixed image may contain, bump the version that covers it instead of relying on link errors.
- Coordinate the fixed-image descriptor version with S0.4, which plans SFXI descriptor v3.

**`POLL` against what phase 2 built:** phase 2 implemented checkpoints (a deferred instruction counter of at most 256, settled by `uvm_aot_checkpoint` at compiler-placed check sites) and a `#[repr(C)]` position record from `uvm_aot_enter`, not design S0.3's interrupt word. Define `POLL` as a compiler-placed checkpoint site that the AOT lowers to phase 2's checkpoint, not as design S0.3's interrupt-word poll. The verifier's "missing back-edge `POLL`" check then checks the same placement rule as phase 2's (every loop, and at most 256 instructions apart on every path).

**Delivered prerequisites**

- `uvm-aot --fixed-shape` emits the firmware dispatch shape for host parity tests.
- `build` emits UVM38 for all targets. `--package-version 38` optionally pins the current format.

**Tests:**
- **Unit:** `runtime/src/typed/verify_tests.rs` negative cases; a checked-mode trap on a hand-corrupted type table.
- **Panic parity:** the same kind, message, function and pc in the interpreter, desktop fixed-shape AOT and board `--test-mode`, for:
  - `x!`;
  - an out-of-range `a[i]`;
  - an append at `length`;
  - a write past `length`;
  - a missing key;
  - `length` growth.
- **Node:** `tests/register-allocation.test.mjs` (sharing within a representation); the version assertions in the package tests: the section parser `tests/package-sections.mjs` (`version >= 37` branches), `tests/board-packages.test.mjs`, and every test that expects the `UVMb` magic or version 37 (21 files in the main checkout on 2026-12-11, found with `grep -rlE "UVMb|=== 37|, 37\)" tests/`, among them `widget-records`, `compiler`, `aot`, `assets`, `fonts`, `loops` and `video`); `runtime/src/tests_fixed_aot.rs`, which cross-checks `PACKAGE_MAGICS` against `compiler/bytecode.mjs`; the full `npm test` and `cargo test --workspace` (format change).
- **Board:** a `--test-mode` panic-parity run, and the bench gate.

**Acceptance:**
- The verifier rejects every negative case.
- Panics match across executors.
- Checked mode costs ≤15% in the simulator (target).
- The board bench passes the gate.

**Updated December 12, 2026.** The user dropped backward compatibility as a goal. Application builds use one format across all targets. Rebuild older packages from source. The historical UVM37 rollback plan is superseded.

**Depends on:** S1a, and the merge. Effort about 3 weeks.

**Open user questions that arrive here:** the panic message contents on the board, and the 1,024-container limit (design §14).

### 6.4 S1c: one guard-free native body per function

**Status** — Implemented for current UVM38 builds under [ABI v9](../spec/aot-abi-v9.md). Fixed builds contain one body per registered function. The 42-example audit covered 1,464 functions. Verified scalars can stay native across effects, and the selected saved values arrive at the entry checkpoint. Dynamic inputs still require explicit assertions. Storage and property operations can still call managed services. Desktop instruction budgets retain exact per-PC charges.

[Measured results](es3c28p-typed-checks.md#s1c-typed-native-firmware) include one accepted exception to the timing threshold. Direct calls increased by 15 ns after loop subtraction (+5.77%, or +2.40% including loop overhead). All other benchmark cases met the 3% limit then in force; the [gate rules](#gate-rules) of 2026-12-14 replace it. Voice Assistant saved 350,784 bytes against the same package with legacy lowering. The larger estimate below used an earlier dual-body build and includes code removed in other stages.

**Goal:** native code trusts the verified types. Each function has one body, with no strict copies, no entry, restore or reload guards, and no deoptimization.

**Win (est.):**
- VA flash −0.75-0.9 MB, the largest single flash item. The measured upper bound of strict code is 1.03 MB ([evidence/report-guards.md](design/evidence/report-guards.md)).
- Every function runs at fast-path speed.
- About 2 KB less native stack at full depth.

**Change:**
- Representations come from the verified table; scalars stay in SSA.
- Legacy heap reads use `UNBOX`: a compare and a cold trap.
- Fixed firmware gets one body per function: no wrapper, `_strict`, `enter_strict` or `try_get_*`.
- The desktop keeps an unbudgeted body plus a budgeted typed body, with exact charges.
- Feature `TYPED` in AOT ABI v9.

**Files:**
- aot: `aot/src/{lib,scalar,property,integer}.rs`;
- runtime: `runtime/src/aot.rs`;
- tools: `tools/verify-firmware.mjs`, `tools/firmware-thread-stacks.mjs`;
- docs: `docs/spec/aot-abi-v9.md` (new), AGENTS.md.

**Tests:**
- **Unit:** `aot/tests/fixed_firmware.rs` (single body, no strict symbols); `aot/tests/lowering.rs` (no `guard_fallback`); the scalar and property tests kept for ABI v8.
- **Differential:** a new `tests/differential.test.mjs` across the interpreter, desktop AOT and fixed shape, plus an i686 leg.
- **Node:** `tests/thread-stacks.test.mjs`; the async, generator and finally suites.
- **Board:** the full bench, the size audit, and the owner stack.

**Acceptance:**
- No strict symbol in fixed firmware.
- Differential parity.
- The bench gate.
- The VA shrinks by roughly the estimate.

**Rollback** uses `uvm-aot --legacy-lowering` or the same switch on `silicts.mjs aot` and `firmware`. ABI v8 still verifies the package and skips the typed representation optimizations.

**Depends on:** S1b. Effort about 2 weeks.

### 6.5 S2a: typed heap, structs, classes, interfaces, methods

**Status** — [Closed record arguments](../object-layout-guide.md#passing-a-record-to-a-private-helper) can stay entirely in native registers. Fixed owners retain exact fields across private calls, factories, arrays and eligible callbacks. Read-only mixed literals can fold after arbitrary startup effects when initialization dominates every use. Wide mixed bodies and direct traced field operations are linked on demand. Private aliases, retained arrays and module consumers can use direct traced slots only when every live allocation has the complete proven layout. Closed scalar and mixed layouts keep the class ID in the descriptor, including across factory calls. A private caller proof can remove a class family after earlier top-level effects when initialization dominates all uses. The planner groups up to 256 closed receivers and uses direct calls or scalar expressions. A retained array can contain unrelated implementations with proven field layouts. Identity uses the same class ID order for erased and retained prototypes. A class and its descendants form an ID interval. Folded checks can release the entire inert definition family. A private helper that captures state can still use the ID when it cannot accept a selector. Local stores keep sibling classes distinct until the compiler has grouped all observed methods and identity tests, including those in private callees. [Transparent wrappers](../classes-guide.md#calling-an-override-through-this) can select the inner override at the caller. Shared implementations require no extra branch. Mixed implementations share an [expansion budget](../../tests/class-dispatch-budget.test.mjs) of 1,024 estimated branch and call instructions per concrete class set. Direct outer calls remain available after the forwarding budget runs out. [Tests](../../tests/class-native-plans.test.mjs) cover default argument captures, getter and setter overrides, shadowing and initialization order. Observable identity, dynamic keys, decorators and open receivers retain their original semantics. The full replacement heap and opcode list below describe the original design, not prerequisites of the current encoding.

**Goal:** objects have fixed layouts in one typed heap used by both executors, and calls are direct. This replaces property lookup, shapes and dictionaries for typed code.

**Win (after-S2a column est., design §7.13 and §10):**

| Measure | Today | After S2a (est.) |
|---|---|---|
| class-field-read (benchmark) | 155.3 µs default cache; 75.9 µs f4 (measured, phase-1 code) | 0.05-0.1 µs |
| object-field-read (benchmark) | 34.4 µs default; 29.0 µs f4 (measured) | 0.05-0.1 µs |
| method-call (benchmark) | 696.5 µs default; 175.9 µs f4 (measured) | 1-4 µs |
| Buffer/string field read | 248 / 292 µs (measured 2026-12-10 on the VA firmware with an earlier runtime; not a benchmark case) | 0.2-0.5 µs, or 0 when borrowed |
| Mallocs per object | 2 | 1 |
| 4-`f64` class instance | about 172 B | 40 B |
| Definitions | 317,671 B of code | about 5-20 KB of tables |
| VA flash | | −0.3-0.45 MB |

The design's own "today" figures (a 37 µs scalar field read, a ≥40 µs method call and an 8 µs empty-loop step) come from 2026-12-10 voice-assistant board timings with an earlier runtime and a different timing loop, and from estimates. They do not match the benchmark, whose empty-loop step is 0.686 µs. Use the benchmark baselines above for every gate; phase 3a and phase 2 will move them before S2a starts.

**Package and ABI:** no new package version. S2a sets UVM38 type-section feature bit 1 (`HEAP`, design §6.1) and adds the `HEAP` feature, descriptor tables and layout fingerprint to AOT ABI v9 (created in S1c).

**Change:**
- **Runtime:** `runtime/src/typed/{heap,layout,class,desc}.rs`:
  - an 8-byte header and `ObjRef`;
  - logical-size O(1) quotas;
  - descriptor tracing;
  - `ACYCLIC` registration (item 7);
  - `Value::Heap`;
  - module static structs;
  - built-in error classes.
- **Compiler:**
  - classes lower to `STRUCT_NEW` with static descriptors; undecorated classes have no definition function;
  - decorated classes get RAM vtables;
  - object literals use P's layout unification;
  - interfaces get `CALL_VIRTUAL`/`CALL_IFACE`, and downcasts `CAST_CLASS`;
  - `MODULE_GET`/`MODULE_SET`;
  - private fields become slots; dictionaries become `Dict`.
- **AOT:** inline field access, class-range `instanceof`, dispatch tables, and typed calls through the arena frame protocol.
- **Fixed builder:** descriptor statics and a layout fingerprint. Feature `HEAP`.

**Files:**
- runtime: `runtime/src/typed/*`, `runtime/src/{lib,values,gc,frozen,execution}.rs`;
- compiler: `compiler/classes.mjs` (rewrite), `compiler/records.mjs`, `compiler/library.mjs`, `compiler/typeflow.mjs` (layouts), `compiler/bytecode.mjs`;
- aot: `aot/src/lib.rs`, `aot/src/heap.rs` (new), `aot/src/main.rs`;
- docs: `docs/spec/package-v38.md`, `docs/spec/aot-abi-v9.md`, `docs/classes-guide.md`, `docs/object-layout-guide.md`.

**Tests:**
- **Node:**
  - the class suites and a new `tests/typed-heap.test.mjs`: inheritance, `super`, accessors, statics, private brands, `instanceof`, `extends Error`;
  - interfaces with 1, 2 and 5 implementers;
  - both smart-downcast forms;
  - enumeration and stringify order;
  - optional presence;
  - Frozen structs across threads;
  - quotas identical on x86-64, i686 and the board;
  - `examples/classes/meter.ts` decorators;
  - no `__get_property` in UVM38 output;
  - `--typed-debug` layout assertions.
- **Unit:** `runtime/src/gc_tests.rs`: a collector cycle through struct fields; acyclic layouts are not tracked.
- **Board:** the class-field, object-field, method-call and class-allocation cases; the size audit; Music minimum internal RAM.

**Acceptance:**
- Parity in every suite.
- The field and method cases reach the microsecond range on the board.
- No internal-RAM regression in Music.

**Rollback:** `--legacy-objects` (objects as `Dyn` legacy objects inside UVM38) until S2c lands.

**Depends on:** S1c, and P's analysis. Effort about 4 weeks.

### 6.6 S2b: typed JSON decode

**Status** — The [typed decoder](../collections-guide.md#typed-json-input) accepts UTF-8 views, exact integers, tuples, unions, Base64 and HTTP bodies. The compiler shares schemas, selects ordered direct stores for eligible records and prebuilds bounded flat literal records. Flat records can stage unchanged arguments and charge one bounded transaction. Long plain strings use aligned four-byte scans and defer the rest of their fingerprint until it is needed. The decoder checks ordered keys against the actual input before publishing fresh results. The speed profile can reuse an unobserved previous result after assignment. A shared required prefix can precede optional keys. Eligible escaped strings decode into exact final storage. Direct reads and object bindings can return a required scalar or select fields through nested records, array elements and tuples. Objects through 64 fields use compact masks. Wider objects can select up to 256 fields. Byte, shape and quota checks still apply. Private read-only consumers can preserve a projection through multiple exits. Small exponents use integer scaling before rounding. Projected numeric arrays skip conversion for discarded elements only when the declared width cannot overflow. Live service measurements remain open.

### 6.7 S2c: native lists, bytes, strings, loops

**Status** — Dense lists, numeric callback loops, packed reads and writes and ordinary numeric buffer views have native paths. Proven windows preserve subview offsets and skip redundant bounds checks. Map and Set use insertion-ordered cursors, direct write entries and an adaptive index. Ordered numeric keys can avoid an extra hash allocation. The compiler can project a private next result, cache a loop-invariant lookup at first use and pass changing single-use numeric keys to native lookups. A growing sum no longer discards proven integer bounds for independent counters. Eligible dense numeric lookups reuse a verified receiver. A guarded cursor step projects numeric values into native arithmetic. It can forward a stable iterator window and the accumulated total when the setup copies have no other observer. Short packed callbacks can bind up to three local constants. An isolated numeric push followed by an unobserved matching pop can forward the value after one checked pass, subject to the live memory limit. Generic callbacks, observable iterator results and aliasing or resizing loops retain checked paths.

**Goal:** arrays, buffers and strings are accessed like C++: dense, with known element kinds and hoisted bounds checks. See items [9](#9-strings) and [10](#10-arrays).

**Win (est.):**
- element access 6-10 cycles plus the arithmetic;
- `readInt16LE` 16 µs → 7-10 cycles;
- `for-of` over arrays becomes an index loop;
- string `switch` costs 1-3 µs (`STR_SWITCH`);
- audio paths become memcpy-bound.

**Change:**
- `List(K)` native access (span helper hoisted, inline loads and stores, `push` through a helper, append at `length`, truncation).
- Bounds-check elimination by loop-condition dominance plus effect summaries.
- `Array.map` and friends become typed loops with inlined literal callbacks.
- Bytes spans with inline `readInt*`/`writeInt*`.
- `STR_OP` (concat_n, append, eq, len, code_at, slice) and `STR_SWITCH`.
- Integer kinds for SDK loop state.
- Feature `SEQ`.

**Files:**
- aot: `aot/src/heap.rs`, `aot/src/seq.rs` (new), `aot/src/integer.rs` (the `-0` bit);
- runtime: `runtime/src/typed/{list,seq}.rs`, `runtime/src/buffers.rs`, `runtime/src/str.rs`;
- compiler: `compiler/library.mjs`, `compiler/buffers.mjs`, `compiler/iterators.mjs`.

**Tests:**
- **Node:**
  - array semantics (append, out-of-range panic, truncation, no holes);
  - `Array.map` mutation and snapshot (`tests/collections-aot.test.mjs`);
  - `tests/packed-memory.test.mjs`;
  - `tests/native-buffers.test.mjs`;
  - string switch and concatenation parity;
  - `-0` cases.
- **IR tests:** no bounds check in mutation-free counted loops; the bound is reloaded after a `push` in the body.
- **Board:** the array, buffer and string cases.

**Rollback:** revert; lists keep S2a's helper access.

**Depends on:** S2a. Effort about 3 weeks.

### 6.8 S2d: gate legacy machinery out of UVM38 fixed firmware

**Status** — Fixed firmware omits unreachable operations including unused object creation, get/set, accessor probes, conversions, bitwise operations and collections. Fixed registrations share immutable tables and omit references to adapters and bodies for verified direct-only targets. Field-only programs can omit the packed allocator. Verification rejects unrequested property helpers. Compound flags respect short-circuit evaluation. Owner queue and callback storage checks compare the linked symbols with the selected feature set. Dynamic property use and observable prototypes still require their implementation.

**Goal and win:** UVM38 fixed images stop linking shapes, packed records, prototype chains, property kernels, bridges and ABI v8 helpers. Est. −40-150 KB of `uvm_runtime`.

**Files:** `runtime/Cargo.toml` (a `legacy-objects` feature), `runtime/src/{object_shapes,record_layout,async_execution,aot}.rs` (cfg), `tools/firmware-features.mjs`, `tools/firmware-package-policy.mjs`, `tools/verify-firmware.mjs`.

**Tests:**
- Fixed builds of every example link and pass their `--test-mode` smoke checks.
- verify-firmware symbol checks.
- The desktop and VM firmware keep every feature.

**Rollback:** re-enable the feature.

**Depends on:** S2c. Effort about 3 days.

### 6.9 S3a: native calling convention, SSA references, Rule L

**Status** — Private scalar calls support nested forward branches with exact executed-path accounting up to 8 levels and 128 expanded instructions. [Borrowed return projection](../spec/aot-abi-v9.md#projecting-a-borrowed-return) tracks aliases across bounded control flow and terminal argument permutations. Both executors respect [allocation-owner releases](../spec/package-v38.md#reference-lifetimes). A stageable argument retains its owner through verified retries. The ownership proof tracks the prior destination of a failed call and a local throw on their respective handler edges. It keeps the first quota-bearing copy. Writes, transfers and releases invalidate affected facts. Read-only record helpers can take separate native scalars through multiple relays and conditional exits. A write on any branch preserves the receiver. Simple arithmetic overrides read fields in the caller when the argument and receiver evaluation order can be preserved. The [ownership pass](../../aot/src/refs.rs) proves partial loans and last-use transfers. [Available copies](../spec/aot-abi-v9.md#redundant-copies-at-control-flow-joins) remove repeated reference preparation through different temporary registers after a join. The worker stack planner accounts for the peak temporary path separately from nested call frames, including the non-reentrant opcode 55 value and JSON operations. A verified call-depth bound can remove a redundant check. A possible recursive or indirect target keeps the depth trap. The [length projection](../../compiler/literal-length.mjs) specializes private selectors over string literals, keeping the flag evaluation and UTF-16 length. Unrestricted SSA references, inline reference counting and full per-function cleanup ladders remain design goals for paths outside these proofs.

**Goal:** native references live in SSA registers, with inline retain and release, +0 borrowed parameters, `fastcc` typed calls, and string constants as flash addresses.

**Win (est.):**
- call 15-40 cycles;
- field access 2-6 cycles;
- no `move`/`const`/`set_number`/`prepare_call` helpers on typed paths.

**Change:**
- Rule L kill points (`LIFETIME_KILL`) are computed once by the verifier and applied by both executors, so free points, quota traps and collections match (design §5.8).
- Static depth rule.
- Per-function cleanup ladders shared by thrown exceptions and panics.
- Stack planner update.
- Feature `SSA_REFS`.

**Files:**
- aot: `aot/src/lib.rs`, `aot/src/calls.rs` (new), `aot/src/refs.rs` (new);
- runtime: `runtime/src/typed/{liveness,heap}.rs`, `runtime/src/execution.rs`, `runtime/src/aot.rs`;
- tools: `tools/firmware-thread-stacks.mjs`;
- docs.

**Tests:**
- **Unit and node:**
  - `--typed-debug` finds zero live objects after disposal for every fixture;
  - [Windows x64 AddressSanitizer](../../tools/check-reference-asan.mjs) on generated field loads, with wider coverage pending,
  - throw and panic release paths;
  - a new `tests/quota-parity.test.mjs` (the same allocation index fails in both executors);
  - collector stress;
  - depth-32 parity;
  - [seeded differential checks](../../tools/typed-fuzz.mjs) against Node, checked interpretation and native execution,
  - `tests/thread-stacks.test.mjs`.
- **Board:** the call, field, allocation and string cases; native stack high water; the size audit.

**Rollback:** clear `LIFETIME_KILL` and use the S2 emitter. Both are kept for one release.

**Depends on:** S2d. Effort 3-4 weeks.

### 6.10 S3b: typed closures, cells, callbacks, native shims, LVGL bindings

**Status** — Selected local arrows, including short arithmetic callbacks in nested blocks, and read-only scalar captures use direct native entries with capture arguments and shared function bodies. Widget handlers transfer captures and inputs directly to callee slots. Bindings and owner turns reuse masks. Verified ABI2 imports get direct signature-specific shims. Synchronous callbacks can reuse the caller's register allocation while retaining separate frame boundaries. A private synchronous callback can receive an initialized enclosing cell directly. Escaping mutable captures and general event entry points still use managed storage.

**Win (est.):** closure call about 1 µs; `timer.getMicroseconds` 19 µs → 60-150 cycles; widget binding refresh without `display()` allocation.

**Change:**
- `CLOSURE_NEW` with typed captures, cells for mutated captures, and static closures.
- Typed entry trampolines for timers, frames, events, GPIO, `onData` and Promise reactions.
- Generated typed native shims with direct ABI2 calls.
- Typed LVGL binding entries.
- Feature `CLOSURES`.

**Files:**
- compiler: `compiler/async.mjs`, `compiler/index.mjs`, `compiler/callback-contracts.mjs`;
- runtime: `runtime/src/typed/closure.rs`, `runtime/src/{native,native_async,ui_events,widgets,lib}.rs`;
- tools: `tools/bindgen.mjs`;
- aot: `aot/src/calls.rs`.

**Tests:**
- **Node:**
  - per-iteration `let` capture;
  - typed timer, UI, GPIO and `onData` callbacks;
  - `tests/native-calls.test.mjs`, `tests/native-widgets.test.mjs`, `tests/reactive_widgets.test.mjs`, `tests/canvas-native.test.mjs`.
- **Board:** closure-call; widget refresh time.

**Rollback:** the S3a slot form.

**Depends on:** S3a. Effort 2-3 weeks.

### 6.11 S4: typed async and generator frames

**Status** — Sparse resumable frames pack scalars at their verified widths. Small settlements stay inline. Eligible counted generators lower to loops, and proven private async iteration skips redundant protocol work while retaining a real await. A resumed owner can reuse its frame when no Promise job is ahead of it. Verified scalar loops defer spills until suspension or a managed consumer. Every suspension must either release the slot or retain its verified writeback. The ESP32 owner can resume after a pinned-core idle acknowledgement. Directly awaited scalar resolutions, eligible timer callbacks and private conditional iterator steps can avoid allocation. An eligible reference can survive an await in its original owner. Numeric generator filters preserve microtask order and cleanup. Private numeric factories may use owner parameters and bit masks. Actual promise turns, capacity checks and async-from-sync ordering remain observable. General protocols, escaping results and unproved continuations retain managed state.

**Win (est.):**
- no boxing on resume (77-117 registers in the VA's `open`, `reply` and `talk`);
- a suspended task takes 2.8 KB → 0.1-0.3 KB.

**Change:**
- Frame structs hold only the values live across a suspension.
- Typed `Promise<T>` payloads.
- Generator `for-of` without `IteratorResult` allocation.
- Feature `FRAMES`. UVM38 is frozen at the end of this stage.

**Files:**
- compiler: `compiler/async.mjs`, `compiler/generators.mjs`;
- runtime: `runtime/src/{async_state,async_execution,promise_execution,generator_state,generator_execution}.rs`;
- aot: `aot/src/frames.rs` (new).

**Tests:**
- **Node:** async ordering, `finally` across `await`, cancel while suspended, generator `return`/`throw`/IteratorClose precedence, and microtask order parity (`tests/async*.test.mjs`, `tests/iterator-generators*.test.mjs`, `tests/labelled-async-loops*.test.mjs`).
- **Board:** the VA event loop, with the user present.

**Rollback:** clear `FRAMES`.

**Depends on:** S3b. Effort 2-3 weeks.

### 6.12 S5: measured refinements

**Status** — The speed profile reuses bounded scalar and numeric list blocks and an eligible JSON record. Fixed firmware borrows immutable registration tables, strings, layouts and suspension masks. The loader can skip the constants, state rows and function headers in a single seek. Later wire tables still need decoding. Verified typed pools include all tags through 10, including BigInts through 4,096 bits. Wide literal magnitudes can stay in flash during equality and hash operations. Immutable plans reside in flash and each owner creates private schema caches. Two same-sized scalar blocks may share the existing 256-byte reuse budget. [Board measurements](es3c28p-typed-checks.md) cover the actual costs. The speed profile can group four scalar records per backing allocation with a bounded allowance for holes. Non-BigInt ESP-IDF builds pack exact numeric payloads on four-byte boundaries. Literal switches support a second collision-free projection and lazy loop-invariant dispatch. Private literal choices can dispatch as ordinals across switches with different labels and ordering. [Host panic symbols](../debugging-and-profiling.md) are optional for six typed traps and 32 fatal execution diagnostics. The 256-byte spare pool accepts fully retired groups as well as individual bodies. Live aliases and weak cursors prevent page reuse. General pooling and larger composite constant tables require separate lifetime and performance evidence.

| Refinement | Win (est.) |
|---|---|
| **Generated Rust statics** replace fixed-image parsing; nothing is parsed at mount | mount time; flash |
| **Per-owner size-class pools** with an internal-RAM budget and PSRAM spill. This is hotspot #13: use per-class critical sections | small alloc+free 5-12 µs (measured: about 8.1 µs per pair) → 0.3-1 µs |
| **Escape analysis**: non-escaping structs on the native stack | |
| **Wider borrow inference** | |
| **`StrEnum`** for literal unions | |
| **Promotions**: Bytes as a native ref, typed Map/Set/Dict, same-layout frozen arenas | only if the bench shows them hot |
| **Panic sites symbolized on the host**, so firmware stores no panic text | flash |
| **Rust opt-level 2 and the 32 KB I-cache** | already taken by item 4 (f4) |

**Depends on:** S4, or earlier per item once its prerequisites exist. Generated statics need S2a's descriptors.

---

## 7. Hybrid cycle collection

**Status:** The [collector policy](../memory-stability.md#proving-that-a-collector-can-be-omitted) excludes sealed numeric bodies, numeric lists, capture-free callables and plain errors without nested errors from the graph. Proven acyclic programs can skip collection in the simulator and omit it in firmware. The compiler warns about field paths and some self-captures. Candidate-only tracking (now NG10) and a decision on weak references remain open.

**User decision (2026-12-11, 08:45):**
- Keep reference counting with deterministic frees, and add no tracing GC.
- The build proves which types can form reference cycles. Objects of other types are never tracked.
- If no type in the program can form a cycle, the cycle collector is not linked at all. Otherwise it examines only candidates of cycle-capable types, never the whole heap.
- The build warns at each cycle-capable field and suggests `WeakRef`.

**Today:**
- The trial-deletion collector (`runtime/src/gc.rs`) skips proven leaves. An isolated mutable owner without outgoing edges can avoid a graph entry for this pass. Weak quota entries still receive a visit.
- It runs at allocation-pressure boundaries every 64 managed allocations (`ALLOCATION_INTERVAL`).
- Each collection costs about 1-2 ms on the benchmark heap (est.), about 15-30 µs amortized per allocation (est.), and more on larger heaps.
- Phase 3a reduced the cost of the gate and graph hashing (#12a/#12b). The current collector discovers edges while seeding weak owners. Only objects that need tracing or that are reachable from those edges enter the graph.

**Goal:** collection cost is zero for acyclic programs, and proportional to the cycle-capable candidates otherwise.

**Change:**
1. **Cycle-capability analysis (a P follow-up or the first step of S2a; not in the current P stage).**
   - Over the closed type graph from `compiler/typeflow.mjs`, a layout is *acyclic* when no path of reference fields can reach a cycle-capable layout.
   - The rule is design §5.9's: closures, cells, frames, Promise, `Dyn`, and Map/Set/Dict values are cycle-capable when their element types allow it.
   - The result is per layout (`ACYCLIC`), plus a program-level flag "no cycle-capable type".
2. **Registration only where needed (S2a).** Only cycle-capable objects get the `GC_TRACKED` flag and a registry index. Strings, `number[]`, plain data records and most decoded JSON are never registered.
3. **The collector is restricted to candidates.**
   - A candidate is an object of a cycle-capable type whose reference count dropped without reaching zero (trial deletion, as today).
   - The trigger counts only cycle-capable allocations. Both executors count the same allocations, so parity holds.
4. **Not linked when there are none (S2a/S2d).**
   - The builder disables a `cycle-collector` runtime feature when the program-level flag says no cycle-capable type exists.
   - `verify-firmware` checks that the collector symbols are absent in that case.
   - The desktop always keeps the collector but never runs it for such packages.
5. **Compile warnings.** At each field or capture that makes a type cycle-capable, warn with the cycle path and suggest `WeakRef`. The warnings must be stable and quiet for SDK internals that are known to be safe.
6. **`WeakRef` support.** SilicTS has no `WeakRef` today (a grep of `compiler/`, `sdk/` and `runtime/src/` finds none), so the warning needs it to be actionable.
   - **Proposed:** `WeakRef<T>` with `deref(): T | undefined` (Option form). A weak count lives in the header, and the reference is cleared when the target is freed. There is no `FinalizationRegistry`.
   - This needs a short design addendum and the user's confirmation; see [open questions](#known-risks-and-open-questions).

**Win (est.):** the 15-30 µs per allocation of amortized collection cost disappears for acyclic apps, and the collector code is not linked. For other apps, cost scales with candidates.

**Files:**
- compiler: `compiler/typeflow.mjs` (analysis and warnings), the diagnostics in `compiler/index.mjs`;
- runtime: `runtime/src/gc.rs` (candidate-only collection; native-object nodes traced through descriptor offsets), `runtime/src/typed/heap.rs` (the flag and index), `runtime/Cargo.toml` (feature);
- tools: `tools/firmware-features.mjs`, `tools/verify-firmware.mjs`;
- docs: `docs/memory-stability.md`, AGENTS.md (the UVM13 collector sentence).

**Tests:**
- **Unit:** `runtime/src/gc_tests.rs`: cycles through struct fields are collected; acyclic layouts are never registered; the candidate-only trigger; parity of collection points between executors.
- **Node:** a fixture app with no cycle-capable type links no collector (firmware symbol check); warnings appear with exact messages; `WeakRef` semantics.
- **Board:** the class-allocation and json cases; a long-running stress test, like the existing 20,000 callback-cycle stress, keeps memory bounded.

**Acceptance:**
- No leak in the cycle fixtures.
- No collector symbols in acyclic firmware.
- Identical collection points in the interpreter and AOT.

**Rollback:** keep whole-graph collection, which today's code does, by enabling the feature unconditionally.

**Depends on:** P's type flow (the analysis builds on `compiler/typeflow.mjs`), then S2a (layouts and registration).

---

## 8. Typed JSON

**Status:** in progress. [Typed JSON input](../collections-guide.md#typed-json-input) documents the implemented defaults. Base64, borrowed UTF-8 views and `Request.json<T>()` are implemented. Live-service checks and complete firmware comparisons remain open.

**Goal:** JSON decodes straight into declared types in one pass. Undeclared fields are skipped without allocation; a missing required field fails.

**Win (est.):**
- A 3 KiB voice-assistant event: about 0.5 s → 0.05-0.2 ms.
- The benchmark `json-parse`: 701 µs today (measured), 251 µs with f4 (measured) → typed decode (est.).
- −190-200 KB of flash, plus 8-14 KB for the decoder. The 130 KB `Parser` in `@silicts/json` goes away.

**Change** (design §12 S2b, [evidence/report-json.md](design/evidence/report-json.md)):
- `compiler/json-schema.mjs` builds constant schemas (tag 10). `VALUE_OP` 209 is `JSON.parse<T>`, throwing a catchable `SyntaxError` with `$.path` and the byte offset. `VALUE_OP` 210 is `decode<T>`, a Result form with the codes `syntax`, `missing`, `kind`, `range`, `variant`, `duplicate` and `limit`.
- `runtime/src/typed/decode.rs` decodes in one forward pass:
  - keys are matched as bytes;
  - integer kinds are parsed exactly;
  - Base64 is decoded into Bytes;
  - tagged unions are decoded in one pass when the discriminant comes first;
  - decoding is all-or-nothing.
- Firmware feature `json-decode`, selected only when reachable.
- `@silicts/json` `tryParse` becomes `decode<JsonValue>`.
- `examples/voice-assistant/live.ts` moves to `decode<ServerEvent>`. Its `quickAudio` path stays until a board A/B shows the decoder is no slower.
- wifi-server keeps rejecting extra keys with `unknownFields: 'reject'`.

**Files:**
- compiler: `compiler/json-schema.mjs` (new), `compiler/library.mjs`, `compiler/bytecode.mjs`;
- runtime: `runtime/src/typed/decode.rs` (new), `runtime/src/lib.rs`;
- tools: `tools/firmware-features.mjs`;
- SDK: `sdk/json/*`, `sdk/http/*` (`json<T>()`);
- examples: `examples/voice-assistant/live.ts`, `examples/wifi-server/*`, `examples/benchmark/main.ts` (`JSON.parse<Device>`).

**Tests:**
- **Node:** a new `tests/json-decode.test.mjs` matrix covering:
  - missing, kind, range, variant and duplicate errors;
  - every limit;
  - escapes and lone surrogates;
  - unknown-member skip;
  - a discriminant that is not first;
  - Base64 with `\/`;
  - nested objects, arrays and `Record`;
  - optional versus null.

  Also update `tests/json.test.mjs`, `tests/json-aot.test.mjs` and `tests/json-fixtures.mjs`, and add VA event fixtures.
- **AOT parity:** the interpreter and AOT give identical results and errors.
- **Board:** `json-parse`; VA per-event time and timer lag, with the user present.

**Acceptance:**
- Parity in every executor.
- Decode errors carry exact paths and offsets.
- The VA event time drops to the estimate range.

**Rollback:** revert. `live.ts` keeps its scanners until the A/B result.

**Open user question:** the defaults. The design proposes:
- duplicate declared keys are an error;
- a number that overflows to ±Infinity in a `number` field is a `range` error;
- closed unions return `variant` for unknown event types;
- missing and null stay distinct.

Also open: numeric kinds, dates, and whether an opt-in strict mode that rejects undeclared fields is wanted for applications in general (wifi-server's `unknownFields: 'reject'` is the design's form of it). Stripping undeclared fields is the settled default (README), not an open question.

**Depends on:** S2a's struct sink. It may move ahead of S2a with a legacy-object sink.

---

## 9. Strings

**Status:** Strings use shared storage or static flash descriptors. Cached UTF-16 lengths and fingerprints support comparisons and literal switches. Dynamic joins can allocate. The original decisions follow.

| Decision | Delivered by | Win |
|---|---|---|
| Constants are referenced in place in flash, never copied | S0.4: immortal constant records, SFXI descriptor v3 constant pool. S3a: string constants become flash addresses in native code | string constant 5-12 µs → 0.1-0.2 µs (S0.4), then 1-2 cycles (S3a) (est.). Internal RAM +19-25 KB (est.) |
| Strings are shared, with no copy on load or move | S0.4: `Value::String(Str)`; `CONST`/`MOVE` retain | the 1.9-6.7 string-clone allocations per op (measured, [board-evidence](design/board-evidence/)) go away |
| The build precomputes length and hash | S0.4: the 20-byte `uvm_str` header (len, units, hash), written by the builder for constants | O(1) `length` (today `encode_utf16().count()`); hash compare before bytes |
| String `switch` becomes hash dispatch | S2c: `STR_SWITCH` (hash of the switch value, then a table jump, then one byte compare) | string-switch-6 120 µs (measured) → 15-25 µs after S0.4 → 1-3 µs after S2c (est.) |
| Property-name strings disappear | S2a: fixed layouts replace name lookup | object-field-read 34 µs (measured) → 0.05-0.1 µs (est.) |
| A constant goes to internal RAM only if a board measurement shows cache misses on a hot string | S5 | — |

**Files, tests, acceptance and rollback:** see [5.1](#51-s04-one-header-based-str-shared-strings), [6.7](#67-s2c-native-lists-bytes-strings-loops) and [6.9](#69-s3a-native-calling-convention-ssa-references-rule-l). The strings-specific investigation is [design/strings.md](design/strings.md).

---

## 10. Arrays

**Status:** Dense number lists use contiguous binary64 storage. Checked indexing, append, truncation, optional reads, numeric map and reduce loops and selected typed byte windows are implemented. Reference lists retain ordinary storage.

**User direction:** "make the array access more faster like native C++".
- Arrays are dense and have a known element kind; `number[]` is contiguous `f64`.
- No holes.
- Bounds checks are hoisted from loops the way Rust does it.
- `a[i]` panics out of range; `at(i)` returns `T | undefined`; `a[a.length] = v` appends.

| Piece | Delivered by | Win |
|---|---|---|
| No holes, and the panic and Option forms are compile-time rules | S1a: rejected constructs; `at()` | soundness |
| `SEQ_GET`/`SEQ_SET`/`SEQ_AT` with panics on legacy arrays | S1b | parity |
| Dense typed lists `List(K)`: `f64` 8 B, `u8` 1 B, native ref 4 B per element (today 24 B) | S2a (runtime), S2c (native) | RAM ÷3 to ÷24 per element (est.) |
| Bounds check plus load inline; checks eliminated by loop-condition dominance plus effect summaries | S2c | element access 6-10 cycles (est.). Today array-index-read is 41 µs (measured), 33 µs with f4 (measured) |
| `for-of` over arrays as an index loop | phase 3a (#4, UVM37, same opcodes), then S2c (typed) | 890 µs per element (measured) → 12-22 µs (est., phase 3a) → native loop (S2c) |
| `Array.map` and friends as typed loops | S2c | |
| Buffers: inline spans, `readInt16LE` | S2c | 16 µs (memory note) / 23.8 µs (benchmark, measured) → 7-10 cycles (est.) |

**Interim option:** #7a frame-free array kernels (item 5); est. 33-36 → 8-13 µs before S2c.

**Files, tests, acceptance and rollback:** see items 6.2, 6.3, 6.5 and 6.7.

---

## 11. Other planned work

These come from the memory notes, the firmware audits and the existing plan documents.

| Item | Status | What and why | Win | Where it is specified |
|---|---|---|---|---|
| `fast_enabled` as a constant / fast-only fixed dispatch | **done** in phase 2 | memory note "native-first-firmware" | about 128 KB (est.); VA −131,216 B measured with batched ticks | item 2 |
| HTTP server gate | **done** in phase 2 | memory note | VA −39,360 B, −1,848 B static RAM (measured, build) | item 2 |
| Decorator-free class lowering | **in progress** in phase 3a (#6) | memory note | VA package −28.6 KB so far (measured, build) | item 3 |
| Whole-program pruning | **in progress** (P) | memory note: least fixpoint, type-aware, getters and setters separate | about 166 KB (est.) | item 6.1 |
| Strict-only run-once class definitions | **later**: subsumed by S1c and S2a; S0.6 is the optional interim (≈137-149 KB measured candidates) | memory note | flash | design §12 S0.6, item 6.4 |
| Generated Rust statics instead of package parsing | **later** (S5) | memory note | mount time, flash | item 6.12 |
| Std library modules: WebSocket client (`connect()`) and `@silicts/sntp` | **done** in commit `448b9fda5` ([sdk/websocket/client.ts](../../sdk/websocket/client.ts), [sdk/sntp/index.ts](../../sdk/sntp/index.ts)). Client frames use a fresh random mask key, built natively, which settles the memory note's masking question | memory note "std-library-modules" | — | — |
| Console release stripping | **later** (deferred by the user on 2026-12-08) | A compile-time profile for `silicts build`: `--profile debug` (default) or `release`. Release removes console calls like Rust log macros, without evaluating their arguments. Warn at compile time when an argument has side effects (calls, assignments, `++`). Budgets, validation and safety checks are never relaxed. **Ask the user** whether release also strips `console.error`/`warn`. Files: `compiler/index.mjs` (lowering), `tools/silicts.mjs` (flag), docs, tests in the console/logging suites. | fewer instructions, registers and flash in both executors (est.) | memory note "console-release-stripping" |
| Package-driven selection gaps | **in progress** as continuous S2d work (2026-12-14; size-audit mechanisms M1 to M6, see the [NG table](#execution-order-from-2026-12-14-ng1-to-ng10)) | From the [unused-code audit](status/reports/firmware-unused-code-audit/) (VA, 2026-12-10). **LVGL `lv_conf`:** blenders for non-RGB565 formats about 19 KB, the Montserrat default font about 15 KB, theme, flex/grid, ThorVG gradients/images/scenes about 26 KB. **Network:** IPv6 about 15 KB, UART about 9 KB, the TLS server side about 6 KB, SoftAP. **Runtime:** JSON.parse, watchdog, video, libm and unused hardware imports, about 50 KB. Extend `tools/firmware-features.mjs`, `tools/firmware-widgets.mjs` and the network policy the way phase 2 gated the HTTP server, each with a verify-firmware symbol check. | about 140 KB in all (est.; each item measured by the audit's skeptic) | audit reports |
| Silent ESP-IDF assertions (`CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_SILENT`) | **optional; the user's call** | Saves flash and RAM but loses assert diagnostics. Measured only combined with whole-IDF `-O2`: image −10.3 KB, +3.2 KB heap at boot; not split out. | flash, RAM | phase-3a report |
| PSRAM XIP as a builder option | **optional** | For builds that cannot spare the 16 KB for the I-cache. Measured on the 16 KB cache: closure −22%, method −41%, json −32%. It costs PSRAM equal to code plus rodata (about 0.9 MB) and 24 ms of boot. On top of f4 only class-allocation improves (−15%). Re-check on a large app. | speed for RAM-starved apps | item 4.3; [board-config-evidence](design/board-config-evidence/) |
| Voice-assistant full duplex ("talk over the robot") | **later** (the user decided TypeScript-only on 2026-12-09) | The example stays half duplex for now; it mutes the mic while speaking. Full duplex keeps the mic always streaming and lets GPT-Live handle interruptions; headphones or the simulator avoid echo. **No native AEC work unasked**; raise speaker echo on the ES3C28P as a known limit. | feature | memory note "voice-assistant-duplex" |
| Physical touch: possibly missed short taps | **later; existing item** | The cause is unconfirmed. Optional FT6336 profiling exists. | — | [docs/native-evolution-plan.md](../native-evolution-plan.md) |
| Networking follow-ups (redirects, pooling, IPv6, multicast) | **not planned**; listed as exclusions | — | — | [docs/networking-and-ssr-plan.md](../networking-and-ssr-plan.md) |
| Production profiling and expansion | **later; existing item** | Device memory, latency, task timing and display performance measured before expanding APIs. | — | [docs/vision.md](../vision.md) roadmap |

---

## Why this design was chosen

Three competing proposals for typed lowering were written on 2026-12-11 night and judged by two independent judges (correctness and performance). The proposals and the judges' reports are kept verbatim in [status/reports/typed-lowering-design/](status/reports/typed-lowering-design/). The final design, [design/typed-lowering-design.md](design/typed-lowering-design.md), is the hybrid with grafts from the other two.

**A. Records** (`01-propose-records.md`):
- **Idea:** keep the existing `Value`/`Rc` model and add sealed records (`Properties::Sealed`) with typed field opcodes. References stay runtime `Value`s in frame-arena slots.
- **Strengths:** the most incremental; parity by construction (one storage for both executors); low risk.
- **Weakness:** a lower performance ceiling. Every reference load, move, argument and field access stays a Rust helper call, at about 40-100 cycles each (est.), and frames stay helpers.

**B. Structs** (`02-propose-structs.md`):
- **Idea:** native structs with a typed calling convention, an owner heap with manual reference counts, monomorphized `Promise<T>` and a typed scheduler. The simulator keeps the generic `Value` model.
- **Strengths:** the best code shape, with `fastcc` direct and vtable calls, +0 borrowed parameters and inline retain/release. Also immortal flash strings with a precomputed header, logical quota sizes and `ACYCLIC` type flow.
- **Weaknesses:** it writes a second runtime, so most semantics are implemented twice; it has the highest risk; and its coverage gate is all-or-nothing.

**C. Hybrid** (`03-propose-hybrid.md`):
- **Idea:** UVM38 is a typed IR of the same instruction shape. `Dyn` is a first-class representation, so every stage ships for every app.
- **Every stage:** one typed heap shared by both executors; an explicit checked `UNBOX` at dynamic boundaries (never a deoptimization); a build-host verifier.
- **S1:** one guard-free native body per function, which removes about 1 MB of strict code.
- **Weakness:** the judges found internal inconsistencies, for example the interpreter heap described two ways, and two string models.

**Judges' scores** (raw, out of 10):

| Judge | Proposal | Performance | Flash | RAM | Risk | Incremental |
|---|---|---|---|---|---|---|
| correctness | records | 6.5 | 6.5 | 6 | 8 | 9 |
| correctness | structs | 9.5 | 9 | 8.5 | 4 | 5 |
| correctness | hybrid | 9 | 8.5 | 8 | 6.5 | 9 |
| performance | records | 7 | 6 | 6.5 | 7 | 8.5 |
| performance | structs | 9.5 | 9 | 9 | 3.5 | 5 |
| performance | hybrid | 9 | 8 | 8.5 | 6 | 9 |

Both judges chose the hybrid. The performance judge's weighted totals (performance ×5, risk ×3, flash ×2, RAM ×2, incremental ×2) were hybrid 114, structs 104, records 98.

**What the final design took from each** (design §0.1-§0.2):
- **From the hybrid:** the frame. A typed IR with unchanged 8-byte instructions; `Dyn` first-class; one guard-free body per function in S1c; a staged migration.
- **From records:** one shared storage for both executors (parity by construction); the Stage 0 list (constant `fast_enabled`, shared strings, frame arena); reference bitmaps; borrowed buffer operands; the layout-id assertion.
- **From structs:**
  - immortal flash strings with precomputed length, units and hash;
  - logical 32-bit quota sizes on every host;
  - `ACYCLIC` layouts for cycle collection;
  - an enumeration-order table separate from the physical layout;
  - typed async frames;
  - the i686 test leg;
  - +0 borrowed parameters;
  - RAM vtables for decorated classes;
  - generated statics;
  - a static depth rule that never rejects programs.
- **The judges' findings are resolved explicitly** (design §0.2):
  - one memory model;
  - one header-based `Str`;
  - two reference classes (native refs and runtime refs);
  - Rule L for lifetime and quota parity;
  - no silent cliffs (more than 16 representation instances is a compile error);
  - the S0 field-read estimate recalibrated to 25-32 µs.

---

## How to verify on the board

### Preconditions

- **The user must say the board is connected.** Flash only to verify, never as part of a build.
- **Board and port:** ES3C28P on COM46. Check first with `[System.IO.Ports.SerialPort]::GetPortNames()`.
- **The lock:** hold `out/com46.lock` while flashing and capturing. If a lock younger than 15 minutes exists, wait. Write your own line into it, and remove it afterwards.
- **Never run** the voice assistant or echo-bot on the board without the user.
- **Leave the board** on a benchmark or timers firmware.

### Build the benchmark

Run from PowerShell with `npm.cmd`, because ESP-IDF refuses to configure under Git Bash's MSYS environment:

```
node tools/silicts.mjs build examples/benchmark/main.ts --target ES3C28P -o out/<stage>/benchmark.uvm
node tools/silicts.mjs firmware out/<stage>/benchmark.uvm -o out/<stage>/benchmark --console usb
node tools/verify-firmware.mjs out/<stage>/benchmark
```

The npm script `npm.cmd run build:benchmark` does the same into `out/benchmark.uvm` and `out/benchmark-device`. It exists only in the main checkout: the worktrees lack the benchmark npm scripts (changes.md §4), so use the three commands above there.
- The benchmark is a production build: no `--test-mode`, so it reads no console input.
- To build f4 (or b-i32) before item 4.3 lands, use the phase-3a hooks. Run the commands below in PowerShell in the SilicTS-p3 worktree, whose `tools/firmware.mjs` has the hooks. In another tree, apply [design/board-config-evidence/scripts/firmware-hooks.diff](design/board-config-evidence/scripts/firmware-hooks.diff) temporarily and never include it in a patch. `UVM_FIRMWARE_CARGO_TARGET_DIR` already exists in every tree. Build `out/benchmark.uvm` from that tree's current code first (the first command above, with `-o out/benchmark.uvm`); the one in SilicTS-p3 dates from 07:24 and holds phase-1 code.

```
Set-Location 'E:\Software projects\Other projects\SilicTS-p3'
$cfg = 'E:\Software projects\Other projects\SilicTS\docs\plans\design\board-config-evidence\cfg'
$env:CARGO_PROFILE_RELEASE_OPT_LEVEL = '2'
$env:UVM_FIRMWARE_CARGO_TARGET_DIR = 'out/esp-target-o2all'
$env:UVM_FIRMWARE_SDKCONFIG_EXTRA = "$cfg\i32.sdkconfig"
$env:UVM_FIRMWARE_PROJECT_CMAKE_EXTRA = "$cfg\heap-o2.cmake"
node tools/silicts.mjs firmware out/benchmark.uvm -o out/fw/f4 --console usb
Remove-Item Env:CARGO_PROFILE_RELEASE_OPT_LEVEL,Env:UVM_FIRMWARE_CARGO_TARGET_DIR,Env:UVM_FIRMWARE_SDKCONFIG_EXTRA,Env:UVM_FIRMWARE_PROJECT_CMAKE_EXTRA
```

- For b-i32 (the 32 KB I-cache alone, the configuration the timing gate uses before item 4.3), set only `UVM_FIRMWARE_SDKCONFIG_EXTRA` to `i32.sdkconfig`.
- The Rust O2 build needs its own cargo target directory, as above, so it does not invalidate the default one.
- From Git Bash, [design/board-config-evidence/scripts/build.sh](design/board-config-evidence/scripts/build.sh) does the same through `clean-env.mjs`, which removes the MSYS variables that ESP-IDF rejects. First set its `P` variable to a folder holding `cfg/`, `clean-env.mjs` and `summary.mjs` (copy them from `design/board-config-evidence/`).

### Flash and capture

```
node tools/upload-firmware.mjs out/<stage>/benchmark --port COM46 --baud 460800
```

1. **Check the upload log.** It must contain `Board: ES3C28P`.
2. **Capture the console** at 115200 baud with DTR and RTS off. Asserting them resets the ESP32-S3 or holds it in download mode.
   - [design/board-config-evidence/scripts/capture.py](design/board-config-evidence/scripts/capture.py) does this. It needs pyserial, which the ESP-IDF Python environment has (`.cache/esp/tools/python_env/idf5.5_py3.12_env/Scripts/python.exe`).
   - Command: `python capture.py COM46 <log> 180 --rounds 26`. It stops after `BENCH 26 round-ms`, or after 180 s.
3. **Restart the application by re-flashing**, or, without re-flashing and while holding the lock, with a hardware reset through esptool from the ESP-IDF Python environment (run from the main checkout, in PowerShell):

   ```
   & '.cache/esp/tools/python_env/idf5.5_py3.12_env/Scripts/python.exe' -m esptool --chip esp32s3 --port COM46 --after hard_reset chip_id
   ```

   `tools/upload-firmware.mjs` has no reset-only option; it accepts only a build directory, `--port`, `--baud`, `--directory`/`--dir` and `--dry-run`. Production firmware has no console `reset` command; that exists only in `--test-mode`.

### The BENCH line format

[examples/benchmark/main.ts](../../examples/benchmark/src/main.ts) prints one line per case per round:

```
BENCH <round> <case> <value>
```

On the board, each line appears in the console as `console.log: BENCH 3 method-call 176.013`.

- **Rounds:** they start at 1 and repeat every 3 s (`ROUND_INTERVAL_MS`), indefinitely.
- **Timing:** each case grows its operation count until one timed run lasts at least 50,000 µs (`TARGET_MICROS`).
- **`<value>`:** microseconds per operation, rounded to 0.001, with the empty loop's per-step cost subtracted. The `empty-loop` case is reported raw.
- **The 19 cases:** empty-loop, direct-call, closure-call, method-call, class-field-read, class-field-write, object-field-read, array-index-read, array-index-write, array-push-pop, array-for-of (per element), string-equals, string-switch-6, string-concat, map-get, buffer-index-read, buffer-readInt16LE, class-allocation, json-parse.
- **`round-ms`:** the duration of the round. It depends on how the measuring loops grow, so it is not a speed figure.

### Medians

- **The rule:** take the median over at least 25 rounds per case, **excluding round 1**. Round 1 includes warm-up; for example, phase-1 class-allocation is 6,943 µs including round 1 and 6,888 µs excluding it. So capture at least 26 rounds.
- **The tool:** [design/board-config-evidence/scripts/parse.mjs](design/board-config-evidence/scripts/parse.mjs) computes medians of rounds ≥ 2 and the `heap_init` internal-RAM totals from a capture log. Set its `here` folder first.
- **Earlier runs did not follow this rule:**
  - the phase-1 baseline used all 25 rounds, including round 1;
  - the phase-3a configuration runs used rounds 2-21, which is 20 values.

  Both are recorded as they were taken. Re-run them under the rule when exact comparison matters.

### Gate rules

Adopted on 2026-12-14: the user's rule, with the acceptance points of the external review. They replace the 3% per-case gate of hotspot §6, which had itself replaced the design's "median of 3 rounds, ±3%" rule. [Native-gap analysis section 5.1](native-gap-analysis.md#51-gate-rules-for-every-stage) applies them to the NG stages.

1. **Control and candidate.** Build a control from the parent commit, or with the stage's off switch, and the candidate on the same day and the **same configuration**: the ES3C28P on COM46, USB console, 240 MHz, the speed profile (32 KiB I-cache, Rust opt-level 2). Run `verify-firmware` on both. Run the main, extended and async suites, 27 rounds each, and take medians of rounds 2 to 26.
2. **Overall improvement decides.** For each suite, compute the geometric mean of candidate/control medians and the round time. The stage's target suite must improve, and no suite may get worse overall.
3. **Small absolute changes are acceptable.** A case that moves by about 0.1 µs/op or less, or within its round-to-round noise, is acceptable even when the relative change is large (0.10 → 0.14 µs is acceptable).
4. **No concealed regression.** A suite-wide improvement must not conceal a significant regression in a frequently executed operation. These count as frequent:
   - the loop back edge with its checkpoint (empty-loop);
   - direct, method and closure calls;
   - field reads and writes;
   - array index reads and writes, push and pop;
   - string equality against literals;
   - buffer reads and clock reads;
   - ready awaits (async-short, async-steady);
   - in the realistic workloads: timer and event callback entry, binding updates and page switches.

   A regression in one of these beyond its noise and beyond about 0.1 µs/op is explained and fixed before the stage lands. A gain in other cases of the suite does not excuse it; only a larger measured gain in the same operation, or in a realistic workload that executes it, does. Any other large absolute regression is explained and, unless it is the price of a larger measured gain, fixed before the stage lands. This is [native-gap analysis section 5.1](native-gap-analysis.md#51-gate-rules-for-every-stage), rule 4.
5. **Three native floors.** Report each case against optimized C, C++ with integer counters and C++ with `double` counters separately, as in [native-gap analysis section 2.2](native-gap-analysis.md#22-silicts-against-c-and-c-per-case-measured). Do not merge them into one ratio.
6. **Realistic inputs.** Measure changing inputs and realistic workloads alongside the synthetic cases. A gain measured only on constant input is reported as such.
7. **First use apart from sustained throughput.** The medians of rounds 2 to 26 measure sustained throughput. Report first use separately: round 1 of every case, and, where a case has a distinct first use, the first call, the first checked access (candidate 3) or the first await of a frame. Judge a first-use regression like any other per-case change.
8. **Instruction counts.** After every stage that changes native code, `metrics.instructions` equals the interpreter's wherever a host can read it: test-mode and profiling firmware, desktop AOT and the interpreter. Where production firmware omits accounting (the in-progress S2d `fixed-no-instruction-count`), check checkpoint cadence and bounded cancellation and watchdog observation instead.
9. **Priority:** execution speed, then RAM, then flash. Record responsiveness and audio underruns first; minimum free internal RAM, peak PSRAM and per-thread stack headroom second; flash, including external assets, third. Report unmeasured items explicitly.
10. **Default-cache timing** is reported but not gated. Layout alone moves closure, method, class-field, for-of, json and class-allocation by up to about ±60% on the 16 KB cache. Even on I32 builds, about ±5-10% layout noise remains on json, for-of, method and class-allocation, so re-run once if a case moves within that band.
11. **Counter build** (optional, profiling only), for a code change whose timing is ambiguous.
   - It uses [design/board-evidence/hotspot.c](design/board-evidence/hotspot.c) and `worktree-instrumentation.diff`.
   - It records instructions/op, allocations/op, I-stall % and calls/op.
   - Judge its counts like the timing: overall, with any large increase in a frequently executed operation explained.
12. **Acceptance against C++ (user decisions, 2026-12-22 and 2026-12-29).** A case is good enough if it takes at most twice the time of the C++ port with `int` counters, or less than 0.25 µs per operation. This replaces the absolute cycle limits, which stay as a report. As a recommendation beside that rule, a case that repeats its cost for each element of a loop stays on the list with low priority. Rules 2 and 4 on regressions are unchanged: nothing may get slower than before.
13. **RAM**, after every stage:
   - internal heap at boot (from the `heap_init` lines);
   - Music free internal RAM after Wi-Fi and the minimum during playback, from a `--test-mode` Music build (`click 16` plays); offline runs record the playback minimum of muted Music;
   - the owner stack's lowest free value at full depth.
14. **PSRAM regime** (not yet measured). Run the bench once with the network overlay and once with the threading overlay, because frames and strings above 256 B land in PSRAM in network builds.

### The phase-1 baseline (board, measured)

Phase-1 firmware `out/p1/benchmark` (955,136 B), default configuration (16 KB I-cache), 2026-12-11. The raw lines are in [design/phase1-baseline-evidence/bench-board.txt](design/phase1-baseline-evidence/bench-board.txt).

| Case | Median, rounds 1-25 (µs/op) | Median, rounds 2-25 (µs/op) | Min-max, rounds 1-25 |
|---|---:|---:|---|
| empty-loop (raw) | 0.686 | 0.686 | 0.686-0.686 |
| direct-call | 0.488 | 0.488 | 0.488-0.489 |
| closure-call | 135.361 | 135.354 | 134.58-140.853 |
| method-call | 696.512 | 696.502 | 685.033-700.523 |
| class-field-read | 155.311 | 155.319 | 147.76-155.755 |
| class-field-write | 138.106 | 138.106 | 137.523-139.923 |
| object-field-read | 34.449 | 34.448 | 32.045-34.516 |
| array-index-read | 41.077 | 41.077 | 41.065-41.085 |
| array-index-write | 44.540 | 44.540 | 44.394-44.549 |
| array-push-pop | 127.620 | 127.624 | 125.504-127.74 |
| array-for-of (per element) | 890.088 | 890.131 | 882.428-893.217 |
| string-equals | 46.246 | 46.243 | 46.22-46.296 |
| string-switch-6 | 120.116 | 120.139 | 119.979-120.192 |
| string-concat | 82.076 | 82.076 | 82.033-82.143 |
| map-get | 49.023 | 49.023 | 48.979-49.145 |
| buffer-index-read | 16.098 | 16.098 | 16.094-16.104 |
| buffer-readInt16LE | 23.804 | 23.804 | 23.802-23.808 |
| class-allocation | 6,943.377 | 6,887.877 | 6,814.314-6,952.127 |
| json-parse | 701.314 | 700.924 | 697.023-737.523 |

For scale, the desktop interpreter run of the same benchmark is in [bench-desktop.txt](design/phase1-baseline-evidence/bench-desktop.txt) (measured, desktop; not a hardware figure).

### The f4 configuration (board, measured)

Phase-3a experiments, phase-1 code, benchmark package byte-identical to `out/p1/benchmark.uvm`, `--console usb`. Medians of rounds 2-21 (20 rounds).
- **a-default** is a rebuild of the default configuration. It reproduced phase 1 (closure 135.3 against 135.4).
- **f4** is the 32 KB I-cache plus the ESP-IDF `heap` component at `-O2` plus Rust opt-level 2 for the whole tree.
- **b-i32** (the 32 KB I-cache alone) and **f5** (f4 plus PSRAM XIP) are shown for comparison.

| Case | a-default (µs/op) | b-i32 | f4 | f4 vs a-default | f5 |
|---|---:|---:|---:|---:|---:|
| empty-loop (raw) | 0.686 | 0.685 | 0.684 | −0.3% | 0.684 |
| direct-call | 0.488 | 0.488 | 0.487 | −0.2% | 0.487 |
| closure-call | 135.3 | 86.3 | 68.4 | −49.5% | 68.9 |
| method-call | 695.6 | 215.8 | 175.9 | −74.7% | 168.8 |
| class-field-read | 155.3 | 93.8 | 75.9 | −51.1% | 78.7 |
| class-field-write | 138.1 | 98.5 | 79.5 | −42.5% | 80.1 |
| object-field-read | 34.4 | 34.5 | 29.0 | −15.9% | 29.3 |
| array-index-read | 41.1 | 40.9 | 32.9 | −19.9% | 32.9 |
| array-index-write | 44.5 | 44.4 | 35.2 | −21.1% | 35.1 |
| array-push-pop | 127.6 | 122.6 | 100.0 | −21.7% | 99.9 |
| array-for-of (per element) | 890.1 | 469.6 | 373.7 | −58.0% | 371.7 |
| string-equals | 46.2 | 46.2 | 38.3 | −17.1% | 38.6 |
| string-switch-6 | 120.1 | 120.1 | 100.8 | −16.1% | 101.8 |
| string-concat | 82.1 | 82.1 | 67.2 | −18.1% | 68.0 |
| map-get | 49.0 | 49.0 | 40.0 | −18.4% | 40.3 |
| buffer-index-read | 16.1 | 16.1 | 12.9 | −19.8% | 12.9 |
| buffer-readInt16LE | 23.8 | 23.8 | 19.4 | −18.4% | 19.4 |
| class-allocation | 6,888.8 | 4,216.8 | 3,669.2 | −46.7% | 3,107.5 |
| json-parse | 701.1 | 310.4 | 250.7 | −64.2% | 250.2 |

| Variant | App image (B) | Static internal RAM used / capacity (B) | Internal heap at boot (B) |
|---|---:|---|---:|
| a-default | 955,264 | 87,403 / 358,144 | 382,972 |
| b-i32 | 955,232 | 87,403 / 341,760 | 366,588 |
| f4 | 1,016,400 (+61,136, +6.4%) | 88,051 / 341,760 | 366,076 (−16,896) |
| f5 | 1,017,952 | 89,139 / 341,760 | 364,964, plus about 0.9 MB of PSRAM |

All 19 variants are in [design/board-config-evidence/final-table.md](design/board-config-evidence/final-table.md).

### Behaviour checks

Use the phase-1 builds and evidence as the reference ([design/phase1-baseline-evidence/](design/phase1-baseline-evidence/)). The build commands are in `p1_builds.ps1`; replace the output folder.

| Example | Build | Check |
|---|---|---|
| timers | production | boot log; timers tick |
| widgets-test | `--test-mode --assets external` | console snapshot, click/change, snapshot again; decode with `tools/protocol.mjs` and compare with the reference. The decoded reference was not kept because it contains demo form text. |
| smart-hub-test | `--test-mode --assets external` | the same; references `hub-snap1/2-decoded.txt` |
| music | `--assets external --public-dir examples/music/public` (`--test-mode` for RAM probes) | boot, Wi-Fi connected (never quote the network name), UI up, radio/stream logs |
| wifi-server | `--public-dir examples/wifi-server/public --assets external` | the IP from the log; HTTP GETs from the PC with timeouts; status codes and sizes as in `wifi-http-results.txt` |

Every check needs no panic, Guru Meditation, abort or reboot loop. `music` and `wifi-server` need their `config.ts`, which must never be read or printed. A worktree build may copy it byte-for-byte from the main checkout without displaying it. On 2026-12-11 the SilicTS-p3 worktree had no `examples/wifi-server/config.ts`.

**Console command sequences** for the `--test-mode` builds, as sent in the phase-1 check ([status/reports/board-check-phase1/02-board-flash-and-check.md](status/reports/board-check-phase1/02-board-flash-and-check.md)):

| Build | Commands, in order | Expected |
|---|---|---|
| widgets-test | `snapshot`, `click 17`, `change 33 72`, `input 36 false`, `input 23 text Hello board`, `click 18`, `snapshot`, `reset`, `snapshot` | boot and post-reset snapshots as in phase 1; after the commands name "Hello board", experience 72, team false, loggedIn false; `click 18` returns the error frame "widget is disabled" (changes.md §3.8) |
| smart-hub-test | `click 62`, `snapshot`, `click 123`, `click 124`, `click 124`, `snapshot`, `click 111`, `snapshot` | 284 widgets; page 0 → 1 → 0; charging true, battery 72, 30 min, 3600 Wh; compare with `hub-snap1/2-decoded.txt` |
| music-test | `click 16` (play), later `click 17` (cycle source), `snapshot` | status "Playing" and an elapsed time that keeps pace; compare with `music-test-snap*-decoded.txt` |

[design/phase1-baseline-evidence/scripts/testmode-run.ps1](design/phase1-baseline-evidence/scripts/testmode-run.ps1) flashes a `--test-mode` build under the lock and sends a command list (`-Commands`), keeping the raw reply bytes. Replace its `<scratch>` with a working folder that holds `console-bin.ps1` (from `design/phase1-baseline-evidence/`) and an `hw/` subfolder. Decode the replies with `design/phase1-baseline-evidence/decode.mjs` or `tools/protocol.mjs`.

---

## Known risks and open questions

### Open questions for the user (ask; do not guess)

1. **JSON decode defaults** (item 8): duplicate keys, overflow to Infinity, unknown variants, numeric kinds, dates, and whether an opt-in strict mode that rejects undeclared fields is wanted. Stripping undeclared fields is settled (README).
2. **Panic message contents on the board**, given their flash cost (S1b; design §14). Host-symbolized panic sites (S5) are the flash-saving option.
3. **The 1,024 live-container limit** for UVM38 structs and lists: keep it for identical behaviour, or raise it now that a struct is one small allocation.
4. **Static spread of class values:** copying only declared fields deviates from JavaScript width subtyping.
5. **`WeakRef`:** semantics and whether to add it (item 7). Today SilicTS has none, so the cycle warnings cannot be acted on.
6. **Console release stripping:** does release also strip `console.error`/`warn`? (item 11)
7. **The f4 fallback floor** (item 4.3): the free-heap floor below which the builder falls back to the 16 KB I-cache.
8. **Rust O2 for the voice assistant now, or after the S1c flash cuts?** The VA is at 87% after phase 2 (measured, build); O2 adds an est. 80-120 KB.
9. **Silent ESP-IDF assertions:** flash and RAM against assert diagnostics (item 11).
10. **Interim dynamic-path items** (#7a, lean INVOKE, #1b): do any, given the typed-route direction? #7b/#7c would also need an AGENTS.md amendment; the recommendation is not to start them.
11. **Provenance of five typing decisions.** Lost narrowing as a compile error, `a[a.length] = v` appending, checked simulator mode on by default, desktop-only budgets and monomorphization by representation were decided by the lead agent at 01:55 under the user's priorities ([status/overnight-report.md](status/overnight-report.md)), not stated individually by the user. Treat them as settled, but name them in the next report to the user so the user can reopen any of them.
12. **Committing `docs/plans/status/`.** It holds raw agent reports with local Windows paths and session ids, and the main branch is named `public`. Ask before committing that folder.
13. **NG decisions D2 to D7** (below). D1 through D7 have decisions. Keep the D7 safety gates.

### Decisions for the NG stages

From [native-gap analysis section 7](native-gap-analysis.md#7-decisions-needed-from-the-user). Ask before the stage that needs each open decision; do not guess. On 2026-12-14 the user took D3 to D6 with the conditions below and deferred D7 to wave 5.

| ID | Needed before | Question | Status on 2026-12-14 |
|---|---|---|---|
| D1 | NG1 | May fixed firmware contain an integer version of a loop nest, selected once at the preheader, within the registration's native code (inline in the registered body, or in an internal `fastcc` function called only from that body), with no mid-loop transfer and no per-instruction strict copy, documented in the ABI as not a strict continuation? | **Decided** by the lead agent. The external review accepted it on condition that both versions remain genuinely native and preserve observable behaviour (results, live-outs, exceptions and trap PCs, instruction charges wherever readable, checkpoint cadence, cancellation and watchdog observation). It applies only to nests whose static proof is incomplete; a fully proven nest has one integer version. AGENTS.md changes with NG1. Name it in the next report to the user, who may reopen it. |
| D2 | NG2 | Which heap should the firmware use? | [Revised 2026-12-15](design/ng2-system-heap.md) by the user. Use the default ESP-IDF system heap. Drop the pool and its 16 KiB budget. Evaluate collection growth independently, retaining the 32 KiB doubling threshold, subsequent 1.5x steps, exact retry, quota parity and physical-memory checks. |
| D3 | NG3 | May `strictfp` be dropped after the constrained FP intrinsics are replaced with plain IEEE operations and the `f32` and NaN-payload tests pass? | **Decided: yes**, with conditions (user, 2026-12-14). Floating-point correctness is preserved without unrestricted fast-math: no blanket fast-math mode, and a fast-math flag may appear on an individual operation only where a compile-time proof shows it cannot change the result. The `f32`, NaN-payload, signed-zero and rounding tests gate the change. |
| D4 | NG4 | How much IRAM may the await and scheduler hot path use (proposed at most 4 KiB, measured first)? Is inline continuation accepted where the NG4 proof shows that no other job can observe it (an empty microtask queue alone is not enough)? | **Decided: yes**, with conditions (user, 2026-12-14). IRAM for the await and scheduler hot path (at most 4 KiB) is allocated only where a board measurement shows an improvement and the image keeps its internal-RAM reserves; otherwise the code stays in flash. Inline continuation is accepted where the NG4 proof shows that no other job can observe it (an empty microtask queue alone is not enough). The NG4 proof covers host-rooted frames and resumed callees whose completion is their last action and whose Promise has exactly one reaction, the awaiting caller. |
| D5 | NG5 | May generated code read documented `repr(C)` kernel object headers defined in the AOT ABI v10 specification? This amends the AGENTS.md sentence about not exposing Rust managed-value layouts. | **Decided: yes**, with conditions (user, 2026-12-14). AOT ABI v10 documents verified native layouts (`repr(C)` headers with static asserts on both sides), and generated code uses direct memory access wherever it is safe: where a compile-time proof establishes the object kind, liveness and bounds. Guards remain only for facts that only run time can decide. |
| D6 | NG6 | Keep "derive signatures independently from four simultaneous rounds", switching to declared signatures checked by the verifier only if an NG6 case is blocked? | **Decided: yes** (user, 2026-12-14). Signatures stay derived independently from four simultaneous rounds. Declared signatures checked by the verifier are introduced only if an NG6 case is blocked, and that change is recorded when it happens. |
| D8 | wave 3, ahead of NG6 and NG7 (the study may move parts earlier) | Remove `number` from strict TypeScript. Every numeric value has a concrete machine type (`u8`–`u64`, `i8`–`i64`, `usize`, `isize`, `int`, `uint`, `f32`, `f64`) with C++-style promotions and implicit conversions, compile-time warnings for potentially lossy ones, explicit casts kept, and defined behaviour where C++ has none. | **Decided: yes** (user, 2026-12-14; complete guideline given 2026-12-15). The binding requirements and the lead's reading of the open points are in [native-numeric-types.md](design/native-numeric-types.md). Lossy implicit conversions warn and stay legal; warnings the compiler can prove unnecessary are suppressed; integer arithmetic wraps; no mandatory overflow checks; signed and unsigned values compare mathematically. |
| D7 | NG10 | Allow derived drop elision in generated code, gated by AddressSanitizer, a shadow refcount and verifier mutation tests? | **Approved on 2026-12-16** with all three checks required before enabling firmware elision. Keep normal reference counts wherever lifetime proof fails. **Evaluated on 2026-12-23: stays off.** At most 7 one-time copies per program are left to remove ([counts](changes.md#completion-of-the-ng-stages-on-dev_claude-from-2026-12-22-utc)). |

### Current risks (2026-12-14)

- **Uncommitted work in two trees.** The S2d removals are uncommitted in the main checkout, and NG1 is uncommitted on branch `ng1-integer-loops` in the NG1 worktree. NG1's planned builder report, `verify-firmware` checks and ABI section touch `tools/firmware.mjs`, `tools/verify-firmware.mjs` and `docs/spec/aot-abi-v9.md`, which the S2d work also changes. Reconcile them when NG1 merges.
- **Stale brief in the NG1 worktree.** The worktree holds an untracked copy of `native-gap-analysis.md` from before the review (old trip-count formula, no proven class, older D1). The main checkout's copy is authoritative; replace or delete the worktree copy, and check the NG1 code against sections 6.1 to 6.3 of the main copy.
- **NG3 waits** for the parallel `fixed-no-*` work (size-audit M2.1–M2.3 and M2.5) to be committed, because both change instruction accounting.
- **The S2d merge changes checkpoint code.** M2.2 and M2.3 land before NG3. Their control-word board checks and instruction-count parity run in the S2d merge gate, or those two items wait.
- **Estimates.** Every NG target and expected effect is an estimate until a board A/B under the [gate rules](#gate-rules) measures it.
- **D1's condition.** A guarded NG1 version that is not genuinely native, or that changes observable behaviour, breaks the condition under which D1 was accepted.

### Risks in the current state

These describe the 2026-12-11 snapshot and are historical; see [current risks](#current-risks-2026-12-14).

- **Uncommitted work in three trees.**
  - Phases 1 and 2 are only in the main checkout's working tree; phase 3a and P+S1a are only in worktrees.
  - `out/overnight/live/*.patch` is refreshed every 10 minutes and survives the loss of a worktree. Save the phase patches as soon as each fix stage ends.
- **Partial or unreviewed work.**
  - The phase-2 fix stage had not finished at the last snapshot. Its node batch 2 had 12 timed-out or cancelled tests under load from three trees, and their one-file-at-a-time rerun was still running (changes.md §5.5). Until that rerun passes, the fix round is not accepted. The kernel-proof regression it fixes is a performance regression against phase 1.
  - The phase-3a runtime changes are unreviewed.
  - The phase-3a compiler step had failing language-compatibility tests at the 18:19 UTC snapshot, and its `super`-in-arrow fix is unverified. Its final interpreter node batch (20 files) passed 199/199 at 12:41 local, and its `test:aot` was still running at 12:58 (changes.md §6.3).
  - P had measured the VA firmware and passed its batch A rerun (438/438, `language-compatibility` excluded) by 12:50; its `test:aot` ended at 12:57 with the 1,200,000 ms timeout and no assertion failure (changes.md §7.4). S1a has not started.
- **Merge overlaps** (item 4.1; from the 12:40 live patches): `tools/firmware.mjs` (phases 2 and 3a); `compiler/async.mjs`, `compiler/index.mjs` and `docs/classes-guide.md` (3a and P); `AGENTS.md` and `docs/firmware-size-audit.md` (phase 2 and P); `compiler/classes.mjs` (3a now, and named in P's task). Refresh the list from `out/overnight/live/*.patch` before merging.
  - P's pruning must work with phase 3a's direct class construction.
  - The scratch hooks in the p3 `tools/firmware.mjs` must not ship.
- **Formatting noise:** an accidental `cargo fmt` in phase 2 left rustfmt-only hunks in some phase-2 files (confirmed in `runtime/src/lib.rs`). Expect noisy diffs when merging into those files.
- **Test load across trees.** Concurrent AOT-heavy node tests in several trees produced 600,000 ms and 1,200,000 ms timeouts and "parent finished" cancellations with no assertion failure (phase 2 batch 2 and batch 3; S1 batch A's `language-compatibility`; S1 `test:aot`). They are probably load-induced, but that is not established. Run `aot`, `iterator-generators-aot`, `native-aot-numeric`, `native-records`, `async-aot` and `language-compatibility` in one tree at a time, and rerun with `--test-concurrency=1`. At 12:58 `iterator-generators-aot` still exceeded its 1,200,000 ms timeout when rerun alone in the phase-2 tree while two other trees ran `test:aot`; if it also does so on an idle machine, compare its subtest durations with the base tree before blaming load (changes.md §5.5).
- **Unknown base-tree status of `language-compatibility`.** It timed out in the S1 worktree and was left out of the passing rerun; whether it passes on the base tree is not known (changes.md §7.4).
- **O(1) storage accounting depends on complete `check_growth` coverage** (critique §4). A growth path that bypasses it would under-count until the next exact refresh. The release-mode refresh (`BOUND_REFRESH`) bounds this; keep it.
- **Pruning soundness (P).** A member reachable only through dynamic or reflective paths must never be pruned. The conservative fallbacks and `--no-prune` are the guard; the S1a adversary review must probe them.
- **S1a usability.** Strict rules may reject idiomatic code. Refine a rule only where soundness is kept; never add an escape hatch (settled decision).

### Board risks

- **Availability:** the board was absent on 2026-12-11 from 11:00. Board stages of phases 2 and 3a and the combined check wait for it.
- **Measurement noise:** layout noise of up to ±60% on the 16 KB cache, and ±5-10% on I32. Gate on I32 builds, as in [Gate rules](#gate-rules).
- **RAM:** Music's playback minimum is about 350 B (measured), inside the internal/DMA reserve.
  - The 32 KB I-cache costs a fixed 16 KB of heap. S0.4 adds about 19-25 KB back (est.).
  - The typed stages move small objects under 256 B into internal RAM (design R5). Measure Music's internal RAM after every stage from S2a.
- **Stack:** f4 costs about 2.2 KB more owner stack at full depth (measured). INVOKE through callable properties and closures costs about 1.0-1.1 KB per level. Re-measure after S0.5 and S3a.
- **Flash:** the VA must fit 4,194,304 B. It is 3,658,528 B after phase 2 (preliminary, measured, build).

### Typed-route risks

These are R1-R16 in [design §13](design/typed-lowering-design.md#13-risks-and-mitigations). The most important:
- **R1. A type hole or verifier bug becomes memory corruption**, not just a wrong value. Mitigations: an independent verifier, checked simulator mode, explicit `UNBOX`, the i686 leg, a differential harness, a fuzzer, and the C1-C9 fixtures.
- **R3/R4. Rule L liveness or reference-count bugs** (use-after-free, leaks). Mitigations: one liveness implementation for both executors, `--typed-debug` poisoning, zero-live-object checks, ASan, and generated cleanup ladders.
- **R11. Conflict with the SFXI fixed image.** S0.4 and S2a extend its descriptor (v3 constants, S2a tables) and must keep its "builder parses once" rule.
- **R15. Estimates are wrong** (PSRAM misses, window spills, soft-float density). Every stage has a board gate, and no win is claimed before measurement.

### Evidence risks

- **The scratchpad is temporary.** Everything a successor needs is copied into [design/](design/). The binaries were not copied: packages, ELF files, `.bin` captures and the firmware folders.
  - Firmware folders that still exist: `out/p1/*`, `out/voice-assistant-stripped`, `out/p2*` and `out/voice-assistant-p2*` in the main checkout, and `out/fw/*` in the SilicTS-p3 worktree. They are local and uncommitted.
- **Many win figures here are estimates.** Only the rows marked measured are results.

## Native acceptance clarification (2026-12-11)

The user confirmed that the final MCU architecture must not call shared interpreter execution helpers for supported language operations. Arithmetic, fixed fields, native calls and typed indexing must lower to native operations. Final typed-native stages must inspect emitted IR and linked symbols to demonstrate removal of generic operation dispatch, managed-call preparation and dynamic property/type lookup, with no hidden interpreter-style fallback. Native platform services for allocation, scheduling, cancellation/watchdog observation and drivers remain permitted at their service boundaries; required safety checks should compile inline where possible. Transitional Phase 2/3a/P validation is not evidence that this final criterion has already been met.

### Native-access and inlining acceptance clarification (user, 2026-12-11)

The user explicitly accepts longer compiler/build time to remove MCU overhead. Spend analysis effort on complete type/layout/call-target/range proofs; unknown facts must not become unsafe assumptions. Typed interface and class fields must use verified fixed offsets, and known methods/accessors direct native calls. Use examples/buffer for byte-view correctness and add a controlled Uint8Array throughput case when typed native lowering is ready; its existing eight-byte initialization is not a read-performance benchmark.

Inlining is selective, not blanket always_inline. Prefer small profitable callees and keep larger or widely reused bodies as direct calls when duplication is costly. Inspect the optimized IR/ELF and report execution time alongside application plus assets size; avoid unmeasured claims that more inlining is faster. Preserve necessary live-data bounds checks unless the verifier proves them redundant. Hardware timing remains deferred while the board is unavailable.


## Approved strict-type contract (2026-12-11)

The user approved rejecting both any and unknown in application code and SDK APIs. Concrete types, resolved generics and explicit closed unions are required before native generation. Compiler analysis may use unresolved placeholders internally, but must resolve them or diagnose before emission. No catch-all replacement alias is permitted. External data is validated into declared types; errors use concrete contracts. S1a is integrated into the main working checkout; the source worktree is retained and final merged validation is in progress (see NEXT.md). This is source-contract enforcement, not evidence that typed native lowering or guard removal is complete.


### S1a merge boundary and snapshot contract (2026-12-11)

Merge SilicTS-s1 after the S1a strict-source, SDK and focused execution gates; do not wait for S1b/S1c. The final SDK audit requires SSR snapshots to preserve successful return types, rather than declare T while JSON-normalizing it. Correct the bounded native snapshot under a new binding version, diagnose concretely unsupported props at compile time, preserve asynchronous request isolation and existing quota ownership, and reject unsupported dynamic representations. This closes a trusted contract gap; arbitrary generic representation proof and elimination of language-operation helpers remain later typed-native work.
