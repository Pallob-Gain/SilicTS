<!-- SilicTS planning document. Project license not selected. -->

# Wave 2 plan: tooling, NG3, NG4 and NG5

> **Written before decision D8 was settled.** Where this plan and [numeric/waves.md](numeric/waves.md) differ, waves.md
> wins: it drops most NG1 follow-ups, trims NG3 and adds the first N1 steps. The full brief with file-level detail is
> local (`out/wave2/brief.md`).

## Wave 2: implementation plan

Wave 2 covers four stages:

- the tooling stage;
- the NG1 follow-ups (ng1f);
- NG3, the kernel-path trims;
- NG4, the async ready paths;
- NG5, AOT ABI v10 with native strings, starting with its fixture step.

The user approved the batched plan and decisions D3 to D6, and deferred D7 to wave 5. The
user's priorities are correctness, then execution performance, then RAM, then flash.
Floating point stays correct without unrestricted fast-math. IRAM is used only with a
measured gain and spare internal RAM. NG2's memory-safety and synchronization findings are
resolved before integration.

Two independent critiques (soundness and integration) reviewed the five stage designs.
All 35 findings were verified against the designs and the code and accepted: 3 critical,
27 important and 5 nits. Three findings had their premise or scope narrowed:

- S12: the identity folds predate D3;
- I13: trials are cut instead of adding a second board night;
- I17: the schedule is limited by implementer capacity.

Estimates below are marked (est.).

### Base

The wave-2 integration branch starts from these, in order:

1. `dev` at `884012a90`.
2. NG1's merge.
3. NG2, committed once H1 to H5 are closed and its recheck has passed. The recheck also
   covers these two nits:
   - a double free must abort;
   - the allocator profile must not walk PSRAM with interrupts masked.
4. The F0 documentation commit: the three AGENTS.md amendments that NG1 owes, and the NG1
   tracking table.

COM8's reference image is restored at its next pre-check slot. All code citations are
re-pinned on this base before coding starts.

### Stage summaries

| Stage | Core content | Proof basis | Guards left (removed by) |
|---|---|---|---|
| Tooling | non-LTO test builds with heavy-step slots; content-keyed AOT link cache (off until audited); test map; target seeding; per-worktree firmware targets; board kit with Display restore; OS-held locks | read sets from rustc and linker; fail-closed parsing; kernel-held locks | none in product code |
| NG5-0 | escaping-record fixture, quota traps and the IR helper baseline; lands before any IR change | executor parity | – |
| NG3 | plain IEEE arithmetic with fences (D3); cold-path placement; position alias scope; poll freshness; selective flushing; i64 clock with a checked contract; typed string equality; pair room cache; per-selector entries with `int64_t` indices; one shared check countdown; strip-mining | ABI v9 contract; meet over all paths, including fallbacks | pair room check (NG7); generic object selectors (NG5); position stores before reading helpers (NG5, NG6); async frame flushing (NG8) |
| NG4 | lazy checkpoint-due and lock counts; adopting counter; hand-written fast await entry with `gc_quiet_after`; hot and cold split; waiter count (conditional); broader async iteration plans; hot section group; IRAM only with evidence | Theorems H and R; overcounts only force the exact scan | ready-microtask checks (NG8); event roots keep the boundary (NG8 decides); fulfilled payloads with strings (NG8) |
| ng1f | typed result rules (F1); inline Math (F2); poll and box split (F3a); mixed binary64 versions (F4); direct Buffer and DataView loads in integer versions with a 64-bit bounds check (F6, D5) | total result rules; identical operand bits; kind, liveness and bounds | level() parameter checks (N1, NG8); window query (NG5-F, NG6, NG7); entry `UNBOX` checks (NG8) |
| NG5 | ABI v10 layouts, prelude and fingerprint; `repr(C)` strings and a `repr(u8)` Value; fixed descriptor v5; invocation record with one register-arena writer; inline equality, switch, `.length`, constants and concatenation; removes the v9 string-equality helper | three-way layout assertions; liveness via `slots` republished at every arena handoff; headroom killed at checkpoints | `Dyn` tag test (NG6, NG7, NG9); view tags (NG7); records and the typed heap (NG6) |

Stretch items, cut first if the image freeze approaches:

| Stage | Stretch items |
|---|---|
| NG3 | NG3.11 position classes |
| ng1f | F3b, F3c, F4b, F2b |
| NG5 | NG5-E (literal-union ordinals) |

If F3b and F3c are cut, NG1's Voice Assistant `stringValue` check moves to wave 3 with N1.

### Fixes adopted from the critiques

**Catch edge (S1).** On an exceptional edge, NG3.7 drops flushed values but never killed
ones. The catch binding counts as a managed write. A parity fixture covers this.

**Register arena (S2).** One `Machine::set_registers` republishes the native register
pointer at every handoff:

- frame-arena growth;
- callback lend and return;
- job paths.

A source test forbids other writers, and debug assertions check every export.

**F6 bounds (S3).** The check is `0 ≤ offset`, `width ≤ length` and
`offset ≤ length − width`, compared in 64 bits. Out-of-range accesses fall back to NG3.8's
entry at the same PC.

**Check-site countdown (S4).** One shared countdown per invocation, using today's
thresholds inverted. The strip-mining factor K accounts for the pending count at loop
entry; there is no chunking when K is below 2.

**Poll freshness (S5).** Computed over every path, fallbacks included. A repeat poll with
no allocation in between is shown to be a no-op even while the async or buffer pressure
flags stay set.

**Clock contract (S6).** The runtime enforces it for both executors: integral, monotonic
in [0, 2^53), wall within ±8.64e15, the same trap otherwise.

**Index width (S7).** Indices are passed as `int64_t`.

**Dirty-register reads (S8).** Which registers an instruction reads is derived from the
shared operand-role table; an unclassified operation reads all of them.

**Adopting counter (S9).** May overcount but never undercount. A scan that finds no
adoption heals it to zero.

**IRAM records (S10).** Every image class needs a measured minimum-free-internal record
before IRAM placement.

**External storage (S11).** External retained storage is read at every exact quota check.
An exact quota check is:

- owner growth not covered by headroom computed since the last checkpoint;
- delivery of external bytes to the owner.

Every cached headroom or room answer is discarded at every checkpoint. NG3 therefore
removes only the bound check in `cursor_numbers`. Concurrent worker growth is observed
within one checkpoint interval.

**Floating-point folds (S12).** These operands pass through `llvm.arithmetic.fence`:

- constant operands of ±0 or ±1;
- constant `f32` divisors;
- non-constant `f32` add and subtract operands.

This costs nothing on soft float. NaN payloads through constant-operand operations are
tested bit for bit against the interpreter.

**Locks (S13).** Tooling locks are held by the operating system and never replaced by
rename.

**String constants (S14).** Already staged, so string-equals was re-baselined from the IR.

**Result rules (S15).** F1 owns them, including `.length`.

**Integration fixes:**

| Finding | Fix |
|---|---|
| I1 | NG4 owns the async files and the await mode word |
| I3 | NG4 owns `gc_quiet_after` |
| I4 | NG5-C removes the string-equality helper |
| I5 | NG5-C waits for NG3.1, NG3.2b and NG3.7 |
| I6 | NG4.1 to NG4.4 merge before NG5-B |
| I7 | one helper table with position and storage classes |
| I8 | F2 lands between NG3.1 and NG3.8 |
| I9 | ng1f owns the integer-loop files |
| I10 | baselines re-recorded by each IR-changing commit |
| I11 | no full test runs before NG10 |
| I12 | the integration owner applies AGENTS.md and spec text by anchor |
| I13 | board kit completed |
| I14 | NG1's missed gates are tracked |
| I15 | IRAM evidence is judged on the final tree |
| I16 | NG5-B is split into B1 and B2 |
| I18 | NG2 constants are imported by name |
| I19 | F6 lands after NG3.8 |
| I20 | the D8 rework risk is recorded |

### Merge order

1. Base pin.
2. T1 and its dependent link cache are deferred by the user. Proceed directly to the revised [numeric wave order](numeric/waves.md#83-merge-order-for-wave-2).
3. NG5-0.
4. T5, T3, T4.
5. Benchmark cases and floor sources for every stage; NG3.0; NG4.0.
6. NG3.1.
7. F1.
8. NG3.2.
9. NG3.3.
10. NG4.1.
11. NG4.2.
12. NG5-A.
13. NG3.7.
14. F2.
15. NG4.3 and NG4.4.
16. NG5-B1 and NG5-B2.
17. NG3.4a, NG3.5, NG3.6a.
18. NG3.8.
19. NG3.9 and NG3.10A.
20. F3a.
21. F4.
22. NG3.4b and NG3.6b.
23. NG3.10B.
24. NG5-C.
25. F6.
26. NG5-D.
27. NG4.6.
28. NG4.7a.
29. Stretch items.
30. T6, T7.
31. Image freeze, then one overnight board session, then attribution.
32. NG4.7b and the records.

AGENTS.md edits land with their stages, in this order:

| Edit | Content |
|---|---|
| E1–E3 | NG1's amendments |
| E3b, E4, E5 | tooling |
| E6 | floating point |
| E7 | position alias scope |
| E8 | collection points and external storage |
| E9 | selective flushing |
| E10 | cadence |
| E12, E13 | async and IRAM |
| E14–E18 | ABI v10 |
| E20 | F6 direct loads |

### Workflow

**Lanes.** At most three implementers at a time, each with about 35 agent-days (est.):

| Lane | Work |
|---|---|
| A | tooling, F1, F3a, NG4 |
| B | NG5-0, the test map, seeding, benchmark cases, NG5 |
| C | NG3, then F2, F4 and F6 |

**Reviews.** Each review unit gets two independent reviewers (soundness and integration).
They recheck after the fixes; a stage merges only when both rechecks pass.

**Tests.** Focused suites only, with `UVM_REQUIRE_LLVM=1` and one AOT-heavy suite at a
time. The full test run happens once, in NG10.

**Integration owner.** Merges, applies AGENTS.md and spec text, runs the thin-LTO sentinel
and the compile-only example matrix at the freeze. Code conflicts go back to the stage
implementer.

**Board session.** One overnight ES3C28P session of about 4–5 h (est.):

1. Drift check.
2. ABBA runs of three suites.
3. Floors.
4. IRAM and inline-short A/B.
5. Instruction parity.
6. Control-word trials.
7. Music, Widgets, Smart Hub and timers workloads.
8. IDLE soak.
9. Mid-stream resets.
10. Attribution of flagged cases.
11. Display restore.

Voice Assistant and Echo Bot are never run.

**Schedule (est.).** About 107 agent-days of core work. The dependency critical path
(NG5-0 → NG5-A → NG5-B → NG5-C → NG5-D) is about 23–30 agent-days. With three
implementers the wave is limited by capacity: about 8.5–9 weeks to the recorded wave,
including fix rounds, integration, the session and attribution.

### Gates (inclusive cycles unless stated)

| Stage | Gates |
|---|---|
| NG3 | array-push-pop ≤ 60; clock-read ≤ 330; generator-for-of ≤ 36; map-for-of-256 ≤ 530; changing-input variants ≤ 70, ≤ 120, ≤ 360 |
| NG4 | async-first ≤ 5,000; async-short ≤ 500; async-steady ≤ 300; async-for-await ≤ 2,000; async-alternating within 2 %; Music underruns equal and p99 within 5 %; timers within 2 % |
| NG5 | string-equals ≤ 40 (this supersedes NG3's ≤ 90); string-concat ≤ 120; new string controls ≤ 2.5x C |
| ng1f | pcm-level, stepped-int16-sum, byte-scan and json-key-scan ≤ 3x C, only if F6 lands; otherwise reported |

The floors (C, C++ `int`, C++ `double`) are reported in separate columns. RAM and flash
are recorded after each stage.

### Tracking: realistic gaps and NG1's missed gates (est.)

| Case | Wave-2 owner | Expected after wave 2 | Later owner |
|---|---|---|---|
| closure-call 26.4 | NG3 | about 22 | – |
| class-field-read 168.7 | F4 | 80–100 | NG6, with an integral-field fact |
| map-get 162 | F4 | 120–130 | NG7 |
| class-field-write 73.9 | NG3 | about 60 | NG6 |
| buffer-index-read 62.2 | NG3, F6 | 30–35, or ≤ 24 with F6 | NG7 |
| class-local-read 34.8 | NG3 | 16–20 | NG6 |
| byte-scan 326x C | NG3.8, F6 | 10–20 cycles per element with F6 | NG7 |
| stepped-int16-sum 121x C | F1, NG3.8, F6 | 25–35 cycles with F6 | NG7 |
| pcm-level 35.1x C | F1, F2, F4, F6 | about 30 µs with F6; 300–320 µs without | NG6 |

### Recorded deviations and decisions

- **F6 moves into wave 2.** The batched plan put direct buffer loads at the start of wave 3.
  Under D5, F6 lands in wave 2 as the last core item, while NG7 keeps the general case. If
  F6 misses the freeze, it starts wave 3 and its cases stay report-only. The 24 KiB
  function-copy cap stays unless F6 slips.
- **NG5's inline pool allocation is deferred** while NG2's allocator closes H1 to H5. It
  remains a measured candidate for wave 3 or later.
- **Strings.** The stride is 16, or 24 when `bigint` is linked, with no boxing. Strings
  have no NUL terminator. The wave-2 A/B decides whether inline short results are on by
  default.
- **NG4.5 is deferred to NG8.** Event roots keep the boundary until NG8 decides.
- **The IRAM thresholds** are a gain of at least 10 % on async-first and 3 % on
  async-steady, with nothing more than 1 % worse.

### Questions for the user

1. **ccache:** approve or decline the optional ccache download through Espressif's tool
   index.
2. **Build speed:** Windows Defender exclusions or a Dev Drive for the build folders,
   optional and the user's to change.
3. **Wave-3 decision, asked one wave ahead:** keep the class-field-read ≤ 30 and
   map-get ≤ 32 gates, which require integral-field and integer-value proofs in NG6 and
   NG7, or re-base them against C++ `double`.
