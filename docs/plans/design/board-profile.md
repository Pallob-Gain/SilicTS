<!-- SilicTS planning document. Project license not selected. -->

> Provenance: copied on 2026-12-11 from the session scratchpad file `hotspots/board-profile.md`, which is temporary. The content is unchanged except that scratch paths were rewritten to the copies in `docs/plans/design/`, or marked "evidence not preserved".

# Board profile: where the benchmark time goes on ES3C28P (ESP32-S3, 240 MHz)

Labels:
- **measured**: board data from this session.
- **counted**: static counts from the IR or the map.
- **est.**: an estimate.

Evidence lived in the scratch folder `hotspots/board/` (shortened below to `board/`). The scripts and small text outputs are copied to [board-evidence/](board-evidence/); console logs, `hs*-analysis.json`, `.nm` symbol dumps and upload logs are not preserved.

Nothing in the main checkout was edited or built. The phase-1 benchmark (`out/p1/benchmark`) is back on the board. After the reflash, round 2 printed closure 135.4, method 685.2, class-allocation 6829 and json 702.6 µs, which matches the baseline (`board/restore-p1-console.log`). The COM46 lock is released and the worktree is removed.

## 0. Method

- **Builds.** I made a git worktree of HEAD (448b9fda5) and copied `examples/benchmark/main.ts` into it.
  - `silicts build` produced a `.uvm` that is byte-identical to `out/p1/benchmark.uvm`.
  - The AOT IR has the same helper-call structure as p1: 4,165 `uvm_aot_tick` call sites in both.
  - Firmware used `--console usb`.
- **What differs from p1.** p1 was linked by the working-tree (phase-1) tools. The HEAD upload tool rejects its validation plan with "Firmware package validation plan disagrees with its mode or package bytes". So the restore used the main checkout's `tools/upload-firmware.mjs` (run, not modified).
  - On CPU-bound cases the HEAD builds match p1 within 3%.
  - On I-cache-bound cases they differ by up to 59% (closure 135 vs 215 µs). See §1.4 for why that is mostly I-cache layout.
- **Sampling profiler** (`board/hotspot.c`, wired in by `board/worktree-instrumentation.diff`):
  - A 250 Hz GPTimer ISR on CPU0 samples the owner task.
  - Each sample takes up to 16 PCs from the interrupted frame.
  - It reads the Xtensa perfmon counters, rotating through 8 counter pairs (cycles/instructions, I/D stall, I/D busy, misses, exceptions/bubbles, CALL/window exceptions, loads/stores, store-buffer stalls).
  - ESP-IDF heap hooks count allocations per sample, internal vs PSRAM, with a size histogram.
  - A CPU1 task dumps the ring only while the benchmark sleeps between rounds.
  - Overhead is small. CPU-bound cases match p1 within 3% (object-field-read 33.7 vs 34.4, buffer 16.1 vs 16.1), so the hooks and ISR are negligible.
- **Samples deferred by critical sections** land on ROM `_xtos_set_intlevel`. They measure time spent with interrupts masked; `board/crit.py` attributes them to their callers.
- **`--profile` build** (`board/profile-console.log`) was used only for memory figures. Its per-function timers add about 90–130 µs per profiled frame (measured, e.g. class-allocation 8,600 vs 6,943 µs), so it cannot attribute per-op cost.
- **Data.** About 36,000 owner samples per configuration, about 80 benchmark rounds.
  - Scripts: `board/analyze.py`, `board/show.py`, `board/buckets.py`, `board/top.py`, `board/perop.py`.
  - Outputs: `board/hs*-analysis.json`, `board/buckets-*.txt`, `board/perop-*.md`, `board/top-all.txt`, `board/top-compact.txt`.

## 1. Headline findings

### 1.1 Two regimes, and two measured numbers explain every case (measured)

| class | cases | IPC | I-fetch stall | D stall |
|---|---|---|---|---|
| CPU-bound | empty, direct, object-field, array index, push-pop, strings, map, buffers | 0.60–0.67 | 4–11% | ≤1% |
| I-fetch-bound | closure .27, method .18, class-field-read .33, class-field-write .40, for-of .36, class-allocation .31, json .26 | 0.18–0.40 | 38–73% | 8–11% |

- In every case, cycles ≈ instructions / 0.62 + I-stall cycles, within about 5%. Example, method-call: 31,081 instructions / 0.62 = 50k, plus 129k stall cycles, gives 179k against 177k measured.
- So the time splits into two parts:
  - **Too many instructions** (a lot of runtime work per TS operation).
  - **Flash instruction fetch**: the hot code of call-heavy paths does not fit the 16 KB I-cache (QIO 80 MHz flash).
- Window exceptions: 59 per op (object-field-read) up to 256 (method).
- CALL instructions: 214 per op for one object-field read, 1,121 per op for a method call.

Per-op counters, default caches (`board/perop-default.md`):

| case | µs/op | cycles/op | instr/op | IPC | I-stall % | CALLs/op | win-exc/op | malloc/op | bytes/op |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| object-field-read | 33.7 | 8,255 | 5,103 | 0.62 | 4 | 214 | 59 | 1.96 | 11 |
| array-index-read | 41.2 | 10,054 | 6,590 | 0.66 | 5 | 231 | 0.8 | 0.02 | 2 |
| array-push-pop | 132.4 | 31,932 | 19,517 | 0.61 | 11 | 389 | 4.6 | 0.08 | 7 |
| string-switch-6 | 113.5 | 27,394 | 16,503 | 0.60 | 6 | 739 | 200 | 6.69 | 40 |
| closure-call | 215.0 | 51,774 | 14,005 | 0.27 | 59 | 474 | 88 | 3.95 | 354 |
| method-call | 737.1 | 177,062 | 31,081 | 0.18 | 73 | 1,121 | 256 | 10.11 | 482 |
| class-field-read | 174.1 | 41,942 | 13,950 | 0.33 | 47 | 544 | 144 | 4.86 | 16 |
| class-field-write | 152.4 | 36,741 | 14,657 | 0.40 | 38 | 576 | 144 | 4.85 | 14 |
| array-for-of (per element) | 856.5 | 205,725 | 73,944 | 0.36 | 47 | 1,511 | 237 | 8.21 | 398 |
| class-allocation | 6,933 | 1,664,070 | 513,595 | 0.31 | 53 | 16,630 | 3,615 | 121.9 | 3,357 |
| json-parse | 736.9 | 177,032 | 46,614 | 0.26 | 59 | 1,307 | 353 | 12.74 | 489 |

### 1.2 Build-configuration fixes, measured on the board (no package or runtime change)

All four columns are instrumented sampling builds of the same package.

| case (µs/op) | p1 baseline | HEAD default | I-cache 32K + D-cache 64K | Rust opt-level 2 | O2 + 32K/64K | vs p1 |
|---|---:|---:|---:|---:|---:|---:|
| closure-call | 135.4 | 215.0 | 87.3 | 121.5 | **73.2** | −46% |
| method-call | 696.5 | 737.1 | 244.5 | 655.7 | **182.9** | −74% |
| class-field-read | 155.3 | 174.1 | 92.3 | 111.8 | **78.3** | −50% |
| class-field-write | 138.1 | 152.4 | 97.1 | 125.3 | **81.9** | −41% |
| object-field-read | 34.4 | 33.7 | 33.7 | 29.7 | **29.7** | −14% |
| array-index-read | 41.1 | 41.2 | 41.0 | 33.1 | **33.0** | −20% |
| array-index-write | 44.5 | 44.6 | 44.5 | 35.4 | **35.2** | −21% |
| array-push-pop | 127.6 | 132.4 | 122.9 | 108.0 | **100.2** | −21% |
| array-for-of | 890 | 856.5 | 503.8 | 661.2 | **390.4** | −56% |
| string-equals | 46.2 | 44.4 | 44.2 | 38.0 | **38.0** | −18% |
| string-switch-6 | 120.1 | 113.5 | 112.9 | 99.8 | **99.7** | −17% |
| string-concat | 82.1 | 78.6 | 78.4 | 68.1 | **68.0** | −17% |
| map-get | 49.0 | 48.3 | 48.2 | 40.8 | **40.8** | −17% |
| buffer-index-read | 16.1 | 16.1 | 16.1 | 13.0 | **12.9** | −20% |
| buffer-readInt16LE | 23.8 | 23.9 | 23.8 | 19.5 | **19.5** | −18% |
| class-allocation | 6,943 | 6,933 | 4,234 | 6,038 | **3,849** | −45% |
| json-parse | 701 | 736.9 | 309.4 | 528.6 | **262.9** | −62% |
| round-ms | – | 1,722 | 1,416 | 1,594 | **1,351** | |

**Changing the caches** (`CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y` and `CONFIG_ESP32S3_DATA_CACHE_64KB=y`):
- Effect on stalls (measured):
  - I-stall falls from 37–73% to 3–5%. The exceptions are method (22%) and class-allocation (25%).
  - D-stall falls to 0.2–3.5%.
  - The CPU-bound cases do not change.
- Cost:
  - The static internal RAM capacity drops from 358,144 to 341,760 bytes (−16 KB IRAM; measured from the build report).
  - The 64 KB D-cache also takes about 32 KB of DRAM heap (est., not measured).
  - The `--profile` build showed 248 KB internal free. GUI and network builds were not checked against this.
- The I-cache and D-cache effects were not measured separately. Most of the gain is likely from the I-cache (est.), because the D-stall was at most 11% to begin with.

**Rust opt-level 2** (`CARGO_PROFILE_RELEASE_OPT_LEVEL=2`; `platforms/esp32s3/Cargo.toml` has `opt-level = "s"`, `lto = false`):
- CPU-bound cases improve by 12–20% (measured).
- Instructions per op fall about 11–19% (object-field-read 5,103 → 4,548; method 31,081 → 25,139).
- Flash grows by 60,704 bytes, from 1,118,496 to 1,179,200 (+5.4%, measured).
- LTO and opt-level 3 were not tested.

**After both fixes** (O2 + 32K/64K): IPC is 0.57–0.71 in every case, and I-stall is ≤5% except method (14%) and class-allocation (28%). What remains is pure instruction count (`board/perop-o2-cache.md`).

### 1.3 After the build fixes, allocation and heap walks dominate (measured, O2 + 32K/64K, `board/buckets-o2-cache.txt`)

| case | µs/op | malloc/free | heap walk (`storage_bytes`) | invoke | clone/drop/assign | tick/checkpoint | atomic flag load |
|---|---:|---:|---:|---:|---:|---:|---:|
| object-field-read | 30.4 | 13.8 (45%) | – | – | 5.4 | 2.6 | 2.3 |
| class-field-read | 79.0 | 32.3 (41%) | – | – | 8.6 | 7.9 | 3.0 |
| class-field-write | 82.6 | 33.5 (41%) | – | – | 9.5 | 7.5 | 5.1 |
| closure-call | 73.9 | 38.8 (53%) | – | 12.7 excl / 55.1 incl | 5.6 | 6.1 | 3.3 |
| method-call | 183.6 | 87.3 (48%) | – | 21.3 excl / 72.0 incl | 12.2 (41.2 incl) | 9.9 | 6.9 |
| string-switch-6 | 100.4 | 51.8 (52%) | – | – | 13.2 | 15.0 | 7.9 |
| array-push-pop | 100.9 | – | 64.7 (64%) | – | 8.0 | 7.0 | 3.2 |
| array-for-of | 391.1 | 60.5 | 216.0 (55%) | – | 13.8 | 6.9 | 4.4 |
| class-allocation | 3,850 | 501 | 634 excl / 719 incl (19%) | 218 | 274 | 312 | 95 |
| json-parse | 263.6 | 71.5 | 83.5 (32%) | – | 10.2 | 2.3 | 1.9 |

- The malloc/free cost does not shrink with the larger cache or with O2: method-call shows 87.7 µs in the default build and 87.3 µs here. The heap functions run from IRAM (`CONFIG_HEAP_PLACE_FUNCTION_INTO_FLASH` is not set), so the cost is intrinsic.
- It stays about 8 µs per malloc+free pair. Details are in §2.

### 1.4 Confirmed and refuted hypotheses

- **PSRAM placement: refuted (measured).**
  - The heap hooks counted 0 PSRAM allocations in every case.
  - `CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=16384`, and no allocation exceeded 16 KB.
  - The `--profile` report showed `psram_free` 8,386,192 of 8,388,608, `internal_free` 248,443 and `managed` 16,632 bytes.
  - D-stall is ≤11% with default caches and ≤2.7% with the 64 KB D-cache.
- **Flash I-cache thrash in call-heavy paths: confirmed (measured).** It costs 82 µs (class-field-read), 127 µs (closure), 538 µs (method), 403 µs per for-of element, 3.7 ms (class-allocation) and 435 µs (json) per op. The larger cache removes it.
- **Layout sensitivity: confirmed.**
  - The same package and IR ran closure at 135 µs (p1) and 215 µs (HEAD + instrumentation) with the 16 KB I-cache. With the 32 KB I-cache it ran at 87 µs.
  - With the 16 KB cache, unrelated code changes can move the call-heavy cases by ±60%. Phase-2 comparisons of those cases should use instruction counts or a 32 KB I-cache build (est.).
- **Owned-string copies cost malloc+free: confirmed (measured).**
  - `Value::String(String)` (`runtime/src/lib.rs:120`, HEAD) is cloned by `uvm_aot_const`/`uvm_aot_move`.
  - In object-field-read, `uvm_aot_move` accounts for 34.7% and `uvm_aot_const` for 29.3% of samples (inclusive), all under `String::clone → __rust_alloc`.
  - 90.5% of allocations per round are ≤16 B (33,086 of 36,555; histogram ≤16/32/64/128/256/1K/4K = 33,086/1,065/85/1,758/410/105/46).
- **Full heap scan on growth: confirmed (measured + source).** `Registry::check_growth` (`runtime/src/values.rs:611-623`, HEAD) calls `storage_bytes()` → `scan_storage_bytes()` outside a JSON scope, on every push, `put`, `new_object` define and iterator result. It walks every live object, array and table. Measured cost:
  - push-pop: 52% of samples;
  - for-of: 38%;
  - class-allocation: 12%;
  - json: 15%.
- **AtomicBool flag checks as libcalls: confirmed (measured).** `Machine::tick` and `try_property_scalar` call `__atomic_load_1 → __atomic_s32c1i_load_1`, because `CONFIG_STDATOMIC_S32C1I_SPIRAM_WORKAROUND=y`. Cost: 1.3–7.9 µs per op, 3–9% of CPU-bound cases.
- **Strict path ticks every instruction: confirmed (measured).** The string cases spend 97% of samples in `uvm_aot_fn_{23,24,25}_strict`.
- **Soft-float is minor outside tiny loops (measured).**
  - It is 67–69% of empty-loop and direct-call (`__adddf3`, `__muldf3`, `__ltdf2` in ROM).
  - It is 1.5–1.9 µs in the buffer cases and under 1.5% elsewhere.
- **Window exceptions (measured count; cost est.).**
  - At about 20 cycles each (est.), they are about 14% of object-field-read and 3–4% of method-call.
  - They come mostly from the 10–12-deep allocation path (Rust alloc → `posix_memalign` → `heap_caps_*` → `multi_heap` → `tlsf`).

## 2. Per-case attribution (default caches, `board/buckets-default.txt`, `board/top-compact.txt`)

Percentages are shares of the case's samples. "excl" is exclusive and "incl" is inclusive µs per op. Cycles are µs × 240.

### object-field-read: 34.4 µs (8,255 cycles, 5,103 instructions)

- **Top functions:**
  - leaf `_xtos_set_intlevel` 23.7% (heap critical sections);
  - `Machine::assign` 7.7%;
  - `property_call` 5.5%;
  - `heap_caps_aligned_alloc_base` 4.9%;
  - `memcpy` 4.7%;
  - `Machine::tick` 4.7%;
  - `__atomic_load_1` 3.2%;
  - `drop<Value>` 2.7%;
  - `collect_cycles_if_needed` 2.4%.
- **Inclusive:**
  - `uvm_aot_move` 34.7%;
  - `uvm_aot_const` 29.3%;
  - `String::clone` 31.2%;
  - `__rust_alloc` 26.5%.
- **Buckets (excl, µs):**
  - malloc/free 15.9 (46%);
  - clone/drop/assign 6.0 (incl 23.5);
  - property lookup 3.2;
  - tick 2.2;
  - memcpy 2.0;
  - atomics 1.7;
  - GC trigger 0.8.
- **Reconciliation:** 1.96 pairs × 8.1 µs (1,950 cycles per pair) = 15.9, plus about 18 µs of helper work. That fits 34.4.
  - About 4 µs of each pair runs with interrupts masked inside the multi_heap lock (measured from deferred samples: malloc 1,238, free 1,212, aligned alloc 234 critical exits).
  - The rest is the Rust alloc shim plus the `posix_memalign` path. `Value` is 8-aligned and the Xtensa `System` allocator `MIN_ALIGN` is 4.

### class-field-read: 174 µs default (155 p1; 78 µs after build fixes)

- **The kernel declines.** `try_property_scalar` declines, so the generic `__get_property` (fn 3) runs as a frame. It accounts for 47.7% of samples, against 51.8% in fn 16.
- **Top functions (leaf):**
  - `uvm_aot_prepare_call` 7.9%;
  - `_xtos_set_intlevel` 7.5%;
  - `Registry::dispatch` 7.1%;
  - `uvm_aot_value_op` 6.9%;
  - `assign` 6.6%;
  - `checkpoint` 4.7%;
  - `finish_call` 4.4%.
- **Helpers (inclusive):**
  - `value_op` 29.2%;
  - `finish_call` 14.3%;
  - `prepare_call` 12.2%;
  - `move` 11.2%;
  - `const` 8.7%.
- **Buckets (excl, µs):**
  - value-op dispatch 32.6;
  - frame push/pop 28.7 (incl 46.5);
  - malloc/free 26.7;
  - clone/drop 23.8 (incl 45.1);
  - tick 16.2;
  - property lookup 14.9.
- **Comparison with object-field-read:** 2.7× the instructions (13,950 vs 5,103) and 2.5× the allocations (4.86 vs 1.96).
- **Fetch stalls:** 82 µs (47%) at the 16 KB I-cache.
- **Sibling analysis:** the static reason is in `classes.md`. Class instances are dictionary-backed, so `cached_slot` returns None.

### class-field-write: 152 µs default (138 p1; 82 µs after build fixes)

- The same pattern runs through `__set_property` (fn 6), which takes 41% of samples.
- **Buckets (excl, µs):**
  - malloc/free 32.1;
  - frame push/pop 24.6 (incl 42.5);
  - clone 24.6 (incl 51.8);
  - dispatch 21.3;
  - property lookup 12.1.
- **Fetch stalls:** 38% of cycles (58 µs).

### method-call: 737 µs default (696 p1; 183 µs after build fixes)

- **Where samples are:** fn 15 67.8%, `__get_property` fn 3 27.2% (method lookup on the dictionary instance), callee fn 9 only 4.3%.
- **Helpers (inclusive):**
  - `uvm_aot_invoke_method` 37.3% → `invoke_receiver` 24.6% → `call_values` 16.3% (args `Vec<Value>` collected through `try_process`, aligned alloc);
  - `value_op` 16.6%.
- **Top functions (leaf):**
  - `call_values` 7.4%;
  - `Registry::dispatch` 6.2%;
  - `_xtos_set_intlevel` 5.2%;
  - `Value::clone` 4.0%.
- **Buckets (excl, µs):**
  - invoke 196 (incl 275);
  - malloc/free 87.7 (10.1 pairs);
  - dispatch 86.8;
  - clone 72.9 (incl 104.7);
  - frames 51.9 (incl 84.2);
  - property lookup 49.7.
- **Reconciliation:** 31,081 instructions / 0.62 + 129k I-stall cycles = 179k against 177k measured.
- **After the build fixes:** malloc/free is 48% (87.3 µs) and invoke is 72 µs inclusive.

### closure-call: 215 µs default (135 p1; 73 µs after build fixes)

- **Helpers (inclusive):**
  - `uvm_aot_invoke` 76.8% → `invoke_receiver` 51.1% → `call_values` 31.5%;
  - args `Vec<Value>` collect (`try_process` / `SpecFromIterNested`) 18.1%;
  - `RawVecInner::try_allocate_in` 13.5%;
  - `posix_memalign` 10.9%.
- **Callee:** fn 32 takes 17.3% of samples.
- **Buckets (excl, µs):**
  - invoke 99.1 (incl 165.6);
  - malloc/free 50.3 (3.95 pairs);
  - GC trigger check 7.9;
  - memcpy 7.9.
- **After the build fixes:** malloc/free is 38.8 of 73.9 µs (53%).

### array-index-read / write: 41.2 / 44.6 µs (33.0 / 35.2 after build fixes)

- **No allocation** (0.02 per op).
- **Frames for every element:** `list[i]` runs a `__get_property` / `__set_property` frame per element (fn 3 53.7%, fn 6 51.7%).
- **Top functions (leaf, read case):**
  - `memcpy` 13.9%: `Vec<Option<Value>>::resize` / `extend_with` frame register initialisation (6.9% incl);
  - `Machine::tick` 12.4%;
  - `value_op` 8.6%;
  - `assign` 7.2%;
  - `__atomic_load_1` 6.3%.
- **Buckets (incl, µs, read case):**
  - tick/checkpoint 10.8;
  - dispatch 9.1;
  - frames 7.8;
  - memcpy 7.1;
  - atomics 3.7.

### array-push-pop: 132 µs (100 after build fixes)

- **The heap walk is the cost.** It is 66.8 µs exclusive and 87.7 µs inclusive (52.3% `storage_bytes`), reached through `Registry::check_growth` on every push.
  - Walk leaves: the `Flatten` / `string_bytes` iterators 27.3%, `Scheduler::storage_bytes` 7.9%, `PropertyRef::bytes` 6.8%, `Properties::get` 5.6%.
  - `non_value_storage_bytes` adds 13.6%.
- **No allocation** (0.08 per op).
- **The walk cost scales with the live heap.** The benchmark heap is small: 16.6 KB managed.

### array-for-of: 857 µs per element (390 after build fixes)

- **Where samples are (inclusive):**
  - `iterator_next` 54.1% → `iterator_result` 38.2% (a new `{value, done}` object per element);
  - `check_growth` → `storage_bytes` 37.5%;
  - `Registry::put` 23.5%.
- **Allocations:** 8.21 per element, 398 B.
- **Buckets (excl, µs):**
  - heap walk 275 (incl 360);
  - dispatch 202 (incl 656);
  - property lookup 129 (incl 192);
  - clone 69.8;
  - malloc 59.5;
  - GC trigger 32.0.
- **Fetch stalls:** 47% of cycles at the 16 KB I-cache.
- **After the build fixes:** the heap walk is still 55% (216 µs).

### string-equals / string-switch-6 / string-concat: 44.4 / 113.5 / 78.6 µs

- **All three run in the `_strict` variant** (97–98% of samples), so every instruction ticks.
- **Top functions:**
  - leaf `_xtos_set_intlevel` 19–26% (heap locks);
  - `Machine::tick` 7–11%;
  - inclusive `uvm_aot_const` 53.9% (switch);
  - inclusive `uvm_aot_move` 36.7% / 46.8% (equals / concat).

| bucket (excl, µs) | string-equals | string-switch-6 | string-concat |
|---|---:|---:|---:|
| malloc/free | 16.2 | 53.7 | 42.3 |
| clone (incl) | 27.7 | 77.6 | 52.4 |
| tick/checkpoint | 6.1 | 14.6 | 6.8 |
| atomics | 3.7 | 7.1 | 3.3 |
| allocations per op | 1.92 | 6.69 | 5.68 |

- string-concat makes 5.68 allocations but 4.74 frees per op; the result string grows.

### map-get: 48.3 µs

- **Buckets (excl, µs):**
  - malloc/free 15.0 (1.96 pairs; the key string is moved into the argument register);
  - clone 8.2 (incl 25.5);
  - dispatch 7.7;
  - tick 5.3;
  - memcpy 4.5.
- **Inclusive:** `uvm_aot_move` 51.1%.

### buffer-index-read / readInt16LE: 16.1 / 23.9 µs

- **No allocation.**

| bucket (excl, µs) | buffer-index-read | readInt16LE |
|---|---:|---:|
| dispatch | 3.7 | 4.8 |
| assign/clone | 3.1 | 5.9 |
| tick | 2.6 | 3.6 |
| memcpy | 2.1 | 3.0 |
| soft-float | 1.5 | 1.9 |
| atomics | 1.3 | 1.7 |

- **Inclusive:** `uvm_aot_buffer_op` 37% / 32.5%; `set_number` → `set_scalar` 14–16%.

### class-allocation: 6.93 ms (3.85 ms after build fixes)

- **Where samples are:**
  - `Point_constructor` `fn_7_strict` 42.9%;
  - `__get_property` fn 3 26.8%;
  - fn 29 25.7%;
  - `__set_property` fn 6 4.1%.
- **Counted from the IR** (fn 7 fast and checked variants, `prof/fw-hs/application.ll`):
  - 174 tick, 92 move and 34 const call sites;
  - 30 `prepare_call` / `finish_call` pairs;
  - 22 `try_property_call`, 7 `invoke_method` and 8 `enter_strict`.
  - The map gives source positions to only 18 of fn 7's instructions (`main.ts` lines 34–36). The rest is generated class-lowering code.
- **Allocations:** 122 per op (measured).
- **Buckets (excl, µs):**
  - dispatch 1,419 (incl 3,195);
  - heap walk 852 (incl 1,107);
  - property lookup 801;
  - frames 781 (incl 1,076);
  - clone 723;
  - AOT code 503;
  - memcpy 329;
  - tick 282;
  - malloc 272;
  - invoke 268;
  - GC trigger 166.

### json-parse: 737 µs (263 after build fixes)

- **Inclusive:**
  - `JsonParser::parse` 62.8%;
  - `Registry::set` 17.5%;
  - `storage_bytes` 15.0%;
  - `Registry::put` 10.3%.
- **Buckets (excl, µs):**
  - JSON parse 278 (incl 463);
  - heap walk 129 (incl 155);
  - malloc 62.3 (12.7 pairs);
  - clone 56.3;
  - GC trigger 35.7.
- **Fetch stalls:** 59% of cycles at the 16 KB I-cache.

### empty-loop / direct-call: 0.69 / 0.49 µs

- **empty-loop:** soft-float `__adddf3` 44.5% and `__ltdf2` 11.6%; the AOT code itself is 28%.
- **direct-call:** `__muldf3` 29.3% and `__adddf3` 23.2%. The kernel is fully inlined.

## 3. Fixes without a package-format change (UVM37 stays)

Gains for B1 and B2 are measured. All others are **estimates** from the measured bucket each fix removes. They are quoted against the default build and, in parentheses, the O2 + 32K/64K build.

| # | fix | where | gain |
|---|---|---|---|
| B1 | `CONFIG_ESP32S3_INSTRUCTION_CACHE_32KB=y`, `CONFIG_ESP32S3_DATA_CACHE_64KB=y` | `platforms/esp32s3/sdkconfig.defaults` | **measured:** closure −59%, method −67%, class-field-read −47%, class-field-write −36%, for-of −41%, class-allocation −39%, json −58%. Cost: −16 KB IRAM (measured), about −32 KB DRAM heap (est.). Check GUI/network RAM budgets. |
| B2 | Rust `opt-level = 2` for the firmware crate | `platforms/esp32s3/Cargo.toml` | **measured:** CPU-bound −12..−20%, combined with B1 −14..−74% on all cases. Flash +60.7 KB (+5.4%). |
| R1 | Use the existing `storage_bound` upper bound in `check_growth` outside JSON scope (the JSON-scope rule generalised). Rescan only when bound + additional + other reaches the 3/4 pressure threshold. | `runtime/src/values.rs` | **est.:** push-pop −67..−88 µs (133 → about 45; 100 → about 35); for-of −275..−360 µs per element; json −129..−155; class-allocation −0.85..−1.1 ms. The gain grows with application heap size. |
| R2 | Non-copying strings: `Value::String` as `Rc<str>`, or an inline variant for ≤14 B in the Value (16 bytes on Xtensa, est.). Constant-pool strings shared. Threads keep copying. | `runtime/src/lib.rs` and all `Value::String` users | **est.:** removes about 2 of 2 pairs (object-field-read, map-get, string-equals), about 5 of 6.7 (string-switch) and about 4 of 4.9 (class field), at about 8 µs per pair: object-field-read 34 → about 17, map-get 48 → about 32, string-switch 114 → about 60, class-field read/write −30..−40. Large refactor. |
| R2b | Cheaper partial step: forward the source register when a MOVE only feeds the next instruction's key operand and the destination is dead | `aot/` (needs the liveness roles kept in step with `compiler/registers.mjs`) | **est.:** −1 pair (about 8 µs) per keyed access in object-field-read, map-get and the string cases. |
| R3 | Small-block allocator in front of `heap_caps`: 8-aligned size classes ≤16/32/64/128 B and one short lock per refill, avoiding `posix_memalign` | Rust `#[global_allocator]` in the esp32s3 platform | **est.:** about 1,950 → about 300 cycles per pair, i.e. 8.1 → about 1.3 µs. Covers whatever R2 and R6 leave: method −60 µs, closure −25, json −80, class-allocation −0.8 ms. Fragmentation and quotas need care. |
| R4 | Make the failure flags word-sized (`AtomicU32`) so Acquire loads are inline `l32i` + `memw` (plain loads are PSRAM-safe; only RMW needs `s32c1i`). Verify the codegen. | `runtime/src/system.rs`, `Machine::tick` | **est.:** removes the measured `__atomic_load_1` bucket, 1.3–7.9 µs per op (3–9% of CPU-bound cases). |
| R5 | Own-slot property kernel for class instances and arrays. Instances would use shapes instead of `Properties::Dictionary`; arrays would get an index path without a `__get_property` / `__set_property` frame. | `runtime/src/values.rs`, `object_shapes.rs`, `aot/src/property.rs` | **est.:** class-field read/write → about object-field-read (155/138 → about 35–45 µs; 78/82 → about 30); array index read/write 41/45 → about 15–20 µs (frames are 51–54% of samples); method-call −200 µs default (fn 3 lookup, 27%); removes the 21 fn 3 frames in the constructor. |
| R6 | Invoke compiled closures and methods through the direct-call frame path: args written into callee registers, no `call_values` `Vec<Value>` collect, no child Machine | `runtime/src/execution.rs`, `aot.rs` | **est.:** closure 135 → about 50 µs (73 → about 25); method −150..−250 µs default (the invoke bucket is 275 µs inclusive). |
| R7 | for-of over arrays. (a) R1 removes the scan. (b) Give iterator result objects a cached shape so the `value`/`done` reads hit the kernel and fn 3 is skipped. (c) Optionally, compiler-only: a guarded index loop for plain arrays that rereads length each step (same opcodes). | runtime; compiler | **est.:** (a)+(b) 857 → about 250 µs per element; (c) → about array-index cost (≤40 µs, about 15 with R5). |
| R8 | Lower undecorated classes without decorator scaffolding (`classes.md` F7) | compiler, same opcodes | **est.:** class-allocation −4..−5.5 ms default. Together with R1 and R5 it removes most of the 122 allocations. |
| R9 | Keep loops in the fast variant when a scalar property read declines (use the generic op without `enter_strict`) | `aot/` | **est.:** string cases −5..−12 µs (the strict path ticks every instruction; tick is 6.1/14.6/6.8 µs excl). |
| R10 | O(1) GC trigger (allocation-pressure counter) instead of counting nodes in `collect_cycles_if_needed` | `runtime/src/gc.rs` | **est.:** removes the measured bucket: 0.8 (object-field), 7.9 (closure), 32 (for-of), 36 (json), 166 µs (class-allocation). |
| R11 | Integer induction variables for loop counters the AOT can prove integral | `aot/` | **est.:** empty-loop 0.69 → about 0.2 µs. Buffer cases −1.5..−1.9 µs (soft-float bucket). |

Suggested order:
1. B1 + B2 first (measured, configuration only).
2. Then R1 and R4 (small, local).
3. Then R5, R6 and R2/R3 (largest remaining buckets after the build fixes).
4. R7–R11 as follow-ups.

Measure phase-2 work with perfmon instruction counts or on the 32 KB I-cache build, because the 16 KB cache makes the call-heavy cases layout-sensitive (§1.4).

## 4. Files

Scripts (scratch only, not part of SilicTS):
- `board/hotspot.c`
- `board/worktree-instrumentation.diff`
- `board/patch.mjs`
- `board/capture.py`
- `board/analyze.py`
- `board/show.py`
- `board/buckets.py`
- `board/top.py`
- `board/crit.py`
- `board/perop.py`
- `board/lock.ps1`
- `board/flash.ps1`

Data, per configuration:

| configuration | console log | analysis | symbols | buckets | per-op counters |
|---|---|---|---|---|---|
| default | `board/hs-console.log` | `board/hs-analysis.json` | `board/fw-hs.nm` | `board/buckets-default.txt` | `board/perop-default.md` |
| 32K/64K cache | `board/hs-cache-console.log` | `board/hs-cache-analysis.json` | `board/fw-hs-cache.nm` | `board/buckets-cache.txt` | `board/perop-cache.md` |
| Rust O2 | `board/hs-o2-console.log` | `board/hs-o2-analysis.json` | `board/fw-hs-o2.nm` | – | `board/perop-o2.md` |
| O2 + cache | `board/hs-o2-cache-console.log` | `board/hs-o2-cache-analysis.json` | `board/fw-hs-o2-cache.nm` | `board/buckets-o2-cache.txt` | `board/perop-o2-cache.md` |

Other files:
- Top functions: `board/top-all.txt`, `board/top-compact.txt`.
- `--profile` run: `board/profile-console.log`.
- Restore check: `board/restore-p1-console.log`.
- Upload logs: `board/upload-*.log`.

Firmware folders (ELF, IR, build logs) `prof/fw`, `fw-hs`, `fw-hs-cache`, `fw-hs-o2` and `fw-hs-o2-cache` (about 100 MB each): evidence not preserved.
