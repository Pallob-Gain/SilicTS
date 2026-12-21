<!-- SilicTS planning document. Project license not selected. -->

# Native-performance checkpoint

## Working agreement

Continue through the final roadmap stage and its verification unless the user asks to pause or a genuine blocker requires their input. Progress reports, passing checkpoints and local commits are intermediate steps. Keep updates brief and reserve the full `npm test` and `cargo test --workspace` runs for the final stage (NG10), as the user ordered. That departs from the AGENTS.md sentence requiring both for changes crossing the compiler/runtime boundary; NG1's AGENTS.md update amends it ([principles](roadmap.md#principles-for-the-ng-stages)). Prefer compile-time proofs and prioritize MCU performance, then RAM, then flash.

Since 2026-12-14 the remaining work follows stages NG1 to NG10 of the [native-gap analysis](native-gap-analysis.md#5-the-final-plan), adopted in the [roadmap](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10) together with the external review of the same day. The roadmap's [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) shows which stage carries each open S2a to S5 item. Judge every stage by the [gate rules](roadmap.md#gate-rules): the overall improvement of each suite decides, small absolute changes within noise are acceptable, and no significant regression in a frequently executed operation may hide behind a suite-wide gain.

## Start here on dev_pending

### Headless reference board, 2026-12-21 UTC

Start with the [review of the timing claims](ng-measurement-review.md),
then the [final COM8 comparison](reference-board-ng.md#final-extended-comparison-on-com8)
and [focused checks](changes.md#timing-coverage-and-compiler-follow-up-2026-12-21-utc).
These local edits build on `01d24f299` and the audio work in the
checkout. Keep the ES3C28P measurements below as historical evidence.

1. Use the standard IDF allocator. The default profile now selects
   page writes for verified loops. Measure last-owner teardown and
   allocator overhead independently on real workloads, including
   arrays retaining only one identity per page.
2. Both cache profiles now process the repeated 128-byte and 1 KiB
   rows faster on COM8. Check the 32-byte typed case, fresh payloads
   and cold startup separately. Isolate instruction-cache effects
   from allocation time. Keep the generated scanner's checked first
   read, per-iteration bounds guard and short-circuit exit reset.
   Byte scanning remains above its historical C target.
3. Keep the public cursor and true suspended iterator cases open.
   Separate iterator setup, loading and resumption when measuring.
4. Run the remaining integrated checks and ES3C28P comparisons on one
   revision. Test the real display and audio paths on that board.
   Keep D7 off until the required approvals and evidence exist.

### Sessions 78 through 81 (2026-12-21 UTC)

The last measured code is `5d2f11549` on `dev_pending`. Compare with
`db25b0eb6`. Use [the hardware measurements](native-integration-results.md#private-insertions-and-json-fields)
and [verification record](changes.md#verification-for-sessions-78-to-81).
The full integration run and the later focused runs cover different
revisions. The branch is local. Rebuild the v10 runtime, registration
and prelude together because the string flag changed their fingerprint.

Keep the standard ESP-IDF heap. Keep D7 disabled for production.
The isolated safety checks succeeded, but the combined performance
check did not issue a receipt. Keep the early release of a dead JSON
result. The benchmark's previous string can be gone by the time the
next call starts.

1. The extended comparison took 7.0% less time by geometric mean,
   and showed no steady regression flags. Two of ten absolute limits
   passed. Prioritize object lifetime and publication. A retained
   store takes 536.16 cycles against 150. Measure reservation, slot
   initialization, publication and last release independently before
   extending escape proofs. A local read takes 19.68 cycles against 10.
2. Profile JSON construction and first use separately from the byte
   scanner. The 1 KiB medians improved, but typed 32-byte and raw
   128-byte first use still raised flags. Keep the scanner boundary
   tests. Measure changing inputs as well as repeated inputs.
3. Preserve the private Map and Set gains. Public 64-key traversal
   still takes 0.891 µs per key against 0.8205. Eight-key Map insertion
   rose 0.3125 µs in the latest pair. Keep private writes and public
   iterator semantics distinct.
4. Profile the true child suspension and nested iterator path. The
   ordinary async suite was roughly even in session 79. Keep reaction
   order and cancellation. Recheck all three suites on a single
   revision before requesting a new ownership receipt. Do not relax
   the limits.

The following sections are historical checkpoints.

### Sessions 76b and 77 on dev_pending (2026-12-20 UTC)

Start at `a48c6ccea`. The [paired results](native-integration-results.md#first-and-short-awaits)
include the unsuccessful first trial and corrected comparison. Display
was restored on COM46. The first, short, sustained and nested await
medians improved. The suite-wide gate and the absolute targets remain
open. The field-lifetime fixes in this commit are required for safe
direct continuation loads. Keep them when separating performance changes.

1. Investigate the public Map cursor and small collection updates
   together. Isolate 64-key insertion (3.109 → 3.258 µs) and 8-key
   Set insertion. Compare matched code placement, then split first
   access, owner validation and retained-storage accounting.
2. For further async work, measure the cost of saving the real child
   before changing job ordering. Check bare waits and the second warm
   site alongside the first timer wait. The timer did not enter the
   platform in the instrumented samples.
3. Continue the record and JSON breakdowns below. Keep production
   reference-count elision off and the standard IDF heap in place.

### Session 75 on dev_pending (2026-12-20 UTC)

Start at `a85450795` and the [paired results](native-integration-results.md#adjacent-records-and-checked-pcm-reads).
The 17-image run finished and restored Display on COM46. Six of 17
selected timing limits passed. Preserve the IDF heap and leave D7 off.

1. Separate first and short await cost from the steady repeat. Measure
   queue registration, ready checks and resumption before assigning the
   slowdown to scheduler overhead. Preserve the steady improvement.
2. Trace the first public cursor acquisition, including the owner scan,
   retained storage and table validation. Compare identical linked
   placements and a known-local owner proof against the checked path.
3. Time scalar reservation, publication and last release separately.
   The eight-slot path still costs 540 cycles per retained record.
   Keep identity, the bounded slack limit and quota checks.
4. Measure JSON validation, conversion and publication individually.
   All three tested typed sizes improved. All five JSON goals remain open.

Use the [focused verification record](changes.md#session-75-verification).
The previous full run covers session 74. Keep the next full suite for
the final integrated stage. No merge or publication in this session.

### Session 74 on dev_pending (2026-12-20 UTC)

The [previous native changes](roadmap.md#class-ownership-set-and-json-follow-up-2026-12-20-utc)
are measured in [session 74](native-integration-results.md#record-construction-and-numeric-joins).
Production sources run through `4e56e0f5f`. Display was restored on COM46.
See the [test results](changes.md#integrated-test-results-for-session-74)
for the four fixture corrections and the explicit UI rerun.
Keep the standard IDF heap and keep D7 off. The isolated trial passed its
host and board safety checks. The performance report was negative and
issued no production receipt.

- The 64-key Set regression below was resolved. Check small Set creation
  and first-use Map, Set and 1024 B raw JSON costs separately.
- Local and retained classes improved. Measure reservation, publication
  and final release separately before changing ownership again.
- PCM level took 2.528 µs longer per call with the same linked opcode
  sequences in the two application functions. Inspect called helpers
  and cache behavior before claiming a cause.
- Remaining goals include both class limits, five JSON limits and
  four async limits. The earlier Music latency note still applies.

### Integrated native checks on dev_pending (2026-12-20 UTC)

Production changes run through `04c2d003d`, with fixture updates in
`d31b06411`. See the [resumed test results](changes.md#verification-of-the-integrated-branch),
including the separately run UI case and ignored diagnostics. Review the [status by stage](roadmap.md#integrated-records-ownership-strings-and-json-2026-12-20)
and [board results](native-integration-results.md#native-layouts-and-ownership).
The preceding NG8 and NG4 notes below are historical. No merge or
publication is part of this checkpoint.

- Keep D7 disabled in production. The host safety audit passed and the
  isolated board controls completed. The combined performance result
  failed. A fresh matched board session and valid approval evidence
  are required before the builder may accept elision.
- The paired comparison used `382d6dae8` and `4b4d9490b`. All 13 measured
  inputs rebuilt to identical package bytes on `04c2d003d`. The new
  write-through optimization has separate execution tests. Its own
  on-board speed cannot be inferred from those unchanged programs.
- Investigate the measured 64-entry Set insertion regression and the
  remaining class and JSON costs. Do not remove reference tracking for
  self-capturing timer closures. Never use a reference to a stack field
  after a suspension or assume an interface annotation proves identity.
- The [muted Music comparison](native-integration-results.md#music-command-latency)
  isolated the USB command ordering effect. Touch already enters before
  the queue check. Investigate the first play and the delay to the next
  pause check separately. Neither the sensor nor speaker was timed.

### NG8 and NG4 integrated on dev_pending (2026-12-20 UTC)

Use `8e28d194c` for code. The [combined results](native-integration-results.md#ng8-and-ng4-combined-implementation)
cover the compiler, scheduler, microtask-order traces, hardware, cold
rounds, timing misses and memory. Both reset/soak sessions passed.
Session 67 ran the retained revision. Do not bring the isolated
`eb3539efd` timing trial into the branch. All runs restored Display.
The wide child in the nested test now transfers its own frame on
25/25 measured parks. Two blocked observers and a queued peer also
matched Node and the interpreter in linked native execution.

The user allows timing misses for this implementation checkpoint.
The analyzer still reports failure. All five NG8 and four NG4 cycle
limits remain open. The short stream and warm repeat regressed. A
separate PCM underrun count would need driver instrumentation. The
current guarantees cover successful playback, drain and callback order.
The owner scheduler must still materialize observable and unproven
cases. Preserve this distinction when reporting native speed.

The next combined implementation in the roadmap is NG5 and NG9.
Keep the full workspace suites for NG10. If returning to the async
costs, measure first setup versus steady work separately, particularly
a mixed frame following a synchronous call. Preserve the same duty
to check cancellation, actual waits, deadlines and collector pressure.

### NG8 call and continuation results on dev_pending (2026-12-20)

Use `aef51aaa1` for the compiler, verifier and runtime. Work stays on
`dev_pending`. Keep the default ESP-IDF heap and rebuild UVM40 inputs
with the matching verifier. Proven scalar await results now
retain their register type. Stored Promises still have dynamic results.

The [continuation measurements](native-integration-results.md#ng8-continuation-timing-on-es3c28p)
cover the first two investigations from the previous handoff. In
session 62 none of the 25 first timer awaits entered a platform wait.
Saving the child took the most cycles of the instrumented phases in
the nested stream. Smart Hub and Timers ran. The five NG8 limits and
the overall performance check remain open.

1. [Session 64](native-integration-results.md#ng8-ready-calls-on-es3c28p)
   brought the already-ready helper down to 0.902 µs. Direct took
   0.109 µs. Inspect the repeated scheduler checks in the linked code
   and preserve due checks, cancellation and every observable job.
   The nested stream still cost 27.938 µs per item. Measure the
   first park separately from the subsequent ready steps.
2. Count shared versus separate child frames and the number of slots
   actually occupied when a child first suspends. The extended test's
   iterator function uses 53 registers in session 62. If the parent
   arena has room, a borrowed suffix of that size exceeds the inline
   child limit and a ready job skips pending-frame packing. Confirm
   the frequency on the board before changing storage. An absent
   physical clear can mean a future unwritten slot. Use full verifier
   liveness and initialization proofs for any further elision.
3. Use NG6 and NG10 ownership proofs for escaping frames, mutable
   captures and Promise callbacks. Keep peer, cancellation, rejection,
   cleanup and iterator-close order. Recheck quotas, source PCs,
   worker stack, polling and opcode 55 charges. Repeat all five gates,
   the changing-input controls, Smart Hub and Timers before acceptance.
   Preserve all original tolerances. Leave the full suites for NG10.

### NG8 status on dev_pending (2026-12-19)

Use `653a570a4` for the latest execution changes and `a75f2d422` for
the additional profiling support. The [paired timings and phase
counts](native-integration-results.md#ng8-private-handoffs-on-es3c28p)
are the current baseline. The earlier session 59 transfer experiment
in `92c57bcea` was removed because it performed worse. Keep the
verified private handoff and the compact job FIFO. Continue to use
the default platform allocator and UVM40.

All three suite geometric means improved in session 60, but the five
cycle limits remain open. Nested and short iteration and timer handoff
require work. In extended, 410 of the 416 repeats already took the
scalar path. The first real child suspension and resumption are the
priority. A child must run eagerly until the first suspension, return
control to its parent, and respect earlier peer jobs before resuming.

1. Instrument the first failed admission, spill, parked parent,
   platform checkpoint and child entry separately. Keep profiling out
   of production. Session 61 measures the whole turn, so it cannot
   separate these phases. Compare cold and warm sites.
2. Investigate a single materialization of the live scalar set on a
   required suspension. Preserve old-root release order, lock checks,
   exception locations and exact instruction charges. Keep cancellation
   and platform deadline checks live on every ready edge.
3. Broaden native saved-state layouts and callback coverage only with
   ownership proofs. Dense and escaping states still use ordinary
   storage and observable completions still require real Promises.
   Recheck the short stream, handoff, both JSON regressions and all
   five cycle gates. Repeat Timers and Smart Hub on the final candidate.

For a new board session, read the previous `extended-0.json` and
verify its name and commit before selecting its capture as the drift
reference. Index 1 is the candidate in these ABBA sessions. Preserve
the original tolerances. Reserve full suites for NG10 integration.

### Earlier NG8 baseline on dev_pending (2026-12-18)

See [the paired ES3C28P results](native-integration-results.md#ng8-on-es3c28p)
and [implementation notes](changes.md#ng8-suspended-children-and-iterator-continuations-2026-12-18).
Use `ed5873ac3` as the latest tested implementation and
`1809c5cac` as the NG4 control. Rebuild generated native code with
the matching runtime. The UVM40 package is unchanged.

The private varying iterator went from 39.883 to 1.840 µs per step.
The short-stream difference fell within 0.1 µs. First await and nested
for-await remain slower than the control. All five NG8 cycle targets
remain open and the async and extended suites missed their overall goals.

Keep [NG8](native-gap-analysis.md#ng8-async-functions-and-generators-as-native-state-machines)
open. The current compiler can carry private producer state in scalar
locals and packs small suspended children. For the next change, trace
the first real child handoff from `examples/benchmark/extended.ts`.
The caller eagerly starts `iterators()` and then awaits it. Determine
which completion and frame can stay in the parent when the child
suspends. Preserve the caller's opportunity to run before the child
resumes. Keep full Promise identity for any observable result, and
preserve quotas, cancellation, close, rejection and finally ordering.

Remaining work includes mixed and larger state layouts, private
completion elision across real suspension, a shared ordered queue,
more typed reaction signatures, escaping iterators, broader delegation
and final stack and cycle checks. Prove the queue and suspension order
against the existing scheduler and Node before changing the default.
Reserve full suites for final integration.

### NG4 ready awaits and ES3C28P verification (2026-12-18)

Stay on `dev_pending`. [Sessions 54 and 55](native-integration-results.md#ng4-on-es3c28p)
compare `35ae713b5` and `1809c5cac` against the NG3 control. Both
passed reset during suspension and the ten-minute watchdog check.
Focused host checks covered normal and exceptional resumes, queued
peers, timers, cancellation and instruction accounting.

- Keep production placement in flash and the existing waiter selection.
  Neither conditional change met the threshold for adoption.
- The final short and sustained medians improved by 26% and 14.5%.
  The four original timing limits remain open. Track the first timer
  await and cold startup separately. Inspect guarded iterator release
  and captured state with NG8. Recheck the small Map and Set regressions.
- Music p99 latency and underruns need a separate muted offline test.
  The uninstrumented async control has no native peripheral. No full
  suite was run for this focused pass.

### NG3 implementation and verification (2026-12-18)

Stay on `dev_pending`. The [change log](changes.md#ng3-checkpoint-on-dev_pending-2026-12-18)
lists the implementation commits and local archive. The older checkpoint
and its pause instructions below are historical.

- [x] Full `npm test` exited 0 after about 3 h 5 min. Strict type checking
  and the workspace build passed. Rust passed 1,548 with four ignored
  checks. Node passed all 2,537, including the three benchmark accounting
  tests. See `out/n1/full-ng3.log`. The host capture correction landed
  during this run and passed all 12 separate Python tests.
- [x] [Session 53](native-integration-results.md#ng3-on-es3c28p) verified
  all six original NG3 limits, instruction counts and both control
  placements. Display was restored on COM46. Use only `confirm`.
- [ ] Performance acceptance remains open. The kit requires 25 cycles
  for Map and 16 for generators. Keep both failures and the first-use
  async flags. Three changing-input cases also miss their wave 2 goals.
  Start with the [captured value and deadline proofs](roadmap.md#ng3-hardware-results-2026-12-18).
  Extend the changing-input coverage without modifying the timed loops.
  Keep the remaining NG7 goals and D7 safety requirements.

### Checkpoint verification on 682409942 (2026-12-18)

The user accepts the current performance for this checkpoint. **Keep
NG7 open and defer further implementation until work resumes.** The
user requested this full run ahead of the final integrated stage.
Stay on `dev_pending`. Only tests and this handoff changed after
the run. The workspace already had the user edits listed below.

- [x] Ran `npm test` once with `UVM_REQUIRE_LLVM=1`. Strict type
  checking and `cargo build --workspace` passed. Rust passed 1,548,
  failed 0 and ignored 4 (one loop dump and three opt-in OS audio
  checks). Node passed 2,526, failed 2 and skipped one preview test.
  The command exited 1 after about 3 hours 4 minutes. Original log
  `out/n1/full-682409942.log`.
- [x] Corrected two outdated test expectations. In
  `tests/font-firmware.test.mjs`, the fixed image omits the board
  policy between the drives and fonts (455 bytes in this fixture).
  Calculate the size from the section boundaries. Keep the exact
  font bytes, link validation and malformed-font rejection checks.
  In `tests/iterator-inline-async.test.mjs`, a discard probe at
  PC 32 carries a cleanup mask. The slow call carries input register
  23. See `AwaitRelease::discard_operands` in `aot/src/scalar.rs`.
  Check the actual input is saved after the spill label and before
  the retry. The expected scheduler order and results are unchanged.
- [x] Targeted retry passed 6 of 6, including both failures and the
  skipped preview case. No second full run. See
  `out/n1/full-682409942-targeted.log`. Reproduce on Windows from
  the project root after the workspace build with LLVM available.

```powershell
$env:UVM_REQUIRE_LLVM = '1'
$env:SILICTS_MACHINE_RUNTIME = (Resolve-Path target/debug/uvm-runtime.exe).Path
node --test --test-concurrency=1 --test-name-pattern='fixed AOT|embedded fonts also require|headless fixed packages|alternating awaits preserve|preview state and rendered text' tests/font-firmware.test.mjs tests/iterator-inline-async.test.mjs tests/numeric-state-bindings.test.mjs
```

- [ ] When development resumes, start at **Resume here** below for
  the Set regression and NG7 follow-ups. See **Deferred work after
  NG7** for the remaining roadmap. No new board run was requested.
  The automated suite does not measure the 15 performance targets.
  Reserve the next full run for final integration unless requested.

### Live handoff for NG7

On resumption, prioritize NG7 and reassess the budget before starting
NG6 and NG10. After each step, record the paths, command, result and
next action here. If a run
stops, check `git status -sb`, `git log -5 --oneline`, and `git diff`
before resuming. Uncommitted edits may be the latest work.

- [x] Fast-forwarded local `dev` from `7c6d22a45` to `6754228ad`.
  Published only `dev_pending`. Confirmed with `git ls-remote origin`
  that GitHub has `dev_pending` at `6754228ad` and `dev` at `4908aadab`.
  New NG7 work after this point stays local on `dev_pending`.
  Work on `dev_pending` in the SilicTS checkout. Commit locally by path
  only, without AI attribution. Leave `dev` and the remotes alone.
  Pre-existing edits to `.gitignore`, `examples/packed-memory/main.ts`,
  the untracked evidence folders, sound-type probe logs and
  `docs/plans/status/` belong outside this work.
- [x] Previous board evidence. [Session 48](native-integration-results.md#first-cursor-projection-on-3ad9b0f91)
  measured `3ad9b0f91` against `1dec344fc` at 240 MHz, restored Display,
  and met one of 23 extended targets. Key iteration at 8/64/256 keys
  took 6.125/0.844/0.297 microseconds per key. Keep the first-read fix.
  The [earlier async run](native-integration-results.md#focused-follow-up-on-3ecdda04d)
  used a different pin. Never combine them into a single pass.
- [x] Mixed and reference arrays now handle negative i32 `.at()` offsets
  with checked integer subtraction in `runtime/src/values_sequence.rs`.
  `cargo test --offline -p uvm-runtime --lib values::sequence::tests`
  passed 9 tests including alias mutation, holes and i32::MIN.
- [x] Traced insertion. The extended benchmark constructs both tables
  before timing. The first write chooses the physical capacity. Fixed
  code at PC 39 in session 48 copies the receiver every trip, then PC
  42 constructs two runtime values and enters the full write path.
- [x] 64 targeted runtime tests passed (`out/n1/ng7rust.log`) with
  `cargo test --offline -p uvm-runtime --lib --features profiling,reuse-scalar-block -- collections:: cursor fixed_word_insertions fixed_collection_builders values::sequence::tests`.
  `cargo test --offline -p uvm-aot --lib -- borrowed_` passed 20 tests
  including the receiver transfer and unrelated-owner cases.
  The first 14 LLVM parity tests passed, including invariant weights,
  live mutations and captured iteration variables.
- [x] Implemented the reserved i32 insertion and overwrite path in
  `runtime/src/{execution,collections,values}.rs`. The first insert
  still chooses storage. Repeated writes can reuse an existing row
  when the result owns the same receiver and the owner bound plus
  current external charges proves room. Pressure, exhausted capacity,
  different keys and widening retain the checked path.
- [x] Updated `aot/src/scalar/{refs,lookup,cursor_words}.rs`. Track
  the successful receiver return, reuse dense integer lookups across
  one effect-free enclosing loop and allow a verified invariant weight
  in private reductions. Preserve real mutations, captures and polls.
  See `docs/spec/aot-abi-v10.md` for preconditions.
- [x] Rebuilt both host crates and passed six focused checks in
  `tests/collection-dense-aot.test.mjs` including the new nested passes,
  invalidation and mutation cases (`out/n1/ng7final-1.log`).
  Reproduce with `CARGO_TARGET_DIR=target/ng41-validation`,
  `CARGO_PROFILE_RELEASE_LTO=off`, `CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16`
  and `cargo build --offline -p uvm-aot -p uvm-runtime --release`.
  Set `UVM_REQUIRE_LLVM=1` and `UVM_TEST_AOT_NO_BUILD=1` for
  `node --test tests/collection-dense-aot.test.mjs` in that shell.
  Keep these settings out of firmware builds.
- [x] Session 49 on `1e3625297` finished. Display restored and COM46
  identity confirmed. Both drift checks passed, no candidate timing
  flags. Only 1/23 gates met. The extended round took 74.2925 ms vs
  96.8565 ms control. Keep `out/n1/ng49.json` and
  `out/waves/native-integration-49/verify` unchanged.
- [x] Post-session compiler change. The extended benchmark shares its
  result slot with earlier Set construction. After convergence in
  `aot/src/scalar/refs.rs`, suppress invalidation only on proven
  identity-preserving mutations without a release or handler. The 20
  borrowed-owner tests and four LLVM parity cases passed. Re-emitting
  the unchanged session 49 package to `out/n1/ng7shared.ll` now shows
  guards at PCs 34 and 39 and still performs the mutation at 42.
  No board timings are attributed to this follow-up.
- [x] Direct first-row path for fresh key 0. The post-session receiver
  change is `2816925ec`. The follow-up shares the quota and allocation
  path between native and generic insertion in `runtime/src/collections.rs`
  and `runtime/src/execution.rs`. Fresh native inserts no longer build
  temporary argument Values. Clear retains sequence identity. A failed
  charge leaves the destination and table unchanged. Passed 65 focused
  runtime tests (add `first_word` to the filters above) and five rebuilt
  LLVM cases for signed and wide payloads, widening, mutation and nested
  reads. Logs are `out/n1/ng7first-{rust,build,llvm}.log`.
- [x] [Session 50](native-integration-results.md#main-and-extended-on-a9ce86673)
  verified the receiver change `2816925ec` and first-row change
  `2d9427e19` together on pin `a9ce86673`. The main and extended
  controls passed drift checks. Both suites had no candidate flags.
  Restored and verified Display. No board job is running. Analysis
  exited 1 for unmet cycle limits. Two of 15 NG7 gates passed. Preserve
  `out/n1/ng50.json`, `out/n1/ng50-*.log` and
  `out/waves/native-integration-50/verify`. Do not rerun this pin.
- [x] Split dense insertion by representation in `runtime/src/collections.rs`.
  The fixed Map path can drop the inline Set arm. Appends within charged
  capacity still check current pressure. Tested full-table overwrites
  at the limit and below it. Passed 65 targeted tests in
  `out/n1/ng7word-rust.log`. External charges were already compiled out
  in session 50. Keep the IDF reserve query and retry logic intact.
- [x] Checked the linked session 50 ELF. Map and Set called the same
  general row insertion and checked both owners every time. The fixed
  i32 emitter now uses the converged owner proof in `aot/src/scalar/refs.rs`
  and skips the second register check only on proven paths. See
  `docs/spec/aot-abi-v10.md`. Passed 20 AOT tests (`borrowed_`), 65
  runtime tests above and six rebuilt LLVM cases in
  `tests/collection-dense-aot.test.mjs` (logs `out/n1/ng7owner-*.log`).
  After that, rejected raw flags and checked forged typed flags on
  the host. Both `insertion_owner_hint` and `gc_operand_rejects` passed
  in `out/n1/ng7flag.log`.
- [x] [Session 51](native-integration-results.md#extended-on-b8a857b7b)
  verified `b8a857b7b` on COM46. Display restored and verified. No job
  running. Preserve `out/n1/ng51.json`, logs and
  `out/waves/native-integration-51/verify`. The 256-entry Map insertion
  now passes. Three latest case results meet 15 NG7 limits across two
  different pins. This is not an integrated pass.
- [x] Inspected the session 51 ELF. Rounding capacities 1–8 used a
  general bit count on Xtensa. Simplified the first four cases, kept
  the multiple-of-eight rule beyond four, and split the no-growth
  check from the shared growth update in `runtime/src/collections.rs`.
  The original pressure, exact retry and IDF reserve rules remain.
  All 66 focused runtime tests passed in `out/n1/ng7capacity-rust.log`,
  including comparison with the original rule for lengths 0–65,536.
- [x] The linked session 50 loop stored and reloaded the cursor count
  on every row. `aot/src/scalar/cursor_words.rs` now keeps that counter
  private and distinguishes exhaustion from initial acquisition.
  `aot/src/scalar/lookup.rs` checks primitive stride once, then sends
  dense hits, misses and membership directly to native results.
  The 16 LLVM collection tests in `tests/collection-dense-aot.test.mjs`
  passed with rebuilt release tools (`out/n1/ng7lanes-*.log`), including
  a u64 lookup and two consecutive traversals. This host build preceded
  the capacity-only follow-up, which was tested separately above.
- [x] [Session 52](native-integration-results.md#extended-on-47e3f8a1d)
  verified `47e3f8a1d` on COM46, including Display restoration. No job
  running. Keep `out/n1/ng52.json`, the corresponding build, capture and
  analysis logs and `out/waves/native-integration-52/verify` unchanged.
  The analyzer returned 1 for unmet targets. The latest separate runs
  meet 3/15 NG7 targets (array push/pop from session 50, Map.set and
  Map.keys().next at 256 from session 52). All work after `6754228ad`
  is local on `dev_pending`. Do not merge or push without a new request.
- [ ] **Resume here.** Investigate the 8-key Set slowdown before
  accepting these changes. 8.0 → 10.25 → 9.625 µs per operation across
  sessions 50–52. Split first insert from subsequent rows in a separate
  diagnostic, without changing the inclusive gate. Inspect setup,
  previous result owner release and cold flash costs before assuming
  a cause. Set.add at 256 still needs 22.24 cycles removed. The result
  register can own the prior Map at first use. Keep the assignment,
  GC and quota checks. Never pool allocations or skip the reserve floor.
- [ ] For iteration inspect the per-pass overhead of creating and
  exhausting the iterator. Compare changing keys and sizes, exhausted
  hints and widened tables. Keep the GC check, position, polling and
  accounting on the original edges.
- [ ] In `aot/src/seq.rs` and `aot/src/seq/fused_exit.rs` inspect
  array-map, indexing, writes and for-of. The main image acquired two
  lane windows for the array-map transform after the first checked
  step. Session 50 main generated `walk_fast_29` in function 21.
  For inclusive map inspect function 31 PC 8 (selector 219) and
  PCs 14/21 (first checked read/store). Check the constructor cost
  in `runtime/src/values.rs` and `runtime/src/typed/list.rs` separately
  from the pinned loop. Preserve mixed/reference aliases, callback ordering, exact
  panic PCs and mutation behavior. See `tests/number-lists-aot.test.mjs`
  and `tests/sequence-snapshot-aot.test.mjs`.
- [ ] Run the changing-input workload and buffer checks listed in
  [NG7](native-gap-analysis.md#ng7-typed-arrays-map-and-set). Record
  peak internal RAM, PSRAM, stack and flash plus assets. Use
  `tools/board-kit.mjs` only with verified ES3C28P identity on COM46.
  Copy the matching session config to a fresh path with new pins and
  output directory. Select the measured gates before sealing. Run
  plan, build, run and analyze, and verify Display restoration.
  Leave old evidence and locks alone. Reserve full `npm test` and
  `cargo test --workspace` for the final integrated stage.

### Deferred work after NG7

See [open stage work](native-integration-results.md#evidence-and-remaining-work).
NG6/NG10 cover mixed layouts, escaping owners, per-type cycle filtering
and release cost. Keep D7 off in production until the safety and speed
checks pass. NG8/NG4 cover native suspended frames and reaction queues
(keep await in flash). NG5/NG9 cover string allocation and generated JSON
decoding/serialization. NG3 and final NG10 cover remaining helper calls,
startup tables and dependency removal. Finish with integrated tests,
workload checks and hardware comparisons. Performance comes first,
then RAM, then flash.

## Historical checkpoint on dev

### Integration and physical checks on 2026-12-17

The latest measured source is `d897a368e` on local `dev`. See the [paired device results](uvm40-board-check.md) for exact targets, comparison commits, performance flags and memory evidence. Keep the standard ESP-IDF allocator. Do not enable receiver borrowing or change the default await placement based on these measurements.

1. Reproduce the outstanding eight-entry table and raw JSON regressions against `1ff19cc4e` with identical firmware flags. Use separate cold and warm timings. For the eight-entry cases, measure table construction and first iterator registration separately from successive entries. For the raw JSON cases, separate string allocation and copying from validation, and inspect linked code placement. The same input sizes use different paths for a four-byte inline string and longer heap strings. Preserve duplicate keys, order, error positions, exact quotas and fresh identities.
2. Reuse the recorded async controls to isolate mixed-frame cleanup, entry work and scheduler costs. Preserve cancellation checks, pending job order, completion identity, rejection and genuine suspension. The IRAM trial is evidence for this benchmark only. It lacks application-specific reserve and workload approval.
3. Continue the native mixed-record, escaping-store, list/cursor loop, iterator, JSON and collector work in the [roadmap](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10). Current partial paths retain checked fallback. Prove cycles impossible before omitting tracing. Class prototypes and closures that capture their own callback cell need special care.
4. The full host test invocation and failure isolation are recorded in the device results. Keep fixes local. Re-run affected checks on later changes. A new source revision requires fresh ownership preparation, image verification and a new paired session. Preserve historical freezes. Do not reuse the trial receipt or relax a threshold. The original NG10 application and reference matrix is still open.

### Implementation batch on 2026-12-16

The current source targets [UVM40](../spec/package-v40.md), magic `UVMe`, and typed AOT ABI 10. Rebuild the simulator, package, AOT and firmware together. Older wire payloads are rejected by production readers. Local historical unit fixtures and benchmark controls are separate. Use the ESP-IDF system heap. The ES3C28P was last reported on COM46.

The user asked to finish implementation first and then isolate failures one area at a time. The entries below are implementation checkpoints. They do not establish board parity, time improvements or final acceptance.

1. Verify the numeric oracle, source checker, current package header, Rust verification and record provenance. Exercise rejected legacy inputs, invalid destinations, descriptor substitution and exact callback widths. Keep the original escaping mixed-record baseline available.
2. Check AOT adapters, narrow integer comparisons, buffer access windows, generator and iterator suspension, and observable Promise job order. Verify cold errors under budget, cancellation, overflows and controls with the optimized path declined.
3. Compare ordered maps, sets and lists through mutation, widening and allocation failure. Check the JSON scanner, projected fields, skipped input, encoded bytes and numeric errors. Check fixed import, widget and resource data against the host loader, including reset and cross-owner isolation.
4. D7 was approved on 2026-12-16 with the safety checks. Follow the [ownership audit](../spec/aot-abi-v10.md#object-ownership). Use `node tools/check-ownership-asan.mjs --prepare` on stable sources and include `ownership` in the board session controls. Run `--enable` only after device parity and a verified restore. Keep production borrowing off by default. A source change invalidates the trial.
5. Recheck helper reports and panic decoding against linked binaries. Only after integration, compare table growth with system heap controls. Run `npm.cmd test` once for the final suite. It includes `cargo test --workspace`. Re-run only failing cases while fixing problems.
6. Re-pin the final candidate commit in the private board configuration. Preserve the controls and rebuild all candidate images before starting the paired board run. Never flash a partial set. Keep IRAM placement, position stores and any retirement of proof modules behind their measured gates. Record latency and throughput first, internal RAM/PSRAM/stack next, then firmware and assets. Keep changes local on `dev`.

### Historical UVM39 default on local dev

The user approved moving the public switch forward. Use the checked-in SDK, normal Cargo features and normal build commands. Regenerate old packages and native artifacts from source. The public compiler, simulator CLI, AOT builder and firmware modes now require UVM39. The low-level encoder and production loaders reject prior formats. Historical parser inputs stay isolated in Rust unit tests.

The private-preview guidance below is historical. See the [UVM39 contract](../spec/package-v39.md), [numeric guide](../numeric-types.md) and [change log](changes.md) for the current state. Keep the remaining N1 checks, fixture migration, numeric reference comparisons, editor and hardware measurements on the roadmap. A successful firmware boot is a functional check only. Preserve the paired wave 2 performance session and final NG10 test gate.


Work in the checkout on the original Windows machine. The commits listed below are **local**:
`dev` is ahead of `origin/dev` (`4908aadab`), and the branches `ng1-integer-loops`, `ng2-allocator` and
`wave1-integration` exist only there. Nothing may be pushed without the user's explicit approval, so on
another machine ask the user to push first.

```powershell
Set-Location -LiteralPath 'E:\Software projects\Other projects\SilicTS'
git status --short --branch
git log -3 --oneline
git merge-base --is-ancestor 8fd878d6a HEAD
if ($LASTEXITCODE -ne 0) { throw 'This checkout lacks the local wave 1 and N1 commits.' }
git worktree list
```

Preserve existing local edits. At handoff the original PC had an unrelated edit to
`examples/packed-memory/main.ts` and local evidence under `docs/plans/design/`
and `docs/plans/status/`. No pending compiler patch depends on those files.
The S2d removals are committed (`a9794e9fe`).
Keep private configs, machine logs and raw reports out of commits. Follow
[the contributor rules](../../AGENTS.md) and [the safety and build notes](README.md#rules-for-whoever-continues).

## Handoff on 2026-12-15 (historical)

**NG1 is on local `dev`. Keep ESP-IDF's default system heap.** The user retired the NG2 pool on 2026-12-15. This replaces the earlier D2 allocator decision, the pooled integration instructions below and any instruction to recheck or merge that branch. See [the current decision and measurements](design/ng2-system-heap.md).

1. Keep the accepted integer-loop implementation as the control. Its compiler now skips guarded copies for simple fills that still convert the counter for a boxed collection write. The profile, extended recheck in both orders, test-mode GUI actions and offline Music checks are complete. COM46 was restored and verified. The office COM8 restore in step 6 remains pending until that board is available.
2. Keep `ng2-allocator` and `wave1-integration` as local experimental history. Do not merge them or make their allocator flags, slab code, hooks or 16 KiB budget part of the firmware. Start any Map/Set growth work from `dev` using ordinary system allocations. Preserve quotas, headroom and exact retries. Defer the isolated comparison until wave 6, immediately before the combined suites. Use the [comparison procedure](design/ng2-system-heap.md#independent-map-and-set-work) before adopting a change. The local ng2-system-growth checkout contains only a draft platform headroom check. It has no runtime integration on dev.
3. Local `dev` includes N1 steps 0–3, 7a and the source work of 4–5. The generated SDK passes TypeScript and the independent preview checker with zero diagnostics on 32- and 64-bit targets. The migration gate now rejects warnings, including any new ones in SDK implementation code. The combined compiler still enforces the original UVM38 checks. Keep the generated SDK separate from the tracked one until the UVM39 verifier and executors agree.
4. Use [the revised merge order](design/numeric/waves.md#83-merge-order-for-wave-2) with the accepted NG1 system-heap base. Check the remaining E1 to E3 obligations and N1 host gates. Neither the retired pool nor the independent table experiment blocks wave 2. T1 and its dependent link cache remain deferred. Preserve firmware verification, local-only commits and private-file restrictions. Run the full suites in wave 6.

### Local progress before the UVM39 switch

Use local `dev` and the [wave 2 order](design/numeric/waves.md#83-merge-order-for-wave-2). Public builds emit UVM38. The paired compiler and runtime use [AOT ABI 10](../spec/aot-abi-v10.md) and fixed image v5. Rebuild older native artifacts.

| Area | On local dev | Remaining gates |
| --- | --- | --- |
| NG3 | Control probes, native reads, clock and Math selection, countdown and scalar calls through 3.10A. | Race, cancellation, timeout, parity and checkpoint-latency trials. Retain position stores unless measurements justify 3.11. Record 3.12 after the session. |
| NG4 | Verified discard entry, cross-site scalar allowance and sparse continuations tested on COM46. Both reset and watchdog runs passed. | [Sessions 54 and 55](native-integration-results.md#ng4-on-es3c28p) leave all four timing limits open. Retain flash and waiter selection. Recheck first use, small collections and muted Music. |
| NG5 | Layout fingerprint, tagged slots, immortal string headers, invocation register window, direct reads, selected string stores, joins and integer formatting. The escaping mixed-record fixture uses the linker's target layout. | Physical RAM, stack and timing. NG5-E is deferred. |
| N1 | The [private UVM39 preview](../spec/package-v39.md#implementation-boundary) now covers scalar functions, loops, typed reads and writes, dense lists, exact searches, mixed-width view copies and spreads, callback adapters and native calls. The C++ probe checks ABI1, ABI2, Math precision, pointer widths and interpreter/LLVM parity. | Steps 10–11b still need broader conversion and call coverage, the numeric cross-product and target measurements. Complete the editor, oracle and migration checks before step 13. |

The [N1 host AOT checks](../spec/package-v39.md#host-aot-lowering) now include guarded loads from typed views and dense primitive lists, range-proven casts and shifts, closed numeric defaults, typed fields, inherited calls and collection iteration. The linked probe compares the interpreter with dual O0/O2 and fixed-shape O2. Set `SILICTS_MACHINE_RUNTIME` to the built preview runtime executable for the additional field and state execution cases in `tests/numeric-field-access.test.mjs` and `tests/numeric-state-bindings.test.mjs`. No UVM39 board timing has been collected. Continue with remaining step 11 checks and counted-loop blocks (11c) before the public switch.

The N1 default for inferred TypeScript floating values is `f32` as of 2026-12-16. Preserve explicitly typed `f64`, existing double-precision data and the JavaScript dialect. A wide integer alone does not request `f64`. Warn on a potentially lossy integer conversion. See [the numeric rules](design/numeric/spec.md#25-constant-next-to-a-typed-operand).

Both isolated SDK targets report zero diagnostics. The previous combined run against the UVM38 source checker reported 495 diagnostics with code 98002 and 21 with 98016. Rerun with the version-selected checker and migrated sources. Keep strict UVM38 checks in place. Private UVM39 emits floating selectors 26–37 at the checked width. The portable Math candidate is host-only pending native parity and measurements. Nullable equality separates absent values before comparing numeric operands. Folded `tryFrom` calls carry the known result into comparisons and conversions. Keep these cases in the interpreter and AOT parity checks before switching package versions.

UVM39 preview tests cover contextual Math precision in nested expressions, function arguments, returns, fields and arrays. An explicit `f64` output selects double precision for real Math and powers even with `f32` inputs. Keep pre-existing `f64` inputs wide. On the public UVM38 path, the AOT compiler now emits direct sign, magnitude and classification operations for proven floating registers. Preserve the mixed-register fixture when extending this optimization.

#### Offline verification

At the NG5-D checkpoint `c71e83473`, the ES3C28P speed images passed the existing limits for both pinned package hashes. Later compiler changes require a fresh build before the freeze. Verify with the matching checkout.

```powershell
node tools/verify-firmware.mjs out/wave2/ng5-length-main-device out/wave2/ng5-length-async-device --helper-limits tests/fixtures/ng3-helper-limits.json
```

| Package | ABI 9 bytes | ABI 10 bytes | Static helper sites before → after | Linked helpers |
| --- | ---: | ---: | ---: | ---: |
| main | 696,928 | 712,544 | 1,853 → 1,688 | 67 |
| async | 493,040 | 501,424 | 145 → 136 | 31 |

Both use zero external asset bytes. Keep the flash increase visible. Static counts cannot predict MCU execution time. The two build-only async placement trials each occupied 840 bytes of the 4 KiB allowance with matching code fingerprints. Default output stays in flash.

#### Before a hardware session

1. Finish pending B0 inputs, reference ports and freeze checks. Keep new benchmarks separate from the original package hashes. Host checks cover the [numeric reference](../../examples/benchmark/floors/numeric.md), [changing inputs](../../examples/benchmark/floors/vary.md) and [strings](../../examples/benchmark/floors/strings.md). Include the fractional conversion case and default-cache reporting.
2. Prepare a private copy of the [session template](../../tools/board-kit.example.json) using [the profiling guide](../profiling-guide.md#board-sessions). Pin the candidate, NG1 control, historical capture and local USB identity. Add remaining workloads, parity, reference and soak checks before freezing. Build the images from clean pins. Keep credentials, identity, captures and output directories private.
3. Use one combined ES3C28P session. Do not flash a partial candidate. Confirm the Display restore. Compare ordinary speed builds and analyze profiling images separately. Historical NG1 replay verifies the tools only. No wave 2 timings have been collected.

## Original handoff at 08:50 CST

**Archived starting point.** The current handoff above supersedes these original status and restart instructions.

Final state at 08:50 CST. The user stopped the work here and continues with Codex. Nothing runs in the background, no
board lock is held, and all results named below are on disk.

**Start here:** connect the ES3C28P to COM46, then begin with step 3 of "How to complete wave 1". Steps 1 and 2 are
finished.

### What is done

| Work | State | Where |
|---|---|---|
| S2d linked-image removals | Merged on `dev`, checked on the ES3C28P | `a9794e9fe`, [changes.md](changes.md) |
| NG1 integer loop nests | Implemented, reviewed, findings fixed. Measured on the COM8 reference board: main suite 0.447, extended 0.954, async 0.996 of the control | `d49f7e9d5` |
| NG2 pooled allocator and geometric table growth | Implemented with the user's requirements H1 to H5. The independent recheck found a critical lost retry (two tasks failing at once could report out of memory while memory was free) and a missed slab reclaim. Both are fixed and have regression tests | `f88f37b43`, `c09f45668` |
| Merge of NG1 and NG2 | Done on branch `wave1-integration`, with the AGENTS.md amendments. **Not on `dev`** | `74596ac80` |
| Decisions | D1 to D6 and D8 taken with conditions; D7 approved with safety checks on 2026-12-16 | [table](roadmap.md#decisions-for-the-ng-stages) |
| N1 (remove `number`) | Specified and reviewed on paper. No code | [design/numeric](design/numeric/README.md) |
| Wave 2 | Planned in detail. No code | [waves.md](design/numeric/waves.md), [wave2-plan.md](design/wave2-plan.md) |

Until step 5 is done, the detailed NG1 and NG2 entries of `changes.md` and `native-gap-analysis.md` exist only on
`wave1-integration`.

### What is not finished

1. **The end of wave 1:** the whole ES3C28P session, its judgement, then the merge into `dev`. The session was stopped
   while it was still reading the board's flash for the backup, so no image was flashed and there are no results.
2. **Wave 1 checks that nothing automates:** page switching in Widgets and Smart Hub, and Music muted and offline
   with its minimum free internal heap. The allocator's share of `map-set-256` (gate: at most 12%) needs a profile run.
3. **NG1's missed gates.** On COM8, `closure-call` (by 0.4 cycles), `class-field-read`, `class-field-write`,
   `buffer-index-read`, `map-get` and `class-local-read` missed. The causes are in "NG1 measured results" of the
   branch's `native-gap-analysis.md`. Later stages own them.
4. **Waves 2 to 6:** NG3 to NG10 and N1. None has code.
5. **The single full test run** (`npm test`, `cargo test --workspace`) and the full board matrix, both in wave 6.
6. **The COM8 reference board** still carries a test image; see step 6 below.

**Performance gaps the user wants tracked until resolved.** They are gated in wave 3:

| Case | NG1 against C (COM8) | Owner |
|---|---:|---|
| byte scan | 326x | N1 and direct buffer loads (wave 3) |
| stepped `Int16Array` sum | 121x | N1 and direct buffer loads (wave 3) |
| PCM level | 35.1x | N1 typed loops (wave 3) |

### How to complete wave 1

All paths are in the worktree `.claude/worktrees/ng2-allocator`, which has `wave1-integration` checked out (the folder
keeps its old name). The scripts and results under `out/wave1/` are local and never committed.

**Step 1. Focused suites: finished.** `out/wave1/summary.txt` ends with `done` and every other line says `exit=0`. The log of each suite is in `out/wave1/t/`. All 26 passed.
`register-allocation` first skipped its native code comparison because `target/debug/uvm-aot.exe` was missing; after
`cargo build -p uvm-aot` it ran and passed, so no suite has a skipped test. NG1's random tests were extended too: 8,000 more generated
programs (153,336 checks), `typed-fuzz` seeds 2017 to 2047 and generated fixtures 9 to 15, with no failure.
Rerun one suite like this, never two AOT suites at a time:

```powershell
$env:UVM_REQUIRE_LLVM = '1'; node --test --test-concurrency=1 tests/firmware-pruning.test.mjs
```

**Step 2. Images: finished.** `out/wave1/build-status.txt` lists 21 images, all with `build=0 verify=0`. Rebuild them only
if the branch changes:

```powershell
powershell -NoProfile -File out\wave1\build.ps1
```

**Step 3. Board session: not done, start here.** Run this from `out/wave1/ab` in a terminal that stays open. It uses the
ES3C28P on COM46 for about 2.5 hours (est.). `session-summary.json` beside it records each step, and `finished`
appears at the end. If it is interrupted, run the same command again; finished steps are kept and the rest run:

```powershell
& (Get-Content ..\python.txt) session.py
```

- **First real run.** The script has only run as far as the flash backup; its later steps, its resume and its restore are
  untested. Watch the backup and the first two images (about 10 minutes, est.) before leaving it alone.
- **The board's own flash.** The session first saves 8 MiB to `board-backup.bin`, and at the end restores it, verifies it
  and deletes the file. While that file exists, the board has **not** been restored. A rerun keeps it. To restore only,
  add `--restore-only`. The file may hold Wi-Fi credentials: never print, copy or commit it.
- **Lock.** `out/com46.lock` in the main checkout is held during the session. If the process named in it is gone, delete
  the file, otherwise the session waits forever.

**Step 4. Judge the results** by the [gate rules](roadmap.md#gate-rules). The control is the same package built with
`--integer-loops off --allocator control`. From `out/wave1/ab`:

```powershell
& (Get-Content ..\python.txt) compare.py main-cand main-ctrl
```

| Question | Compare or read | Pass |
|---|---|---|
| Wave 1 as a whole | `main-cand main-ctrl`, `extended-cand extended-ctrl`, `async-cand async-ctrl` | No suite geomean above 1 beyond noise; each `CHECK` case explained |
| NG2 alone | `main-ng2 main-ctrl`, `extended-ng2 extended-ctrl` | The [NG2 table](native-gap-analysis.md#ng2-allocator-and-table-growth-runtime-and-platform-parallel-with-ng1): `map-set-256`, `set-add-256`, `map-set-8`, `class-escaping-store` and both `json-parse` cases |
| Known risk | `map-set-8` and `set-add-8` | NG2's first revision was 55% and 31% slower here on COM8. Any remaining regression beyond noise and 0.1 µs is fixed before the merge |
| Known risk | `json-parse-1024B` | `compare.py` flags it in NG1's COM8 data: 48.97 to 49.75 µs (+1.6%), outside the control's spread. NG1's record does not mention it. Explain it or show that it is gone |
| Allocator latency, placement, budget | `checks/idle-cand/console.bin` | `bad=0`, `ok=1`, ends with `allocator.bench done` |
| Release on another core | `checks/threads-cand/console.bin` | `ALLOC threads done` with `failures=0` |
| Fragmentation | `checks/churn-*/console.bin` | Same checksum in both images; free and largest internal blocks no worse than the control |
| 2 MiB PSRAM | `checks/churn2m-cand`, `checks/limitmap2m-*` | Churn completes. The two limit images **must** end in a storage failure; a logical failure is identical in both, and a physical one comes no earlier in the candidate |
| Stability over 70 minutes | `checks/soak-cand/console.bin` | No downward trend in the `profile` samples, no fault; cycles `n` and `n + 16` print the same checksum |
| Boot and RAM with a display | `checks/widgets-*`, `checks/smarthub-*` | No fault; the candidate's internal minimum is at most the 16 KiB pool budget below the control |

In `session-summary.json`, `faults` must be empty for every check except the two limit images.

**Step 5. Merge.** When the gates pass, do the two manual checks from item 2 above (they need the board and a
`--test-mode` build), record the numbers and any miss in [changes.md](changes.md), update the NG1 and NG2 rows in
[roadmap.md](roadmap.md), then merge in the main checkout:

```powershell
git merge --no-ff wave1-integration
```

Expect a conflict only in the planning documents. If a gate fails because of one stage, hold that stage back: NG1 and NG2
are separate merge commits (`dbb31ef65` and `74596ac80`). After the merge remove the scratch worktree
`.claude/worktrees/ng1-rr-counters`.

**Step 6. COM8 reference board** (at the office, no display). Restore `out/com8-backup/flash-8MiB.bin` of the main
checkout (SHA-256 `d032be9d279804133d716da9981e66d1246326e4266084a9a7ec9ba21e51a0f0`), verify it, then delete the
backup. It may hold credentials too. Hold `out/com8.lock` meanwhile.

### How to continue after wave 1

1. **Wave 2.** Start a branch from the merged `dev`. Follow the merge order and lanes in
   [waves.md section 8](design/numeric/waves.md#8-lanes-merge-order-and-file-ownership); it replaces the order in
   [wave2-plan.md](design/wave2-plan.md), whose stage details still apply. Start with the prepared
   N1 steps 0 to 3 ([migration.md](design/numeric/migration.md#3-steps-in-landing-order)). Those N1 steps touch no
   NG1 or NG2 source file, so they may start before wave 1 is merged.
2. **D8 rules are binding** and come from the user: [native-numeric-types.md](design/native-numeric-types.md). Lossy
   implicit conversions warn and never reject, explicit casts stay, integers wrap, and there are no mandatory overflow
   panics. AGENTS.md still describes `number`; it changes with N1.
3. **Waves 3 to 6** follow the [roadmap](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10). D7 was approved with the gates in the current implementation batch.
4. **Per wave:** independent review of each stage, focused suites, one ES3C28P session, one merge commit per stage. A
   stage that fails its gate is held back. The accepted build becomes the next control.

### Rules that are easy to miss

- The user approved local checkpoint commits for this work, always without an AI attribution line. Never push without the user's explicit approval.
- Never read or print the `config.ts` of `wifi-server`, `music` or `voice-assistant`. Never run the Voice Assistant
  simulator (it makes billed calls), and never flash Voice Assistant or Echo Bot.
- Leave the user's uncommitted edit of `examples/packed-memory/main.ts` alone.
- The branches `claude/modest-dhawan-85cc00` and `claude/nice-lamarr-536cca` carry attribution lines in their
  commits. Rewrite those messages before merging either.
- The [other rules](README.md#rules-for-whoever-continues) and [AGENTS.md](../../AGENTS.md) apply as well.

The sections below are older background. Follow the current handoff above for the latest status.

### NG1 integer loop nests

NG1 is implemented and merged on `wave1-integration`; see the handoff above. The
[implementation brief](native-gap-analysis.md#6-stage-ng1-implementation-brief) gives
the design, files, tests and board checks, and the analysis's
[external review](native-gap-analysis.md#external-review-2026-12-14) section records
how the review changed it. The review's requirements below take precedence where any
text still differs.

**Requirements (external review, 2026-12-14):**
- Prefer completely compile-time-proven integer execution. When the proof is complete,
  emit only the integer loop. Generate a guarded version next to the binary64 loop
  only when static proof is insufficient, and do not duplicate a loop unnecessarily.
- The trip count in [section 6.3 of the brief](native-gap-analysis.md#63-the-preheader-guard)
  was corrected on 2026-12-14, and the implementation must use the corrected form. The
  formula first given there gave zero iterations for `for (let i = 0; i <= 0; i++)`,
  which executes once. An inclusive test also counts the bound itself, as the distance
  `bound + inclusive − offset − begin` in `aot/src/integer.rs` already does.
- Prove inclusive boundaries, descending loops, conditional increments, that a
  `!==` exit is reached, overflow of nested trip-count products and of every
  multiplication, the final induction update after the last iteration, and every
  arithmetic intermediate.
- Reuse the existing analysis in `aot/src/integer.rs`, particularly lines 325–358 at
  `4908aadab` (trip count, affine header ranges and the ±(2^53 − 1) check on every
  affine intermediate).
- Decision D1 holds on the reviewer's condition: both versions remain genuinely
  native and preserve observable behaviour, including values and live-outs, −0 and
  NaN, exceptions and trap PCs, instruction charges where a host can read them,
  checkpoint cadence, cancellation and watchdog observation. Both live in the
  registration's native code: inline in its body, or in an internal `fastcc` function
  called only from that body.

**Done when:**
- the focused checks below and the brief's new integer-loop tests
  ([section 6.7](native-gap-analysis.md#67-tests)) pass, including
  `metrics.instructions` and trap PCs equal to the interpreter's wherever a host can
  read them;
- the board A/B against a control of the same commit (`--no-integer-loops`) meets the
  [gate rules](roadmap.md#gate-rules) on the main, extended and async suites, reported
  against C, C++ with integer counters and C++ with `double` counters, with first use
  reported apart and changing inputs and realistic workloads measured alongside the
  synthetic cases: the byte scan, the stepped `readInt16LE` sum and the PCM level loop
  (all three modeled on Voice Assistant loops), and Music (muted, offline) and Widgets
  page switching;
- each gated case meets its threshold in cycles per operation from the
  [NG1 table](native-gap-analysis.md#ng1-integer-loop-nests-aot-only), or the miss is
  reported with its cause;
- the application flash change is recorded per image; growth above 2% is reported
  with the speed gain that justifies it;
- worker stacks and the 42-example loop-coverage report (proven, guarded and rejected
  nests, duplicated bytes, first rejection reasons) are recorded;
- the new "Integer loop versions" section of [AOT ABI v9](../spec/aot-abi-v9.md) and the
  AGENTS.md update (the S1c sentence on one function body per registration, the fixed
  AOT paragraph's permitted internal functions, and the full-test sentence) are in the
  same change ([section 6.6](native-gap-analysis.md#66-files));
- [changes.md](changes.md) and the roadmap stage table are updated.

Add evidence to [changes.md](changes.md) as each item lands. Older design sections
describe proposals, including filenames and feature flags that may never have shipped.

### Focused checks

Use Node 22+, Cargo, the host Rust MSVC toolchain on Windows and LLVM 20.
The AOT tool also searches `.cache\llvm\20.1.8\bin`. A fresh checkout needs
the dependencies in [the project setup](../../README.md). In PowerShell run
these commands one at a time and resolve any failure before proceeding.

For NG1, in its worktree (add the brief's new integer-loop test file once it exists):

```powershell
$env:UVM_REQUIRE_LLVM = '1'
Remove-Item Env:UVM_TEST_AOT_NO_BUILD -ErrorAction SilentlyContinue
node tools/aot-probe.mjs
cargo test -p uvm-aot
node --test --test-concurrency=1 tests/native-aot-numeric.test.mjs tests/native-numerics.test.mjs tests/loops.test.mjs tests/differential.test.mjs
node --test --test-concurrency=1 tests/typed-panic-aot.test.mjs tests/typed-polls.test.mjs tests/register-allocation.test.mjs
node --test --test-concurrency=1 tests/native-buffers.test.mjs tests/view-map-aot.test.mjs tests/view-mix-aot.test.mjs tests/view-overlap-aot.test.mjs tests/view-reduce-aot.test.mjs
```

For the [NG6 parity gate](#ng6-parity-gate-the-escaping-mixed-record-fixture):

```powershell
$env:UVM_REQUIRE_LLVM = '1'
Remove-Item Env:UVM_TEST_AOT_NO_BUILD -ErrorAction SilentlyContinue
node tools/aot-probe.mjs
cargo build -p uvm-runtime -p uvm-aot
node --test --test-concurrency=1 tests/class-dispatch-budget.test.mjs tests/class-native-plans.test.mjs tests/argument-layouts.test.mjs tests/module-owners.test.mjs tests/retained-inheritance-aot.test.mjs tests/reference-calls.test.mjs
```

Keep LLVM required so a missing toolchain cannot silently skip comparisons.
The module checks need the debug runtime. Allow typed tests to build their
release artifacts too. Run one AOT-heavy suite at a time. Give incompatible
LTO profiles separate Cargo target directories, or finish and rebuild with one
profile before switching. Rebuild packages, sidecars and fixed images together
for [UVM38](../spec/package-v38.md), [AOT ABI v9](../spec/aot-abi-v9.md) and
fixed-image version 4.

### Verification boundary

- NG1 on branch `ng1-integer-loops` is in progress and no run recorded below
  covers it. Record its focused tests, linked-image audit and board A/B in
  [changes.md](changes.md) when it lands.
- The S2d linked-image removals in the main checkout are not committed. Their
  [final verification](changes.md#s2d-linked-image-removals) on 2026-12-14 covered
  the uncommitted tree at `4908aadab`:
  - focused Rust and Node suites;
  - all 11 audit images rebuilt and passed by `verify-firmware`;
  - a board A/B against the same-day control in `out/native-gap/board/`;
  - the M2.2/M2.3 merge-gate checks on the ES3C28P.

  That run did not include the full `npm test`, `cargo test --workspace` or a
  profiling image. Rerun the focused suites if anything changes before the commit.
- The [last workspace run](changes.md#verification-across-s2a-to-s5) passed
  TypeScript and 1,192 Rust tests with three opt-in tests ignored. Node passed
  2,039 of 2,043. The stale resume-mask expectation was corrected and the
  three archive-link failures passed with isolated artifacts. All four passed
  on rerun. **A clean full run at the handoff commit is still outstanding.**
- Subsequent checks covered [shared override reachability](changes.md#overrides-at-a-shared-call-site),
  [16 worker-stack tests](changes.md#s3a-worker-stack-accounting) and
  [indexed records, captures and startup tables](changes.md#indexed-records-callbacks-and-startup-tables).
  The last focused groups passed 117 Rust, 52 feature/pruning and 68 type-flow,
  inheritance and JSON checks. The 42-example Xtensa matrix emitted objects
  for 1,415 registered bodies. Only a subset was linked and run on hardware.
- The last board check was the [S2d verification](changes.md#s2d-linked-image-removals)
  on 2026-12-14. It used the ES3C28P on COM46 and restored Display from a verified
  flash backup. Confirm the board and port
  before flashing again. Physical taps and live service behavior remain unverified
  in this run. Use public configuration templates for offline builds. Never run
  the billed Voice Assistant simulator smoke or replace the saved reference build.
  Voice Assistant and Echo Bot board runs require the user present.

### Next steps after NG1

Decisions D1 to D6 are taken and D7 is deferred to wave 6 ([table](roadmap.md#decisions-for-the-ng-stages)). The stages run in [batched waves](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10): wave 1 is NG1 and NG2 with one combined ES3C28P session; wave 2 is NG3, NG4 and NG5 with the NG1 follow-ups.
Each stage's contents, gates and expected effects (est.) are in
[the analysis](native-gap-analysis.md#5-the-final-plan); the review's requirements
are in [the roadmap](roadmap.md#requirements-from-the-external-review).

1. **Done on 2026-12-14 (`a9794e9fe`); kept for its check list.** Finish and merge the S2d removals (continuous S2d work). The linked-image
   removals from the local size audit `out/size-audit/removal-plan.md` are in
   progress in the main checkout and uncommitted: M2.1–M2.8, M3.1–M3.4, M4.1, the
   M5.2 driver declarations, M5.3, M5.4, M1.5 with M5.5, and M6.1.
   - **Merge gate.** M2.2 (control flags read inline) and M2.3
     (`fixed-no-instruction-count`) change checkpoint code, so before they land run
     the board checks of the inline control-flag loads (dual-core cancellation,
     watchdog expiry alone and racing a cancellation, worker failure, the control
     word under PSRAM traffic) and instruction-count parity with accounting enabled
     on test-mode, profiling and desktop AOT builds. If these cannot run first, hold
     M2.2 and `fixed-no-instruction-count` back until they do. Judge the board A/B by
     the [gate rules](roadmap.md#gate-rules), with owner-turn time for M2.1 and M2.2
     ([analysis](native-gap-analysis.md#s2d-alongside-the-ng-stages)).
     Status on 2026-12-14: these checks and the board A/B passed
     ([S2d verification](changes.md#s2d-linked-image-removals)), so the removals are
     ready to commit. Two parts are not covered. Profiling firmware has no console
     command that reports the count. The race between expiry and cancellation is
     tested only on the desktop, because the firmware watchdog is the hardware task
     watchdog. Owner-turn time was not measured separately.
   - The two review points are addressed in the uncommitted change: the IPv6 (M3.1)
     and LVGL format and grid (M3.2, M3.3) exclusions follow the `platformNeeds`
     declarations of linked native libraries, and the control-dependent tests in
     `platforms/lvgl/src/lib.rs` are registered only with the `native-controls`
     feature. Check both when the change lands: a paired build with a library that
     declares each need, and `uvm-lvgl` built and tested with the feature off as well
     as on.
   - Still pending in S2d: M4.2 (with an owner-turn board measurement), M4.3,
     M5.1 station-only Wi-Fi (using M1.5's station-only operation), M6.2/M6.3 after
     the user's release-profile decision, and the M3.5 candidate (`LV_COLOR_DEPTH 16`,
     only after a firmware-to-simulator pixel comparison). M1.1 to M1.4 move to NG3
     and NG6 ([traceability](roadmap.md#where-the-s2a-to-s5-work-now-lives)).
   - Check the result with the [linked-image audit](../firmware-size-audit.md#checking-reachability-in-the-linked-image)
     and record it in [changes.md](changes.md).
   - NG1's builder report, `verify-firmware` checks and ABI section touch files the
     S2d work also changes (`tools/firmware.mjs`, `tools/verify-firmware.mjs`,
     `docs/spec/aot-abi-v9.md`). Reconcile them when NG1 merges.
2. **NG2: allocator and table growth.** It runs in parallel with NG1. Decision D2
   was taken on 2026-12-14 with conditions
   ([NG2](native-gap-analysis.md#ng2-allocator-and-table-growth-runtime-and-platform-parallel-with-ng1)):
   a 16 KiB internal budget shared by every class and thread, lazy slabs reclaimed
   under pressure, the existing placement policy, 2x growth to 32 KiB then 1.5x with
   exact fallback, unchanged quotas and failures, a build-time budget, and 2 MiB PSRAM
   tests. Validate:
   - ordinary four-byte-aligned requests kept apart from requests that need
     eight-byte alignment;
   - geometric Map and Set growth with unchanged logical quotas,
     allocation-failure semantics and physical RAM limits;
   - allocation and release across threads, including frozen blocks released by
     another thread and worker allocations;
   - PSRAM placement under the network and threading overlays;
   - fragmentation and long-running memory stability;
   - muted Music's minimum free internal heap.

   The stage also takes the dynamic profile of muted Music and Smart Hub page
   switching, which replaces the static application weights.
3. **NG3: kernel-path trims**, after the parallel `fixed-no-*` work (size-audit
   M2.1–M2.3 and M2.5) is committed; decision D3 covers `strictfp`. Repeat the S2d
   merge-gate checks after NG3's own checkpoint and charge changes: the Xtensa inline
   atomic loads in `runtime/src/system.rs` under dual-core cancellation, watchdog
   expiry, worker failure and PSRAM workloads, and instruction-count parity with
   accounting enabled (the in-progress S2d work adds the option to omit it in
   production firmware). Update the quota-parity expectations together with the poll
   move. NG3 also takes size-audit M1.1 for scalars, M1.3 and M1.4; M1.4 changes the
   AGENTS.md rule that the PC is stored before every effectful helper.
4. **NG4: async ready paths** (decision D4). Preserve observable microtask
   ordering. An empty microtask queue alone does not prove that removing an
   asynchronous boundary is safe. Compare microtask-order traces with Node, and run
   the IDLE-watchdog soak and a reset in mid-stream.
5. **Before NG5: the fixture's step 1.** Land the escaping mixed-record test and its
   current-IR baseline ([below](#ng6-parity-gate-the-escaping-mixed-record-fixture))
   with no lowering change, so that it gates every stage from NG5.
6. **NG5 to NG10** in order, with decisions D5 (NG5), D6 (NG6) and D7 (NG10). Each
   stage carries its rows of the roadmap's
   [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) and changes
   AGENTS.md and the specifications with its code (NG5: AOT ABI v10; N1: UVM39, NG6: UVM40;
   NG10: the whole-package collector rules). NG6 passes the parity gate below with
   native records. NG10 ends with the single full `npm.cmd test` and
   `cargo test --workspace` run and the full board matrix.

### NG6 parity gate: the escaping mixed-record fixture

This was the first task until 2026-12-14. It is now the parity gate of NG6, not
dropped. [Steps 1 to 4](roadmap.md#first-change-together-for-s2a-and-s3a) and the
[checklist](roadmap.md#completion-checklist-for-s2a-to-s5) still define it; use the
[status table](roadmap.md#remaining-work-from-s2a-to-s5) to avoid repeating finished
work.

The current compiler can already select a borrowed return for a final scalar read.
The remaining problem is keeping an escaping mixed record native and alive across
a call, including when the callee throws. Start with synchronous calls.

- **Fixture:** a mixed numeric and string record that escapes a private helper. Keep
  an alias to the original, select one of two instances through a base-typed
  parameter, reassign the input, then read the returned field. Exercise an
  inherited method, a real override, `super`, a throwing exit through `finally` and
  a caller that catches and reuses the alias.
- **Negative cases:** an intervening mutation and a reentrant callback.
- **Preserve** inherited dispatch, exceptional cleanup and the ownership proofs.
- **Order:** the fixture and its current IR (step 1, no lowering change) must be
  recorded against the current lowering before NG5 starts, and every stage from NG5
  keeps passing its assertions. NG6 must then pass it with native records (steps 2
  to 4), checked with `compareTyped` across the checked interpreter, fixed AOT and
  budgeted AOT.

The second command block under [focused checks](#focused-checks) covers its
existing tests.

## Current work on dev

This section describes the S2a to S5 state that the NG stages start from. The
roadmap's [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives)
names the stage that now carries each open item below.

The latest [verification across S2a to S5](changes.md#verification-across-s2a-to-s5)
covers the changes after `51223acf0`, including a combined ES3C28P run.
The [worker check](es3c28p-typed-checks.md#worker-stacks-and-open-keys)
covers the subsequent stack correction, single scalar captures, typed
dictionaries and the expanded fixed prefix.

The [stage table](roadmap.md#remaining-work-from-s2a-to-s5) separates
the verified optimizations from the original representation proposals.
The [extended board checks](es3c28p-typed-checks.md#extended-workloads-and-owner-jobs)
cover real worker tasks and separate builds for timer and reaction jobs.
The [paired board checks](es3c28p-typed-checks.md#local-fields-typed-json-and-async-iteration-on-es3c28p)
cover inherited accessors and class identity, calls through aliases,
temporary records, mixed numeric views, nested JSON reads, synchronous
and async generator loops and typed maps. See the
[muted Music check](es3c28p-typed-checks.md#music-memory-after-callback-reuse)
for heap and stack observations. No live credentials were needed.

The class planner uses receiver IDs or caller selectors. An inherited
wrapper shares a budget for eight target calls across two sites. Keep
observable initialization, decorators, escapes and unresolved lookup on
checked paths. Preserve the order of iterator close, peer microtasks and
catch handlers when an async loop consumes synchronous input.

The previous [integration checkpoint](changes.md#native-integration-and-linked-image)
on `dev` was `51223acf0`. The [follow-up](changes.md#combined-native-path-verification)
covers the eight rows of the [stage table](roadmap.md#remaining-work-from-s2a-to-s5).
The [paired board run](es3c28p-typed-checks.md#paired-native-paths-on-es3c28p)
includes the fixed-width index correction in `ff3b462c6`. Display was
restored after verification.
Read the [change log](changes.md#native-records-across-private-calls)
and [next measurements](roadmap.md#candidates-to-measure-next) before extending
the proofs. The [JSON](es3c28p-typed-checks.md#selective-json-on-es3c28p),
[Music](es3c28p-typed-checks.md#private-factory-views-during-music-playback)
and [linked inheritance](../firmware-size-audit.md#checking-reachability-in-the-linked-image)
checks record separate controls. See the [packed loop measurements](es3c28p-typed-checks.md#packed-loops-with-yields-outside-the-timer)
for the earlier single-input measurements with scheduler waits excluded.

Earlier sections below are historical. Do not replay old patches or
merge former worktrees again.

Rebuild the compiler, runtime, sidecars and firmware together. Regenerate
older firmware output directories before using the new uploader. The
fixed-image format now uses version 4 for linked metadata. Compare
[each benchmark](../../examples/benchmark/README.md) with its own
control. For symbol removal use the [linked class and inheritance audit](../firmware-size-audit.md#checking-reachability-in-the-linked-image).
The tracked tests and reports contain the reproduction steps. Keep raw
captures, machine-specific workflow output and private configuration local.

- S2a groups up to 256 rows of proven receivers within a code budget.
  Check fixed storage, immutable aliases, mutable factory returns and
  callbacks with the [record argument](../../tests/argument-layouts.test.mjs)
  and [module owner](../../tests/module-owners.test.mjs) tests.
  Multiple private factory exits can share one inherited implementation.
  If multiple targets remain, verify the actual class interval and the
  selected override through both a factory and a base-typed parameter.
  Check switch fallthrough, reachable overrides and guarded exits with
  [class dispatch](../../tests/class-native-plans.test.mjs).
  S2b selects [nested paths](../../tests/json-projection.test.mjs) of up to
  256 keys per projected object, including paths across literal tuple
  or array indices. The compact mask handles 64 fields. Rebuild the
  compiler and decoder together for schema versions 4 and 5.
- S2c and S2d cover [overlapping packed transforms](../../tests/view-overlap-aot.test.mjs),
  [two-input maps and loops](../../tests/view-mix-aot.test.mjs),
  stable manual cursor windows, private key arguments, three-level overrides
  and direct-only registrations. Run the [linked code check](../firmware-size-audit.md#checking-reachability-in-the-linked-image)
  against the final image. Preserve insertion order, aliases and
  indirect entries, including timers and board events.
- S3a can split a read-only parameter into native fields. Check the
  [borrowed return](../spec/aot-abi-v9.md#projecting-a-borrowed-return)
  and [return tests](../../tests/reference-calls.test.mjs) for conditional
  joins followed by a field read, length or comparison. Check dynamic
  strings separately from literal lengths. Preserve charge
  and release order on failure. S3b includes nested callbacks, a captured
  read-only channel and small named packed mappers used twice. Synchronous
  entries may reuse a cleared frame. Check failure, suspension and disposal.
- S4 covers private iterator factories, scalar writebacks, immediate await
  results and [numeric generator resumes](../../tests/iterator-inline-async.test.mjs).
  A second await site can keep numeric state across ready turns. Test
  actual suspension too. Measure first response and sustained throughput
  separately from post-load delays.
- S5 removes dead literals and native import entries even in packages with
  no dead functions. It also covers reordered switch choices, immutable
  tables, grouped allocation, bounded reuse and optional host panic symbols. [Muted Music](es3c28p-typed-checks.md#music-playback-memory)
  documents an earlier playback check. Keep linker RAM separate from peak
  heap and stack measurements.
- Check the [whole-program collector proofs](../memory-stability.md#proving-that-a-collector-can-be-omitted)
  independently. Mixed heaps skip isolated leaves during graph allocation
  but still visit weak quota entries. Use public
  configuration templates for unattended compilation. Live Voice Assistant
  and Echo Bot tests need the user present. Never put credentials in logs.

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
within the timing limit then in force. The [gate rules](roadmap.md#gate-rules)
of 2026-12-14 replace the 3% threshold.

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

### Compiler integration checkpoint (2026-12-11)

The user approved completing the handoff and the typed-native plan. Final MCU language operations must not call shared interpreter execution helpers. Longer compile time is acceptable; inlining must remain selective. Nothing is committed. The user has now connected a basic ESP32-S3-N16R8 on COM3 (USB OTG), with no display, speaker or microphone. Only display-free basic checks are authorized on that board; GUI/audio board gates remain deferred.

- Main includes reviewed Phase 2, Phase 3a and Stage P. Phase 2 isolated iterator/generator AOT passed15/15; Phase3a isolated core20/20 plus collection/class fixtures passed; integrated Rust804 passed,3 ignored. Main combined typeflow/application checks passed35/35.
- Benchmark, Widgets and buffer ES3C28P binaries compile and pass firmware verification. Buffer interpreter output matches Node28/28. Its emitted indexed accesses still use a helper: direct loads are a pending S1b/S1c acceptance gate, not an achieved result. The original reports are in local build output.
- Stage P core AOT20/20 and focused class/collection/iterator checks63/63 passed. The inherited broad batch was intentionally stopped after40 passing checks; its unrun remainder belongs to final merged validation. New bounded actual-string-key proofs pass their regressions; seven frozen-source no-prune packages match saved baselines byte-for-byte, with no additional savings from the new proof.
- S1a is active work in SilicTS-s1. The compiler and editor now use sdk/lib/silicts.d.ts with noLib; declaration/identity tests15/15 pass, project typecheck passes, and all42 examples compile. SDK declarations and sources are migrating. The soundness validator now runs by default before generation; focused tests and independent adversarial reviews are ongoing. Do not claim guards can be removed before S1b verification.
- Continue S1a correctness fixes, SDK/example migration and compiler integration, then targeted AOT/firmware validation and the final combined suite. Preserve source/config privacy rules and no-commit instruction. COM46 remains unavailable. Root owns COM3 access for display-free buffer/loop checks; use out/com3-native/board.json, not an ES3C28P profile.

### Initial worktree snapshot

This historical snapshot predates integration. See the [current checkpoint](#current-work-on-dev) for active work and the [roadmap](roadmap.md) for remaining milestones.

**What was saved at the stop (19:28 UTC):**
- **[status/live-status.md](status/live-status.md):** each tree's change size and every stage's report or last steps. The helper is stopped; rerun `node out/overnight/snapshot-state.mjs` only if you want the tree sizes and patches refreshed.
- **`out/overnight/live/{main,main-phase2-only,p3,s1}.patch`:** full patches of each tree. They include `docs/plans/`; strip it before applying one elsewhere.
- **`out/overnight/phase-1.patch` and `out/overnight/phase-2.patch`:** phase 2 alone, against HEAD + phase 1 + benchmark, without `docs/plans/`.
- **`out/overnight/logs/p3a-compiler/` and `out/overnight/logs/s1-typeflow/`:** the last test logs of the two stages that were cut off, copied out of the temporary folder.

**State at the snapshot**
- Nothing is committed. The last commit, `448b9fda5`, is a working fallback.
- At 12:40 all three trees compiled and ran the examples, and `cargo check` passed in the main checkout and the phase 3a tree.

**Historical workflow references**
- Every stage's full task is the text of its `agent(...)` call in the workflow script under [status/workflows/](status/workflows/).
- The shared rules are in the `COMMON` constant at the top of each script. The `${...}` placeholders are earlier stages' reports, which are in [status/reports/](status/reports/).
- The [design index](design/README.md#scratch-path-map) maps temporary paths to preserved copies.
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
