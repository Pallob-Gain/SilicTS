<!-- SilicTS planning document. Project license not selected. -->

> Provenance: copied on 2026-12-11 from the session scratchpad file `hotspots/hotspot-critique.md`, which is temporary. The content is unchanged except that scratch paths were rewritten to the copies in `docs/plans/design/`, or marked "evidence not preserved". Its verdicts and corrected estimates override [hotspot-plan.md](hotspot-plan.md).

# Hot-path fix plan: adversarial review

This reviews [hotspot-plan.md](hotspot-plan.md) against the HEAD sources (`head_*.rs` snapshots, `git show HEAD:` at 448b9fda5; not preserved), the board profile ([board-profile.md](board-profile.md)) and the raw board data (`board/hs*-analysis.json`, not preserved; `board/buckets-*.txt`, copied to [board-evidence/](board-evidence/)). Nothing in the main checkout was edited or built.

**Labels.** "measured" means board data. "code" means read from HEAD sources. "est." means an estimate. Unless an item says otherwise, a corrected figure uses the plan's own basis: the p1 or default-cache build, with phase-2 effects only where the plan's table includes them.

## 0. Verdict summary

| # | Item | Verdict | Corrected estimate (est.) | Main reason |
|---|---|---|---|---|
| 1a | Bound-based `check_growth` | **keep** (add a safety net) | push-pop 128 → about 60 (p1 basis; about 52-55 after phase 2); json −110..−135 µs; class-alloc −0.85 ms | Decision-identical as argued. The JSON and class-allocation "heap walk" buckets include the Scheduler walk, which only (b) removes. |
| 1b | Bounded `other` for value ops | **change** | (b) adds: push-pop −15..−18; class-alloc −0.2..−0.25 ms | The per-op `growth_bound` table is a proof obligation per opcode and mode. Reuse the existing `buffers::Other::bounded(bound, exact)` lazy-exact pattern instead; it is decision-identical by construction. |
| 1c | Lazy `room()` pruning | **keep, raise priority for apps** | bench 1-3 µs; apps with about 1,000 containers about 10-30 µs per allocation | `room()` retains four Weak lists on every `new_object`/`new_array` (`values.rs:643-650`). It is O(containers). |
| 2 | Bench gate + 32 KB I-cache | **keep; add PSRAM XIP** | as measured | The ±60% layout claim is confounded (§2). XIP from octal PSRAM was missed. It may be the only I-fetch lever for RAM-starved apps. |
| 3 | Class instances start Shaped | **keep** | class-field read 155 → 31-35 µs (= object-field-read); write 138 → 32-40 | No semantic break found (§3). It also saves about 50-60 B of RAM per property per instance. |
| 4 | for-of guarded index loop | **keep, demote** | 890 → 12-22 µs/elem; real-app value about 0 today | None of the five large examples has a for-of. The SDK has 3, all cold. "Real apps iterate arrays everywhere" is not supported. |
| 5 | Shared `Str` (S0.4) | keep | string-equals after wave B 6-12 (not 4-7); string-switch 15-25 (not 10-15) | Phase 2 removes less of the string cases than assumed (§5). |
| 6 | Decorator-free undecorated classes | **keep; correct the gains, add a flash argument** | alone 6.9 → 2.5-3.3 ms (not 1.5-2.5); with #1a+#3 1.4-2.0 ms (not 0.5-0.9) | #6 removes none of fn 29's work: 5 scans, 5 Scheduler walks, invoke chain, GC. It also leaves 3 defines that scan. |
| 7a | Frame-free array kernels | keep (one policy nuance) | index read 41 → 10-14 (p1), 8-12 after phase 2 | Returning Undefined for a hole, an out-of-range index or `length` exceeds "existing own scalar data slot". Decline those, or add them to the approval. |
| 7b/c | Generalized GET / reference SET | keep, approval required | as planned | Correctly flagged. |
| 8 | Frame arena + lean INVOKE | keep; correct the memcpy figure | closure 135 → 40-60 ✓; index cases −2.5..−4 µs (not −7) | Frame init (`resize`) is 2.9-3.9 µs/op. The rest of the memcpy bucket is 16-B `Value` moves in `assign`/`clone`, which O2 already removes. |
| 9 | JSON allocation cuts | keep | json −45..−70 µs on the bench; −200 µs or more on 3 KiB events | The UTF-8 → UTF-16 → UTF-8 round trip scales with string length. |
| 10 | `uvm-runtime` at O2 | keep; add a stack check; correct flash | flash: bench +61 KB, voice assistant est. +80-120 KB | More runtime features are linked there. Owner-stack high water at 32-frame depth must be re-measured. |
| 11 | Dispatch split / slice entry | keep, low | −0.3..−1 µs per value op | The 32-slot fill is only partly the cost. Operands are a contiguous `Range`, so a slice is feasible, but the `&[&Value]` signature runs through all of `Registry`. |
| 12a | Gate memo | **change** | as a memo, about −0.5 µs/op; inlined fast path −2..−5 µs (default cache) | The existing gate is already 40-60 instructions with short-circuits. Its measured cost is the call and I-fetch, not the logic. |
| 12b | Cheaper GC graph | keep, raise priority | per collection −40..−70% | SipHash on 32-bit Xtensa for every node and edge. Also `try_reserve_exact(64)`/`try_reserve(64)` causes repeated realloc and rehash. |
| 12c | Proportional interval | **drop for now** | class-alloc −30..−60 µs (not −100..−150); json −10..−20 | Most of class-allocation's GC bucket is gate calls, not collections. RAM risk is unbounded relative to Music's 423-839 B headroom. Re-evaluate after 12b. |
| 12d | Fixed iterator-result shape | keep, low | −15..−25 µs per element | Only Map/Set/string and manual iteration; rare in apps. |
| 13 | Small-block allocator | **change**, still conditional | 8.1 → about 1.5 µs per pair | Lock-free CAS freelists have ABA without double-width CAS. Use a short per-class critical section. Rust atomics are libcalls here anyway (M1). |

## 1. Root causes: refutation attempts

| Plan claim | Result |
|---|---|
| RC1: declined kernels become frames | **Confirmed** (code). `new_object` uses `Properties::default()` whenever a prototype exists (`values.rs:678-682`). `cache_identity()` is `None` for a Dictionary (`object_shapes.rs:262-268`). The kernel requires `Value::Object` + `Value::String` (`async_execution.rs:58-63`), so arrays decline. **Overstated:** "the whole cost of index read/write". fn 3/fn 6 are 52-54% of samples (`aot_inner`). The caller-side `prepare_call`/`finish_call` add 19%. The remaining loop work is about 10 µs. |
| RC2: O(heap) scans on growth | **Confirmed** (code `values.rs:611-623`, measured). Missed: `room()` adds a second O(containers) pass on every allocation (1c). |
| RC3: malloc+free ≈8.1 µs | **Measured, but not proven intrinsic.** "Neither the cache nor O2 shrinks it" is true only for Rust O2. ESP-IDF C is built `CONFIG_COMPILER_OPTIMIZATION_SIZE=y` with `ASSERTIONS_ENABLE` (level 2) (`out/p1/benchmark/project/sdkconfig`). multi_heap/TLSF therefore run -Os with asserts inside the lock. A per-component `-O2`/silent-assert A/B was never run (M3). |
| RC4: I-fetch stalls | **Confirmed** (measured). The ±60% layout figure is confounded (§2). |
| RC5: invoke-chain allocations | **Confirmed** (code). The `async_value` args Vec; `values[1..].to_vec()` (`:696`); `captures.clone()` (`:536`); `extend` realloc; `vec![None; registers]` (`:392`); child `Machine` (`:411-437`). That is 3.95 allocs per closure call, which matches. |
| RC6: class scaffolding | **Confirmed** (`compiler/classes.mjs`). Per `new` of Point: `instanceExtras` (2 GP), 3 fields × (key, init, .length, extra, .length = 5 GP), 3 `args[i]` GP and 1 `prototype` GP. That is 21 ✓, plus 7 `runInitializers` loops. |
| RC7: strict ticks/atomics | Confirmed, but "up to 50% of the string cases" is overstated. Ticks + atomics are 22-26% of string-equals (O2+cache bucket: 6.6 + 3.7 of 38.7 µs). The fast path still runs most helpers. |
| RC8: collections 1-2 ms every 64 allocations | Confirmed for for-of (32 µs per element default, 25.9 cache, 1 managed allocation per element → about 1.7-2 ms per collection). In class-allocation, about 60% of the 166 µs GC bucket is gate calls, not collections: about 68 µs per `new` is collections (est.). **Note:** the O2 builds inline `collect_cycles_if_needed`, so their "GC trigger" bucket (≈0) is a mis-attribution. Do not read it as "GC is free under O2". |

## 2. #2 measurement and cache

- **Keep the gate protocol.** Instruction and allocation counts from a counter build, plus a 32 KB I-cache timing build, is the right gate whatever caused the variance.
- **Confound in the evidence.** p1 was linked from the phase-1 working-tree runtime. The 215 µs build is the HEAD runtime plus instrumentation. Instruction counts were never measured for p1. The closure gap (135 vs 215 µs; method only +6%, for-of −4%) is therefore layout plus possible runtime differences. Before quoting "±60% layout noise", run one counter build of the p1 tree.
- **Missed lever M2: execute in place from PSRAM.**
  - The p1 sdkconfig has `CONFIG_SOC_SPIRAM_XIP_SUPPORTED=y`, but `CONFIG_SPIRAM_XIP_FROM_PSRAM` is not set.
  - The board has octal PSRAM at 80 MHz DTR (about 160 MB/s) against QIO flash at 80 MHz (about 40 MB/s). Cache line fills would come from PSRAM: est. 2-3× faster per miss after command and dummy overhead.
  - Cost: no internal RAM. It costs PSRAM equal to the image size (1.1 MB bench, about 4 MB voice assistant), boot time to copy it, and MSPI bus sharing with PSRAM data traffic (LVGL buffers, audio).
  - Measure it alone and combined with the 32 KB I-cache. For Music (423-839 B internal headroom), which cannot fund #2, it may be the only I-fetch lever.
  - Est. I-stall time −40..−60% on the call-heavy cases. Unmeasured.
- Also unmeasured: `CONFIG_ESPTOOLPY_FLASHFREQ_120M` (experimental on S3). Low priority.

## 3. #3 Shaped class instances: semantic audit

Checked and found safe:

- **SET kernel.** It writes only existing own slots (`cached_slot` → `set_value`). An own writable data property shadows prototype setters and read-only properties, so correctness does not depend on the prototype.
- **`Registry::set`.** It still walks the chain for accessors and writability (`values.rs:785-793`). Its packed `direct` path checks `prototype.is_none()` (`:779`).
- **Class fields.** They are defined through op 24 with writable/enumerable/configurable all true (`classes.mjs:29-31`). `plain()` is therefore true, so instances stay Shaped. Methods are defined non-enumerable, which deopts prototypes to Dictionary as today.
- **`setPrototypeOf`** deopts (`:1229`).
- **Threads.** `frozen.rs:232` and `threading.rs:261` reject objects with a prototype, so thread transfer is unchanged.
- **Storage.** `Properties::storage_bytes` iterates `PropertyRef::bytes` for both representations (`object_shapes.rs:148-154`), so quotas are identical.
- **GC.** It visits properties generically.

Risks the plan did not list:

- **R3a. Shape-cap cliff.**
  - `MAX_SHAPES` is 512 and `MAX_SHAPE_BYTES` 64 KB per registry, and the SDK has 32 classes.
  - At the cap, every append that misses runs `prune()`, which is O(shapes) (`object_shapes.rs:499-503`). That happens on every failing put, not once.
  - Rate-limit it: prune only if `count` changed since the last prune.
- **R3b. Root transition thrash.**
  - Each `Shape` has one `next` slot (`:22`).
  - Class instances join object literals, JSON objects and iterator results in transitions from `empty`. The root's slot therefore thrashes into FNV + HashMap lookups, est. 1-2 µs per object creation in mixed workloads.
  - Fix: a 4-entry transition table on the root, or a per-prototype root shape.
- **Positive.** A Dictionary `Property` is about 64 B plus a key allocation; a Shaped slot is 16 B. So #3 saves about 50-60 B per property per instance and one allocation per property. Mention this in the RAM gate.

Gain check: after #3, the class-field-read IR equals object-field-read, which is 34.4 µs at p1. "28-35" should be 31-35.

## 4. #1 details

- **(a) is decision-identical, but it now depends on `check_growth` coverage being complete.**
  - Today every growth rescans exactly, which "heals" any growth path that bypasses `check_growth`.
  - After (a), such a path would under-count until a collection or 3/4 MiB, possibly past the 4 MiB quota.
  - The debug oracle covers only tested paths.
  - Add one of these: a release-mode exact refresh every N=256 growths (about 0.5 µs amortized on the bench heap), or force a refresh at every GC gate that sees `allocations != attempted_at`.
  - Push-pop has 0.08 managed allocations per op, so collections never refresh the bound there.
- **(a) gains.**
  - The "heap walk" bucket includes `non_value_storage_bytes` and `Scheduler::storage_bytes` (`buckets.py`).
  - Push-pop: `storage_bytes` is 52.3% and the Scheduler 13.6%. So (a) gives 127.6 × 0.477 ≈ 61 µs at p1.
  - JSON: the scope seed scan is removed. The op-129 Scheduler walk stays until (b).
- **(b) should not rely on a per-op `growth_bound` table.** Ops 173/174 have mode-dependent growth: Map entries build `[k, v]` arrays, and `for-in` adds `key.len()*2 + SEEN_ENTRY_BYTES` (`collections.rs:338, 554`). An under-count lets an inner `check_growth` reach its slow path with an inexact `other`, which can flip `gc_requested` or the error. Instead:
  - pass a bound plus a lazy exact closure, as `buffer_operation` already does (`execution.rs:486-503`, `buffers::Other::bounded`);
  - have `check_growth` use the bound below 3/4 and call the exact closure otherwise.
  - This is the same decision rule, with no per-op proofs to maintain.
- Note `needs_storage_budget` (`values.rs:200-208`). It makes op 2 (generic SET), op 24 (DEFINE), op 0, op 5 and op 6 pay the Scheduler walk. In real apps the walk is O(cells + closures + promises + timers). (b) matters more there than on the bench.

## 5. Per-item corrections

### #4 for-of
- **Semantics.** Verified equivalent:
  - The array iterator re-reads `items.len()` each step and yields `Undefined` for holes (`collections.rs:351-366`). That is the same as op 1's array arm (`values.rs:962-970`).
  - Frozen arrays support op 47, `length` and index (`frozen.rs:358, 439-453`).
  - The source must live in a temporary register, as the iterator holds the original array even if the variable is reassigned.
- **Value.** It removes the worst bench case, but:
  - the census found no for-of in voice-assistant, music, smart-hub, echo-bot or wifi-server;
  - the SDK has 3 sites, all cold (HTTP headers, URL pairs, web routes);
  - it costs a duplicated step per loop in both native variants, plus oracle churn.
- **Rank** it after the wave-B runtime items. #1a and the done-key kernel hit already take for-of to about 250 µs per element (board R7).

### #6 decorator-free classes (gain recomputed from sample shares)
- **Starting point.** Default build, 6.93 ms: fn 7 (strict ctor) 42.9% = 2.97 ms; fn 3 frames 26.8% = 1.86 ms; fn 29 25.7% = 1.78 ms; fn 6 4.1% = 0.28 ms.
- **What #6 removes:**
  - 17 of 21 fn 3 frames: −1.5 ms;
  - about 140 of about 170 ctor instructions: −2.1 ms est., keeping 3 defines with their 3 scans.
- **What #6 leaves:**
  - all of fn 29: 5 scans (`new_object`, `ARRAY`, 3 pushes), 5 Scheduler walks, the invoke chain (4-5 allocations, child Machine), GC and the drop of the previous instance;
  - 4 fn 3 frames;
  - 3 defines. Each define also allocates a key `String` in `key(args[1])` (`values.rs:1261`), which `Shapes::push` then drops.
- **Results (est.):**

  | Combination | Plan | Corrected |
  |---|---|---|
  | #6 alone | 1.5-2.5 ms | 2.5-3.3 ms |
  | +#1a +#3 | 0.5-0.9 ms | 1.4-2.0 ms |
  | Wave A | 500-900 µs | 1.2-1.9 ms |
  | Wave B | 150-350 µs | 300-600 µs |
  | + config | 100-250 µs | 180-400 µs |

  First-principles count after all of S0 at O2+cache unit costs: about 190 µs.
- **Add flash to the motivation.** The voice assistant is 97-99% full. Every SDK class definition, in both native variants, carries env objects, `runInitializers` loops and 5 environment reads per field per `new`.

### #7a arrays
- It is correct to commit through `scalar_array_store` and reuse `numeric_array_index`.
- **Policy nuance.** AGENTS.md allows bypassing a frame only for an "existing own scalar data slot". A hole, an out-of-range index or `"length"` returning `Undefined` or a count is not an existing slot. Either decline those cases (they are cold), or include them in the #7b approval request.

### #8
- Index-case "−7 µs memcpy" → −2.5..−4 µs (`resize` inclusive: read 2.89, write 3.88 µs/op).
- The remaining memcpy comes from `assign` (1.8-1.9 µs) and `clone`. O2 already removes it: the array-index memcpy bucket is 7.1 µs default against 0.64 µs O2+cache.
- Extra checks:
  - reset/disposal must drop every arena slot;
  - the interpreter keeps its own path;
  - `failure_function`/`failure_pc` must be recorded before `finish_call` pops on TRAP, so panic diagnostics still name the callee.
- **Stack: positive.** No child `Machine` (about 30 fields) per nesting level.

### #9 JSON
- Allocations are verified: `text()` builds `Vec<u16>` and then `from_utf16` (`values.rs:2248-2275`, `:1739`), and `set()` clones the value (`:801`). That is 12.7 per parse, which matches.
- The error text "operation produces an unpaired UTF-16 surrogate (unsupported)" must be preserved for lone surrogates.
- Item 3 (a `&str` key lookup before allocation) should be generalized as M4.

### #10 O2
- Thread stacks are recomputed from `-Zemit-stack-sizes` (`tools/firmware.mjs:50, 314`).
- **The owner task is not recomputed.** Larger O2 frames times 32 nested INVOKEs (`call_values` → `run_current` → native fn → helper) need a measured high-water mark on the board, under `tests/native-calls` depth 32.

### #12a
- `collect_cycles_if_needed` (`gc.rs:497-530`) already returns after about 15 loads and compares.
- A memo saves little. Make the check an `#[inline(always)]` single compare, `allocations_total < next_collection_at && !any_pressure`, with a `#[cold]` body.
- The measured 7.9 µs for closure (4 calls per op) is mostly call and I-fetch: 3.3 µs with the 32 KB cache.

### #12b
- Pre-size `nodes`/`ids`/`edges` once from `tracked_gc_nodes()` (an upper bound). Today they grow in 64/256 steps with rehash (`gc.rs:276-299`).
- Use a multiplicative hash.
- Option: an owner-local id cell in each node removes hashing altogether, at the cost of +4 B per node.
- Watch scratch placement. Under ALWAYSINTERNAL=16384, one pre-sized block over 16 KB moves to PSRAM. That helps Music RAM but slows the trace; measure both.

### #13
- Use per-size-class short critical sections (portMUX).
- Per-core pools with remote free are needed only if worker frees are frequent.
- Report pool occupancy in memory statistics.
- A fixed 4-8 KB reservation needs Music headroom it does not have. Size the pool lazily from the heap, not at boot.

## 6. Missed items

- **M1. Every Rust atomic is a libcall, including 32-bit loads.**
  - Firmware Rust is built with `-Ctarget-feature=-s32c1i` (`tools/firmware.mjs:50`), the PSRAM workaround.
  - `__atomic_load_4` exists and has 80+ call sites in `firmware.dis`: `native::invoke`, `poll_events`, `uvm_aot_invoke`, `uvm_aot_value_op`, `uvm_aot_prepare_call`, and others.
  - Switching `AtomicBool` to `AtomicU32` (board R4) will not inline.
  - Phase 2's C1 must read the interrupt word with a volatile load or inline asm (`l32i; memw`), or copy it into an owner-local `Cell` at batched poll points. The per-instruction and per-kernel paths must touch no atomic.
  - `property_call` calls `control.failure()` twice. That is two `AtomicBool` libcalls each time, plus `threading.fatal()`.
- **M2. PSRAM XIP**: see §2.
- **M3. ESP-IDF C optimization and assertions.**
  - The heap path (multi_heap/TLSF) is C at -Os with asserts level 2.
  - A/B the heap component at -O2 with silent asserts, and the whole IDF at `CONFIG_COMPILER_OPTIMIZATION_PERF`.
  - est. −10..−30% per malloc pair, unmeasured. It is cheaper than #13 and composes with it.
- **M4. Key `String` per DEFINE/put on Shaped objects.**
  - op 24 and `set` take an owned key (`key()`), and `Shapes::push` drops it after the transition. Object literals and class fields pay one extra allocation per property.
  - A `&str` put path for Shaped appends (values.rs only) is an interim win before S0.4: −1 pair per literal property, −3 per Point `new`.
- **M5. Owner-stack budget**: see #10 and #8.
- **M6. Real-app census.**
  - 0 for-of and almost no user classes in the five large examples (wifi-server has 1).
  - The SDK has 32 classes (websocket, http, audio, tcp, tls, fs, ...).
  - So #3, #6 and #7b pay off through SDK objects. #1, #5, #8 and #9 have broad value. #4 is bench-only today.
- **M7. `room()` O(containers)**: see 1c. The 1,024-container cap bounds it but makes it about 10× the bench cost in large apps.
- **M8. Shape cap and root thrash**: see §3, R3a and R3b.
- **M9. "Free now" files.**
  - `collections.rs`, `gc_tests.rs`, `values_equality.rs` and `values_snapshot.rs` currently show line-ending-only modifications from the phase-2 tree. Only `threading.rs` has content changes among the runtime files outside the plan's list.
  - The #1 and #12 tests go into `gc_tests.rs`.
  - Develop runtime items in a worktree too, and rebase after phase 2 rather than "landing at any time".

## 7. Recommended order

1. Gate protocol (#2a).
2. Measurement builds, all configuration only:
   - 32 KB I-cache, alone and with the 64 KB D-cache;
   - PSRAM XIP (M2);
   - C heap -O2 / silent asserts (M3);
   - `uvm-runtime` O2 (#10), with an owner-stack high-water check.
3. Phase-2-free runtime work: #1a with its safety net, #3 with R3a, #12a as an inlined gate, #12b, #9, M4.
4. Compiler track in a worktree: #6 (and its flash measurement), then #4 if cheap.
5. After phase 2: #1b (Other-bounded pattern), #5, #8, #7a, #11, #1c.
6. With approval: #7b/c.
7. Re-measure, then decide #12c, #12d and #13.

## 8. Corrected projected table (default cache, µs/op, est.)

| Case | Plan wave A | Corrected wave A | Plan wave B | Corrected wave B | Plan after S0 + config | Corrected |
|---|---|---|---|---|---|---|
| class-allocation | 500-900 | 1,200-1,900 | 150-350 | 300-600 | 100-250 | 180-400 |
| array-push-pop | 50-55 | 52-58 | 35-40 | 36-42 | 28-34 | ✓ |
| array-for-of (elem) | 10-20 | 12-22 | 6-12 | ✓ | 5-10 | ✓ |
| class-field-read | 28-35 | 31-35 | 10-15 | ✓ | 8-12 | ✓ |
| json-parse | 350-480 | 430-520 | 280-400 | 300-420 | 150-250 | 130-250 |
| string-equals (+P2) | 20-25 | 24-30 | 4-7 | 6-12 | 3-6 | 5-10 |
| string-switch-6 (+P2) | 70-85 | 80-95 | 10-15 | 15-25 | 8-13 | 12-22 |

All other rows are plausible as written.
