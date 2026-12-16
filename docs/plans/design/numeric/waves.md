<!-- SilicTS planning document. Project license not selected. -->

# N1 and wave 2 together: revised plan

Label `reconcile`, 2026-12-15. It fits decision D8 (N1, `number` removed) into the batched waves.

Inputs: `out/numeric/{spec,migration,decisions}.md`, `out/wave2/brief.md` and its designs, `docs/plans/roadmap.md:69-88`,
`../native-numeric-types.md`.

Nothing here was built with cargo or run on a board. Sizes, cycle counts and flash effects are estimates ("est.") unless a
measurement is cited. "Brief" is `out/wave2/brief.md`, "migration" is `migration.md`.

## Contents

1. [Result](#1-result)
2. [Evidence collected for this plan](#2-evidence-collected-for-this-plan)
3. [Verdict for every wave 2 item](#3-verdict-for-every-wave-2-item)
4. [NG1 itself](#4-ng1-itself)
5. [Corrections to the N1 documents](#5-corrections-to-the-n1-documents)
6. [Which N1 steps run when](#6-which-n1-steps-run-when)
7. [Should all of N1 go first?](#7-should-all-of-n1-go-first)
8. [Lanes, merge order and file ownership](#8-lanes-merge-order-and-file-ownership)
9. [Board sessions](#9-board-sessions)
10. [Sizes](#10-sizes)
11. [Docs-ready text for the roadmap](#11-docs-ready-text-for-the-roadmap)
12. [For the user](#12-for-the-user)
13. [Not verified](#13-not-verified)

## 1. Result

- **Wave 2 keeps NG3, NG4 and NG5. It loses most of ng1f** (the NG1 follow-ups). ng1f makes loops over `number` behave like
  integer loops. After N1 the counters are integers by type.
- **N1's front end and its package format run inside wave 2** (steps 0 to 5, 7a and 8), in the lane that ng1f leaves free.
- **The rest of N1 becomes its own wave 3 with its own board session.** NG6 and NG7 move to wave 4. There is one more wave
  than before, but the flip (the commit that removes `number`) comes about 1.1 NG1 units earlier (est.).
- **NG1 is finished and merged, not extended.** Its last review did not complete, so it is not ready to merge yet. The same is
  true for NG2's hardening.

| Wave | Stages | Session |
|---|---|---|
| 1 | NG1, NG2 | ES3C28P confirmation, or as step 1b of wave 2's session |
| 2 | tooling, fixture, NG3 (trimmed), NG4, NG5-A to D; N1 steps 0 to 5, 7a, 8 | one |
| 3 | N1 rest (6, 7b, 9 to 16), NG5-F, direct typed loads | one |
| 4 | NG6 (UVM40), NG7, NG5-E and G | one |
| 5 | NG8, NG9 | one |
| 6 | NG10, single full test run, full board matrix | matrix |

## 2. Evidence collected for this plan

### 2.1 Typed loops against `number` loops

`out/numeric/reconcile/probe/main.ts` was built with the current compiler and lowered with the NG1 branch's existing
`uvm-aot.exe` (`--fixed-shape --emit-loop-report --target-triple xtensa-esp-elf`).

| Loop | NG1's report | Generated code |
|---|---|---|
| `i32` counter and sum | rejected, `no-counted-test` | one version, no floating-point operation |
| `i32` counter, `number` sum | rejected, `no-counted-test` | one version: integer counter, one `fmul` and one `fadd`, no conversion, no `fcmp` |
| `i32` counter, `Uint8Array` | rejected, `no-counted-test` | per element `uvm_aot_set_primitive`, `uvm_aot_buffer_get_scalar`, `uvm_aot_unbox` |
| `number` counter and sum | rejected, `binary64-remains` | binary64 counter |
| `number` counter, `Uint8Array` | guarded, 17 duplicated instructions | two versions |

This gives four facts:

1. **F4 is redundant.** The mixed loop that F4 would build as a guarded copy is what typed counters give in one version.
2. **NG1's planner does nothing for native kinds.** It does not recognise their counters. After the flip its gain must come
   from the types and from N1 steps 11a and 11c, not from the planner as it is.
3. **Element reads stay slow without more work.** NG3.7, NG3.8, NG5-F and direct loads are needed with and without N1.
4. **The typed bytecode has waste:** conversions from `i32` to `i32` and extra `MOVE` instructions.

### 2.2 `f64` is not `number` in today's packages

The same program gives different packages for `f64` (register representation 15, `PRIMITIVE` operations) and `number`
(representation 1, `MUL`): 617 and 612 bytes, in `out/numeric/reconcile/f64/`.

### 2.3 Slot layout

`ng5.md:400-421` (section 4.6) documents one tag, 6, for all native kinds and tags 7 to 9 for Buffer, ArrayBuffer and
ByteView, and says that the tags equal the `Rep` codes. They do not: 7, 8 and 9 are `I8`, `U16` and `I16`
(`runtime/src/typed/reps.rs:17-41`, `compiler/types.mjs:6-9`).

Two layouts with the kind in the byte after the tag were compiled with constant assertions (rustc 1.97.1, `x86_64` and `i686`
Windows targets, `out/numeric/reconcile/layout/{slot,align1}.rs`). Both keep 16 bytes per slot on 32 bits, the niche of
`Option<Value>` and the payload at offset 4. The Xtensa target was not available in this toolchain.

### 2.4 State of wave 1

| Item | State | Source |
|---|---|---|
| NG1 branch | `375ee3c1f`, clean, unmerged | `git log` in the NG1 worktree |
| NG1 recheck: guards | complete: no soundness defect, two test nits (G1, G2) | workflow `wf_1c103d4e-a35`, result |
| NG1 recheck: ranges | **not done**, the usage limit ended it | same, log |
| NG1 recheck: effects | complete: no miscompilation found; four important findings on the checks in `verify-firmware`, one nit | same |
| NG1 verification, fix, recheck | **not done** (null). The log line "0 confirmed" only means that nothing was verified | same |
| NG2 fix, recheck, verification | **not done** (null) | workflow `wf_69c3794e-e85`, result |

## 3. Verdict for every wave 2 item

"Keep" means that the brief's text applies unchanged.

### 3.1 Tooling

On 2026-12-15 the user deferred T1. Continue using the existing build and verification commands. Compiler analysis may take longer to improve generated code. T2a requires T1's native search metadata and T2b requires T2a, so both cache stages wait with T1. Retain all measurement and correctness requirements. This decision takes precedence over earlier tooling schedules.

| Item | Verdict | Reason or change |
|---|---|---|
| T1, T2a, T2b | deferred | Revisit test runner and link cache together in a future tooling pass. |
| T4, T5, T7 | independent | Keep the existing build path available during the native work. |
| T3 test map | change | Add rules for N1's new files. `package.json`, `tsconfig.json` and `tools/typecheck.mjs` count as full-impact files (`out/wave2/design/tooling.md:431-432`); without a narrower rule, each front-end edit selects every suite. |
| T6 board kit | change | Add the N1 measurements of [section 9.1](#91-wave-2) and a fourth floor column: C++ with the same types. |

### 3.2 Fixture and benchmarks

| Item | Verdict | Reason or change |
|---|---|---|
| NG5-0 | keep | At the flip its types change by purpose, the 14 expected lines stay, and the baseline is recorded again. |
| B0 | change | Add the `num-*` cases of migration section 7 that today's explicit kinds can express, with C++ ports in the same types. Wave 2 then measures N1's control values. |

### 3.3 NG3

| Item | Verdict | Reason or change |
|---|---|---|
| 3.0 | keep | |
| 3.1 plain IEEE operations | keep | Step 11a.6 needs it. The fences of S12 stay until the NaN comparison of [section 5](#5-corrections-to-the-n1-documents), point 4. |
| 3.2a, 3.2b, 3.3 | keep | Positions, alias scope and polls do not depend on number types. |
| 3.4a `i64` clock entry | keep | It is the entry that `i64` clocks need (migration section 4). |
| 3.4b `Leaf::Clock` | **drop** | It proves that a Number clock is an integer. After N1 its type says so. |
| 3.5 string equality | fallback only | NG5-C removes this helper in the same wave (brief I4). Build it only if NG5-C will miss the freeze. This is not caused by N1. |
| 3.6a pair room cache | keep | Step 11b must also port `aot/src/scalar/stack_pair.rs:112-113`, which tests for Number. |
| 3.6b `Pairs::moves()` | **drop** | It is an integer fact about Number values. |
| 3.7 selective flushing | change (tests) | Also cover registers of native kinds: the flush in section 2.1 is `uvm_aot_set_primitive`. |
| 3.8 per-selector entries | **change** | Index operands are accepted from every integer kind. They travel as `int64_t`; a `u64` above `INT64_MAX` is out of range, never truncated. The result form is an argument: binary64 today, or a named element kind that the runtime checks against the receiver. N1 then reuses the entries. |
| 3.9, 3.10A | keep | |
| 3.10B blocks for NG1's copies | **move to N1 step 11c** | It would split loops that step 16 removes. Its K formula, settlement rule and cadence tests (brief S4) move with it. |
| 3.11 position classes | stretch, as before | |
| 3.12 | keep | |

Without F1, a Buffer read keeps today's speculated Number result and its exact-kind check. That is slower than planned, but
correct.

### 3.4 NG4

| Item | Verdict | Reason or change |
|---|---|---|
| 4.0 to 4.4, 4.7a, 4.7b, 4.8 | keep | They count jobs, locks and collections, not numbers. 4.1 to 4.4 still merge before NG5-B1 (brief I6). |
| 4.6 | keep | It merges before step 8 edits the three `number` places in `compiler/iterators.mjs`. |

If lane C runs late, 4.6 and 4.7a move to wave 3 first. Nothing in N1 waits for them except step 8's small change in
`iterators.mjs`.

### 3.5 NG5

| Item | Verdict | Reason or change |
|---|---|---|
| A layouts, prelude, fingerprint | **change** | The slot encoding of native kinds is decided **before** this step. The prelude formats `i32`, `u32`, `i64` and `u64`. |
| B1 `repr(u8)` Value | change | It implements that encoding. |
| B2, C part 1 | keep | |
| C part 2 | change | It takes the one result rule it needs from F1: `.length`, `VALUE_OP` 64. N1 step 8 changes that rule to `I32`. |
| D concatenation | change | Drop `uvm_fmt_f64_integral` (`ng5.md:843-865`), which tests whether a double is an integer. Integers are formatted by kind, floats by spec S13. Until the flip, `number` labels use the general double formatter, unless the case `label-format-int` then misses its gate; in that case keep the function and remove it in step 16. |
| E literal-union ordinals | stretch, then wave 4 | |
| F buffer and view headers | wave 3, after 11a | Its loads return native kinds from the start. |
| G | wave 4 | |

### 3.6 ng1f

| Item | Verdict | Where the useful part goes |
|---|---|---|
| F0 | change | Keep the three AGENTS.md amendments (E1 to E3) and the benchmark cases. Drop `tests/ng1f-baseline.test.mjs`. |
| F1 result rules | **drop as a stage** | Row 64 goes to NG5-C. The Bool rows and the `f64` Math rows go to step 8, together with the rows whose type changes: 64 and 69 become `I32`, 66 becomes `U16`, `BUFFER_OP` 26 gives the element kind. Writing these rows and their tests for Number first means doing them twice. |
| F2 inline Math | **move to step 11a** | Written once for `f32` and `f64`. |
| F2b floor division | **drop** | Integer division replaces it. |
| F3a `BOX` after program types | **keep** | Merged just before step 8, which edits the same files. It also helps `f64` sums: a sum that starts as a constant is kept in a dynamic register today. |
| F3b register sharing | fold into step 8 | Measure it there; drop it if there is no gain. |
| F3c entry check into a fresh register | fold into step 10 | Parameters of a proven kind need it. |
| F4 mixed versions | **drop** | Typed counters give this code in one version (section 2.1). |
| F4b, F4c | **drop** | They only serve F4 and the copy limit. |
| F6 direct loads in versions | **drop in this form** | Direct loads become a general item of wave 3 for typed receivers. The 64-bit bounds check (brief S3), its fixtures and the liveness argument move there. |

**Consequence for gates.** `pcm-level`, `stepped-int16-sum` and `byte-scan` (at most 3x C) are report-only in wave 2 and gate
in wave 3. The Voice Assistant check `stringValue` (`json-key-scan`) also moves to wave 3.

## 4. NG1 itself

**What stays valuable when counters are typed**

| Part | Use after N1 |
|---|---|
| Trip-count and interval proofs | Ported to native kinds in 11a.4 and 11c |
| Loop report and the `verify-firmware` checks | Show which loops have calls, conversions or no block |
| Fixtures, randomized comparison, benchmark cases and floors | Tests and control values for N1 |
| Integer versions of Number loops | `f64` code and JavaScript libraries only |
| Guard and copy emitter (`loopemit.rs`, guard part of `intloop.rs`) | None expected. Step 16 removes it unless a measured `f64` or JavaScript case needs it |

**Why it should still merge.** It gives the only finished gain today: main suite 0.447, extended 0.954, async 0.996 of the
control (measured on COM8, NG1's `changes.md`). It is also the honest control for N1.

Its reach in applications is small. In the coverage run over 42 examples, the only versioned loops outside the benchmark are
4 static ones (`libraries`, `music` twice, `system`) and 6 guarded ones (`echo-bot` 3, `voice-assistant` 2, `music` 1). That is
one more reason not to extend it.

**What to spend on it**

1. Finish the review: the missing ranges lens, then verification of the findings.
2. Fix in this way (recommendation; the fixer confirms each finding first):
   - **EFF-1:** fail closed when the manifest has no `integerLoops` entry (`tools/verify-firmware.mjs:234`,
     `tools/aot-integer-loops.mjs:443`).
   - **EFF-2, EFF-3, EFF-4:** emit again on the host with integer loops on, and compare IR and loop report byte for byte with
     the firmware's. This is the reviewer's own proposal for EFF-4 and also catches an edited charge or helper call. Run the
     reviewer's block comparison once as a test of the emitter. Do not build a second checker into `verify-firmware` for code
     that step 16 removes.
   - **EFF-5 (nit):** reject a nest whose receiver is live at the header and written inside it. A guard must cover the register
     that the first iteration reads.
   - **G1, G2:** apply the reviewer's test patch.
3. Merge.

**Stop-loss.** If the ranges lens finds a defect that needs more than a small fix, switch that class of loops off, or the whole
feature, and merge the rest. Do not redesign it. The proof work is better done on native kinds in step 11a.

**Nothing else:** no partial versions, no higher copy limit, no new guard leaves, no blocks for its copies, no separate board
session.

## 5. Corrections to the N1 documents

The lead should apply these before the steps start.

1. **Decide the slot encoding before NG5-A, not before NG5-C** (migration O2, R7 and section 4). NG5-A creates the layout table
   and its fingerprint, and B1 implements them.
   - One tag per kind turns one enum variant into ten, across 203 places in 37 Rust files.
   - **Recommendation:** keep one tag and put the kind in the byte after it. Generated code can then test both with one 16-bit
     load. Either make `Primitive` byte-aligned, so that all 203 places keep their form, or use a variant with two fields.
   - Today's comment wants two word accesses for the payload (`runtime/src/primitives.rs:5-8`). NG5-A must compile both forms
     for Xtensa and take one that still does that.
   - In both cases correct the sentence in `ng5.md` section 4.6. Tags 1 to 5 equal the `Rep` codes, tag 6 is a native kind with
     `Rep` = 5 + kind, and Buffers are not `Rep` codes.
2. **Step 2's gate is wrong as written.** Packages that already use `f64` change when `f64` becomes an alias of Number
   (section 2.2). Keep the helper byte-identical and put the alias behind the internal switch. Run the "rename `number` to `f64`"
   check with the switch on.
3. **Step 8 needs two rule sets until the flip.** Its typed lengths and its ban on native operands for generic `ADD` would
   reject sources that still use `number`. Compiler and verifier select the rules by package version, 38 or 39. Step 13 removes
   the 38 rules.
4. **NaN payloads: spec and decision D3 disagree.** Spec S9 says that the sign and payload of a NaN are unspecified
   (`spec.md:820`) and asks for a multiplication in place of an `f32` division by a constant power of two. The
   brief's S12 fences constant `f32` divisors, because D3 makes the NaN payload tests a condition.
   - Keep the fences in wave 2. Let its board session compare the NaN bits of `mul.s` with those of the division call.
   - If they agree, remove the divisor fence, and both rules hold.
   - If they differ, ask the user, because D3 is the user's decision.
5. **Steps 4 and 7 depend on each other.** The new checker runs against the generated SDK copy (migration section 2, point 2),
   which step 7 produces, but step 7 is listed after 4 and 5. Split it:
   - **7a:** the SDK copy, generated mechanically from the corrected classification. After step 3, before the gate of step 4.
   - **7b:** the purpose pass and the codemod for examples and tests. After step 5.
6. **Step 10 must not emit conversions between equal kinds** (section 2.1).
7. **Step 11b's file list is incomplete.** Number tests also exist in `aot/src/seq.rs`, `aot/src/scalar/stack_pair.rs` and
   `aot/src/scalar/lookup.rs` (`:26`, `:124`, `:138-139`).
8. **Step 11c now also writes the blocks** that it expected from NG3.10B (about 1.25 agent-days more, est.).
9. **NG6's record section is UVM40.** `docs/plans/roadmap.md:54`, `docs/plans/NEXT.md:257` and
   `docs/plans/native-gap-analysis.md:688,1100-1116` still say UVM39.

## 6. Which N1 steps run when

| Step | When | Reason |
|---|---|---|
| 0, 1 | **now**, worktree `n1-frontend` from `dev` | New files only |
| 2, 3 | **now**, after or beside 0 and 1; merge step 2 early and small | Free files. `compiler/index.mjs` is central, so a long-lived branch would cost rebases |
| 7a | wave 2, after 3 | New files; the gate of step 4 needs it |
| 4, 5 | wave 2 | Free files. The largest serial part of N1 |
| 8 | wave 2, after F3a | `types.mjs`, `verify.rs` and `registers.mjs` are free once ng1f is gone. Its change in `runtime/src/lib.rs` waits for NG5-B1, the one in `iterators.mjs` for NG4.6 |
| 6, 7b | start of wave 3 | They do not delay the flip there, and wave 2 is shorter without them. 7b then also sees wave 2's final SDK and benchmark |
| 9 | wave 3 | `primitives.rs` and `execution.rs` belong to NG5 and NG3 until the integration commit |
| 10 | wave 3 | Needs 8, and 9 for its tests |
| 11a, 11b, 11c | wave 3 | Would otherwise be written against helpers, flush rules and tags that NG3 and NG5 replace |
| 12 | wave 3, before 13 | |
| 13 to 16 | wave 3 | |

## 7. Should all of N1 go first?

**No.** Compared with the order in this plan:

| | All of N1 first | This plan |
|---|---|---|
| Work until the flip on the critical path (est.) | about 77 agent-days | about 80 agent-days |
| Gains of NG3, NG4, NG5 measured | after the flip | after wave 2, about 44 agent-days into the plan |
| Work done twice (est.) | 10 to 15 agent-days: 11a to 11c on ABI v9 helpers, then again for NG3.2b, 3.7, 3.8, 3.10A and NG5-B1 and C | about 0 |
| Use of three implementers | the checker is serial, so one or two lanes wait | balanced |
| Correctness | the AOT proofs of N1 are reviewed twice | once |

The flip would come only about 3 agent-days earlier. Two smaller variants were also considered:

- **NG3 only before N1, NG5 after.** Rejected: step 11 would then be written against a slot layout that NG5-B1 changes.
- **Keep ng1f as planned, then N1.** Rejected: about 17 agent-days of work on Number loops, most of it replaced within one wave.

## 8. Lanes, merge order and file ownership

### 8.1 Before wave 2 starts: three tasks, three implementers

| Task | Tree | Ends with |
|---|---|---|
| Finish NG1 ([section 4](#4-ng1-itself)) | `.claude/worktrees/ng1-integer-loops` | verified fixes, recheck, merge |
| Finish NG2: H1 to H5, the two nits of the brief's base pin, a complete recheck | `.claude/worktrees/ng2-allocator` | recheck passed, merge |
| N1 steps 0 to 3 | new worktree from `dev` | reviewed steps, ready to merge |

They share no source file. AOT-heavy suites of the first two take turns.

### 8.2 Lanes in wave 2

| Lane | Order | Size (est.) |
|---|---|---:|
| A: types | N1 steps 0 to 3 → 7a → 4 → 5 → F3a → 8 | 44 days |
| B: objects and strings | NG5-0 → T3, T4 → B0 → NG5-A → B1 → B2 → C → D → T6 → (NG5-E) | 43.5 days, 47 with E |
| C: kernel paths and async | T5 → NG3.0 to 3.3 → NG4.0 to 4.4 → NG3.7 → 3.4a, 3.6a, 3.8, 3.9, 3.10A → NG4.6, 4.7a → T7 | 41 days |

The lanes fit: NG4.4 is done at about day 24 of lane C, when NG5-B is ready to merge in lane B, and NG3.7 at about day 28, when
NG5-C is.

### 8.3 Merge order for wave 2

The conditions of the brief's section 7 apply to every merge.

| # | Merge | Hard prerequisite |
|---:|---|---|
| 0 | Base pin: NG1, NG2, E1 to E3 | both rechecks really passed |
| 1 | N1 steps 0, 1, 2, 3 | |
| 2 | NG5-0 | before any commit that changes the IR |
| 3 | T5, T3 (with N1's rules), T4 | |
| 4 | B0; NG3.0; NG4.0 | |
| 5 | NG3.1 (E6) | |
| 6 | NG3.2a, NG3.2b (E7) | |
| 7 | NG3.3 (E8) | |
| 8 | NG4.1, then NG4.2 | NG3.3 |
| 9 | N1 7a | step 3 |
| 10 | **Decision on the slot encoding**, then NG5-A | |
| 11 | NG4.3, NG4.4 | |
| 12 | NG5-B1, then B2 (E15) | NG4.1 to 4.4 |
| 13 | N1 step 4 | 1, 2, 3, 7a |
| 14 | NG3.7 (E9) | |
| 15 | NG5-C part 1, then part 2 with result rule 64 (E14, E16 to E18) | NG5-B2, NG3.1, NG3.2b, NG3.7 |
| 16 | NG3.4a, NG3.6a, NG3.8 | NG3.7 |
| 17 | NG3.9, NG3.10A (E10 without the sentence on chunks) | |
| 18 | N1 step 5 | step 4 |
| 19 | NG5-D | NG5-C |
| 20 | NG4.6, NG4.7a | |
| 21 | F3a, then N1 step 8 (version-selected rules) | NG5-B1, NG5-C, NG4.6 |
| 22 | Stretch: NG3.11, NG5-E | |
| 23 | T6, T7 (E5) | before the freeze |
| – | **Freeze, images, one overnight session, attribution** | |
| 24 | NG4.7b (E13), NG4.8, NG3.12, records | the session's evidence |

- If step 5 or 8 misses the freeze, it merges after the session. Both leave packages from today's sources unchanged and have no
  board gate. F3a does change packages: it merges before the freeze or waits for wave 3.
- AGENTS.md edits E19 and E20 are dropped. The chunk sentence of E10 lands with step 11c.

### 8.4 File ownership, only the changes against the brief's section 6

| File | Owner now |
|---|---|
| `compiler/types.mjs`, `runtime/src/typed/verify.rs`, `verify_tests.rs`, `compiler/registers.mjs` | lane A (F3a, step 8). NG5-C adds result rule 64 first |
| `compiler/polls.mjs` | nobody in wave 2; step 10 in wave 3 |
| `aot/src/intloop.rs`, `aot/src/loopemit.rs` | NG3.2b (metadata only), then N1 11a, 11c and 16 |
| `aot/src/scalar/math.rs` | N1 11a |
| `compiler/iterators.mjs` | NG4.6, then step 8 |
| `runtime/src/lib.rs` | as in the brief; step 8 after NG5-B1 |
| `compiler/{index,library,generators,local-arrows,number-map,typed-heap,typeflow,json-schema,primitives}.mjs` | lane A |
| `compiler/{sound,sound-types,numeric-inference,static-values,source-check}.mjs`, `tools/typecheck.mjs`, `sdk/primitives.d.ts` | lane A |

### 8.5 Lanes in wave 3

| Lane | Order | Size (est.) |
|---|---|---:|
| 1: lowering and flip | 10 → 12 → 13 → 14, 15, 16 | 31 days plus waiting for 11b |
| 2: runtime and AOT | 9 → 11a with inline Math → 11b → 11c | 35 days |
| 3: sources and loads | 7b → 6 → NG5-F → direct loads | 31 days |

- The flip waits for 11b, which is done at about day 27. Steps 9, 10 and 11a overlap: step 8 fixes the operations, and forged
  packages test the runtime before lowering is ready.
- 11c can land after the flip but before the session.
- NG6 and NG7 may write designs and fixtures in wave 3. Their code starts from N1's merge commit.

## 9. Board sessions

Never run Voice Assistant or Echo Bot. Both sessions use the ES3C28P on COM46.

### 9.1 Wave 2

As in the brief's section 10, with these changes.

**Removed:** the F6 checkpoint images and the hard gates of the ng1f cases. Per-stage images are built after NG3.8, NG4.4 and
NG5-C.

**Gates:**

| Cases | Judged as |
|---|---|
| NG3, NG4 and NG5 cases | as in the brief. `clock-read` (330 cycles or less) and `class-local-read` are at risk without 3.4b and 3.10B, and a miss is reported with its cause |
| `pcm-level`, `stepped-int16-sum`, `byte-scan`, `json-key-scan`, `level-first-loop` | report only |
| `class-field-read`, `map-get`, `class-field-write`, `buffer-index-read` | no regression against NG1; their gates move to waves 3 and 4 |

**Added for N1** (about 30 to 45 minutes, est.):

1. `num-*` control values and their C++ floors with the same types, from GCC and Espressif Clang.
2. `trunc.s`, `utrunc.s`, `floor.s` and `ceil.s` with the edge inputs of step 15, against QEMU's table.
3. NaN bits of `mul.s` against the division call (section 5, point 4).
4. Hardware-loop safety: nesting, calls, interrupts, task switches on both cores. Run this one last.
5. Cost of portable `sin`, `cos`, `exp`, `log` and their `f32` forms against newlib's.
6. A profile of `uvm_aot_buffer_get_scalar`. Its 1,400 to 1,980 cycles per element were never explained.

Wave 3 can start its AOT work with facts instead of assumptions, because items 2 to 6 decide choices in steps 9 and 11.

### 9.2 Wave 3

- **Control:** wave 2's candidate, with `number` sources. **Candidate:** N1, with the same cases in `int` and `f32`.
- The gates of migration section 7 and the staged gates of 7.1 for guideline 7's loop.
- `pcm-level`, `stepped-int16-sum` and `byte-scan` at most 3x C; `buffer-index-read` at most 24 cycles.
- No suite and no frequent operation slower than the control. Size of `int[]`, free internal memory, application flash.
- Float-to-integer edge inputs, subnormal `f32` results, no fused multiply-add, `Math` bits equal to the simulator.
- Display, Widgets, Smart Hub, timers, muted Music and offline Wi-Fi Server behave as before.

## 10. Sizes

Unit: one NG1, estimated at 2.5 to 3 engineer-weeks, about 13.75 agent-days. It took about 18 hours including
interruptions. All figures are estimates without review fix rounds (10 to 15% more).

| | Agent-days | NG1 units |
|---|---:|---:|
| Wave 2 as in the brief | 107 | 7.8 |
| Wave 2 without the ng1f work, with the changes of section 3 | 90 | 6.5 |
| N1 steps 0 to 5, 7a, 8 | 42 | 3.0 |
| **New wave 2** (stretch items not counted; about 3 days of it after the session) | **132** | **9.6** |
| per lane, until the freeze | 41 to 44 | 3.0 to 3.2 |
| **New wave 3** | **97** | **7.0** |
| its critical path: 36 to the flip, 43 with session and removal | 43 | 3.1 |

| Path to the flip | Agent-days | NG1 units |
|---|---:|---:|
| Brief unchanged, then N1 | about 95 | 6.9 |
| This plan | about 80 | 5.8 |

Wave 2's own work shrinks by about 17 agent-days. About 3 of them move to wave 3 (inline Math, blocks), so about 14, or 1 NG1
unit, are avoided. General direct loads were already planned after wave 2, so they are not counted as moved. Rewriting the tests of
F1, F3 and F4 at the flip would have cost more on top.

## 11. Docs-ready text for the roadmap

### 11.1 Replaces `docs/plans/roadmap.md:69-88` (paragraph and table)

> **Batched waves (user, 2026-12-14; revised 2026-12-15 for decision D8).** To shorten calendar time, the remaining stages run
> in waves instead of strictly one after another. The stages inside a wave are implemented in parallel worktrees by at most
> three implementers, with file ownership assigned up front and focused host tests only. Every stage still gets its own
> independent review; correctness is never traded for time. A review that did not finish does not count as passed. A stage
> enters the wave's integration branch only after its host gates pass; a stage that fails is held back without blocking the
> others. Each wave then has **one board session** on the ES3C28P (COM46), normally overnight, which satisfies gate rule 3 for
> every stage in it. When a case regresses, images built from the integration branch's per-stage merge commits attribute it to
> a stage; only that case is bisected. The previous wave's candidate is the next wave's control, after a short drift check. On
> office days COM8 may run non-GUI pre-checks; the wave's official A/B stays on the ES3C28P. Decisions are asked one wave
> ahead.
>
> N1 removes `number` (decision D8), so counters and indexes become integers by type. Work that only proves integer facts
> about `number` is therefore not started: the mixed and partial loop versions, the clock and pair facts, and the direct loads
> inside guarded loop copies that were planned as NG1 follow-ups. Their reusable parts move into N1. N1's front end and its
> package format run beside NG3 to NG5 in wave 2, and the rest of N1 is wave 3 with its own session, so that a regression can
> be attributed to the change of types and not to NG6 or NG7.
>
> | Wave | Stages | Decisions |
> |---|---|---|
> | 1 | NG1 and NG2; one combined ES3C28P session, which may run at the start of wave 2's session. NG1 merges after its review is complete and is not extended further. NG2's memory-safety and synchronization findings (the user's requirements H1 to H5) are resolved and rechecked before integration. | D1, D2 |
> | 2 | Tooling first: a content-keyed cache for linked native test programs, seeded worktree build folders, a map from changed files to test suites, and a one-command board kit. Then NG3, NG4 and NG5 steps A to D (step 1 of the escaping mixed-record fixture lands first). In parallel, N1 steps 0 to 5, 7a and 8: reference kit, rules, declarations, checker, range warnings, generated SDK copy, and the UVM39 format behind an internal switch. | D3, D4, D5 |
> | 3 | The rest of N1: runtime, lowering, AOT operations and range proofs, fast paths and dense lists for native kinds, loop blocks, the change of all sources, the editor plugin, and removal of dead paths. With it NG5-F (buffer and view headers) and direct typed-array, Buffer and DataView loads. The loops of `level()`, `pcmLevel`, `stepped-int16-sum` and `byte-scan` are gated here. | D8 |
> | 4 | NG6 (UVM40), then NG7: lists in the width of their element type, typed Map and Set after native records; NG5-E and NG5-G. | D6 |
> | 5 | NG8 and NG9 | none |
> | 6 | NG10, the single full test run and the full board matrix | D7 |

### 11.2 Changes in the stage table (`roadmap.md:47-59`)

- **NG1, state:** "Implemented on branch `ng1-integer-loops` (`375ee3c1f`), not merged. COM8 A/B: main 0.447, extended 0.954,
  async 0.996. One review lens, the verification of its findings and the ES3C28P confirmation are open. Not extended further:
  after N1, the integer versions serve only `f64` code and JavaScript libraries."
- **New row after NG5:** "N1 | Machine numeric types instead of `number` (decision D8). UVM39, a new AOT ABI version if an entry
  changes, `docs/numeric-types.md`, and the AGENTS.md changes listed in the migration plan. | Steps 0 to 5, 7a and 8 in wave 2,
  the rest in wave 3. | Packed loop and overflow candidates on typed values; bounds hoisting across stable windows"
- **NG6:** "A UVM39 typed section" becomes "A UVM40 typed section"; "wave 3" becomes "wave 4".
- **NG7, content:** "Lists in the width of their declared element type first, then typed Map and Set". State: wave 4. The planned
  widening of element kinds at run time (`Int32` to `F64` to references) is not needed, because element types are declared and
  verified.
- **NG8, NG9:** wave 5. **NG10:** wave 6, and "Decision D7 deferred to wave 6".
- **AGENTS.md paragraph (`roadmap.md:94-102`):** add "N1 (number rules, UVM39 and `CURRENT_PACKAGE_VERSION`)"; NG6 changes UVM39
  to UVM40.

### 11.3 Other documents

- `docs/plans/NEXT.md:257` and `docs/plans/native-gap-analysis.md:688,1100-1116`: UVM39 for NG6 becomes UVM40.
- `docs/plans/native-gap-analysis.md`, gate table of NG1: `buffer-index-read` and the three new loop cases are gated in wave 3,
  `class-field-read` and `class-field-write` in wave 4 with NG6, `map-get` in wave 4 with NG7.

## 12. For the user

Nothing blocks the start. Three things to know:

1. **One more wave and one more board session** than in the approved plan, because N1 gets its own. The total is smaller.
2. **NG1 and NG2 are not ready to merge.** Their last review steps stopped at the usage limit. The plan finishes them first.
3. **Some gains come one wave later.** The Voice Assistant `level()` loops and the byte and sample loops were planned for wave 2
   and are now gated in wave 3, where they need no duplicate loop.

Questions:

- The brief's question 3 (gates of `class-field-read` and `map-get`) is withdrawn. With `int` fields and values both gates stay.
- The optional questions 1 (ccache download) and 2 (Defender exclusions or a Dev Drive) are unchanged.
- One question may come after wave 2's session, only if the board gives different NaN bits for `mul.s` and the division call:
  does D3's condition on NaN payloads also cover `f32` division by a constant?

## 13. Not verified

- No cargo build, no test suite, no board.
- The slot layouts were checked on `x86_64` and `i686` only. How Xtensa code loads a byte-aligned `Primitive` is open.
- The four important findings on NG1 were read, not reproduced, and the ranges lens has no result at all. NG1 may still have an
  undiscovered defect in its interval proofs.
- The lane lengths assume the brief's and the migration plan's estimates. The overlap of steps 9, 10 and 11a in wave 3 is an
  assumption; without it the flip comes up to about 12 agent-days later. The
  order "all of N1 first" would be delayed by the same amount.
