<!-- SilicTS planning document. Project license not selected. -->

# Native-gap analysis and the plan to close it

This document compares SilicTS fixed native firmware with hand-written C and C++ on the
ES3C28P (ESP32-S3, 240 MHz, speed profile, 32 KiB instruction cache). It judges two
candidate plans and gives the resulting staged plan. The evidence was gathered on
2026-12-13 at `dev` `4908aadab`.

**Marking.** *Measured* figures come from board runs on COM46: the SilicTS control, the
C/C++ floors and the sampling profile. Figures marked **(est.)** are projections from
static attribution or from a model. Treat them as targets until a board run measures
them. Cycles are cycles per operation at 240 MHz (µs × 240).

**Allocator decision on 2026-12-15.** [Revised D2](design/ng2-system-heap.md)
supersedes every suggestion below to implement or inline a pool. Keep the
ESP-IDF system heap on the accepted NG1 base. Pool measurements and designs
are historical. Evaluate table growth separately.

**Status (2026-12-14).** The plan was adopted on 2026-12-14: NG1–NG10 are the
execution order in the [roadmap](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10),
and [NEXT.md](checkpoints.md#current-task-ng1-integer-loop-nests) makes NG1 the current task.
The roadmap's [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) is
authoritative for which stage carries each original S2a–S5 requirement; each stage in
section 5 also carries its rows there. NG1 is implemented; its board A/B ran on the COM8
reference board ([measured results](#ng1-measured-results-com8-2026-12-14)). NG2 is
implemented and its board gates are open. No other stage is implemented. Decisions D1 to D6
and D8 are taken, with conditions; D7 is deferred to wave 6, the last wave ([section 7](#7-decisions-needed-from-the-user)).
Since 2026-12-14 the stages run in [batched waves](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10).
The S2d linked-image removals run in parallel ([S2d alongside the NG stages](#s2d-alongside-the-ng-stages)).
The raw evidence is in the gitignored scratch folder `out/native-gap/` (section 9).

## External review, 2026-12-14

The user asked for an external review of this plan to be incorporated in full. What
changed, and where:

| Review point | Change | Where |
|---|---|---|
| NG1: prefer compile-time proof, guard only where proof is insufficient, no needless duplicates | Nests are classed as proven (integer code only, no guard, no copy), guarded (preheader guard plus the untouched native binary64 loop) or rejected. Proven is preferred. | NG1 in section 5; 6.1, 6.4 |
| NG1: wrong trip-count formula (`for (let i = 0; i <= 0; i++)` runs once) | Replaced by the derivation in `integer::analyze_loop`: `distance = bound + inclusive − offset − begin`, `iterations = ceil(distance / step)` | 6.3 |
| NG1: proof obligations | Inclusive bounds, descending loops, conditional increments, `!==` reachability, nested multiplication overflow, the final induction update and every arithmetic intermediate are obligations and tests | 6.2, 6.3, 6.7 |
| NG1: reuse `aot/src/integer.rs` | NG1 extends `analyze_loop` and its intermediate check instead of adding a second analysis | 6.2, 6.3, 6.6 |
| D1 accepted on condition | Decided: both versions stay genuinely native and preserve observable behaviour. Both live in the registration's native code: inline, or in an internal `fastcc` function called only from that body. | Section 7, 6.1, 6.4, 6.9 |
| NG2: alignment, growth, validation | 4-byte-aligned requests keep plain `malloc`. Geometric growth keeps logical quotas, allocation-failure semantics and physical RAM limits. Cross-thread, PSRAM-placement, fragmentation and soak gates. | NG2 |
| NG3–NG4: microtask order, atomics, instruction counts | Inline continuation needs a proof that no other job can observe it; an empty queue is not enough. Board checks for the inline control-flag loads in `runtime/src/system.rs`, and instruction-count parity with accounting enabled, are part of the S2d merge gate that lands those changes, and are repeated in NG3. | 5.1, NG3, NG4, D4, [S2d](#s2d-alongside-the-ng-stages) |
| NG5–NG10: object ABI and retained requirements | The interpreter adapts to the native ABI. The S2a/S3a fixture, inherited dispatch, exceptional cleanup and ownership proofs are gates. S3b callback shims, mutable captures, S5 stack allocation, immutable startup tables and host panic mapping each have a stage. Guarded or managed execution is never the final form of a provable operation. | [Rules for NG5–NG10](#rules-for-ng5ng10), NG5, NG6, NG8, NG10, section 8 |
| S2d pruning | IPv6 and LVGL format and grid exclusions conditional on third-party native libraries, and control-dependent `uvm-lvgl` tests behind `native-controls`. Both are addressed in the uncommitted S2d change and are checked when it lands. | [S2d alongside the NG stages](#s2d-alongside-the-ng-stages), section 8 |
| Performance acceptance | Separate comparisons against optimized C, C++ with `int` counters and C++ with `double` counters. Changing inputs and realistic workloads beside synthetic cases. First use reported apart from sustained throughput. A suite mean cannot hide a regression in a frequent operation. Priority stays speed, RAM, flash. | Section 1, 5.1, every stage table |

## Contents

1. [Summary](#1-summary)
2. [Evidence](#2-evidence)
3. [Judging the two proposals](#3-judging-the-two-proposals)
4. [Attacking the winning plan's first five steps](#4-attacking-the-winning-plans-first-five-steps)
5. [The final plan](#5-the-final-plan)
6. [Stage NG1 implementation brief](#6-stage-ng1-implementation-brief)
7. [Decisions needed from the user](#7-decisions-needed-from-the-user)
8. [Relation to the roadmap and NEXT.md](#8-relation-to-the-roadmap-and-nextmd)
9. [Sources and reproduction](#9-sources-and-reproduction)

## 1. Summary

**Where SilicTS stands (measured).** Over 59 benchmark cases, against each of the three
references separately (ratios from the medians in section 2.2):

| Reference | Geometric mean | Median | Cases at or below the reference |
|---|---:|---:|---:|
| Optimized C (plain C, or the stated variant) | 18.3x | 14.4x | 1 (json-parse-1024B, 0.94x) |
| C++ with `int` counters | 1.40x | 1.41x | 22 |
| C++ with `double` counters | 1.09x | 0.88x | 30 |

In the main suite's json-parse and json-typed cases SilicTS hoists the parse of the
constant text, which the C floor repeats every iteration, so section 2.2 compares those
two with the C empty loop.

**Why (measured and est.).**

- **By total cycles, 78% of the excess is inside opaque runtime helper calls.** The
  largest shares are await and scheduling (27.5%), helper bodies (21.5%) and allocation
  (20.0%). These are static estimates, which the board profile confirms.
- **Counted case by case, soft-float dominates.** On this chip a `number` loop counter
  is software binary64 arithmetic, about 133 of every 150 cycles in a simple loop.
  Weighting every case equally, soft-float is 37.3% of the excess. In the profile it is
  50–75% of each simple loop.
- **Two cross-cutting defects** also showed up, both checked against source:
  - **Allocator.** ESP-IDF 5.5.1's TLSF heap guarantees only 4-byte alignment, so every
    8-aligned Rust allocation takes the `posix_memalign` path and can never be resized
    in place.
  - **Table growth.** Map/Set tables grow by 8 entries at a time, so filling one copies
    quadratically.

**The two proposals.**

- **Proposal A** reorders the existing proof-driven work by measured excess.
- **Proposal B** makes native representations the default and shrinks the runtime to
  a kernel.

On the measured suite, weighted by how often each pattern occurs in the five real
applications, the two converge: 2.0x of C for A and 1.6x for B (both est.). If each
step delivers only half its estimate, both end near 9x (est.).

A wins the scorecard narrowly, at 3.53 against 3.31 (section 3), because it is better
specified, cheaper and lower risk. It stops short of the user's goal, however. Its own
limits section concedes that the runtime still owns every non-scalar value, and that
async scheduling, strings with changing operands and escaping objects stay 3–46x from
C (est.).

**The final plan, NG1–NG10.** It runs the corrected first steps of A, then B's
representation route, rebuilt around one object model that both executors share.

| Stage | Content | Removes (main categories) | Effort (est.) | Key board gate (vs C floor) |
|---|---|---|---:|---|
| **NG1** | Integer loop nests in the AOT: proven integer loops first, a guarded second version only where proof is insufficient | soft-float in loops | 2.5–3 wk | empty-loop ≤ 26 cycles (2.0x C; today 11.9x) |
| **NG2** | Table growth using the ESP-IDF system heap | reallocation copies | Re-estimate separately | map-set-256 ≤ 2,160 cycles |
| **NG3** | Kernel-path trims and codegen hygiene | quota/collector polls, boxing, `strictfp`, clock | 1.5–2 wk | array-push-pop ≤ 60 (3.3x; today 17.5x) |
| **NG4** | Async ready paths and per-await bookkeeping | await and scheduler | 3 wk | async-steady ≤ 300 (4.6x; today 10.0x) |
| **NG5** | One documented object model (AOT ABI v10), native strings, composite constant tables | string helpers, boxing | 4 wk | string-equals ≤ 40 (2.2x; today 25.0x) |
| **NG6** | Native records: classes, object literals, interfaces, errors, closures and cells; stack allocation of nonescaping records | object helpers, allocation | 6 wk | class-escaping-store ≤ 400 (0.5x C malloc; today 2.5x) |
| **NG7** | Typed arrays, Map and Set | collection helpers, cursors | 5 wk | map-for-of-256 ≤ 25 (4.1x; today 115x) |
| **NG8** | Async functions and generators as native state machines | await scheduling, frames | 5 wk | async-steady ≤ 130 (2.0x) |
| **NG9** | JSON scanner and generated codecs | JSON helper bodies | 3 wk | json-typed-32B ≤ 1,300 (0.5x) |
| **NG10** | Ownership elision, cycle collector only for cycle-capable types, kernel slimming, remaining startup metadata, host panic mapping, the one full test run, full board matrix | refcount traffic, flash | 4 wk | weighted geometric mean ≤ 2.5x C |

The total is about 34–35 engineer-weeks with NG2 run in parallel (est.), plus about 3–4
weeks for the retained S3b and S5 items assigned to NG6 (callback shims, mutable
captures, stack allocation) and NG10 (startup metadata, host panic mapping) (est.). The
gates are shown against C here; every stage table in section 5 also gives each gate's
ratio to the two C++ floors.

**NG1 comes first because it is the largest win available soonest.** It is AOT-only
and changes no package format. Its estimated effect on the 59 cases:

| Step | Geometric mean vs C (est.) | Cases within 2x of C (est.) |
|---|---:|---:|
| Today (measured) | 18.3x | 4 |
| After NG1 | 11.6x | 13 |
| After NG1 (measured on COM8, section 2.2 floors) | 12.7x | 7 |
| After the allocator stage instead | 17.5x | 6 |

## 2. Evidence

### 2.1 How it was measured

- **SilicTS control.** Untouched `4908aadab`. The main (adaptive), extended and async
  benchmark speed images were built, passed `verify-firmware` and ran on the ES3C28P on
  COM46:
  - 27 rounds each for main and extended, 44 for async;
  - medians of rounds 2–26;
  - no faults, resets or missing rounds.

  Main-suite figures add the empty loop back in, so every number is inclusive.
- **Native floors.** Nine images ran on the same board: the three suites, each ported
  three ways (C++17 with `double` counters, C++17 with `int` counters, and hand-tuned C).
  There are also C variants: `+forced` where the compiler could delete the work, plus
  `+pool`, `+arena`, `+borrowed`, `+schema` and `+direct`. Each image ran 27 or more
  rounds; medians are over rounds 2–26.
- **Sampling profile.** A 1 kHz board sampler records the PC, a 24-frame stack, Xtensa
  performance counters and heap hooks. It took 92,904 samples over 16 cases.
  - **Accuracy.** For 11 of 13 synchronous cases the sampled µs/op agree with the
    medians within 2%.
  - **Overhead.** The profiler costs 0.8% for its timer interrupt and 0–4% for the
    heap hooks.
- **Hot-loop disassembly.** Every SilicTS case and every C case was disassembled.
- **Memory placement.** With `SPIRAM_USE_MALLOC=y` and `MALLOC_ALWAYSINTERNAL=16384`,
  every benchmark allocation is in internal RAM. All three images keep the cycle
  collector.

### 2.2 SilicTS against C++ and C, per case (measured)

"C floor" is plain C, or the stated variant where C folded the loop to a closed form.
For main-suite json-parse and json-typed, SilicTS hoists the parse of the constant text,
so the C empty loop is the fair floor.

| Case | Suite | SilicTS cycles | SilicTS µs | C++ (double) | C++ (int) | C floor | SilicTS / C | SilicTS / C++ |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| empty-loop | main | 156 | 0.649 | 148 | 89.0 | 13.1 | 11.9x | 1.05x |
| direct-call | main | 172 | 0.716 | 210 | 149 | 12.1 | 14.2x | 0.82x |
| closure-call | main | 157 | 0.653 | 147 | 89.0 | 13.1 | 12.0x | 1.06x |
| method-call | main | 172 | 0.716 | 210 | 149 | 12.1 | 14.2x | 0.82x |
| class-field-read | main | 169 | 0.703 | 149 | 59.4 | 12.1 (C+forced) | 13.9x | 1.13x |
| class-field-write | main | 173 | 0.719 | 147 | 91.0 | 12.1 | 14.3x | 1.17x |
| object-field-read | main | 160 | 0.665 | 149 | 58.3 | 12.1 (C+forced) | 13.2x | 1.07x |
| array-index-read | main | 83.5 | 0.348 | 151 | 57.9 | 3.0 | 27.8x | 0.55x |
| array-index-write | main | 137 | 0.569 | 155 | 92.3 | 2.1 | 65.0x | 0.88x |
| array-push-pop | main | 316 | 1.318 | 166 | 106 | 18.1 | 17.5x | 1.91x |
| array-for-of | main | 103 | 0.428 | 59.3 | 57.9 | 3.0 | 34.2x | 1.73x |
| string-equals | main | 453 | 1.886 | 212 | 156 | 18.1 | 25.0x | 2.14x |
| string-switch-6 | main | 184 | 0.767 | 336 | 288 | 25.1 | 7.3x | 0.55x |
| string-concat | main | 661 | 2.754 | 540 | 480 | 12.1 (C+forced 89.5) | 54.6x | 1.22x |
| main:map-get | main | 162 | 0.675 | 309 | 220 | 16.1 | 10.1x | 0.52x |
| buffer-index-read | main | 136 | 0.568 | 182 | 91.1 | 3.0 | 45.4x | 0.75x |
| buffer-readInt16LE | main | 174 | 0.724 | 228 | 136 | 15.1 (C+forced) | 11.5x | 0.76x |
| class-allocation | main | 156 | 0.650 | 1,714 | 1,670 | 12.1 (C+forced 1,338) | 12.9x | 0.09x |
| json-parse | main | 378 | 1.577 | 15,876 | 15,818 | 13.1 (C empty loop) | 28.9x | 0.02x |
| json-typed | main | 168 | 0.698 | 16,700 | 16,645 | 13.1 (C empty loop) | 12.8x | 0.01x |
| array-map-inclusive | main | 430 | 1.793 | 178 | 178 | 9.4 | 45.8x | 2.42x |
| clock-read | main | 704 | 2.934 | 402 | 341 | 214 | 3.3x | 1.75x |
| map-set-256 | extended | 2,826 | 11.773 | 1,505 | 1,456 | 149 | 18.9x | 1.88x |
| map-set-64 | extended | 2,921 | 12.172 | 1,692 | 1,628 | 270 | 10.8x | 1.73x |
| map-set-8 | extended | 6,600 | 27.500 | 1,767 | 1,443 | 404 | 16.3x | 3.73x |
| set-add-256 | extended | 2,003 | 8.344 | 1,511 | 1,416 | 116 | 17.2x | 1.33x |
| set-add-64 | extended | 2,010 | 8.375 | 1,723 | 1,612 | 203 | 9.9x | 1.17x |
| set-add-8 | extended | 4,770 | 19.875 | 1,697 | 1,510 | 268 | 17.8x | 2.81x |
| map-get-256 | extended | 260 | 1.082 | 433 | 350 | 20.1 | 12.9x | 0.60x |
| map-get-64 | extended | 268 | 1.115 | 377 | 289 | 20.1 | 13.3x | 0.71x |
| map-get-8 | extended | 344 | 1.434 | 409 | 310 | 20.6 | 16.7x | 0.84x |
| map-has-256 | extended | 242 | 1.009 | 428 | 345 | 16.3 | 14.9x | 0.57x |
| map-has-64 | extended | 245 | 1.022 | 357 | 275 | 17.0 | 14.4x | 0.69x |
| map-has-8 | extended | 277 | 1.154 | 385 | 295 | 16.8 | 16.5x | 0.72x |
| set-has-256 | extended | 248 | 1.032 | 419 | 324 | 17.3 | 14.3x | 0.59x |
| set-has-64 | extended | 249 | 1.038 | 347 | 249 | 18.0 | 13.8x | 0.72x |
| set-has-8 | extended | 284 | 1.184 | 374 | 269 | 17.5 | 16.2x | 0.76x |
| map-for-of-256 | extended | 701 | 2.920 | 120 | 120 | 6.1 | 114.9x | 5.83x |
| map-for-of-64 | extended | 763 | 3.180 | 120 | 119 | 6.2 | 123.1x | 6.33x |
| map-for-of-8 | extended | 1,281 | 5.338 | 126 | 115 | 7.5 | 170.8x | 10.16x |
| set-for-of-256 | extended | 635 | 2.646 | 59.6 | 58.1 | 3.0 | 211.7x | 10.65x |
| set-for-of-64 | extended | 688 | 2.865 | 60.7 | 58.1 | 3.1 | 221.8x | 11.33x |
| set-for-of-8 | extended | 1,202 | 5.008 | 70.5 | 57.8 | 4.1 | 293.1x | 17.05x |
| map-keys-next-256 | extended | 705 | 2.938 | 156 | 63.2 | 12.0 | 58.8x | 4.53x |
| map-keys-next-64 | extended | 825 | 3.438 | 156 | 63.6 | 12.1 | 68.2x | 5.28x |
| map-keys-next-8 | extended | 1,980 | 8.250 | 159 | 64.4 | 12.8 | 154.7x | 12.45x |
| class-local-read | extended | 109 | 0.453 | 166 | 193 | 8.0 (C+forced) | 13.6x | 0.65x |
| class-escaping-store | extended | 2,026 | 8.441 | 1,004 | 941 | 807 (C+pool 22.5) | 2.5x | 2.02x |
| json-parse-32B | extended | 5,273 | 21.969 | 15,296 | 15,297 | 2,799 | 1.9x | 0.34x |
| json-typed-32B | extended | 4,530 | 18.875 | 15,468 | 15,477 | 2,581 (schema+borrowed 574) | 1.8x | 0.29x |
| json-parse-128B | extended | 8,104 | 33.766 | 17,205 | 17,216 | 3,789 | 2.1x | 0.47x |
| json-typed-128B | extended | 7,357 | 30.656 | 19,276 | 19,277 | 3,354 (schema+borrowed 1,390) | 2.2x | 0.38x |
| json-parse-1024B | extended | 11,985 | 49.938 | 38,720 | 38,722 | 12,686 | 0.9x | 0.31x |
| json-typed-1024B | extended | 11,201 | 46.672 | 42,709 | 42,732 | 10,008 | 1.1x | 0.26x |
| generator-for-of | extended | 45.1 | 0.188 | 149 | 94.4 | 8.0 | 5.6x | 0.30x |
| async-for-await | extended | 7,935 | 33.063 | 2,101 | 2,091 | 86.2 | 92.1x | 3.78x |
| async-first-us | async | 21,120 | 88.000 | 1,898 | 1,872 | 69.0 | 306.1x | 11.13x |
| async-short-us | async | 1,185 | 4.938 | 2,063 | 2,005 | 69.6 | 17.0x | 0.57x |
| async-steady-us | async | 654 | 2.723 | 1,851 | 1,794 | 65.1 | 10.0x | 0.35x |

**Floor calibrations (measured).**

| Measurement | Cycles |
|---|---:|
| `double` empty loop, C++ | 148 |
| `int` empty loop, C | 13 |
| malloc + free in internal RAM (C class-allocation+forced) | 1,337 |
| owner-local size-class pool, alloc + free (C) | 19–31 |
| Image size, generated SilicTS functions | 4.4–45 KB |
| Image size, Rust runtime and helpers | 199–326 KB |

### 2.3 Where the time goes

**Static attribution of the summed excess** (81,566 cycles/op over 59 cases; est.,
calibrated on the floors):

| Category | Summed cycles/op | Share | Share without async-first and fixed cost | Equal weight per case |
|---|---:|---:|---:|---:|
| IT: iterator, Promise and await scheduling | 22,423 | 27.5% | 14.5% | 10.2% |
| HC: runtime helper bodies | 17,507 | 21.5% | 33.5% | 13.4% |
| AL: allocation and free | 16,301 | 20.0% | 20.9% | 6.0% |
| FX: fixed or cold cost per measurement | 8,909 | 10.9% | 0 | 6.3% |
| SF: soft-float binary64 on integral values | 5,527 | 6.8% | 10.6% | **37.3%** |
| QG: quota checks and collector polls | 3,857 | 4.7% | 7.1% | 5.6% |
| BX: boxing and register moves | 3,102 | 3.8% | 5.9% | 3.7% |
| LL: missed LLVM optimizations | 1,686 | 2.1% | 3.2% | 10.5% |
| CK: bounds, kind and tag checks | 909 | 1.1% | 4.3% (CK, RC, PA and ST together) | 2.7% |
| RC: reference counting | 667 | 0.8% | (included above) | 0.7% |
| PA: checkpoints, charges, position stores | 588 | 0.7% | (included above) | 3.4% |
| ST: string compares | 90 | 0.1% | (included above) | 0.3% |

**Board profile per case** (measured; cycles/op, with the share of the case in
brackets; "helpers" means runtime helper bodies):

| Case | Total | Generated code | Helpers | Allocator | Soft-float | mem* | rc/drop | Quota/GC |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| map-set-8 | 3,327 | 123 | 1,653 (50%) | 984 (30%) | 71 | – | 276 (8%) | 126 |
| map-set-256 | 2,851 | 86 | 1,469 (52%) | 806 (28%) | 54 | – | 272 (10%) | 126 |
| set-add-256 | 2,047 | 51 | 939 (46%) | 712 (35%) | 79 | – | 120 | 111 |
| map-for-of-256 | 634 | 53 | 402 (63%) | 7 | 99 (16%) | – | 2 | 56 (9%) |
| set-for-of-256 | 558 | 37 | 411 (74%) | 7 | 40 | – | 1 | 53 (9%) |
| class-escaping-store | 2,138 | 89 | 921 (43%) | 314 (15%) | 316 (15%) | 17 | 190 (9%) | 234 (11%) |
| json-parse-1024B | 12,322 | 105 | 7,919 (64%) | 1,936 (16%) | 135 | 1,174 (10%) | 602 | 250 |
| json-parse-32B | 4,831 | 93 | 3,272 (68%) | 42 | 105 | 650 (13%) | 473 (10%) | 190 |
| json-typed-32B | 4,643 | 129 | 3,220 (69%) | 40 | 95 | 437 (9%) | 520 (11%) | 163 |
| async-for-await, hot | 3,005 | 188 | 1,970 (66%) | 188 | 10 | 48 | 113 | 216 (7%) |
| empty-loop | 158 | 39 (24%) | 0 | – | 119 (75%) | – | – | – |
| array-index-write | 138 | 57 (41%) | 0 | – | 69 (50%) | – | – | – |
| array-push-pop | 320 | 56 | 96 (30%) | – | 110 (34%) | – | – | 44 (14%) |
| string-equals | 459 | 76 | 239 (52%) | – | 114 (25%) | – | 16 | – |
| string-concat | 716 | 69 | 345 (48%) | – | 103 (14%) | 199 (28%) | 0 | 0 |
| buffer-index-read | 136 | 51 (38%) | 1 | – | 69 (51%) | – | – | – |

**Named hotspots inside those rows (measured):**

- **map-set-256.** Growing the entry list through `finish_grow` → `__rdl_realloc` costs
  832 cycles (29%). In set-add-256 the same path costs 733 (36%).
- **class-escaping-store.** `uvm_aot_alloc_scalar` costs 1,049 (49%). Of that, 415 is
  `Totals::words`, which allocates an 8-aligned block.
- **json-parse-1024B.** The byte-by-byte `plain_run` scan costs 3,730 (30%).
- **async hot.**
  - `uvm_aot_await` costs 1,457 (48%) and the scheduler loop 1,011 (34%).
  - IPC is 0.37 with a 45% instruction-fetch stall.
- **Quota checks on hot paths.** `retained_storage_bound` runs on every for-of step,
  push and await.

The static model puts reference counting at 0.8%. The profile measures rc/drop at 6–11%
of the Map/Set, JSON and class cases, so the profile figure is the one to plan with.

### 2.4 Facts checked against the source

These facts decide the design of the first stages. Line numbers move with the
uncommitted work in the tree, so locations are given by function.

| Fact | Where | Consequence |
|---|---|---|
| TLSF guarantees only **4-byte** alignment (`ALIGN_SIZE_LOG2 = 2`) | ESP-IDF 5.5.1 `components/heap/tlsf/tlsf_control_functions.h` | Plain `malloc` can never serve 8-aligned Rust types. Rely on the toolchain allocator to honor the requested layout. |
| Rust std on xtensa-espidf treats 4 as malloc's minimum alignment | profile disassembly of `__rdl_alloc`/`__rdl_realloc` | `Value`, table entries and typed-heap words go through `posix_memalign`. `Vec` growth is always alloc + copy + free. |
| `entry_capacity`: powers of two up to 8, then `(len + 7) & !7` | `runtime/src/collections.rs` | Table filling is quadratic in copying: about 35 reallocations for 256 inserts. |
| `Totals::words` builds an `Rc<[Cell<u64>]>` with `collect()` | `runtime/src/typed/heap.rs` | The 415 cycles are allocation, not recomputation. |
| `strictfp` exists because f32 primitives and scaling use `llvm.experimental.constrained.*` | `aot/src/primitive.rs`, `aot/src/scalar/scaling.rs`, `aot/src/lib.rs`, `aot/src/scalar.rs` | Dropping it means first replacing those intrinsics with plain IEEE operations. |
| Loop ranges exist only for constant bounds (`Symbol::Less` requires `Symbol::Constant`) | `aot/src/integer.rs` (`symbol`, `analyze_loop`) | `i < count` with a parameter bound stays binary64. |
| Generated IR is compiled alone: `clang -x ir -O<opt>` | `tools/firmware.mjs` (object build) | No helper can be inlined into generated code. |
| A ready await is refused when `turn_jobs == 0` | `runtime/src/async_execution.rs` (`resume_ready_await`) | The first await of a frame always pays a full scheduler turn. |
| Network builds use `SPIRAM_MALLOC_ALWAYSINTERNAL=256`; threading builds use `0` | `platforms/esp32s3/sdkconfig.network.defaults`, `sdkconfig.threading.defaults` | In Music, Voice Assistant and Wi-Fi Server, ordinary allocations above 256 B prefer PSRAM. In the benchmark images they do not, so the benchmark understates allocation and access cost in real applications. |
| Uncommitted local work adds `fixed-no-instruction-count` (size-audit M2.3), `fixed-no-native-async` (M2.1), `fixed-no-bindings` and `fixed-no-events` (M2.5), and the one-word control flags (M2.2) | `runtime/Cargo.toml`, `tools/firmware-features.mjs`, `runtime/src/system.rs` | Charge counting in console-less fixed firmware is being removed separately. NG3 must build on that work, not duplicate it. |

### 2.5 What the real applications do

Static census of `music`, `smart-hub`, `widgets`, `wifi-server` and `voice-assistant`:
4,063 lines, with configuration files excluded.

| Pattern | Sites | Benchmark group |
|---|---:|---|
| `await` / `async` functions | 170 / 66 | G5 async and iteration |
| Field writes (`a.b =`, `+=`, `++`) / `.value` state uses | 262 / 273 | G3 records and objects |
| String `===`/`!==` against literals | 105 | G4 strings |
| String concatenation with literals / `String(...)` / string methods | 46 / 11 / 38 | G4 strings |
| Buffer, typed-array and `PackedArray` mentions | 114 | G1 number loops, arrays, buffers, clock |
| `Math.*` / `timer.getMicroseconds()` | 40 / 37 | G1 |
| Counted `for` with `number` counters / with explicit kinds / `while` | 7 / 16 / 40 | G1 |
| Arrow functions (event and timer callbacks) | 99 | G2 calls and closures |
| JSON parse, decode and stringify sites | 5 | G6 JSON |
| `new Map` / `new Set` | 0 | G7 Map/Set |
| Class declarations | 1 | G3 |

Observations:

- **Map and Set do not appear in these applications.** Across all 42 examples, the
  only uses outside the benchmark are in the `collections` example.
- **Music's drawing loops already use explicit `i32`/`f32` kinds,** so integer loops
  gain nothing there. Voice Assistant's message scanning and sample loops do use
  `number` counters, with parameter bounds and steps other than 1.
- **Most awaits wait on native I/O,** which really suspends. Every event handler also
  pays a first await.
- **Real applications place memory differently.** Music, Voice Assistant and Wi-Fi
  Server link networking, so they use the PSRAM-preferring malloc policy that the
  benchmark images do not.

The weights used in section 3 are a judgement from these counts:

| Group | Weight |
|---|---:|
| G1 number loops, arrays, buffers, clock | 0.22 |
| G2 calls and closures | 0.12 |
| G3 records and objects | 0.22 |
| G4 strings | 0.16 |
| G5 async and iteration | 0.18 |
| G6 JSON | 0.07 |
| G7 Map/Set | 0.03 |

Static counts are not run-time weights. NG2 therefore includes a dynamic board profile
of Music (muted, offline) and Smart Hub to re-weight the later stages.

## 3. Judging the two proposals

- **Proposal A, incremental.** It keeps the current architecture, with proofs plus
  runtime guards. Steps A1–A9, about 20 weeks (est.), then A10 (the rest of the S2a–S5
  checklist, scheduled by application evidence):
  - A1 allocator;
  - A2 integer loops;
  - A3 polls and charges;
  - A4 typed helper ABI;
  - A5 typed numeric containers;
  - A6 async ready paths;
  - A7 JSON;
  - A8 escaping objects;
  - A9 codegen hygiene.
- **Proposal B, native by default.** The sound type selects a native representation and
  the runtime becomes a kernel. A UVM40 type section is checked by the verifier, with a
  second typed-native backend and stages N0–N10, about 35–50 weeks (est.):
  - integer-first numbers;
  - pools and a C prelude;
  - structs with derived ownership;
  - native collections and strings;
  - async state machines;
  - generated JSON codecs;
  - kernel slimming.

### 3.1 Projected outcome under real-application weighting (est.)

Ratios are SilicTS over the C floor. "Half effect" means every case recovers only half
of its projected reduction. B's final figure uses B's 20 listed cases. For B's unlisted
cases it uses A's estimate, which is a lower bound on B's advantage.

| Group | Weight | Today (measured) | A final | A half | B final | B half |
|---|---:|---:|---:|---:|---:|---:|
| G1 number loops, arrays, buffers, clock | 0.22 | 21.6x | 2.7x | 12.4x | 2.3x | 12.2x |
| G2 calls and closures | 0.12 | 13.4x | 1.3x | 7.4x | 1.2x | 7.3x |
| G3 records and objects | 0.22 | 10.2x | 0.9x | 5.8x | 0.6x | 5.4x |
| G4 strings | 0.16 | 21.6x | 1.5x | 11.7x | 1.4x | 11.7x |
| G5 async and iteration | 0.18 | 30.7x | 7.7x | 19.7x | 5.0x | 18.8x |
| G6 JSON | 0.07 | 3.0x | 1.2x | 2.2x | 1.0x | 2.1x |
| G7 Map/Set | 0.03 | 32.6x | 3.2x | 18.3x | 3.0x | 18.2x |
| **Weighted geometric mean** | | **16.2x** | **2.0x** | **9.5x** | **1.6x** | **9.2x** |
| Unweighted geometric mean (59 cases) | | 18.3x | 2.4x | 10.9x | 2.0x | 10.6x |
| Cases within 2x of C | | 4 | 32 | 7 | 37 | 7 |

**The measured suite cannot separate A from B.** Several of A's G3 and G4 gains come
from hoisting work whose operands never change. That speeds up the benchmark but not
code whose strings and records do change. B's extra value is in patterns the suite
under-measures:

- strings with changing operands and string building;
- escaping records with string fields;
- awaits that really suspend;
- JSON decoded straight into records;
- object size in RAM;
- a kernel-sized runtime.

### 3.2 Scorecard

Scores run from 1 to 5. The weights follow the user's priorities: performance first,
then RAM, then flash.

| Criterion | Weight | A | B | Basis |
|---|---:|---:|---:|---|
| Closeness to the C/C++ floor, real-application weighted | 0.35 | 3 | 4 | 2.0x against 1.6x (est.), and about equal at half effect. B also covers the under-measured patterns. A's limits section concedes 3–46x of C for async, iteration, escaping objects and typed JSON. |
| RAM | 0.15 | 3 | 4 | A: an 8–16 KiB pool and growth slack, while `Value` registers and `Rc` objects remain. B: 4–8x smaller objects and embedded frames (est.). |
| Flash | 0.05 | 3 | 3 | A: duplicated loops and inline sites, while the 199–326 KB runtime remains. B: −100–200 KB at the end (est.), but two backends and clones during migration. |
| Soundness and verifiability | 0.15 | 4 | 2.5 | A: runtime guards are the exactness proofs, with few new typed facts. B: checked declared types are sound, but derived drop elision in generated code risks use-after-free. Its mid-loop continuations conflict with the S1c rule against strict continuations in firmware. It also needs a second backend and an AGENTS.md rule change. |
| Effort and risk | 0.12 | 4 | 2 | A: 20 weeks, medium risk. B: 35–50 weeks, high risk. B's N4 spends 4–6 weeks for no measurable gain. |
| Simulator parity | 0.10 | 4 | 3 | A: both executors share the runtime paths it changes. B: parity holds by design, but the interpreter must model structs and ownership schedules, and adapters (`Value::Native`) duplicate objects. |
| Reuse of existing work | 0.08 | 5 | 3 | A extends the existing proofs. B retires about 25 proof modules at the end. |
| **Weighted total** | 1.00 | **3.53** | **3.31** | |

**Sensitivity.** If closeness weighs 0.50 (taken from effort and reuse), B ties or wins.

### 3.3 Verdict

**A wins the scorecard and supplies the first five stages:** better specified, measurable
sooner, lower risk. It cannot meet the user's goal alone: the runtime would stay the
owner of every non-scalar value.

**B is the right destination, but its route needs fixing.** Section 4 attacks A's first
five steps and corrects them, including B's corresponding stages.

**The final plan** (section 5) therefore has two parts:

- the corrected A core (NG1–NG4);
- B's representation route, rebuilt around one object model that the interpreter and
  native code share (NG5–NG10).

The rebuilt route has no second backend and no adapter copies. It adds no derived drop
elision until NG10.

## 4. Attacking the winning plan's first five steps

For each step: what could make it fail to deliver, or be unsound, and the fix adopted in
section 5.

### A1. Allocator (historical NG2 review)

[Revised D2](design/ng2-system-heap.md) retires the custom allocator design below.
The platform's standard allocator remains responsible for layout alignment.

**Failure modes:**

1. **Plain malloc cannot serve 8-aligned types.** A's fallback ("use plain malloc when
   the heap already guarantees 8-byte alignment") does not exist. TLSF guarantees 4
   bytes (section 2.4), and B's alternative, 4-byte-aligned storage types, is not
   practical: `Value` holds `f64`/`i64`, which are 8-aligned on Xtensa.
2. **A global allocator is shared by every Rust thread.** The proposed "owner-local
   pool without a lock" is unsound: frozen `Arc` blocks are freed by whichever thread
   drops them last, and workers allocate too. A per-class `portENTER_CRITICAL`
   section masks interrupts, as `multi_heap`'s own lock does. That lock shows up as
   183–313 masked cycles per op in the profile.
3. **Internal-RAM slabs contradict the memory policy of real applications.** The
   network overlay (256) and the threading overlay (0) deliberately push ordinary
   allocations to PSRAM to protect task stacks, Wi-Fi buffers and DMA. A pool that
   always draws from internal RAM would quietly change that policy.
4. **Doubling growth raises peak physical RAM** by up to the size of the table.

**Fixes:**

- **A `#[global_allocator]` used only in ESP-IDF builds.** It serves:
  - 8-aligned requests up to 256 B from size classes, with short per-class critical
    sections and slab refill outside the lock;
  - larger 8-aligned requests through a 4-byte offset header on `heap_caps_malloc`, so
    they can be resized with `realloc` and a 4-byte `memmove` when the offset parity
    changes;
  - 4-aligned requests through plain `malloc`/`realloc`, unchanged.
- **Placement.** Slabs follow the active `ALWAYSINTERNAL` policy of the image, with a
  builder-set internal budget (decision D2).
- **Growth.** Table and index growth double, with the exact `try_reserve_exact`
  fallback, and logical quota charges stay unchanged.
- **Measurement.** Report the extended suite under the network overlay as well as the
  default.

### A2. Integer loops (becomes NG1)

**Failure modes:**

1. **"The bound is an integer" fails in the benchmark's own loops.** `passes = count /
   ARRAY_SIZE` is fractional unless `count` is a multiple of 64, so array-index-read
   and buffer-index-read would never take the integer path.
2. **"One induction variable with step +1" misses the real loops:**
   - `index += step` and `at += CHUNK_BYTES` (Voice Assistant `sound.ts`, `voice.ts`);
   - counting down: `while (at >= 0)`;
   - conditional monotone counters: `while (i < n && bytes[i] === 0x20) i++` (Voice
     Assistant `live.ts`).
3. **Mid-loop transfers conflict with the S1c rule.** Per-element integer tests on
   `number[]` elements, and B's checked operations that continue in an f64 version,
   transfer state in the middle of a loop. AGENTS.md says to keep speculative reads
   and strict continuations out of firmware.
4. **Some loops gain less than projected.** Loops that pass the counter to a helper on
   every iteration (`map.get(i)`, `map.has(i)`) still convert to `double` (about 28
   cycles) per call. A's estimate of 242 → 71 cycles for map-has is too optimistic.
5. **Nested loops.** The profile shows that a loop nested in another loop keeps a
   `double` counter.
6. **Folding in `strictfp` widens the change.** Dropping `strictfp` touches every
   function's IR, and it first needs the constrained-intrinsic replacement, which is
   unrelated to integer loops.

**Fixes:**

- **Prove first, version second.** Emit a nest as integer code alone when the
  compile-time proof covers it. Only otherwise version the whole nest at the outermost
  preheader whose bounds are invariant. Extend the loop analysis in `aot/src/integer.rs`
  rather than writing a second one (section 6).
- **Accept** fractional finite bounds (compare against the exact ceiling or floor),
  invariant steps of either sign, monotone conditional counters, and `<`, `<=`, `>`,
  `>=` (`!==` only with a step of ±1 and an integral, reachable bound).
- **Never transfer in the middle of the loop.** The compile-time proof, or the entry
  guard where proof is insufficient, shows that no value the integer version computes
  can leave ±(2^53 − 1) or its machine width, so overflow is impossible inside the
  integer version.
- **Exclude for now:** loops whose bodies accumulate untyped `number[]` elements (NG7)
  or call managed helpers with the counter (NG7).
- **Move `strictfp`** to NG3.
- **Make loop coverage an NG1 acceptance item.** The builder reports proven, versioned
  and rejected loops across the 42 examples.

### A3. Polls and charges (becomes part of NG3)

**Failure modes:**

1. **Conflicting edits.** The parallel uncommitted work already stops storing the
   instruction count in console-less fixed firmware. A3's closed-form strip charges
   would duplicate it, or conflict in `runtime/src/execution.rs`.
2. **A quota-parity contract change.** Moving collector polls changes where a program
   near its quota fails. Parity holds because both executors move together, but the
   quota-parity tests must say so.

**Fixes:**

- **Polls.** Keep collector polls only at allocation-pressure boundaries, which AGENTS.md
  already states as the contract, and update the quota-parity expectations in the same
  change.
- **Charges.**
  - Where no count is readable: a countdown register for checkpoint cadence only.
  - Where a host can read the count (test mode, profiling, desktop): exact charges as
    today.
- **Order.** Land NG3 after the parallel `fixed-no-*` work is committed.

### A4. Typed helper ABI, discarded results, first-iteration reuse (split across NG3, NG5 and NG6)

**Failure modes:**

1. **First-iteration reuse speeds up only the benchmark.** Real applications compare
   changing strings (`message.type !== 'text'`, `track.kind === 'resource'`) and build
   changing ones.
2. **`memory(argmem: read)` is the wrong attribute.** String equality reads string
   bodies reached through context registers, not through its arguments.
3. **Position stores block hoisting.** Every helper call is preceded by a position
   store (`store i32 pc`), and that store prevents loop-invariant motion unless it is
   in its own alias scope.
4. **The discard destination is a bytecode operand change.** It needs the producer, the
   consumer, the spec and both type derivations (`compiler/types.mjs`, `verify.rs`).

**Fixes:**

- **NG3:**
  - a string-equality fast path (pointer, length and hash checks, interned literals)
    with a typed `i1` result and `memory(read)`/`nounwind`;
  - a separate `noalias` scope for the position record;
  - a typed `i64` clock.
- **NG5:** real string representations.
- **NG6:** the discard destination, together with the record typed-section change.

### A5. Typed numeric containers (becomes NG7, after records)

**Failure modes:**

1. **Map and Set are absent from the five applications** (weight 0.03). Five weeks here
   would serve the benchmark, not the applications.
2. **Large surface.** Runtime-kind widening touches the interpreter, frozen transfer,
   `JSON.stringify`, console printing, the collector and live cursors.

**Fix:** move collections after records and strings. Within NG7, do number-list element
kinds first: they make array loops integer-capable and help real applications. Do
Map/Set after.

### Changes to B's route, taken into NG5–NG10

| B element | Problem | Adopted form |
|---|---|---|
| N3 C prelude before any native object exists | AGENTS.md forbids exposing Rust managed-value layouts, so the prelude has nothing to inline yet. | Prelude arrives in NG5, together with a documented `repr(C)` object model (AOT ABI v10) shared by both executors. |
| N4 second backend with per-function eligibility | 4–6 weeks with no measurable gain. Any `Dyn` register makes a whole function ineligible, which is the same cliff B criticizes in the current proofs. | No second backend. New representations are added per value to the existing typed IR and emitter. |
| `Value::Native` adapter | Two representations of one object, with conversion at every boundary. | One object model: `Value` holds a pointer to the same `repr(C)` object that native code reads. |
| N5 structs plus Perceus-style drop elision together | A wrong elided drop is a use-after-free on the device. Structs also need string fields, which B builds later (E7). | Strings first (NG5). Records with inline reference counting on every copy and drop (NG6). Elision last (NG10), with AddressSanitizer and a shadow refcount. |
| D1 declared signatures replacing derived ones | Changes an AGENTS.md rule for no measured need. | Keep derivation, and revisit only if an NG6 case is blocked (decision D6). |
| f64 continuation inside integer code | Conflicts with the S1c firmware rule. | Proven integer loops with no second version. Where proof is insufficient, preheader selection between two native versions (decision D1, decided with conditions). |

## 5. The final plan

### 5.1 Gate rules for every stage

1. **Before changing code**, add the stage's new benchmark cases, their changing-input
   variants and the realistic workloads named in the stage, each with three ports
   (optimized C, C++ with `int` counters, C++ with `double` counters), and measure the
   three floors once.
2. **Control and candidate.** Build a control image from the parent commit, or with the
   stage's off switch, and a candidate image on the same day: main, extended and async
   speed images, `--console usb`, verified with `verify-firmware`.
3. **Run on COM46** under `out/com46.lock`:
   - 27 rounds, medians of rounds 2–26;
   - confirm `Board: ES3C28P`;
   - restore Display afterwards and confirm it by console snapshot.
4. **Acceptance:**
   - **Overall improvement decides.** For each suite (main, extended, async), compute the
     geometric mean of candidate/control medians and the round time. The stage's target
     suite must improve, and no suite may get worse overall.
   - **Per-case changes are judged by absolute size, not by percentage.** A case that
     moves by about 0.1 µs/op or less, or within its round-to-round noise, is
     acceptable even when the relative change is large (0.10 → 0.14 µs is fine). A
     large absolute regression must be explained and, unless it is the price of a
     larger measured gain, fixed before the stage lands.
   - **Frequent operations are judged on their own.** A suite-wide improvement must not
     conceal a significant regression in a frequently executed operation. These count
     as frequent:
     - the loop back edge with its checkpoint (empty-loop);
     - direct, method and closure calls;
     - field reads and writes;
     - array index reads and writes, push and pop;
     - string equality against literals;
     - buffer reads and clock reads;
     - ready awaits (async-short, async-steady);
     - in the realistic workloads: timer and event callback entry, binding updates and
       page switches.

     A regression in one of these beyond its noise and beyond about 0.1 µs/op is
     explained and fixed before the stage lands. A gain in other cases of the suite
     does not excuse it; only a larger measured gain in the same operation, or in a
     realistic workload that executes it, does.
   - every gated case below should meet its threshold, in inclusive cycles per
     operation; a missed threshold is reported with its cause, not hidden;
   - **Three references, reported separately.** Each stage report gives, per case and
     as a geometric mean per suite, the ratio to optimized C (plain C, or the stated
     variant), to C++ with `int` counters and to C++ with `double` counters, in separate
     columns. No result is summarized against only the most favourable reference.
   - **Changing inputs and realistic workloads.** Every stage also runs its cases with
     changing inputs (data, lengths, operands and keys that vary per iteration or per
     round, so that hoisting cannot hide the work), and the realistic workloads named in
     the stage. They are reported beside the synthetic cases. A synthetic gain that does
     not appear in them is reported as such. On the board, realistic workloads use only
     Display, Widgets, timers, Smart Hub, Music (muted, offline, public configuration)
     and Wi-Fi Server (offline). Loops from Voice Assistant and Echo Bot are ported into
     benchmark cases instead (rule 7).
   - **First use apart from sustained throughput.** The medians of rounds 2–26 measure
     sustained throughput. First use is reported separately, never folded into them:
     round 1 of every case, and, where a case has a distinct first use, the first call,
     the first checked access (candidate 3 in the roadmap) or the first await of a
     frame. A first-use regression is judged like any other per-case change.
   - **Priority order: execution speed, then RAM, then flash.** Flash, static internal
     RAM and muted Music's minimum free internal heap are recorded after every stage
     (the roadmap's board risk: measure Music's internal RAM after every stage). A RAM
     or flash cost is accepted for a measured speed gain only when it is recorded with
     its size. A flash saving never justifies a speed or RAM regression.
5. **Instruction counts.** After every stage that changes native code,
   `metrics.instructions` equals the interpreter's wherever a host can read it:
   test-mode and profiling firmware, desktop AOT and the interpreter itself. The
   in-progress S2d work (size-audit M2.3, `fixed-no-instruction-count`) lets production
   firmware omit accounting; there the checks are checkpoint cadence (every loop, at
   most 256 instructions apart) and bounded observation of cancellation and watchdog
   expiry.
6. **Tests.** Run only the focused tests listed, with `UVM_REQUIRE_LLVM=1` and one
   AOT-heavy suite at a time. The full `npm.cmd test` and `cargo test --workspace` run
   once, in NG10. The user ordered this single full run for the NG sequence. It departs
   from the AGENTS.md sentence "Run `npm test` and `cargo test --workspace` for changes
   crossing the compiler/runtime boundary", which NG5 (AOT ABI v10) and NG6 (UVM40,
   verifier and `compiler/types.mjs`) would otherwise trigger. NG1's AGENTS.md update
   amends that sentence to name the single end-of-sequence run for staged native work,
   so the deviation is recorded where contributors read the rule.
7. **Never** run Voice Assistant or Echo Bot on the board, or the Voice Assistant
   simulator. Compile-only checks of Voice Assistant use the public configuration
   templates.
8. **Record keeping.** Record each stage in [changes.md](changes.md) and the stage table
   in [roadmap.md](roadmap.md) when it lands. Update AGENTS.md and the specifications in
   the same change when a stage changes a rule or a format. The stages known to need
   such changes (NG1, NG3, NG5, NG6, NG10) list them under **AGENTS.md and
   specifications**; any other stage that turns out to change a stated rule does the
   same.
9. **Traceability.** Each stage also carries every row that the roadmap's
   [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) assigns to it,
   whether or not its section below names the row. The stage is not done until those
   rows are checked.

Thresholds are gates, in cycles. Expected values (est.) are in brackets. Each stage
table lists the three floors from section 2.2 and the gate's ratio to each. For new
cases the three ports come first (rule 1), and the C++ ratios are reported when
measured.

### NG1. Integer loop nests (AOT only)

Detailed brief in [section 6](#6-stage-ng1-implementation-brief). Implemented; see the
[measured results](#ng1-measured-results-com8-2026-12-14) below and the NG1 entry in
[changes.md](changes.md#ng1-integer-loop-nests).

- **Removes:** SF in counted loops, and part of LL (binary64 values in register pairs).
- **Contents:** each nest is classified (section 6.1), preferring compile-time proof:
  - **proven nests** are emitted once, as integer code, with no guard and no binary64
    copy. This extends the existing range proofs in `aot/src/integer.rs`;
  - **guarded nests**, only where a fact is unknown until run time (for example the
    integrality of a `number` parameter): the preheader guard selects an integer
    version of the whole nest, and the existing binary64 loop stays byte-identical as
    the fallback. Both versions are native code of the registration: the fallback in
    its body, the integer version inline there or in an internal `fastcc` function
    called only from that body (decision D1, 6.4);
  - **rejected nests** keep the binary64 loop, and the builder reports the first reason;
  - exits convert to binary64 exactly.
- **No change to:** the package format, the typed IR, the verifier or the interpreter.
- **AGENTS.md and specifications:** a new "Integer loop versions" section in
  `docs/spec/aot-abi-v9.md`. In AGENTS.md, the S1c sentence "Fixed builds emit one
  function body per registration" and the fixed AOT paragraph (which lists the only
  internal functions fixed code may emit, the per-instruction strict copies) must name
  the guarded integer version as a permitted internal native function that is not a
  strict continuation. The same update amends the full-test sentence (gate rule 6).

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| empty-loop | 13.1 | 89.0 | 148 | 156 | ≤ 26 [~21] | 2.0x | 0.29x | 0.18x |
| closure-call | 13.1 | 89.0 | 147 | 157 | ≤ 26 [~22] | 2.0x | 0.29x | 0.18x |
| direct-call, method-call | 12.1 | 149 | 210 | 172 | ≤ 30 [~25] | 2.5x | 0.20x | 0.14x |
| class-field-read, object-field-read | 12.1 | 59.4, 58.3 | 149 | 169, 160 | ≤ 30 [~17–23] | 2.5x | 0.51x | 0.20x |
| class-field-write | 12.1 | 91.0 | 147 | 173 | ≤ 48 [~31] | 4.0x | 0.53x | 0.33x |
| buffer-index-read | 3.0 | 91.1 | 182 | 136 | ≤ 24 [~21] | 8.0x | 0.26x | 0.13x |
| buffer-readInt16LE | 15.1 | 136 | 228 | 174 | ≤ 36 [~25] | 2.4x | 0.26x | 0.16x |
| string-switch-6 | 25.1 | 288 | 336 | 184 | ≤ 50 [~42] | 2.0x | 0.17x | 0.15x |
| main:map-get | 16.1 | 220 | 309 | 162 | ≤ 32 [~26] | 2.0x | 0.15x | 0.10x |
| class-allocation, json-typed (main) | 12.1, 13.1 | 1,670, 16,645 | 1,714, 16,700 | 156, 168 | ≤ 30 [~21–29] | 2.5x, 2.3x | 0.02x, < 0.01x | 0.02x, < 0.01x |
| class-local-read | 8.0 | 193 | 166 | 109 | ≤ 16 [~12] | 2.0x | 0.08x | 0.10x |
| new: byte scan; stepped Int16 sum; PCM level over changing data | C ports | C++ (int) ports | C++ (double) ports | – | ≤ 3x their C ports | 3.0x | report | report |

- **Also required:**
  - overall improvement under the gate rules (no suite worse overall; per-case
    changes judged by absolute size; no frequent operation regressed);
  - application flash growth recorded per image. Growth above 2% is a
    report-and-justify threshold, not a cap: it is accepted when the record shows the
    speed gain that pays for it (gate rule 4, priority order), and otherwise the
    duplicated nests behind it are reduced;
  - the builder's loop-coverage report for 42 examples, counting proven, guarded and
    rejected nests and the duplicated bytes of each guarded nest;
  - the proof-obligation tests of section 6.7;
  - instruction counts equal to the interpreter's wherever a host can read them
    (gate rule 5);
  - the AGENTS.md and ABI-document changes listed above, in the same change;
  - worker stacks rechecked (the roadmap's depth, poll and stack-planning constraint).
- **Realistic workloads (changing inputs):**
  - a PCM level loop (the first loop of Voice Assistant's `level()`: `readInt16LE`
    samples summed over a window whose step depends on the length) over sample buffers
    whose contents and lengths change every iteration, ported into the benchmark;
  - the byte scan over messages whose runs of spaces change every iteration;
  - the stepped sum with a start offset and step that change every round;
  - Music (muted, offline) and Widgets page switching, which must not regress. Music's
    drawing loops already use `i32`/`f32` kinds and must stay unversioned.
- **Expected effect (est.):** geometric mean 18.3x → 11.6x; cases within 2x of C 4 → 13.
- **RAM:** none expected beyond small native frames. Recheck worker stacks.
- **Simulator parity:** interpreter results are unchanged by construction. Typed
  comparisons check equality.
- **Effort:** 2.5–3 weeks.
- **Risk:** medium (edge cases at −0, NaN and 2^53; trip counts and exit values; flash
  growth).

#### NG1 measured results (COM8, 2026-12-14)

Board A/B of the speed images, control (`--integer-loops off`) against candidate from
the same commit, on the generic reference board on COM8 (`uvm-esp32s3-reference`, same
chip and clock; its control agrees with the ES3C28P medians of section 2.2 within 0.5%
per suite). See the [ES3C28P confirmation and cost adjustment](design/wave1-es3c28p.md#ng1-alone). Medians of rounds 2–26,
inclusive cycles per operation; full tables in [changes.md](changes.md#ng1-integer-loop-nests).

| Case | Gate | Control | Candidate | Result | Cause of a miss |
|---|---:|---:|---:|---|---|
| empty-loop | ≤ 26 | 156 | 25.2 | met | |
| closure-call | ≤ 26 | 157 | 26.4 | missed by 0.4 | the call adds 1.2 cycles to the empty loop |
| direct-call, method-call | ≤ 30 | 172, 172 | 25.4, 25.4 | met | |
| class-field-read | ≤ 30 | 169 | 169 | missed | nest rejected: the field value keeps the sum in binary64 |
| object-field-read | ≤ 30 | 160 | 23.0 | met | |
| class-field-write | ≤ 48 | 173 | 73.9 | missed | `__floatunsidf` per store into the binary64 field; checkpoint every ~15 iterations |
| buffer-index-read | ≤ 24 | 136 | 62.2 | missed | native byte load, but two position stores, the charge counter and a 64-bit sum per byte (NG3) |
| buffer-readInt16LE | ≤ 36 | 174 | 34.6 | met | |
| string-switch-6 | ≤ 50 | 184 | 44.9 | met | |
| main:map-get | ≤ 32 | 162 | 162 | missed | nest rejected: the `map.get` result keeps the sum in binary64 |
| class-allocation, json-typed (main) | ≤ 30 | 156, 168 | 27.1, 29.0 | met | |
| class-local-read | ≤ 16 | 109 | 34.8 | missed | the body folds to a closed form; a checkpoint call about every 9 iterations remains (NG3) |
| byte scan; stepped Int16 sum; PCM level | ≤ 3x C | 344x, 128x, 35.5x C | 326x, 121x, 35.1x C | missed | per-element `uvm_aot_set_number` and `uvm_aot_buffer_get_scalar` in the integer copies; the `level()` loops are rejected (dynamic induction) |

- **Overall:** geomean candidate / control 0.447 (main, 25 cases), 0.954 (extended, 34;
  0.955 in a reverse-order repeat), 0.996 (async, 3; identical code). No case regressed
  beyond noise and 0.1 µs, and no frequent operation regressed. The main round time
  rises from 1,660 to 1,977 ms only because `measure()` gives faster cases larger
  batches; the extended round falls from 101.4 to 100.6 ms.
- **The 59 cases against the section 2.2 floors:** C 18.3x → 12.7x (estimate 11.6x),
  within 2x of C 4 → 7 (estimate 13), C++ (`int`) 1.40x → 0.97x, C++ (`double`) 1.09x →
  0.75x. With floors measured again on COM8: 17.1x → 11.9x.
- **Flash and RAM:** main +12,272 B (+1.57%), extended +368 B, async 0; static RAM
  unchanged; worker stacks of the Thread example unchanged.
- **Coverage (42 examples):** 4 proven, 24 guarded, 211 rejected, 550 duplicated
  instructions. Voice Assistant's `level()` loops and `stringValue` loops are rejected
  (dynamic induction), so 6.8 item 6 is not met.
- **Not done:** Music and Widgets workloads (no display or audio on COM8), the ES3C28P
  run, and the AGENTS.md amendment, which is left to the lead.

### NG2. Allocator and table growth (runtime and platform; parallel with NG1)

> **Historical allocator proposal.** [Revised D2](design/ng2-system-heap.md) retires
> the allocator changes, pool budgets and pool-specific gates in this section.
> The collection size, timing, failure and memory checks still apply.

- **Removes:** about 80% of AL, and the realloc and `memcpy` part of the Map/Set insert
  helpers.
- **Contents:**
  - the ESP-IDF global allocator from section 4 (A1 fixes). It routes each request by
    its `Layout` alignment:
    - **at most 4 bytes** (byte buffers, strings, `u32` and pointer vectors): plain
      `malloc`/`realloc`/`free`, unchanged, with no header and no pool, because TLSF
      already guarantees 4 bytes;
    - **8 bytes** (`Value`, table entries, typed-heap words, `f64`/`i64` payloads): the
      size classes up to 256 B, and the offset header above that;
    - **above 8 bytes:** the existing aligned path.

    Release and resize route by the same layout, so no block needs a tag;
  - geometric growth of `Table` entries and index, which must preserve:
    - **logical quotas:** charges stay those of today, computed from the logical
      contents, never from capacity;
    - **allocation-failure semantics:** a doubled request that fails is retried at the
      exact size (`try_reserve_exact`) before any failure is reported, so a program
      that fits today still fits, and a real failure keeps today's kind, diagnostic and
      PC;
    - **physical RAM limits:** the slack of a doubled table and the transient
      old-plus-new peak while it moves are measured, and for large tables the doubling
      step is capped (the cap is set with D2) so that the peak stays within the heap
      available to the image;
  - typed-heap blocks through the pool;
  - host unit tests and a multi-thread stress test for the allocator.
- **Parallel task.** A dynamic sampling profile of Music (muted, offline, public
  configuration) and Smart Hub page switching, using the existing sampler, to replace
  the static weights in section 2.5.

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| map-set-256 | 149 | 1,456 | 1,505 | 2,826 | ≤ 2,160 [~2,020] | 14.5x | 1.48x | 1.44x |
| set-add-256 | 116 | 1,416 | 1,511 | 2,003 | ≤ 1,440 [~1,230] | 12.4x | 1.02x | 0.95x |
| map-set-8 | 404 | 1,443 | 1,767 | 6,600 | ≤ 6,000 [~5,860] | 14.9x | 4.16x | 3.40x |
| class-escaping-store | 807 (malloc) | 941 | 1,004 | 2,026 | ≤ 1,850 [~1,780] | 2.3x | 1.97x | 1.84x |
| json-parse-128B | 3,789 | 17,216 | 17,205 | 8,104 | ≤ 7,300 [~6,500] | 1.9x | 0.42x | 0.42x |
| json-parse-1024B | 12,686 | 38,722 | 38,720 | 11,985 | ≤ 11,000 [~10,500] | 0.87x | 0.28x | 0.28x |

- **Also required:**
  - in a profile rerun, the allocator share of map-set-256 is ≤ 12% (measured today:
    28%);
  - no suite worse overall under the gate rules, and no frequent operation regressed;
  - muted Music's minimum free internal heap is no lower than the control minus the
    pool's internal budget.
- **Validation gates:**
  - **cross-thread allocation and release:** a worker allocates and the owner frees,
    and the reverse (frozen `Arc` blocks are released by whichever thread drops them
    last), on both cores, on the board and in the host stress test;
  - **PSRAM placement:** in the network (`ALWAYSINTERNAL=256`) and threading (`0`)
    images, blocks land in the same memory as in the control, checked per capability
    with `heap_caps_get_info`, and slabs follow the image's policy (D2);
  - **fragmentation:** after a churn workload (Smart Hub page switching, Map/Set fill
    and clear with changing sizes), the free internal heap and the largest free
    internal block are no worse than the control's;
  - **long-running stability:** a soak of at least one hour (proposed; Smart Hub page
    switching, then Music muted and offline) shows no downward trend in minimum free
    internal heap, largest free block or free PSRAM, and no allocation failure.
- **Realistic workloads (changing inputs):** Map/Set fill with key sets and sizes that
  change every round; Smart Hub and Widgets page switching; Music muted and offline;
  JSON parsing of recorded real payloads (service responses captured once and replayed
  by the benchmark, with sizes and key orders that change per iteration).
- **Simulator parity:** desktop keeps the system allocator, and logical quotas are
  unchanged.
- **Decision D2.** Decided by the user on 2026-12-14, with these conditions:
  1. **Budget.** At most 16 KiB of internal RAM for all pools together, shared across every size class and thread. Slabs are allocated lazily, with no upfront reservation, and completely unused slabs are reclaimed under memory pressure.
  2. **Placement.** Slabs follow the image's existing memory placement policy and preserve the internal-RAM reserves for task stacks, Wi-Fi and DMA. Threading builds keep preferring PSRAM.
  3. **Growth.** Entry tables grow 2x until they reach 32 KiB, then preferably 1.5x, subject to available memory and the transient old-plus-new peak. When that fails, growth falls back to the exact required capacity. Hash indexes stay power-of-two.
  4. **Quotas and failures.** Allocation-failure behaviour and logical memory quotas are preserved. `Table::storage_bytes()` today charges the allocated capacity, so geometric growth must not change what it charges.
  5. **Configuration.** The pool budget is a build-time setting, so boards with other internal-RAM and PSRAM sizes can choose their own.
  6. **Validation.** Cross-thread release, fragmentation, allocation latency and memory stability are verified, including constrained-memory tests for targets with 2 MiB of PSRAM.
  
  The priority stays speed, then RAM, then flash.
- **Effort:** 2 weeks.
- **Risk:** medium.

### NG3. Kernel-path trims and codegen hygiene (runtime and AOT; after the parallel `fixed-no-*` work, size-audit M2.1–M2.3 and M2.5, lands)

- **Removes:** QG, BX, PA and LL; part of HC.
- **Contents:**
  - collector polls only at allocation-pressure boundaries (remove them from
    `read_clock`, cursor steps and ready awaits);
  - `retained_storage_bound` only when string storage can change;
  - a balanced push/pop room check once per loop, when the loop body's verified effects
    allow it;
  - a checkpoint-cadence countdown where no count is readable;
  - `clock_us` returning `i64`, with integer clock differences in NG1 loops;
  - the string-equality fast path with a typed `i1` entry;
  - replace the constrained FP intrinsics with plain operations, then drop `strictfp`
    (decision D3);
  - `cold`/`noinline` trap blocks;
  - a `noalias` scope for the position record;
  - size-audit M1.1 for scalars: proven scalars stay in native locals, and moves,
    constants and scalar writes stop calling managed-register helpers (borrowed
    references follow in NG6);
  - size-audit M1.3: the AOT calls each value-operation selector's entry point
    directly, keeping operand checks and error order;
  - size-audit M1.4 (optional, measured first), together with the alias scope: no PC
    store before a helper that can neither trap nor read the PC.
- **AGENTS.md and specifications:** M1.4 changes the AGENTS.md rule that fast code
  stores the PC "before every effectful helper"; amend it, and the position-record
  section of `docs/spec/aot-abi-v9.md`, to the helpers that can trap or read the PC.
  Moving collector polls keeps the stated contract (allocation-pressure boundaries);
  update the quota-parity expectations.

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| array-push-pop | 18.1 | 106 | 166 | 316 | ≤ 60 [~34] | 3.3x | 0.57x | 0.36x |
| clock-read | 214 | 341 | 402 | 704 | ≤ 330 [~296] | 1.54x | 0.97x | 0.82x |
| string-equals | 18.1 | 156 | 212 | 453 | ≤ 90 [~34] | 5.0x | 0.58x | 0.42x |
| generator-for-of | 8.0 | 94.4 | 149 | 45.1 | ≤ 36 [~33] | 4.5x | 0.38x | 0.24x |
| map-for-of-256 | 6.1 | 120 | 120 | 701 | ≤ 530 [~480] | 87x | 4.42x | 4.42x |
| async-steady | 65.1 | 1,794 | 1,851 | 654 | ≤ 590 [~578] | 9.1x | 0.33x | 0.32x |

- **Also required:**
  - f32 rounding and NaN-payload tests pass without `strictfp`;
  - no suite worse overall under the gate rules, and no frequent operation regressed;
  - **instruction-count parity with accounting enabled.** The in-progress S2d work
    (M2.3) lets production firmware omit accounting, so test-mode and profiling
    firmware and desktop AOT must report the interpreter's `metrics.instructions` on
    the three suites and on the typed comparison tests (`compareTyped`). The countdown
    build is checked for checkpoint cadence and bounded cancellation instead (gate
    rule 5). This check first runs in the S2d merge gate (below) and is repeated here,
    because NG3 changes charges and checkpoints again;
  - **the inline control-flag loads in `runtime/src/system.rs`.** The S2d M2.2 change
    combines cancellation and watchdog expiry in one word that checkpoints read with a
    single `l32i` plus `memw` (`acquire_word`), while writers keep atomic
    read-modify-write operations. These board checks are part of the S2d merge gate
    that lands M2.2, and are repeated here after NG3's checkpoint changes:
    - dual-core cancellation: the other core cancels at random points while the owner
      runs checkpointed loops. Every cancellation is observed within the bounded
      checkpoint distance, and none is spurious;
    - watchdog expiry, alone and racing a cancellation: expiry takes precedence, and
      neither flag is lost;
    - worker failure: a fatal worker failure reaches the owner and stops it as today;
    - PSRAM workloads: the control word in PSRAM (threading image) and in internal RAM,
      under concurrent PSRAM-heavy traffic.
- **Realistic workloads (changing inputs):** string equality with changing operands
  (message-type dispatch over varying messages), a timing loop of clock reads, push
  and pop with changing lengths, and Widgets page switching.
- **Simulator parity:** the runtime poll placement is shared, so both executors move
  together. Update the quota-parity expectations.
- **Effort:** 1.5–2 weeks.
- **Risk:** medium.

### NG4. Async ready paths (runtime and a small compiler fact)

- **Removes:** most of IT for awaits that do not really suspend.
- **Contents:**
  - **Inline continuation.** Microtask ordering is observable, so an empty microtask
    queue alone does not prove that removing an asynchronous boundary is safe. A ready
    await may continue inline only where the compiler fact and the runtime together
    prove that no other job can observe the difference:
    - **nothing runs after the suspension point in the current job.** Either the frame
      is host-rooted (entered from a timer or owner job, with its Promise dropped or
      awaited only by the host), or it is a resumed callee whose completion is its last
      action and whose Promise has exactly one reaction, the awaiting caller;
    - **ordering against every job.** No job is queued ahead of the continuation, and
      none can be enqueued before it would have run, including reactions that other
      code registers on the same Promise;
    - **no host event in between.** No timer, animation frame, native completion, wait
      retry or host-turn boundary that the scheduler would deliver before the
      continuation;
    - **completion order.** `finally` blocks, iterator close and rejections complete in
      the same order as with the boundary;
    - **cancellation.** Cancellation, reset, disposal and watchdog expiry are observed
      at the same point, with the same instruction charges.

    Where any part is not proven, the boundary stays.
  - **Bookkeeping.** Per-await `clock.get`, private-wait registration, collector poll,
    storage bound and `between_jobs` move to checkpoint cadence. The 20 ms IDLE rule
    is kept.
  - **Private `next()`.** One that provably never awaits is inlined, with `done` and
    `value` kept as scalars.
  - **IRAM.** Measure placing the await and scheduler hot path in IRAM, within a budget
    (decision D4).
- **New controls:**
  - the latency of a timer-rooted async handler's first await (first use, reported
    apart from the steady state; gate rule 4);
  - the round trip of one native-completion await (recorded, not gated).

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| async-first | 69 | 1,872 | 1,898 | 21,120 | ≤ 5,000 [~2,400] | 72x | 2.67x | 2.63x |
| async-short | 69.6 | 2,005 | 2,063 | 1,185 | ≤ 500 [~380] | 7.2x | 0.25x | 0.24x |
| async-steady | 65.1 | 1,794 | 1,851 | 654 | ≤ 300 [~214] | 4.6x | 0.17x | 0.16x |
| async-for-await | 86.2 | 2,091 | 2,101 | 7,935 | ≤ 2,000 [~1,250] | 23x | 0.96x | 0.95x |

- **Also required:**
  - a 10-minute IDLE-watchdog soak with no trigger;
  - microtask-order traces identical to Node on the async suites, and on new traces
    that mix ready awaits with queued `.then` chains, timers due at the same time,
    native completions, and `finally` or `for await` with `break`;
  - reset in mid-stream clean;
  - instruction counts equal to the interpreter's wherever a host can read them
    (gate rule 5).
- **Realistic workloads (changing inputs):** Smart Hub page switching and the timers
  example (handlers with ready and really suspending awaits), Widgets event callbacks
  that await, Music muted and offline (queue latency and audio underruns, the async
  half of the roadmap's candidate 2), and the roadmap's paired control with
  alternating ready awaits (candidate 4).
- **Simulator parity:** the scheduler is shared.
- **Effort:** 3 weeks.
- **Risk:** high (microtask order, `finally`, iterator close, cancellation).

### Rules for NG5–NG10

These apply to every representation stage.

- **The native object ABI leads.** NG5 documents the object model (AOT ABI v10), and
  native code reads it directly. Firmware performance is not constrained by interpreter
  implementation details: where an interpreter convenience conflicts with the native
  layout, the interpreter adapts to the ABI, never the reverse. The interpreter stays
  the reference for semantics, not for representation.
- **Guarded or managed execution is never the permanent solution for a statically
  provable operation.** A guard or a managed fallback is acceptable only for a fact that
  run time alone can decide. Where the verifier could prove an operation but a stage
  still emits a guard or a managed call, the builder report lists the site as a gap,
  and a named later stage removes it.
- **Preserved gates.** Each stage keeps passing, on its own object model:
  - **the original S2a/S3a escaping-record fixture,** unchanged, from the roadmap's
    "First change together for S2a and S3a" ([completion checklist](roadmap.md#completion-checklist-for-s2a-to-s5)):
    a mixed numeric and string record that escapes a private helper, with its alias,
    base-typed selection, inherited method, real override, `super`, throw through
    `finally`, catching caller and negative cases (intervening mutation, reentrant
    callback). Its assertions stay: identity, one evaluation of each accessor, release
    order, quota traps, failure PC and instruction charges. Its step 1 (the test and
    its current-IR baseline, with no lowering change) must land before NG5 starts, so
    that it gates every stage from NG5; NG6 then passes it with native records (steps
    2–4);
  - **inherited dispatch:** inherited methods, real overrides, `super`, decorators and
    class-ID `instanceof` ranges;
  - **exceptional cleanup:** every owned reference released exactly once on normal,
    throw and panic exits, with panics still bypassing application `catch` and
    `finally`;
  - **ownership proofs:** the existing S3a borrowed arguments, partial transfers and
    returned owners across aliases, branch joins and exceptional exits, with
    AddressSanitizer and the host teardown checks.
- **Remaining original requirements, each with a stage:**

| Requirement (roadmap S3b and S5) | Stage |
|---|---|
| S3b typed callback shims: typed ABI2 entry shims for timer, GPIO, UI, data and Promise callbacks | NG6, where callbacks enter closure records without `Value` boxing. Promise callbacks finish in NG8. |
| S3b mutable capture specialization: multiple captures, shared mutable cells and escaping closures, checked for per-iteration captures, nested invocation, suspension, reset and disposal | NG6 (cells as records) |
| S5 stack allocation for addressable nonescaping records | NG6, once records have fixed layouts. The worker stack planner changes in the same change. |
| S5 immutable startup tables: composite constant tables, and the remaining fixed widget, binding, resource and import metadata, with generated statics instead of fixed-image parsing | NG5 for constant tables of immortal objects; NG10 for the remaining metadata and the generated statics |
| S5 host panic mapping (broader host panic symbols) | NG10, with the final link audit. The S2d release-profile item M6.2 (no location detail) is related and waits for the user's decision. |

### NG5. One object model (AOT ABI v10) and native strings

- **Removes:** the string parts of HC and ST, and the boxing of string operands.
- **Contents:**
  - **Object model.** Kernel objects get a documented `repr(C)` header: `u32` refcount
    with an immortal bit, `u16` kind or class, `u16` flags. Static asserts sit on both
    the Rust and the generated side. The interpreter and native code use the same
    objects, and `Value` holds a pointer to them. The layout is chosen for native code;
    the interpreter adapts to it ([rules](#rules-for-ng5ng10)).
  - **Strings.** Length, UTF-16 units, hash and UTF-8 bytes. Literals become immortal
    flash statics and are never copied.
  - **Literal-union ordinals** (S5, `StrEnum`). Closed unions of string literals are
    represented by ordinals where no string value is observed, extending today's
    private literal choices.
  - **Composite constant tables** (S5). Constant arrays and records of immortal objects
    live in flash.
  - **Prelude.** A small C file compiled to bitcode by the same LLVM 20 and linked into
    the generated module before one `-O2` pass. It holds the inline fast paths:
    reference counting, string equality and hashing. Allocation uses the platform heap.
  - **Concatenation and formatting.** Exact-size concatenation. In-place append when
    the refcount is 1, a run-time check that needs no proof. An integer formatting
    fast path.
- **New controls:**
  - equality with changing operands;
  - a string builder (`s +=` in a loop);
  - integer formatting into a label;
  - each with C, C++ (`int`) and C++ (`double`) ports.

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| string-equals | 18.1 | 156 | 212 | 453 | ≤ 40 [~20] | 2.2x | 0.26x | 0.19x |
| string-concat | 12.1 (C+forced 89.5) | 480 | 540 | 661 | ≤ 120 [~30–120] | 1.34x of C+forced | 0.25x | 0.22x |
| new controls | C ports | C++ (int) ports | C++ (double) ports | – | ≤ 2.5x their C ports | 2.5x | report | report |

- **Also required:** no suite worse overall under the gate rules, and no frequent
  operation regressed; the flash change is reported.
- **Realistic workloads (changing inputs):** message-type comparisons over varying
  messages, labels formatted from changing numbers, and Smart Hub and Widgets page
  switching (label and binding updates).
- **Decision:** D5.
- **AGENTS.md and specifications:** a new `docs/spec/aot-abi-v10.md`. AGENTS.md
  describes typed native generation as AOT ABI v9 (the S1c sentence, and "Rebuild
  native output with the matching runtime for ABI v8 or typed ABI v9") and forbids
  exposing Rust managed-value layouts to generated code; both change, the second only
  as decision D5 allows.
- **Simulator parity:** one representation serves both executors.
- **Effort:** 4 weeks.
- **Risk:** medium (UTF-16 semantics, ABI drift between the prelude and Rust).

### NG6. Native records

- **Removes:** HC for object and property helpers, AL (one allocation per object), BX
  per field, and QG through inline quota counters.
- **Contents:**
  - **Types.** Classes, object literals, interface layout families, module statics and
    `Error` get `repr(C)` records on the NG5 object model, including escaping mixed,
    optional, private and traced fields.
  - **Fields.** Fixed offsets. Scalar fields are unboxed. Reference and string fields
    are pointers.
  - **References.** Inline reference counting on every copy and drop, with no elision.
    Borrowed references stay in native locals (size-audit M1.1, reference part).
  - **Calls.** The native argument and return convention (size-audit M1.2: direct
    `fastcc` calls with +0 borrowed parameters instead of `prepare_call` and
    `finish_call`), carried across branch joins.
  - **Dispatch.** Class-ID ranges for `instanceof`. The existing class planners,
    generalized, choose dispatch. Open receiver sets dispatch through native virtual or
    interface slots where valid, and through writable entries, including writable
    decorated dispatch tables, where decorators require them.
  - **Typed IR.** A `Rep::Record(descriptor)`, derived independently in
    `compiler/types.mjs` and `runtime/src/typed/verify.rs`. A UVM40 typed section
    carries record types. Also the discard destination from A4.
  - **Fallback.** Families with dynamic keys, `delete`, enumeration or incomplete
    type-flow stay on `record_dict`/`Value`, and the builder report lists any site that
    a proof could have covered ([rules](#rules-for-ng5ng10)).
  - **The original S2a/S3a escaping mixed-record fixture** is this stage's parity test,
    unchanged (section 8).
  - **Callbacks and captures (S3b).** Closures and cells become records. Typed ABI2
    entry shims for timer, GPIO, UI and data callbacks enter them without `Value`
    boxing. Multiple captures, shared mutable cells and escaping closures are
    specialized, with per-iteration captures, nested invocation, suspension, reset and
    disposal checked. Mutable capture specialization follows the Music queue-latency
    and underrun check below (the roadmap's candidate 2).
  - **Stack allocation (S5).** Addressable records that provably do not escape live in
    the native frame, and the worker stack planner counts them.
- **AGENTS.md and specifications:** the UVM40 typed section needs a new
  `docs/spec/package-v39.md`, a `CURRENT_PACKAGE_VERSION` change and the AGENTS.md
  sentences that pin UVM38 (the S1c paragraph and "The CLI and benchmarks use
  `CURRENT_PACKAGE_VERSION` (UVM38)"). The record rules and the M1.2 calling convention
  go into the AOT ABI v10 document.
- **New controls:**
  - an escaping record with a string field and a nested record;
  - dispatch through an interface with three implementors;
  - bytes per object for a class with three `number` fields.

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| class-escaping-store | 807 malloc / 22.5 pool | 941 | 1,004 | 2,026 | ≤ 400 [~150–250] | 0.50x malloc (18x pool) | 0.43x | 0.40x |
| class-local-read | 8.0 | 193 | 166 | 109 | ≤ 10 | 1.25x | 0.05x | 0.06x |
| new escaping record | C malloc port | C++ (int) port | C++ (double) port | – | ≤ 2x the C port | 2.0x | report | report |
| new interface dispatch | C function-pointer port | C++ (int) virtual port | C++ (double) virtual port | – | ≤ 1.5x the C++ (double) virtual port | report | report | 1.5x |
| object size, 3-`number` class | – | – | – | measure | ≤ 32 B | | | |

- **Also required:**
  - Music and Widgets behave correctly;
  - muted Music's minimum free internal heap is not lower than the control;
  - the preserved gates in the [rules](#rules-for-ng5ng10) pass on the record object
    model;
  - AddressSanitizer coverage extended beyond the five generated loads to Rust-side
    record storage and teardown, with the host teardown checks;
  - Rust instrumentation and per-thread stack measurements with records;
  - depth, polls and worker stack planning rechecked; opcode 55 still charged once
    because it cannot reenter (reentry needs a matching stack-graph change);
  - no suite worse overall, and no frequent operation regressed.
- **Realistic workloads (changing inputs):** an escaping record whose field values
  change every iteration; interface dispatch whose receiver alternates between
  implementations; Music's private factory views during muted, offline playback (queue
  latency and audio underruns); Widgets and Smart Hub state updates and page switching.
- **Decision:** D6.
- **Effort:** 6 weeks, plus about 2–3 weeks for the assigned S3b and S5 items (est.).
- **Risk:** high (enumeration order, decorators, inheritance with `super`, frozen
  transfer).

### NG7. Typed arrays, Map and Set

- **Removes:** the collection parts of HC, IT (cursor helpers), CK, AL and BX.
- **Contents, first:** number-list element kinds (`Int32` → `F64` → reference), with
  one-way in-place widening behind a guard, after the UVM34 packed-record precedent.
  Indexing, `for...of`, push and pop become native. Integer loops over arrays then
  become possible in NG1's versioning.
- **Contents, then:** compact insertion-ordered Map and Set tables specialized by key
  and value kind:
  - native `for...of`, guarded by a mutation version checked against the body's
    effects;
  - pre-sizing from trip counts;
  - logical charges unchanged.

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| array-index-read | 3.0 | 57.9 | 151 | 84 | ≤ 9 | 3.0x | 0.16x | 0.06x |
| array-index-write | 2.1 | 92.3 | 155 | 137 | ≤ 8.4 | 4.0x | 0.09x | 0.05x |
| array-for-of | 3.0 | 57.9 | 59.3 | 103 | ≤ 12 | 4.0x | 0.21x | 0.20x |
| array-push-pop | 18.1 | 106 | 166 | 316 | ≤ 36 | 2.0x | 0.34x | 0.22x |
| array-map-inclusive | 9.4 | 178 | 178 | 430 | ≤ 94 | 10x | 0.53x | 0.53x |
| map-set-256 / set-add-256 | 149 / 116 | 1,456 / 1,416 | 1,505 / 1,511 | 2,826 / 2,003 | ≤ 450 / ≤ 350 | 3.0x | 0.31x / 0.25x | 0.30x / 0.23x |
| map-set-8 / set-add-8 | 404 / 268 | 1,443 / 1,510 | 1,767 / 1,697 | 6,600 / 4,770 | ≤ 1,620 / ≤ 1,340 | 4.0x / 5.0x | 1.12x / 0.89x | 0.92x / 0.79x |
| map-get-256, map-has-256, set-has-256 | 20.1, 16.3, 17.3 | 350, 345, 324 | 433, 428, 419 | 260, 242, 248 | ≤ 2.5x C | 2.5x | 0.14x, 0.12x, 0.13x | 0.12x, 0.10x, 0.10x |
| map-for-of-256 / set-for-of-256 | 6.1 / 3.0 | 120 / 58.1 | 120 / 59.6 | 701 / 635 | ≤ 25 / ≤ 15 | 4.1x / 5.0x | 0.21x / 0.26x | 0.21x / 0.25x |
| map-keys-next-256 | 12.0 | 63.2 | 156 | 705 | ≤ 100 | 8.3x | 1.58x | 0.64x |

- **Also required:** Map entry bytes are reported (40 B today; 12–16 B est.); no suite
  worse overall, and no frequent operation regressed.
- **New control:** the controlled `Uint8Array` throughput case in `examples/buffer`
  (the native-access clarification of 2026-12-11; the example's existing eight-byte
  initialization is not a read benchmark), with C, C++ (`int`) and C++ (`double`)
  ports.
- **Realistic workloads (changing inputs):** arrays whose lengths and contents change
  every iteration; Map and Set with key sets that change every round; the
  `collections` example; the roadmap's packed loop comparison (short mixed widths,
  shared and independent buffers, a shifted second input, and the first checked access
  reported apart from later iterations).
- **Effort:** 5 weeks.
- **Risk:** medium to high.

### NG8. Async functions and generators as native state machines

- **Removes:** the rest of IT and the async part of AL.
- **Contents:**
  - frames are NG6 records holding only the values live across suspension;
  - `resume` functions switch on the suspension state;
  - one microtask ring;
  - a Promise is materialized only when it escapes;
  - frames of private awaited callees are embedded in their caller;
  - typed Promise callback shims (S3b), completing NG6's callback work;
  - the remaining S4 items: escaping async functions, custom iterators, delegated
    generators and iterator results that are not allocated where unobservable.
- **Ordering:** the existing scheduler is the ordering oracle. True suspension, peer
  microtasks, cancellation, rejection, `finally` and iterator-close precedence are
  checked against it, with the NG4 proof obligations for any removed boundary.

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| async-steady | 65.1 | 1,794 | 1,851 | 654 | ≤ 130 | 2.0x | 0.07x | 0.07x |
| async-short | 69.6 | 2,005 | 2,063 | 1,185 | ≤ 210 | 3.0x | 0.10x | 0.10x |
| async-for-await | 86.2 | 2,091 | 2,101 | 7,935 | ≤ 500 | 5.8x | 0.24x | 0.24x |
| async-first | 69 | 1,872 | 1,898 | 21,120 | ≤ 1,900 | 27.5x | 1.01x | 1.00x |
| generator-for-of | 8.0 | 94.4 | 149 | 45.1 | ≤ 16 | 2.0x | 0.17x | 0.11x |

- **Also required:** microtask-order traces identical to Node (NG4 set); depth, polls
  and worker stack planning rechecked with record frames, and opcode 55 still charged
  once because it cannot reenter; no suite worse overall, and no frequent operation
  regressed.
- **Realistic workloads (changing inputs):** Smart Hub page switching with async
  handlers, the timers example with real suspensions, generators over inputs that
  change every round, and the roadmap's paired control with alternating ready awaits.
- **Effort:** 5 weeks.
- **Risk:** high.

### NG9. JSON

- **Removes:** the JSON parts of HC and AL.
- **Contents:**
  - a 4-byte SWAR scanner for strings and whitespace;
  - generated decoders per declared type, writing NG6 records, which reuse the S2b
    projection plans and extend projection to more multi-use results, unions and known
    subsets of open keys;
  - an exact integer fast path for numbers;
  - generated encoders for typed `JSON.stringify`.
- **Must preserve:** every validation, including skipped values and numeric ranges;
  duplicate-key priority, property order, array positions, error positions and logical
  charges; full values where they are observed.
- **Also checked:** both sides of the eight-key dictionary threshold, and the 512-byte
  spare measured separately under memory pressure before its bound changes.

| Case | C floor | C++ (int) | C++ (double) | Today | Gate | Gate / C | Gate / C++ (int) | Gate / C++ (double) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| json-typed-32B | 2,581 (schema+borrowed 574) | 15,477 | 15,468 | 4,530 | ≤ 1,300 | 0.50x (2.3x schema+borrowed) | 0.08x | 0.08x |
| json-parse-32B | 2,799 | 15,297 | 15,296 | 5,273 | ≤ 2,800 | 1.0x | 0.18x | 0.18x |
| json-typed-128B | 3,354 (schema+borrowed 1,390) | 19,277 | 19,276 | 7,357 | ≤ 2,800 | 0.83x (2.0x schema+borrowed) | 0.15x | 0.15x |
| json-parse-1024B | 12,686 | 38,722 | 38,720 | 11,985 | ≤ 8,000 | 0.63x | 0.21x | 0.21x |
| json-typed-1024B | 10,008 | 42,732 | 42,709 | 11,201 | ≤ 7,500 | 0.75x | 0.18x | 0.18x |
| new typed stringify | C port | C++ (int) port | C++ (double) port | – | ≤ 1.5x the C port | 1.5x | report | report |

- **Also required:** no suite worse overall, and no frequent operation regressed.
- **Realistic workloads (changing inputs):** recorded real payloads (service responses
  captured once and replayed by the benchmark) whose sizes, key orders and partial
  contents change every iteration, including the roadmap's selective typed JSON
  control with alternating key orders. The parsed constant text of the main suite is
  not a realistic workload, because SilicTS hoists it (section 2.2).
- **Effort:** 3 weeks.
- **Risk:** medium.

### NG10. Ownership elision, cycle collector per type, kernel slimming, final verification

- **Contents:**
  - **Drop elision.** Borrow inference and drop placement derived in Rust from the
    checked program, Perceus-style (decision D7). It runs under AddressSanitizer on the
    desktop, a shadow refcount in the checked interpreter, and verifier mutation tests.
  - **Cycle collector.** Track only types that lie in a cycle of mutable references.
    Omit the collector when there are none.
  - **Link audit.** Fully native functions reference no `Value` operation helpers. The
    builder's gap list ([rules](#rules-for-ng5ng10)) is empty, or each remaining guarded
    or managed site is shown to need a run-time fact.
  - **Proof modules.** Retire the ones these stages subsume, after board parity.
  - **Immutable startup metadata (S5).** Move the remaining fixed widget, binding,
    resource and import metadata to immutable flash tables where profitable, and
    replace fixed-image parsing with generated statics, so nothing is parsed at mount.
    Mutable caches stay owner-local.
  - **Host panic mapping (S5).** Broaden host panic symbols so that firmware carries
    trap codes and the host maps them to diagnostics. The S2d item M6.2 (no location
    detail) is related; it lands with this or earlier, whenever the user's
    release-profile decision allows it.
  - **AGENTS.md and specifications:** the per-type collector replaces the rule that
    `acyclic-v1` and `acyclic-data-v1` each cover a whole package and are never
    combined per function; amend that AGENTS.md paragraph and
    `docs/memory-stability.md`. Drop elision (D7) needs its own AGENTS.md rule and ABI
    text. Generated statics change the fixed-image description in AGENTS.md and the
    AOT ABI document.
  - **Final tests.** The single full `npm.cmd test` and `cargo test --workspace`.
  - **Full board matrix:** benchmarks, Display, Widgets, timers, Smart Hub, Music
    offline and Wi-Fi Server offline, and every realistic workload of NG1–NG9 against
    the `4908aadab` control.

| Measure | Gate |
|---|---|
| class-escaping-store | ≤ 150 (6.7x C+pool) |
| rc/drop share in profiles of map-set-256, json-parse-1024B and class-escaping-store | ≤ 2% |
| Benchmark images | `cycleCollector: omitted` |
| Rust runtime and helper bytes, extended image | report; target −100 KB (est.) |
| End state, real-application weighted geometric mean | ≤ 2.5x C [~1.6x est.] |
| End state, unweighted geometric mean | ≤ 3.0x C |
| End state, geometric mean per suite against C++ (`int`) and against C++ (`double`) | reported separately |
| Every case against its C++ (`double`) floor | ≤ 1.0x, except async-first (≤ 1.05x) and map-keys-next-8/64 (cold, observable iterator objects; reported) |
| Every case against its C++ (`int`) floor | reported, with the cause of any case above 1.0x |
| Frequent operations (section 5.1) and realistic workloads | none slower than at `4908aadab` beyond noise |

- **Effort:** 4 weeks, plus about 1 week for the assigned S5 items (est.).
- **Risk:** high for elision, low for the rest.

### S2d alongside the NG stages

The S2d linked-image removals from the size audit (`out/size-audit/removal-plan.md`,
mechanisms M1–M6) are being implemented in the main tree in parallel and are not yet
committed. Some of them change code that NG gates measure, so their merge has its own
gate:

- **Merge gate for the control word and accounting.** M2.2 (cancellation and watchdog
  flags in one word read inline with `acquire_word`) and M2.3
  (`fixed-no-instruction-count`) change checkpoint behaviour. The S2d change that
  lands them must first pass the board checks listed under NG3 (dual-core
  cancellation, watchdog expiry alone and racing a cancellation, worker failure, the
  control word under PSRAM traffic) and instruction-count parity with accounting
  enabled (gate rule 5) on test-mode, profiling and desktop AOT builds. If they cannot
  run before the merge, M2.2 and `fixed-no-instruction-count` are held back until they
  do. NG3 repeats both checks after its own checkpoint changes.
- **Board A/B.** The S2d merge is judged by the gate rules of section 5.1, like a
  stage: no suite worse overall and no frequent operation regressed, with owner-turn
  time for M2.1 and M2.2 (and for M4.2 when it lands). The removal plan's own 3%
  per-case wording is superseded by section 5.1.

The two points from the external review are addressed in the uncommitted S2d change
and are checked when it lands:

- **Exclusions conditional on third-party native libraries.** SilicTS itself needs
  none of IPv6, LVGL grid layout or software blending of L8, AL88 and I1 buffers, but
  a third-party library bound through the native-library ABI may. In the working tree
  a library declares what it needs with `platformNeeds` in its binding manifest
  (`PLATFORM_NEEDS` in `compiler/libraries.mjs`: `lwip-ipv6`, `lvgl-grid`,
  `lvgl-draw-l8`, `lvgl-draw-al88`, `lvgl-draw-i1`; a library without a declaration
  keeps all of them, and an Arduino library always keeps IPv6). `tools/firmware.mjs`,
  `tools/firmware-features.mjs` and `tools/firmware-widgets.mjs` read those needs:
  IPv6 is turned off by the new `platforms/esp32s3/sdkconfig.ipv4-only.defaults`
  overlay (M3.1) only when no linked library needs it, and the LVGL exclusions (M3.2,
  M3.3) are `UVM_LVGL_*` macros in `lv_conf.h` set per image. When the change lands,
  check that the matching verify-firmware rejections (`ip6_input` and `nd6_tmr` in
  `tools/firmware-network-policy.mjs`, `lv_grid_init` and the blend functions) apply
  only when no linked library declares the need, with a paired build of a library
  that declares it. lwIP and LVGL are configured once per image, so the decision is
  per image.
- **Control-dependent tests follow `native-controls`.** In the working tree
  `platforms/lvgl/src/lib.rs` gates `control_tests`, `video_tests`,
  `incremental_tests` and the native-control viewport test on the feature (M2.6).
  When the change lands, build and test `uvm-lvgl` with the feature off as well as on,
  so that the feature-off configuration is itself checked.

The final linked-image audit stays in NG10.

## 6. Stage NG1 implementation brief

### 6.1 Goal

Run the counted loop nests of fixed native code on `i32`/`i64` instead of software
binary64. Prefer integer execution that is proven completely at compile time. Each
nest falls into one of three classes:

| Class | When | Emission |
|---|---|---|
| **Proven** (preferred) | The compile-time proof (6.2, 6.3) covers every live-in, bound, step, trip count and intermediate | The nest is emitted once, as integer code. No guard and no binary64 copy. |
| **Guarded** | The proof holds except for facts only run time can decide, such as the integrality or range of a `number` parameter, field or result | An exact bit-level preheader guard checks only those facts, once per entry, and selects the integer version. The current binary64 loop stays untouched and runs whenever the guard fails. Both are native code within the registration's native code: the fallback in the registered body, the integer version inline there or in an internal `fastcc` function called only from that body (6.4). |
| **Rejected** | An obligation fails, or the nest has no soft-float operation to remove | The binary64 loop alone, with the first reason in the builder report |

- **Exactness.** In every class, results are bit-identical to binary64, including
  live-outs, trap PCs and instruction charges. The integer version never transfers
  state in the middle of the loop.
- **No needless duplication.**
  - A nest is versioned only when the binary64 nest contains soft-float operations that
    the integer version removes. Nests already on native integer kinds, such as Music's
    drawing loops, are left alone.
  - The guard checks only the facts the proof lacks. If none remain, the nest is
    proven, not guarded.
  - Only the outermost eligible nest is versioned; its inner loops are not versioned
    again.
  - Duplicated bytes are capped per function and reported per nest (6.6, 6.9).

### 6.2 Eligible nests

NG1 extends the loop analysis in `aot/src/integer.rs` (`symbol`, `analyze_loop` and
its intermediate check) rather than duplicating it. Today that analysis accepts only a
constant `begin` and bound, a positive step, one exit test and unsigned 32-bit
intervals. The extensions below generalize it, and the existing unsigned-slot proofs
keep their results.

**Nest shape.** All of the following must hold:

- It has a single entry: every external edge enters through the header (the checks in
  `integer::analyze_loop`).
- No block in the nest has a catch edge.
- It contains no `await` or `yield`.
- Its only calls are to verified scalar kernels (`kernels[target]` proven), so `twice(i)`
  in direct-call qualifies.
- Its only helper calls are the existing read-only window helpers (byte and packed
  windows), and only when the window is invariant for the nest or refreshed per outer
  iteration as today.
- It writes no managed register except at exits. Native scalar field stores that are
  already lowered natively are allowed, with a `double` conversion at the store.

**Induction variables.**

- **Form:** `v = init; v += step` (or `++`, `--`, `-=`) exactly once on each path
  through the body.
- **Step:** a nonzero literal, or a register not written in the nest. A positive step
  ascends and a negative step descends.
- **Exit test:** `v < b`, `v <= b`, `v > b` or `v >= b`, with `b` a literal or a register
  not written in the nest, and an optional constant offset on `v` (`i + 1 < n`). The
  compiler emits `v > b` and `v >= b` as `b < v` and `b <= v`, so the analysis accepts
  the counter on either side of the comparison. `v !== b` qualifies only when the step
  is ±1 and the bound is reachable (obligation 4).
- **Monotone conditional counters** qualify too: a variable incremented by a positive
  invariant amount only on some paths, and tested against an invariant bound
  (`while (i < n && bytes[i] === 0x20) i++`).

**Integer values.** These may be represented as integers:

- induction variables and integer literals;
- element reads from `Buffer`, typed views and packed arrays of `u8`/`i8`/`u16`/`i16`/
  `u32`/`i32`, through the existing native loads with their bounds checks;
- `readInt16LE`-style results;
- `i32`/`u32` kinds;
- `+`, `-` and `*` of these, when the interval of the result stays within
  ±(2^53 − 1) and its machine width and, for `*`, a `-0` result is impossible (both
  intervals ≥ 0, or neither operand can be 0).

**Accumulators.** `acc += term` or `acc -= term`, where `term` is an integer value with a
known interval and `acc` is a live-in value.

**Proof obligations.** A nest is proven, or guarded by checks that supply exactly the
missing facts, only when all of these hold. Section 6.3 gives the arithmetic.

1. **Inclusive boundaries.** `<=` and `>=` run one more iteration than `<` and `>` at
   the same bound: `for (let i = 0; i <= 0; i++)` runs once.
2. **Descending loops.** A negative step uses the mirrored distance, and the counter's
   exit value lies below the bound (−1 after `for (let i = n - 1; i >= 0; i--)`), so its
   interval is signed.
3. **Conditional increments.** A conditional counter is updated only after its test
   succeeds in the same iteration, and it is never decreased or reassigned in the nest,
   so its interval still ends at the exit value. It bounds the number of iterations only
   when every path to the back edge performs the update. Otherwise no accumulator may
   depend on the number of iterations.
4. **`!==` reachability.** The bound is integral and reachable: `begin + offset ≤ b` for
   step +1, `begin + offset ≥ b` for step −1, and the update is unconditional.
   Otherwise binary64 never meets the bound (at 2^53, `i + 1` rounds back to `i`), so
   the nest is rejected, or the guard fails and the binary64 loop runs with its
   checkpoints exactly as today.
5. **Nested multiplication overflow.** The executions of an update are the product of
   the iteration counts of the loops that enclose it. Every product (iteration counts,
   executions, `i * stride` and other products of intervals) is computed with an
   overflow check. An overflow rejects the nest or fails the guard; it never wraps.
6. **The final induction update.** After the last successful test the body still
   performs the update, so the counter's exit value `begin + iterations × step` belongs
   to its interval. It must fit the chosen width and ±(2^53 − 1): `i <= 2147483647`
   needs `i64` because the exit value is 2^31.
7. **Every arithmetic intermediate.** Every value the integer version computes
   (induction updates, offsets, index expressions, products, each partial sum of an
   accumulator, comparison operands) stays within ±(2^53 − 1) over its whole interval,
   so binary64 would not have rounded it, and within the machine width chosen for it, so
   the integer operation cannot wrap. A −0 result must be impossible.

**Rejected for now:**

- accumulation of untyped `number[]` elements (NG7);
- loops that pass an integer value to a managed helper on every iteration (NG7);
- division and `%` (they stay binary64);
- loops whose bounds are written inside the nest.

### 6.3 The preheader guard

**Trip counts.** Iteration counts and intervals are derived the way
`integer::analyze_loop` already derives them; NG1 generalizes that code instead of
adding a second derivation. For an ascending counter `v` that starts at `begin`, has
step `step > 0` and is tested at the header as `v + offset < bound` (or `<=`):

```text
distance   = bound + inclusive − offset − begin     (inclusive: 1 for <=, 0 for <)
iterations = 0 if distance ≤ 0, else ceil(distance / step)
exit value = begin + iterations × step
```

`for (let i = 0; i <= 0; i++)` gives distance 1 and one iteration. The formula this
section gave before, `max(0, ceil((bound − init) / step))`, gave zero: it dropped
`inclusive` and the offset.

The existing code computes these quantities in `i128` and rejects more than `u32::MAX`
iterations. It takes the interval of every register the loop updates from its initial
and exit values (`initial + iterations × delta`), so the final update after the last
test is included. It then rejects the loop if any affine intermediate `v + delta`
observed in the body would leave ±(2^53 − 1) anywhere in that interval, because affine
algebra holds only while binary64 rounds nothing. NG1 keeps that check and extends it:

- **Descending** (`b < v` or `b <= v`, step < 0):
  `distance = begin + offset − bound + inclusive`, `iterations = ceil(distance / |step|)`
  when the distance is positive, and the exit value is `begin − iterations × |step|`.
- **Fractional bounds:** an integer `x` satisfies `x < b` exactly when `x < ceil(b)`,
  and `x <= b` exactly when `x < floor(b) + 1`. Mirrored, `x > b` exactly when
  `x ≥ floor(b) + 1`, and `x >= b` exactly when `x ≥ ceil(b)`. The resulting integer
  bound enters the same distance. A literal fractional bound (`i < 2.5`), or one whose
  value the compiler proves, is converted at compile time and the nest stays proven;
  only a bound known at run time alone is converted by the guard.
- **`!==`** (step ±1, reachable bound): `iterations = |b − offset − begin|`.
- **Nests:** the executions of an update are the product of the iteration counts of
  the enclosing loops, each multiplication checked (obligation 5).
- **Signed intervals:** an interval may include negative values. The width is `i32`
  when the interval fits `[−2^31, 2^31 − 1]` and `i64` otherwise, always within
  ±(2^53 − 1). Products of intervals take the extremes of the four corner products.

For proven nests all of these are compile-time numbers. For guarded nests the guard
computes the quantities that depend on run-time live-ins.

**The guard** runs once per entry into the nest and uses integer instructions only: no
soft-float calls. It checks only what the proof lacks.

1. **Integer live-ins.** Each live-in `double` used as an integer must be finite and
   integral, must not be −0, and must lie within `i32` (or within ±(2^53 − 1) for
   accumulators). This is checked on the IEEE bits (about 10–14 instructions).
   Live-ins the proof already covers, such as native integer kinds and ranges that
   `integer.rs` proves, are not checked.
2. **Bounds.** A bound must be finite. A fractional bound is replaced exactly as above.
   NaN and ±∞ bounds fail the guard and take the binary64 loop. A `!==` bound must be
   integral and reachable.
3. **Trip count and overflow.** Compute every iteration count with the formulas above
   in 64-bit integers, and the executions of each update as their product, with an
   overflow check at every factor (32 × 32 → 64 bits with `mull`/`muluh`). Require
   every execution count `T ≤ 2^31 − 1`. For every accumulator require
   `|acc0| + T × max(|lo|, |hi|) ≤ 2^53 − 1`, which bounds every partial sum, and that
   bound must also fit the accumulator's width. Check every counter's exit value and
   every other intermediate interval against ±(2^53 − 1) and its width the same way.

### 6.4 The integer version

1. **Where it lives.**
   - **Proven nest:** in place, in the registered body, emitted once by the restricted
     emitter. There is no second copy.
   - **Guarded nest:** a new internal `fastcc` function
     `@uvm_aot_intloop_<function>_<head>`, emitted by the restricted emitter in a new
     module. It is called only from its registration's body, is never registered or
     exported, and is marked `alwaysinline` below a size threshold. Precedent: the
     scalar kernels. Fixed firmware so far permits only per-instruction strict copies as
     internal functions besides the body, so AGENTS.md changes with it (6.6).
2. **Inputs and outputs** (guarded nest). It takes `ptr %ctx`, the integer and pointer
   live-ins, an output record for the live-outs, and the caller's pending charge count.
3. **Charges and checkpoints** (both classes).
   - It charges exactly the instructions the original path would execute.
   - It calls `uvm_aot_checkpoint(ctx, id, pc, pending)` at the original check sites,
     with the original PCs and at most 256 instructions apart.
4. **Traps** (both classes). A failed bounds check stores the original PC and returns
   the trap status, with exact pending charges. Panics bypass application handlers as
   today.

### 6.5 Exit

1. **Convert.** Turn live-out integers into `double` with `sitofp`, including each
   counter's exit value after its final update. This is exact for values up to 2^53.
2. **Store.** Put the values where the binary64 code expects them at the exit PC (native
   locals or managed registers), using the existing flush and store paths.
3. **Continue.** Add the pending charges and branch to the original exit block.
4. **Same on a non-OK status.** Live-outs are materialized before the status is returned.

### 6.6 Files

| File | Change |
|---|---|
| `aot/src/integer.rs` | The analysis. Extend `symbol` and `analyze_loop`: register and range-proven bounds, the reversed `b < v`/`b <= v` forms, negative steps, `!==` with a step of ±1 and a reachable bound, several exit tests for conditional counters, signed and `i64` intervals, checked nest products, and the intermediate check generalized to products and accumulators. Return the class (proven; guarded with its list of run-time checks; rejected with a reason). The existing unsigned-slot proofs keep their results. |
| `aot/src/intloop.rs` (new, SilicTS header) | Nest composition over the `integer.rs` results, guard emission, the restricted integer emitter and coverage reasons. It adds no second trip-count or interval derivation. |
| `aot/src/scalar.rs` (`emit`) | A proven nest is emitted by the restricted emitter in place of the binary64 nest. At the preheader of a guarded nest: guard, call, materialization, branch, with the binary64 loop unchanged. Registers live outside the nest keep their `Kind`s. |
| `aot/src/lib.rs` | Module registration, the new internal functions in fixed IR, and an emitter switch `--no-integer-loops` for the board A/B control |
| `docs/spec/aot-abi-v9.md` | New section "Integer loop versions": proven nests, the guard, exactness, charges, trap PCs. States that a guarded nest has two native versions in the registration's native code (the binary64 loop in the body, the integer version inline or in an internal `fastcc` function called only from that body), neither a strict continuation, and that both preserve observable behaviour (decision D1 and its conditions). |
| `AGENTS.md` | The S1c sentence "Fixed builds emit one function body per registration" and the fixed AOT paragraph, which lists the internal functions fixed code may emit (per-instruction strict copies at the named continuation points), gain the guarded integer version as a permitted internal native function that is not a strict continuation and has no `uvm_aot_tick`. The same change amends the full-test sentence (gate rule 6). |
| `tools/firmware.mjs` / builder report | Per-function list of proven, guarded and rejected nests: for each guarded nest its duplicated bytes and the facts its guard checks (so a later proof can remove the guard), and for each rejection its first reason |
| `tools/verify-firmware.mjs` | Count `uvm_aot_intloop_*` functions and check that each is called only from its registration's body. Assert that their disassembly calls none of `__adddf3`, `__subdf3`, `__ltdf2`, `__gtdf2` or `__floatsidf`, and no checkpoint outside the expected sites. Assert that no version contains interpreter dispatch, a strict per-instruction copy or `uvm_aot_tick`. |
| `examples/benchmark/main.ts` and README | Three cases: a byte scan (`while (i < n && data[i] === 32) i++` over Buffers whose runs of spaces change every iteration), a stepped sum (`for (i = 0; i < samples; i += step) sum += pcm.readInt16LE(start + i * 2)`) and a PCM level loop over changing sample buffers (section 5, NG1). Add C, C++ (`int`) and C++ (`double`) ports to the floor harness. |

**Unchanged:** `compiler/types.mjs`, `runtime/src/typed/verify.rs`, the interpreter, the
package format and `compiler/registers.mjs`. **Authoritative copy:** this file in the
main checkout. The NG1 branch replaced its earlier pre-review copy of the brief with
this file. Register kinds and dynamic slots are
unchanged; `tests/register-allocation.test.mjs` confirms it.

### 6.7 Tests

**Rust unit tests in `integer.rs` and `intloop.rs`:**

- **Eligibility table**, including rejections: a catch in the nest, an await, a
  managed-write helper, step 0, a bound written in the loop, a variant inner bound,
  `!==` with step 2, `!==` with an unreachable or fractional bound, and a conditional
  counter with a non-updating back-edge path when an accumulator depends on the
  iteration count.
- **Classification table:** the same loop shapes as proven (literal, literal
  fractional and range-proven bounds), guarded (a `number` parameter bound) and
  rejected, with no guard and no
  second version for the proven ones. Music's `i32`/`f32` drawing loops are not
  versioned.
- **Guard truth table** on bit patterns: ±0, NaN, ±∞, ±0.5, subnormals, 2^31−1, 2^31,
  −2^31, 2^53−1 and 2^53.
- **Proof obligations, one table each** (iterations, exit value, width, accept or
  reject):
  - inclusive boundaries: `i <= 0` from 0 runs once, `i < 0` and `i <= -1` run zero
    times, `i + 1 <= n` with an offset, steps that do not divide the distance;
  - descending loops: `i >= 0; i--` exits at −1, `i > 0`, `i >= b` with a fractional
    `b`;
  - conditional increments: the byte-scan shape, with and without a non-updating
    back-edge path;
  - `!==` reachability: reachable, unreachable and fractional bounds for steps +1 and
    −1;
  - nested multiplication overflow: products of iteration counts and of `i * stride`
    beyond 2^31 − 1, beyond `i64` and beyond ±(2^53 − 1);
  - the final induction update: `i <= 2147483647` selects `i64`, and an exit value of
    2^53 rejects the nest;
  - every arithmetic intermediate: a large add followed by a subtract (the existing
    `integer.rs` case), accumulator partial sums at ±(2^53 − 1), and multiplications
    that could produce −0.

**`aot/tests/lowering.rs`:**

- no `fadd double`, `fcmp` or `sitofp` inside `uvm_aot_intloop_*` or a proven nest,
  except at exits;
- a proven nest has no binary64 copy;
- a guarded nest's fallback loop IR is identical to the `--no-integer-loops` build.

**New `tests/integer-loops-aot.test.mjs`.** It compares Node, the checked interpreter
and fixed-shape AOT (`compareTyped`), including `metrics.instructions` and trap PCs,
over:

- fractional bounds;
- NaN and ∞ bounds;
- an accumulator that starts at −0;
- an accumulator whose bound exceeds 2^53 (it must take the binary64 path and still
  match Node bit for bit);
- inclusive bounds, including `for (let i = 0; i <= 0; i++)`;
- negative steps and descending loops, with the counter read after the loop;
- `!==` loops with reachable bounds; an unreachable bound is compared between the
  interpreter and AOT only, and stopped by cancellation within bounded checkpoints;
- the nested passes loop, and nests whose products overflow;
- a monotone conditional counter;
- exit values at 2^31 and intermediates near ±(2^53 − 1);
- the byte scan, the stepped `readInt16LE` sum and the PCM level loop;
- `break` and `return` from inside the nest;
- an out-of-bounds `Buffer` read inside the nest (same PC, same charges);
- cancellation inside the integer body, observed within bounded checkpoints.

**Existing suites,** one at a time with `UVM_REQUIRE_LLVM=1`:

- `native-aot-numeric`, `native-numerics`, `loops`, `differential`;
- `typed-panic-aot`, `typed-polls`, `register-allocation`;
- the buffer and `view-*-aot` subset;
- `cargo test -p uvm-aot`.

**Fuzzing:** add loop-shape generators with the boundary seeds to `tools/typed-fuzz.mjs`.

### 6.8 Board checks

1. **Floors for the new cases.** Measure the C, C++ (`int`) and C++ (`double`) floors of
   the three new cases once.
2. **Build.** Build the main, extended and async speed images twice: candidate, and
   control (`--no-integer-loops`, same commit). Run `verify-firmware` on each. Record
   application bytes and static internal RAM.
3. **Run.** Run both under `out/com46.lock` on COM46 with the gate rules above. The
   extended and async suites must not get worse overall, and no frequent operation may
   regress. Report every case against the three floors separately, and the
   changing-input cases beside the synthetic ones.
4. **Realistic workloads.** Run Music (muted, offline) and Widgets page switching on
   the candidate and the control, and record owner-turn time, page-switch time and
   audio underruns.
5. **Stacks.** Run `tools/firmware-thread-stacks.mjs` on a threading example.
6. **Coverage (compile only).** Run the 42-example Xtensa object build with the builder
   report. Record how many nests were proven, guarded and rejected, the duplicated
   bytes and the main rejection reasons. Confirm that the first loop of Voice
   Assistant's `level()` and the whitespace loops in `stringValue` are proven or
   guarded. Do not run or flash Voice Assistant.
7. **Clean up.** Restore Display, confirm it by console snapshot, release the lock.

### 6.9 Effort and risks

**Effort:** 2.5–3 engineer-weeks (est.). It touches `aot/`, the builder report, the
benchmark, the ABI document and AGENTS.md. Three of those files, `tools/firmware.mjs`,
`tools/verify-firmware.mjs` and `docs/spec/aot-abi-v9.md`, are also modified by the
uncommitted S2d work in the main tree, so the two changes are reconciled when NG1
merges.

**Risks and mitigations:**

| Risk | Mitigation |
|---|---|
| Edge cases at −0, NaN and 2^53 | Bit-level guard table, plus Node-differential fuzzing |
| Wrong trip count or exit value (inclusive bounds, descending loops, conditional counters, `!==`) | The derivation shared with `integer.rs`, the obligation tables in 6.7, and differential tests that read every counter after the loop |
| Flash growth from duplicated nests | Proven nests first, which have no duplicate; version only nests that contain soft-float operations, only at the outermost level; cap duplicated bytes per function; growth above 2% of the image is reported with the speed gain that justifies it |
| Register pressure from `i64` accumulators on Xtensa | Measure per case. Fall back to `i32` accumulators where the trip bound allows. |
| The conditions of decision D1 (both versions genuinely native, observable behaviour preserved) | `verify-firmware` rejects interpreter dispatch, strict per-instruction copies and `uvm_aot_tick` in either version, and any caller of a `uvm_aot_intloop_*` function other than its registration's body; the fallback IR equals the control's; differential tests compare results, live-outs, trap PCs, instruction charges, checkpoint cadence, cancellation and watchdog observation |

## 7. Decisions needed from the user

Ask before the stage that needs each decision. Do not guess.

| ID | Needed before | Status | Question |
|---|---|---|---|
| D1 | NG1 | **Decided: yes**, on condition that both versions remain genuinely native and preserve observable behaviour (external review, 2026-12-14). Observable behaviour covers results, live-outs, exceptions and trap PCs, instruction charges wherever readable, checkpoint cadence, cancellation and watchdog observation. A proven nest has only one version and needs no selection. AGENTS.md changes with NG1 (6.6). | May fixed firmware contain an integer version of a loop nest, selected once at the preheader, within the registration's native code: inline in the registered body, or in an internal `fastcc` function called only from that body? It has no mid-loop transfer and no per-instruction strict copy. The ABI document would say it is not a strict continuation. |
| D2 | NG2 | [Revised 2026-12-15](design/ng2-system-heap.md). Retain the ESP-IDF system heap and withdraw custom allocator pools. | Keep the table growth and safety criteria separate. |
| D3 | NG3 | **Decided: yes**, with conditions (user, 2026-12-14). Floating-point correctness is preserved without unrestricted fast-math: no blanket fast-math mode, and a fast-math flag may appear on an individual operation only where a compile-time proof shows it cannot change the result. The `f32`, NaN-payload, signed-zero and rounding tests gate the change. | May `strictfp` be dropped after the constrained FP intrinsics are replaced with plain IEEE operations and the f32 and NaN-payload tests pass? |
| D4 | NG4 | **Decided: yes**, with conditions (user, 2026-12-14). IRAM for the await and scheduler hot path (at most 4 KiB) is allocated only where a board measurement shows an improvement and the image keeps its internal-RAM reserves; otherwise the code stays in flash. Inline continuation is accepted where the NG4 proof shows that no other job can observe it (an empty microtask queue alone is not enough). | How much IRAM may the await and scheduler hot path use (proposed: at most 4 KiB, measured first)? Is inline continuation accepted where the NG4 proof shows that no other job can observe it (an empty microtask queue alone is not enough)? |
| D5 | NG5 | **Decided: yes**, with conditions (user, 2026-12-14). AOT ABI v10 documents verified native layouts (`repr(C)` headers with static asserts on both sides), and generated code uses direct memory access wherever it is safe: where a compile-time proof establishes the object kind, liveness and bounds. Guards remain only for facts that only run time can decide. | May generated code read documented `repr(C)` kernel object headers defined in the AOT ABI v10 spec? This amends the AGENTS.md sentence about not exposing Rust managed-value layouts: the layouts become a documented ABI with static asserts. |
| D6 | NG6 | **Decided: yes** (user, 2026-12-14). Signatures stay derived independently from four simultaneous rounds. Declared signatures checked by the verifier are introduced only if an NG6 case is blocked, and that change is recorded when it happens. | Keep "derive signatures independently from four simultaneous rounds", switching to declared signatures checked by the verifier only if an NG6 case is blocked? |
| D8 | wave 3 (N1) | **Decided: yes** (user, 2026-12-14; complete guideline given 2026-12-15). The binding requirements and the lead's reading of the open points are in [native-numeric-types.md](design/native-numeric-types.md). Lossy implicit conversions warn and stay legal; warnings the compiler can prove unnecessary are suppressed; integer arithmetic wraps; no mandatory overflow checks; signed and unsigned values compare mathematically. | Remove `number` from strict TypeScript. Every numeric value has a concrete machine type (`u8`–`u64`, `i8`–`i64`, `usize`, `isize`, `int`, `uint`, `f32`, `f64`) with C++-style promotions and implicit conversions, compile-time warnings for potentially lossy ones, explicit casts kept, and defined behaviour where C++ has none. |
| D7 | NG10 | **Deferred** by the user (2026-12-14) to the last wave (now wave 6), before NG10. Ask then. | Allow derived drop elision in generated code, gated by AddressSanitizer, a shadow refcount and verifier mutation tests? |

The roadmap's existing [open questions 1–12](roadmap.md#open-questions-for-the-user-ask-do-not-guess)
are unchanged: JSON decode defaults, panic messages, the 1,024 live-container limit,
static spread, `WeakRef`, console release stripping, the f4 fallback floor, Rust O2
for Voice Assistant, silent ESP-IDF assertions, the interim dynamic-path items, the
provenance of five typing decisions and committing `docs/plans/status/`. Question 13
points to D2–D7 above.

## 8. Relation to the roadmap and NEXT.md

| Current item | In this plan |
|---|---|
| NEXT.md first task: an escaping mixed record kept native across a call (joint S2a/S3a fixture) | **Preserved, scheduled with NG6.** No measured case depends on it, but the fixture is kept unchanged: the roadmap's "First change together for S2a and S3a", steps 1–4, including the throwing exit through `finally` and the catching caller, with its negative cases (an intervening mutation, a reentrant callback) and assertions. It is the NG6 parity test and a gate for every stage from NG5 ([rules](#rules-for-ng5ng10)). Its step 1 (the test and the current-IR baseline) changes no lowering and must land before NG5 starts. |
| S2a object storage and dispatch | NG6. Open receiver sets, writable decorated dispatch tables and decorators keep the current paths until NG6 covers them. Inherited dispatch is a preserved gate. |
| S3a calls and lifetime | Inline counting, the native argument and return convention with branch joins (M1.2), sanitizer coverage of Rust-side storage and teardown, Rust instrumentation, and the depth, poll and opcode-55 recheck: NG6 (the recheck again in NG8). Cleanup ladders and elision: NG10. Exceptional cleanup and the existing ownership proofs are preserved gates. |
| S2b typed JSON | NG9. The projection plans are reused and extended to unions and open-key subsets; skipped values, numeric ranges, both sides of the eight-key threshold and the 512-byte spare under memory pressure are checked. |
| S2c sequences and collections | NG7, after records, because Map/Set have little weight in the applications. Number lists come first. |
| S3b closures and bindings | Closures and cells as records, typed ABI2 callback shims (timer, GPIO, UI, data) and mutable capture specialization: NG6. Typed Promise callback shims: NG8. |
| S4 suspension | Ready paths: NG4. State machines, escaping async functions, custom iterators, delegated generators and observable completion: NG8. |
| S5 storage and startup | System heap under revised D2. Literals, literal-union ordinals and composite constant tables in flash: NG5. Stack allocation for addressable nonescaping records: NG6. Remaining immutable startup metadata with generated statics, host panic mapping (S2d M6.2 related) and collector omission: NG10. Weak-reference semantics stay a separate API decision. |
| S2d removal audits | Continuous, and in progress now ([S2d alongside the NG stages](#s2d-alongside-the-ng-stages)): conditional IPv6 and LVGL format and grid exclusions and `native-controls` test gating, both addressed in the uncommitted change and checked when it lands; the M2.2 and accounting checks in its merge gate. Final linked-image audit in NG10. |
| Roadmap "Acceptance for the combined change" | The 3% per-case gate is replaced for NG stages by section 5.1 (the user's rule: suite geometric mean and round time, absolute per-case judgement, and the frequent-operation check). Its other requirements stay: responsiveness and audio underruns first; minimum free internal RAM, peak PSRAM and per-thread stack headroom second; flash including external assets third; unmeasured items reported. |
| Roadmap "Candidates to measure next" | Selective typed JSON with changing sizes and partial payloads: NG9. Music's private factory views (queue latency, underruns): NG6, with NG4 for the await part. The packed loop comparison, with its first checked access reported apart: NG1 and NG7. The paired control (conditional length, alternating ready awaits; cancellation, exceptions, overflow and aliasing; record allocation separately from dispatch): NG4, NG1 and NG6. |
| Not in the checklist | NG1 integer loop nests, NG3 kernel-path trims and hygiene, the allocator alignment fix |

The plan was adopted on 2026-12-14. The roadmap's stage table now lists NG1–NG10, NEXT.md
makes NG1 the current task, and the roadmap's
[traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) is authoritative:
it names the stage that carries each outstanding original requirement, in more detail
than the rows above, and anything no stage carries stays open in the roadmap. Each
stage carries its rows there (gate rule 9).

## 9. Sources and reproduction

Raw evidence lives in the gitignored scratch folder `out/native-gap/` on the original
machine. The key numbers are copied above.

| What | Where (under `out/native-gap/`) |
|---|---|
| SilicTS medians | `board/silicts-{main,extended,async}/*-medians.tsv` |
| C/C++ floor medians | `board/c-floor-{adaptive,extended,async}.tsv` |
| Image sizes | `board/memory-size.tsv` |
| Static attribution | `static-gap.md` and `static-gap/{model.py,cases.tsv,totals.tsv}` |
| Board sampling profile | `profile/results/tables.md` (tools: `profile/{hotspot.c,analyze.py,run.py}`) |
| Hot-loop disassembly | `silicts-asm/`, `c-asm/` |
| Proposal A and its model | `proposal-a.md`, `proposal-a/model.py` |
| Proposal B | `proposal-b.md` |
| Real-application weighting | `final/weights.py` → `final/weights.md`; `final/case-table.md` |

Benchmark sources are [main.ts](../../examples/benchmark/main.ts),
[extended.ts](../../examples/benchmark/extended.ts) and
[async.ts](../../examples/benchmark/async.ts). Build and run commands are in the
[benchmark README](../../examples/benchmark/README.md). Earlier board history is in
[es3c28p-typed-checks.md](es3c28p-typed-checks.md).
