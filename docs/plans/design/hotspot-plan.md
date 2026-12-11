<!-- SilicTS planning document. Project license not selected. -->

> Provenance: copied on 2026-12-11 from the session scratchpad file `hotspots/hotspot-plan.md`, which is temporary. The content is unchanged except that scratch paths were rewritten to the copies in `docs/plans/design/`, or marked "evidence not preserved". Read it together with [hotspot-critique.md](hotspot-critique.md), whose corrections win where the two disagree. Line numbers refer to commit 448b9fda5 (HEAD at the time), not to the phase-2 or phase-3a trees.

# SilicTS board hot-path fix plan (UVM37 unchanged; ES3C28P / ESP32-S3)

**Scope.** This plan covers the phase-1 fixed-AOT benchmark firmware (`out/p1/benchmark`). It draws on four inputs:
- classes and methods: [classes.md](classes.md);
- iteration and calls: [iteration.md](iteration.md);
- strings, Map, JSON and Buffer: [strings.md](strings.md);
- the board sampling profile with perfmon counters ([board-profile.md](board-profile.md), data partly preserved in [board-evidence/](board-evidence/); `board/...` below means that folder).

The board profile is the arbiter wherever the investigators disagree.

**Labels.** "measured" means board data. "counted" means read from the IR, map or ELF. "est." means an estimate. Every gain below is est. unless it says measured.

**Ground rules.**
- Nothing in the main checkout was edited or built for this plan.
- HEAD line numbers come from the `head_*.rs` snapshots (not preserved; regenerate with `git show 448b9fda5:runtime/src/<file>.rs`).
- Priorities are performance, then RAM, then flash (memory note).
- No package-format change: UVM37 and AOT ABI v8 stay. Phase 2 owns the ABI v9 base.

---

## 0. Summary

### What the time is (measured)
For every one of the 19 cases:

```
cycles/op ≈ instructions/op ÷ 0.62 + flash instruction-fetch stall cycles
```

This holds within about 5% (`board/perop-default.md`). For example, method-call: 31,081 / 0.62 = 50k, plus 129k stall cycles, gives 179k against 177k measured.

There are only two levers:
1. **Fewer instructions per TypeScript operation.**
2. **A smaller per-iteration code working set**, or a bigger I-cache. The 16 KB flash I-cache is overrun by every call-heavy path: 38-73% of cycles are fetch stalls.

### Root causes, by measured share
1. **Declined property kernels become full bytecode frames.** `__get_property` (fn 3) and `__set_property` (fn 6) run as frames because the kernel declines:
   - class instances are `Dictionary` objects (`values.rs:671-681`);
   - arrays use Number keys;
   - non-scalar results (methods, strings, buffers) are not handled.

   These frames account for 27-48% of class-field, method and class-allocation samples, and are the whole cost of index read/write.
2. **O(heap) storage scans on every container growth.**
   - `Registry::check_growth` (`values.rs:611`) rescans the whole value heap on every push, put and `new_object` outside a JSON scope.
   - `non_value_storage_bytes` walks the scheduler for budgeted ops.
   - Shares: push-pop 52% + 14%, for-of 38%, json 15%, class-allocation 12-17%.
   - The cost grows with application heap size. The benchmark heap is only 16.6 KB.
3. **malloc/free pairs at about 8 µs each (measured).**
   - About 4 µs of each pair runs with interrupts masked.
   - The heap code is in IRAM, so the larger cache and O2 do not shrink it.
   - Sources: owned `Value::String` clones on every CONST and MOVE, and the invoke chain's Vecs.
   - After the cache fix, these pairs are 41-53% of the remaining time in field, call and string cases.
4. **I-fetch stalls** of 30-70% in call-heavy cases (est. for the p1 layout, from the counters). They make default-cache timings layout-sensitive by ±60%.
5. **The invoke chain** for closures and methods: an args Vec, `to_vec`, `captures.clone`, a realloc, a frame Vec and a child `Machine` on every call.
6. **Class-lowering scaffolding** for undecorated classes: 21 generic GET frames and 7 initializer loops over empty arrays on every `new`.
7. **Strict-path loops and per-instruction ticks/atomics.** Phase 2 (S0.1-S0.3) removes these. They are 5-15% of most cases, and up to 50% of the string cases because those run strict.
8. **Cycle collections.** Each costs about 1-2 ms (est.) on the benchmark heap and runs every 64 managed allocations. That is about 15-30 µs amortized per managed allocation, and the amortized cost grows with heap size.

### Ranked plan

"P2" means phase 2.

| # | Fix | Stage | Start | Main cases moved (est.; default cache) | Risk |
|---|---|---|---|---|---|
| 1 | O(1) storage accounting: bound-based `check_growth`, JSON scope, non-value bound | **S0.7** (new) | (a) now; (b) after P2 | push-pop 128→50-55 (→35-40 with b); json −130..−155; class-alloc −0.85..−1.1 ms; for-of −275..−360/elem (if #4 is not done) | low: decision-identical |
| 2 | Layout-insensitive bench gate, plus a 32 KB I-cache bench build | **S0.13a** (new) | now | measured with 32K I-cache + 64K D-cache vs default: method −67%, json −58%, for-of −41%, class-alloc −39%, class-field −36..−47%; closure 87 µs vs 135 µs at p1 | none for code; costs 16 KB SRAM (+32 KB with D-cache 64K) |
| 3 | Class instances start Shaped | **S0.8** (new) | now | class-field-read 155→28-35; class-field-write 138→30-40; class-alloc −0.3 ms | low-medium |
| 4 | Guarded index loop for `for-of` over arrays (compiler, same opcodes) | **S0.10** (new) | now; merge after P2 | for-of 890→10-20 µs/elem | medium |
| 5 | Shared `Str` | **S0.4** | after P2 | object-field 34→12-15; string-switch −60 µs; string-equals −18; map-get −18; method −45; class-alloc −0.7 ms (before #6) | medium-high (wide diff) |
| 6 | Decorator-free lowering of undecorated classes (compiler, same opcodes) | **S0.11** (new; pulled forward from S2a) | now; merge after P2 | class-alloc 6.9 ms→1.5-2.5 ms alone; 0.5-0.9 ms with #1 and #3 | medium |
| 7 | Frame-free array kernels (a), and generalized GET and reference-SET kernels (b, c) | **S0.9** (new) | after P2; (b) and (c) need approval | index read/write 33-36→8-13; method −170..−200; voice-assistant string/buffer field reads 248/292→15-30 µs | medium |
| 8 | Frame arena plus lean INVOKE | **S0.5** (extended) | after P2 and #5 | closure 135→40-60; method −100..−150 | medium |
| 9 | JSON parser allocation cuts | **S0.12** (new) | now | json −45..−90 µs; more on 3 KiB voice events | low-medium |
| 10 | `uvm-runtime` at opt-level 2 (per-package profile) | **S0.13b** | bench now; apps after the flash cuts | measured −12..−20% on CPU-bound cases (whole Rust tree at O2) | none; flash +≤61 KB |
| 11 | Split cold arms out of `Registry::dispatch`; pass a slice to `value_op` | **S0.15** (new) | split now; slice after P2 | −0.5-1 µs per value op, plus stall relief | low |
| 12 | GC amortization: gate memo, cheaper graph hashing, proportional interval, fixed iterator-result shape | **S0.14** (new) | now | class-alloc −100..−150 µs; json −20..−30; closure −2..−5 | low; interval change is a policy decision |
| 13 | Small-block allocator front end | **S0.16** (the design's S5 pools, pulled forward conditionally) | after #5 and #8, re-measure | 8→about 1.3 µs per remaining pair | medium |

Phase 2 itself is S0.1 (fast-only fixed dispatch), S0.2 (ADD/EQ rule) and S0.3 (polls). It stays first in line on its files. §5 lists five things phase 2 must check (C1-C5).

### Projected end state after S0 (est.)

| Case | Today | After S0 |
|---|---|---|
| class-field read/write | 155 / 138 µs | 8-14 µs |
| method-call | 696 µs | 30-70 µs |
| closure-call | 135 µs | 25-40 µs |
| array-for-of | 890 µs/elem | 5-10 µs/elem |
| class-allocation | 6.9 ms | 0.1-0.25 ms |
| json-parse | 701 µs | 150-250 µs |

Typed stages S2a-S3b take these to the cycle-level figures in design §7.13.

---

## 1. Constraints

### Files phase 2 is editing (do not touch until it merges)
- `aot/src/{lib,main,property,scalar}.rs`
- `runtime/src/{aot,async_execution,execution,lib,threading,generator_execution,assets,fonts,resources,board_policy}.rs`
- tests: `runtime/src/{aot_property_tests,aot_scalar_tests,tests,tests_fixed_aot}.rs`
- `compiler/registers.mjs`
- `tools/{firmware,firmware-package-policy,verify-firmware}.mjs`
- `platforms/esp32s3/src/lib.rs`, `platforms/esp32s3/main/uvm_network.c`
- the related tests and docs

### Free now
`runtime/src/{values,collections,object_shapes,gc,async_state}.rs`, `compiler/{classes,iterators,collections,control-flow}.mjs`, `platforms/esp32s3/Cargo.toml`, `platforms/esp32s3/sdkconfig*.defaults`.

### Conflict of compiler changes
Compiler changes (#4, #6) alter emitted bytecode and IR. That collides with phase 2's oracle updates in `tests/register-allocation.test.mjs` and `aot/tests/lowering.rs`. Develop them now in a separate worktree, then regenerate the oracles once after phase 2 merges.

### Memory context (memory notes)
- Music's minimum free internal RAM is 423-839 B.
- The voice assistant fills 97-99% of its 4 MB app partition.
- Network firmware sets `CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=256`, and the threading overlay sets it to 0.
- The benchmark uses the base value, 16384. It therefore measures the all-internal regime.

---

## 2. The board profile as arbiter

| Question | Investigators | Board verdict |
|---|---|---|
| PSRAM placement (brief: ALWAYSINTERNAL=256) | R1, R2, R3: refuted, base config is 16384 | **Refuted for this build (measured)**: 0 PSRAM allocations, D-stall ≤11%. The value 256 applies only to network builds and 0 to threading builds. Real apps run there, so repeat the bench under the network overlay before any D-cache decision (§6). |
| Cost of one malloc+free pair | R1: 6.9-13.6 µs per case; R3: 10.3 µs per String clone (fit) | **About 8.1 µs (1,950 cycles) per pair (measured)**, of which about 4 µs has interrupts masked. It does not change with cache or O2 because the heap code is in IRAM. A String clone with Rust glue is about 10 µs, consistent with R3. R1's per-case spread is stall inflation and differences in allocation paths. |
| Atomic flag loads | R1: minor (1-3%) | **1.3-7.9 µs/op, 3-9% of CPU-bound cases (measured).** `__atomic_load_1 → __atomic_s32c1i_load_1`, twice per tick and checkpoint. Phase 2's interrupt word removes them only if it compiles to an inline `l32i`+`memw` (item C1 in §5). |
| for-of residual (R2: 490-630 µs unexplained) | R2: probably I-fetch | **Confirmed.** Heap walk is 275 µs exclusive / 360 inclusive, more than R2's 165-215 µs estimate. I-stall is 47% (403 µs, instrumented build). |
| json-parse residual (R3: 460-530 µs unexplained, H1-H4) | R3: H1 (I-cache) likely | **H1 confirmed:** I-stall 59% (435 µs). Heap walk 129/155 µs. The 32 KB I-cache brings it to 309 µs (measured). |
| Is closure-call 135 or 215 µs? | R1: layout caution | **Layout sensitivity confirmed.** Same IR: 135 µs (p1), 215 µs (instrumented), 87 µs (32 KB I-cache). Default-cache timing of call-heavy cases moves by up to ±60% with unrelated code changes. |
| Rust opt-level | R1 F8d: keep "s", larger code raises the miss rate | **Refuted (measured).** O2 alone: CPU-bound cases −12..−20%, call-heavy cases −10..−36% even on the 16 KB cache. Flash +60,704 B. |
| class-allocation strict share: 70.7% (R1) vs 42.9% (board) | | Same fact, different metrics: inclusive under `fn_7_strict` vs case-function self share. Both confirm that the constructor runs strict on every `new`. |
| array-index read/write | R2: helper-bound, no allocation, reconciled | Confirmed (IPC 0.66, I-stall 5%). The board adds **memcpy of 7.1-8.1 µs/op** from frame register initialization (`Vec<Option<Value>>::resize`/`extend_with` in `push_frame`, `execution.rs:241`) even with spare vectors. S0.5 must remove it. |
| GC cost | R1: minor (1-2.4%); R3: 8-16 µs per parse | GC bucket per op: ofr 0.8, closure 7.9 (the gate alone, called about 4 times per op), for-of 32, json 36, class-allocation 166 µs. Collections are 1-2 ms each (est. = bucket × interval) and O(heap). Moderate now; grows with application heap size. |
| Ticks | R1: 4.5-12%; R3: strict instruction ≈1.51 µs | Tick + atomic buckets (exclusive): cfr 20, method 35, index read/write 11, push-pop 11, map 8, buffer 4-5 µs/op; string cases 10-22 µs while strict. Phase 2 removes most of these. |
| IRAM pinning (R1 F8a) vs 32 KB I-cache (board B1) | | The cache is measured and covers all code for 16 KB. IRAM pinning costs similar RAM and needs a hot list that changes after every fix. Keep pinning only as a fallback for builds that cannot take the cache. |

### Verdicts on the brief's candidate causes
- **PSRAM:** refuted for this build.
- **Per-call frame Vec:** confirmed for closure and method (4-5 allocations per call). Index paths reuse spare vectors but pay memcpy initialization.
- **`Value::String` clones:** confirmed and large.
- **`retained_storage_bound`:** cached and cheap. The real walks are `check_growth` → `storage_bytes` and `non_value_storage_bytes`.
- **`collect_cycles_if_needed`:** the gate costs about 0.5-0.8 µs per call; real collections are about 1-2 ms each.
- **Decorator scaffolding:** confirmed, class-allocation only.
- **Rc/RefCell churn:** minor.
- **Atomics:** 3-9% of CPU-bound cases.
- **Soft double:** minor except empty-loop and direct-call, where it is 67-69%.
- **Locks:** only the heap lock (part of the malloc cost).
- **Added:** I-fetch stalls (largest single term in call-heavy cases) and window exceptions (59-256 per op, about 3-14%).

---

## 3. Cost model and per-case reconciliation

### Unit costs

| Unit | Cycles | µs | Basis |
|---|---:|---:|---|
| Instruction at IPC 0.62 (in cache) | 1.6 | | measured, all cases |
| Simple helper (tick, numeric move/const, checkpoint, set_number) | 120-360 | 0.5-1.5 | R3 fit: one strict instruction ≈1.51 µs; board tick buckets |
| malloc+free pair (internal heap, IRAM code, heap lock) | ≈1,950 | ≈8.1 | measured |
| `String` clone plus its later free | ≈2,470 | ≈10.3 | R3 fit, consistent with board |
| Generic property frame (fn 3/fn 6) with numeric key, in cache | ≈9-10k | ≈37-41 | array-index-read whole op 41 µs, 6.6k instructions (measured) |
| Same frame with a string key (3 key copies) | +≈7.5k | +≈31 | 3 × String clone |
| Full value-heap scan, benchmark heap (≈600 values, 16.6 KB) | ≈36k | ≈150 | R1: 1.18 ms per 8 scans per `new`; O(live values) |
| Scheduler walk (`non_value_storage_bytes`) | ≈4k | ≈18 | measured 13.6% of push-pop |
| Cycle collection on the benchmark heap | ≈0.25-0.5M | ≈1-2 ms | GC bucket × interval (est.) |
| Flash I-cache line fill (32 B, QIO 80 MHz) | ≈240-260 | ≈1 | est. |
| Window overflow/underflow exception | ≈20-30 | | est.; 59-256 per op measured |
| Soft-float double operation | 40-100 | | ROM; empty loop is 165 cycles |
| `__atomic_load_1` libcall | ≈20-30 | | est. from measured totals |

### Estimated p1 stall component per case
p1 stall ≈ p1 µs × 240 − instructions ÷ 0.62 (est.). Instruction counts are layout-invariant (same IR).

| Case | Stall (µs) | Share |
|---|---:|---:|
| closure | ≈41 | 30% |
| method | ≈488 | 70% |
| class-field-read | ≈62 | 40% |
| class-field-write | ≈40 | 29% |
| for-of | ≈393 | 44% |
| json | ≈388 | 55% |
| class-alloc | ≈3.49 ms | 50% |
| everything else | ≈0 | |

### What one operation executes, per case
Columns: instr/op, allocs/op and I-stall % are measured on the default-cache instrumented build. "Model" uses the units above.

| Case | p1 µs | instr/op · IPC | allocs | What one op executes (counted/static) | Model → verdict |
|---|---:|---|---:|---|---|
| empty-loop | 0.69 | 107 · 0.65 | 0 | native loop: `__ltdf2` + 2 × `__adddf3` | 165 cycles measured; soft-float 0.46 µs. Explained. Only integer induction (S1c/S3a) helps. |
| direct-call | 0.49 | 178 · 0.63 | 0 | inlined scalar kernel `twice` (soft fmul + fadd) | Explained. Nothing to do. |
| closure-call | 135.4 | 14.0k · 0.27 | 3.95 | **Caller:** checkpoint, set_number, tick, move, then INVOKE. **Invoke chain:** `async_value` args Vec (alloc); `invoke_receiver`: `captures.clone()` (alloc) + `extend` realloc (alloc+free); `call_values`: `vec![None;6]` (alloc) + a child `Machine` of about 30 fields + `run_current` (GC gate, bound). **Callee fn 32 fast:** try_get_number, cell_get, add, cell_set, const, return, with about 4 checkpoints and ticks. | 22.6k cycles + ≈10k stall = 32.5k ✓. Allocations ≈32 µs; invoke chain ≈40-60 µs; stall ≈41 µs. |
| method-call | 696.5 | 31.1k · 0.18 | 10.1 | **Caller:** about 25 helpers (3 checkpoints, 3 set_number, 10 ticks, 6 moves, const `'twice'`). **Kernel declines** (Dictionary receiver, Callable value) → **fn 3 frame:** prepare_call, 10 ticks, 2 prototype walks, 3 key copies, finish_call. **INVOKE_METHOD chain:** args Vec, `values[1..].to_vec()`, `captures.clone`, push realloc, `vec![None;8]`, child Machine. **Callee fn 9:** cell_get of an unused class-environment capture, fmul. | 50k + 117-129k stall ✓. Lookup frame 27% (202 µs), invoke 37-42% (275-307 µs incl.), allocations 88 µs. |
| class-field-read | 155.3 | 13.9k · 0.33 | 4.86 | **Loop:** checkpoint, 3 set_number, 5 ticks, 3 moves, const `"x"` (2 String clones). **Kernel declines** (Dictionary) → **fn 3 frame:** 10 ticks, 2 walks, 3 key copies, finish, try_get_number. | 22.5k + 14.8k stall ✓. Frame 48% (83 µs instrumented); allocations 27-32 µs. |
| class-field-write | 138.1 | 14.7k · 0.40 | 4.85 | About 42 helpers; fn 6 frame (11 ticks, op 19, op 2 through `existing_data_store`) | 23.6k + 9.5k stall ✓ |
| object-field-read | 34.4 | 5.1k · 0.62 | 1.96 | 14 helpers; **kernel hit** (`cached_slot`); 2 String clones (`const "count"` + move) | 8.2k cycles = measured ✓. malloc 16 µs (46%), clone glue 6, tick+atomics 4. This is the template for #3 and #7. |
| array-index-read | 41.1 | 6.6k · 0.66 | 0.02 | **Kernel declines** (Array receiver, Number key) → fn 3 frame with spare vector: memcpy initialization ≈7 µs, 10 ticks, 4 moves, op 18 (returns Undefined for arrays), const, eq, condition, op 1 array arm, finish. About 37 helpers. | 10.0k ✓, purely helper-bound |
| array-index-write | 44.5 | 7.2k · 0.66 | 0.02 | Same through fn 6 (11 ticks, op 19, op 2 scalar array store). About 40 helpers. | 10.9k ✓ |
| array-push-pop | 127.6 | 19.5k · 0.61 | 0.08 | **op 6 push:** `needs_storage_budget` → Scheduler walk (13.6%), plus `check_growth` → **full heap scan** (52%). Then op 7 pop, op 33, generic add, 8 moves. | Heap walk 66.8 µs exclusive / 87.7 inclusive ✓ |
| array-for-of | 890/elem | 73.9k · 0.36 | 8.21 | **op 174:** Scheduler walk; `iterator_next` scan; `iterator_result`: `new_object` (room + scan + RcBox) and 2 × put (key String, scan, shape append, slots push). **Drop of the previous result** (2 frees). **2 const + 2 move String clones** (`'done'`, `'value'`). op 1 `done`; kernel hit on `value`. **GC every 64 elements.** | 119k + 94k stall ✓. Walk 275/360, dispatch 202, lookup 129, allocations 59, GC 32. |
| string-equals | 46.2 | 6.7k · 0.62 | 1.92 | **Strict** (S0.2 cause): 17 ticks + 16 helpers; 2 String clones (move, `const 'gamma'`) | 17×1.51 + 2×10.3 = 46.3 ✓ |
| string-switch-6 | 120.1 | 16.5k · 0.60 | 6.69 | **Strict:** 34 ticks + 31 helpers; 7 String clones, 6 of them case-label constants | 123 predicted vs 120 ✓ |
| string-concat | 82.1 | 11.4k · 0.60 | 5.68 | **Strict:** 17 ticks + 16 helpers. Move clones of both operands; add does 2 × `display()` copies + a `push_str` realloc; move clone of the result. | 82.4 ✓; about 70% allocator |
| map-get | 49.0 | 7.4k · 0.63 | 1.96 | **Fast:** 12 ticks; 8 moves, 2 of which clone `'kitchen'`; op 161 (dispatch → linear `Table::find`); op 33; condition; boxed add | 41-42 + dispatch stalls ✓ (−16%) |
| buffer-index-read | 16.1 | 2.6k · 0.65 | 0 | 3 checkpoints, about 5 flushes, 3 ticks, 2 Rc moves; buffer_op 7 (32-slot slice fill, 15 KB `operation_with`, soft-float index checks, u8 load) | 11.5-13.9 + window spills ✓ |
| buffer-readInt16LE | 23.8 | 3.8k · 0.65 | 0 | 3 checkpoints, 7 flushes (5 re-store loop invariants), 6 ticks, 4 moves, buffer_op 26, boxed add | 17-20 ✓ |
| class-allocation | 6,943 | 514k · 0.31 | 122 | **fn 29:** GP(Point,`prototype`) frame; op 0 `new_object` (scan); op 5 args array (scan); 3 × push (scan). **INVOKE ctor:** allocations + child Machine. **ctor fn 7:** enters strict at pc 30 on every call (about 142 strict instructions); **21 GP frames** (10 metadata reads, 7 `.length`, 3 `args[i]`, 1 `prototype`); 3 SP frames; 3 defineProperty (scan each); 7 `runInitializers` loops over empty arrays. Totals: about 114 String copies; 8 heap scans + 8 Scheduler walks; GC every about 25-32 `new`s. | 828k + 838k stall ✓. Dispatch 1.42 ms, walk 0.85/1.11 ms, lookup 0.80, frames 0.78/1.08, clone 0.72, GC 0.17 ms. |
| json-parse | 701 | 46.6k · 0.26 | 12.74 | **op 129:** exact Scheduler walk (budget); GC gate; `with_storage_scope` → full heap scan. 1 `new_object`. **Per key:** `Vec<u16>` + `from_utf16` String + `set()` (property walk, value clone, put, shape transition). Plus 2 text clones by move. | 75k + 93k stall ✓. Parse 278/463, walk 129/155, allocations 62, GC 36. |

**Conclusion.** No residual is left unexplained. Every case is the listed helper/allocation/scan work at IPC about 0.62 plus flash stalls. The stalls are large exactly where many distinct runtime functions are touched per iteration: frames, the invoke chain, dispatch arms and scans.

---

## 4. The fixes in rank order

Each fix lists its measured basis, exact locations, the change, the safety argument, tests, gains, and its dependencies on phase 2.

**Gate metrics.** "Counter target" means instructions/op and allocs/op from the counter build (§6). These are layout-insensitive gate metrics.

### #1 S0.7: O(1) storage accounting (new S0 item)

**Measured basis:**
- `check_growth → storage_bytes`: 52.3% of push-pop, 37.5% of for-of, 12.8% of class-allocation;
- `non_value_storage_bytes`: 13.6% of push-pop and 3.8% of class-allocation;
- `with_storage_scope` scan: 15% of json.

**Where (HEAD):**
- `runtime/src/values.rs`: `storage_bytes` :519, `storage_bound` :529-540, `scan_storage_bytes` :545, `check_growth` :611-640, `room` :642-669, `with_storage_scope` :493-504;
- `runtime/src/execution.rs:565-569` (value-op `other`) and the buffer-op budget at :486-487;
- `runtime/src/lib.rs:2645-2653` (`non_value_storage_bytes`);
- `runtime/src/async_state.rs:143` (`Scheduler::storage_bound`, already maintained);
- `async_execution.rs:555` and `execution.rs:879,889` (other exact users).

**Change:**

(a) `check_growth`:
- Candidate bound: `json_storage_bound.get().or(storage_bound.get())`.
- If `bound + other + additional < 3/4 · MAX_STRING_STORAGE_BYTES`, use it. Otherwise call `storage_bytes()` (exact scan, resets the bound), exactly as the JSON branch already does. The rest of the function is unchanged.
- `with_storage_scope` seeds `json_storage_bound` from `storage_bound()` instead of `storage_bytes()`.
- Add a `#[cfg(debug_assertions)]` decision oracle inside `check_growth`. It computes the exact total and asserts that the `gc_requested` and error decisions are identical. The existing `debug_assert!(bound >= scan)` in `storage_bound()` remains the invariant check, so every debug test run validates the change.

(b) `value_operation` (after phase 2):
- Add `non_value_storage_bound()`, using `asynchronous.storage_bound()`. Pass it as `other` only when `values.storage_bound() + other_bound + growth_bound(op,args) < 3/4 quota`; otherwise pass the exact sum as today.
- `growth_bound` is a small per-op function for the whitelisted hot ops:
  - op 6 push: Σ(VALUE_BYTES + string_bytes) of the pushed arguments;
  - ops 173/174: object, iterator and result constants plus the value's string bytes;
  - op 0, op 5: OBJECT_BYTES / Array header.
- Any other op stays exact. This guarantees that no `check_growth` inside the op reaches its slow path with an inexact `other`.

(c) Optional, measure first: `room()` prunes its Weak lists only when `len ≥ 2 × live_after_last_prune` or at `MAX_CONTAINERS`, with an exact recheck before failing. In that case the GC gate (`gc.rs:487-530`) must prune before any count-driven collection decision, so GC decisions stay identical. R1/R3 measured only 1-3 µs here, so it is low priority.

**Why safe:**
- `storage_bound` is already an upper bound. It is raised by every `check_growth`, reset by every exact scan, and forgotten after collections (`gc.rs`, `forget_storage_bound`), and it is already used for the owner bound.
- If bound + other + additional < T, then exact ≤ bound gives exact total < T, so the old code would also have set no `gc_requested` and raised no error.
- If bound + other + additional ≥ T, the exact scan runs, exactly as before.
- The quota trap, its message, its location and every `gc_requested` decision are therefore identical. Only the number of scans changes.
- Shared by the interpreter and AOT, so parity is automatic.
- Per-owner `Registry`, so threads are unaffected. Frozen blocks are accounted separately.

**Tests:**
- `runtime/src/values.rs` tests:
  - update the scan-count assertions in `json_budget_music_heap_scans_and_benchmark` (≈ :2944-2990: `21` exact scans per parse → at most 1 per scope; the scoped case → 0 when the bound is valid);
  - new `ordinary_growth_does_not_rescan_below_pressure` (1,000 push/put/`new_object` → `storage_scans` ≤ 1);
  - new `growth_decisions_match_exact_oracle_near_pressure`: drive storage to 3/4 − ε and to the quota through push, put, JSON and iterator results; compare the failing operation index and `gc_requested` with a registry forced to exact mode;
  - new `collection_forgets_bound_then_rescans_once`;
  - keep `storage_bound_covers_declared_growth_until_the_next_exact_scan` (:2431).
- `runtime/src/gc_tests.rs` pressure tests.
- `tests/native-records.test.mjs` quota numbers unchanged.
- The quota cases in `tests/json.test.mjs` and `json-aot.test.mjs`.
- For (b): async and timer quota tests plus `tests/threads*.test.mjs`.
- `cargo test --workspace`, `npm test`.

**Moves (est.):**

| Case | (a) | (a)+(b) |
|---|---|---|
| array-push-pop | 128 → 50-55 µs | 35-40 µs |
| json | −130..−155 µs | −5..−10 more |
| class-allocation | −0.85..−1.1 ms | |
| for-of (if #4 is not applied; still matters for Map/Set/string iteration) | −275..−360 µs/elem | |

Counter target: push-pop instructions/op from 19.5k to ≤10k. Real apps gain more, because scan cost is O(heap).

**Phase 2:** (a) touches no phase-2 file and can land at any time. (b) edits `execution.rs` and `lib.rs`, so it waits for the phase-2 merge.

### #2 S0.13a: measurement fix and 32 KB I-cache (configuration track; new)

**Measured basis:** the four configuration builds (§1.2 of `board-profile.md`). With the 32 KB I-cache and 64 KB D-cache, I-stall falls to 3-5%, except method (22%) and class-allocation (25%).

**Change:**
- **Gate first (applies to phase 2 now).** The design's ±3% bench gate cannot work on the 16 KB cache: closure-call moved 135 → 215 µs with an identical instruction count. Gate on:
  1. instructions/op and allocs/op from a counter build (`board/hotspot.c` and `worktree-instrumentation.diff`, profiling-only, 250 Hz, about 36k samples). These are layout-insensitive.
  2. Timing on a bench build with `CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y`, where layout noise is small.
  3. Default-cache timing, reported for information only, with a ±15% band for the I-fetch-bound cases.
- **Then the configuration.**
  - New overlay `platforms/esp32s3/sdkconfig.icache32.defaults` with `CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y`. A/B the 64-byte line option.
  - A/B `CONFIG_ESP32S3_DATA_CACHE_64KB=y` separately. The board profile measured the two together, so the I-cache and D-cache shares are not split yet.
  - After phase 2, the builder (`tools/firmware.mjs`) selects the overlay by default for headless and bench builds, and for GUI/network builds that pass the RAM gate, with a `--icache 16k` override.
  - Music cannot take it today (423-839 B minimum free internal RAM). S0.4's internal-RAM saving (+19-25 KB est., design) is the funding source.

**Why safe:**
- It is configuration only, with no semantic effect.
- The IRAM capacity loss (358,144 → 341,760 B, measured) is enforced by the link.
- The RAM gate is the design's rule 4.

**Moves (measured, default → 32K I-cache + 64K D-cache):**

| Case | µs |
|---|---|
| closure | 215 → 87 |
| method | 737 → 245 |
| class-field-read | 174 → 92 |
| class-field-write | 152 → 97 |
| for-of | 857 → 504 |
| class-allocation | 6,933 → 4,234 |
| json | 737 → 309 |
| CPU-bound cases | unchanged |

The value shrinks as #1, #4, #6, #7 and #8 shrink the working sets, but it stays worthwhile for LVGL, network and audio code in real apps (unmeasured).

**Phase 2:** the overlay file is new and can land now. The builder selection edits `tools/firmware.mjs`, so it waits for phase 2.

### #3 S0.8: class instances start Shaped (new S0 item)

**Measured basis:**
- The class-field read/write IR is identical to object-field-read's, which hits the kernel at 34.4 µs.
- The decline comes only from `Properties::default()` for objects with a prototype (`values.rs:678-682`). That makes `cache_identity()` `None` (`object_shapes.rs:262-268`), so `cached_slot` returns `None` (`:536`).
- 32K-cache confirmation: class-field-read stays at 92 µs against 34 µs for object-field-read. The gap is pure work.

**Where:** `runtime/src/values.rs:671-692` (`new_object`). Nothing in the AOT changes.

**Change:** `properties: self.shapes.empty()` for every new object. This also covers `Object.create(proto)` and class instances.

**Why safe:**
1. **Shaped holds only plain data properties.** `Shapes::push` appends only when `plain(&property)` (`object_shapes.rs:524-534`). Accessors, non-plain flags, freeze and seal go through `dictionary()`, and the kernel then declines as today.
2. **Own data shadows the prototype chain.** `values::property` (`values.rs:459-480`) returns the first property found, starting with own properties. So op 18/19 yield `Undefined` when an own data slot exists, and op 1/op 2 act on that slot. That is exactly the own-slot kernel's result. The kernel's AOT proof (`aot/src/property.rs`, "own-data property kernels") makes no prototype assumption.
3. **`setPrototypeOf` still deopts.** It calls `dictionary()` (`values.rs:≈1229`), so the existing test `shaped_records_deopt_for_prototypes_and_accessors` (:2747) still holds. The invariant becomes "a Shaped object's prototype never changes after creation".
4. **Bounded shapes.** There is one transition chain per class. `MAX_SHAPES` (512) and `MAX_SHAPE_BYTES` fall back to a dictionary as today. Insertion order is preserved, so `Object.keys` and stringify are unchanged.
5. **Packed records are unaffected.** The packed `direct` path already checks `prototype.is_none()` (`values.rs:775`).

**Pre-merge audit:**
- every `shape_id()`, `cache_identity()` and `is_packed()` consumer, plus `frozen.rs` (it must walk properties generically);
- `Properties::storage_bytes` must be identical for Shaped and Dictionary with the same properties. Commit 0ed90fcac claims quotas were preserved; verify it.

**Tests:**
- `values.rs` tests:
  - `class_instances_start_shaped`;
  - `own_data_slot_shadows_prototype_accessor` (prototype getter `x` plus an own `x`: the interpreter and AOT both read the own value);
  - `prototype_accessor_without_own_slot_runs_the_getter`;
  - `frozen_instance_declines_set`;
  - `define_property_with_flags_deopts`;
  - storage-bytes parity, Shaped vs Dictionary.
- After the phase-2 merge: `aot_property_tests.rs`, checking hit counts for class instances.
- `tests/class-libraries.test.mjs` and `library-aot.test.mjs` (decorators, accessors, private fields, inheritance).
- Key order of instances under stringify.
- `UVM_REQUIRE_LLVM=1 npm run test:aot`.

**Moves (est.):**

| Case | Change |
|---|---|
| class-field-read | 155 → 28-35 µs |
| class-field-write | 138 → 30-40 µs |
| class-allocation | −≈0.3 ms (its 3 SP frames measured 285 µs) |
| method-call | none (the method lives on the prototype; see #7) |

Counter target for class-field-read: instructions 13.9k → ≈5.1k, allocs 4.86 → 1.96. This also speeds up class instances in all simulator and firmware apps.

**Phase 2:** none, because `values.rs` is untouched by phase 2. The AOT tests come after the merge.

### #4 S0.10: guarded index loop for `for-of` over arrays (compiler only, same opcodes; new)

**Measured basis:** 890 µs/element. It covers iterator-result allocation, 4 scans, 8.2 allocs, 4 string clones, GC every 64 elements and 47% I-stall. Design S2c does this only after the typed stages land, about 10 weeks out.

**Where:**
- `compiler/iterators.mjs:29-36` (`builtinType`, the builtin branch of `prepare`);
- `compiler/collections.mjs:39-46` (`iterator`, `next`, `value`);
- `compiler/control-flow.mjs:64-95` (`enumerate`).

**Change.** For builtin records whose static type is an array (`lib.array(type)`, `compiler/library.mjs:43`), not `for await`, and with custom protocols off, emit:

```
isArr = VALUE_OP 47 (Array.isArray, library.mjs:590)
JUMP_FALSE isArr -> existing iterator setup (COLLECTION.ITERATOR …)
i = 0; lengthKey = CONST 'length'            (hoisted; no per-element clone)
step: if index-mode: len = VALUE_OP 1(src, lengthKey); LT i,len -> exit; v = VALUE_OP 1(src, i); i = i + 1
      else: existing next/done/value
shared body (unchanged binding code, so per-iteration CELLs stay as today); continue → step
```

**Why safe:**
- **Exact iteration semantics.** The built-in Array iterator re-reads `length` at every step, reads holes as `undefined`, and its iterator and result objects are never observable in a builtin for-of. There is no IteratorClose for builtin records.
- **Direct VALUE_OP 1 is equivalent to the helper.** On an `Array`, VALUE_OP 1 (`values.rs:962-970`) returns exactly what `__get_property` returns, because ops 18/19 return `Undefined` for non-objects (`values.rs:1160-1176`). So the helper frame is unnecessary.
- **Other values keep today's path.** Values that are not arrays despite their TS type (TS is not sound before S1a), and Map/Set/String/Buffer, all fall through to the iterator path.
- **Frozen arrays.** Verify what op 47 returns for `Value::Frozen`. Op 1 has a Frozen arm, so either outcome gives identical values. If unsure, keep Frozen on the iterator path.
- **Parity is automatic:** it is the same bytecode for the interpreter and the AOT.
- **Bounded:** no new opcode, no format change, about 10 extra instructions per loop.

**Tests:**
- `tests/collections.test.mjs` and `collections-aot.test.mjs`:
  - push or pop while iterating;
  - holes (`[1,,3]`);
  - `length` growth;
  - break, continue, return and labelled loops;
  - nested loops;
  - closures that capture the loop variable on each iteration;
  - destructuring `for (const [a,b] of pairs)`;
  - a value cast to an array that is not one;
  - Map, Set and string loops unchanged.
- `tests/iterator-reachability.test.mjs`.
- `tests/packed-memory.test.mjs` (packed arrays).
- Frozen-array `for-of` in `tests/threads.test.mjs`.
- `tests/labelled-async-loops-aot.test.mjs` (await inside the body).
- Oracle regeneration: `tests/register-allocation.test.mjs`, `aot/tests/lowering.rs`.

**Moves (est.):**
- array-for-of: 890 → 10-20 µs/element. The remaining cost is 2 value ops, LT, ADD and polls.
- Counter target: allocs 8.21 → 0; instructions 74k → ≤6k.
- It also removes for-of's GC pressure. Real apps iterate arrays everywhere.

**Phase 2:** no phase-2 file is touched, but the emitted IR changes. Merge after phase 2 and regenerate the oracles once.

### #5 S0.4: shared `Str` (design stage, ranked by measured data)

**Measured basis:** String-clone allocations per op:

| Case | Allocs/op |
|---|---|
| object-field-read | 1.96 |
| class-field (after #3) | ≈2 |
| method | ≈5 |
| string-equals | 1.92 |
| string-switch | 6.69 |
| string-concat | 5.68 |
| map-get | 1.96 |
| json | ≈2 text clones |
| class-allocation | ≈114 (before #6; ≈10-20 after) |

At about 10 µs each, these are 41-53% of what remains after the cache fix (`board/buckets-o2-cache.txt`).

**Where:** as in design §12 S0.4.

**Additions to the design:**
- String+String concatenation allocates once with exact capacity, plus in-place append for a uniquely owned destination (`execution.rs` `operation::<4>`).
- `same_value_zero` and `Table::find` take a pointer-equality fast path.

**Why safe and tests:** as in the design. Add an allocation-counting test per hot opcode (CONST, MOVE, argument copy, property key).

**Moves (est., after phase 2):**

| Case | After S0.4 |
|---|---|
| object-field-read | 31 → 12-15 µs |
| string-equals | ≈20-25 → 4-7 µs |
| string-switch | ≈70-85 → 10-15 µs |
| string-concat | ≈55-65 → 12-20 µs |
| map-get | ≈43 → 22-27 µs |
| method | −≈45 µs |
| class-allocation | −≈0.7 ms if done before #6, −≈0.1 ms after |
| json | −≈20 µs |
| internal RAM | +19-25 KB (design est.), which funds #2 |

**Phase 2:** S0.4 changes `Value` in `lib.rs` and touches every phase-2 file, so it starts after the merge.

### #6 S0.11: decorator-free lowering of undecorated classes (compiler, same opcodes; pulled forward from S2a)

**Measured basis:**
- `Point` has no decorators, yet each `new` executes about 170 instructions.
- 21 generic GET frames at about 89 µs each, 1.87 ms in total (measured).
- 7 `runInitializers` loops over empty arrays.
- `enter_strict` at fn 7 pc 30 on every call. The reload guard at pc 30 is the `init0` metadata read.

**Where:** `compiler/classes.mjs`: `definition` :290-392, `fields` :393-408, `initializeInstance` :447-452, `runInitializers` :193-202.

**Change.** When the class has no class decorators and no member has decorators or `accessor`:
- do not create `instanceExtras`/`staticExtras`/`classExtras`, `init${i}` or `extra${i}`, and skip all `runInitializers` loops;
- for non-computed keys, emit `fn.loadConstant(key)` at the use site instead of reading `environment.key${i}`;
- computed keys are still evaluated once during definition, in source order, and stored as today;
- keep `brand`/`backing`/`base`/`class` environment entries only when they are referenced.

Sub-item (b): a method captures the class-environment cell only when it uses `super`, private names, the class binding or static `this`. This is a prerequisite for a capture-free scalar invoke later.

**Why safe:**
- Decorated classes keep the identical lowering.
- For undecorated classes the initializer arrays are provably always empty.
- Field definitions and initializer expressions keep their order and receivers.
- `Object.keys` order is unchanged.
- It is bytecode only, so interpreter/AOT parity is automatic.

**Tests:**
- `tests/class-libraries.test.mjs` and `library-aot.test.mjs`:
  - decorator ordering and `addInitializer` (unchanged path);
  - undecorated classes with static blocks, private fields and methods, computed keys whose side effects show order, inheritance with `super`, parameter properties, field initializers that reference `this`.
- `examples/classes`.
- A bytecode assertion: `new Point(...)` executes ≤30 instructions in the constructor.
- Oracle regeneration.

**Moves (est.):**
- class-allocation: 6.9 ms → 1.5-2.5 ms alone; → 0.5-0.9 ms together with #1 and #3.
- It removes the pc-30 strict entry for undecorated classes.
- Flash: smaller definition and constructor functions; the voice-assistant share is to be measured, against 317,671 B of definitions today.
- S2a later replaces this lowering for UVM38 packages, so this is an interim win of 3-5 days.

**Phase 2:** `compiler/classes.mjs` is free. The oracles collide, so merge after phase 2. Design stage P (`unusedClassMembers` in `classes.mjs`) should be sequenced after #6.

### #7 S0.9: frame-free array kernels and generalized GET kernel (new S0 item)

**Measured basis:**
- index read and write are fn 3/fn 6 frames on every element (41/45 µs; the kernel-hit template is about 8-12 µs without string keys);
- method lookup frame: 202 µs (instrumented);
- voice-assistant buffer and string field reads: 248/292 µs (memory note);
- 4 remaining frames per `new` after #6.

**Where:** `runtime/src/async_execution.rs:25-175` (`property_call`); phase 2 is editing this function.

**Change.**

(a) **Array receivers (AGENTS-compliant: an existing own scalar data slot).**
- GET: `Value::Array` with a Number key accepted by `numeric_array_index` (the function op 1 uses, `values.rs:962`), or the key `"length"`. The result is exactly op 1's: `items.get(i)`, `None` → `Undefined`. Scalar results only.
- SET: in-range index, scalar value, non-frozen array whose packed kind accepts the value. Commit through the same store routine op 2 uses. Decline anything that could fail, such as growth or a kind mismatch.

(b) **Generalized GET.**
- Object receiver with a String key: run op 18's walk (`values::property(o, key, |p| p.accessor)`). Decline on an accessor. Otherwise the result is `values::get(receiver, key)`, which is op 1's object arm. Any value kind is allowed: Callable, Object, Array, String, Buffer.
- String results enter the existing peak check conservatively: `peak + 2·len` (decline near the limit, as the code already does for key copies). They are assigned through `assign`.
- Decline on any `Err` or borrow failure. GET is a pure read, so the fallback frame reproduces the exact trap.

(c) Optional: SET of reference values (Object/Array/Callable/Buffer, with no string growth) into an existing own writable data slot.

**Why safe:**
- The kernel calls the same Rust operations the helper's bytecode calls, and skips only the frame, the ticks and the key copies.
- Instruction charges stay `kernel.instructions`, with `return_pc` as today.
- The GC boundary (`collect_cycles_if_needed`) and the failure checks stay where they are.
- Symbol keys, Frozen and exotic receivers decline.

**Approval needed.** (b) and (c) change the AGENTS.md sentence "property kernels must prove the complete accessor fallback and may bypass a frame only for an existing own scalar data slot". The memory note records that the user chose typed lowering over extending kernels, so this needs explicit user sign-off. S2d deletes all of it for UVM38 packages.

**Tests:**
- `aot_property_tests.rs`:
  - arrays: holes, out of range, negative or fractional index, `"length"`, packed kinds, frozen arrays, string elements (decline);
  - prototype methods and getters on the chain (decline, then call);
  - string results near the 4 MiB limit (decline, then exact trap);
  - own data shadowing an accessor.
- `tests/collections-aot.test.mjs`, `class-libraries.test.mjs`, `json-aot.test.mjs`.
- `UVM_REQUIRE_LLVM=1 npm run test:aot` (interpreter vs native comparisons).

**Moves (est.):**

| Case | Change |
|---|---|
| array-index-read | ≈33 → 8-12 µs |
| array-index-write | ≈36 → 9-13 µs |
| method-call | −170..−200 µs |
| class-allocation | −0.15..−0.3 ms after #6 |
| voice-assistant ref field reads | 248/292 → 15-30 µs with #5 |

Counter target for index-read: instructions 6.6k → ≤2k.

**Phase 2:** same function, so it lands after the merge.

### #8 S0.5 extended: frame arena plus lean INVOKE

**Measured basis:**
- closure: invoke 99 µs exclusive / 166 inclusive (instrumented); allocations 3.95/op.
- method: invoke 196 / 275.
- memcpy frame initialization: 7-8 µs/op in index cases.
- After the 32K cache, allocation is 48-53% of closure and method.

**Where:**
- `runtime/src/execution.rs:241-347` (`push_frame`, `finish_call`);
- `runtime/src/lib.rs:101-108, 2615` (spare vectors);
- `runtime/src/async_execution.rs:213-253` (`try_scalar_call`), `:322-400` (`run_current`, `call_values`), `:487-545` (`invoke_receiver`), `:696` (`values[1..].to_vec()`).

**Change.** As in the design's S0.5, plus:
- Arena slots are left `None` by `finish_call`, which must drop them anyway. Push only bumps a pointer, so there is no initialization memcpy.
- INVOKE/INVOKE_METHOD of a synchronous, non-generator compiled `Callable::Function` builds the callee frame directly in the arena from captures (Rc clones), receiver and arguments. It calls the native function through the compiled program table, then uses the existing `finish_call`. There is no args Vec, no `to_vec`, no `captures.clone`, no realloc and no child `Machine`.
- Remove the duplicate `try_scalar_call` in `call_values`.
- Async functions, generators, native and bound callables, constructors, and calls from native helpers (`Array.map` and others) keep the current path.

**Why safe:**
- Call depth is counted per frame as today.
- Exceptions and finally ordering use the direct CALL path that `finish_call` already handles.
- Budgets: desktop budgeted execution keeps the existing path.
- Binding dependencies are tracked on the same `Machine`, replacing the child-`Machine` merge.

**Tests:**
- `tests/native-calls.test.mjs:100-107` (depth 32 through closures);
- `tests/finally.test.mjs`;
- closures with per-iteration `let`;
- reactive binding dependencies through closures (`tests/widget-records.test.mjs`, UI binding suites);
- async and generator suites;
- `runtime/src/gc_tests.rs` (arena roots);
- reset and panic cleanup.

**Moves (est.):**

| Case | Change |
|---|---|
| closure | 135 → 40-60 µs |
| method | −100..−150 µs |
| index cases without #7 | −7 µs each (memcpy) |
| class-allocation constructor invoke | −50..−100 µs |

**Phase 2:** this touches `execution.rs`, `async_execution.rs` and `lib.rs` (phase 2 changed the child `Machine` initialization to `failure: Position`). It lands after the merge and after S0.4, per the design's order.

### #9 S0.12: JSON parser allocation cuts (new)

**Measured basis:** 12.7 allocations per parse. Per key: `Vec<u16>` + `from_utf16` + key String; per string value: Vec + String + the clone in `set`.

**Where:** `runtime/src/values.rs`: `JsonParser` :2204-2400, `text()` :2248, `utf16()` :1739, `Registry::set` :764 (value clone), `put` :740.

**Change:**
1. `text()` builds the `String` directly from the UTF-8 slice. Escapes are appended; `\u` surrogate pairs are combined. A lone surrogate returns the same error `utf16()` returns today.
2. Parser-fresh objects (Shaped, no prototype, no accessors) use `put(Property::data(key, value))` instead of `set()`. That removes the prototype walk and the value clone. Duplicate keys still replace in place.
3. Escape-free keys are looked up in the shape transition by `&str` before any `String` is allocated (`Shapes::append` already takes `&str`).
4. A small-integer fast path before `dec2flt`.

**Why safe:**
- Logical storage bytes and the `check_growth` amounts are identical (verify `Property::bytes`).
- Duplicate-key order is unchanged.
- Error messages are unchanged.
- It is shared by the interpreter and AOT.

**Tests:**
- `tests/json.test.mjs`, `json-aot.test.mjs`, `json-fixtures.mjs`: escapes, surrogate pairs, lone surrogates, duplicate keys, large strings, quota errors at the same byte.
- `values.rs` JSON tests (allocation counts).

**Moves (est.):**
- json: allocations 12.7 → 5-7 per parse; −45..−90 µs including the smaller code footprint.
- Much larger on 3 KiB voice-assistant events with base64 strings: 3 copies → 1.
- S2b later replaces the generic parser.

**Phase 2:** none.

### #10 S0.13b: `uvm-runtime` at opt-level 2

**Measured basis:**
- Whole-Rust O2: CPU-bound cases −12..−20%, instructions/op −11..−19%.
- With #2 the combination reaches IPC 0.57-0.71 everywhere.
- Flash +60,704 B on the benchmark.

**Where:** `platforms/esp32s3/Cargo.toml:45-48`. Add `[profile.release.package.uvm-runtime] opt-level = 2`, so that LVGL, C and the other crates stay at "s".

**A/B tests:**
- per-package O2 against whole-tree O2 (flash and speed);
- `lto = "fat"` or `"thin"` (untested; may offset the flash growth).

**Gate:** the voice assistant (97-99% of its partition) takes it only after the phase-2 flash cuts (S0.1 −128 KB, S0.3 −150-260 KB est.) or after a partition change. A partition change is a user decision. The bench and headless apps can take it now.

**Phase 2:** none (`Cargo.toml` is free).

### #11 S0.15: dispatch split and value-op entry (new)

**Measured basis:**
- `Registry::dispatch` is 14,320 B with a 512 B frame (`entry a1, 0x200`).
- Its exclusive dispatch bucket: class-field-read 32.6 µs, method 86.8 µs, for-of 202 µs, class-allocation 1,419 µs (default cache).
- The value-op/buffer-op entry fills a 32-slot `[&Value; 32]` (about 130 instructions per call).

**Where:**
- the `Registry::dispatch` match in `runtime/src/values.rs` (op arms from :955);
- the `uvm_aot_value_op` and `uvm_aot_buffer_op` entry in `runtime/src/aot.rs` (phase-2 file).

**Change:**
- Keep the hot arms (0, 1, 2, 5, 6, 7, 18, 19, 24, 27, 33, 47, 161, 173, 174) in a small dispatcher.
- Move the other families into `#[inline(never)]` and `#[cold]` functions (RegExp, SSR snapshot, stringify, descriptor ops and so on).
- Pass `&registers[base..base+count]` instead of the 32-slot fill.

**Why safe:** this is code motion only. The 13 opcode tables in `aot.rs` stay in step.

**Tests:** the existing suites, plus a symbol-size check in `tools/verify-firmware.mjs` (optional).

**Moves (est.):** −0.5..−1 µs per value op in cache, plus a reduction of I-stall on the default cache. It also shrinks the dispatcher's window spills.

**Phase 2:** the split can land now. The slice change waits for the merge.

### #12 S0.14: GC amortization (new)

**Measured basis:**
- GC bucket: closure 7.9 µs (gate only, about 4 calls per op: ops 35..=59 including `cell_get`/`cell_set`), for-of 32, json 36, class-allocation 166 µs.
- The collection interval is a fixed 64 managed allocations (`gc.rs:13`), while each collection is O(heap).

**Where:**
- `runtime/src/gc.rs`: gate :497-530, `Graph` :250-252 (`HashMap<(u8,usize),usize>` with SipHash);
- `runtime/src/collections.rs:285-301` (`iterator_result`);
- `runtime/src/object_shapes.rs` (cached result shape).

**Change:**

(a) **Gate memo.** If the total allocation count equals the count at the last gate and no pressure flag is set, return `false`. This is exact: counts only fall without allocations, so a decision cannot flip from false to true.

(b) **Cheaper graph hashing.** A multiplicative hasher or open addressing on the node address (owner-local addresses, so no DoS exposure), pre-sized from `tracked_gc_nodes()`.

(c) **Policy, needs user OK.** Proportional interval `max(64, live_nodes_after_last_collection / 2)`. Pressure triggers stay: 3/4 storage, node pressure ≥1008/248. Only cyclic garbage waits longer; acyclic garbage is still freed by refcount. Peak RAM for leaked cycles rises by up to half the live node count.

(d) **Fixed iterator-result shape.** `iterator_result` builds `Shaped{[value, done]}` from a cached two-key shape, with one `check_growth` for the summed bytes. Its decisions are identical because totals are monotonic. This removes 2 key mallocs and 2 shape appends for Map/Set/string iteration.

**Tests:**
- `runtime/src/gc_tests.rs`: collection stats; for (c), update the expected attempt counts.
- `tests/memory-stability*` and `examples/memory-stability` leak-cycle cases.
- Iterator results: `collections.rs` :1061 test, plus key order and `done`/`value` identity.

**Moves (est.):**

| Change | Gain |
|---|---|
| (a) | closure −2..−5 µs |
| (b) | −30..−50% of each collection |
| (c) | class-allocation −100..−150 µs; json −20..−30 µs |
| (d) | −25..−40 µs per element for non-array iteration |

**Phase 2:** none.

### #13 S0.16: small-block allocator front end (conditional; the design's S5 pools pulled forward)

**Measured basis:**
- 8.1 µs per pair, about 4 µs of it with interrupts masked, which also hurts ISR latency.
- 90.5% of allocations are ≤16 B.
- Value-sized blocks take `posix_memalign`: `Value` has alignment 8, while `MIN_ALIGN` and TLSF use 4.

**Where:** new `platforms/esp32s3/src/alloc.rs` (`#[global_allocator]`); registration in `platforms/esp32s3/src/lib.rs` (a phase-2 file).

**Change:**
- 8-aligned size classes ≤64 or ≤128 B, in a bounded internal-RAM pool (4-8 KB, reserved once at boot), using native 32-bit CAS on internal RAM (S32C1I is valid there).
- Everything else falls back to `heap_caps`. Logical quotas are unchanged.

**Do it only after #5 and #8,** which remove most hot allocations, and only if re-measurement still shows ≥15% of time in malloc. It also matters in the network and threading regimes, where small allocations go to PSRAM (§6).

**Tests:**
- `tests/firmware-memory.test.mjs`;
- heap statistics: pool use must be reported alongside `heap_caps` free;
- thread suites (cross-core frees).

**Moves (est.):** about 8 → 1.3 µs per remaining pair: json −40..−60 µs, class-allocation −0.1 ms, method −10..−30 µs.

### Deferred to typed stages
These are not worth doing in S0.
- **Typed raw buffer helpers** (R3 F7): buffer-index 13 → 1-2 µs. S2c does this with inline spans. Pull it forward only if the voice-assistant audio path blocks before S2c.
- **Flush hygiene and loop-invariant constant re-stores** (R3 F6): S1c removes the flushes.
- **Fused string compare and switch** (R3 F4): S2c `STR_SWITCH`. After #5 the switch is about 10-15 µs.
- **MOVE forwarding of key operands** (board R2b): superseded by S0.4.
- **Integer loop counters** (board R11): S1c/S3a.
- **16-byte `Value`** (R1 F9): S2a/S3a.
- **IRAM pinning:** only as a fallback for builds that cannot afford #2.

---

## 5. Coordination items for phase 2 (owned by phase 2; check before it merges)

- **C1. Interrupt word codegen.** Under `CONFIG_STDATOMIC_S32C1I_SPIRAM_WORKAROUND=y` the S0.3 interrupt word must compile to an inline `l32i` + `memw`, not to `__atomic_load_4`/`__atomic_load_1` libcalls, and it must live in internal RAM. `property_call` also reads `threading.fatal()` and `control.failure()` twice each (`async_execution.rs:136-165`); fold them into the word. Measured stake: 1.3-7.9 µs/op. Add a `verify-firmware` symbol check.
- **C2. Polls in the property helpers.** fn 3/fn 6 (`__get_property`/`__set_property`) have strict-only bodies with 10-11 ticks. Make sure S0.3 polls (or fast bodies) cover them. They are the hottest generic frames until #3, #7 and #6 land; the tick buckets measure 16-30 µs/op in class-field and method cases.
- **C3. fn 7 pc 30.** The constructor re-enters strict on every `new` because a `try_property_scalar` result is speculated as Number but is a list. Check whether the S0.2 guard-rule fix covers GET-result reloads. If it does not, the reload guard must not speculate a scalar for a destination register that also receives non-scalars. #6 removes this instance for undecorated classes either way.
- **C4. Bench gate.** Adopt the §6 protocol for phase 2's own ±3% gate. Otherwise layout noise of up to ±60% (closure 135 vs 215 µs on identical IR) decides the gate.
- **C5. `uvm_aot_move` stores.** R2 counted 16 single-byte stores to `ctx+32` in `uvm_aot_move`. Phase 2's `Position` record may already fix this; verify the codegen.

---

## 6. Measurement protocol

1. **Counter build** (profiling-only; `board/hotspot.c` plus `worktree-instrumentation.diff`).
   - Record instructions/op, allocs/op, I-stall % and CALLs/op for every case and every stage.
   - Gate rule: no case may regress in instructions/op or allocs/op beyond 2%.
   - Each fix above states its counter target.
2. **Timing gate** on a 32 KB I-cache bench build: median of 3 rounds, ±3%.
3. **Default-cache timing** is reported, not gated. Use a ±15% band for closure, method, class-field, for-of, json and class-allocation.
4. **PSRAM regime** (not yet measured). Run the bench once with the network overlay (`ALWAYSINTERNAL=256`) and once with the threading overlay (`=0`).
   - The voice assistant runs with 256, so frames with more than 10 registers and strings over 256 B live in PSRAM.
   - This may re-rank #8 (arena first chunk internal), #13 (pool) and the D-cache 64K option.
5. **App metrics per stage** (design rules 3-5):
   - voice-assistant owner timer lag and per-event time;
   - Music minimum free internal RAM;
   - size audit.

   The benchmark heap is only 16.6 KB. #1 and #12 are O(heap) fixes, so expect larger app-level gains there than the bench shows.

---

## 7. Projected results by wave (µs/op; est. unless measured)

**Columns:**
- Wave A: #1a, #3, #4, #6, #9, #12a/b/d. All in phase-2-free files.
- Wave B: #5, #7a(+b), #8, #1b, #11.
- Config: 32 KB I-cache plus `uvm-runtime` O2, applied on top of wave B. Gains are scaled from the measured ratios: CPU-bound −15..−25%, and more where large code paths remain.
- Typed: design §7.13.

Default cache unless stated. Ranges are est. and do not add up linearly.

| Case | p1 (measured) | + phase 2 | + wave A | + wave B | + config | Typed target |
|---|---:|---:|---:|---:|---:|---|
| empty-loop | 0.69 | 0.69 | 0.69 | 0.69 | ≈0.6 | 3-6 cycles (S1c/S3a i32) |
| direct-call | 0.49 | 0.49 | 0.49 | 0.49 | ≈0.45 | — |
| closure-call | 135.4 | ≈125-130 | ≈125-130 | 40-60 | 25-40 | S3b: about 1 µs |
| method-call | 696.5 | ≈650-680 | ≈620-670 | 50-120 | 30-70 | S2a/S3a: 1-4 µs |
| class-field-read | 155.3 | ≈140 | 28-35 | 10-15 | 8-12 | 0.05-0.1 µs |
| class-field-write | 138.1 | ≈125 | 30-40 | 12-18 | 9-14 | 0.05-0.1 µs |
| object-field-read | 34.4 | ≈31 | ≈31 | 11-15 | 9-12 | 0.05-0.1 µs |
| array-index-read | 41.1 | ≈33 | ≈33 | 8-12 | 6-10 | 6-10 cycles (S2c) |
| array-index-write | 44.5 | ≈36 | ≈36 | 9-13 | 7-11 | S2c |
| array-push-pop | 127.6 | ≈120 | 50-55 | 35-40 | 28-34 | S2c |
| array-for-of (/elem) | 890 | ≈870 | 10-20 | 6-12 | 5-10 | S2c index loop |
| string-equals | 46.2 | 20-25 (S0.2) | 20-25 | 4-7 | 3-6 | S2c |
| string-switch-6 | 120.1 | 70-85 | 70-85 | 10-15 | 8-13 | S2c `STR_SWITCH`: 1-3 |
| string-concat | 82.1 | 55-65 | 55-65 | 12-20 | 10-17 | S2c |
| map-get | 49.0 | ≈43 | ≈43 | 22-27 | 18-23 | — |
| buffer-index-read | 16.1 | 12-13 | 12-13 | 12-13 | 10-11 | S2c: cycles |
| buffer-readInt16LE | 23.8 | 19-20 | 19-20 | 19-20 | 15-17 | 7-10 cycles |
| class-allocation | 6,943 | ≈6,600 | 500-900 | 150-350 | 100-250 | S2a: one malloc |
| json-parse | 701 | ≈690 | 350-480 | 280-400 | 150-250 | S2b: typed decode |

For comparison, the measured config-only results with no code change: method 183 µs, class-allocation 3,849 µs, json 263 µs, for-of 390 µs, closure 73 µs (O2 + 32K/64K caches; HEAD-instrumented build).

---

## 8. Costs only the typed stages can remove

| Remaining cost after S0 | Removed by |
|---|---|
| Boxed `Value` registers and a helper call per move, const, flush or checkpoint | S1c (one guard-free body), S3a (SSA references) |
| Property-name strings and shape/dictionary lookup, even on a kernel hit (≈8-12 µs) | S2a fixed layouts (field access 0.05-0.1 µs, then 2-6 cycles) |
| `Rc<RefCell<Object>>` plus a slots `Vec`: 2+ mallocs per object, refcount churn | S2a (one allocation per object), S3a Rule L, S5 pools |
| Iterator and result objects for non-array iteration; `'done'`/`'value'` lookups | S2c |
| Soft-float `f64` loop counters and indices (empty-loop 0.69 µs, buffer index checks) | S1c integer range proof, S3a `i32` |
| Generic JSON tree building | S2b `decode<T>` |
| Frame protocol and arena for typed calls | S3a fastcc, S3b typed closures |
| GC tracking of acyclic objects | S2a ACYCLIC layouts |
| The 14 KB dynamic `dispatch` and legacy kernels in fixed firmware | S2d gating |
| Strict copies (flash) | S1c |

---

## 9. Decisions needed from the user

1. **AGENTS.md amendment** for #7(b) and #7(c) (generalized kernels). They are interim code that S2d deletes, and the upside is measured: voice-assistant reference field reads at 248/292 µs and method lookup at 202 µs.
2. **RAM for the 32 KB I-cache** (16 KB) and the optional 64 KB D-cache (32 KB), decided per firmware class. Music needs S0.4's savings first.
3. **Flash for O2** in the voice assistant: wait for the S0.1/S0.3/P cuts, or change the partition table.
4. **GC interval policy** (#12c): speed vs peak RAM for leaked cycles.
5. **Pull the decorator-free lowering forward** from S2a as #6: an interim compiler path for UVM37 packages.

---

## 10. Evidence

**Investigator reports** (copied next to this file):
- [classes.md](classes.md)
- [iteration.md](iteration.md)
- [strings.md](strings.md)
- [board-profile.md](board-profile.md)

**Board data** (scratch folder `hotspots/board/`; the small text files are copied to [board-evidence/](board-evidence/)):
- per-op counters: `perop-default.md`, `perop-cache.md`, `perop-o2.md`, `perop-o2-cache.md`;
- buckets: `buckets-default.txt`, `buckets-cache.txt`, `buckets-o2-cache.txt`;
- instrumentation: `hotspot.c`, `worktree-instrumentation.diff`.

**HEAD snapshots** `head_values.rs`, `head_async_execution.rs`, `head_execution.rs`, `head_lib.rs`, `head_gc.rs`, `head_collections.rs`, `head_object_shapes.rs`: not preserved. They were `git show HEAD:runtime/src/<name>.rs` at commit 448b9fda5; regenerate them the same way.

**Design:** [typed-lowering-design.md](typed-lowering-design.md) (§7.13, §12 S0-S3).
