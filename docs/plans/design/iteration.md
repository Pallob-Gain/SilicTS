<!-- SilicTS planning document. Project license not selected. -->

> Provenance: copied on 2026-12-11 from the session scratchpad file `hotspots/iteration.md`, which is temporary. The content is unchanged except that scratch paths were rewritten to the copies in `docs/plans/design/`, or marked "evidence not preserved".

# Iteration / call hotspots: array-for-of, closure-call, array-push-pop, array-index-read, array-index-write

Scope: the phase-1 fixed AOT benchmark firmware `out/p1/benchmark` on ES3C28P (ESP32-S3, 240 MHz). Board medians are in µs per operation with the empty loop subtracted. Everything was traced read-only against HEAD (`git show HEAD:...`) and the built artifacts (`application.ll`, `application.uvm`, `build/uvm_firmware.elf`). Cycle figures are **estimates** unless they are labelled "measured". No package-format change is proposed (UVM37 stays).

| case | board (measured) | desktop interp (measured) | board/desktop |
|---|---|---|---|
| array-index-read | 41.1 | 0.41 | ~100x |
| array-index-write | 44.5 | 0.48 | ~92x |
| array-push-pop | 127.6 | 1.60 | ~80x |
| closure-call | 135.4 | 0.50 | ~270x |
| array-for-of (per element) | 890 | 6.3 | ~141x |

## 0. Platform facts used (from this build's sdkconfig and ELF)

- `CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=16384`, not 256. The value 256 applies only to the network/music builds. Allocations of 16 KB or less come from internal SRAM while it lasts. That covers the 6 KB `values`/`scratch` item vectors (24 B `Value` x 256), frames and result objects. Data is internal SRAM. **PSRAM placement is refuted for these five cases.** One caveat: it would apply if the internal heap ran out, and free internal heap was not measured.
- Instruction cache: 16 KB, 8-way, 32 B lines (64 sets). Flash is QIO at 80 MHz, so one line fill is about 0.9-1.05 µs (~240 cycles, estimate). The runtime helpers and all application native code run from flash (0x42xxxxxx). Only malloc/free/heap_caps and the atomic routines are in IRAM.
- The Rust runtime is built at `opt-level = "s"`, `lto = false` (platforms/esp32s3/Cargo.toml). Desktop is a release (opt 3) build, so call-heavy paths inline far less on the board.
- Rust `System` alloc on Xtensa has MIN_ALIGN 4. `Value` has alignment 8, so every allocation that contains a Value goes `__rdl_alloc` -> `posix_memalign` -> `heap_caps_aligned_alloc_default` -> `tlsf_memalign`. ESP-IDF TLSF `ALIGN_SIZE` is 4 (`components/heap/tlsf/tlsf_control_functions.h:20`), so the memalign path is genuinely needed. Plain malloc cannot be substituted. Malloc+free is 5-12 µs per pair, measured earlier (project note).
- Atomics: `CONFIG_STDATOMIC_S32C1I_SPIRAM_WORKAROUND=y`. `Machine::tick` makes two `__atomic_load_1` calls (failure flags). For internal addresses each is the IRAM `s32c1i` path at ~20-30 cycles (estimate). Minor.
- No `double` FPU. Loop counters, `sum +=`, index checks (`numeric_array_index`) are soft-float at ~40-100 cycles per op (estimate).
- `uvm_aot_*` helper sizes (bytes): value_op 1510, invoke 991, prepare_call 1023, finish_call 570, cell_get 581, cell_set 757, add 454, checkpoint 229, move 203, const 183. Runtime: `Registry::dispatch` 14,320, `iterator_next` 5,345, `collection_operation` 3,287, `put` 2,361, `call_values` 2,098, `property_call` 1,368, `invoke_receiver` 1,234, `try_scalar_call` 1,073, `collect_cycles` 4,441, `Scheduler::storage_bytes` 884. Application: `uvm_aot_fn_22_fast` (for-of) 1441, `fn_19_fast` 1373, `fn_32_fast` (closure body) 260. `fn_3` `__get_property` (465 B) and `fn_6` `__set_property` (536 B) have **only** a strict-style body (resume_pc switch, tick before every instruction).

Calibration (estimate): a "simple" helper (tick/move/const/checkpoint/set_number/condition) costs about 150-250 cycles (0.6-1.0 µs) in cache. That includes the windowed call, the bounds checks, the Value clone/assign/drop and the two atomic loads in tick. Index-read reconciles within ~10% using this figure (see section 3), so it is the base cost for the other cases.

## 1. array-for-of: 890 µs per element (worst case)

Source: `for (const value of list) sum += value;` (examples/benchmark/main.ts:197, list = `values`, 256 Numbers).

Bytecode (fn 22, 36 regs). Executed once per pass: pc17 MOVE r4<-list, pc21 VALUE_OP 173 (new iterator). Per element, pc22-39:
```
22 MOVE r22<-r4            23 VALUE_OP 174 r23<-next(r22)
24 CONST r22='done'        25 MOVE r24<-r23   26 MOVE r25<-r22
27 VALUE_OP 1 r12<-get(r24,r25)   28 JUMP_FALSE r12->30   (29 JUMP 40 exit)
30 CONST r22='value'       31 MOVE r24<-r23   32 MOVE r25<-r22
33 CALL fn3 __get_property(r24,r25) -> r26   34-38 native add   39 JUMP 22
```
Native fast IR (`uvm_aot_fn_22_fast`) emits about 24 helper calls per element:
- 11x tick, 1x checkpoint, 1x set_number(r11 flush)
- 5x move, 2x const
- value_op(174), value_op(1)
- condition
- try_property_scalar(fn 3)

The property kernel takes the `'value'` read: the receiver is an Object and the key a String, so no fn_3 frame is pushed.

Rust work per element (HEAD):
- `value_op(174)` -> `Machine::perform::<55>` (collect_cycles_if_needed check) -> `value_operation` (execution.rs:524). It builds a 32-entry `&Value` array. `needs_storage_budget(174)` sets `retained_storage=None` and computes `other` with `NativeState::non_value_storage_bytes()` (lib.rs:2645). That makes a **full `Scheduler::storage_bytes()` walk** over all cells/closures/promises/tasks (~80 entries, plus buffers/io storage walks). It then goes to `dispatch` -> `collection_operation` -> `iterator_next` (collections.rs:303).
  - `iterator_next`, Array branch: `check_growth(value.string_bytes())` gives **full value-heap scan #1**.
  - `iterator_result` (collections.rs:285) -> `new_object` -> `room()` (5 `retain` passes over the Weak registries) -> `check_growth` gives **scan #2**. It then does `Rc<RefCell<Object>>` **malloc**, `shapes.empty()`, an `objects.push(Weak)` and `allocations += 1`.
  - `put(Property::data("value".into(), v))`: a key String **malloc**, `find`, `check_growth` (**scan #3**), and `Shapes::append` (object_shapes.rs:466; the cached transition via `previous.next` Weak upgrade, then the `recent` VecDeque Rc clone). Then `slots.push` causes a **malloc** of the slots Vec (cap 4 x 24 B), and the key String is **freed**.
  - `put("done".into(), Bool)`: key String **malloc/free**, `check_growth` (**scan #4**), a second shape transition.
- The register overwrite drops the previous result object: Shape Rc dec, slots Vec **free**, RcBox **free**.
- `const 'done'`, `move r25<-r22`, `const 'value'`, `move r25<-r22`: 4 `Value::String` clones, so **4 malloc/free pairs** (constants are `String`).
- `value_op(1)` 'done': `dispatch` op 1 -> `numeric_array_index` declines -> `get` -> `property()` -> `Properties::find` (linear over 2 keys). `key_ref` borrows the key, with no allocation.
- `try_property_scalar` -> `property_call` (async_execution.rs:25): retained_storage_bound x2 (recomputed after the invalidation above; cached sub-bounds, O(1)-ish), `cached_property_slot`, collect_cycles check, assign.
- GC: each element allocates one managed object, so `collect_cycles_if_needed` (gc.rs ~497) runs a **full trial-deletion collection every 64 elements**: 4 per pass, tracked nodes about 120-200 (≥ 64). Each collection interns every registry node into a SipHash `HashMap<(u8,usize),usize>`, grows its Vecs and the map in steps of 64 (reallocs, rehash), traces edges and walks the 512 array items.

The full value scan (`scan_storage_bytes`, values.rs:545) walks every live object's properties, **every item of every array** (~521 slots: values 256, scratch 256, roomNames 8, ...), the Map entries and the iterators. It runs because `check_growth` (values.rs:611) calls the exact `storage_bytes()` whenever `json_storage_bound` is `None`. That is every call outside a JSON/SSR builder. The maintained `storage_bound` (values.rs:529) is ignored on this path.

| component (per element) | count | est. cycles | est. µs |
|---|---|---|---|
| full value-heap scans | 4 | 40k-52k (10-13k each) | 165-215 |
| malloc/free pairs (RcBox, slots Vec, 2 key Strings, 4 constant String clones) | 8 | 9.6k-23k | 40-96 |
| Scheduler full walk (needs_budget op 174) | 1 | 3k-4k | 12-17 |
| simple helpers (tick/move/const/checkpoint/flush/condition) | ~20 | 3k-5k | 12-21 |
| value_op x2 internals, room retains, 2 puts + shape transitions, 'done' get, property_call, drop of old result | - | 5k-7k | 21-29 |
| GC collection amortized (est. 0.6-1.5 ms per collection / 64) | 1/64 | 2.3k-5.6k | 10-23 |
| soft-float add/compare | ~3 | 0.2k-0.3k | ~1 |
| **in-cache subtotal** | | **63k-97k** | **260-400** |
| measured | | 213.6k | 890 |
| **residual** | | **~117k-150k** | **~490-630** |

Reconciliation: the attributable work is algorithmic: 4 heap scans, 8 allocations and a GC every 64 elements. It explains roughly 30-45% (estimate). The residual most likely comes from instruction fetch. One element touches a scattered ~16-20 KB of flash code:
- dispatch / collection_operation / iterator_next prologues and case bodies
- 2x put, Shapes::append, new_object/room
- the scan loops reached from 4 call sites, Scheduler::storage_bytes
- property_call, get, value_op, the drop glue
- the ~10 small helpers and fn_22_fast

A Poisson set-occupancy model of a 64-set x 8-way cache gives about 400-600 line misses per element at that footprint, i.e. ~95k-145k cycles (estimate), which matches the residual. Deep Xtensa call chains also add window overflow/underflow exceptions. The chain is value_op -> perform -> value_operation -> dispatch -> collection_operation -> iterator_next -> iterator_result -> put -> check_growth -> storage_bytes -> scan, plus malloc's own chain, about 12-15 frames, which is a few hundred cycles (estimate). The desktop ratio supports this reading: for-of/index-read is 15.7x on desktop and 21.7x on the board, so for-of carries extra board-specific cost beyond its algorithmic work (allocations plus icache). This residual is the least certain number in the report. It should be confirmed with the ESP-IDF `perfmon` component (`components/perfmon`, counters `XTPERF_CNT_I_STALL` + `XTPERF_MASK_I_STALL_CACHE_MISS`, `XTPERF_CNT_EXR`, `XTPERF_CNT_INSN`) around one case in a profiling build.

## 2. closure-call: 135.4 µs

Source: `const add = (value) => { captured += value; }; for (...) add(i);` (main.ts:95-100).

Bytecode: loop pc11-23 contains `MOVE r6<-r5` and `INVOKE r16<-r6(r15)`. The callee is `callback_32` (6 regs):
```
MOVE r2<-r1; CELL_GET r3<-cell r0; MOVE r4<-r2; ADD r5=r3+r4; CELL_SET r0<-r5; CONST r5=undefined; RETURN
```
Native: the caller emits checkpoint, set_number(10), tick and move(6<-5), then checkpoint, set_number(15), tick and `invoke(16,6,65551)`. The callee `fn_32` runs: `fast_enabled`, `try_get_number(1)`, checkpoint, then {checkpoint, set_number, tick, cell_get}, {checkpoint, set_number, tick, add}, {tick, cell_set}, {tick, const}, {tick, return}. That is ~25 helper calls per iteration.

Rust path for `invoke`:
- `perform::<40>` (collect_cycles check) -> `async_value` 40: `args(c)` collects a `Vec<Value>`, **malloc #1**.
- `invoke_values` -> `invoke_receiver` (async_execution.rs:487): `try_scalar_call` is skipped because captures is non-empty. `captures.clone()` is **malloc #2**. `all.extend(args)` grows cap 1 -> 4: realloc through `realloc_fallback` = **malloc #3** + free #2.
- `call_values` (async_execution.rs:358) runs `try_scalar_call` again. `vec![None; 6]` registers is **malloc #4**. It builds a ~30-field child `Machine` (`dependencies: vec![0; 0]` does not allocate in this headless package). Then `run_current` (collect_cycles_if_needed, retained_storage_bound), `uvm_aot_fn_32`, the fast body, `drop(child)` (frees the registers) and the dependency merge.
- `cell_set` (op 39) invalidates the caller's `retained_storage`, so the caller recomputes the owner bound after the call. That is cheap: the Scheduler bound is cached, because a Number store does not grow and does not call `forget_storage_bound`.
- No heap scan, no GC (no managed allocation) and no string clones.

All 4 allocations contain a Value (align 8), so they all go through `posix_memalign`.

| component | est. cycles | est. µs |
|---|---|---|
| ~25 simple helpers | 3.8k-6.3k | 16-26 |
| invoke chain (args/receiver/call_values/Machine build+drop/run_current/2x try_scalar_call/bound recompute) | 3k-5k | 12-21 |
| 4 malloc/free pairs | 4.8k-11.5k | 20-48 |
| soft-float add + loop | ~0.3k | ~1 |
| **in-cache subtotal** | **12k-23k** | **50-96** |
| measured | 32.5k | 135.4 |
| residual | ~9k-20k | ~40-85 |

Reconciliation: allocations plus call machinery make up 50-70% (estimate). The residual is attributed (estimate, to be confirmed with perfmon) to:
- icache conflict misses over the ~8-10 KB call path, an estimated 20-30 µs
- window spill/fill on the ~12-frame chain fn_14 -> invoke -> perform -> async_value -> invoke_receiver -> call_values -> run_current -> fn_32 -> helper -> perform -> ...
- opt-level "s" not inlining the small accessors
- `posix_memalign` costing more than the measured plain-malloc range

The 270x board/desktop ratio, against ~100x for index-read, is the signature of an allocation-dominated path: board malloc is ~250x slower than desktop malloc, while plain compute is ~100x slower.

## 3. array-index-read: 41.1 µs

Source: `for (let i = 0; i < 256; i++) sum += list[i];`. Bytecode fn 19: the loop body pc19-35 holds `CALL fn3 __get_property(list, i)` plus MOVEs. `__get_property` (12 regs) is:
```
MOVE; MOVE; VALUE_OP 18 (getter lookup); CONST undefined; EQ; JUMP_FALSE; MOVE; MOVE; VALUE_OP 1 (get); RETURN
```
plus an accessor branch with INVOKE_METHOD.

Native: `try_property_scalar(3, ...)` **declines**, because `property_call` requires a `Value::Object` receiver and a `Value::String` key. Here the receiver is an Array and the key a Number. The call then goes through `prepare_call` -> `uvm_aot_fn_3` (strict-only body: resume_pc switch, 10 ticks, 4 moves, value_op 18, const, eq, condition, value_op 1, return) -> `finish_call` -> `try_get_number`. In total there are ~37 helper calls per element:
- 3 checkpoints
- ~5-6 set_number flushes
- ~13 ticks
- ~6 moves
- 2 value_ops

`prepare_call` reuses `SPARE_REGISTERS` for 11-16 registers, so there is no allocation. `value_op 18` on an Array returns Undefined. `value_op 1` takes the array fast path in `dispatch` (values.rs:962) with soft-float `numeric_array_index`.

Estimate:
- 37 helpers x 150-250 cycles = 5.5k-9.3k
- frame push/pop, 2 value_operation/dispatch passes and soft-float: ~1.5k-2k
- total ≈ 7k-11k cycles (29-46 µs)

Measured: 9.9k (41.1 µs). **Reconciled.** The cost is purely per-instruction helper overhead plus a generic property frame. There is no allocation, scan or GC.

## 4. array-index-write: 44.5 µs

Source: `list[i] = pass; sum += i;` (list = `scratch`). This is the same structure through `CALL fn6 __set_property(list, i, pass)`:
- `try_property_call` declines (Array receiver), then `prepare_call` -> `uvm_aot_fn_6` (strict-only: 11 ticks, 6 moves, value_op 19 setter lookup -> Undefined, const, eq, condition, value_op 2) -> `finish_call`.
- `value_op 2` takes the `scalar_array_store` fast path. The cached retained bound stays O(1), and op 2 needs no budget.

About 40 helpers -> 8k-11.5k cycles estimated (33-48 µs), against 10.7k measured. **Reconciled.**

## 5. array-push-pop: 127.6 µs

Source: `list.push(i); sum += list.pop() ?? 0;` (list = `stack`, empty). Bytecode loop pc9-34: VALUE_OP 6 push, VALUE_OP 7 pop, VALUE_OP 33 nullish test, JUMP_FALSE, generic ADD r19=r8+r20, 8 MOVEs. Native: ~30 helpers (3 checkpoints, 3 flushes, 11 ticks, 8 moves, 3 value_ops, condition, add).

Rust:
- push: `needs_storage_budget(6)` -> `retained_storage=None` + `non_value_storage_bytes()` (**full Scheduler walk**) -> `dispatch` op 6 -> `check_growth` (**full value-heap scan**) -> `items.extend`. The capacity survives `pop`, so the allocation happens only once.
- pop and nullish: plain dispatch.
- No GC (no managed allocation).

| component | est. cycles | est. µs |
|---|---|---|
| ~27 simple helpers + add | 4k-6.8k | 17-28 |
| 3 value_operation/dispatch passes | 1.5k-2k | 6-8 |
| Scheduler walk | 3k-4k | 12-17 |
| value-heap scan | 10k-13k | 42-54 |
| **subtotal** | **18.5k-26k** | **77-107** |
| measured | 30.6k | 127.6 |

The residual is ~20-50 µs: icache misses on the scan/dispatch code and/or the scan costing more than the estimate. The desktop ratio (80x, below index-read's 100x) fits a scan-dominated case: tight loops over internal SRAM suit the in-order core comparatively well.

## 6. Candidate causes from the brief: verdict

| candidate | verdict for these 5 cases |
|---|---|
| PSRAM placement | Refuted. ALWAYSINTERNAL=16384 in this build; all hot data is internal. |
| per-call frame Vec allocation | Confirmed for closure-call (4 Vec allocations per call, all via posix_memalign). Refuted for index-read/write (`SPARE_REGISTERS` reuse). |
| Value::String clones | Confirmed for for-of (4 constant clones + 2 key Strings per element). Absent elsewhere. |
| retained_storage_bound / refresh walks | The bound itself is cached and cheap. The real walks are **`check_growth` exact scans** (4 per for-of element, 1 per push) and **`non_value_storage_bytes` full Scheduler walks** (per op 174 and op 6). |
| collect_cycles_if_needed | The check is cheap (counters). Real collections run every 64 managed allocations, so only for-of pays (~10-23 µs/element amortized, estimate). |
| decorator/class scaffolding | Not on these paths. It only enlarges each scan slightly (~10-16 empty arrays, ~8-12 objects). |
| Rc/RefCell churn | Present but minor (non-atomic inc/dec, borrow flags: tens of cycles). |
| atomics emulation | Minor: 2 internal-address `s32c1i` loads per tick, ~50 cycles per tick, ~2 µs per for-of element. |
| soft double arithmetic | Minor: ~1-3 µs per element (loop counter, sum, index conversion). |
| locks | Only the heap lock inside malloc/free. |
| **added: flash instruction fetch through 16 KB icache** | Likely the largest single term in for-of and a contributor to closure-call (estimate; measure with perfmon). |
| **added: no inlining at opt-level "s", windowed-ABI spill/fill on 12-15 frame chains** | Contributes to every case; size not established (estimate). |

## 7. Fixes that keep UVM37 (gains are estimates; each must keep interpreter/LLVM parity and the exact budget behavior)

**F1. Use the maintained bound in `check_growth` (values.rs:611).** For every caller, do what the JSON branch already does: take `storage_bound()` (cached, raised by every `check_growth`, forgotten by collections), and rescan exactly only when `bound + other + additional ≥ 3/4 quota`, i.e. before `gc_requested` or the quota error could differ. The existing test `storage_bound_covers_declared_growth_until_the_next_exact_scan` (values.rs:2431) shows the invariant is already maintained. Add a test that quota errors and gc_requested decisions match the exact scan near the threshold. In the same change, have `value_operation`'s budget for ops 6/173/174 use `asynchronous.storage_bound()` (async_state.rs ~143, cached by clock/allocations) instead of `non_value_storage_bytes()`'s exact Scheduler walk.
- for-of: -175-230 µs/element (4 scans + 1 walk)
- push-pop: -55-70 µs
- also helps class-allocation, json-parse and string-concat, which allocate through the same path

**F2. Fused iterator step in the AOT (for-of without a result object).** Recognise the verified pattern `VALUE_OP 174 r_res<-next(r_it)`; `CONST 'done'`; `MOVE`; `MOVE`; `VALUE_OP 1 get`; `JUMP_FALSE`; `CONST 'value'`; `MOVE`; `MOVE`; `CALL __get_property` in `aot/src`, where r_res and the key temporaries are dead afterwards (the register role tables in compiler/registers.mjs and the AOT liveness already give this). Emit one helper, `uvm_aot_iterator_step(ctx, it, value_reg, done_reg)`, which:
- reads `items[index]` exactly as `iterator_next` does: mutation-aware, holes -> Undefined, exhaustion releases the source
- writes the element and the done flag straight into registers
- falls back to the generic sequence for Map/Set/String/Buffer, when a temporary is live, and for explicit instruction budgets (strict path keeps exact per-instruction charges); the fast path charges the same 10-instruction count at the checkpoint

There is no result object, no key/constant strings, no shape transitions, no `'done'` get, no property call and no GC pressure. This is the no-format-change version of design stage S2c (for-of as an index loop).
- for-of with F1: 890 -> ~25-60 µs/element
- with F5 as well: ~15-40 µs

Smaller step if F2 is deferred: give `iterator_result` static keys (a `put` variant taking `&'static str`, so `Property` does not own a fresh `String`), which saves 2 malloc pairs (-10-24 µs).

**F3. No-malloc string constants (design S0.4, shared `Str`).** Constant `CONST`/`MOVE` currently clone a `String`. This is a runtime-internal representation change, not a format change. For these cases it matters only for for-of: -20-48 µs/element if F2 is not done. It is needed generally for string-equals/switch/map-get.

**F4. Array receivers in the property kernels.** In `property_call` (async_execution.rs:25) and the `__set_property` kernel, accept `Value::Array` + an integral in-range `Value::Number` key. Read: the present item is returned (Number via the scalar path). Write: use the existing `scalar_array_store` for in-range, non-hole indices. Decline holes, out-of-range indices, named-property arrays and frozen arrays. This is semantically identical to `__get_property`/`__set_property`, because ops 18/19 return Undefined for non-objects, so their accessor branch is unreachable for arrays. Keep the same instruction charge as the skipped frame, or decline under explicit budgets.
- index-read: 41 -> ~10-15 µs
- index-write: 44.5 -> ~11-16 µs
- with F5: ~5-10 µs

**F5. Per-instruction overhead (S0.1 constant `fast_enabled`, S0.3 polls instead of per-instruction ticks; already in progress elsewhere).** Ticks are 11 of ~24 helpers in for-of and ~13 of ~37 in index-read. Also give `__get_property`/`__set_property` a fast variant; today they only have a strict body with a tick per instruction. A small extra: `uvm_aot_move` writes its 16-byte context record with 16 single-byte stores (align-1 field at ctx+32), ~30 extra instructions per move; give that field natural alignment.
- -25-40% on helper-bound cases (index-read/write, the remainder of push-pop and closure-call)

**F6. Closure invoke without intermediate Vecs (S0.5 frame arena, toward S3b).** For `Callable::Function`, build the child register vector directly: captures as Rc clones, then args read from the caller's register window. Drop the `args(c)` Vec, the `captures.clone()` and the `extend` realloc. Take the register Vec from a spare pool (extend the existing `SPARE_REGISTERS` reuse from `push_frame` to `call_values`, any size ≤ 32). Skip the duplicate `try_scalar_call` in `call_values` when `invoke_receiver` already decided. Exempt op 39 from invalidating `retained_storage` when the store does not grow (the cell store already reports growth).
- closure-call: 135 -> ~70-95 µs; with F5 ~55-80 µs
- the remaining gap closes only with S3b (cells as native locals, direct native call)

**F7. Small-block allocator for align-8 Value blocks.** Wrap `#[global_allocator]` with per-size-class free lists (≤ 256 B, internal SRAM, lock-free CAS or a short critical section, since thread builds need `Sync`). Fall back to heap_caps for everything else, so the ALWAYSINTERNAL/PSRAM policy is unchanged for large blocks. This avoids `heap_caps_aligned_alloc`/`tlsf_memalign` for the common case. It matters only for allocations that F2/F6 do not remove (class-allocation, json-parse, string-concat).
- malloc+free from 5-12 µs to ~0.3-1 µs per pair

**F8. Code placement and build profile (measure first).**
- Put the hottest small helpers in IRAM (tick, checkpoint, move, const, set_number, condition, assign, the scan loop): about 3-4 KB IRAM.
- Or switch to the 32 KB icache option, which costs 16 KB internal SRAM.
- And/or build the `uvm-runtime` crate at opt-level 2. That costs flash, and the project priority (performance > RAM > flash) permits it.

The for-of gain depends on the icache share of its residual: 0-40%, estimate. After F1/F2 shrink the per-element footprint, the gain is much smaller. Decide with the perfmon measurement below.

### Projected per-case results (estimates)

| case | now | F1 | +F2/F4/F6 | +F5 |
|---|---|---|---|---|
| array-for-of | 890 | 650-720 | 25-60 | 15-40 |
| array-push-pop | 127.6 | 60-75 | (no change) | 40-55 |
| array-index-read | 41.1 | 41 | 10-15 | 5-9 |
| array-index-write | 44.5 | 44.5 | 11-16 | 6-10 |
| closure-call | 135.4 | 135 | 70-95 | 55-80 |

### Measurement to settle the residuals (no product change)

Build a profiling-only firmware that wraps one benchmark case with `xtensa_perfmon` counters (ESP-IDF `components/perfmon`): `XTPERF_CNT_CYCLES`, `XTPERF_CNT_INSN`, `XTPERF_CNT_I_STALL` with `XTPERF_MASK_I_STALL_CACHE_MISS`, `XTPERF_CNT_D_STALL` and `XTPERF_CNT_EXR` (window exceptions). This splits for-of's ~490-630 µs and closure-call's ~40-85 µs residuals into fetch stalls, data stalls and exceptions. A second diagnostic build with `check_growth` forced onto the bound (F1) directly measures the scan share. Per project guidance, use a bench app rather than `--profile`.

## Files referenced (HEAD)
- runtime/src/values.rs: `storage_bound` 529, `scan_storage_bytes` 545, `check_growth` 611, `room` 642, `new_object` ~671, `put` 740, `dispatch` op 1 962, `get` 1564
- runtime/src/collections.rs: `new_iterator` 236, `iterator_result` 285, `iterator_next` 303
- runtime/src/async_execution.rs: `property_call` 25, `try_scalar_call` 213, `run_current` 322, `call_values` 358, `invoke_receiver` 487, cell ops 38/39 ~645-670
- runtime/src/execution.rs: `checkpoint` 71, `tick` 142, `assign` 165, `push_frame` 241, `perform` 351, `value_operation` 524
- runtime/src/lib.rs: `non_value_storage_bytes` 2645, `owner_retained_storage_bound` 2670
- runtime/src/gc.rs: `ALLOCATION_INTERVAL` 13, `Graph::intern` (SipHash HashMap), `tracked_gc_nodes` 487, `collect_cycles_if_needed` ~497
- runtime/src/object_shapes.rs: `Shapes::append` 466, `Shapes::push` 524
- runtime/src/async_state.rs: Scheduler `storage_bound` ~143
- Scratch evidence: `hotspots/iter/bytecode-cases.txt`, copied to [board-evidence/iter-bytecode-cases.txt](board-evidence/iter-bytecode-cases.txt). The other files on the original line (`iter-fn19/20/21-fast.txt`, `closureCall-fast.txt` and the `nm` size dumps) are evidence not preserved.
