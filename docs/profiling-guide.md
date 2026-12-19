# Optional runtime profiling

Function profiling is compiled only when the Rust runtime's `profiling` Cargo feature is enabled. Default firmware has no profiler state, timestamp reads, or profiler call hooks. Profiling adds timing and bookkeeping overhead, so measure final performance again with it disabled.

The runtime exposes `profile_snapshot()` and `reset_profile()` to its host. A snapshot reports whether profiling is enabled, each observed function's ID/name, logical call count, execution-segment count, inclusive active elapsed nanoseconds, and maximum observed call depth. Without the feature it returns an empty, disabled snapshot.

An async function is one logical call with potentially many execution segments. A segment stops when the function suspends; time waiting for a Promise or idle host polling is excluded. Synchronous native I/O, yielding inside a running function, OS preemption, and nested call time are included. These are elapsed timings while invocation segments are active, not CPU-cycle measurements. Inclusive timings overlap between callers and callees and must not be summed as total program duration.

Eligible direct scalar helpers can be inlined by LLVM. Their time and instruction work are attributed to the caller, with no independent call count or profiling hook. Dynamically invoked scalar adapters, including eligible `Array.map` callbacks, have their own counts and elapsed time. Maximum depth reflects observed managed/dynamic calls, excluding private inlined leaves. The snapshot explicitly marks `inlined_calls_attributed_to_caller = true`.

Counters belong to one runtime owner. Explicit worker threads have separate runtimes; the main runtime's snapshot does not aggregate worker profiles. Async operations remain on their existing execution owner.

`reset_profile()` clears counters without changing application state, instruction budgets, pending work, or watchdog policy. Application reset starts a fresh profile. Disposal and a fatal application failure retain the final profile for inspection. Profiling never feeds the watchdog.

Storage is bounded by the package's 4,096-function limit and 32 active call frames. Names are taken from the verified package when the host requests a snapshot. Timings use the platform's monotonic `Instant`; nanosecond units do not imply nanosecond clock resolution.

For device performance comparisons, use the same application input and build settings, separate warm-up samples, and exclude serial logging from timed regions. [The native-call example](../examples/native-calls/README.md) compares direct helper calls, inline arithmetic, ordinary array mapping and an indexed loop. The interpreter remains useful for correctness comparisons; its timings do not predict native firmware performance.

## Buffer reads

With profiling enabled, `profile` reports four native buffer paths. The `index` and `data-view` rows use a scalar index. The `register` row covers a fixed operation with inputs in managed slots. The `general` row covers the older scalar result helper. A native loop that reads through an already checked pointer skips these helpers entirely.

`calls` counts attempts. The first call and then every 64th call on each path is sampled. A trap adds no completed sample. Divide each cycle total by `samples` when nonzero. The guard covers the collection check, the read includes the receiver and bounds checks, and publication includes any required destination assignment. These intervals include timestamp costs and possible preemption. Host tests use nanoseconds. Resetting the profile clears the counters. Production builds omit the probes. Use the ordinary speed build for performance comparisons.

## Board sessions

Use a private copy of [the session template](../tools/board-kit.example.json) under `out/`. The template covers the main, extended and async suites and an isolated placement comparison. Its full candidate commit, historical control capture and local USB identity must be supplied before a run. The optional `controls` list runs the standalone `vary`, `strings` and `dispatch` benchmarks only on the candidate. The NG1 pin predates these sources. Keep them outside the paired speed result. The kit checks all samples and checksums, then reports medians for rounds 2–26. Compare the matching native references separately.

For NG3 on ES3C28P, add `"counts"` and `"ng3"` to `controls`. Keep these
images out of the timing pairs.

- `counts` builds a single round of each pinned benchmark in test mode
  with profiling. The main suite uses a fixed first trip count. All three
  omit elapsed values in the reports and stop before scheduling a second
  round. The headless test command `test-control counts` snapshots startup
  and up to four immediately ready event turns. The kit checks each value
  against the interpreter counts in `tools/board-kit-counts.mjs`.
- `ng3` runs 128 seeded trials per memory placement with and without PSRAM
  traffic. It compares the observed and final control words with the fault.
  An expiry bit at the failing read wins over cancellation. The PSRAM case
  also tests a fatal worker on the other core. Latency measures elapsed
  time from the writer timestamp. Use the compiler cadence tests to check
  the instruction bound. These trials inject the application watchdog flag.
  They do not trigger the hardware task watchdog.

For a profiled Widgets workload, set `"tabs": true` with no custom
script. Allow at least four profile intervals. The kit selects Analytics,
Shop and Profile through the test command and checks the selected tab in
each snapshot. This exercises the application handlers and rendering.
It cannot verify physical touch input.

The optional `diagnostics` list builds three separate candidate images with `--profile`. Each receives a single profile request after its 26th round. The collector waits through the final counter row. The report keeps diagnostic times out of the production comparison.

- `async-handoff` reports the share of active handoff cycles spent selecting the next job. Only consecutive callee and waiter resumes qualify. An absent ratio means there were no measurable pairs. Review the 10% threshold on this entry alone.
- `async-controls` compares completed repeat paths. Other counters include attempted awaits and retries. Their sum is not the number of source awaits.
- `main` breaks down sampled buffer reads by path. The memory figures for all three diagnostics include instrumentation. Measure production headroom separately before any IRAM placement decision.

The control pin is the tested NG1 revision. The subsequent system-heap decision changed documentation only.

1. Keep clean Git worktrees available at every pinned revision, including optional stage commits. Assign a new `freeze` name for each experiment. Use a fresh `--session` name for each capture.
2. Store the USB VID, PID and serial as `vid`, `pid` and `serial` in the named entry of the ignored `boards.local.json` file. Keep that file, firmware and raw logs private. A run on the reference device requires its own configuration and controls.
3. Plan the session and build offline. A build never opens the port. Use `build --only main-candidate` to prepare one missing image. The kit verifies each image with the pinned toolchain, records the source map, package and individual flash segment hashes and refuses to overwrite an earlier freeze.
4. Run only after preparing all controls and checking the board identity. The run takes the main checkout's port lock, verifies control drift and repeatability, and alternates control, candidate, candidate, control. A bad capture gets one retry. If a frequent operation regresses, optional `stages` entries with `name` and `commit` enable comparisons with the preceding revision.
5. The kit restores a separately verified test-mode Display image and checks a live snapshot. It never restores a full raw flash dump. A different USB identity aborts the upload. Confirm the board manually after an interruption or lost connection.

```powershell
node tools/board-kit.mjs plan --config out/session.json
node tools/board-kit.mjs build --config out/session.json
# Only the next command accesses hardware.
node tools/board-kit.mjs run --config out/session.json --session overnight
node tools/board-kit.mjs analyze --offline --config out/session.json --session overnight
```

Review `report.json` and `report.md` in the session directory under `out/waves/<freeze>/`. The timing verdict covers configured cases only. For stage attribution use `attribute --config out/session.json --session overnight --case main:string-equals`. Replay an archived NG1 directory with `reanalyze --legacy <directory> --format ng1`. The native-gap replay takes the `board` directory and `--format native-gap`.

The isolated flash and IRAM builds must have matching package and object fingerprints. Placement evidence stays in the session directory for review. It cannot enable IRAM automatically. Review the matched workload timings and measured minimum free internal memory for every application before any change to production placement.

Add `"ng4"` to `controls` for an ES3C28P scheduler check. This builds a
separate unprofiled test-mode image. The kit resets a suspended timer
callback and checks that state changes from 1 to 0 on remount. The new
callback alternates batches of 16,384 checked ready awaits with real
timer suspensions. The device must report 601 seconds of work, the host
must observe at least ten minutes and the final snapshot must show 2.
A stall, unexpected restart or watchdog report fails the session without
retrying the soak. Allow eleven minutes in addition to paired trials.

For Smart Hub on the ES3C28P, set `"pages": true` on the profiled
workload and allow at least four profile responses. Each response
triggers one page change and a snapshot. The kit checks the page state
for Charging, Overview, Devices and Overview in order. This workload
uses the narrow layout's widget IDs. Review them if that layout changes.

Keep private network and audio applications outside the kit. It admits only explicitly listed benchmark and UI sources. The template omits the separate floor, control-word, soak, reset, parity and offline media trials. Include those in the wave review before declaring target acceptance.
